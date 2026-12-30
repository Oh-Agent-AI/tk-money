import { ConversationMessageReader } from '../chat/conversation-message-reader'
import { setAgentSessionMemberBinding, setTeamWorkMemoryEnabled } from '../db/team-contexts'
/**
 * V1.5 管家自主运营 · 包 C（规格 §5.4 / §5.5 / §5.6）：真实委派、成员回复与群聊动态。
 *
 * 用例 D1–D6、E3（链接部分）、H1–H3。引擎状态全部用种数据：探测缓存在本文件里用替身快照注入
 * （getCachedRuntimeDetection 只读），协议握手与真实实测直接写观测记录，不拉起真实 CLI。
 * 群聊消息断言实际行（author_kind / mention_ids_json / reply_to_id / body / seq），不只断言文本包含。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeBinding, RuntimeInfo } from '../../shared/contracts'
import {
  MANAGER_ACTION_TIER,
  type ManagerActionEnvelope,
  type ManagerActionReceipt,
  type ManagerPolicy
} from '../../shared/manager-contracts'
import { genericDocumentExecution } from '../../shared/execution'
import { attachEngineFailure } from '../../shared/engine-failure'
import { MEMBER_DELIVERY_CONTRACT_VERSION } from '../../shared/execution-contract'
import { computeEngineIdentityKey } from '../runtime/runtime-engine-identity'
import { parseManagerAction } from '../bot/manager-actions'
import { authorizeManagerAction, resolveManagerPolicy } from '../bot/manager-policy'
import { createManagerActionTool } from '../bot/manager-executor'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { createManagerTurnRunner } from '../bot/manager-runtime'
import { updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import {
  ensureDefaultTeam,
  getTeamMessageById,
  listTeamMembers,
  sendTeamMessage
} from '../db/team-collaboration'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import {
  buildMemberWorkPrompt,
  createMemberWorkTurn,
  finishMemberWorkTurn,
  getMemberWorkTurn,
  setMemberWorkDriver,
  setMemberTurnFinishedWake
} from '../db/member-work-turns'
import {
  addObligationLink,
  canRetryInquiry,
  ensureObligationForSourceMessage,
  getObligationById,
  listObligationLinks,
  markObligationInProgress,
  markObligationNeedsFollowup
} from '../db/manager-obligations'
import { claimManagerEvents, enqueueManagerEvent } from '../db/manager-events'
import { listManagerActionLedger } from '../db/manager-state'
import { saveRuntimeLiveTestObservation, saveRuntimeProtocolObservation } from '../db/runtime-setup'
import { TASK_DEPENDENCY_SOURCE_EXPLICIT } from '../db/task-dependencies'
import type { runStructuredCli } from '../runtime/cli-runner'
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
const tempDirs: string[] = []

beforeEach(() => {
  cacheStub.snapshot = null
})

afterEach(() => {
  setMemberWorkDriver(null)
  setMemberTurnFinishedWake(null)
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20 })
  }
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

function setupProject(): { store: AdeStore; projectId: string } {
  const store = newStore()
  const project = store.createProject({ name: '委派测试项目', category: '玩具' })
  ensureDefaultTeam(store, project.id)
  updateManagerSettings(store, project.id, { enabled: true })
  store.setRuntimeBinding({ projectId: project.id, agentRole: 'research', runtimeId: 'cli_codex' })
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

/** 与 buildRuntimeCapabilityProfile 同口径的引擎身份（V1.5 §5.2）：外部 CLI = 解析路径 + 版本。 */
function engineIdentityOf(info: RuntimeInfo): string {
  return computeEngineIdentityKey({
    runtimeId: info.id,
    source: info.source ?? null,
    resolvedPath: info.resolvedPath,
    version: info.version,
    contentHash: info.engineContentHash ?? null
  })
}

function seedProtocol(store: AdeStore, info: RuntimeInfo, status: 'verified' | 'unverified' = 'verified'): void {
  saveRuntimeProtocolObservation(store, info.id as 'cli_codex', {
    status,
    detail: status === 'verified' ? '零提示词协议握手通过。' : '尚未执行零提示词协议握手。',
    verifiedAt: status === 'verified' ? '2026-12-24T00:00:00.000Z' : null,
    binaryPath: info.resolvedPath,
    version: info.version,
    engineIdentityKey: engineIdentityOf(info)
  })
}

function seedLiveTest(
  store: AdeStore,
  info: RuntimeInfo,
  status: 'passed' | 'failed',
  detail: string | null = null
): void {
  saveRuntimeLiveTestObservation(store, info.id as 'cli_codex', {
    status,
    at: '2026-12-25T07:00:00.000Z',
    detail,
    binaryPath: info.resolvedPath,
    version: info.version,
    engineIdentityKey: engineIdentityOf(info),
    contractVersion: MEMBER_DELIVERY_CONTRACT_VERSION
  })
}

/** 种一个交付实测通过、结论可用的 cli_codex。 */
function seedReadyRuntime(store: AdeStore): RuntimeInfo {
  const info = cacheInfo({ id: 'cli_codex' })
  seedCache(info)
  seedProtocol(store, info, 'verified')
  seedLiveTest(store, info, 'passed')
  return info
}

