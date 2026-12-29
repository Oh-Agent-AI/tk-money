import { TeamDeliveryDispatchError } from '../db/team-deliveries'
import { registerInquiryProtocolProbe } from '../runtime/protocol-reverify'
import { enqueueDueInquiryFollowups } from '../bot/inquiry-followup'
import { admitManagerEventForDispatch } from '../scheduler/service'
/**
 * V1.5 管家自主运营 · 包 D（规格 §5.6 / §5.7）：请求义务状态机、失败再入、提示词注入与开场简报。
 *
 * 用例 E1–E4、E6、F1–F3、开场简报与受众过滤；每条断言实际落库副作用
 * （manager_request_obligations / manager_obligation_links / manager_events / member_work_turns / 提示词全文）。
 * 引擎状态用种数据（探测缓存替身 + 观测记录），不拉起真实 CLI。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeInfo } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import type { ManagerActionEnvelope, ManagerPolicy } from '../../shared/manager-contracts'
import { MEMBER_DELIVERY_CONTRACT_VERSION } from '../../shared/execution-contract'
import { computeEngineIdentityKey } from '../runtime/runtime-engine-identity'
import { createManagerActionTool } from '../bot/manager-executor'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { buildManagerPrompt } from '../bot/manager-runtime'
import { runWithTurnAudience } from '../bot/turn-audience'
import { createBotRuntime } from '../bot/runtime'
import { buildManagementContext, renderManagementContextAsText } from '../bot/management-context'
import { buildOpeningBrief, renderOpeningBrief } from '../bot/opening-brief'
import { renderManagerEventBatch } from '../bot/manager-events'
import { respondManagerDecision } from '../bot/manager-decisions'
import { updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, routeTeamSend, sendTeamMessage } from '../db/team-collaboration'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import {
  finishMemberWorkTurn,
  getMemberWorkTurn,
  memberTurnFinishedEventId,
  setMemberWorkDriver
} from '../db/member-work-turns'
import {
  ensureObligationForSourceMessage,
  getObligationById,
  getObligationBySourceMessage,
  listObligationLinks,
  recordObligationReply,
  syncObligationsForTask
} from '../db/manager-obligations'
import { enqueueManagerEvent, getManagerEvent } from '../db/manager-events'
import { saveRuntimeLiveTestObservation, saveRuntimeProtocolObservation } from '../db/runtime-setup'
import type { runStructuredCli } from '../runtime/cli-runner'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { allowFreeManagerRuntime } from './manager-cost-test-support'

// 探测缓存替身：档案只读这份快照；测试不拉起真实程序。
const cacheStub: { snapshot: { probedAt: string; runtimes: RuntimeInfo[] } | null } = { snapshot: null }

vi.mock('../runtime/cli-detector', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtime/cli-detector')>()
  return {
    ...actual,
    getCachedRuntimeDetection: vi.fn(() => cacheStub.snapshot),
    detectInstalledRuntimes: vi.fn(async () => ({
      probedAt: '2026-12-26T00:00:00.000Z',
      runtimes: cacheStub.snapshot?.runtimes ?? []
    }))
  }
})

const stores: AdeStore[] = []

beforeEach(() => {
  cacheStub.snapshot = null
})

afterEach(() => {
  setMemberWorkDriver(null)
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // 已关闭的 store 忽略
    }
  }
})

function newStore(): AdeStore {
  const store = new AdeStore(':memory:')
  stores.push(store)
  return store
}

function setupProject(name = '义务测试项目'): { store: AdeStore; projectId: string } {
  const store = newStore()
  const project = store.createProject({
    name,
    category: '玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  })
  ensureDefaultTeam(store, project.id)
  updateManagerSettings(store, project.id, { enabled: true })
  store.setRuntimeBinding({ projectId: project.id, agentRole: 'research', runtimeId: 'cli_codex' })
  store.setRuntimeBinding({ projectId: project.id, agentRole: 'coordinator', runtimeId: 'cli_codex' })
  allowFreeManagerRuntime(store, project.id, 'cli_codex')
  return { store, projectId: project.id }
}

function cacheInfo(overrides: Partial<RuntimeInfo> & { id: RuntimeInfo['id'] }): RuntimeInfo {
  return {
    label: overrides.label ?? `CLI ${overrides.id}`,
    category: 'brain',
    available: true,
    version: '1.0.0',
    resolvedPath: `/tmp/fake-${overrides.id}`,
    supportsNativeVideo: false,
    supportsStructuredSchema: false,
    supportsMediaGen: false,
    supportsCancel: true,
    authStatus: 'ready',
    note: 'ready note',
    lastRealRun: null,
    ...overrides
  }
}

function seedCache(...infos: RuntimeInfo[]): void {
  cacheStub.snapshot = { probedAt: '2026-12-26T08:00:00.000Z', runtimes: infos }
}

function engineIdentityOf(info: RuntimeInfo): string {
  return computeEngineIdentityKey({
    runtimeId: info.id,
    source: info.source ?? null,
    resolvedPath: info.resolvedPath,
    version: info.version,
    contentHash: info.engineContentHash ?? null
  })
}

function seedReadyRuntime(store: AdeStore): RuntimeInfo {
  const info = cacheInfo({ id: 'cli_codex' })
  seedCache(info)
  saveRuntimeProtocolObservation(store, 'cli_codex', {
    status: 'verified',
    detail: '零提示词协议握手通过。',
    verifiedAt: '2026-12-24T00:00:00.000Z',
    binaryPath: info.resolvedPath,
    version: info.version,
    engineIdentityKey: engineIdentityOf(info)
  })
  saveRuntimeLiveTestObservation(store, 'cli_codex', {
    status: 'passed',
    at: '2026-12-25T07:00:00.000Z',
    detail: null,
    binaryPath: info.resolvedPath,
    version: info.version,
    engineIdentityKey: engineIdentityOf(info),
    contractVersion: MEMBER_DELIVERY_CONTRACT_VERSION
  })
  return info
}

function addAgentMember(store: AdeStore, projectId: string, displayName: string): string {
  const result = inviteTeamMember(store, {
    projectId,
    displayName,
    role: 'research',
    responsibility: `${displayName}的职责`,
    runtimeId: 'cli_codex'
  })
  return result.memberId
}

function addTask(store: AdeStore, projectId: string, title: string) {
  return store.createTask({
    projectId,
    taskType: 'general',
    agentRole: 'research',
    title,
    execution: genericDocumentExecution()
  })
}

function policyFor(store: AdeStore, projectId: string, overrides: Partial<ManagerPolicy> = {}): ManagerPolicy {
  return updateManagerSettings(store, projectId, { enabled: true, policy: overrides }).policy
}

function createCeoMessage(
  store: AdeStore,
  projectId: string,
  text = '请给我个文案',
  options: { mentionIds?: string[]; audience?: 'team' | 'control' | 'private' } = {}
): string {
  const receipt = sendTeamMessage(store, {
    send: {
      projectId,
      clientRequestId: `ceo-${Math.random().toString(36).slice(2, 8)}`,
      operationKind: 'message',
      text,
      ...(options.mentionIds ? { mentionIds: options.mentionIds } : {}),
      ...(options.audience ? { audience: options.audience } : {})
    }
  })
  return receipt.messageId
}

function delegateEnvelope(
  projectId: string,
  input: {
    actionId: string
    memberId: string
    taskId?: string
    taskVersion?: number
    sourceMessageId?: string
    instruction?: string
    temporaryRuntimeId?: RuntimeInfo['id']
    retryOfTurnId?: string
    independentInquiry?: boolean
    expectedResult?: string
    replyToConversation?: boolean
  }
): ManagerActionEnvelope {
  return {
    actionId: input.actionId,
    projectId,
    targetRef: input.taskId ?? input.memberId,
    expectedVersion: input.taskId ? (input.taskVersion ?? 0) : 0,
    reason: '义务测试委派',
    action: {
      kind: 'delegate_member_work',
      payload: {
        memberId: input.memberId,
        ...(input.sourceMessageId !== undefined ? { sourceMessageId: input.sourceMessageId } : {}),
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        temporaryRuntimeId: input.temporaryRuntimeId,
        retryOfTurnId: input.retryOfTurnId,
        independentInquiry: input.independentInquiry,
        instruction: input.instruction ?? '写一条 30 秒口播文案',
        expectedResult: input.expectedResult ?? '一份可直接发布的文案',
        ...(input.replyToConversation !== undefined
          ? { replyToConversation: input.replyToConversation }
          : {})
      }
    }
  }
}

function teamRowsOfKind(store: AdeStore, projectId: string, sourceKinds: string[]) {
  const placeholders = sourceKinds.map(() => '?').join(', ')
  return store.db
    .prepare(
      `SELECT * FROM team_messages
        WHERE project_id = ? AND source_kind IN (${placeholders})
        ORDER BY seq ASC`
    )
    .all(projectId, ...sourceKinds) as Array<Record<string, unknown>>
}

function parseEventPayload(store: AdeStore, eventId: string): Record<string, unknown> | null {
  const event = getManagerEvent(store, eventId)
  if (!event) return null
  try {
    return JSON.parse(event.payloadJson) as Record<string, unknown>
  } catch {
    return null
  }
}

/** 驱动一次真实 CEO 群聊发言（routeTeamSend → Manager 回合），模型输出由 turns 依次提供。 */
function createTeamRuntime(
  store: AdeStore,
  dir: string,
  turns: unknown[],
  onModelCall?: (prompt: string) => void
) {
  let index = 0
  const prompts: string[] = []
  const bot = createBotRuntime({
    store,
    guardrails: new GuardrailEngine(store, getToolSpec),
    dataDir: dir,
    getSkills: () => [],
    cliRunnerOverride: (async (request: { prompt: string }) => {
      prompts.push(request.prompt)
      onModelCall?.(request.prompt)
      const data = turns[Math.min(index, turns.length - 1)]
      index += 1
      return { data, modelUsed: 'test-model' }
    }) as unknown as typeof runStructuredCli
  })
  return { bot, prompts }
}

