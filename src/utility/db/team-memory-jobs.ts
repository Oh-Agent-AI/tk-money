/**
 * D5-E E7-03～E7-09 团队记忆触发、恢复、后台提炼意图与费用对账（§7A.4–7A.5）。
 * - 无常驻 Memory Agent、无后台定时器；业务事实同步投影与可选模型提炼分离，摘要失败不回滚业务。
 * - 冻结输入上界；同流同输入至多一个在途；失败/超时/未知不推进 coveredSeq，新消息留批。
 * - 额外模型调用先过设置开关、暂停、停止未核实、外发许可、费用授权、配额/预算与额度未知门禁。
 * - 意图与回执状态持久化在既有 app_settings，重启后可恢复；回执未知不重复调用、不按 0 计费。
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  TEAM_CONTEXT_SUMMARY_TOPIC,
  TEAM_DEFAULT_CONTEXT_KEY
} from '../../shared/team-context-contracts'
import {
  TEAM_DIGEST_LIMITS,
  TEAM_MEMORY_EXTRACT_POLICY_VERSION,
  type TeamDigestKind,
  type TeamDigestPayload,
  type TeamMemoryExtractionInput,
  type TeamMemoryExtractionResult,
  type TeamMemoryIntentReceipt,
  type TeamMemoryJobIntent,
  type TeamMemoryJobStats,
  type TeamMemoryModelDriver,
  type TeamMemoryModelRequest,
  type TeamMemoryModelResult,
  type TeamMemoryPendingInterval,
  type TeamMemorySkipReason,
  type TeamMemorySyncTriggerInput,
  type TeamMemorySyncTriggerResult,
  type TeamSourceRef,
  type TeamSourceScope
} from '../../shared/team-memory-contracts'
import { isRuntimeAllowedByList } from '../../shared/cost-authorization'
import { getCostAuthorization } from './cost-authorization'
import { getTeamContext, recordTeamContinuity } from './team-contexts'
import {
  TeamMemoryError,
  computeTeamDigestInputHash,
  computeTeamDigestLogicalKey,
  getTeamBrief,
  inspectTeamSourceRefs,
  markTeamDigestsStale,
  readTeamMemoryTombstones,
  saveTeamDigest
} from './team-memory'
import { getTeamMemorySettings, isTeamMemoryPaused, readTeamMemoryAppJson, writeTeamMemoryAppJson } from './team-memory-settings'
import { buildMemberWorkSummaryFromFacts, buildTeamContext, resolveTeamWorkTarget, runRefVersion, taskRefVersion } from './team-work-context'
import {
  bindModelLearningAuthorization,
  collectLearningCandidates,
  getProjectLearningPolicyVersion,
  isModelLearningAuthorizationBound,
  registerModelLearningCandidateMeta
} from '../memory/organization-learning'
import { nowIso, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

const JOB_STATE_PREFIX = 'team_memory_jobs:'
const RUNTIME_INSTANCE_ID = randomUUID()
const DEFAULT_POLICY_VERSION = TEAM_MEMORY_EXTRACT_POLICY_VERSION
const DEFAULT_TEMPLATE_VERSION = 'v1'
const SUMMARY_SOURCE_KINDS = new Set(['team_digest', 'memory_digest', 'memory_summary', 'team_summary', 'bot_summary'])
const OPEN_INTENT_STATUSES = new Set(['intent', 'in_flight', 'dispatched'])
const UNKNOWN_INTENT_STATUSES = new Set(['unknown'])
const MAX_RETAINED_TERMINAL_INTENTS = 300

interface PersistedMetrics {
  modelDispatched: number
  modelCompleted: number
  modelFailed: number
  skippedCount: number
  skipByReason: Record<string, number>
  hostProjectionCount: number
  expiredResultCount: number
  forgottenBlockedCount: number
}

interface PersistedJobState {
  version: 1
  cursors: Record<string, number>
  lastInputHash: Record<string, string>
  intents: Record<string, TeamMemoryJobIntent>
  pendingIntervals: Record<string, TeamMemoryPendingInterval>
  metrics: PersistedMetrics
}

const activePromises = new Map<string, Promise<TeamMemoryExtractionResult>>()

function jobStateKey(projectId: string): string {
  return `${JOB_STATE_PREFIX}${projectId}`
}

function emptyMetrics(): PersistedMetrics {
  return {
    modelDispatched: 0,
    modelCompleted: 0,
    modelFailed: 0,
    skippedCount: 0,
    skipByReason: {},
    hostProjectionCount: 0,
    expiredResultCount: 0,
    forgottenBlockedCount: 0
  }
}

function loadJobState(store: AdeStore, projectId: string): PersistedJobState {
  const raw = readTeamMemoryAppJson(store, jobStateKey(projectId))
  const base = emptyMetrics()
  const rawMetrics = (raw.metrics && typeof raw.metrics === 'object' ? raw.metrics : {}) as Partial<PersistedMetrics>
  return {
    version: 1,
    cursors: (raw.cursors && typeof raw.cursors === 'object' ? raw.cursors : {}) as Record<string, number>,
    lastInputHash: (raw.lastInputHash && typeof raw.lastInputHash === 'object' ? raw.lastInputHash : {}) as Record<string, string>,
    intents: (raw.intents && typeof raw.intents === 'object' ? raw.intents : {}) as Record<string, TeamMemoryJobIntent>,
    pendingIntervals: (raw.pendingIntervals && typeof raw.pendingIntervals === 'object' ? raw.pendingIntervals : {}) as Record<string, TeamMemoryPendingInterval>,
    metrics: {
      modelDispatched: Math.max(0, Number(rawMetrics.modelDispatched ?? base.modelDispatched) || 0),
      modelCompleted: Math.max(0, Number(rawMetrics.modelCompleted ?? base.modelCompleted) || 0),
      modelFailed: Math.max(0, Number(rawMetrics.modelFailed ?? base.modelFailed) || 0),
      skippedCount: Math.max(0, Number(rawMetrics.skippedCount ?? base.skippedCount) || 0),
      skipByReason: { ...(rawMetrics.skipByReason ?? {}) },
      hostProjectionCount: Math.max(0, Number(rawMetrics.hostProjectionCount ?? base.hostProjectionCount) || 0),
      expiredResultCount: Math.max(0, Number(rawMetrics.expiredResultCount ?? base.expiredResultCount) || 0),
      forgottenBlockedCount: Math.max(0, Number(rawMetrics.forgottenBlockedCount ?? base.forgottenBlockedCount) || 0)
    }
  }
}

function saveJobState(store: AdeStore, projectId: string, state: PersistedJobState, now: string): void {
  pruneTerminalIntents(state)
  writeTeamMemoryAppJson(store, jobStateKey(projectId), state, now)
}

function pruneTerminalIntents(state: PersistedJobState): void {
  const entries = Object.values(state.intents)
  const terminal = entries
    .filter((i) => !OPEN_INTENT_STATUSES.has(i.status) && !UNKNOWN_INTENT_STATUSES.has(i.status) && i.receiptStatus !== 'unknown')
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  if (terminal.length <= MAX_RETAINED_TERMINAL_INTENTS) return
  for (const drop of terminal.slice(MAX_RETAINED_TERMINAL_INTENTS)) {
    delete state.intents[drop.intentId]
  }
}

function lockJobStateRow(store: AdeStore, projectId: string, now: string): void {
  store.db.prepare(`
    INSERT INTO app_settings (key, value, updated_at) VALUES (?, '{}', ?)
    ON CONFLICT(key) DO UPDATE SET value = app_settings.value
  `).run(jobStateKey(projectId), now)
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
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

function currentConfirmedPlanVersion(store: AdeStore, projectId: string): number {
  const p1 = store.db
    .prepare('SELECT COALESCE(MAX(version), 0) AS v FROM plan_confirmations WHERE project_id = ?')
    .get(projectId) as SqlRow
  let v = Number(p1.v ?? 0)
  try {
    const p2 = store.db
      .prepare("SELECT COALESCE(MAX(version), 0) AS v FROM plan_previews WHERE project_id = ? AND status = 'confirmed'")
      .get(projectId) as SqlRow
    v = Math.max(v, Number(p2.v ?? 0))
  } catch {
    // plan_previews 不存在时忽略
  }
  return v
}

function isRestrictedTask(store: AdeStore, taskId: string | null): boolean {
  if (!taskId) return false
  return Boolean(store.db.prepare('SELECT 1 FROM work_order_task_links WHERE task_id = ? LIMIT 1').get(taskId))
}

function chatStreamKey(projectId: string, audienceRef: string): string {
  return `chat:${projectId}:${audienceRef}`
}

function memberStreamKey(projectId: string, memberId: string, contextKey: string): string {
  return `member:${projectId}:${memberId}:${contextKey}`
}

function recordSkip(state: PersistedJobState, reason: string): void {
  state.metrics.skippedCount += 1
  state.metrics.skipByReason[reason] = (state.metrics.skipByReason[reason] ?? 0) + 1
}

function hasStopUnverified(
  store: AdeStore,
  projectId: string,
  options: { runId?: string | null; taskId?: string | null }
): boolean {
  if (options.runId) {
    const row = store.db
      .prepare('SELECT stop_blocked_reason FROM agent_runs WHERE id = ? AND project_id = ?')
      .get(options.runId, projectId) as SqlRow | undefined
    if (row?.stop_blocked_reason != null && String(row.stop_blocked_reason) !== '') return true
  }
  if (options.taskId) {
    const row = store.db
      .prepare('SELECT 1 FROM agent_runs WHERE task_id = ? AND project_id = ? AND stop_blocked_reason IS NOT NULL LIMIT 1')
      .get(options.taskId, projectId)
    if (row) return true
  }
  const openStop = store.db
    .prepare("SELECT 1 FROM agent_runs WHERE project_id = ? AND stop_blocked_reason IS NOT NULL AND status IN ('queued', 'running') LIMIT 1")
    .get(projectId)
  return Boolean(openStop)
}

interface CollectedChatBatch {
  streamKey: string
  contextKey: string
  audienceRef: string
  audienceMemberIds: string[]
  sourceRefs: TeamSourceRef[]
  frozenFrom: number
  frozenThrough: number
  lastCovered: number
  lastActivityMs: number
  promptSources: Array<{ ref: TeamSourceRef; text: string }>
}

function collectChatBatch(
  store: AdeStore,
  projectId: string,
  audienceRef: string,
  lastCovered: number,
  explicitAudienceMemberIds?: string[]
): CollectedChatBatch {
  const streamKey = chatStreamKey(projectId, audienceRef)
  const maxRow = store.db
    .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM team_messages WHERE project_id = ?')
    .get(projectId) as SqlRow
  const maxSeq = Number(maxRow.m ?? 0)
  const rows = store.db
    .prepare('SELECT * FROM team_messages WHERE project_id = ? AND seq > ? AND seq <= ? ORDER BY seq ASC LIMIT 500')
    .all(projectId, lastCovered, maxSeq) as SqlRow[]

  const audienceMemberIds = explicitAudienceMemberIds
    ? [...new Set(explicitAudienceMemberIds)]
    : []
  const promptSources: Array<{ ref: TeamSourceRef; text: string }> = []
  const sourceRefs: TeamSourceRef[] = []
  let lastThrough = lastCovered
  let lastActivityMs = 0
  const firstSeqs: number[] = []

  for (const row of rows) {
    const sourceKind = String(row.source_kind ?? '')
    const opKind = String(row.operation_kind ?? '')
    if (SUMMARY_SOURCE_KINDS.has(sourceKind) || opKind === 'memory_summary') continue
    const taskId = row.task_id == null ? null : String(row.task_id)
    const visibility = String(row.visibility)
    const published = row.published_to_project_at != null
    const audience = String(row.audience ?? 'team')
    if (audience === 'control' || audience === 'private') continue
    let allowed = false
    if (audienceRef === 'project') {
      allowed = visibility === 'project' && published && !isRestrictedTask(store, taskId)
    } else if (audienceRef.startsWith('task:')) {
      const boundTask = audienceRef.slice('task:'.length)
      allowed = taskId === boundTask && visibility !== 'restricted' && !isRestrictedTask(store, taskId)
    } else {
      // 窄受众：仅接收作者/提及/主体成员可见的非受限消息
      allowed = visibility !== 'restricted' && (taskId === null || !isRestrictedTask(store, taskId)) && (
        audienceMemberIds.length === 0 ||
        audienceMemberIds.includes(String(row.author_member_id ?? '')) ||
        parseJsonArray<string>(row.mention_ids_json).some((m) => audienceMemberIds.includes(m))
      )
    }
    if (!allowed) continue
    if (sourceRefs.length >= TEAM_DIGEST_LIMITS.maxSourceRefs) break
    const ref: TeamSourceRef = { kind: 'message', id: String(row.id), version: Number(row.revision) }
    sourceRefs.push(ref)
    promptSources.push({ ref, text: String(row.body ?? '').slice(0, 500) })
    lastThrough = Number(row.seq)
    firstSeqs.push(Number(row.seq))
    const ts = Date.parse(String(row.created_at))
    if (Number.isFinite(ts)) lastActivityMs = Math.max(lastActivityMs, ts)
  }

  const frozenFrom = firstSeqs.length > 0 ? firstSeqs[0]! : lastCovered + 1
  return {
    streamKey,
    contextKey: 'chat',
    audienceRef,
    audienceMemberIds,
    sourceRefs,
    frozenFrom,
    frozenThrough: lastThrough,
    lastCovered,
    lastActivityMs,
    promptSources
  }
}

interface CollectedMemberBatch {
  streamKey: string
  contextKey: string
  memberId: string
  audienceRef: string
  audienceMemberIds: string[]
  sourceRefs: TeamSourceRef[]
  frozenFrom: number
  frozenThrough: number
  planVersion: number | null
  hostPayload: TeamDigestPayload
  promptSources: Array<{ ref: TeamSourceRef; text: string }>
}

function collectMemberBatch(
  store: AdeStore,
  projectId: string,
  memberId: string,
  rawContextKey: string | undefined,
  lastCovered: number,
  authorizationVersion: string,
  grantedTaskIds: readonly string[],
  grantedRestrictedTaskIds: readonly string[]
): CollectedMemberBatch {
  const resolvedWork = resolveTeamWorkTarget(store, {
    projectId,
    memberId,
    ...(rawContextKey !== undefined ? { contextKey: rawContextKey } : {}),
    ...(grantedTaskIds.length > 0 ? { grantedTaskIds } : {})
  })
  const workRef = resolvedWork.status === 'resolved'
    ? {
        ...(resolvedWork.taskId ? { taskId: resolvedWork.taskId } : {}),
        ...(resolvedWork.runId ? { runId: resolvedWork.runId } : {})
      }
    : undefined
  const bundle = buildTeamContext(store, {
    member: memberId,
    ...(rawContextKey !== undefined ? { contextKey: rawContextKey } : {}),
    ...(workRef && (workRef.taskId || workRef.runId) ? { workRef } : {}),
    visibility: { principalId: memberId, authorizationVersion, grantedTaskIds, grantedRestrictedTaskIds }
  })
  const contextKey = bundle.contextKey
  const streamKey = memberStreamKey(projectId, memberId, contextKey)
  const sourceRefs: TeamSourceRef[] = []
  const indexByKey = new Map<string, number>()
  const pushRef = (ref: TeamSourceRef): number => {
    const k = `${ref.kind}:${ref.id}:${ref.version}`
    const found = indexByKey.get(k)
    if (found !== undefined) return found
    const idx = sourceRefs.length
    sourceRefs.push(ref)
    indexByKey.set(k, idx)
    return idx
  }

  const taskIndex = new Map<string, number>()
  const runIndex = new Map<string, number>()
  const artIndex = new Map<string, number>()
  if (bundle.myWork.task) {
    const id = bundle.myWork.task.id
    taskIndex.set(id, pushRef({ kind: 'task', id, version: taskRefVersion(store, id) }))
  }
  for (const run of bundle.myWork.runs.slice(0, 20)) {
    runIndex.set(run.id, pushRef({ kind: 'run', id: run.id, version: runRefVersion(store, run.id) }))
  }
  for (const art of bundle.myWork.artifacts.slice(0, 40)) {
    artIndex.set(art.id, pushRef({ kind: 'artifact', id: art.id, version: art.versionNo }))
  }
  for (const item of bundle.teamDelta.slice(0, 40)) {
    if (item.messageId) {
      const row = store.db.prepare('SELECT revision FROM team_messages WHERE id = ? AND project_id = ?').get(item.messageId, projectId) as SqlRow | undefined
      if (row) pushRef({ kind: 'message', id: item.messageId, version: Number(row.revision) })
    }
  }
  if (sourceRefs.length === 0 && bundle.unansweredDirected[0]?.messageId) {
    const mid = bundle.unansweredDirected[0].messageId
    const row = store.db.prepare('SELECT revision FROM team_messages WHERE id = ? AND project_id = ?').get(mid, projectId) as SqlRow | undefined
    if (row) pushRef({ kind: 'message', id: mid, version: Number(row.revision) })
  }

  const promptSources: Array<{ ref: TeamSourceRef; text: string }> = []
  sourceRefs.forEach((ref) => {
    let text = `${ref.kind} ${ref.id}`
    if (ref.kind === 'task') {
      const t = store.getTask(ref.id)
      if (t) text = `任务「${t.title}」(${t.id}) 宿主状态=${t.status}${t.outputSummary ? `；摘要=${t.outputSummary.slice(0, 180)}` : ''}${t.errorMessage ? `；错误=${t.errorMessage.slice(0, 120)}` : ''}`
    } else if (ref.kind === 'run') {
      const r = store.getAgentRun(ref.id)
      if (r) text = `Run ${r.id} 状态=${r.status}，任务=${r.taskId}${r.summary ? `；摘要=${r.summary.slice(0, 180)}` : ''}${r.errorMessage ? `；错误=${r.errorMessage.slice(0, 120)}` : ''}${r.stopBlockedReason ? `；停止未核实=${r.stopBlockedReason.slice(0, 120)}` : ''}`
    } else if (ref.kind === 'artifact') {
      text = `产物 ${ref.id} v${ref.version} 已登记版本`
    } else if (ref.kind === 'message') {
      const m = store.db.prepare('SELECT body, visibility, published_to_project_at, audience FROM team_messages WHERE id = ?').get(ref.id) as SqlRow | undefined
      const audienceOk = m && String(m.audience ?? 'team') !== 'control' && String(m.audience ?? 'team') !== 'private'
      const visOk = Boolean(audienceOk && m && (String(m.visibility) === 'project' && m.published_to_project_at != null || String(m.visibility) === 'task'))
      text = visOk ? `讨论消息：${String(m!.body ?? '').slice(0, 240)}` : `可见消息引用 ${ref.id}`
    }
    promptSources.push({ ref, text })
  })

  const facts: Array<{ text: string; refs: number[] }> = []
  if (bundle.myWork.task && taskIndex.has(bundle.myWork.task.id)) {
    facts.push({
      text: `任务「${bundle.myWork.task.title}」宿主状态=${bundle.myWork.task.status}`.slice(0, 480),
      refs: [taskIndex.get(bundle.myWork.task.id)!]
    })
  }
  for (const run of bundle.myWork.runs.slice(0, 10)) {
    const ri = runIndex.get(run.id)
    if (ri === undefined) continue
    const refs = [ri]
    const ti = taskIndex.get(run.taskId)
    if (ti !== undefined) refs.push(ti)
    facts.push({
      text: `Run ${run.id} 状态=${run.status}${run.summary ? `；摘要=${run.summary.slice(0, 140)}` : ''}${run.stopBlockedReason ? `；停止未核实=${run.stopBlockedReason.slice(0, 100)}` : ''}`.slice(0, 480),
      refs
    })
  }

  const nextActions: string[] = []
  if (bundle.myWork.lastCheckpoint?.nextAction) nextActions.push(bundle.myWork.lastCheckpoint.nextAction.slice(0, 480))

  return {
    streamKey,
    contextKey,
    memberId,
    audienceRef: `member:${memberId}`,
    audienceMemberIds: [memberId],
    sourceRefs: sourceRefs.slice(0, TEAM_DIGEST_LIMITS.maxSourceRefs),
    frozenFrom: lastCovered,
    frozenThrough: Math.max(lastCovered, bundle.cursor.frozenThroughChangeSeq),
    planVersion: bundle.constraints.goal.planVersion > 0 ? bundle.constraints.goal.planVersion : null,
    hostPayload: {
      facts: facts.slice(0, TEAM_DIGEST_LIMITS.maxFacts),
      suggestions: [],
      openQuestions: bundle.myWork.openQuestions.map((q) => q.slice(0, 480)).slice(0, 20),
      nextActions: nextActions.slice(0, 20),
      why: '宿主按持久化 Task/Run/Checkpoint/Artifact 事实生成，未调用模型'
    },
    promptSources
  }
}

/**
 * 同步宿主事实/指针/简报/待处理区间投影。绝不调用模型、绝不修改业务行、绝不抛出业务回滚异常。
 */
