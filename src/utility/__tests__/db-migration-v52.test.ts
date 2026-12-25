import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { AdeStore } from '../db/store'
import { AdeStore as Store } from '../db/store'
import { rowToTask } from '../db/rows'
import { SCHEMA_VERSION } from '../db/schema'
import { createMemberProfileRepository } from '../members/member-profile-repository'
import {
  getMemberAuthorizedTaskIds,
  getMemberGrantedRestrictedTaskIds
} from '../db/team-deliveries'
import { ensureTeamContext } from '../db/team-contexts'
import { assignTeamMemberTask, inviteTeamMember } from '../db/team-member-lifecycle'
import { ensureDefaultTeam, sendTeamMessage } from '../db/team-collaboration'
import { getMemberPromptIdentity } from '../members/identity'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

function rawListTasks(db: DatabaseSync, projectId: string) {
  const rows = db
    .prepare('SELECT * FROM tasks WHERE project_id = ? ORDER BY created_at DESC')
    .all(projectId) as Array<Record<string, unknown>>
  return rows.map((r) => rowToTask(r as never))
}

function makeStoreLikeOnRawDb(db: DatabaseSync): AdeStore {
  return {
    db,
    listTasks: (projectId: string) => rawListTasks(db, projectId)
  } as unknown as AdeStore
}

function linkRestrictedTask(db: DatabaseSync, projectId: string, taskId: string): string {
  const now = new Date().toISOString()
  const orderId = `wo_${taskId.slice(-8)}`
  db.prepare(
    `INSERT INTO work_orders (id, project_id, title, owner_id, state, revision, baseline_version, created_at, updated_at)
     VALUES (?, ?, '受限工单', 'manager', 'active', 1, 1, ?, ?)`
  ).run(orderId, projectId, now, now)
  db.prepare(
    `INSERT INTO work_order_baselines (
       order_id, version, project_id, title, owner_id, original_ref_json, intent_json,
       constraints_json, pending_authorizations_json, approved_by, approved_at, created_at
     ) VALUES (?, 1, ?, '受限工单', 'manager', '{}', '{}', '[]', '[]', 'user', ?, ?)`
  ).run(orderId, projectId, now, now)
  db.prepare(
    `INSERT INTO work_order_task_links (
       id, task_id, order_id, project_id, baseline_version, purpose, criterion_ids_json, supports_json, purpose_note, created_at, updated_at
     ) VALUES (?, ?, ?, ?, 1, 'direct', '[]', '[]', '受限', ?, ?)`
  ).run(`wol_${taskId}`, taskId, orderId, projectId, now, now)
  return orderId
}

function sortedSet(set: Set<string>): string[] {
  return [...set].sort()
}

interface V51Fixture {
  dir: string
  dbPath: string
  projectId: string
  userId: string
  managerId: string
  dup1: string
  dup2: string
  activeAgent: string
  inactiveAgent: string
  corruptAgent: string
  dirtyMemberId: string
  tasks: Record<string, string>
  preAuth: Record<string, string[]>
  preRestricted: Record<string, string[]>
  privateMsgId: string
  agentMsgId: string
  orphanAgentMsgId: string
  orphanUserMsgId: string
  systemMsgId: string
  approvalsBefore: number
  deliveriesBefore: number
  botMessagesBefore: number
  messagesBefore: number
}

