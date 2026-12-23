import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { IPC_CHANNELS } from '../../shared/ipc'
import type { TeamGroupPage, TeamMemberView, TeamSend } from '../../shared/team-contracts'
import type { MemberContextSessionView } from '../../shared/chat/contracts'
import { createUtilityRuntime } from '../index'
import { AgentSessionService } from '../agent-session/service'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { getTeamContext } from '../db/team-contexts'

class IpcFakeSessionHandle implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  closed = false
  nativeId = ''

  constructor(private readonly opts: SessionDriverOptions) {}

  get sessionId(): string {
    return this.nativeId
  }

  get isClosed(): boolean {
    return this.closed
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    const resumeId = (this.opts as { resumeSessionId?: string | null }).resumeSessionId ?? null
    this.nativeId = resumeId ?? `native-ipc-${randomUUID().slice(0, 8)}`
    return { sessionId: this.nativeId, modelUsed: null }
  }

  async prompt(): Promise<AgentPromptResult> {
    return { stopReason: 'end_turn', text: 'ok' }
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

const dirs: string[] = []
const closers: Array<() => void> = []

afterEach(() => {
  for (const close of closers.splice(0)) {
    try { close() } catch { /* ignore */ }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'tk-d5e-ipc-'))
  dirs.push(dir)
  const util = createUtilityRuntime({ dbPath: join(dir, 'store.sqlite'), dataDir: dir, skillsDir: join(process.cwd(), 'skills') })
  closers.push(() => util.store.close())
  const projectId = util.store.createProject({ name: 'IPC 集成', category: 'SaaS' }).id
  return { util, projectId }
}

function groupSend(projectId: string, clientRequestId: string, text: string): TeamSend {
  return { projectId, clientRequestId, operationKind: 'message', text, mode: 'discuss' }
}

describe('D5-E 集成：群文本不执行正式决定与成员管理 IPC', () => {
  it('TEAM_SEND 的“可以”/确认词/粘贴 JSON 只留指引，不触发管家或计划确认', async () => {
    const { util, projectId } = setup()
    for (const [index, text] of ['可以', '确认', '{"approve":true}'].entries()) {
      const response = await util.handleRequest({
        id: `send-${index}`,
        method: IPC_CHANNELS.TEAM_SEND,
        params: groupSend(projectId, `req-${index}`, text)
      })
      expect(response.ok).toBe(true)
    }
    expect(Number((util.store.db.prepare('SELECT COUNT(*) AS n FROM bot_messages WHERE project_id = ?').get(projectId) as { n: number }).n)).toBe(0)
    expect(Number((util.store.db.prepare('SELECT COUNT(*) AS n FROM plan_confirmations WHERE project_id = ?').get(projectId) as { n: number }).n)).toBe(0)
    const guidance = Number((util.store.db.prepare(
      "SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ? AND source_kind = 'team_decision_guidance'"
    ).get(projectId) as { n: number }).n)
    expect(guidance).toBe(3)
  })

  it('TEAM_MEMBER_INVITE / DEACTIVATE 走真实 IPC：邀请幂等、停用保留历史', async () => {
    const { util, projectId } = setup()
    const inviteInput = {
      projectId,
      displayName: '小A',
      role: 'research',
      responsibility: '内容调研',
      scope: '只讨论',
      reason: '需要研究支持',
      requestId: 'invite-ipc-1'
    }
    const first = await util.handleRequest({ id: 'inv-1', method: IPC_CHANNELS.TEAM_MEMBER_INVITE, params: inviteInput })
    expect(first.ok).toBe(true)
    const invited = first.result as { memberId: string; disposition: string; shortId: string }
    expect(invited.disposition).toBe('created')
    expect(invited.shortId.length).toBeGreaterThan(0)

    const replay = await util.handleRequest({ id: 'inv-2', method: IPC_CHANNELS.TEAM_MEMBER_INVITE, params: inviteInput })
    expect(replay.ok).toBe(true)
    expect((replay.result as { memberId: string }).memberId).toBe(invited.memberId)

    const deactivated = await util.handleRequest({
      id: 'deact-1',
      method: IPC_CHANNELS.TEAM_MEMBER_DEACTIVATE,
      params: { projectId, memberId: invited.memberId, strategy: 'wait', reason: '工作结束' }
    })
    expect(deactivated.ok).toBe(true)
    expect(deactivated.result).toMatchObject({ memberId: invited.memberId, status: 'inactive' })

    const members = await util.handleRequest({ id: 'members-1', method: IPC_CHANNELS.TEAM_MEMBERS, params: { projectId } })
    expect(members.ok).toBe(true)
    const list = members.result as TeamMemberView[]
    expect(list.find((member) => member.id === invited.memberId)).toMatchObject({ status: 'inactive', displayName: '小A' })

    const pageRes = await util.handleRequest({ id: 'page-1', method: IPC_CHANNELS.TEAM_LIST, params: { projectId } })
    expect(pageRes.ok).toBe(true)
    expect((pageRes.result as TeamGroupPage).welcome).toBeTruthy()
  })
})


describe('D5-E AGENT_SESSION_OPEN_MEMBER_CONTEXT IPC', () => {
  it('openMemberContext 经 IPC 默认续接同一 direct 会话、不隐式 fresh；显式 fresh 才新建并原子更新 direct 指针；blocked 原样返回', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-d5e-direct-ipc-'))
    dirs.push(dir)
    let sessions: AgentSessionService | null = null
    const util = createUtilityRuntime({
      dbPath: join(dir, 'store.sqlite'),
      dataDir: dir,
      skillsDir: join(process.cwd(), 'skills'),
      createAgentSessions: (store, dataDir) => {
        sessions = new AgentSessionService(store, {
          dataDir,
          mcpEnabled: false,
          createSession: (opts) => new IpcFakeSessionHandle(opts)
        })
        return sessions
      }
    })
    try {
      const projectId = util.store.createProject({ name: 'direct IPC 项目', category: 'SaaS' }).id
      const memberId = 'tmm_ipc_direct_member'
      const now = new Date().toISOString()
      util.store.db.prepare(`
        INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
        VALUES (?, ?, 'agent', 'IPC私聊成员', 'research', 'cli_codex', 'active', ?, ?)
      `).run(memberId, projectId, now, now)

      const defaultParams = { projectId, memberId, contextKey: 'direct', runtimeId: 'cli_codex' }
      const r1 = await util.handleRequest({ id: 'omc-1', method: IPC_CHANNELS.AGENT_SESSION_OPEN_MEMBER_CONTEXT, params: defaultParams })
      expect(r1.ok).toBe(true)
      const v1 = r1.result as MemberContextSessionView
      expect(v1.session).not.toBeNull()
      expect(v1.continuity.contextKey).toBe('direct')
      expect(getTeamContext(util.store, projectId, memberId, 'direct')?.adeSessionId).toBe(v1.session!.id)

      const r2 = await util.handleRequest({ id: 'omc-2', method: IPC_CHANNELS.AGENT_SESSION_OPEN_MEMBER_CONTEXT, params: defaultParams })
      expect(r2.ok).toBe(true)
      const v2 = r2.result as MemberContextSessionView
      expect(v2.session?.id).toBe(v1.session!.id)
      expect(v2.continuity.continuityMode).toBe('live')
      expect(getTeamContext(util.store, projectId, memberId, 'direct')?.adeSessionId).toBe(v1.session!.id)

      const r3 = await util.handleRequest({
        id: 'omc-3',
        method: IPC_CHANNELS.AGENT_SESSION_OPEN_MEMBER_CONTEXT,
        params: { ...defaultParams, fresh: true }
      })
      expect(r3.ok).toBe(true)
      const v3 = r3.result as MemberContextSessionView
      expect(v3.session).not.toBeNull()
      expect(v3.session!.id).not.toBe(v1.session!.id)
      expect(getTeamContext(util.store, projectId, memberId, 'direct')?.adeSessionId).toBe(v3.session!.id)
      expect(util.store.getAgentSession(v1.session!.id)?.status).toBe('closed')

      const r4 = await util.handleRequest({
        id: 'omc-4',
        method: IPC_CHANNELS.AGENT_SESSION_OPEN_MEMBER_CONTEXT,
        params: { ...defaultParams, memberId: 'tmm-not-in-project' }
      })
      expect(r4.ok).toBe(true)
      const v4 = r4.result as MemberContextSessionView
      expect(v4.session).toBeNull()
      expect(v4.continuity.continuityMode).toBe('blocked')
      expect(v4.continuity.reason).toBeTruthy()
    } finally {
      const sessionService = sessions as AgentSessionService | null
      if (sessionService) await sessionService.closeAllAndWait(200)
      util.store.close()
    }
  })
})