async function sendCeoGroupMessage(
  store: AdeStore,
  dir: string,
  projectId: string,
  text: string,
  turns: unknown[],
  options: { mentionIds?: string[]; onModelCall?: (prompt: string) => void } = {}
) {
  const runtime = createTeamRuntime(store, dir, turns, options.onModelCall)
  const receipt = await routeTeamSend(store, runtime.bot, {
    projectId,
    clientRequestId: `group-${Math.random().toString(36).slice(2, 8)}`,
    operationKind: 'message',
    text,
    ...(options.mentionIds ? { mentionIds: options.mentionIds } : {}),
    requestReply: false
  })
  return { ...runtime, receipt }
}

// ==================== E. 请求义务与完成验证 ====================

describe('E 请求义务与完成验证', () => {
  it('E1 ceo_request 入队同流程建 open 义务：映射团队消息 id、source_event_id、指定成员、payload.obligationId', async () => {
    const { store, projectId } = setupProject('E1 项目')
    const memberId = addAgentMember(store, projectId, '文案写手')
    const observed: Array<{ state: string; sourceMessageId: string; sourceEventId: string | null; designatedMemberId: string | null; payload: Record<string, unknown> | null }> = []
    const { receipt, prompts } = await sendCeoGroupMessage(
      store,
      '/tmp',
      projectId,
      '@文案写手 请给我个文案',
      [{ reply: '收到，我看一下。', questions: [], actions: [] }],
      {
        mentionIds: [memberId],
        onModelCall: () => {
          const row = store.db
            .prepare('SELECT * FROM manager_request_obligations WHERE project_id = ?')
            .get(projectId) as Record<string, unknown> | undefined
          const event = store.db
            .prepare("SELECT event_id, payload_json FROM manager_events WHERE project_id = ? AND type = 'ceo_request'")
            .get(projectId) as { event_id?: string; payload_json?: string } | undefined
          let payload: Record<string, unknown> | null = null
          try {
            payload = event?.payload_json ? (JSON.parse(String(event.payload_json)) as Record<string, unknown>) : null
          } catch {
            payload = null
          }
          observed.push({
            state: String(row?.state ?? ''),
            sourceMessageId: String(row?.source_message_id ?? ''),
            sourceEventId: row?.source_event_id == null ? null : String(row.source_event_id),
            designatedMemberId: row?.designated_member_id == null ? null : String(row.designated_member_id),
            payload
          })
        }
      }
    )
    expect(prompts.length).toBeGreaterThan(0)
    expect(observed).toHaveLength(1)
    const atEnqueue = observed[0]!
    // 入队时义务是 open，source_message_id 是映射后的团队消息 id（不是 bot 用户消息 id）
    expect(atEnqueue.state).toBe('open')
    expect(receipt.messageId).toBeTruthy()
    expect(atEnqueue.sourceMessageId).toBe(receipt.messageId)
    expect(atEnqueue.sourceEventId).toMatch(/^ceo_request:/)
    expect(atEnqueue.designatedMemberId).toBe(memberId)
    expect(atEnqueue.payload?.obligationId).toBeTruthy()
    expect(atEnqueue.payload?.text).toContain('这条消息指定的成员')

    const obligation = getObligationBySourceMessage(store, projectId, receipt.messageId!)
    expect(obligation).toBeTruthy()
    expect(obligation).toMatchObject({
      projectId,
      sourceMessageId: receipt.messageId,
      sourceEventId: atEnqueue.sourceEventId,
      designatedMemberId: memberId
    })
    // 事件 payload 保留 { text } 并带 obligationId
    const eventId = obligation!.sourceEventId!
    expect(getManagerEvent(store, eventId)?.type).toBe('ceo_request')
    const payload = parseEventPayload(store, eventId)!
    expect(payload.obligationId).toBe(obligation!.id)
    expect(typeof payload.text).toBe('string')
    // 同一来源消息只建一行义务
    const count = store.db
      .prepare('SELECT COUNT(*) AS n FROM manager_request_obligations WHERE project_id = ?')
      .get(projectId) as { n?: number }
    expect(Number(count.n ?? 0)).toBe(1)
  })

  it('E2/E6 只回复无委派 → answered（写 replied_at，不算 satisfied），不进入【未完成的 CEO 请求】', async () => {
    const { store, projectId } = setupProject('E2 项目')
    const memberId = addAgentMember(store, projectId, '文案写手')
    const { receipt } = await sendCeoGroupMessage(
      store,
      '/tmp',
      projectId,
      '@文案写手 请给我个文案',
      [{ reply: '好的，我先看一下当前情况。', questions: [], actions: [] }],
      { mentionIds: [memberId] }
    )
    const obligation = getObligationBySourceMessage(store, projectId, receipt.messageId!)
    expect(obligation?.state).toBe('answered')
    expect(obligation?.repliedAt).not.toBeNull()
    expect(obligation?.satisfiedAt).toBeNull()
    // E6：纯回复不展示为未完成
    const ctx = buildManagementContext(store, projectId, { turnAudience: 'private' })
    expect(ctx.unfinishedRequests).toEqual([])
    expect(renderManagementContextAsText(ctx)).not.toContain('【未完成的 CEO 请求（宿主记录）】')
    expect(renderedBrief(store, projectId, 'private')).not.toContain('未完成的 CEO 请求')
  })

  it('E2 回合含 questions → waiting_ceo（写 replied_at，不算 satisfied）', async () => {
    const { store, projectId } = setupProject('E2 questions 项目')
    const { receipt } = await sendCeoGroupMessage(
      store,
      '/tmp',
      projectId,
      '帮我定一下这周的发文节奏',
      [{ reply: '需要你确认两件事。', questions: ['每日预算上限是多少？'], actions: [] }]
    )
    const obligation = getObligationBySourceMessage(store, projectId, receipt.messageId!)
    expect(obligation?.state).toBe('waiting_ceo')
    expect(obligation?.repliedAt).not.toBeNull()
    expect(obligation?.satisfiedAt).toBeNull()
    // waiting_ceo 属于待跟进状态，会进入提示词
    const ctx = buildManagementContext(store, projectId, { turnAudience: 'private' })
    expect(ctx.unfinishedRequests?.map((item) => item.id)).toContain(obligation!.id)
    const text = renderManagementContextAsText(ctx)
    expect(text).toContain('【未完成的 CEO 请求（宿主记录）】')
    expect(text).toContain('帮我定一下这周的发文节奏')
    expect(text).toContain('waiting_ceo')
  })

  it('E2 回合含 applied 的 request_approval → waiting_ceo（按账本 turn_id 判定）', async () => {
    const { store, projectId } = setupProject('E2 approval 项目')
    const { receipt } = await sendCeoGroupMessage(
      store,
      '/tmp',
      projectId,
      '想追加本月投放预算',
      [
        {
          reply: '需要你批准追加预算。',
          questions: [],
          actions: [
            {
              actionId: 'act-e2-approval',
              targetRef: projectId,
              expectedVersion: 0,
              reason: '需要追加预算',
              action: {
                kind: 'request_approval',
                payload: { subject: '追加预算', detail: '本月投放需要追加 $50' }
              }
            }
          ]
        },
        { reply: '已提交审批请求，等你决定。', questions: [], actions: [] }
      ]
    )
    const obligation = getObligationBySourceMessage(store, projectId, receipt.messageId!)
    expect(obligation?.state).toBe('waiting_ceo')
    expect(obligation?.repliedAt).not.toBeNull()
    expect(obligation?.satisfiedAt).toBeNull()
    // 账本里确实有 applied 的 request_approval
    const ledger = store.db
      .prepare("SELECT * FROM manager_action_ledger WHERE project_id = ? AND action_kind = 'request_approval'")
      .all(projectId) as Array<Record<string, unknown>>
    expect(ledger).toHaveLength(1)
    expect(String(ledger[0]!.receipt_json)).toContain('"status":"applied"')
  })

  it('E3 delegate_member_work 后 in_progress；任务 review 仍 in_progress（回复自称完成不算）；签收 done → satisfied', async () => {
    const { store, projectId } = setupProject('E3 项目')
    seedReadyRuntime(store)
    const memberId = addAgentMember(store, projectId, '文案写手')
    const task = addTask(store, projectId, '写口播文案')
    store.savePlanConfirmation('plan_e3', projectId, [task.id])
    const ceoMessageId = createCeoMessage(store, projectId, '@/文案写手 请给我个文案', { mentionIds: [memberId] })
    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
    const receipt = await tool.execute(
      delegateEnvelope(projectId, {
        actionId: 'act-e3-delegate',
        memberId,
        taskId: task.id,
        taskVersion: managerTaskStateVersion(task),
        sourceMessageId: ceoMessageId,
        instruction: '写一条 30 秒口播文案',
        expectedResult: '一份可直接发布的文案'
      })
    )
    expect(receipt.status).toBe('applied')
    const data = receipt.data as { turnId: string; obligationId: string }
    expect(getObligationById(store, data.obligationId)?.state).toBe('in_progress')
    expect(
      listObligationLinks(store, data.obligationId)
        .map((link) => link.linkKind)
        .sort()
    ).toEqual(['delegation_message', 'member_turn', 'task'])

    // 管家回合完成（哪怕回复文本自称「已完成」）在有链接时不改变为 answered / satisfied
    recordObligationReply(store, {
      obligationId: data.obligationId,
      projectId,
      turnId: 'mgr_ceo_claim_done',
      questions: []
    })
    const afterClaim = getObligationById(store, data.obligationId)
    expect(afterClaim?.state).toBe('in_progress')
    expect(afterClaim?.satisfiedAt).toBeNull()

    // 任务到待验收（review）→ 仍 in_progress，不出现 satisfied
    store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'user', reason: '成员提交待验收' })
    expect(store.getTask(task.id)?.status).toBe('review')
    expect(getObligationById(store, data.obligationId)?.state).toBe('in_progress')
    expect(getObligationById(store, data.obligationId)?.satisfiedAt).toBeNull()

    // 任务被签收 / done → satisfied（写 satisfied_at）
    const done = store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'user', reason: '验收通过' })
    expect(done.status).toBe('done')
    const satisfied = getObligationById(store, data.obligationId)
    expect(satisfied?.state).toBe('satisfied')
    expect(satisfied?.satisfiedAt).not.toBeNull()
  })

  it('E3 人工验收路径 reviewTask(approve) 同样把义务推进到 satisfied', async () => {
    const { store, projectId } = setupProject('E3 reviewTask 项目')
    seedReadyRuntime(store)
    const memberId = addAgentMember(store, projectId, '文案写手')
    const task = addTask(store, projectId, '写口播文案')
    store.savePlanConfirmation('plan_e3_review', projectId, [task.id])
    const ceoMessageId = createCeoMessage(store, projectId)
    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
    const receipt = await tool.execute(
      delegateEnvelope(projectId, {
        actionId: 'act-e3-review-delegate',
        memberId,
        taskId: task.id,
        taskVersion: managerTaskStateVersion(task),
        sourceMessageId: ceoMessageId
      })
    )
    expect(receipt.status).toBe('applied')
    const obligationId = (receipt.data as { obligationId: string }).obligationId
    store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'user', reason: '提交待验收' })
    expect(getObligationById(store, obligationId)?.state).toBe('in_progress')
    const approved = store.reviewTask({ taskId: task.id, decision: 'approve', actor: 'user' })
    expect(approved.status).toBe('done')
    expect(getObligationById(store, obligationId)?.state).toBe('satisfied')
    expect(getObligationById(store, obligationId)?.satisfiedAt).not.toBeNull()
  })

  it('E4 关联任务 failed / cancelled 且无其它未结束关联 → needs_followup；提示词列出该请求；team 回合不泄漏 private', async () => {
    const { store, projectId } = setupProject('E4 项目')
    seedReadyRuntime(store)
    const memberId = addAgentMember(store, projectId, '文案写手')
    const task = addTask(store, projectId, '写口播文案')
    store.savePlanConfirmation('plan_e4', projectId, [task.id])
    const ceoMessageId = createCeoMessage(store, projectId, '请文案写手给我一条口播文案', { mentionIds: [memberId] })
    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
    const receipt = await tool.execute(
      delegateEnvelope(projectId, {
        actionId: 'act-e4-delegate',
        memberId,
        taskId: task.id,
        taskVersion: managerTaskStateVersion(task),
        sourceMessageId: ceoMessageId
      })
    )
    expect(receipt.status).toBe('applied')
    const obligationId = (receipt.data as { obligationId: string }).obligationId

    store.transitionTask({
      taskId: task.id,
      toStatus: 'failed',
      actor: 'host',
      reason: '引擎返回缺少 summary'
    })
    const failed = getObligationById(store, obligationId)
    expect(failed?.state).toBe('needs_followup')
    expect(failed?.satisfiedAt).toBeNull()

    // 下一次管家 prompt 的【未完成的 CEO 请求（宿主记录）】列出它
    const ctx = buildManagementContext(store, projectId, { turnAudience: 'team' })
    const text = renderManagementContextAsText(ctx)
    expect(text).toContain('【未完成的 CEO 请求（宿主记录）】')
    expect(text).toContain('请文案写手给我一条口播文案')
    expect(text).toContain('指定成员：文案写手')
    expect(text).toContain('写口播文案（failed）')
    expect(text).toContain('needs_followup')
    expect(text).toContain('最近失败原因：引擎返回缺少 summary')
    expect(text).toContain('按管理技能继续跟进：查看 `get_task_briefs` 的简报后恢复、改派、换人或重新委派；确实无可行方案再请求 CEO。')

    // 同样进入开场简报
    const briefText = renderedBrief(store, projectId, 'team')
    expect(briefText).toContain('【未完成的 CEO 请求（宿主记录）】')
    expect(briefText).toContain('请文案写手给我一条口播文案')
    expect(briefText).toContain('文案写手')

    // private 来源请求：team 回合不可见，private 回合可见
    const privateMessageId = createCeoMessage(store, projectId, '这是一条私密请求：核对下季度预算', {
      audience: 'private'
    })
    const privateObligation = ensureObligationForSourceMessage(store, {
      projectId,
      sourceMessageId: privateMessageId,
      initialState: 'in_progress'
    })
    const teamCtx = buildManagementContext(store, projectId, { turnAudience: 'team' })
    const teamText = renderManagementContextAsText(teamCtx)
    expect(teamText).toContain('请文案写手给我一条口播文案')
    expect(teamText).not.toContain('这是一条私密请求')
    expect(teamCtx.unfinishedRequests?.map((item) => item.id)).not.toContain(privateObligation.id)
    const privateCtx = buildManagementContext(store, projectId, { turnAudience: 'private' })
    const privateText = renderManagementContextAsText(privateCtx)
    expect(privateText).toContain('这是一条私密请求：核对下季度预算')
    expect(privateCtx.unfinishedRequests?.map((item) => item.id)).toContain(privateObligation.id)
    // 真实 prompt 装配（buildManagerPrompt）按当前回合受众过滤
    const teamPrompt = runWithTurnAudience(projectId, 'team', () =>
      buildManagerPrompt({ store, projectId, text: '继续跟进' }).prompt
    )
    expect(teamPrompt).toContain('【未完成的 CEO 请求（宿主记录）】')
    expect(teamPrompt).toContain('请文案写手给我一条口播文案')
    expect(teamPrompt).not.toContain('这是一条私密请求')
    const privatePrompt = runWithTurnAudience(projectId, 'private', () =>
      buildManagerPrompt({ store, projectId, text: '继续跟进' }).prompt
    )
    expect(privatePrompt).toContain('【未完成的 CEO 请求（宿主记录）】')
    expect(privatePrompt).toContain('这是一条私密请求：核对下季度预算')
    // 开场简报同一受众口径
    const teamBrief = renderedBrief(store, projectId, 'team')
    expect(teamBrief).toContain('请文案写手给我一条口播文案')
    expect(teamBrief).not.toContain('这是一条私密请求')
    const privateBrief = renderedBrief(store, projectId, 'private')
    expect(privateBrief).toContain('这是一条私密请求：核对下季度预算')

    // 取消另一条关联任务：同样 needs_followup
    const cancelledTask = addTask(store, projectId, '写第二条文案')
    store.savePlanConfirmation('plan_e4_cancel', projectId, [cancelledTask.id])
    const secondMessageId = createCeoMessage(store, projectId, '请再写一条')
    const secondReceipt = await tool.execute(
      delegateEnvelope(projectId, {
        actionId: 'act-e4-delegate-2',
        memberId,
        taskId: cancelledTask.id,
        taskVersion: managerTaskStateVersion(cancelledTask),
        sourceMessageId: secondMessageId
      })
    )
    expect(secondReceipt.status).toBe('applied')
    const secondObligationId = (secondReceipt.data as { obligationId: string }).obligationId
    store.transitionTask({
      taskId: cancelledTask.id,
      toStatus: 'cancelled',
      actor: 'user',
      reason: '不再需要'
    })
    expect(getObligationById(store, secondObligationId)?.state).toBe('needs_followup')
  })

  it('E4 没有未完成请求时不输出【未完成的 CEO 请求（宿主记录）】节（含全新项目）', () => {
    const { store, projectId } = setupProject('E4 空项目')
    const ctx = buildManagementContext(store, projectId, { turnAudience: 'team' })
    expect(ctx.unfinishedRequests).toEqual([])
    const text = renderManagementContextAsText(ctx)
    expect(text).not.toContain('未完成的 CEO 请求')
    expect(text).not.toContain('get_task_briefs` 的简报后恢复')
    expect(renderedBrief(store, projectId, 'team')).not.toContain('未完成的 CEO 请求')
  })
})

