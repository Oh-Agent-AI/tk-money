import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, sendTeamMessage } from '../db/team-collaboration'
import { listBotMessageQuotedRefs, saveBotMessageQuotedRef } from '../db/bot-message-quotes'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

describe('数据库迁移 v53 bot_message_quoted_refs（v52→v53 双次迁移与数据保留）', () => {
  it('从 v52 表结构升级两次：表结构与索引幂等、备份生成、旧消息和指针保留、无正文列', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-v53-mig-'))
    dirs.push(dir)
    const dbPath = join(dir, 'store.sqlite')
    const seed = new AdeStore(dbPath)
    const projectId = seed.createProject({ name: 'v53 升级项目', category: '玩具' }).id
    const team = ensureDefaultTeam(seed, projectId)
    const botUser = seed.createBotMessage({ projectId, role: 'user', kind: 'text', text: '升级前私聊正文' })
    const source = sendTeamMessage(seed, {
      send: { projectId, clientRequestId: 'v53-seed-src', operationKind: 'message', text: '群引用原文', mode: 'discuss' }
    })
    seed.close()

    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      DROP TABLE IF EXISTS bot_message_quoted_refs;
      DELETE FROM schema_migrations WHERE version >= 53;
    `)
    raw.close()

    const backupPath = `${dbPath}.before-bot-message-quotes-v53.sqlite`
    expect(SCHEMA_VERSION).toBe(56)
    expect(existsSync(backupPath)).toBe(false)

    for (let pass = 0; pass < 2; pass += 1) {
      const store = new AdeStore(dbPath)
      try {
        expect(store.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 56 })
        expect(Number((store.db.prepare('SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 53').get() as { n: number }).n)).toBe(1)
        expect(store.db.prepare('SELECT name FROM schema_migrations WHERE version = 53').get()).toEqual({
          name: 'bot_message_quoted_refs_v53'
        })
        const columns = (store.db.prepare('PRAGMA table_info(bot_message_quoted_refs)').all() as Array<{ name: string }>).map((c) => c.name)
        expect(columns).toEqual([
          'bot_message_id',
          'project_id',
          'quoted_message_id',
          'quoted_project_id',
          'target_member_id',
          'created_at'
        ])
        expect(columns).not.toContain('body')
        expect(columns).not.toContain('text')
        expect(columns).not.toContain('excerpt')
        expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        expect(store.getBotMessage(botUser.id)?.text).toBe('升级前私聊正文')

        if (pass === 0) {
          expect(existsSync(backupPath)).toBe(true)
          saveBotMessageQuotedRef(store, {
            botMessageId: botUser.id,
            projectId,
            quotedMessageRef: { sourceKind: 'team_message', projectId, messageId: source.messageId },
            targetMemberId: team.manager.id
          })
        } else {
          const saved = listBotMessageQuotedRefs(store, [botUser.id]).get(botUser.id)
          expect(saved?.quotedMessageRef).toEqual({
            sourceKind: 'team_message',
            projectId,
            messageId: source.messageId
          })
          expect(saved?.targetMemberId).toBe(team.manager.id)
        }
      } finally {
        store.close()
      }
    }
  })
})
