import { useId } from 'react'
import { BotNameField } from './BotNameField'
import type { BotProfileDraft, BotProfileDraftValidation, ProfileFieldLimits } from './bot-profile-helpers'

export function AgentProfileFields({
  draft, onChange, validation, limits, taglineLabel, instructionsLabel
}: {
  draft: BotProfileDraft
  onChange: (draft: BotProfileDraft) => void
  validation: BotProfileDraftValidation
  limits: ProfileFieldLimits
  taglineLabel: string
  instructionsLabel: string
}) {
  const taglineId = useId()
  const instructionsId = useId()
  return (
    <div className="space-y-3">
      <input type="hidden" name="displayName" value={draft.name} />
      {/* 名字：点一下就地编辑，提交到草稿，落库由「保存」统一完成 */}
      <BotNameField
        value={draft.name}
        onCommit={(name) => onChange({ ...draft, name })}
        maxLength={limits.name}
        error={validation.name}
      />

      {/* 一句话定位 */}
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={taglineId} className="text-[10px] text-fg-subtle">
            {taglineLabel}
          </label>
          <span
            className={`text-[10px] font-mono ${
              validation.tagline ? 'text-danger-fg' : 'text-fg-muted'
            }`}
          >
            {draft.tagline.length} / {limits.tagline}
          </span>
        </div>
        <input
          id={taglineId}
          name="responsibility"
          type="text"
          value={draft.tagline}
          onChange={(e) => onChange({ ...draft, tagline: e.target.value })}
          placeholder="简要说明角色和职责"
          className="w-full rounded-lg bg-input border border-border focus:border-border-hover px-2.5 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none"
        />
        {validation.tagline && <p className="text-[11px] text-danger-fg">{validation.tagline}</p>}
      </div>

      {/* 工作方式说明 */}
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor={instructionsId} className="text-[10px] text-fg-subtle">
            {instructionsLabel}
          </label>
          <span
            className={`text-[10px] font-mono ${
              validation.instructions ? 'text-danger-fg' : 'text-fg-muted'
            }`}
          >
            {draft.instructions.length} / {limits.instructions}
          </span>
        </div>
        <textarea
          id={instructionsId}
          name="systemPrompt"
          rows={6}
          value={draft.instructions}
          onChange={(e) => onChange({ ...draft, instructions: e.target.value })}
          placeholder="说明怎样工作、交付和汇报"
          className="w-full resize-y rounded-lg bg-input border border-border focus:border-border-hover px-2.5 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none leading-relaxed"
        />
        {validation.instructions && (
          <p className="text-[11px] text-danger-fg">{validation.instructions}</p>
        )}
      </div>

    </div>
  )
}