function addAgentMember(
  store: AdeStore,
  projectId: string,
  displayName: string,
  runtimeId = 'cli_codex'
): string {
  const result = inviteTeamMember(store, {
    projectId,
    displayName,
    role: 'research',
    responsibility: `${displayName}的职责`,
    runtimeId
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
  return resolveManagerPolicy(store, projectId, { autoDispatchApprovedTasks: true, ...overrides })
}

function counts(store: AdeStore, projectId: string) {
  const count = (sql: string, ...params: string[]): number => {
    const row = store.db.prepare(sql).get(...params) as { n?: number } | undefined
    return Number(row?.n ?? 0)
  }
  return {
    messages: count('SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ?', projectId),
    turns: count('SELECT COUNT(*) AS n FROM member_work_turns WHERE project_id = ?', projectId),
    obligations: count('SELECT COUNT(*) AS n FROM manager_request_obligations WHERE project_id = ?', projectId),
    links: count('SELECT COUNT(*) AS n FROM manager_obligation_links WHERE project_id = ?', projectId)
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

function delegateEnvelope(
  projectId: string,
  input: {
    actionId: string
    memberId: string
    taskId?: string
    taskVersion?: number
    memberVersion?: number
    sourceMessageId?: string
    retryOfTurnId?: string
    instruction?: string
    expectedResult?: string
    replyToConversation?: boolean
  }
): ManagerActionEnvelope {
  return {
    actionId: input.actionId,
    projectId,
    targetRef: input.taskId ?? input.memberId,
    expectedVersion: input.taskId ? (input.taskVersion ?? 0) : (input.memberVersion ?? 0),
    reason: '委派测试',
    action: {
      kind: 'delegate_member_work',
      payload: {
        memberId: input.memberId,
        ...(input.sourceMessageId !== undefined ? { sourceMessageId: input.sourceMessageId } : {}),
        ...(input.retryOfTurnId !== undefined ? { retryOfTurnId: input.retryOfTurnId } : {}),
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        instruction: input.instruction ?? '写一条 30 秒口播文案',
        expectedResult: input.expectedResult ?? '一份可直接发布的文案',
        ...(input.replyToConversation !== undefined
          ? { replyToConversation: input.replyToConversation }
          : {})
      }
    }
  }
}

function createCeoMessage(store: AdeStore, projectId: string, text = '请给我个文案'): string {
  const receipt = sendTeamMessage(store, {
    send: { projectId, clientRequestId: `ceo-${Math.random().toString(36).slice(2, 8)}`, operationKind: 'message', text }
  })
  return receipt.messageId
}

// ==================== 契约与授权 ====================

describe('契约与授权', () => {
  it('delegate_member_work 是 pre_authorized；有 taskId 受 autoDispatchApprovedTasks 门，问询不受', () => {
    expect(MANAGER_ACTION_TIER.delegate_member_work).toBe('pre_authorized')
    const store = newStore()
    const projectId = store.createProject({ name: '授权测试', category: '玩具' }).id
    const base = { actionId: 'act-auth', projectId, targetRef: 'tmm-1', expectedVersion: 0, reason: 'r' }
    const inquiry: ManagerActionEnvelope = {
      ...base,
      action: {
        kind: 'delegate_member_work',
        payload: { memberId: 'tmm-1', instruction: '问一句', expectedResult: '一句回答' }
      }
    }
    const task: ManagerActionEnvelope = {
      ...base,
      targetRef: 'task-1',
      action: {
        kind: 'delegate_member_work',
        payload: { memberId: 'tmm-1', taskId: 'task-1', instruction: '做任务', expectedResult: '交付物' }
      }
    }
    const off = resolveManagerPolicy(store, projectId, { autoDispatchApprovedTasks: false })
    expect(authorizeManagerAction(off, inquiry).allowed).toBe(true)
    const taskDenied = authorizeManagerAction(off, task)
    expect(taskDenied.allowed).toBe(false)
    expect(taskDenied.outcome).toBe('denied')
    expect(taskDenied.reason).toContain('autoDispatchApprovedTasks')
    expect(authorizeManagerAction(off, task).allowed).toBe(false)
    const on = resolveManagerPolicy(store, projectId, { autoDispatchApprovedTasks: true })
    expect(authorizeManagerAction(on, task).allowed).toBe(true)
  })

  it('zod .strict()：字段严格校验（空 instruction / expectedResult、多余字段拒绝）', () => {
    const base = {
      kind: 'delegate_member_work',
      payload: { memberId: 'tmm-1', instruction: '做', expectedResult: '交付' }
    }
    expect(parseManagerAction(base).ok).toBe(true)
    expect(parseManagerAction({ ...base, payload: { ...base.payload, instruction: '' } }).ok).toBe(false)
    expect(parseManagerAction({ ...base, payload: { ...base.payload, expectedResult: '' } }).ok).toBe(false)
    expect(parseManagerAction({ ...base, payload: { ...base.payload, extra: true } }).ok).toBe(false)
    expect(parseManagerAction({ ...base, payload: { ...base.payload, replyToConversation: 'yes' } }).ok).toBe(false)
  })
})

// ==================== D. 真实委派 ====================

describe('D 真实委派', () => {
  it('D1 任务型 delegate_member_work applied：设执行人、建回合、发宿主渲染 @ 群消息、记账、挂义务、唤醒调度', async () => {
    const { store, projectId } = setupProject()
    seedReadyRuntime(store)
    const memberId = addAgentMember(store, projectId, '文案写手')
    const task = addTask(store, projectId, '写口播文案')
    store.savePlanConfirmation('plan_d1', projectId, [task.id])
    const ceoMessageId = createCeoMessage(store, projectId)
    let wakes = 0
    const tool = createManagerActionTool({
      store,
      projectId,
      policy: policyFor(store, projectId),
      startWorkflow: () => {
        wakes += 1
      }
    })
    const envelope = delegateEnvelope(projectId, {
      actionId: 'act-d1',
      memberId,
      taskId: task.id,
      taskVersion: managerTaskStateVersion(task),
      sourceMessageId: ceoMessageId,
      instruction: '写一条 30 秒口播文案',
      expectedResult: '一份可直接发布的文案'
    })
    const receipt = await tool.execute(envelope)
    expect(receipt.status).toBe('applied')
    const data = receipt.data as {
      turnId: string
      messageId: string
      taskId: string
      obligationId: string
      memberId: string
      engine: { runtimeId: string; verdict: string; liveTestStatus: string }
    }
    expect(data.memberId).toBe(memberId)
    expect(data.taskId).toBe(task.id)
    expect(data.engine).toEqual({ runtimeId: 'cli_codex', verdict: 'ready', liveTestStatus: 'passed' })

    // 调度被唤醒
    expect(wakes).toBe(1)

    // 任务执行人已设成被委派成员
    const updatedTask = store.getTask(task.id)!
    expect(updatedTask.assigneeMemberId).toBe(memberId)
    expect(updatedTask.assignee).toBe('文案写手')
    expect(updatedTask.status).toBe('todo')

    // 成员工作回合：kind task + 新列正确，提示词体现预期结果
    const turn = getMemberWorkTurn(store, data.turnId)!
    expect(turn).toMatchObject({
      projectId,
      memberId,
      kind: 'task',
      taskId: task.id,
      managerActionId: 'act-d1',
      title: '写口播文案',
      instructionText: '写一条 30 秒口播文案',
      sourceMessageId: ceoMessageId,
      expectedResult: '一份可直接发布的文案',
      replyToConversation: true,
      obligationId: data.obligationId,
      delegationMessageId: data.messageId,
      status: 'queued'
    })
    const prompt = buildMemberWorkPrompt({
      projectName: '委派测试项目',
      kind: 'task',
      title: turn.title,
      instructionText: turn.instructionText,
      expectedResult: turn.expectedResult,
      task
    })
    expect(prompt).toContain('预期结果：一份可直接发布的文案')

    // 群消息：宿主模板、mention 恰好是目标成员、回复指向 CEO 原消息、task_id 正确
    const messageRow = store.db
      .prepare('SELECT * FROM team_messages WHERE id = ?')
      .get(data.messageId) as Record<string, unknown>
    const team = ensureDefaultTeam(store, projectId)
    expect(messageRow).toMatchObject({
      project_id: projectId,
      author_member_id: team.manager.id,
      author_kind: 'manager',
      principal_id: team.manager.id,
      origin_surface: 'project',
      source_kind: 'manager_delegation',
      source_id: `member_work_turn:${turn.id}`,
      revision: 1,
      mode: 'discuss',
      visibility: 'project',
      reply_to_id: ceoMessageId,
      task_id: task.id,
      request_reply: 0
    })
    expect(JSON.parse(String(messageRow.mention_ids_json))).toEqual([memberId])
    expect(messageRow.body).toBe('@文案写手 写一条 30 秒口播文案\n预期结果：一份可直接发布的文案')
    expect(getTeamMessageById(store, projectId, data.messageId)?.authorKind).toBe('manager')
    // 不写 request_reply、不建 team_deliveries
    const deliveries = store.db
      .prepare('SELECT COUNT(*) AS n FROM team_deliveries WHERE project_id = ?')
      .get(projectId) as { n?: number }
    expect(Number(deliveries.n ?? 0)).toBe(0)

    // ledger 记账
    const ledger = listManagerActionLedger(store, projectId)
    expect(ledger).toHaveLength(1)
    expect(ledger[0]).toMatchObject({
      actionId: 'act-d1',
      actionKind: 'delegate_member_work',
      targetRef: task.id
    })

    // E3 链接：delegation_message / member_turn / task 三行；义务 in_progress
    const links = listObligationLinks(store, data.obligationId)
    expect(links.map((link) => [link.linkKind, link.linkRef]).sort()).toEqual(
      [
        ['delegation_message', data.messageId],
        ['member_turn', turn.id],
        ['task', task.id]
      ].sort()
    )
    expect(getObligationById(store, data.obligationId)?.state).toBe('in_progress')
    expect(getObligationById(store, data.obligationId)?.sourceMessageId).toBe(ceoMessageId)
  })

  it('D2 问询型委派：kind inquiry、不写任务状态、pump 派发并写回成员回复', async () => {
    const { store, projectId } = setupProject()
    seedReadyRuntime(store)
    const memberId = addAgentMember(store, projectId, '研究员')
    const untouchedTask = addTask(store, projectId, '无关任务')
    const ceoMessageId = createCeoMessage(store, projectId, '帮我确认标题')
    const prompts: string[] = []
    setMemberWorkDriver({
      async dispatch(input) {
        const session = store.createAgentSession({ projectId, runtimeId: 'cli_codex', agentRole: 'research', surface: 'panel' })
        setAgentSessionMemberBinding(store, session.id, memberId, input.contextKey)
        input.onSessionReady!(session.id)
        store.appendAgentSessionEvent(session.id, 'tool', { text: 'SECRET_TOOL_ARGUMENT' })
        store.appendAgentSessionEvent(session.id, 'thought', { text: 'PRIVATE_THOUGHT' })
        expect(getMemberWorkTurn(store, input.deliveryId)?.sessionId).toBe(session.id)
        const reader = new ConversationMessageReader(store)
        const ref = { kind: 'member_direct' as const, projectId, memberId, conversationId: `direct:${projectId}:${memberId}` as const }
        const options = { memberWork: { limit: 10 } }
        const history = reader.read(ref, options).memberWork!
        expect(history[0]).toMatchObject({ status: 'running', activity: [{ type: 'tool' }] })
        expect(JSON.stringify(history)).not.toContain('SECRET_TOOL_ARGUMENT')
        expect(() => reader.read(ref, { ...options, viewer: { memberId } })).toThrow()
        prompts.push(input.prompt)
        return { turnRef: 'turn-ref-1', replyText: '可以发布，标题没有违规词', stopReason: null }
      }
    })
    let wakes = 0
    const tool = createManagerActionTool({
      store,
      projectId,
      policy: policyFor(store, projectId),
      startWorkflow: () => {
        wakes += 1
      }
    })
    const receipt = await tool.execute(
      delegateEnvelope(projectId, {
        actionId: 'act-d2',
        memberId,
        sourceMessageId: ceoMessageId,
        instruction: '核对标题是否符合平台规范',
        expectedResult: '是或否 + 一句理由'
      })
    )
    expect(receipt.status).toBe('applied')
    const data = receipt.data as { turnId: string; messageId: string; obligationId: string; taskId: string | null }
    expect(data.taskId).toBeNull()
    expect(wakes).toBe(0)

    // 问询回合被 pump 派发并收口
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('核对标题是否符合平台规范')
    expect(prompts[0]).toContain('预期结果：是或否 + 一句理由')
    const turn = getMemberWorkTurn(store, data.turnId)!
    expect(turn.kind).toBe('inquiry')
    expect(turn.taskId).toBeNull()
    expect(turn.status).toBe('succeeded')
    expect(turn.resultSummary).toBe('可以发布，标题没有违规词')
    expect(turn.sourceMessageId).toBe(ceoMessageId)
    expect(turn.expectedResult).toBe('是或否 + 一句理由')
    expect(turn.replyToConversation).toBe(true)
    expect(turn.obligationId).toBe(data.obligationId)
    expect(turn.delegationMessageId).toBe(data.messageId)

    // 不写任务状态：无关任务保持 todo 且无负责人
    const still = store.getTask(untouchedTask.id)!
    expect(still.status).toBe('todo')
    expect(still.assigneeMemberId ?? null).toBeNull()

    // 成功后成员回复写入群聊（作者是真实成员，不是系统也不是管家）
    const replies = teamRowsOfKind(store, projectId, ['member_reply'])
    expect(replies).toHaveLength(1)
    const reply = replies[0]!
    expect(reply).toMatchObject({
      author_kind: 'agent',
      author_member_id: memberId,
      source_kind: 'member_reply',
      source_id: `member_work_turn:${turn.id}:reply`,
      reply_to_id: data.messageId,
      task_id: null,
      revision: 1,
      mode: 'discuss'
    })
    expect(String(reply.body)).toContain('可以发布，标题没有违规词')
    // 同一收口只有成员回复，没有额外 member_work_turn 系统提示
    expect(teamRowsOfKind(store, projectId, ['member_work_turn'])).toHaveLength(0)
    expect(teamRowsOfKind(store, projectId, ['delegation_failed'])).toHaveLength(0)

    // 义务链接只有 delegation_message + member_turn（没有任务）
    expect(
      listObligationLinks(store, data.obligationId)
        .map((link) => link.linkKind)
        .sort()
    ).toEqual(['delegation_message', 'member_turn'])
    // V1.5 包 D（§5.6）：问询回合 succeeded 且无其它未结束关联 → 义务 satisfied
    const satisfied = getObligationById(store, data.obligationId)
    expect(satisfied?.state).toBe('satisfied')
    expect(satisfied?.satisfiedAt).not.toBeNull()
  })

  it('公开问询复用同一工作线程，工作记录按回合隔离，关闭工作记忆后恢复独立上下文', async () => {
    const { store, projectId } = setupProject()
    seedReadyRuntime(store)
    setTeamWorkMemoryEnabled(store, projectId, true)
    const memberId = addAgentMember(store, projectId, '研究员')
    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
    const session = store.createAgentSession({ projectId, runtimeId: 'cli_codex', agentRole: 'research', surface: 'panel' })
    const contexts: string[] = []
    setMemberWorkDriver({
      async dispatch(input) {
        contexts.push(input.contextKey)
        if (contexts.length <= 2) {
          setAgentSessionMemberBinding(store, session.id, memberId, input.contextKey)
          input.onSessionReady!(session.id)
          store.appendAgentSessionEvent(session.id, 'user', { memberWorkTurnId: input.deliveryId })
          store.appendAgentSessionEvent(session.id, contexts.length === 1 ? 'tool' : 'plan', {})
        }
        return { turnRef: input.deliveryId, replyText: '已回复', stopReason: null }
      }
    })
    const ids: string[] = []
    for (let index = 0; index < 3; index++) {
      if (index === 2) setTeamWorkMemoryEnabled(store, projectId, false)
      const receipt = await tool.execute(delegateEnvelope(projectId, {
        actionId: `memory-${index}`, memberId, sourceMessageId: createCeoMessage(store, projectId, `核对标题${index}`),
        instruction: `核对标题${index}`, expectedResult: '核对结果', replyToConversation: true
      }))
      expect(receipt.status, receipt.reason).toBe('applied')
      ids.push((receipt.data as { turnId: string }).turnId)
    }
    expect(contexts).toEqual(['member-work:team', 'member-work:team', `member-work:${ids[2]}`])
    const page = new ConversationMessageReader(store).read({
      kind: 'member_direct', projectId, memberId, conversationId: `direct:${projectId}:${memberId}`
    }, { memberWork: { limit: 10 } })
    const events = (id: string) => page.memberWork?.find((row) => row.id === id)?.activity.map((event) => event.type)
    expect(events(ids[0]!)).toEqual(['user', 'tool'])
    expect(events(ids[1]!)).toEqual(['user', 'plan'])
    expect(events(ids[2]!)).toEqual([])
  })

  it('D3 校验失败：回执 rejected，team_messages / member_work_turns / 义务与链接都不新增', async () => {
    const { store, projectId } = setupProject()
    const ready = seedReadyRuntime(store)
    const activeMemberId = addAgentMember(store, projectId, '可用成员')
    const inactiveMemberId = addAgentMember(store, projectId, '停用成员')
    store.db.prepare("UPDATE team_members SET status = 'inactive' WHERE id = ?").run(inactiveMemberId)
    const ceoMessageId = createCeoMessage(store, projectId)

    // 未验证引擎的成员（cli_claude 有缓存和握手，但没有实测）
    const claude = cacheInfo({ id: 'cli_claude' })
    // 不可用引擎的成员（cli_agy 探测为未安装）
    const agy = cacheInfo({ id: 'cli_agy', available: false, note: '未检测到可执行程序' })
    seedCache(ready, claude, agy)
    seedProtocol(store, claude, 'verified')
    const unverifiedMemberId = addAgentMember(store, projectId, '未验证成员', 'cli_claude')
    const unavailableMemberId = addAgentMember(store, projectId, '不可用成员', 'cli_agy')

    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
    const expectRejected = async (
      label: string,
      envelope: ManagerActionEnvelope,
      codeFragment?: string
    ): Promise<void> => {
      const before = counts(store, projectId)
      const receipt = await tool.execute(envelope)
      expect(receipt.status, label).toBe('rejected')
      if (codeFragment) {
        expect(String(receipt.reason), label).toContain(codeFragment)
        const data = receipt.data as { reasonCode?: string } | undefined
        if (data?.reasonCode !== undefined) expect(data.reasonCode, label).toBe(codeFragment)
      }
      expect(counts(store, projectId), `${label} 后无副作用`).toEqual(before)
    }

    // 成员停用
    await expectRejected(
      '成员停用',
      delegateEnvelope(projectId, {
        actionId: 'd3-inactive',
        memberId: inactiveMemberId,
        memberVersion: 1,
        sourceMessageId: ceoMessageId,
        instruction: '做点事',
        expectedResult: '结果'
      })
    )
    // 成员不存在（目标解析阶段拒绝）
    await expectRejected(
      '成员不存在',
      delegateEnvelope(projectId, {
        actionId: 'd3-missing-member',
        memberId: 'tmm-not-exist',
        sourceMessageId: ceoMessageId,
        instruction: '做点事',
        expectedResult: '结果'
      }),
      'MANAGER_ACTION_TARGET_INVALID'
    )

    // 任务不是 todo
    const runningTask = addTask(store, projectId, '进行中任务')
    store.db.prepare("UPDATE tasks SET status = 'running' WHERE id = ?").run(runningTask.id)
    store.savePlanConfirmation('plan-d3-running', projectId, [runningTask.id])
    await expectRejected(
      '任务不是 todo',
      delegateEnvelope(projectId, {
        actionId: 'd3-not-todo',
        memberId: activeMemberId,
        taskId: runningTask.id,
        taskVersion: managerTaskStateVersion(store.getTask(runningTask.id)!),
        sourceMessageId: ceoMessageId,
        instruction: '做任务',
        expectedResult: '交付物'
      })
    )

    // 未确认计划
    const unplannedTask = addTask(store, projectId, '未确认计划任务')
    await expectRejected(
      '未确认计划',
      delegateEnvelope(projectId, {
        actionId: 'd3-no-plan',
        memberId: activeMemberId,
        taskId: unplannedTask.id,
        taskVersion: managerTaskStateVersion(unplannedTask),
        sourceMessageId: ceoMessageId,
        instruction: '做任务',
        expectedResult: '交付物'
      })
    )

    // 依赖未满足
    const upstream = addTask(store, projectId, '上游任务')
    const downstream = addTask(store, projectId, '下游任务')
    store.savePlanConfirmation('plan-d3-dep', projectId, [upstream.id, downstream.id])
    store.db
      .prepare(
        `INSERT INTO task_dependencies (project_id, task_id, upstream_task_id, ordinal, source_mask)
         VALUES (?, ?, ?, 0, ?)`
      )
      .run(projectId, downstream.id, upstream.id, TASK_DEPENDENCY_SOURCE_EXPLICIT)
    await expectRejected(
      '依赖未满足',
      delegateEnvelope(projectId, {
        actionId: 'd3-dep',
        memberId: activeMemberId,
        taskId: downstream.id,
        taskVersion: managerTaskStateVersion(downstream),
        sourceMessageId: ceoMessageId,
        instruction: '做任务',
        expectedResult: '交付物'
      })
    )

    // 引擎未实测
    await expectRejected(
      '引擎未实测',
      delegateEnvelope(projectId, {
        actionId: 'd3-unverified',
        memberId: unverifiedMemberId,
        sourceMessageId: ceoMessageId,
        instruction: '问一句',
        expectedResult: '回答'
      }),
      'MEMBER_RUNTIME_NOT_VERIFIED'
    )

    // 引擎不可用
    await expectRejected(
      '引擎不可用',
      delegateEnvelope(projectId, {
        actionId: 'd3-unavailable',
        memberId: unavailableMemberId,
        sourceMessageId: ceoMessageId,
        instruction: '问一句',
        expectedResult: '回答'
      }),
      'MEMBER_RUNTIME_UNAVAILABLE'
    )

    // sourceMessageId 不存在
    await expectRejected(
      '来源消息不存在',
      delegateEnvelope(projectId, {
        actionId: 'd3-source-missing',
        memberId: activeMemberId,
        sourceMessageId: 'tmsg-not-exist',
        instruction: '问一句',
        expectedResult: '回答'
      }),
      'SOURCE_MESSAGE_NOT_FOUND'
    )

    // instruction / expectedResult 为空（zod 层拒绝）与纯空白（宿主校验拒绝）
    await expectRejected(
      'instruction 为空',
      delegateEnvelope(projectId, {
        actionId: 'd3-empty-instruction',
        memberId: activeMemberId,
        sourceMessageId: ceoMessageId,
        instruction: '',
        expectedResult: '回答'
      })
    )
    await expectRejected(
      'expectedResult 为空',
      delegateEnvelope(projectId, {
        actionId: 'd3-empty-expected',
        memberId: activeMemberId,
        sourceMessageId: ceoMessageId,
        instruction: '问一句',
        expectedResult: ''
      })
    )
    await expectRejected(
      'instruction 纯空白',
      delegateEnvelope(projectId, {
        actionId: 'd3-blank-instruction',
        memberId: activeMemberId,
        sourceMessageId: ceoMessageId,
        instruction: '   ',
        expectedResult: '回答'
      }),
      'DELEGATION_PAYLOAD_INVALID'
    )
  })

  it('E3b 已 satisfied / closed 的义务不被委派或失败推进覆盖；同一关联幂等', () => {
    const { store, projectId } = setupProject()
    const obligation = ensureObligationForSourceMessage(store, {
      projectId,
      sourceMessageId: 'tmsg-e3b',
      initialState: 'in_progress'
    })
    expect(obligation.state).toBe('in_progress')
    addObligationLink(store, { projectId, obligationId: obligation.id, linkKind: 'task', linkRef: 'task-e3b' })
    addObligationLink(store, { projectId, obligationId: obligation.id, linkKind: 'task', linkRef: 'task-e3b' })
    expect(listObligationLinks(store, obligation.id)).toHaveLength(1)

    store.db
      .prepare("UPDATE manager_request_obligations SET state = 'satisfied', satisfied_at = ? WHERE id = ?")
      .run('2026-12-26T10:00:00.000Z', obligation.id)
    expect(markObligationInProgress(store, obligation.id)?.state).toBe('satisfied')
    expect(markObligationNeedsFollowup(store, obligation.id)?.state).toBe('satisfied')
    expect(getObligationById(store, obligation.id)?.satisfiedAt).toBe('2026-12-26T10:00:00.000Z')
  })

  it('D4 sourceMessageId 缺省取本回合 ceo_request 的 ref（映射到团队消息）；都没有则拒绝 SOURCE_MESSAGE_REQUIRED', async () => {
    const { store, projectId } = setupProject()
    seedReadyRuntime(store)
    const memberId = addAgentMember(store, projectId, '文案写手')
    const teamMessageId = createCeoMessage(store, projectId, '把文案安排下去')
    // 真实链路：ceo_request 事件的 ref 是 bot 用户消息 id，团队消息落库后 source_id 指向它
    store.db.prepare('UPDATE team_messages SET source_id = ? WHERE id = ?').run('bm_user_42', teamMessageId)
    enqueueManagerEvent(store, projectId, {
      eventId: 'ceo_request:bm_user_42',
      type: 'ceo_request',
      ref: 'bm_user_42',
      occurredAt: new Date().toISOString(),
      stateVersion: 0
    })
    const turnId = 'mgr_ceo_bm_user_42'
    claimManagerEvents(store, projectId, ['ceo_request:bm_user_42'], turnId)

    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId), turnId })
    const receipt = await tool.execute(
      delegateEnvelope(projectId, {
        actionId: 'act-d4-fallback',
        memberId,
        instruction: '写一条口播',
        expectedResult: '口播稿'
      })
    )
    expect(receipt.status).toBe('applied')
    const data = receipt.data as { turnId: string; messageId: string; obligationId: string }
    const turn = getMemberWorkTurn(store, data.turnId)!
    expect(turn.sourceMessageId).toBe(teamMessageId)
    const messageRow = store.db.prepare('SELECT reply_to_id FROM team_messages WHERE id = ?').get(data.messageId) as {
      reply_to_id?: string
    }
    expect(messageRow.reply_to_id).toBe(teamMessageId)
    expect(getObligationById(store, data.obligationId)?.sourceMessageId).toBe(teamMessageId)

    // 两者都没有：拒绝 SOURCE_MESSAGE_REQUIRED，不产生任何行
    const noTurnTool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
    const before = counts(store, projectId)
    const rejected = await noTurnTool.execute(
      delegateEnvelope(projectId, {
        actionId: 'act-d4-none',
        memberId,
        instruction: '写一条口播',
        expectedResult: '口播稿'
      })
    )
    expect(rejected.status).toBe('rejected')
    expect(String(rejected.reason)).toContain('SOURCE_MESSAGE_REQUIRED')
    expect((rejected.data as { reasonCode?: string } | undefined)?.reasonCode).toBe('SOURCE_MESSAGE_REQUIRED')
    expect(counts(store, projectId)).toEqual(before)
  })

  it('D4b 真实群聊发送中（团队消息 source_id 尚未回填）：缺省来源经 ceo_request 义务拿到占位团队消息 id', async () => {
    const { store, projectId } = setupProject()
    seedReadyRuntime(store)
    const memberId = addAgentMember(store, projectId, '文案写手')
    const teamMessageId = createCeoMessage(store, projectId, '把文案安排下去')
    // 模拟 routeTeamSend：占位团队消息已落库，但 source_id 要等 bot.send 返回后才回填
    const placeholderSource = store.db
      .prepare('SELECT source_id FROM team_messages WHERE id = ?')
      .get(teamMessageId) as { source_id?: string | null }
    expect(placeholderSource.source_id ?? null).toBeNull()
    const obligation = ensureObligationForSourceMessage(store, {
      projectId,
      sourceMessageId: teamMessageId,
      sourceEventId: 'ceo_request:bm_inflight',
      initialState: 'open'
    })
    enqueueManagerEvent(
      store,
      projectId,
      {
        eventId: 'ceo_request:bm_inflight',
        type: 'ceo_request',
        ref: 'bm_inflight',
        occurredAt: new Date().toISOString(),
        stateVersion: 0
      },
      { text: '把文案安排下去', obligationId: obligation.id }
    )
    const turnId = 'mgr_ceo_bm_inflight'
    claimManagerEvents(store, projectId, ['ceo_request:bm_inflight'], turnId)

    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId), turnId })
    const receipt = await tool.execute(
      delegateEnvelope(projectId, {
        actionId: 'act-d4b-inflight',
        memberId,
        instruction: '写一条口播',
        expectedResult: '口播稿'
      })
    )
    expect(receipt.status).toBe('applied')
    const data = receipt.data as { turnId: string; messageId: string; obligationId: string }
    expect(data.obligationId).toBe(obligation.id)
    const turn = getMemberWorkTurn(store, data.turnId)!
    expect(turn.sourceMessageId).toBe(teamMessageId)
    const messageRow = store.db.prepare('SELECT reply_to_id FROM team_messages WHERE id = ?').get(data.messageId) as {
      reply_to_id?: string
    }
    expect(messageRow.reply_to_id).toBe(teamMessageId)
  })

  it('D5 replyToConversation = false：成功后不写成员回复群消息，只进回合 / 回执', async () => {
    const { store, projectId } = setupProject()
    seedReadyRuntime(store)
    const memberId = addAgentMember(store, projectId, '研究员')
    const ceoMessageId = createCeoMessage(store, projectId)
    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
    const receipt = await tool.execute(
      delegateEnvelope(projectId, {
        actionId: 'act-d5',
        memberId,
        sourceMessageId: ceoMessageId,
        instruction: '核对标题',
        expectedResult: '简短结论',
        replyToConversation: false
      })
    )
    expect(receipt.status).toBe('applied')
    const data = receipt.data as { turnId: string; messageId: string }
    const turn = getMemberWorkTurn(store, data.turnId)!
    expect(turn.replyToConversation).toBe(false)
    finishMemberWorkTurn(store, turn.id, {
      status: 'succeeded',
      resultSummary: '标题没问题',
      selfReportNotApplicable: true
    })
    expect(teamRowsOfKind(store, projectId, ['member_reply'])).toHaveLength(0)
    expect(teamRowsOfKind(store, projectId, ['delegation_failed'])).toHaveLength(0)
    // 既有 postTurnNotice 仍在（非委派回群不改变原系统提示）
    expect(teamRowsOfKind(store, projectId, ['member_work_turn'])).toHaveLength(1)
    expect(getMemberWorkTurn(store, turn.id)?.resultSummary).toBe('标题没问题')
  })

  it('D6 成员回合失败：不写冒充成员的回复，写 delegation_failed 系统消息（带原因），义务进 needs_followup', async () => {
    const { store, projectId } = setupProject()
    seedReadyRuntime(store)
    const memberId = addAgentMember(store, projectId, '研究员')
    const ceoMessageId = createCeoMessage(store, projectId)
    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
    const receipt = await tool.execute(
      delegateEnvelope(projectId, {
        actionId: 'act-d6',
        memberId,
        sourceMessageId: ceoMessageId,
        instruction: '核对标题是否符合规范',
        expectedResult: '是或否'
      })
    )
    expect(receipt.status).toBe('applied')
    const data = receipt.data as { turnId: string; messageId: string; obligationId: string }
    finishMemberWorkTurn(store, data.turnId, {
      status: 'failed',
      resultSummary: '模型调用失败',
      blockerText: '引擎返回缺少 summary',
      selfReportNotApplicable: true
    })
    expect(teamRowsOfKind(store, projectId, ['member_reply'])).toHaveLength(0)
    const failed = teamRowsOfKind(store, projectId, ['delegation_failed'])
    expect(failed).toHaveLength(1)
    const row = failed[0]!
    expect(row).toMatchObject({
      author_kind: 'system',
      source_kind: 'delegation_failed',
      reply_to_id: data.messageId,
      task_id: null,
      revision: 1
    })
    const body = String(row.body)
    expect(body).toContain('研究员')
    expect(body).toContain('核对标题是否符合规范')
    expect(body).toContain('引擎返回缺少 summary')
    // 同一收口不重复：没有额外的通用系统提示
    expect(teamRowsOfKind(store, projectId, ['member_work_turn'])).toHaveLength(0)
    expect(getObligationById(store, data.obligationId)?.state).toBe('needs_followup')
  })
})