export function syncTeamMemoryTrigger(store: AdeStore, input: TeamMemorySyncTriggerInput): TeamMemorySyncTriggerResult {
  const now = input.now ?? nowIso()
  const authorizationVersion = input.authorizationVersion ?? 'host-default'
  const summaryFailures: string[] = []
  let hostDigestId: string | null = null
  let summaryRef: string | null = null
  let continuityMode: string | null = null
  let unprocessedFromChangeSeq: number | null = null
  let unprocessedThroughChangeSeq: number | null = null
  let pendingInterval: TeamMemoryPendingInterval | null = null

  if (!store.getProject(input.projectId)) {
    return {
      trigger: input.trigger,
      hostDigestId: null,
      summaryRef: null,
      briefCacheKey: null,
      pendingInterval: null,
      continuityMode: null,
      unprocessedFromChangeSeq: null,
      unprocessedThroughChangeSeq: null,
      modelCalls: 0,
      summaryFailures: ['PROJECT_NOT_FOUND']
    }
  }

  try {
    withTransaction(store, () => {
      const state = loadJobState(store, input.projectId)
      state.metrics.hostProjectionCount += 1
      saveJobState(store, input.projectId, state, now)
    })
  } catch (err) {
    summaryFailures.push(err instanceof Error ? err.message : String(err))
  }

  // 群摘要/记忆摘要事件不反向触发提炼或群回复
  if (input.sourceKind && SUMMARY_SOURCE_KINDS.has(input.sourceKind)) {
    return {
      trigger: input.trigger,
      hostDigestId: null,
      summaryRef: null,
      briefCacheKey: null,
      pendingInterval: null,
      continuityMode: null,
      unprocessedFromChangeSeq: null,
      unprocessedThroughChangeSeq: null,
      modelCalls: 0,
      summaryFailures
    }
  }

  const isChatTrigger = input.trigger === 'chat_threshold' || input.trigger === 'chat_idle' ||
    (!input.memberId && (input.trigger === 'idle' || input.trigger === 'manual'))

  if (isChatTrigger) {
    const audienceRef = input.audienceRef ?? 'project'
    try {
      withTransaction(store, () => {
        const state = loadJobState(store, input.projectId)
        const batch = collectChatBatch(store, input.projectId, audienceRef, state.cursors[chatStreamKey(input.projectId, audienceRef)] ?? 0)
        if (batch.sourceRefs.length > 0) {
          pendingInterval = {
            streamKey: batch.streamKey,
            from: batch.frozenFrom,
            through: batch.frozenThrough,
            count: batch.sourceRefs.length
          }
          state.pendingIntervals[batch.streamKey] = pendingInterval
          saveJobState(store, input.projectId, state, now)
        }
      })
    } catch (err) {
      summaryFailures.push(err instanceof Error ? err.message : String(err))
    }
  } else if (input.trigger === 'formal_confirm' || input.trigger === 'plan_version') {
    try {
      const dbPlan = currentConfirmedPlanVersion(store, input.projectId)
      const planVersion = Math.max(input.planVersion ?? 0, dbPlan)
      markTeamDigestsStale(store, { projectId: input.projectId, ...(planVersion > 0 ? { planVersion } : {}), now })
      const approvals = store.db
        .prepare("SELECT id, title, status, decision_note FROM approvals WHERE project_id = ? AND status IN ('approved', 'rejected') ORDER BY COALESCE(resolved_at, created_at) DESC LIMIT 30")
        .all(input.projectId) as SqlRow[]
      if (approvals.length > 0) {
        const ordered = [...approvals].reverse()
        const saved = saveTeamDigest(store, {
          projectId: input.projectId,
          kind: 'chat',
          subjectMemberId: null,
          contextKey: 'project-formal',
          audienceRef: 'project',
          topic: 'formal-decisions',
          sourceRefs: ordered.map((a) => ({ kind: 'decision', id: String(a.id), version: 1 })),
          payload: {
            facts: ordered.map((a, i) => ({
              text: `正式审批「${String(a.title)}」状态=${String(a.status)}${a.decision_note ? `；备注=${String(a.decision_note).slice(0, 120)}` : ''}`.slice(0, 480),
              refs: [i]
            })),
            suggestions: [],
            openQuestions: [],
            nextActions: [],
            why: `宿主按正式确认记录同步决策索引，当前计划版本=${planVersion}`
          },
          origin: 'host',
          state: 'current',
          policyVersion: 'e7-formal-index-v1',
          planVersion: planVersion > 0 ? planVersion : null,
          authorizationVersion,
          rejectStale: true
        }, { now })
        hostDigestId = saved.record.digest.id
      }
    } catch (err) {
      summaryFailures.push(err instanceof Error ? err.message : String(err))
    }
  }

  if (input.memberId && !isChatTrigger) {
    try {
      const summary = buildMemberWorkSummaryFromFacts(store, {
        projectId: input.projectId,
        memberId: input.memberId,
        ...(input.contextKey !== undefined ? { contextKey: input.contextKey } : {}),
        authorizationVersion,
        ...(input.grantedTaskIds !== undefined ? { grantedTaskIds: input.grantedTaskIds } : {}),
        ...(input.grantedRestrictedTaskIds !== undefined ? { grantedRestrictedTaskIds: input.grantedRestrictedTaskIds } : {})
      })
      hostDigestId = hostDigestId ?? summary.record?.digest.id ?? null
      summaryRef = summary.summaryRef
      const ctx = getTeamContext(store, input.projectId, input.memberId, summary.bundle.contextKey)
      unprocessedFromChangeSeq = ctx?.lastAppliedChangeSeq ?? summary.bundle.cursor.fromChangeSeq
      unprocessedThroughChangeSeq = summary.bundle.cursor.frozenThroughChangeSeq

      if (input.trigger === 'restart' || input.trigger === 'runtime_change' || input.nativeSessionAvailable !== undefined) {
        continuityMode = input.nativeSessionAvailable === false ? 'rebuilt' : 'evidence_only'
        try {
          recordTeamContinuity(store, {
            projectId: input.projectId,
            memberId: input.memberId,
            contextKey: summary.bundle.contextKey,
            continuityMode: continuityMode as 'rebuilt' | 'evidence_only',
            reason: input.nativeSessionAvailable === false ? '旧原生会话不可用，按宿主事实与可见摘要重建' : '宿主按事实同步连续性指针',
            summaryRef,
            summaryIncluded: Boolean(summaryRef),
            lastAppliedChangeSeq: unprocessedFromChangeSeq ?? 0,
            createdAt: now
          })
        } catch (err) {
          summaryFailures.push(err instanceof Error ? err.message : String(err))
        }
      }
    } catch (err) {
      summaryFailures.push(err instanceof Error ? err.message : String(err))
    }
  }

  if ((input.trigger === 'task_end' || input.trigger === 'run_end') && input.taskId) {
    try {
      collectLearningCandidates(
        store,
        {
          projectId: input.projectId,
          taskId: input.taskId
        },
        {
          triggerSource: 'task_closure',
          authorizationVersion,
          now
        }
      )
    } catch (err) {
      summaryFailures.push(err instanceof Error ? err.message : String(err))
    }
  }

  let briefCacheKey: string | null = null
  try {
    const viewer = {
      principalId: input.memberId ?? (store.db
        .prepare("SELECT id FROM team_members WHERE project_id = ? AND kind = 'user' LIMIT 1")
        .get(input.projectId) as SqlRow | undefined)?.id as string | undefined,
      authorizationVersion,
      ...(input.grantedTaskIds !== undefined ? { grantedTaskIds: input.grantedTaskIds } : {}),
      ...(input.grantedRestrictedTaskIds !== undefined ? { grantedRestrictedTaskIds: input.grantedRestrictedTaskIds } : {})
    }
    if (viewer.principalId) {
      briefCacheKey = getTeamBrief(store, {
        projectId: input.projectId,
        viewer: { ...viewer, principalId: viewer.principalId },
        ...(input.now !== undefined ? { now: input.now } : {})
      }).cacheKey
    }
  } catch (err) {
    summaryFailures.push(err instanceof Error ? err.message : String(err))
  }

  return {
    trigger: input.trigger,
    hostDigestId,
    summaryRef,
    briefCacheKey,
    pendingInterval,
    continuityMode,
    unprocessedFromChangeSeq,
    unprocessedThroughChangeSeq,
    modelCalls: 0,
    summaryFailures
  }
}

