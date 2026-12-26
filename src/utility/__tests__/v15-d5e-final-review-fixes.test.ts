import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { genericDocumentExecution } from '../../shared/execution'
import type { RuntimeProviderId, TaskExecution } from '../../shared/contracts'
import type { TeamSend } from '../../shared/team-contracts'
import { AgentSessionService } from '../agent-session/service'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { SESSION_ADAPTER_VERIFICATION_SOURCE } from '../agent-session/session-adapter-verification'
import { appendBotText, appendUserMessage } from '../bot/messages'
import { ConversationMessageReader } from '../chat/conversation-message-reader'
import { ChatMessageProjector } from '../chat/chat-message-projector'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, routeTeamSend, sendTeamMessage } from '../db/team-collaboration'
import { listTeamDeliveries } from '../db/team-deliveries'
import { assignTeamMemberTask, inviteTeamMember } from '../db/team-member-lifecycle'
import { replaceRuntimeAdapterObservations } from '../db/runtime-adapter-observations'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { createMemberProfileRepository } from '../members/member-profile-repository'
import { listMemberRouteReceipts } from '../members/group-receipts'
import { getToolSpec } from '../tools/tool-registry'
import type { StructuredCliResult, runStructuredCli } from '../runtime/cli-runner'
import { seedPassedMemberDeliveryTest } from './helpers/member-delivery-fixtures'

const tempDirs: string[] = []
const cleanups: Array<() => void | Promise<void>> = []
let prevDisableAutoDelivery: string | undefined

beforeEach(() => {
  prevDisableAutoDelivery = process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY
  process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY = '1'
})

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* ignore */ }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  if (prevDisableAutoDelivery === undefined) delete process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY
  else process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY = prevDisableAutoDelivery
})

function makeStore(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  const projectDir = join(dir, 'project')
  mkdirSync(projectDir, { recursive: true })
  const store = new AdeStore(join(dir, 'store.sqlite'), join(dir, 'data'))
  cleanups.push(() => { try { store.close() } catch { /* ignore */ } })
  const projectId = store.createProject({ name: '最终复审回归', category: '玩具', projectDir }).id
  seedPassedMemberDeliveryTest(store, 'cli_codex')
  seedPassedMemberDeliveryTest(store, 'cli_claude')
  seedPassedMemberDeliveryTest(store, 'cli_dsh')
  const team = ensureDefaultTeam(store, projectId)
  return { store, projectId, dir, managerId: team.manager.id, userId: team.user.id }
}

function addAgent(store: AdeStore, projectId: string, name: string, role = 'research', runtimeId: string | null = 'cli_codex'): string {
  const memberId = inviteTeamMember(store, {
    projectId, displayName: name, role, responsibility: `${name}职责`, runtimeId: runtimeId ?? undefined
  }).memberId
  store.db.prepare('UPDATE team_members SET runtime_binding_ref = NULL WHERE id = ?').run(memberId)
  return memberId
}

function groupSend(projectId: string, clientRequestId: string, text: string, extra: Partial<TeamSend> = {}): TeamSend {
  return { projectId, clientRequestId, operationKind: 'message', text, mode: 'discuss', ...extra }
}

function textRunner(body: string): typeof runStructuredCli {
  return async (req) => {
    const data = req.zodSchema.parse({ summary: '已写好正文', body, outputs: undefined })
    return { data, rawOutput: body, modelUsed: 'fake-model', durationMs: 5 } as StructuredCliResult<typeof data>
  }
}

