/**
 * M5-B（PM-06–PM-08）覆盖检查、影响摘要与级联模拟测试。
 * - 覆盖四档：verified / covered / partial / uncovered；done task 不等于 verified；
 * - 取消唯一覆盖任务必须报缺口并拒绝，后代不被隐式取消（蜂群调度 V0.2 起），无关任务仍可执行；
 * - 非关键分支失败时另一分支与无关任务仍可继续；
 * - 替换 / 改依赖 / 同批 link_task 补救 / 版本冲突 / 无效 TaskLink 报告。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CreateTaskInput, Task } from '../../shared/contracts'
import {
  WorkOrderCoverageError,
  type WorkOrderCoverageEvidence,
  type WorkOrderCoverageTask,
  type WorkOrderPatch,
  type WorkOrderCoverageStatus
} from '../../shared/work-order-coverage-contracts'
import type {
  WorkOrderCriterion,
  WorkOrderProposalContent,
  WorkOrderTaskLink
} from '../../shared/work-order-contracts'
import { AdeStore } from '../db/store'
import {
  confirmOrder,
  createWorkOrderProposal,
  getWorkOrder,
  getWorkOrderTaskLink,
  linkTask,
  pauseOrder,
  submitWorkOrderProposal
} from '../db/work-orders'
import {
  applyWorkOrderPatch,
  getWorkOrderCoverage,
  previewWorkOrderPatch
} from '../db/work-order-coverage'
import { computeWorkOrderCoverage } from '../work-order-coverage'

const NOW = '2026-12-17T04:00:00.000Z'

let dir: string
let dbPath: string
let store: AdeStore
let projectId: string
let requestSeq = 0

beforeEach(() => {
  requestSeq = 0
  dir = mkdtempSync(join(tmpdir(), 'tk-money-m5b-coverage-'))
  dbPath = join(dir, 'ade.sqlite')
  store = new AdeStore(dbPath)
  projectId = store.createProject({ name: 'M5-B 覆盖项目', category: 'SaaS' }).id
})

afterEach(() => {
  try {
    store.close()
  } catch {
    // already closed
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
})

function registeredCriterion(): WorkOrderCriterion {
  return {
    id: 'registered',
    statement: '14 天内获得 100 名可归因的新注册用户',
    required: true,
    method: '注册后台按账号去重导出并核对活动码',
    scope: '指定渠道，14 天',
    source: '注册后台',
    target: { kind: 'number', operator: 'gte', value: 100, unit: '人' },
    window: {
      start: '2026-12-17T00:00:00.000+08:00',
      end: '2026-12-31T00:00:00.000+08:00',
      timezone: 'Asia/Shanghai'
    },
    verifier: 'growth_analyst'
  }
}

function materialCriterion(): WorkOrderCriterion {
  return {
    id: 'material',
    statement: '至少 3 份素材通过审核',
    required: true,
    method: '素材审核记录与内容哈希',
    scope: '本轮活动素材',
    source: '素材库',
    target: { kind: 'artifact', deliverable: '3 份已审核素材' },
    window: null,
    verifier: 'creative'
  }
}

function reviewedCriterion(): WorkOrderCriterion {
  return {
    id: 'reviewed',
    statement: '人工验收确认交付',
    required: true,
    method: 'CEO 签收记录',
    scope: '本轮交付',
    source: '人工核验',
    target: { kind: 'manual', description: '人工验收确认' },
    window: null,
    verifier: 'ceo'
  }
}

function baseContent(criteria: WorkOrderCriterion[]): WorkOrderProposalContent {
  return {
    title: 'WO-COV-001 指定渠道注册增长',
    ownerId: 'manager-1',
    planId: 'plan-cov-1',
    originalRef: {
      quote: '14 天内通过指定渠道获得 100 名可归因的新注册用户，广告支出为零。',
      sourceKind: 'chat',
      sourceId: 'msg-cov-1'
    },
    intent: {
      summary: '14 天内通过指定渠道获得 100 名可归因新注册用户。',
      expectedOutcome: '100 名去重注册用户'
    },
    constraints: [{ id: 'budget-zero', kind: 'budget', statement: '广告支出为零' }],
    criteria,
    deadline: '2026-12-31T23:59:59.000Z',
    timezone: 'Asia/Shanghai',
    pendingAuthorizations: [],
    notes: null
  }
}

function makeActiveOrder(criteria: WorkOrderCriterion[] = [registeredCriterion()]) {
  const created = createWorkOrderProposal(store, { projectId, content: baseContent(criteria) })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision,
    actor: 'manager-1'
  })
  requestSeq += 1
  confirmOrder(store, {
    proposalId: submitted.proposal.id,
    expectedRevision: submitted.order.revision,
    requestId: 'cov-confirm-' + requestSeq,
    actor: 'ceo-1'
  })
  return getWorkOrder(store, created.order.id) as NonNullable<ReturnType<typeof getWorkOrder>>
}

function makeTask(title: string, extra: Partial<CreateTaskInput> = {}): Task {
  return store.createTask({ projectId, title, agentRole: 'growth_analyst', ...extra })
}

function directLink(taskId: string, criterionIds: string[], extra: Record<string, unknown> = {}) {
  return linkTask(store, {
    taskId,
    orderId: orderIdOf(taskId),
    purpose: 'direct',
    criterionIds,
    ...extra
  })
}

// linkTask 需要 orderId；测试里同一个 store 只会建一个当前活跃订单，用此小索引避免显式传参。
let activeOrderIdForLinks: string | null = null
function orderIdOf(_taskId: string): string {
  if (!activeOrderIdForLinks) throw new Error('no active order set for link helper')
  return activeOrderIdForLinks
}

function expectCoverageError(fn: () => unknown): WorkOrderCoverageError {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(WorkOrderCoverageError)
    return err as WorkOrderCoverageError
  }
  throw new Error('expected WorkOrderCoverageError but call succeeded')
}

function statusOf(report: NonNullable<ReturnType<typeof getWorkOrderCoverage>>, criterionId: string) {
  return report.criteria.find((item) => item.criterionId === criterionId)?.status as WorkOrderCoverageStatus
}

describe('M5-B 覆盖检查（PM-06）', () => {
  it('四档状态：live task = covered；done 无证据 = partial 不是 verified；只有有效 passed 证据才 verified', () => {
    const order = makeActiveOrder([registeredCriterion(), materialCriterion(), reviewedCriterion()])
    activeOrderIdForLinks = order.id
    const tRegistered = makeTask('采集注册', { assignee: 'growth-analyst' })
    const tMaterial = makeTask('准备素材')
    directLink(tRegistered.id, ['registered'])
    directLink(tMaterial.id, ['material'])
    store.transitionTask({ taskId: tMaterial.id, toStatus: 'done', actor: 'growth_analyst' })
    expect(store.getTask(tMaterial.id)?.status).toBe('done')

    const evidence: WorkOrderCoverageEvidence[] = [
      {
        id: 'ev-reviewed-passed',
        orderId: order.id,
        baselineVersion: 1,
        criterionId: 'reviewed',
        verdict: 'passed',
        recordedAt: NOW
      }
    ]
    const report = getWorkOrderCoverage(store, order.id, { evidence, now: NOW })!
    expect(statusOf(report, 'registered')).toBe('covered')
    expect(report.criteria.find((item) => item.criterionId === 'registered')?.reasons).toContain('LIVE_TASK_PATH')
    expect(statusOf(report, 'material')).toBe('partial')
    const material = report.criteria.find((item) => item.criterionId === 'material')!
    expect(material.reasons).toContain('TASK_DONE_WITHOUT_EVIDENCE')
    expect(material.verifiedEvidenceIds).toEqual([])
    expect(material.gap).toBe(true)
    expect(statusOf(report, 'reviewed')).toBe('verified')
    expect(report.gapCriterionIds).toEqual(['material'])
    expect(report.summary).toMatchObject({
      requiredTotal: 3,
      requiredVerified: 1,
      requiredCovered: 1,
      requiredPartial: 1,
      requiredGapCount: 1,
      evidenceBackedRequired: 1
    })
    expect(report.alternativePaths.some((path) => path.criterionId === 'registered' && path.viable)).toBe(true)
    expect(
      report.uncertainties.some(
        (item) => item.code === 'WORK_ORDER_COVERAGE_COST_UNKNOWN' && item.taskId === tRegistered.id
      )
    ).toBe(true)
    expect(
      report.uncertainties.some(
        (item) => item.code === 'WORK_ORDER_COVERAGE_REVIEW_TIME_UNKNOWN' && item.taskId === tRegistered.id
      )
    ).toBe(true)

    // 有有效证据但失败 = 覆盖（单独记 failed），仍不是 verified，也不计入缺口。
    // 旧基线 / 已撤销 / 已过期证据被拒绝，不能把 done 任务洗成 verified。
    const withFailed = getWorkOrderCoverage(store, order.id, {
      evidence: [
        ...evidence,
        { id: 'ev-material-failed', orderId: order.id, baselineVersion: 1, criterionId: 'material', verdict: 'failed' },
        { id: 'ev-material-stale', orderId: order.id, baselineVersion: 0, criterionId: 'material', verdict: 'passed' },
        { id: 'ev-material-revoked', orderId: order.id, baselineVersion: 1, criterionId: 'material', verdict: 'passed', revoked: true },
        {
          id: 'ev-material-expired',
          orderId: order.id,
          baselineVersion: 1,
          criterionId: 'material',
          verdict: 'passed',
          expiresAt: '2026-12-01T00:00:00.000Z'
        }
      ],
      now: NOW
    })!
    const failedMaterial = withFailed.criteria.find((item) => item.criterionId === 'material')!
    expect(failedMaterial.status).toBe('covered')
    expect(failedMaterial.reasons).toContain('EVIDENCE_FAILED')
    expect(failedMaterial.failedEvidenceIds).toEqual(['ev-material-failed'])
    expect(failedMaterial.verifiedEvidenceIds).toEqual([])
    expect(failedMaterial.rejectedEvidence.map((item) => item.code)).toEqual(
      expect.arrayContaining(['EVIDENCE_BASELINE_MISMATCH', 'EVIDENCE_REVOKED', 'EVIDENCE_EXPIRED'])
    )
    expect(withFailed.gapCriterionIds).toEqual([])
    expect(withFailed.summary.evidenceBackedRequired).toBe(2)

    const pending = getWorkOrderCoverage(store, order.id, {
      evidence: [{ id: 'ev-pending', orderId: order.id, baselineVersion: 1, criterionId: 'material', verdict: 'pending' }],
      now: NOW
    })!
    expect(statusOf(pending, 'material')).toBe('partial')
    expect(pending.criteria.find((item) => item.criterionId === 'material')?.reasons).toContain('EVIDENCE_PENDING')
  })

  it('有效观测安排（责任人和未来 reviewAt）可算 covered，但永远不是 verified', () => {
    const order = makeActiveOrder([registeredCriterion()])
    activeOrderIdForLinks = order.id
    const task = makeTask('等待注册结果回填', { assignee: 'growth-analyst' })
    directLink(task.id, ['registered'], { reviewAt: '2026-12-20T00:00:00.000Z' })
    store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'growth_analyst' })
    const report = getWorkOrderCoverage(store, order.id, { now: NOW })!
    expect(report.criteria[0].status).toBe('covered')
    expect(report.criteria[0].reasons).toContain('OBSERVATION_ARRANGED')
    expect(report.criteria[0].verifiedEvidenceIds).toEqual([])
    expect(report.criteria[0].observations[0]).toMatchObject({ active: true, owner: 'growth-analyst' })
    expect(report.gapCriterionIds).toEqual([])

    const stale = getWorkOrderCoverage(store, order.id, { now: '2026-12-21T00:00:00.000Z' })!
    expect(stale.criteria[0].status).toBe('partial')
    expect(stale.criteria[0].reasons).toEqual(expect.arrayContaining(['TASK_DONE_WITHOUT_EVIDENCE']))
  })
})

describe('M5-B 取消与级联模拟（PM-08）', () => {
  it('取消唯一覆盖任务：不级联取消后代、报缺口并拒绝；无关任务仍 ready；同批 link_task 补救后成功', () => {
    const order = makeActiveOrder([registeredCriterion()])
    activeOrderIdForLinks = order.id
    const a = makeTask('注册采集')
    const b = makeTask('整理注册数据', { parentTaskId: a.id })
    const c = makeTask('审核注册数据', { parentTaskId: b.id })
    const u = makeTask('无关的内容任务')
    const w = makeTask('无关下游', { parentTaskId: u.id })
    const r = makeTask('同批替代采集')
    directLink(a.id, ['registered'])
    const rev = order.revision
    const patch: WorkOrderPatch = {
      orderId: order.id,
      expectedRevision: rev,
      reason: '取消唯一覆盖任务',
      operations: [{ type: 'cancel_task', taskId: a.id }]
    }

    const sim = previewWorkOrderPatch(store, patch, { now: NOW })
    expect(sim.allowed).toBe(false)
    expect(sim.rejectionCodes).toContain('COVERAGE_GAP')
    // 蜂群调度 V0.2：只取消点名的任务，后代留在待办（不再是 cascaded_cancelled，cascadedTaskIds 恒为空）
    expect(sim.cascadedTaskIds).toEqual([])
    expect(sim.taskChanges.map((item) => item.taskId)).toEqual([a.id])
    expect(sim.taskChanges.some((item) => item.kind === 'cascaded_cancelled')).toBe(false)
    expect(sim.newGapCriterionIds).toEqual(['registered'])
    expect(sim.after.criteria[0].gap).toBe(true)
    expect(sim.after.criteria[0].status).toBe('uncovered')
    expect(sim.after.criteria[0].reasons).toEqual(expect.arrayContaining(['TASK_CANCELLED']))
    expect(sim.after.readyTaskIds).toEqual(expect.arrayContaining([u.id, r.id]))
    expect(sim.after.waitingTaskIds).toContain(w.id)
    expect(sim.after.blockedTaskIds).toContain(b.id)
    expect(sim.after.blockedTaskIds).toContain(c.id)
    expect(sim.after.readyTaskIds).not.toContain(a.id)
    expect(sim.after.readyTaskIds).not.toContain(b.id)
    // 受影响的任务仍含后代：取消上游让它们的可用性从 ready 变成 blocked（不是被取消）
    expect(sim.affectedTaskIds).toEqual(expect.arrayContaining([a.id, b.id, c.id]))
    expect(sim.impact.cascadedTaskIds).toEqual([])
    expect(sim.impact.readyTaskIds).toContain(u.id)

    // preview 不改库，也不改 revision。
    expect(getWorkOrder(store, order.id)?.revision).toBe(rev)
    expect(store.getTask(a.id)?.status).toBe('todo')
    expect(store.getTask(b.id)?.status).toBe('todo')

    const err = expectCoverageError(() => applyWorkOrderPatch(store, patch, { now: NOW }))
    expect(err.code).toBe('COVERAGE_GAP')
    expect(err.details.criterionIds).toEqual(['registered'])
    expect(Array.isArray(err.details.remedies)).toBe(true)
    expect((err.details.remedies as string[]).length).toBeGreaterThan(0)
    expect(err.details.cascadedTaskIds).toEqual([])
    expect(getWorkOrder(store, order.id)?.revision).toBe(rev)
    expect(store.getTask(a.id)?.status).toBe('todo')
    expect(store.getTask(b.id)?.status).toBe('todo')
    expect(getWorkOrderTaskLink(store, a.id)).not.toBeNull()

    const remediated: WorkOrderPatch = {
      orderId: order.id,
      expectedRevision: rev,
      reason: '取消旧采集并用新任务同批补救',
      operations: [
        { type: 'cancel_task', taskId: a.id },
        { type: 'link_task', taskId: r.id, criterionIds: ['registered'] }
      ]
    }
    const sim2 = previewWorkOrderPatch(store, remediated, { now: NOW })
    expect(sim2.allowed).toBe(true)
    expect(sim2.newGapCriterionIds).toEqual([])
    expect(sim2.after.criteria[0].status).toBe('covered')
    const applied = applyWorkOrderPatch(store, remediated, { now: NOW })
    expect(applied.previousRevision).toBe(rev)
    expect(applied.revision).toBe(rev + 1)
    expect(getWorkOrder(store, order.id)?.revision).toBe(rev + 1)
    expect(store.getTask(a.id)?.status).toBe('cancelled')
    // 蜂群调度 V0.2：后代不再被隐式取消，留在待办由依赖闸挡住（b 等 a，c 等 b）
    expect(store.getTask(b.id)?.status).toBe('todo')
    expect(store.getTask(c.id)?.status).toBe('todo')
    expect(store.getTask(u.id)?.status).toBe('todo')
    expect(store.getTask(w.id)?.status).toBe('todo')
    // 取消不删除历史 TaskLink（审计保留）；cancelled 任务不能算覆盖，新 link 负责覆盖。
    expect(getWorkOrderTaskLink(store, a.id)?.criterionIds).toEqual(['registered'])
    expect(getWorkOrderTaskLink(store, r.id)?.criterionIds).toEqual(['registered'])
    const after = getWorkOrderCoverage(store, order.id, { now: NOW })!
    expect(after.gapCriterionIds).toEqual([])
    expect(after.criteria[0].status).toBe('covered')
    const audit = store
      .listAuditLogs(projectId, 100)
      .find((entry) => entry.id === applied.auditLogId)
    expect(audit?.action).toBe('work_order.coverage_patch_applied')
    expect(audit?.eventType).toBe('work_order_coverage_patch')
  })

  it('skip_task 与 cancel_task 共用同一缺口门槛：只跳过点名的任务，不级联取消后代', () => {
    const order = makeActiveOrder([registeredCriterion()])
    activeOrderIdForLinks = order.id
    const a = makeTask('待跳过采集')
    const b = makeTask('待跳过采集的下游', { parentTaskId: a.id })
    directLink(a.id, ['registered'])
    const sim = previewWorkOrderPatch(
      store,
      {
        orderId: order.id,
        expectedRevision: order.revision,
        reason: '跳过唯一覆盖任务',
        operations: [{ type: 'skip_task', taskId: a.id }]
      },
      { now: NOW }
    )
    expect(sim.allowed).toBe(false)
    expect(sim.rejectionCodes).toContain('COVERAGE_GAP')
    expect(sim.taskChanges.find((item) => item.taskId === a.id)?.kind).toBe('skipped')
    expect(sim.cascadedTaskIds).toEqual([])
    expect(sim.taskChanges.map((item) => item.taskId)).toEqual([a.id])
    expect(sim.newGapCriterionIds).toEqual(['registered'])
    expect(store.getTask(a.id)?.status).toBe('todo')
    expect(store.getTask(b.id)?.status).toBe('todo')
  })

  it('非关键分支失败：另一分支仍 covered，无关 todo 任务仍 ready；清理失败分支不产生新缺口', () => {
    const order = makeActiveOrder([registeredCriterion()])
    activeOrderIdForLinks = order.id
    const t1 = makeTask('分支A 采集')
    const t1c = makeTask('分支A 下游', { parentTaskId: t1.id })
    const t2 = makeTask('分支B 采集')
    const unrelated = makeTask('无关任务')
    directLink(t1.id, ['registered'])
    directLink(t2.id, ['registered'])
    store.transitionTask({ taskId: t1.id, toStatus: 'failed', actor: 'growth_analyst', reason: '上游素材失败' })

    const report = getWorkOrderCoverage(store, order.id, { now: NOW })!
    expect(report.criteria[0].status).toBe('covered')
    expect(report.criteria[0].gap).toBe(false)
    expect(report.readyTaskIds).toEqual(expect.arrayContaining([t2.id, unrelated.id]))
    expect(report.blockedTaskIds).toContain(t1c.id)
    expect(report.taskAvailability.find((item) => item.taskId === t1.id)?.availability).toBe('failed')
    expect(report.alternativePaths.some((path) => path.terminalTaskId === t2.id && path.viable)).toBe(true)

    const sim = previewWorkOrderPatch(
      store,
      {
        orderId: order.id,
        expectedRevision: order.revision,
        reason: '清理已失败的无关分支',
        operations: [{ type: 'cancel_task', taskId: t1.id }]
      },
      { now: NOW }
    )
    expect(sim.allowed).toBe(true)
    expect(sim.newGapCriterionIds).toEqual([])
    expect(sim.after.readyTaskIds).toEqual(expect.arrayContaining([t2.id, unrelated.id]))
    expect(sim.cascadedTaskIds).toEqual([])
    expect(sim.taskChanges.map((item) => item.taskId)).toEqual([t1.id])
    // 蜂群调度 V0.2：失败分支的下游留在待办、被依赖挡住，不被清理操作连带取消
    expect(sim.after.blockedTaskIds).toContain(t1c.id)
  })

  it('replace_task 转移直接 link 与 support 引用；替换同批生效后覆盖仍在', () => {
    const order = makeActiveOrder([registeredCriterion()])
    activeOrderIdForLinks = order.id
    const original = makeTask('原采集任务')
    const support = makeTask('为采集准备数据的支撑任务')
    const replacement = makeTask('替代采集任务')
    directLink(original.id, ['registered'])
    linkTask(store, {
      taskId: support.id,
      orderId: order.id,
      purpose: 'support',
      supports: [original.id],
      purposeNote: '为采集任务准备输入'
    })
    const patch: WorkOrderPatch = {
      orderId: order.id,
      expectedRevision: order.revision,
      reason: '用替代任务完成同一条件',
      operations: [{ type: 'replace_task', taskId: original.id, replacementTaskId: replacement.id }]
    }
    const sim = previewWorkOrderPatch(store, patch, { now: NOW })
    expect(sim.allowed).toBe(true)
    expect(sim.after.criteria[0].status).toBe('covered')
    expect(sim.linkChanges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'transferred', taskId: replacement.id, fromTaskId: original.id })
      ])
    )
    expect(sim.after.criteria[0].supportTaskIds).toContain(support.id)
    expect(sim.after.criteria[0].paths.some((path) => path.via === 'support' && path.viable)).toBe(true)
    expect(store.getTask(original.id)?.status).toBe('todo')

    applyWorkOrderPatch(store, patch, { now: NOW })
    expect(store.getTask(original.id)?.status).toBe('cancelled')
    expect(getWorkOrderTaskLink(store, original.id)).toBeNull()
    expect(getWorkOrderTaskLink(store, replacement.id)?.criterionIds).toEqual(['registered'])
    expect(getWorkOrderTaskLink(store, support.id)?.supports).toEqual([replacement.id])
    const after = getWorkOrderCoverage(store, order.id, { now: NOW })!
    expect(after.criteria[0].status).toBe('covered')
  })

  it('set_dependency：解除上游等待使路径可行；指向 cancelled 上游会新增缺口被拒；成环抛错', () => {
    const order = makeActiveOrder([registeredCriterion()])
    activeOrderIdForLinks = order.id
    const prereq = makeTask('前置任务')
    const collect = makeTask('采集注册', { parentTaskId: prereq.id })
    directLink(collect.id, ['registered'])
    const before = getWorkOrderCoverage(store, order.id, { now: NOW })!
    expect(before.criteria[0].status).toBe('covered')
    expect(before.waitingTaskIds).toContain(collect.id)

    const unblock: WorkOrderPatch = {
      orderId: order.id,
      expectedRevision: order.revision,
      reason: '解除多余的依赖等待',
      operations: [{ type: 'set_dependency', taskId: collect.id, parentTaskId: null }]
    }
    const unblockSim = previewWorkOrderPatch(store, unblock, { now: NOW })
    expect(unblockSim.allowed).toBe(true)
    expect(unblockSim.after.readyTaskIds).toContain(collect.id)
    applyWorkOrderPatch(store, unblock, { now: NOW })
    expect(store.getTask(collect.id)?.parentTaskId).toBeNull()

    const cancelledUpstream = makeTask('已取消的上游')
    store.transitionTask({ taskId: cancelledUpstream.id, toStatus: 'cancelled', actor: 'manager', reason: '已放弃' })
    const blocking: WorkOrderPatch = {
      orderId: order.id,
      expectedRevision: getWorkOrder(store, order.id)!.revision,
      reason: '把采集任务挂到已取消的上游',
      operations: [{ type: 'set_dependency', taskId: collect.id, parentTaskId: cancelledUpstream.id }]
    }
    const blockingSim = previewWorkOrderPatch(store, blocking, { now: NOW })
    expect(blockingSim.allowed).toBe(false)
    expect(blockingSim.rejectionCodes).toEqual(expect.arrayContaining(['COVERAGE_GAP']))
    expect(blockingSim.newGapCriterionIds).toEqual(['registered'])
    expect(blockingSim.after.blockedTaskIds).toContain(collect.id)
    const blockErr = expectCoverageError(() => applyWorkOrderPatch(store, blocking, { now: NOW }))
    expect(blockErr.code).toBe('COVERAGE_GAP')
    expect(store.getTask(collect.id)?.parentTaskId).toBeNull()

    const chainPatch: WorkOrderPatch = {
      orderId: order.id,
      expectedRevision: getWorkOrder(store, order.id)!.revision,
      reason: '建立前置依赖以验证环路门槛',
      operations: [{ type: 'set_dependency', taskId: prereq.id, parentTaskId: collect.id }]
    }
    expect(previewWorkOrderPatch(store, chainPatch, { now: NOW }).allowed).toBe(true)
    applyWorkOrderPatch(store, chainPatch, { now: NOW })
    const cycle = expectCoverageError(() =>
      previewWorkOrderPatch(
        store,
        {
          orderId: order.id,
          expectedRevision: getWorkOrder(store, order.id)!.revision,
          reason: '制造循环依赖',
          operations: [{ type: 'set_dependency', taskId: collect.id, parentTaskId: prereq.id }]
        },
        { now: NOW }
      )
    )
    expect(cycle.code).toBe('WORK_ORDER_PATCH_DEPENDENCY_CYCLE')
  })

  it('D5：set_dependency 沿完整多前置图拒绝穿过多链节点的环，关系与版本不变', () => {
    const order = makeActiveOrder([registeredCriterion()])
    const q = makeTask('Q')
    const t = makeTask('T')
    const m = makeTask('M：多前置', { dependsOnTaskIds: [q.id, t.id] })
    const p = makeTask('P：依赖 M', { parentTaskId: m.id })
    const before = getWorkOrder(store, order.id)!.revision
    const patch: WorkOrderPatch = {
      orderId: order.id,
      expectedRevision: before,
      reason: '制造 T → P → M → T 的多链环',
      operations: [{ type: 'set_dependency', taskId: t.id, parentTaskId: p.id }]
    }

    const error = expectCoverageError(() => applyWorkOrderPatch(store, patch, { now: NOW }))
    expect(error.code).toBe('WORK_ORDER_PATCH_DEPENDENCY_CYCLE')
    expect(store.listTaskDependencies(t.id)).toEqual([])
    expect(getWorkOrder(store, order.id)!.revision).toBe(before)
  })
})

describe('M5-B 版本门槛与输入完整性', () => {
  it('preview 对过期 revision 报 blocker；apply 抛 VERSION_CONFLICT 且不写任务/不改版本；预览后版本变化同样被拒', () => {
    const order = makeActiveOrder([registeredCriterion()])
    activeOrderIdForLinks = order.id
    const collect = makeTask('采集注册')
    const unrelated = makeTask('无关的待办任务')
    directLink(collect.id, ['registered'])
    const rev = order.revision

    const stale: WorkOrderPatch = {
      orderId: order.id,
      expectedRevision: rev - 1,
      reason: '使用旧版本提交取消',
      operations: [{ type: 'cancel_task', taskId: unrelated.id }]
    }
    const staleSim = previewWorkOrderPatch(store, stale, { now: NOW })
    expect(staleSim.allowed).toBe(false)
    expect(staleSim.rejectionCodes).toContain('VERSION_CONFLICT')
    const staleErr = expectCoverageError(() => applyWorkOrderPatch(store, stale, { now: NOW }))
    expect(staleErr.code).toBe('VERSION_CONFLICT')
    expect(staleErr.details).toMatchObject({ expectedRevision: rev - 1, currentRevision: rev })
    expect(store.getTask(unrelated.id)?.status).toBe('todo')
    expect(getWorkOrder(store, order.id)?.revision).toBe(rev)

    const patch: WorkOrderPatch = {
      orderId: order.id,
      expectedRevision: rev,
      reason: '取消无关的待办任务',
      operations: [{ type: 'cancel_task', taskId: unrelated.id }]
    }
    const fresh = previewWorkOrderPatch(store, patch, { now: NOW })
    expect(fresh.allowed).toBe(true)

    // 预览之后、apply 之前，订单 revision 被普通生命周期转换推进。
    pauseOrder(store, { orderId: order.id, expectedRevision: rev, reason: '预览后暂停' })
    const paused = getWorkOrder(store, order.id)!
    expect(paused.revision).toBe(rev + 1)
    expect(paused.state).toBe('paused')
    const lostRace = expectCoverageError(() => applyWorkOrderPatch(store, patch, { now: NOW }))
    expect(lostRace.code).toBe('VERSION_CONFLICT')
    expect(store.getTask(unrelated.id)?.status).toBe('todo')
    expect(getWorkOrder(store, order.id)?.revision).toBe(rev + 1)
  })

  it('纯函数报告重复 TaskLink / 重复 link id / 未知 criterion / 任务缺失 / 跨项目 / 不可达 support', () => {
    const criterion = registeredCriterion()
    const task = (id: string, project: string = 'p-cov'): WorkOrderCoverageTask => ({
      id,
      projectId: project,
      title: id,
      status: 'todo',
      parentTaskId: null,
      assignee: 'manager-1',
      estimatedCostUsd: 10,
      actualCostUsd: 0
    })
    const baseLink = (overrides: Partial<WorkOrderTaskLink>): WorkOrderTaskLink => ({
      id: 'link-base',
      taskId: 't1',
      orderId: 'o-cov',
      projectId: 'p-cov',
      baselineVersion: 1,
      purpose: 'direct',
      criterionIds: ['registered'],
      supports: [],
      purposeNote: '',
      question: null,
      stopCondition: null,
      reviewAt: null,
      resourceLimit: null,
      createdAt: NOW,
      updatedAt: NOW,
      ...overrides
    })
    const baseInput = {
      orderId: 'o-cov',
      projectId: 'p-cov',
      baselineVersion: 1,
      ownerId: 'owner-1',
      deadline: '2026-12-31T00:00:00.000Z',
      criteria: [criterion],
      tasks: [task('t1'), task('t2'), task('t3')],
      now: NOW
    }

    const duplicateTask = computeWorkOrderCoverage({
      ...baseInput,
      taskLinks: [
        baseLink({ id: 'l1', taskId: 't1' }),
        baseLink({ id: 'l2', taskId: 't1' })
      ]
    })
    expect(duplicateTask.issues.map((issue) => issue.code)).toContain('WORK_ORDER_COVERAGE_DUPLICATE_TASK_LINK')
    expect(duplicateTask.criteria[0].status).toBe('uncovered')

    const unknownCriterion = computeWorkOrderCoverage({
      ...baseInput,
      taskLinks: [baseLink({ id: 'l3', taskId: 't2', criterionIds: ['ghost'] })]
    })
    expect(unknownCriterion.issues.map((issue) => issue.code)).toContain('WORK_ORDER_COVERAGE_UNKNOWN_CRITERION')
    expect(unknownCriterion.criteria[0].status).toBe('uncovered')

    const missingTask = computeWorkOrderCoverage({
      ...baseInput,
      taskLinks: [baseLink({ id: 'l4', taskId: 'missing' })]
    })
    expect(missingTask.issues.map((issue) => issue.code)).toContain('WORK_ORDER_COVERAGE_LINK_TASK_NOT_FOUND')

    const duplicateLinkId = computeWorkOrderCoverage({
      ...baseInput,
      taskLinks: [
        baseLink({ id: 'same', taskId: 't1' }),
        baseLink({ id: 'same', taskId: 't2' })
      ]
    })
    expect(duplicateLinkId.issues.map((issue) => issue.code)).toContain('WORK_ORDER_COVERAGE_DUPLICATE_LINK_ID')

    const crossProject = computeWorkOrderCoverage({
      ...baseInput,
      tasks: [task('t1', 'p-other')],
      taskLinks: [baseLink({ id: 'l5', taskId: 't1' })]
    })
    expect(crossProject.issues.map((issue) => issue.code)).toContain('WORK_ORDER_COVERAGE_CROSS_PROJECT_TASK')

    const supportUnreachable = computeWorkOrderCoverage({
      ...baseInput,
      taskLinks: [
        baseLink({
          id: 'support-1',
          taskId: 't3',
          purpose: 'support',
          criterionIds: [],
          supports: ['t2'],
          purposeNote: '无下游 link'
        })
      ]
    })
    expect(supportUnreachable.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining([
        'WORK_ORDER_COVERAGE_SUPPORT_TARGET_UNLINKED',
        'WORK_ORDER_COVERAGE_SUPPORT_UNREACHABLE'
      ])
    )
    expect(supportUnreachable.criteria[0].status).toBe('uncovered')
  })
})
