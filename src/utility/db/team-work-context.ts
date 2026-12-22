import { createHash } from 'node:crypto'
import {
  TEAM_CONTEXT_DEFAULT_MAX_CHANGES,
  TEAM_CONTEXT_DEFAULT_MAX_CHARS,
  TEAM_CONTEXT_DEFAULT_MAX_ITEMS,
  TEAM_CONTEXT_SUMMARY_TOPIC,
  TEAM_WORK_DIGEST_POLICY_VERSION,
  type BuildTeamContextInput,
  type ResolveTeamWorkInput,
  type ResolveTeamWorkResult,
  type TeamContextArtifactFact,
  type TeamContextBudget,
  type TeamContextBundle,
  type TeamContextCheckpointFact,
  type TeamContextConstraints,
  type TeamContextDigestSummary,
  type TeamContextItem,
  type TeamContextRecord,
  type TeamContextRunFact,
  type TeamContextVisibility,
  type TeamMyWorkGroup,
  type TeamWorkCandidate,
  type TeamWorkRef,
} from '../../shared/team-context-contracts'
import type { TeamMessageView, TeamMemberView } from '../../shared/team-contracts'
import type {
  BuildUnifiedTeamMemoryInput,
  TeamSourceRef,
  TeamDigestRecord,
  UnifiedTeamMemoryContext,
  UnifiedTeamMemorySection
} from '../../shared/team-memory-contracts'
import { listTeamChanges, getTeamMessageById } from './team-collaboration'
import { getMemberWorkDigest, getTeamBrief, getTeamDigest, listMemoryIndex, saveTeamDigest } from './team-memory'
import { getTeamMemorySettings } from './team-memory-settings'
import { isApprovedRetroMemory, selectMemoryForPrompt } from '../memory/prompt-memory'
import { listRunCheckpoints, type RunCheckpoint } from './run-checkpoints'
import type { RunCheckpointPendingAction } from './run-checkpoints'
import {
  ensureTeamContext,
  getProcessedTeamMessageIds,
  getTeamContext,
  hasMemberAnsweredMessage,
  listTeamContexts,
  normalizeTeamContextKey,
  TeamContextError,
} from './team-contexts'
import { nowIso, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

export { consumeTeamContext } from './team-contexts'

function fail(code: string, message: string): never {
  throw new TeamContextError(code, message)
}

/** task/run 无单调 version 列：取权威字段内容哈希作正整数版本，使 saveTeamDigest 的 inputHash 随事实变化 */
function rowSnapshotVersion(row: SqlRow | undefined): number {
  if (!row) return 1
  const hex = createHash('sha256').update(JSON.stringify(row)).digest('hex')
  return (parseInt(hex.slice(0, 7), 16) % 2_000_000_000) + 1
}

export function taskRefVersion(store: AdeStore, taskId: string): number {
  const row = store.db.prepare(
    'SELECT status, title, description, assignee, output_summary, error_message, review_feedback, updated_at FROM tasks WHERE id = ?'
  ).get(taskId) as SqlRow | undefined
  return rowSnapshotVersion(row)
}

export function runRefVersion(store: AdeStore, runId: string): number {
  const row = store.db.prepare(
    'SELECT task_id, status, summary, error_message, input_version, artifact_ids_json, finished_at FROM agent_runs WHERE id = ?'
  ).get(runId) as SqlRow | undefined
  return rowSnapshotVersion(row)
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

function isRestrictedTask(store: AdeStore, taskId: string | null | undefined): boolean {
  if (!taskId) return false
  return Boolean(store.db.prepare('SELECT 1 FROM work_order_task_links WHERE task_id = ? LIMIT 1').get(taskId))
}

function memberIdOf(member: BuildTeamContextInput['member']): string {
  return typeof member === 'string' ? member : member.id
}

function taskBrief(task: NonNullable<ReturnType<AdeStore['getTask']>>): NonNullable<TeamContextConstraints['task']> {
  return {
    id: task.id,
    title: task.title,
    description: task.description,
    acceptanceCriteria: task.acceptanceCriteria,
    status: task.status,
    reviewFeedback: task.reviewFeedback
  }
}

function runFact(run: NonNullable<ReturnType<AdeStore['getAgentRun']>>): TeamContextRunFact {
  return {
    id: run.id,
    taskId: run.taskId,
    status: run.status,
    summary: run.summary,
    errorMessage: run.errorMessage,
    inputVersion: run.inputVersion,
    artifactIds: run.artifactIds,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    stopBlockedReason: run.stopBlockedReason ?? null,
    costUsd: run.costUsd
  }
}

function checkpointFact(cp: RunCheckpoint): TeamContextCheckpointFact {
  return {
    id: cp.id,
    runId: cp.runId,
    taskId: cp.taskId,
    status: cp.status,
    seq: cp.seq,
    nextAction: cp.nextAction,
    reason: cp.reason,
    pendingActions: cp.pendingActions.map((p: RunCheckpointPendingAction) => ({
      id: p.id,
      kind: p.kind,
      ...(p.reason !== undefined ? { reason: p.reason } : {})
    })),
    progressEvidence: cp.progressEvidence.slice(0, 20),
    updatedAt: cp.updatedAt
  }
}

function artifactFact(asset: {
  id: string
  taskId: string | null
  runId: string | null
  versionNo: number
  kind: string
  outputLabel: string | null
  sha256: string
  verificationStatus: string
}): TeamContextArtifactFact {
  return {
    id: asset.id,
    taskId: asset.taskId,
    runId: asset.runId,
    versionNo: asset.versionNo,
    kind: asset.kind,
    outputLabel: asset.outputLabel,
    sha256: asset.sha256,
    verificationStatus: asset.verificationStatus
  }
}

function isDirectedMessage(msg: TeamMessageView, memberId: string, boundTaskId: string | null): boolean {
  if (msg.mode !== 'ask') return false
  if (msg.mentionIds.includes(memberId)) return true
  return msg.taskId !== null && msg.taskId === boundTaskId
}

function isDirectedRow(row: SqlRow, memberId: string, boundTaskId: string | null): boolean {
  if (String(row.mode) !== 'ask') return false
  const mentions = parseJsonArray<string>(row.mention_ids_json)
  if (mentions.includes(memberId)) return true
  return row.task_id != null && String(row.task_id) === boundTaskId
}

function canSeeMessageRow(
  store: AdeStore,
  row: SqlRow,
  projectId: string,
  memberId: string,
  boundTaskId: string | null,
  grantedTaskIds: readonly string[],
  grantedRestrictedTaskIds: readonly string[]
): boolean {
  if (String(row.project_id) !== projectId) return false
  const visibility = String(row.visibility)
  const taskId = row.task_id == null ? null : String(row.task_id)
  const mentions = parseJsonArray<string>(row.mention_ids_json)
  if (visibility === 'project' && row.published_to_project_at != null) {
    if (isRestrictedTask(store, taskId)) return taskId !== null && grantedRestrictedTaskIds.includes(taskId)
    return true
  }
  if (visibility === 'restricted') {
    return taskId !== null && grantedRestrictedTaskIds.includes(taskId)
  }
  if (visibility === 'task') {
    if (isRestrictedTask(store, taskId)) return taskId !== null && grantedRestrictedTaskIds.includes(taskId)
    return (
      (taskId !== null && grantedTaskIds.includes(taskId)) ||
      (taskId !== null && taskId === boundTaskId) ||
      mentions.includes(memberId) ||
      String(row.author_member_id ?? '') === memberId ||
      String(row.principal_id) === memberId
    )
  }
  return false
}

function canSeeView(
  store: AdeStore,
  msg: TeamMessageView,
  memberId: string,
  boundTaskId: string | null,
  grantedTaskIds: readonly string[],
  grantedRestrictedTaskIds: readonly string[]
): boolean {
  const row = store.db.prepare('SELECT project_id, visibility, task_id, mention_ids_json, published_to_project_at, author_member_id, principal_id FROM team_messages WHERE id = ? AND project_id = ?')
    .get(msg.id, msg.projectId) as SqlRow | undefined
  if (!row) return false
  return canSeeMessageRow(store, row, msg.projectId, memberId, boundTaskId, grantedTaskIds, grantedRestrictedTaskIds)
}

function contextKeyForWork(
  store: AdeStore,
  projectId: string,
  memberId: string,
  taskId: string | null,
  runId: string | null,
  preferred?: string
): string {
  const contexts = listTeamContexts(store, projectId, memberId)
  if (runId) {
    const byRun = contexts.find((c) => c.runId === runId)
    if (byRun) return byRun.contextKey
  }
  if (taskId) {
    const byTask = contexts.find((c) => c.taskId === taskId && (c.runId === null || runId === null || c.runId === runId))
    if (byTask) return byTask.contextKey
  }
  if (preferred) return normalizeTeamContextKey(preferred)
  if (taskId) return `task:${taskId}`
  return normalizeTeamContextKey(undefined)
}

function latestRunIdForTask(store: AdeStore, taskId: string): string | null {
  const runs = store.listAgentRuns(taskId)
  if (runs.length === 0) return null
  const sorted = [...runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id))
  return sorted[0]!.id
}

export function resolveTeamWorkTarget(store: AdeStore, input: ResolveTeamWorkInput): ResolveTeamWorkResult {
  const memberRow = store.db
    .prepare('SELECT * FROM team_members WHERE id = ? AND project_id = ?')
    .get(input.memberId, input.projectId) as SqlRow | undefined
  const emptyContextKey = input.contextKey !== undefined ? normalizeTeamContextKey(input.contextKey) : null
  if (!memberRow) {
    return { status: 'forbidden', taskId: null, runId: null, contextKey: emptyContextKey, reason: 'MEMBER_NOT_IN_PROJECT', candidates: [] }
  }

  const contexts = listTeamContexts(store, input.projectId, input.memberId)
  const candidates: TeamWorkCandidate[] = []
  const seenTasks = new Set<string>()
  for (const ctx of contexts) {
    if (!ctx.taskId || seenTasks.has(ctx.taskId)) continue
    const task = store.getTask(ctx.taskId)
    if (!task || task.projectId !== input.projectId) continue
    seenTasks.add(task.id)
    candidates.push({ contextKey: ctx.contextKey, taskId: task.id, runId: ctx.runId, title: task.title })
  }
  const assignedTasks = store.db
    .prepare('SELECT id, title FROM tasks WHERE project_id = ? AND assignee = ? ORDER BY created_at DESC')
    .all(input.projectId, input.memberId) as SqlRow[]
  for (const t of assignedTasks) {
    const id = String(t.id)
    if (seenTasks.has(id)) continue
    seenTasks.add(id)
    candidates.push({ contextKey: `task:${id}`, taskId: id, runId: null, title: String(t.title) })
  }

  const resolvedByIds = (taskId: string | null, runId: string | null, source: 'explicit' | 'reply_chain' | 'context_binding' | 'unique_match'): ResolveTeamWorkResult => {
    const key = contextKeyForWork(store, input.projectId, input.memberId, taskId, runId, input.contextKey)
    return { status: 'resolved', taskId, runId, contextKey: key, source, candidates }
  }

  if (input.runId !== undefined) {
    const run = store.getAgentRun(input.runId)
    if (!run) return { status: 'not_found', taskId: null, runId: null, contextKey: emptyContextKey, reason: 'RUN_NOT_FOUND', candidates: [] }
    if (run.projectId !== input.projectId) {
      return { status: 'forbidden', taskId: null, runId: null, contextKey: emptyContextKey, reason: 'RUN_PROJECT_MISMATCH', candidates: [] }
    }
    return resolvedByIds(run.taskId, run.id, 'explicit')
  }
  if (input.taskId !== undefined) {
    const task = store.getTask(input.taskId)
    if (!task) return { status: 'not_found', taskId: null, runId: null, contextKey: emptyContextKey, reason: 'TASK_NOT_FOUND', candidates: [] }
    if (task.projectId !== input.projectId) {
      return { status: 'forbidden', taskId: null, runId: null, contextKey: emptyContextKey, reason: 'TASK_PROJECT_MISMATCH', candidates: [] }
    }
    return resolvedByIds(task.id, null, 'explicit')
  }

  const chainStart = input.replyToId ?? input.messageId
  if (chainStart !== undefined) {
    let currentId: string | null = chainStart
    const visited = new Set<string>()
    for (let hop = 0; hop < 20 && currentId && !visited.has(currentId); hop += 1) {
      visited.add(currentId)
      const row = store.db.prepare('SELECT * FROM team_messages WHERE id = ?').get(currentId) as SqlRow | undefined
      if (!row) {
        return { status: 'not_found', taskId: null, runId: null, contextKey: emptyContextKey, reason: 'MESSAGE_NOT_FOUND', candidates: [] }
      }
      if (String(row.project_id) !== input.projectId) {
        return { status: 'forbidden', taskId: null, runId: null, contextKey: emptyContextKey, reason: 'MESSAGE_PROJECT_MISMATCH', candidates: [] }
      }
      if (row.run_id != null) {
        const run = store.getAgentRun(String(row.run_id))
        if (run && run.projectId === input.projectId) return resolvedByIds(run.taskId, run.id, 'reply_chain')
      }
      if (row.task_id != null) {
        const task = store.getTask(String(row.task_id))
        if (task && task.projectId === input.projectId) return resolvedByIds(task.id, null, 'reply_chain')
      }
      currentId = row.reply_to_id == null ? null : String(row.reply_to_id)
    }
  }

  if (input.contextKey !== undefined) {
    const bound = getTeamContext(store, input.projectId, input.memberId, input.contextKey)
    if (bound && (bound.taskId !== null || bound.runId !== null)) {
      return resolvedByIds(bound.taskId, bound.runId, 'context_binding')
    }
  }

  const text = input.text?.trim() ?? ''
  if (text) {
    const titleMatches = candidates.filter((c) => c.title && text.includes(c.title))
    if (titleMatches.length === 1) {
      return resolvedByIds(titleMatches[0]!.taskId, titleMatches[0]!.runId, 'unique_match')
    }
    if (titleMatches.length > 1) {
      return { status: 'needs_selection', taskId: null, runId: null, contextKey: emptyContextKey, reason: 'AMBIGUOUS_WORK_TARGET', candidates: titleMatches }
    }
  }

  if (candidates.length === 1) {
    return resolvedByIds(candidates[0]!.taskId, candidates[0]!.runId, 'unique_match')
  }
  if (candidates.length > 1) {
    return { status: 'needs_selection', taskId: null, runId: null, contextKey: emptyContextKey, reason: 'AMBIGUOUS_WORK_TARGET', candidates }
  }
  return { status: 'not_found', taskId: null, runId: null, contextKey: emptyContextKey, reason: 'NO_MATCHING_WORK', candidates: [] }
}

function sortRunsDesc(runs: Array<NonNullable<ReturnType<AdeStore['getAgentRun']>>>): Array<NonNullable<ReturnType<AdeStore['getAgentRun']>>> {
  return [...runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id))
}

