import { useEffect, useRef, useState } from 'react'
import { Pencil } from 'lucide-react'

export function MemberNameField({
  value,
  onCommit,
  error,
  maxLength = 24,
  label,
  showCount = false,
  disabled = false,
  allowEmptyCommit = false
}: {
  value: string
  onCommit: (name: string) => void
  error: string | null
  maxLength?: number
  label?: string
  showCount?: boolean
  disabled?: boolean
  allowEmptyCommit?: boolean
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (editing) inputRef.current?.select()
  }, [editing])

  const commit = (): void => {
    const trimmed = draft.trim()
    if (trimmed || allowEmptyCommit) onCommit(allowEmptyCommit ? draft : trimmed)
    setEditing(false)
  }

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-[10px] text-fg-muted">
        <span>{label ?? `名字（点一下就能改，最多 ${maxLength} 个字符）`}</span>
        {showCount && (
          <span className={`font-mono ${error ? 'text-danger-fg' : ''}`}>
            {[...value].length} / {maxLength}
          </span>
        )}
      </div>
      {editing ? (
        <input
          ref={inputRef}
          type="text"
          data-testid="member-name-input"
          value={draft}
          maxLength={Math.max(40, maxLength)}
          aria-label="名字"
          disabled={disabled}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              commit()
            } else if (e.key === 'Escape') {
              e.preventDefault()
              setEditing(false)
            }
          }}
          className="w-full rounded-lg bg-input border border-border-hover focus:border-border-hover px-2.5 py-1.5 text-sm font-semibold text-foreground focus:outline-none disabled:opacity-60"
        />
      ) : (
        <button
          type="button"
          data-testid="member-name-button"
          title={disabled ? undefined : '点击修改名字'}
          disabled={disabled}
          onClick={() => {
            setDraft(value)
            setEditing(true)
          }}
          className="group flex items-center gap-1.5 rounded-lg px-1.5 py-1 -ml-1.5 hover:bg-hover transition-colors cursor-pointer disabled:cursor-not-allowed disabled:hover:bg-transparent"
        >
          <span className="text-sm font-semibold text-foreground">{value.trim() || '未命名'}</span>
          {!disabled && <Pencil className="w-3 h-3 text-fg-muted group-hover:text-foreground shrink-0" />}
        </button>
      )}
      {error && <p className="text-[11px] text-danger-fg">{error}</p>}
    </div>
  )
}
