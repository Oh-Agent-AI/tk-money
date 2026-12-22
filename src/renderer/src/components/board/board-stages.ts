import type {
  AgentRun,
  Asset,
  CandidateCheckState,
  Task,
  TaskCandidateCheckSummaryView,
  TaskQualitySummaryView,
  TaskStopSummaryView
} from '@shared/contracts'
import { taskCollaborationOwner } from '@shared/task-collaboration-view-contracts'
import { candidateCheckSummary, selectCurrentCandidateAssets } from '@shared/candidate-checks'
import { isUnresolvedStopBlockReason } from '@shared/stop-reconciliation'
import { sortBoardTasks } from './board-columns'

/**
 * 六阶段看板投影（V1.5-01，SPEC §4.1–§4.3；审查 FIX-02 / FIX-05 修正）。
 *
 * 阶段是 TaskStatus 与检查证据的只读投影结果：保留七种 TaskStatus，不新增持久化 TaskStage。
 * - pending_verification 是资产「待核验」，不是自动检查排队：宿主已允许验收（status=review）
 *   且当前候选无失败检查时进入待验收并计入 review 关注；只有未允许验收且候选仍在核验时才在待检查。
 * - 退回（status=todo）回到待分配/已分配列，被退回的旧候选只作历史说明，不再把卡片留在「检查排队中」；
 *   但 review 状态下当前候选检查失败仍留在待检查并标阻塞（不把 review 简单提到失败检查之前）。
 * - 责任人判定直接复用共享 taskCollaborationOwner；候选与检查优先消费宿主批量摘要，
 *   摘要未到达时才以共享 candidate-checks 和同 Run 资产作本地回退；目标资产或 Run 不匹配的旧摘要
 *   不参与判断，卡片显示「候选检查待同步」；
 * - 停止风险优先采用宿主批量摘要（覆盖任意 Run.stopBlockedReason 与租约阻断），无摘要时回退 runs 证据；
 * - 取消任务默认归档，但仍有停止风险时保留 blocked 关注并在两个看板的对账风险区可见，不随归档隐藏；
 * - focus 与 reasons 均在单卡内去重，summarizeStageFocus 按 projectId+taskId 去重后计数。
 */

export type BoardStageId =
  | 'backlog'
  | 'assigned'
  | 'running'
  | 'checking'
  | 'review'
  | 'done'
  | 'archived'

export type FocusCategory = 'blocked' | 'needs_you' | 'failed' | 'review'

export interface BoardStageColumn {
  id: BoardStageId
  title: string
  dotClass: string
  headerAccent: string
  emptyText: string
  hint?: string
}

export const BOARD_STAGE_COLUMNS: BoardStageColumn[] = [
  {
    id: 'backlog',
    title: '待分配',
    dotClass: 'bg-slate-400',
    headerAccent: 'border-slate-700/80',
    emptyText: '暂无待分配任务'
  },
  {
    id: 'assigned',
    title: '已分配',
    dotClass: 'bg-indigo-400',
    headerAccent: 'border-indigo-500/40',
    emptyText: '暂无已分配任务',
    hint: '已接受指派，尚未启动'
  },
  {
    id: 'running',
    title: '执行中',
    dotClass: 'bg-sky-400',
    headerAccent: 'border-sky-500/40',
    emptyText: '暂无执行中任务'
  },
  {
    id: 'checking',
    title: '待检查',
    dotClass: 'bg-amber-400',
    headerAccent: 'border-amber-500/40',
    emptyText: '暂无待检查任务',
    hint: '含排队、检查中与检查失败未决'
  },
  {
    id: 'review',
    title: '待验收',
    dotClass: 'bg-violet-400',
    headerAccent: 'border-violet-500/40',
    emptyText: '暂无待验收任务'
  },
  {
    id: 'done',
    title: '已完成',
    dotClass: 'bg-emerald-400',
    headerAccent: 'border-emerald-500/40',
    emptyText: '暂无已完成任务'
  }
]

export interface TaskStageEvidence {
  /** 本任务的当前候选产物（宿主摘要未到达时的本地回退） */
  candidateAssets?: Asset[]
  /** 宿主按当前 Run 完整产物清单计算的检查摘要；提供时优先于本地候选回退 */
  candidateCheck?: CandidateCheckState
  /** 缓存摘要的目标资产或 Run 已不匹配当前候选：忽略旧结论并显示待同步 */
  candidateCheckStale?: boolean
  /** 本任务的运行记录（含停止证据） */
  runs?: AgentRun[]
  /** 宿主批量停止风险摘要；提供时优先于本地 runs 缓存判定 */
  stopSummary?: Pick<TaskStopSummaryView, 'stopUnverified' | 'reason'> | undefined
  quality?: TaskQualitySummaryView
}