// ==================== F. 失败再入 ====================

describe('F 失败再入', () => {
  it('F1 成员回合失败入队的 member_turn_finished payload 带三字段；事件文本含【原 CEO 请求】与原请求摘录、「继续解决」职责句保留', async () => {
    const { store, projectId } = setupProject('F1 项目')
    seedReadyRuntime(store)
    const memberId = addAgentMember(store, projectId, '研究员')
    const ceoMessageId = createCeoMessage(store, projectId, '帮我核对标题是否符合平台规范', { mentionIds: [memberId] })
    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
    const receipt = await tool.execute(
      delegateEnvelope(projectId, {
        actionId: 'act-f1-inquiry',
        memberId,
        sourceMessageId: ceoMessageId,
        instruction: '核对标题是否符合平台规范',
        expectedResult: '是或否 + 一句理由'
      })
    )
    expect(receipt.status).toBe('applied')
    const data = receipt.data as { turnId: string; obligationId: string }
    const turnBefore = getMemberWorkTurn(store, data.turnId)!
    finishMemberWorkTurn(store, data.turnId, {
      status: 'failed',
      resultSummary: '模型调用失败',
      blockerText: '引擎返回缺少 summary',
      selfReportNotApplicable: true
    })

    const eventId = memberTurnFinishedEventId(data.turnId)
    const event = getManagerEvent(store, eventId)
    expect(event?.type).toBe('member_turn_finished')
    const payload = parseEventPayload(store, eventId)!
    expect(payload.obligationId).toBe(data.obligationId)
    expect(payload.sourceMessageId).toBe(ceoMessageId)
    expect(payload.expectedResult).toBe('是或否 + 一句理由')
    expect(payload.obligationId).toBe(turnBefore.obligationId)
    expect(payload.sourceMessageId).toBe(turnBefore.sourceMessageId)
    expect(payload.expectedResult).toBe(turnBefore.expectedResult)
    expect(payload.blockerText).toBe('引擎返回缺少 summary')

    const text = renderManagerEventBatch([event!], { store })
    expect(text).toContain('【原 CEO 请求】')
    expect(text).toContain('帮我核对标题是否符合平台规范')
    expect(text).toContain('指定成员：研究员')
    expect(text).toContain('最近失败原因：引擎返回缺少 summary')
    // 包 A 的「继续解决」职责句仍在
    expect(text).toContain('成员回合失败或任务失败时，先核对原因与原 CEO 请求；按管理技能继续解决')
    expect(text).toContain('按管理技能继续跟进：查看 `get_task_briefs` 后恢复、改派、换人或重新委派；确实无可行方案再请求 CEO。')
  })

  it('F2 task_failed 事件文本按 ref 找到义务并附原请求；无义务时照旧', async () => {
    const { store, projectId } = setupProject('F2 项目')
    seedReadyRuntime(store)
    const memberId = addAgentMember(store, projectId, '文案写手')
    const task = addTask(store, projectId, '写口播文案')
    store.savePlanConfirmation('plan_f2', projectId, [task.id])
    const ceoMessageId = createCeoMessage(store, projectId, '请文案写手给我一条口播文案', { mentionIds: [memberId] })
    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
    const receipt = await tool.execute(
      delegateEnvelope(projectId, {
        actionId: 'act-f2-delegate',
        memberId,
        taskId: task.id,
        taskVersion: managerTaskStateVersion(task),
        sourceMessageId: ceoMessageId
      })
    )
    expect(receipt.status).toBe('applied')

    store.transitionTask({ taskId: task.id, toStatus: 'failed', actor: 'host', reason: '引擎返回缺少 summary' })
    enqueueManagerEvent(
      store,
      projectId,
      {
        eventId: `task_failed:${task.id}:run-1`,
        type: 'task_failed',
        ref: task.id,
        occurredAt: new Date().toISOString(),
        stateVersion: managerTaskStateVersion(store.getTask(task.id)!)
      },
      { title: task.title, status: 'failed', reason: '交付缺 summary' }
    )
    const failedEvent = getManagerEvent(store, `task_failed:${task.id}:run-1`)!
    const text = renderManagerEventBatch([failedEvent], { store })
    expect(text).toContain('【原 CEO 请求】')
    expect(text).toContain('请文案写手给我一条口播文案')
    expect(text).toContain('指定成员：文案写手')
    expect(text).toContain('写口播文案（failed）')
    expect(text).toContain('最近失败原因：交付缺 summary')
    expect(text).toContain('成员回合失败或任务失败时，先核对原因与原 CEO 请求；按管理技能继续解决')

    // 无义务的同类型事件：照旧，不出现【原 CEO 请求】段
    const otherTask = addTask(store, projectId, '无关任务')
    enqueueManagerEvent(
      store,
      projectId,
      {
        eventId: `task_failed:${otherTask.id}:run-2`,
        type: 'task_failed',
        ref: otherTask.id,
        occurredAt: new Date().toISOString(),
        stateVersion: managerTaskStateVersion(otherTask)
      },
      { title: otherTask.title, status: 'failed', reason: '普通失败' }
    )
    const unconcernedEvent = getManagerEvent(store, `task_failed:${otherTask.id}:run-2`)!
    const oldText = renderManagerEventBatch([unconcernedEvent], { store })
    expect(oldText).not.toContain('【原 CEO 请求】')
    expect(oldText).toContain('成员回合失败或任务失败时')
    // 与不带 store 的渲染逐字一致（无义务时不改基线）
    expect(oldText).toBe(renderManagerEventBatch([unconcernedEvent]))
  })

  it('群聊整轮：点名旧写手 → 收到故障诊断 → 创建替补 → 按新 ID 真正 @ → 返回文案', async () => {
    const { store, projectId } = setupProject()
    const info = seedReadyRuntime(store)
    const old = addAgentMember(store, projectId, '文案写手')
    seedCache(info, cacheInfo({ id: 'cli_agy', available: false }))
    store.db.prepare("UPDATE team_members SET runtime_binding_ref = 'cli_agy' WHERE id = ?").run(old)
    store.db.prepare("UPDATE team_member_runtime_prefs SET runtime_id = 'cli_agy' WHERE member_id = ?").run(old)
    policyFor(store, projectId, { autoTeamMemberLifecycle: true })
    const calls: string[] = []
    setMemberWorkDriver({ async dispatch(input) {
      calls.push(input.memberId)
      return { turnRef: 'writer', replyText: '捏一下，给忙碌的双手放个假。' }
    } })
    const delegate = (memberId: string) => ({
      reply: '安排写手', questions: [], actions: [{
        actionId: 'delegate-' + memberId, targetRef: memberId, expectedVersion: 0, reason: '文案',
        action: { kind: 'delegate_member_work', payload: { memberId, instruction: '写一条文案', expectedResult: '一句文案' } }
      }]
    })
    const turns: unknown[] = [delegate(old), {
      reply: '找替补', questions: [], actions: [{
        actionId: 'invite-backup', targetRef: projectId, expectedVersion: 0, reason: '旧写手引擎不可用',
        action: { kind: 'team_member_invite', payload: {
          displayName: '替补写手', role: 'research', responsibility: '文案创作', runtimeId: 'cli_codex',
          separateIdentity: true, parallelReason: '旧写手引擎不可用，保留原有会话'
        } }
      }]
    }, null, { reply: '请查看替补写手的回复。', questions: [], actions: [] }]
    let next = ''
    const { prompts, receipt } = await sendCeoGroupMessage(store, '/tmp', projectId, '请给我个文案', turns, {
      mentionIds: [old],
      onModelCall(prompt) {
        const row = store.db.prepare("SELECT id FROM team_members WHERE project_id = ? AND display_name = '替补写手'")
          .get(projectId) as { id: string } | undefined
        if (row && prompt.includes(row.id)) {
          next = row.id
          turns[2] = delegate(row.id)
        }
      }
    })
    expect(prompts[1]).toContain('MEMBER_RUNTIME_UNAVAILABLE')
    expect(next).toBeTruthy()
    expect(calls).toEqual([next])
    const messages = teamRowsOfKind(store, projectId, ['manager_delegation', 'member_reply'])
    expect(messages).toHaveLength(2)
    expect(JSON.parse(String(messages[0].mention_ids_json))).toEqual([next])
    expect(messages[1].reply_to_id).toBe(messages[0].id)
    expect(getObligationBySourceMessage(store, projectId, receipt.messageId!)?.state).toBe('satisfied')
  })

  it('协议失败触发受控重握手，空回复不能满足原请求，结果不明不得直接重派', async () => {
    const { store, projectId } = setupProject()
    const info = seedReadyRuntime(store)
    const memberId = addAgentMember(store, projectId, '写手')
    const sourceMessageId = createCeoMessage(store, projectId)
    const failProtocol = () => saveRuntimeProtocolObservation(store, 'cli_codex', {
      status: 'failed', detail: '握手中断', verifiedAt: null, binaryPath: info.resolvedPath,
      version: info.version, engineIdentityKey: engineIdentityOf(info)
    })
    failProtocol()
    const probe = vi.fn(async () => { seedReadyRuntime(store); return true })
    registerInquiryProtocolProbe(store, probe)
    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
    setMemberWorkDriver({ async dispatch() { return { turnRef: 'empty', replyText: '   ' } } })
    const request = { memberId, sourceMessageId, temporaryRuntimeId: 'cli_codex' as const }
    const first = await tool.execute(delegateEnvelope(projectId, { ...request, actionId: 'empty' }))
    expect(probe).toHaveBeenCalledTimes(1)
    expect(first.status).toBe('applied')
    const { turnId, obligationId } = first.data as { turnId: string; obligationId: string }
    expect(getObligationById(store, obligationId)?.state).toBe('needs_followup')
    const duplicate = await tool.execute(delegateEnvelope(projectId, {
      ...request, actionId: 'replay', retryOfTurnId: turnId
    }))
    expect(duplicate.status).toBe('rejected')
    failProtocol()
    await tool.execute(delegateEnvelope(projectId, { ...request, actionId: 'second-probe' }))
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('原成员引擎不可用时展示授权候选，问询临时切换，成员绑定保持原状', async () => {
    const { store, projectId } = setupProject()
    const info = seedReadyRuntime(store)
    const memberId = addAgentMember(store, projectId, '文案写手')
    const sourceMessageId = createCeoMessage(store, projectId, '请给我个文案', { mentionIds: [memberId] })
    seedCache(info, cacheInfo({ id: 'cli_agy', available: false }))
    store.db.prepare("UPDATE team_members SET runtime_binding_ref = 'cli_agy' WHERE id = ?").run(memberId)
    store.db.prepare("UPDATE team_member_runtime_prefs SET runtime_id = 'cli_agy' WHERE member_id = ?").run(memberId)
    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
    const calls: string[] = []
    setMemberWorkDriver({
      async dispatch(input) {
        calls.push(String(input.temporaryRuntimeId))
        expect(input.recheckGate?.()).toBeNull()
        return { turnRef: 'new', replyText: '试试这款解压玩具' }
      }
    })
    const request = { memberId, sourceMessageId }
    const failed = await tool.execute(delegateEnvelope(projectId, { ...request, actionId: 'old-engine' }))
    expect(failed.status).toBe('rejected')
    expect(failed.data).toMatchObject({ inquiryRuntimeIds: ['cli_codex'] })
    const denied = await tool.execute(delegateEnvelope(projectId, {
      ...request, actionId: 'unauthorized', temporaryRuntimeId: 'cli_dsh'
    }))
    expect(denied.status).toBe('rejected')
    const result = await tool.execute(delegateEnvelope(projectId, {
      ...request, actionId: 'temporary', temporaryRuntimeId: 'cli_codex'
    }))
    expect(result.status).toBe('applied')
    expect(calls).toEqual(['cli_codex'])
    expect(getObligationById(store, (result.data as { obligationId: string }).obligationId)?.state).toBe('satisfied')
    expect((await tool.execute(delegateEnvelope(projectId, { ...request, actionId: 'original' }))).status).toBe('rejected')
  })

  it('引擎错误告警文本不被记为问询成功交付，按 model_unavailable 失败收口', async () => {
    const { store, projectId } = setupProject()
    seedReadyRuntime(store)
    const memberId = addAgentMember(store, projectId, '文案写手')
    const sourceMessageId = createCeoMessage(store, projectId, '请给我个文案', { mentionIds: [memberId] })
    store.db
      .prepare('UPDATE team_member_runtime_prefs SET model_override = ? WHERE project_id = ? AND member_id = ?')
      .run('gpt-nonexistent-tk-s9-test-999', projectId, memberId)
    setMemberWorkDriver({
      async dispatch(input) {
        return {
          turnRef: input.deliveryId,
          replyText: '\n⚠ failed to construct executor: plan model not specified; you must specify a valid model\n'
        }
      }
    })
    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
    const result = await tool.execute(delegateEnvelope(projectId, { actionId: 'warn-reply', memberId, sourceMessageId }))
    expect(result.status).toBe('applied')
    const { turnId, obligationId } = result.data as { turnId: string; obligationId: string }
    const turn = getMemberWorkTurn(store, turnId)!
    expect(turn.status).toBe('failed')
    expect(turn.blockerText ?? '').toContain('model_unavailable')
    expect(getObligationById(store, obligationId)?.state).toBe('needs_followup')
    expect(getManagerEvent(store, memberTurnFinishedEventId(turnId))?.payloadJson ?? '').toContain('model_unavailable')
    const eventPayload = JSON.parse(getManagerEvent(store, memberTurnFinishedEventId(turnId))?.payloadJson ?? '{}') as {
      memberModelOverride?: string | null
      runtimeId?: string | null
    }
    expect(eventPayload.memberModelOverride).toBe('gpt-nonexistent-tk-s9-test-999')
    expect(eventPayload.runtimeId).toBe('cli_codex')
    const warningReplies = store.db
      .prepare("SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ? AND author_kind = 'agent' AND body LIKE '%failed to construct executor%'")
      .get(projectId) as { n: number }
    expect(Number(warningReplies.n)).toBe(0)
  })

  it('管家创建替补并真实委派，同一来源的无关成功不抵消失败', async () => {
    const { store, projectId } = setupProject()
    seedReadyRuntime(store)
    const memberId = addAgentMember(store, projectId, '文案写手')
    const sourceMessageId = createCeoMessage(store, projectId, '请给我个文案', { mentionIds: [memberId] })
    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId, { autoTeamMemberLifecycle: true }) })
    const request = { memberId, sourceMessageId }
    setMemberWorkDriver({ async dispatch() {
      throw new TeamDeliveryDispatchError('before_send', '引擎不可用', 'DELIVERY_SESSION_BLOCKED')
    } })
    const first = await tool.execute(delegateEnvelope(projectId, { ...request, actionId: 'original' }))
    const { turnId, obligationId } = first.data as { turnId: string; obligationId: string }
    expect(getManagerEvent(store, 'member_turn_finished:' + turnId)?.payloadJson).toContain('DELIVERY_SESSION_BLOCKED')
    expect(getObligationById(store, obligationId)?.state).toBe('needs_followup')
    const invite = await tool.execute({
      projectId, actionId: 'invite', targetRef: projectId, expectedVersion: 0, reason: '替补',
      action: { kind: 'team_member_invite', payload: {
        displayName: '替补写手', role: 'research', runtimeId: 'cli_codex', separateIdentity: true,
        responsibility: '撰写文案', parallelReason: '原成员无法工作，保留已有身份'
      } }
    })
    expect(invite.status).toBe('applied')
    const replacement = (invite.data as { memberId: string }).memberId
    expect(replacement).not.toBe(memberId)
    setMemberWorkDriver({ async dispatch(input) {
      return { turnRef: input.deliveryId, replyText: '替补完成文案' }
    } })
    const missing = await tool.execute(delegateEnvelope(projectId, { sourceMessageId, memberId: replacement, actionId: 'missing' }))
    expect(missing.status).toBe('rejected')
    expect(missing.data).toMatchObject({ retryCandidates: [turnId] })
    const independent = await tool.execute(delegateEnvelope(projectId, {
      sourceMessageId, memberId: replacement, actionId: 'unrelated', independentInquiry: true
    }))
    expect(independent.status).toBe('applied')
    expect(getObligationById(store, obligationId)?.state).toBe('needs_followup')
    const result = await tool.execute(delegateEnvelope(projectId, {
      actionId: 'replacement', sourceMessageId, memberId: replacement, retryOfTurnId: turnId
    }))
    expect(result.status).toBe('applied')
    expect(getObligationById(store, obligationId)?.state).toBe('satisfied')
    expect(listObligationLinks(store, obligationId).filter(link => link.linkKind === 'delegation_message')).toHaveLength(3)
  })

  it('F3 再入后再次 delegate_member_work：义务从 needs_followup 回到 in_progress，旧失败回合不再挡路', async () => {
    const { store, projectId } = setupProject('F3 项目')
    seedReadyRuntime(store)
    const memberId = addAgentMember(store, projectId, '研究员')
    const ceoMessageId = createCeoMessage(store, projectId, '帮我核对标题', { mentionIds: [memberId] })
    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })

    const first = await tool.execute(
      delegateEnvelope(projectId, {
        actionId: 'act-f3-first',
        memberId,
        sourceMessageId: ceoMessageId,
        instruction: '核对标题',
        expectedResult: '结论'
      })
    )
    expect(first.status).toBe('applied')
    const firstData = first.data as { turnId: string; obligationId: string }
    finishMemberWorkTurn(store, firstData.turnId, {
      status: 'failed',
      resultSummary: '第一次失败',
      blockerText: '引擎超时',
      selfReportNotApplicable: true
    })
    expect(getObligationById(store, firstData.obligationId)?.state).toBe('needs_followup')

    const later = Date.now() + 20 * 60_000
    expect(enqueueDueInquiryFollowups(store, projectId, later)).toBe(0)
    store.db.prepare("UPDATE manager_events SET status = 'processed', processed_at = ? WHERE event_id = ?")
      .run(new Date().toISOString(), 'member_turn_finished:' + firstData.turnId)
    expect(enqueueDueInquiryFollowups(store, projectId)).toBe(0)
    expect(enqueueDueInquiryFollowups(store, projectId, later)).toBe(1)
    expect(enqueueDueInquiryFollowups(store, projectId, later)).toBe(0)
    const reminder = getManagerEvent(store, 'inquiry_followup:' + firstData.obligationId)!
    expect(admitManagerEventForDispatch(store, reminder, later).allowed).toBe(true)

    // 再入后重新委派（同一来源消息 → 同一义务，新增 member_turn 关联并回到 in_progress）
    setMemberWorkDriver({
      async dispatch() {
        return { turnRef: 'turn-f3-2', replyText: '第二次结论：标题没问题', stopReason: null }
      }
    })
    const second = await tool.execute(
      delegateEnvelope(projectId, {
        actionId: 'act-f3-second',
        retryOfTurnId: firstData.turnId,
        memberId: addAgentMember(store, projectId, '替补研究员'),
        sourceMessageId: ceoMessageId,
        instruction: '重新核对标题',
        expectedResult: '列明标题核对依据'
      })
    )
    expect(second.status).toBe('applied')
    const secondData = second.data as { turnId: string; obligationId: string }
    expect(secondData.obligationId).toBe(firstData.obligationId)
    const links = listObligationLinks(store, firstData.obligationId)
    expect(links.filter((link) => link.linkKind === 'member_turn').map((link) => link.linkRef).sort()).toEqual(
      [firstData.turnId, secondData.turnId].sort()
    )
    // 第二次问询成功后：旧失败回合不再挡路 → satisfied
    const finalObligation = getObligationById(store, firstData.obligationId)
    expect(finalObligation?.state).toBe('satisfied')
    expect(finalObligation?.satisfiedAt).not.toBeNull()
    expect(admitManagerEventForDispatch(store, reminder, later).allowed).toBe(false)
    const duplicate = await tool.execute(delegateEnvelope(projectId, {
      actionId: 'act-f3-duplicate', memberId, sourceMessageId: ceoMessageId, retryOfTurnId: firstData.turnId
    }))
    expect(duplicate.status).toBe('rejected')
    expect(getObligationById(store, firstData.obligationId)?.state).toBe('satisfied')
    // 只有一行义务（同一来源消息不重复建）
    const count = store.db
      .prepare('SELECT COUNT(*) AS n FROM manager_request_obligations WHERE project_id = ?')
      .get(projectId) as { n?: number }
    expect(Number(count.n ?? 0)).toBe(1)
  })

  it('F3 改派收口旧回合为 cancelled 不会把仍有未结束任务的义务误判为 needs_followup', async () => {
    const { store, projectId } = setupProject('F3 改派项目')
    seedReadyRuntime(store)
    const memberA = addAgentMember(store, projectId, '成员甲')
    const memberB = addAgentMember(store, projectId, '成员乙')
    const task = addTask(store, projectId, '写口播文案')
    store.savePlanConfirmation('plan_f3_reassign', projectId, [task.id])
    const ceoMessageId = createCeoMessage(store, projectId, '请写一条口播文案')
    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
    const delegated = await tool.execute(
      delegateEnvelope(projectId, {
        actionId: 'act-f3-reassign-delegate',
        memberId: memberA,
        taskId: task.id,
        taskVersion: managerTaskStateVersion(task),
        sourceMessageId: ceoMessageId
      })
    )
    expect(delegated.status).toBe('applied')
    const obligationId = (delegated.data as { obligationId: string }).obligationId
    // 直接把任务置为 running 再改派（待办任务也可以改派，这里走 todo 分支即可）
    const reassigned = await tool.execute({
      actionId: 'act-f3-reassign',
      projectId,
      targetRef: task.id,
      expectedVersion: managerTaskStateVersion(store.getTask(task.id)!),
      reason: '换人试试',
      action: {
        kind: 'reassign_task',
        payload: { taskId: task.id, toMemberId: memberB, reason: '换人试试' }
      }
    })
    expect(reassigned.status).toBe('applied')
    expect(getObligationById(store, obligationId)?.state).toBe('in_progress')
    // 旧成员回合已 cancelled，但任务仍在办，义务不能被误判为 needs_followup
    const turns = store.db
      .prepare('SELECT status FROM member_work_turns WHERE task_id = ?')
      .all(task.id) as Array<{ status?: string }>
    expect(turns.some((turn) => turn.status === 'cancelled')).toBe(true)
    expect(getObligationById(store, obligationId)?.state).not.toBe('needs_followup')
  })
})

