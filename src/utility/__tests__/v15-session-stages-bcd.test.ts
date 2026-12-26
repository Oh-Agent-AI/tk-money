import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { genericDocumentExecution } from '../../shared/execution'
import { buildConversationContext, renderContextAsText } from '../bot/context'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam } from '../db/team-collaboration'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import { setAgentSessionMemberBinding } from '../db/team-contexts'
import { createMemberProfileRepository } from '../members/member-profile-repository'
import { claimManagerEvents, enqueueManagerEvent } from '../db/manager-events'
import {
  createSessionAssociation,
  exportActiveSessionAssociations,
  listSessionAssociations,
  readSessionAssociation,
  revokeSessionAssociation,
  sessionAssociationPromptContext
} from '../db/session-associations'
import {
  buildChildSessionContext,
  getSessionLineage,
  recordChildSessionLineage
} from '../db/session-lineage'
import { seedPassedMemberDeliveryTest } from './helpers/member-delivery-fixtures'

const stores: AdeStore[] = []
const dirs: string[] = []

afterEach(() => {
  for (const store of stores.splice(0)) {
    try { store.close() } catch { /* ignore */ }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'v15-bcd-'))
  dirs.push(dir)
  const store = new AdeStore(join(dir, 'store.sqlite'))
  stores.push(store)
  const projectId = store.createProject({ name: 'B/C/D 项目', category: '玩具' }).id
  seedPassedMemberDeliveryTest(store, 'cli_codex')
  seedPassedMemberDeliveryTest(store, 'cli_dsh')
  ensureDefaultTeam(store, projectId)
  const agentId = inviteTeamMember(store, {
    projectId,
    displayName: '调研 Agent',
    role: 'research',
    responsibility: '调研',
    systemPrompt: '只据实汇报',
    runtimeId: 'cli_codex',
    separateIdentity: true
  }).memberId
  return { store, projectId, agentId, dir }
}

function agentSession(store: AdeStore, projectId: string, agentId: string, contextKey = 'default') {
  const session = store.createAgentSession({
    projectId,
    agentRole: 'research',
    runtimeId: 'cli_codex',
    surface: 'panel'
  })
  setAgentSessionMemberBinding(store, session.id, agentId, contextKey)
  return store.getAgentSession(session.id)!
}

