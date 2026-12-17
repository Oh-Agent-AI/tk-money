import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import { AGENT_ROLES, type AgentRole, type OutputKind, type OutputSpec, type RuntimeProviderId, type ToolSpec } from '../../shared/contracts'
import {
  BROWSER_ALL_TOOL_NAMES,
  BROWSER_INTERACTION_TOOL_NAMES,
  type BrowserToolName
} from '../../shared/browser-harness'
import {
  outputKeyRejectionReason,
  workspaceRuntimeCapability
} from '../../shared/execution'
import type { RuntimeAdapterObservation } from '../../shared/runtime-adapter-capability'
import { workspaceAuthorizationDecision } from '../../shared/execution-authorization'
import {
  workspaceOperationsForContract,
  type WorkspaceTaskAuthorization,
  type WorkspaceTaskOperation
} from '../../shared/workspace-task-authorization'
import type {
  InputArtifactDescriptor,
  InputChunk,
  WorkspaceInputReadRange
} from './artifact-input'
import {
  DEFAULT_INPUT_CHUNK_BYTES,
  INPUT_ERROR_CODES,
  MAX_INPUT_CHUNK_BYTES
} from './artifact-input'
import { getToolSpec } from '../tools/tool-registry'

export const WORKSPACE_MAX_DRAFT_BYTES = 1024 * 1024
export const WORKSPACE_MAX_DELIVERY_READ_BYTES = 1024 * 1024

export class WorkspaceToolRecoverableError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(`[${code}] ${message}`)
    this.name = 'WorkspaceToolRecoverableError'
    this.code = code
    this.details = details
  }
}

export class WorkspaceToolViolationError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(`[${code}] ${message}`)
    this.name = 'WorkspaceToolViolationError'
    this.code = code
    this.details = details
  }
}

export class WorkspaceBudgetExhaustedError extends Error {
  readonly code = 'WORKSPACE_BUDGET_EXHAUSTED'
  readonly details: Record<string, unknown>
  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'WorkspaceBudgetExhaustedError'
    this.details = details
  }
}

export interface WorkspaceDraft {
  key: string
  path: string
  sha256: string
  size: number
  version: number
  kind?: OutputKind
  optionalAttachment?: boolean
}

export interface WorkspaceToolBudget {
  inputReadBytes: number
  maxInputReadBytes: number
  deliveryReadBytes: number
  maxDeliveryReadBytes: number
}

export interface WorkspaceToolContext {
  turn: number
  outputs: readonly OutputSpec[]
  inputs: readonly InputArtifactDescriptor[]
  stagingDir: string
  /** Host-built task authorization; production runs always provide it. */
  authorization?: WorkspaceTaskAuthorization
  projectId?: string
  taskId?: string
  runId?: string
  drafts: Map<string, WorkspaceDraft>
  readRanges: Map<string, WorkspaceInputReadRange[]>
  budget: WorkspaceToolBudget
  readInputChunk: (artifactId: string, offset?: number, maxBytes?: number) => InputChunk
  /** Async reader for independent read-only batches; absent means only sync reads are available. */
  readInputChunkAsync?: (artifactId: string, offset?: number, maxBytes?: number) => Promise<InputChunk>
  optionalAttachments?: WorkspaceOptionalAttachmentPolicy
}

export interface WorkspaceOptionalAttachmentPolicy {
  maxFiles: number
  maxTotalBytes: number
  allowedKinds: readonly OutputKind[]
}

export type WorkspaceToolResult =
  | { type: 'input_chunk'; chunk: InputChunk; remainingReadBytes: number }
  | {
      type: 'delivery_written'
      key: string
      size: number
      sha256: string
      version: number
    }
  | {
      type: 'delivery_chunk'
      key: string
      offset: number
      size: number
      nextOffset: number
      totalBytes: number
      eof: boolean
      content: string
      sha256: string
      chunkSha256: string
      remainingReadBytes: number
    }

export interface WorkspaceToolDefinition {
  id: string
  description: string
  risk: 'read' | 'write'
  /** Default display hint only (HC-06); admission uses the task authorization. */
  allowedRoles: readonly AgentRole[]
  inputSchema: z.ZodTypeAny
  maxBytes: number
  execute: (input: any, ctx: WorkspaceToolContext) => WorkspaceToolResult
  /** Local tool spec for workspace-only tools not present in the global registry. */
  toolSpec?: ToolSpec
}

const READ_INPUT_SCHEMA = z.object({
  artifactId: z.string().min(1).max(256),
  offset: z.number().int().min(0).optional(),
  maxBytes: z.number().int().min(1).max(1024 * 1024).optional()
}).strict()

const WRITE_DELIVERY_SCHEMA = z.object({
  key: z.string().min(1).max(256),
  body: z.string(),
  kind: z.string().min(1).max(64).optional()
}).strict()