export function triggerTeamMemory(
  store: AdeStore,
  input: TeamMemorySyncTriggerInput & { backgroundModel?: boolean; extraction?: Omit<TeamMemoryExtractionInput, 'projectId' | 'trigger'> },
  driver?: TeamMemoryModelDriver
): {
  sync: TeamMemorySyncTriggerResult
  background: Promise<TeamMemoryExtractionResult> | null
} {
  const sync = syncTeamMemoryTrigger(store, input)
  if (!input.backgroundModel || !driver || !input.extraction) {
    return { sync, background: null }
  }
  const background = runTeamMemoryExtraction(store, {
    ...input.extraction,
    projectId: input.projectId,
    trigger: input.trigger
  }, driver)
  return { sync, background }
}

function logicalKeyForIntent(intent: Pick<TeamMemoryJobIntent, 'projectId' | 'kind' | 'subjectMemberId' | 'contextKey' | 'audienceRef' | 'topic'>): string {
  return computeTeamDigestLogicalKey({
    projectId: intent.projectId,
    kind: intent.kind,
    subjectMemberId: intent.subjectMemberId,
    contextKey: intent.contextKey,
    audienceRef: intent.audienceRef,
    topic: intent.topic
  })
}

function maxRevisionForLogicalKey(store: AdeStore, logicalKey: string): number {
  const row = store.db
    .prepare('SELECT COALESCE(MAX(revision), 0) AS m FROM team_memory_digests WHERE logical_key = ?')
    .get(logicalKey) as SqlRow
  return Number(row.m ?? 0)
}

