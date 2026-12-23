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
  readMemberProfileTableRow,
  syncBotProfileProjection,
  upsertMemberProfileFields
} from '../members/member-storage'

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
    const current = getBotProfile(store, input.projectId)
    const name = input.name !== undefined ? input.name.trim() : current.name
    const tagline = input.tagline !== undefined ? input.tagline.trim() : current.tagline
    const instructions = input.instructions !== undefined ? input.instructions.trim() : current.instructions

    if (name.length === 0) throw new Error('Bot 名字不能为空，请填写 1 到 24 个字符。')
    if (charLength(name) > BOT_NAME_MAX_LENGTH) {
      throw new Error(`Bot 名字过长（${charLength(name)} 个字符），最多 ${BOT_NAME_MAX_LENGTH} 个字符。`)
    }
    if (/\r|\n/.test(name)) throw new Error('Bot 名字不能包含换行，请写成一行。')
    if (hasControlChar(name)) throw new Error('Bot 名字不能包含换行或其他控制字符，请改成普通文字。')
    if (charLength(tagline) > BOT_TAGLINE_MAX_LENGTH) {
      throw new Error(`一句话定位过长（${charLength(tagline)} 个字符），最多 ${BOT_TAGLINE_MAX_LENGTH} 个字符。`)
    }
    if (charLength(instructions) > BOT_INSTRUCTIONS_MAX_LENGTH) {
      throw new Error(`工作方式说明过长（${charLength(instructions)} 个字符），最多 ${BOT_INSTRUCTIONS_MAX_LENGTH} 个字符。`)
    }

    const seeded = ensureManagerAuthorityProfile(store, input.projectId)!
    const profileRow = readMemberProfileTableRow(store, input.projectId, seeded.memberId)
    const nextRevision = Number(profileRow?.revision ?? 0) + 1
    const now = nowIso()
    store.db
      .prepare('UPDATE team_members SET display_name = ?, updated_at = ? WHERE id = ? AND project_id = ?')
      .run(name, now, seeded.memberId, input.projectId)
    upsertMemberProfileFields(store, {
      projectId: input.projectId,
      memberId: seeded.memberId,
      tagline,
      instructions,
      revision: nextRevision,
      updatedAt: now
    })
    store.db
      .prepare('UPDATE team_member_runtime_prefs SET revision = ? WHERE project_id = ? AND member_id = ?')
      .run(nextRevision, input.projectId, seeded.memberId)
    syncBotProfileProjection(store, input.projectId, { name, tagline, instructions, updatedAt: now })

    store.recordAudit({
      projectId: input.projectId,
      actor: 'user',
      action: 'member.profile_saved',
      eventType: 'member_profile',
      decision: 'allowed',
      reason: `通过兼容入口更新管家资料「${name}」（版本 ${nextRevision}）`,
      metadataJson: JSON.stringify({ memberId: seeded.memberId, profileRevision: nextRevision, legacyIpc: 'updateBotProfile' })
    })

    return { projectId: input.projectId, name, tagline, instructions, updatedAt: now }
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
