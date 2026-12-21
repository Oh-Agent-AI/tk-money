/**
 * TK-Money V1.4 R4 M5-B（PM-06–PM-08）：纯函数覆盖检查与级联模拟引擎。
 *
 * 职责：根据当前基线条件、当前版本 TaskLink、任务依赖图（tasks.parentTaskId）与
 * 调用方注入的有效证据，计算每个条件的 verified / covered / partial / uncovered，
 * 并对取消 / 跳过 / 替换 / 改依赖 / 补 link 的整批补丁做纯内存模拟。
 *
 * 本文件不访问数据库、不读取系统时间以外的外部事实、不写验收快照。数据库包装
 * 在 src/utility/db/work-order-coverage.ts（getWorkOrderCoverage / previewWorkOrderPatch /
 * applyWorkOrderPatch）。
 */
import type { TaskStatus } from '../shared/contracts'
import type { WorkOrderCriterion, WorkOrderTaskLink } from '../shared/work-order-contracts'
import {
  WORK_ORDER_COVERAGE_ERROR_CODES as C,
  WorkOrderCoverageError,
  type WorkOrderCoverageErrorCode,
  type WorkOrderCoverageEvidence,
  type WorkOrderCoverageInput,
  type WorkOrderCoverageIssue,
  type WorkOrderCoverageObservation,
  type WorkOrderCoveragePath,
  type WorkOrderCoveragePathState,
  type WorkOrderCoverageReport,
  type WorkOrderCoverageStateInput,
  type WorkOrderCoverageStatus,
  type WorkOrderCoverageTask,
  type WorkOrderCoverageUncertainty,
  type WorkOrderCriterionCoverage,
  type WorkOrderPatch,
  type WorkOrderPatchBlocker,
  type WorkOrderPatchImpact,
  type WorkOrderPatchLinkChange,
  type WorkOrderPatchSimulation,
  type WorkOrderPatchTaskChange,
  type WorkOrderTaskAvailability,
  type WorkOrderTaskAvailabilityEntry
} from '../shared/work-order-coverage-contracts'

const LIVE_STATUSES: readonly TaskStatus[] = ['todo', 'running', 'review', 'needs_you']
const PATCHABLE_ORDER_STATES: readonly string[] = ['active', 'paused', 'in_review']

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function isIsoTime(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Date.parse(value))
}

function uniqueStrings(items: readonly string[]): string[] {
  return [...new Set(items)]
}

function stateForAvailability(availability: WorkOrderTaskAvailability): WorkOrderCoveragePathState {
  switch (availability) {
    case 'ready':
    case 'active':
      return 'live'
    case 'waiting':
      return 'waiting'
    case 'blocked':
      return 'blocked'
    case 'done':
      return 'done_unverified'
    case 'failed':
      return 'failed'
    case 'cancelled':
      return 'cancelled'
  }
}

const PATH_STATE_SEVERITY: Record<WorkOrderCoveragePathState, number> = {
  live: 0,
  waiting: 1,
  done_unverified: 2,
  blocked: 3,
  failed: 4,
  cancelled: 5
}

function stateReason(state: WorkOrderCoveragePathState, entry: WorkOrderTaskAvailabilityEntry | undefined): string {
  if (state === 'live') return '任务仍可执行，等待产出与验收'
  if (state === 'waiting') return '等待上游任务完成'
  if (state === 'cancelled') return '任务已取消'
  if (state === 'failed') return entry?.reason ?? '任务失败'
  if (state === 'blocked') return entry?.reason ?? '上游依赖阻塞'
  return '任务已完成，但没有合格证据不算 verified'
}

function dependencyTaskIdsOf(task: WorkOrderCoverageTask): string[] {
  return task.dependsOnTaskIds ?? (task.parentTaskId ? [task.parentTaskId] : [])
}

function computeTaskAvailability(
  task: WorkOrderCoverageTask,
  tasksById: Map<string, WorkOrderCoverageTask>,
  projectId: string
): WorkOrderTaskAvailabilityEntry {
  const dependencyChain: string[] = []
  const blockedBy: string[] = []
  const waitingOn: string[] = []
  const directDependencies = dependencyTaskIdsOf(task)
  const base = {
    taskId: task.id,
    title: task.title,
    status: task.status,
    parentTaskId: task.parentTaskId,
    dependsOnTaskIds: directDependencies
  }
  if (task.status === 'cancelled' || task.status === 'failed' || task.status === 'done') {
    return { ...base, availability: task.status, reason: null, blockedByTaskIds: [], waitingOnTaskIds: [], dependencyChain }
  }
  const visiting = new Set<string>([task.id])
  let blockedReason: string | null = null
  const visit = (cursor: WorkOrderCoverageTask, chain: string[]): void => {
    for (const parentId of dependencyTaskIdsOf(cursor)) {
      if (!dependencyChain.includes(parentId)) dependencyChain.push(parentId)
      if (visiting.has(parentId)) {
        blockedReason = '任务依赖形成环路: ' + [...chain, parentId].join(' -> ')
        blockedBy.push(parentId)
        return
      }
      const parent = tasksById.get(parentId)
      if (!parent) {
        blockedReason = '上游任务不存在: ' + parentId
        blockedBy.push(parentId)
        return
      }
      if (parent.projectId !== projectId) {
        blockedReason = '上游任务不属于当前项目: ' + parentId
        blockedBy.push(parentId)
        return
      }
      if (parent.status === 'cancelled') {
        blockedReason = '上游任务已取消: ' + parent.title
        blockedBy.push(parentId)
        return
      }
      if (parent.status === 'failed') {
        blockedReason = '上游任务失败: ' + parent.title
        blockedBy.push(parentId)
        return
      }
      if (parent.status === 'done') continue
      if (!waitingOn.includes(parentId)) waitingOn.push(parentId)
      visiting.add(parentId)
      visit(parent, [...chain, parentId])
      visiting.delete(parentId)
      if (blockedReason !== null) return
    }
  }
  visit(task, [task.id])
  if (blockedReason !== null) {
    return { ...base, availability: 'blocked', reason: blockedReason, blockedByTaskIds: blockedBy, waitingOnTaskIds: [], dependencyChain }
  }
  if (waitingOn.length > 0) {
    return { ...base, availability: 'waiting', reason: '等待上游任务完成', blockedByTaskIds: [], waitingOnTaskIds: waitingOn, dependencyChain }
  }
  return {
    ...base,
    availability: task.status === 'todo' ? 'ready' : 'active',
    reason: null,
    blockedByTaskIds: [],
    waitingOnTaskIds: [],
    dependencyChain
  }
}