interface QuotaDecision {
  ok: boolean
  reason?: TeamMemorySkipReason
  reservedUsd: number
}

function evaluateQuota(
  store: AdeStore,
  projectId: string,
  input: TeamMemoryExtractionInput,
  state: PersistedJobState,
  now: string
): QuotaDecision {
  const settings = getTeamMemorySettings(store, projectId)
  const auth = getCostAuthorization(store, projectId)
  if (auth.status !== 'active') return { ok: false, reason: 'UNAUTHORIZED', reservedUsd: 0 }

  if (typeof input.knownRemainingCalls === 'number' && (!Number.isFinite(input.knownRemainingCalls) || input.knownRemainingCalls < 1)) {
    return { ok: false, reason: 'QUOTA_INSUFFICIENT', reservedUsd: 0 }
  }
  const intents = Object.values(state.intents)
  const settledCostUsd = intents.reduce((sum, i) => sum + (i.receiptStatus === 'settled' && typeof i.costUsd === 'number' ? i.costUsd : 0), 0)
  const openReservedUsd = intents.reduce((sum, i) => sum + (OPEN_INTENT_STATUSES.has(i.status) || UNKNOWN_INTENT_STATUSES.has(i.status) || i.receiptStatus === 'unknown' ? i.reservedUsd : 0), 0)
  const dayPrefix = now.slice(0, 10)
  const dispatchedToday = intents.filter((i) => i.modelCalls > 0 && (i.dispatchedAt ?? i.createdAt).slice(0, 10) === dayPrefix).length

  if (auth.billingMode === 'pay_as_you_go') {
    const cap = auth.perCallCap?.amountUsd ?? null
    if (input.knownRemainingUsd === null) return { ok: false, reason: 'QUOTA_UNKNOWN', reservedUsd: 0 }
    if (cap === null || !Number.isFinite(cap) || cap <= 0) return { ok: false, reason: 'QUOTA_UNKNOWN', reservedUsd: 0 }
    const remainingUsd = input.knownRemainingUsd !== undefined
      ? input.knownRemainingUsd
      : auth.extraSpendCapUsd - settledCostUsd - openReservedUsd
    if (!Number.isFinite(remainingUsd) || remainingUsd + 1e-9 < cap) {
      return { ok: false, reason: 'QUOTA_INSUFFICIENT', reservedUsd: 0 }
    }
    return { ok: true, reservedUsd: cap }
  }

  // 默认授权（V1.5 费用授权默认放开）按订阅语义但不设次数限额，也没有可观测的运行时侧额度：
  // 没有可执行的限额就不因「配额未知」跳过。CEO 明确确认的订阅不设日限额时额度不可观测，仍按配额未知跳过。
  if (auth.origin === 'default') return { ok: true, reservedUsd: 0 }
  const limit = settings.dailyModelCallLimit ?? (auth.billingMode === 'subscription' ? auth.subscription?.dailyCallLimit ?? null : null)
  if (input.knownRemainingCalls === null) return { ok: false, reason: 'QUOTA_UNKNOWN', reservedUsd: 0 }
  if (limit === null || !Number.isFinite(limit) || limit < 1) {
    return { ok: false, reason: 'QUOTA_UNKNOWN', reservedUsd: 0 }
  }
  const remainingCalls = input.knownRemainingCalls !== undefined ? input.knownRemainingCalls : limit - dispatchedToday
  if (!Number.isFinite(remainingCalls) || remainingCalls < 1) {
    return { ok: false, reason: 'QUOTA_INSUFFICIENT', reservedUsd: 0 }
  }
  return { ok: true, reservedUsd: 0 }
}

function findStreamInFlight(
  state: PersistedJobState,
  streamKey: string
): TeamMemoryJobIntent | undefined {
  return Object.values(state.intents).find((i) =>
    i.streamKey === streamKey && OPEN_INTENT_STATUSES.has(i.status)
  )
}

function findStreamUnknown(state: PersistedJobState, streamKey: string): TeamMemoryJobIntent | undefined {
  return Object.values(state.intents).find((i) =>
    i.streamKey === streamKey && (UNKNOWN_INTENT_STATUSES.has(i.status) || i.receiptStatus === 'unknown')
  )
}

function buildExtractionPrompt(
  kind: TeamDigestKind,
  purpose: TeamMemoryExtractionInput['purpose'],
  sources: Array<{ ref: TeamSourceRef; text: string }>
): string {
  const lines = [
    '你是团队记忆整理器，只整理给定来源，不得编造来源之外的事实，不得把建议写成已批准决定。',
    `输出类型=${kind}，用途=${purpose}。只返回一个 JSON 对象：`,
    '{"facts":[{"text":"…","refs":[0]}],"suggestions":[],"openQuestions":[],"nextActions":[],"why":"…"}',
    'refs 必须是下列来源下标的非空数组；suggestions 与正式决定分开。',
    '来源列表：'
  ]
  sources.forEach((s, idx) => {
    lines.push(`[${idx}] (${s.ref.kind}:${s.ref.id}:v${s.ref.version}) ${s.text}`)
  })
  return lines.join('\n')
}

