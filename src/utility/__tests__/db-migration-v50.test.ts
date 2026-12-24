import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, sendTeamMessage } from '../db/team-collaboration'
import { ensureTeamContext, getTeamContext } from '../db/team-contexts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

function makeV49Database() {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v50-migration-'))
  dirs.push(dir)
  const dbPath = join(dir, 'store.sqlite')
  const projectDir = join(dir, 'project')
  const store = new AdeStore(dbPath)
  const project = store.createProject({ name: 'v49 升级项目', category: 'SaaS', projectDir })
  const team = ensureDefaultTeam(store, project.id)
  const now = new Date().toISOString()
  const agentId = 'member-v49-agent'
  store.db.prepare(`
    INSERT INTO team_members (id, project_id, kind, display_name, role, status, created_at, updated_at)
    VALUES (?, ?, 'agent', '开发甲', 'research', 'active', ?, ?)
  `).run(agentId, project.id, now, now)

  const receipt = sendTeamMessage(store, {
    send: { projectId: project.id, clientRequestId: 'keep-msg-v49', operationKind: 'message', text: 'v49 已落库群消息' }
  })
  ensureTeamContext(store, {
    projectId: project.id,
    memberId: agentId,
    contextKey: 'task-ctx',
    taskId: null,
    lastAppliedChangeSeq: 1
  })
  store.close()

  const raw = new DatabaseSync(dbPath)
  raw.exec('PRAGMA foreign_keys = OFF;')
  raw.exec(`
    DROP TABLE IF EXISTS chat_send_requests;
    DROP TABLE IF EXISTS team_deliveries;
    ALTER TABLE team_messages DROP COLUMN manager_pending_reason;
    ALTER TABLE team_messages DROP COLUMN request_reply;
    DELETE FROM schema_migrations WHERE version >= 50;
  `)
  raw.exec('PRAGMA foreign_keys = ON;')
  expect((raw.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v).toBe(49)
  raw.close()

  return { dbPath, projectId: project.id, agentId, messageId: receipt.messageId, contextCountBefore: 1 }
}

describe('数据库迁移 v50 team_deliveries_v50（E4 定向投递）', () => {
  it('v49 旧库升级两次保留消息与 team_contexts 不重建，备份停在 v49，投递唯一与约束生效', () => {
    expect(SCHEMA_VERSION).toBe(57)
    const ctx = makeV49Database()
    const backupPath = `${ctx.dbPath}.before-team-deliveries-v50.sqlite`
    expect(existsSync(backupPath)).toBe(false)

    for (let pass = 0; pass < 2; pass += 1) {
      const store = new AdeStore(ctx.dbPath)
      try {
        expect(store.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: SCHEMA_VERSION })
        expect(store.db.prepare('SELECT name FROM schema_migrations WHERE version = 50').get())
          .toEqual({ name: 'team_deliveries_v50' })
        expect(store.db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()).toMatchObject({ n: SCHEMA_VERSION })
        expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])

        const tableRows = store.db.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('team_deliveries', 'team_contexts')"
        ).all() as Array<{ name: string }>
        expect(tableRows.map((r) => r.name).sort()).toEqual(['team_contexts', 'team_deliveries'])
        expect(store.db.prepare('SELECT COUNT(*) AS n FROM team_contexts').get()).toMatchObject({ n: ctx.contextCountBefore })
        expect(getTeamContext(store, ctx.projectId, ctx.agentId, 'task-ctx')?.lastAppliedChangeSeq).toBe(1)

        const msg = store.db.prepare('SELECT body, request_reply, manager_pending_reason FROM team_messages WHERE id = ?').get(ctx.messageId)
        expect(msg).toMatchObject({ body: 'v49 已落库群消息', request_reply: 0, manager_pending_reason: null })
      } finally {
        store.close()
      }
    }

    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath, { readOnly: true })
    expect(backup.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 49 })
    expect(backup.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'team_deliveries'").get()).toBeUndefined()
    backup.close()

    const store = new AdeStore(ctx.dbPath)
    try {
      const now = new Date().toISOString()
      const baseInsert = (id: string, messageId: string, contextKey: string, intent: string | null, state = 'queued') => {
        store.db.prepare(`
          INSERT INTO team_deliveries (
            id, project_id, message_id, recipient_member_id, context_key, state,
            dispatch_intent, root_message_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, ctx.projectId, messageId, ctx.agentId, contextKey, state, intent, messageId, now, now)
      }
      baseInsert('tdel-1', ctx.messageId, 'default', 'intent-1')
      // 同消息 + 同收件人 + 同 contextKey 唯一；不同 contextKey 可独立一行
      expect(() => baseInsert('tdel-dup', ctx.messageId, 'default', 'intent-2')).toThrow(/UNIQUE/)
      baseInsert('tdel-ctx2', ctx.messageId, 'other-context', 'intent-1-same-value-check')
      expect(() => baseInsert('tdel-intent-dup', ctx.messageId, 'third-context', 'intent-1')).toThrow(/UNIQUE/)
      expect(() => baseInsert('tdel-bad-state', ctx.messageId, 'bad-state', null, 'flying')).toThrow(/CHECK/)
      expect(() => baseInsert('tdel-null-intent-1', ctx.messageId, 'ctx-a', null)).not.toThrow()
      expect(() => baseInsert('tdel-null-intent-2', ctx.messageId, 'ctx-b', null)).not.toThrow()
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM team_contexts').get()).toMatchObject({ n: ctx.contextCountBefore })
    } finally {
      store.close()
    }
  })
})
