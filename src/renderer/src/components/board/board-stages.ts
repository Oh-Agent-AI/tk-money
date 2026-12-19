import { AGENT_ROLES, type AgentRun, type Asset, type Task } from '@shared/contracts'
import { sortBoardTasks } from './board-columns'

/**
 * 六阶段看板投影（V1.5-01，SPEC §4.1–§4.3）。
 *
 * 阶段是 TaskStatus 与检查证据的只读投影结果：首版保留七种 TaskStatus，
 * 不新增持久化 TaskStage。任何卡片只进入一个主列；cancelled 归档，
 * 由视图提供显式筛选。开关 boardStages 默认关闭，关闭后恢复四列。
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
  /** 本任务的候选产物（宿主已按 taskId / targetArtifactId 过滤） */
  candidateAssets?: Asset[]
  /** 本任务的运行记录（仅缓存命中时提供；含停止证据） */
  runs?: AgentRun[]
}

export interface TaskStageProjection {
  stage: BoardStageId
  /** 关注类别：阻塞 / 需要你 / 失败 / 待验收，一个任务可命中多项 */
  focus: FocusCategory[]
  /** needs_you、failed 恢复有效阶段后仍保留的关注标记 */
  attention: boolean
  failed: boolean
  /** blockedReason、检查失败未决或停止未决 */
  blocked: boolean
  /** 停止请求未核实：禁用重试与资源转交，先对账 */
  stopUnverified: boolean
  /** 检查已通过而宿主尚未提交 review：保持原阶段并显示等待提交 */
  awaitingSubmit: boolean
  /** 旧版 assignee 与角色同名等歧义：展示原值并标记待核实 */
  assigneeUnverified: boolean
  /** 卡片副标题：排队 / 检查中 / 等待处理 / 对账提示等区分 */
  note: string | null
}

/** 派工默认值与角色名不能独立证明已分配（Manager 会把 agentRole 写入 assignee） */
const UNASSIGNED_ASSIGNEE_LABEL = '未指派'

export function isAllocatedAssignee(assignee: string): boolean {
  const name = typeof assignee === 'string' ? assignee.trim() : ''
  if (!name || name === UNASSIGNED_ASSIGNEE_LABEL) return false
  if ((AGENT_ROLES as readonly string[]).includes(name)) return false
  return true
}

function normalizeNote(reason: string | null | undefined): string | null {
  const trimmed = reason?.trim()
  return trimmed ? trimmed : null
}

/** 停止证据持久化在 Run 上；按最近一次运行判定是否仍未核实 */
function findStopUnverified(runs: AgentRun[] | undefined): boolean {
  if (!runs || runs.length === 0) return false
  const ordered = [...runs].sort((a, b) =>
    a.startedAt === b.startedAt ? a.id.localeCompare(b.id) : a.startedAt.localeCompare(b.startedAt)
  )
  const latest = ordered[ordered.length - 1]
  return Boolean(latest.stopBlockedReason && latest.stopBlockedReason.trim())
}

/** 运行或任务已启动的证据（runs 仅缓存命中时提供，task.startedAt 兜底） */
function hasLaunchEvidence(task: Task, runs: AgentRun[] | undefined): boolean {
  if (runs && runs.length > 0) return true
  return Boolean(task.startedAt)
}

function candidateCheckState(
  assets: Asset[] | undefined
): { pending: boolean; failed: boolean; verified: boolean } {
  if (!assets || assets.length === 0) {
    return { pending: false, failed: false, verified: false }
  }
  const pending = assets.some((a) => a.verificationStatus === 'pending_verification')
  const failed = assets.some(
    (a) => a.verificationStatus === 'missing_source' || a.verificationStatus === 'unplayable'
  )
  const verified = assets.every((a) => a.verificationStatus === 'verified')
  return { pending, failed, verified }
}

function joinNotes(parts: Array<string | null | undefined>): string | null {
  const joined = parts
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean)
    .join('；')
  return joined || null
}

/**
 * §4.2 投影顺序（1→5）：
 * 1. cancelled 归档、done 完成（未结清费用或停止风险保留对账提示）；
 * 2. 仅匹配当前候选版本的检查记录：排队/进行中/失败未决/报告缺失留在待检查，失败标记阻塞；
 * 3. review 且满足检查前提进入待验收；未声明检查要求的历史任务沿用现有规则；
 * 4. needs_you、failed 恢复最近有效阶段（已启动 → 有效指派 → 待分配）并附关注标记；
 * 5. running 进入执行中；todo 仅在确有分配时进入已分配。
 */