function toDigestSummary(record: TeamDigestRecord): TeamContextDigestSummary {
  return {
    id: record.digest.id,
    revision: record.digest.revision,
    origin: record.digest.origin,
    facts: record.digest.payload.facts.map((f) => f.text),
    suggestions: [...record.digest.payload.suggestions],
    openQuestions: [...record.digest.payload.openQuestions],
    nextActions: [...record.digest.payload.nextActions],
    updatedAt: record.digest.updatedAt
  }
}

function messageItem(
  msg: TeamMessageView,
  changeSeq: number | null,
  memberId: string,
  boundTaskId: string | null,
  answered: boolean,
  kind?: TeamContextItem['kind']
): TeamContextItem {
  const isDirected = isDirectedMessage(msg, memberId, boundTaskId)
  let resolvedKind: TeamContextItem['kind'] = kind ?? 'discussion'
  if (!kind) {
    if (isDirected) resolvedKind = 'question'
    else if (
      msg.originSurface === 'system' ||
      msg.sourceKind.startsWith('plan') ||
      msg.sourceKind.startsWith('decision') ||
      msg.sourceKind.startsWith('change') ||
      msg.sourceKind.startsWith('task_') ||
      msg.sourceKind.startsWith('handoff')
    ) resolvedKind = 'formal_change'
    else if (msg.replyToId != null) resolvedKind = 'reply'
    else if (msg.authorKind === 'user') resolvedKind = 'input'
  }
  return {
    key: `m:${msg.id}:${changeSeq ?? msg.seq}`,
    kind: resolvedKind,
    text: msg.body,
    authorMemberId: msg.authorMemberId,
    authorName: msg.authorName,
    seq: msg.seq,
    changeSeq,
    messageId: msg.id,
    taskId: msg.taskId,
    runId: msg.runId,
    artifactRefs: msg.artifactRefs,
    createdAt: msg.createdAt,
    isDirected,
    answered: isDirected ? answered : true
  }
}