function parseModelPayload(result: TeamMemoryModelResult): TeamDigestPayload {
  let candidate: unknown = result.payload
  if (!candidate && typeof result.text === 'string' && result.text.trim()) {
    const text = result.text.trim()
    const jsonStart = text.indexOf('{')
    const jsonEnd = text.lastIndexOf('}')
    const slice = jsonStart >= 0 && jsonEnd > jsonStart ? text.slice(jsonStart, jsonEnd + 1) : text
    candidate = JSON.parse(slice)
  }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new TeamMemoryError('TEAM_DIGEST_INVALID', '模型返回缺少合法 payload 对象')
  }
  const raw = candidate as Partial<TeamDigestPayload>
  return {
    facts: Array.isArray(raw.facts) ? raw.facts : [],
    suggestions: Array.isArray(raw.suggestions) ? raw.suggestions : [],
    openQuestions: Array.isArray(raw.openQuestions) ? raw.openQuestions : [],
    nextActions: Array.isArray(raw.nextActions) ? raw.nextActions : [],
    ...(typeof raw.why === 'string' ? { why: raw.why } : {}),
    ...(typeof raw.appliesWhen === 'string' ? { appliesWhen: raw.appliesWhen } : {})
  }
}

export async function runTeamMemoryExtraction(
  store: AdeStore,
  input: TeamMemoryExtractionInput,
  driver: TeamMemoryModelDriver
): Promise<TeamMemoryExtractionResult> {
  if (!store.getProject(input.projectId)) throw new TeamMemoryError('PROJECT_NOT_FOUND', `项目不存在：${input.projectId}`)
  const now = input.now ?? nowIso()
  const nowMs = input.nowMs ?? Date.parse(now)
  const settings = getTeamMemorySettings(store, input.projectId)
  const purpose = input.purpose ?? (input.stream.type === 'chat' ? 'consolidation' : 'memory_candidate')
  const contextKey = input.contextKey ?? (input.stream.type === 'member'
    ? (input.stream.contextKey ?? TEAM_DEFAULT_CONTEXT_KEY)
    : 'chat')
  const audienceRef = input.stream.type === 'member'
    ? `member:${input.stream.memberId}`
    : (input.stream.audienceRef ?? 'project')
  const subjectMemberId = input.stream.type === 'member' ? input.stream.memberId : null
  const kind: TeamDigestKind = purpose === 'memory_candidate'
    ? 'memory_candidate'
    : input.stream.type === 'chat' ? 'chat' : 'member_work'
  const topic = input.topic ?? (kind === 'member_work' ? TEAM_CONTEXT_SUMMARY_TOPIC : kind === 'chat' ? 'group-summary' : 'learned-memory')
  const authorizationVersion = input.authorizationVersion ?? 'host-default'
  const audienceMemberIds = input.stream.type === 'member'
    ? [input.stream.memberId]
    : (input.audienceMemberIds ?? [])
  const streamKey = input.stream.type === 'chat'
    ? chatStreamKey(input.projectId, audienceRef)
    : memberStreamKey(input.projectId, input.stream.memberId!, contextKey)

  const skipped = (reason: TeamMemorySkipReason): TeamMemoryExtractionResult => {
    withTransaction(store, () => {
      lockJobStateRow(store, input.projectId, now)
      const state = loadJobState(store, input.projectId)
      recordSkip(state, reason)
      saveJobState(store, input.projectId, state, now)
    })
    return { status: 'skipped', reason, intentId: null, digestId: null, modelCalled: false, modelCalls: 0, coveredSeq: null }
  }

  if (isTeamMemoryPaused(store, input.projectId, settings)) return skipped('PAUSED')
  if (purpose === 'memory_candidate' && !settings.generateLearnedMemory) return skipped('SETTINGS_DISABLED')
  if (purpose === 'consolidation' && !settings.backgroundConsolidation) return skipped('SETTINGS_DISABLED')

  const taskIdForStop = input.stream.type === 'chat' ? null : getTeamContext(store, input.projectId, input.stream.memberId!, contextKey)?.taskId ?? null
  if (hasStopUnverified(store, input.projectId, { taskId: taskIdForStop })) return skipped('STOP_UNVERIFIED')

  const cursor = loadJobState(store, input.projectId).cursors[streamKey] ?? 0
  let batch:
    | { sourceRefs: TeamSourceRef[]; frozenFrom: number; frozenThrough: number; planVersion: number | null; promptSources: Array<{ ref: TeamSourceRef; text: string }>; lastActivityMs: number }
    | null = null
  if (input.stream.type === 'chat') {
    const chatBatch = collectChatBatch(store, input.projectId, audienceRef, cursor, input.audienceMemberIds)
    batch = {
      sourceRefs: chatBatch.sourceRefs,
      frozenFrom: chatBatch.frozenFrom,
      frozenThrough: chatBatch.frozenThrough,
      planVersion: null,
      promptSources: chatBatch.promptSources,
      lastActivityMs: chatBatch.lastActivityMs
    }
  } else {
    const memberBatch = collectMemberBatch(
      store,
      input.projectId,
      input.stream.memberId!,
      input.stream.contextKey,
      cursor,
      authorizationVersion,
      input.grantedTaskIds ?? [],
      input.grantedRestrictedTaskIds ?? []
    )
    batch = {
      sourceRefs: memberBatch.sourceRefs,
      frozenFrom: memberBatch.frozenFrom,
      frozenThrough: memberBatch.frozenThrough,
      planVersion: memberBatch.planVersion,
      promptSources: memberBatch.promptSources,
      lastActivityMs: 0
    }
  }

  {
    const preState = loadJobState(store, input.projectId)
    const preInFlight = findStreamInFlight(preState, streamKey)
    if (preInFlight) {
      if (activePromises.has(preInFlight.intentId) || preInFlight.ownerInstanceId === RUNTIME_INSTANCE_ID) {
        return { status: 'in_flight', reason: 'STREAM_IN_FLIGHT', intentId: preInFlight.intentId, digestId: null, modelCalled: false, modelCalls: 0, coveredSeq: null }
      }
      withTransaction(store, () => {
        const fresh = loadJobState(store, input.projectId)
        const target = fresh.intents[preInFlight.intentId]
        if (target && OPEN_INTENT_STATUSES.has(target.status)) {
          target.status = 'unknown'
          target.receiptStatus = 'unknown'
          target.costStatus = 'unknown'
          target.costUsd = null
          target.lastError = 'RUNTIME_RESTARTED_WITHOUT_RECEIPT'
          target.updatedAt = now
          saveJobState(store, input.projectId, fresh, now)
        }
      })
      return { status: 'pending_reconciliation', reason: 'RECEIPT_UNKNOWN', intentId: preInFlight.intentId, digestId: null, modelCalled: false, modelCalls: 0, coveredSeq: null }
    }
    const preUnknown = findStreamUnknown(preState, streamKey)
    if (preUnknown) {
      return { status: 'pending_reconciliation', reason: 'RECEIPT_UNKNOWN', intentId: preUnknown.intentId, digestId: null, modelCalled: false, modelCalls: 0, coveredSeq: null }
    }
  }

  if (batch.sourceRefs.length === 0) return skipped('NO_NEW_FACTS')
  const planVersion = batch.planVersion
  const sourceRefs = batch.sourceRefs
  const computeInputHash = (governancePolicyVersion?: string) => computeTeamDigestInputHash({
    sourceRefs,
    policyVersion: DEFAULT_POLICY_VERSION,
    governancePolicyVersion,
    extractionTemplateVersion: DEFAULT_TEMPLATE_VERSION,
    planVersion
  })

  // 在途、未知回执、同输入去重（无模型调用）
  {
    const state = loadJobState(store, input.projectId)
    const inFlight = findStreamInFlight(state, streamKey)
    if (inFlight) {
      if (activePromises.has(inFlight.intentId) || inFlight.ownerInstanceId === RUNTIME_INSTANCE_ID) {
        return { status: 'in_flight', reason: 'STREAM_IN_FLIGHT', intentId: inFlight.intentId, digestId: null, modelCalled: false, modelCalls: 0, coveredSeq: null }
      }
      // 进程重启后残留的 dispatched/in_flight：回执未知，不盲目重发
      withTransaction(store, () => {
        const fresh = loadJobState(store, input.projectId)
        const target = fresh.intents[inFlight.intentId]
        if (target && OPEN_INTENT_STATUSES.has(target.status)) {
          target.status = 'unknown'
          target.receiptStatus = 'unknown'
          target.costStatus = 'unknown'
          target.costUsd = null
          target.lastError = 'RUNTIME_RESTARTED_WITHOUT_RECEIPT'
          target.updatedAt = now
          saveJobState(store, input.projectId, fresh, now)
        }
      })
      return { status: 'pending_reconciliation', reason: 'RECEIPT_UNKNOWN', intentId: inFlight.intentId, digestId: null, modelCalled: false, modelCalls: 0, coveredSeq: null }
    }
    const unknown = findStreamUnknown(state, streamKey)
    if (unknown) {
      return { status: 'pending_reconciliation', reason: 'RECEIPT_UNKNOWN', intentId: unknown.intentId, digestId: null, modelCalled: false, modelCalls: 0, coveredSeq: null }
    }

    const governancePolicyVersion = kind === 'memory_candidate'
      ? getProjectLearningPolicyVersion(store, input.projectId)
      : undefined
    if (state.lastInputHash[streamKey] === computeInputHash(governancePolicyVersion)) {
      return { status: 'duplicate', reason: 'SAME_INPUT', intentId: null, digestId: null, modelCalled: false, modelCalls: 0, coveredSeq: { from: batch.frozenFrom, through: batch.frozenThrough } }
    }
  }

  if (input.stream.type === 'chat' && input.trigger !== 'chat_threshold') {
    const idleEnough = batch.lastActivityMs > 0 && nowMs - batch.lastActivityMs >= settings.chatIdleMs
    const countEnough = batch.sourceRefs.length >= settings.chatThresholdCount
    if (!idleEnough && !countEnough) return skipped('THRESHOLD_NOT_MET')
  }

  const external = driver.external !== false
  const runtimeId = input.runtimeId ?? driver.runtimeId ?? 'codex'
  if (external && !settings.allowExternalExtraction) return skipped('EXTERNAL_EXTRACTION_DISABLED')
  const auth = getCostAuthorization(store, input.projectId)
  if (external && !isRuntimeAllowedByList(auth.allowedRuntimeIds, runtimeId)) return skipped('RUNTIME_NOT_ALLOWED')

  // 事务内锁定状态行后复读并登记意图，保证同输入至多一个在途
  let preparedIntent: TeamMemoryJobIntent | null = null
  const gateFail = withTransaction(store, (): TeamMemoryExtractionResult | null => {
    lockJobStateRow(store, input.projectId, now)
    const state = loadJobState(store, input.projectId)
    const inFlight = findStreamInFlight(state, streamKey)
    if (inFlight) {
      return { status: 'in_flight', reason: 'STREAM_IN_FLIGHT', intentId: inFlight.intentId, digestId: null, modelCalled: false, modelCalls: 0, coveredSeq: null }
    }
    const unknown = findStreamUnknown(state, streamKey)
    if (unknown) {
      return { status: 'pending_reconciliation', reason: 'RECEIPT_UNKNOWN', intentId: unknown.intentId, digestId: null, modelCalled: false, modelCalls: 0, coveredSeq: null }
    }
    const governancePolicyVersion = kind === 'memory_candidate'
      ? getProjectLearningPolicyVersion(store, input.projectId)
      : undefined
    const inputHash = computeInputHash(governancePolicyVersion)
    if (state.lastInputHash[streamKey] === inputHash) {
      return { status: 'duplicate', reason: 'SAME_INPUT', intentId: null, digestId: null, modelCalled: false, modelCalls: 0, coveredSeq: { from: batch!.frozenFrom, through: batch!.frozenThrough } }
    }
    const quota = evaluateQuota(store, input.projectId, input, state, now)
    if (!quota.ok) {
      recordSkip(state, quota.reason!)
      saveJobState(store, input.projectId, state, now)
      return { status: 'skipped', reason: quota.reason!, intentId: null, digestId: null, modelCalled: false, modelCalls: 0, coveredSeq: null }
    }

    const inspected = inspectTeamSourceRefs(store, input.projectId, batch!.sourceRefs)
    if (!inspected.ok) {
      recordSkip(state, 'NO_SOURCES')
      saveJobState(store, input.projectId, state, now)
      return { status: 'skipped', reason: 'NO_SOURCES', intentId: null, digestId: null, modelCalled: false, modelCalls: 0, coveredSeq: null }
    }
    if (audienceRef === 'project' && inspected.scopes.some((s: TeamSourceScope) => s !== 'project')) {
      recordSkip(state, 'NO_SOURCES')
      saveJobState(store, input.projectId, state, now)
      return { status: 'skipped', reason: 'NO_SOURCES', intentId: null, digestId: null, modelCalled: false, modelCalls: 0, coveredSeq: null }
    }

    const logicalKey = computeTeamDigestLogicalKey({ projectId: input.projectId, kind, subjectMemberId, contextKey, audienceRef, topic })
    const baseRevision = maxRevisionForLogicalKey(store, logicalKey)
    const logicalIntentKey = sha256Hex(JSON.stringify(['team-memory-intent', input.projectId, streamKey, inputHash]))
    const priorAttempts = Object.values(state.intents).filter((i) => i.logicalIntentKey === logicalIntentKey)
    const attempt = priorAttempts.reduce((m, i) => Math.max(m, i.attempt), 0) + 1
    const intentId = `${logicalIntentKey.slice(0, 28)}_a${attempt}`
    const intent: TeamMemoryJobIntent = {
      intentId,
      logicalIntentKey,
      idempotencyKey: logicalIntentKey,
      attempt,
      projectId: input.projectId,
      streamKey,
      kind,
      purpose,
      topic,
      contextKey,
      subjectMemberId,
      audienceRef,
      audienceMemberIds,
      sourceRefs: batch!.sourceRefs.map((r) => ({ ...r })),
      sourceTokens: inspected.tokens,
      sourceScopes: inspected.scopes,
      inputHash,
      baseRevision,
      frozenFrom: batch!.frozenFrom,
      frozenThrough: batch!.frozenThrough,
      planVersion,
      authorizationVersion: governancePolicyVersion === undefined
        ? authorizationVersion
        : bindModelLearningAuthorization(governancePolicyVersion, authorizationVersion),
      ...(governancePolicyVersion !== undefined ? { governancePolicyVersion } : {}),
      policyVersion: DEFAULT_POLICY_VERSION,
      extractionTemplateVersion: DEFAULT_TEMPLATE_VERSION,
      runtimeId,
      status: 'in_flight',
      receiptStatus: 'reserved',
      reservedUsd: quota.reservedUsd,
      costUsd: null,
      costStatus: 'unknown',
      modelCalls: 0,
      commitBlockedReason: null,
      digestId: null,
      lastError: null,
      ownerInstanceId: RUNTIME_INSTANCE_ID,
      createdAt: now,
      dispatchedAt: null,
      completedAt: null,
      updatedAt: now
    }
    state.intents[intentId] = intent
    saveJobState(store, input.projectId, state, now)
    preparedIntent = intent
    return null
  })

  if (gateFail) return gateFail
  const intent = preparedIntent!

  // 调用前持久化 dispatched 与 modelCalls=1（意图登记先于外部调用）
  withTransaction(store, () => {
    lockJobStateRow(store, input.projectId, now)
    const state = loadJobState(store, input.projectId)
    const target = state.intents[intent.intentId]
    if (target && OPEN_INTENT_STATUSES.has(target.status)) {
      target.status = 'dispatched'
      target.modelCalls = 1
      target.dispatchedAt = now
      target.updatedAt = now
      state.metrics.modelDispatched += 1
      saveJobState(store, input.projectId, state, now)
    }
  })

  const prompt = buildExtractionPrompt(kind, purpose, batch.promptSources)
  const timeoutMs = input.timeoutMs ?? settings.modelTimeoutMs
  const controller = new AbortController()
  const request: TeamMemoryModelRequest = {
    intentId: intent.intentId,
    idempotencyKey: intent.idempotencyKey,
    projectId: input.projectId,
    streamKey: intent.streamKey,
    purpose,
    inputHash: intent.inputHash,
    sourceRefs: intent.sourceRefs.map((r) => ({ ...r })),
    prompt,
    runtimeId,
    signal: controller.signal
  }

  let timer: ReturnType<typeof setTimeout> | null = null
  const execPromise = (async (): Promise<TeamMemoryExtractionResult> => {
    try {
      const callPromise = driver.extract(request)
      const result = timeoutMs > 0
        ? await Promise.race([
            callPromise,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                controller.abort()
                reject(new Error('MODEL_EXTRACTION_TIMEOUT'))
              }, timeoutMs)
              timer.unref?.()
            })
          ])
        : await callPromise
      // 附带处理迟到 promise，避免 unhandled rejection
      void callPromise.catch(() => undefined)
      return commitModelResult(store, intent.intentId, result, now)
    } catch (err) {
      return failModelIntent(store, intent.intentId, err, now)
    } finally {
      if (timer) clearTimeout(timer)
    }
  })()

  activePromises.set(intent.intentId, execPromise)
  try {
    return await execPromise
  } finally {
    activePromises.delete(intent.intentId)
  }
}