export interface TaskStageProjection {
  stage: BoardStageId
  /** 关注类别：阻塞 / 需要你 / 失败 / 待验收；单卡内不重复 */
  focus: FocusCategory[]
  /** needs_you、failed 恢复有效阶段后仍保留的关注标记 */
  attention: boolean
  failed: boolean
  /** blockedReason、检查失败未决或停止未决 */
  blocked: boolean
  /** 停止请求未核实：禁用重试与资源转交，先对账 */
  stopUnverified: boolean
  /** 危险动作（重派 / 转交）当前不可用：与 stopUnverified 同源，显式给卡片与测试消费 */
  dangerActionsBlocked: boolean
  /** 检查已通过而宿主尚未提交 review：保持原阶段并显示等待提交 */
  awaitingSubmit: boolean
  /** 旧版 assignee 与角色同名等歧义：展示原值并标记待核实；明确「未指派」不算歧义 */
  assigneeUnverified: boolean
  /** 换版后的宿主检查摘要尚未同步；不沿用旧候选的失败或通过结论 */
  candidateCheckStale: boolean
  /** 单卡内去重后的原因/状态说明列表 */
  reasons: string[]
  /** 卡片副标题：reasons 用「；」连接（无内容时为 null） */
  note: string | null
}

/** 派工默认值与角色名不能独立证明已分配（与 taskCollaborationOwner 同一实现） */
export function isAllocatedAssignee(assignee: string): boolean {
  return taskCollaborationOwner(assignee).owner !== null
}

function normalizeNote(reason: string | null | undefined): string | null {
  const trimmed = reason?.trim()
  return trimmed ? trimmed : null
}

function pushUnique(list: string[], item: string | null | undefined): void {
  if (item && !list.includes(item)) list.push(item)
}

function latestLocalStopReason(runs: AgentRun[] | undefined): string | null {
  if (!runs || runs.length === 0) return null
  const withStop = runs.filter(
    (run) => run.stopBlockedReason !== null && run.stopBlockedReason !== undefined
  )
  if (withStop.length === 0) return null
  withStop.sort((a, b) =>
    a.startedAt === b.startedAt ? a.id.localeCompare(b.id) : a.startedAt.localeCompare(b.startedAt)
  )
  const latest = withStop[withStop.length - 1]!
  return normalizeNote(latest.stopBlockedReason)
}

function localRunsHaveStopBlock(runs: AgentRun[] | undefined): boolean {
  return Boolean(runs?.some((run) => run.stopBlockedReason !== null && run.stopBlockedReason !== undefined))
}

function hasLaunchEvidence(task: Task, runs: AgentRun[] | undefined): boolean {
  if (runs && runs.length > 0) return true
  return Boolean(task.startedAt)
}

/** 当前候选版本：与宿主签收门禁 currentCandidateAssets 共用同一选择规则 */
export function selectCandidateAssets(
  task: Task,
  assets: Asset[],
  runs?: readonly AgentRun[]
): Asset[] {
  return selectCurrentCandidateAssets(task, assets, (runId) =>
    runs?.find((run) => run.id === runId) ?? null
  )
}

/**
 * §4.2 投影顺序：
 * 1. cancelled 归档、done 完成（未结清费用或停止风险保留对账提示与 blocked 关注；取消任务有停止风险不归零）；
 * 2. review 状态先核检查前提：当前候选失败检查留在待检查并标阻塞，否则进入待验收并计入 review 关注；
 * 3. needs_you / failed 恢复最近有效阶段并附关注标记；
 * 4. running 按当前候选状态进入执行中/待检查；todo 回到已分配或待分配（旧候选只留历史说明）。
 */
