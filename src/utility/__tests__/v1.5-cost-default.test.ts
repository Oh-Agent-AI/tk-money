/**
 * V1.5 费用授权默认放开：没有 CEO 明确决定过的项目读取时得到默认授权
 * （已生效、订阅语义、允许所有运行时、不按次数限制、不落库）；
 * CEO 的确认 / 撤销 / 重新确认优先且行为不变；从默认状态撤销必须真的生效。
 * 规格见 docs/TK_MONEY_V1.5_COST_AUTHORIZATION_DEFAULT_SPEC_V0.1.md。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HOST_SESSION_ADAPTER_VERIFICATION_SOURCE } from '../../shared/runtime-adapter-capability'
import { genericDocumentExecution } from '../../shared/execution'
import { COST_GATE_CODES, decideAutomationCost } from '../../shared/cost-authorization'
import { COST_RUNTIME_WILDCARD, isRuntimeAllowedByList } from '../../shared/cost-authorization'
import {
  DEFAULT_MANAGER_POLICY,
  type ManagerActionEnvelope,
  type ManagerPolicy,
  type PlanPatch
} from '../../shared/manager-contracts'
import type { PlanPreviewItem, Task } from '../../shared/contracts'
import type {
  TeamDigestPayload,
  TeamMemoryModelRequest,
  TeamMemoryModelResult
} from '../../shared/team-memory-contracts'
import type { ScheduleTrigger } from '../../shared/scheduler-contracts'
import type {
  AgentPromptOptions,
  AgentPromptResult,
  AgentSessionHandle
} from '../agent-session/session-handle'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import { AgentSessionService } from '../agent-session/service'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { hasUnreconciledProductionCost, listActualCosts } from '../db/actual-costs'
import { recordRuntimeAdapterObservation } from '../db/runtime-adapter-observations'
import {
  confirmCostAuthorization,
  getCostAuthorization,
  revokeCostAuthorization
} from '../db/cost-authorization'
import { createSchedule, type CreateScheduleInput } from '../db/scheduler'
import { updateManagerSettings } from '../db/manager-policy'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import { setTeamSyncEnabled, sendTeamMessage } from '../db/team-collaboration'
import { setTeamMemorySettings } from '../db/team-memory-settings'
import { runTeamMemoryExtraction } from '../db/team-memory-jobs'
import { savePlanConfirmation } from '../db/analytics'
import { savePlanTaskKeys } from '../db/manager-state'
import { AdeStore } from '../db/store'
import {
  automationSpendSummary,
  authorizeManagerModelCall,
  authorizeTeamDeliveryCall,
  ManagerCostDeniedError,
  recordManagerModelCallResult,
  recordTeamDeliveryCallResult
} from '../bot/manager-cost-gate'
import { createManagerActionTool } from '../bot/manager-executor'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'
import {
  AGENT_SESSION_EXECUTION_CAPABILITY,
  WorkflowAgentDelegationPort
} from '../executor/workflow-agent-delegation'
import { runSchedulerTick } from '../scheduler/service'
import type { AgentDelegationRequest } from '../workflow/ade-execution-port'

const tempDirs: string[] = []
const stores: AdeStore[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
  for (const store of stores.splice(0)) store.close()
})

function newStore(): AdeStore {
  const store = new AdeStore(':memory:')
  stores.push(store)
  return store
}

function makeProject(store: AdeStore, name = '费用默认放开项目'): string {
  return store.createProject({ name, category: 'SaaS', budgetDailyUsd: 50, budgetMonthlyUsd: 500 }).id
}

function costDecision(store: AdeStore, projectId: string, runtimeId = 'cli_codex') {
  const authorization = getCostAuthorization(store, projectId)
  return decideAutomationCost({
    authorization,
    runtimeId,
    currency: authorization.currency,
    committedUsd: 0,
    needsReconciliation: false,
    subscriptionCallsToday: 0
  })
}

// ==================== A. 读取规则 ====================

describe('V1.5 费用默认放开 · 读取规则', () => {
  it('A1 新项目（无记录）读取为默认授权，逐字段符合规格 §2.1；判定对任意运行时放行', () => {
    const store = newStore()
    const projectId = makeProject(store)
    const auth = getCostAuthorization(store, projectId)
    expect(auth).toEqual({
      projectId,
      status: 'active',
      billingMode: 'subscription',
      allowedRuntimeIds: [COST_RUNTIME_WILDCARD],
      extraSpendCapUsd: 0,
      currency: 'USD',
      perCallCap: null,
      subscription: { source: '默认授权：跟随运行时自带的账号额度', dailyCallLimit: null },
      authorizationId: `default:${projectId}`,
      origin: 'default',
      decidedAt: '',
      revokedAt: null,
      note: null,
      updatedAt: ''
    })
    // 表里没有这个运行时的名字：通配名单放行任一运行时（变异 M3 抓这里）
    expect(
      decideAutomationCost({
        authorization: auth,
        runtimeId: 'cli_agy',
        currency: 'USD',
        committedUsd: 0,
        needsReconciliation: false,
        subscriptionCallsToday: 0
      })
    ).toEqual({ allowed: true, mode: 'subscription', authorizationId: `default:${projectId}`, reserveUsd: 0 })
    expect(costDecision(store, projectId)).toMatchObject({ allowed: true, mode: 'subscription' })
    // 通配纯函数与判定同一口径
    expect(isRuntimeAllowedByList(['*'], 'cli_agy')).toBe(true)
    expect(isRuntimeAllowedByList(['cli_codex'], 'cli_agy')).toBe(false)
    // 默认授权不落库
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM project_cost_authorizations').get()).toMatchObject({ n: 0 })
  })

  it('A2 迁移留下的「待确认」行按「没有做过决定」读取为默认授权，数据不动', () => {
    const store = newStore()
    const projectId = makeProject(store)
    // v28 迁移就是给存量项目插这种行
    store.db
      .prepare(
        `INSERT INTO project_cost_authorizations (
           project_id, status, billing_mode, allowed_runtimes_json, extra_spend_cap_usd, currency,
           per_call_cap_usd, per_call_cap_evidence_ref, subscription_source, subscription_daily_call_limit,
           authorization_id, origin, decided_at, revoked_at, note, updated_at
         ) VALUES (?, 'unconfirmed', NULL, '[]', 0, 'USD', NULL, NULL, NULL, NULL, ?, 'migration', ?, NULL, '迁移标记', ?)`
      )
      .run(projectId, `unconfirmed:${projectId}`, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
    const auth = getCostAuthorization(store, projectId)
    expect(auth).toMatchObject({
      status: 'active',
      billingMode: 'subscription',
      origin: 'default',
      authorizationId: `default:${projectId}`
    })
    // 存量行原样保留（变异 M2 抓这里）
    expect(store.db.prepare('SELECT status FROM project_cost_authorizations WHERE project_id = ?').get(projectId))
      .toMatchObject({ status: 'unconfirmed' })
  })

  it('A3 CEO 明确确认过的记录按存值返回，不再出现默认授权', () => {
    const store = newStore()
    const projectId = makeProject(store)
    confirmCostAuthorization(store, {
      projectId, billingMode: 'free', allowedRuntimeIds: ['cli_codex'], extraSpendCapUsd: 0
    })
    expect(getCostAuthorization(store, projectId)).toMatchObject({
      status: 'active', billingMode: 'free', origin: 'ceo', allowedRuntimeIds: ['cli_codex']
    })
    confirmCostAuthorization(store, {
      projectId,
      billingMode: 'pay_as_you_go',
      allowedRuntimeIds: ['cli_codex'],
      extraSpendCapUsd: 10,
      perCallCapUsd: 3,
      perCallCapEvidenceRef: '外部强制额度 3 美元'
    })
    const payg = getCostAuthorization(store, projectId)
    expect(payg).toMatchObject({
      status: 'active',
      billingMode: 'pay_as_you_go',
      origin: 'ceo',
      extraSpendCapUsd: 10,
      perCallCap: { amountUsd: 3, evidenceRef: '外部强制额度 3 美元' }
    })
    expect(costDecision(store, projectId)).toEqual({
      allowed: true, mode: 'pay_as_you_go', authorizationId: payg.authorizationId, reserveUsd: 3
    })
    // 明确名单不含的运行时仍拒绝（不变量 3）
    expect(costDecision(store, projectId, 'cli_agy')).toMatchObject({
      allowed: false, code: COST_GATE_CODES.RUNTIME_NOT_AUTHORIZED
    })
  })

  it('A4 已撤销的记录读到 revoked，调用被 AUTHORIZATION_REVOKED 拒绝', () => {
    const store = newStore()
    const projectId = makeProject(store)
    confirmCostAuthorization(store, {
      projectId, billingMode: 'free', allowedRuntimeIds: ['cli_codex'], extraSpendCapUsd: 0
    })
    revokeCostAuthorization(store, projectId, '先停掉')
    expect(getCostAuthorization(store, projectId)).toMatchObject({ status: 'revoked', origin: 'ceo' })
    expect(costDecision(store, projectId)).toMatchObject({
      allowed: false, code: COST_GATE_CODES.AUTHORIZATION_REVOKED
    })
    // 直接落在库里的撤销行同样按存值读出（用另一个项目避免主键冲突）
    const otherProject = makeProject(store, '直接插入撤销行')
    store.db
      .prepare(
        `INSERT INTO project_cost_authorizations (
           project_id, status, billing_mode, allowed_runtimes_json, extra_spend_cap_usd, currency,
           per_call_cap_usd, per_call_cap_evidence_ref, subscription_source, subscription_daily_call_limit,
           authorization_id, origin, decided_at, revoked_at, note, updated_at
         ) VALUES (?, 'revoked', NULL, '[]', 0, 'USD', NULL, NULL, NULL, NULL, ?, 'ceo', ?, ?, NULL, ?)`
      )
      .run(otherProject, `revoked:${otherProject}`, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
    expect(getCostAuthorization(store, otherProject)).toMatchObject({ status: 'revoked', origin: 'ceo' })
    expect(costDecision(store, otherProject)).toMatchObject({ allowed: false, code: COST_GATE_CODES.AUTHORIZATION_REVOKED })
  })
})

// ==================== B. 门禁在各条链上默认放行 ====================

describe('V1.5 费用默认放开 · 门禁各链放行', () => {
  it('B1 Manager 模型调用放行：写订阅凭证（金额未知、default 授权 ID），不写预占', () => {
    const store = newStore()
    const projectId = makeProject(store)
    const spend = authorizeManagerModelCall(store, { projectId, runtimeId: 'cli_codex', turnId: 'turn-b1', iteration: 1 })
    expect(spend).toMatchObject({
      projectId,
      runtimeId: 'cli_codex',
      mode: 'subscription',
      authorizationId: `default:${projectId}`,
      reservationId: null,
      reserveUsd: 0
    })
    const receipts = listActualCosts(store, projectId)
    expect(receipts).toHaveLength(1)
    expect(receipts[0]).toMatchObject({
      amountUsd: null,
      costSource: 'subscription',
      authorizationId: `default:${projectId}`,
      source: 'automation'
    })
    expect(store.listProductionReservations(projectId)).toEqual([])
    const allowed = store.listAuditLogs(projectId).filter((entry) => entry.action === 'cost.manager_call_allowed')
    expect(allowed).toHaveLength(1)
  })

  it('B2 成员投递放行；未扣费时凭证被删除', () => {
    const store = newStore()
    const projectId = makeProject(store)
    const first = authorizeTeamDeliveryCall(store, {
      projectId, deliveryId: 'dlv-b2', attempt: 1, memberId: 'member-1', runtimeId: 'cli_agy'
    })
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error('默认授权应放行投递')
    expect(first.spend.mode).toBe('subscription')
    expect(listActualCosts(store, projectId)).toHaveLength(1)
    // 名单外的运行时也放行：通配（与 B1 不同运行时再发一笔）
    const second = authorizeTeamDeliveryCall(store, {
      projectId, deliveryId: 'dlv-b2b', attempt: 1, memberId: 'member-2', runtimeId: 'cli_gemini'
    })
    expect(second.ok).toBe(true)
    expect(listActualCosts(store, projectId)).toHaveLength(2)
    // 未扣费：订阅凭证按既有语义删除（§2.3）
    recordTeamDeliveryCallResult(store, first.spend, { outcome: 'not_charged' })
    const remaining = listActualCosts(store, projectId).filter((entry) => entry.evidenceRef === first.spend.operationKey)
    expect(remaining).toHaveLength(0)
    expect(automationSpendSummary(store, projectId).subscriptionCallsToday).toBe(1)
  })

  it('B3 调度门禁不再以 SCHEDULER_COST_NOT_AUTHORIZED 等待', () => {
    const store = newStore()
    const projectId = makeProject(store)
    updateManagerSettings(store, projectId, { enabled: true })
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    const daily: CreateScheduleInput = {
      projectId,
      name: '每日检查',
      purpose: 'verification',
      trigger: { kind: 'daily', localTime: '09:00' } as ScheduleTrigger,
      timezone: 'UTC',
      now: '2026-03-01T00:00:00.000Z'
    }
    createSchedule(store, daily)
    const first = runSchedulerTick(store, Date.parse('2026-03-01T09:01:00.000Z'))
    expect(first.dispatch.enqueued).toHaveLength(1)
    expect(first.dispatch.waiting.filter((item) => item.code === 'SCHEDULER_COST_NOT_AUTHORIZED')).toEqual([])
  })

  it('B5 成员邀请就绪评估：默认项目 budgetStatus 不是 unconfirmed', () => {
    const store = newStore()
    const projectId = makeProject(store)
    const invite = inviteTeamMember(store, {
      projectId, displayName: '默认授权下的成员', runtimeId: 'cli_codex', estimatedCostUsd: 0.5
    })
    expect(invite.created).toBe(true)
    expect(invite.budgetStatus).toBe('ok')
    expect(invite.budgetStatus).not.toBe('unconfirmed')
    expect(invite.reasonCode).toBeNull()
  })

  it('B7 能力自动复用：默认项目把绑定运行时与已验证工作区能力算作已授权', async () => {
    const store = newStore()
    const projectId = makeProject(store)
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    const upstream = store.createTask({
      projectId, title: 'B7 上游交付', agentRole: 'coordinator', execution: genericDocumentExecution()
    })
    const planId = 'plan-v15-cost-default-b7'
    savePlanConfirmation(store, planId, projectId, [upstream.id])
    savePlanTaskKeys(store, planId, [{ taskKey: 'upstream', taskId: upstream.id }])
    seedVerifiedCodexObservation(store)
    const policy: ManagerPolicy = { ...DEFAULT_MANAGER_POLICY, autoReprioritizePendingTasks: true, maxAdditionalTasks: 2 }
    const tool = createManagerActionTool({ store, projectId, policy })
    const item: PlanPreviewItem = {
      deliverable: '检查报告',
      description: '默认授权范围内的补充检查',
      taskType: 'general',
      agentRole: 'coordinator',
      accountTrackId: null,
      accountName: null,
      accountStage: null,
      skuId: null,
      skuCode: null,
      skills: [],
      estimatedCostUsd: 1,
      requiresHumanConfirm: false,
      humanConfirmNote: null,
      dependsOnKey: null,
      executorSupported: true,
      execution: genericDocumentExecution(),
      key: 'b7-check',
      title: '默认授权内的新任务',
      requiredCapabilities: ['agent_read_input']
    }
    const changes = [{ type: 'add_task' as const, item }]
    const envelope: ManagerActionEnvelope = {
      actionId: 'b7-add-task',
      projectId,
      targetRef: planId,
      expectedVersion: 1,
      reason: '默认授权范围内追加任务',
      action: { kind: 'propose_plan_patch', payload: { planId, expectedVersion: 1, reason: '默认授权范围内追加任务', changes } as PlanPatch }
    }
    const receipt = await tool.execute(envelope)
    // 已授权能力范围内的追加不需要人工确认（变异 M1 让默认授权消失后这里会要求确认）
    expect(receipt.status, receipt.reason).toBe('applied')
    expect(store.listTasks(projectId).some((task) => task.title === '默认授权内的新任务')).toBe(true)
  })
})

// ==================== C. 撤销与重新确认 ====================

describe('V1.5 费用默认放开 · 撤销与重新确认', () => {
  it('C1 从默认状态撤销（无记录项目）：落 revoked 行、读取 revoked、调用被拒、审计一条', () => {
    const store = newStore()
    const projectId = makeProject(store)
    const revoked = revokeCostAuthorization(store, projectId, 'CEO 关闭自动花费')
    expect(revoked).toMatchObject({ status: 'revoked', authorizationId: `revoked:${projectId}`, origin: 'ceo' })
    // 库里真的有第一份撤销记录（变异 M4 抓这里：旧行为影响 0 行静默失败）
    const row = store.db
      .prepare('SELECT status, authorization_id, revoked_at FROM project_cost_authorizations WHERE project_id = ?')
      .get(projectId) as { status: string; authorization_id: string; revoked_at: string | null }
    expect(row).toMatchObject({ status: 'revoked', authorization_id: `revoked:${projectId}` })
    expect(row.revoked_at).not.toBeNull()
    expect(getCostAuthorization(store, projectId)).toMatchObject({ status: 'revoked' })
    expect(() =>
      authorizeManagerModelCall(store, { projectId, runtimeId: 'cli_codex', turnId: 'turn-c1', iteration: 1 })
    ).toThrow(ManagerCostDeniedError)
    try {
      authorizeManagerModelCall(store, { projectId, runtimeId: 'cli_codex', turnId: 'turn-c1', iteration: 1 })
    } catch (error) {
      expect((error as ManagerCostDeniedError).code).toBe(COST_GATE_CODES.AUTHORIZATION_REVOKED)
    }
    expect(store.listAuditLogs(projectId).filter((entry) => entry.action === 'cost.authorization_revoke')).toHaveLength(1)
    expect(listActualCosts(store, projectId)).toEqual([])
  })

  it('C2 从迁移留下的「待确认行」撤销同样生效', () => {
    const store = newStore()
    const projectId = makeProject(store)
    store.db
      .prepare(
        `INSERT INTO project_cost_authorizations (
           project_id, status, billing_mode, allowed_runtimes_json, extra_spend_cap_usd, currency,
           per_call_cap_usd, per_call_cap_evidence_ref, subscription_source, subscription_daily_call_limit,
           authorization_id, origin, decided_at, revoked_at, note, updated_at
         ) VALUES (?, 'unconfirmed', NULL, '[]', 0, 'USD', NULL, NULL, NULL, NULL, ?, 'migration', ?, NULL, '迁移标记', ?)`
      )
      .run(projectId, `unconfirmed:${projectId}`, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
    const revoked = revokeCostAuthorization(store, projectId)
    expect(revoked).toMatchObject({ status: 'revoked', origin: 'ceo' })
    expect(
      store.db.prepare('SELECT status, authorization_id FROM project_cost_authorizations WHERE project_id = ?').get(projectId)
    ).toMatchObject({ status: 'revoked', authorization_id: `revoked:${projectId}` })
    expect(costDecision(store, projectId)).toMatchObject({
      allowed: false, code: COST_GATE_CODES.AUTHORIZATION_REVOKED
    })
  })

  it('C3 默认状态下重复撤销：第二次不重复写审计，状态仍是 revoked', () => {
    const store = newStore()
    const projectId = makeProject(store)
    revokeCostAuthorization(store, projectId, '第一次撤销')
    revokeCostAuthorization(store, projectId, '第二次撤销')
    expect(store.listAuditLogs(projectId).filter((entry) => entry.action === 'cost.authorization_revoke')).toHaveLength(1)
    expect(getCostAuthorization(store, projectId)).toMatchObject({ status: 'revoked' })
  })

  it('C4 撤销后重新确认：读到 active、新的 costauth_ 授权 ID，调用恢复', () => {
    const store = newStore()
    const projectId = makeProject(store)
    revokeCostAuthorization(store, projectId)
    const confirmed = confirmCostAuthorization(store, {
      projectId, billingMode: 'free', allowedRuntimeIds: ['cli_codex'], extraSpendCapUsd: 0
    })
    expect(confirmed).toMatchObject({ status: 'active', billingMode: 'free', origin: 'ceo' })
    expect(confirmed.authorizationId).toMatch(/^costauth_/)
    expect(getCostAuthorization(store, projectId).authorizationId).toBe(confirmed.authorizationId)
    const spend = authorizeManagerModelCall(store, { projectId, runtimeId: 'cli_codex', turnId: 'turn-c4', iteration: 1 })
    expect(spend.authorizationId).toBe(confirmed.authorizationId)
    expect(listActualCosts(store, projectId)).toHaveLength(1)
  })

  it('C5 已有明确确认记录的项目：撤销保留存值、重新确认换新 ID，与改动前一致', () => {
    const store = newStore()
    const projectId = makeProject(store)
    const first = confirmCostAuthorization(store, {
      projectId, billingMode: 'subscription', allowedRuntimeIds: ['cli_codex'],
      extraSpendCapUsd: 0, subscriptionSource: '团队席位', subscriptionDailyCallLimit: 5
    })
    const revoked = revokeCostAuthorization(store, projectId)
    expect(revoked).toMatchObject({
      status: 'revoked',
      authorizationId: first.authorizationId,
      billingMode: 'subscription',
      allowedRuntimeIds: ['cli_codex']
    })
    const second = confirmCostAuthorization(store, {
      projectId, billingMode: 'subscription', allowedRuntimeIds: ['cli_codex'],
      extraSpendCapUsd: 0, subscriptionSource: '团队席位'
    })
    expect(second.status).toBe('active')
    expect(second.authorizationId).not.toBe(first.authorizationId)
    expect(second.subscription).toEqual({ source: '团队席位', dailyCallLimit: null })
  })
})

// ==================== D. 记账 ====================

describe('V1.5 费用默认放开 · 记账不变量', () => {
  it('D1 连续多次调用：订阅日计数递增，committedUsd 不变，始终没有预占', () => {
    const store = newStore()
    const projectId = makeProject(store)
    for (const [index, turnId] of ['turn-d1a', 'turn-d1b', 'turn-d1c'].entries()) {
      const spend = authorizeManagerModelCall(store, { projectId, runtimeId: 'cli_codex', turnId, iteration: 1 })
      expect(spend.mode).toBe('subscription')
      const summary = automationSpendSummary(store, projectId)
      expect(summary.subscriptionCallsToday).toBe(index + 1)
      // 订阅语义：调用前不预占，已占用金额保持 0（变异 M6 记成 free 会让金额变 0 凭证、M8 加日限额会在第 2 次拒绝）
      expect(summary.committedUsd).toBe(0)
      expect(summary.reservedUsd).toBe(0)
      expect(store.listProductionReservations(projectId)).toEqual([])
      const receipt = listActualCosts(store, projectId).find((entry) => entry.evidenceRef === spend.operationKey)
      expect(receipt?.amountUsd).toBeNull()
    }
  })

  it('D2 默认授权下的订阅凭证不触发 hasUnreconciledProductionCost', () => {
    const store = newStore()
    const projectId = makeProject(store)
    authorizeManagerModelCall(store, { projectId, runtimeId: 'cli_codex', turnId: 'turn-d2', iteration: 1 })
    expect(listActualCosts(store, projectId)).toHaveLength(1)
    expect(hasUnreconciledProductionCost(store, projectId)).toBe(false)
  })

  it('D3 未扣费：Manager 调用凭证保持未知金额；投递凭证删除且当日次数回退', () => {
    const store = newStore()
    const projectId = makeProject(store)
    const spend = authorizeManagerModelCall(store, { projectId, runtimeId: 'cli_codex', turnId: 'turn-d3', iteration: 1 })
    recordManagerModelCallResult(store, spend, { outcome: 'not_charged' })
    // 订阅语义：没有预占可结算，凭证保持金额未知，不悄悄记 0
    const receipt = listActualCosts(store, projectId).find((entry) => entry.evidenceRef === spend.operationKey)
    expect(receipt?.amountUsd).toBeNull()

    const delivery = authorizeTeamDeliveryCall(store, {
      projectId, deliveryId: 'dlv-d3', attempt: 1, memberId: 'member-d3', runtimeId: 'cli_codex'
    })
    expect(delivery.ok).toBe(true)
    if (!delivery.ok) throw new Error('默认授权应放行投递')
    expect(automationSpendSummary(store, projectId).subscriptionCallsToday).toBe(2)
    recordTeamDeliveryCallResult(store, delivery.spend, { outcome: 'not_charged' })
    expect(
      listActualCosts(store, projectId).filter((entry) => entry.evidenceRef === delivery.spend.operationKey)
    ).toHaveLength(0)
    expect(automationSpendSummary(store, projectId).subscriptionCallsToday).toBe(1)
  })
})

// ==================== E. 不受影响的门禁 ====================

describe('V1.5 费用默认放开 · 护栏引擎不读费用授权', () => {
  const TOOL_SPECS = {
    read_metrics: {
      name: 'read_metrics', description: '读取分析快照', riskLevel: 'read' as const,
      allowedRoles: ['growth_analyst' as const], source: 'builtin' as const
    },
    generate_video: {
      name: 'generate_video', description: '生成短视频', riskLevel: 'write' as const,
      allowedRoles: ['creative' as const], estimatedCostUsd: 2, source: '4a_bridge' as const
    },
    publish_video: {
      name: 'publish_video', description: '发布视频', riskLevel: 'publish' as const,
      allowedRoles: ['channel_tiktok' as const], requiredCapability: 'canPublish' as const,
      source: 'browser_cdp' as const
    },
    launch_ads: {
      name: 'launch_ads', description: '投放广告', riskLevel: 'spend' as const,
      allowedRoles: ['growth_analyst' as const],
      estimatedCostUsd: 10, source: 'platform_api' as const
    },
    ads_spend_execute: {
      name: 'ads_spend_execute', description: '自动广告投放', riskLevel: 'spend' as const,
      allowedRoles: ['growth_analyst' as const], source: 'platform_api' as const
    }
  }
  const engine = (store: AdeStore): GuardrailEngine => new GuardrailEngine(store, (name) => TOOL_SPECS[name as keyof typeof TOOL_SPECS])

  it('E4a 默认项目上花钱类工具仍要 first_spend 审批，ads_spend_execute 仍无条件拒绝', () => {
    const store = newStore()
    const projectId = makeProject(store)
    const account = store.createAccountTrack({
      projectId, name: 'TK-E4', platform: 'tiktok', accountKind: 'tiktok_marketing', stage: 'selling', dailyBudgetUsd: 50
    })
    const spendGate = engine(store).check({
      projectId, accountTrackId: account.id, agentRole: 'growth_analyst', toolName: 'launch_ads', estimatedCostUsd: 10
    })
    expect(spendGate.allowed).toBe(false)
    expect(spendGate.requiresApproval).toBe(true)
    expect(spendGate.approvalKind).toBe('first_spend')
    const adsGate = engine(store).check({
      projectId, accountTrackId: account.id, agentRole: 'growth_analyst', toolName: 'ads_spend_execute'
    })
    expect(adsGate.allowed).toBe(false)
    expect(adsGate.requiresApproval).toBe(false)
    expect(adsGate.reason).toContain('自动广告投放')
  })

  it('E4b 默认项目上发布仍要 publish_confirm，生产预算未授权的付费预占仍被拒', () => {
    const store = newStore()
    const projectId = makeProject(store)
    const account = store.createAccountTrack({
      projectId, name: 'TK-E4B', platform: 'tiktok', accountKind: 'tiktok_marketing', stage: 'selling'
    })
    const publishGate = engine(store).check({
      projectId, accountTrackId: account.id, agentRole: 'channel_tiktok', toolName: 'publish_video', isPublishAction: true
    })
    expect(publishGate.allowed).toBe(false)
    expect(publishGate.requiresApproval).toBe(true)
    expect(publishGate.approvalKind).toBe('publish_confirm')
    const budgetGate = engine(store).check({
      projectId, agentRole: 'creative', toolName: 'generate_video',
      productionCharge: { maxUsd: 2 }
    })
    expect(budgetGate.allowed).toBe(false)
    expect(budgetGate.reason).toContain('生产预算未授权')
  })

  it('E4c 默认项目预算达 100% 仍触发 budget_override 熔断', () => {
    const store = newStore()
    const projectId = store.createProject({ name: 'E4 熔断项目', category: '玩具', budgetDailyUsd: 100 }).id
    const sku = store.createSku({ projectId, code: 'SKU-E4', name: '解压玩具', tier: 'S', budgetDailyUsd: 20 })
    const account = store.createAccountTrack({
      projectId, name: 'TK-E4C', platform: 'tiktok', accountKind: 'tiktok_marketing', stage: 'selling', dailyBudgetUsd: 50
    })
    store.recordCost({ projectId, skuId: sku.id, accountTrackId: account.id, provider: 'minimax', model: 'video-01', amountUsd: 20 })
    const breaker = engine(store).check({
      projectId, skuId: sku.id, accountTrackId: account.id, agentRole: 'creative', toolName: 'generate_video', estimatedCostUsd: 5
    })
    expect(breaker.allowed).toBe(false)
    expect(breaker.requiresApproval).toBe(true)
    expect(breaker.approvalKind).toBe('budget_override')
    expect(breaker.budgetUtilizationPct).toBeGreaterThanOrEqual(100)
  })
})

// ==================== B4 / B6（需要磁盘夹具的两条链） ====================

describe('V1.5 费用默认放开 · 工作流委派与记忆抽取', () => {
  it('B4 工作流委派：默认项目 costGate 通过，凭证按订阅语义记账', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-cost-default-delegation-'))
    tempDirs.push(dir)
    const store = newStore()
    const drivers: FakeDriverForDefault[] = []
    const service = new AgentSessionService(store, {
      dataDir: dir,
      createSession: (driverOptions) => {
        const driver = new FakeDriverForDefault(driverOptions)
        drivers.push(driver)
        return driver
      }
    })
    const port = new WorkflowAgentDelegationPort(store, service, dir)
    const project = store.createProject({ name: '默认委派项目', category: 'SaaS' })
    const task = store.createTask({
      projectId: project.id, taskType: 'research', title: '默认授权承载任务',
      description: '默认授权下的委派承载 Task。', agentRole: 'research'
    })
    const fingerprint = service.sessionAdapterFingerprint('cli_codex')
    if (!fingerprint) throw new Error('cli_codex 应是会话驱动')
    recordRuntimeAdapterObservation(store, {
      runtime: fingerprint.runtime,
      adapterVersion: fingerprint.adapterVersion,
      os: fingerprint.os,
      configDigest: fingerprint.configDigest,
      verifiedAt: new Date().toISOString(),
      result: 'verified',
      source: HOST_SESSION_ADAPTER_VERIFICATION_SOURCE
    })
    const request: AgentDelegationRequest = {
      projectId: project.id,
      taskId: task.id,
      workflowRunId: 'wf-run-default',
      itemId: 'item-1',
      nodeId: 'step-1',
      goal: '读输入并返回只读摘要',
      requires: [AGENT_SESSION_EXECUTION_CAPABILITY],
      skills: [],
      acceptance: ['摘要可读'],
      inputs: { topic: 'demo' },
      outputs: { report: 'string' },
      revision: 1,
      operationKey: 'test-op:default-cost'
    }
    try {
      const result = await port.executeAgent(request)
      expect(result.executionRef).toBeTruthy()
      expect(result.output).toEqual({ report: '默认报告' })
      const run = store.getAgentRun(result.executionRef)
      expect(run?.status).toBe('succeeded')
      expect(run?.runtimeId).toBe('cli_codex')
      expect(drivers[0]?.promptCalls).toHaveLength(1)
      // 订阅语义：金额未知、不预占、授权 ID 带 default: 前缀
      const receipts = listActualCosts(store, project.id)
      expect(receipts).toHaveLength(1)
      expect(receipts[0]).toMatchObject({
        amountUsd: null,
        costSource: 'subscription',
        authorizationId: `default:${project.id}`
      })
      expect(store.listProductionReservations(project.id)).toEqual([])
    } finally {
      service.closeAll()
    }
  })

  it('B6 记忆抽取任务：默认项目不因授权或运行时名单被跳过，也不受配额限制', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-cost-default-memory-'))
    tempDirs.push(dir)
    const store = newStore()
    const projectDir = join(dir, 'project')
    const project = store.createProject({ name: '默认记忆项目', category: 'SaaS', projectDir })
    setTeamSyncEnabled(store, project.id, true)
    setTeamMemorySettings(store, project.id, { backgroundConsolidation: true, allowExternalExtraction: true })
    const members = store.db.prepare('SELECT id, kind FROM team_members WHERE project_id = ?').all(project.id) as Array<{ id: string; kind: string }>
    const author = members.find((m) => m.kind === 'user')!.id
    const insertMessage = (text: string, seq: number): void => {
      sendTeamMessage(store, {
        send: {
          projectId: project.id,
          clientRequestId: `b6-msg-${seq}`,
          operationKind: 'message',
          text,
          publishToProject: true
        },
        authorMemberId: author
      })
    }
    const calls: TeamMemoryModelRequest[] = []
    const driver = {
      external: true,
      runtimeId: 'cli_agy',
      extract: (req: TeamMemoryModelRequest): Promise<TeamMemoryModelResult> => {
        calls.push(req)
        return Promise.resolve({ payload: validDigest(`默认授权第 ${calls.length} 批`), costUsd: 0 })
      }
    }
    const input = (topic: string) => ({
      projectId: project.id,
      trigger: 'chat_threshold' as const,
      stream: { type: 'chat' as const },
      purpose: 'consolidation' as const,
      topic,
      now: '2026-12-22T12:00:00.000Z',
      runtimeId: 'cli_agy'
    })
    // 第一批：默认授权（没有记录）直接放行；运行时 cli_agy 不在任何名单里，通配放行
    insertMessage('第一批讨论内容一', 1)
    const first = await runTeamMemoryExtraction(store, input('b6-batch-1'), driver)
    expect(first.status, first.reason).toBe('committed')
    expect(first.reason).not.toBe('RUNTIME_NOT_ALLOWED')
    expect(first.reason).not.toBe('QUOTA_UNKNOWN')
    expect(calls).toHaveLength(1)
    // 第二批：当日已有 1 次调用，默认授权没有日限额，继续放行（变异 M8 抓这里）
    insertMessage('第二批讨论内容二', 2)
    const second = await runTeamMemoryExtraction(store, input('b6-batch-2'), driver)
    expect(second.status, second.reason).toBe('committed')
    expect(calls).toHaveLength(2)
  })
})

class FakeDriverForDefault implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel = true
  readonly promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  private closed = false
  static sequence = 0

  constructor(readonly driverOptions: SessionDriverOptions) {}

  get sessionId(): string {
    return `native-default-${FakeDriverForDefault.sequence++}`
  }

  get isClosed(): boolean {
    return this.closed
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: 'fake-model' }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.promptCalls.push({ text, options })
    return { stopReason: 'end_turn', text: '{"report":"默认报告"}' }
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

function validDigest(marker: string): TeamDigestPayload {
  return {
    facts: [{ text: marker, refs: [0] }],
    suggestions: ['模型建议：需单独确认，不能直接当决定'],
    openQuestions: [],
    nextActions: []
  }
}