// ==================== H. 群聊动态 ====================

describe('H 群聊动态', () => {
  it('H1 team_member_invite / team_member_deactivate applied → 宿主系统动态消息', async () => {
    const { store, projectId } = setupProject()
    seedReadyRuntime(store)
    const ports = {
      runtimeAvailability: () => ({ available: true, reason: null, notes: [] }),
      budgetAvailability: () => ({ status: 'ok' as const, reasonCode: null, reason: null })
    }
    const tool = createManagerActionTool({
      store,
      projectId,
      policy: policyFor(store, projectId, { autoTeamMemberLifecycle: true }),
      teamMemberLifecyclePorts: ports
    })
    const inviteReceipt = await tool.execute({
      actionId: 'h1-invite',
      projectId,
      targetRef: projectId,
      expectedVersion: 0,
      reason: '需要文案成员',
      action: {
        kind: 'team_member_invite',
        payload: {
          displayName: '文案写手',
          role: 'research',
          responsibility: '写文案',
          runtimeId: 'cli_codex'
        }
      }
    })
    expect(inviteReceipt.status).toBe('applied')
    const invitedMemberId = (inviteReceipt.data as { memberId: string }).memberId
    expect(listTeamMembers(store, projectId).some((member) => member.id === invitedMemberId)).toBe(true)
    const joined = teamRowsOfKind(store, projectId, ['team_member_joined'])
    expect(joined).toHaveLength(1)
    expect(joined[0]).toMatchObject({
      author_kind: 'system',
      source_kind: 'team_member_joined',
      source_id: invitedMemberId,
      revision: 1,
      task_id: null
    })
    expect(String(joined[0]!.body)).toBe('项目管家邀请了「文案写手」加入项目')

    const deactivateReceipt = await tool.execute({
      actionId: 'h1-deactivate',
      projectId,
      targetRef: invitedMemberId,
      expectedVersion: 0,
      reason: '项目不需要这个成员了',
      action: { kind: 'team_member_deactivate', payload: { memberId: invitedMemberId, strategy: 'wait' } }
    })
    expect(deactivateReceipt.status).toBe('applied')
    const deactivated = teamRowsOfKind(store, projectId, ['team_member_deactivated'])
    expect(deactivated).toHaveLength(1)
    expect(deactivated[0]).toMatchObject({
      author_kind: 'system',
      source_kind: 'team_member_deactivated',
      source_id: invitedMemberId,
      revision: 1,
      task_id: null
    })
    expect(String(deactivated[0]!.body)).toBe('「文案写手」已停用')
  })

  it('H2 一次委派 → 群聊顺序：管家委派消息（@）→ 成员回复；同一收口不重复两条提示', async () => {
    const { store, projectId } = setupProject()
    seedReadyRuntime(store)
    const memberId = addAgentMember(store, projectId, '文案写手')
    const ceoMessageId = createCeoMessage(store, projectId)
    setMemberWorkDriver({
      async dispatch() {
        return { turnRef: 'h2-turn', replyText: '文案已经写好了', stopReason: null }
      }
    })
    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
    const receipt = await tool.execute(
      delegateEnvelope(projectId, {
        actionId: 'h2-delegate',
        memberId,
        sourceMessageId: ceoMessageId,
        instruction: '写一条发布文案',
        expectedResult: '一段 100 字以内的文案'
      })
    )
    expect(receipt.status).toBe('applied')
    const rows = teamRowsOfKind(store, projectId, [
      'manager_delegation',
      'member_reply',
      'member_work_turn',
      'delegation_failed'
    ])
    expect(rows.map((row) => row.source_kind)).toEqual(['manager_delegation', 'member_reply'])
    expect(Number(rows[0]!.seq)).toBeLessThan(Number(rows[1]!.seq))
    expect(rows[1]!.reply_to_id).toBe(rows[0]!.id)
    expect(rows[1]!.author_kind).toBe('agent')
    expect(rows[1]!.author_member_id).toBe(memberId)
    expect(JSON.parse(String(rows[0]!.mention_ids_json))).toEqual([memberId])
    expect(rows[0]!.reply_to_id).toBe(ceoMessageId)
  })

  it('H3 模型文本宣称「已派给 X / 已创建 Y」但没有生效回执：不产生任何 team_messages', async () => {
    const { store, projectId } = setupProject()
    seedReadyRuntime(store)
    const memberId = addAgentMember(store, projectId, '文案写手')
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-h3-'))
    tempDirs.push(dir)
    allowFreeManagerRuntime(store, projectId, 'cli_codex')
    const binding: RuntimeBinding = {
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      modelOverride: null,
      mediaRuntimeId: null,
      enableAiMediaGen: false,
      scope: 'project',
      updatedAt: new Date().toISOString()
    }
    const runner = createManagerTurnRunner({
      store,
      dataDir: dir,
      cliRunnerOverride: (async () => ({
        data: {
          reply: '已派给文案写手，并已创建「文案交付」任务，马上出稿。',
          actions: [],
          reads: []
        },
        modelUsed: 'test-model'
      })) as unknown as typeof runStructuredCli
    })
    await runner.run({ projectId, text: '请写完给我', binding })
    // 没有生效的 delegate_member_work 回执：不产生委派 @ 消息、成员回复或失败系统消息
    expect(teamRowsOfKind(store, projectId, ['manager_delegation', 'member_reply', 'delegation_failed'])).toHaveLength(0)
    // 既有管家回复投影（bot_message）可以有，但不得带 @；可见 @ 只能来自真实生效的委派
    const allRows = store.db
      .prepare('SELECT source_kind, source_id, body, mention_ids_json, reply_to_id, author_kind FROM team_messages WHERE project_id = ?')
      .all(projectId) as Array<Record<string, unknown>>
    for (const row of allRows) {
      expect(row.source_kind).toBe('bot_message')
      expect(String(row.mention_ids_json)).toBe('[]')
      expect(row.reply_to_id).toBeNull()
    }
    const turns = store.db
      .prepare('SELECT COUNT(*) AS n FROM member_work_turns WHERE project_id = ?')
      .get(projectId) as { n?: number }
    expect(Number(turns.n ?? 0)).toBe(0)
    void memberId
  })
})