export function projectTaskStage(
  task: Task,
  evidence: TaskStageEvidence = {}
): TaskStageProjection {
  const runs = evidence.runs
  const owner = taskCollaborationOwner(task.assignee)
  const allocated = owner.owner !== null
  const assigneeUnverified = owner.unverified

  const rawBlockedReason = normalizeNote(task.blockedReason)
  const nonStopBlockedReason =
    rawBlockedReason && !isUnresolvedStopBlockReason(rawBlockedReason) ? rawBlockedReason : null

  let stopUnverified: boolean
  let stopReason: string | null
  if (evidence.stopSummary) {
    stopUnverified = evidence.stopSummary.stopUnverified
    stopReason = evidence.stopSummary.reason
  } else {
    const taskStopReason = rawBlockedReason && isUnresolvedStopBlockReason(rawBlockedReason) ? rawBlockedReason : null
    stopUnverified = Boolean(taskStopReason) || localRunsHaveStopBlock(runs)
    stopReason = taskStopReason ?? latestLocalStopReason(runs) ?? (stopUnverified ? 'Run 存在未核实的停止阻断' : null)
  }

  const stopParts = (): string[] => {
    const parts: string[] = []
    if (stopUnverified) {
      pushUnique(parts, stopReason)
      pushUnique(parts, '停止待核实（禁用重试与转交）')
    }
    return parts
  }

  const quality = evidence.quality
  const baseFocus = (): Set<FocusCategory> => {
    const set = new Set<FocusCategory>()
    if (nonStopBlockedReason || stopUnverified || (quality?.blockers.length ?? 0) > 0) set.add('blocked')
    return set
  }

  const baseParts = (): string[] => {
    const parts: string[] = []
    pushUnique(parts, nonStopBlockedReason)
    for (const part of stopParts()) pushUnique(parts, part)
    if (quality && quality.requiredTotal > 0) {
      pushUnique(parts, `必需检查 ${quality.requiredPassed}/${quality.requiredTotal}`)
      for (const blocker of quality.blockers) pushUnique(parts, blocker.reason)
    } else if (task.reviewTarget) {
      pushUnique(parts, quality?.checks[0]?.reason ?? (task.status === 'running' ? '检查中' : null))
    }
    return parts
  }

  const result = (input: {
    stage: BoardStageId
    focusSet: ReadonlySet<FocusCategory>
    parts: string[]
    attention?: boolean
    failed?: boolean
    blocked?: boolean
    stopUnverified?: boolean
    awaitingSubmit?: boolean
    candidateCheckStale?: boolean
  }): TaskStageProjection => {
    const resolvedStop = input.stopUnverified ?? stopUnverified
    return {
      stage: input.stage,
      focus: [...input.focusSet],
      attention: input.attention ?? false,
      failed: input.failed ?? false,
      blocked: input.blocked ?? false,
      stopUnverified: resolvedStop,
      dangerActionsBlocked: resolvedStop,
      awaitingSubmit: input.awaitingSubmit ?? false,
      assigneeUnverified,
      candidateCheckStale: input.candidateCheckStale ?? false,
      reasons: input.parts,
      note: input.parts.length > 0 ? input.parts.join('；') : null
    }
  }

  if (task.status === 'cancelled') {
    // 干净取消保持归档且无关注；仍有停止风险时保留 blocked 关注与对账入口，由视图在对账风险区展示
    if (!stopUnverified) {
      return result({ stage: 'archived', focusSet: new Set(), parts: [], stopUnverified: false })
    }
    return result({
      stage: 'archived',
      focusSet: new Set<FocusCategory>(['blocked']),
      parts: stopParts(),
      attention: true,
      blocked: true,
      stopUnverified: true
    })
  }

  if (task.status === 'done') {
    const costUnclear = task.actualCostUsd > 0 && task.actualCostRecorded === false
    const parts = baseParts()
    if (costUnclear) pushUnique(parts, '费用待对账')
    const focusSet = baseFocus()
    if (costUnclear) focusSet.add('blocked')
    return result({
      stage: 'done',
      focusSet,
      parts,
      blocked: costUnclear || nonStopBlockedReason !== null || stopUnverified
    })
  }

  const candidateAssets = evidence.candidateAssets
  const candidateCheckStale = evidence.candidateCheckStale === true
  const check: CandidateCheckState = candidateCheckStale
    ? { pending: false, failed: false, verified: false }
    : evidence.candidateCheck ?? candidateCheckSummary(candidateAssets)

  if (task.status === 'review') {
    if (check.failed) {
      // 不可把 review 简单提到所有失败检查之前：当前候选检查失败未决留在待检查并标阻塞
      const focusSet = baseFocus()
      focusSet.add('blocked')
      const parts = baseParts()
      pushUnique(parts, '检查未通过，等待处理')
      return result({ stage: 'checking', focusSet, parts, blocked: true })
    }
    const focusSet = baseFocus()
    focusSet.add('review')
    const parts = baseParts()
    if (candidateCheckStale) pushUnique(parts, '候选检查待同步')
    if (check.pending) pushUnique(parts, '候选待人工核验')
    return result({
      stage: 'review',
      focusSet,
      parts,
      blocked: nonStopBlockedReason !== null || stopUnverified || (quality?.blockers.length ?? 0) > 0,
      candidateCheckStale
    })
  }

  if (task.status === 'needs_you' || task.status === 'failed') {
    const failed = task.status === 'failed'
    const started = hasLaunchEvidence(task, runs)
    const stage: BoardStageId = started ? 'running' : allocated ? 'assigned' : 'backlog'
    const focusSet = baseFocus()
    focusSet.add(failed ? 'failed' : 'needs_you')
    const parts = baseParts()
    if (candidateCheckStale) pushUnique(parts, '候选检查待同步')
    if (check.failed) {
      focusSet.add('blocked')
      pushUnique(parts, '检查未通过')
    }
    if (check.verified) pushUnique(parts, '检查已通过，等待提交验收')
    return result({
      stage,
      focusSet,
      parts,
      attention: true,
      failed,
      blocked: focusSet.has('blocked'),
      candidateCheckStale
    })
  }

  if (task.status === 'running') {
    const focusSet = baseFocus()
    const parts = baseParts()
    if (candidateCheckStale) pushUnique(parts, '候选检查待同步')
    if (check.failed) {
      focusSet.add('blocked')
      pushUnique(parts, '检查未通过，返工中')
      return result({ stage: 'running', focusSet, parts, blocked: true, candidateCheckStale })
    }
    if (check.pending) {
      pushUnique(parts, '检查排队中')
      return result({
        stage: 'checking',
        focusSet,
        parts,
        blocked: nonStopBlockedReason !== null || stopUnverified
      })
    }
    const awaitingSubmit = check.verified
    if (awaitingSubmit) pushUnique(parts, '检查已通过，等待提交验收')
    return result({
      stage: 'running',
      focusSet,
      parts,
      awaitingSubmit,
      blocked: focusSet.has('blocked'),
      candidateCheckStale
    })
  }

  // todo：仅确有分配时进入已分配；被退回任务尚未重启时回到待执行列，旧候选只作历史说明
  const focusSet = baseFocus()
  const parts = baseParts()
  if (candidateCheckStale) pushUnique(parts, '候选检查待同步')
  if (task.reviewFeedback?.trim()) pushUnique(parts, '已退回待返工')
  if (check.failed) pushUnique(parts, '上次候选检查未通过')
  if (assigneeUnverified) pushUnique(parts, '负责人待核实')
  return result({
    stage: allocated ? 'assigned' : 'backlog',
    focusSet,
    parts,
    blocked: focusSet.has('blocked'),
    candidateCheckStale
  })
}