function rankDelta(item: TeamContextItem): number {
  if (item.kind === 'question' || item.isDirected) return 0
  if (item.kind === 'formal_change') return 1
  if (item.kind === 'input' || item.kind === 'reply') return 2
  return 3
}

export function buildTeamContext(
  store: AdeStore,
  input: BuildTeamContextInput
): TeamContextBundle
export function buildTeamContext(
  store: AdeStore,
  member: string | Pick<TeamMemberView, 'id'> | TeamMemberView,
  workRef?: TeamWorkRef,
  visibility?: TeamContextVisibility,
  cursor?: { afterChangeSeq?: number },
  budget?: TeamContextBudget
): TeamContextBundle
export function buildTeamContext(
  store: AdeStore,
  inputOrMember: BuildTeamContextInput | string | Pick<TeamMemberView, 'id'> | TeamMemberView,
  workRefArg?: TeamWorkRef,
  visibilityArg?: TeamContextVisibility,
  cursorArg?: { afterChangeSeq?: number },
  budgetArg?: TeamContextBudget
): TeamContextBundle {
  const input: BuildTeamContextInput =
    typeof inputOrMember === 'string' || 'id' in inputOrMember
      ? { member: inputOrMember as BuildTeamContextInput['member'], workRef: workRefArg, visibility: visibilityArg, cursor: cursorArg, budget: budgetArg }
      : inputOrMember
  const memberId = memberIdOf(input.member).trim()
  const memberRow = store.db.prepare('SELECT * FROM team_members WHERE id = ?').get(memberId) as SqlRow | undefined
  if (!memberRow) fail('TEAM_MEMBER_NOT_FOUND', `成员不存在：${memberId}`)
  const projectId = String(memberRow.project_id)
  const project = store.getProject(projectId)
  if (!project) fail('PROJECT_NOT_FOUND', `项目不存在：${projectId}`)
  const contextKey = normalizeTeamContextKey(input.contextKey)

  const existing = getTeamContext(store, projectId, memberId, contextKey)
  const context = existing ?? ensureTeamContext(store, {
    projectId,
    memberId,
    contextKey,
    ...(input.workRef?.taskId !== undefined ? { taskId: input.workRef.taskId } : {}),
    ...(input.workRef?.runId !== undefined ? { runId: input.workRef.runId } : {})
  })

  let effRunId: string | null = null
  let effTaskId: string | null = null
  if (input.workRef?.runId) {
    const run = store.getAgentRun(input.workRef.runId)
    if (!run || run.projectId !== projectId) fail('TEAM_CONTEXT_RUN_INVALID', '指定的 Run 不属于当前项目')
    effRunId = run.id
    effTaskId = run.taskId
  } else if (input.workRef?.taskId) {
    const task = store.getTask(input.workRef.taskId)
    if (!task || task.projectId !== projectId) fail('TEAM_CONTEXT_TASK_INVALID', '指定的任务不属于当前项目')
    effTaskId = task.id
  } else if (context.runId) {
    const run = store.getAgentRun(context.runId)
    if (!run || run.projectId !== projectId) fail('TEAM_CONTEXT_RUN_INVALID', '上下文绑定的 Run 不属于当前项目')
    effRunId = run.id
    effTaskId = run.taskId
  } else {
    effTaskId = context.taskId
  }
  if (effTaskId) {
    const task = store.getTask(effTaskId)
    if (!task || task.projectId !== projectId) fail('TEAM_CONTEXT_TASK_INVALID', '上下文绑定的任务不属于当前项目')
  }

  const grantedTaskIds = [...(input.visibility?.grantedTaskIds ?? [])]
  const grantedRestrictedTaskIds = [...(input.visibility?.grantedRestrictedTaskIds ?? [])]
  const authorizationVersion = input.visibility?.authorizationVersion ?? 'host-default'
  const viewer = { principalId: memberId, authorizationVersion, grantedTaskIds, grantedRestrictedTaskIds }

  // 1. 生效约束：始终来自权威表
  const planRow = store.db.prepare(
    'SELECT preview_token, version FROM plan_confirmations WHERE project_id = ? ORDER BY version DESC, created_at DESC LIMIT 1'
  ).get(projectId) as SqlRow | undefined
  const planVersion = Math.max(Number(planRow?.version ?? 0), 0)
  if (planVersion > context.planVersion) {
    store.db.prepare('UPDATE team_contexts SET plan_version = ?, updated_at = ? WHERE id = ?').run(planVersion, nowIso(), context.id)
  }
  const freshContext = getTeamContext(store, projectId, memberId, contextKey)!
  const objectives = store.db.prepare(
    "SELECT id, title FROM objectives WHERE project_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 10"
  ).all(projectId) as SqlRow[]
  const costRow = store.db.prepare(
    'SELECT status, extra_spend_cap_usd, currency, allowed_runtimes_json FROM project_cost_authorizations WHERE project_id = ?'
  ).get(projectId) as SqlRow | undefined
  const taskObj = effTaskId ? store.getTask(effTaskId)! : null
  const constraints: TeamContextConstraints = {
    project: { id: project.id, name: project.name, status: project.status },
    goal: {
      objectives: objectives.map((o) => ({ id: String(o.id), title: String(o.title) })),
      planVersion: Math.max(planVersion, freshContext.planVersion),
      confirmedPlanPreviewToken: planRow ? String(planRow.preview_token) : null
    },
    budget: {
      budgetDailyUsd: project.budgetDailyUsd,
      budgetMonthlyUsd: project.budgetMonthlyUsd,
      authorizationStatus: costRow ? String(costRow.status) : 'unconfirmed',
      extraSpendCapUsd: Number(costRow?.extra_spend_cap_usd ?? 0),
      currency: costRow ? String(costRow.currency) : 'USD',
      allowedRuntimeIds: parseJsonArray<string>(costRow?.allowed_runtimes_json)
    },
    rules: [
      '群消息与未确认建议不构成已批准的计划或授权变更',
      '发布、超预算与外部付费动作必须由宿主核对有效授权与预算',
      '任务与 Run 的完成只以宿主权威状态为准，会话结束或聊天汇报不代表完成',
      '项目暂停、停止未核实或权限被拒时不派工、不另开线程规避拒绝'
    ],
    task: taskObj ? taskBrief(taskObj) : null
  }

  // 2. 我的工作：仅当前 Run/Task 的事实与属于该任务/Run 的产物
  let runs: ReturnType<AdeStore['getAgentRun']>[] = []
  if (effRunId) {
    const r = store.getAgentRun(effRunId)
    if (r) runs = [r]
  } else if (effTaskId) {
    runs = sortRunsDesc(store.listAgentRuns(effTaskId)).slice(0, 5)
  }
  const checkpoints = effTaskId
    ? listRunCheckpoints(store, { projectId, taskId: effTaskId })
        .filter((cp) => (effRunId ? cp.runId === effRunId || cp.runId === null : true))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.seq - a.seq)
    : []
  const lastCheckpoint = checkpoints[0] ? checkpointFact(checkpoints[0]) : null

  let artifacts: TeamContextArtifactFact[] = []
  if (taskObj) {
    const allowedRunIds = new Set(runs.map((r) => r!.id))
    const allTaskArtifacts = store.listTaskArtifacts(taskObj.id)
      .filter((a) => a.projectId === projectId && a.taskId === taskObj.id)
    const picked = allTaskArtifacts.filter((a) => {
      if (effRunId) return a.runId === effRunId || a.id === taskObj.targetArtifactId || (a.runId === null && runs.some((r) => r!.artifactIds.includes(a.id)))
      return allowedRunIds.has(a.runId ?? '') || a.runId === null || a.id === taskObj.targetArtifactId
    })
    const byId = new Map(picked.map((a) => [a.id, artifactFact(a)]))
    artifacts = [...byId.values()].sort((a, b) => b.versionNo - a.versionNo || a.id.localeCompare(b.id))
  }

  let digestSummary: TeamContextDigestSummary | null = null
  if (freshContext.summaryRef) {
    const byRef = getTeamDigest(store, { projectId, id: freshContext.summaryRef, viewer })
    if (byRef.item && byRef.item.digest.state === 'current' && byRef.item.digest.kind === 'member_work') {
      digestSummary = toDigestSummary(byRef.item)
    }
  }
  if (!digestSummary) {
    const workDigests = getMemberWorkDigest(store, {
      projectId,
      viewer,
      subjectMemberId: memberId,
      contextKey,
      topic: TEAM_CONTEXT_SUMMARY_TOPIC,
      limit: 1
    })
    if (workDigests.items[0]) digestSummary = toDigestSummary(workDigests.items[0])
  }

  // 团队增量：冻结可见上界，不修改消费游标
  const fromChangeSeq = input.cursor?.afterChangeSeq !== undefined
    ? Math.max(0, Math.floor(input.cursor.afterChangeSeq))
    : freshContext.lastAppliedChangeSeq
  const maxChangeRow = store.db.prepare('SELECT COALESCE(MAX(change_seq), 0) AS m FROM team_changes WHERE project_id = ?').get(projectId) as SqlRow
  const frozenThroughChangeSeq = Number(maxChangeRow.m ?? 0)
  const maxChanges = Math.max(1, Math.floor(input.budget?.maxChanges ?? TEAM_CONTEXT_DEFAULT_MAX_CHANGES))
  const rawChanges = listTeamChanges(store, projectId, fromChangeSeq, maxChanges)
    .filter((c) => c.changeSeq <= frozenThroughChangeSeq)
  const processedIds = getProcessedTeamMessageIds(store, projectId, memberId, contextKey)
  const seenMessages = new Set<string>()
  const deltaCandidates: TeamContextItem[] = []
  const invalidations: TeamContextItem[] = []

  for (const change of [...rawChanges].reverse()) {
    if (seenMessages.has(change.messageId)) continue
    if (change.op === 'remove') {
      seenMessages.add(change.messageId)
      invalidations.push({
        key: `inv:${change.messageId}:${change.changeSeq}`,
        kind: 'invalidated',
        text: '一条此前同步的团队消息已撤回或权限已收紧，请忽略此前上下文中的对应内容',
        authorMemberId: null,
        authorName: '系统',
        seq: null,
        changeSeq: change.changeSeq,
        messageId: change.messageId,
        taskId: change.taskId,
        runId: null,
        artifactRefs: [],
        createdAt: change.createdAt,
        isDirected: false,
        answered: true
      })
      continue
    }
    const msg = getTeamMessageById(store, projectId, change.messageId)
    if (!msg || msg.revision !== change.revision) continue
    if (!canSeeView(store, msg, memberId, context.taskId, grantedTaskIds, grantedRestrictedTaskIds)) continue
    seenMessages.add(change.messageId)
    const isDirected = isDirectedMessage(msg, memberId, context.taskId)
    if (processedIds.has(msg.id) && !isDirected) continue
    const answered = !isDirected || hasMemberAnsweredMessage(store, projectId, memberId, msg.id) || processedIds.has(msg.id)
    deltaCandidates.push(messageItem(msg, change.changeSeq, memberId, context.taskId, answered))
  }

  // 所有当前仍未答复的定向问题（不受游标影响，永不因游标或预算丢失）
  const unansweredRows = store.db.prepare(
    "SELECT * FROM team_messages WHERE project_id = ? AND mode = 'ask' ORDER BY seq ASC LIMIT 500"
  ).all(projectId) as SqlRow[]
  const unansweredDirected: TeamContextItem[] = []
  const unansweredIds = new Set<string>()
  for (const row of unansweredRows) {
    if (!isDirectedRow(row, memberId, context.taskId)) continue
    if (!canSeeMessageRow(store, row, projectId, memberId, context.taskId, grantedTaskIds, grantedRestrictedTaskIds)) continue
    const id = String(row.id)
    if (hasMemberAnsweredMessage(store, projectId, memberId, id) || processedIds.has(id)) continue
    if (unansweredIds.has(id)) continue
    unansweredIds.add(id)
    const msg = getTeamMessageById(store, projectId, id)
    if (msg) unansweredDirected.push(messageItem(msg, null, memberId, context.taskId, false, 'question'))
  }

  // 保证未答定向问题在 teamDelta 中也出现（即使已被旧游标跨过）
  const deltaIds = new Set(deltaCandidates.map((i) => i.messageId))
  for (const q of unansweredDirected) {
    if (q.messageId && !deltaIds.has(q.messageId)) deltaCandidates.push(q)
  }

  const sortedDelta = [...deltaCandidates].sort((a, b) => {
    const r = rankDelta(a) - rankDelta(b)
    if (r !== 0) return r
    return (a.changeSeq ?? 0) - (b.changeSeq ?? 0)
  })

  const maxItems = Math.max(1, Math.floor(input.budget?.maxRecentItems ?? TEAM_CONTEXT_DEFAULT_MAX_ITEMS))
  const maxChars = Math.max(200, Math.floor(input.budget?.maxChars ?? TEAM_CONTEXT_DEFAULT_MAX_CHARS))
  const teamDelta: TeamContextItem[] = []
  const overflow: TeamContextItem[] = []
  let usedChars = invalidations.reduce((acc, i) => acc + (i.text?.length ?? 0), 0)
  for (const item of sortedDelta) {
    const len = item.text?.length ?? 0
    const mustKeep = item.isDirected && !item.answered
    if (mustKeep || (teamDelta.length < maxItems && usedChars + len <= maxChars)) {
      teamDelta.push(item)
      usedChars += len
    } else {
      overflow.push(item)
    }
  }

  // 4. 待讨论建议：显式建议来源（按 sourceId 最新 revision）+ model proposed 摘要建议，单列不转决定
  const suggestionRows = store.db.prepare(`
    SELECT * FROM team_messages
     WHERE project_id = ? AND source_kind IN ('suggestion', 'team_suggestion') AND source_id IS NOT NULL
     ORDER BY revision DESC, seq DESC LIMIT 200
  `).all(projectId) as SqlRow[]
  const seenSuggestionSource = new Set<string>()
  const pendingDiscussion: TeamContextItem[] = []
  for (const row of suggestionRows) {
    const sourceId = String(row.source_id)
    if (seenSuggestionSource.has(sourceId)) continue
    seenSuggestionSource.add(sourceId)
    if (!canSeeMessageRow(store, row, projectId, memberId, context.taskId, grantedTaskIds, grantedRestrictedTaskIds)) continue
    const msg = getTeamMessageById(store, projectId, String(row.id))
    if (!msg) continue
    pendingDiscussion.push(messageItem(msg, null, memberId, context.taskId, true, 'suggestion'))
  }
  const proposedDigests = listMemoryIndex(store, {
    projectId,
    viewer,
    contextKey,
    states: ['proposed'],
    limit: 10
  })
  for (const rec of proposedDigests.items) {
    for (const suggestion of rec.digest.payload.suggestions.slice(0, 5)) {
      if (pendingDiscussion.length >= maxItems * 2) break
      pendingDiscussion.push({
        key: `dsugg:${rec.digest.id}:${suggestion}`,
        kind: 'suggestion',
        text: suggestion,
        authorMemberId: rec.digest.subjectMemberId ?? null,
        authorName: '模型建议（未批准）',
        seq: null,
        changeSeq: null,
        messageId: null,
        taskId: effTaskId,
        runId: effRunId,
        artifactRefs: [],
        createdAt: rec.digest.updatedAt,
        isDirected: false,
        answered: false
      })
    }
  }

  // 5. 历史检索：超预算部分只给短摘录与分页游标，不注入全文日志
  const historyItems: TeamContextItem[] = []
  let omittedCount = 0
  for (const item of overflow) {
    if (historyItems.length >= maxItems) {
      omittedCount += 1
      continue
    }
    const text = item.text != null && item.text.length > 240 ? `${item.text.slice(0, 240)}…` : item.text
    historyItems.push({ ...item, text })
  }
  const lastHistorySeq = historyItems.length > 0 ? (historyItems[historyItems.length - 1]!.seq ?? undefined) : undefined
  const historyRetrieval: TeamContextBundle['historyRetrieval'] = {
    items: historyItems,
    hasMore: omittedCount > 0,
    ...(lastHistorySeq !== undefined ? { nextAfterSeq: lastHistorySeq } : {}),
    omittedCount
  }

  const openQuestions = [
    ...unansweredDirected.map((q) => q.text ?? '').filter(Boolean),
    ...lastCheckpoint?.pendingActions.map((p) => p.reason ?? '').filter((v): v is string => Boolean(v)) ?? []
  ].filter((v, i, arr) => v.length > 0 && arr.indexOf(v) === i).slice(0, 20)

  const myWork: TeamMyWorkGroup = {
    task: taskObj ? taskBrief(taskObj) : null,
    isTaskCompleted: taskObj?.status === 'done',
    runs: runs.map((r) => runFact(r!)),
    lastCheckpoint,
    artifacts,
    openQuestions,
    digest: digestSummary
  }

  return {
    projectId,
    memberId,
    contextKey,
    context: freshContext,
    workRef: { taskId: effTaskId, runId: effRunId },
    cursor: { fromChangeSeq, frozenThroughChangeSeq },
    constraints,
    myWork,
    teamDelta: [...invalidations, ...teamDelta],
    pendingDiscussion,
    historyRetrieval,
    unansweredDirected,
    stats: { deltaChars: usedChars, budgetChars: maxChars, truncated: overflow.length > 0 },
    consumption: { fromChangeSeq, throughChangeSeq: frozenThroughChangeSeq }
  }
}

