/**
 * INT-14 / UX-01 / UX-02 的 runtime / actions 回执与反例。
 *
 * 授权前提：这些测试不调用真实 CLI、不驱动 Manager 模型回合（Manager 设置保持默认关闭），
 * planAsync 注入的是宿主确定性计划构建器 buildPlanPreviewFromManagerProposal；
 * bot.act / bot.regeneratePlan 都是 CEO 直接发起的本地宿主动作，不经过费用门禁，
 * 所以不需要 allowFreeManagerRuntime。任务执行器被替换成不返回的 Promise，测试只断言
 * 创建回执与调度入口，不声称任务真实执行。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { BotMessage, PlanPreview } from '../../shared/contracts'
import type { ManagerPlanItem } from '../../shared/manager-contracts'
import { applyBotActionWithOutcome, type BotActionContext } from '../bot/actions'
import { buildAction } from '../bot/messages'
import { createBotRuntime } from '../bot/runtime'
import { buildPlanPreviewFromManagerProposal } from '../coordinator/manager-plan-preview'
import { confirmPlan } from '../coordinator/planner'
import { getPlanPreviewState } from '../db/plan-previews'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-plan-runtime-'))
  tempDirs.push(dir)
  return dir
}

function genericExecution(): Record<string, unknown> {
  return {
    mode: 'agent',
    executorId: 'generic_agent',
    runtimeId: 'cli_codex',
    inputArtifactIds: [],
    expectedOutputs: [{ key: 'report', kind: 'document', required: true, acceptanceCriteria: [] }]
  }
}

function baseItem(overrides: Record<string, unknown> = {}): ManagerPlanItem {
  return {
    key: 'report',
    title: '整理公开资料',
    deliverable: '一份调研报告',
    description: '整理公开资料形成调研报告',
    taskType: 'research',
    agentRole: 'research',
    accountTrackId: null,
    skuId: null,
    skills: [],
    estimatedCostUsd: 0,
    requiresHumanConfirm: false,
    humanConfirmNote: null,
    dependsOnKey: null,
    execution: genericExecution(),
    ...overrides
  } as unknown as ManagerPlanItem
}

function setupProject(store: AdeStore, name = '运行时计划'): string {
  const project = store.createProject({
    name,
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: project.id })
  store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex', projectId: project.id })
  return project.id
}

function buildPreview(
  store: AdeStore,
  projectId: string,
  items: ManagerPlanItem[],
  prompt = '整理一份公开资料调研报告'
): PlanPreview {
  return buildPlanPreviewFromManagerProposal({
    store,
    projectId,
    proposal: { summary: '运行时测试计划', items },
    prompt
  })
}

function postPlanMessage(store: AdeStore, projectId: string, preview: PlanPreview): BotMessage {
  const message = store.createBotMessage({
    projectId,
    role: 'bot',
    kind: 'plan',
    text: preview.summary,
    plan: preview,
    actions: [buildAction({ type: 'confirm_plan', label: '确认并开始执行', recommended: true })]
  })
  store.setBotPendingPlanToken(projectId, preview.previewToken)
  return message
}

function makeCtx(
  store: AdeStore,
  options: { startWorkflow?: (projectId: string) => void; dataDir?: string } = {}
): BotActionContext {
  return {
    store,
    guardrails: new GuardrailEngine(store, getToolSpec),
    dataDir: options.dataDir ?? makeTempDir(),
    runTask: async () => {
      throw new Error('本测试不应真正派发任务')
    },
    startWorkflow: options.startWorkflow ?? (() => undefined),
    resetTaskFailures: () => undefined
  }
}

function makeBot(
  store: AdeStore,
  dataDir: string,
  planAsync: (projectId: string, text: string) => Promise<PlanPreview>
) {
  return createBotRuntime({
    store,
    guardrails: new GuardrailEngine(store, getToolSpec),
    dataDir,
    getSkills: () => [],
    // 任务创建后的工作流只验证「已进入调度」，不宣称真实执行
    runTask: () => new Promise(() => undefined),
    planAsync
  })
}

async function waitUntil(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待条件超时')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('UX-01 确认失败可重试（不是 actedAt 已执行）', () => {
  it('校验失败：保留 pending 令牌与消息可重试性、记录类型化失败尝试、不创建任务；补齐 Runtime 后同一卡片确认成功', async () => {
    const store = new AdeStore(':memory:')
    const dataDir = makeTempDir()
    try {
      const projectId = setupProject(store)
      // G14：角色绑定驱动的草稿（runtimeId 不钉死），改绑 local_builtin 后预检与执行端一致拒绝
      const preview = buildPreview(store, projectId, [
        baseItem({ execution: { ...genericExecution(), runtimeId: null } })
      ])
      const message = postPlanMessage(store, projectId, preview)
      const bot = makeBot(store, dataDir, async () => preview)

      // 预览后撤掉 Runtime：INT-13 确认校验在 confirmPlan 里拦截
      store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'local_builtin', projectId })
      const failed = await bot.act(projectId, message.id, message.actions[0].id)
      expect(failed).toHaveLength(1)
      expect(failed[0].kind).toBe('needs_you')
      expect(failed[0].text).toContain('没有创建任务')
      expect(failed[0].text).toContain('RUNTIME_UNAVAILABLE')
      expect(store.listTasks(projectId)).toHaveLength(0)
      expect(store.getPlanConfirmation(preview.previewToken)).toBeNull()
      // 可重试：消息不标 actedAt、pending 令牌保留、失败回执已持久化
      expect(store.getBotMessage(message.id)?.actedAt).toBeNull()
      expect(store.getBotState(projectId)?.pendingPlanToken).toBe(preview.previewToken)
      const failedState = getPlanPreviewState(store, preview.previewToken)
      expect(failedState.status).toBe('pending')
      expect(failedState.confirmation).toBeNull()
      expect(failedState.lastFailure?.outcome).toBe('failed')
      expect(failedState.lastFailure?.issues[0]?.code).toBe('RUNTIME_UNAVAILABLE')
      expect(failedState.lastFailure?.issues[0]?.field).toBe('execution.runtimeId')
      expect(failedState.lastFailure?.createdTaskIds).toEqual([])

      // 补齐 Runtime 后同一张卡片原样重试
      store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex', projectId })
      const retried = await bot.act(projectId, message.id, message.actions[0].id)
      expect(retried.some((entry) => entry.text.includes('计划已确认'))).toBe(true)
      expect(store.listTasks(projectId)).toHaveLength(1)
      expect(store.getBotMessage(message.id)?.actedAt).toBeTruthy()
      const confirmedState = getPlanPreviewState(store, preview.previewToken)
      expect(confirmedState.status).toBe('confirmed')
      expect(confirmedState.confirmation?.outcome).toBe('confirmed')
      expect(confirmedState.confirmation?.createdTaskIds).toHaveLength(1)
      expect(confirmedState.lastFailure).toBeNull()
    } finally {
      store.close()
    }
  })
})

describe('UX-01 部分创建 / 零任务 / 调度失败', () => {
  it('部分跳过：回执如实显示已创建与跳过项，不再只说“计划已确认”', async () => {
    const store = new AdeStore(':memory:')
    const dataDir = makeTempDir()
    try {
      const projectId = setupProject(store)
      const account = store.createAccountTrack({
        projectId,
        name: '会暂停的账号',
        platform: 'tiktok',
        accountKind: 'tiktok_marketing',
        stage: 'selling'
      })
      const preview = buildPreview(store, projectId, [
        baseItem({ key: 'account-task', title: '账号任务', accountTrackId: account.id }),
        baseItem({ key: 'free-task', title: '无账号任务' })
      ])
      const message = postPlanMessage(store, projectId, preview)
      const bot = makeBot(store, dataDir, async () => preview)

      store.updateAccountStage(account.id, 'paused', '确认前暂停')
      const replies = await bot.act(projectId, message.id, message.actions[0].id)
      expect(replies[0]?.text).toContain('创建 1 个任务')
      expect(replies[0]?.text).toContain('跳过 1 项')
      expect(replies.some((entry) => entry.text.includes('调整'))).toBe(true)
      const state = getPlanPreviewState(store, preview.previewToken)
      expect(state.confirmation?.outcome).toBe('partial')
      expect(state.confirmation?.createdTaskIds).toHaveLength(1)
      expect(state.confirmation?.skipped.map((item) => item.key)).toEqual(['account-task'])
      expect(store.listTasks(projectId)).toHaveLength(1)
      expect(store.getBotMessage(message.id)?.actedAt).toBeTruthy()
    } finally {
      store.close()
    }
  })

  it('全部跳过：显示未创建任务（不是“已确认并执行”），确认记录存在且 taskIds 为空，不启动工作流', async () => {
    const store = new AdeStore(':memory:')
    const dataDir = makeTempDir()
    try {
      const projectId = setupProject(store)
      const account = store.createAccountTrack({
        projectId,
        name: '会暂停的账号',
        platform: 'tiktok',
        accountKind: 'tiktok_marketing',
        stage: 'selling'
      })
      const preview = buildPreview(store, projectId, [
        baseItem({ key: 'only-account', title: '唯一账号任务', accountTrackId: account.id })
      ])
      const message = postPlanMessage(store, projectId, preview)
      const bot = makeBot(store, dataDir, async () => preview)
      store.updateAccountStage(account.id, 'paused', '确认前暂停')

      const replies = await bot.act(projectId, message.id, message.actions[0].id)
      expect(replies[0]?.text).toContain('没有创建任务')
      expect(replies[0]?.text).not.toContain('计划已确认')
      const state = getPlanPreviewState(store, preview.previewToken)
      expect(state.confirmation?.outcome).toBe('empty')
      expect(state.confirmation?.createdTaskIds).toEqual([])
      expect(state.confirmation?.skipped).toHaveLength(1)
      expect(store.listTasks(projectId)).toHaveLength(0)
      expect(store.getPlanConfirmation(preview.previewToken)?.taskIds).toEqual([])
      // 零任务不启动执行循环
      expect(bot.status(projectId).state).toBe('idle')
    } finally {
      store.close()
    }
  })

  it('调度失败与创建成功分开显示；重试调度只启动工作流，任务数/确认记录不变', async () => {
    const store = new AdeStore(':memory:')
    const dataDir = makeTempDir()
    try {
      const projectId = setupProject(store)
      const preview = buildPreview(store, projectId, [baseItem()])
      const message = postPlanMessage(store, projectId, preview)
      const starts: string[] = []
      const ctx = makeCtx(store, {
        dataDir,
        startWorkflow: (pid) => {
          starts.push(pid)
          throw new Error('注入的调度启动失败')
        }
      })
      const outcome = await applyBotActionWithOutcome(ctx, {
        projectId,
        message,
        action: message.actions[0]
      })
      expect(outcome.markActed).toBe(true)
      expect(outcome.messages[0]?.text).toContain('计划已确认')
      expect(outcome.messages.some((entry) => entry.text.includes('启动调度失败'))).toBe(true)
      expect(outcome.messages.some((entry) => entry.text.includes('注入的调度启动失败'))).toBe(true)
      expect(store.listTasks(projectId)).toHaveLength(1)
      expect(getPlanPreviewState(store, preview.previewToken).confirmation?.outcome).toBe('confirmed')
      expect(outcome.planConfirmation?.confirmation?.dispatch).toMatchObject({
        status: 'failed',
        error: '注入的调度启动失败'
      })
      expect(getPlanPreviewState(store, preview.previewToken).confirmation?.dispatch?.status).toBe('failed')

      // 另一个 runtime 重试调度：不再次进入 confirmPlan，不新增任务
      const bot = makeBot(store, dataDir, async () => preview)
      const retried = bot.retryPlanDispatch(projectId, preview.previewToken)
      expect(retried.confirmation?.dispatch?.status).toBe('scheduled')
      expect(store.listTasks(projectId)).toHaveLength(1)
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM plan_confirmations').get()).toMatchObject({ n: 1 })
      const again = bot.retryPlanDispatch(projectId, preview.previewToken)
      expect(again.confirmation?.dispatch?.status).toBe('scheduled')
      expect(store.listTasks(projectId)).toHaveLength(1)
      // 再次确认（迟到请求）也只返回同一组任务 ID
      const dedup = confirmPlan(store, { previewToken: preview.previewToken, projectId })
      expect(dedup.deduplicated).toBe(true)
      expect(dedup.createdTaskIds).toEqual(outcome.planConfirmation?.confirmation?.createdTaskIds)
      expect(store.listTasks(projectId)).toHaveLength(1)
    } finally {
      store.close()
    }
  })
})

describe('UX-01/UX-02 重复请求、旧卡重生成与回执真值', () => {
  it('双击（并发两次 bot.act）：只创建一组任务；第二次返回“已经确认过”，不回滚成功结果', async () => {
    const store = new AdeStore(':memory:')
    const dataDir = makeTempDir()
    try {
      const projectId = setupProject(store)
      const preview = buildPreview(store, projectId, [baseItem()])
      const message = postPlanMessage(store, projectId, preview)
      const bot = makeBot(store, dataDir, async () => preview)
      const [first, second] = await Promise.all([
        bot.act(projectId, message.id, message.actions[0].id),
        bot.act(projectId, message.id, message.actions[0].id)
      ])
      const combined = [...first, ...second].map((entry) => entry.text)
      expect(combined.some((text) => text.includes('计划已确认'))).toBe(true)
      expect(combined.some((text) => text.includes('已经确认过'))).toBe(true)
      expect(store.listTasks(projectId)).toHaveLength(1)
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM plan_confirmations').get()).toMatchObject({ n: 1 })
      expect(getPlanPreviewState(store, preview.previewToken).confirmation?.createdTaskIds).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('没有持久快照的旧卡：状态是 missing；基于原需求重新生成只产生新的待确认预览，不自动确认', async () => {
    const store = new AdeStore(':memory:')
    const dataDir = makeTempDir()
    try {
      const projectId = setupProject(store)
      const legacy: PlanPreview = {
        previewToken: 'plan_legacy_without_snapshot',
        projectId,
        prompt: '旧卡里的原话：整理一份公开资料调研报告',
        scope: {},
        summary: '历史计划卡片',
        items: [],
        totalEstimatedCostUsd: 0,
        accountStageSnapshot: {},
        warnings: [],
        okrDraft: null,
        createdAt: new Date().toISOString()
      }
      const legacyMessage = postPlanMessage(store, projectId, legacy)
      store.markBotMessageActed(legacyMessage.id)
      const legacyState = getPlanPreviewState(store, legacy.previewToken)
      expect(legacyState.status).toBe('missing')
      expect(legacyState.confirmation).toBeNull()

      let seenPrompt = ''
      const bot = makeBot(store, dataDir, async (pid, text) => {
        seenPrompt = text
        return buildPreview(store, pid, [baseItem({ key: 'regenerated', title: '重新生成的任务' })], text)
      })
      const thinking = await bot.regeneratePlan(projectId, legacy.prompt)
      expect(thinking[0]?.text).toContain('不会自动确认')
      await waitUntil(() => bot.status(projectId).state === 'idle')
      const newPlanMessage = store.listBotMessages(projectId).filter((entry) => entry.kind === 'plan').at(-1)!
      expect(newPlanMessage.id).not.toBe(legacyMessage.id)
      const newToken = newPlanMessage.plan!.previewToken
      expect(newToken).not.toBe(legacy.previewToken)
      expect(seenPrompt).toBe(legacy.prompt)
      expect(newPlanMessage.plan!.prompt).toBe(legacy.prompt)
      expect(newPlanMessage.actions.some((action) => action.type === 'confirm_plan')).toBe(true)
      // 重新生成不自动确认：没有任务、没有确认记录、新预览仍是 pending
      expect(store.listTasks(projectId)).toHaveLength(0)
      expect(store.getPlanConfirmation(newToken)).toBeNull()
      expect(getPlanPreviewState(store, newToken).status).toBe('pending')
      expect(store.getBotState(projectId)?.pendingPlanToken).toBe(newToken)
      // 旧卡仍没有可验证快照，不会被重新生成写成已确认
      expect(getPlanPreviewState(store, legacy.previewToken).status).toBe('missing')
    } finally {
      store.close()
    }
  })

  it('消息 actedAt 不能证明确认成功：有 actedAt 但无确认记录时仍是 pending；确认记录在而响应丢失时仍能读出任务', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = setupProject(store)
      const preview = buildPreview(store, projectId, [baseItem()])
      const message = postPlanMessage(store, projectId, preview)
      // 模拟旧版本：消息被标成已执行，但持久化预览还在待确认
      store.markBotMessageActed(message.id)
      expect(getPlanPreviewState(store, preview.previewToken)).toMatchObject({
        status: 'pending',
        confirmation: null
      })

      const confirmed = confirmPlan(store, { previewToken: preview.previewToken, projectId })
      // 模拟响应丢失 / 另一窗口已确认：消息的 actedAt 被清掉，但确认记录仍在
      store.db.prepare('UPDATE bot_messages SET acted_at = NULL WHERE id = ?').run(message.id)
      const state = getPlanPreviewState(store, preview.previewToken)
      expect(state.status).toBe('confirmed')
      expect(state.confirmation?.createdTaskIds).toEqual(confirmed.createdTaskIds)
      expect(state.confirmation?.outcome).toBe('confirmed')
    } finally {
      store.close()
    }
  })
})
