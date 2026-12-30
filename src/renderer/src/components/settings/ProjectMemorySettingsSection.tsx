import { useEffect, useRef, useState } from 'react'
import { CircleAlert, Loader2, Pencil, Plus, Trash2 } from 'lucide-react'
import type { ProjectMemoryOverview, PromptMemoryEntry } from '@shared/contracts'
import { PROJECT_MEMORY_LIMITS } from '@shared/contracts'
import { formatDateTime } from '@renderer/components/okr/okr-helpers'
import { useBotStore } from '@renderer/store/useBotStore'
import {
  MEMORY_OMITTED_NOTE,
  isEntryCarried,
  memoryEntrySourceLabel,
  memorySummaryLine,
  sortMemoryEntries
} from '../bot/bot-memory-helpers'
import { OrganizationLearningCandidatesPanel } from './OrganizationLearningCandidatesPanel'

/** 给人看的错误文案：去掉 Electron 给 IPC 错误外面套的那层（同 Agent 会话面板） */
function errorMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  return text.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '') || '操作失败'
}

/**
 * 项目设置里的「项目共享记忆」一节（spec §6.5）：列表、新增、就地编辑、删除（删前确认）。
 * 一节顶部写明带进提示词的条数与字数，超出上限的条目置灰并写明；
 * 记忆文件写不出来时在这里显示原因，不挡增改删。
 */