function markIntentChargedOrUnknown(
  intent: TeamMemoryJobIntent,
  costUsd: number | null | undefined,
  now: string
): void {
  if (typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd >= 0) {
    intent.costUsd = costUsd
    intent.costStatus = 'known'
    intent.reservedUsd = 0
    intent.receiptStatus = 'settled'
  } else {
    intent.costUsd = null
    intent.costStatus = 'unknown'
    intent.receiptStatus = 'unknown'
    // reservedUsd 保留原预占额度（非 0），未知费用不按 0 释放
  }
  intent.completedAt = now
  intent.updatedAt = now
}

function commitModelResult(
  store: AdeStore,
  intentId: string,
  result: TeamMemoryModelResult,
  now: string,
  options: { fromReconciliation?: boolean } = {}
): TeamMemoryExtractionResult {
  return withTransaction(store, () => {
    const projectId = nowProjectIdFromIntent(store, intentId)
    lockJobStateRow(store, projectId, now)
    const state = loadJobState(store, projectId)
    const intent = state.intents[intentId]
    if (!intent) {
      return { status: 'failed', reason: 'INTENT_NOT_FOUND', intentId, digestId: null, modelCalled: true, modelCalls: 0, coveredSeq: null }
    }

    // 已结算过回执的重复返回：不重复扣费；若已有 digest 直接返回
    if (!options.fromReconciliation && intent.receiptStatus === 'settled' && intent.costStatus === 'known') {
      return {
        status: intent.digestId ? 'duplicate' : 'failed',
        reason: 'INTENT_ALREADY_SETTLED',
        intentId,
        digestId: intent.digestId,
        modelCalled: true,
        modelCalls: 0,
        coveredSeq: null
      }
    }

    markIntentChargedOrUnknown(intent, result.costUsd, now)
    const costKnown = intent.costStatus === 'known'

    // 1) 忘记墓碑 / 已忘记逻辑键检查（阻止迟到提炼复活）
    const logicalKey = logicalKeyForIntent(intent)
    const tombstone = readTeamMemoryTombstones(store, projectId)[logicalKey]
    if (tombstone && intent.baseRevision <= tombstone.revisionAtForget) {
      intent.commitBlockedReason = 'FORGOTTEN'
      intent.status = costKnown ? 'settled' : 'unknown'
      if (!costKnown) intent.receiptStatus = 'unknown'
      state.metrics.forgottenBlockedCount += 1
      saveJobState(store, projectId, state, now)
      return { status: 'forgotten_blocked', reason: 'FORGOTTEN', intentId, digestId: null, modelCalled: !options.fromReconciliation, modelCalls: 0, coveredSeq: null }
    }
    const forgottenRow = store.db
      .prepare("SELECT revision FROM team_memory_digests WHERE logical_key = ? AND state = 'forgotten' ORDER BY revision DESC LIMIT 1")
      .get(logicalKey) as SqlRow | undefined
    if (forgottenRow && Number(forgottenRow.revision) > intent.baseRevision) {
      intent.commitBlockedReason = 'FORGOTTEN'
      intent.status = costKnown ? 'settled' : 'unknown'
      state.metrics.forgottenBlockedCount += 1
      saveJobState(store, projectId, state, now)
      return { status: 'forgotten_blocked', reason: 'FORGOTTEN', intentId, digestId: null, modelCalled: !options.fromReconciliation, modelCalls: 0, coveredSeq: null }
    }

    // 2) 计划换版检查：v2 已生效后 v1 迟到不得覆盖或推进游标
    const dbPlan = currentConfirmedPlanVersion(store, projectId)
    if (intent.planVersion !== null && dbPlan > intent.planVersion) {
      intent.commitBlockedReason = 'STALE_PLAN_VERSION'
      intent.status = costKnown ? 'settled' : 'unknown'
      state.metrics.expiredResultCount += 1
      saveJobState(store, projectId, state, now)
      return { status: 'expired', reason: 'PLAN_VERSION_CHANGED', intentId, digestId: null, modelCalled: !options.fromReconciliation, modelCalls: 0, coveredSeq: null }
    }

    // 3) 来源权限/指纹复读：撤权、收紧或版本变化后旧结果不落库
    const freshInspect = inspectTeamSourceRefs(store, projectId, intent.sourceRefs)
    const sameTokens = freshInspect.ok && freshInspect.tokens.length === intent.sourceTokens.length &&
      freshInspect.tokens.every((t, i) => t === intent.sourceTokens[i])
    const scopeOk = intent.audienceRef !== 'project' || (freshInspect.ok && freshInspect.scopes.every((s) => s === 'project'))
    if (!sameTokens || !scopeOk) {
      intent.commitBlockedReason = 'SOURCE_CHANGED_OR_REVOKED'
      intent.status = costKnown ? 'settled' : 'unknown'
      state.metrics.expiredResultCount += 1
      saveJobState(store, projectId, state, now)
      return { status: 'expired', reason: 'SOURCE_CHANGED_OR_REVOKED', intentId, digestId: null, modelCalled: !options.fromReconciliation, modelCalls: 0, coveredSeq: null }
    }

    const governancePolicyVersion = intent.governancePolicyVersion
    if (intent.kind === 'memory_candidate' && (
      governancePolicyVersion === undefined ||
      governancePolicyVersion !== getProjectLearningPolicyVersion(store, projectId) ||
      !isModelLearningAuthorizationBound(governancePolicyVersion, intent.authorizationVersion) ||
      intent.inputHash !== computeTeamDigestInputHash({
        sourceRefs: intent.sourceRefs,
        policyVersion: intent.policyVersion,
        governancePolicyVersion,
        extractionTemplateVersion: intent.extractionTemplateVersion,
        planVersion: intent.planVersion
      })
    )) {
      intent.commitBlockedReason = 'LEARNING_POLICY_CHANGED'
      intent.status = costKnown ? 'settled' : 'unknown'
      state.metrics.expiredResultCount += 1
      saveJobState(store, projectId, state, now)
      return { status: 'expired', reason: 'LEARNING_POLICY_CHANGED', intentId, digestId: null, modelCalled: !options.fromReconciliation, modelCalls: 0, coveredSeq: null }
    }

    // 4) 严格校验并写入（model 固定 proposed，不直接成为正式决定）
    let saved: ReturnType<typeof saveTeamDigest>
    let registeringCandidate = false
    try {
      const payload = parseModelPayload(result)
      saved = withTransaction(store, () => {
        const result = saveTeamDigest(store, {
          projectId,
          kind: intent.kind,
          subjectMemberId: intent.subjectMemberId,
          contextKey: intent.contextKey,
          audienceRef: intent.audienceRef,
          audienceMemberIds: intent.audienceMemberIds,
          topic: intent.topic,
          sourceRefs: intent.sourceRefs,
          payload,
          origin: 'model',
          state: 'proposed',
          policyVersion: intent.policyVersion,
          extractionTemplateVersion: intent.extractionTemplateVersion,
          planVersion: intent.planVersion,
          coveredSeq: { from: intent.frozenFrom, through: intent.frozenThrough },
          authorizationVersion: intent.authorizationVersion,
          rejectStale: true
        }, { now, governancePolicyVersion })
        if (intent.kind === 'memory_candidate' && !result.ignoredStale && result.record.digest.state !== 'forgotten') {
          registeringCandidate = true
          if (
            result.record.digest.inputHash !== intent.inputHash ||
            !governancePolicyVersion ||
            !registerModelLearningCandidateMeta(store, { projectId, record: result.record, governancePolicyVersion, now })
          ) {
            throw new Error('LEARNING_METADATA_REGISTRATION_FAILED')
          }
        }
        return result
      })
    } catch (err) {
      if (err instanceof TeamMemoryError && err.code === 'TEAM_DIGEST_FORGOTTEN') {
        intent.commitBlockedReason = 'FORGOTTEN'
        intent.status = costKnown ? 'settled' : 'unknown'
        state.metrics.forgottenBlockedCount += 1
        saveJobState(store, projectId, state, now)
        return { status: 'forgotten_blocked', reason: 'FORGOTTEN', intentId, digestId: null, modelCalled: !options.fromReconciliation, modelCalls: 0, coveredSeq: null }
      }
      // 草稿和治理元数据已一并回滚，游标不推进，费用按原回执结算。
      intent.status = costKnown ? 'failed' : 'unknown'
      intent.lastError = (err instanceof Error ? err.message : String(err)).slice(0, 300)
      state.metrics.modelFailed += 1
      saveJobState(store, projectId, state, now)
      return { status: costKnown ? 'failed' : 'pending_reconciliation', reason: registeringCandidate ? 'LEARNING_METADATA_REGISTRATION_FAILED' : 'INVALID_MODEL_PAYLOAD', intentId, digestId: null, modelCalled: !options.fromReconciliation, modelCalls: 0, coveredSeq: null }
    }

    if (saved.replayed && saved.record.digest.state === 'forgotten') {
      intent.status = costKnown ? 'settled' : 'unknown'
      intent.commitBlockedReason = 'FORGOTTEN'
      state.metrics.forgottenBlockedCount += 1
      saveJobState(store, projectId, state, now)
      return { status: 'forgotten_blocked', reason: 'FORGOTTEN', intentId, digestId: null, modelCalled: !options.fromReconciliation, modelCalls: 0, coveredSeq: null }
    }

    if (saved.ignoredStale) {
      intent.status = costKnown ? 'settled' : 'unknown'
      intent.commitBlockedReason = 'STALE_INPUT'
      state.metrics.expiredResultCount += 1
      saveJobState(store, projectId, state, now)
      return { status: 'expired', reason: saved.record ? `STALE_INPUT:${saved.staleReason ?? ''}` : 'STALE_INPUT', intentId, digestId: saved.record.digest.id, modelCalled: !options.fromReconciliation, modelCalls: 0, coveredSeq: null }
    }

    intent.digestId = saved.record.digest.id
    intent.commitBlockedReason = null
    intent.lastError = null
    intent.status = costKnown ? 'settled' : 'unknown'
    if (costKnown) intent.receiptStatus = 'settled'
    if (costKnown) state.metrics.modelCompleted += 1

    // 摘要成功只推进该范围覆盖游标；新消息（seq/frozenThrough 之后）自然留在下一批
    state.cursors[intent.streamKey] = Math.max(state.cursors[intent.streamKey] ?? 0, intent.frozenThrough)
    state.lastInputHash[intent.streamKey] = intent.inputHash
    delete state.pendingIntervals[intent.streamKey]
    saveJobState(store, projectId, state, now)
    return {
      status: 'committed',
      reason: costKnown ? 'OK' : 'COMMITTED_COST_UNKNOWN',
      intentId,
      digestId: saved.record.digest.id,
      modelCalled: !options.fromReconciliation,
      modelCalls: costKnown ? 1 : 1,
      coveredSeq: { from: intent.frozenFrom, through: intent.frozenThrough }
    }
  })
}

