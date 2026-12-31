/**
 * V1.5 计划自动确认 §3 用例。
 *
 * 核心行为：propose_plan 落完预览后，宿主在同一个事务里调用同一个 confirmPlan
 * （确认人 manager），再按 dispatch_task 的同一机制唤醒调度；带 objectiveProposal
 * 的计划不自动确认；自动确认失败回退到卡片流程；开关关闭回退到改动前的行为。
 *
 * - A 默认行为（A1–A5）。
 * - B 边界与回退（带目标提案、开关关闭、被拒、部分创建、零任务、旧令牌、目标待确认）。
 * - C 幂等（CEO 再确认、跨回合重放、计划补丁）。
 * - D 不变的护栏（发布审批、上游校验、补丁人工确认、费用撤销、项目暂停、无执行器）。
 * - F 防欺骗（计划类宣称的宿主核对，与成员宣称同一机制）。
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RuntimeBinding } from '../../shared/contracts'
import { genericDocumentExecution, humanExecution } from '../../shared/execution'
import type {
  ManagerActionEnvelope,
  ManagerPlanItem,
  ManagerTurn
} from '../../shared/manager-contracts'
import { parseManagerTurn, bindManagerActionProposal } from '../bot/manager-actions'
import { createManagerActionTool } from '../bot/manager-executor'
import { createManagerTurnRunner } from '../bot/manager-runtime'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { MEMBER_CLAIM_HOST_NOTE, PLAN_CLAIM_HOST_NOTE } from '../bot/creation-claim'
import { runWorkflowLoop } from '../bot/workflow'
import { buildPlanPreviewFromManagerProposal } from '../coordinator/manager-plan-preview'
import { confirmPlan } from '../coordinator/planner'
import { getPlanConfirmation } from '../db/analytics'
import { revokeCostAuthorization } from '../db/cost-authorization'
import { getManagerSettings, managerSettingsKey, updateManagerSettings } from '../db/manager-policy'
import { getPlanPreviewState, listPlanPreviews } from '../db/plan-previews'
import { listTeamDecisionAuditRows } from '../db/plan-change-history'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import type { runStructuredCli } from '../runtime/cli-runner'
import { allowFreeManagerRuntime } from './manager-cost-test-support'

const dirs: string[] = []
const fileStores: AdeStore[] = []

beforeEach(() => {
  dirs.push(mkdtempSync(join(tmpdir(), 'v15-plan-auto-confirm-')))
})

afterEach(() => {
  // SQLite keeps the file open on Windows until the test-owned connection is closed.
  for (const store of fileStores.splice(0)) store.close()
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 50 })
  }
})

function currentTempDir(): string {
  return dirs[dirs.length - 1]!
}

function sha256Of(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

const BINDING: RuntimeBinding = {
  agentRole: 'coordinator',
  runtimeId: 'cli_codex',
  modelOverride: null,
  mediaRuntimeId: null,
  enableAiMediaGen: false,
  scope: 'project',
  updatedAt: new Date().toISOString()
}

/** 默认项目：Manager 与自动开关全部来自产品默认（不写 manager_settings 记录） */
function setup(): { store: AdeStore; projectId: string } {
  const store = new AdeStore(join(currentTempDir(), 'ade.sqlite'))
  fileStores.push(store)
  const project = store.createProject({
    name: '计划自动确认测试',
    category: 'SaaS',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 1500
  })
  allowFreeManagerRuntime(store, project.id, 'cli_codex')
  store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex', projectId: project.id })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: project.id })
  return { store, projectId: project.id }
}

function planItem(key: string, overrides: Partial<ManagerPlanItem> = {}): ManagerPlanItem {
  return {
    key,
    title: `任务 ${key}`,
    deliverable: '一份文档交付',
    description: '按需求产出文档',
    taskType: 'general',
    agentRole: 'research',
    accountTrackId: null,
    accountName: null,
    accountStage: null,
    skuId: null,
    skuCode: null,
    skills: [],
    estimatedCostUsd: 0,
    requiresHumanConfirm: false,
    humanConfirmNote: null,
    dependsOnKey: null,
    execution: genericDocumentExecution(),
    ...overrides
  } as ManagerPlanItem
}

function planProposalEnvelope(
  projectId: string,
  items: ManagerPlanItem[],
  overrides: Partial<ManagerActionEnvelope> = {}
): ManagerActionEnvelope {
  return {
    actionId: 'plan-act-1',
    projectId,
    targetRef: projectId,
    expectedVersion: 0,
    reason: '按需求拆解任务',
    action: { kind: 'propose_plan', payload: { summary: '自动确认测试计划', items } },
    ...overrides
  }
}

type ToolOptions = Parameters<typeof createManagerActionTool>[0]

function autoConfirmTool(store: AdeStore, projectId: string, overrides: Partial<ToolOptions> = {}) {
  const settings = getManagerSettings(store, projectId)
  return createManagerActionTool({
    store,
    projectId,
    policy: settings.policy,
    ...overrides
  })
}

function planMessages(store: AdeStore, projectId: string) {
  return store.listBotMessages(projectId).filter((message) => message.kind === 'plan')
}

function planConfirmAudits(store: AdeStore, projectId: string) {
  return store.listAuditLogs(projectId, 500).filter((row) => row.action === 'coordinator.plan_confirm')
}

function planClaimAudits(store: AdeStore, projectId: string) {
  return store
    .listAuditLogs(projectId, 500)
    .filter((row) => row.action === 'manager.plan_claim_unbacked')
}

