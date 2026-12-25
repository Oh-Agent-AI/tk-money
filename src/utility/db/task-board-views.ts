import type { Task } from '../../shared/contracts'
import { parseWorkBrief } from '../../shared/work-brief'
import type {
  TaskBoardDependencyView,
  TaskBoardInputPortView,
  TaskBoardReason,
  TaskBoardSummaryView,
  TaskWorkActionView,
  TaskWorkContextView
} from '../../shared/d5d-board-contracts'
import { evaluateDependency, resolveTaskDependencies } from '../bot/dependency-gate'
import {
  ARTIFACT_BINDING_ERRORS,
  findAcceptedOutputAsset,
  resolveTaskArtifactBindings
} from '../executor/artifact-binding-resolution'
import {
  getArtifactInputSnapshotByOwner,
  latestTaskArtifactInputSnapshot,
  type ArtifactInputSnapshotRecord
} from './artifact-input-snapshots'
import { listTaskDependents } from './task-dependencies'
import { taskQualitySummary } from './task-quality'
import { getTasksStopSummary } from './stop-block-guard'
import { countTaskDiscussions } from './team-collaboration'
import { hasTaskHandoff } from './task-handoffs'
import { nowIso } from './store-shared'
import type { AdeStore } from './store'

const SUMMARY_CHUNK_SIZE = 500
const PORT_STATE_PRIORITY: Record<TaskBoardInputPortView['state'], number> = {
  denied: 5,
  changed: 4,
  missing: 3,
  waiting: 2,
  ready: 1
}

function normalizeIds(taskIds: readonly string[]): string[] {
  return [...new Set(taskIds.map((id) => String(id ?? '').trim()).filter(Boolean))]
}

function snapshotForRun(
  store: AdeStore,
  taskId: string,
  runId: string | null
): ArtifactInputSnapshotRecord | null {
  if (!runId) return latestTaskArtifactInputSnapshot(store, taskId)
  const direct = getArtifactInputSnapshotByOwner(store, 'agent_run', runId)
  if (direct) return direct.taskId === taskId ? direct : null
  const start = store.db
    .prepare(
      `SELECT id FROM workflow_task_starts
        WHERE task_id = ? AND run_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT 1`
    )
    .get(taskId, runId) as { id?: string } | undefined
  if (!start?.id) return null
  const workflow = getArtifactInputSnapshotByOwner(store, 'workflow_start', start.id)
  return workflow?.taskId === taskId ? workflow : null
}

function dependencyViews(store: AdeStore, task: Task): TaskBoardDependencyView[] {
  return resolveTaskDependencies(store, task).map((dependency) => {
    const upstream = store.getTask(dependency.upstreamTaskId)
    if (!upstream) {
      return {
        taskId: dependency.upstreamTaskId,
        title: dependency.upstreamTaskId,
        status: null,
        satisfied: false,
        reason: '上游任务不存在'
      }
    }
    if (upstream.projectId !== task.projectId) {
      return {
        taskId: upstream.id,
        title: upstream.title,
        status: upstream.status,
        satisfied: false,
        reason: '上游任务不属于当前项目'
      }
    }
    const satisfied = upstream.status === 'done'
    let reason: string | null = null
    if (!satisfied) {
      if (upstream.status === 'cancelled') {
        reason = `上游「${upstream.title}」已取消，请修改计划补充或替换依赖`
      } else if (upstream.status === 'failed') {
        reason = `上游「${upstream.title}」执行失败`
      } else {
        reason = `等待上游「${upstream.title}」签收（当前 ${upstream.status}）`
      }
    }
    return {
      taskId: upstream.id,
      title: upstream.title,
      status: upstream.status,
      satisfied,
      reason
    }
  })
}