function renderedBrief(store: AdeStore, projectId: string, turnAudience: 'team' | 'private') {
  return renderOpeningBrief(buildOpeningBrief(store, projectId, turnAudience, { now: '2026-12-26T10:00:00.000Z' }))
}

// 供类型检查确认导出仍存在（F3 直接在任务收口后手动调用同步函数）
describe('syncObligationsForTask 幂等', () => {
  it('已 satisfied 的义务不被后续任务同步覆盖', () => {
    const { store, projectId } = setupProject('幂等项目')
    const obligation = ensureObligationForSourceMessage(store, {
      projectId,
      sourceMessageId: createCeoMessage(store, projectId, '请完成'),
      initialState: 'in_progress'
    })
    store.db
      .prepare("UPDATE manager_request_obligations SET state = 'satisfied', satisfied_at = ? WHERE id = ?")
      .run('2026-12-26T10:00:00.000Z', obligation.id)
    const task = addTask(store, projectId, '任务')
    store.db
      .prepare(
        `INSERT INTO manager_obligation_links (id, project_id, obligation_id, link_kind, link_ref, created_at)
         VALUES (?, ?, ?, 'task', ?, ?)`
      )
      .run('mol_test_sync', projectId, obligation.id, task.id, new Date().toISOString())
    syncObligationsForTask(store, projectId, task.id)
    expect(getObligationById(store, obligation.id)?.state).toBe('satisfied')
    expect(getObligationById(store, obligation.id)?.satisfiedAt).toBe('2026-12-26T10:00:00.000Z')
  })
})

