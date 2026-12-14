import { z } from 'zod'
import type { CostEntry, ProductionBudgetInput, Project } from '../../shared/contracts'
import { rowToCostEntry } from './rows'
import type { AdeStore } from './store'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'

const receiptSchema = z.object({
  projectId: z.string().min(1),
  taskId: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  provider: z.string().trim().min(1).max(120),
  model: z.string().trim().max(120).optional(),
  category: z.enum(['production', 'advertising', 'human_time', 'income']),
  occurredAt: z.string().datetime({ offset: true }),
  source: z.enum(['manual', 'csv']),
  evidenceRef: z.string().trim().min(1).max(500),
  amount: z.number().finite().nonnegative().nullable(),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
  amountUsd: z.number().finite().nonnegative().optional(),
  minutes: z.number().finite().positive().optional(),
  reason: z.string().trim().max(500).optional()
}).strict()

export function listActualCosts(store: AdeStore, projectId: string): CostEntry[] {
  if (!store.getProject(projectId)) throw new Error('项目不存在')
  return (store.db.prepare(
    'SELECT * FROM cost_entries WHERE project_id = ? ORDER BY COALESCE(occurred_at, created_at) DESC, rowid DESC'
  ).all(projectId) as SqlRow[]).map(rowToCostEntry)
}