function inputPortViews(
  store: AdeStore,
  task: Task,
  runId: string | null
): TaskBoardInputPortView[] {
  const bindings = task.execution?.artifactBindings ?? []
  if (bindings.length === 0) return []

  const snapshot = snapshotForRun(store, task.id, runId)

  return bindings.map((binding) => {
    const upstream = store.getTask(binding.upstreamTaskId)
    const planned = binding.approvedArtifactId
      ? { artifactId: binding.approvedArtifactId, versionNo: binding.approvedVersion ?? null }
      : null
    const snapshotItem = snapshot?.items.find((item) => item.port === binding.port) ?? null
    const actual = snapshot && snapshotItem
      ? {
          artifactId: snapshotItem.artifactId,
          versionNo: snapshotItem.version,
          snapshotId: snapshot.id,
          recordedAt: snapshot.createdAt
        }
      : null
    const currentResult = upstream
      ? findAcceptedOutputAsset(store, upstream, binding.outputKey)
      : null
    const current = currentResult?.ok
      ? { artifactId: currentResult.asset.id, versionNo: currentResult.asset.versionNo }
      : null
    const upstreamTitle = upstream?.title ?? null

    // 逐端口复用执行器的授权与版本判据，保留所有失败原因。
    const resolution = resolveTaskArtifactBindings(store, task, {
      ...task.execution!,
      artifactBindings: [binding]
    })
    const failure = resolution.ok ? null : resolution
    if (failure) {
      const state = failure.code === ARTIFACT_BINDING_ERRORS.stale
        ? 'changed'
        : failure.code === ARTIFACT_BINDING_ERRORS.shareDenied
          ? 'denied'
          : failure.code === ARTIFACT_BINDING_ERRORS.unavailable
            ? upstream && upstream.status !== 'done' ? 'waiting' : 'missing'
            : 'missing'
      return {
        port: binding.port,
        upstreamTaskId: binding.upstreamTaskId,
        upstreamTitle,
        outputKey: binding.outputKey,
        planned,
        actual,
        current,
        state,
        reason: failure.reason
      }
    }

    if (!upstream) {
      return {
        port: binding.port,
        upstreamTaskId: binding.upstreamTaskId,
        upstreamTitle,
        outputKey: binding.outputKey,
        planned,
        actual,
        current: null,
        state: 'missing',
        reason: `上游任务不存在：${binding.upstreamTaskId}`
      }
    }

    if (!currentResult?.ok) {
      if (upstream.status !== 'done') {
        return {
          port: binding.port,
          upstreamTaskId: binding.upstreamTaskId,
          upstreamTitle,
          outputKey: binding.outputKey,
          planned,
          actual,
          current: null,
          state: 'waiting',
          reason: `等待上游「${upstream.title}」签收后冻结输入版本`
        }
      }
      return {
        port: binding.port,
        upstreamTaskId: binding.upstreamTaskId,
        upstreamTitle,
        outputKey: binding.outputKey,
        planned,
        actual,
        current: null,
        state: 'missing',
        reason: currentResult?.reason ?? '上游没有可交接的输出'
      }
    }

    const currentView = {
      artifactId: currentResult.asset.id,
      versionNo: currentResult.asset.versionNo
    }
    const changed = planned !== null && (
      planned.artifactId !== currentView.artifactId ||
      (planned.versionNo !== null && planned.versionNo !== currentView.versionNo)
    )
    if (changed) {
      return {
        port: binding.port,
        upstreamTaskId: binding.upstreamTaskId,
        upstreamTitle,
        outputKey: binding.outputKey,
        planned,
        actual,
        current: currentView,
        state: 'changed',
        reason: `输入版本已变化：计划确认 ${planned!.artifactId}${planned!.versionNo != null ? ` v${planned!.versionNo}` : ''}，上游当前 ${currentView.artifactId} v${currentView.versionNo}`
      }
    }
    return {
      port: binding.port,
      upstreamTaskId: binding.upstreamTaskId,
      upstreamTitle,
      outputKey: binding.outputKey,
      planned,
      actual,
      current: currentView,
      state: 'ready',
      reason: actual
        ? null
        : '本次 Run 尚无读取快照，实际使用版本未知（不以当前版本补写历史）'
    }
  })
}

function firstBrokenUpstream(dependency: TaskBoardSummaryView['dependency']) {
  return dependency.upstreams.find((item) =>
    !item.satisfied && (item.status === 'failed' || item.status === 'cancelled')
  )
}

