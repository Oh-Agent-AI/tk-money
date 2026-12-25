import { withMemberInstructions } from '../db/team-member-lifecycle'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import type { Asset, OutputKind, OutputSpec, Task, TaskExecution } from '../../shared/contracts'
import { WORK_BRIEF_INPUT_JSON_SCHEMA } from '../../shared/work-brief'
import {
  MAX_OPTIONAL_ATTACHMENT_FILES,
  MAX_OPTIONAL_ATTACHMENT_TOTAL_BYTES,
  OPTIONAL_ATTACHMENT_KINDS,
  readExecutionLimits,
  workspaceRuntimeGapReason
} from '../../shared/execution'
import { workspaceAuthorizationDecision } from '../../shared/execution-authorization'
import {
  authorizeWorkspaceTask,
  type WorkspaceTaskAuthorization
} from '../../shared/workspace-task-authorization'
import type { AdeStore } from '../db/store'
import { hostRuntimeAdapterCapabilityOptions } from '../db/runtime-adapter-observations'
import type { GuardrailEngine } from '../guardrails/guardrail-engine'
import {
  DEFAULT_TIMEOUT_MS,
  StructuredCliJsonError,
  WorkspaceToolIsolationError,
  type StructuredCliRequest,
  type runStructuredCli
} from '../runtime/cli-runner'
import { createAbortError } from '../runtime/run-controller'
import type {
  InputChunk,
  loadArtifactInputs,
  WorkspaceInputReadRange
} from './artifact-input'
import {
  cleanupWorkspaceStagingDir,
  createWorkspaceStagingDir,
  completeWorkspaceInputReadReservation,
  executeWorkspaceTool,
  getWorkspaceToolDefinition,
  releaseWorkspaceInputReadReservation,
  reserveWorkspaceInputRead,
  resolveWorkspaceTools,
  workspaceToolInputFromAction,
  WorkspaceBudgetExhaustedError,
  WorkspaceToolRecoverableError,
  WorkspaceToolViolationError,
  type WorkspaceDraft,
  type WorkspaceInputReadReservation,
  type WorkspaceToolContext
} from './workspace-tools'
import { captureLocalVideoFrame, computeFileSha256 } from '../media/ffprobe-ffmpeg'
import { MAX_SOURCE_BYTES, stageVideo } from '../media/stage-video'
import { getToolSpec } from '../tools/tool-registry'
import { acceptedArtifactRejectionReason } from '../acceptance/accepted-artifact'
import { ArtifactInputError } from './artifact-input'
import type { BrowserWorkspaceBridge } from '../browser/browser-client'
import { isBrowserToolName } from '../browser/browser-client'
import { BROWSER_INTERACTION_CAPABILITIES } from '../../shared/browser-harness'
import { readSkillChunk, SKILL_READ_DEFAULT_CHARS, SKILL_READ_MAX_CHARS, type WorkerSkillDocument } from './skill-prompt'
import type {
  WorkerCheckpointAttemptLimits,
  WorkerWorkspaceAttemptUsage,
  WorkerWorkspaceCheckpointSnapshot,
  WorkerWorkspaceCheckpointStopKind,
  WorkerWorkspaceResumeState
} from './worker-checkpoints'

const CAPTURE_FRAME = 'agent_capture_frame'
const SKILL_READ = 'skill_read'
const frameRequestSchema = z.object({
  key: z.string(),
  artifactId: z.string(),
  seconds: z.number().finite().nonnegative()
}).strict()
const skillReadInputSchema = z.object({
  skillId: z.string().trim().min(1).max(128),
  offset: z.number().int().min(0).optional(),
  maxChars: z.number().int().min(1).max(SKILL_READ_MAX_CHARS).optional()
}).strict()

interface CapturedFrame {
  filePath: string
  sha256: string
  artifactId: string
  artifactVersion: number
  sourceSha256: string
  seconds: number
}
export type WorkspaceDelivery =
  | { key: string; body: string; kind?: OutputKind }
  | { key: string; frame: CapturedFrame }

/** A single error category may consume two recoverable rejections before the run stops. */
export const MAX_RECOVERABLE_REJECTIONS_PER_CATEGORY = 2
/** Independent categories do not share one small bucket, but the whole run still has a hard cap. */
export const MAX_TOTAL_RECOVERABLE_REJECTIONS = 6
const MAX_ACTION_STRING = 256
const MAX_HISTORY_ACTIONS = 12

/**
 * Group recoverable failures by the kind of correction they require. Repeated
 * failures in one category exhaust that category; unrelated categories keep
 * their own counters. Unknown codes stay isolated instead of sharing a bucket.
 */
function recoverableCategory(code: string): string {
  if (
    code === 'INVALID_ACTION_RESPONSE' || code === 'INVALID_ACTION_ORDER' ||
    code === 'INVALID_FINISH_ACTION' || code === 'INVALID_TOOL_ACTION'
  ) return 'response_format'
  if (code === 'INVALID_TOOL_INPUT' || code === 'INVALID_FRAME_INPUT') return 'tool_input'
  if (
    code === 'UNKNOWN_OUTPUT_KEY' || code === 'INVALID_OUTPUT_KEY' ||
    code === 'EMPTY_DELIVERY_BODY' || code === 'MISSING_OUTPUTS' ||
    code === 'OUTPUT_TOO_LARGE' || code === 'DELIVERY_NOT_FOUND' ||
    code === 'BINARY_OUTPUT' || code === 'OUTPUT_KIND_MISMATCH' ||
    code.startsWith('ATTACHMENT_')
  ) return 'delivery_validation'
  if (code.startsWith('INPUT_')) return 'artifact_input'
  if (code.startsWith('BROWSER_')) return 'browser'
  return code
}

// V1.5 工作简报：finish 动作可以带一个可选的 brief 自述。zod 侧只用 z.unknown() 放行，
// 形状校验由 sanitizeWorkBriefSelfReport 做（清洗宽容，绝不让交付失败）；JSON Schema 与
// 推理模式共用 shared 的片段（同源）。
export const actionSchema = z.object({
  actionId: z.string().min(1).max(128).nullable().optional(),
  action: z.enum(['tool', 'finish']),
  toolId: z.string().max(128).nullable().optional(),
  key: z.string().max(256).nullable().optional(),
  body: z.string().nullable().optional(),
  summary: z.string().trim().min(1).max(1000).nullable().optional(),
  input: z.record(z.unknown()).nullable().optional(),
  offset: z.number().int().min(0).nullable().optional(),
  maxBytes: z.number().int().min(1).max(1024 * 1024).nullable().optional(),
  brief: z.unknown().nullable().optional()
}).strict()

type WorkspaceAction = z.infer<typeof actionSchema>

export function actionJsonSchema(maxActionsPerTurn: number): Record<string, unknown> {
  const action = {
    type: 'object',
    additionalProperties: false,
    required: ['action'],
    properties: {
      actionId: { type: ['string', 'null'] },
      action: { type: 'string', enum: ['tool', 'finish'] },
      toolId: { type: ['string', 'null'] },
      key: { type: ['string', 'null'] },
      body: { type: ['string', 'null'] },
      summary: { type: ['string', 'null'] },
      brief: WORK_BRIEF_INPUT_JSON_SCHEMA,
      input: {
        type: ['object', 'null'],
        additionalProperties: false,
        properties: {
          artifactId: { type: 'string' },
          skillId: { type: 'string' },
          key: { type: 'string' },
          body: { type: 'string' },
          kind: { type: 'string' },
          seconds: { type: 'number', minimum: 0 },
          offset: { type: 'integer' },
          maxBytes: { type: 'integer' },
          leaseId: { type: 'string' },
          url: { type: 'string' },
          maxChars: { type: 'integer' },
          expectedRevision: { type: 'string' },
          reason: { type: 'string' }
        }
      },
      offset: { type: ['integer', 'null'] },
      maxBytes: { type: ['integer', 'null'] }
    }
  }
  return {
    anyOf: [
      {
        type: 'object',
        additionalProperties: false,
        required: ['actions'],
        properties: {
          actions: {
            type: 'array',
            minItems: 1,
            maxItems: maxActionsPerTurn,
            items: action
          }
        }
      },
      action
    ]
  }
}

type WorkspaceRequest = Omit<StructuredCliRequest<unknown>, 'jsonSchema' | 'zodSchema'>

type ActionReceipt = Record<string, unknown>
interface TurnRecord {
  turn: number
  actions: Array<Record<string, unknown>>
  receipts: ActionReceipt[]
}

function asErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isAbortLike(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true || (error instanceof Error && error.name === 'AbortError')
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && /timed out|timeout|超时/i.test(error.message)
}

function isRecoverableOutputError(error: unknown): boolean {
  if (error instanceof z.ZodError || error instanceof StructuredCliJsonError) return true
  if (!(error instanceof Error)) return false
  return 'rawOutput' in error && 'issues' in error && !isTimeoutError(error) && error.name !== 'AbortError'
}

function truncateText(text: string, max = 500): string {
  return text.length > max ? `${text.slice(0, max)}…（截断）` : text
}

function actionSummary(action: WorkspaceAction, index: number): Record<string, unknown> {
  const base: Record<string, unknown> = { index, action: action.action }
  if (action.actionId != null) base.actionId = action.actionId
  if (action.toolId != null) base.toolId = action.toolId
  if (action.action === 'finish') {
    base.summary = action.summary ? truncateText(action.summary, 300) : null
    return base
  }
  if (action.key != null) base.key = truncateText(action.key, MAX_ACTION_STRING)
  if (action.input != null) {
    const input = action.input as Record<string, unknown>
    if (typeof input.artifactId === 'string') base.artifactId = truncateText(input.artifactId, MAX_ACTION_STRING)
    if (typeof input.key === 'string') base.key = truncateText(input.key, MAX_ACTION_STRING)
    if (typeof input.offset === 'number') base.offset = input.offset
    if (typeof input.maxBytes === 'number') base.maxBytes = input.maxBytes
    if (typeof input.body === 'string') {
      base.bodyBytes = Buffer.byteLength(input.body, 'utf8')
      base.bodySha256 = createHash('sha256').update(input.body, 'utf8').digest('hex')
    } else if (action.body != null) {
      base.bodyBytes = Buffer.byteLength(action.body, 'utf8')
      base.bodySha256 = createHash('sha256').update(action.body, 'utf8').digest('hex')
    }
  } else if (action.body != null) {
    base.bodyBytes = Buffer.byteLength(action.body, 'utf8')
    base.bodySha256 = createHash('sha256').update(action.body, 'utf8').digest('hex')
  }
  if (action.offset != null) base.offset = action.offset
  if (action.maxBytes != null) base.maxBytes = action.maxBytes
  return base
}

function stripLargePayload(receipt: ActionReceipt): ActionReceipt {
  const { content: _content, ...rest } = receipt
  if (typeof rest.message === 'string') rest.message = truncateText(rest.message, 300)
  return rest
}

function tagReceipt(
  receipt: ActionReceipt,
  action: WorkspaceAction,
  actionIndex: number
): ActionReceipt {
  return { ...receipt, actionId: action.actionId ?? null, actionIndex }
}

function buildToolPrompt(tools: ReturnType<typeof resolveWorkspaceTools>): string {
  const examples: Record<string, string> = {
    agent_read_input: '{"artifactId":"<输入产物 ID>","offset":0,"maxBytes":16384}',
    agent_write_delivery: '{"key":"<已声明交付键>","body":"<完整正文>"}',
    agent_read_delivery: '{"key":"<已声明交付键>","offset":0,"maxBytes":16384}',
    browser_open: '{}',
    browser_navigate: '{"leaseId":"<browser_open 返回的 leaseId>","url":"<授权 origin 内的 URL>"}',
    browser_snapshot: '{"leaseId":"<leaseId>","offset":0,"maxChars":8000}',
    browser_screenshot: '{"leaseId":"<leaseId>"}',
    browser_close: '{"leaseId":"<leaseId>"}',
    browser_list_tabs: '{}',
    browser_attach: '{"tabId":"<browser_list_tabs 返回的 tabId>"}',
    browser_release: '{"leaseId":"<leaseId>"}'
  }
  return tools.map((tool) =>
    `- ${tool.id}（${tool.risk}，单次上限 ${tool.maxBytes} 字节）：${tool.description} 输入示例：${examples[tool.id] ?? '{}'}`
  ).join('\n')
}

