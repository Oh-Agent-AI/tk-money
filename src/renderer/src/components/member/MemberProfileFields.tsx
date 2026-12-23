import { useId } from 'react'
import { MEMBER_PROFILE_LIMITS } from '@shared/member-contracts'
import type {
  MemberProfileDraft,
  MemberProfileFieldName,
  ProjectMemberKind
} from '@shared/member-contracts'
import { MemberNameField } from '../bot/BotNameField'
import { validateMemberProfileForm, type MemberFieldErrorsView } from './member-profile-helpers'

export function MemberProfileFields({
  draft,
  onChange,
  kind,
  fields = ['displayName', 'tagline', 'instructions'],
  disabled = false,
  canEditProfile = true,
  canEditInstructions = true,
  validation,
  limits,
  taglineLabel,
  instructionsLabel
}: {
  draft: MemberProfileDraft
  onChange: (draft: MemberProfileDraft) => void
  kind: ProjectMemberKind
  fields?: readonly MemberProfileFieldName[]
  disabled?: boolean
  canEditProfile?: boolean
  canEditInstructions?: boolean
  validation?: MemberFieldErrorsView
  limits?: Partial<Record<MemberProfileFieldName, number>>
  taglineLabel?: string
  instructionsLabel?: string
}) {
  const taglineId = useId()
  const instructionsId = useId()
  const computedErrors = validateMemberProfileForm(draft).errors
  const errors = validation ?? computedErrors

  const nameLimit = limits?.displayName ?? MEMBER_PROFILE_LIMITS.displayName
  const taglineLimit = limits?.tagline ?? MEMBER_PROFILE_LIMITS.tagline
  const instructionsLimit = limits?.instructions ?? MEMBER_PROFILE_LIMITS.instructions

  const resolvedTaglineLabel =
    taglineLabel ?? (kind === 'agent' ? '一句话定位 / 职责' : '一句话定位')
  const resolvedInstructionsLabel =
    instructionsLabel ??
    (kind === 'agent' ? '工作方式说明（身份提示词）' : '工作方式说明（System Prompt）')

  return (
    <div className="space-y-3">
      {fields.includes('displayName') && (
        <MemberNameField
          value={draft.displayName}
          onCommit={(displayName) => onChange({ ...draft, displayName })}
          maxLength={nameLimit}
          error={errors.name}
          label={`名字（点一下就能改，最多 ${nameLimit} 个字符）`}
          showCount
          disabled={disabled || !canEditProfile}
          allowEmptyCommit
        />
      )}

      {fields.includes('tagline') && (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor={taglineId} className="text-[10px] text-fg-subtle">
              {resolvedTaglineLabel}
            </label>
            <span
              className={`text-[10px] font-mono ${
                errors.tagline ? 'text-danger-fg' : 'text-fg-muted'
              }`}
            >
              {[...draft.tagline].length} / {taglineLimit}
            </span>
          </div>
          <input
            id={taglineId}
            data-testid="member-field-tagline"
            type="text"
            value={draft.tagline}
            disabled={disabled || !canEditProfile}
            onChange={(e) => onChange({ ...draft, tagline: e.target.value })}
            placeholder="简要说明角色和职责"
            className="w-full rounded-lg bg-input border border-border focus:border-border-hover px-2.5 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none disabled:opacity-60"
          />
          {errors.tagline && <p className="text-[11px] text-danger-fg">{errors.tagline}</p>}
        </div>
      )}

      {fields.includes('instructions') && (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor={instructionsId} className="text-[10px] text-fg-subtle">
              {resolvedInstructionsLabel}
            </label>
            <span
              className={`text-[10px] font-mono ${
                errors.instructions ? 'text-danger-fg' : 'text-fg-muted'
              }`}
            >
              {[...draft.instructions].length} / {instructionsLimit}
            </span>
          </div>
          <textarea
            id={instructionsId}
            data-testid="member-field-instructions"
            rows={6}
            value={draft.instructions}
            disabled={disabled || !canEditProfile || !canEditInstructions}
            onChange={(e) => onChange({ ...draft, instructions: e.target.value })}
            placeholder="说明怎样工作、交付和汇报"
            className="w-full resize-y rounded-lg bg-input border border-border focus:border-border-hover px-2.5 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none leading-relaxed disabled:opacity-60"
          />
          {errors.instructions && (
            <p className="text-[11px] text-danger-fg">{errors.instructions}</p>
          )}
        </div>
      )}
    </div>
  )
}