function buildRealV51Database(): V51Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v52-mig-'))
  dirs.push(dir)
  const dbPath = join(dir, 'store.sqlite')
  const seed = new Store(dbPath)
  const project = seed.createProject({ name: 'v51 升级项目', category: '玩具' })
  const projectId = project.id
  const team = ensureDefaultTeam(seed, projectId)
  seed.db.exec(`
    INSERT INTO runtime_bindings (agent_role, runtime_id, model_override, effort, media_runtime_id, enable_ai_media_gen, updated_at)
    VALUES ('creative', 'cli_dsh', 'global-creative-m', NULL, NULL, 0, '2026-01-01T00:00:00.000Z')
    ON CONFLICT(agent_role) DO UPDATE SET runtime_id = excluded.runtime_id, model_override = excluded.model_override
  `)
  seed.setRuntimeBinding({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', modelOverride: 'mgr-model', effort: 'medium' })
  seed.updateBotProfile({
    projectId,
    name: '自定义经营管家',
    tagline: '统筹预算与排期',
    instructions: '第一行先对账\n第二行再推进'
  })

  const invite = (displayName: string, extra: Record<string, unknown> = {}) =>
    inviteTeamMember(seed, {
      projectId,
      displayName,
      role: 'research',
      responsibility: '邀请职责',
      systemPrompt: '邀请提示词',
      runtimeId: 'cli_codex',
      ...extra
    }).memberId

  const dup1 = invite('重名成员')
  const dup2 = invite('重名成员', { separateIdentity: true })
  if (dup1 === dup2) throw new Error('测试夹具需要两个不同的重名 memberId')
  const activeAgent = invite('普通成员')
  const inactiveAgent = invite('停用成员')
  const corruptAgent = invite('损坏JSON成员')

  const tDupAmbiguous = seed.createTask({ projectId, title: '同名歧义任务', agentRole: 'research', assignee: '重名成员' }).id
  const tDupGranted = seed.createTask({ projectId, title: '同名但仅显式授权', agentRole: 'research', assignee: '重名成员' }).id
  const tUnique = seed.createTask({ projectId, title: '唯一姓名任务', agentRole: 'research', assignee: '普通成员' }).id
  const tByIdText = seed.createTask({ projectId, title: 'assignee写memberId', agentRole: 'research' }).id
  const tInactive = seed.createTask({ projectId, title: '停用成员唯一姓名任务', agentRole: 'research', assignee: '停用成员' }).id
  const tRestricted = seed.createTask({ projectId, title: '受限工单任务', agentRole: 'research', assignee: '普通成员' }).id
  const tContext = seed.createTask({ projectId, title: '上下文绑定任务', agentRole: 'research' }).id
  const tScope = seed.createTask({ projectId, title: 'Scope绑定任务', agentRole: 'research' }).id

  seed.db.prepare('UPDATE tasks SET assignee = ? WHERE id = ?').run(activeAgent, tByIdText)
  seed.db.prepare("UPDATE tasks SET status = 'running' WHERE id = ?").run(tByIdText)
  seed.db.prepare("UPDATE team_members SET status = 'inactive' WHERE id = ?").run(inactiveAgent)
  linkRestrictedTask(seed.db, projectId, tRestricted)
  ensureTeamContext(seed, { projectId, memberId: dup2, contextKey: 'task-bound', taskId: tContext })

  const restrictedOrderId = seed.db.prepare('SELECT order_id FROM work_order_task_links WHERE task_id = ?').get(tRestricted) as { order_id: string }
  const scopeNow = new Date().toISOString()
  seed.db.prepare(
    `INSERT INTO collab_worker_scopes (
       id, project_id, order_id, task_id, run_id, worker_id, workspace_dir,
       input_version, input_hash, input_manifest_json, baseline_version, budget_json, usage_json, status, created_at, updated_at
     ) VALUES ('wscope_v52_test', ?, ?, ?, NULL, ?, ?, 'iv1', 'h1', '{}', 1, '{}', '{}', 'active', ?, ?)`
  ).run(projectId, restrictedOrderId.order_id, tScope, dup2, join(dir, 'scope-ws'), scopeNow, scopeNow)

  assignTeamMemberTask(seed, { projectId, taskId: tRestricted, memberId: activeAgent })

  // 迁移前模拟 agent_runs 在途成员（另外验证 active scope 与 running task 均已覆盖）
  seed.createAgentRun({ taskId: tByIdText, projectId, agentRole: 'research', runtimeId: 'cli_codex', status: 'succeeded' })

  const msgAgent = sendTeamMessage(seed, {
    send: { projectId, clientRequestId: 'v52-agent-msg', operationKind: 'message', text: '成员历史发言', mode: 'discuss' },
    authorMemberId: activeAgent
  })
  const msgPrivate = seed.db.prepare(
    `INSERT INTO team_messages (
       id, project_id, seq, author_member_id, principal_id, origin_surface, source_kind, revision, mode, visibility,
       body, mention_ids_json, task_id, artifact_refs_json, operation_kind, created_at, updated_at
     ) VALUES ('tmsg_v52_private', ?, 9001, ?, ?, 'task', 'message', 1, 'discuss', 'task', '受限任务内部私聊正文', '[]', ?, '[]', 'message', ?, ?)`
  )
  msgPrivate.run(projectId, activeAgent, activeAgent, tRestricted, scopeNow, scopeNow)
  seed.db.prepare(
    `INSERT INTO team_messages (
       id, project_id, seq, author_member_id, principal_id, origin_surface, source_kind, revision, mode, visibility,
       body, mention_ids_json, artifact_refs_json, operation_kind, created_at, updated_at
     ) VALUES
     ('tmsg_v52_orphan_agent', ?, 9002, NULL, ?, 'task', 'message', 1, 'discuss', 'task', '孤儿成员留言', '[]', '[]', 'message', ?, ?),
     ('tmsg_v52_orphan_user', ?, 9003, NULL, ?, 'task', 'message', 1, 'discuss', 'task', '孤儿用户留言', '[]', '[]', 'message', ?, ?),
     ('tmsg_v52_system', ?, 9004, NULL, 'host', 'system', 'task_status', 1, 'notice', 'project', '任务状态变更', '[]', '[]', 'system', ?, ?)`
  ).run(
    projectId, activeAgent, scopeNow, scopeNow,
    projectId, team.user.id, scopeNow, scopeNow,
    projectId, scopeNow, scopeNow
  )

  seed.db.prepare(
    `INSERT INTO approvals (id, project_id, kind, title, status, created_at) VALUES ('appr_v52_pending', ?, 'budget', '待批准预算申请', 'pending', ?)`
  ).run(projectId, scopeNow)
  seed.createBotMessage({ projectId, role: 'bot', kind: 'text', text: '升级前已有管家消息' })

  const countsBefore = {
    messages: Number((seed.db.prepare('SELECT COUNT(*) AS n FROM team_messages').get() as { n: number }).n),
    deliveries: Number((seed.db.prepare('SELECT COUNT(*) AS n FROM team_deliveries').get() as { n: number }).n),
    botMessages: Number((seed.db.prepare('SELECT COUNT(*) AS n FROM bot_messages').get() as { n: number }).n),
    approvals: Number((seed.db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'").get() as { n: number }).n)
  }
  seed.close()

  // 用真实 SQLite DDL 回退到 v51 结构（drop v52 表与列、移除 v52 迁移记录），写入旧 app_settings JSON。
  const raw = new DatabaseSync(dbPath)
  raw.exec('PRAGMA foreign_keys = OFF;')
  raw.exec(`
    DROP INDEX IF EXISTS ux_agent_sessions_active_owner;
    DROP INDEX IF EXISTS idx_agent_sessions_owner;
    DROP TABLE IF EXISTS session_associations;
    DROP TABLE IF EXISTS agent_session_lineage;
    ALTER TABLE agent_sessions DROP COLUMN owner_kind;
    ALTER TABLE agent_sessions DROP COLUMN owner_ref;
    DROP INDEX IF EXISTS idx_tasks_assignee_member;
    DROP TABLE IF EXISTS team_member_profiles;
    DROP TABLE IF EXISTS team_member_runtime_prefs;
    DROP TABLE IF EXISTS team_member_lifecycle;
    DROP TABLE IF EXISTS team_member_task_grants;
    ALTER TABLE tasks DROP COLUMN assignee_member_id;
    ALTER TABLE team_messages DROP COLUMN author_kind;
    ALTER TABLE team_messages DROP COLUMN author_name_snapshot;
    ALTER TABLE agent_sessions DROP COLUMN endpoint_id;
    DELETE FROM schema_migrations WHERE version >= 52;
    DELETE FROM app_settings WHERE key LIKE 'team_member_profile:%';
  `)
  const now = new Date().toISOString()
  const putProfile = (memberId: string, rawValue: string) => {
    raw.prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)').run(
      `team_member_profile:${projectId}:${memberId}`,
      rawValue,
      now
    )
  }
  putProfile(dup1, JSON.stringify({
    version: 1, shortId: 'd1short', responsibility: '深度调研与拆解', systemPrompt: '多行指令\n第二行保留',
    scope: 'project', mode: 'work', discussOnly: false, runtimeId: 'cli_dsh', modelOverride: 'm-dup1', effort: 'high',
    endpointId: 'ep-dup1', profileRevision: 3, assignedTaskIds: [tDupGranted, tRestricted], reason: '首次邀请',
    tools: ['read_a'], estimatedCostUsd: 0.4, createdBy: 'manager', requestId: 'req-dup1'
  }))
  putProfile(dup2, JSON.stringify({
    version: 1, shortId: 'd2short', responsibility: '内容写作', systemPrompt: '写作提示词',
    scope: 'order', mode: 'discuss', discussOnly: true, runtimeId: 'not-a-real-runtime', modelOverride: 'keep-model',
    tools: ['tool_x', 'tool_y'], estimatedCostUsd: 0, assignedTaskIds: [tDupGranted, tRestricted]
  }))
  putProfile(inactiveAgent, JSON.stringify({
    version: 1, shortId: 'offshort', responsibility: '历史职责', systemPrompt: '历史系统提示',
    scope: 'project', mode: 'work', discussOnly: true, runtimeId: 'cli_codex', assignedTaskIds: [],
    tools: ['read_only'], estimatedCostUsd: 0.2, deactivation: {
      strategy: 'handoff', reason: '成员离职移交', at: now, outcome: 'deactivated', handoffToMemberId: activeAgent
    }
  }))
  putProfile(corruptAgent, '{"version":1,"assignedTaskIds":["broken"')
  // 超长且含控制字符的脏 tagline（不能阻断启动，需清洗截断）
  const dirty = inviteDirectMemberRow(raw, projectId, '脏Tagline成员')
  putProfile(dirty, JSON.stringify({
    version: 1, responsibility: `  ${'长'.repeat(130)}\u0007  `, systemPrompt: '保留', assignedTaskIds: [tUnique]
  }))
  // 清洗后再加回迁移前原始数据口径（上面 helper 未改库内 team_members）
  const membersToCompare = [team.user.id, team.manager.id, dup1, dup2, activeAgent, inactiveAgent, corruptAgent, dirty]
  const adapter = makeStoreLikeOnRawDb(raw)
  const preAuth: Record<string, string[]> = {}
  const preRestricted: Record<string, string[]> = {}
  for (const mid of membersToCompare) {
    preAuth[mid] = sortedSet(getMemberAuthorizedTaskIds(adapter, projectId, mid))
    preRestricted[mid] = getMemberGrantedRestrictedTaskIds(adapter, projectId, mid)
  }
  expect(raw.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 51 })
  expect((raw.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).some((c) => c.name === 'assignee_member_id')).toBe(false)
  raw.close()

  return {
    dir,
    dbPath,
    projectId,
    userId: team.user.id,
    managerId: team.manager.id,
    dup1,
    dup2,
    activeAgent,
    inactiveAgent,
    corruptAgent,
    dirtyMemberId: dirty,
    tasks: { tDupAmbiguous, tDupGranted, tUnique, tByIdText, tInactive, tRestricted, tContext, tScope },
    preAuth,
    preRestricted,
    privateMsgId: 'tmsg_v52_private',
    agentMsgId: msgAgent.messageId,
    orphanAgentMsgId: 'tmsg_v52_orphan_agent',
    orphanUserMsgId: 'tmsg_v52_orphan_user',
    systemMsgId: 'tmsg_v52_system',
    approvalsBefore: countsBefore.approvals,
    deliveriesBefore: countsBefore.deliveries,
    botMessagesBefore: countsBefore.botMessages,
    messagesBefore: countsBefore.messages
  }
}