export async function runWorkspaceAgent(input: {
  store: AdeStore
  task: Task
  runId: string
  guardrails: GuardrailEngine
  request: WorkspaceRequest
  cliRunner: typeof runStructuredCli
  outputs: OutputSpec[]
  execution: TaskExecution
  artifactInputs: ReturnType<typeof loadArtifactInputs>
  videos?: Asset[]
  recordInputReads?: (ranges: ReadonlyMap<string, readonly WorkspaceInputReadRange[]>) => void
  /** Host-issued read-only browser research bridge. Absent => browser tools are not offered. */
  browser?: BrowserWorkspaceBridge
  /** SK-01：本次通过摘要索引呈现的适用 Skill 文档，仅用于只读 `skill_read` 续读。 */
  skillDocuments?: WorkerSkillDocument[]
  /** AA-05-W：轮次结束 / 终止节点交给 generic_agent 的检查点快照回调。 */
  onCheckpoint?: (snapshot: WorkerWorkspaceCheckpointSnapshot) => void
  /** AA-05-R：续跑 attempt 的剩余额度（<= 原授权），以及重建的草稿/已读范围。 */
  attemptLimits?: WorkerCheckpointAttemptLimits
  resumeState?: WorkerWorkspaceResumeState
  beforeUsage?: (usage: { modelCalls: number; toolActions: number; wallClockMs: number }) => void
  /** AA-05-R：每轮模型调用前检查租约仍属于本尝试（围栏）。 */
  readMemberInstructions?: () => string
  beforeTurn?: () => void
  /** AA-08-X：每个动作执行前核对协作租约仍有效（过期/被接管后不得继续写）。 */
  beforeAction?: () => void
}): Promise<{ summary: string; modelUsed: string | null; deliveries: WorkspaceDelivery[]; brief: unknown }> {
  const {
    store, task, runId, guardrails, request, cliRunner, outputs, execution, artifactInputs,
    recordInputReads, browser
  } = input
  const browserInteractionAvailable = Boolean(
    browser &&
    execution.browserResearch?.allowInteractionTest === true &&
    BROWSER_INTERACTION_CAPABILITIES.every((capability) => browser.allowedCapabilities.includes(capability))
  )
  const skillDocuments = new Map((input.skillDocuments ?? []).map((document) => [document.id, document]))
  const runtimeCapabilityOptions = hostRuntimeAdapterCapabilityOptions(store, request.runtimeId)
  const workspaceGap = workspaceRuntimeGapReason(request.runtimeId, runtimeCapabilityOptions)
  if (workspaceGap) throw new Error(workspaceGap)
  const contractLimits = readExecutionLimits(execution)
  const limits = { ...contractLimits }
  if (input.attemptLimits?.maxToolTurns != null) {
    limits.maxToolTurns = Math.min(limits.maxToolTurns, Math.max(1, Math.floor(input.attemptLimits.maxToolTurns)))
  }
  if (input.attemptLimits?.maxActionsPerRun != null) {
    limits.maxActionsPerRun = Math.min(limits.maxActionsPerRun, Math.max(1, Math.floor(input.attemptLimits.maxActionsPerRun)))
  }
  const authorizationResult = authorizeWorkspaceTask({
    projectId: task.projectId,
    taskId: task.id,
    runId,
    workspaceRoot: request.workDir,
    roleLabel: task.agentRole,
    execution,
    outputs,
    browserGrant: browser
      ? { grantId: browser.grantId, allowedOrigins: browser.allowedOrigins, allowedCapabilities: browser.allowedCapabilities }
      : null
  })
  if (!authorizationResult.ok) {
    throw new Error(`WORKSPACE_TASK_NOT_AUTHORIZED：${authorizationResult.reason}`)
  }
  const authorization: WorkspaceTaskAuthorization = authorizationResult.authorization
  const allowedTools = resolveWorkspaceTools({
    runtimeId: request.runtimeId,
    agentRole: task.agentRole,
    outputs,
    inputs: artifactInputs.inputs,
    browserAvailable: Boolean(browser),
    browserInteractionAvailable,
    authorization,
    hostObservations: runtimeCapabilityOptions.hostObservations
  })
  if (allowedTools.length === 0) {
    throw new Error('WORKSPACE_TOOL_UNAVAILABLE：当前任务契约与运行时能力没有可用的受控工作区工具')
  }
  const allowedToolIds = new Set(allowedTools.map((tool) => tool.id))
  const videoById = new Map(input.videos?.map((asset) => [asset.id, asset]))
  const captureSpec = getToolSpec(CAPTURE_FRAME)
  if (videoById.size > 0 && outputs.some(({ kind }) => kind === 'image') &&
      captureSpec?.status === 'implemented' && authorization.operations.includes('agent_capture_frame')) {
    allowedToolIds.add(CAPTURE_FRAME)
  }
  const requiredOutputs = outputs.filter(({ required }) => required).map(({ key }) => key)

  const stagingDir = createWorkspaceStagingDir(request.workDir)
  const drafts = new Map<string, WorkspaceDraft>()
  const frames = new Map<string, CapturedFrame>()
  const videoCopies = new Map<string, string>()
  let videoBytesLeft = MAX_SOURCE_BYTES
  const assertVideoCurrent = (asset: Asset): void => {
    const current = store.getAsset(asset.id)
    if (!current || current.versionNo !== asset.versionNo || current.sha256 !== asset.sha256 ||
        acceptedArtifactRejectionReason(store, task.projectId, current)) {
      throw new WorkspaceToolViolationError('WORKSPACE_VIDEO_CHANGED', `视频素材 ${asset.id} 的登记版本或验收状态已变化`)
    }
  }
  const readRanges = new Map<string, WorkspaceInputReadRange[]>()
  const budget = {
    inputReadBytes: 0,
    maxInputReadBytes: 1024 * 1024,
    deliveryReadBytes: 0,
    maxDeliveryReadBytes: 1024 * 1024
  }
  const optionalAttachmentPolicy = execution.allowOptionalAttachments === true
    ? {
        maxFiles: MAX_OPTIONAL_ATTACHMENT_FILES,
        maxTotalBytes: MAX_OPTIONAL_ATTACHMENT_TOTAL_BYTES,
        allowedKinds: [...OPTIONAL_ATTACHMENT_KINDS] as OutputKind[]
      }
    : undefined
  const context: WorkspaceToolContext = {
    turn: 0,
    outputs,
    inputs: artifactInputs.inputs,
    stagingDir,
    authorization,
    projectId: task.projectId,
    taskId: task.id,
    runId,
    drafts,
    readRanges,
    budget,
    readInputChunk: artifactInputs.readChunk,
    readInputChunkAsync: artifactInputs.readChunkAsync,
    ...(optionalAttachmentPolicy ? { optionalAttachments: optionalAttachmentPolicy } : {})
  }
  if (input.resumeState) {
    const restoredKeys = new Set<string>()
    for (const restored of input.resumeState.drafts) {
      if (restoredKeys.has(restored.key)) {
        throw new WorkspaceToolViolationError('WORKSPACE_RESUME_DRAFT_INVALID', `续跑状态包含重复的草稿 key：${restored.key}`)
      }
      restoredKeys.add(restored.key)
      const spec = outputs.find((output) => output.key === restored.key)
      if (!spec || spec.kind !== restored.kind) {
        throw new WorkspaceToolViolationError('WORKSPACE_RESUME_DRAFT_INVALID', `续跑草稿 ${restored.key} 与当前输出契约不一致，不能恢复`)
      }
      const bytes = readFileSync(restored.sourcePath)
      if (bytes.length !== restored.size || createHash('sha256').update(bytes).digest('hex') !== restored.sha256) {
        throw new WorkspaceToolViolationError('WORKSPACE_RESUME_DRAFT_MISMATCH', `续跑草稿 ${restored.key} 的旧 staged 文件缺失或哈希已变`)
      }
      const path = join(stagingDir, `draft-resumed-${randomUUID()}.tmp`)
      writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 })
      drafts.set(restored.key, {
        key: restored.key,
        path,
        sha256: restored.sha256,
        size: restored.size,
        version: restored.version,
        kind: restored.kind
      })
    }
    for (const entry of input.resumeState.readRanges) {
      readRanges.set(entry.artifactId, entry.ranges.map((range) => ({ ...range })))
    }
    budget.inputReadBytes = input.resumeState.inputReadBytes
  }
  const failures: TurnRecord[] = []
  const recoverableRejectionsByCategory: Record<string, number> = {}
  let totalRecoverableRejections = 0
  const evidenceReadSignatures = new Set<string>()
  if (input.resumeState) {
    for (const entry of input.resumeState.readRanges) {
      for (const range of entry.ranges) {
        evidenceReadSignatures.add(`${entry.artifactId}:${range.offset}:${range.size}:${range.chunkSha256}`)
      }
    }
  }
  let progressEvents = 0
  let toolCallsUsed = 0
  let turnsUsed = 0
  let modelCalls = 0
  const checkpointStartedAtMs = Date.now()
  const reserveUsage = (calls: number, actions: number): void => {
    input.beforeUsage?.({
      modelCalls: modelCalls + calls,
      toolActions: toolCallsUsed + actions,
      wallClockMs: Math.max(0, Date.now() - checkpointStartedAtMs)
    })
  }
  const progressEvidence: string[] = []
  let pendingActionsForCheckpoint: NonNullable<WorkerWorkspaceCheckpointSnapshot['pendingActions']> = []
  let modelUsed: string | null = null
  let preserveDrafts = false
  const deadline = Date.now() + (request.timeoutMs ?? DEFAULT_TIMEOUT_MS)

  const record = (
    toolId: string | null,
    key: string | null,
    turn: number,
    allowed: boolean,
    reason: string,
    metadata: Record<string, unknown> = {}
  ): void => {
    store.recordActivity({
      projectId: task.projectId,
      taskId: task.id,
      actor: task.agentRole,
      action: 'runtime.workspace_tool',
      eventType: 'workspace_tool',
      decision: allowed ? 'allowed' : 'blocked',
      reason,
      metadata: { runId, toolId, key, turn, ...metadata }
    })
  }

  const recordProtocol = (turn: number, code: string, reason: string, metadata: Record<string, unknown> = {}): void => {
    store.recordActivity({
      projectId: task.projectId,
      taskId: task.id,
      actor: task.agentRole,
      action: 'runtime.workspace_protocol',
      eventType: 'workspace_protocol',
      decision: 'blocked',
      reason,
      metadata: { runId, turn, code, ...metadata }
    })
  }

  const publishTrace = (): void => {
    recordInputReads?.(new Map([...readRanges].map(([id, ranges]) => [id, ranges.map((range) => ({ ...range }))])))
  }

  const draftSummary = (): Array<{ key: string; size: number; sha256: string; version: number }> =>
    [...drafts.values()]
      .sort((a, b) => a.key.localeCompare(b.key))
      .map(({ key, size, sha256, version }) => ({ key, size, sha256, version }))

  const readSummary = (): Array<Record<string, unknown>> =>
    [...readRanges].map(([artifactKey, ranges]) => ({
      artifactId: artifactKey,
      ranges,
      readBytes: ranges.reduce((sum, range) => sum + range.size, 0)
    }))

  const checkpointDraftOutputs = (): unknown[] =>
    [...drafts.values()]
      .sort((left, right) => left.key.localeCompare(right.key))
      .map(({ key, sha256, size, version }) => ({
        type: 'worker_workspace_draft',
        key,
        sha256,
        size,
        version,
        status: 'staged'
      }))

  const missingRequiredOutputs = (): string[] => requiredOutputs.filter((key) => !drafts.has(key))

  const checkpointNextAction = (fallback: string): string => {
    const missing = missingRequiredOutputs()
    return missing.length > 0 ? `${fallback}（缺少必需输出：${missing.join('、')}）` : fallback
  }

  const emitCheckpoint = (
    stopKind: WorkerWorkspaceCheckpointStopKind,
    status: WorkerWorkspaceCheckpointSnapshot['status'],
    extra: {
      reason?: string | null
      nextAction?: string | null
      errorCode?: string | null
      pendingActions?: NonNullable<WorkerWorkspaceCheckpointSnapshot['pendingActions']>
    } = {}
  ): void => {
    if (!input.onCheckpoint) return
    const usage: WorkerWorkspaceAttemptUsage = {
      modelCalls,
      turnsUsed,
      toolCallsUsed,
      toolActions: toolCallsUsed,
      wallClockMs: Math.max(0, Date.now() - checkpointStartedAtMs),
      costUsd: null,
      reservedCostUsd: 0
    }
    input.onCheckpoint({
      stopKind,
      status,
      turn: context.turn,
      usage,
      acceptedOutputs: checkpointDraftOutputs(),
      pendingActions: extra.pendingActions ?? [],
      progressEvidence: [...progressEvidence],
      nextAction: extra.nextAction ?? null,
      reason: extra.reason ?? null,
      errorCode: extra.errorCode ?? null
    })
  }

  const recoverableSummary = (): string => {
    const categories = Object.entries(recoverableRejectionsByCategory)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([category, count]) => `${category}:${count}`)
      .join(', ')
    return `总计 ${totalRecoverableRejections}/${MAX_TOTAL_RECOVERABLE_REJECTIONS}；按类别 ${categories || '无'}（每类上限 ${MAX_RECOVERABLE_REJECTIONS_PER_CATEGORY}）`
  }

  const recoverable = (
    receipt: ActionReceipt,
    turn: number,
    toolId: string | null,
    key: string | null,
    metadata: Record<string, unknown> = {}
  ): void => {
    const code = String(receipt.code ?? 'UNKNOWN_RECOVERABLE_ERROR')
    const category = recoverableCategory(code)
    const categoryRejections = recoverableRejectionsByCategory[category] ?? 0
    const categoryExhausted = categoryRejections >= MAX_RECOVERABLE_REJECTIONS_PER_CATEGORY
    const totalExhausted = totalRecoverableRejections >= MAX_TOTAL_RECOVERABLE_REJECTIONS
    if (categoryExhausted || totalExhausted) {
      const limit = categoryExhausted
        ? `错误类别 ${category} 已用尽每类 ${MAX_RECOVERABLE_REJECTIONS_PER_CATEGORY} 次可恢复拒绝`
        : `本 Run 已用尽总计 ${MAX_TOTAL_RECOVERABLE_REJECTIONS} 次可恢复拒绝`
      const error = new Error(
        `WORKSPACE_RECOVERABLE_REJECTIONS_EXHAUSTED：${limit}（${recoverableSummary()}），最后一次错误：${String(receipt.message ?? receipt.code ?? 'unknown')}`
      )
      record(toolId, key, turn, false, error.message, {
        ...metadata,
        code,
        category,
        recoverableExhausted: true,
        exhaustedBy: categoryExhausted ? 'category' : 'run_total',
        categoryRejections,
        totalRecoverableRejections
      })
      throw error
    }
    recoverableRejectionsByCategory[category] = categoryRejections + 1
    totalRecoverableRejections += 1
    if (toolId) record(toolId, key, turn, false, String(receipt.message ?? receipt.code), {
      ...metadata,
      code,
      category,
      recoverable: true,
      categoryRejections: categoryRejections + 1,
      totalRecoverableRejections
    })
  }

  const noteProgress = (kind: 'new_evidence' | 'delivery_check', detail: Record<string, unknown>): void => {
    for (const category of Object.keys(recoverableRejectionsByCategory)) {
      delete recoverableRejectionsByCategory[category]
    }
    progressEvents += 1
    const evidence = kind === 'new_evidence'
      ? `input_read:${String(detail.artifactId)}:${String(detail.offset)}:${String(detail.size)}:${String(detail.chunkSha256)}`
      : `delivery_write:${String(detail.key)}:${String(detail.sha256)}`
    if (!progressEvidence.includes(evidence)) progressEvidence.push(evidence)
    store.recordActivity({
      projectId: task.projectId,
      taskId: task.id,
      actor: task.agentRole,
      action: 'runtime.workspace_progress',
      eventType: 'workspace_progress',
      decision: 'allowed',
      reason: kind === 'new_evidence' ? '取得新的有效输入证据' : '交付检查通过',
      metadata: { runId, turn: context.turn, kind, ...detail }
    })
  }

  const noteEvidenceProgress = (
    artifactId: string,
    offset: number,
    size: number,
    chunkSha256: string
  ): void => {
    const signature = `${artifactId}:${offset}:${size}:${chunkSha256}`
    if (evidenceReadSignatures.has(signature)) return
    evidenceReadSignatures.add(signature)
    noteProgress('new_evidence', { artifactId, offset, size, chunkSha256 })
  }

  const noteDeliveryProgress = (key: string, sha256: string, previousSha256: string | undefined): void => {
    if (previousSha256 === sha256) return
    noteProgress('delivery_check', { key, sha256 })
  }

  /**
   * Run one contiguous run of independent agent_read_input actions concurrently.
   * Action/scalar budgets are reserved in action order before any read starts.
   * Only pure input reads enter this function; everything else stays ordered.
   */
  const runParallelInputReadBatch = async (
    turn: number,
    turnReceipts: ActionReceipt[],
    actions: WorkspaceAction[],
    startIndex: number,
    endIndex: number
  ): Promise<void> => {
    const batchSize = endIndex - startIndex + 1
    reserveUsage(0, batchSize)
    toolCallsUsed += batchSize
    const inputBudgetBeforeBatch = budget.inputReadBytes
    const prepared: Array<{
      action: WorkspaceAction
      actionIndex: number
      rawKeyForAudit: string | null
      reservation?: WorkspaceInputReadReservation
      preflightError?: unknown
    }> = []
    for (let actionIndex = startIndex; actionIndex <= endIndex; actionIndex++) {
      const action = actions[actionIndex]
      const toolId = 'agent_read_input'
      const rawKeyForAudit = action.key ?? (
        action.input && typeof action.input.artifactId === 'string' ? action.input.artifactId : null
      )
      try {
        const definition = getWorkspaceToolDefinition(toolId)
        if (!definition) {
          throw new WorkspaceToolViolationError(
            'WORKSPACE_TOOL_NOT_REGISTERED',
            `未注册的宿主工具：${toolId}`
          )
        }
        if (!allowedToolIds.has(toolId)) {
          throw new WorkspaceToolViolationError(
            'WORKSPACE_TOOL_NOT_AUTHORIZED',
            `当前任务授权未包含工具 ${toolId}（角色 ${task.agentRole} 仅作审计标签）`
          )
        }
        const authorizationDecision = workspaceAuthorizationDecision(authorization, {
          projectId: task.projectId,
          taskId: task.id,
          runId,
          toolId
        })
        if (!authorizationDecision.allowed) {
          throw new WorkspaceToolViolationError(
            'WORKSPACE_TOOL_NOT_AUTHORIZED',
            `任务级授权拒绝工具 ${toolId}：${authorizationDecision.reason}`
          )
        }
        const decision = guardrails.check({
          projectId: task.projectId,
          taskId: task.id,
          accountTrackId: task.accountTrackId,
          skuId: task.skuId,
          agentRole: task.agentRole,
          toolName: toolId,
          estimatedCostUsd: 0
        }, authorization)
        if (!decision.allowed) {
          throw new WorkspaceToolViolationError(
            'WORKSPACE_TOOL_GUARDRAIL_BLOCKED',
            decision.reason
          )
        }
        const rawInput = workspaceToolInputFromAction(toolId, action)
        if (action.input == null && action.key == null) {
          throw new WorkspaceToolRecoverableError('INVALID_TOOL_INPUT', `${toolId} 缺少输入`)
        }
        // Reserve byte budget atomically, in action order, before launching any read.
        const reservation = reserveWorkspaceInputRead(rawInput, context)
        prepared.push({ action, actionIndex, rawKeyForAudit, reservation })
      } catch (error) {
        if (error instanceof WorkspaceToolViolationError) {
          record(toolId, rawKeyForAudit, turn, false, error.message, {
            code: error.code, actionIndex, actionId: action.actionId ?? null
          })
          throw error
        }
        if (error instanceof WorkspaceToolRecoverableError) {
          prepared.push({ action, actionIndex, rawKeyForAudit, preflightError: error })
          continue
        }
        throw error
      }
    }
    if (request.signal?.aborted) {
      for (const entry of prepared) {
        if (entry.reservation) releaseWorkspaceInputReadReservation(context, entry.reservation)
      }
      throw createAbortError('Workspace run cancelled')
    }
    type PreparedRead = (typeof prepared)[number]
    type PreparedReadResult =
      | { entry: PreparedRead; chunk: InputChunk }
      | { entry: PreparedRead; error: unknown }
    const results: PreparedReadResult[] = await Promise.all(prepared.map(async (entry): Promise<PreparedReadResult> => {
      if (!entry.reservation) return { entry, error: entry.preflightError }
      try {
        const chunk = await artifactInputs.readChunkAsync(
          entry.reservation.artifactId,
          entry.reservation.offset,
          entry.reservation.maxBytes
        )
        return { entry, chunk }
      } catch (error) {
        return { entry, error }
      }
    }))
    if (request.signal?.aborted) {
      for (const { entry } of results) {
        if (entry.reservation) releaseWorkspaceInputReadReservation(context, entry.reservation)
      }
      throw createAbortError('Workspace run cancelled')
    }
    let readBytesSettled = inputBudgetBeforeBatch
    for (const result of results) {
      const { action, actionIndex, rawKeyForAudit, reservation } = result.entry
      const toolId = 'agent_read_input'
      if ('chunk' in result) {
        const chunk = result.chunk
        completeWorkspaceInputReadReservation(context, reservation!, chunk)
        readBytesSettled += chunk.size
        const receipt: ActionReceipt = {
          type: 'input_chunk',
          toolId,
          artifactId: chunk.artifactId,
          offset: chunk.offset,
          size: chunk.size,
          nextOffset: chunk.nextOffset,
          totalBytes: chunk.totalBytes,
          eof: chunk.eof,
          sha256: chunk.sha256,
          chunkSha256: chunk.chunkSha256,
          remainingReadBytes: Math.max(0, budget.maxInputReadBytes - readBytesSettled),
          content: chunk.content
        }
        turnReceipts.push(tagReceipt(receipt, action, actionIndex))
        record(toolId, chunk.artifactId, turn, true, '宿主已并行执行独立输入读取', {
          actionIndex,
          actionId: action.actionId ?? null,
          offset: chunk.offset,
          size: chunk.size,
          sha256: chunk.sha256,
          chunkSha256: chunk.chunkSha256,
          parallelReadBatch: true,
          batchSize
        })
        publishTrace()
        noteEvidenceProgress(chunk.artifactId, chunk.offset, chunk.size, chunk.chunkSha256)
        continue
      }
      if (reservation) releaseWorkspaceInputReadReservation(context, reservation)
      const error = result.error
      if (error instanceof WorkspaceToolRecoverableError ||
          (error instanceof ArtifactInputError && error.recoverable)) {
        const code = error instanceof WorkspaceToolRecoverableError ? error.code : error.code
        const receipt: ActionReceipt = {
          type: 'error',
          toolId,
          key: rawKeyForAudit,
          code,
          message: error.message,
          recoverable: true
        }
        turnReceipts.push(tagReceipt(receipt, action, actionIndex))
        recoverable(receipt, turn, toolId, rawKeyForAudit, {
          code, actionIndex, actionId: action.actionId ?? null, parallelReadBatch: true
        })
        continue
      }
      if (error instanceof ArtifactInputError) {
        const violation = new WorkspaceToolViolationError(error.code, error.message)
        record(toolId, rawKeyForAudit, turn, false, violation.message, {
          code: violation.code, actionIndex, actionId: action.actionId ?? null
        })
        throw violation
      }
      record(toolId, rawKeyForAudit, turn, false, asErrorMessage(error), {
        actionIndex, actionId: action.actionId ?? null
      })
      throw error
    }
  }

  const basePrompt = [
    request.prompt,
    '【受控工作区协议】',
    `每轮只返回一个 JSON 对象：{"actions":[...]}，本轮 1..${limits.maxActionsPerTurn} 个动作；宿主按顺序校验并按依赖执行，只有互不依赖的输入读取会并行，其余动作保序。finish 必须是最后一个动作，且不占工具预算。`,
    '动作格式：{"action":"tool","toolId":"...","input":{...}}；完成动作：{"action":"finish","summary":"非空完成说明","brief":{"done":"...","remaining":"...","issues":[{"type":"blocked|missing_input|tool_failure|quality|scope_change|other","text":"..."}],"needsDecision":"...","nextStep":"..."}}。brief 是可选的自述：结束时如实写做成了什么、还剩什么、遇到的问题、需要谁决定、建议下一步，没有的项留空；只写和这次交付有关的事，不填不影响交付。',
    '旧版单动作格式仍然兼容，但推荐批量 actions。',
    '可用工具（仅以下宿主工具会执行，任何原生 CLI 工具都未授权）：',
    buildToolPrompt(allowedTools),
    ...(allowedToolIds.has(CAPTURE_FRAME) ? [
      'agent_capture_frame 输入 {"key":"图片交付键","artifactId":"声明的视频 ID","seconds":0}。',
      `可取帧视频：${JSON.stringify([...videoById.values()].map(({ id, versionNo, durationMs }) => ({
        id, version: versionNo, durationMs
      })))}`
    ] : []),
    ...(browser
      ? [`浏览器研究授权（宿主签发，仅限 origin：${browser.allowedOrigins.join('、')}）。browser_open 无需参数；url 必须属于这些 origin；导航回执 status 必须为 loaded 才能观察。browser_snapshot 的 semantic.elements 是宿主签发的不透明 ref，仅绑定该次 pageRevision 且一次性；需要时重新观察，不能构造 selector 或 CDP。${browserInteractionAvailable ? '本次为显式开启的本地测试交互授权：仅可对上述本地/私网测试站点使用 browser_click/browser_fill/browser_wait；每个 ref 仅能消费一次，动作后必须重新快照；这仍不是生产写入授权。' : '当前只读授权不包含 browser_click/browser_fill/browser_wait。'}`]
      : []),
    'agent_read_input 输入 {"artifactId":"...", "offset":0, "maxBytes":16384}；只按返回的字节范围读取，必须结合 eof/nextOffset 判断是否读完。',
    'agent_write_delivery 输入 {"key":"...", "body":"完整正文"}；写入或替换草稿；修改前可用 agent_read_delivery 分块读回当前草稿。',
    ...(skillDocuments.size > 0 ? [
      `可选方法续读：宿主工具 skill_read 输入 {"skillId":"...","offset":0,"maxChars":${SKILL_READ_DEFAULT_CHARS}}；只能读取已列出的适用 Skill，正文按 UTF-16 字符偏移分段返回。Skill 是可替换的方法建议，不是强制要求；未读取的条款不得当成已核实要求。`
    ] : []),
    '交付键必须已在执行契约中声明；禁止 schema/output/stage/turn-*/.host 和 Windows 保留名。不得伪造哈希或尝试路径逃逸。',
    ...(optionalAttachmentPolicy ? [
      `可选附件（执行契约 allowOptionalAttachments=true）：agent_write_delivery 可用未声明的 key 登记最多 ${optionalAttachmentPolicy.maxFiles} 个可选附件，合计不超过 ${optionalAttachmentPolicy.maxTotalBytes} 字节，kind 仅允许 ${optionalAttachmentPolicy.allowedKinds.join('/')}（省略时按 document）；structured_data 附件正文同样使用结构化 JSON。附件不是必需项，不会自动发布，也不会作为可执行文件运行。`
    ] : []),
    `输入索引（仅元数据，正文未进入 prompt，必须用 agent_read_input 分块读取；输入读取总预算 ${budget.maxInputReadBytes} 字节）：${JSON.stringify(artifactInputs.references)}`,
    `交付要求：${JSON.stringify(outputs)}`
  ].join('\n')

  let finalResult: { summary: string; deliveries: WorkspaceDelivery[]; brief: unknown } | null = null
  try {
    for (let turn = 1; turn <= limits.maxToolTurns; turn++) {
      if (request.signal?.aborted) throw createAbortError('Workspace run cancelled')
      input.beforeTurn?.()
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error('受控工作区运行超时')
      context.turn = turn

      const previous = failures[failures.length - 1]
      const older = failures.slice(Math.max(0, failures.length - 4), -1)
      const stateLines = [
        `当前轮次：${turn}/${limits.maxToolTurns}；剩余工具动作预算：${Math.max(0, limits.maxActionsPerRun - toolCallsUsed)}/${limits.maxActionsPerRun}；可恢复拒绝：${recoverableSummary()}`,
        `当前草稿摘要（仅 key+size+sha256+version；正文需用 agent_read_delivery 分块读回）：${JSON.stringify(draftSummary())}`,
        `输入已读范围摘要（read，不含正文）：${JSON.stringify(readSummary())}`
      ]
      if (previous) {
        stateLines.push(`上一轮动作：${JSON.stringify(previous.actions.slice(0, MAX_HISTORY_ACTIONS))}`)
        stateLines.push(`上一轮宿主工具回执与错误（含上一轮读取分块）：${JSON.stringify(previous.receipts)}`)
      } else {
        stateLines.push('上一轮动作：无（首轮）')
      }
      if (older.length > 0) {
        stateLines.push(`更早轮次回执摘要（不含读取正文）：${JSON.stringify(older.map((entry) => ({
          turn: entry.turn,
          actions: entry.actions.slice(0, MAX_HISTORY_ACTIONS),
          receipts: entry.receipts.map(stripLargePayload)
        })))}`)
      }
      const prompt = withMemberInstructions(
        [basePrompt, stateLines.join('\n')].join('\n'), input.readMemberInstructions?.() ?? ''
      )

      const responseSchema = z.union([
        z.object({ actions: z.array(actionSchema).min(1).max(limits.maxActionsPerTurn) }).strict(),
        actionSchema
      ])
      reserveUsage(1, 0)
      modelCalls += 1
      turnsUsed += 1
      let response: Awaited<ReturnType<typeof runStructuredCli>>
      try {
        response = await cliRunner({
          ...request,
          hostToolsOnly: true,
          workDir: join(request.workDir, `turn-${turn}`),
          timeoutMs: remaining,
          prompt,
          jsonSchema: actionJsonSchema(limits.maxActionsPerTurn),
          zodSchema: responseSchema
        })
      } catch (error) {
        if (isAbortLike(error, request.signal)) {
          throw request.signal?.aborted ? createAbortError('Workspace run cancelled') : error
        }
        if (isTimeoutError(error)) throw error
        if (isRecoverableOutputError(error)) {
          const receipt: ActionReceipt = {
            type: 'error',
            code: 'INVALID_ACTION_RESPONSE',
            message: truncateText(asErrorMessage(error), 1000),
            recoverable: true
          }
          const recordForPrompt: TurnRecord = { turn, actions: [], receipts: [receipt] }
          failures.push(recordForPrompt)
          recordProtocol(turn, 'INVALID_ACTION_RESPONSE', receipt.message as string)
          recoverable(receipt, turn, null, null)
          emitCheckpoint('turn_completed', 'active', {
            reason: `第 ${turn} 轮动作响应可恢复失败，已计入可恢复拒绝`,
            nextAction: checkpointNextAction('修正动作响应后继续')
          })
          continue
        }
        if (error instanceof WorkspaceToolIsolationError) {
          recordProtocol(turn, error.code, error.message, { toolNames: error.toolNames })
        }
        throw error
      }
      modelUsed = response.modelUsed ?? modelUsed
      if (request.signal?.aborted) throw createAbortError('Workspace run cancelled')

      const parsedResponse = responseSchema.safeParse(response.data)
      if (!parsedResponse.success) {
        const receipt: ActionReceipt = {
          type: 'error',
          code: 'INVALID_ACTION_RESPONSE',
          message: '动作响应不符合协议',
          issues: parsedResponse.error.issues,
          recoverable: true
        }
        failures.push({ turn, actions: [], receipts: [receipt] })
        recordProtocol(turn, 'INVALID_ACTION_RESPONSE', receipt.message as string)
        recoverable(receipt, turn, null, null)
        continue
      }
      const actions: WorkspaceAction[] = 'actions' in parsedResponse.data
        ? parsedResponse.data.actions
        : [parsedResponse.data]
      const summaries = actions.map(actionSummary)
      const turnReceipts: ActionReceipt[] = []
      const finishIndexes = actions
        .map((action, index) => (action.action === 'finish' ? index : -1))
        .filter((index) => index >= 0)
      if (finishIndexes.length > 1 || (finishIndexes.length === 1 && finishIndexes[0] !== actions.length - 1)) {
        const receipt: ActionReceipt = {
          type: 'error',
          code: 'INVALID_ACTION_ORDER',
          message: 'finish 必须是本轮最后一个动作，且一轮最多一个 finish',
          recoverable: true
        }
        turnReceipts.push(receipt)
        failures.push({ turn, actions: summaries, receipts: turnReceipts })
        recordProtocol(turn, 'INVALID_ACTION_ORDER', receipt.message as string)
        recoverable(receipt, turn, null, null)
        continue
      }

      let turnFinished: { summary: string } | null = null
      for (let actionIndex = 0; actionIndex < actions.length; actionIndex++) {
        const action = actions[actionIndex]
        if (request.signal?.aborted) throw createAbortError('Workspace run cancelled')
        input.beforeAction?.()

        const isReadAction = action.action === 'tool' &&
          action.toolId?.trim() === 'agent_read_input' && action.summary == null
        if (isReadAction && typeof artifactInputs.readChunkAsync === 'function') {
          let readEnd = actionIndex
          while (readEnd + 1 < actions.length) {
            const next = actions[readEnd + 1]
            if (!(next.action === 'tool' && next.toolId?.trim() === 'agent_read_input' && next.summary == null)) break
            readEnd += 1
          }
          const readCount = readEnd - actionIndex + 1
          if (readCount > 1 && toolCallsUsed + readCount <= limits.maxActionsPerRun) {
            await runParallelInputReadBatch(turn, turnReceipts, actions, actionIndex, readEnd)
            actionIndex = readEnd
            continue
          }
        }

        if (action.action === 'finish') {
          // brief 是唯一额外放行的字段（V1.5 工作简报自述）；其余字段仍然必须留空
          if (
            action.toolId != null || action.key != null || action.body != null || action.input != null ||
            action.offset != null || action.maxBytes != null || !action.summary
          ) {
            const receipt: ActionReceipt = {
              type: 'error',
              action: 'finish',
              code: 'INVALID_FINISH_ACTION',
              message: 'finish 只允许提交非空 summary（以及可选的 brief 自述），其他字段必须留空',
              recoverable: true
            }
            turnReceipts.push(tagReceipt(receipt, action, actionIndex))
            recordProtocol(turn, 'INVALID_FINISH_ACTION', receipt.message as string)
            recoverable(receipt, turn, null, null)
            continue
          }
          const missing = requiredOutputs.filter((key) => !drafts.has(key))
          if (missing.length > 0) {
            const receipt: ActionReceipt = {
              type: 'error',
              action: 'finish',
              code: 'MISSING_OUTPUTS',
              message: `缺少必需输出：${missing.join('、')}`,
              missingOutputs: missing,
              recoverable: true
            }
            turnReceipts.push(tagReceipt(receipt, action, actionIndex))
            recordProtocol(turn, 'MISSING_OUTPUTS', receipt.message as string, { missingOutputs: missing })
            recoverable(receipt, turn, null, null, { missingOutputs: missing })
            continue
          }
          const deliveries: WorkspaceDelivery[] = []
          for (const [key, draft] of drafts) {
            const bytes = readFileSync(draft.path)
            const hash = createHash('sha256').update(bytes).digest('hex')
            if (bytes.length !== draft.size || hash !== draft.sha256) {
              const error = new WorkspaceToolViolationError(
                'WORKSPACE_DRAFT_INTEGRITY',
                `草稿 ${key} 与宿主记录的写入哈希不一致`
              )
              record('finish', key, turn, false, error.message, { code: error.code })
              throw error
            }
            const frame = frames.get(key)
            if (frame) {
              assertVideoCurrent(videoById.get(frame.artifactId)!)
              deliveries.push({ key, frame })
            } else {
              deliveries.push({
                key,
                body: bytes.toString('utf8'),
                ...(draft.kind ? { kind: draft.kind } : {})
              })
            }
          }
          turnFinished = { summary: action.summary }
          finalResult = { summary: action.summary, deliveries, brief: action.brief ?? null }
          break
        }

        const toolId = action.toolId?.trim() || ''
        const rawKeyForAudit = action.key ?? (
          action.input && typeof action.input.key === 'string' ? action.input.key :
            action.input && typeof action.input.artifactId === 'string' ? action.input.artifactId : null
        )
        if (toolCallsUsed >= limits.maxActionsPerRun) {
          const error = new WorkspaceBudgetExhaustedError(
            `WORKSPACE_BUDGET_EXHAUSTED：达到 ${limits.maxActionsPerRun} 个工具动作预算，交付未完成`,
            { turn, toolCallsUsed, drafts: draftSummary(), requiredOutputs: requiredOutputs.filter((key) => !drafts.has(key)) }
          )
          pendingActionsForCheckpoint = [{
            id: action.actionId ?? `turn-${turn}-action-${actionIndex}`,
            kind: 'action',
            reason: error.message
          }]
          record(toolId || null, rawKeyForAudit, turn, false, error.message, {
            code: error.code, actionIndex, actionId: action.actionId ?? null
          })
          throw error
        }
        reserveUsage(0, 1)
        toolCallsUsed += 1

        try {
          if (!toolId || action.summary != null) {
            throw new WorkspaceToolRecoverableError(
              'INVALID_TOOL_ACTION',
              '工具动作必须提供 toolId，且 summary 必须为空'
            )
          }
          if (toolId === SKILL_READ) {
            const parsed = skillReadInputSchema.safeParse(action.input ?? {})
            if (!parsed.success) {
              const issue = parsed.error.issues[0]
              throw new WorkspaceToolRecoverableError(
                'INVALID_SKILL_READ_INPUT',
                `skill_read 输入格式错误：${issue ? `${issue.path.join('.') || 'input'}: ${issue.message}` : parsed.error.message}`
              )
            }
            const document = skillDocuments.get(parsed.data.skillId)
            if (!document) {
              throw new WorkspaceToolRecoverableError(
                'SKILL_NOT_FOUND',
                `skill_read 只能读取本次已列出且适用于任务的 Skill：${parsed.data.skillId}`
              )
            }
            const chunk = readSkillChunk(
              { id: document.id, content: document.content },
              parsed.data.offset ?? 0,
              parsed.data.maxChars ?? SKILL_READ_DEFAULT_CHARS
            )
            turnReceipts.push(tagReceipt({ type: 'skill_chunk', toolId, ...chunk }, action, actionIndex))
            record(toolId, document.id, turn, true, '宿主已执行 skill_read 可选方法续读', {
              actionIndex, actionId: action.actionId ?? null, offset: chunk.offset,
              sentChars: chunk.sentChars, nextOffset: chunk.nextOffset, eof: chunk.eof,
              contentHash: chunk.contentHash, sentHash: chunk.sentHash
            })
            const skillEvidence = `skill_read:${document.id}:${chunk.offset}:${chunk.eof ? 'eof' : chunk.nextOffset}:${chunk.sentHash}`
            if (!progressEvidence.includes(skillEvidence)) progressEvidence.push(skillEvidence)
            continue
          }
          const definition = getWorkspaceToolDefinition(toolId)
          if (!definition && toolId !== CAPTURE_FRAME) {
            throw new WorkspaceToolViolationError(
              'WORKSPACE_TOOL_NOT_REGISTERED',
              `未注册的宿主工具：${toolId}`
            )
          }
          if (!allowedToolIds.has(toolId)) {
            throw new WorkspaceToolViolationError(
              'WORKSPACE_TOOL_NOT_AUTHORIZED',
              `当前任务授权未包含工具 ${toolId}（角色 ${task.agentRole} 仅作审计标签）`
            )
          }
          const authorizationDecision = workspaceAuthorizationDecision(authorization, {
            projectId: task.projectId,
            taskId: task.id,
            runId,
            toolId
          })
          if (!authorizationDecision.allowed) {
            throw new WorkspaceToolViolationError(
              'WORKSPACE_TOOL_NOT_AUTHORIZED',
              `任务级授权拒绝工具 ${toolId}：${authorizationDecision.reason}`
            )
          }
          const decision = guardrails.check({
            projectId: task.projectId,
            taskId: task.id,
            accountTrackId: task.accountTrackId,
            skuId: task.skuId,
            agentRole: task.agentRole,
            toolName: toolId,
            estimatedCostUsd: 0
          }, authorization)
          if (!decision.allowed) {
            throw new WorkspaceToolViolationError(
              'WORKSPACE_TOOL_GUARDRAIL_BLOCKED',
              decision.reason
            )
          }
          if (definition && isBrowserToolName(toolId)) {
            const browserBridge = browser
            if (!browserBridge) {
              throw new WorkspaceToolViolationError(
                'BROWSER_GRANT_REQUIRED',
                '当前 Run 没有宿主签发的浏览器研究 Grant'
              )
            }
            const browserInput = action.input !== undefined && action.input !== null ? action.input : {}
            const parsedBrowserInput = definition.inputSchema.safeParse(browserInput)
            if (!parsedBrowserInput.success) {
              const issue = parsedBrowserInput.error.issues[0]
              throw new WorkspaceToolRecoverableError(
                'INVALID_TOOL_INPUT',
                `${toolId} 输入格式错误：${issue ? `${issue.path.join('.') || 'input'}: ${issue.message}` : parsedBrowserInput.error.message}`
              )
            }
            const envelope = await browserBridge.call(toolId, parsedBrowserInput.data as Record<string, unknown>)
            if (!envelope.ok) {
              if (
                envelope.code === 'BROWSER_GRANT_REVOKED' ||
                envelope.code === 'BROWSER_LEASE_RELEASED' ||
                envelope.code === 'BROWSER_HARNESS_UNAVAILABLE'
              ) {
                throw new WorkspaceToolViolationError(envelope.code, envelope.message)
              }
              throw new WorkspaceToolRecoverableError(
                envelope.code,
                envelope.remediation ? `${envelope.message}；建议：${envelope.remediation}` : envelope.message
              )
            }
            const payload = (envelope.result && typeof envelope.result === 'object'
              ? envelope.result as Record<string, unknown>
              : {})
            const receipt: ActionReceipt = { type: 'browser_receipt', toolId, ...payload }
            turnReceipts.push(tagReceipt(receipt, action, actionIndex))
            const meta: Record<string, unknown> = { actionIndex, actionId: action.actionId ?? null }
            const receiptValue = payload.receipt as Record<string, unknown> | undefined
            const snapshotValue = payload.snapshot as Record<string, unknown> | undefined
            if (receiptValue) {
              for (const field of [
                'status', 'errorCode', 'pageRevision', 'finalUrl', 'sha256', 'screenshotId', 'leaseId',
                'operationId', 'kind', 'beforeRevision', 'afterRevision', 'targetRef'
              ]) {
                const value = receiptValue[field]
                if (typeof value === 'string' || typeof value === 'number') meta[field] = value
              }
            }
            if (snapshotValue) {
              meta.pageRevision = snapshotValue.pageRevision
              meta.totalChars = snapshotValue.totalChars
              meta.truncated = snapshotValue.truncated
              const semantic = snapshotValue.semantic as Record<string, unknown> | undefined
              if (semantic) {
                meta.semanticAvailable = true
                meta.semanticTruncated = semantic.truncated
                meta.semanticElementCount = Array.isArray(semantic.elements) ? semantic.elements.length : 0
                meta.iframesOmitted = semantic.iframesOmitted
              }
            }
            record(toolId, null, turn, true, browserInteractionAvailable ? '宿主已执行浏览器工具（本地测试交互模式）' : '宿主已执行浏览器只读工具', meta)
            continue
          }
          const rawInput = workspaceToolInputFromAction(toolId, action)
          if (action.input == null && action.key == null) {
            throw new WorkspaceToolRecoverableError('INVALID_TOOL_INPUT', `${toolId} 缺少输入`)
          }
          if (toolId === CAPTURE_FRAME) {
            let frameInput: unknown = rawInput
            if (action.input == null && action.body && Buffer.byteLength(action.body) <= 1024) {
              try {
                frameInput = { ...JSON.parse(action.body), key: action.key }
              } catch {
                frameInput = null
              }
            }
            const parsed = frameRequestSchema.safeParse(frameInput)
            if (!parsed.success || !outputs.some(({ key, kind }) => key === parsed.data.key && kind === 'image')) {
              throw new WorkspaceToolRecoverableError('INVALID_FRAME_INPUT', '取帧需要已声明的图片交付键、视频 ID 和有效时间点')
            }
            const { key, artifactId, seconds } = parsed.data
            const asset = videoById.get(artifactId)
            if (!asset || !request.signal) {
              throw new WorkspaceToolViolationError('WORKSPACE_FRAME_SOURCE_DENIED', '只允许从本任务声明的视频素材取帧')
            }
            assertVideoCurrent(asset)
            const captureSignal = AbortSignal.any([request.signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))])
            let source = videoCopies.get(asset.id)
            const sourceSha256 = asset.sha256.trim().toLowerCase()
            if (!source) {
              source = join(stagingDir, `source-${randomUUID()}`)
              videoBytesLeft -= await stageVideo(asset.filePath, source, videoBytesLeft, captureSignal)
              if (await computeFileSha256(source) !== sourceSha256) {
                throw new WorkspaceToolViolationError('WORKSPACE_VIDEO_CHANGED', `视频素材 ${asset.id} 的哈希不符`)
              }
              videoCopies.set(asset.id, source)
            }
            const path = join(stagingDir, `frame-${randomUUID()}.png`)
            await captureLocalVideoFrame(source, seconds, path, captureSignal)
            const sha256 = await computeFileSha256(path)
            const size = statSync(path).size
            const previousDraft = drafts.get(key)
            const version = (previousDraft?.version ?? 0) + 1
            drafts.set(key, { key, path, sha256, size, version })
            frames.set(key, { filePath: path, sha256, artifactId, artifactVersion: asset.versionNo, sourceSha256, seconds })
            turnReceipts.push(tagReceipt(
              { type: 'delivery_written', toolId, key, size, sha256, version, status: 'staged' },
              action,
              actionIndex
            ))
            record(toolId, key, turn, true, '宿主已从登记视频取帧', {
              actionIndex, actionId: action.actionId ?? null, artifactId, sourceSha256, seconds, sha256, size, version
            })
            noteDeliveryProgress(key, sha256, previousDraft?.sha256)
            continue
          }
          const previousDeliverySha = toolId === 'agent_write_delivery' &&
            rawInput && typeof rawInput === 'object' && typeof (rawInput as { key?: unknown }).key === 'string'
            ? drafts.get((rawInput as { key: string }).key)?.sha256
            : undefined
          const result = executeWorkspaceTool(definition!, rawInput, context)
          if (result.type === 'input_chunk') {
            const receipt: ActionReceipt = {
              type: 'input_chunk',
              toolId,
              artifactId: result.chunk.artifactId,
              offset: result.chunk.offset,
              size: result.chunk.size,
              nextOffset: result.chunk.nextOffset,
              totalBytes: result.chunk.totalBytes,
              eof: result.chunk.eof,
              sha256: result.chunk.sha256,
              chunkSha256: result.chunk.chunkSha256,
              remainingReadBytes: result.remainingReadBytes,
              content: result.chunk.content
            }
            turnReceipts.push(tagReceipt(receipt, action, actionIndex))
            record(toolId, result.chunk.artifactId, turn, true, '宿主已执行任务范围内的工具调用', {
              actionIndex,
              actionId: action.actionId ?? null,
              offset: result.chunk.offset,
              size: result.chunk.size,
              sha256: result.chunk.sha256,
              chunkSha256: result.chunk.chunkSha256
            })
            publishTrace()
            noteEvidenceProgress(
              result.chunk.artifactId,
              result.chunk.offset,
              result.chunk.size,
              result.chunk.chunkSha256
            )
          } else if (result.type === 'delivery_written') {
            const receipt: ActionReceipt = {
              type: 'delivery_written',
              toolId,
              key: result.key,
              size: result.size,
              sha256: result.sha256,
              version: result.version,
              status: 'staged'
            }
            turnReceipts.push(tagReceipt(receipt, action, actionIndex))
            record(toolId, result.key, turn, true, '宿主已执行任务范围内的工具调用', {
              actionIndex, actionId: action.actionId ?? null,
              size: result.size, sha256: result.sha256, version: result.version
            })
            noteDeliveryProgress(result.key, result.sha256, previousDeliverySha)
          } else {
            const receipt: ActionReceipt = {
              type: 'delivery_chunk',
              toolId,
              key: result.key,
              offset: result.offset,
              size: result.size,
              nextOffset: result.nextOffset,
              totalBytes: result.totalBytes,
              eof: result.eof,
              sha256: result.sha256,
              chunkSha256: result.chunkSha256,
              remainingReadBytes: result.remainingReadBytes,
              content: result.content
            }
            turnReceipts.push(tagReceipt(receipt, action, actionIndex))
            record(toolId, result.key, turn, true, '宿主已执行任务范围内的工具调用', {
              actionIndex, actionId: action.actionId ?? null, offset: result.offset, size: result.size,
              sha256: result.sha256, chunkSha256: result.chunkSha256
            })
          }
        } catch (error) {
          if (error instanceof WorkspaceToolViolationError) {
            record(toolId || null, rawKeyForAudit, turn, false, error.message, {
              code: error.code, actionIndex, actionId: action.actionId ?? null
            })
            throw error
          }
          if (error instanceof WorkspaceToolRecoverableError ||
              (error instanceof ArtifactInputError && error.recoverable)) {
            const code = error instanceof WorkspaceToolRecoverableError ? error.code : error.code
            const receipt: ActionReceipt = {
              type: 'error',
              toolId: toolId || null,
              key: rawKeyForAudit,
              code,
              message: error.message,
              recoverable: true
            }
            turnReceipts.push(tagReceipt(receipt, action, actionIndex))
            recoverable(receipt, turn, toolId || null, rawKeyForAudit, {
              code, actionIndex, actionId: action.actionId ?? null
            })
            continue
          }
          if (error instanceof WorkspaceBudgetExhaustedError) {
            record(toolId || null, rawKeyForAudit, turn, false, error.message, {
              code: error.code, actionIndex, actionId: action.actionId ?? null
            })
            throw error
          }
          if (error instanceof ArtifactInputError) {
            const violation = new WorkspaceToolViolationError(error.code, error.message)
            record(toolId || null, rawKeyForAudit, turn, false, violation.message, {
              code: violation.code, actionIndex, actionId: action.actionId ?? null
            })
            throw violation
          }
          record(toolId || null, rawKeyForAudit, turn, false, asErrorMessage(error), {
            actionIndex, actionId: action.actionId ?? null
          })
          throw error
        }
      }
      failures.push({ turn, actions: summaries, receipts: turnReceipts })
      if (turnFinished && finalResult) {
        emitCheckpoint('deliveries_ready', 'active', {
          reason: `受控工作区第 ${turn} 轮交付已就绪，等待宿主登记产物`,
          nextAction: '登记交付产物并进入验收'
        })
        break
      }
      emitCheckpoint('turn_completed', 'active', {
        reason: `受控工作区第 ${turn} 轮完成，尚未交付`,
        nextAction: checkpointNextAction('继续下一轮受控工作区回合')
      })
    }

    if (!finalResult) {
      preserveDrafts = true
      throw new WorkspaceBudgetExhaustedError(
        `WORKSPACE_BUDGET_EXHAUSTED：受控工作区达到 ${limits.maxToolTurns} 轮上限，交付未完成`,
        {
          toolCallsUsed,
          maxToolTurns: limits.maxToolTurns,
          maxActionsPerRun: limits.maxActionsPerRun,
          missingOutputs: requiredOutputs.filter((key) => !drafts.has(key)),
          drafts: draftSummary(),
          recoverableRejections: totalRecoverableRejections,
          recoverableRejectionsByCategory: { ...recoverableRejectionsByCategory },
          progressEvents
        }
      )
    }
    for (const delivery of finalResult.deliveries) {
      if (!('frame' in delivery)) continue
      const filePath = join(request.workDir, `${delivery.key}.png`)
      copyFileSync(delivery.frame.filePath, filePath, constants.COPYFILE_EXCL)
      delivery.frame = { ...delivery.frame, filePath }
    }
    return { ...finalResult, modelUsed }
  } catch (error) {
    const aborted = isAbortLike(error, request.signal)
    if (error instanceof WorkspaceBudgetExhaustedError) preserveDrafts = true
    if (input.onCheckpoint && !aborted) preserveDrafts = true
    const message = asErrorMessage(error)
    if (aborted) {
      emitCheckpoint('cancelled', 'cancelled', {
        reason: `受控工作区运行被取消：${message}`,
        nextAction: null,
        errorCode: 'CANCELLED'
      })
    } else if (error instanceof WorkspaceBudgetExhaustedError) {
      emitCheckpoint('budget_exhausted', 'waiting', {
        reason: message,
        nextAction: checkpointNextAction('补充授权后从检查点继续'),
        errorCode: error.code,
        pendingActions: pendingActionsForCheckpoint
      })
    } else if (message.includes('WORKSPACE_RECOVERABLE_REJECTIONS_EXHAUSTED')) {
      emitCheckpoint('recoverable_failure', 'waiting', {
        reason: message,
        nextAction: checkpointNextAction('根据最后一次可恢复错误修正后继续'),
        errorCode: 'WORKSPACE_RECOVERABLE_REJECTIONS_EXHAUSTED'
      })
    } else if (isTimeoutError(error)) {
      emitCheckpoint('timeout', 'waiting', {
        reason: message,
        nextAction: checkpointNextAction('等待超时后经闸门确认再续跑'),
        errorCode: 'WORKSPACE_TIMEOUT'
      })
    } else {
      emitCheckpoint('failed', 'waiting', {
        reason: message,
        nextAction: checkpointNextAction('查看错误并经闸门确认后继续'),
        errorCode: error instanceof WorkspaceToolViolationError ? error.code : null
      })
    }
    throw error
  } finally {
    if (!preserveDrafts) cleanupWorkspaceStagingDir(stagingDir, request.workDir)
  }
}