function nowProjectIdFromIntent(store: AdeStore, intentId: string): string {
  // 优先从 app_settings 索引查找；调用方同进程内 intent 属于哪个项目通过扫描各项目 key 不现实，故用内存映射 + DB 扫描兜底
  const known = knownIntentProjects.get(intentId)
  if (known) return known
  const rows = store.db.prepare("SELECT key FROM app_settings WHERE key LIKE 'team_memory_jobs:%'").all() as SqlRow[]
  for (const row of rows) {
    const key = String(row.key)
    const projectId = key.slice(JOB_STATE_PREFIX.length)
    const state = loadJobState(store, projectId)
    if (state.intents[intentId]) {
      knownIntentProjects.set(intentId, projectId)
      return projectId
    }
  }
  throw new TeamMemoryError('INTENT_NOT_FOUND', `未找到意图对应项目：${intentId}`)
}

const knownIntentProjects = new Map<string, string>()

function failModelIntent(
  store: AdeStore,
  intentId: string,
  err: unknown,
  now: string
): TeamMemoryExtractionResult {
  const message = err instanceof Error ? err.message : String(err)
  const explicitPreDispatch = message === 'PRE_DISPATCH_FAILURE' || (err as { code?: string } | null)?.code === 'PRE_DISPATCH'
  return withTransaction(store, () => {
    const projectId = nowProjectIdFromIntent(store, intentId)
    lockJobStateRow(store, projectId, now)
    const state = loadJobState(store, projectId)
    const intent = state.intents[intentId]
    if (!intent) {
      return { status: 'failed', reason: 'INTENT_NOT_FOUND', intentId, digestId: null, modelCalled: true, modelCalls: 0, coveredSeq: null }
    }
    if (intent.receiptStatus === 'settled') {
      return { status: 'duplicate', reason: 'INTENT_ALREADY_SETTLED', intentId, digestId: intent.digestId, modelCalled: false, modelCalls: 0, coveredSeq: null }
    }
    intent.lastError = message.slice(0, 300)
    intent.updatedAt = now
    state.metrics.modelFailed += 1
    if (explicitPreDispatch) {
      intent.status = 'failed'
      intent.receiptStatus = 'not_charged'
      intent.costStatus = 'not_charged'
      intent.costUsd = 0
      intent.reservedUsd = 0
      intent.completedAt = now
      saveJobState(store, projectId, state, now)
      return { status: 'failed', reason: 'PRE_DISPATCH_FAILURE', intentId, digestId: null, modelCalled: false, modelCalls: 0, coveredSeq: null }
    }

    // 超时/网络中断/调用后未回执：回执未知，费用未知（非 0），coveredSeq 不推进，禁止盲目重试
    intent.status = 'unknown'
    intent.receiptStatus = 'unknown'
    intent.costStatus = 'unknown'
    intent.costUsd = null
    intent.completedAt = null
    saveJobState(store, projectId, state, now)
    return {
      status: 'pending_reconciliation',
      reason: /timeout|timed out|MODEL_EXTRACTION_TIMEOUT|abort/i.test(message) ? 'TIMEOUT_UNKNOWN_RECEIPT' : 'RECEIPT_UNKNOWN',
      intentId,
      digestId: null,
      modelCalled: true,
      modelCalls: 1,
      coveredSeq: null
    }
  })
}