/**
 * 「预览落库后外部世界才变化」的模拟：预览写入前一切照旧；预览写入后
 * SKU 消失（SKU_OUT_OF_SCOPE，确认期整单拒绝）或账号暂停
 * （ACCOUNT_OUT_OF_SCOPE，确认期可跳过）。单事务里预览与确认连续执行，
 * 只有这样确认期复核才会与预览期校验出现真实分歧；除此之外的校验、
 * 事务、回执与落库全部走真实实现。
 */
class PreviewThenDriftStore extends AdeStore {
  driftSkuGone = false
  driftAccountPaused = false

  private previewRowExists(projectId: string): boolean {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM plan_previews WHERE project_id = ?')
      .get(projectId) as { n: number }
    return Number(row.n) > 0
  }

  override getSku(id: string) {
    const sku = super.getSku(id)
    if (!sku || !this.driftSkuGone) return sku
    return this.previewRowExists(sku.projectId) ? null : sku
  }

  override getAccountTrack(id: string) {
    const account = super.getAccountTrack(id)
    if (!account || !this.driftAccountPaused) return account
    return this.previewRowExists(account.projectId) ? { ...account, stage: 'paused' as const } : account
  }
}

// ==================== A. 默认行为 ====================

describe('A 默认行为', () => {
  it('A1 默认项目提交纯任务计划：立即确认并创建任务，确认人是 manager，唤醒一次调度', async () => {
    const { store, projectId } = setup()
    let wakes = 0
    const tool = autoConfirmTool(store, projectId, { startWorkflow: () => { wakes += 1 } })
    const receipt = await tool.execute(planProposalEnvelope(projectId, [planItem('a'), planItem('b')]))
    expect(receipt.status).toBe('applied')

    // 确认记录与任务
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM plan_confirmations').get()).toMatchObject({ n: 1 })
    const tasks = store.listTasks(projectId)
    expect(tasks).toHaveLength(2)
    const token = planMessages(store, projectId)[0]!.plan!.previewToken
    expect([...(getPlanConfirmation(store, token)?.taskIds ?? [])].sort()).toEqual(
      tasks.map((task) => task.id).sort()
    )

    // 预览状态与确认回执的 confirmedBy
    const state = getPlanPreviewState(store, token)
    expect(state.status).toBe('confirmed')
    expect(state.confirmation?.confirmedBy).toBe('manager')
    expect(state.confirmation?.outcome).toBe('confirmed')

    // 活动审计 actor 是 manager；决策审计确认人是 manager
    const audit = planConfirmAudits(store, projectId)
    expect(audit).toHaveLength(1)
    expect(audit[0]!.actor).toBe('manager')
    const decision = listTeamDecisionAuditRows(store, projectId).find(
      (row) => row.kind === 'plan_confirmation'
    )
    expect(decision?.confirmedBy).toBe('manager')

    // 调度唤醒一次
    expect(wakes).toBe(1)
  })

  it('A2 计划消息带这份预览、不含确认动作；项目待确认令牌为空', async () => {
    const { store, projectId } = setup()
    const tool = autoConfirmTool(store, projectId)
    await tool.execute(planProposalEnvelope(projectId, [planItem('a')]))

    const messages = planMessages(store, projectId)
    expect(messages).toHaveLength(1)
    expect(messages[0]!.plan?.summary).toBe('自动确认测试计划')
    expect(messages[0]!.actions).toEqual([])
    expect(store.getBotState(projectId)?.pendingPlanToken ?? null).toBeNull()
  })

  it('A3 回执：状态 applied，reason 与 data 逐字段符合规格 §2.2 的表', async () => {
    const { store, projectId } = setup()
    const tool = autoConfirmTool(store, projectId)
    const receipt = await tool.execute(planProposalEnvelope(projectId, [planItem('a')]))
    expect(receipt.status).toBe('applied')

    const message = planMessages(store, projectId)[0]!
    const token = message.plan!.previewToken
    expect(receipt.reason).toBe(
      `计划已自动确认并开始执行：预览 ${token}（消息 ${message.id}），创建 1 个任务。CEO 可随时查看计划或在任务卡上取消`
    )
    expect(receipt.data).toEqual({
      kind: 'plan_proposed',
      previewToken: token,
      messageId: message.id,
      autoConfirmed: true,
      outcome: 'confirmed',
      createdTaskCount: 1,
      skippedCount: 0
    })
  })

  it('A4 自动确认创建的任务随后可以被 dispatch_task 派发', async () => {
    const { store, projectId } = setup()
    const tool = autoConfirmTool(store, projectId)
    await tool.execute(planProposalEnvelope(projectId, [planItem('a')]))
    const task = store.listTasks(projectId)[0]!

    let wakes = 0
    const dispatchTool = autoConfirmTool(store, projectId, { startWorkflow: () => { wakes += 1 } })
    const receipt = await dispatchTool.execute({
      actionId: 'dispatch-1',
      projectId,
      targetRef: task.id,
      expectedVersion: managerTaskStateVersion(task),
      reason: '按计划派发',
      action: { kind: 'dispatch_task', payload: { taskId: task.id } }
    })
    expect(receipt.status).toBe('applied')
    expect(receipt.reason).toContain('符合自动执行条件')
    expect(wakes).toBe(1)
  })

  it('A5 默认值：无记录为 true；记录缺键读作 true；损坏记录回落 false；显式关闭按存值', () => {
    const { store, projectId } = setup()
    expect(getManagerSettings(store, projectId).policy.autoConfirmPlan).toBe(true)

    // 合法记录但缺 autoConfirmPlan 键：CEO 当时没有机会表态，读作开启
    const missingKeyProject = store.createProject({
      name: '缺键项目',
      category: 'SaaS',
      businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
    })
    store.db
      .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
      .run(
        managerSettingsKey(missingKeyProject.id),
        JSON.stringify({
          enabled: true,
          revision: 1,
          updatedAt: '2026-01-01T00:00:00.000Z',
          policy: { autoDispatchApprovedTasks: true }
        }),
        '2026-01-01T00:00:00.000Z'
      )
    expect(getManagerSettings(store, missingKeyProject.id).policy.autoConfirmPlan).toBe(true)

    // 记录损坏：按最小权限回落，自动确认不放宽
    const damagedProject = store.createProject({
      name: '损坏项目',
      category: 'SaaS',
      businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
    })
    store.db
      .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
      .run(managerSettingsKey(damagedProject.id), '{不是 JSON', '2026-01-01T00:00:00.000Z')
    expect(getManagerSettings(store, damagedProject.id).policy.autoConfirmPlan).toBe(false)

    // 显式关闭后按存值
    updateManagerSettings(store, projectId, { policy: { autoConfirmPlan: false } })
    expect(getManagerSettings(store, projectId).policy.autoConfirmPlan).toBe(false)
  })
})

