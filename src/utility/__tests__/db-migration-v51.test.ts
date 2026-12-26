import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { insertChatSendRequest, getChatSendRequest } from '../db/chat-send-requests'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

function makeV50Database() {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v51-migration-'))
  dirs.push(dir)
  const dbPath = join(dir, 'store.sqlite')
  const store = new AdeStore(dbPath)
  const project = store.createProject({ name: 'v50 升级项目', category: 'SaaS', projectDir: join(dir, 'project') })
  const botUser = store.createBotMessage({ projectId: project.id, role: 'user', kind: 'text', text: 'v50 原有管家消息' })
  store.close()

  const raw = new DatabaseSync(dbPath)
  raw.exec('PRAGMA foreign_keys = OFF;')
  raw.exec(`
    DROP TABLE IF EXISTS chat_send_requests;
    DELETE FROM schema_migrations WHERE version >= 51;
  `)
  raw.exec('PRAGMA foreign_keys = ON;')
  expect((raw.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v).toBe(50)
  raw.close()

  return { dbPath, projectId: project.id, botMessageId: botUser.id }
}

describe('数据库迁移 v51 chat_send_requests_v51（发送幂等通用账本）', () => {
  it('v50 旧库升级两次保留旧数据、备份停在 v50，账本唯一与 CHECK/FK 约束生效，不改动成员表', () => {
    expect(SCHEMA_VERSION).toBe(60)
    const ctx = makeV50Database()
    const backupPath = `${ctx.dbPath}.before-chat-send-requests-v51.sqlite`
    expect(existsSync(backupPath)).toBe(false)

    for (let pass = 0; pass < 2; pass += 1) {
      const store = new AdeStore(ctx.dbPath)
      try {
        expect(store.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 60 })
        expect(store.db.prepare('SELECT name FROM schema_migrations WHERE version = 51').get())
          .toEqual({ name: 'chat_send_requests_v51' })
        expect(store.db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()).toMatchObject({ n: SCHEMA_VERSION })
        expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        expect(store.getBotMessage(ctx.botMessageId)?.text).toBe('v50 原有管家消息')

        const columns = (store.db.prepare('PRAGMA table_info(chat_send_requests)').all() as Array<{ name: string }>).map((c) => c.name)
        for (const col of [
          'id', 'channel', 'scope', 'project_id', 'client_request_id', 'payload_hash',
          'state', 'dispatched_at', 'turn_id', 'user_ref_id', 'result_json', 'error',
          'created_at', 'updated_at', 'completed_at'
        ]) {
          expect(columns).toContain(col)
        }
        const teamMemberCols = (store.db.prepare('PRAGMA table_info(team_members)').all() as Array<{ name: string }>).map((c) => c.name)
        expect(teamMemberCols).toEqual(expect.not.arrayContaining(['runtime_id', 'instructions', 'endpoint_id']))
      } finally {
        store.close()
      }
    }

    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath, { readOnly: true })
    expect(backup.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 50 })
    expect(backup.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'chat_send_requests'").get()).toBeUndefined()
    backup.close()

    const store = new AdeStore(ctx.dbPath)
    try {
      const key = { channel: 'bot', scope: ctx.projectId, projectId: ctx.projectId, clientRequestId: 'req-v51-1' }
      const inserted = insertChatSendRequest(store.db, { ...key, payloadHash: 'hash-a' })
      expect(getChatSendRequest(store.db, key)?.id).toBe(inserted.id)
      expect(() => insertChatSendRequest(store.db, { ...key, payloadHash: 'hash-b' })).toThrow(/UNIQUE/)
      expect(() => insertChatSendRequest(store.db, { ...key, payloadHash: 'hash-a', channel: 'agent_session' })).not.toThrow()
      expect(() => insertChatSendRequest(store.db, { ...key, payloadHash: 'hash-a', scope: `${ctx.projectId}:other` })).not.toThrow()
      expect(() => store.db.prepare(
        `INSERT INTO chat_send_requests (id, channel, scope, project_id, client_request_id, payload_hash, state, created_at, updated_at)
         VALUES ('csr-bad', 'bot', 's', ?, 'bad-state', 'h', 'flying', 'now', 'now')`
      ).run(ctx.projectId)).toThrow(/CHECK/)
      expect(() => store.db.prepare(
        `INSERT INTO chat_send_requests (id, channel, scope, project_id, client_request_id, payload_hash, state, created_at, updated_at)
         VALUES ('csr-fk', 'bot', 's', 'missing-project', 'fk-req', 'h', 'pending', 'now', 'now')`
      ).run()).toThrow(/FOREIGN KEY/)
    } finally {
      store.close()
    }
  })
})
