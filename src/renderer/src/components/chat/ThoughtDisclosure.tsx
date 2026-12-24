import { useEffect, useRef, useState } from 'react'
import { Brain, ChevronRight } from 'lucide-react'

const SUMMARY_MAX_CHARS = 72
const STICK_THRESHOLD_PX = 24

/**
 * 思考块的单行摘要：流式时取最新一行（跟随生成），静态时取首行。
 * 只在换行边界切换，避免摘要逐字抖动。
 */
export function deriveThoughtSummary(text: string, streaming: boolean): string {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length === 0) return ''
  const picked = streaming ? lines[lines.length - 1]! : lines[0]!
  return picked.length > SUMMARY_MAX_CHARS ? `${picked.slice(0, SUMMARY_MAX_CHARS - 1)}…` : picked
}

export interface ThoughtDisclosureProps {
  text: string
  /** 正在生成：摘要跟随最新一行，展开态内容吸底。 */
  streaming?: boolean
  defaultOpen?: boolean
  durationSeconds?: number | null
  testId?: string
}

/**
 * 思考块：无边框的单行触发器 + 左轨展开区。
 * 收起态只占一行（标题 + 摘要），不再与正文抢视觉重量；
 * 展开后流式内容吸底，用户上滚即暂停跟随。
 */
export function ThoughtDisclosure({
  text,
  streaming = false,
  defaultOpen = false,
  durationSeconds = null,
  testId = 'thought-disclosure'
}: ThoughtDisclosureProps) {
  const [open, setOpen] = useState(defaultOpen)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const stickRef = useRef(true)

  useEffect(() => {
    if (!open || !streaming) return
    const el = bodyRef.current
    if (!el || !stickRef.current) return
    el.scrollTop = el.scrollHeight
  }, [open, streaming, text])

  if (text.trim().length === 0) return null
  const summary = deriveThoughtSummary(text, streaming)

  return (
    <div
      data-testid={testId}
      data-open={open ? 'true' : 'false'}
      data-streaming={streaming ? 'true' : 'false'}
      className="min-w-0"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="group flex w-full items-center gap-1.5 rounded-md py-0.5 text-left text-[length:var(--chat-text-caption)] text-chat-muted transition-colors hover:text-chat-foreground-strong focus-visible:outline-2 focus-visible:outline-chat-focus-ring cursor-pointer"
      >
        <ChevronRight
          className={`h-3 w-3 shrink-0 transition-transform ${open ? 'rotate-90' : ''}`}
          aria-hidden="true"
        />
        <Brain className={`h-3 w-3 shrink-0 ${streaming ? 'animate-pulse' : ''}`} aria-hidden="true" />
        <span className="shrink-0">{streaming ? '思考中' : '思考'}</span>
        {!streaming && durationSeconds != null && (
          <span className="shrink-0 text-fg-muted tabular-nums">· {durationSeconds}s</span>
        )}
        {!open && summary && (
          <span className="min-w-0 truncate text-fg-muted" data-testid="thought-summary">
            {summary}
          </span>
        )}
      </button>
      {open && (
        <div
          ref={bodyRef}
          onScroll={(event) => {
            const el = event.currentTarget
            stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD_PX
          }}
          className="mt-1 max-h-44 overflow-y-auto border-l-2 border-border pl-2.5 text-[length:var(--chat-text-caption)] leading-relaxed text-fg-subtle whitespace-pre-wrap break-words"
        >
          {text}
        </div>
      )}
    </div>
  )
}
