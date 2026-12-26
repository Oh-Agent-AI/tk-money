import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IPC_CHANNELS } from '../../shared/ipc'
import type { QuotedMessageRef } from '../../shared/chat/contracts'
import { createUtilityRuntime } from '../index'
import { AgentSessionService } from '../agent-session/service'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { AdeStore } from '../db/store'
import {
  ensureDefaultTeam,
  initializeTeamProject,
  sendTeamMessage
} from '../db/team-collaboration'
import { setAgentSessionMemberBinding } from '../db/team-contexts'
import { ConversationMessageReader } from '../chat/conversation-message-reader'
import { parseConversationReadIpcInput } from '../chat/conversation-ipc'

const cleanups: Array<() => Promise<void> | void> = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn()
    } catch {
      // ignore teardown errors
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

class FakeSession implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  promptCalls: string[] = []
  constructor(private readonly driverOptions: SessionDriverOptions) {}

  get sessionId(): string {
    return 'native-b4b-fake'
  }
  get isClosed(): boolean {
    return false
  }
  async start(): Promise<{ sessionId: string }> {
    return { sessionId: 'native-b4b-fake' }
  }
  async prompt(text: string, _options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.promptCalls.push(text)
    return { stopReason: 'end_turn', text: '好的' }
  }
  close(): void {}
  async waitForExit(): Promise<void> {}
}

function addAgentMember(store: AdeStore, projectId: string, name: string): string {
  const id = `tmm_${Math.random().toString(36).slice(2, 10)}`
  const now = new Date().toISOString()
  store.db
    .prepare(`
      INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
      VALUES (?, ?, 'agent', ?, 'creative', 'cli_codex', 'active', ?, ?)
    `)
    .run(id, projectId, name, now, now)
  return id
}

function linkRestrictedTask(store: AdeStore, projectId: string, taskId: string): void {
  const now = new Date().toISOString()
  const orderId = `wo_${taskId}`
  store.db
    .prepare(`
      INSERT INTO work_orders (id, project_id, title, owner_id, state, revision, baseline_version, created_at, updated_at)
      VALUES (?, ?, '受限工单', 'manager', 'active', 1, 1, ?, ?)
    `)
    .run(orderId, projectId, now, now)
  store.db
    .prepare(`
      INSERT INTO work_order_baselines (
        order_id, version, project_id, title, owner_id, original_ref_json, intent_json,
        constraints_json, pending_authorizations_json, approved_by, approved_at, created_at
      ) VALUES (?, 1, ?, '受限工单', 'manager', '{}', '{}', '[]', '[]', 'user', ?, ?)
    `)
    .run(orderId, projectId, now, now)
  store.db
    .prepare(`
      INSERT INTO work_order_task_links (id, task_id, order_id, project_id, baseline_version, purpose, criterion_ids_json, supports_json, purpose_note, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, 'direct', '[]', '[]', '受限', ?, ?)
    `)
    .run(`wol_${taskId}`, taskId, orderId, projectId, now, now)
}

function createMemberSession(store: AdeStore, projectId: string, memberId: string): string {
  const session = store.createAgentSession({
    projectId,
    agentRole: 'creative',
    runtimeId: 'cli_codex',
    surface: 'panel',
    purpose: 'interactive'
  })
  setAgentSessionMemberBinding(store, session.id, memberId, 'direct')
  return session.id
}

function directRef(projectId: string, memberId: string) {
  return {
    kind: 'member_direct' as const,
    projectId,
    memberId,
    conversationId: `direct:${projectId}:${memberId}` as `direct:${string}:${string}`
  }
}