function inviteDirectMemberRow(db: DatabaseSync, projectId: string, displayName: string): string {
  const id = `tmm_dirty_${Math.random().toString(36).slice(2, 9)}`
  const now = new Date().toISOString()
  db.prepare(
    `INSERT INTO team_members (id, project_id, kind, display_name, role, status, created_at, updated_at)
     VALUES (?, ?, 'agent', ?, 'research', 'active', ?, ?)`
  ).run(id, projectId, displayName, now, now)
  return id
}

describe('数据库迁移 v52 team_member_authority_v52（真实 SQLite v51→v52 双次启动与 U10）', () => {
  it('v51 含 JSON/重名/停用/损坏JSON/受限工单/私聊升级两次：授权集合100%不变、快照回填、备份完整、零投递零模型', () => {
    expect(SCHEMA_VERSION).toBe(59)
    const f = buildRealV51Database()
    const backupPath = `${f.dbPath}.before-team-member-authority-v52.sqlite`
    expect(existsSync(backupPath)).toBe(false)
    const memberIds = Object.keys(f.preAuth)

    for (let pass = 0; pass < 2; pass += 1) {
      const store = new Store(f.dbPath)
      try {
        expect(store.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 59 })
        expect(store.db.prepare('SELECT name FROM schema_migrations WHERE version = 52').get())
          .toEqual({ name: 'team_member_authority_v52' })
        expect(Number((store.db.prepare('SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 52').get() as { n: number }).n)).toBe(1)
        expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

        // 核心不变量：每个成员迁移前后 getMemberAuthorizedTaskIds 与受限工单授权集合 100% 相等
        for (const mid of memberIds) {
          expect(sortedSet(getMemberAuthorizedTaskIds(store, f.projectId, mid))).toEqual(f.preAuth[mid])
          expect(getMemberGrantedRestrictedTaskIds(store, f.projectId, mid)).toEqual(f.preRestricted[mid])
        }

        // 重名歧义任务保持 NULL；唯一姓名 / memberId 文本回填
        expect((store.db.prepare('SELECT assignee_member_id FROM tasks WHERE id = ?').get(f.tasks.tDupAmbiguous) as { assignee_member_id: string | null }).assignee_member_id).toBeNull()
        expect((store.db.prepare('SELECT assignee_member_id FROM tasks WHERE id = ?').get(f.tasks.tUnique) as { assignee_member_id: string | null }).assignee_member_id).toBe(f.activeAgent)
        expect((store.db.prepare('SELECT assignee_member_id FROM tasks WHERE id = ?').get(f.tasks.tByIdText) as { assignee_member_id: string | null }).assignee_member_id).toBe(f.activeAgent)
        // tDupGranted 虽有显式 grants，但显示名为重名 -> assignee_member_id 不猜测绑定
        expect((store.db.prepare('SELECT assignee_member_id FROM tasks WHERE id = ?').get(f.tasks.tDupGranted) as { assignee_member_id: string | null }).assignee_member_id).toBeNull()

        // Manager 资料/偏好单源且自定义名与 pending 审批保留
        const managerIdentity = getMemberPromptIdentity(store, f.projectId, f.managerId)
        expect(managerIdentity).toMatchObject({
          displayName: '自定义经营管家',
          tagline: '统筹预算与排期',
          instructions: '第一行先对账\n第二行再推进'
        })
        const managerPref = store.db.prepare('SELECT * FROM team_member_runtime_prefs WHERE member_id = ?').get(f.managerId) as Record<string, unknown>
        expect(managerPref).toMatchObject({ runtime_id: 'cli_codex', model_override: 'mgr-model', effort: 'medium' })
        expect(store.getRuntimeBinding('coordinator', f.projectId)).toMatchObject({
          runtimeId: 'cli_codex', modelOverride: 'mgr-model', effort: 'medium', scope: 'project'
        })
        expect(store.db.prepare("SELECT status FROM approvals WHERE id = 'appr_v52_pending'").get()).toEqual({ status: 'pending' })

        // 生命周期 / 显式授权 / 损坏 JSON 降级 / 未知 runtimeId 清洗
        expect(store.db.prepare('SELECT * FROM team_member_lifecycle WHERE member_id = ?').get(f.inactiveAgent)).toMatchObject({
          short_id: 'offshort', discuss_only: 1, reason: expect.any(String)
        })
        const deactRow = store.db.prepare('SELECT deactivation_json, tools_json FROM team_member_lifecycle WHERE member_id = ?').get(f.inactiveAgent) as { deactivation_json: string; tools_json: string }
        expect(JSON.parse(deactRow.deactivation_json)).toMatchObject({ strategy: 'handoff', handoffToMemberId: f.activeAgent })
        expect(JSON.parse(deactRow.tools_json)).toEqual(['read_only'])
        const dup1Pref = store.db.prepare('SELECT * FROM team_member_runtime_prefs WHERE member_id = ?').get(f.dup1) as Record<string, unknown>
        expect(dup1Pref).toMatchObject({ runtime_id: 'cli_dsh', model_override: 'm-dup1', effort: 'high', endpoint_id: 'ep-dup1', revision: 3 })
        expect(store.db.prepare('SELECT runtime_id FROM team_member_runtime_prefs WHERE member_id = ?').get(f.dup2)).toEqual({ runtime_id: null })
        const corruptPref = store.db.prepare('SELECT runtime_id, model_override FROM team_member_runtime_prefs WHERE member_id = ?').get(f.corruptAgent)
        expect(corruptPref).toEqual({ runtime_id: null, model_override: null })
        expect(store.db.prepare('SELECT tagline, instructions FROM team_member_profiles WHERE member_id = ?').get(f.corruptAgent))
          .toEqual({ tagline: '', instructions: '' })
        expect(store.db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'member.migration_profile_json_corrupt'").get())
          .toMatchObject({ n: 1 })
        const dirtyTag = String((store.db.prepare('SELECT tagline FROM team_member_profiles WHERE member_id = (SELECT id FROM team_members WHERE display_name = ?)').get('脏Tagline成员') as { tagline: string }).tagline)
        expect([...dirtyTag].length).toBeLessThanOrEqual(120)
        expect(dirtyTag).not.toMatch(/\u0007/)
        // 脏 tagline 与损坏 JSON 成员的 grant 行只来自迁移前真实可访问集合，未扩权
        const dirtyGrants = store.db.prepare('SELECT task_id FROM team_member_task_grants WHERE member_id = ?').all(f.dirtyMemberId) as Array<{ task_id: string }>
        for (const row of dirtyGrants) expect(f.preAuth[f.dirtyMemberId]).toContain(String(row.task_id))
        const corruptGrants = store.db.prepare('SELECT task_id FROM team_member_task_grants WHERE member_id = ?').all(f.corruptAgent) as Array<{ task_id: string }>
        for (const row of corruptGrants) expect(f.preAuth[f.corruptAgent]).toContain(String(row.task_id))

        // 旧半截 JSON 已清除
        expect(store.db.prepare("SELECT COUNT(*) AS n FROM app_settings WHERE key LIKE 'team_member_profile:%'").get()).toMatchObject({ n: 0 })

        // 作者快照与孤儿不伪装 system；旧私聊不公开；零新增消息/投递/Bot消息/模型回合
        const msgRows = store.db.prepare('SELECT id, author_kind, author_name_snapshot, visibility, published_to_project_at FROM team_messages').all() as Array<Record<string, unknown>>
        const byId = new Map(msgRows.map((r) => [String(r.id), r]))
        expect(byId.get(f.agentMsgId)).toMatchObject({ author_kind: 'agent', author_name_snapshot: '普通成员' })
        expect(byId.get(f.privateMsgId)).toMatchObject({
          author_kind: 'agent', author_name_snapshot: '普通成员', visibility: 'task', published_to_project_at: null
        })
        expect(byId.get(f.orphanAgentMsgId)?.author_kind).toBe('agent')
        expect(byId.get(f.orphanAgentMsgId)?.author_name_snapshot).not.toBe('系统')
        expect(byId.get(f.orphanUserMsgId)?.author_kind).toBe('user')
        expect(byId.get(f.systemMsgId)).toMatchObject({ author_kind: 'system', author_name_snapshot: '系统' })
        expect(Number((store.db.prepare('SELECT COUNT(*) AS n FROM team_messages').get() as { n: number }).n)).toBe(f.messagesBefore)
        expect(Number((store.db.prepare('SELECT COUNT(*) AS n FROM team_deliveries').get() as { n: number }).n)).toBe(f.deliveriesBefore)
        expect(Number((store.db.prepare('SELECT COUNT(*) AS n FROM bot_messages').get() as { n: number }).n)).toBe(f.botMessagesBefore)

        if (pass === 0) {
          // 在两次启动之间做一次正常资料编辑，验证第二次启动不会被旧来源覆盖
          const repo = createMemberProfileRepository(store)
          const detail = repo.getDetail(f.projectId, f.activeAgent)!
          const saved = repo.saveProfile({
            projectId: f.projectId, memberId: f.activeAgent, displayName: '普通成员改名',
            tagline: detail.tagline, instructions: detail.instructions, expectedRevision: detail.profileRevision
          })
          expect(saved.displayName).toBe('普通成员改名')
          expect(sortedSet(getMemberAuthorizedTaskIds(store, f.projectId, f.activeAgent))).toEqual(f.preAuth[f.activeAgent]!)
        } else {
          expect(repoName(store, f.projectId, f.activeAgent)).toBe('普通成员改名')
          expect(sortedSet(getMemberAuthorizedTaskIds(store, f.projectId, f.activeAgent))).toEqual(f.preAuth[f.activeAgent]!)
        }
      } finally {
        store.close()
      }
    }

    // 备份文件保持在 v51，含旧 JSON 与旧表结构，不被第二次启动覆盖
    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath, { readOnly: true })
    try {
      expect(backup.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 51 })
      expect(backup.prepare("SELECT COUNT(*) AS n FROM app_settings WHERE key GLOB 'team_member_profile:*'").get()).toMatchObject({ n: 5 })
      expect(backup.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'team_member_profiles'").get()).toBeUndefined()
    } finally {
      backup.close()
    }

    // 表约束、索引、外键与 ON DELETE 行为
    const store = new Store(f.dbPath)
    try {
      const indexNames = (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map((r) => r.name)
      for (const name of [
        'idx_team_member_profiles_project', 'idx_team_member_runtime_prefs_project',
        'idx_team_member_lifecycle_project_short_id', 'idx_team_member_task_grants_task',
        'idx_team_member_task_grants_project_task', 'idx_tasks_assignee_member'
      ]) expect(indexNames).toContain(name)

      const now = new Date().toISOString()
      expect(() => store.db.prepare(
        `INSERT INTO team_member_task_grants (project_id, member_id, task_id, granted_by, created_at) VALUES (?, ?, 'task_missing_fk', 'test', ?)`
      ).run(f.projectId, f.activeAgent, now)).toThrow(/FOREIGN KEY/)
      expect(() => store.db.prepare(
        `INSERT INTO team_member_task_grants (project_id, member_id, task_id, granted_by, created_at) VALUES (?, 'member_missing_fk', ?, 'test', ?)`
      ).run(f.projectId, f.tasks.tUnique, now)).toThrow(/FOREIGN KEY/)
      expect(() => store.db.prepare(
        `INSERT INTO team_member_profiles (member_id, project_id, tagline, instructions, revision, updated_at) VALUES (?, ?, '', '', -1, ?)`
      ).run(f.activeAgent, f.projectId, now)).toThrow(/CHECK|UNIQUE/)
      expect(() => store.db.prepare(
        `INSERT INTO team_member_lifecycle (member_id, project_id, mode, discuss_only, updated_at) VALUES ('nonexistent_member_lc', ?, 'invalid_mode', 0, ?)`
      ).run(f.projectId, now)).toThrow(/FOREIGN KEY|CHECK/)
      expect(() => store.db.prepare(
        `UPDATE team_messages SET author_kind = 'bogus_kind' WHERE id = ?`
      ).run(f.systemMsgId)).toThrow(/CHECK/)

      // PK 去重与级联/SET NULL
      expect(() => store.db.prepare(
        `INSERT INTO team_member_task_grants (project_id, member_id, task_id, granted_by, created_at)
         SELECT project_id, member_id, task_id, 'dup', ? FROM team_member_task_grants WHERE project_id = ? LIMIT 1`
      ).run(now, f.projectId)).toThrow(/UNIQUE/)

      const tmpMember = inviteTeamMember(store, { projectId: f.projectId, displayName: '级联验证成员', role: 'research', runtimeId: 'cli_dsh' }).memberId
      const tmpTask = store.createTask({ projectId: f.projectId, title: '级联任务', agentRole: 'research', assigneeMemberId: tmpMember }).id
      store.db.prepare(`INSERT INTO team_member_task_grants (project_id, member_id, task_id, granted_by, created_at) VALUES (?, ?, ?, 'test', ?)`).run(f.projectId, tmpMember, tmpTask, now)
      store.db.prepare('DELETE FROM team_members WHERE id = ?').run(tmpMember)
      expect(store.db.prepare('SELECT assignee_member_id FROM tasks WHERE id = ?').get(tmpTask)).toEqual({ assignee_member_id: null })
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM team_member_task_grants WHERE member_id = ?').get(tmpMember)).toEqual({ n: 0 })
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM team_member_profiles WHERE member_id = ?').get(tmpMember)).toEqual({ n: 0 })
      expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      store.close()
    }
  }, 60_000)
})

function repoName(store: AdeStore, projectId: string, memberId: string): string {
  return createMemberProfileRepository(store).getDetail(projectId, memberId)!.displayName
}
