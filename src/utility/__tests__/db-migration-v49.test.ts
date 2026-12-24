import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, sendTeamMessage } from '../db/team-collaboration'
import { saveTeamDigest } from '../db/team-memory'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

function makeV48Database() {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v49-migration-'))
  dirs.push(dir)
  const projectDir = join(dir, 'project')
  const dbPath = join(dir, 'store.sqlite')
  const store = new AdeStore(dbPath)
  const project = store.createProject({ name: 'v48 升级项目', category: 'SaaS', projectDir })
  const team = ensureDefaultTeam(store, project.id)
  const now = new Date().toISOString()
  store.db.prepare(`
    INSERT INTO team_members (id, project_id, kind, display_name, role, status, created_at, updated_at)
    VALUES ('member-v48-agent', ?, 'agent', '开发甲', 'research', 'active', ?, ?)
  `).run(project.id, now, now)

  const receipt = sendTeamMessage(store, {
    send: { projectId: project.id, clientRequestId: 'keep-msg-1', operationKind: 'message', text: '保留的团队消息' }
  })
  const legacySession = store.createAgentSession({
    projectId: project.id,
    agentRole: 'research',
    runtimeId: 'cli_codex',
    nativeSessionId: 'legacy-native-thread-v48'
  })
  const digest = saveTeamDigest(store, {
    projectId: project.id,
    kind: 'chat',
    contextKey: 'team',
    audienceRef: 'project',
    topic: 'chat-summary',
    sourceRefs: [{ kind: 'message', id: receipt.messageId, version: 1 }],
    payload: { facts: [{ text: 'v48 已有摘要', refs: [0] }], suggestions: [], openQuestions: [], nextActions: [] },
    origin: 'host',
    policyVersion: 'v48',
    authorizationVersion: 'auth-1'
  }).record.digest.id

  store.close()

  const raw = new DatabaseSync(dbPath)
  raw.exec('PRAGMA foreign_keys = OFF;')
  raw.exec(`
    DROP INDEX IF EXISTS ux_agent_sessions_active_owner;
    DROP INDEX IF EXISTS idx_agent_sessions_owner;
    DROP TABLE IF EXISTS session_associations;
    DROP TABLE IF EXISTS agent_session_lineage;
    ALTER TABLE agent_sessions DROP COLUMN owner_kind;
    ALTER TABLE agent_sessions DROP COLUMN owner_ref;
    DROP TABLE IF EXISTS team_context_consumptions;
    DROP TABLE IF EXISTS team_continuity_records;
    DROP TABLE IF EXISTS team_contexts;
    DROP INDEX IF EXISTS idx_agent_sessions_member_context;
    ALTER TABLE agent_sessions DROP COLUMN member_id;
    ALTER TABLE agent_sessions DROP COLUMN context_key;
    ALTER TABLE team_project_settings DROP COLUMN work_memory_enabled;
    DELETE FROM schema_migrations WHERE version >= 49;
  `)
  raw.exec('PRAGMA foreign_keys = ON;')
  raw.close()

  return {
    dbPath,
    projectId: project.id,
    memberId: 'member-v48-agent',
    legacySessionId: legacySession.id,
    digestId: digest,
    messageId: receipt.messageId,
    principalId: team.user.id,
    backupPath: `${dbPath}.before-team-contexts-v49.sqlite`
  }
}