export interface BuildMemberWorkSummaryOptions {
  projectId: string
  memberId: string
  contextKey?: string
  authorizationVersion?: string
  grantedTaskIds?: readonly string[]
  grantedRestrictedTaskIds?: readonly string[]
}

export function buildMemberWorkSummaryFromFacts(
  store: AdeStore,
  options: BuildMemberWorkSummaryOptions
): { record: TeamDigestRecord | null; replayed: boolean; summaryRef: string | null; bundle: TeamContextBundle } {
  const memberRow = store.db.prepare('SELECT id FROM team_members WHERE id = ? AND project_id = ?')
    .get(options.memberId, options.projectId) as SqlRow | undefined
  if (!memberRow) fail('TEAM_MEMBER_NOT_FOUND', '成员不存在或不属于当前项目')
  const contextKey = normalizeTeamContextKey(options.contextKey)
  const authorizationVersion = options.authorizationVersion ?? 'host-default'
  const grantedTaskIds = [...(options.grantedTaskIds ?? [])]
  const grantedRestrictedTaskIds = [...(options.grantedRestrictedTaskIds ?? [])]
  const resolvedWork = resolveTeamWorkTarget(store, {
    projectId: options.projectId,
    memberId: options.memberId,
    ...(options.contextKey !== undefined ? { contextKey } : {}),
    ...(grantedTaskIds.length > 0 ? { grantedTaskIds } : {})
  })
  const summaryWorkRef = resolvedWork.status === 'resolved' && (resolvedWork.taskId || resolvedWork.runId)
    ? {
        ...(resolvedWork.taskId ? { taskId: resolvedWork.taskId } : {}),
        ...(resolvedWork.runId ? { runId: resolvedWork.runId } : {})
      }
    : undefined
  const bundle = buildTeamContext(store, {
    member: options.memberId,
    contextKey,
    ...(summaryWorkRef ? { workRef: summaryWorkRef } : {}),
    visibility: { principalId: options.memberId, authorizationVersion, grantedTaskIds, grantedRestrictedTaskIds }
  })

  const sourceRefs: TeamSourceRef[] = []
  const taskRefIndex = new Map<string, number>()
  const runRefIndex = new Map<string, number>()
  const artifactRefIndex = new Map<string, number>()
  const pushRef = (ref: TeamSourceRef): number => {
    const idx = sourceRefs.length
    sourceRefs.push(ref)
    return idx
  }
  if (bundle.myWork.task) {
    const tid = bundle.myWork.task.id
    taskRefIndex.set(tid, pushRef({ kind: 'task', id: tid, version: taskRefVersion(store, tid) }))
  }
  for (const run of bundle.myWork.runs.slice(0, 20)) {
    runRefIndex.set(run.id, pushRef({ kind: 'run', id: run.id, version: runRefVersion(store, run.id) }))
  }
  for (const art of bundle.myWork.artifacts.slice(0, 50)) {
    artifactRefIndex.set(art.id, pushRef({ kind: 'artifact', id: art.id, version: art.versionNo }))
  }
  if (sourceRefs.length === 0) {
    // 纯讨论上下文无任务/Run 时，绑定最近一条可见消息作为来源锚点；没有可见消息则不生成摘要
    const anchor = bundle.teamDelta.find((i) => i.messageId !== null)
    if (anchor?.messageId) {
      const msg = getTeamMessageById(store, options.projectId, anchor.messageId)
      if (msg) pushRef({ kind: 'message', id: msg.id, version: msg.revision })
    }
  }
  if (sourceRefs.length === 0) {
    return { record: null, replayed: false, summaryRef: null, bundle }
  }

  const facts: Array<{ text: string; refs: number[] }> = []
  if (bundle.myWork.task) {
    const t = bundle.myWork.task
    facts.push({
      text: `任务「${t.title}」(${t.id}) 宿主状态=${t.status}`.slice(0, 480),
      refs: [taskRefIndex.get(t.id)!]
    })
  }
  for (const r of bundle.myWork.runs.slice(0, 20)) {
    const refs: number[] = []
    const ri = runRefIndex.get(r.id)
    if (ri !== undefined) refs.push(ri)
    const ti = taskRefIndex.get(r.taskId)
    if (ti !== undefined && !refs.includes(ti)) refs.push(ti)
    if (refs.length === 0) continue
    const summaryPart = r.summary ? `；摘要=${r.summary.slice(0, 180)}` : ''
    const errPart = r.errorMessage ? `；错误=${r.errorMessage.slice(0, 120)}` : ''
    const stopPart = r.stopBlockedReason ? `；停止未核实=${r.stopBlockedReason.slice(0, 120)}` : ''
    facts.push({
      text: `Run ${r.id} 状态=${r.status}，任务=${r.taskId}${summaryPart}${errPart}${stopPart}`.slice(0, 480),
      refs
    })
  }
  for (const art of bundle.myWork.artifacts.slice(0, 20)) {
    const ai = artifactRefIndex.get(art.id)
    if (ai === undefined) continue
    facts.push({
      text: `产物 ${art.id} v${art.versionNo}（${art.kind}）核验=${art.verificationStatus}，任务=${art.taskId ?? '未知'}`.slice(0, 480),
      refs: [ai]
    })
  }
  if (bundle.myWork.lastCheckpoint) {
    const cp = bundle.myWork.lastCheckpoint
    const refs: number[] = []
    if (cp.runId && runRefIndex.has(cp.runId)) refs.push(runRefIndex.get(cp.runId)!)
    else if (cp.taskId && taskRefIndex.has(cp.taskId)) refs.push(taskRefIndex.get(cp.taskId)!)
    if (refs.length > 0 && facts.length < 50) {
      facts.push({
        text: `检查点 seq=${cp.seq} 状态=${cp.status}${cp.nextAction ? `，下一步=${cp.nextAction.slice(0, 200)}` : ''}`.slice(0, 480),
        refs
      })
    }
  }

  const nextActions: string[] = []
  if (bundle.myWork.lastCheckpoint?.nextAction) nextActions.push(bundle.myWork.lastCheckpoint.nextAction.slice(0, 480))
  for (const r of bundle.myWork.runs) {
    if ((r.status === 'running' || r.status === 'queued') && nextActions.length < 20) {
      nextActions.push(`核对 Run ${r.id} 的实际进程、租约与停止状态后续跑（当前记录未结束）`.slice(0, 480))
    }
  }

  const saved = saveTeamDigest(store, {
    projectId: options.projectId,
    kind: 'member_work',
    subjectMemberId: options.memberId,
    contextKey,
    audienceRef: `member:${options.memberId}`,
    audienceMemberIds: [options.memberId],
    topic: TEAM_CONTEXT_SUMMARY_TOPIC,
    sourceRefs: sourceRefs.slice(0, 200),
    payload: {
      facts: facts.slice(0, 50),
      suggestions: [],
      openQuestions: bundle.myWork.openQuestions.map((q) => q.slice(0, 480)).slice(0, 20),
      nextActions: nextActions.slice(0, 20),
      why: '宿主按持久化 Task/Run/Checkpoint/Artifact 事实生成，未调用模型，覆盖与消费游标分离'
    },
    origin: 'host',
    state: 'current',
    policyVersion: TEAM_WORK_DIGEST_POLICY_VERSION,
    planVersion: bundle.constraints.goal.planVersion > 0 ? bundle.constraints.goal.planVersion : null,
    coveredSeq: { from: 0, through: bundle.cursor.frozenThroughChangeSeq },
    authorizationVersion
  })

  store.db.prepare('UPDATE team_contexts SET summary_ref = ?, updated_at = ? WHERE project_id = ? AND member_id = ? AND context_key = ?')
    .run(saved.record.digest.id, nowIso(), options.projectId, options.memberId, contextKey)

  return { record: saved.record, replayed: saved.replayed, summaryRef: saved.record.digest.id, bundle }
}