describe('Batch4B · AGENT_SESSION_SEND quotedMessageRef 宿主鉴权注入与幂等', () => {
  it('有权时模型收到摘要而 user 事件只存结构化指针；无权时不注入且历史引用脱敏；撤权即时生效', async () => {
    const dir = tempDir('b4b-quote-send-')
    const store = new AdeStore(join(dir, 'store.sqlite'))
    const drivers: FakeSession[] = []
    const service = new AgentSessionService(store, {
      dataDir: dir,
      mcpEnabled: false,
      createSession: (driverOptions) => {
        const d = new FakeSession(driverOptions)
        drivers.push(d)
        return d
      }
    })
    cleanups.push(async () => {
      await service.closeAll()
      store.close()
    })

    const projectId = store.createProject({ name: '引用鉴权项目', category: '玩具' }).id
    initializeTeamProject(store, projectId)
    const { user: userMember } = ensureDefaultTeam(store, projectId)
    const memberA = addAgentMember(store, projectId, '成员甲')
    const memberB = addAgentMember(store, projectId, '成员乙')

    const restrictedTask = store.createTask({ projectId, title: '机密任务标题ZZZ', agentRole: 'creative' })
    linkRestrictedTask(store, projectId, restrictedTask.id)
    store.db.prepare('UPDATE tasks SET assignee = ? WHERE id = ?').run(memberA, restrictedTask.id)

    const source = sendTeamMessage(store, {
      send: {
        projectId,
        clientRequestId: 'quote-source-1',
        operationKind: 'message',
        text: '群外受限机密正文SECRET123',
        taskId: restrictedTask.id,
        mode: 'discuss'
      },
      authorMemberId: userMember.id
    })
    const quote: QuotedMessageRef = {
      sourceKind: 'team_message',
      projectId,
      messageId: source.messageId
    }

    const sessionA = createMemberSession(store, projectId, memberA)
    const sessionB = createMemberSession(store, projectId, memberB)
    const reader = new ConversationMessageReader(store)

    const resA = await service.send(sessionA, '结合引用继续讨论', {
      clientRequestId: 'quote-a-req-1',
      quotedMessageRef: quote,
      expectedProjectId: projectId,
      expectedMemberId: memberA,
      direct: true
    })
    expect(resA.sendState).toBe('completed')
    const driverA = drivers.find((d) => d.promptCalls.some((p) => p.includes('结合引用继续讨论')))!
    expect(driverA.promptCalls).toHaveLength(1)
    expect(driverA.promptCalls[0]).toContain('结合引用继续讨论')
    expect(driverA.promptCalls[0]).toContain('群外受限机密正文SECRET123')
    expect(driverA.promptCalls[0]).toContain('引用消息摘要')

    const userEventA = service.listEvents(sessionA).find((e) => e.type === 'user')!
    expect(userEventA.payload).toMatchObject({ text: '结合引用继续讨论', quotedMessageRef: quote })
    expect(JSON.stringify(userEventA.payload)).not.toContain('SECRET123')
    expect(JSON.stringify(userEventA.payload)).not.toContain('引用消息摘要')

    const pageA = reader.read(directRef(projectId, memberA))
    const quotedItemA = pageA.items.find((i) => i.quotedRef !== null)!
    expect(quotedItemA.quotedRef?.authorized).toBe(true)
    expect(quotedItemA.quotedRef?.excerpt).toContain('群外受限机密正文SECRET123')

    const resB = await service.send(sessionB, '我也想看引用', {
      clientRequestId: 'quote-b-req-1',
      quotedMessageRef: quote,
      expectedProjectId: projectId,
      expectedMemberId: memberB,
      direct: true
    })
    expect(resB.sendState).toBe('completed')
    const driverB = drivers.find((d) => d.promptCalls.some((p) => p.includes('我也想看引用')))!
    expect(driverB.promptCalls[0]).toContain('我也想看引用')
    expect(driverB.promptCalls[0]).not.toContain('SECRET123')
    expect(driverB.promptCalls[0]).not.toContain('引用消息摘要')

    const pageB = reader.read(directRef(projectId, memberB))
    expect(pageB.items.find((i) => i.quotedRef !== null)?.quotedRef).toEqual({
      messageId: source.messageId,
      authorized: false,
      authorLabel: null,
      excerpt: null,
      taskId: null
    })
    expect(JSON.stringify(pageB)).not.toContain('SECRET123')
    expect(JSON.stringify(pageB)).not.toContain(restrictedTask.id)

    // 幂等：同 clientRequestId 同指针重放不再调用模型；同 ID 异指针报 REQUEST_CONFLICT
    const replay = await service.send(sessionA, '结合引用继续讨论', {
      clientRequestId: 'quote-a-req-1',
      quotedMessageRef: quote,
      expectedProjectId: projectId,
      expectedMemberId: memberA,
      direct: true
    })
    expect(replay).toEqual(resA)
    expect(driverA.promptCalls).toHaveLength(1)
    await expect(
      service.send(sessionA, '结合引用继续讨论', {
        clientRequestId: 'quote-a-req-1',
        quotedMessageRef: null,
        expectedProjectId: projectId,
        expectedMemberId: memberA,
        direct: true
      })
    ).rejects.toThrow(/REQUEST_CONFLICT/)
    expect(driverA.promptCalls).toHaveLength(1)

    // 撤权后历史与后续模型注入同时降级为无正文
    store.db.prepare("UPDATE tasks SET assignee = '' WHERE id = ?").run(restrictedTask.id)
    const revokedPageA = reader.read(directRef(projectId, memberA))
    expect(revokedPageA.items.find((i) => i.quotedRef !== null)?.quotedRef?.authorized).toBe(false)
    expect(JSON.stringify(revokedPageA)).not.toContain('SECRET123')

    await service.send(sessionA, '撤权后再引用', {
      clientRequestId: 'quote-a-req-after-revoke',
      quotedMessageRef: quote,
      expectedProjectId: projectId,
      expectedMemberId: memberA,
      direct: true
    })
    expect(driverA.promptCalls[1]).toContain('撤权后再引用')
    expect(driverA.promptCalls[1]).not.toContain('SECRET123')
    expect(driverA.promptCalls[1]).not.toContain('引用消息摘要')

    await expect(
      service.send(sessionA, '格式不对', {
        clientRequestId: 'quote-invalid-format',
        quotedMessageRef: { sourceKind: 'team_message', messageId: 'x' } as unknown as QuotedMessageRef
      })
    ).rejects.toThrow(/QUOTED_MESSAGE_REF_INVALID/)
    expect(driverA.promptCalls).toHaveLength(2)
  })

  it('运行时权限块携带脱敏 options 供 RuntimePermissionCard 渲染精确 sessionId+requestId 按钮', () => {
    const dir = tempDir('b4b-perm-opts-')
    const store = new AdeStore(join(dir, 'store.sqlite'))
    cleanups.push(() => store.close())
    const projectId = store.createProject({ name: '权限块项目', category: '玩具' }).id
    initializeTeamProject(store, projectId)
    const memberA = addAgentMember(store, projectId, '权限成员')
    const sessionId = createMemberSession(store, projectId, memberA)
    store.appendAgentSessionEvent(sessionId, 'permission', {
      request: {
        requestId: 'perm-b4b-1',
        title: '允许写入文件？',
        options: [{ optionId: 'allow_once', name: '允许一次' }]
      }
    })
    const page = new ConversationMessageReader(store).read(directRef(projectId, memberA))
    const block = page.items.flatMap((i) => i.blocks).find((b) => b.kind === 'runtime_permission')
    expect(block).toMatchObject({
      kind: 'runtime_permission',
      sessionId,
      requestId: 'perm-b4b-1',
      state: 'pending',
      options: [{ optionId: 'allow_once', name: '允许一次' }]
    })
  })
})

