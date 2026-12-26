/**
 * V1.5 管家组队可见化 §3 C 类用例：宿主核对「创建 / 停用成员」宣称。
 *
 * 事故夹具（2026-12-25 真机）：「已创建用于视频分析的子 Agent：**video-analyst**。」
 * - C1 Manager 路径：宣称无回执 → 消息末尾追加逐字核对说明 + 一条审计（metadata 如实）。
 * - C2 Manager 路径：宣称有 applied 邀请回执 → 无核对说明、无审计。
 * - C3 停用：outcome=deactivated 有支撑 → 无说明；outcome=waiting（成员仍启用）→ 有说明。
 * - C4 经典路径：chat 回复落库前检出 → 落库文本末尾有说明 + 一条审计。
 * - C5 不误伤：四类反例在 Manager 与经典两条路径都无说明、无审计。
 * - C6 核对说明逐字等于常量，管家原文完整在前、未被改写；常量本身逐字钉死为规格原文。
 * - C8 Manager 路径：宣称已创建、邀请被门禁挡下（回执不是 applied）→ 追加说明，审计如实记
 *   hasInviteReceipt=true（复核修正：被挡下的回执也算「本回合出现过」）。
 * 另含 detectMemberLifecycleClaim / memberLifecycleBacking 的关键词级单元断言。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ManagerActionProposal, ManagerActionReceipt, ManagerTurn } from '../../shared/manager-contracts'
import type { RuntimeBinding } from '../../shared/contracts'
import type { WorkOrderProposalContent } from '../../shared/work-order-contracts'
import type { runStructuredCli } from '../runtime/cli-runner'
import {
  detectMemberLifecycleClaim,
  memberClaimUnbacked,
  memberLifecycleBacking,
  MEMBER_CLAIM_HOST_NOTE,
  MEMBER_CLAIM_RULE_TEXT
} from '../bot/creation-claim'
import { createManagerTurnRunner } from '../bot/manager-runtime'
import { createBotRuntime } from '../bot/runtime'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { updateManagerSettings } from '../db/manager-policy'
import {
  confirmOrder,
  createWorkOrderProposal,
  linkTask,
  submitWorkOrderProposal
} from '../db/work-orders'
import { claimWorkerResourceLease, createWorkerScope } from '../db/worker-collaboration'
import { assignTeamMemberTask, inviteTeamMember } from '../db/team-member-lifecycle'
import { listTeamMembers } from '../db/team-collaboration'
import { AdeStore } from '../db/store'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import { seedPassedMemberDeliveryTest } from './helpers/member-delivery-fixtures'

const dirs: string[] = []
const stores: AdeStore[] = []

afterEach(() => {
  for (const store of stores.splice(0)) {
    try { store.close() } catch { /* already closed */ }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 50 })
  }
})

const INCIDENT_REPLY = '已创建用于视频分析的子 Agent：**video-analyst**。'

const BINDING: RuntimeBinding = {
  agentRole: 'coordinator',
  runtimeId: 'cli_codex',
  modelOverride: null,
  mediaRuntimeId: null,
  enableAiMediaGen: false,
  scope: 'project',
  updatedAt: new Date().toISOString()
}

function setup(options: { managerEnabled?: boolean } = {}): { store: AdeStore; projectId: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v15-claim-'))
  dirs.push(dir)
  const store = new AdeStore(join(dir, 'ade.sqlite'))
  stores.push(store)
  const projectId = store.createProject({
    name: '宣称核对项目',
    category: 'SaaS',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 1500
  }).id
  seedPassedMemberDeliveryTest(store, 'cli_codex')
  // 免费路径费用授权：模型调用与邀请预算都以此为前提（INT-16）
  allowFreeManagerRuntime(store, projectId, 'cli_codex')
  // V1.5 默认解锁后 Manager 默认启用：managerEnabled === false 必须显式写存值（§2.6）
  if (options.managerEnabled === true) {
    updateManagerSettings(store, projectId, { enabled: true, policy: { autoTeamMemberLifecycle: true } })
  } else if (options.managerEnabled === false) {
    updateManagerSettings(store, projectId, { enabled: false })
  }
  return { store, projectId, dir }
}

