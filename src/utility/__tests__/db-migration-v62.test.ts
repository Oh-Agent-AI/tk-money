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

describe('数据库迁移 v62 agent_interaction_receipts（sidecar durable 事件技术回执）', () => {
  it('从 schema 61 升级两次：备份停在 v61、新表与双唯一约束就位、源表数据不变、重复打开幂等', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-v62-mig-'))
    dirs.push(dir)
    const dbPath = join(dir, 'store.sqlite')
    const seed = new AdeStore(dbPath)
    const projectId = seed.createProject({ name: 'v62 升级项目', category: '解压玩具' }).id
    const task = seed.createTask({ projectId, taskType: 'general', agentRole: 'research', title: '升级前的任务' })
    seed.close()

    // 模拟 v61 旧库：去掉 v62 新表与 v62 迁移记录
    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      DROP TABLE IF EXISTS agent_interaction_receipts;
      DELETE FROM schema_migrations WHERE version >= 62;
    `)
    expect(raw.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 61 })
    raw.close()

    expect(SCHEMA_VERSION).toBe(63)
    const backupPath = `${dbPath}.before-agent-interaction-receipts-v62.sqlite`

    for (let pass = 0; pass < 2; pass += 1) {
      const store = new AdeStore(dbPath)
      try {
        expect(store.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 63 })
        expect(store.db.prepare('SELECT version, name FROM schema_migrations WHERE version = 62').get()).toEqual({
          version: 62,
          name: 'agent_interaction_receipts_v62'
        })

        const columns = (store.db.prepare('PRAGMA table_info(agent_interaction_receipts)').all() as Array<{ name: string }>).map((c) => c.name)
        for (const col of ['host_seq', 'session_id', 'generation', 'event_id', 'seq', 'attempt_id', 'runtime_id', 'kind', 'event_digest', 'recorded_at']) {
          expect(columns).toContain(col)
        }

        // 源表行数与内容保持不变
        expect(store.db.prepare('SELECT name FROM projects WHERE id = ?').get(projectId)).toEqual({ name: 'v62 升级项目' })
        expect(store.db.prepare('SELECT title FROM tasks WHERE id = ?').get(task.id)).toEqual({ title: '升级前的任务' })

        // 新表可写；UNIQUE(session_id, generation, event_id) 与 UNIQUE(session_id, generation, seq) 双约束生效
        store.db
          .prepare(
            `INSERT INTO agent_interaction_receipts (session_id, generation, event_id, seq, runtime_id, kind, event_digest)
             VALUES ('s1', 'g1', 'ev-1', 1, 'cli_codex', 'turn.completed', 'digest-a')`
          )
          .run()
        expect(() =>
          store.db
            .prepare(
              `INSERT INTO agent_interaction_receipts (session_id, generation, event_id, seq, runtime_id, kind, event_digest)
               VALUES ('s1', 'g1', 'ev-1', 2, 'cli_codex', 'turn.completed', 'digest-b')`
            )
            .run()
        ).toThrow()
        expect(() =>
          store.db
            .prepare(
              `INSERT INTO agent_interaction_receipts (session_id, generation, event_id, seq, runtime_id, kind, event_digest)
               VALUES ('s1', 'g1', 'ev-2', 1, 'cli_codex', 'turn.completed', 'digest-c')`
            )
            .run()
        ).toThrow()
        // 不同 generation / 不同 session 的同 seq 互不冲突
        store.db
          .prepare(
            `INSERT INTO agent_interaction_receipts (session_id, generation, event_id, seq, runtime_id, kind, event_digest)
             VALUES ('s1', 'g2', 'ev-1', 1, 'cli_codex', 'turn.completed', 'digest-a')`
          )
          .run()
      } finally {
        store.close()
      }

      if (pass === 0) {
        expect(existsSync(backupPath)).toBe(true)
        const backup = new DatabaseSync(backupPath, { readOnly: true })
        try {
          expect(backup.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 61 })
          expect(backup.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_interaction_receipts'").get()).toBeUndefined()
        } finally {
          backup.close()
        }
        // 清掉探针行后从同一 v62 库再次打开，验证重开幂等且记录保留
        const reset = new DatabaseSync(dbPath)
        reset.exec("DELETE FROM agent_interaction_receipts")
        reset.close()
      }
    }

    const verify = new AdeStore(dbPath)
    try {
      expect(verify.db.prepare('SELECT COUNT(*) AS n FROM agent_interaction_receipts').get()).toEqual({ n: 2 })
      expect(verify.db.prepare('SELECT event_digest FROM agent_interaction_receipts WHERE event_id = ?').get('ev-1')).toEqual({ event_digest: 'digest-a' })
    } finally {
      verify.close()
    }
  })
})
