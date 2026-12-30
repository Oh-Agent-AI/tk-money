/**
 * 成员工作简报的事实段生成与落库（规格 §2.1 / §2.3）。
 *
 * 事实段只由宿主从库里的回合、任务、运行、产物与检查点用量记录生成，模型改不了；
 * 不知道的保持 null，绝不记成 0（费用、调用次数没有记录就是未知）。生成简报时出任何错
 * 都不能让收口失败：出错时写一条只有 hostNote 和 outcome 的最小简报，并记审计
 * work_brief.build_failed（带回合 id 与错误信息）。
 */
import type { Task } from '../../shared/contracts'
import {
  parseWorkBrief,
  type SanitizedWorkBriefSelfReport,
  type WorkBrief,
  type WorkBriefFacts,
  type WorkBriefOutcome,
  type WorkBriefSelfReport
} from '../../shared/work-brief'
import type { SqlRow } from './store-shared'
import type { AdeStore } from './store'

/** 简报事实段里产物版本最多条数（规格 §2.1：最多 20 条，从新到旧）。 */
export const WORK_BRIEF_FACTS_ARTIFACT_LIMIT = 20
/** 事实段 outputSummary 的截断上限（规格 §2.1：最多 500 字）。 */
export const WORK_BRIEF_FACTS_OUTPUT_SUMMARY_LIMIT = 500

export interface WorkBriefClosureInput {
  status: WorkBriefOutcome
  /** 自述（清洗后）；不传按 missing 处理，问询回合传 notApplicable */
  selfReport?: SanitizedWorkBriefSelfReport | null
  selfReportNotApplicable?: boolean
  /** 宿主对这一轮的说明（改派、停用、被挡下等） */
  hostNote?: string | null
  /** 管家附言（目前只有改派的 handoffNote） */
  managerNote?: string | null
}

function firstNonEmpty(...values: Array<string | null | undefined>): string | null {
  for (const value of values) {
    const text = typeof value === 'string' ? value.trim() : ''
    if (text) return value!.trim()
  }
  return null
}

function truncateText(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text
}

/** run_checkpoints.usage_json 的合计；costUsd / toolActions 只有存在已知值才合计，没有记录保持 null。 */
function usageTotals(store: AdeStore, runIds: string[]): {
  costUsd: number | null
  modelCalls: number | null
  toolActions: number | null
} {
  if (runIds.length === 0) return { costUsd: null, modelCalls: null, toolActions: null }
  let costUsd: number | null = null
  let modelCalls: number | null = null
  let toolActions: number | null = null
  for (const runId of runIds) {
    const rows = store.db
      .prepare('SELECT usage_json FROM run_checkpoints WHERE run_id = ? ORDER BY seq ASC')
      .all(runId) as SqlRow[]
    for (const row of rows) {
      let usage: Record<string, unknown> = {}
      try {
        const parsed = JSON.parse(String(row.usage_json ?? '{}')) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) usage = parsed as Record<string, unknown>
      } catch {
        // 用量记录损坏按未知处理，不冒充 0
        continue
      }
      if (typeof usage.modelCalls === 'number' && Number.isFinite(usage.modelCalls)) {
        modelCalls = (modelCalls ?? 0) + usage.modelCalls
      }
      if (typeof usage.toolActions === 'number' && Number.isFinite(usage.toolActions)) {
        toolActions = (toolActions ?? 0) + usage.toolActions
      }
      if (typeof usage.costUsd === 'number' && Number.isFinite(usage.costUsd)) {
        costUsd = (costUsd ?? 0) + usage.costUsd
      }
    }
  }
  return { costUsd, modelCalls, toolActions }
}

/**
 * 事实段（规格 §2.1 的表）。finishedAt 缺一个则时长为 null；runIds 是开始时间落在回合创建到
 * 收口之间的运行；产物是任务名下创建时间不早于回合创建时间的版本，从新到旧最多 20 条。
 */
export function buildWorkBriefFacts(
  store: AdeStore,
  input: {
    taskId: string | null
    projectId: string
    startedAt: string | null
    finishedAt: string | null
    hostNote: string | null
    task: Task | null
  }
): WorkBriefFacts {
  const { taskId, projectId, startedAt, finishedAt, hostNote } = input
  const durationMs = startedAt && finishedAt
    ? Math.max(0, new Date(finishedAt).getTime() - new Date(startedAt).getTime())
    : null

  const runIds: string[] = []
  let runStopReason: string | null = null
  if (taskId) {
    const runRows = store.db
      .prepare(
        `SELECT id, stop_blocked_reason FROM agent_runs
          WHERE task_id = ? AND started_at >= ? AND started_at <= ?
          ORDER BY started_at DESC, rowid DESC`
      )
      .all(taskId, startedAt ?? '', finishedAt ?? '') as SqlRow[]
    for (const row of runRows) {
      runIds.push(String(row.id))
      if (!runStopReason && typeof row.stop_blocked_reason === 'string' && row.stop_blocked_reason.trim()) {
        runStopReason = row.stop_blocked_reason.trim()
      }
    }
  }

  const task = input.task
  const stopReason = firstNonEmpty(task?.blockedReason, task?.errorMessage) ?? runStopReason

  const artifacts: WorkBriefFacts['artifacts'] = []
  if (taskId) {
    const assetRows = store.db
      .prepare(
        `SELECT id, version_no, sha256 FROM assets
          WHERE task_id = ? AND created_at >= ?
          ORDER BY created_at DESC, rowid DESC LIMIT ?`
      )
      .all(taskId, startedAt ?? '', WORK_BRIEF_FACTS_ARTIFACT_LIMIT) as SqlRow[]
    for (const row of assetRows) {
      artifacts.push({
        artifactId: String(row.id),
        versionNo: Number(row.version_no),
        sha256: row.sha256 == null ? null : String(row.sha256)
      })
    }
  }

  const usage = usageTotals(store, runIds)
  let launchMismatch: string | null = null
  if (runIds[0]) {
    const run = store.getAgentRun(runIds[0])
    const requested = run?.launchRequested?.model ?? null
    const effective = run?.launchEffective?.model ?? null
    if (requested && effective && requested !== effective) {
      launchMismatch = `启动模型不一致：请求 ${requested}，实际生效 ${effective}`
    }
  }
  return {
    startedAt,
    finishedAt,
    durationMs,
    runIds,
    stopReason,
    artifacts,
    outputSummary: task?.outputSummary ? truncateText(task.outputSummary, WORK_BRIEF_FACTS_OUTPUT_SUMMARY_LIMIT) : null,
    costUsd: usage.costUsd,
    modelCalls: usage.modelCalls,
    toolActions: usage.toolActions,
    hostNote: launchMismatch ? [hostNote, launchMismatch].filter(Boolean).join('；') : hostNote,
    launchMismatch
  }
}