export function recordActualCost(store: AdeStore, raw: unknown): CostEntry {
  const input = receiptSchema.parse(raw)
  if (!store.getProject(input.projectId)) throw new Error('项目不存在')
  const task = input.taskId ? store.getTask(input.taskId) : null
  const run = input.runId ? store.getAgentRun(input.runId) : null
  if ((input.taskId && task?.projectId !== input.projectId) || (input.runId && (!task || run?.taskId !== task.id))) {
    throw new Error('凭证的任务或执行记录不属于当前项目')
  }
  if (run && (run.status === 'running' || run.status === 'queued')) {
    throw new Error('请在执行结束后登记运行成本')
  }
  const occurredAt = new Date(input.occurredAt).toISOString()
  if (Date.parse(occurredAt) > Date.now()) throw new Error('凭证时间不能晚于当前时间')
  if (input.category === 'human_time') {
    if (!input.minutes || !input.reason || input.amount != null || input.currency || input.amountUsd != null) {
      throw new Error('人工耗时须记录分钟与原因，不填写金额')
    }
  } else {
    if (input.minutes || (input.amount != null && !input.currency) || (input.amount == null && !input.reason)) {
      throw new Error('已知金额须填写币种；金额未知须说明原因')
    }
    if (input.amountUsd != null) {
      if (input.amount == null) throw new Error('金额未知时不能填写美元折算')
      if (!input.currency) throw new Error('填写美元折算须同时填写币种')
      if (input.currency === 'USD') throw new Error('USD 凭证不需要另填美元折算')
    }
    if (input.currency) {
      // Intl validates format; supportedValuesOf prevents accidentally treating an invented label as a currency.
      if (!Intl.supportedValuesOf('currency').includes(input.currency)) throw new Error('币种代码不受支持')
    }
  }
  const amountUsd = input.currency === 'USD'
    ? input.amount
    : input.amount == null ? null : (input.amountUsd ?? null)

  return withTransaction(store, () => {
    const existing = store.db.prepare(
      'SELECT * FROM cost_entries WHERE project_id = ? AND category = ? AND provider = ? AND evidence_ref = ?'
    ).get(input.projectId, input.category, input.provider, input.evidenceRef) as SqlRow | undefined
    const prior = existing ? rowToCostEntry(existing) : null
    const sameReceipt = prior && prior.taskId === (input.taskId ?? null) &&
      prior.taskRunId === (input.runId ?? null) && prior.occurredAt === occurredAt &&
      prior.model === (input.model ?? '')
    const fillUnknown = Boolean(sameReceipt) && prior?.amount == null && input.amount != null &&
      (prior?.currency == null || prior?.currency === input.currency) && input.category !== 'human_time'
    const convertKnown = Boolean(sameReceipt) && prior?.amount != null && prior.amount === input.amount &&
      prior.currency === input.currency && prior.currency !== 'USD' && prior.amountUsd == null &&
      input.amountUsd != null && input.category !== 'human_time'
    const reconcile = fillUnknown || convertKnown
    if (prior && !reconcile) {
      if (sameReceipt && prior.amount === input.amount && prior.currency === (input.currency ?? null) &&
          prior.minutes === (input.minutes ?? null) && (prior.amountUsd ?? null) === (amountUsd ?? null)) return prior
      throw new Error('该供应商凭证已存在且内容不一致，请核对原记录')
    }
    const id = prior?.id ?? newId('cost')
    if (reconcile) {
      store.db.prepare(
        'UPDATE cost_entries SET amount = ?, amount_usd = ?, currency = ?, reason = ? WHERE id = ?'
      ).run(input.amount, amountUsd, input.currency ?? null, input.reason ?? null, id)
    } else {
      store.db.prepare(
        `INSERT INTO cost_entries (
          id, project_id, sku_id, account_track_id, task_id, run_id, provider, model, amount_usd, amount,
          currency, category, source, evidence_ref, occurred_at, minutes, reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(id, input.projectId, task?.skuId ?? null, task?.accountTrackId ?? null, task?.id ?? null,
        run?.id ?? null, input.provider, input.model ?? '', amountUsd, input.amount, input.currency ?? null,
        input.category, input.source, input.evidenceRef, occurredAt, input.minutes ?? null, input.reason ?? null, nowIso())
    }
    if (input.category === 'production' && amountUsd != null) {
      if (task) {
        store.db.prepare('UPDATE tasks SET actual_cost_usd = actual_cost_usd + ?, actual_cost_recorded = 1 WHERE id = ?').run(amountUsd, task.id)
      }
      if (run) {
        store.db.prepare('UPDATE agent_runs SET cost_usd = cost_usd + ?, actual_cost_recorded = 1 WHERE id = ?').run(amountUsd, run.id)
      }
    }
    store.recordActivity({
      projectId: input.projectId, taskId: input.taskId, accountTrackId: task?.accountTrackId,
      actor: 'user', eventType: reconcile ? 'cost_reconciled' : 'actual_cost_recorded',
      action: reconcile ? 'cost.reconcile' : 'cost.record', decision: 'allowed',
      reason: input.reason ?? input.evidenceRef,
      after: { id, category: input.category, amount: input.amount, currency: input.currency ?? null }
    })
    return rowToCostEntry(store.db.prepare('SELECT * FROM cost_entries WHERE id = ?').get(id) as SqlRow)
  })
}

export function setProductionBudget(store: AdeStore, raw: unknown): Project {
  const input: ProductionBudgetInput = z.object({
    projectId: z.string().min(1),
    dailyUsd: z.number().finite().nonnegative().nullable(),
    monthlyUsd: z.number().finite().nonnegative().nullable()
  }).strict().parse(raw)
  if ((input.dailyUsd == null) !== (input.monthlyUsd == null)) throw new Error('请填写日和月预算，或将两项都留空')
  if (input.dailyUsd != null && input.monthlyUsd != null && input.dailyUsd > input.monthlyUsd) {
    throw new Error('日预算不能高于月预算')
  }
  const current = store.getProject(input.projectId)
  if (!current) throw new Error('项目不存在')
  return withTransaction(store, () => {
    store.db.prepare(
      `UPDATE projects SET budget_daily_usd = COALESCE(?, budget_daily_usd),
       budget_monthly_usd = COALESCE(?, budget_monthly_usd), production_budget_confirmed = ?, updated_at = ?
       WHERE id = ?`
    ).run(input.dailyUsd, input.monthlyUsd, Number(input.dailyUsd != null), nowIso(), current.id)
    store.recordActivity({
      projectId: current.id, actor: 'user', action: 'budget.production_configured',
      eventType: 'production_budget_configured', decision: 'allowed',
      before: { confirmed: current.productionBudgetConfirmed, day: current.budgetDailyUsd, month: current.budgetMonthlyUsd },
      after: { confirmed: input.dailyUsd != null, day: input.dailyUsd, month: input.monthlyUsd }
    })
    return store.getProject(current.id)!
  })
}

export function hasUnreconciledProductionCost(store: AdeStore, projectId: string): boolean {
  return Boolean(store.db.prepare(
    `SELECT 1 FROM cost_entries WHERE project_id = ? AND category = 'production'
     AND amount_usd IS NULL AND COALESCE(occurred_at, created_at) LIKE ? LIMIT 1`
  ).get(projectId, new Date().toISOString().slice(0, 7) + '%'))
}