export function reconcileTeamMemoryIntents(
  store: AdeStore,
  input: { projectId: string; receipts: readonly TeamMemoryIntentReceipt[]; now?: string }
): { updated: number; stillUnknown: number; settledCostUsd: number; reservedForUnknownUsd: number } {
  const now = input.now ?? nowIso()
  let updated = 0
  let stillUnknown = 0

  const postCommit: Array<{ intentId: string; result: TeamMemoryModelResult }> = []
  withTransaction(store, () => {
    lockJobStateRow(store, input.projectId, now)
    const state = loadJobState(store, input.projectId)
    for (const receipt of input.receipts) {
      const intent = state.intents[receipt.intentId]
      if (!intent || intent.projectId !== input.projectId) continue
      if (intent.receiptStatus === 'settled') {
        // 幂等：重复回执不再累加费用或改写状态
        continue
      }
      if (receipt.status === 'unknown' || receipt.status === 'still_unknown' || receipt.status === 'missing') {
        intent.status = 'unknown'
        intent.receiptStatus = 'unknown'
        intent.costStatus = 'unknown'
        intent.costUsd = null
        intent.updatedAt = now
        stillUnknown += 1
        continue
      }
      if (receipt.status === 'not_charged' || receipt.status === 'released') {
        intent.status = 'failed'
        intent.receiptStatus = 'not_charged'
        intent.costStatus = 'not_charged'
        intent.costUsd = 0
        intent.reservedUsd = 0
        intent.completedAt = now
        intent.updatedAt = now
        updated += 1
        continue
      }
      // status === 'settled'：回执确认已扣费，金额必须有可核对数值；缺失金额保持 unknown
      if (typeof receipt.costUsd !== 'number' || !Number.isFinite(receipt.costUsd) || receipt.costUsd < 0) {
        intent.status = 'unknown'
        intent.receiptStatus = 'unknown'
        intent.costStatus = 'unknown'
        intent.costUsd = null
        intent.updatedAt = now
        stillUnknown += 1
        continue
      }
      intent.costUsd = receipt.costUsd
      intent.costStatus = 'known'
      intent.receiptStatus = 'settled'
      intent.reservedUsd = 0
      intent.status = intent.digestId ? 'settled' : 'failed'
      intent.completedAt = now
      intent.updatedAt = now
      updated += 1
      if (receipt.result && !intent.digestId && intent.commitBlockedReason === null) {
        postCommit.push({ intentId: intent.intentId, result: { ...receipt.result, costUsd: receipt.costUsd } })
      }
    }
    saveJobState(store, input.projectId, state, now)
  })

  for (const item of postCommit) {
    commitModelResult(store, item.intentId, item.result, now, { fromReconciliation: true })
  }

  const stats = getTeamMemoryJobStats(store, input.projectId)
  return {
    updated,
    stillUnknown,
    settledCostUsd: stats.settledCostUsd,
    reservedForUnknownUsd: stats.reservedForUnknownUsd
  }
}

export function listTeamMemoryIntents(store: AdeStore, projectId: string): TeamMemoryJobIntent[] {
  const state = loadJobState(store, projectId)
  return Object.values(state.intents).map((i) => JSON.parse(JSON.stringify(i)) as TeamMemoryJobIntent)
}

export function getTeamMemoryJobStats(store: AdeStore, projectId: string): TeamMemoryJobStats {
  const state = loadJobState(store, projectId)
  const intents = Object.values(state.intents)
  const skipByReason: Record<string, number> = { ...state.metrics.skipByReason }
  let settledCostUsd = 0
  let reservedForUnknownUsd = 0
  let unknownCostCount = 0
  let pendingReconciliationCount = 0
  let inFlightCount = 0

  for (const intent of intents) {
    if (intent.receiptStatus === 'settled' && typeof intent.costUsd === 'number') settledCostUsd += intent.costUsd
    const isUnknown = UNKNOWN_INTENT_STATUSES.has(intent.status) || intent.receiptStatus === 'unknown' || intent.costStatus === 'unknown' && intent.status === 'unknown'
    if (isUnknown) {
      unknownCostCount += 1
      reservedForUnknownUsd += intent.reservedUsd
      pendingReconciliationCount += 1
    } else if (OPEN_INTENT_STATUSES.has(intent.status)) {
      reservedForUnknownUsd += intent.reservedUsd
    }
    if (OPEN_INTENT_STATUSES.has(intent.status)) {
      inFlightCount += activePromises.has(intent.intentId) || intent.ownerInstanceId === RUNTIME_INSTANCE_ID ? 1 : 0
    }
  }

  return {
    modelDispatched: state.metrics.modelDispatched,
    modelCompleted: state.metrics.modelCompleted,
    modelFailed: state.metrics.modelFailed,
    skippedCount: state.metrics.skippedCount,
    skipByReason,
    hostProjectionCount: state.metrics.hostProjectionCount,
    settledCostUsd: Math.round(settledCostUsd * 1e9) / 1e9,
    reservedForUnknownUsd: Math.round(reservedForUnknownUsd * 1e9) / 1e9,
    unknownCostCount,
    pendingReconciliationCount,
    inFlightCount,
    expiredResultCount: state.metrics.expiredResultCount,
    forgottenBlockedCount: state.metrics.forgottenBlockedCount,
    cursors: { ...state.cursors }
  }
}