it.each([true, false])('两个必需任务一成一败必须继续跟进，先失败=%s', async (failFirst) => {
  const { store, projectId } = setupProject('多项交付')
  seedReadyRuntime(store)
  const memberId = addAgentMember(store, projectId, '写手')
  const a = addTask(store, projectId, '标题')
  const b = addTask(store, projectId, '正文')
  store.savePlanConfirmation('both', projectId, [a.id, b.id])
  const sourceMessageId = createCeoMessage(store, projectId, '给我标题和正文')
  const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
  for (const t of [a, b]) {
    const r = await tool.execute(delegateEnvelope(projectId, {
      actionId: 'delegate-' + t.id, memberId, taskId: t.id,
      taskVersion: managerTaskStateVersion(t), sourceMessageId, expectedResult: t.title
    }))
    expect(r.status).toBe('applied')
  }
  const fail = () => store.transitionTask({ taskId: a.id, toStatus: 'failed', actor: 'user', reason: '失败' })
  if (failFirst) fail()
  store.transitionTask({ taskId: b.id, toStatus: 'review', actor: 'user', reason: '提交' })
  store.transitionTask({ taskId: b.id, toStatus: 'done', actor: 'user', reason: '签收' })
  if (!failFirst) fail()
  expect(getObligationBySourceMessage(store, projectId, sourceMessageId)).toMatchObject({
    state: 'needs_followup', satisfiedAt: null
  })
})