const READ_DELIVERY_SCHEMA = z.object({
  key: z.string().min(1).max(256),
  offset: z.number().int().min(0).optional(),
  maxBytes: z.number().int().min(1).max(1024 * 1024).optional()
}).strict()

const AGENT_READ_DELIVERY_SPEC: ToolSpec = {
  name: 'agent_read_delivery',
  description: 'Read a staged delivery draft in bounded chunks using its declared output key.',
  riskLevel: 'read',
  allowedRoles: [...AGENT_ROLES],
  estimatedCostUsd: 0,
  source: 'builtin',
  status: 'implemented'
}

function pathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && rel !== '..' && !isAbsolute(rel))
}

function safeRoot(root: string): string {
  const real = realpathSync(root)
  if (!real) throw new WorkspaceToolViolationError('WORKSPACE_PATH_ESCAPE', '工作区暂存目录无法解析')
  return real
}

function assertDraftKeySyntax(key: string): void {
  if (key.includes('\0') || key.includes('/') || key.includes('\\') || key.includes('..')) {
    throw new WorkspaceToolViolationError('WORKSPACE_OUTPUT_KEY_ESCAPE', `交付键「${key}」包含路径逃逸字符`)
  }
  const lower = key.toLowerCase()
  if (
    lower === 'schema' || lower === 'output' || lower === 'stage' || lower === '.host' ||
    lower.startsWith('turn-') || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(key.toUpperCase())
  ) {
    throw new WorkspaceToolViolationError('WORKSPACE_OUTPUT_KEY_RESERVED', `交付键「${key}」是宿主保留名`)
  }
  const reserved = outputKeyRejectionReason(key)
  if (reserved && !/不合法/.test(reserved)) {
    throw new WorkspaceToolViolationError('WORKSPACE_OUTPUT_KEY_RESERVED', reserved)
  }
}

function assertSafeArtifactId(artifactId: string): void {
  if (artifactId.includes('\0') || artifactId.includes('/') || artifactId.includes('\\') || artifactId.includes('..')) {
    throw new WorkspaceToolViolationError('WORKSPACE_INPUT_ID_ESCAPE', '输入产物 ID 包含路径逃逸字符')
  }
}

function decodeUtf8Range(bytes: Buffer, eof: boolean, label: string): { bytes: Buffer; content: string } {
  let candidate = bytes
  let decoded: string | null = null
  for (let trim = 0; trim <= Math.min(3, candidate.length); trim++) {
    try {
      decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        candidate.subarray(0, candidate.length - trim)
      )
      candidate = candidate.subarray(0, candidate.length - trim)
      break
    } catch {
      if (eof) break
    }
  }
  if (decoded === null) {
    throw new WorkspaceToolViolationError('WORKSPACE_DRAFT_NOT_UTF8', `${label} 不是可读的 UTF-8 文本`)
  }
  if (decoded.includes(String.fromCharCode(0))) {
    throw new WorkspaceToolViolationError('WORKSPACE_DRAFT_NUL_BYTE', `${label} 包含 NUL 字符`)
  }
  return { bytes: candidate, content: decoded }
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function createWorkspaceStagingDir(runWorkDir: string): string {
  const stagingDir = join(runWorkDir, 'staged')
  mkdirSync(stagingDir, { recursive: true, mode: 0o700 })
  const realRunRoot = realpathSync(runWorkDir)
  const realStaging = realpathSync(stagingDir)
  if (!pathInside(realRunRoot, realStaging)) {
    throw new WorkspaceToolViolationError('WORKSPACE_STAGING_ESCAPE', '暂存目录不在本次 Run 目录内')
  }
  return realStaging
}

export function cleanupWorkspaceStagingDir(stagingDir: string, runWorkDir: string): void {
  try {
    const realRunRoot = realpathSync(runWorkDir)
    const realStaging = existsSync(stagingDir) ? realpathSync(stagingDir) : resolve(stagingDir)
    if (!pathInside(realRunRoot, realStaging) || realStaging === realRunRoot) return
    rmSync(realStaging, { recursive: true, force: true })
  } catch {
    // Cleanup is best-effort and must never delete a registered artifact outside this staging dir.
  }
}

