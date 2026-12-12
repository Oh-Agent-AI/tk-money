import { describe, expect, it } from 'vitest'
import {
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BOT_TAGLINE_MAX_LENGTH,
  BOT_PROFILE_TEMPLATES
} from '@shared/bot-profile'
import {
  firstProfileValidationError,
  needsTemplateConfirm,
  validateBotProfileDraft,
  type BotProfileDraft
} from './bot-profile-helpers'

function draft(overrides: Partial<BotProfileDraft> = {}): BotProfileDraft {
  return {
    name: '项目 Bot',
    tagline: '这个项目的 AI 项目经理。',
    instructions: '你是这个项目的项目经理，向 CEO 汇报。',
    ...overrides
  }
}

describe('validateBotProfileDraft', () => {
  it('passes a normal draft without errors', () => {
    const validation = validateBotProfileDraft(draft())
    expect(validation).toEqual({ name: null, tagline: null, instructions: null })
    expect(firstProfileValidationError(validation)).toBeNull()
  })

  it('rejects an empty or blank name', () => {
    expect(validateBotProfileDraft(draft({ name: '' })).name).toBe('名字不能为空')
    expect(validateBotProfileDraft(draft({ name: '   ' })).name).toBe('名字不能为空')
  })

  it('rejects names over the contract limit', () => {
    const longName = '甲'.repeat(BOT_NAME_MAX_LENGTH + 1)
    expect(validateBotProfileDraft(draft({ name: longName })).name).toBe(
      `名字最多 ${BOT_NAME_MAX_LENGTH} 个字符`
    )
    const okName = '甲'.repeat(BOT_NAME_MAX_LENGTH)
    expect(validateBotProfileDraft(draft({ name: okName })).name).toBeNull()
  })

  it('rejects names with line breaks', () => {
    expect(validateBotProfileDraft(draft({ name: '第一行\n第二行' })).name).toBe('名字不能换行')
    expect(validateBotProfileDraft(draft({ name: '回车\r' })).name).toBe('名字不能换行')
  })

  it('rejects over-long tagline and instructions with the contract limits', () => {
    const validation = validateBotProfileDraft(
      draft({
        tagline: '长'.repeat(BOT_TAGLINE_MAX_LENGTH + 1),
        instructions: '长'.repeat(BOT_INSTRUCTIONS_MAX_LENGTH + 1)
      })
    )
    expect(validation.tagline).toBe(`一句话定位最多 ${BOT_TAGLINE_MAX_LENGTH} 个字符`)
    expect(validation.instructions).toBe(
      `工作方式说明最多 ${BOT_INSTRUCTIONS_MAX_LENGTH} 个字符`
    )
  })

  it('counts trimmed content so padding spaces do not fail validation', () => {
    const paddedTagline = `${'长'.repeat(BOT_TAGLINE_MAX_LENGTH)}  `
    expect(validateBotProfileDraft(draft({ tagline: paddedTagline })).tagline).toBeNull()
  })

  it('reports the first error in name, tagline, instructions order', () => {
    const validation = validateBotProfileDraft(
      draft({
        name: '',
        tagline: '长'.repeat(BOT_TAGLINE_MAX_LENGTH + 1),
        instructions: '长'.repeat(BOT_INSTRUCTIONS_MAX_LENGTH + 1)
      })
    )
    expect(firstProfileValidationError(validation)).toBe('名字不能为空')
  })
})

describe('needsTemplateConfirm', () => {
  const template = BOT_PROFILE_TEMPLATES[1] // 爆款视频项目经理

  it('fills immediately when the draft is empty', () => {
    expect(
      needsTemplateConfirm({ draft: { tagline: '', instructions: '' }, template })
    ).toBe(false)
  })

  it('fills immediately when the draft already matches the template', () => {
    expect(
      needsTemplateConfirm({
        draft: { tagline: template.tagline, instructions: template.instructions },
        template
      })
    ).toBe(false)
  })

  it('asks for a second click when edited content would be overwritten', () => {
    expect(
      needsTemplateConfirm({
        draft: { tagline: '我自己写的定位', instructions: '' },
        template
      })
    ).toBe(true)
    expect(
      needsTemplateConfirm({
        draft: { tagline: '', instructions: '我自己写的工作方式' },
        template
      })
    ).toBe(true)
  })

  it('ignores whitespace-only content', () => {
    expect(
      needsTemplateConfirm({ draft: { tagline: '  ', instructions: '\n' }, template })
    ).toBe(false)
  })
})