export function recoverMemberWorkContext(
  store: AdeStore,
  options: BuildMemberWorkSummaryOptions
): {
  context: TeamContextRecord
  summaryRef: string | null
  summaryReplayed: boolean
  bundle: TeamContextBundle
  recoveryNotes: string[]
} {
  const summary = buildMemberWorkSummaryFromFacts(store, options)
  const contextKey = normalizeTeamContextKey(options.contextKey)
  const context = getTeamContext(store, options.projectId, options.memberId, contextKey)!
  const recoveryNotes: string[] = []
  for (const run of summary.bundle.myWork.runs) {
    if (run.status === 'running' || run.status === 'queued') {
      recoveryNotes.push(`Run ${run.id} 数据库状态为 ${run.status}，进程中断后未自动标完成，需核对进程/租约/停止事实`)
    }
    if (run.stopBlockedReason) {
      recoveryNotes.push(`Run ${run.id} 停止结果未核实：${run.stopBlockedReason.slice(0, 160)}；对账前不得派工`)
    }
  }
  return {
    context,
    summaryRef: summary.summaryRef,
    summaryReplayed: summary.replayed,
    bundle: { ...summary.bundle, myWork: { ...summary.bundle.myWork, digest: summary.record ? toDigestSummary(summary.record) : summary.bundle.myWork.digest } },
    recoveryNotes
  }
}