function writeDraftExclusive(
  ctx: WorkspaceToolContext,
  key: string,
  body: string,
  kind?: OutputKind,
  optionalAttachment = false
): { draft: WorkspaceDraft; previousPath: string | null } {
  const realRoot = safeRoot(ctx.stagingDir)
  const tempName = `draft-${randomBytes(16).toString('hex')}.tmp`
  const tempPath = join(realRoot, tempName)
  if (!pathInside(realRoot, tempPath)) {
    throw new WorkspaceToolViolationError('WORKSPACE_DRAFT_PATH_ESCAPE', '临时草稿路径不在暂存目录内')
  }
  const bytes = Buffer.from(body, 'utf8')
  const digest = sha256(bytes)
  let fd: number | undefined
  try {
    fd = openSync(
      tempPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600
    )
    let written = 0
    while (written < bytes.length) {
      written += writeSync(fd, bytes, written, bytes.length - written)
    }
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined

    const stat = lstatSync(tempPath)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== bytes.length) {
      throw new WorkspaceToolViolationError('WORKSPACE_DRAFT_UNSAFE_FILE', '草稿不是本次写入的普通文件')
    }
    const realTemp = realpathSync(tempPath)
    if (!pathInside(realRoot, realTemp)) {
      throw new WorkspaceToolViolationError('WORKSPACE_DRAFT_PATH_ESCAPE', '草稿真实路径不在暂存目录内')
    }
    const readBack = readFileSync(realTemp)
    if (readBack.length !== bytes.length || sha256(readBack) !== digest) {
      throw new WorkspaceToolViolationError('WORKSPACE_DRAFT_HASH_MISMATCH', '草稿写入后的哈希核验失败')
    }
    const previous = ctx.drafts.get(key)
    const version = (previous?.version ?? 0) + 1
    const draft: WorkspaceDraft = {
      key,
      path: realTemp,
      sha256: digest,
      size: bytes.length,
      version,
      ...(kind ? { kind } : {}),
      ...(optionalAttachment ? { optionalAttachment: true } : {})
    }
    ctx.drafts.set(key, draft)
    return { draft, previousPath: previous?.path ?? null }
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // ignore cleanup error
      }
    }
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath)
    } catch {
      // ignore cleanup error
    }
    throw error
  }
}