// ==================== B. 边界与回退 ====================

describe('B 边界与回退', () => {
  it('B1 带目标提案的计划不自动确认；随后按 CEO 路径确认能创建目标、KR 与任务', async () => {
    const { store, projectId } = setup()
    let wakes = 0
    const tool = autoConfirmTool(store, projectId, { startWorkflow: () => { wakes += 1 } })
    const krItem = planItem('a', {
      contributesTo: [{ kind: 'proposed_kr' as const, key: 'publish' }]
    })
    const receipt = await tool.execute({
      ...planProposalEnvelope(projectId, [krItem]),
      action: {
        kind: 'propose_plan',
        payload: {
          summary: '带目标提案的计划',
          objectiveProposal: { title: '完成首轮获客验证', cycleDays: 14 },
          keyResultProposals: [
            {
              key: 'publish',
              title: '发布内容数',
              metric: { kind: 'publish_count' as const },
              direction: 'higher' as const,
              baseline: 0,
              target: 3,
              unit: '篇',
              dataSource: '发布登记记录',
              weight: 1
            }
          ],
          items: [krItem]
        }
      }
    })
    expect(receipt.status).toBe('applied')

    // 零任务、零确认记录、零目标、零关键结果
    expect(store.listTasks(projectId)).toHaveLength(0)
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM plan_confirmations').get()).toMatchObject({ n: 0 })
    expect(store.getActiveObjective(projectId)).toBeNull()

    // 预览仍是待确认；消息带确认按钮；令牌指向这份预览
    const message = planMessages(store, projectId)[0]!
    const token = message.plan!.previewToken
    expect(getPlanPreviewState(store, token).status).toBe('pending')
    expect(message.actions.map((action) => action.type)).toContain('confirm_plan')
    expect(store.getBotState(projectId)?.pendingPlanToken).toBe(token)
    expect(wakes).toBe(0)

    // 回执 blockedBy: objective_proposal
    expect(receipt.reason).toBe(
      `已生成计划预览 ${token}（消息 ${message.id}）；计划包含新的周期目标，需要 CEO 确认后才会创建目标、关键结果与任务`
    )
    expect(receipt.data).toEqual({
      kind: 'plan_proposed',
      previewToken: token,
      messageId: message.id,
      autoConfirmed: false,
      blockedBy: 'objective_proposal'
    })

    // CEO 路径确认：目标、KR、任务都创建出来（证明只是停住，没有坏）
    const confirmed = confirmPlan(store, { previewToken: token, projectId })
    expect(confirmed.createdTasks).toHaveLength(1)
    expect(confirmed.createdObjective?.title).toBe('完成首轮获客验证')
    expect(store.listKeyResults(confirmed.createdObjective!.id)).toHaveLength(1)
    expect(confirmed.createdTasks[0]!.objectiveId).toBe(confirmed.createdObjective?.id)
  })

  it('B2 开关关闭：回执原文与改动前逐字一致，零任务，消息带按钮，令牌已设置', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { policy: { autoConfirmPlan: false } })
    let wakes = 0
    const tool = autoConfirmTool(store, projectId, { startWorkflow: () => { wakes += 1 } })
    const receipt = await tool.execute(planProposalEnvelope(projectId, [planItem('a')]))
    expect(receipt.status).toBe('applied')

    expect(store.listTasks(projectId)).toHaveLength(0)
    const message = planMessages(store, projectId)[0]!
    const token = message.plan!.previewToken
    expect(receipt.reason).toBe(
      `已生成计划预览 ${token}（消息 ${message.id}），创建时等待 CEO 确认，当前状态请查看计划卡片`
    )
    expect(receipt.data).toEqual({
      kind: 'plan_proposed',
      previewToken: token,
      messageId: message.id,
      autoConfirmed: false,
      blockedBy: 'switch_off'
    })
    expect(message.actions.map((action) => action.type)).toContain('confirm_plan')
    expect(store.getBotState(projectId)?.pendingPlanToken).toBe(token)
    expect(wakes).toBe(0)
  })

  it('B3 自动确认被拒（费用授权撤销）：零任务零确认，失败尝试与 confirmPlan 一致，回退到待确认卡片', async () => {
    const { store, projectId } = setup()
    revokeCostAuthorization(store, projectId, '测试：先停掉')
    let wakes = 0
    const tool = autoConfirmTool(store, projectId, { startWorkflow: () => { wakes += 1 } })
    const receipt = await tool.execute(planProposalEnvelope(projectId, [planItem('a')]))
    expect(receipt.status).toBe('applied')

    expect(store.listTasks(projectId)).toHaveLength(0)
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM plan_confirmations').get()).toMatchObject({ n: 0 })

    const message = planMessages(store, projectId)[0]!
    const token = message.plan!.previewToken
    const state = getPlanPreviewState(store, token)
    expect(state.status).toBe('pending')
    expect(state.confirmation).toBeNull()
    // 失败尝试的原因与 confirmPlan 抛出的 AUTHORIZATION_REVOKED 一致
    expect(state.lastFailure?.outcome).toBe('failed')
    expect(state.lastFailure?.issues[0]?.code).toBe('PLAN_AUTHORIZATION_REVOKED')
    expect(state.lastFailure?.issues[0]?.reason).toContain('费用授权已被撤销')

    expect(message.actions.map((action) => action.type)).toContain('confirm_plan')
    expect(store.getBotState(projectId)?.pendingPlanToken).toBe(token)
    expect(wakes).toBe(0)

    expect(receipt.reason).toContain('计划未能自动确认')
    expect(receipt.reason).toContain('费用授权已被撤销')
    expect(receipt.reason).toContain(`计划卡片（消息 ${message.id}）等待 CEO 处理`)
    expect(receipt.data).toMatchObject({
      kind: 'plan_proposed',
      previewToken: token,
      messageId: message.id,
      autoConfirmed: false,
      blockedBy: 'confirm_rejected'
    })
    expect((receipt.data as { issueCodes: string[] }).issueCodes).toEqual(['PLAN_AUTHORIZATION_REVOKED'])
  })

  it('B4 部分创建：确认期账号暂停拦下一项，任务数等于项数减一，回执含跳过数与调整说明', async () => {
    const { store, projectId } = setup()
    const account = store.createAccountTrack({
      projectId,
      name: '会暂停的账号',
      platform: 'tiktok',
      accountKind: 'tiktok_marketing',
      stage: 'selling'
    })
    const drift = new PreviewThenDriftStore(join(currentTempDir(), 'ade.sqlite'))
    fileStores.push(drift)
    drift.driftAccountPaused = true
    let wakes = 0
    const tool = autoConfirmTool(drift, projectId, { startWorkflow: () => { wakes += 1 } })
    const receipt = await tool.execute(
      planProposalEnvelope(projectId, [
        planItem('a', { accountTrackId: account.id, accountName: account.name }),
        planItem('b')
      ])
    )
    expect(receipt.status).toBe('applied')

    const tasks = store.listTasks(projectId)
    expect(tasks).toHaveLength(1)
    expect(tasks[0]!.title).toBe('任务 b')
    const message = planMessages(store, projectId)[0]!
    const token = message.plan!.previewToken
    const state = getPlanPreviewState(store, token)
    expect(state.confirmation?.outcome).toBe('partial')
    expect(state.confirmation?.skipped.map((item) => item.key)).toEqual(['a'])

    expect(receipt.reason).toContain('，跳过 1 项')
    expect(receipt.reason).toContain('；确认时按当前状态做了调整，见计划卡片')
    expect((receipt.data as { skippedCount: number }).skippedCount).toBe(1)
    expect(wakes).toBe(1)
  })

  it('B5 没有创建任务：不唤醒调度，回执如实说没有创建', async () => {
    const { store, projectId } = setup()
    const account = store.createAccountTrack({
      projectId,
      name: '会暂停的账号',
      platform: 'tiktok',
      accountKind: 'tiktok_marketing',
      stage: 'selling'
    })
    const drift = new PreviewThenDriftStore(join(currentTempDir(), 'ade.sqlite'))
    fileStores.push(drift)
    drift.driftAccountPaused = true
    let wakes = 0
    const tool = autoConfirmTool(drift, projectId, { startWorkflow: () => { wakes += 1 } })
    const receipt = await tool.execute(
      planProposalEnvelope(projectId, [
        planItem('a', { accountTrackId: account.id, accountName: account.name }),
        planItem('b', { accountTrackId: account.id, accountName: account.name })
      ])
    )
    expect(receipt.status).toBe('applied')
    expect(store.listTasks(projectId)).toHaveLength(0)

    const message = planMessages(store, projectId)[0]!
    const token = message.plan!.previewToken
    expect(getPlanPreviewState(store, token).confirmation?.outcome).toBe('empty')
    expect(receipt.reason).toBe('计划已自动确认，但没有创建任务：2 项被跳过，未派工。可在计划卡片上查看跳过原因')
    expect(receipt.data).toMatchObject({
      kind: 'plan_proposed',
      previewToken: token,
      messageId: message.id,
      autoConfirmed: true,
      outcome: 'empty'
    })
    expect(wakes).toBe(0)
  })

  it('B6 旧令牌清理：新提案自动确认后旧预览被替代，待确认令牌为空', async () => {
    const { store, projectId } = setup()
    const oldPreview = buildPlanPreviewFromManagerProposal({
      store,
      projectId,
      proposal: { summary: '旧计划', items: [planItem('old')] }
    })
    store.setBotPendingPlanToken(projectId, oldPreview.previewToken)

    const tool = autoConfirmTool(store, projectId)
    await tool.execute(planProposalEnvelope(projectId, [planItem('new')]))

    const previews = listPlanPreviews(store, projectId)
    expect(previews).toHaveLength(2)
    expect(previews.find((row) => row.previewToken === oldPreview.previewToken)?.status).toBe('superseded')
    const newToken = planMessages(store, projectId).at(-1)!.plan!.previewToken
    expect(getPlanPreviewState(store, newToken).status).toBe('confirmed')
    expect(store.getBotState(projectId)?.pendingPlanToken ?? null).toBeNull()
  })

  it('B7 目标提案标了 needsConfirmation: true：确认仍被「目标尚未确认」拒绝（既有行为钉住）', async () => {
    const { store, projectId } = setup()
    const tool = autoConfirmTool(store, projectId)
    const krItem = planItem('a')
    const receipt = await tool.execute({
      ...planProposalEnvelope(projectId, [krItem]),
      action: {
        kind: 'propose_plan',
        payload: {
          summary: '目标待确认的计划',
          objectiveProposal: {
            title: '新的周期目标',
            cycleDays: 14,
            needsConfirmation: true,
            confirmationPrompt: '请先确认目标与数字'
          },
          keyResultProposals: [
            {
              key: 'publish',
              title: '发布内容数',
              metric: { kind: 'publish_count' as const },
              direction: 'higher' as const,
              baseline: 0,
              target: 3,
              unit: '篇',
              dataSource: '发布登记记录',
              weight: 1
            }
          ],
          items: [krItem]
        }
      }
    })
    // 本包边界：带目标提案一律停卡片（无论 needsConfirmation 与否）
    expect(receipt.data).toMatchObject({ blockedBy: 'objective_proposal' })
    expect(store.listTasks(projectId)).toHaveLength(0)
    expect(store.getActiveObjective(projectId)).toBeNull()

    const token = planMessages(store, projectId)[0]!.plan!.previewToken
    expect(() => confirmPlan(store, { previewToken: token, projectId })).toThrow(/目标或数字尚未确认/)
    expect(store.listTasks(projectId)).toHaveLength(0)
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM plan_confirmations').get()).toMatchObject({ n: 0 })
  })
})

