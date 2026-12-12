import type { ReactNode } from 'react'
import { Bot, ClipboardCheck, Hourglass, MessageSquare } from 'lucide-react'
import type { BotMessage } from '@shared/contracts'
import { isFallbackNoticeMessage } from './chat-helpers'

// ChatMessage 的可拆小件：消息类型徽标、头像、归属标注与回退说明的渲染。

export function KindChip({ label }: { label: string }) {
  return (
    <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border bg-amber-500/15 text-amber-300 border-amber-500/35">
      <Hourglass className="w-3 h-3" />
      {label}
    </span>
  )
}

export function ReportChip() {
  return (
    <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border bg-sky-500/15 text-sky-300 border-sky-500/30">
      <MessageSquare className="w-3 h-3" />
      进展汇报
    </span>
  )
}

export function RetroChip() {
  return (
    <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border bg-emerald-500/15 text-emerald-300 border-emerald-500/30">
      <ClipboardCheck className="w-3 h-3" />
      周期复盘
    </span>
  )
}

export function BotAvatar() {
  return (
    <div className="w-6 h-6 rounded-lg bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center shrink-0 mt-0.5">
      <Bot className="w-3.5 h-3.5 text-indigo-300" />
    </div>
  )
}

/** 归属标注（spec §5.5）：模型生成的消息下方一行小字，如「Codex · gpt-5.5」；内置规则生成的消息为 null 不显示 */
export function WithAttribution({ note, children }: { note: string | null; children: ReactNode }) {
  if (!note) return <>{children}</>
  return (
    <div className="space-y-0.5">
      {children}
      <div className="pl-8 text-[10px] text-slate-500 truncate" title={note}>
        {note}
      </div>
    </div>
  )
}

/** 外部 Agent 没响应、已按内置规则处理的说明（spec §6.6）：一行灰色小字，不要头像、不要大气泡 */
export function FallbackNoticeLine({ message }: { message: BotMessage }) {
  if (!isFallbackNoticeMessage(message)) return null
  return (
    <div className="text-[11px] text-slate-500 leading-relaxed px-1 whitespace-pre-wrap">
      {message.text}
    </div>
  )
}