export interface StageFocusSummary {
  counts: Record<FocusCategory, number>
  /** 按项目与任务联合去重后的关注总数 */
  total: number
}

export function summarizeStageFocus(
  entries: Array<{ task: Task; projection: TaskStageProjection }>
): StageFocusSummary {
  const mergedByTask = new Map<string, Set<FocusCategory>>()
  for (const { task, projection } of entries) {
    const key = `${task.projectId}:${task.id}`
    let categories = mergedByTask.get(key)
    if (!categories) {
      categories = new Set<FocusCategory>()
      mergedByTask.set(key, categories)
    }
    for (const category of projection.focus) categories.add(category)
  }

  const counts: Record<FocusCategory, number> = {
    blocked: 0,
    needs_you: 0,
    failed: 0,
    review: 0
  }
  let total = 0
  for (const categories of mergedByTask.values()) {
    if (categories.size === 0) continue
    total += 1
    for (const category of categories) counts[category] += 1
  }
  return { counts, total }
}

export interface StageBoardModel {
  columns: Array<{ col: BoardStageColumn; tasks: Task[] }>
  /** cancelled 归档：不占主列，由显式筛选展示；有停止风险的由对账风险区常驻展示 */
  archived: Task[]
  projections: Map<string, TaskStageProjection>
  focus: StageFocusSummary
}