export function ProjectMemorySettingsSection({ projectId }: { projectId: string }) {
  const [overview, setOverview] = useState<ProjectMemoryOverview | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [addDraft, setAddDraft] = useState('')
  const [adding, setAdding] = useState(false)
  /** 正在就地编辑的条目 id；null = 没有在编辑 */
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [savingId, setSavingId] = useState<string | null>(null)
  const [reconfirmId, setReconfirmId] = useState<string | null>(null)
  const [reconfirmNote, setReconfirmNote] = useState('')
  const [reconfirming, setReconfirming] = useState(false)
  /** 保存请求在途的标记：失焦和点「保存」会在同一帧各触发一次，state 来不及拦（spec §6.5） */
  const savingRef = useRef(false)
  /** 正在等确认删除的条目 id */
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const editInputRef = useRef<HTMLInputElement | null>(null)
  /** 对话里最后一条消息的 id：变了就重新拉列表（对话里用「记住：」存了一条时这一节也开着） */
  const lastMessageId = useBotStore((s) =>
    s.messages.length > 0 ? s.messages[s.messages.length - 1].id : null
  )
  const seenMessageIdRef = useRef(lastMessageId)

  // 挂载（或换项目）时拉一次；之后的增改删直接采用接口返回的最新 overview
  useEffect(() => {
    let cancelled = false
    setOverview(null)
    setLoadError(null)
    setActionError(null)
    setEditingId(null)
    setReconfirmId(null)
    setConfirmDeleteId(null)
    void window.ade.memory
      .list(projectId)
      .then((next) => {
        if (!cancelled) setOverview(next)
      })
      .catch((err) => {
        if (!cancelled) setLoadError(errorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [projectId])

  // 对话里来了新消息：「记住：」可能存了一条，重新拉列表；不动正在编辑的那条，拉失败也不覆盖现有列表
  useEffect(() => {
    if (seenMessageIdRef.current === lastMessageId) return
    seenMessageIdRef.current = lastMessageId
    let cancelled = false
    void window.ade.memory
      .list(projectId)
      .then((next) => {
        if (!cancelled) setOverview(next)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [projectId, lastMessageId])

  // 进入编辑时聚焦并全选（同 BotNameField 的就地编辑样式）
  useEffect(() => {
    if (editingId) editInputRef.current?.select()
  }, [editingId])

  const handleAdd = async (): Promise<void> => {
    const content = addDraft.trim()
    if (!content || adding) return
    setAdding(true)
    setActionError(null)
    try {
      const next = await window.ade.memory.add({ projectId, content })
      setOverview(next)
      setAddDraft('')
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      setAdding(false)
    }
  }

  const startEdit = (entry: PromptMemoryEntry): void => {
    setConfirmDeleteId(null)
    setEditingId(entry.id)
    setEditDraft(entry.content)
  }

  const cancelEdit = (): void => {
    setEditingId(null)
    setEditDraft('')
  }

  const saveEdit = async (): Promise<void> => {
    const id = editingId
    const content = editDraft.trim()
    if (!id || !content || savingRef.current) return
    savingRef.current = true
    setSavingId(id)
    setActionError(null)
    try {
      const next = await window.ade.memory.update({ id, content })
      setOverview(next)
      cancelEdit()
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      savingRef.current = false
      setSavingId(null)
    }
  }

  const handleDelete = async (id: string): Promise<void> => {
    setConfirmDeleteId(null)
    setActionError(null)
    try {
      const next = await window.ade.memory.remove(id)
      setOverview(next)
    } catch (err) {
      setActionError(errorMessage(err))
    }
  }

  const handleReconfirm = async (id: string): Promise<void> => {
    const note = reconfirmNote.trim()
    if (!note || reconfirming) return
    setReconfirming(true)
    setActionError(null)
    try {
      const next = await window.ade.memory.reconfirm({ id, note })
      setOverview(next)
      setReconfirmId(null)
      setReconfirmNote('')
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      setReconfirming(false)
    }
  }

  const entries = overview ? sortMemoryEntries(overview.entries) : []
  const fileError = overview?.memoryFileError ?? null

  return (
    <section
      data-testid="project-memory-section"
      className="rounded-2xl border border-border bg-card p-4 space-y-2.5"
    >
      <div className="text-sm font-semibold text-foreground">项目共享记忆</div>

      {loadError ? (
        <div className="text-[11px] text-danger-fg flex items-start gap-1.5">
          <CircleAlert className="w-3.5 h-3.5 shrink-0 mt-px" />
          <span className="min-w-0 break-words">{loadError}</span>
        </div>
      ) : !overview ? (
        <div className="text-[11px] text-fg-subtle flex items-center gap-1.5">
          <Loader2 className="w-3 h-3 animate-spin" />
          记忆加载中…
        </div>
      ) : (
        <>
          {/* 一节顶部的一行：带进提示词的条数与字数（spec §6.5 的原话） */}
          <p
            data-testid="project-memory-summary"
            className="text-[10px] text-fg-muted leading-relaxed"
          >
            {memorySummaryLine(overview)}
          </p>

          {/* 记忆文件写不出来不挡保存：在这里如实说明（spec §6.2） */}
          {fileError && (
            <p
              data-testid="project-memory-file-error"
              className="text-[11px] text-danger-fg flex items-start gap-1.5"
            >
              <CircleAlert className="w-3 h-3 shrink-0 mt-px" />
              <span className="min-w-0 break-words">项目记忆文件没有更新：{fileError}</span>
            </p>
          )}

          {/* 新增：一条一句话，最多 200 字（spec §6.1），保存时在数据库再拦一次 */}
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void handleAdd()
            }}
            className="space-y-1"
          >
            <div className="flex items-center gap-1.5">
              <input
                data-testid="project-memory-add-input"
                type="text"
                value={addDraft}
                maxLength={PROJECT_MEMORY_LIMITS.entryChars}
                onChange={(e) => setAddDraft(e.target.value)}
                placeholder="新增一条记忆，如：这个客户不要用 AI 口播"
                className="flex-1 min-w-0 rounded-lg bg-input border border-border focus:border-border-hover px-2.5 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none"
              />
              <button
                type="submit"
                data-testid="project-memory-add-submit"
                disabled={adding || !addDraft.trim()}
                className="px-2.5 py-1.5 rounded-lg bg-surface border border-border text-xs text-foreground hover:border-border-hover flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed shrink-0"
              >
                {adding ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Plus className="w-3 h-3" />
                )}
                添加
              </button>
            </div>
            <div className="text-right text-[10px] font-mono text-fg-muted">
              {addDraft.length} / {PROJECT_MEMORY_LIMITS.entryChars}
            </div>
          </form>

          {/* 列表：创建时间从新到旧 */}
          {entries.length === 0 ? (
            <p className="text-[11px] text-fg-muted leading-relaxed">
              暂无记忆。在这里添加，或在对话里以「记住：」开头发一条消息。
            </p>
          ) : (
            <div className="space-y-1.5">
              {entries.map((entry) => {
                if (confirmDeleteId === entry.id) {
                  // 删除要确认一次（同会话列表的确认样式）：删了没有撤销
                  return (
                    <div
                      key={entry.id}
                      className="px-2.5 py-2 rounded-lg bg-hover text-[11px] text-fg-subtle"
                    >
                      <div>删除这条记忆？</div>
                      <div className="mt-1.5 flex gap-1.5">
                        <button
                          type="button"
                          onClick={() => void handleDelete(entry.id)}
                          className="px-2 py-0.5 rounded-md bg-danger-surface border border-danger-fg/40 text-danger-fg cursor-pointer"
                        >
                          删除
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="px-2 py-0.5 rounded-md border border-border text-fg-subtle hover:bg-hover cursor-pointer"
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  )
                }
                if (editingId === entry.id) {
                  return (
                    <div
                      key={entry.id}
                      className="rounded-lg border border-border-hover bg-surface px-2.5 py-2 space-y-1"
                    >
                      <input
                        ref={editInputRef}
                        data-testid="project-memory-entry-input"
                        type="text"
                        value={editDraft}
                        maxLength={PROJECT_MEMORY_LIMITS.entryChars}
                        onChange={(e) => setEditDraft(e.target.value)}
                        onBlur={() => void saveEdit()}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            void saveEdit()
                          } else if (e.key === 'Escape') {
                            e.preventDefault()
                            cancelEdit()
                          }
                        }}
                        className="w-full rounded-md bg-input border border-border px-2 py-1 text-xs text-foreground focus:outline-none"
                      />
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10px] font-mono text-fg-muted">
                          {editDraft.length} / {PROJECT_MEMORY_LIMITS.entryChars}
                        </span>
                        <button
                          type="button"
                          data-testid="project-memory-entry-save"
                          disabled={savingId === entry.id || !editDraft.trim()}
                          onClick={() => void saveEdit()}
                          className="px-2 py-0.5 rounded-md bg-primary text-primary-fg text-[10px] font-medium flex items-center gap-1 transition-opacity cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
                        >
                          {savingId === entry.id && <Loader2 className="w-3 h-3 animate-spin" />}
                          保存
                        </button>
                      </div>
                    </div>
                  )
                }
                const carried = isEntryCarried(entry)
                return (
                  <div
                    key={entry.id}
                    data-testid="project-memory-entry"
                    data-in-prompt={String(carried)}
                    data-id={entry.id}
                    className={`group rounded-lg border border-border bg-surface px-2.5 py-2 space-y-1 ${
                      carried ? '' : 'opacity-55'
                    }`}
                  >
                    <p
                      className={`text-xs leading-relaxed whitespace-pre-wrap break-words ${
                        carried ? 'text-foreground' : 'text-fg-muted'
                      }`}
                    >
                      {entry.content}
                    </p>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] text-fg-muted min-w-0">
                        {memoryEntrySourceLabel(entry)} · {formatDateTime(entry.createdAt)}
                        {!carried && (
                          <span className="text-warning-fg"> · {MEMORY_OMITTED_NOTE}</span>
                        )}
                      </span>
                      <span className="flex items-center gap-1 shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                        {entry.source === 'retro' && !entry.approvedContentHash && (
                          <button
                            type="button"
                            data-testid="project-memory-entry-reconfirm"
                            title="确认此修改为新版本"
                            onClick={() => {
                              cancelEdit()
                              setConfirmDeleteId(null)
                              setReconfirmId(entry.id)
                              setReconfirmNote('')
                            }}
                            className="px-1.5 h-5 rounded-md text-warning-fg hover:bg-hover text-[10px] cursor-pointer"
                          >
                            确认新版本
                          </button>
                        )}
                        <button
                          type="button"
                          data-testid="project-memory-entry-edit"
                          title="编辑这条记忆"
                          onClick={() => startEdit(entry)}
                          className="w-5 h-5 rounded-md text-fg-subtle hover:text-foreground hover:bg-hover flex items-center justify-center cursor-pointer"
                        >
                          <Pencil className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          data-testid="project-memory-entry-delete"
                          title="删除这条记忆"
                          onClick={() => {
                            cancelEdit()
                            setConfirmDeleteId(entry.id)
                          }}
                          className="w-5 h-5 rounded-md text-fg-subtle hover:text-danger-fg hover:bg-hover flex items-center justify-center cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </span>
                    </div>
                    {reconfirmId === entry.id && (
                      <div className="flex items-center gap-1.5 pt-1">
                        <input
                          data-testid="project-memory-reconfirm-note"
                          type="text"
                          value={reconfirmNote}
                          onChange={(e) => setReconfirmNote(e.target.value)}
                          placeholder="填写确认新版本的说明（必填）"
                          className="flex-1 min-w-0 rounded-md bg-input border border-border px-2 py-1 text-[11px] text-foreground focus:outline-none"
                        />
                        <button
                          type="button"
                          data-testid="project-memory-reconfirm-submit"
                          disabled={reconfirming || !reconfirmNote.trim()}
                          onClick={() => void handleReconfirm(entry.id)}
                          className="px-2 py-1 rounded-md bg-primary text-primary-fg text-[10px] font-medium disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer"
                        >
                          确认
                        </button>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}

          {actionError && (
            <div className="text-[11px] text-danger-fg flex items-start gap-1.5">
              <CircleAlert className="w-3 h-3 shrink-0 mt-px" />
              <span className="min-w-0 break-words">{actionError}</span>
            </div>
          )}

          <OrganizationLearningCandidatesPanel
            projectId={projectId}
            onMemoryChanged={() => {
              void window.ade.memory
                .list(projectId)
                .then((next) => setOverview(next))
                .catch(() => undefined)
            }}
          />
        </>
      )}
    </section>
  )
}