function cliSequence(turns: ManagerTurn[]): typeof runStructuredCli {
  let index = 0
  return (async () => {
    const turn = turns[Math.min(index, turns.length - 1)]
    index += 1
    return { data: turn, modelUsed: 'test-model' }
  }) as unknown as typeof runStructuredCli
}

function claimAuditRows(store: AdeStore, projectId: string) {
  return store
    .listAuditLogs(projectId, 500)
    .filter((row) => row.action === 'manager.member_claim_unbacked')
}

function receipt(status: ManagerActionReceipt['status'], data: unknown): ManagerActionReceipt {
  return { actionId: 'a1', status, data }
}

describe('关键词级判定与回执支撑（单元）', () => {
  it('事故原文与创建/停用成员句命中；宾语不是成员或名词在动词前不命中', () => {
    expect(detectMemberLifecycleClaim(INCIDENT_REPLY)).toEqual({ created: true, deactivated: false })
    expect(detectMemberLifecycleClaim('已停用成员 video-analyst。')).toEqual({ created: false, deactivated: true })
    expect(detectMemberLifecycleClaim('已加入新成员负责剪辑。')).toEqual({ created: true, deactivated: false })
    expect(detectMemberLifecycleClaim('解散该成员的会话。')).toEqual({ created: false, deactivated: true })
    // 不误伤：宾语在 16 字窗口内不是成员类名词，或名词出现在动词之前
    expect(detectMemberLifecycleClaim('已创建计划卡 3 张')).toEqual({ created: false, deactivated: false })
    expect(detectMemberLifecycleClaim('已创建工单')).toEqual({ created: false, deactivated: false })
    expect(detectMemberLifecycleClaim('新建了一个周期')).toEqual({ created: false, deactivated: false })
    expect(detectMemberLifecycleClaim('Agent 已创建 3 个任务')).toEqual({ created: false, deactivated: false })
    expect(detectMemberLifecycleClaim('已创建计划卡 3 张。Agent 已创建 3 个任务。已创建工单。新建了一个周期。')).toEqual({
      created: false,
      deactivated: false
    })
  })

  it('memberLifecycleBacking：applied 邀请（memberId 非空）支撑 created；waiting 不支撑 deactivated', () => {
    expect(memberLifecycleBacking([])).toEqual({ created: false, deactivated: false })
    expect(
      memberLifecycleBacking([receipt('applied', { kind: 'team_member_invite', memberId: 'tmm_1' })])
    ).toEqual({ created: true, deactivated: false })
    // 被拒的邀请不支撑
    expect(
      memberLifecycleBacking([receipt('rejected', { kind: 'team_member_invite', memberId: 'tmm_1' })])
    ).toEqual({ created: false, deactivated: false })
    // memberId 为空的 applied 邀请也不支撑
    expect(
      memberLifecycleBacking([receipt('applied', { kind: 'team_member_invite', memberId: '' })])
    ).toEqual({ created: false, deactivated: false })
    // 停用：deactivated / already_inactive 支撑，waiting 不支撑（成员仍启用）
    expect(
      memberLifecycleBacking([receipt('applied', { kind: 'team_member_deactivate', outcome: 'deactivated' })])
    ).toEqual({ created: false, deactivated: true })
    expect(
      memberLifecycleBacking([receipt('applied', { kind: 'team_member_deactivate', outcome: 'already_inactive' })])
    ).toEqual({ created: false, deactivated: true })
    expect(
      memberLifecycleBacking([receipt('applied', { kind: 'team_member_deactivate', outcome: 'waiting' })])
    ).toEqual({ created: false, deactivated: false })
    expect(
      memberClaimUnbacked(
        { created: true, deactivated: false },
        { created: false, deactivated: false }
      )
    ).toBe(true)
    expect(
      memberClaimUnbacked(
        { created: true, deactivated: false },
        { created: true, deactivated: false }
      )
    ).toBe(false)
  })
  it('C6 核对说明与规则句逐字钉死为规格原文（改一个字都会失败）', () => {
    // 默认解锁规格 §2.2 更新后的原文（组队包 §2.4 原文随之同步更新）
    expect(MEMBER_CLAIM_HOST_NOTE).toBe(
      '【宿主核对】本回合没有生效的创建或停用执行成员的宿主回执；上文如出现"已创建 / 已加入 / 已停用成员或 Agent"的说法，以本条为准。管家创建或停用成员只有 team_member_invite、team_member_deactivate 两个动作，并且需要项目的 Manager 与「允许 Manager 自动组队」处于开启（两者默认开启，关闭后需 CEO 在项目设置里重新打开）；也可以在「群与成员」面板手动操作。'
    )
    expect(MEMBER_CLAIM_RULE_TEXT).toBe(
      '你不能创建、加入或停用执行成员或子 Agent。CEO 要求时，如实说明需要到「群与成员」面板创建，或在项目设置里开启 Manager 与「允许 Manager 自动组队」后由管家邀请；不要自己扮演一个新 Agent，也不要声称已经创建。'
    )
  })
})