type RunsLookup = Map<string, AgentRun[]> | Record<string, AgentRun[]>
type StopLookup = Map<string, TaskStopSummaryView> | Record<string, TaskStopSummaryView>
type CandidateCheckLookup = Map<string, TaskCandidateCheckSummaryView> | Record<string, TaskCandidateCheckSummaryView>

function lookupRuns(lookup: RunsLookup | undefined, taskId: string): AgentRun[] | undefined {
  if (!lookup) return undefined
  return lookup instanceof Map ? lookup.get(taskId) : lookup[taskId]
}

function lookupStopSummary(
  lookup: StopLookup | undefined,
  taskId: string
): TaskStopSummaryView | undefined {
  if (!lookup) return undefined
  return lookup instanceof Map ? lookup.get(taskId) : lookup[taskId]
}

function lookupCandidateCheck(
  lookup: CandidateCheckLookup | undefined,
  taskId: string
): TaskCandidateCheckSummaryView | undefined {
  if (!lookup) return undefined
  return lookup instanceof Map ? lookup.get(taskId) : lookup[taskId]
}

function candidateCheckMatchesCurrent(
  task: Task,
  assets: readonly Asset[],
  summary: TaskCandidateCheckSummaryView
): boolean {
  if (summary.targetArtifactId !== task.targetArtifactId) return false
  const target = task.targetArtifactId
    ? assets.find((asset) => asset.id === task.targetArtifactId && asset.taskId === task.id) ?? null
    : null
  return summary.candidateRunId === (target?.runId ?? null)
}

/**
 * §4.1 项目视图与全局组合视图共用的阶段计算与计数规则。
 * 同一输入在两处得到同一投影，保证 AT40 / AT42 的两处阶段与关注计数一致。
 */
export function buildStageBoardModel(
  tasks: Task[],
  assets: Asset[],
  runsByTaskId?: RunsLookup,
  stopSummaryByTaskId?: StopLookup,
  candidateCheckByTaskId?: CandidateCheckLookup
): StageBoardModel {
  const projections = new Map<string, TaskStageProjection>()
  const entries: Array<{ task: Task; projection: TaskStageProjection }> = []
  const archived: Task[] = []
  const active: Task[] = []
  const allRuns = runsByTaskId
    ? runsByTaskId instanceof Map
      ? [...runsByTaskId.values()].flat()
      : Object.values(runsByTaskId).flat()
    : []

  for (const task of tasks) {
    const runs = lookupRuns(runsByTaskId, task.id)
    const candidatePoolRuns = runs ?? (allRuns.length > 0 ? allRuns.filter((run) => run.taskId === task.id) : undefined)
    const candidateCheck = lookupCandidateCheck(candidateCheckByTaskId, task.id)
    const candidateCheckStale = candidateCheck
      ? !candidateCheckMatchesCurrent(task, assets, candidateCheck)
      : false
    const projection = projectTaskStage(task, {
      candidateAssets: candidateCheck ? undefined : selectCandidateAssets(task, assets, candidatePoolRuns),
      candidateCheck: candidateCheckStale ? undefined : candidateCheck,
      candidateCheckStale,
      runs,
      stopSummary: lookupStopSummary(stopSummaryByTaskId, task.id),
      quality: candidateCheckStale ? undefined : candidateCheck?.quality
    })
    projections.set(task.id, projection)
    entries.push({ task, projection })
    if (projection.stage === 'archived') {
      archived.push(task)
    } else {
      active.push(task)
    }
  }

  const columns = BOARD_STAGE_COLUMNS.map((col) => ({
    col,
    tasks: sortBoardTasks(active.filter((task) => projections.get(task.id)?.stage === col.id))
  }))

  return { columns, archived, projections, focus: summarizeStageFocus(entries) }
}

/**
 * 归档后仍需人工对账的任务（取消但停止风险未解除）：在两个看板里默认展示在对账风险区，
 * 不随「显示已取消」开关隐藏；可按当前关注筛选条件进一步过滤。
 */
export function selectStageReconcileTasks(
  model: StageBoardModel,
  focusTaskIds?: ReadonlySet<string> | null
): Task[] {
  return model.archived.filter((task) => {
    const projection = model.projections.get(task.id)
    if (!projection || (!projection.stopUnverified && !projection.attention)) return false
    if (focusTaskIds && !focusTaskIds.has(task.id)) return false
    return true
  })
}