describe('复审阻断1：task-executor 第2级显式 Runtime', () => {
  it('同引擎显式 Runtime 保留角色 binding modelOverride/effort', async () => {
    const { store, projectId, dir } = makeStore('fx-exec-same-')
    const guardrails = new GuardrailEngine(store, getToolSpec)
    store.setRuntimeBinding({ projectId, agentRole: 'research', runtimeId: 'cli_dsh', modelOverride: 'role-model-x', effort: 'high' })
    const agentId = addAgent(store, projectId, '同引擎成员', 'research', 'cli_claude')
    const execution: TaskExecution = { ...genericDocumentExecution([]), runtimeId: 'cli_dsh' }
    const task = store.createTask({ projectId, title: '同引擎显式任务', agentRole: 'research', execution })
    assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: agentId })

    let captured: { runtimeId: string; modelOverride?: string | null; effort?: string | null } | null = null
    const result = await runTaskExecutor({
      store, guardrails, dataDir: join(dir, 'runs-same'), taskId: task.id,
      cliRunnerOverride: async (req) => {
        captured = { runtimeId: req.runtimeId, modelOverride: req.modelOverride, effort: req.effort }
        return textRunner('同引擎显式交付正文')(req)
      }
    })
    expect(result.run.status).toBe('succeeded')
    expect(result.run.runtimeId).toBe('cli_dsh')
    expect(captured).toEqual({ runtimeId: 'cli_dsh', modelOverride: 'role-model-x', effort: 'high' })
  }, 60_000)

  it('合法契约显式不同 Runtime 优先于成员偏好与角色默认，Run 冻结快照；不可用显式 Runtime 拒绝降级且不建 Run', async () => {
    const { store, projectId, dir } = makeStore('fx-exec-diff-')
    const guardrails = new GuardrailEngine(store, getToolSpec)
    store.setRuntimeBinding({ projectId, agentRole: 'research', runtimeId: 'cli_dsh', modelOverride: 'role-model-x', effort: 'high' })
    const agentId = addAgent(store, projectId, '跨引擎成员', 'research', 'cli_claude')
    const repo = createMemberProfileRepository(store)
    repo.saveRuntimePreference({ projectId, memberId: agentId, runtimeId: 'cli_claude', modelOverride: 'member-model', effort: 'low' })

    const execution: TaskExecution = { ...genericDocumentExecution([]), runtimeId: 'cli_codex' }
    const task = store.createTask({ projectId, title: '跨引擎显式任务', agentRole: 'research', execution })
    assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: agentId })

    const seen: string[] = []
    const result = await runTaskExecutor({
      store, guardrails, dataDir: join(dir, 'runs-diff'), taskId: task.id,
      cliRunnerOverride: async (req) => {
        seen.push(req.runtimeId)
        store.setRuntimeBinding({ projectId, agentRole: 'research', runtimeId: 'cli_claude' })
        return textRunner('跨引擎显式交付正文')(req)
      }
    })
    expect(result.run.status).toBe('succeeded')
    expect(result.run.runtimeId).toBe('cli_codex')
    expect(seen).toEqual(['cli_codex'])
    expect(store.getAgentRun(result.run.id)?.runtimeId).toBe('cli_codex')

    const badExec: TaskExecution = { ...genericDocumentExecution([]), runtimeId: 'local_builtin' }
    const badTask = store.createTask({ projectId, title: '显式不可用 Runtime', agentRole: 'research', execution: badExec })
    let called = false
    await expect(runTaskExecutor({
      store, guardrails, dataDir: join(dir, 'runs-bad'), taskId: badTask.id,
      cliRunnerOverride: async (req) => { called = true; return textRunner('不应调用')(req) }
    })).rejects.toThrow(/RUNTIME_UNAVAILABLE/)
    expect(called).toBe(false)
    expect(store.listAgentRuns(badTask.id)).toEqual([])
  }, 60_000)
})

