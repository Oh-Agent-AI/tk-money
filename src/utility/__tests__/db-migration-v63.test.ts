import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

describe('数据库迁移 v63 project_execution_unification_v63（PEU V0.2）', () => {
  it('从 schema 62 升级两次：备份停在 v62、重建 manager_request_obligations 保留原数据并支持后续义务、新索引生效', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-v63-mig-'))
    dirs.push(dir)
    const dbPath = join(dir, 'store.sqlite')

    const seed = new AdeStore(dbPath)
    const projectId = seed.createProject({ name: 'v63 升级项目', category: '解压玩具' }).id
    const task = seed.createTask({
      projectId,
      taskType: 'content',
      agentRole: 'creative',
      title: '升级前已有任务'
    })
    const now = new Date().toISOString()
    seed.db
      .prepare(
        `INSERT INTO manager_request_obligations (
           id, project_id, source_message_id, source_event_id, designated_member_id,
           state, obligation_kind, parent_obligation_id,
           replied_at, satisfied_at, closed_at, resolution_note, created_at, updated_at
         ) VALUES ('mro-seed-1', ?, 'tmsg-s9-1', NULL, NULL, 'satisfied', 'request', NULL, ?, ?, NULL, NULL, ?, ?)`
      )
      .run(projectId, now, now, now, now)
    seed.db
      .prepare(
        `INSERT INTO manager_obligation_links (id, project_id, obligation_id, link_kind, link_ref, created_at)
         VALUES ('mol-seed-1', ?, 'mro-seed-1', 'delegation_message', 'tmsg-del-1', ?)`
      )
      .run(projectId, now)
    seed.close()

    // 模拟真实 v62 旧库：还原表级 UNIQUE (project_id, source_message_id) 并删除 v63 对象与迁移记录
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TABLE IF EXISTS task_execution_authorizations;
      DROP INDEX IF EXISTS idx_tasks_unique_active_lightweight_source;
      DROP INDEX IF EXISTS idx_tasks_project_origin;
      DROP INDEX IF EXISTS idx_tasks_project_obligation;
      DROP INDEX IF EXISTS idx_assets_unique_task_draft_version;
      DROP INDEX IF EXISTS idx_assets_unique_message_draft_dedup;
      CREATE TABLE manager_request_obligations_old (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        source_message_id TEXT NOT NULL,
        source_event_id TEXT,
        designated_member_id TEXT,
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN
          ('open','answered','in_progress','needs_followup','waiting_ceo','satisfied','closed')),
        replied_at TEXT,
        satisfied_at TEXT,
        closed_at TEXT,
        resolution_note TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (project_id, source_message_id)
      );
      INSERT INTO manager_request_obligations_old
        SELECT id, project_id, source_message_id, source_event_id, designated_member_id,
               state, replied_at, satisfied_at, closed_at, resolution_note, created_at, updated_at
          FROM manager_request_obligations;
      DROP TABLE manager_request_obligations;
      ALTER TABLE manager_request_obligations_old RENAME TO manager_request_obligations;
      ALTER TABLE tasks DROP COLUMN origin_kind;
      ALTER TABLE tasks DROP COLUMN source_message_id;
      ALTER TABLE tasks DROP COLUMN obligation_id;
      DELETE FROM schema_migrations WHERE version >= 63;
      PRAGMA foreign_keys = ON;
    `)
    expect(raw.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 62 })
    raw.close()

    expect(SCHEMA_VERSION).toBe(64)
    const backupPath = `${dbPath}.before-project-execution-unification-v63.sqlite`

    for (let pass = 0; pass < 2; pass += 1) {
      const store = new AdeStore(dbPath)
      try {
        expect(store.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 64 })
        expect(store.db.prepare('SELECT version, name FROM schema_migrations WHERE version = 63').get()).toEqual({
          version: 63,
          name: 'project_execution_unification_v63'
        })

        // 外键完整性
        expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

        // 旧数据完整保留且默认值合理
        const legacyTask = store.getTask(task.id)!
        expect(legacyTask.originKind).toBe('manual')
        expect(legacyTask.sourceMessageId).toBeNull()
        expect(legacyTask.obligationId).toBeNull()

        const legacyObl = store.db
          .prepare('SELECT state, obligation_kind, parent_obligation_id FROM manager_request_obligations WHERE id = ?')
          .get('mro-seed-1') as { state: string; obligation_kind: string; parent_obligation_id: string | null }
        expect(legacyObl).toEqual({
          state: 'satisfied',
          obligation_kind: 'request',
          parent_obligation_id: null
        })
        expect(
          store.db.prepare('SELECT link_ref FROM manager_obligation_links WHERE id = ?').get('mol-seed-1')
        ).toEqual({ link_ref: 'tmsg-del-1' })

        if (pass === 0) {
          // 同一 source_message_id 再插一条 request 应冲突
          expect(() =>
            store.db
              .prepare(
                `INSERT INTO manager_request_obligations (
                   id, project_id, source_message_id, state, obligation_kind, created_at, updated_at
                 ) VALUES ('mro-dup-req', ?, 'tmsg-s9-1', 'open', 'request', ?, ?)`
              )
              .run(projectId, now, now)
          ).toThrow()

          // 同一 source_message_id 追加 delivery_followup 必须成功
          store.db
            .prepare(
              `INSERT INTO manager_request_obligations (
                 id, project_id, source_message_id, state, obligation_kind, parent_obligation_id, created_at, updated_at
               ) VALUES ('mro-followup-1', ?, 'tmsg-s9-1', 'in_progress', 'delivery_followup', 'mro-seed-1', ?, ?)`
            )
            .run(projectId, now, now)

          // 活跃轻量任务防重索引生效，且 cancelled 后允许新建
          store.db
            .prepare(
              `INSERT INTO tasks (
                 id, project_id, title, agent_role, status, origin_kind, source_message_id, created_at, updated_at
               ) VALUES ('t-lw-1', ?, '轻量1', 'creative', 'todo', 'lightweight_delegation', 'tmsg-lw', ?, ?)`
            )
            .run(projectId, now, now)
          expect(() =>
            store.db
              .prepare(
                `INSERT INTO tasks (
                   id, project_id, title, agent_role, status, origin_kind, source_message_id, created_at, updated_at
                 ) VALUES ('t-lw-2', ?, '轻量2', 'creative', 'todo', 'chat_promotion', 'tmsg-lw', ?, ?)`
              )
              .run(projectId, now, now)
          ).toThrow()
          store.db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = 't-lw-1'").run()
          store.db
            .prepare(
              `INSERT INTO tasks (
                 id, project_id, title, agent_role, status, origin_kind, source_message_id, created_at, updated_at
               ) VALUES ('t-lw-2', ?, '轻量2', 'creative', 'todo', 'chat_promotion', 'tmsg-lw', ?, ?)`
            )
            .run(projectId, now, now)

          // 草稿资产版本唯一与去重索引生效；非草稿伴生产物共享 version_no 不受影响
          const draftMeta = JSON.stringify({ source: 'team_message_draft', sourceMessageId: 'tmsg-d1' })
          store.db
            .prepare(
              `INSERT INTO assets (id, project_id, task_id, version_no, kind, file_path, sha256, metadata_json, created_at)
               VALUES ('ast-d1', ?, 't-lw-2', 1, 'document', '/tmp/ast-d1.md', 'sha-1', ?, ?)`
            )
            .run(projectId, draftMeta, now)
          expect(() =>
            store.db
              .prepare(
                `INSERT INTO assets (id, project_id, task_id, version_no, kind, file_path, sha256, metadata_json, created_at)
                 VALUES ('ast-d2', ?, 't-lw-2', 1, 'document', '/tmp/ast-d2.md', 'sha-2', ?, ?)`
              )
              .run(projectId, draftMeta, now)
          ).toThrow()
          // 伴生非草稿资产允许同 version_no=1
          store.db
            .prepare(
              `INSERT INTO assets (id, project_id, task_id, version_no, kind, file_path, sha256, metadata_json, created_at)
               VALUES ('ast-vid-1', ?, 't-lw-2', 1, 'generated_video', '/tmp/v1.mp4', 'sha-v1', '{}', ?)`
            )
            .run(projectId, now)
          store.db
            .prepare(
              `INSERT INTO assets (id, project_id, task_id, version_no, kind, file_path, sha256, metadata_json, created_at)
               VALUES ('ast-jy-1', ?, 't-lw-2', 1, 'jianying_draft', '/tmp/jy1', 'sha-j1', '{}', ?)`
            )
            .run(projectId, now)
        }
      } finally {
        store.close()
      }

      if (pass === 0) {
        expect(existsSync(backupPath)).toBe(true)
        const backup = new DatabaseSync(backupPath, { readOnly: true })
        try {
          expect(backup.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 62 })
        } finally {
          backup.close()
        }
      }
    }
  })
})