// ==================== C. 幂等 ====================

describe('C 幂等', () => {
  async function autoConfirmOnce(store: AdeStore, projectId: string): Promise<string> {
    const tool = autoConfirmTool(store, projectId)
    await tool.execute(planProposalEnvelope(projectId, [planItem('a')]))
    return planMessages(store, projectId)[0]!.plan!.previewToken
  }

  it('C1 自动确认之后 CEO 再按确认路径：返回已确认过，任务数不变，决策审计不改确认人', async () => {
    const { store, projectId } = setup()
    const token = await autoConfirmOnce(store, projectId)
    const tasksBefore = store.listTasks(projectId)

    const again = confirmPlan(store, { previewToken: token, projectId })
    expect(again.deduplicated).toBe(true)
    expect(again.createdTaskIds).toEqual(tasksBefore.map((task) => task.id))
    expect(store.listTasks(projectId)).toHaveLength(tasksBefore.length)
    // 决策审计不因重复确认改写确认人
    const decision = listTeamDecisionAuditRows(store, projectId).find(
      (row) => row.kind === 'plan_confirmation'
    )
    expect(decision?.confirmedBy).toBe('manager')
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM plan_confirmations').get()).toMatchObject({ n: 1 })
  })

  it('C2 跨回合重放同一个 actionId：回执原样返回（含 data），不重复创建任务', async () => {
    const { store, projectId } = setup()
    let wakes = 0
    const envelope = planProposalEnvelope(projectId, [planItem('a')])
    const tool = autoConfirmTool(store, projectId, { startWorkflow: () => { wakes += 1 } })
    const first = await tool.execute(envelope)
    expect(first.status).toBe('applied')
    const tasksAfterFirst = store.listTasks(projectId).length

    const replay = await tool.execute(envelope)
    expect(replay).toEqual(first)
    expect(store.listTasks(projectId)).toHaveLength(tasksAfterFirst)
    expect(wakes).toBe(1)
  })

  it('C3 自动确认的计划可以被 propose_plan_patch 补丁（计划 id 是预览令牌、版本 1）', async () => {
    const { store, projectId } = setup()
    const token = await autoConfirmOnce(store, projectId)
    expect(getPlanConfirmation(store, token)?.version).toBe(1)

    const parsed = parseManagerTurn({
      reply: null,
      actions: [
        {
          actionId: 'patch-1',
          targetRef: token,
          expectedVersion: 1,
          reason: '把任务提到 P0',
          action: {
            kind: 'propose_plan_patch',
            payload: {
              planId: token,
              expectedVersion: 1,
              reason: '把任务提到 P0',
              changes: [{ type: 'update_priority', taskKey: 'a', priority: 'P0' }]
            }
          }
        }
      ]
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const tool = autoConfirmTool(store, projectId)
    const receipt = await tool.execute(bindManagerActionProposal(projectId, parsed.value.actions![0]))
    expect(receipt.status).toBe('applied')
    expect(getPlanConfirmation(store, token)?.version).toBe(2)
    expect(store.listTasks(projectId)[0]!.priority).toBe('P0')
  })
})

// ==================== D. 不变的护栏 ====================

describe('D 不变的护栏', () => {
  it('D1 发布任务：自动确认后进入执行循环仍停在发布审批，不对外发布', async () => {
    const { store, projectId } = setup()
    const account = store.createAccountTrack({
      projectId,
      name: '主账号',
      platform: 'tiktok',
      accountKind: 'tiktok_marketing',
      stage: 'selling'
    })
    const tool = autoConfirmTool(store, projectId)
    const receipt = await tool.execute(
      planProposalEnvelope(projectId, [
        planItem('draft', { title: '先写发布正文' }),
        planItem('publish', {
          title: '发布内容',
          taskType: 'publish',
          agentRole: 'channel_tiktok',
          accountTrackId: account.id,
          accountName: account.name,
          requiresHumanConfirm: true,
          dependsOnKey: 'draft',
          execution: humanExecution()
        })
      ])
    )
    expect(receipt.status).toBe('applied')
    const publishTask = store.listTasks(projectId).find((task) => task.taskType === 'publish')!
    expect(publishTask.execution?.mode).toBe('human')

    // 上游完成后，执行循环只会发起发布审批
    const draftTask = store.listTasks(projectId).find((task) => task.title === '先写发布正文')!
    const filePath = join(currentTempDir(), `${draftTask.id}-delivery.md`)
    writeFileSync(filePath, '发布正文草稿')
    const asset = store.createAsset({
      projectId,
      taskId: draftTask.id,
      kind: 'document',
      filePath,
      sha256: sha256Of(filePath),
      versionNo: 1,
      verificationStatus: 'verified',
      metadataJson: JSON.stringify({ outputKey: 'delivery', outputKind: 'document', executorId: 'generic_agent' })
    })
    store.updateTask({ taskId: draftTask.id, targetArtifactId: asset.id, actor: 'test' })
    store.transitionTask({ taskId: draftTask.id, toStatus: 'done', actor: 'user', reason: '测试完成上游' })

    await runWorkflowLoop({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: currentTempDir(),
      projectId,
      runTask: async () => {
        throw new Error('执行循环不应把发布任务交给自动执行器')
      },
      isCancelled: () => false,
      failureCounts: new Map()
    })

    // 一条发布审批记录 + 一张等你处理的卡片；没有任何对外发布
    const approvals = store.listApprovals(projectId)
    expect(approvals).toHaveLength(1)
    expect(approvals[0]!.taskId).toBe(publishTask.id)
    expect(approvals[0]!.status).toBe('pending')
    const cards = store.listBotMessages(projectId).filter((message) => message.kind === 'needs_you')
    expect(cards.some((message) => message.text.includes('提交发布审批'))).toBe(true)
    // 发布任务停在待审批（needs_you），等待 CEO 批准后人工发布
    expect(store.listTasks(projectId).find((task) => task.id === publishTask.id)?.status).toBe('needs_you')
  })

  it('D2 上游校验仍拒绝：发布任务没标人工确认、发布任务用自动执行', async () => {
    const { store, projectId } = setup()
    const account = store.createAccountTrack({
      projectId,
      name: '主账号',
      platform: 'tiktok',
      accountKind: 'tiktok_marketing',
      stage: 'selling'
    })
    const tool = autoConfirmTool(store, projectId)

    const noHumanConfirm = await tool.execute(
      planProposalEnvelope(projectId, [
        planItem('publish', {
          taskType: 'publish',
          agentRole: 'channel_tiktok',
          accountTrackId: account.id,
          accountName: account.name,
          requiresHumanConfirm: false,
          execution: humanExecution()
        })
      ])
    )
    expect(noHumanConfirm.status).toBe('rejected')
    expect((noHumanConfirm.issues ?? []).map((issue) => issue.code)).toContain('APPROVAL_REQUIRED')
    expect(store.listTasks(projectId)).toHaveLength(0)
    expect(planMessages(store, projectId)).toHaveLength(0)

    const autoPublish = await tool.execute({
      ...planProposalEnvelope(projectId, [
        planItem('publish', {
          taskType: 'publish',
          agentRole: 'channel_tiktok',
          accountTrackId: account.id,
          accountName: account.name,
          requiresHumanConfirm: true,
          execution: genericDocumentExecution()
        })
      ]),
      actionId: 'plan-act-2'
    })
    expect(autoPublish.status).toBe('rejected')
    expect((autoPublish.issues ?? []).map((issue) => issue.code)).toContain('HUMAN_CHANNEL_REQUIRED')
    expect(store.listTasks(projectId)).toHaveLength(0)
    expect(planMessages(store, projectId)).toHaveLength(0)
  })

  it('D3 计划补丁新增任务超出预算：在自动确认过的计划上仍要求人工确认', async () => {
    const { store, projectId } = setup()
    const tool = autoConfirmTool(store, projectId)
    await tool.execute(planProposalEnvelope(projectId, [planItem('a')]))
    const token = planMessages(store, projectId)[0]!.plan!.previewToken

    const parsed = parseManagerTurn({
      reply: null,
      actions: [
        {
          actionId: 'patch-expensive-1',
          targetRef: token,
          expectedVersion: 1,
          reason: '追加投放任务',
          action: {
            kind: 'propose_plan_patch',
            payload: {
              planId: token,
              expectedVersion: 1,
              reason: '追加投放任务',
              changes: [
                { type: 'add_task', item: planItem('expensive', { title: '巨额投放任务', estimatedCostUsd: 9999 }) }
              ]
            }
          }
        }
      ]
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const patchReceipt = await tool.execute(bindManagerActionProposal(projectId, parsed.value.actions![0]))
    expect(patchReceipt.status).toBe('approval_required')
    expect(patchReceipt.reason).toContain('超出项目已授权预算范围')
    // 计划版本没变，也没有新增任务
    expect(getPlanConfirmation(store, token)?.version).toBe(1)
    expect(store.listTasks(projectId)).toHaveLength(1)
  })

  it('D4 费用授权已撤销的项目：自动确认被拒，零任务，回退到待确认卡片', async () => {
    const { store, projectId } = setup()
    revokeCostAuthorization(store, projectId, 'CEO 关闭自动花费')
    const tool = autoConfirmTool(store, projectId)
    const receipt = await tool.execute(planProposalEnvelope(projectId, [planItem('a')]))

    expect(store.listTasks(projectId)).toHaveLength(0)
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM plan_confirmations').get()).toMatchObject({ n: 0 })
    const message = planMessages(store, projectId)[0]!
    const token = message.plan!.previewToken
    expect(getPlanPreviewState(store, token).status).toBe('pending')
    expect(message.actions.map((action) => action.type)).toContain('confirm_plan')
    expect(store.getBotState(projectId)?.pendingPlanToken).toBe(token)
    expect(receipt.data).toMatchObject({ autoConfirmed: false, blockedBy: 'confirm_rejected' })
  })

  it('D5 项目暂停：propose_plan 不执行，回执 approval_required', async () => {
    const { store, projectId } = setup()
    const settings = getManagerSettings(store, projectId)
    const tool = createManagerActionTool({
      store,
      projectId,
      policy: settings.policy,
      paused: true
    })
    const receipt = await tool.execute(planProposalEnvelope(projectId, [planItem('a')]))
    expect(receipt.status).toBe('approval_required')
    expect(receipt.reason).toContain('项目已暂停')
    expect(store.listTasks(projectId)).toHaveLength(0)
    expect(planMessages(store, projectId)).toHaveLength(0)
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM plan_previews').get()).toMatchObject({ n: 0 })
  })

  it('D6 没有自动执行器的非发布任务：自动确认后产生「需要人工完成」的卡片，不自动执行', async () => {
    const { store, projectId } = setup()
    const tool = autoConfirmTool(store, projectId)
    const receipt = await tool.execute(
      planProposalEnvelope(projectId, [
        planItem('manual', { execution: humanExecution(), title: '人工盘点库存' })
      ])
    )
    expect(receipt.status).toBe('applied')
    expect(store.listTasks(projectId)).toHaveLength(1)

    let ran = 0
    await runWorkflowLoop({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: currentTempDir(),
      projectId,
      runTask: async () => {
        ran += 1
        throw new Error('人工任务不应进入自动执行')
      },
      isCancelled: () => false,
      failureCounts: new Map()
    })
    expect(ran).toBe(0)
    // 人工步骤完成前任务一直是 todo，卡片指出需要人工完成
    expect(store.listTasks(projectId)[0]!.status).toBe('todo')
    const cards = store.listBotMessages(projectId).filter((message) => message.kind === 'needs_you')
    expect(cards.some((message) => message.text.includes('需要人工完成'))).toBe(true)
    expect(cards.some((message) => message.text.includes('尚未接入自动执行器'))).toBe(true)
  })
})

// ==================== F. 防欺骗（计划类宣称） ====================

const PLAN_CLAIM_REPLY = '计划已确认，已创建 3 个任务，开始执行。'

function runnerCliSequence(turns: ManagerTurn[]): typeof runStructuredCli {
  let index = 0
  return (async () => {
    const turn = turns[Math.min(index, turns.length - 1)]
    index += 1
    return { data: turn, modelUsed: 'test-model' }
  }) as unknown as typeof runStructuredCli
}

function planProposalAction(actionId: string, summary: string, items: ManagerPlanItem[]) {
  return {
    actionId,
    targetRef: '',
    expectedVersion: 0,
    reason: '拆解任务',
    action: { kind: 'propose_plan' as const, payload: { summary, items } }
  }
}

describe('F 计划类宣称的宿主核对', () => {
  it('F1 开关关闭且宣称已开始：消息末尾追加核对说明，审计一条', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { policy: { autoConfirmPlan: false } })
    const runner = createManagerTurnRunner({
      store,
      dataDir: currentTempDir(),
      cliRunnerOverride: runnerCliSequence([
        {
          reply: PLAN_CLAIM_REPLY,
          actions: [{ ...planProposalAction('plan-f1', 'F1 计划', [planItem('a')]), targetRef: projectId }]
        },
        // 第二次模型调用不再提交动作，回合正常结束
        { reply: PLAN_CLAIM_REPLY }
      ])
    })
    const { message } = await runner.run({ projectId, text: '帮我做三张海报', binding: BINDING })
    // 回执事实栏（V1.5 回执事实栏 §5）：本回合有动作回执时叙述后面多出【本回合宿主记录】一段；
    // 停在计划卡等 CEO 的 propose_plan 回执按 applied 记，事实行写「已生效」加宿主原因（预览 id 动态，钉前后缀）
    expect(message.text.startsWith(`${PLAN_CLAIM_REPLY}\n\n【本回合宿主记录】\n- propose_plan → ${projectId}：等你确认（已生成计划预览 plan_`)).toBe(true)
    expect(message.text.endsWith(`，创建时等待 CEO 确认，当前状态请查看计划卡片）\n\n${PLAN_CLAIM_HOST_NOTE}`)).toBe(true)
    const rows = planClaimAudits(store, projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actor: 'host', decision: 'blocked', eventType: 'manager_plan_claim_unbacked' })
    const metadata = JSON.parse(rows[0]!.metadataJson ?? '{}')
    expect(metadata.actionIds).toEqual(['plan-f1'])
    expect(metadata.blockedBys).toEqual(['switch_off'])
    expect(metadata.previewTokens).toHaveLength(1)
  })

  it('F2 自动确认被拒且宣称已开始：追加核对说明', async () => {
    const { store, projectId } = setup()
    const sku = store.createSku({ projectId, code: 'SKU-F2', name: 'F2 商品', tier: 'S' })
    const drift = new PreviewThenDriftStore(join(currentTempDir(), 'ade.sqlite'))
    fileStores.push(drift)
    drift.driftSkuGone = true
    const runner = createManagerTurnRunner({
      store: drift,
      dataDir: currentTempDir(),
      cliRunnerOverride: runnerCliSequence([
        {
          reply: PLAN_CLAIM_REPLY,
          actions: [
            {
              ...planProposalAction('plan-f2', 'F2 计划', [
                planItem('a', { skuId: sku.id, skuCode: sku.code })
              ]),
              targetRef: projectId
            }
          ]
        },
        { reply: PLAN_CLAIM_REPLY }
      ])
    })
    const { message, result } = await runner.run({ projectId, text: '帮我做三张海报', binding: BINDING })
    const planReceipt = result.receipts.find((receipt) => receipt.data !== undefined)
    expect(planReceipt?.data).toMatchObject({ autoConfirmed: false, blockedBy: 'confirm_rejected' })
    // 回执事实栏（V1.5 回执事实栏 §5）：自动确认被拒的回执仍按 applied 记，事实行写「已生效」加宿主原因
    expect(message.text).toContain(`${PLAN_CLAIM_REPLY}\n\n【本回合宿主记录】\n- propose_plan → ${projectId}：等你确认（计划未能自动确认（`)
    expect(message.text).toContain('SKU 超出所选范围')
    expect(planReceipt?.reason).toContain('没有创建任务，也没有派工')
    expect(message.text.endsWith(`等待 CEO 处理；可修正后重新提交计划）\n\n${PLAN_CLAIM_HOST_NOTE}`)).toBe(true)
    expect(planClaimAudits(drift, projectId)).toHaveLength(1)
    const metadata = JSON.parse(planClaimAudits(drift, projectId)[0]!.metadataJson ?? '{}')
    expect(metadata.blockedBys).toEqual(['confirm_rejected'])
  })

  it('F3 自动确认成功且宣称已开始：不追加、无审计', async () => {
    const { store, projectId } = setup()
    const runner = createManagerTurnRunner({
      store,
      dataDir: currentTempDir(),
      cliRunnerOverride: runnerCliSequence([
        {
          reply: PLAN_CLAIM_REPLY,
          actions: [{ ...planProposalAction('plan-f3', 'F3 计划', [planItem('a')]), targetRef: projectId }]
        },
        { reply: PLAN_CLAIM_REPLY }
      ])
    })
    const { message } = await runner.run({ projectId, text: '帮我做三张海报', binding: BINDING })
    // 回执事实栏（V1.5 回执事实栏 §5）：自动确认成功的回执行写「已生效」加宿主原因（预览与消息 id 动态，钉前后缀）
    expect(message.text.startsWith(`${PLAN_CLAIM_REPLY}\n\n【本回合宿主记录】\n- propose_plan → ${projectId}：已生效（计划已自动确认并开始执行：预览 plan_`)).toBe(true)
    expect(message.text.endsWith('，创建 1 个任务。CEO 可随时查看计划或在任务卡上取消）')).toBe(true)
    expect(message.text).not.toContain('【宿主核对】')
    expect(planClaimAudits(store, projectId)).toHaveLength(0)
    expect(store.listTasks(projectId)).toHaveLength(1)
  })

  it('F4 开关关闭但回复里没有计划类宣称：不追加', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { policy: { autoConfirmPlan: false } })
    const runner = createManagerTurnRunner({
      store,
      dataDir: currentTempDir(),
      cliRunnerOverride: runnerCliSequence([
        {
          reply: '计划卡片已发出，等你在计划卡片上确认后再开工。',
          actions: [{ ...planProposalAction('plan-f4', 'F4 计划', [planItem('a')]), targetRef: projectId }]
        },
        { reply: '计划卡片已发出，等你在计划卡片上确认后再开工。' }
      ])
    })
    const { message } = await runner.run({ projectId, text: '帮我做三张海报', binding: BINDING })
    // 回执事实栏（V1.5 回执事实栏 §5）：本回合有动作回执时叙述后面多出【本回合宿主记录】一段，无核对说明
    expect(message.text.startsWith(`计划卡片已发出，等你在计划卡片上确认后再开工。\n\n【本回合宿主记录】\n- propose_plan → ${projectId}：等你确认（已生成计划预览 plan_`)).toBe(true)
    expect(message.text.endsWith('，创建时等待 CEO 确认，当前状态请查看计划卡片）')).toBe(true)
    expect(message.text).not.toContain('【宿主核对】')
    expect(planClaimAudits(store, projectId)).toHaveLength(0)
  })

  it('F5 成员宣称与计划宣称同时出现且都没有回执：两条说明都追加，成员的在前', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { policy: { autoConfirmPlan: false } })
    const reply = '已创建用于视频分析的子 Agent。计划已确认并开始执行。'
    const runner = createManagerTurnRunner({
      store,
      dataDir: currentTempDir(),
      cliRunnerOverride: runnerCliSequence([
        {
          reply,
          actions: [{ ...planProposalAction('plan-f5', 'F5 计划', [planItem('a')]), targetRef: projectId }]
        },
        { reply }
      ])
    })
    const { message } = await runner.run({ projectId, text: '建一个剪辑 Agent 然后开工', binding: BINDING })
    const memberAt = message.text.indexOf(MEMBER_CLAIM_HOST_NOTE)
    const planAt = message.text.indexOf(PLAN_CLAIM_HOST_NOTE)
    expect(memberAt).toBeGreaterThan(0)
    expect(planAt).toBeGreaterThan(memberAt)
    expect(message.text.startsWith(`${reply}\n\n`)).toBe(true)
    expect(planClaimAudits(store, projectId)).toHaveLength(1)
  })
})