function primaryReasonOf(input: {
  task: Task
  stopUnverified: boolean
  stopReason: string | null
  projectPaused: boolean
  dependency: TaskBoardSummaryView['dependency']
  inputPorts: readonly TaskBoardInputPortView[]
  quality: TaskBoardSummaryView['quality']
  decisionDetail: string | null
}): TaskBoardReason {
  const { task, dependency, inputPorts, quality } = input
  if (task.status === 'cancelled') {
    return { kind: 'ready', label: '已取消', detail: null }
  }
  if (task.status === 'done') {
    return { kind: 'ready', label: '已完成', detail: null }
  }
  if (input.stopUnverified) {
    return {
      kind: 'stop_unverified',
      label: '等待停止对账',
      detail: input.stopReason ?? '停止结果未核实，先核实停止后才能重试或转交'
    }
  }
  const denied = inputPorts.find((port) => port.state === 'denied')
  if (denied) {
    return { kind: 'input_denied', label: '输入无权读取', detail: denied.reason }
  }
  const changed = inputPorts.find((port) => port.state === 'changed')
  if (changed) {
    return { kind: 'input_changed', label: '输入版本已变化', detail: changed.reason }
  }
  const missing = inputPorts.find((port) => port.state === 'missing')
  if (missing) {
    return { kind: 'input_missing', label: '输入不可用', detail: missing.reason }
  }
  if (task.status === 'needs_you') {
    return { kind: 'needs_human', label: '等待确认', detail: task.blockedReason }
  }
  if (task.status === 'failed') {
    return { kind: 'failed', label: '执行失败', detail: task.errorMessage ?? task.blockedReason }
  }

  const failedUpstream = firstBrokenUpstream(dependency)
  if (failedUpstream) {
    return {
      kind: 'upstream_failed',
      label: failedUpstream.status === 'cancelled' ? '上游已取消' : '上游失败',
      detail: failedUpstream.reason
    }
  }
  if (dependency.total > 0 && dependency.satisfied < dependency.total) {
    return {
      kind: 'waiting_upstream',
      label: `等待上游签收 ${dependency.satisfied}/${dependency.total}`,
      detail: input.decisionDetail ?? dependency.upstreams.find((item) => !item.satisfied)?.reason ?? null
    }
  }
  if (task.reviewTarget) {
    const check = quality?.checks[0]
    if (check?.reason?.startsWith('等待绑定')) {
      return { kind: 'waiting_candidate', label: '等待绑定', detail: check.reason }
    }
    if (check?.reason?.startsWith('等待候选')) {
      return { kind: 'waiting_candidate', label: '等待候选', detail: check.reason }
    }
  }
  if (quality?.requiredTotal) {
    if (quality.requiredPassed < quality.requiredTotal || quality.blockers.length > 0) {
      return {
        kind: 'quality_required',
        label: `必需检查 ${quality.requiredPassed}/${quality.requiredTotal} 通过`,
        detail: quality.blockers[0]?.reason ?? quality.checks.find((check) => check.required && check.verdict !== 'pass')?.reason ?? null
      }
    }
  }
  if (input.projectPaused && dependency.satisfied >= dependency.total && task.status === 'todo') {
    return { kind: 'project_paused', label: '已暂停 · 依赖已满足', detail: '项目已暂停，恢复后才能派工' }
  }
  return { kind: 'ready', label: '可推进', detail: null }
}