it('委派不能绕过改派开关，已授权的改派收口旧回合', async () => {
  const { store, projectId } = setupProject('委派权限')
  seedReadyRuntime(store)
  const a = addAgentMember(store, projectId, '原成员')
  const b = addAgentMember(store, projectId, '接手成员')
  const t = addTask(store, projectId, '文案')
  store.savePlanConfirmation('p', projectId, [t.id])
  const sourceMessageId = createCeoMessage(store, projectId)
  const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
  const send = (memberId: string, actionId: string) => tool.execute(delegateEnvelope(projectId, {
    memberId, actionId, sourceMessageId, taskId: t.id, taskVersion: managerTaskStateVersion(store.getTask(t.id)!)
  }))
  expect((await send(a, 'first')).status).toBe('applied')
  policyFor(store, projectId, { autoReassignTasks: false })
  expect((await send(b, 'blocked')).status).toBe('approval_required')
  expect(store.getTask(t.id)?.assigneeMemberId).toBe(a)
  expect(teamRowsOfKind(store, projectId, ['manager_delegation'])).toHaveLength(1)
  policyFor(store, projectId, { autoReassignTasks: true })
  expect((await send(b, 'allowed')).status).toBe('applied')
  expect(store.getTask(t.id)?.assigneeMemberId).toBe(b)
  expect(store.db.prepare('SELECT status FROM member_work_turns WHERE task_id = ? ORDER BY rowid').all(t.id))
    .toEqual([{ status: 'cancelled' }, { status: 'queued' }])
})

it('新决策挂到原始请求，CEO 裁决后恢复跟进', async () => {
  const { store, projectId } = setupProject('新决策')
  const { receipt } = await sendCeoGroupMessage(store, '/tmp', projectId, '帮我选方案', [
    { reply: '请选择', questions: [], actions: [{
      actionId: 'choose', targetRef: projectId, expectedVersion: 0, reason: '需要决定',
      action: { kind: 'request_decision', payload: {
        subject: '选择方案', detail: '二选一', options: [{ key: 'a', label: '甲' }, { key: 'b', label: '乙' }]
      } }
    }] },
    { reply: '等待选择', questions: [], actions: [] }
  ])
  const original = () => getObligationBySourceMessage(store, projectId, receipt.messageId!)
  expect(original()?.state).toBe('waiting_ceo')
  const row = store.db.prepare("SELECT id FROM approvals WHERE kind='manager_decision'").get()!
  respondManagerDecision(store, { approvalId: String(row.id), optionKey: 'a' })
  expect(original()?.state).toBe('needs_followup')
  expect(parseEventPayload(store, 'decision_resolved:' + row.id)?.obligationId).toBe(original()?.id)
})
