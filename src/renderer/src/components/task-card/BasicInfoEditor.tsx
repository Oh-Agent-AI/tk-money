import { useEffect, useState, type FormEvent } from 'react'
import { Check, Loader2, Plus, Save, Trash2 } from 'lucide-react'
import type { Task, TaskPriority, TaskStatus } from '@shared/contracts'
import { platformDisplayLabel } from '@shared/platform-registry'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { ASSIGNEE_PRESETS, PRIORITY_OPTIONS, STATUS_TRANSITION_OPTIONS, TASK_STATUS_META, type InlineFeedback } from './meta'

export function BasicInfoEditor({
  task,
  onFeedback,
  onChanged
}: {
  task: Task
  onFeedback: (feedback: InlineFeedback) => void
  onChanged: () => void
}) {
  const accounts = useAdeStore((s) => s.accounts)
  const skus = useAdeStore((s) => s.skus)
  const updateTask = useAdeStore((s) => s.updateTask)
  const transitionTask = useAdeStore((s) => s.transitionTask)

  const [titleDraft, setTitleDraft] = useState(task.title)
  const [deliverableDraft, setDeliverableDraft] = useState(task.deliverable ?? '')
  const [descriptionDraft, setDescriptionDraft] = useState(task.description ?? '')
  const [assigneeDraft, setAssigneeDraft] = useState(task.assignee ?? '')
  const [priorityDraft, setPriorityDraft] = useState<TaskPriority>(task.priority)
  const [accountTrackIdDraft, setAccountTrackIdDraft] = useState(task.accountTrackId ?? '')
  const [skuIdDraft, setSkuIdDraft] = useState(task.skuId ?? '')
  const [blockedReasonDraft, setBlockedReasonDraft] = useState(task.blockedReason ?? '')
  const [savingBasics, setSavingBasics] = useState(false)
  const [transitioning, setTransitioning] = useState(false)
  const [newCriterion, setNewCriterion] = useState('')
  const [savingCriteria, setSavingCriteria] = useState(false)

  // Sync editable drafts only when switching tasks. Keying on updatedAt as
  // well would wipe in-progress edits whenever a background refresh lands a
  // new task object while the drawer is open.
  useEffect(() => {
    setTitleDraft(task.title)
    setDeliverableDraft(task.deliverable ?? '')
    setDescriptionDraft(task.description ?? '')
    setAssigneeDraft(task.assignee ?? '')
    setPriorityDraft(task.priority)
    setAccountTrackIdDraft(task.accountTrackId ?? '')
    setSkuIdDraft(task.skuId ?? '')
    setBlockedReasonDraft(task.blockedReason ?? '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task?.id])

  const basicsDirty =
    titleDraft.trim() !== task.title ||
    deliverableDraft !== (task.deliverable ?? '') ||
    descriptionDraft !== (task.description ?? '') ||
    assigneeDraft !== (task.assignee ?? '') ||
    priorityDraft !== task.priority ||
    (accountTrackIdDraft || null) !== task.accountTrackId ||
    (skuIdDraft || null) !== task.skuId ||
    (blockedReasonDraft.trim() || null) !== (task.blockedReason ?? null)

  const handleSaveBasics = async () => {
    if (!titleDraft.trim()) {
      onFeedback({ tone: 'error', text: '任务标题不能为空' })
      return
    }
    setSavingBasics(true)
    try {
      const res: unknown = await updateTask({
        taskId: task.id,
        title: titleDraft.trim(),
        deliverable: deliverableDraft.trim(),
        description: descriptionDraft,
        assignee: assigneeDraft.trim(),
        priority: priorityDraft,
        accountTrackId: accountTrackIdDraft || null,
        skuId: skuIdDraft || null,
        blockedReason: blockedReasonDraft.trim() || null,
        actor: 'user'
      })
      const storeErr = useAdeStore.getState().error
      if (res === null || storeErr) {
        onFeedback({ tone: 'error', text: storeErr || '操作失败，请检查输入与状态约束后重试' })
      } else {
        onFeedback({ tone: 'success', text: '任务基础属性已保存' })
        onChanged()
      }
    } finally {
      setSavingBasics(false)
    }
  }

  const handleClearBlockedReason = async () => {
    setSavingBasics(true)
    try {
      const res: unknown = await updateTask({
        taskId: task.id,
        blockedReason: null,
        actor: 'user'
      })
      const storeErr = useAdeStore.getState().error
      if (res === null || storeErr) {
        onFeedback({ tone: 'error', text: storeErr || '操作失败，请检查输入与状态约束后重试' })
      } else {
        onFeedback({ tone: 'success', text: '已清除阻塞标记' })
        setBlockedReasonDraft('')
        onChanged()
      }
    } finally {
      setSavingBasics(false)
    }
  }

  const handleTransitionStatus = async (toStatus: TaskStatus) => {
    if (toStatus === task.status || transitioning) return
    setTransitioning(true)
    try {
      const res: unknown = await transitionTask({
        taskId: task.id,
        toStatus,
        actor: 'user'
      })
      const storeErr = useAdeStore.getState().error
      if (res === null || storeErr) {
        onFeedback({ tone: 'error', text: storeErr || '操作失败，请检查输入与状态约束后重试' })
      } else {
        onFeedback({ tone: 'success', text: `任务状态已移动至「${TASK_STATUS_META[toStatus].label}」` })
        onChanged()
      }
    } finally {
      setTransitioning(false)
    }
  }

  const handleAddCriterion = async (e: FormEvent) => {
    e.preventDefault()
    const trimmed = newCriterion.trim()
    if (!trimmed || savingCriteria) return
    setSavingCriteria(true)
    try {
      const res: unknown = await updateTask({
        taskId: task.id,
        acceptanceCriteria: [...task.acceptanceCriteria, trimmed],
        actor: 'user'
      })
      const storeErr = useAdeStore.getState().error
      if (res === null || storeErr) {
        onFeedback({ tone: 'error', text: storeErr || '操作失败，请检查输入与状态约束后重试' })
      } else {
        onFeedback({ tone: 'success', text: '已添加验收条件' })
        setNewCriterion('')
        onChanged()
      }
    } finally {
      setSavingCriteria(false)
    }
  }

  const handleRemoveCriterion = async (index: number) => {
    if (savingCriteria) return
    setSavingCriteria(true)
    try {
      const res: unknown = await updateTask({
        taskId: task.id,
        acceptanceCriteria: task.acceptanceCriteria.filter((_, idx) => idx !== index),
        actor: 'user'
      })
      const storeErr = useAdeStore.getState().error
      if (res === null || storeErr) {
        onFeedback({ tone: 'error', text: storeErr || '操作失败，请检查输入与状态约束后重试' })
      } else {
        onFeedback({ tone: 'success', text: '已移除验收条件' })
        onChanged()
      }
    } finally {
      setSavingCriteria(false)
    }
  }

  return (
    <div className="rounded-xl bg-surface border border-border p-3 space-y-3">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h4 className="text-xs font-semibold text-foreground">交付目标与基础属性</h4>
        <div className="flex items-center gap-1.5">
          <label htmlFor="task-card-move-status" className="text-[11px] text-fg-subtle shrink-0">
            移动到
          </label>
          <select
            id="task-card-move-status"
            value={task.status}
            disabled={transitioning}
            onChange={(e) => void handleTransitionStatus(e.target.value as TaskStatus)}
            className="bg-input border border-border hover:border-border-hover rounded-md px-2 py-1 text-xs text-foreground focus:outline-none focus:border-border-hover cursor-pointer disabled:opacity-50"
          >
            {STATUS_TRANSITION_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value} className="bg-popover text-foreground">
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="space-y-1">
        <label className="text-[11px] text-fg-subtle">任务标题</label>
        <input
          type="text"
          value={titleDraft}
          onChange={(e) => setTitleDraft(e.target.value)}
          className="w-full rounded-lg bg-input border border-border focus:border-border-hover px-3 py-1.5 text-xs text-foreground focus:outline-none"
        />
      </div>

      <div className="space-y-1">
        <label className="text-[11px] text-fg-subtle">预期交付物 (Deliverable)</label>
        <textarea
          rows={2}
          value={deliverableDraft}
          onChange={(e) => setDeliverableDraft(e.target.value)}
          placeholder="例如：3 条 9:16 挂车短片 MP4 + 可编辑剪映草稿..."
          className="w-full rounded-lg bg-input border border-border focus:border-border-hover px-3 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none resize-none leading-relaxed"
        />
      </div>

      <div className="space-y-1">
        <label className="text-[11px] text-fg-subtle">任务说明</label>
        <textarea
          rows={2}
          value={descriptionDraft}
          onChange={(e) => setDescriptionDraft(e.target.value)}
          placeholder="补充上下文、执行要求或交付注意事项..."
          className="w-full rounded-lg bg-input border border-border focus:border-border-hover px-3 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none resize-none leading-relaxed"
        />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="space-y-1">
          <label htmlFor="task-card-assignee" className="text-[11px] text-fg-subtle">
            负责人 (Assignee)
          </label>
          <input
            id="task-card-assignee"
            type="text"
            list="ade-assignee-presets"
            value={assigneeDraft}
            onChange={(e) => setAssigneeDraft(e.target.value)}
            placeholder="我 / 内容运营 / 投手 / 运营负责人"
            className="w-full rounded-lg bg-input border border-border focus:border-border-hover px-2.5 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none"
          />
          <datalist id="ade-assignee-presets">
            {ASSIGNEE_PRESETS.map((preset) => (
              <option key={preset} value={preset} />
            ))}
          </datalist>
        </div>

        <div className="space-y-1">
          <label htmlFor="task-card-priority" className="text-[11px] text-fg-subtle">
            优先级
          </label>
          <select
            id="task-card-priority"
            value={priorityDraft}
            onChange={(e) => setPriorityDraft(e.target.value as TaskPriority)}
            className="w-full rounded-lg bg-input border border-border focus:border-border-hover px-2.5 py-1.5 text-xs text-foreground focus:outline-none cursor-pointer"
          >
            {PRIORITY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value} className="bg-popover text-foreground">
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1">
          <label htmlFor="task-card-account" className="text-[11px] text-fg-subtle">
            关联账号轨道
          </label>
          <select
            id="task-card-account"
            value={accountTrackIdDraft}
            onChange={(e) => setAccountTrackIdDraft(e.target.value)}
            className="w-full rounded-lg bg-input border border-border focus:border-border-hover px-2.5 py-1.5 text-xs text-foreground focus:outline-none cursor-pointer"
          >
            <option value="" className="bg-popover text-foreground">— 未绑定账号 —</option>
            {accounts.map((acc) => (
              <option key={acc.id} value={acc.id} className="bg-popover text-foreground">
                {acc.name} ({platformDisplayLabel(acc.platform, 'YT', 'TK')} · {acc.stage})
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1">
          <label htmlFor="task-card-sku" className="text-[11px] text-fg-subtle">
            关联 SKU
          </label>
          <select
            id="task-card-sku"
            value={skuIdDraft}
            onChange={(e) => setSkuIdDraft(e.target.value)}
            className="w-full rounded-lg bg-input border border-border focus:border-border-hover px-2.5 py-1.5 text-xs text-foreground focus:outline-none cursor-pointer"
          >
            <option value="" className="bg-popover text-foreground">— 未绑定 SKU —</option>
            {skus.map((sku) => (
              <option key={sku.id} value={sku.id} className="bg-popover text-foreground">
                [{sku.tier}] {sku.code} · {sku.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor="task-card-blocked" className="text-[11px] text-fg-subtle">
            阻塞原因 (Blocked Reason · 附加标记，不改变原列)
          </label>
          {(task.blockedReason || blockedReasonDraft.trim()) && (
            <button
              type="button"
              disabled={savingBasics}
              onClick={() => void handleClearBlockedReason()}
              className="text-[11px] text-warning-fg underline cursor-pointer disabled:opacity-50"
            >
              清除阻塞
            </button>
          )}
        </div>
        <input
          id="task-card-blocked"
          type="text"
          value={blockedReasonDraft}
          onChange={(e) => setBlockedReasonDraft(e.target.value)}
          placeholder="无阻塞（如需补实拍素材、待上游审批等可在此填写）"
          className={`w-full rounded-lg px-3 py-1.5 text-xs focus:outline-none border ${
            blockedReasonDraft.trim()
              ? 'bg-warning-surface border-warning-fg/30 text-warning-fg placeholder:text-warning-fg/60 focus:border-warning-fg'
              : 'bg-input border-border text-foreground placeholder:text-fg-muted focus:border-border-hover'
          }`}
        />
      </div>

      <div className="flex items-center justify-between gap-2 pt-1">
        <span className="text-[11px] text-fg-muted">
          预计费用 ${task.estimatedCostUsd.toFixed(2)} · 已登记 USD {task.actualCostRecorded ? task.actualCostUsd.toFixed(2) : '未知'}
        </span>
        <button
          type="button"
          disabled={!basicsDirty || savingBasics}
          onClick={() => void handleSaveBasics()}
          className="px-3 py-1.5 rounded-lg bg-primary text-primary-fg hover:opacity-90 disabled:bg-surface disabled:text-fg-muted text-xs font-medium flex items-center gap-1.5 transition-opacity cursor-pointer disabled:cursor-not-allowed"
        >
          {savingBasics ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
          保存基础属性
        </button>
      </div>

      <div className="pt-1 border-t border-border space-y-3">
        <h4 className="text-xs font-semibold text-foreground">验收条件 ({task.acceptanceCriteria.length})</h4>
        {task.acceptanceCriteria.length === 0 ? (
          <div className="text-xs text-fg-muted rounded-lg border border-dashed border-border px-3 py-3 text-center">
            尚未配置验收条件，建议补充画质、实拍替换、AI 披露等必检项
          </div>
        ) : (
          <ul className="space-y-1.5">
            {task.acceptanceCriteria.map((item, idx) => (
              <li
                key={`${idx}-${item}`}
                className="flex items-start justify-between gap-2 rounded-lg bg-surface border border-border px-3 py-2 text-xs text-foreground"
              >
                <div className="flex items-start gap-2 min-w-0">
                  <Check className="w-3.5 h-3.5 text-success-fg shrink-0 mt-0.5" />
                  <span className="break-words leading-relaxed">{item}</span>
                </div>
                <button
                  type="button"
                  disabled={savingCriteria}
                  onClick={() => void handleRemoveCriterion(idx)}
                  className="p-1 rounded text-fg-muted hover:text-danger-fg hover:bg-danger-surface transition-colors cursor-pointer shrink-0 disabled:opacity-40"
                  title="删除验收条件"
                  aria-label={`删除验收条件：${item}`}
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </li>
            ))}
          </ul>
        )}

        <form onSubmit={handleAddCriterion} className="flex items-center gap-2">
          <input
            type="text"
            value={newCriterion}
            onChange={(e) => setNewCriterion(e.target.value)}
            placeholder="新增验收条件（如：前 3 秒清晰展示猫爪慢回弹特写）..."
            className="flex-1 min-w-0 rounded-lg bg-input border border-border focus:border-border-hover px-3 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none"
          />
          <button
            type="submit"
            disabled={!newCriterion.trim() || savingCriteria}
            className="px-3 py-1.5 rounded-lg bg-card border border-border hover:bg-hover disabled:opacity-40 text-fg-subtle hover:text-foreground text-xs font-medium flex items-center gap-1 transition-colors cursor-pointer shrink-0"
          >
            {savingCriteria ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
            添加
          </button>
        </form>
      </div>
    </div>
  )
}
