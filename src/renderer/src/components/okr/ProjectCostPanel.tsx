import { useEffect, useState, type FormEvent } from 'react'
import type {
  ActualCostCategory,
  CostEntry,
  ProductionReservation,
  ProductionReservationStatus,
  Project
} from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { RELEASE_ACTION_LABELS, reservationReleaseAction } from '@renderer/lib/reservation-reconciliation'

const categoryLabels: Record<ActualCostCategory, string> = {
  production: '生产成本',
  advertising: '广告花费',
  human_time: '人工耗时',
  income: '收入'
}

const reservationStatusLabels: Record<ProductionReservationStatus, string> = {
  reserved: '已预占/执行中',
  settled: '已结算',
  released: '已释放（未扣费）',
  expired: '已过期（待对账）'
}

const field = 'block w-full rounded border border-border bg-input px-2 py-1.5 text-xs text-foreground'
const button = 'rounded border border-border px-3 py-1.5 text-xs text-foreground hover:bg-hover disabled:opacity-50'

export function ProjectCostPanel({ project }: { project: Project }) {
  const [rows, setRows] = useState<CostEntry[]>([])
  const [reservations, setReservations] = useState<ProductionReservation[]>([])
  const [reservationAction, setReservationAction] = useState('')
  const [category, setCategory] = useState<ActualCostCategory>('production')
  const [taskId, setTaskId] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const tasks = useAdeStore((store) => store.tasks)
  const runs = useAdeStore((store) => store.taskRunsByTaskId[taskId])
  const loadTaskRuns = useAdeStore((store) => store.loadTaskRuns)
  const { id } = project

  useEffect(() => {
    let current = true
    Promise.all([window.ade.projects.listCosts(id), window.ade.projects.listReservations(id)]).then(
      ([entries, reservationRows]) => {
        if (!current) return
        setRows(entries)
        setReservations(reservationRows)
      },
      (error: unknown) => { if (current) setMessage(error instanceof Error ? error.message : String(error)) }
    )
    return () => { current = false }
  }, [id])

  async function refreshCostData(): Promise<void> {
    const [entries, reservationRows] = await Promise.all([
      window.ade.projects.listCosts(id),
      window.ade.projects.listReservations(id)
    ])
    setRows(entries)
    setReservations(reservationRows)
  }

  async function submitRelease(
    event: FormEvent<HTMLFormElement>,
    reservation: ProductionReservation
  ): Promise<void> {
    event.preventDefault()
    const releaseAction = reservationReleaseAction(reservation)
    // 没有可用的释放入口（已绑定凭证、已结算、已释放）时表单不会出现；真到了这里也不发请求
    if (!releaseAction) {
      setMessage('该预占只能按实际金额结算，不能释放')
      return
    }
    const reason = String(new FormData(event.currentTarget).get('reason') ?? '').trim()
    if (!reason) {
      setMessage(releaseAction === 'confirm_not_charged' ? '释放过期预占必须填写核实说明' : '释放预占必须填写原因')
      return
    }
    setBusy(true)
    setMessage('')
    try {
      await window.ade.projects.releaseReservation(
        reservation.id,
        reason,
        releaseAction === 'confirm_not_charged' ? { confirmNotCharged: true } : undefined
      )
      await refreshCostData()
      setReservationAction('')
      setMessage(RELEASE_ACTION_LABELS[releaseAction].done)
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  async function submitSettle(
    event: FormEvent<HTMLFormElement>,
    reservation: ProductionReservation
  ): Promise<void> {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const amountUsd = Number(String(data.get('amount') ?? ''))
    const reason = String(data.get('reason') ?? '').trim()
    if (!Number.isFinite(amountUsd) || amountUsd < 0) {
      setMessage('人工结算金额必须是非负的 USD 金额')
      return
    }
    if (!reason) {
      setMessage('人工结算必须填写原因')
      return
    }
    setBusy(true)
    setMessage('')
    try {
      await window.ade.projects.settleReservation(reservation.id, amountUsd, reason)
      await refreshCostData()
      setReservationAction('')
      setMessage('已按确认的实际 USD 金额结算')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (taskId) void loadTaskRuns(taskId)
  }, [taskId, loadTaskRuns])

  async function saveBudget(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const daily = String(data.get('daily') ?? '').trim()
    const monthly = String(data.get('monthly') ?? '').trim()
    setBusy(true)
    setMessage('')
    try {
      const updated = await window.ade.projects.setProductionBudget({
        projectId: id, dailyUsd: daily ? Number(daily) : null, monthlyUsd: monthly ? Number(monthly) : null
      })
      useAdeStore.setState((state) => ({
        projects: state.projects.map((item) => item.id === updated.id ? updated : item)
      }))
      setMessage(updated.productionBudgetConfirmed ? '已保存生产预算' : '已撤销生产预算授权')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  async function saveReceipt(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    const value = (name: string) => String(data.get(name) ?? '').trim()
    setBusy(true)
    setMessage('')
    try {
      await window.ade.projects.recordCost({
        projectId: id, taskId: taskId || undefined, runId: value('run') || undefined,
        category, source: 'manual', provider: value('provider'), model: value('model') || undefined,
        amount: value('amount') ? Number(value('amount')) : null,
        currency: value('currency') || undefined, minutes: value('minutes') ? Number(value('minutes')) : undefined,
        amountUsd: value('amountUsd') ? Number(value('amountUsd')) : undefined,
        occurredAt: new Date(value('occurred')).toISOString(),
        evidenceRef: value('evidence'), reservationId: value('reservation') || undefined, reason: value('reason') || undefined
      })
      await refreshCostData()
      form.reset()
      setMessage('已保存凭证')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const activeReservations = reservations.filter((reservation) => reservation.status === 'reserved')
  const pendingReconciliation = reservations.filter(
    (reservation) => reservation.receipt != null && reservation.receipt.amountUsd == null
  )

  return (
    <section className="rounded-xl border border-border bg-card p-4 space-y-3 text-xs">
      <h3 className="font-semibold text-foreground">真实成本与预算</h3>
      <details>
        <summary className="cursor-pointer">
          生产预算{project.productionBudgetConfirmed
            ? project.budgetDailyUsd === 0 || project.budgetMonthlyUsd === 0 ? '：禁止付费' : '：已确认'
            : '：未授权'}
        </summary>
        <form onSubmit={(event) => void saveBudget(event)} className="mt-2 space-y-2">
          <p className="text-fg-subtle">USD。两项留空撤销授权，任一填 0 禁止新付费。广告自动投放关闭。</p>
          <div className="grid grid-cols-2 gap-2">
            <label>每日上限<input className={field} name="daily" type="number" min={0} step="0.01"
              defaultValue={project.productionBudgetConfirmed ? project.budgetDailyUsd : undefined} /></label>
            <label>每月上限<input className={field} name="monthly" type="number" min={0} step="0.01"
              defaultValue={project.productionBudgetConfirmed ? project.budgetMonthlyUsd : undefined} /></label>
          </div>
          <button className={button} disabled={busy}>保存预算授权</button>
        </form>
      </details>
      <details>
        <summary className="cursor-pointer">登记已发生的凭证</summary>
        <form onSubmit={(event) => void saveReceipt(event)} className="mt-2 space-y-2">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <label>分类<select className={field} value={category}
              onChange={(event) => setCategory(event.target.value as ActualCostCategory)}>
              {Object.entries(categoryLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select></label>
            <label>发生时间<input className={field} type="datetime-local" name="occurred" required /></label>
            <label>供应商或人工步骤<input className={field} name="provider" required maxLength={120} /></label>
            <label>凭证编号或链接<input className={field} name="evidence" required maxLength={500} /></label>
            {category === 'production' && (
              <label>费用预占 ID（可选）<input className={field} name="reservation" /></label>
            )}
            {category === 'human_time' ? (
              <label>实际分钟<input className={field} type="number" name="minutes" required min="0.01" step="any" /></label>
            ) : (
              <>
                <label>金额<input className={field} name="amount" type="number" min={0} step="any" placeholder="未知时留空" /></label>
                <label>币种代码<input className={field} name="currency" maxLength={3} placeholder="USD、CNY" /></label>
                <label>美元折算（补录非 USD 凭证时填）<input className={field} name="amountUsd" type="number" min={0} step="any" placeholder="CNY 等凭证用于预算时填写" /></label>
                <label>模型（可选）<input className={field} name="model" maxLength={120} /></label>
              </>
            )}
            <label>{category === 'human_time' ? '耗时原因' : '说明（金额未知时必填）'}
              <input className={field} name="reason" maxLength={500} required={category === 'human_time'} />
            </label>
            <label>关联任务（可选）<select className={field} value={taskId} onChange={(event) => setTaskId(event.target.value)}>
              <option value="">不关联任务</option>
              {tasks.filter((task) => task.projectId === id).map((task) => <option key={task.id} value={task.id}>{task.title}</option>)}
            </select></label>
            {taskId && <label>关联运行（可选）<select className={field} name="run" key={taskId}>
              <option value="">不关联运行</option>
              {runs?.filter((run) => run.status !== 'running' && run.status !== 'queued').map((run) => <option key={run.id} value={run.id}>{run.startedAt} · {run.status}</option>)}
            </select></label>}
          </div>
          <button className={button} disabled={busy}>保存凭证</button>
        </form>
      </details>
      {message && <p role="status" className="break-words">{message}</p>}
      <details open={activeReservations.length > 0 || pendingReconciliation.length > 0}>
        <summary className="cursor-pointer">
          生产费用预占与待对账（共 {reservations.length} 条 · 活跃预占 {activeReservations.length} · 待对账 {pendingReconciliation.length}）
        </summary>
        {reservations.length === 0 ? <p className="mt-2 text-fg-subtle">暂无生产费用预占记录</p> : (
          <ul className="mt-2 space-y-2">
            {reservations.map((reservation) => (
              <ReservationRecord
                key={reservation.id}
                reservation={reservation}
                action={reservationAction}
                busy={busy}
                onToggleAction={setReservationAction}
                onRelease={(event, target) => void submitRelease(event, target)}
                onSettle={(event, target) => void submitSettle(event, target)}
              />
            ))}
          </ul>
        )}
      </details>
      {rows.length === 0 ? <p className="text-fg-subtle">暂无实际凭证</p> : (
        <details>
          <summary className="cursor-pointer">凭证记录（{rows.length} 条）</summary>
          <ul className="mt-2 space-y-2">
            {rows.map((entry) => (
              <li key={entry.id} className="border-t border-border pt-2">
                <p>{categoryLabels[entry.category]} · {entry.provider} · {
                  entry.minutes != null ? `${entry.minutes} 分钟` :
                    entry.amount == null ? '金额待对账' : `${entry.amount} ${entry.currency}${
                      entry.currency && entry.currency !== 'USD'
                        ? entry.amountUsd == null ? '（未折算 USD）' : `（折合 ${entry.amountUsd} USD）`
                        : ''}`
                }</p>
                {entry.reservationId && (
                  <p className="break-all text-fg-subtle">
                    {entry.reservationId} · 预占 {entry.reservedCostUsd} USD · {entry.reconciliationStatus === 'pending' ? '待对账' : '已对账'}
                  </p>
                )}
                <p className="break-all text-fg-subtle">{new Date(entry.occurredAt).toLocaleString()} · {entry.evidenceRef ?? '历史来源未知'}</p>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  )
}

export interface ReservationRecordProps {
  reservation: ProductionReservation
  /** 当前展开的动作表单：`release:<预占 ID>`、`settle:<预占 ID>` 或空。 */
  action: string
  busy: boolean
  onToggleAction: (action: string) => void
  onRelease: (event: FormEvent<HTMLFormElement>, reservation: ProductionReservation) => void
  onSettle: (event: FormEvent<HTMLFormElement>, reservation: ProductionReservation) => void
}

/**
 * 一条生产费用预占及其对账动作。释放入口按状态与是否绑定凭证决定（见 reservationReleaseAction）：
 * 已绑定真实凭证的只能结算；已过期的要先向供应商核实未扣费才能释放。
 */
export function ReservationRecord({ reservation, action, busy, onToggleAction, onRelease, onSettle }: ReservationRecordProps) {
  const releaseAction = reservationReleaseAction(reservation)
  const releaseForm = `release:${reservation.id}`
  const settleForm = `settle:${reservation.id}`
  return (
    <li
      className="border-t border-border pt-2"
      data-testid="reservation-record"
      data-status={reservation.status}
      data-receipt-bound={reservation.receiptId ? 'true' : 'false'}
    >
      <p>
        {reservationStatusLabels[reservation.status]} · {reservation.provider} · 上限 $
        {reservation.maxUsd}
        {reservation.estimateUsd != null ? ` · 预估 $${reservation.estimateUsd}` : ''}
      </p>
      <p className="break-all text-fg-subtle">预占 {reservation.id} · {reservation.toolName}</p>
      <p className="break-all text-fg-subtle">业务键 {reservation.operationKey}</p>
      <p className="break-all text-fg-subtle">
        创建 {new Date(reservation.createdAt).toLocaleString()} · 到期 {new Date(reservation.expiresAt).toLocaleString()}
        {reservation.resolvedAt ? ` · 处理 ${new Date(reservation.resolvedAt).toLocaleString()}` : ''}
      </p>
      {(reservation.taskId || reservation.runId) && (
        <p className="break-all text-fg-subtle">
          {reservation.taskId ? `任务 ${reservation.taskId}` : ''}
          {reservation.runId ? ` · 运行 ${reservation.runId}` : ''}
        </p>
      )}
      {reservation.releaseReason && (
        <p className="break-all text-fg-subtle">原因：{reservation.releaseReason}</p>
      )}
      {reservation.receipt && (
        <p className="break-all text-fg-subtle">
          凭证 {reservation.receipt.evidenceRef ?? reservation.receipt.id} · {
            reservation.receipt.amountUsd != null
              ? `实际 $${reservation.receipt.amountUsd} USD`
              : reservation.receipt.amount != null
                ? `${reservation.receipt.amount} ${reservation.receipt.currency ?? ''} · 未折算 USD，待对账`
                : '金额未知，待对账'
          }
        </p>
      )}
      {reservation.status !== 'settled' && (
        <div className="mt-1 space-y-1">
          <div className="flex gap-2">
            {/* 已绑定真实凭证的预占没有释放入口：供应商已经回执，只能按实际金额结算 */}
            {releaseAction && (
              <button className={button} disabled={busy} onClick={() => onToggleAction(action === releaseForm ? '' : releaseForm)}>
                {RELEASE_ACTION_LABELS[releaseAction].button}
              </button>
            )}
            <button className={button} disabled={busy} onClick={() => onToggleAction(action === settleForm ? '' : settleForm)}>
              人工结算
            </button>
          </div>
          {action === releaseForm && releaseAction && (
            <form onSubmit={(event) => onRelease(event, reservation)} className="space-y-1">
              {releaseAction === 'confirm_not_charged' && (
                <p className="text-fg-subtle">
                  这笔预占已过期，结果未知。释放前请先向供应商核实：这笔调用没有执行、没有扣费。释放后同一业务键可以重新预占。
                </p>
              )}
              <input
                className={field} name="reason" required maxLength={500}
                placeholder={RELEASE_ACTION_LABELS[releaseAction].placeholder}
              />
              <button className={button} disabled={busy}>确认释放</button>
            </form>
          )}
          {action === settleForm && (
            <form onSubmit={(event) => onSettle(event, reservation)} className="space-y-1">
              <input
                className={field} name="amount" type="number" min="0" step="any" required
                defaultValue={reservation.receipt?.amountUsd ?? reservation.maxUsd}
                placeholder="人工确认的实际 USD 金额"
              />
              <input
                className={field} name="reason" required maxLength={500}
                placeholder="人工结算原因（必填；按确认金额登记 USD 凭证）"
              />
              <button className={button} disabled={busy}>确认结算</button>
            </form>
          )}
        </div>
      )}
    </li>
  )
}