describe('复审阻断2/3/4/5：群路由账本、requestReply 三态与分项回执', () => {
  it('用户 @成员 时管家 pre-dispatch 抛错不 complete 账本；同 ID 重试成功且不创建成员投递', async () => {
    const { store, projectId, managerId } = makeStore('fx-mix-retry-')
    const agentId = addAgent(store, projectId, '混合Agent')
    const placeholderRow = () => store.db.prepare('SELECT id FROM team_messages WHERE project_id = ? AND client_request_id = ?')
      .get(projectId, 'mix-pre-fail') as { id: string }
    let calls = 0
    const port = {
      send: vi.fn(async () => { throw new Error('legacy 不应调用') }),
      sendIdempotent: vi.fn(async (pid: string, text: string) => {
        calls += 1
        if (calls === 1) throw new Error('模拟管家 pre-dispatch 网络抛错')
        return { sendState: 'completed' as const, messages: [appendUserMessage(store, pid, text), appendBotText(store, pid, '管家重试回复')] }
      })
    }
    const input = groupSend(projectId, 'mix-pre-fail', '混合路由管家先失败', {
      mentionIds: [managerId, agentId], requestReply: true
    })
    await expect(routeTeamSend(store, port, input)).rejects.toThrow('模拟管家 pre-dispatch 网络抛错')

    const ledgerAfterFail = store.db.prepare("SELECT state, dispatched_at FROM chat_send_requests WHERE project_id = ? AND client_request_id = ?")
      .get(projectId, 'mix-pre-fail') as { state: string; dispatched_at: string | null }
    expect(ledgerAfterFail.state).toBe('failed')
    expect(ledgerAfterFail.dispatched_at).toBeNull()

    const messageId = placeholderRow().id
    expect(listTeamDeliveries(store, { projectId, messageId })).toHaveLength(0)
    const failedReceipts = listMemberRouteReceipts(store, projectId, messageId)
    expect(failedReceipts.find((r) => r.route === 'manager_bot')).toMatchObject({ status: 'blocked', memberId: managerId })
    expect(failedReceipts.find((r) => r.route === 'team_delivery')).toBeUndefined()

    const retry = await routeTeamSend(store, port, input)
    expect(calls).toBe(2)
    expect(retry.messageId).toBe(messageId)
    expect(listTeamDeliveries(store, { projectId, messageId })).toHaveLength(0)
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM team_messages WHERE client_request_id = ?').get('mix-pre-fail')).toMatchObject({ n: 1 })
    const afterRetry = listMemberRouteReceipts(store, projectId, messageId)
    expect(afterRetry.find((r) => r.route === 'manager_bot')?.status).toBe('completed')
    expect(afterRetry.find((r) => r.route === 'team_delivery')).toBeUndefined()

    const replay = await routeTeamSend(store, port, input)
    expect(replay).toEqual(retry)
    expect(calls).toBe(2)
  })

  it('requestReply=false 即使 mode=ask 也 0 delivery/0 模型（含混合提及与 sendTeamMessage 直连）', async () => {
    const { store, projectId, managerId } = makeStore('fx-reqfalse-ask-')
    const agentId = addAgent(store, projectId, 'Ask目标Agent')
    let botCalls = 0
    const port = {
      send: vi.fn(async () => { botCalls += 1; return [] }),
      sendIdempotent: vi.fn(async () => { botCalls += 1; return { sendState: 'completed' as const, messages: [] } })
    }

    for (const [i, mentions] of [[agentId], [managerId, agentId], [managerId]].entries()) {
      const r = await routeTeamSend(store, port, groupSend(projectId, `ask-off-route-${i}`, 'ask 但关闭回复', {
        mentionIds: mentions, mode: 'ask', requestReply: false
      }))
      expect(r.status).toBe('stored')
      expect(r.deliveryIds).toEqual([])
    }
    const direct = sendTeamMessage(store, {
      send: groupSend(projectId, 'ask-off-direct', '直连 ask 关闭回复', { mentionIds: [agentId], mode: 'ask', requestReply: false })
    })
    expect(direct.status).toBe('stored')
    expect(direct.deliveryIds).toEqual([])
    expect(sendTeamMessage(store, {
      send: groupSend(projectId, 'ask-off-direct', '直连 ask 关闭回复', { mentionIds: [agentId], mode: 'ask', requestReply: false })
    }).status).toBe('stored')
    expect(botCalls).toBe(3)
    expect(listTeamDeliveries(store, { projectId })).toHaveLength(0)

    const askDefault = await routeTeamSend(store, port, groupSend(projectId, 'ask-default-on', 'ask 默认回复', {
      mentionIds: [agentId], mode: 'ask'
    }))
    expect(askDefault.deliveryIds).toEqual([])
    expect(botCalls).toBe(4)
  })

  it('normalizedPayloadHash 区分 requestReply true/false/undefined 三态，同 ID 异语义抛 REQUEST_CONFLICT', async () => {
    const { store, projectId } = makeStore('fx-hash-3state-')
    const agentId = addAgent(store, projectId, '幂等目标Agent')

    sendTeamMessage(store, { send: groupSend(projectId, 'hash-u', '正文', { mentionIds: [agentId] }) })
    expect(() => sendTeamMessage(store, {
      send: groupSend(projectId, 'hash-u', '正文', { mentionIds: [agentId], requestReply: false })
    })).toThrow(/REQUEST_CONFLICT/)
    expect(() => sendTeamMessage(store, {
      send: groupSend(projectId, 'hash-u', '正文', { mentionIds: [agentId], requestReply: true })
    })).toThrow(/REQUEST_CONFLICT/)
    expect(() => sendTeamMessage(store, {
      send: groupSend(projectId, 'hash-u', '正文', { mentionIds: [agentId], requestReply: false })
    })).toThrow(/REQUEST_CONFLICT/)
    const hFalse = sendTeamMessage(store, {
      send: groupSend(projectId, 'hash-f', '正文', { mentionIds: [agentId], requestReply: false })
    })
    expect(sendTeamMessage(store, {
      send: groupSend(projectId, 'hash-f', '正文', { mentionIds: [agentId], requestReply: false })
    })).toEqual(hFalse)
    expect(() => sendTeamMessage(store, {
      send: groupSend(projectId, 'hash-f', '正文', { mentionIds: [agentId], requestReply: true })
    })).toThrow(/REQUEST_CONFLICT/)

    const port = {
      send: vi.fn(async () => []),
      sendIdempotent: vi.fn(async (pid: string, text: string) => ({
        sendState: 'completed' as const,
        messages: [appendUserMessage(store, pid, text), appendBotText(store, pid, 'ok')]
      }))
    }
    await routeTeamSend(store, port, groupSend(projectId, 'hash-ledger', '账本三态'))
    await expect(routeTeamSend(store, port, groupSend(projectId, 'hash-ledger', '账本三态', { requestReply: false })))
      .rejects.toThrow(/REQUEST_CONFLICT/)
  })

  it('listMemberRouteReceipts 覆盖 pending/dispatched/uncertain/failed，混合管家不消失；纯默认/只@管家有分项回执', async () => {
    const { store, projectId, managerId } = makeStore('fx-receipts-')
    const agentId = addAgent(store, projectId, '回执Agent')
    const port = {
      send: vi.fn(async (pid: string, text: string) => [appendUserMessage(store, pid, text), appendBotText(store, pid, '管家回复')]),
      sendIdempotent: vi.fn(async (pid: string, text: string) => ({
        sendState: 'completed' as const,
        messages: [appendUserMessage(store, pid, text), appendBotText(store, pid, '管家回复')]
      }))
    }

    const pure = await routeTeamSend(store, port, groupSend(projectId, 'rc-pure', '纯默认发言'))
    const pureItems = listMemberRouteReceipts(store, projectId, pure.messageId)
    expect(pureItems).toHaveLength(1)
    expect(pureItems[0]).toMatchObject({ memberId: managerId, route: 'manager_bot', status: 'completed' })

    const onlyMgr = await routeTeamSend(store, port, groupSend(projectId, 'rc-mgr-only', '只@管家', {
      mentionIds: [managerId]
    }))
    const onlyMgrItems = listMemberRouteReceipts(store, projectId, onlyMgr.messageId)
    expect(onlyMgrItems).toHaveLength(1)
    expect(onlyMgrItems[0]).toMatchObject({ memberId: managerId, route: 'manager_bot', status: 'completed' })

    const mentionStored = sendTeamMessage(store, {
      send: groupSend(projectId, 'rc-mgr-stored', '只@管家不回复', { mentionIds: [managerId], requestReply: false })
    })
    expect(listMemberRouteReceipts(store, projectId, mentionStored.messageId)[0]).toMatchObject({
      memberId: managerId, route: 'manager_bot', status: 'stored'
    })

    const mixed = await routeTeamSend(store, port, groupSend(projectId, 'rc-mixed', '混合回执状态', {
      mentionIds: [managerId, agentId], requestReply: true
    }))
    for (const [ledgerState, expected] of [
      ['pending', 'queued'],
      ['dispatched', 'processing'],
      ['uncertain', 'uncertain'],
      ['failed', 'blocked']
    ] as const) {
      store.db.prepare('UPDATE chat_send_requests SET state = ? WHERE project_id = ? AND client_request_id = ?')
        .run(ledgerState, projectId, 'rc-mixed')
      const items = listMemberRouteReceipts(store, projectId, mixed.messageId)
      expect(items).toHaveLength(1)
      expect(items.find((r) => r.route === 'manager_bot')?.status).toBe(expected)
      expect(items.find((r) => r.route === 'team_delivery')).toBeUndefined()
    }
  })
})