function availableActionsOf(
  reason: TaskBoardReason,
  summary: Pick<TaskBoardSummaryView, 'dependency' | 'inputPorts' | 'quality'>,
  task: Task
): TaskWorkActionView[] {
  const actions: TaskWorkActionView[] = []
  const push = (action: TaskWorkActionView): void => {
    if (!actions.some((existing) => existing.kind === action.kind && existing.targetId === action.targetId)) {
      actions.push(action)
    }
  }
  switch (reason.kind) {
    case 'stop_unverified':
      push({ kind: 'reconcile_stop', label: '核实停止', targetKind: 'task', targetId: task.id })
      break
    case 'input_denied':
      push({ kind: 'reauthorize_input', label: '重新授权输入', targetKind: 'task', targetId: task.id })
      break
    case 'input_changed': {
      const port = summary.inputPorts.find((item) => item.state === 'changed')
      push({ kind: 'open_upstream', label: '查看上游版本', targetKind: 'task', targetId: port?.upstreamTaskId ?? null })
      break
    }
    case 'input_missing': {
      const port = summary.inputPorts.find((item) => item.state === 'missing')
      push({ kind: 'open_upstream', label: '查看上游任务', targetKind: 'task', targetId: port?.upstreamTaskId ?? null })
      break
    }
    case 'upstream_failed': {
      const broken = firstBrokenUpstream(summary.dependency)
      if (broken) push({ kind: 'open_upstream', label: '查看异常上游', targetKind: 'task', targetId: broken.taskId })
      break
    }
    case 'waiting_upstream': {
      const upstream = summary.dependency.upstreams.find((item) => !item.satisfied)
      push({ kind: 'open_upstream', label: '查看上游任务', targetKind: 'task', targetId: upstream?.taskId ?? null })
      break
    }
    case 'waiting_candidate':
      push({ kind: 'open_candidate', label: '查看被测任务', targetKind: 'task', targetId: task.reviewTarget?.targetTaskId ?? null })
      break
    case 'quality_required': {
      const blocker = summary.quality?.blockers[0]
      const check = summary.quality?.checks.find((item) => item.required && item.verdict !== 'pass')
      if (check?.reportArtifactId) {
        push({ kind: 'open_review_report', label: '查看检查报告', targetKind: 'artifact', targetId: check.reportArtifactId })
      } else if (check || blocker) {
        push({
          kind: 'open_review_report',
          label: '查看检查任务',
          targetKind: 'task',
          targetId: blocker?.reviewTaskId ?? check?.reviewTaskId ?? null
        })
      }
      break
    }
    case 'project_paused':
      push({ kind: 'resume_project', label: '恢复项目', targetKind: 'project', targetId: task.projectId })
      break
    default:
      break
  }
  return actions
}

/** 看板摘要的工作简报计数与未解决问题标记（规格 §2.4）。旧回合 brief_json 为 NULL，不计入。 */
function workBriefSummaryOf(store: AdeStore, taskId: string): { briefCount: number; hasOpenIssues: boolean } {
  const countRow = store.db
    .prepare('SELECT COUNT(*) AS n FROM member_work_turns WHERE task_id = ? AND brief_json IS NOT NULL')
    .get(taskId) as { n?: unknown }
  const briefCount = Number(countRow?.n ?? 0)
  if (briefCount === 0) return { briefCount: 0, hasOpenIssues: false }
  const latestRows = store.db
    .prepare(
      'SELECT brief_json FROM member_work_turns WHERE task_id = ? AND brief_json IS NOT NULL ORDER BY finished_at DESC, created_at DESC, id DESC LIMIT 1'
    )
    .all(taskId) as Array<{ brief_json?: unknown }>
  const brief = parseWorkBrief(latestRows[0]?.brief_json == null ? null : String(latestRows[0]!.brief_json))
  if (!brief) return { briefCount, hasOpenIssues: false }
  const hasOpenIssues = (brief.selfReport?.issues.length ?? 0) > 0 || Boolean(brief.selfReport?.needsDecision?.trim())
  return { briefCount, hasOpenIssues }
}