function dedupeIssues(issues: WorkOrderCoverageIssue[]): WorkOrderCoverageIssue[] {
  const seen = new Set<string>()
  const out: WorkOrderCoverageIssue[] = []
  for (const issue of issues) {
    const key = [issue.code, issue.criterionId ?? '', issue.taskId ?? '', issue.linkId ?? '', issue.evidenceId ?? ''].join('|')
    if (seen.has(key)) continue
    seen.add(key)
    out.push(issue)
  }
  return out
}

function dedupeUncertainties(items: WorkOrderCoverageUncertainty[]): WorkOrderCoverageUncertainty[] {
  const seen = new Set<string>()
  const out: WorkOrderCoverageUncertainty[] = []
  for (const item of items) {
    const key = [item.code, item.criterionId ?? '', item.taskId ?? ''].join('|')
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

export function computeWorkOrderCoverage(
  input: WorkOrderCoverageInput,
  reportTaskIds?: ReadonlySet<string>
): WorkOrderCoverageReport {
  const now = input.now ?? new Date().toISOString()
  const nowMs = Date.parse(now)
  const nowValid = Number.isFinite(nowMs)
  const issues: WorkOrderCoverageIssue[] = []

  const criteriaById = new Map<string, WorkOrderCriterion>()
  const criterionList: WorkOrderCriterion[] = []
  for (const criterion of input.criteria) {
    if (criteriaById.has(criterion.id)) {
      issues.push({
        code: 'WORK_ORDER_COVERAGE_DUPLICATE_CRITERION',
        severity: 'error',
        message: '条件 id 重复: ' + criterion.id,
        criterionId: criterion.id
      })
      continue
    }
    criteriaById.set(criterion.id, criterion)
    criterionList.push(criterion)
  }

  const tasksById = new Map<string, WorkOrderCoverageTask>()
  for (const task of input.tasks) {
    if (tasksById.has(task.id)) {
      issues.push({
        code: 'WORK_ORDER_COVERAGE_DUPLICATE_TASK',
        severity: 'error',
        message: '任务 id 重复: ' + task.id,
        taskId: task.id
      })
      continue
    }
    tasksById.set(task.id, task)
  }

  const linkIdCounts = new Map<string, number>()
  const linkTaskCounts = new Map<string, number>()
  for (const link of input.taskLinks) {
    linkIdCounts.set(link.id, (linkIdCounts.get(link.id) ?? 0) + 1)
    linkTaskCounts.set(link.taskId, (linkTaskCounts.get(link.taskId) ?? 0) + 1)
  }

  const validLinks: WorkOrderTaskLink[] = []
  for (const link of input.taskLinks) {
    const errors: WorkOrderCoverageIssue[] = []
    const addError = (code: string, message: string, extra: Partial<WorkOrderCoverageIssue> = {}): void => {
      errors.push({ code, severity: 'error', message, taskId: link.taskId, linkId: link.id, ...extra })
    }
    if ((linkIdCounts.get(link.id) ?? 0) > 1) {
      addError('WORK_ORDER_COVERAGE_DUPLICATE_LINK_ID', '重复的 link id: ' + link.id)
    }
    if ((linkTaskCounts.get(link.taskId) ?? 0) > 1) {
      addError('WORK_ORDER_COVERAGE_DUPLICATE_TASK_LINK', '同一任务存在多条 TaskLink: ' + link.taskId)
    }
    if (link.orderId !== input.orderId) addError('WORK_ORDER_COVERAGE_LINK_ORDER_MISMATCH', 'TaskLink 属于其它工单')
    if (link.projectId !== input.projectId) addError('WORK_ORDER_COVERAGE_LINK_PROJECT_MISMATCH', 'TaskLink 属于其它项目')
    if (link.baselineVersion !== input.baselineVersion) {
      addError('WORK_ORDER_COVERAGE_LINK_BASELINE_MISMATCH', 'TaskLink 属于其它基线版本')
    }
    if (link.purpose !== 'direct' && link.purpose !== 'support' && link.purpose !== 'exploration') {
      addError('WORK_ORDER_COVERAGE_LINK_PURPOSE_INVALID', 'TaskLink purpose 无效: ' + String(link.purpose))
    }
    const task = tasksById.get(link.taskId)
    if (!task) addError('WORK_ORDER_COVERAGE_LINK_TASK_NOT_FOUND', 'TaskLink 引用的任务不存在: ' + link.taskId)
    else if (task.projectId !== input.projectId) addError('WORK_ORDER_COVERAGE_CROSS_PROJECT_TASK', 'TaskLink 任务不属于该工单项目')
    const seenCriteria = new Set<string>()
    for (const criterionId of link.criterionIds) {
      if (seenCriteria.has(criterionId)) {
        addError('WORK_ORDER_COVERAGE_DUPLICATE_CRITERION_REFERENCE', 'TaskLink 重复引用条件: ' + criterionId, { criterionId })
      }
      seenCriteria.add(criterionId)
      if (!criteriaById.has(criterionId)) {
        addError('WORK_ORDER_COVERAGE_UNKNOWN_CRITERION', 'TaskLink 引用了未知条件: ' + criterionId, { criterionId })
      }
    }
    if (link.purpose === 'direct' && link.criterionIds.length === 0) {
      addError('WORK_ORDER_COVERAGE_LINK_SHAPE_INVALID', 'direct TaskLink 必须列出 criterionIds')
    }
    if (link.purpose === 'support' && (link.supports.length === 0 || !hasText(link.purposeNote))) {
      addError('WORK_ORDER_COVERAGE_LINK_SHAPE_INVALID', 'support TaskLink 必须列出 supports 并说明 purposeNote')
    }
    if (link.purpose === 'exploration' && (!hasText(link.question) || !hasText(link.stopCondition))) {
      addError('WORK_ORDER_COVERAGE_LINK_SHAPE_INVALID', 'exploration TaskLink 必须写明 question 与 stopCondition')
    }
    if (link.supports.includes(link.taskId)) {
      addError('WORK_ORDER_COVERAGE_LINK_SHAPE_INVALID', '任务不能把自己列为下游任务')
    }
    if (errors.length > 0) {
      issues.push(...errors)
      continue
    }
    validLinks.push(link)
  }

  const coverageLinks = validLinks.filter(
    (link) => link.purpose === 'direct' || link.purpose === 'support'
  )
  const linkByTask = new Map<string, WorkOrderTaskLink>()
  for (const link of coverageLinks) linkByTask.set(link.taskId, link)

  for (const link of coverageLinks) {
    for (const supportId of link.supports) {
      const supportTask = tasksById.get(supportId)
      if (!supportTask) {
        issues.push({
          code: 'WORK_ORDER_COVERAGE_SUPPORT_TARGET_MISSING',
          severity: 'error',
          message: 'supports 引用的任务不存在: ' + supportId,
          taskId: link.taskId,
          linkId: link.id
        })
        continue
      }
      if (supportTask.projectId !== input.projectId) {
        issues.push({
          code: 'WORK_ORDER_COVERAGE_CROSS_PROJECT_SUPPORT',
          severity: 'error',
          message: 'supports 引用跨项目任务: ' + supportId,
          taskId: link.taskId,
          linkId: link.id
        })
      }
      if (!linkByTask.has(supportId)) {
        issues.push({
          code: 'WORK_ORDER_COVERAGE_SUPPORT_TARGET_UNLINKED',
          severity: 'warning',
          message: 'supports 引用的任务没有当前基线的 direct/support link，不能到达验收条件: ' + supportId,
          taskId: link.taskId,
          linkId: link.id
        })
      }
    }
  }

  const visitState = new Map<string, number>()
  let cycleReported = false
  const visitForCycle = (taskId: string): void => {
    const state = visitState.get(taskId) ?? 0
    if (state === 2) return
    if (state === 1) {
      if (!cycleReported) {
        issues.push({
          code: 'WORK_ORDER_COVERAGE_SUPPORT_CYCLE',
          severity: 'error',
          message: 'TaskLink supports 引用形成环路',
          taskId
        })
        cycleReported = true
      }
      return
    }
    visitState.set(taskId, 1)
    const link = linkByTask.get(taskId)
    if (link) {
      for (const next of link.supports) if (linkByTask.has(next)) visitForCycle(next)
    }
    visitState.set(taskId, 2)
  }
  for (const link of coverageLinks) if (!visitState.has(link.taskId)) visitForCycle(link.taskId)

  const reachCache = new Map<string, Set<string>>()
  const reaching = new Set<string>()
  const reach = (taskId: string): Set<string> => {
    const cached = reachCache.get(taskId)
    if (cached) return cached
    const link = linkByTask.get(taskId)
    if (!link) return new Set<string>()
    if (reaching.has(taskId)) return new Set<string>()
    reaching.add(taskId)
    const result = new Set<string>(link.criterionIds.filter((id) => criteriaById.has(id)))
    for (const next of link.supports) {
      if (!linkByTask.has(next)) continue
      for (const id of reach(next)) result.add(id)
    }
    reaching.delete(taskId)
    reachCache.set(taskId, result)
    return result
  }
  for (const link of coverageLinks) reach(link.taskId)
  for (const link of coverageLinks) {
    if (link.purpose === 'support' && reach(link.taskId).size === 0) {
      issues.push({
        code: 'WORK_ORDER_COVERAGE_SUPPORT_UNREACHABLE',
        severity: 'warning',
        message: '支撑任务无法沿 supports 链到达任何验收条件: ' + link.taskId,
        taskId: link.taskId,
        linkId: link.id
      })
    }
  }

  const availabilityById = new Map<string, WorkOrderTaskAvailabilityEntry>()
  for (const task of tasksById.values()) {
    // Keep the full project lookup for dependency resolution, even for a scoped report.
    if (reportTaskIds && !reportTaskIds.has(task.id)) continue
    availabilityById.set(task.id, computeTaskAvailability(task, tasksById, input.projectId))
  }

  const evidenceByCriterion = new Map<string, WorkOrderCoverageEvidence[]>()
  const rejectedByCriterion = new Map<string, { evidenceId: string; code: string; message: string }[]>()
  const seenEvidenceIds = new Set<string>()
  for (const evidence of input.evidence ?? []) {
    if (seenEvidenceIds.has(evidence.id)) {
      issues.push({
        code: 'WORK_ORDER_COVERAGE_DUPLICATE_EVIDENCE',
        severity: 'error',
        message: '证据 id 重复: ' + evidence.id,
        evidenceId: evidence.id,
        criterionId: evidence.criterionId
      })
      continue
    }
    seenEvidenceIds.add(evidence.id)
    if (!criteriaById.has(evidence.criterionId)) {
      issues.push({
        code: 'WORK_ORDER_COVERAGE_EVIDENCE_UNKNOWN_CRITERION',
        severity: 'error',
        message: '证据引用了未知条件: ' + evidence.criterionId,
        evidenceId: evidence.id,
        criterionId: evidence.criterionId
      })
      continue
    }
    const rejectedList = rejectedByCriterion.get(evidence.criterionId) ?? []
    const rejectedBefore = rejectedList.length
    const reject = (code: string, message: string): void => {
      rejectedList.push({ evidenceId: evidence.id, code, message })
    }
    if (evidence.orderId !== undefined && evidence.orderId !== null && evidence.orderId !== input.orderId) {
      reject('EVIDENCE_ORDER_MISMATCH', '证据属于其它工单')
    } else if (evidence.baselineVersion !== input.baselineVersion) {
      reject('EVIDENCE_BASELINE_MISMATCH', '证据属于其它基线版本，必须显式采纳后才能用于当前验收')
    } else if (evidence.revoked === true) {
      reject('EVIDENCE_REVOKED', '证据已撤销')
    } else if (evidence.expiresAt !== undefined && evidence.expiresAt !== null) {
      if (!isIsoTime(evidence.expiresAt)) reject('EVIDENCE_EXPIRY_INVALID', '证据 expiresAt 不是可解析时间')
      else if (nowValid && Date.parse(evidence.expiresAt) <= nowMs) reject('EVIDENCE_EXPIRED', '证据已过期')
    }
    if (rejectedList.length > rejectedBefore) {
      rejectedByCriterion.set(evidence.criterionId, rejectedList)
      continue
    }
    if (evidence.verdict !== 'passed' && evidence.verdict !== 'failed' && evidence.verdict !== 'pending' && evidence.verdict !== 'inconclusive') {
      rejectedList.push({ evidenceId: evidence.id, code: 'EVIDENCE_VERDICT_INVALID', message: '未知的证据结论' })
      rejectedByCriterion.set(evidence.criterionId, rejectedList)
      continue
    }
    const previous = evidenceByCriterion.get(evidence.criterionId) ?? []
    previous.push(evidence)
    evidenceByCriterion.set(evidence.criterionId, previous)
  }

  const preferredOwner = (task: WorkOrderCoverageTask | undefined): string | null => {
    const assignee = task?.assignee?.trim()
    if (assignee && assignee !== '未指派') return assignee
    const owner = input.ownerId?.trim()
    return owner ? owner : null
  }

  const buildPaths = (criterionId: string, directTaskIds: string[], supportTaskIds: string[]): WorkOrderCoveragePath[] => {
    const paths: WorkOrderCoveragePath[] = []
    const seenChains = new Set<string>()
    const addPath = (taskIds: string[]): void => {
      const key = taskIds.join('>')
      if (seenChains.has(key)) return
      seenChains.add(key)
      const entries = taskIds.map((id) => availabilityById.get(id))
      const states: WorkOrderCoveragePathState[] = entries.map((entry) =>
        entry ? stateForAvailability(entry.availability) : 'blocked'
      )
      const badStates = states.filter((state) => state !== 'live' && state !== 'waiting')
      const viable = badStates.length === 0
      let state: WorkOrderCoveragePathState = 'live'
      for (const candidate of states) {
        if (PATH_STATE_SEVERITY[candidate] > PATH_STATE_SEVERITY[state]) state = candidate
      }
      const nonviableIndex = states.findIndex((candidate) => candidate !== 'live' && candidate !== 'waiting')
      const terminalTaskId = taskIds[taskIds.length - 1]
      const terminalEntry = entries[entries.length - 1]
      const terminalTask = tasksById.get(terminalTaskId)
      const terminalLink = linkByTask.get(terminalTaskId)
      const reason = viable
        ? stateReason(state, terminalEntry)
        : stateReason(states[nonviableIndex] ?? state, entries[nonviableIndex])
      paths.push({
        criterionId,
        taskIds: [...taskIds],
        linkIds: taskIds.map((id) => linkByTask.get(id)?.id ?? ''),
        terminalTaskId,
        via: taskIds.length > 1 ? 'support' : 'direct',
        state,
        viable,
        reason,
        owner: preferredOwner(terminalTask),
        reviewAt: terminalLink?.reviewAt ?? null,
        estimatedCostUsd: typeof terminalTask?.estimatedCostUsd === 'number' ? terminalTask.estimatedCostUsd : null
      })
    }
    for (const taskId of directTaskIds) addPath([taskId])
    for (const start of supportTaskIds) {
      const walk = (current: string, chain: string[]): void => {
        if (paths.length > 200) return
        const link = linkByTask.get(current)
        if (!link) return
        for (const next of link.supports) {
          if (chain.includes(next)) continue
          const nextLink = linkByTask.get(next)
          if (!nextLink) continue
          if (directTaskIds.includes(next)) addPath([...chain, next])
          walk(next, [...chain, next])
        }
      }
      walk(start, [start])
    }
    return paths
  }

  const criterionCoverages: WorkOrderCriterionCoverage[] = []
  for (const criterion of criterionList) {
    const terminalLinks = coverageLinks.filter((link) => link.criterionIds.includes(criterion.id))
    const directTaskIds = uniqueStrings(terminalLinks.map((link) => link.taskId))
    const supportTaskIds = uniqueStrings(
      coverageLinks
        .filter((link) => !link.criterionIds.includes(criterion.id) && reach(link.taskId).has(criterion.id))
        .map((link) => link.taskId)
    )
    const paths = buildPaths(criterion.id, directTaskIds, supportTaskIds)

    const validEvidence = evidenceByCriterion.get(criterion.id) ?? []
    const verifiedEvidenceIds = validEvidence.filter((item) => item.verdict === 'passed').map((item) => item.id)
    const failedEvidenceIds = validEvidence.filter((item) => item.verdict === 'failed').map((item) => item.id)
    const pendingEvidenceIds = validEvidence
      .filter((item) => item.verdict === 'pending' || item.verdict === 'inconclusive')
      .map((item) => item.id)
    const rejectedEvidence = rejectedByCriterion.get(criterion.id) ?? []

    const observations: WorkOrderCoverageObservation[] = []
    for (const link of coverageLinks) {
      if (!link.reviewAt) continue
      if (!reach(link.taskId).has(criterion.id)) continue
      const task = tasksById.get(link.taskId)
      if (!task) continue
      const owner = preferredOwner(task)
      const parsedAt = Date.parse(link.reviewAt)
      const inFuture = Number.isFinite(parsedAt) && (!nowValid || parsedAt > nowMs)
      let reason: string | null = null
      if (!Number.isFinite(parsedAt)) reason = 'reviewAt 不是可解析时间'
      else if (!inFuture) reason = '复查时间已过'
      else if (!owner) reason = '没有责任人'
      else if (task.status === 'cancelled') reason = '任务已取消'
      else if (task.status === 'failed') reason = '任务失败'
      observations.push({
        criterionId: criterion.id,
        taskId: link.taskId,
        linkId: link.id,
        owner,
        reviewAt: link.reviewAt,
        active: reason === null,
        reason
      })
    }

    let status: WorkOrderCoverageStatus = 'uncovered'
    const reasons: string[] = []
    if (verifiedEvidenceIds.length > 0 && failedEvidenceIds.length > 0) {
      status = 'partial'
      reasons.push('EVIDENCE_CONFLICT')
    } else if (verifiedEvidenceIds.length > 0) {
      status = 'verified'
      reasons.push('EVIDENCE_VERIFIED')
    } else if (failedEvidenceIds.length > 0) {
      status = 'covered'
      reasons.push('EVIDENCE_FAILED')
    } else {
      const liveDirect = paths.some((path) => path.via === 'direct' && path.viable)
      const activeObservation = observations.some((item) => item.active)
      if (liveDirect || activeObservation) {
        status = 'covered'
        if (liveDirect) reasons.push('LIVE_TASK_PATH')
        if (activeObservation) reasons.push('OBSERVATION_ARRANGED')
      } else if (pendingEvidenceIds.length > 0) {
        status = 'partial'
        reasons.push('EVIDENCE_PENDING')
      } else if (paths.some((path) => path.via === 'direct' && path.state === 'done_unverified')) {
        status = 'partial'
        reasons.push('TASK_DONE_WITHOUT_EVIDENCE')
      } else if (paths.some((path) => path.via === 'direct' && path.state === 'failed')) {
        status = 'partial'
        reasons.push('TASK_FAILED')
      } else if (paths.some((path) => path.via === 'direct' && path.state === 'blocked')) {
        status = 'partial'
        reasons.push('TASK_BLOCKED')
      } else if (
        supportTaskIds.some((taskId) => {
          const availability = availabilityById.get(taskId)?.availability
          return availability === 'ready' || availability === 'active' || availability === 'waiting'
        })
      ) {
        status = 'partial'
        reasons.push('SUPPORT_PATH_ONLY')
      } else if (observations.length > 0) {
        status = 'partial'
        reasons.push('OBSERVATION_INCOMPLETE')
      } else {
        status = 'uncovered'
        reasons.push('NO_COVERAGE_PATH')
        if (paths.some((path) => path.state === 'cancelled')) reasons.push('TASK_CANCELLED')
      }
    }

    const gap = criterion.required && (status === 'partial' || status === 'uncovered')
    const remediation: string[] = []
    if (gap) {
      if (reasons.includes('TASK_DONE_WITHOUT_EVIDENCE')) {
        remediation.push('任务完成不等于条件已核验：按已确认的核验方法补充有效证据，或恢复可执行任务。')
      }
      if (reasons.includes('EVIDENCE_PENDING')) remediation.push('等待或补全有效验收证据；pending 不能当作通过。')
      if (reasons.includes('EVIDENCE_CONFLICT')) remediation.push('核对相互冲突的有效证据并重新验收。')
      if (reasons.includes('TASK_BLOCKED')) remediation.push('解除上游阻塞或调整依赖，恢复可执行路径。')
      if (reasons.includes('TASK_FAILED')) remediation.push('同批提供替代任务（replace_task / link_task），或提交基线变更。')
      if (reasons.includes('TASK_CANCELLED') || reasons.includes('NO_COVERAGE_PATH')) {
        remediation.push('为该条件添加或替换 direct 任务并关联（link_task / replace_task），或提交基线变更由 CEO 确认。')
      }
      if (reasons.includes('OBSERVATION_INCOMPLETE')) remediation.push('补全观测安排的责任人和未来复查时间。')
      if (reasons.includes('SUPPORT_PATH_ONLY')) remediation.push('支撑任务不能单独证明条件：补充直接覆盖该条件的任务。')
      if (remediation.length === 0) remediation.push('为必需条件补充有效的直接覆盖路径或证据。')
    }

    const uncertainties: WorkOrderCoverageUncertainty[] = []
    if (criterion.required) {
      const viableDirectPaths = paths.filter((path) => path.via === 'direct' && path.viable)
      for (const path of viableDirectPaths) {
        const task = tasksById.get(path.terminalTaskId)
        const link = linkByTask.get(path.terminalTaskId)
        if (!task) continue
        const estimate = task.estimatedCostUsd
        if (typeof estimate !== 'number' || !Number.isFinite(estimate) || estimate < 0) {
          uncertainties.push({
            code: 'WORK_ORDER_COVERAGE_COST_UNKNOWN',
            kind: 'cost',
            message: '任务「' + task.title + '」缺少有效的成本估算。',
            criterionId: criterion.id,
            taskId: task.id,
            blocking: false
          })
        } else if (typeof task.actualCostUsd === 'number' && task.actualCostUsd > estimate) {
          uncertainties.push({
            code: 'WORK_ORDER_COVERAGE_COST_OVER_ESTIMATE',
            kind: 'cost',
            message: '任务「' + task.title + '」的实际成本已超过估算。',
            criterionId: criterion.id,
            taskId: task.id,
            blocking: false
          })
        }
        if (!link?.reviewAt) {
          uncertainties.push({
            code: 'WORK_ORDER_COVERAGE_REVIEW_TIME_UNKNOWN',
            kind: 'schedule',
            message: '任务「' + task.title + '」的 link 未约定 reviewAt，工期不能判断。',
            criterionId: criterion.id,
            taskId: task.id,
            blocking: false
          })
        } else if (Number.isFinite(Date.parse(link.reviewAt)) && (!nowValid || Date.parse(link.reviewAt) <= nowMs)) {
          uncertainties.push({
            code: 'WORK_ORDER_COVERAGE_REVIEW_OVERDUE',
            kind: 'schedule',
            message: '任务「' + task.title + '」的复查时间已过。',
            criterionId: criterion.id,
            taskId: task.id,
            blocking: false
          })
        }
      }
      for (const observation of observations.filter((item) => item.active)) {
        const link = linkByTask.get(observation.taskId)
        if (link && !link.resourceLimit) {
          uncertainties.push({
            code: 'WORK_ORDER_COVERAGE_RESOURCE_LIMIT_UNKNOWN',
            kind: 'cost',
            message: '观测安排没有约定资源上限（resourceLimit），成本不能判断。',
            criterionId: criterion.id,
            taskId: observation.taskId,
            blocking: false
          })
        }
      }
    }

    criterionCoverages.push({
      criterionId: criterion.id,
      statement: criterion.statement,
      required: criterion.required,
      status,
      gap,
      reasons,
      verifiedEvidenceIds,
      failedEvidenceIds,
      pendingEvidenceIds,
      rejectedEvidence,
      directTaskIds,
      supportTaskIds,
      paths,
      observations,
      uncertainties: dedupeUncertainties(uncertainties),
      remediation,
      target: criterion.target
    })
  }

  const gapCriterionIds = criterionCoverages.filter((item) => item.gap).map((item) => item.criterionId)
  const gapCoverages = criterionCoverages.filter((item) => item.gap)
  const affectedTaskSet = new Set<string>()
  for (const coverage of gapCoverages) {
    for (const id of coverage.directTaskIds) affectedTaskSet.add(id)
    for (const id of coverage.supportTaskIds) affectedTaskSet.add(id)
    for (const path of coverage.paths) for (const id of path.taskIds) affectedTaskSet.add(id)
  }
  const childrenByParent = new Map<string, string[]>()
  for (const task of tasksById.values()) {
    if (reportTaskIds && !reportTaskIds.has(task.id)) continue
    for (const parentId of dependencyTaskIdsOf(task)) {
      const list = childrenByParent.get(parentId) ?? []
      list.push(task.id)
      childrenByParent.set(parentId, list)
    }
  }
  const affectedQueue = [...affectedTaskSet]
  while (affectedQueue.length > 0) {
    const current = affectedQueue.shift() as string
    for (const child of childrenByParent.get(current) ?? []) {
      if (affectedTaskSet.has(child)) continue
      affectedTaskSet.add(child)
      affectedQueue.push(child)
    }
  }

  const taskAvailability = [...availabilityById.values()]
  const alternativePaths = criterionCoverages.flatMap((item) => item.paths.filter((path) => path.viable))
  const uncertainties = dedupeUncertainties(criterionCoverages.flatMap((item) => item.uncertainties))
  if (input.deadline == null || !Number.isFinite(Date.parse(input.deadline))) {
    uncertainties.push({
      code: 'WORK_ORDER_COVERAGE_DEADLINE_UNKNOWN',
      kind: 'schedule',
      message: '基线没有可用的截止时间 deadline。',
      blocking: false
    })
  }

  const required = criterionCoverages.filter((item) => item.required)
  const countStatus = (status: WorkOrderCoverageStatus, filterRequired = false): number =>
    criterionCoverages.filter((item) => (!filterRequired || item.required) && item.status === status).length
  const summary = {
    requiredTotal: required.length,
    optionalTotal: criterionCoverages.length - required.length,
    verified: countStatus('verified'),
    covered: countStatus('covered'),
    partial: countStatus('partial'),
    uncovered: countStatus('uncovered'),
    requiredVerified: countStatus('verified', true),
    requiredCovered: countStatus('covered', true),
    requiredPartial: countStatus('partial', true),
    requiredUncovered: countStatus('uncovered', true),
    requiredGapCount: gapCriterionIds.length,
    evidenceBackedRequired: required.filter(
      (item) => item.verifiedEvidenceIds.length > 0 || item.failedEvidenceIds.length > 0
    ).length
  }

  return {
    orderId: input.orderId,
    projectId: input.projectId,
    baselineVersion: input.baselineVersion,
    evaluatedAt: now,
    criteria: criterionCoverages,
    gapCriterionIds,
    affectedTaskIds: [...affectedTaskSet],
    alternativePaths,
    readyTaskIds: taskAvailability.filter((item) => item.availability === 'ready').map((item) => item.taskId),
    activeTaskIds: taskAvailability.filter((item) => item.availability === 'active').map((item) => item.taskId),
    blockedTaskIds: taskAvailability.filter((item) => item.availability === 'blocked').map((item) => item.taskId),
    waitingTaskIds: taskAvailability.filter((item) => item.availability === 'waiting').map((item) => item.taskId),
    taskAvailability,
    uncertainties: dedupeUncertainties(uncertainties),
    issues: dedupeIssues(issues),
    summary
  }
}

// ==================== Patch 级联模拟 ====================

function failCoverage(code: WorkOrderCoverageErrorCode, message: string, details?: Record<string, unknown>): never {
  throw new WorkOrderCoverageError(code, message, { details })
}

function isAncestorOf(
  tasksById: Map<string, WorkOrderCoverageTask>,
  taskId: string,
  candidateAncestorId: string
): boolean {
  const seen = new Set<string>()
  const pending = [...(tasksById.get(taskId) ? dependencyTaskIdsOf(tasksById.get(taskId)!) : [])]
  while (pending.length > 0) {
    const parentId = pending.shift()!
    if (parentId === candidateAncestorId) return true
    if (seen.has(parentId)) continue
    seen.add(parentId)
    const parent = tasksById.get(parentId)
    if (parent) pending.push(...dependencyTaskIdsOf(parent))
  }
  return false
}

export function simulateWorkOrderPatch(
  input: WorkOrderCoverageStateInput,
  patch: WorkOrderPatch
): WorkOrderPatchSimulation {
  const now = input.now ?? new Date().toISOString()
  if (!patch || typeof patch !== 'object') failCoverage(C.PATCH_INVALID, '补丁必须是对象')
  if (patch.orderId !== input.orderId) failCoverage(C.PATCH_INVALID, '补丁的 orderId 与当前工单不一致')
  if (!Number.isInteger(patch.expectedRevision) || patch.expectedRevision < 0) {
    failCoverage(C.PATCH_INVALID, 'expectedRevision 必须是非负整数')
  }
  if (!hasText(patch.reason)) failCoverage(C.PATCH_INVALID, '补丁必须说明 reason')
  if (!Array.isArray(patch.operations) || patch.operations.length === 0) {
    failCoverage(C.PATCH_INVALID, '补丁至少需要一项操作')
  }

  const before = computeWorkOrderCoverage(input)
  const beforeErrors = before.issues.filter((issue) => issue.severity === 'error')
  if (beforeErrors.length > 0) {
    failCoverage(C.COVERAGE_INTEGRITY, '覆盖输入存在完整性错误，拒绝模拟补丁', { issues: beforeErrors })
  }

  const simTasks = new Map<string, WorkOrderCoverageTask>()
  for (const task of input.tasks) simTasks.set(task.id, { ...task })
  const simLinks = new Map<string, WorkOrderTaskLink>()
  const linkByTask = new Map<string, WorkOrderTaskLink>()
  for (const link of input.taskLinks) {
    const copy: WorkOrderTaskLink = { ...link, criterionIds: [...link.criterionIds], supports: [...link.supports] }
    simLinks.set(copy.id, copy)
    linkByTask.set(copy.taskId, copy)
  }
  const criterionIdSet = new Set(input.criteria.map((criterion) => criterion.id))
  const taskChanges: WorkOrderPatchTaskChange[] = []
  const linkChanges: WorkOrderPatchLinkChange[] = []
  const cascadedTaskIds: string[] = []
  let linkSeq = 0
  let currentOperationIndex = -1

  const requireTask = (taskId: string): WorkOrderCoverageTask => {
    const task = simTasks.get(taskId)
    if (!task) failCoverage(C.PATCH_TASK_NOT_FOUND, '任务不存在: ' + taskId, { taskId })
    return task
  }

  const cancelTree = (taskId: string, kind: 'cancelled' | 'skipped' | 'replaced', reason: string): void => {
    const task = requireTask(taskId)
    if (task.status === 'done' || task.status === 'cancelled') {
      failCoverage(C.PATCH_TASK_STATE_INVALID, '任务 ' + taskId + ' 当前状态为 ' + task.status + '，不能通过覆盖补丁取消', {
        taskId,
        status: task.status
      })
    }
    const fromStatus = task.status
    task.status = 'cancelled'
    taskChanges.push({ operationIndex: currentOperationIndex, taskId, title: task.title, kind, fromStatus, toStatus: 'cancelled', reason })
    const queue: string[] = [taskId]
    while (queue.length > 0) {
      const parentId = queue.shift() as string
      for (const child of simTasks.values()) {
        const childDependencies = dependencyTaskIdsOf(child)
        if (!childDependencies.includes(parentId)) continue
        if (childDependencies.length > 1) continue
        if (child.status !== 'todo') continue
        const childFrom = child.status
        child.status = 'cancelled'
        cascadedTaskIds.push(child.id)
        taskChanges.push({
          operationIndex: currentOperationIndex,
          taskId: child.id,
          title: child.title,
          kind: 'cascaded_cancelled',
          fromStatus: childFrom,
          toStatus: 'cancelled',
          causedByTaskId: parentId,
          reason: '上游任务已取消，隐式取消待开始后代'
        })
        queue.push(child.id)
      }
    }
  }

  for (let operationIndex = 0; operationIndex < patch.operations.length; operationIndex += 1) {
    currentOperationIndex = operationIndex
    const operation = patch.operations[operationIndex]
    switch (operation.type) {
      case 'cancel_task':
      case 'skip_task': {
        const reason = operation.reason?.trim() || patch.reason
        cancelTree(operation.taskId, operation.type === 'skip_task' ? 'skipped' : 'cancelled', reason)
        break
      }
      case 'replace_task': {
        const replacement = requireTask(operation.replacementTaskId)
        requireTask(operation.taskId)
        if (operation.replacementTaskId === operation.taskId) {
          failCoverage(C.PATCH_REPLACEMENT_INVALID, '替代任务不能是原任务自身')
        }
        if (replacement.projectId !== input.projectId) {
          failCoverage(C.PATCH_REPLACEMENT_INVALID, '替代任务不属于当前项目')
        }
        if (replacement.status !== 'todo') {
          failCoverage(C.PATCH_REPLACEMENT_INVALID, '替代任务必须是尚未开始的 todo 任务', {
            replacementTaskId: replacement.id,
            status: replacement.status
          })
        }
        if (linkByTask.has(replacement.id)) {
          failCoverage(C.PATCH_TASK_ALREADY_LINKED, '替代任务已经有 TaskLink: ' + replacement.id)
        }
        if (isAncestorOf(simTasks, replacement.id, operation.taskId)) {
          failCoverage(C.PATCH_REPLACEMENT_INVALID, '替代任务是原任务的后代，会被级联取消')
        }
        const reason = operation.reason?.trim() || patch.reason
        cancelTree(operation.taskId, 'replaced', reason)
        const oldLink = linkByTask.get(operation.taskId)
        if (oldLink) {
          linkByTask.delete(operation.taskId)
          oldLink.taskId = replacement.id
          oldLink.updatedAt = now
          linkByTask.set(replacement.id, oldLink)
          for (const candidate of simLinks.values()) {
            if (candidate.id === oldLink.id) continue
            if (candidate.supports.includes(operation.taskId)) {
              candidate.supports = uniqueStrings(
                candidate.supports.map((id) => (id === operation.taskId ? replacement.id : id))
              )
            }
          }
          linkChanges.push({
            operationIndex: currentOperationIndex,
            kind: 'transferred',
            linkId: oldLink.id,
            taskId: replacement.id,
            fromTaskId: operation.taskId,
            criterionIds: [...oldLink.criterionIds]
          })
        }
        break
      }
      case 'set_dependency': {
        const task = requireTask(operation.taskId)
        if ((task.dependencyCount ?? (task.parentTaskId ? 1 : 0)) > 1 || task.hasInputDependencies) {
          failCoverage(C.PATCH_INVALID, '多前置或含输入绑定的任务不能通过旧单父 set_dependency 覆盖依赖；请使用 PlanPatch.update_dependencies')
        }
        if (!LIVE_STATUSES.includes(task.status)) {
          failCoverage(C.PATCH_TASK_STATE_INVALID, '只能修改尚未结束任务的依赖，当前状态: ' + task.status)
        }
        const newParentId = operation.parentTaskId ?? null
        if (newParentId !== null) {
          if (newParentId === task.id) failCoverage(C.PATCH_INVALID, '任务不能依赖自己')
          const parent = simTasks.get(newParentId)
          if (!parent) failCoverage(C.PATCH_TASK_NOT_FOUND, '依赖任务不存在: ' + newParentId, { taskId: newParentId })
          if (parent.projectId !== input.projectId) failCoverage(C.PATCH_INVALID, '依赖任务不属于当前项目')
          if (isAncestorOf(simTasks, newParentId, task.id)) {
            failCoverage(C.PATCH_DEPENDENCY_CYCLE, '设置依赖会形成环路', {
              taskId: task.id,
              parentTaskId: newParentId
            })
          }
        }
        if (task.parentTaskId !== newParentId) {
          const fromParentTaskId = task.parentTaskId
          task.parentTaskId = newParentId
          task.dependsOnTaskIds = newParentId ? [newParentId] : []
          task.dependencyCount = newParentId ? 1 : 0
          taskChanges.push({
            operationIndex: currentOperationIndex,
            taskId: task.id,
            title: task.title,
            kind: 'dependency_changed',
            fromParentTaskId,
            toParentTaskId: newParentId,
            reason: operation.reason?.trim() || patch.reason
          })
        }
        break
      }
      case 'link_task': {
        const task = requireTask(operation.taskId)
        if (linkByTask.has(operation.taskId)) {
          failCoverage(C.PATCH_TASK_ALREADY_LINKED, '任务已经有关联: ' + operation.taskId)
        }
        if (!LIVE_STATUSES.includes(task.status)) {
          failCoverage(C.PATCH_TASK_STATE_INVALID, '只能关联尚未结束的任务，当前状态: ' + task.status)
        }
        if (!Array.isArray(operation.criterionIds) || operation.criterionIds.length === 0) {
          failCoverage(C.PATCH_INVALID, 'link_task 必须列出 criterionIds')
        }
        const criterionIds = uniqueStrings(operation.criterionIds)
        for (const criterionId of criterionIds) {
          if (!criterionIdSet.has(criterionId)) {
            failCoverage(C.PATCH_INVALID, 'link_task 引用了未知条件: ' + criterionId, { criterionId })
          }
        }
        if (operation.reviewAt !== undefined && operation.reviewAt !== null && !isIsoTime(operation.reviewAt)) {
          failCoverage(C.PATCH_INVALID, 'link_task reviewAt 必须是可解析 ISO 时间')
        }
        linkSeq += 1
        const linkId = 'simlink_' + operation.taskId + '_' + linkSeq
        const newLink: WorkOrderTaskLink = {
          id: linkId,
          taskId: operation.taskId,
          orderId: input.orderId,
          projectId: input.projectId,
          baselineVersion: input.baselineVersion,
          purpose: 'direct',
          criterionIds,
          supports: [],
          purposeNote: operation.purposeNote?.trim() || '同批覆盖补救：直接关联必需条件',
          question: null,
          stopCondition: null,
          reviewAt: operation.reviewAt ?? null,
          resourceLimit: operation.resourceLimit ?? null,
          createdAt: now,
          updatedAt: now
        }
        simLinks.set(linkId, newLink)
        linkByTask.set(operation.taskId, newLink)
        linkChanges.push({ operationIndex: currentOperationIndex, kind: 'created', linkId, taskId: operation.taskId, criterionIds })
        taskChanges.push({
          operationIndex: currentOperationIndex,
          taskId: task.id,
          title: task.title,
          kind: 'linked',
          fromStatus: task.status,
          toStatus: task.status,
          reason: '同批补充 direct 条件覆盖: ' + criterionIds.join(', ')
        })
        break
      }
      default: {
        const unexpected: never = operation
        failCoverage(C.PATCH_INVALID, '未知的补丁操作: ' + JSON.stringify(unexpected))
      }
    }
  }

  const afterInput: WorkOrderCoverageInput = {
    ...input,
    taskLinks: [...simLinks.values()],
    tasks: [...simTasks.values()]
  }
  const after = computeWorkOrderCoverage(afterInput)

  const beforeGap = new Set(before.gapCriterionIds)
  const afterGap = new Set(after.gapCriterionIds)
  const newGapCriterionIds = after.gapCriterionIds.filter((id) => !beforeGap.has(id))
  const closedGapCriterionIds = before.gapCriterionIds.filter((id) => !afterGap.has(id))
  const beforeStatusById = new Map(before.criteria.map((item) => [item.criterionId, item.status]))
  const affectedCriterionIds = after.criteria
    .filter((item) => beforeStatusById.get(item.criterionId) !== item.status)
    .map((item) => item.criterionId)

  const affectedTaskSet = new Set<string>()
  for (const change of taskChanges) affectedTaskSet.add(change.taskId)
  for (const change of linkChanges) affectedTaskSet.add(change.taskId)
  const availabilityBefore = new Map(before.taskAvailability.map((item) => [item.taskId, item.availability]))
  for (const item of after.taskAvailability) {
    if (availabilityBefore.get(item.taskId) !== item.availability) affectedTaskSet.add(item.taskId)
  }
  const addCriterionPaths = (criteria: WorkOrderCriterionCoverage[]): void => {
    for (const coverage of criteria) {
      for (const id of coverage.directTaskIds) affectedTaskSet.add(id)
      for (const id of coverage.supportTaskIds) affectedTaskSet.add(id)
      for (const path of coverage.paths) for (const id of path.taskIds) affectedTaskSet.add(id)
    }
  }
  addCriterionPaths(after.criteria.filter((item) => newGapCriterionIds.includes(item.criterionId)))
  addCriterionPaths(before.criteria.filter((item) => closedGapCriterionIds.includes(item.criterionId)))
  const childrenByParent = new Map<string, string[]>()
  for (const task of simTasks.values()) {
    for (const parentId of dependencyTaskIdsOf(task)) {
      const list = childrenByParent.get(parentId) ?? []
      list.push(task.id)
      childrenByParent.set(parentId, list)
    }
  }
  const affectedQueue = [...affectedTaskSet]
  while (affectedQueue.length > 0) {
    const current = affectedQueue.shift() as string
    for (const child of childrenByParent.get(current) ?? []) {
      if (affectedTaskSet.has(child)) continue
      affectedTaskSet.add(child)
      affectedQueue.push(child)
    }
  }
  const affectedTaskIds = [...affectedTaskSet]

  const costOf = (tasks: Iterable<WorkOrderCoverageTask>): { total: number; missing: string[] } => {
    let total = 0
    const missing: string[] = []
    for (const task of tasks) {
      const estimate = task.estimatedCostUsd
      if (typeof estimate === 'number' && Number.isFinite(estimate) && estimate >= 0) total += estimate
      else missing.push(task.id)
    }
    return { total, missing: missing.sort() }
  }
  const beforeCost = costOf(input.tasks)
  const afterCost = costOf(simTasks.values())
  const costChange = {
    beforeEstimatedUsd: beforeCost.total,
    afterEstimatedUsd: afterCost.total,
    deltaUsd: afterCost.total - beforeCost.total,
    tasksWithoutEstimateBefore: beforeCost.missing,
    tasksWithoutEstimateAfter: afterCost.missing,
    complete: beforeCost.missing.length === 0 && afterCost.missing.length === 0
  }
  const reviewAtBefore: Record<string, string | null> = {}
  for (const link of input.taskLinks) reviewAtBefore[link.taskId] = link.reviewAt
  const reviewAtAfter: Record<string, string | null> = {}
  for (const link of simLinks.values()) reviewAtAfter[link.taskId] = link.reviewAt

  const blockers: WorkOrderPatchBlocker[] = []
  if (input.revision !== patch.expectedRevision) {
    blockers.push({
      code: C.VERSION_CONFLICT,
      message: '版本已变化，请刷新后重试',
      details: { expectedRevision: patch.expectedRevision, currentRevision: input.revision }
    })
  }
  if (!PATCHABLE_ORDER_STATES.includes(input.state)) {
    blockers.push({
      code: C.PATCH_STATE_INVALID,
      message: '工单处于 ' + input.state + '，不能应用覆盖补丁',
      details: { state: input.state }
    })
  }
  const afterErrors = after.issues.filter((issue) => issue.severity === 'error')
  if (afterErrors.length > 0) {
    blockers.push({
      code: C.COVERAGE_INTEGRITY,
      message: '补丁后的覆盖输入存在完整性错误',
      details: { issues: afterErrors }
    })
  }
  if (newGapCriterionIds.length > 0) {
    const gapCoverages = after.criteria.filter((item) => newGapCriterionIds.includes(item.criterionId))
    blockers.push({
      code: C.COVERAGE_GAP,
      message: '补丁会让必需条件失去覆盖: ' + newGapCriterionIds.join(', '),
      details: {
        criterionIds: newGapCriterionIds,
        newGapCriterionIds,
        affectedTaskIds,
        cascadedTaskIds: [...cascadedTaskIds],
        remedies: uniqueStrings(gapCoverages.flatMap((item) => item.remediation)),
        criteria: gapCoverages.map((item) => ({
          criterionId: item.criterionId,
          statement: item.statement,
          status: item.status,
          reasons: item.reasons,
          remediation: item.remediation
        }))
      }
    })
  }

  const impact: WorkOrderPatchImpact = {
    affectedCriterionIds,
    newGapCriterionIds,
    closedGapCriterionIds,
    affectedTaskIds,
    cascadedTaskIds: [...cascadedTaskIds],
    blockedTaskIds: after.blockedTaskIds,
    readyTaskIds: after.readyTaskIds,
    alternativePaths: after.alternativePaths,
    uncertainties: after.uncertainties,
    costChange,
    reviewAtBefore,
    reviewAtAfter
  }

  return {
    orderId: input.orderId,
    projectId: input.projectId,
    expectedRevision: patch.expectedRevision,
    currentRevision: input.revision,
    baselineVersion: input.baselineVersion,
    allowed: blockers.length === 0,
    blockers,
    rejectionCodes: uniqueStrings(blockers.map((blocker) => blocker.code)),
    operations: patch.operations,
    taskChanges,
    linkChanges,
    cascadedTaskIds,
    affectedTaskIds,
    newGapCriterionIds,
    closedGapCriterionIds,
    before,
    after,
    impact
  }
}