export function projectTaskStage(
  task: Task,
  evidence: TaskStageEvidence = {}
): TaskStageProjection {
  const base: TaskStageProjection = {
    stage: 'backlog',
    focus: [],
    attention: false,
    failed: false,
    blocked: false,
    stopUnverified: false,
    awaitingSubmit: false,
    assigneeUnverified: false,
    note: null
  }

  if (task.status === 'cancelled') {
    return { ...base, stage: 'archived' }
  }

  const runs = evidence.runs
  const stopUnverified = findStopUnverified(runs)
  const allocated = isAllocatedAssignee(task.assignee)
  const trimmedAssignee = task.assignee?.trim() ?? ''
  const assigneeUnverified = Boolean(trimmedAssignee) && !allocated
  const blockedReason = normalizeNote(task.blockedReason)
  const check = candidateCheckState(evidence.candidateAssets)
  const focus: FocusCategory[] = []
  if (blockedReason || stopUnverified || check.failed) focus.push('blocked')

  if (task.status === 'done') {
    // 未结清费用：有费用记录但宿主未确认入账；停止风险：最近运行停止未核实
    const costUnclear = task.actualCostUsd > 0 && task.actualCostRecorded === false
    const note = joinNotes([
      costUnclear ? '费用待对账' : null,
      stopUnverified ? '停止待核实' : null
    ])
    if (note) focus.push('blocked')
    return {
      ...base,
      stage: 'done',
      blocked: Boolean(note),
      stopUnverified,
      focus,
      note
    }
  }

  // 规则 2：检查排队中或失败未决留在待检查；已启动返工则新运行回到执行中，旧报告只存历史
  if (check.pending || check.failed) {
    const reworkRunning = check.failed && task.status === 'running'
    return {
      ...base,
      stage: reworkRunning ? 'running' : 'checking',
      blocked: check.failed || Boolean(blockedReason) || stopUnverified,
      stopUnverified,
      assigneeUnverified,
      focus,
      note: joinNotes([
        reworkRunning ? '检查未通过，返工中' : check.pending ? '检查排队中' : '检查未通过，等待处理',
        blockedReason,
        stopUnverified ? '停止待核实' : null
      ])
    }
  }

  // 规则 3：宿主已允许验收（status review）；历史任务未声明检查要求时沿用现有规则
  if (task.status === 'review') {
    if (!focus.includes('review')) focus.push('review')
    return {
      ...base,
      stage: 'review',
      blocked: Boolean(blockedReason) || stopUnverified,
      stopUnverified,
      assigneeUnverified,
      focus,
      note: joinNotes([blockedReason, stopUnverified ? '停止待核实' : null])
    }
  }

  // 规则 4：needs_you、failed 恢复最近有效阶段并附关注标记
  if (task.status === 'needs_you' || task.status === 'failed') {
    const failed = task.status === 'failed'
    const started = hasLaunchEvidence(task, runs)
    const stage: BoardStageId = started ? 'running' : allocated ? 'assigned' : 'backlog'
    if (failed) {
      if (!focus.includes('failed')) focus.push('failed')
    } else if (!focus.includes('needs_you')) {
      focus.push('needs_you')
    }
    return {
      ...base,
      stage,
      attention: true,
      failed,
      blocked: Boolean(blockedReason) || stopUnverified || check.failed,
      stopUnverified,
      assigneeUnverified,
      focus,
      note: joinNotes([
        blockedReason,
        stopUnverified ? '停止待核实（禁用重试与转交）' : null,
        check.verified ? '检查已通过，等待提交验收' : null
      ])
    }
  }

  // 规则 5：running 进入执行中；报告通过而宿主尚未提交 review 时保持原阶段，显示等待提交
  if (task.status === 'running') {
    const awaitingSubmit = check.verified
    return {
      ...base,
      stage: 'running',
      blocked: Boolean(blockedReason) || stopUnverified,
      stopUnverified,
      awaitingSubmit,
      assigneeUnverified,
      focus,
      note: joinNotes([
        blockedReason,
        stopUnverified ? '停止待核实' : null,
        awaitingSubmit ? '检查已通过，等待提交验收' : null
      ])
    }
  }

  // todo：仅确有分配时进入已分配
  return {
    ...base,
    stage: allocated ? 'assigned' : 'backlog',
    blocked: Boolean(blockedReason) || stopUnverified,
    stopUnverified,
    assigneeUnverified,
    focus,
    note: joinNotes([
      blockedReason,
      stopUnverified ? '停止待核实' : null,
      assigneeUnverified ? '负责人待核实' : null
    ])
  }
}

/** 当前候选版本：优先 targetArtifactId 精确匹配，历史任务回退到任务关联产物 */
export function selectCandidateAssets(task: Task, assets: Asset[]): Asset[] {
  if (task.targetArtifactId) {
    const matched = assets.filter((a) => a.id === task.targetArtifactId)
    if (matched.length > 0) return matched
  }
  return assets.filter((a) => a.taskId === task.id)
}

export interface StageFocusSummary {
  counts: Record<FocusCategory, number>
  /** 按项目与任务联合去重后的关注总数 */
  total: number
}

export function summarizeStageFocus(
  entries: Array<{ task: Task; projection: TaskStageProjection }>
): StageFocusSummary {
  const counts: Record<FocusCategory, number> = {
    blocked: 0,
    needs_you: 0,
    failed: 0,
    review: 0
  }
  const distinct = new Set<string>()
  for (const { task, projection } of entries) {
    if (projection.focus.length === 0) continue
    distinct.add(`${task.projectId}:${task.id}`)
    for (const category of projection.focus) {
      counts[category] += 1
    }
  }
  return { counts, total: distinct.size }
}

export interface StageBoardModel {
  columns: Array<{ col: BoardStageColumn; tasks: Task[] }>
  /** cancelled 归档：不占主列，由显式筛选展示 */
  archived: Task[]
  projections: Map<string, TaskStageProjection>
  focus: StageFocusSummary
}

/**
 * §4.1 项目视图与全局组合视图共用的阶段计算与计数规则。
 * 同一输入在两处得到同一投影，保证 AT40 的两处阶段一致。
 */
export function buildStageBoardModel(
  tasks: Task[],
  assets: Asset[],
  runsByTaskId?: Map<string, AgentRun[]>
): StageBoardModel {
  const projections = new Map<string, TaskStageProjection>()
  const entries: Array<{ task: Task; projection: TaskStageProjection }> = []
  const archived: Task[] = []
  const active: Task[] = []

  for (const task of tasks) {
    const projection = projectTaskStage(task, {
      candidateAssets: selectCandidateAssets(task, assets),
      runs: runsByTaskId?.get(task.id)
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
