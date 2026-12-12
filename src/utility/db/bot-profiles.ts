import type { BotProfile, UpdateBotProfileInput } from '../../shared/contracts'
import {
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BOT_TAGLINE_MAX_LENGTH,
  DEFAULT_BOT_INSTRUCTIONS,
  DEFAULT_BOT_NAME,
  DEFAULT_BOT_TAGLINE
} from '../../shared/bot-profile'
import { nowIso, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

// ==================== 项目 Bot 的介绍 ====================
//
// 一个项目一个 Bot。第一次读取时用默认值落一行，之后由 CEO 改。
// 介绍只影响“怎么想、怎么说”，不放宽任何权限（见 spec §10）。

function rowToBotProfile(row: SqlRow): BotProfile {
  return {
    projectId: String(row.project_id),
    name: String(row.name),
    tagline: String(row.tagline),
    instructions: String(row.instructions),
    updatedAt: String(row.updated_at)
  }
}

/** 按码点数长度，中文和 emoji 都算一个字符 */
function charLength(text: string): number {
  return [...text].length
}

function hasControlChar(text: string): boolean {
  // 允许工作方式说明里的换行和普通空白；名字单独禁止换行与控制字符
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u0009\u000b-\u001f\u007f]/.test(text)
}

function getBotProfileRow(store: AdeStore, projectId: string): SqlRow | undefined {
  return store.db
    .prepare('SELECT * FROM bot_profiles WHERE project_id = ?')
    .get(projectId) as SqlRow | undefined
}

/**
 * 取项目 Bot 的介绍；第一次读取时写入默认值。
 * 项目不存在时直接报错，避免外键插入失败时抛出难以理解的错误。
 */
export function getBotProfile(store: AdeStore, projectId: string): BotProfile {
  if (!projectId) {
    throw new Error('缺少项目 ID，无法读取 Bot 介绍')
  }
  const project = store.getProject(projectId)
  if (!project) {
    throw new Error(`Project not found: ${projectId}`)
  }

  const existing = getBotProfileRow(store, projectId)
  if (existing) {
    return rowToBotProfile(existing)
  }

  store.db
    .prepare(
      `INSERT INTO bot_profiles (project_id, name, tagline, instructions, updated_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(projectId, DEFAULT_BOT_NAME, DEFAULT_BOT_TAGLINE, DEFAULT_BOT_INSTRUCTIONS, nowIso())
  return rowToBotProfile(getBotProfileRow(store, projectId)!)
}

/**
 * 改名字、一句话定位、工作方式说明。
 * 校验规则：去掉首尾空白后，名字非空且不含换行/控制字符；各字段不超过契约里的上限。
 */
export function updateBotProfile(store: AdeStore, input: UpdateBotProfileInput): BotProfile {
  // 先确保这一行存在：没改过的项目也能直接按默认值更新
  const current = getBotProfile(store, input.projectId)

  const name = input.name !== undefined ? input.name.trim() : current.name
  const tagline = input.tagline !== undefined ? input.tagline.trim() : current.tagline
  const instructions =
    input.instructions !== undefined ? input.instructions.trim() : current.instructions

  if (name.length === 0) {
    throw new Error('Bot 名字不能为空，请填写 1 到 24 个字符。')
  }
  if (charLength(name) > BOT_NAME_MAX_LENGTH) {
    throw new Error(
      `Bot 名字过长（${charLength(name)} 个字符），最多 ${BOT_NAME_MAX_LENGTH} 个字符。`
    )
  }
  if (/\r|\n/.test(name)) {
    throw new Error('Bot 名字不能包含换行，请写成一行。')
  }
  if (hasControlChar(name)) {
    throw new Error('Bot 名字不能包含换行或其他控制字符，请改成普通文字。')
  }
  if (charLength(tagline) > BOT_TAGLINE_MAX_LENGTH) {
    throw new Error(
      `一句话定位过长（${charLength(tagline)} 个字符），最多 ${BOT_TAGLINE_MAX_LENGTH} 个字符。`
    )
  }
  if (charLength(instructions) > BOT_INSTRUCTIONS_MAX_LENGTH) {
    throw new Error(
      `工作方式说明过长（${charLength(instructions)} 个字符），最多 ${BOT_INSTRUCTIONS_MAX_LENGTH} 个字符。`
    )
  }

  store.db
    .prepare(
      `UPDATE bot_profiles
       SET name = ?, tagline = ?, instructions = ?, updated_at = ?
       WHERE project_id = ?`
    )
    .run(name, tagline, instructions, nowIso(), input.projectId)

  return rowToBotProfile(getBotProfileRow(store, input.projectId)!)
}