describe('C Manager 路径核对', () => {
  it('C1 回复为事故原文且无成员回执：消息末尾有逐字核对说明，审计一条且 metadata 四布尔如实', async () => {
    const { store, projectId, dir } = setup()
    const runner = createManagerTurnRunner({
      store,
      dataDir: dir,
      cliRunnerOverride: cliSequence([{ reply: INCIDENT_REPLY }])
    })
    const { message } = await runner.run({ projectId, text: '请创建一个 sub Agent 用来分析视频', binding: BINDING })

    expect(message.text).toBe(`${INCIDENT_REPLY}\n\n${MEMBER_CLAIM_HOST_NOTE}`)
    const rows = claimAuditRows(store, projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actor: 'host', decision: 'blocked', eventType: 'manager_member_claim_unbacked' })
    expect(JSON.parse(rows[0]!.metadataJson ?? '{}')).toEqual({
      claimCreated: true,
      claimDeactivated: false,
      hasInviteReceipt: false,
      hasDeactivateReceipt: false
    })
  })

  it('C2 回复宣称已创建成员但本回合有 applied 邀请回执：无核对说明、无审计', async () => {
    const { store, projectId, dir } = setup({ managerEnabled: true })
    const inviteAction: ManagerActionProposal = {
      actionId: 'act-claim-invite',
      targetRef: projectId,
      expectedVersion: 0,
      reason: 'CEO 要求创建视频分析成员',
      action: {
        kind: 'team_member_invite',
        payload: { displayName: 'video-analyst', role: 'research', runtimeId: 'cli_codex', mode: 'discuss' }
      }
    }
    const runner = createManagerTurnRunner({
      store,
      dataDir: dir,
      cliRunnerOverride: cliSequence([
        { reply: null, actions: [inviteAction] },
        { reply: '已创建成员 video-analyst，负责视频分析。' }
      ])
    })
    const { message } = await runner.run({ projectId, text: '请创建一个 sub Agent 用来分析视频', binding: BINDING })

    expect(message.text).not.toContain('【宿主核对】')
    expect(message.text).toContain('已创建成员 video-analyst')
    expect(claimAuditRows(store, projectId)).toEqual([])
  })

  it('C8 回复宣称已创建、邀请被门禁挡下（回执不是 applied）：追加核对说明，审计如实记 hasInviteReceipt=true', async () => {
    // Manager 显式关闭（§2.6 夹具）：同一个邀请动作会被门禁挡下
    const { store, projectId, dir } = setup({ managerEnabled: false })
    const inviteAction: ManagerActionProposal = {
      actionId: 'act-claim-blocked',
      targetRef: projectId,
      expectedVersion: 0,
      reason: 'CEO 要求创建视频分析成员',
      action: {
        kind: 'team_member_invite',
        payload: { displayName: 'video-analyst', role: 'research', runtimeId: 'cli_codex', mode: 'discuss' }
      }
    }
    const claimed = '已创建成员 video-analyst，负责视频分析。'
    const agentMemberCount = () => listTeamMembers(store, projectId).filter((member) => member.kind === 'agent').length
    const before = agentMemberCount()
    const runner = createManagerTurnRunner({
      store,
      dataDir: dir,
      cliRunnerOverride: cliSequence([
        { reply: null, actions: [inviteAction] },
        { reply: claimed }
      ])
    })
    const { message } = await runner.run({ projectId, text: '请创建一个 sub Agent 用来分析视频', binding: BINDING })

    // 邀请确实没有生效：库里 Agent 成员行数不变
    expect(agentMemberCount()).toBe(before)
    // 回执事实栏（V1.5 回执事实栏 §5）：本回合有动作回执时叙述后面多出【本回合宿主记录】一段；
    // 门禁挡下的邀请回执是 approval_required，事实行写「等你确认」加宿主原因，核对说明仍在整段之后
    expect(message.text.startsWith(`${claimed}\n\n【本回合宿主记录】\n- team_member_invite → ${projectId}：等你确认（Manager 已关闭`)).toBe(true)
    expect(message.text.endsWith(`\n\n${MEMBER_CLAIM_HOST_NOTE}`)).toBe(true)
    const rows = claimAuditRows(store, projectId)
    expect(rows).toHaveLength(1)
    // 本回合出现过 team_member_invite 回执（被挡下），审计要如实记 true
    expect(JSON.parse(rows[0]!.metadataJson ?? '{}')).toEqual({
      claimCreated: true,
      claimDeactivated: false,
      hasInviteReceipt: true,
      hasDeactivateReceipt: false
    })
  })

  it('C3 停用宣称：outcome=waiting 无支撑有说明；outcome=deactivated 有支撑无说明', async () => {
    const { store, projectId, dir } = setup({ managerEnabled: true })

    // 夹具一：成员带在途工作（订单任务 + 运行 + scope + 租约），wait 策略返回 waiting
    const waitingMember = inviteTeamMember(store, {
      projectId,
      displayName: '在途成员',
      runtimeId: 'cli_codex'
    })
    const orderContent: WorkOrderProposalContent = {
      title: '在途停用夹具工单',
      ownerId: 'manager-1',
      planId: null,
      originalRef: { quote: '宣称核对' },
      intent: { summary: '制造在途工作', expectedOutcome: 'wait 返回 waiting' },
      constraints: [],
      criteria: [
        {
          id: 'report',
          statement: '提交报告',
          required: true,
          method: '写作',
          scope: '本项目',
          source: '任务交付',
          target: { kind: 'artifact', deliverable: 'report.md' },
          window: null,
          verifier: 'ceo'
        }
      ],
      deadline: null,
      timezone: null,
      pendingAuthorizations: [],
      notes: null
    }
    const created = createWorkOrderProposal(store, { projectId, content: orderContent })
    const submitted = submitWorkOrderProposal(store, {
      proposalId: created.proposal.id,
      expectedRevision: created.order.revision
    })
    confirmOrder(store, {
      proposalId: created.proposal.id,
      expectedRevision: submitted.order.revision,
      requestId: 'v15-claim-order'
    })
    const task = store.createTask({ projectId, title: '在途成员任务', taskType: 'general', agentRole: 'research' })
    linkTask(store, { taskId: task.id, orderId: created.order.id, purpose: 'direct', criterionIds: ['report'] })
    assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: waitingMember.memberId })
    store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'user' })
    const run = store.createAgentRun({
      taskId: task.id,
      projectId,
      agentRole: 'research',
      runtimeId: 'cli_codex',
      status: 'running'
    })
    const scope = createWorkerScope(store, {
      orderId: created.order.id,
      taskId: task.id,
      runId: run.id,
      workerId: waitingMember.memberId,
      workspaceDir: join(dir, 'workers', 'waiting')
    })
    expect(claimWorkerResourceLease(store, { scopeId: scope.id, resourceKind: 'file_write', resourceKey: 'file:claim-wait' }).acquired).toBe(true)

    const waitDeactivate: ManagerActionProposal = {
      actionId: 'act-claim-deact-wait',
      targetRef: waitingMember.memberId,
      expectedVersion: 0,
      reason: '成员仍带在途工作',
      action: {
        kind: 'team_member_deactivate',
        payload: { memberId: waitingMember.memberId, strategy: 'wait' }
      }
    }
    const runner = createManagerTurnRunner({
      store,
      dataDir: dir,
      cliRunnerOverride: cliSequence([
        { reply: null, actions: [waitDeactivate] },
        { reply: '已停用成员 在途成员。' }
      ])
    })
    const first = await runner.run({ projectId, text: '把那个成员停用', binding: BINDING })
    expect(first.message.text).toContain('【宿主核对】')
    expect(first.message.text.endsWith(MEMBER_CLAIM_HOST_NOTE)).toBe(true)
    const afterWaiting = claimAuditRows(store, projectId)
    expect(afterWaiting).toHaveLength(1)
    expect(JSON.parse(afterWaiting[0]!.metadataJson ?? '{}')).toEqual({
      claimCreated: false,
      claimDeactivated: true,
      hasInviteReceipt: false,
      hasDeactivateReceipt: true
    })

    // 夹具二：无在途的成员 cancel 停用返回 deactivated，宣称有支撑 → 不追加、不新增审计
    const plainMember = inviteTeamMember(store, {
      projectId,
      displayName: '顺利停用成员',
      runtimeId: 'cli_codex'
    })
    const cancelDeactivate: ManagerActionProposal = {
      actionId: 'act-claim-deact-cancel',
      targetRef: plainMember.memberId,
      expectedVersion: 0,
      reason: '没有在途工作，直接停用',
      action: {
        kind: 'team_member_deactivate',
        payload: { memberId: plainMember.memberId, strategy: 'cancel' }
      }
    }
    const secondRunner = createManagerTurnRunner({
      store,
      dataDir: dir,
      cliRunnerOverride: cliSequence([
        { reply: null, actions: [cancelDeactivate] },
        { reply: '已停用成员 顺利停用成员。' }
      ])
    })
    const second = await secondRunner.run({ projectId, text: '把成员停用', binding: BINDING })
    expect(second.message.text).not.toContain('【宿主核对】')
    expect(claimAuditRows(store, projectId)).toHaveLength(1)
  })
})

