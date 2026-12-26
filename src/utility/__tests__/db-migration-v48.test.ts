import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { RetroReport } from '../../shared/contracts'
import { openDatabase, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { updateProjectMemoryContent } from '../db/okr'
import { approveRetroById } from '../okr/review'
import { writeMemoryFileSync } from '../memory/memory-file'
import { listMemoryIndex, saveTeamDigest } from '../db/team-memory'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

const USER_MEMORY_MD = '# 用户自己的记忆文件\n\n- 自建内容，不允许升级覆盖。\n'

function makeV47Database() {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v48-migration-'))
  dirs.push(dir)
  const projectDir = join(dir, 'project')
  const dbPath = join(dir, 'store.sqlite')
  const store = new AdeStore(dbPath)
  const project = store.createProject({ name: 'v47 记忆迁移项目', category: 'SaaS', projectDir })
  const userMemberId = store.db.prepare("SELECT id FROM team_members WHERE project_id = ? AND kind = 'user'")
    .get(project.id) as { id: string }

  const objective = store.createObjective({
    projectId: project.id,
    title: 'Q4 周期',
    cycleStart: '2026-10-01',
    cycleEnd: '2026-12-31',
    source: 'ceo'
  })
  const pending = store.createRetrospective({
    objectiveId: objective.id,
    projectId: project.id,
    report: { lessons: ['首屏先给证据'] } as unknown as RetroReport
  })
  approveRetroById(store, pending.id, '批准写入')
  const approvedMemory = store.listProjectMemory(project.id)[0]!
  const edited = updateProjectMemoryContent(store, approvedMemory.id, '人工改过内容，旧哈希应失效')
  const ceoMemory = store.createProjectMemory({ projectId: project.id, content: 'CEO 明确偏好', source: 'ceo' })

  const memoryPath = join(projectDir, 'MEMORY.md')
  writeFileSync(memoryPath, USER_MEMORY_MD, 'utf-8')
  store.close()

  const raw = new DatabaseSync(dbPath)
  raw.exec('PRAGMA foreign_keys = OFF;')
  raw.exec('DROP TABLE IF EXISTS team_memory_digests;')
  raw.exec('DROP TABLE IF EXISTS team_contexts; DROP TABLE IF EXISTS team_continuity_records; DROP TABLE IF EXISTS team_context_consumptions;')
  raw.exec('DELETE FROM schema_migrations WHERE version >= 48;')
  raw.exec('PRAGMA foreign_keys = ON;')
  raw.close()

  return {
    dbPath,
    projectDir,
    projectId: project.id,
    principalId: String(userMemberId.id),
    memoryIds: [edited.id, ceoMemory.id],
    backupPath: `${dbPath}.before-team-memory-index-v48.sqlite`
  }
}

function snapshotLegacyTables(db: DatabaseSync) {
  return {
    memory: db.prepare('SELECT * FROM project_memory ORDER BY id').all(),
    retros: db.prepare('SELECT * FROM retrospectives ORDER BY id').all()
  }
}

describe('数据库迁移 v48 team_memory_index_v48（E7-01 / T25）', () => {
  it('v47 升级两次保留批准/编辑复盘与哈希、不覆盖自建 MEMORY.md、零模型副作用', () => {
    expect(SCHEMA_VERSION).toBe(60)
    const ctx = makeV47Database()
    const beforeDb = new DatabaseSync(ctx.dbPath)
    const beforeLegacy = snapshotLegacyTables(beforeDb)
    const beforeRuns = Number((beforeDb.prepare('SELECT COUNT(*) AS n FROM agent_runs').get() as { n: number }).n)
    beforeDb.close()
    expect(existsSync(ctx.backupPath)).toBe(false)

    for (let pass = 0; pass < 2; pass += 1) {
      const store = new AdeStore(ctx.dbPath)
      try {
        expect(store.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: SCHEMA_VERSION })
        expect(store.db.prepare('SELECT name FROM schema_migrations WHERE version = 48').get())
          .toEqual({ name: 'team_memory_index_v48' })
        expect(store.db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()).toMatchObject({ n: SCHEMA_VERSION })
        expect(snapshotLegacyTables(store.db)).toEqual(beforeLegacy)
        expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        expect(Number((store.db.prepare('SELECT COUNT(*) AS n FROM agent_runs').get() as { n: number }).n))
          .toBe(beforeRuns)
        expect(readFileSync(join(ctx.projectDir, 'MEMORY.md'), 'utf-8')).toBe(USER_MEMORY_MD)

        if (pass === 0) {
          const columns = (store.db.prepare('PRAGMA table_info(team_memory_digests)').all() as Array<{ name: string }>)
            .map((row) => row.name)
          expect(columns).toEqual(expect.arrayContaining([
            'id', 'project_id', 'kind', 'subject_member_id', 'context_key', 'audience_ref',
            'topic', 'logical_key', 'source_refs_json', 'source_tokens_json', 'input_hash',
            'policy_version', 'revision', 'origin', 'state', 'payload_json', 'authorization_version'
          ]))
          const indexes = (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'team_memory_digests'").all() as Array<{ name: string }>)
            .map((row) => row.name)
          expect(indexes).toEqual(expect.arrayContaining([
            'idx_team_memory_digests_single_current',
            'idx_team_memory_digests_project_state',
            'idx_team_memory_digests_context'
          ]))

          // 索引读写也不触碰旧记忆哈希、复盘审批或自建 MEMORY.md
          const saved = saveTeamDigest(store, {
            projectId: ctx.projectId,
            kind: 'memory_candidate',
            contextKey: 'memory',
            audienceRef: 'project',
            topic: 'approved-retro',
            sourceRefs: [{ kind: 'memory', id: ctx.memoryIds[1]!, version: 1 }],
            payload: { facts: [{ text: 'CEO 明确偏好', refs: [0] }], suggestions: [], openQuestions: [], nextActions: [] },
            origin: 'host',
            policyVersion: 'p1',
            authorizationVersion: 'auth-1'
          })
          expect(saved.replayed).toBe(false)
          expect(listMemoryIndex(store, {
            projectId: ctx.projectId,
            viewer: { principalId: ctx.principalId, authorizationVersion: 'auth-1' }
          }).items).toHaveLength(1)
          expect(snapshotLegacyTables(store.db)).toEqual(beforeLegacy)

          // 旧记忆文件保护逻辑仍然拒绝覆盖用户自建 MEMORY.md
          const fileWrite = writeMemoryFileSync(store, ctx.projectId)
          expect(fileWrite.changed).toBe(false)
          expect(fileWrite.error).toBeTruthy()
          expect(readFileSync(join(ctx.projectDir, 'MEMORY.md'), 'utf-8')).toBe(USER_MEMORY_MD)
        }
      } finally {
        store.close()
      }

      // 升级前备份存在且始终是 v47 快照（第二次打开不覆盖首份备份）
      expect(existsSync(ctx.backupPath)).toBe(true)
      const backup = new DatabaseSync(ctx.backupPath, { readOnly: true })
      try {
        expect(backup.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 47 })
        expect(backup.prepare("SELECT 1 FROM sqlite_master WHERE name = 'team_memory_digests'").get()).toBeUndefined()
        expect(snapshotLegacyTables(backup)).toEqual(beforeLegacy)
      } finally {
        backup.close()
      }
      expect(readFileSync(join(ctx.projectDir, 'MEMORY.md'), 'utf-8')).toBe(USER_MEMORY_MD)
    }

    const direct = openDatabase(ctx.dbPath)
    try {
      expect(direct.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: SCHEMA_VERSION })
      expect(snapshotLegacyTables(direct)).toEqual(beforeLegacy)
      expect(readFileSync(join(ctx.projectDir, 'MEMORY.md'), 'utf-8')).toBe(USER_MEMORY_MD)
    } finally {
      direct.close()
    }
  })

  it('部分唯一索引保证同一逻辑键唯一 current，CHECK 拒绝非法状态与来源枚举', () => {
    const ctx = makeV47Database()
    const store = new AdeStore(ctx.dbPath)
    try {
      store.db.exec('BEGIN')
      try {
        store.db.prepare(`
          INSERT INTO team_memory_digests (
            id, project_id, kind, subject_member_id, context_key, audience_ref, topic, logical_key,
            source_refs_json, source_tokens_json, input_hash, policy_version, origin, state,
            payload_json, revision, authorization_version, created_at, updated_at
          ) VALUES ('u1', ?, 'chat', '__project__', 'c1', 'project', 't1', 'lk-u', '["m"]', '["h"]', 'ih', 'p', 'host', 'current', '{}', 1, 'a', '2026-01-01', '2026-01-01')
        `).run(ctx.projectId)
        expect(() => {
          store.db.prepare(`
            INSERT INTO team_memory_digests (
              id, project_id, kind, subject_member_id, context_key, audience_ref, topic, logical_key,
              source_refs_json, source_tokens_json, input_hash, policy_version, origin, state,
              payload_json, revision, authorization_version, created_at, updated_at
            ) VALUES ('u2', ?, 'chat', '__project__', 'c1', 'project', 't1', 'lk-u', '["m"]', '["h"]', 'ih2', 'p', 'host', 'current', '{}', 2, 'a', '2026-01-01', '2026-01-01')
          `).run(ctx.projectId)
        }).toThrow(/UNIQUE/)
        // proposed 可与 current 共存，但两个 proposed 的 revision 不能重复
        store.db.prepare(`
          INSERT INTO team_memory_digests (
            id, project_id, kind, subject_member_id, context_key, audience_ref, topic, logical_key,
            source_refs_json, source_tokens_json, input_hash, policy_version, origin, state,
            payload_json, revision, authorization_version, created_at, updated_at
          ) VALUES ('u3', ?, 'chat', '__project__', 'c1', 'project', 't1', 'lk-u', '["m"]', '["h"]', 'ih3', 'p', 'host', 'proposed', '{}', 3, 'a', '2026-01-01', '2026-01-01')
        `).run(ctx.projectId)
        expect(() => {
          store.db.prepare(`
            INSERT INTO team_memory_digests (
              id, project_id, kind, subject_member_id, context_key, audience_ref, topic, logical_key,
              source_refs_json, source_tokens_json, input_hash, policy_version, origin, state,
              payload_json, revision, authorization_version, created_at, updated_at
            ) VALUES ('u4', ?, 'chat', '__project__', 'c1', 'project', 't1', 'lk-u', '["m"]', '["h"]', 'ih4', 'p', 'host', 'deleted', '{}', 4, 'a', '2026-01-01', '2026-01-01')
          `).run(ctx.projectId)
        }).toThrow(/CHECK/)
        expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      } finally {
        store.db.exec('ROLLBACK')
      }
    } finally {
      store.close()
    }
  })
})