describe('V0.2 P2 问询失败分类与替补接手（真机根因回归）', () => {
  it('确定性模型不可用错误落 failed，管家可用 retryOfTurnId 委派替补、交付后义务 satisfied 且回放幂等', async () => {
    const { store, projectId } = setupProject()
    seedReadyRuntime(store)
    const writerId = addAgentMember(store, projectId, '原文案写手')
    const subId = addAgentMember(store, projectId, '替补文案写手')
    const ceoMessageId = createCeoMessage(store, projectId, '@原文案写手 请给我个文案')

    let calls = 0
    setMemberWorkDriver({
      async dispatch(input) {
        calls += 1
        if (input.memberId === writerId) {
          const message = "The 'gpt-nonexistent-tk-test-999' model is not supported when using Codex with a ChatGPT account."
          throw attachEngineFailure(new Error(message), {
            runtime: 'cli_codex',
            kind: 'model_unavailable',
            retryable: true,
            message,
            source: 'codex_session'
          })
        }
        return { turnRef: 'sub-turn', replyText: '替补成稿：把烦恼捏扁，快乐回弹。', stopReason: 'end_turn' }
      }
    })
    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
    const first = await tool.execute(delegateEnvelope(projectId, {
      actionId: 'act-orig-writer',
      memberId: writerId,
      sourceMessageId: ceoMessageId
    }))
    expect(first.status).toBe('applied')
    const firstTurnId = (first.data as { turnId: string }).turnId
    const origTurn = getMemberWorkTurn(store, firstTurnId)!
    expect(origTurn.status).toBe('failed')
    expect(canRetryInquiry(store, projectId, ceoMessageId, firstTurnId)).toBe(true)

    const rowByRef = store.db
      .prepare("SELECT event_id, payload_json FROM manager_events WHERE type = 'member_turn_finished' AND ref = ?")
      .get(firstTurnId) as { event_id: string; payload_json: string } | undefined
    expect(rowByRef).toBeTruthy()
    const payload = JSON.parse(rowByRef!.payload_json) as { failureKind?: string; failure?: { kind: string } }
    expect(payload.failureKind).toBe('model_unavailable')
    expect(payload.failure?.kind).toBe('model_unavailable')

    const secondEnvelope = delegateEnvelope(projectId, {
      actionId: 'act-sub-writer-takeover',
      memberId: subId,
      sourceMessageId: ceoMessageId,
      retryOfTurnId: firstTurnId,
      instruction: '接手写这条解压玩具文案'
    })
    const second = await tool.execute(secondEnvelope)
    expect(second.status).toBe('applied')
    const subTurnId = (second.data as { turnId: string }).turnId
    expect(getMemberWorkTurn(store, subTurnId)!.status).toBe('succeeded')
    const obligationId = (second.data as { obligationId: string }).obligationId
    expect(getObligationById(store, obligationId)?.state).toBe('satisfied')
    expect(canRetryInquiry(store, projectId, ceoMessageId, firstTurnId)).toBe(false)

    const delegationsBefore = store.db
      .prepare("SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ? AND source_kind = 'manager_delegation'")
      .get(projectId) as { n: number }
    expect(Number(delegationsBefore.n)).toBe(2)

    // 同一失败事件重放与同一 actionId 动作重放均不产生第二个成员回合或第二条群 @ 消息
    const dupEvent = enqueueManagerEvent(
      store,
      projectId,
      {
        eventId: rowByRef!.event_id,
        type: 'member_turn_finished',
        ref: firstTurnId,
        occurredAt: new Date().toISOString(),
        stateVersion: 0
      },
      payload
    )
    expect(dupEvent.duplicate).toBe(true)
    const replay = await tool.execute(secondEnvelope)
    expect(replay).toEqual(second)
    const turnsAfter = store.db
      .prepare('SELECT COUNT(*) AS n FROM member_work_turns WHERE project_id = ?')
      .get(projectId) as { n: number }
    expect(Number(turnsAfter.n)).toBe(2)
    expect(calls).toBe(2)
  })

  it('超时/结果不明仍保持 uncertain 且不能被 retryOfTurnId 直接接手（先对账不盲重）', async () => {
    const { store, projectId } = setupProject()
    seedReadyRuntime(store)
    const writerId = addAgentMember(store, projectId, '超时写手')
    const subId = addAgentMember(store, projectId, '候选替补')
    const ceoMessageId = createCeoMessage(store, projectId)

    setMemberWorkDriver({
      async dispatch() {
        throw new Error('DSH ACP prompt timed out after 90000ms')
      }
    })
    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
    const first = await tool.execute(delegateEnvelope(projectId, {
      actionId: 'act-timeout-orig',
      memberId: writerId,
      sourceMessageId: ceoMessageId
    }))
    expect(first.status).toBe('applied')
    const turnId = (first.data as { turnId: string }).turnId
    expect(getMemberWorkTurn(store, turnId)!.status).toBe('uncertain')
    expect(canRetryInquiry(store, projectId, ceoMessageId, turnId)).toBe(false)

    const rejected = await tool.execute(delegateEnvelope(projectId, {
      actionId: 'act-timeout-takeover',
      memberId: subId,
      sourceMessageId: ceoMessageId,
      retryOfTurnId: turnId
    }))
    expect(rejected.status).toBe('rejected')
    expect(rejected.reason).toContain('INVALID_INQUIRY_RETRY')
  })

  it('显式 sourceMessageId 传 bot 消息 id（ceo_request.ref）时映射回真实团队消息 id', async () => {
    const { store, projectId } = setupProject()
    seedReadyRuntime(store)
    const memberId = addAgentMember(store, projectId, '文案成员')
    const ceoMessageId = createCeoMessage(store, projectId)
    const botMsgId = 'msg_bot_ceo_source_test_1'
    store.db
      .prepare('UPDATE team_messages SET source_id = ? WHERE id = ?')
      .run(botMsgId, ceoMessageId)

    setMemberWorkDriver({
      async dispatch() {
        return { turnRef: 't-ok', replyText: '收到文案要求', stopReason: 'end_turn' }
      }
    })
    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
    const receipt = await tool.execute(delegateEnvelope(projectId, {
      actionId: 'act-source-map',
      memberId,
      sourceMessageId: botMsgId
    }))
    expect(receipt.status).toBe('applied')
    const turnId = (receipt.data as { turnId: string }).turnId
    expect(getMemberWorkTurn(store, turnId)!.sourceMessageId).toBe(ceoMessageId)
  })

  it('回合进行中 source_id 未回填时，显式 sourceMessageId 可经义务 source_event_id 解析到团队消息', async () => {
    const { store, projectId } = setupProject()
    seedReadyRuntime(store)
    const memberId = addAgentMember(store, projectId, '文案成员2')
    const ceoMessageId = createCeoMessage(store, projectId)
    // 模拟 bot.send 尚未回填 source_id 的窗口：source_id 改成未关联值，但义务已存在
    store.db.prepare('UPDATE team_messages SET source_id = ? WHERE id = ?').run('pending-backfill', ceoMessageId)
    ensureObligationForSourceMessage(store, { projectId, sourceMessageId: ceoMessageId, initialState: 'open' })
    store.db
      .prepare('UPDATE manager_request_obligations SET source_event_id = ? WHERE project_id = ? AND source_message_id = ?')
      .run('ceo_request:msg_midturn_ref', projectId, ceoMessageId)

    setMemberWorkDriver({
      async dispatch() {
        return { turnRef: 't-mid', replyText: '收到', stopReason: 'end_turn' }
      }
    })
    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
    const receipt = await tool.execute(delegateEnvelope(projectId, {
      actionId: 'act-source-midturn-map',
      memberId,
      sourceMessageId: 'msg_midturn_ref'
    }))
    expect(receipt.status).toBe('applied')
    const turnId = (receipt.data as { turnId: string }).turnId
    expect(getMemberWorkTurn(store, turnId)!.sourceMessageId).toBe(ceoMessageId)
  })
})