describe('Batch4B · conversation.read 与 AGENT_SESSION_SEND 类型化 IPC', () => {
  it('conversation.read 经 utility handleRequest 返回 ConversationPageResult 并拒绝非法会话参数与伪造 viewer', async () => {
    const dir = tempDir('b4b-conv-ipc-')
    const dbPath = join(dir, 'ipc.sqlite')
    const seed = new AdeStore(dbPath)
    const projectId = seed.createProject({ name: '会话IPC项目', category: '玩具' }).id
    initializeTeamProject(seed, projectId)
    const { user: userMember } = ensureDefaultTeam(seed, projectId)
    sendTeamMessage(seed, {
      send: { projectId, clientRequestId: 'ipc-group-msg-1', operationKind: 'message', text: '群消息IPC正文', mode: 'discuss' },
      authorMemberId: userMember.id
    })
    seed.close()

    const util = createUtilityRuntime({
      dbPath,
      dataDir: join(dir, 'data'),
      skillsDir: join(process.cwd(), 'skills')
    })
    cleanups.push(() => {
      try {
        util.store.close()
      } catch {
        // ignore
      }
    })

    const res = await util.handleRequest({
      id: 'c1',
      method: IPC_CHANNELS.CONVERSATION_READ,
      params: {
        conversation: { kind: 'project_group', projectId, conversationId: 'group:forged-client-id-ignored' },
        options: { limit: 10, viewer: { memberId: 'forged-member' } }
      }
    })
    expect(res.ok).toBe(true)
    const page = res.result as { items: Array<{ id: string; blocks: unknown[] }>; hasMore: boolean; linkedBotMessages: Record<string, unknown> }
    expect(page.items.some((item) => JSON.stringify(item.blocks).includes('群消息IPC正文'))).toBe(true)
    expect(page.linkedBotMessages).toBeTypeOf('object')
    expect(page.hasMore).toBe(false)

    const badKind = await util.handleRequest({
      id: 'c2',
      method: IPC_CHANNELS.CONVERSATION_READ,
      params: { conversation: { kind: 'hack', projectId } }
    })
    expect(badKind.ok).toBe(false)
    expect(badKind.error).toContain('CONVERSATION_READ_INVALID')

    const badQuote = await util.handleRequest({
      id: 's1',
      method: IPC_CHANNELS.AGENT_SESSION_SEND,
      params: {
        sessionId: 'any',
        text: 'hi',
        clientRequestId: 'req-invalid-quote',
        quotedMessageRef: { sourceKind: 'team_message' }
      }
    })
    expect(badQuote.ok).toBe(false)
    expect(badQuote.error).toContain('QUOTED_MESSAGE_REF_INVALID')

    const parsed = parseConversationReadIpcInput({
      conversation: { kind: 'task_discussion', projectId, taskId: ' t-1 ' },
      options: { taskFilter: 'quality', limit: 15 }
    })
    expect(parsed.conversation).toEqual({
      kind: 'task_discussion',
      projectId,
      taskId: 't-1',
      conversationId: `task:${projectId}:t-1`
    })
    expect(parsed.options.viewer).toEqual({ memberId: null })
    expect(parsed.options.taskFilter).toBe('quality')
  })

  it('taskFilter 与共享类型 TaskTimelineFilter 同源：每个合法值（含 brief）都能过 IPC 解析，非法值仍被拒', () => {
    // TaskTimelineFilter（shared/team-contracts）= 'all'|'discuss'|'changes'|'quality'|'handoff'|'brief'。
    // 类型是编译期的，这里把六个值逐一喂给 IPC 解析：漏登记新筛选值时这条会红
    // （真实事故：v1.5 工作简报包加了 'brief'，IPC 白名单没加，真机点「简报」页签报 CONVERSATION_READ_INVALID）。
    const filters = ['all', 'discuss', 'changes', 'quality', 'handoff', 'brief'] as const
    for (const filter of filters) {
      const parsed = parseConversationReadIpcInput({
        conversation: { kind: 'task_discussion', projectId: 'proj_x', taskId: 't-1' },
        options: { taskFilter: filter }
      })
      expect(parsed.options.taskFilter).toBe(filter)
    }
    expect(() =>
      parseConversationReadIpcInput({
        conversation: { kind: 'task_discussion', projectId: 'proj_x', taskId: 't-1' },
        options: { taskFilter: 'work_brief' }
      })
    ).toThrowError(/CONVERSATION_READ_INVALID/)
  })
})

