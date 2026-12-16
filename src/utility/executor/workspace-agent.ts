import { createHash } from 'node:crypto'
import { constants, copyFileSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import type { Asset, OutputSpec, Task, TaskExecution } from '../../shared/contracts'
import { readExecutionLimits, workspaceRuntimeGapReason } from '../../shared/execution'
import {
  authorizeWorkspaceTask,
  workspaceTaskAuthorizationDenial,
  type WorkspaceTaskAuthorization
} from '../../shared/workspace-task-authorization'
import type { AdeStore } from '../db/store'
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
  loadArtifactInputs,
  WorkspaceInputReadRange
} from './artifact-input'
import {
  cleanupWorkspaceStagingDir,
  createWorkspaceStagingDir,
  executeWorkspaceTool,
  getWorkspaceToolDefinition,
  resolveWorkspaceTools,
  workspaceToolInputFromAction,
  WorkspaceBudgetExhaustedError,
  WorkspaceToolRecoverableError,
  WorkspaceToolViolationError,
  type WorkspaceDraft,
  type WorkspaceToolContext
} from './workspace-tools'
import { captureLocalVideoFrame, computeFileSha256 } from '../media/ffprobe-ffmpeg'
import { MAX_SOURCE_BYTES, stageVideo } from '../media/stage-video'
import { getToolSpec } from '../tools/tool-registry'
import { acceptedArtifactRejectionReason } from '../acceptance/accepted-artifact'
import { ArtifactInputError } from './artifact-input'
import type { BrowserWorkspaceBridge } from '../browser/browser-client'
import { isBrowserToolName } from '../browser/browser-client'

const CAPTURE_FRAME = 'agent_capture_frame'
const frameRequestSchema = z.object({
  key: z.string(),
  artifactId: z.string(),
  seconds: z.number().finite().nonnegative()
}).strict()

interface CapturedFrame {
  filePath: string
  sha256: string
  artifactId: string
  artifactVersion: number
  sourceSha256: string
  seconds: number
}
export type WorkspaceDelivery = { key: string; body: string } | { key: string; frame: CapturedFrame }

const MAX_RECOVERABLE_REJECTIONS = 2
const MAX_ACTION_STRING = 256
const MAX_HISTORY_ACTIONS = 12

const actionSchema = z.object({
  action: z.enum(['tool', 'finish']),
  toolId: z.string().max(128).nullable().optional(),
  key: z.string().max(256).nullable().optional(),
  body: z.string().nullable().optional(),
  summary: z.string().trim().min(1).max(1000).nullable().optional(),
  input: z.record(z.unknown()).nullable().optional(),
  offset: z.number().int().min(0).nullable().optional(),
  maxBytes: z.number().int().min(1).max(1024 * 1024).nullable().optional()
}).strict()

type WorkspaceAction = z.infer<typeof actionSchema>