function buildSummary(
  store: AdeStore,
  task: Task,
  projectTasks: readonly Task[],
  stop: { stopUnverified: boolean; reason: string | null },
  projectPaused: boolean,
  runId: string | null
): { summary: TaskBoardSummaryView; decisionDetail: string | null } {
  const upstreams = dependencyViews(store, task)
  const dependency = {
    satisfied: upstreams.filter((upstream) => upstream.satisfied).length,
    total: upstreams.length,
    upstreams
  }
  const inputPorts = inputPortViews(store, task, runId)
  const decision = evaluateDependency(store, task, { bindReviewCandidates: false })
  const quality = taskQualitySummary(store, task, projectTasks) ?? null
  const primaryReason = primaryReasonOf({
    task,
    stopUnverified: stop.stopUnverified,
    stopReason: stop.reason,
    projectPaused,
    dependency,
    inputPorts,
    quality,
    decisionDetail: decision.satisfied ? null : decision.detail
  })
  const workBrief = workBriefSummaryOf(store, task.id)
  return {
    summary: {
      taskId: task.id,
      projectId: task.projectId,
      status: task.status,
      ready: primaryReason.kind === 'ready' && task.status !== 'done' && task.status !== 'cancelled',
      dependency,
      inputPorts,
      quality,
      primaryReason,
      discussionCount: countTaskDiscussions(store, task.projectId, task.id),
      handoffAvailable: hasTaskHandoff(store, task.projectId, task.id) || task.retryCount > 0 || Boolean(task.reviewFeedback?.trim()),
      briefCount: workBrief.briefCount,
      hasOpenIssues: workBrief.hasOpenIssues,
      checkedAt: nowIso()
    },
    decisionDetail: decision.satisfied ? null : decision.detail
  }
}

/**
 * 看板卡片批量只读摘要（D5-D §5.1 TASKS_BOARD_SUMMARIES）。
 * 只读任务、依赖、快照、质检与停止摘要；不创建质检实例、不重开任务、不写审计或费用。
 */
export function getTasksBoardSummaries(
  store: AdeStore,
  projectId: string,
  taskIds: readonly string[]
): TaskBoardSummaryView[] {
  const project = String(projectId ?? '').trim()
  if (!project) throw new Error('projectId 必须是非空字符串')
  const ids = normalizeIds(taskIds)
  if (ids.length === 0) return []
  const projectTasks = store.listTasks(project)
  const taskById = new Map(projectTasks.map((task) => [task.id, task]))
  const paused = Boolean(store.getBotState(project)?.paused)
  const presentIds = ids.filter((id) => taskById.has(id))
  if (presentIds.length === 0) return []

  const stops = new Map(
    getTasksStopSummary(store, presentIds).map((summary) => [summary.taskId, summary])
  )
  const summaries = new Map<string, TaskBoardSummaryView>()
  for (let start = 0; start < presentIds.length; start += SUMMARY_CHUNK_SIZE) {
    for (const taskId of presentIds.slice(start, start + SUMMARY_CHUNK_SIZE)) {
      const task = taskById.get(taskId)!
      const stop = stops.get(taskId) ?? { stopUnverified: false, reason: null }
      summaries.set(taskId, buildSummary(store, task, projectTasks, stop, paused, null).summary)
    }
  }
  return ids.flatMap((id) => (summaries.has(id) ? [summaries.get(id)!] : []))
}

/** 单任务工作上下文（D5-D §5.2 TASKS_WORK_CONTEXT）：概览、上下游、输入端口、质检与可用动作。 */
export function getTaskWorkContext(
  store: AdeStore,
  projectId: string,
  taskId: string,
  runId?: string | null
): TaskWorkContextView | null {
  const project = String(projectId ?? '').trim()
  const id = String(taskId ?? '').trim()
  if (!project) throw new Error('projectId 必须是非空字符串')
  if (!id) throw new Error('taskId 必须是非空字符串')
  const task = store.getTask(id)
  if (!task || task.projectId !== project) return null
  const projectTasks = store.listTasks(project)
  const stop = getTasksStopSummary(store, [task.id])[0] ?? { stopUnverified: false, reason: null }
  const paused = Boolean(store.getBotState(project)?.paused)
  const normalizedRunId = runId == null ? null : String(runId).trim() || null
  const { summary } = buildSummary(store, task, projectTasks, stop, paused, normalizedRunId)
  const downstream = listTaskDependents(store, project, task.id)
    .map((dependency) => store.getTask(dependency.taskId))
    .filter((candidate): candidate is Task => Boolean(candidate && candidate.projectId === project))
    .map((candidate) => ({ taskId: candidate.id, title: candidate.title, status: candidate.status }))
  return {
    ...summary,
    title: task.title,
    assignee: task.assignee,
    downstream,
    availableActions: availableActionsOf(summary.primaryReason, summary, task)
  }
}