describe('V1.5 阶段 B 会话归属', () => {
  it('v55 增加归属列、唯一索引与关联/血缘表，迁移可重复打开', () => {
    const { store, projectId, agentId, dir } = setup()
    const cols = (store.db.prepare('PRAGMA table_info(agent_sessions)').all() as Array<{ name: string }>)
      .map((col) => col.name)
    expect(cols).toEqual(expect.arrayContaining(['owner_kind', 'owner_ref']))
    expect(store.db.prepare("SELECT name FROM sqlite_master WHERE name = 'ux_agent_sessions_active_owner'").get()).toBeTruthy()
    expect(store.db.prepare("SELECT name FROM sqlite_master WHERE name = 'session_associations'").get()).toBeTruthy()
    expect(store.db.prepare("SELECT name FROM sqlite_master WHERE name = 'agent_session_lineage'").get()).toBeTruthy()

    const member = agentSession(store, projectId, agentId)
    expect(member.ownerKind).toBe('member')
    expect(member.ownerRef).toBe(agentId)
    const manager = store.createAgentSession({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      surface: 'bot'
    })
    expect(manager.ownerKind).toBe('manager')
    expect(manager.ownerRef).toBe(projectId)

    const task = store.createTask({ projectId, title: '归属 Run', agentRole: 'research', execution: genericDocumentExecution([]) })
    const run = store.createAgentRun({ taskId: task.id, projectId, agentRole: 'research', runtimeId: 'cli_codex', status: 'running' })
    const runSession = store.createAgentSession({ projectId, agentRole: 'research', runtimeId: 'cli_codex', purpose: 'task_run' })
    store.createAgentSessionRunLink({ runId: run.id, sessionId: runSession.id })
    setAgentSessionMemberBinding(store, runSession.id, agentId, `task:${task.id}`)
    expect(store.getAgentSession(runSession.id)).toMatchObject({ ownerKind: 'run', ownerRef: run.id })

    store.close()
    stores.pop()
    const reopened = new AdeStore(join(dir, 'store.sqlite'))
    stores.push(reopened)
    expect(reopened.db.prepare('SELECT owner_kind FROM agent_sessions WHERE id = ?').get(member.id)).toMatchObject({ owner_kind: 'member' })
  })

  it('Agent 切换 Runtime 保留旧会话与 work context，新会话使用新引擎', () => {
    const { store, projectId, agentId } = setup()
    const repo = createMemberProfileRepository(store)
    repo.saveRuntimePreference({
      projectId,
      memberId: agentId,
      runtimeId: 'cli_codex',
      modelOverride: null,
      effort: null,
      expectedRevision: repo.getDetail(projectId, agentId)!.profileRevision
    })
    const first = agentSession(store, projectId, agentId)
    const task = store.createTask({ projectId, title: '在途契约', agentRole: 'research', execution: genericDocumentExecution([]) })
    const run = store.createAgentRun({ taskId: task.id, projectId, agentRole: 'research', runtimeId: 'cli_codex', status: 'running' })
    const signatureBefore = { runtimeId: run.runtimeId, status: run.status, id: run.id }
    repo.saveRuntimePreference({
      projectId,
      memberId: agentId,
      runtimeId: 'cli_dsh',
      modelOverride: 'switched-model',
      effort: 'low',
      expectedRevision: repo.getDetail(projectId, agentId)!.profileRevision
    })
    const inflight = store.getAgentRun(run.id)!
    expect(inflight).toMatchObject(signatureBefore)
    expect(store.getAgentSession(first.id)?.runtimeId).toBe('cli_codex')
    const second = store.createAgentSession({
      projectId,
      agentRole: 'research',
      runtimeId: 'cli_dsh',
      surface: 'panel'
    })
    setAgentSessionMemberBinding(store, second.id, agentId, 'task:next')
    expect(second.id).not.toBe(first.id)
    expect(store.getAgentSession(second.id)?.runtimeId).toBe('cli_dsh')
    expect(store.getAgentRun(run.id)?.runtimeId).toBe('cli_codex')
  })

  it('schema 54 上同一归属的两条 active 会话升级后只保留最近一条，数据仍在', () => {
    const { store, projectId, agentId, dir } = setup()
    const older = agentSession(store, projectId, agentId, 'direct')
    store.close()
    stores.pop()
    const dbPath = join(dir, 'store.sqlite')
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      DELETE FROM schema_migrations WHERE version >= 55;
      DROP INDEX IF EXISTS ux_agent_sessions_active_owner;
      DROP INDEX IF EXISTS idx_agent_sessions_owner;
      DROP TABLE IF EXISTS session_associations;
      DROP TABLE IF EXISTS agent_session_lineage;
    `)
    const newerId = 'sess_dup_newer'
    const now = new Date().toISOString()
    raw.prepare(`
      INSERT INTO agent_sessions (
        id, project_id, agent_role, runtime_id, native_session_id, status, surface, purpose,
        member_id, context_key, created_at, updated_at, last_active_at
      ) VALUES (?, ?, 'research', 'cli_codex', 'native-dup', 'active', 'panel', 'interactive', ?, 'direct', ?, ?, ?)
    `).run(newerId, projectId, agentId, now, now, now)
    raw.prepare(`UPDATE agent_sessions SET last_active_at = ? WHERE id = ?`).run('2020-01-01T00:00:00.000Z', older.id)
    raw.close()

    for (let pass = 0; pass < 2; pass += 1) {
      const reopened = new AdeStore(dbPath)
      stores.push(reopened)
      const active = reopened.db.prepare(`
        SELECT id, status FROM agent_sessions
         WHERE project_id = ? AND member_id = ? AND context_key = 'direct' AND status = 'active'
      `).all(projectId, agentId) as Array<{ id: string; status: string }>
      expect(active).toEqual([{ id: newerId, status: 'active' }])
      expect(reopened.getAgentSession(older.id)?.status).toBe('closed')
      expect(reopened.getAgentSession(newerId)?.nativeSessionId).toBe('native-dup')
      reopened.close()
      stores.pop()
    }
  })
})

describe('V1.5 阶段 C 只读会话关联', () => {
  it('只接受 active Agent 的 summary/read_only；拒绝 Manager、continue 与跨项目', () => {
    const { store, projectId, agentId } = setup()
    const session = agentSession(store, projectId, agentId)
    expect(() => createSessionAssociation(store, { projectId, sessionId: session.id, mode: 'continue' }))
      .toThrow(/SESSION_ASSOCIATION_MODE_REJECTED/)
    const other = store.createProject({ name: '另一个项目', category: '玩具' }).id
    expect(() => createSessionAssociation(store, { projectId: other, sessionId: session.id, mode: 'summary' }))
      .toThrow(/SESSION_ASSOCIATION_PROJECT_MISMATCH/)
    const manager = store.createAgentSession({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      surface: 'bot'
    })
    setAgentSessionMemberBinding(store, manager.id, null, 'orchestrator:control')
    expect(() => createSessionAssociation(store, { projectId, sessionId: manager.id, mode: 'summary' }))
      .toThrow(/SESSION_ASSOCIATION_AGENT_ONLY/)
    store.updateAgentSession(session.id, { status: 'closed' })
    expect(() => createSessionAssociation(store, { projectId, sessionId: session.id, mode: 'summary' }))
      .toThrow(/SESSION_ASSOCIATION_SESSION_INVALID/)
    store.updateAgentSession(session.id, { status: 'active' })
    const created = createSessionAssociation(store, { projectId, sessionId: session.id, mode: 'read_only' })
    expect(created.mode).toBe('read_only')
    expect(created.sourceMessageRefs).toEqual([])
    expect(() => createSessionAssociation(store, { projectId, sessionId: session.id, mode: 'summary' }))
      .toThrow(/SESSION_ASSOCIATION_EXISTS/)
  })

  it('关联内容进入只读上下文与导出；撤销后立即消失且保留原会话历史', () => {
    const { store, projectId, agentId } = setup()
    const session = agentSession(store, projectId, agentId)
    store.appendAgentSessionEvent(session.id, 'user', { text: 'ASSOCIATION_USER_MARKER' })
    store.appendAgentSessionEvent(session.id, 'text', { text: 'ASSOCIATION_AGENT_MARKER' })
    const created = createSessionAssociation(store, { projectId, sessionId: session.id, mode: 'summary' })
    expect(created.summary).toContain('ASSOCIATION_AGENT_MARKER')
    expect(created.sourceMessageRefs.length).toBeGreaterThan(0)
    expect(renderContextAsText(buildConversationContext(store, projectId))).toContain('ASSOCIATION_AGENT_MARKER')
    expect(renderContextAsText(buildConversationContext(store, projectId, { turnAudience: 'private' }))).not.toContain('ASSOCIATION_AGENT_MARKER')
    expect(sessionAssociationPromptContext(store, projectId).join('\n')).toContain('ASSOCIATION_AGENT_MARKER')
    expect(exportActiveSessionAssociations(store, projectId)).toContain('ASSOCIATION_AGENT_MARKER')
    expect(readSessionAssociation(store, projectId, created.id)?.events).toEqual([])

    const revoked = revokeSessionAssociation(store, projectId, created.id)
    expect(revoked.summary).toBe('')
    expect(revoked.sourceMessageRefs).toEqual([])
    expect(listSessionAssociations(store, projectId)).toEqual([])
    expect(readSessionAssociation(store, projectId, created.id)).toBeNull()
    expect(sessionAssociationPromptContext(store, projectId)).toEqual([])
    expect(exportActiveSessionAssociations(store, projectId)).toBe('')
    expect(renderContextAsText(buildConversationContext(store, projectId))).not.toContain('ASSOCIATION_AGENT_MARKER')
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM agent_session_events WHERE session_id = ?').get(session.id))
      .toMatchObject({ n: 2 })
  })
})

describe('V1.5 阶段 D 父子会话与上下文包装', () => {
  it('宿主记录父子血缘，拒绝跨项目、Manager 父级和环', () => {
    const { store, projectId, agentId } = setup()
    const parent = agentSession(store, projectId, agentId)
    const child = store.createAgentSession({ projectId, agentRole: 'research', runtimeId: 'cli_codex', purpose: 'task_run' })
    const lineage = recordChildSessionLineage(store, {
      projectId,
      childSessionId: child.id,
      parentSessionId: parent.id
    })
    expect(getSessionLineage(store, child.id)).toEqual(lineage)
    const other = store.createProject({ name: '跨项目父级', category: '玩具' }).id
    const foreign = agentSession(store, other, agentId)
    const child2 = store.createAgentSession({ projectId, agentRole: 'research', runtimeId: 'cli_codex', purpose: 'task_run' })
    expect(() => recordChildSessionLineage(store, {
      projectId,
      childSessionId: child2.id,
      parentSessionId: foreign.id
    })).toThrow(/CHILD_PARENT_PROJECT_MISMATCH/)
    const manager = store.createAgentSession({
      projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', surface: 'bot'
    })
    setAgentSessionMemberBinding(store, manager.id, null, 'orchestrator:private')
    expect(() => recordChildSessionLineage(store, {
      projectId, childSessionId: child2.id, parentSessionId: manager.id
    })).toThrow(/CHILD_PARENT_FORBIDDEN/)

    const middle = store.createAgentSession({ projectId, agentRole: 'research', runtimeId: 'cli_codex', purpose: 'task_run' })
    setAgentSessionMemberBinding(store, middle.id, agentId, 'task:loop')
    setAgentSessionMemberBinding(store, child2.id, agentId, 'task:loop-2')
    recordChildSessionLineage(store, { projectId, childSessionId: child2.id, parentSessionId: middle.id })
    expect(() => recordChildSessionLineage(store, { projectId, childSessionId: middle.id, parentSessionId: child2.id }))
      .toThrow(/CHILD_LINEAGE_CYCLE/)
  })

  it('子上下文只含宿主裁剪字段，不继承原生会话 ID、control/private 或浏览器授权，也不能放行执行', () => {
    const { store, projectId, agentId } = setup()
    const parent = agentSession(store, projectId, agentId)
    const task = store.createTask({ projectId, title: '子任务', agentRole: 'research', execution: genericDocumentExecution([]) })
    const child = store.createAgentSession({ projectId, agentRole: 'research', runtimeId: 'cli_codex', purpose: 'task_run' })
    recordChildSessionLineage(store, { projectId, childSessionId: child.id, parentSessionId: parent.id })
    const envelope = buildChildSessionContext(store, { projectId, taskId: task.id, parentSessionId: parent.id })
    expect(envelope).toMatchObject({
      parentNativeSessionId: null,
      allowedAudiences: ['team'],
      browserSourceOrigins: [],
      canExecute: false,
      requiresHostAuthorization: true
    })
    expect(envelope.promptText).toContain('子任务')
    expect(envelope.promptText).not.toContain(parent.nativeSessionId ?? 'never')
    const noContract = store.createTask({ projectId, title: '没有契约', agentRole: 'research' })
    expect(() => buildChildSessionContext(store, { projectId, taskId: noContract.id, parentTurnId: 'turn-1' }))
      .toThrow(/CHILD_CONTEXT_CONTRACT_MISSING/)
    const contracted = store.createTask({ projectId, title: '有契约', agentRole: 'research', execution: genericDocumentExecution([]) })
    expect(() => buildChildSessionContext(store, { projectId, taskId: contracted.id, parentTurnId: 'turn-missing' }))
      .toThrow(/CHILD_PARENT_TURN_MISSING/)
    enqueueManagerEvent(store, projectId, {
      eventId: 'seed:turn-ok',
      type: 'ceo_request',
      ref: 'turn-ok',
      occurredAt: new Date().toISOString(),
      stateVersion: 0
    })
    claimManagerEvents(store, projectId, ['seed:turn-ok'], 'turn-ok')
    expect(buildChildSessionContext(store, { projectId, taskId: contracted.id, parentTurnId: 'turn-ok' }).parentRef).toBe('turn-ok')
  })
})