function readDraftChunk(
  ctx: WorkspaceToolContext,
  key: string,
  offset: number,
  maxBytes: number
): Extract<WorkspaceToolResult, { type: 'delivery_chunk' }> {
  assertDraftKeySyntax(key)
  if (ctx.outputs.some((output) => output.key === key && output.kind === 'image')) {
    throw new WorkspaceToolRecoverableError('BINARY_OUTPUT', '图片草稿不可作为文本读取', { key })
  }
  const draft = ctx.drafts.get(key)
  if (!draft) {
    throw new WorkspaceToolRecoverableError('DELIVERY_NOT_FOUND', `交付键「${key}」尚未写入草稿`)
  }
  const remainingBudget = ctx.budget.maxDeliveryReadBytes - ctx.budget.deliveryReadBytes
  if (remainingBudget <= 0) {
    throw new WorkspaceToolRecoverableError(
      INPUT_ERROR_CODES.readBudgetExceeded,
      '本次 Run 的草稿读回字节预算已耗尽'
    )
  }
  const allowed = Math.min(maxBytes, MAX_INPUT_CHUNK_BYTES, remainingBudget)
  const realRoot = safeRoot(ctx.stagingDir)
  let fd: number | undefined
  try {
    fd = openSync(draft.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw new WorkspaceToolViolationError('WORKSPACE_DRAFT_UNSAFE_FILE', '草稿不是普通文件')
    const realDraft = realpathSync(draft.path)
    if (!pathInside(realRoot, realDraft)) {
      throw new WorkspaceToolViolationError('WORKSPACE_DRAFT_PATH_ESCAPE', '草稿真实路径不在暂存目录内')
    }
    if (stat.size !== draft.size || offset > stat.size) {
      throw new WorkspaceToolViolationError('WORKSPACE_DRAFT_INTEGRITY', '草稿与宿主记录的大小不一致')
    }
    const full = Buffer.alloc(stat.size)
    let fullRead = 0
    while (fullRead < stat.size) {
      const n = readSync(fd, full, fullRead, stat.size - fullRead, fullRead)
      if (!n) break
      fullRead += n
    }
    if (fullRead !== stat.size || sha256(full) !== draft.sha256) {
      throw new WorkspaceToolViolationError('WORKSPACE_DRAFT_HASH_MISMATCH', '草稿与宿主记录的写入哈希不一致')
    }
    const requested = Math.min(allowed, stat.size - offset)
    const buffer = Buffer.alloc(requested)
    let read = 0
    while (read < requested) {
      const n = readSync(fd, buffer, read, requested - read, offset + read)
      if (!n) break
      read += n
    }
    if (read !== requested) {
      throw new WorkspaceToolViolationError('WORKSPACE_DRAFT_INTEGRITY', '草稿读取期间发生变化')
    }
    const end = offset + read
    const decoded = decodeUtf8Range(buffer, end >= stat.size, `草稿 ${key}`)
    const actualSize = decoded.bytes.length
    if (actualSize === 0 && requested > 0 && end < stat.size) {
      throw new WorkspaceToolRecoverableError(
        INPUT_ERROR_CODES.readInvalid,
        'maxBytes 太小，无法包含一个完整 UTF-8 字符，请增大 maxBytes'
      )
    }
    ctx.budget.deliveryReadBytes += actualSize
    return {
      type: 'delivery_chunk',
      key,
      offset,
      size: actualSize,
      nextOffset: offset + actualSize,
      totalBytes: stat.size,
      eof: offset + actualSize >= stat.size,
      content: decoded.content,
      sha256: draft.sha256,
      chunkSha256: sha256(decoded.bytes),
      remainingReadBytes: ctx.budget.maxDeliveryReadBytes - ctx.budget.deliveryReadBytes
    }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

const AGENT_READ_INPUT: WorkspaceToolDefinition = {
  id: 'agent_read_input',
  description: 'Read an accepted input artifact in a bounded byte range (offset/maxBytes), returning total size, full-file SHA-256, chunk SHA-256 and the text slice.',
  risk: 'read',
  allowedRoles: [...AGENT_ROLES],
  inputSchema: READ_INPUT_SCHEMA,
  maxBytes: MAX_INPUT_CHUNK_BYTES,
  execute: (rawInput, ctx) => {
    const input = READ_INPUT_SCHEMA.parse(rawInput)
    assertSafeArtifactId(input.artifactId)
    if (!ctx.inputs.some((item) => item.id === input.artifactId)) {
      throw new WorkspaceToolRecoverableError(
        INPUT_ERROR_CODES.notAccepted,
        `输入产物 ${input.artifactId} 未在本任务已验收输入清单中`,
        { artifactId: input.artifactId }
      )
    }
    const remainingBudget = ctx.budget.maxInputReadBytes - ctx.budget.inputReadBytes
    if (remainingBudget <= 0) {
      throw new WorkspaceToolRecoverableError(
        INPUT_ERROR_CODES.readBudgetExceeded,
        '本次 Run 的输入读取字节预算已耗尽，请缩小读取范围或基于已读内容完成交付',
        { remainingReadBytes: 0 }
      )
    }
    const maxBytes = Math.min(
      input.maxBytes ?? DEFAULT_INPUT_CHUNK_BYTES,
      MAX_INPUT_CHUNK_BYTES,
      remainingBudget
    )
    const chunk = ctx.readInputChunk(input.artifactId, input.offset ?? 0, maxBytes)
    ctx.budget.inputReadBytes += chunk.size
    const ranges = ctx.readRanges.get(input.artifactId) ?? []
    ranges.push({
      offset: chunk.offset,
      size: chunk.size,
      sha256: chunk.sha256,
      chunkSha256: chunk.chunkSha256
    })
    ctx.readRanges.set(input.artifactId, ranges)
    return {
      type: 'input_chunk',
      chunk,
      remainingReadBytes: ctx.budget.maxInputReadBytes - ctx.budget.inputReadBytes
    }
  }
}

const AGENT_WRITE_DELIVERY: WorkspaceToolDefinition = {
  id: 'agent_write_delivery',
  description: 'Stage or replace the complete text body for a declared output key. With allowOptionalAttachments, a bounded optional text/table attachment may use an undeclared key and an allowed kind. Replaces the previous draft for that key only.',
  risk: 'write',
  allowedRoles: [...AGENT_ROLES],
  inputSchema: WRITE_DELIVERY_SCHEMA,
  maxBytes: WORKSPACE_MAX_DRAFT_BYTES,
  execute: (rawInput, ctx) => {
    const input = WRITE_DELIVERY_SCHEMA.parse(rawInput)
    assertDraftKeySyntax(input.key)
    const formatError = outputKeyRejectionReason(input.key)
    if (formatError) {
      throw new WorkspaceToolRecoverableError('INVALID_OUTPUT_KEY', formatError, { key: input.key })
    }
    const body = input.body.trim()
    const bodyBytes = Buffer.byteLength(body, 'utf8')
    const declared = ctx.outputs.find((output) => output.key === input.key)
    let kind: OutputKind
    let optionalAttachment = false
    if (declared) {
      if (declared.kind === 'image') {
        throw new WorkspaceToolRecoverableError(
          'UNKNOWN_OUTPUT_KEY',
          `交付键「${input.key}」未在当前任务执行契约中声明`,
          { key: input.key }
        )
      }
      if (input.kind !== undefined && input.kind !== declared.kind) {
        throw new WorkspaceToolRecoverableError(
          'OUTPUT_KIND_MISMATCH',
          `交付键「${input.key}」声明的类型是 ${declared.kind}，不能按 ${input.kind} 写入`,
          { key: input.key }
        )
      }
      kind = declared.kind
    } else {
      const policy = ctx.optionalAttachments
      if (!policy) {
        throw new WorkspaceToolRecoverableError(
          'UNKNOWN_OUTPUT_KEY',
          `交付键「${input.key}」未在当前任务执行契约中声明`,
          { key: input.key }
        )
      }
      if (ctx.outputs.some((output) => output.key.toLowerCase() === input.key.toLowerCase())) {
        throw new WorkspaceToolRecoverableError(
          'ATTACHMENT_KEY_CONFLICT',
          `可选附件键「${input.key}」与已声明交付键冲突`,
          { key: input.key }
        )
      }
      kind = (input.kind ?? 'document') as OutputKind
      if (!policy.allowedKinds.includes(kind)) {
        throw new WorkspaceToolRecoverableError(
          'ATTACHMENT_KIND_NOT_ALLOWED',
          `可选附件类型 ${kind} 不在允许的类型白名单（${policy.allowedKinds.join('/')}）中`,
          { key: input.key, kind }
        )
      }
      const extras = [...ctx.drafts.values()].filter((draft) => draft.optionalAttachment === true)
      if (extras.some((draft) => draft.key !== input.key && draft.key.toLowerCase() === input.key.toLowerCase())) {
        throw new WorkspaceToolRecoverableError(
          'ATTACHMENT_KEY_CONFLICT',
          `可选附件键「${input.key}」与已登记附件冲突（文件名大小写不敏感）`,
          { key: input.key }
        )
      }
      const replacing = extras.some((draft) => draft.key === input.key)
      if (!replacing && extras.length >= policy.maxFiles) {
        throw new WorkspaceToolRecoverableError(
          'ATTACHMENT_LIMIT_EXCEEDED',
          `可选附件最多 ${policy.maxFiles} 个，当前已登记 ${extras.length} 个`,
          { key: input.key, maxFiles: policy.maxFiles }
        )
      }
      const otherBytes = extras
        .filter((draft) => draft.key !== input.key)
        .reduce((sum, draft) => sum + draft.size, 0)
      if (otherBytes + bodyBytes > policy.maxTotalBytes) {
        throw new WorkspaceToolRecoverableError(
          'ATTACHMENT_TOTAL_BYTES_EXCEEDED',
          `可选附件合计不得超过 ${policy.maxTotalBytes} 字节，本次写入后将为 ${otherBytes + bodyBytes} 字节`,
          { key: input.key, maxTotalBytes: policy.maxTotalBytes }
        )
      }
      optionalAttachment = true
    }
    if (!body) {
      throw new WorkspaceToolRecoverableError('EMPTY_DELIVERY_BODY', '交付正文不能为空', { key: input.key })
    }
    if (bodyBytes > WORKSPACE_MAX_DRAFT_BYTES) {
      throw new WorkspaceToolRecoverableError(
        'OUTPUT_TOO_LARGE',
        `交付正文超过单文件 ${WORKSPACE_MAX_DRAFT_BYTES} 字节上限`,
        { key: input.key }
      )
    }
    const { draft, previousPath } = writeDraftExclusive(ctx, input.key, body, kind, optionalAttachment)
    if (previousPath && previousPath !== draft.path) {
      try {
        unlinkSync(previousPath)
      } catch {
        // The new draft is already verified and recorded; old-file cleanup is best effort.
      }
    }
    return {
      type: 'delivery_written',
      key: draft.key,
      size: draft.size,
      sha256: draft.sha256,
      version: draft.version
    }
  }
}

const AGENT_READ_DELIVERY: WorkspaceToolDefinition = {
  id: 'agent_read_delivery',
  description: 'Read back a staged delivery draft in a bounded byte range by output key so it can be revised across turns.',
  risk: 'read',
  allowedRoles: [...AGENT_ROLES],
  inputSchema: READ_DELIVERY_SCHEMA,
  maxBytes: MAX_INPUT_CHUNK_BYTES,
  toolSpec: AGENT_READ_DELIVERY_SPEC,
  execute: (rawInput, ctx) => {
    const input = READ_DELIVERY_SCHEMA.parse(rawInput)
    return readDraftChunk(
      ctx,
      input.key,
      input.offset ?? 0,
      input.maxBytes ?? DEFAULT_INPUT_CHUNK_BYTES
    )
  }
}


// ---------------------------------------------------------------------------
// Browser research tools (host-issued Grant; executed asynchronously in Main)
// ---------------------------------------------------------------------------

const BROWSER_TOOL_INPUT_SCHEMAS: Record<BrowserToolName, z.ZodTypeAny> = {
  browser_open: z.object({}).strict(),
  browser_navigate: z.object({
    leaseId: z.string().min(1).max(128),
    url: z.string().min(1).max(4096)
  }).strict(),
  browser_snapshot: z.object({
    leaseId: z.string().min(1).max(128),
    offset: z.number().int().min(0).optional(),
    maxChars: z.number().int().min(1).max(20_000).optional(),
    expectedRevision: z.string().min(1).max(128).optional()
  }).strict(),
  browser_screenshot: z.object({
    leaseId: z.string().min(1).max(128),
    expectedRevision: z.string().min(1).max(128).optional()
  }).strict(),
  browser_close: z.object({
    leaseId: z.string().min(1).max(128),
    reason: z.string().max(200).optional()
  }).strict(),
  browser_click: z.object({
    leaseId: z.string().min(1).max(128),
    ref: z.string().min(1).max(128),
    expectedRevision: z.string().min(1).max(128)
  }).strict(),
  browser_fill: z.object({
    leaseId: z.string().min(1).max(128),
    ref: z.string().min(1).max(128),
    value: z.string().max(10_000),
    expectedRevision: z.string().min(1).max(128)
  }).strict(),
  browser_wait: z.object({
    leaseId: z.string().min(1).max(128),
    ref: z.string().min(1).max(128),
    condition: z.enum(['visible', 'hidden']),
    timeoutMs: z.number().int().min(100).max(10_000).optional(),
    expectedRevision: z.string().min(1).max(128).optional()
  }).strict(),
  browser_list_tabs: z.object({}).strict(),
  browser_attach: z.object({
    tabId: z.string().min(1).max(128)
  }).strict(),
  browser_release: z.object({
    leaseId: z.string().min(1).max(128),
    reason: z.string().max(200).optional()
  }).strict()
}

const BROWSER_TOOL_DESCRIPTIONS: Record<BrowserToolName, string> = {
  browser_open: 'Open this Run\'s host-issued anonymous read-only research browser. Input: {}. Returns a leaseId; no account cookie or existing account session is used.',
  browser_navigate: 'Navigate the research lease to a URL allowed by the host-issued Grant. Input: {leaseId, url}. Returns a NavigationReceipt (loaded/failed/cancelled/blocked).',
  browser_snapshot: 'Observe the loaded page as bounded host-extracted text plus a Playwright ARIA semantic tree and host-issued element refs (when available). Ref values are single-snapshot opaque tokens, never raw selectors. Input: {leaseId, offset?, maxChars?, expectedRevision?}.',
  browser_screenshot: 'Capture the loaded page into a host-registered PNG evidence receipt. Input: {leaseId, expectedRevision?}.',
  browser_close: 'Close this research Tab and release its Lease (idempotent). Input: {leaseId, reason?}. Use browser_release to keep the Tab. Never clears any account session storage.',
  browser_click: 'Interaction-only: click one element from the latest host semantic snapshot once. Input: {leaseId, ref, expectedRevision}. Never available from a read-only Grant.',
  browser_fill: 'Interaction-only: fill one editable element from the latest host semantic snapshot once. Input: {leaseId, ref, value, expectedRevision}. Never echo the value in logs or receipts.',
  browser_wait: 'Interaction-only: wait for one snapshot-bound element to become visible or hidden. Input: {leaseId, ref, condition, timeoutMs?, expectedRevision?}.',
  browser_list_tabs: 'List Tabs in the current browser Context that this Grant may access. Input: {}.',
  browser_attach: 'Claim exclusive control of a released Tab in this Grant’s Context. Input: {tabId}. Always snapshot again before acting.',
  browser_release: 'Release this Lease without closing the Tab. Input: {leaseId, reason?}. The page remains for another lease holder.'
}

const BROWSER_WORKSPACE_TOOLS: WorkspaceToolDefinition[] = BROWSER_ALL_TOOL_NAMES.map((id) => ({
  id,
  description: BROWSER_TOOL_DESCRIPTIONS[id],
  risk: id === 'browser_wait' ? 'read' : BROWSER_INTERACTION_TOOL_NAMES.includes(id) ? 'write' : 'read',
  allowedRoles: [...AGENT_ROLES],
  inputSchema: BROWSER_TOOL_INPUT_SCHEMAS[id],
  maxBytes: 20_000,
  execute: () => {
    throw new WorkspaceToolViolationError(
      'BROWSER_TOOL_REQUIRES_HOST',
      '浏览器工具只能由宿主 Main 进程的 BrowserHarness 执行'
    )
  }
}))

export const BROWSER_WORKSPACE_TOOL_IDS: ReadonlySet<string> = new Set(BROWSER_ALL_TOOL_NAMES)

export const WORKSPACE_TOOLS: readonly WorkspaceToolDefinition[] = [
  AGENT_READ_INPUT,
  AGENT_WRITE_DELIVERY,
  AGENT_READ_DELIVERY,
  ...BROWSER_WORKSPACE_TOOLS
]

export function getWorkspaceToolDefinition(id: string): WorkspaceToolDefinition | undefined {
  return WORKSPACE_TOOLS.find((tool) => tool.id === id)
}

/**
 * Intersection of ToolSpec implementation status, the task-level
 * WorkspaceTaskAuthorization (project/task/Run bound operations, output keys,
 * input IDs and quota), the declared contract projection, and verified
 * Runtime workspace capability. Role names are not consulted: HC-06/HC-07.
 */
export function resolveWorkspaceTools(input: {
  runtimeId: RuntimeProviderId
  /** Legacy hint retained for callers; never used for admission. */
  agentRole: AgentRole
  outputs: readonly OutputSpec[]
  inputs: readonly InputArtifactDescriptor[]
  /** True only when this Run has a host-issued browser research Grant. */
  browserAvailable?: boolean
  /** True only when both the test contract flag and all host capabilities are present. */
  browserInteractionAvailable?: boolean
  /** Host-built task authorization; when absent, a contract projection is used. */
  authorization?: WorkspaceTaskAuthorization
  /** Host-recorded adapter observations (wired path); omitted = legacy lookup. */
  hostObservations?: readonly RuntimeAdapterObservation[]
}): WorkspaceToolDefinition[] {
  const capability = workspaceRuntimeCapability(
    input.runtimeId,
    input.hostObservations === undefined ? {} : { hostObservations: input.hostObservations }
  )
  if (!capability.supportsWorkspace || capability.nativeToolIsolation !== 'allowlist') return []
  const contractOperations = new Set<WorkspaceTaskOperation>(workspaceOperationsForContract({
    outputs: input.outputs,
    browserAvailable: input.browserAvailable === true,
    browserInteractionAvailable: input.browserInteractionAvailable === true
  }))
  const effectiveOperations = input.authorization
    ? new Set(input.authorization.operations.filter((operation) => contractOperations.has(operation)))
    : contractOperations
  return WORKSPACE_TOOLS.filter((tool) => {
    const spec = getToolSpec(tool.id) ?? tool.toolSpec
    if (!spec || spec.status !== 'implemented') return false
    return effectiveOperations.has(tool.id as WorkspaceTaskOperation)
  })
}

export function executeWorkspaceTool(
  tool: WorkspaceToolDefinition,
  rawInput: unknown,
  ctx: WorkspaceToolContext
): WorkspaceToolResult {
  if (ctx.authorization) {
    const operationDecision = workspaceAuthorizationDecision(ctx.authorization, {
      projectId: ctx.projectId ?? ctx.authorization.projectId,
      taskId: ctx.taskId ?? ctx.authorization.taskId,
      runId: ctx.runId ?? ctx.authorization.runId,
      toolId: tool.id
    })
    if (!operationDecision.allowed) {
      throw new WorkspaceToolViolationError(
        'WORKSPACE_TOOL_NOT_AUTHORIZED',
        `任务授权拒绝工具 ${tool.id}：${operationDecision.reason}`
      )
    }
    const resolvedRoot = resolve(ctx.authorization.workspaceRoot)
    const resolvedStaging = resolve(ctx.stagingDir)
    let realRoot = resolvedRoot
    let realStaging = resolvedStaging
    try {
      realRoot = realpathSync(resolvedRoot)
    } catch {
      throw new WorkspaceToolViolationError('WORKSPACE_SCOPE_PATH_ESCAPE', '任务授权的工作目录无法解析')
    }
    try {
      realStaging = realpathSync(resolvedStaging)
    } catch {
      throw new WorkspaceToolViolationError('WORKSPACE_SCOPE_PATH_ESCAPE', '本次暂存目录无法解析')
    }
    if (!pathInside(realRoot, realStaging)) {
      throw new WorkspaceToolViolationError(
        'WORKSPACE_SCOPE_PATH_ESCAPE',
        '本次暂存目录不在任务授权的工作目录内，拒绝跨项目/越界写入'
      )
    }
  }
  const parsed = tool.inputSchema.safeParse(rawInput)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new WorkspaceToolRecoverableError(
      'INVALID_TOOL_INPUT',
      `${tool.id} 输入格式错误：${issue ? `${issue.path.join('.') || 'input'}: ${issue.message}` : parsed.error.message}`,
      { issues: parsed.error.issues }
    )
  }
  if (ctx.authorization) {
    const value = parsed.data && typeof parsed.data === 'object'
      ? parsed.data as Record<string, unknown>
      : {}
    const key = typeof value.key === 'string' ? value.key : undefined
    const artifactId = typeof value.artifactId === 'string' ? value.artifactId : undefined
    // Keep the existing recoverable protocol for undeclared keys/inputs, but
    // only after the syntactic path-escape safety checks so those stay fatal.
    if (tool.id === 'agent_write_delivery' || tool.id === 'agent_read_delivery') {
      if (key !== undefined) {
        assertDraftKeySyntax(key)
        const formatError = outputKeyRejectionReason(key)
        if (formatError) {
          throw new WorkspaceToolRecoverableError('INVALID_OUTPUT_KEY', formatError, { key })
        }
        const keyDecision = workspaceAuthorizationDecision(ctx.authorization, {
          projectId: ctx.projectId ?? ctx.authorization.projectId,
          taskId: ctx.taskId ?? ctx.authorization.taskId,
          runId: ctx.runId ?? ctx.authorization.runId,
          toolId: tool.id,
          outputKey: key
        })
        if (!keyDecision.allowed) {
          throw new WorkspaceToolRecoverableError(
            'UNKNOWN_OUTPUT_KEY',
            `交付键「${key}」未在当前任务授权中声明：${keyDecision.reason}`,
            { key }
          )
        }
      }
    }
    if (tool.id === 'agent_read_input' && artifactId !== undefined) {
      assertSafeArtifactId(artifactId)
      const artifactDecision = workspaceAuthorizationDecision(ctx.authorization, {
        projectId: ctx.projectId ?? ctx.authorization.projectId,
        taskId: ctx.taskId ?? ctx.authorization.taskId,
        runId: ctx.runId ?? ctx.authorization.runId,
        toolId: tool.id,
        artifactId
      })
      if (!artifactDecision.allowed) {
        throw new WorkspaceToolRecoverableError(
          INPUT_ERROR_CODES.notAccepted,
          `输入产物 ${artifactId} 未在当前任务授权中声明：${artifactDecision.reason}`,
          { artifactId }
        )
      }
    }
  }
  return tool.execute(parsed.data, ctx)
}

export interface WorkspaceInputReadReservation {
  artifactId: string
  offset: number
  maxBytes: number
  reservedBytes: number
}

/**
 * Atomically reserve the read budget for one input read before any concurrent
 * batch starts. The reservation is taken in action order; later reservations
 * only see the leftover budget.
 */
export function reserveWorkspaceInputRead(
  rawInput: unknown,
  ctx: WorkspaceToolContext
): WorkspaceInputReadReservation {
  const parsed = READ_INPUT_SCHEMA.safeParse(rawInput)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new WorkspaceToolRecoverableError(
      'INVALID_TOOL_INPUT',
      `agent_read_input 输入格式错误：${issue ? `${issue.path.join('.') || 'input'}: ${issue.message}` : parsed.error.message}`,
      { issues: parsed.error.issues }
    )
  }
  const input = parsed.data
  assertSafeArtifactId(input.artifactId)
  if (!ctx.inputs.some((item) => item.id === input.artifactId)) {
    throw new WorkspaceToolRecoverableError(
      INPUT_ERROR_CODES.notAccepted,
      `输入产物 ${input.artifactId} 未在本任务已验收输入清单中`,
      { artifactId: input.artifactId }
    )
  }
  const remainingBudget = ctx.budget.maxInputReadBytes - ctx.budget.inputReadBytes
  if (remainingBudget <= 0) {
    throw new WorkspaceToolRecoverableError(
      INPUT_ERROR_CODES.readBudgetExceeded,
      '本次 Run 的输入读取字节预算已耗尽，请缩小读取范围或基于已读内容完成交付',
      { remainingReadBytes: 0 }
    )
  }
  const maxBytes = Math.min(
    input.maxBytes ?? DEFAULT_INPUT_CHUNK_BYTES,
    MAX_INPUT_CHUNK_BYTES,
    remainingBudget
  )
  ctx.budget.inputReadBytes += maxBytes
  return {
    artifactId: input.artifactId,
    offset: input.offset ?? 0,
    maxBytes,
    reservedBytes: maxBytes
  }
}

export function releaseWorkspaceInputReadReservation(
  ctx: WorkspaceToolContext,
  reservation: WorkspaceInputReadReservation
): void {
  ctx.budget.inputReadBytes = Math.max(0, ctx.budget.inputReadBytes - reservation.reservedBytes)
}

export function completeWorkspaceInputReadReservation(
  ctx: WorkspaceToolContext,
  reservation: WorkspaceInputReadReservation,
  chunk: InputChunk
): void {
  ctx.budget.inputReadBytes = Math.max(
    0,
    ctx.budget.inputReadBytes - Math.max(0, reservation.reservedBytes - chunk.size)
  )
  const ranges = ctx.readRanges.get(chunk.artifactId) ?? []
  ranges.push({
    offset: chunk.offset,
    size: chunk.size,
    sha256: chunk.sha256,
    chunkSha256: chunk.chunkSha256
  })
  ctx.readRanges.set(chunk.artifactId, ranges)
}

export function workspaceToolInputFromAction(
  toolId: string,
  action: {
    input?: unknown
    key?: string | null
    body?: string | null
    offset?: number | null
    maxBytes?: number | null
  }
): unknown {
  if (action.input !== undefined && action.input !== null) return action.input
  if (toolId === 'agent_read_input') {
    return { artifactId: action.key, offset: action.offset ?? undefined, maxBytes: action.maxBytes ?? undefined }
  }
  if (toolId === 'agent_write_delivery') {
    return { key: action.key, body: action.body }
  }
  if (toolId === 'agent_read_delivery') {
    return { key: action.key, offset: action.offset ?? undefined, maxBytes: action.maxBytes ?? undefined }
  }
  return action.input
}