describe('问询回合终态主动唤醒回调', () => {
  it('终态迁移发出事件后防抖触发一次回调，重复幂等收口不重复触发', async () => {
    const { store, projectId } = setupProject()
    const memberId = addAgentMember(store, projectId, '被观察成员')
    const ceoMessageId = createCeoMessage(store, projectId)
    const t1 = createMemberWorkTurn(store, {
      projectId, memberId, managerActionId: 'wake-t1', kind: 'inquiry', title: '问1', instructionText: '答1', sourceMessageId: ceoMessageId
    })
    const t2 = createMemberWorkTurn(store, {
      projectId, memberId, managerActionId: 'wake-t2', kind: 'inquiry', title: '问2', instructionText: '答2', sourceMessageId: ceoMessageId
    })
    const wokenProjects: string[] = []
    setMemberTurnFinishedWake((pid) => { wokenProjects.push(pid) })

    finishMemberWorkTurn(store, t1.id, { status: 'succeeded', resultSummary: '答1' })
    finishMemberWorkTurn(store, t2.id, { status: 'failed', resultSummary: '失败2' })
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(wokenProjects).toEqual([projectId])

    // 幂等重入同状态直接早退，不重新排定唤醒
    finishMemberWorkTurn(store, t1.id, { status: 'succeeded', resultSummary: '答1' })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(wokenProjects).toEqual([projectId])
  })
})

