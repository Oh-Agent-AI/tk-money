import { useState } from 'react'
import { Bot, ChevronDown } from 'lucide-react'
import type { BotProfile } from '@shared/contracts'
import { DEFAULT_BOT_INSTRUCTIONS, DEFAULT_BOT_NAME, DEFAULT_BOT_TAGLINE } from '@shared/bot-profile'
import type { ChatExamplePrompt } from './chat-helpers'

/**
 * 对话页空状态：用 Bot 的介绍（名字、一句话定位）替代写死文案，
 * 「怎么开始」一句话 + 示例目标；工作方式说明折叠在「它的工作方式」里，点开才显示。
 * 没绑 Agent 时不展示示例（发了也只会得到「无法回复」的提示），改为如实说明原因。
 */
export function ChatEmptyState({
  profile,
  hasAgent,
  examples,
  onPick
}: {
  profile: BotProfile | null
  /** 是否绑定了可用的 Agent：没有时示例提示只会白点一次，换成一接入说明 */
  hasAgent: boolean
  examples: ChatExamplePrompt[]
  onPick: (text: string) => void
}) {
  const [instructionsOpen, setInstructionsOpen] = useState(false)
  const name = profile?.name?.trim() || DEFAULT_BOT_NAME
  const tagline = profile?.tagline?.trim() || DEFAULT_BOT_TAGLINE
  const instructions = profile?.instructions?.trim() || DEFAULT_BOT_INSTRUCTIONS

  return (
    <div className="h-full flex flex-col items-center justify-center gap-4 text-center px-4">
      <div className="w-12 h-12 rounded-2xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center">
        <Bot className="w-6 h-6 text-indigo-300" />
      </div>
      <div className="space-y-1.5">
        <div className="text-sm font-semibold text-slate-100">{name}</div>
        {hasAgent ? (
          <>
            <p className="text-xs text-slate-400 max-w-[380px] leading-relaxed">{tagline}</p>
            <p className="text-xs text-slate-500 max-w-[380px] leading-relaxed">
              直接用一句话下达目标或提问；Bot 会完成前置检查并给出执行计划，批准后自主推进，只在需要决策时打扰你。
            </p>
          </>
        ) : (
          <p className="text-xs text-amber-300 max-w-[380px] leading-relaxed">
            「{name}」还没有接入 Agent。在对话上方的 Agent
            选择器里选一个已安装的 Agent，它才能理解你的目标并制定计划。
          </p>
        )}
      </div>
      {hasAgent && (
        <div className="flex flex-col gap-1.5 w-full max-w-[440px]">
          {examples.map((example) => (
            <button
              key={example.text}
              type="button"
              onClick={() => onPick(example.text)}
              className="flex items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900/60 hover:border-indigo-500/50 hover:bg-slate-900 px-3 py-2 text-left transition-colors cursor-pointer"
            >
              <span className="text-xs text-slate-300 min-w-0">{example.text}</span>
              <span className="text-[10px] text-slate-500 shrink-0">{example.hint}</span>
            </button>
          ))}
        </div>
      )}
      <div className="w-full max-w-[440px] text-left">
        <button
          type="button"
          aria-expanded={instructionsOpen}
          onClick={() => setInstructionsOpen((v) => !v)}
          className="flex items-center gap-1 text-[11px] text-slate-500 hover:text-slate-300 transition-colors cursor-pointer"
        >
          <ChevronDown
            className={`w-3 h-3 shrink-0 transition-transform ${instructionsOpen ? 'rotate-180' : ''}`}
          />
          它的工作方式
        </button>
        {instructionsOpen && (
          <p className="mt-1.5 rounded-xl border border-slate-800/80 bg-slate-900/40 px-3 py-2 text-[11px] text-slate-400 leading-relaxed whitespace-pre-wrap">
            {instructions}
          </p>
        )}
      </div>
    </div>
  )
}