describe('Batch4B · ConversationReadOptions.sessionId 回看任意项目会话', () => {
  it('宿主人类查看者可读未绑定成员的项目会话；成员查看者或跨项目 sessionId 拒绝', () => {
    const dir = tempDir('b4b-session-override-')
    const store = new AdeStore(join(dir, 'store.sqlite'))
    cleanups.push(() => store.close())
    const projectId = store.createProject({ name: '会话回看项目', category: '玩具' }).id
    initializeTeamProject(store, projectId)
    const { manager } = ensureDefaultTeam(store, projectId)
    const memberA = addAgentMember(store, projectId, '成员甲')
    const generic = store.createAgentSession({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      surface: 'panel',
      purpose: 'interactive'
    })
    store.appendAgentSessionEvent(generic.id, 'user', { text: '通用面板提问' })
    store.appendAgentSessionEvent(generic.id, 'text', { text: '通用面板回答' })

    const reader = new ConversationMessageReader(store)
    const page = reader.read(directRef(projectId, manager.id), { sessionId: generic.id })
    expect(page.items.map((i) => i.blocks[0])).toEqual([
      { kind: 'text', text: '通用面板提问', format: 'plain' },
      { kind: 'text', text: '通用面板回答', format: 'markdown' }
    ])
    expect(page.items[1].author.kind).not.toBe('user')

    expect(() =>
      reader.read(directRef(projectId, memberA), {
        sessionId: generic.id,
        viewer: { memberId: memberA }
      })
    ).toThrowError(/CONVERSATION_FORBIDDEN/)

    const otherProject = store.createProject({ name: '其他项目', category: '玩具' }).id
    const foreignSession = store.createAgentSession({
      projectId: otherProject,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      surface: 'panel',
      purpose: 'interactive'
    })
    expect(() => reader.read(directRef(projectId, manager.id), { sessionId: foreignSession.id })).toThrowError(
      /CONVERSATION_FORBIDDEN/
    )
  })
})