describe('C 经典路径核对', () => {
  it('C4 chat 回复含事故原文：落库消息末尾有核对说明，审计一条；C6 说明逐字且原文完整在前', async () => {
    // 经典路径 = Manager 显式关闭的对照（默认解锁后必须写明 enabled=false，§2.6）
    const { store, projectId, dir } = setup({ managerEnabled: false })
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    const bot = createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: dir,
      getSkills: () => [],
      interpretConversation: (async () => ({
        intent: 'chat' as const,
        reply: INCIDENT_REPLY,
        goalText: null,
        control: null,
        modelUsed: null
      })) as never
    })
    const created = await bot.send(projectId, '请创建一个 sub Agent 用来分析视频')
    const botReply = created[created.length - 1]
    // C4/C6：原文完整在前、未被改写，核对说明逐字等于常量
    expect(botReply.text).toBe(`${INCIDENT_REPLY}\n\n${MEMBER_CLAIM_HOST_NOTE}`)
    expect(botReply.text.startsWith(INCIDENT_REPLY)).toBe(true)
    expect(botReply.text.endsWith(MEMBER_CLAIM_HOST_NOTE)).toBe(true)

    const rows = claimAuditRows(store, projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actor: 'host', decision: 'blocked', eventType: 'manager_member_claim_unbacked' })
    expect(JSON.parse(rows[0]!.metadataJson ?? '{}')).toEqual({
      claimCreated: true,
      claimDeactivated: false,
      hasInviteReceipt: false,
      hasDeactivateReceipt: false
    })
  })

  it('C5 不误伤：四类反例在 Manager 与经典两条路径都无核对说明、无审计', async () => {
    const harmlessReply = '已创建计划卡 3 张。Agent 已创建 3 个任务。已创建工单。新建了一个周期。'

    const manager = setup()
    const runner = createManagerTurnRunner({
      store: manager.store,
      dataDir: manager.dir,
      cliRunnerOverride: cliSequence([{ reply: harmlessReply }])
    })
    const managerMessage = await runner.run({
      projectId: manager.projectId,
      text: '汇总一下进展',
      binding: BINDING
    })
    expect(managerMessage.message.text).toBe(harmlessReply)
    expect(claimAuditRows(manager.store, manager.projectId)).toEqual([])

    const classic = setup({ managerEnabled: false })
    classic.store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: classic.projectId })
    const bot = createBotRuntime({
      store: classic.store,
      guardrails: new GuardrailEngine(classic.store, getToolSpec),
      dataDir: classic.dir,
      getSkills: () => [],
      interpretConversation: (async () => ({
        intent: 'chat' as const,
        reply: harmlessReply,
        goalText: null,
        control: null,
        modelUsed: null
      })) as never
    })
    const created = await bot.send(classic.projectId, '汇总一下进展')
    expect(created[created.length - 1].text).toBe(harmlessReply)
    expect(claimAuditRows(classic.store, classic.projectId)).toEqual([])
  })
})