function actionJsonSchema(maxActionsPerTurn: number): Record<string, unknown> {
  const action = {
    type: 'object',
    additionalProperties: false,
    required: ['action'],
    properties: {
      action: { type: 'string', enum: ['tool', 'finish'] },
      toolId: { type: ['string', 'null'] },
      key: { type: ['string', 'null'] },
      body: { type: ['string', 'null'] },
      summary: { type: ['string', 'null'] },
      input: {
        type: ['object', 'null'],
        additionalProperties: false,
        properties: {
          artifactId: { type: 'string' },
          key: { type: 'string' },
          body: { type: 'string' },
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

function buildToolPrompt(tools: ReturnType<typeof resolveWorkspaceTools>): string {
  const examples: Record<string, string> = {
    agent_read_input: '{"artifactId":"<输入产物 ID>","offset":0,"maxBytes":16384}',
    agent_write_delivery: '{"key":"<已声明交付键>","body":"<完整正文>"}',
    agent_read_delivery: '{"key":"<已声明交付键>","offset":0,"maxBytes":16384}',
    browser_open: '{}',
    browser_navigate: '{"leaseId":"<browser_open 返回的 leaseId>","url":"<授权 origin 内的 URL>"}',
    browser_snapshot: '{"leaseId":"<leaseId>","offset":0,"maxChars":8000}',
    browser_screenshot: '{"leaseId":"<leaseId>"}',
    browser_close: '{"leaseId":"<leaseId>"}'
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
  /** @deprecated legacy callback; new callers should use recordInputReads. */
  recordInputsSent?: (ids: ReadonlySet<string>) => void
  /** Host-issued read-only browser research bridge. Absent => browser tools are not offered. */
  browser?: BrowserWorkspaceBridge
}): Promise<{ summary: string; modelUsed: string | null; deliveries: WorkspaceDelivery[] }> {
  const {
    store, task, runId, guardrails, request, cliRunner, outputs, execution, artifactInputs,
    recordInputReads, browser
  } = input
  const workspaceGap = workspaceRuntimeGapReason(request.runtimeId)
  if (workspaceGap) throw new Error(workspaceGap)
  const limits = readExecutionLimits(execution)
  const authorizationResult = authorizeWorkspaceTask({
    projectId: task.projectId,
    taskId: task.id,
    runId,
    workspaceRoot: request.workDir,
    roleLabel: task.agentRole,
    execution,
    outputs,
    browserGrant: browser
      ? { grantId: browser.grantId, allowedOrigins: browser.allowedOrigins }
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
    authorization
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
    readInputChunk: artifactInputs.readChunk
  }
  const failures: TurnRecord[] = []
  let recoverableRejections = 0
  let toolCallsUsed = 0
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
    input.recordInputsSent?.(new Set(readRanges.keys()))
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

  const recoverable = (
    receipt: ActionReceipt,
    turn: number,
    toolId: string | null,
    key: string | null,
    metadata: Record<string, unknown> = {}
  ): void => {
    if (recoverableRejections >= MAX_RECOVERABLE_REJECTIONS) {
      const error = new Error(
        `WORKSPACE_RECOVERABLE_REJECTIONS_EXHAUSTED：本 Run 已用尽 ${MAX_RECOVERABLE_REJECTIONS} 次可恢复拒绝，最后一次错误：${String(receipt.message ?? receipt.code ?? 'unknown')}`
      )
      record(toolId, key, turn, false, error.message, {
        ...metadata, code: receipt.code, recoverableExhausted: true
      })
      throw error
    }
    recoverableRejections += 1
    if (toolId) record(toolId, key, turn, false, String(receipt.message ?? receipt.code), {
      ...metadata, code: receipt.code, recoverable: true
    })
  }

  const basePrompt = [
    request.prompt,
    '【受控工作区协议】',
    `每轮只返回一个 JSON 对象：{"actions":[...]}，本轮 1..${limits.maxActionsPerTurn} 个动作；宿主按顺序校验并执行。finish 必须是最后一个动作，且不占工具预算。`,
    '动作格式：{"action":"tool","toolId":"...","input":{...}}；完成动作：{"action":"finish","summary":"非空完成说明"}。',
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
      ? [`浏览器研究授权（宿主签发，仅限 origin：${browser.allowedOrigins.join('、')}）。browser_open 无需参数；url 必须属于这些 origin；导航回执 status 必须为 loaded 才能观察。`]
      : []),
    'agent_read_input 输入 {"artifactId":"...", "offset":0, "maxBytes":16384}；只按返回的字节范围读取，必须结合 eof/nextOffset 判断是否读完。',
    'agent_write_delivery 输入 {"key":"...", "body":"完整正文"}；写入或替换草稿；修改前可用 agent_read_delivery 分块读回当前草稿。',
    '交付键必须已在执行契约中声明；禁止 schema/output/stage/turn-*/.host 和 Windows 保留名。不得伪造哈希或尝试路径逃逸。',
    `输入索引（仅元数据，正文未进入 prompt，必须用 agent_read_input 分块读取；输入读取总预算 ${budget.maxInputReadBytes} 字节）：${JSON.stringify(artifactInputs.references)}`,
    `交付要求：${JSON.stringify(outputs)}`
  ].join('\n')

  let finalResult: { summary: string; deliveries: WorkspaceDelivery[] } | null = null
  try {
    for (let turn = 1; turn <= limits.maxToolTurns; turn++) {
      if (request.signal?.aborted) throw createAbortError('Workspace run cancelled')
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error('受控工作区运行超时')
      context.turn = turn

      const previous = failures[failures.length - 1]
      const older = failures.slice(Math.max(0, failures.length - 4), -1)
      const stateLines = [
        `当前轮次：${turn}/${limits.maxToolTurns}；剩余工具动作预算：${Math.max(0, limits.maxActionsPerRun - toolCallsUsed)}/${limits.maxActionsPerRun}；可恢复拒绝：${recoverableRejections}/${MAX_RECOVERABLE_REJECTIONS}`,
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
      const prompt = [basePrompt, stateLines.join('\n')].join('\n')

      const responseSchema = z.union([
        z.object({ actions: z.array(actionSchema).min(1).max(limits.maxActionsPerTurn) }).strict(),
        actionSchema
      ])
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
          if (recoverableRejections >= MAX_RECOVERABLE_REJECTIONS) {
            throw new Error(
              `WORKSPACE_RECOVERABLE_REJECTIONS_EXHAUSTED：本 Run 已用尽 ${MAX_RECOVERABLE_REJECTIONS} 次可恢复拒绝`
            )
          }
          recoverableRejections += 1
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
        if (recoverableRejections >= MAX_RECOVERABLE_REJECTIONS) {
          throw new Error(
            `WORKSPACE_RECOVERABLE_REJECTIONS_EXHAUSTED：本 Run 已用尽 ${MAX_RECOVERABLE_REJECTIONS} 次可恢复拒绝`
          )
        }
        recoverableRejections += 1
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

        if (action.action === 'finish') {
          if (
            action.toolId != null || action.key != null || action.body != null || action.input != null ||
            action.offset != null || action.maxBytes != null || !action.summary
          ) {
            const receipt: ActionReceipt = {
              type: 'error',
              action: 'finish',
              code: 'INVALID_FINISH_ACTION',
              message: 'finish 只允许提交非空 summary，其他字段必须留空',
              recoverable: true
            }
            turnReceipts.push(receipt)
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
            turnReceipts.push(receipt)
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
              deliveries.push({ key, body: bytes.toString('utf8') })
            }
          }
          turnFinished = { summary: action.summary }
          finalResult = { summary: action.summary, deliveries }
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
          record(toolId || null, rawKeyForAudit, turn, false, error.message, { code: error.code })
          throw error
        }
        toolCallsUsed += 1

        try {
          if (!toolId || action.summary != null) {
            throw new WorkspaceToolRecoverableError(
              'INVALID_TOOL_ACTION',
              '工具动作必须提供 toolId，且 summary 必须为空'
            )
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
          const authorizationDenial = workspaceTaskAuthorizationDenial(authorization, {
            projectId: task.projectId,
            taskId: task.id,
            runId,
            toolId
          })
          if (authorizationDenial) {
            throw new WorkspaceToolViolationError(
              'WORKSPACE_TOOL_NOT_AUTHORIZED',
              `任务级授权拒绝工具 ${toolId}：${authorizationDenial}`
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
            turnReceipts.push(receipt)
            const meta: Record<string, unknown> = { actionIndex }
            const receiptValue = payload.receipt as Record<string, unknown> | undefined
            const snapshotValue = payload.snapshot as Record<string, unknown> | undefined
            if (receiptValue) {
              for (const field of ['status', 'errorCode', 'pageRevision', 'finalUrl', 'sha256', 'screenshotId', 'leaseId']) {
                const value = receiptValue[field]
                if (typeof value === 'string' || typeof value === 'number') meta[field] = value
              }
            }
            if (snapshotValue) {
              meta.pageRevision = snapshotValue.pageRevision
              meta.totalChars = snapshotValue.totalChars
              meta.truncated = snapshotValue.truncated
            }
            record(toolId, null, turn, true, '宿主已执行浏览器只读工具', meta)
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
            const version = (drafts.get(key)?.version ?? 0) + 1
            drafts.set(key, { key, path, sha256, size, version })
            frames.set(key, { filePath: path, sha256, artifactId, artifactVersion: asset.versionNo, sourceSha256, seconds })
            turnReceipts.push({ type: 'delivery_written', toolId, key, size, sha256, version, status: 'staged' })
            record(toolId, key, turn, true, '宿主已从登记视频取帧', {
              actionIndex, artifactId, sourceSha256, seconds, sha256, size, version
            })
            continue
          }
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
            turnReceipts.push(receipt)
            record(toolId, result.chunk.artifactId, turn, true, '宿主已执行任务范围内的工具调用', {
              actionIndex,
              offset: result.chunk.offset,
              size: result.chunk.size,
              sha256: result.chunk.sha256,
              chunkSha256: result.chunk.chunkSha256
            })
            publishTrace()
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
            turnReceipts.push(receipt)
            record(toolId, result.key, turn, true, '宿主已执行任务范围内的工具调用', {
              actionIndex, size: result.size, sha256: result.sha256, version: result.version
            })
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
            turnReceipts.push(receipt)
            record(toolId, result.key, turn, true, '宿主已执行任务范围内的工具调用', {
              actionIndex, offset: result.offset, size: result.size,
              sha256: result.sha256, chunkSha256: result.chunkSha256
            })
          }
        } catch (error) {
          if (error instanceof WorkspaceToolViolationError) {
            record(toolId || null, rawKeyForAudit, turn, false, error.message, { code: error.code, actionIndex })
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
            turnReceipts.push(receipt)
            recoverable(receipt, turn, toolId || null, rawKeyForAudit, { code, actionIndex })
            continue
          }
          if (error instanceof WorkspaceBudgetExhaustedError) {
            record(toolId || null, rawKeyForAudit, turn, false, error.message, { code: error.code, actionIndex })
            throw error
          }
          if (error instanceof ArtifactInputError) {
            const violation = new WorkspaceToolViolationError(error.code, error.message)
            record(toolId || null, rawKeyForAudit, turn, false, violation.message, { code: violation.code, actionIndex })
            throw violation
          }
          record(toolId || null, rawKeyForAudit, turn, false, asErrorMessage(error), { actionIndex })
          throw error
        }
      }
      failures.push({ turn, actions: summaries, receipts: turnReceipts })
      if (turnFinished && finalResult) break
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
          recoverableRejections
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
    if (error instanceof WorkspaceBudgetExhaustedError) preserveDrafts = true
    throw error
  } finally {
    if (!preserveDrafts) cleanupWorkspaceStagingDir(stagingDir, request.workDir)
  }
}
