import { useEffect, useState } from 'react'
import { Check, CircleAlert, Loader2, Save, Sparkles } from 'lucide-react'
import type { BotProfile } from '@shared/contracts'
import type { BotProfileTemplate } from '@shared/bot-profile'
import { BOT_INSTRUCTIONS_MAX_LENGTH, BOT_PROFILE_TEMPLATES, BOT_TAGLINE_MAX_LENGTH } from '@shared/bot-profile'
import { useBotStore } from '@renderer/store/useBotStore'
import {
  firstProfileValidationError,
  needsTemplateConfirm,
  validateBotProfileDraft,
  type BotProfileDraft
} from './bot-profile-helpers'
import { BotNameField } from './BotNameField'

const FLASH_AUTO_DISMISS_MS = 3000
const TEMPLATE_CONFIRM_RESET_MS = 4000

/** 名字（就地编辑） + 一句话定位 + 工作方式说明 + 模板填充；统一由「保存」提交 */
export function BotProfileSection({ profile }: { profile: BotProfile | null }) {
  const [draft, setDraft] = useState<BotProfileDraft>({
    name: profile?.name ?? '',
    tagline: profile?.tagline ?? '',
    instructions: profile?.instructions ?? ''
  })
  // 模板二次确认：第一次点击先武装，几秒不点就恢复（见 needsTemplateConfirm）
  const [armedTemplateId, setArmedTemplateId] = useState<BotProfileTemplate['id'] | null>(null)
  const [saving, setSaving] = useState(false)
  const [flash, setFlash] = useState<string | null>(null)

  const profileError = useBotStore((s) => s.profileError)

  // profile 变化（切换项目或保存成功）时把草稿回正到已保存的介绍
  useEffect(() => {
    setDraft({
      name: profile?.name ?? '',
      tagline: profile?.tagline ?? '',
      instructions: profile?.instructions ?? ''
    })
  }, [profile])

  // 模板确认武装几秒后自动解除
  useEffect(() => {
    if (!armedTemplateId) return
    const timer = window.setTimeout(() => setArmedTemplateId(null), TEMPLATE_CONFIRM_RESET_MS)
    return () => window.clearTimeout(timer)
  }, [armedTemplateId])

  useEffect(() => {
    if (!flash) return
    const timer = window.setTimeout(() => setFlash(null), FLASH_AUTO_DISMISS_MS)
    return () => window.clearTimeout(timer)
  }, [flash])

  const validation = validateBotProfileDraft(draft)
  const validationError = firstProfileValidationError(validation)
  const dirty =
    draft.name.trim() !== (profile?.name ?? '') ||
    draft.tagline.trim() !== (profile?.tagline ?? '') ||
    draft.instructions.trim() !== (profile?.instructions ?? '')

  const handleTemplateClick = (template: BotProfileTemplate): void => {
    if (armedTemplateId === template.id) {
      setDraft((d) => ({ ...d, tagline: template.tagline, instructions: template.instructions }))
      setArmedTemplateId(null)
      return
    }
    if (needsTemplateConfirm({ draft, template })) {
      // 当前内容会被覆盖：第一次点击只武装确认，不覆盖
      setArmedTemplateId(template.id)
      return
    }
    setDraft((d) => ({ ...d, tagline: template.tagline, instructions: template.instructions }))
  }

  const handleSave = async (): Promise<void> => {
    if (saving || validationError) return
    const projectId = profile?.projectId
    if (!projectId) return
    setSaving(true)
    try {
      const saved = await useBotStore.getState().saveProfile({
        projectId,
        name: draft.name.trim(),
        tagline: draft.tagline,
        instructions: draft.instructions
      })
      if (saved) setFlash('介绍已保存')
    } finally {
      setSaving(false)
    }
  }

  const errorLine = validationError ?? profileError

  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900/40 p-3 space-y-3">
      <div className="text-xs font-semibold text-slate-200">介绍</div>

      {/* 名字：点一下就地编辑，提交到草稿，落库由「保存」统一完成 */}
      <BotNameField
        value={draft.name}
        onCommit={(name) => setDraft((d) => ({ ...d, name }))}
        error={validation.name}
      />

      {/* 一句话定位 */}
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor="bot-tagline" className="text-[10px] text-slate-500">
            一句话定位
          </label>
          <span
            className={`text-[10px] font-mono ${
              validation.tagline ? 'text-rose-300' : 'text-slate-500'
            }`}
          >
            {draft.tagline.length} / {BOT_TAGLINE_MAX_LENGTH}
          </span>
        </div>
        <input
          id="bot-tagline"
          type="text"
          value={draft.tagline}
          onChange={(e) => setDraft((d) => ({ ...d, tagline: e.target.value }))}
          placeholder="这个项目的 AI 项目经理：把目标拆成任务，派给执行 Agent，盯住进度和结果。"
          className="w-full rounded-lg bg-slate-950 border border-slate-800 focus:border-indigo-500 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-600 focus:outline-none"
        />
        {validation.tagline && <p className="text-[11px] text-rose-300">{validation.tagline}</p>}
      </div>

      {/* 工作方式说明 */}
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor="bot-instructions" className="text-[10px] text-slate-500">
            工作方式说明（绑定外部 Agent 时进入提示词）
          </label>
          <span
            className={`text-[10px] font-mono ${
              validation.instructions ? 'text-rose-300' : 'text-slate-500'
            }`}
          >
            {draft.instructions.length} / {BOT_INSTRUCTIONS_MAX_LENGTH}
          </span>
        </div>
        <textarea
          id="bot-instructions"
          rows={6}
          value={draft.instructions}
          onChange={(e) => setDraft((d) => ({ ...d, instructions: e.target.value }))}
          placeholder="告诉 Bot 它是谁、按什么流程工作、怎么向你汇报…"
          className="w-full resize-y rounded-lg bg-slate-950 border border-slate-800 focus:border-indigo-500 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-600 focus:outline-none leading-relaxed"
        />
        {validation.instructions && (
          <p className="text-[11px] text-rose-300">{validation.instructions}</p>
        )}
      </div>

      {/* 用模板填充：只预填定位和工作方式，覆盖前先二次确认 */}
      <div className="flex items-center gap-1.5 flex-wrap">
        <span className="text-[10px] text-slate-500 flex items-center gap-1">
          <Sparkles className="w-3 h-3" />
          用模板填充：
        </span>
        {BOT_PROFILE_TEMPLATES.map((template) => {
          const armed = armedTemplateId === template.id
          return (
            <button
              key={template.id}
              type="button"
              disabled={saving}
              title={armed ? '再点一次将覆盖定位与工作方式' : template.tagline}
              onClick={() => handleTemplateClick(template)}
              className={`px-1.5 py-0.5 rounded border text-[10px] transition-colors cursor-pointer disabled:opacity-60 ${
                armed
                  ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                  : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-600'
              }`}
            >
              {armed ? '再点一次覆盖' : template.label}
            </button>
          )
        })}
      </div>

      {/* 权限边界说明（spec §10）：介绍属于「只是告诉模型」这一层 */}
      <p className="text-[10px] text-slate-500 leading-relaxed">
        介绍决定 Bot 怎么想、怎么说，不能放宽权限：发布、花钱、改目标仍然要 CEO 确认；使用内置规则时，介绍只用于显示。
      </p>

      {/* 反馈：失败红色错误行；成功简短提示 */}
      {errorLine && (
        <div className="text-[11px] text-rose-300 flex items-start gap-1.5">
          <CircleAlert className="w-3.5 h-3.5 shrink-0 mt-px" />
          <span className="min-w-0 break-words">{errorLine}</span>
        </div>
      )}
      {flash && (
        <div className="text-[11px] text-emerald-300 flex items-start gap-1.5">
          <Check className="w-3.5 h-3.5 shrink-0 mt-px" />
          <span>{flash}</span>
        </div>
      )}

      <div className="flex justify-end">
        <button
          type="button"
          disabled={saving || !dirty || Boolean(validationError)}
          onClick={() => void handleSave()}
          className={`px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-60 ${
            dirty && !validationError
              ? 'bg-indigo-600 hover:bg-indigo-500 text-white'
              : 'bg-slate-900 border border-slate-800 text-slate-500'
          }`}
        >
          {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
          {saving ? '保存中…' : '保存介绍'}
        </button>
      </div>
    </section>
  )
}
