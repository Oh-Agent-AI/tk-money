import { useState } from 'react'
import { Bot, ChevronDown } from 'lucide-react'
import type { BotProfile } from '@shared/contracts'
import { DEFAULT_BOT_INSTRUCTIONS, DEFAULT_BOT_NAME, DEFAULT_BOT_TAGLINE } from '@shared/bot-profile'
import type { ChatExamplePrompt } from './chat-helpers'

/**
 * 对话页空状态：ZCode 风格的居中沉静问候、Bot 定位与可点示例卡；
 * 工作方式说明折叠在「它的工作方式」里，点开才显示。
 */
export function ChatEmptyState({
  profile,
  hasAgent,
  examples,
  onPick
}: {
  profile: BotProfile | null
  /** 是否绑定了可用的 Agent：没有时示例提示只会白点一次，换成接入说明 */
  hasAgent: boolean
  examples: ChatExamplePrompt[]
  onPick: (text: string) => void
}) {
  const [instructionsOpen, setInstructionsOpen] = useState(false)
  const name = profile?.name?.trim() || DEFAULT_BOT_NAME
  const tagline = profile?.tagline?.trim() || DEFAULT_BOT_TAGLINE
  const instructions = profile?.instructions?.trim() || DEFAULT_BOT_INSTRUCTIONS

  return (
    <div className="h-full flex flex-col items-center justify-center gap-5 text-center px-4 max-w-[520px] mx-auto">
      <div className="w-11 h-11 rounded-2xl bg-surface border border-border flex items-center justify-center">
        <Bot className="w-5 h-5 text-fg-subtle" />
      </div>

      <div className="space-y-1.5">
        <h2 className="text-base font-semibold text-foreground">{name}</h2>
        {hasAgent ? (
          <>
            <p className="text-xs text-fg-subtle max-w-[400px] mx-auto leading-relaxed">
              {tagline}
            </p>
            <p className="text-xs text-fg-muted max-w-[400px] mx-auto leading-relaxed">
              用一句话下达目标或提问；管家会先做前置检查并给出计划，批准后自主推进，只在需要决策时打扰你。
            </p>
          </>
        ) : (
          <p className="text-xs text-warning-fg bg-warning-surface border border-amber-500/35 rounded-xl px-3.5 py-2.5 max-w-[420px] mx-auto leading-relaxed">
            「{name}」还没有接入 Agent。请在下方输入栏左下角的 Agent
            选择器里选一个已安装的 Agent，它才能理解你的目标并制定计划。
          </p>
        )}
      </div>

      {hasAgent && (
        <div className="flex flex-col gap-2 w-full max-w-[460px]">
          {examples.map((example) => (
            <button
              key={example.text}
              type="button"
              onClick={() => onPick(example.text)}
              className="flex items-center justify-between gap-3 rounded-xl border border-border bg-card hover:bg-hover hover:border-border-hover px-3.5 py-2.5 text-left transition-colors cursor-pointer"
            >
              <span className="text-xs text-foreground min-w-0">{example.text}</span>
              <span className="text-[11px] text-fg-muted shrink-0">{example.hint}</span>
            </button>
          ))}
        </div>
      )}

      <div className="w-full max-w-[460px] text-left">
        <button
          type="button"
          aria-expanded={instructionsOpen}
          onClick={() => setInstructionsOpen((v) => !v)}
          className="flex items-center gap-1 text-[11px] text-fg-muted hover:text-foreground transition-colors cursor-pointer"
        >
          <ChevronDown
            className={`w-3 h-3 shrink-0 transition-transform ${instructionsOpen ? 'rotate-180' : ''}`}
          />
          它的工作方式
        </button>
        {instructionsOpen && (
          <p className="mt-1.5 rounded-xl border border-border bg-surface px-3.5 py-2.5 text-[11px] text-fg-subtle leading-relaxed whitespace-pre-wrap">
            {instructions}
          </p>
        )}
      </div>
    </div>
  )
}
