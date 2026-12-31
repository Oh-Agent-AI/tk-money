import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, sendTeamMessage } from '../db/team-collaboration'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

const NEW_TURN_COLUMNS = [
  'source_message_id',
  'expected_result',
  'reply_to_conversation',
  'obligation_id',
  'delegation_message_id'
] as const

describe('数据库迁移 v61 管家自主运营（请求义务表与成员回合新列）', () => {
  it('从 schema 60 升级两次：两表与五列存在、旧行保持 null / 0、源表数据不变、末行是 v61', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-v61-mig-'))
    dirs.push(dir)
    const dbPath = join(dir, 'store.sqlite')
    const seed = new AdeStore(dbPath)
    const projectId = seed.createProject({ name: 'v61 升级项目', category: '玩具' }).id
    ensureDefaultTeam(seed, projectId)
    const sent = sendTeamMessage(seed, {
      send: { projectId, clientRequestId: 'v61-keep', operationKind: 'message', text: '升级前的群消息', mode: 'discuss' }
    })
    const now = new Date().toISOString()
    // 一条迁移前已存在的成员工作回合：升级后新列必须保持 NULL / 0，其它字段与数据不变
    seed.db
      .prepare(
        `INSERT INTO member_work_turns (
           id, project_id, member_id, kind, task_id, manager_action_id, title, instruction_text,
           prompt_digest, status, result_summary, artifact_refs_json, blocker_text, confirmation_status,
           session_id, run_id, created_at, updated_at, finished_at
         ) VALUES ('mwt-v60-closed', ?, 'member-x', 'task', NULL, 'act-v61-seed', '升级前的回合', '指令',
           'digest', 'succeeded', '旧回合的结果', '[]', NULL, 'manager_confirmed', NULL, NULL, ?, ?, ?)`
      )
      .run(projectId, now, now, now)
    const task = seed.createTask({
      projectId,
      taskType: 'general',
      agentRole: 'research',
      title: '升级前的任务'
    })
    seed.close()

    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      DROP TABLE IF EXISTS manager_obligation_links;
      DROP TABLE IF EXISTS manager_request_obligations;
      ALTER TABLE member_work_turns DROP COLUMN source_message_id;
      ALTER TABLE member_work_turns DROP COLUMN expected_result;
      ALTER TABLE member_work_turns DROP COLUMN reply_to_conversation;
      ALTER TABLE member_work_turns DROP COLUMN obligation_id;
      ALTER TABLE member_work_turns DROP COLUMN delegation_message_id;
      DELETE FROM schema_migrations WHERE version >= 61;
    `)
    const beforeTeamMessage = raw
      .prepare('SELECT id, seq, body, mention_ids_json, updated_at FROM team_messages WHERE id = ?')
      .get(sent.messageId)
    const beforeTask = raw.prepare('SELECT id, title, status, updated_at FROM tasks WHERE id = ?').get(task.id)
    const sourceTables = ['projects', 'team_members', 'team_messages', 'tasks', 'member_work_turns'] as const
    const sourceCounts = Object.fromEntries(
      sourceTables.map((table) => [
        table,
        Number((raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n?: number }).n ?? 0)
      ])
    ) as Record<(typeof sourceTables)[number], number>
    raw.close()

    expect(SCHEMA_VERSION).toBe(69)
    const backupPath = `${dbPath}.before-manager-obligations-v61.sqlite`

    for (let pass = 0; pass < 2; pass += 1) {
      const store = new AdeStore(dbPath)
      try {
        expect(store.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 69 })
        expect(store.db.prepare('SELECT version, name FROM schema_migrations WHERE version = 61').get()).toEqual({
          version: 61,
          name: 'manager_autonomous_operations_v61'
        })

        const tables = (
          store.db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as Array<{ name: string }>
        ).map((row) => row.name)
        expect(tables).toContain('manager_request_obligations')
        expect(tables).toContain('manager_obligation_links')

        const columns = (store.db.prepare('PRAGMA table_info(member_work_turns)').all() as Array<{ name: string }>).map(
          (column) => column.name
        )
        for (const column of NEW_TURN_COLUMNS) expect(columns).toContain(column)

        // 旧回合：新列保持 null / 0，其它字段不变
        expect(
          store.db
            .prepare(
              `SELECT id, status, result_summary, source_message_id, expected_result,
                      reply_to_conversation, obligation_id, delegation_message_id
                 FROM member_work_turns WHERE id = ?`
            )
            .get('mwt-v60-closed')
        ).toEqual({
          id: 'mwt-v60-closed',
          status: 'succeeded',
          result_summary: '旧回合的结果',
          source_message_id: null,
          expected_result: null,
          reply_to_conversation: 0,
          obligation_id: null,
          delegation_message_id: null
        })

        // 源表数据保持不变：行数与原行内容都不变
        for (const table of sourceTables) {
          expect(
            Number((store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n?: number }).n ?? 0),
            table
          ).toBe(sourceCounts[table])
        }
        expect(
          store.db.prepare('SELECT id, seq, body, mention_ids_json, updated_at FROM team_messages WHERE id = ?').get(sent.messageId)
        ).toEqual(beforeTeamMessage)
        expect(store.db.prepare('SELECT id, title, status, updated_at FROM tasks WHERE id = ?').get(task.id)).toEqual(
          beforeTask
        )

        // 新表可写（升级后基础读写不报错）
        store.db
          .prepare(
            `INSERT INTO manager_request_obligations (
               id, project_id, source_message_id, state, created_at, updated_at
             ) VALUES ('mro-v61-probe', ?, 'tmsg-v61-probe', 'open', ?, ?)`
          )
          .run(projectId, now, now)
        store.db
          .prepare(
            `INSERT INTO manager_obligation_links (
               id, project_id, obligation_id, link_kind, link_ref, created_at
             ) VALUES ('mol-v61-probe', ?, 'mro-v61-probe', 'task', 'task-v61-probe', ?)`
          )
          .run(projectId, now)
        if (pass === 0) expect(existsSync(backupPath)).toBe(true)
      } finally {
        store.close()
      }
      if (pass === 0) {
        // 第二遍验证重复打开迁移幂等：清掉探针行后从同一 v61 库再打开
        const reset = new DatabaseSync(dbPath)
        reset.exec(`
          DELETE FROM manager_obligation_links WHERE id = 'mol-v61-probe';
          DELETE FROM manager_request_obligations WHERE id = 'mro-v61-probe';
        `)
        reset.close()
      }
    }
  })
})