/**
 * E7-07 统一记忆加载（§7A.5 / T32）：
 * 经 getTeamBrief、getMemberWorkDigest、listMemoryIndex 三入口取数，约束与当前工作优先，
 * 按来源 ID/version 与 digest revision 去重，可选学习记忆可关闭，预算不足也不挤掉正式约束。
 */
export function buildUnifiedTeamMemory(
  store: AdeStore,
  input: BuildUnifiedTeamMemoryInput
): UnifiedTeamMemoryContext {
  const memberRow = store.db.prepare('SELECT project_id FROM team_members WHERE id = ?').get(input.memberId) as SqlRow | undefined
  if (!memberRow) fail('TEAM_MEMBER_NOT_FOUND', `成员不存在：${input.memberId}`)
  const pid = String(memberRow.project_id)
  const contextKey = normalizeTeamContextKey(input.contextKey)
  const authorizationVersion = input.viewer.authorizationVersion

  const resolvedUnifiedWork = input.workRef !== undefined ? null : resolveTeamWorkTarget(store, {
    projectId: pid,
    memberId: input.memberId,
    ...(input.contextKey !== undefined ? { contextKey } : {}),
    ...((input.viewer.grantedTaskIds ?? []).length > 0 ? { grantedTaskIds: [...(input.viewer.grantedTaskIds ?? [])] } : {})
  })
  const unifiedWorkRef = input.workRef !== undefined
    ? input.workRef
    : resolvedUnifiedWork?.status === 'resolved' && (resolvedUnifiedWork.taskId || resolvedUnifiedWork.runId)
      ? {
          ...(resolvedUnifiedWork.taskId ? { taskId: resolvedUnifiedWork.taskId } : {}),
          ...(resolvedUnifiedWork.runId ? { runId: resolvedUnifiedWork.runId } : {})
        }
      : undefined
  const base = buildTeamContext(store, {
    member: input.memberId,
    contextKey,
    ...(unifiedWorkRef !== undefined ? { workRef: unifiedWorkRef } : {}),
    visibility: {
      principalId: input.viewer.principalId,
      authorizationVersion,
      grantedTaskIds: [...(input.viewer.grantedTaskIds ?? [])],
      grantedRestrictedTaskIds: [...(input.viewer.grantedRestrictedTaskIds ?? [])]
    }
  })

  const settings = getTeamMemorySettings(store, pid)
  const useLearnedMemory = input.useLearnedMemory ?? settings.useLearnedMemory
  const asOf = nowIso()

  const constraintParts: string[] = [
    `项目=${base.constraints.project.name}，状态=${base.constraints.project.status}，生效计划版本=${base.constraints.goal.planVersion}`,
    ...base.constraints.goal.objectives.map((o) => `目标：${o.title}`),
    `预算授权=${base.constraints.budget.authorizationStatus}，日预算上限=${base.constraints.budget.budgetDailyUsd}，月预算上限=${base.constraints.budget.budgetMonthlyUsd}，额外支出上限=${base.constraints.budget.extraSpendCapUsd}`,
    ...base.constraints.rules
  ]
  if (base.constraints.task) {
    const t = base.constraints.task
    constraintParts.push(`当前任务「${t.title}」(${t.id}) 状态=${t.status}${t.acceptanceCriteria.length > 0 ? `；验收=${t.acceptanceCriteria.join('；')}` : ''}`)
  }

  const sections: UnifiedTeamMemorySection[] = []
  sections.push({ key: 'constraints', category: 'constraint', sourceRefs: [], text: constraintParts.join('\n') })

  // 正式 CEO 交代与批准复盘：沿用 project_memory 30 条 / 2,000 字预算与哈希批准校验
  const memoryEntries = store.listProjectMemory(pid)
  const selectedPrompt = selectMemoryForPrompt(memoryEntries)
  for (const entry of selectedPrompt) {
    if (!entry.inPrompt) continue
    if (entry.source === 'ceo') {
      sections.push({
        key: `project-memory:${entry.id}`,
        category: 'constraint',
        sourceRefs: [{ kind: 'memory', id: entry.id, version: 1 }],
        text: `正式交代：${entry.content}`
      })
    } else if (isApprovedRetroMemory(store, pid, entry)) {
      if (useLearnedMemory) {
        sections.push({
          key: `project-memory:${entry.id}`,
          category: 'learned',
          sourceRefs: [{ kind: 'memory', id: entry.id, version: 1 }],
          text: `复盘确认经验：${entry.content}`
        })
      }
    }
  }

  const currentWorkLines: string[] = []
  for (const r of base.myWork.runs.slice(0, 5)) {
    currentWorkLines.push(`Run ${r.id} 状态=${r.status}${r.summary ? `；摘要=${r.summary.slice(0, 140)}` : ''}${r.stopBlockedReason ? `；停止未核实=${r.stopBlockedReason.slice(0, 80)}` : ''}`)
  }
  if (base.myWork.lastCheckpoint?.nextAction) {
    currentWorkLines.push(`下一步=${base.myWork.lastCheckpoint.nextAction.slice(0, 200)}`)
  }
  if (currentWorkLines.length > 0) {
    sections.push({
      key: 'current-work',
      category: 'current_work',
      sourceRefs: [],
      text: currentWorkLines.join('\n')
    })
  }

  for (const q of base.unansweredDirected) {
    sections.push({
      key: `unanswered:${q.messageId ?? q.key}`,
      category: 'unanswered',
      sourceRefs: [],
      text: `未答问题：${q.text ?? ''}`
    })
  }

  const memberWorkPage = getMemberWorkDigest(store, {
    projectId: pid,
    viewer: input.viewer,
    subjectMemberId: input.memberId,
    states: ['current'],
    limit: 20
  })
  const brief = getTeamBrief(store, { projectId: pid, viewer: input.viewer, limit: 50 })
  for (const u of brief.unanswered ?? []) {
    if (!sections.some((s) => s.key === `unanswered:${u.messageId}`)) {
      sections.push({
        key: `unanswered:${u.messageId}`,
        category: 'unanswered',
        sourceRefs: [],
        text: `未答问题：${u.body}`
      })
    }
  }
  const learnedPage = listMemoryIndex(store, {
    projectId: pid,
    viewer: input.viewer,
    kind: 'memory_candidate',
    states: ['current'],
    limit: 50
  })

  const seenDigestVersions = new Set<string>()
  const excludedSourceKeys = new Set<string>(input.excludeSourceKeys ?? [])
  const seenSourceKeys = new Set<string>(excludedSourceKeys)
  // 当前工作的实时来源已渲染，不重复注入同版 Task/Run/Artifact 摘要
  if (base.myWork.task) {
    seenSourceKeys.add(`task:${base.myWork.task.id}:${taskRefVersion(store, base.myWork.task.id)}`)
  }
  for (const r of base.myWork.runs) seenSourceKeys.add(`run:${r.id}:${runRefVersion(store, r.id)}`)
  for (const a of base.myWork.artifacts) seenSourceKeys.add(`artifact:${a.id}:${a.versionNo}`)

  const renderRecordText = (record: TeamDigestRecord, label: string): string => {
    const lines: string[] = [`[${label}] 主题=${record.topic}（v${record.digest.revision}，${record.digest.origin}）`]
    for (const f of record.digest.payload.facts) lines.push(`  事实：${f.text}`)
    for (const s of record.digest.payload.suggestions) lines.push(`  未批准建议：${s}`)
    for (const q of record.digest.payload.openQuestions) lines.push(`  待确认：${q}`)
    for (const n of record.digest.payload.nextActions) lines.push(`  下一步：${n}`)
    return lines.join('\n')
  }

  type Candidate = { record: TeamDigestRecord; category: UnifiedTeamMemorySection['category']; label: string; priority: number }
  const candidates: Candidate[] = []
  for (const record of memberWorkPage.items) {
    if (record.topic === TEAM_CONTEXT_SUMMARY_TOPIC) {
      candidates.push({ record, category: 'member_work', label: '成员工作摘要', priority: 1 })
    } else {
      candidates.push({ record, category: 'member_work', label: '成员工作记录', priority: 2 })
    }
  }
  for (const record of brief.items) {
    if (memberWorkPage.items.some((m) => m.digest.id === record.digest.id)) continue
    const isFormalDecision = record.topic === 'formal-decisions' || record.digest.sourceRefs.some((r) => r.kind === 'decision')
    if (isFormalDecision) {
      candidates.push({ record, category: 'constraint', label: '正式决定', priority: 0 })
    } else {
      candidates.push({ record, category: 'chat', label: '团队简报来源摘要', priority: 3 })
    }
  }
  // listMemoryIndex 同时补充三入口可能未覆盖的其他 current 非学习摘要（排除 memory_candidate 由 learnedPage 处理）
  const indexSupplement = listMemoryIndex(store, { projectId: pid, viewer: input.viewer, states: ['current'], limit: 50 })
  for (const record of indexSupplement.items) {
    if (record.digest.kind === 'memory_candidate') continue
    if (candidates.some((c) => c.record.digest.id === record.digest.id)) continue
    const isFormalDecision = record.digest.sourceRefs.some((r) => r.kind === 'decision')
    candidates.push({
      record,
      category: isFormalDecision ? 'constraint' : record.digest.kind === 'member_work' ? 'member_work' : 'chat',
      label: isFormalDecision ? '正式决定' : '索引摘要',
      priority: isFormalDecision ? 0 : 4
    })
  }
  for (const record of learnedPage.items) {
    candidates.push({ record, category: 'learned', label: '学习记忆（非正式约束）', priority: 5 })
  }
  candidates.sort((a, b) => a.priority - b.priority)

  const budgetChars = Math.max(0, Math.floor(input.budgetChars ?? 6_000))
  let usedBudgetChars = 0
  let deduplicatedSourceCount = 0
  let omittedLearnedCount = 0
  let omittedOverBudgetCount = 0
  let learnedCount = 0
  let learnedChars = 0

  // project-memory learned 行计入 learned 上限
  for (const s of sections) {
    if (s.category === 'learned') {
      learnedCount += 1
      learnedChars += s.text.length
    }
  }

  for (const candidate of candidates) {
    const { record, category } = candidate
    if (category === 'learned' && !useLearnedMemory) {
      omittedLearnedCount += 1
      continue
    }
    const dk = `${record.digest.id}:${record.digest.revision}`
    const sourceKeys = record.digest.sourceRefs.map((r) => `${r.kind}:${r.id}:${r.version}`)
    const allExcluded = sourceKeys.length > 0 && sourceKeys.every((k) => excludedSourceKeys.has(k))
    if (seenDigestVersions.has(dk) || allExcluded ||
        (category !== 'learned' && sourceKeys.length > 0 && sourceKeys.every((k) => seenSourceKeys.has(k)))) {
      deduplicatedSourceCount += 1
      continue
    }
    const text = renderRecordText(record, candidate.label)
    if (category === 'learned') {
      if (learnedCount >= settings.maxLearnedItems || learnedChars + text.length > settings.maxLearnedChars) {
        omittedLearnedCount += 1
        continue
      }
    }
    if (category !== 'constraint' && usedBudgetChars + text.length > budgetChars) {
      if (category === 'learned') omittedLearnedCount += 1
      else omittedOverBudgetCount += 1
      continue
    }
    seenDigestVersions.add(dk)
    for (const k of sourceKeys) seenSourceKeys.add(k)
    if (category === 'learned') {
      learnedCount += 1
      learnedChars += text.length
    }
    if (category !== 'constraint') usedBudgetChars += text.length
    sections.push({
      key: `digest:${dk}`,
      category,
      digestId: record.digest.id,
      revision: record.digest.revision,
      sourceRefs: record.digest.sourceRefs.map((r) => ({ ...r })),
      text
    })
  }

  const groupText = (title: string, filter: (s: UnifiedTeamMemorySection) => boolean): string | null => {
    const items = sections.filter(filter)
    if (items.length === 0) return null
    return [title, ...items.map((i) => i.text)].join('\n')
  }
  const promptBlocks = [
    groupText('【生效约束与正式决定】', (s) => s.category === 'constraint'),
    groupText('【当前工作】', (s) => s.category === 'current_work' || s.category === 'member_work'),
    groupText('【未答问题】', (s) => s.category === 'unanswered'),
    groupText('【团队简报与相关变化】', (s) => s.category === 'chat'),
    useLearnedMemory ? groupText('【可选学习记忆】', (s) => s.category === 'learned') : null
  ].filter((v): v is string => v !== null)

  const includedSourceKeys: string[] = []
  const includedDigestKeys: string[] = []
  for (const s of sections) {
    for (const ref of s.sourceRefs) {
      const key = `${ref.kind}:${ref.id}:${ref.version}`
      if (!includedSourceKeys.includes(key)) includedSourceKeys.push(key)
    }
    if (s.digestId && s.revision !== undefined) includedDigestKeys.push(`${s.digestId}:${s.revision}`)
  }

  return {
    projectId: pid,
    principalId: input.viewer.principalId,
    contextKey,
    authorizationVersion,
    asOf,
    constraintsText: sections[0]!.text,
    sections,
    promptText: promptBlocks.join('\n\n'),
    includedSourceKeys,
    includedDigestKeys,
    deduplicatedSourceCount,
    omittedLearnedCount,
    omittedOverBudgetCount,
    useLearnedMemory
  }
}
