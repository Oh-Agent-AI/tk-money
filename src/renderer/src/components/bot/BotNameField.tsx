import { useEffect, useRef, useState } from 'react'
import { Pencil } from 'lucide-react'

/**
 * Bot 的名字：点一下就地编辑，回车或失焦提交到草稿（落库由「保存」统一完成），Esc 取消。
 * 提交时空名字会被丢弃，保持原值；超限等校验提示由调用方显示。
 */
export function BotNameField({
  value,
  onCommit,
  error
}: {
  value: string
  onCommit: (name: string) => void
  error: string | null
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const inputRef = useRef<HTMLInputElement | null>(null)

  // 进入编辑时聚焦并全选
  useEffect(() => {
    if (editing) inputRef.current?.select()
  }, [editing])

  const commit = (): void => {
    const trimmed = draft.trim()
    if (trimmed) onCommit(trimmed)
    setEditing(false)
  }

  return (
    <div className="space-y-1">
      <div className="text-[10px] text-slate-500">名字（点一下就能改，最多 24 个字符）</div>
      {editing ? (
        <input
          ref={inputRef}
          type="text"
          value={draft}
          maxLength={40}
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
          className="w-full rounded-lg bg-slate-950 border border-indigo-500/60 focus:border-indigo-500 px-2.5 py-1.5 text-sm font-semibold text-slate-100 focus:outline-none"
        />
      ) : (
        <button
          type="button"
          title="点击修改名字"
          onClick={() => {
            setDraft(value)
            setEditing(true)
          }}
          className="group flex items-center gap-1.5 rounded-lg px-1.5 py-1 -ml-1.5 hover:bg-slate-800/70 transition-colors cursor-pointer"
        >
          <span className="text-sm font-semibold text-slate-100">{value.trim() || '未命名'}</span>
          <Pencil className="w-3 h-3 text-slate-500 group-hover:text-indigo-300 shrink-0" />
        </button>
      )}
      {error && <p className="text-[11px] text-rose-300">{error}</p>}
    </div>
  )
}
