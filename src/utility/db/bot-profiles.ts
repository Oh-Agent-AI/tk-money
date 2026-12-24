import type { BotProfile, UpdateBotProfileInput } from '../../shared/contracts'
import {
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BOT_TAGLINE_MAX_LENGTH,
  DEFAULT_BOT_INSTRUCTIONS,
  DEFAULT_BOT_NAME,
  DEFAULT_BOT_TAGLINE
} from '../../shared/bot-profile'
import { nowIso, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'
import {
  ensureManagerAuthorityProfile,
  hasMemberAuthorityTables,
  syncBotProfileProjection
} from '../members/member-storage'
import { getOrchestratorConfig, updateOrchestratorConfig } from './orchestrator-config'

// 项目 Bot 资料的兼容入口：薄委托到 team_members + team_member_profiles 权威存储，
// bot_profiles 仅作为同事务维护的兼容投影，保留原校验上限与返回契约。

function rowToBotProfile(row: SqlRow): BotProfile {
  return {
    projectId: String(row.project_id),
    name: String(row.name),
    tagline: String(row.tagline),
    instructions: String(row.instructions),
    updatedAt: String(row.updated_at)
  }
}

function charLength(text: string): number {
  return [...text].length
}

function hasControlChar(text: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u0009\u000b-\u001f\u007f]/.test(text)
}

export function getBotProfile(store: AdeStore, projectId: string): BotProfile {
  if (!projectId) throw new Error('缺少项目 ID，无法读取 Bot 介绍')
  if (!store.getProject(projectId)) throw new Error(`Project not found: ${projectId}`)

  if (hasMemberAuthorityTables(store.db)) {
    return withTransaction(store, () => {
      const seeded = ensureManagerAuthorityProfile(store, projectId)!
      syncBotProfileProjection(store, projectId, {
        name: seeded.displayName,
        tagline: seeded.tagline,
        instructions: seeded.instructions,
        updatedAt: seeded.updatedAt
      })
      return {
        projectId,
        name: seeded.displayName,
        tagline: seeded.tagline,
        instructions: seeded.instructions,
        updatedAt: seeded.updatedAt
      }
    })
  }

  const existing = store.db.prepare('SELECT * FROM bot_profiles WHERE project_id = ?').get(projectId) as SqlRow | undefined
  if (existing) return rowToBotProfile(existing)
  store.db
    .prepare('INSERT INTO bot_profiles (project_id, name, tagline, instructions, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(projectId, DEFAULT_BOT_NAME, DEFAULT_BOT_TAGLINE, DEFAULT_BOT_INSTRUCTIONS, nowIso())
  return rowToBotProfile(store.db.prepare('SELECT * FROM bot_profiles WHERE project_id = ?').get(projectId) as SqlRow)
}

export function updateBotProfile(store: AdeStore, input: UpdateBotProfileInput): BotProfile {
  if (!hasMemberAuthorityTables(store.db)) {
    return legacyUpdateBotProfile(store, input)
  }
  return withTransaction(store, () => {
    const current = getOrchestratorConfig(store, input.projectId)
    const expectedConfigVersion = input.expectedConfigVersion ?? current.configVersion
    if (input.expectedConfigVersion !== undefined && input.expectedConfigVersion !== current.configVersion) {
      throw new Error('Manager 配置版本冲突')
    }
    const result = updateOrchestratorConfig(store, {
      projectId: input.projectId,
      expectedConfigVersion,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.tagline !== undefined ? { tagline: input.tagline } : {}),
      ...(input.instructions !== undefined ? { instructions: input.instructions } : {})
    })
    if (!result.ok) throw new Error(result.reason ?? 'Manager 配置版本冲突')
    return getBotProfile(store, input.projectId)
  })
}

function legacyUpdateBotProfile(store: AdeStore, input: UpdateBotProfileInput): BotProfile {
  const current = getBotProfile(store, input.projectId)
  const name = input.name !== undefined ? input.name.trim() : current.name
  const tagline = input.tagline !== undefined ? input.tagline.trim() : current.tagline
  const instructions = input.instructions !== undefined ? input.instructions.trim() : current.instructions
  if (name.length === 0 || charLength(name) > BOT_NAME_MAX_LENGTH || /\r|\n/.test(name) || hasControlChar(name)) {
    throw new Error('Bot 名字不合法')
  }
  if (charLength(tagline) > BOT_TAGLINE_MAX_LENGTH) throw new Error('一句话定位过长')
  if (charLength(instructions) > BOT_INSTRUCTIONS_MAX_LENGTH) throw new Error('工作方式说明过长')
  store.db
    .prepare('UPDATE bot_profiles SET name = ?, tagline = ?, instructions = ?, updated_at = ? WHERE project_id = ?')
    .run(name, tagline, instructions, nowIso(), input.projectId)
  return rowToBotProfile(store.db.prepare('SELECT * FROM bot_profiles WHERE project_id = ?').get(input.projectId) as SqlRow)
}
