import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentSessionService } from '../agent-session/service'
import type { AgentSessionHandle } from '../agent-session/session-handle'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, listProjectMessages } from '../db/team-collaboration'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import { setAgentSessionMemberBinding } from '../db/team-contexts'

const dirs: string[] = []
const stores: AdeStore[] = []
const services: AgentSessionService[] = []

afterEach(() => {
  for (const service of services.splice(0)) {
    try { service.closeAll() } catch { /* ignore */ }
  }
  for (const store of stores.splice(0)) {
    try { store.close() } catch { /* ignore */ }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  nativeId = `native-${Math.random().toString(16).slice(2)}`
  closed = false
  get sessionId(): string { return this.nativeId }
  get isClosed(): boolean { return this.closed }
  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.nativeId, modelUsed: 'fake' }
  }
  async prompt(): Promise<{ stopReason: string; text: string; modelUsed?: string | null }> {
    return { stopReason: 'end_turn', text: 'ok', modelUsed: 'fake' }
  }
  close(): void { this.closed = true }
  async waitForExit(): Promise<void> { this.closed = true }
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'v15-pr10-fix-'))
  dirs.push(dir)
  const store = new AdeStore(join(dir, 'store.sqlite'))
  stores.push(store)
  const projectId = store.createProject({ name: '评审修复', category: '玩具' }).id
  ensureDefaultTeam(store, projectId)
  const memberId = inviteTeamMember(store, {
    projectId,
    displayName: '执行成员',
    role: 'research',
    runtimeId: 'cli_dsh',
    separateIdentity: true
  }).memberId
  const service = new AgentSessionService(store, {
    dataDir: join(dir, 'sess'),
    mcpEnabled: false,
    createSession: () => new FakeDriver()
  })
  services.push(service)
  return { store, projectId, memberId, service }
}

describe('PR10 评审修复回归', () => {
  it('唯一归属冲突时新建会话随事务回滚，不留下未绑定 active 行', async () => {
    const { store, projectId, memberId, service } = setup()
    const first = await service.open({
      projectId,
      agentRole: 'research',
      runtimeId: 'cli_dsh',
      surface: 'panel',
      memberId,
      contextKey: 'direct'
    })
    store.db.prepare('UPDATE agent_sessions SET member_id = NULL WHERE id = ?').run(first.id)
    await expect(service.open({
      projectId,
      agentRole: 'research',
      runtimeId: 'cli_dsh',
      surface: 'panel',
      memberId,
      contextKey: 'direct'
    })).rejects.toThrow(/UNIQUE constraint failed/)
    const leftovers = store.listAgentSessions(projectId).filter((session) => session.status === 'active')
    expect(leftovers).toHaveLength(1)
    expect(leftovers[0]?.id).toBe(first.id)
    expect(store.getAgentSession(first.id)?.ownerKind).toBe('member')
  })

  it('用户任务流转写入群动态时带上 taskId，工单任务保持受限', () => {
    const { store, projectId } = setup()
    const openTask = store.createTask({ projectId, title: '公开任务标题', agentRole: 'research' })
    store.transitionTask({ taskId: openTask.id, toStatus: 'running', actor: 'user' })
    const openEvent = listProjectMessages(store, projectId, { limit: 20 }).items.find((item) =>
      (item.body ?? '').includes('公开任务标题')
    )
    expect(openEvent?.taskId).toBe(openTask.id)

    const restricted = store.createTask({ projectId, title: 'SECRET_TASK_TITLE_991', agentRole: 'research' })
    const now = new Date().toISOString()
    store.db.prepare(`
      INSERT INTO work_orders (id, project_id, title, owner_id, state, revision, baseline_version, created_at, updated_at)
      VALUES ('wo_secret', ?, '受限工单', 'manager', 'active', 1, 1, ?, ?)
    `).run(projectId, now, now)
    store.db.prepare(`
      INSERT INTO work_order_baselines (
        order_id, version, project_id, title, owner_id, original_ref_json, intent_json,
        constraints_json, pending_authorizations_json, approved_by, approved_at, created_at
      ) VALUES ('wo_secret', 1, ?, '受限工单', 'manager', '{}', '{}', '[]', '[]', 'user', ?, ?)
    `).run(projectId, now, now)
    store.db.prepare(`
      INSERT INTO work_order_task_links (id, task_id, order_id, project_id, baseline_version, purpose, criterion_ids_json, supports_json, purpose_note, created_at, updated_at)
      VALUES ('wol_secret', ?, 'wo_secret', ?, 1, 'direct', '[]', '[]', '受限', ?, ?)
    `).run(restricted.id, projectId, now, now)
    store.transitionTask({ taskId: restricted.id, toStatus: 'running', actor: 'user' })
    const leaked = listProjectMessages(store, projectId, { limit: 50 }).items.find((item) =>
      (item.body ?? '').includes('SECRET_TASK_TITLE_991')
    )
    expect(leaked).toBeUndefined()
    const row = store.db.prepare(`
      SELECT task_id, visibility FROM team_messages
       WHERE project_id = ? AND body LIKE '%SECRET_TASK_TITLE_991%'
       ORDER BY seq DESC LIMIT 1
    `).get(projectId) as { task_id?: string; visibility?: string } | undefined
    expect(row?.task_id).toBe(restricted.id)
    expect(row?.visibility).toBe('restricted')
  })

  it('绑定冲突的直接写入仍由唯一索引拒绝', () => {
    const { store, projectId, memberId } = setup()
    const first = store.createAgentSession({ projectId, agentRole: 'research', runtimeId: 'cli_dsh', surface: 'panel' })
    setAgentSessionMemberBinding(store, first.id, memberId, 'direct')
    const second = store.createAgentSession({ projectId, agentRole: 'research', runtimeId: 'cli_dsh', surface: 'panel' })
    expect(() => setAgentSessionMemberBinding(store, second.id, memberId, 'direct')).toThrow(/UNIQUE constraint failed/)
  })
})