describe('计划任务在后台 task_failed 回合中的换人接续溯源', () => {
  it('propose_plan 计划任务失败后，后台 task_failed 回合省略 sourceMessageId 仍可溯源原 CEO 发起消息并换人恢复', async () => {
    const { store, projectId } = setupProject()
    seedReadyRuntime(store)
    const memberA = addAgentMember(store, projectId, '初级合规员A')
    const memberB = addAgentMember(store, projectId, '合规替补B')
    const kickoffMsgId = createCeoMessage(store, projectId, '启动冷启动战役并拆解计划')
    store.db.prepare('UPDATE team_messages SET source_id = ? WHERE id = ?').run('bm_kickoff_1', kickoffMsgId)
    enqueueManagerEvent(store, projectId, {
      eventId: 'ceo_request:bm_kickoff_1',
      type: 'ceo_request',
      ref: 'bm_kickoff_1',
      occurredAt: new Date().toISOString(),
      stateVersion: 0
    })
    const kickoffTurnId = 'mgr_ceo_bm_kickoff_1'
    claimManagerEvents(store, projectId, ['ceo_request:bm_kickoff_1'], kickoffTurnId)

    // 用 propose_plan 创建并自动确认计划任务
    const planTool = createManagerActionTool({
      store,
      projectId,
      policy: policyFor(store, projectId),
      turnId: kickoffTurnId
    })
    const planReceipt = await planTool.execute({
      projectId,
      actionId: 'act-plan-kickoff',
      targetRef: projectId,
      expectedVersion: 0,
      reason: '拆解计划',
      action: {
        kind: 'propose_plan',
        payload: {
          summary: '合规审查计划',
          items: [
            {
              key: 't3_compliance',
              title: '双渠道合规审查',
              deliverable: '合规清单.md',
              description: '核对文案红线',
              taskType: 'compliance',
              agentRole: 'compliance',
              assigneeMemberId: memberA,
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
              executorSupported: true,
              execution: genericDocumentExecution([], ['核查红线'])
            }
          ]
        }
      }
    })
    expect(planReceipt.status).toBe('applied')
    const planTask = store.listTasks(projectId)[0]!
    expect(planTask.sourceMessageId ?? null).toBeNull()
    expect(planTask.assigneeMemberId).toBe(memberA)

    // 模拟 T3 运行中失败，后台 task_failed 事件唤醒独立回合（无 ceo_request）
    store.transitionTask({ taskId: planTask.id, toStatus: 'failed', actor: 'bot', reason: 'model_unavailable' })
    const failedTask = store.getTask(planTask.id)!
    enqueueManagerEvent(store, projectId, {
      eventId: `task_failed:${failedTask.id}:run_1`,
      type: 'task_failed',
      ref: failedTask.id,
      occurredAt: new Date().toISOString(),
      stateVersion: managerTaskStateVersion(failedTask)
    })
    const eventTurnId = 'mgr_event_task_failed_1'
    claimManagerEvents(store, projectId, [`task_failed:${failedTask.id}:run_1`], eventTurnId)

    let woken = 0
    const eventTool = createManagerActionTool({
      store,
      projectId,
      policy: policyFor(store, projectId),
      turnId: eventTurnId,
      startWorkflow: () => { woken += 1 }
    })
    const recoverReceipt = await eventTool.execute({
      projectId,
      actionId: 'act-recover-plan-task',
      targetRef: failedTask.id,
      expectedVersion: managerTaskStateVersion(failedTask),
      reason: '原合规员模型不可用，换替补接手同一计划任务',
      action: {
        kind: 'delegate_member_work',
        payload: {
          memberId: memberB,
          taskId: failedTask.id,
          instruction: '接手完成合规红线审查',
          expectedResult: '合规清单.md'
        }
      }
    })
    expect(recoverReceipt.status).toBe('applied')
    expect(woken).toBe(1)
    const recovered = store.getTask(failedTask.id)!
    expect(recovered.status).toBe('todo')
    expect(recovered.assigneeMemberId).toBe(memberB)
    const data = recoverReceipt.data as { turnId: string; messageId: string; obligationId: string | null; recoveredFailedTask: boolean }
    expect(data.recoveredFailedTask).toBe(true)
    expect(getMemberWorkTurn(store, data.turnId)?.sourceMessageId).toBe(kickoffMsgId)
    expect(data.obligationId).toBeTruthy()
    const msgRow = store.db.prepare('SELECT reply_to_id, task_id FROM team_messages WHERE id = ?').get(data.messageId) as {
      reply_to_id?: string | null
      task_id?: string | null
    }
    expect(msgRow.reply_to_id).toBe(kickoffMsgId)
    expect(msgRow.task_id).toBe(failedTask.id)
  })

  it('无来源聊天消息的独立已确认计划任务失败后，后台换人接续允许 sourceMessageId=null 且不伪造义务', async () => {
    const { store, projectId } = setupProject()
    seedReadyRuntime(store)
    const memberA = addAgentMember(store, projectId, '原成员A')
    const memberB = addAgentMember(store, projectId, '替补成员B')

    // 程序化创建已确认计划任务（无任何 CEO 群聊消息）
    const task = store.createTask({
      projectId,
      title: '独立计划任务',
      taskType: 'research',
      agentRole: 'research',
      assigneeMemberId: memberA,
      execution: genericDocumentExecution([], ['交付简报'])
    })
    store.db
      .prepare('INSERT INTO plan_confirmations (preview_token, project_id, task_ids_json, version, created_at) VALUES (?, ?, ?, 1, ?)')
      .run('plan_standalone_1', projectId, JSON.stringify([task.id]), new Date().toISOString())
    store.transitionTask({ taskId: task.id, toStatus: 'failed', actor: 'bot', reason: 'model_unavailable' })
    const failedTask = store.getTask(task.id)!

    let woken = 0
    const tool = createManagerActionTool({
      store,
      projectId,
      policy: policyFor(store, projectId),
      turnId: 'mgr_event_standalone_fail',
      startWorkflow: () => { woken += 1 }
    })
    const receipt = await tool.execute({
      projectId,
      actionId: 'act-recover-standalone-plan',
      targetRef: failedTask.id,
      expectedVersion: managerTaskStateVersion(failedTask),
      reason: '换替补恢复独立计划任务',
      action: {
        kind: 'delegate_member_work',
        payload: {
          memberId: memberB,
          taskId: failedTask.id,
          instruction: '请接手完成调研简报',
          expectedResult: '调研简报.md'
        }
      }
    })
    expect(receipt.status).toBe('applied')
    expect(woken).toBe(1)
    expect(store.getTask(failedTask.id)?.status).toBe('todo')
    expect(store.getTask(failedTask.id)?.assigneeMemberId).toBe(memberB)
    const data = receipt.data as { turnId: string; messageId: string; obligationId: string | null }
    expect(data.obligationId).toBeNull()
    expect(getMemberWorkTurn(store, data.turnId)?.sourceMessageId).toBeNull()
    const obligationsCount = (store.db.prepare('SELECT COUNT(*) AS n FROM manager_request_obligations WHERE project_id = ?').get(projectId) as { n: number }).n
    expect(obligationsCount).toBe(0)
  })

  it('member_turn_finished 按真实 requiresHumanArtifactReview 计算 requiresHumanReview（单文档任务为 false，多输出/发布任务为 true）', () => {
    const { store, projectId } = setupProject()
    seedReadyRuntime(store)
    updateManagerSettings(store, projectId, { enabled: true })
    const memberId = addAgentMember(store, projectId, '研究成员')

    const autoReviewTask = store.createTask({
      projectId,
      title: '单文档调研简报',
      taskType: 'research',
      agentRole: 'research',
      assigneeMemberId: memberId,
      execution: genericDocumentExecution([], ['300字内调研简报'])
    })
    const turnAuto = createMemberWorkTurn(store, {
      projectId,
      memberId,
      managerActionId: 'act-auto-review-turn',
      kind: 'task',
      taskId: autoReviewTask.id,
      title: '单文档调研简报',
      instructionText: '完成调研简报'
    })
    finishMemberWorkTurn(store, turnAuto.id, {
      status: 'succeeded',
      resultSummary: '已交付单文档调研简报',
      emitInquiryEvent: true
    })
    const autoEventRow = store.db
      .prepare("SELECT payload_json FROM manager_events WHERE type = 'member_turn_finished' AND ref = ?")
      .get(turnAuto.id) as { payload_json: string } | undefined
    expect(autoEventRow).toBeTruthy()
    expect(JSON.parse(autoEventRow!.payload_json).requiresHumanReview).toBe(false)

    const multiOutputTask = store.createTask({
      projectId,
      title: '多产物包任务',
      taskType: 'content',
      agentRole: 'creative',
      assigneeMemberId: memberId,
      execution: {
        mode: 'agent',
        executorId: 'generic_agent',
        runtimeBindingId: null,
        runtimeId: 'cli_codex',
        skillIds: [],
        inputArtifactIds: [],
        expectedOutputs: [
          { key: 'doc_a', kind: 'document', required: true, acceptanceCriteria: ['A'] },
          { key: 'doc_b', kind: 'document', required: true, acceptanceCriteria: ['B'] }
        ]
      }
    })
    const turnHuman = createMemberWorkTurn(store, {
      projectId,
      memberId,
      managerActionId: 'act-human-review-turn',
      kind: 'task',
      taskId: multiOutputTask.id,
      title: '多产物包任务',
      instructionText: '完成多产物包'
    })
    finishMemberWorkTurn(store, turnHuman.id, {
      status: 'succeeded',
      resultSummary: '已交付多产物包',
      emitInquiryEvent: true
    })
    const humanEventRow = store.db
      .prepare("SELECT payload_json FROM manager_events WHERE type = 'member_turn_finished' AND ref = ?")
      .get(turnHuman.id) as { payload_json: string } | undefined
    expect(humanEventRow).toBeTruthy()
    expect(JSON.parse(humanEventRow!.payload_json).requiresHumanReview).toBe(true)
  })

  it('dispatch_task 在上游已完成但 artifactBindings 共享授权不足时，透出真实阻塞原因而非误报上游未完成', async () => {
    const { store, projectId } = setupProject()
    seedReadyRuntime(store)

    const upstream = store.createTask({
      projectId,
      title: '上游调研',
      taskType: 'general',
      agentRole: 'research',
      execution: {
        mode: 'agent',
        executorId: 'generic_agent',
        runtimeBindingId: null,
        runtimeId: 'cli_codex',
        skillIds: [],
        inputArtifactIds: [],
        expectedOutputs: [{ key: 'research_report', kind: 'document', required: true, acceptanceCriteria: ['完整'] }]
      }
    })
    store.transitionTask({ taskId: upstream.id, toStatus: 'done', actor: 'user', reason: '已完成' })

    const downstream = store.createTask({
      projectId,
      title: '下游文案',
      taskType: 'general',
      agentRole: 'creative',
      execution: {
        mode: 'agent',
        executorId: 'generic_agent',
        runtimeBindingId: null,
        runtimeId: 'cli_codex',
        skillIds: [],
        inputArtifactIds: [],
        expectedOutputs: [{ key: 'copy', kind: 'document', required: true, acceptanceCriteria: ['完整'] }],
        artifactBindings: [{
          port: 'research_report',
          upstreamTaskId: upstream.id,
          outputKey: 'research_report',
          expectedKind: 'document'
        }]
      }
    })
    store.db
      .prepare('INSERT INTO plan_confirmations (preview_token, project_id, task_ids_json, version, created_at) VALUES (?, ?, ?, 1, ?)')
      .run('plan_dep_detail_1', projectId, JSON.stringify([upstream.id, downstream.id]), new Date().toISOString())

    const tool = createManagerActionTool({
      store,
      projectId,
      policy: policyFor(store, projectId)
    })
    const receipt = await tool.execute({
      projectId,
      actionId: 'act-dispatch-share-blocked',
      targetRef: downstream.id,
      expectedVersion: managerTaskStateVersion(downstream),
      reason: '尝试派发下游任务',
      action: {
        kind: 'dispatch_task',
        payload: { taskId: downstream.id }
      }
    })
    expect(receipt.status).toBe('rejected')
    expect(receipt.reason).not.toContain('上游任务尚未完成')
    expect(receipt.reason).toContain('前置依赖未满足')
  })
})
