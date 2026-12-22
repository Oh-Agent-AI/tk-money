import type { BotProfileTemplate } from '@shared/bot-profile'
import {
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BOT_TAGLINE_MAX_LENGTH
} from '@shared/bot-profile'

// ==================== Bot 设置面板的纯逻辑 ====================
//
// 介绍只有三样：名字、一句话定位、工作方式说明（spec §4）。
// 这里集中放字段校验与模板填充的确认规则，组件只负责状态与渲染。

export interface BotProfileDraft {
  name: string
  tagline: string
  instructions: string
}

export interface BotProfileDraftValidation {
  name: string | null
  tagline: string | null
  instructions: string | null
}

/** 单字段校验提示；null 表示该字段没有问题。上限与规则来自契约常量与 spec §4.2 */
export type ProfileFieldLimits = Record<keyof BotProfileDraft, number>

export const BOT_PROFILE_FIELD_LIMITS: ProfileFieldLimits = {
  name: BOT_NAME_MAX_LENGTH,
  tagline: BOT_TAGLINE_MAX_LENGTH,
  instructions: BOT_INSTRUCTIONS_MAX_LENGTH
}

export function validateBotProfileDraft(
  draft: BotProfileDraft, limits: ProfileFieldLimits = BOT_PROFILE_FIELD_LIMITS
): BotProfileDraftValidation {
  const name = draft.name.trim()
  let nameError: string | null = null
  if (!name) {
    nameError = '名字不能为空'
  } else if (name.length > limits.name) {
    nameError = `名字最多 ${limits.name} 个字符`
  } else if (/\r|\n/.test(draft.name)) {
    nameError = '名字不能换行'
  }

  const taglineError =
    draft.tagline.trim().length > limits.tagline
      ? `一句话定位最多 ${limits.tagline} 个字符`
      : null

  const instructionsError =
    draft.instructions.trim().length > limits.instructions
      ? `工作方式说明最多 ${limits.instructions} 个字符`
      : null

  return { name: nameError, tagline: taglineError, instructions: instructionsError }
}

/** 第一条错误（按名字 → 定位 → 工作方式的顺序），没有错误时返回 null */
export function firstProfileValidationError(
  validation: BotProfileDraftValidation
): string | null {
  return validation.name ?? validation.tagline ?? validation.instructions ?? null
}

/**
 * 点模板按钮时需不需要「再点一次覆盖」的二次确认：
 * 当前草稿和模板内容完全一致（重复点同一个模板）或草稿是空的（直接填，
 * 不覆盖任何东西）时不需要；否则第一次点击先确认，防止误覆盖正在编辑的内容。
 */
export function needsTemplateConfirm(input: {
  draft: Pick<BotProfileDraft, 'tagline' | 'instructions'>
  template: Pick<BotProfileTemplate, 'tagline' | 'instructions'>
}): boolean {
  const sameAsTemplate =
    input.draft.tagline === input.template.tagline &&
    input.draft.instructions === input.template.instructions
  if (sameAsTemplate) return false
  return input.draft.tagline.trim() !== '' || input.draft.instructions.trim() !== ''
}
