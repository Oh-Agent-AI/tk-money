import type { BotProfileTemplate } from '@shared/bot-profile'
import type { MemberProfileDraft } from '@shared/member-contracts'

export function needsTemplateConfirm(input: {
  draft: Pick<MemberProfileDraft, 'tagline' | 'instructions'>
  template: Pick<BotProfileTemplate, 'tagline' | 'instructions'>
}): boolean {
  const sameAsTemplate =
    input.draft.tagline === input.template.tagline &&
    input.draft.instructions === input.template.instructions
  if (sameAsTemplate) return false
  return input.draft.tagline.trim() !== '' || input.draft.instructions.trim() !== ''
}
