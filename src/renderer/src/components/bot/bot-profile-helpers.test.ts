import { describe, expect, it } from 'vitest'
import { BOT_PROFILE_TEMPLATES } from '@shared/bot-profile'
import { MEMBER_PROFILE_LIMITS, validateMemberProfileDraft } from '@shared/member-contracts'
import { needsTemplateConfirm } from './bot-profile-helpers'

describe('统一成员资料校验（旧 bot-profile 测试迁移到 MemberProfileDraft 契约）', () => {
  const base = {
    displayName: '项目 Bot',
    tagline: '这个项目的 AI 项目经理。',
    instructions: '你是这个项目的项目经理，向 CEO 汇报。'
  }

  it('正常草稿通过，空白名字与超长定位/说明被拒绝', () => {
    expect(validateMemberProfileDraft(base).ok).toBe(true)
    expect(validateMemberProfileDraft({ ...base, displayName: '   ' }).ok).toBe(false)
    const tooLong = validateMemberProfileDraft({
      ...base,
      tagline: '长'.repeat(MEMBER_PROFILE_LIMITS.tagline + 1),
      instructions: '长'.repeat(MEMBER_PROFILE_LIMITS.instructions + 1)
    })
    expect(tooLong.ok).toBe(false)
    if (!tooLong.ok) expect(tooLong.fieldErrors.map((e) => e.field)).toEqual(['tagline', 'instructions'])
  })

  it('trim 后按码点计数，旧常量上限与统一契约独立', () => {
    const padded = validateMemberProfileDraft({
      ...base,
      tagline: `${'长'.repeat(MEMBER_PROFILE_LIMITS.tagline)}  `
    })
    expect(padded.ok).toBe(true)
  })
})

describe('needsTemplateConfirm', () => {
  const template = BOT_PROFILE_TEMPLATES[1]

  it('空草稿或已与模板一致时直接填充', () => {
    expect(needsTemplateConfirm({ draft: { tagline: '', instructions: '' }, template })).toBe(false)
    expect(
      needsTemplateConfirm({
        draft: { tagline: template.tagline, instructions: template.instructions },
        template
      })
    ).toBe(false)
  })

  it('已有内容被覆盖前要求二次确认，忽略纯空白', () => {
    expect(needsTemplateConfirm({ draft: { tagline: '自定义', instructions: '' }, template })).toBe(true)
    expect(needsTemplateConfirm({ draft: { tagline: '', instructions: '自定义' }, template })).toBe(true)
    expect(needsTemplateConfirm({ draft: { tagline: '  ', instructions: '\n' }, template })).toBe(false)
  })
})