/**
 * 收口时生成一条简报。任何错误都由调用方兜底（见 finishMemberWorkTurn）：这里不吞错，
 * 让兜底逻辑统一记录 work_brief.build_failed。
 */
export function buildWorkBrief(store: AdeStore, input: {
  turnId: string
  taskId: string | null
  projectId: string
  memberId: string
  outcome: WorkBriefOutcome
  startedAt: string | null
  finishedAt: string | null
  closure: WorkBriefClosureInput
}): WorkBrief {
  const { turnId, taskId, projectId, memberId, outcome, startedAt, finishedAt, closure } = input
  const task = taskId ? store.getTask(taskId) : null
  const facts = buildWorkBriefFacts(store, {
    taskId,
    projectId,
    startedAt,
    finishedAt,
    hostNote: closure.hostNote ?? null,
    task
  })
  const selfReportStatus: WorkBrief['selfReportStatus'] = closure.selfReportNotApplicable
    ? 'not_applicable'
    : closure.selfReport?.status ?? 'missing'
  return {
    schemaVersion: 1,
    turnId,
    taskId: taskId ?? '',
    projectId,
    memberId,
    outcome,
    facts,
    selfReport: closure.selfReport?.selfReport ?? null,
    selfReportStatus,
    managerNote: closure.managerNote ?? null,
    createdAt: finishedAt ?? startedAt ?? ''
  }
}

/** 兜底最小简报：生成失败时只有 outcome 与「简报生成失败」的宿主说明。 */
export function buildMinimalWorkBrief(input: {
  turnId: string
  taskId: string | null
  projectId: string
  memberId: string
  outcome: WorkBriefOutcome
  finishedAt: string | null
}): WorkBrief {
  return {
    schemaVersion: 1,
    turnId: input.turnId,
    taskId: input.taskId ?? '',
    projectId: input.projectId,
    memberId: input.memberId,
    outcome: input.outcome,
    facts: {
      startedAt: null,
      finishedAt: input.finishedAt,
      durationMs: null,
      runIds: [],
      stopReason: null,
      artifacts: [],
      outputSummary: null,
      costUsd: null,
      modelCalls: null,
      toolActions: null,
      hostNote: '简报生成失败'
    },
    selfReport: null,
    selfReportStatus: 'missing',
    managerNote: null,
    createdAt: input.finishedAt ?? ''
  }
}

/**
 * 改派收口没有新填的自述：沿用旧回合已有的（冲突二次收口可能已经写过一条）；
 * 旧回合没有简报时为 null / missing。
 */
export function existingSelfReportOf(json: string | null | undefined): SanitizedWorkBriefSelfReport | null {
  const brief = parseWorkBrief(json)
  if (!brief || !brief.selfReport) return null
  return { selfReport: brief.selfReport as WorkBriefSelfReport, status: 'provided' }
}

/** 任务名下真实存在的产物版本（清洗自述 outputs 的合法清单来源，纯读不校验文件）。 */
export function listTaskOutputVersions(store: AdeStore, taskId: string): Array<{ artifactId: string; versionNo: number }> {
  const rows = store.db
    .prepare('SELECT id, version_no FROM assets WHERE task_id = ? ORDER BY created_at DESC, rowid DESC')
    .all(taskId) as SqlRow[]
  return rows.map((row) => ({ artifactId: String(row.id), versionNo: Number(row.version_no) }))
}

/** 读某任务最近（从新到旧）带简报的回合行；时间线与接手提示词共用。 */
export function listBriefRowsForTask(store: AdeStore, taskId: string, limit: number): SqlRow[] {
  return store.db
    .prepare(
      `SELECT * FROM member_work_turns
        WHERE task_id = ? AND brief_json IS NOT NULL
        ORDER BY finished_at DESC, created_at DESC, id DESC
        LIMIT ?`
    )
    .all(taskId, limit) as SqlRow[]
}

/**
 * 任务名下简报总数（brief_json 非空的回合行数，纯读）。
 * 「第 n 轮」没有轮次列可用：最新一条的轮次就是这个任务的简报总数，从旧到新数（V1.5 第二包 §2.1）。
 */
export function countBriefRowsForTask(store: AdeStore, taskId: string): number {
  const row = store.db
    .prepare('SELECT COUNT(*) AS total FROM member_work_turns WHERE task_id = ? AND brief_json IS NOT NULL')
    .get(taskId) as { total?: unknown }
  return Number(row.total ?? 0)
}