describe('复审阻断6/7/8/9：Manager Runtime 单源、私聊作者、Run endpointId 与群 summary', () => {
  it('Manager 引擎写入 coordinator 绑定；未使用的 endpoint 被拒绝，research/creative 不影响 Manager', () => {
    const { store, projectId, managerId } = makeStore('fx-sync-coord-')
    const repo = createMemberProfileRepository(store)
    expect(() => repo.saveRuntimePreference({
      projectId, memberId: managerId, runtimeId: 'cli_codex', modelOverride: 'mgr-model', effort: 'medium', endpointId: 'ep-mgr-1',
      expectedRevision: repo.getDetail(projectId, managerId)!.profileRevision
    })).toThrow(/还不能真正使用绑定 endpoint/)

    const initial = repo.saveRuntimePreference({
      projectId, memberId: managerId, runtimeId: 'cli_codex', modelOverride: 'mgr-model', effort: 'medium', endpointId: null,
      expectedRevision: repo.getDetail(projectId, managerId)!.profileRevision
    })
    expect(initial.runtimePreference).toMatchObject({ runtimeId: 'cli_codex', modelOverride: 'mgr-model', endpointId: null })
    expect(store.db.prepare('SELECT runtime_id FROM team_member_runtime_prefs WHERE member_id = ?').get(managerId)).toBeUndefined()

    store.db.prepare(
      "UPDATE project_runtime_bindings SET endpoint_id = 'ep-kept' WHERE project_id = ? AND agent_role = 'coordinator'"
    ).run(projectId)
    store.setRuntimeBinding({ projectId, agentRole: 'research', runtimeId: 'cli_dsh', modelOverride: 'r-model' })
    store.setRuntimeBinding({ projectId, agentRole: 'creative', runtimeId: 'cli_claude' })
    expect(repo.getDetail(projectId, managerId)?.runtimePreference).toMatchObject({
      runtimeId: 'cli_codex', modelOverride: 'mgr-model', endpointId: 'ep-kept'
    })

    store.setRuntimeBinding({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', modelOverride: 'ext-model', effort: 'low' })
    expect(repo.getDetail(projectId, managerId)?.runtimePreference).toMatchObject({
      runtimeId: 'cli_codex', modelOverride: 'ext-model', effort: 'low', endpointId: 'ep-kept'
    })
    expect(store.db.prepare('SELECT runtime_id FROM team_member_runtime_prefs WHERE member_id = ?').get(managerId)).toBeUndefined()

    store.clearProjectRuntimeBinding(projectId, 'research')
    expect(repo.getDetail(projectId, managerId)?.runtimePreference?.runtimeId).toBe('cli_codex')
  })

  it('Manager bot direct 作者使用真实 manager memberId/displayName 且可打开资料；无成员上下文不伪造', () => {
    const { store, projectId, managerId, userId } = makeStore('fx-bot-author-')
    const repo = createMemberProfileRepository(store)
    repo.saveProfile({
      projectId, memberId: managerId, displayName: '金管家', tagline: '经营管家', instructions: '认真经营',
      expectedRevision: repo.getDetail(projectId, managerId)!.profileRevision
    })
    const userMsg = appendUserMessage(store, projectId, '私聊提问')
    const botMsg = appendBotText(store, projectId, '私聊回答')
    const page = new ConversationMessageReader(store).read({
      kind: 'member_direct', projectId, conversationId: `direct:${projectId}:${managerId}`, memberId: managerId
    }, { limit: 20 })

    const botChat = page.items.find((i) => i.source.id === botMsg.id)!
    expect(botChat.author).toMatchObject({
      kind: 'manager', memberId: managerId, displayName: '金管家', currentDisplayName: '金管家', canInspectProfile: true
    })
    const userChat = page.items.find((i) => i.source.id === userMsg.id)!
    expect(userChat.author).toMatchObject({ kind: 'user', memberId: userId })

    const proj = new ChatMessageProjector().projectBotMessage(botMsg, {
      projectId, conversationId: 'c', linkedBotMessages: { [botMsg.id]: botMsg }, linkedHandoffs: {},
      members: {}, managerMemberId: null
    })
    expect(proj.author).toMatchObject({ kind: 'manager', memberId: null, canInspectProfile: false })
  })

  it('openMemberContext run 分支向 openForRun 传 endpointId（成员偏好或显式传入）', async () => {
    const { store, projectId, dir } = makeStore('fx-run-endpoint-')
    const agentId = addAgent(store, projectId, 'Run端点成员', 'research', 'cli_dsh')
    const repo = createMemberProfileRepository(store)
    repo.saveRuntimePreference({ projectId, memberId: agentId, runtimeId: 'cli_dsh', modelOverride: null, effort: null, endpointId: 'ep-pref-77' })

    const service = new AgentSessionService(store, {
      dataDir: join(dir, 'sess-data'), mcpEnabled: false,
      createSession: (options: SessionDriverOptions) => new (class implements AgentSessionHandle {
        readonly capabilities = { streams: true, structuredOutput: true } as const
        closed = false
        nativeId = ''
        constructor(private readonly opts: SessionDriverOptions) {}
        get sessionId(): string { return this.nativeId }
        get isClosed(): boolean { return this.closed }
        async start() {
          this.nativeId = `native-${Math.random().toString(36).slice(2, 10)}`
          return { sessionId: this.nativeId, modelUsed: null }
        }
        async prompt(_text: string, _options?: AgentPromptOptions): Promise<AgentPromptResult> { return { stopReason: 'end_turn', text: 'ok' } }
        close(): void { this.closed = true }
        async waitForExit(): Promise<void> {}
      })(options)
    })
    cleanups.push(() => service.closeAllAndWait(2000))
    const fp = service.sessionAdapterFingerprint('cli_dsh')
    expect(fp).toBeTruthy()
    replaceRuntimeAdapterObservations(store, 'cli_dsh', [{
      runtime: fp!.runtime, adapterVersion: fp!.adapterVersion, os: fp!.os, configDigest: fp!.configDigest,
      verifiedAt: new Date().toISOString(), result: 'verified', reason: null, source: SESSION_ADAPTER_VERIFICATION_SOURCE
    }], { onlySource: SESSION_ADAPTER_VERIFICATION_SOURCE })

    const task = store.createTask({ projectId, title: '端点 Run 任务', agentRole: 'research' })
    const run = store.createAgentRun({ taskId: task.id, projectId, agentRole: 'research', runtimeId: 'cli_dsh', status: 'running' })
    const opened = await service.openMemberContext({
      projectId, memberId: agentId, contextKey: `task:${task.id}`, taskId: task.id, runId: run.id
    })
    expect(opened.session).not.toBeNull()
    expect(opened.session?.endpointId).toBe('ep-pref-77')

    const task2 = store.createTask({ projectId, title: '显式端点 Run 任务', agentRole: 'research' })
    const run2 = store.createAgentRun({ taskId: task2.id, projectId, agentRole: 'research', runtimeId: 'cli_dsh', status: 'running' })
    const opened2 = await service.openMemberContext({
      projectId, memberId: agentId, contextKey: `task:${task2.id}`, taskId: task2.id, runId: run2.id, endpointId: 'ep-explicit-88'
    })
    expect(opened2.session?.endpointId).toBe('ep-explicit-88')
  }, 60_000)

  it('群 summary 分隔行以只读投影可达，不公开私聊摘要原文、不写重复 team_message', () => {
    const { store, projectId, managerId } = makeStore('fx-grp-summary-')
    const t1 = sendTeamMessage(store, { send: groupSend(projectId, 'sum-t1', '群里的第一条讨论') })
    const t2 = sendTeamMessage(store, { send: groupSend(projectId, 'sum-t2', '群里的第二条讨论') })
    const baseMs = Date.parse('2026-12-20T08:00:00.000Z')
    store.db.prepare('UPDATE team_messages SET created_at = ? WHERE id = ?').run(new Date(baseMs).toISOString(), t1.messageId)
    store.db.prepare('UPDATE team_messages SET created_at = ? WHERE id = ?').run(new Date(baseMs + 20_000).toISOString(), t2.messageId)
    const summaryAt = new Date(baseMs + 10_000).toISOString()
    const summary = store.createBotMessage({
      projectId, role: 'bot', kind: 'summary',
      text: '机密私聊摘要内容 PRIVATE_SECRET_BODY', generatedBy: 'Codex · model-x', createdAt: summaryAt
    })
    const privateBot = store.createBotMessage({
      projectId, role: 'bot', kind: 'text',
      text: '私聊专属正文 DO_NOT_LEAK_TEXT', createdAt: summaryAt
    })

    const reader = new ConversationMessageReader(store)
    const ref = { kind: 'project_group' as const, projectId, conversationId: `group:${projectId}` as const }
    const page = reader.read(ref, { limit: 50 })
    const summaryItems = page.items.filter((i) => i.blocks.some((b) => b.kind === 'summary'))
    expect(summaryItems).toHaveLength(1)
    expect(summaryItems[0]!.blocks[0]).toEqual({ kind: 'summary', sourceMessageId: summary.id })
    expect(summaryItems[0]!.author).toMatchObject({ kind: 'manager', memberId: managerId, canInspectProfile: true })
    expect(page.linkedBotMessages[summary.id]?.kind).toBe('summary')
    expect(page.linkedBotMessages[summary.id]?.text).not.toContain('PRIVATE_SECRET_BODY')
    expect(JSON.stringify(page.items)).not.toContain('PRIVATE_SECRET_BODY')
    expect(JSON.stringify(page.items)).not.toContain('DO_NOT_LEAK_TEXT')
    expect(page.items.find((i) => i.source.id === t2.messageId)).toBeTruthy()

    expect(store.db.prepare('SELECT COUNT(*) AS n FROM team_messages WHERE source_id = ?').get(summary.id)).toMatchObject({ n: 0 })
    expect(store.getBotMessage(summary.id)?.text).toBe('机密私聊摘要内容 PRIVATE_SECRET_BODY')
    expect(store.getBotMessage(privateBot.id)?.text).toBe('私聊专属正文 DO_NOT_LEAK_TEXT')
    const reread = reader.read(ref, { limit: 50 })
    expect(reread.items.filter((i) => i.blocks.some((b) => b.kind === 'summary'))).toHaveLength(1)
  })
})
