import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, projectBotMessagesToTeam, sendTeamMessage } from '../db/team-collaboration'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

describe('数据库迁移 v54 项目聊天天受众', () => {
  it('从 schema 53 升级两次：备份、列、归档、有效卡片、旧会话退役，旧数据保留', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-v54-mig-'))
    dirs.push(dir)
    const dbPath = join(dir, 'store.sqlite')
    const seed = new AdeStore(dbPath)
    const projectId = seed.createProject({ name: 'v54 升级项目', category: '玩具' }).id
    const team = ensureDefaultTeam(seed, projectId)
    const archived = seed.createBotMessage({
      projectId,
      role: 'user',
      kind: 'text',
      text: '旧私聊标记-不得进入项目聊天'
    })
    const groupUser = sendTeamMessage(seed, {
      send: { projectId, clientRequestId: 'v54-group', operationKind: 'message', text: '群里的旧消息', mode: 'discuss' }
    })
    const pendingPlan = seed.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'plan',
      text: '仍待确认的旧计划',
      plan: {
        previewToken: 'preview-v54-pending',
        projectId,
        prompt: '目标',
        scope: { kind: 'project' },
        summary: '待确认',
        items: [],
        totalEstimatedCostUsd: 0,
        accountStageSnapshot: {},
        warnings: [],
        createdAt: new Date().toISOString(),
        okrDraft: null
      } as never
    })
    seed.db.prepare(`
      INSERT INTO plan_previews (
        preview_token, project_id, version, content_hash, preview_json, source,
        input_versions_json, created_at, expires_at, status
      ) VALUES (?, ?, 1, 'hash', '{}', 'coordinator', '[]', ?, ?, 'pending')
    `).run('preview-v54-pending', projectId, new Date().toISOString(), '2099-01-01T00:00:00.000Z')
    const expiredPlan = seed.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'plan',
      text: '已失效的旧计划',
      plan: {
        previewToken: 'preview-v54-expired',
        projectId,
        prompt: '旧目标',
        scope: { kind: 'project' },
        summary: '已失效',
        items: [],
        totalEstimatedCostUsd: 0,
        accountStageSnapshot: {},
        warnings: [],
        createdAt: new Date().toISOString(),
        okrDraft: null
      } as never
    })
    seed.db.prepare(`
      INSERT INTO plan_previews (
        preview_token, project_id, version, content_hash, preview_json, source,
        input_versions_json, created_at, expires_at, status
      ) VALUES (?, ?, 1, 'hash', '{}', 'coordinator', '[]', ?, ?, 'expired')
    `).run('preview-v54-expired', projectId, new Date().toISOString(), '2020-01-01T00:00:00.000Z')
    seed.db.prepare(`
      INSERT INTO agent_sessions (
        id, project_id, agent_role, runtime_id, native_session_id, status, surface, purpose,
        created_at, updated_at, last_active_at
      ) VALUES ('sess_legacy_bot', ?, 'coordinator', 'cli_dsh', 'native-legacy', 'closed', 'bot', 'interactive', ?, ?, ?)
    `).run(projectId, new Date().toISOString(), new Date().toISOString(), new Date().toISOString())
    seed.close()

    const raw = new DatabaseSync(dbPath)
    raw.exec(`
      DELETE FROM schema_migrations WHERE version >= 54;
      DROP INDEX IF EXISTS idx_bot_messages_conversation;
      DROP INDEX IF EXISTS idx_team_messages_audience;
      DROP TABLE IF EXISTS project_orchestrator_config_state;
      ALTER TABLE bot_messages DROP COLUMN conversation_key;
      ALTER TABLE bot_messages DROP COLUMN audience;
      ALTER TABLE team_messages DROP COLUMN audience;
      ALTER TABLE project_runtime_bindings DROP COLUMN endpoint_id;
      ALTER TABLE runtime_bindings DROP COLUMN endpoint_id;
      UPDATE agent_sessions SET status = 'closed' WHERE id = 'sess_legacy_bot';
    `)
    raw.close()

    const backupPath = `${dbPath}.before-project-chat-audience-v54.sqlite`
    expect(SCHEMA_VERSION).toBe(55)

    for (let pass = 0; pass < 2; pass += 1) {
      const store = new AdeStore(dbPath)
      try {
        expect(store.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toMatchObject({ v: 55 })
        expect(store.db.prepare('SELECT name FROM schema_migrations WHERE version = 54').get()).toEqual({
          name: 'project_chat_audience_v54'
        })
        const botCols = (store.db.prepare('PRAGMA table_info(bot_messages)').all() as Array<{ name: string }>).map((c) => c.name)
        expect(botCols).toEqual(expect.arrayContaining(['conversation_key', 'audience']))
        const teamCols = (store.db.prepare('PRAGMA table_info(team_messages)').all() as Array<{ name: string }>).map((c) => c.name)
        expect(teamCols).toContain('audience')
        expect(store.getBotMessage(archived.id)?.text).toBe('旧私聊标记-不得进入项目聊天')
        expect(store.getBotMessage(archived.id)?.conversationKey).toBeNull()
        expect(store.getBotMessage(archived.id)?.audience).toBe('private')
        const linked = store.db.prepare(`
          SELECT audience, conversation_key FROM bot_messages WHERE id = (
            SELECT source_id FROM team_messages WHERE id = ?
          )
        `).get(groupUser.messageId) as { audience?: string; conversation_key?: string } | undefined
        // 群用户消息的执行账本在发送完成前可能尚未回填 source_id；群行本身必须是 team。
        const groupRow = store.db.prepare('SELECT audience, body FROM team_messages WHERE id = ?').get(groupUser.messageId) as {
          audience: string
          body: string
        }
        expect(groupRow).toMatchObject({ audience: 'team', body: '群里的旧消息' })
        expect(linked?.audience ?? 'team').toBe('team')

        const pending = store.getBotMessage(pendingPlan.id)
        expect(pending?.conversationKey).toBe(`group:${projectId}`)
        expect(pending?.audience).toBe('private')
        const pendingPointer = store.db.prepare(`
          SELECT visibility, audience, task_id, published_to_project_at
            FROM team_messages WHERE source_kind = 'bot_message' AND source_id = ?
        `).get(pendingPlan.id) as Record<string, unknown>
        expect(pendingPointer).toMatchObject({
          visibility: 'restricted',
          audience: 'private',
          task_id: null,
          published_to_project_at: null
        })

        const expired = store.getBotMessage(expiredPlan.id)
        expect(expired?.conversationKey).toBeNull()
        expect(expired?.audience).toBe('private')
        expect(store.db.prepare(`
          SELECT id FROM team_messages WHERE source_kind = 'bot_message' AND source_id = ?
        `).get(expiredPlan.id)).toBeUndefined()

        expect(store.db.prepare('SELECT status FROM agent_sessions WHERE id = ?').get('sess_legacy_bot')).toEqual({
          status: 'retired_legacy'
        })
        expect(store.db.prepare('SELECT config_version FROM project_orchestrator_config_state WHERE project_id = ?').get(projectId)).toEqual({
          config_version: 1
        })
        expect(team.manager.id).toBeTruthy()
        if (pass === 0) expect(existsSync(backupPath)).toBe(true)
      } finally {
        store.close()
      }
    }
  })

  it('新写入的后台卡片进入项目聊天，归档行不会被投影', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-v54-write-'))
    dirs.push(dir)
    const store = new AdeStore(join(dir, 'store.sqlite'))
    try {
      const projectId = store.createProject({ name: '写入项目', category: '玩具' }).id
      const archived = store.createBotMessage({ projectId, role: 'bot', kind: 'text', text: '归档' })
      expect(projectBotMessagesToTeam(store, projectId, [archived])).toEqual([])
      const card = store.createBotMessage({
        projectId,
        role: 'bot',
        kind: 'needs_you',
        text: '待你处理',
        audience: 'control',
        conversationKey: `group:${projectId}`
      })
      const [view] = projectBotMessagesToTeam(store, projectId, [card])
      expect(view?.audience).toBe('control')
      expect(view?.visibility).toBe('restricted')
      expect(view?.taskId).toBeNull()
      expect(view?.body).toBe('待你处理')
    } finally {
      store.close()
    }
  })
})