describe('数据库迁移 v49 team_contexts_v49（E2 工作上下文）', () => {
  it('v48 旧库升级两次保留消息/摘要/旧会话，备份停在 v48，team_contexts 唯一与约束生效', () => {
    expect(SCHEMA_VERSION).toBe(57)
    const ctx = makeV48Database()
    expect(existsSync(ctx.backupPath)).toBe(false)

    for (let pass = 0; pass < 2; pass += 1) {
      const store = new AdeStore(ctx.dbPath)
      try {
        expect(store.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: SCHEMA_VERSION })
        expect(store.db.prepare('SELECT name FROM schema_migrations WHERE version = 49').get())
          .toEqual({ name: 'team_contexts_v49' })
        expect(store.db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()).toMatchObject({ n: SCHEMA_VERSION })
        expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

        const columns = (store.db.prepare('PRAGMA table_info(team_contexts)').all() as Array<{ name: string }>)
          .map((row) => row.name)
        for (const col of [
          'project_id', 'member_id', 'context_key', 'task_id', 'run_id',
          'ade_session_id', 'last_applied_change_seq', 'plan_version', 'summary_ref', 'updated_at'
        ]) {
          expect(columns).toContain(col)
        }
        const sessionCols = (store.db.prepare('PRAGMA table_info(agent_sessions)').all() as Array<{ name: string }>).map((r) => r.name)
        expect(sessionCols).toEqual(expect.arrayContaining(['member_id', 'context_key']))
        const settingsCols = (store.db.prepare('PRAGMA table_info(team_project_settings)').all() as Array<{ name: string }>).map((r) => r.name)
        expect(settingsCols).toContain('work_memory_enabled')

        const indexes = (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'team_contexts'").all() as Array<{ name: string }>).map((r) => r.name)
        expect(indexes).toEqual(expect.arrayContaining([
          'idx_team_contexts_project_member',
          'idx_team_contexts_task',
          'idx_team_contexts_run',
          'idx_team_contexts_session'
        ]))

        // 旧会话、消息、摘要原样保留；旧会话 member_id/context_key 保持 NULL
        const legacySession = store.db.prepare('SELECT native_session_id, member_id, context_key FROM agent_sessions WHERE id = ?')
          .get(ctx.legacySessionId) as Record<string, unknown>
        expect(legacySession).toEqual({ native_session_id: 'legacy-native-thread-v48', member_id: null, context_key: null })
        expect(store.db.prepare('SELECT body FROM team_messages WHERE id = ?').get(ctx.messageId))
          .toEqual({ body: '保留的团队消息' })
        expect(store.db.prepare('SELECT id FROM team_memory_digests WHERE id = ?').get(ctx.digestId))
          .toEqual({ id: ctx.digestId })

        const now = new Date().toISOString()
        store.db.prepare(`
          INSERT INTO team_contexts (
            id, project_id, member_id, context_key, last_applied_change_seq, plan_version, created_at, updated_at
          ) VALUES ('tc-1', ?, ?, 'ctx-a', 0, 1, ?, ?)
        `).run(ctx.projectId, ctx.memberId, now, now)
        expect(() => {
          store.db.prepare(`
            INSERT INTO team_contexts (
              id, project_id, member_id, context_key, last_applied_change_seq, plan_version, created_at, updated_at
            ) VALUES ('tc-2', ?, ?, 'ctx-a', 0, 1, ?, ?)
          `).run(ctx.projectId, ctx.memberId, now, now)
        }).toThrow(/UNIQUE/)
        store.db.prepare('DELETE FROM team_contexts WHERE id = ?').run('tc-1')

        expect(() => {
          store.db.prepare(`
            INSERT INTO team_continuity_records (
              id, project_id, member_id, context_key, continuity_mode, reason, last_applied_change_seq, created_at
            ) VALUES ('bad-mode', ?, ?, 'ctx-a', 'fake_ok', 'x', 0, ?)
          `).run(ctx.projectId, ctx.memberId, now)
        }).toThrow(/CHECK/)
      } finally {
        store.close()
      }

      expect(existsSync(ctx.backupPath)).toBe(true)
      const backup = new DatabaseSync(ctx.backupPath, { readOnly: true })
      try {
        expect(backup.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 48 })
        expect(backup.prepare("SELECT 1 FROM sqlite_master WHERE name = 'team_contexts'").get()).toBeUndefined()
      } finally {
        backup.close()
      }
    }

    const direct = openDatabase(ctx.dbPath)
    try {
      expect(direct.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: SCHEMA_VERSION })
      expect(direct.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      direct.close()
    }
  })

  it('全新库直接具备 v49 表、唯一每成员每上下文索引与消费回执幂等键', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-v49-fresh-'))
    dirs.push(dir)
    const db = openDatabase(join(dir, 'fresh.sqlite'))
    try {
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name)
      expect(tables).toEqual(expect.arrayContaining(['team_contexts', 'team_continuity_records', 'team_context_consumptions']))
      expect(db.prepare('SELECT name FROM schema_migrations WHERE version = 49').get()).toEqual({ name: 'team_contexts_v49' })
    } finally {
      db.close()
    }
  })
})
