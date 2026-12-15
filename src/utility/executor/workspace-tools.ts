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
import type { AgentRole, OutputSpec, RuntimeProviderId, ToolSpec } from '../../shared/contracts'
import { BROWSER_TOOL_NAMES, type BrowserToolName } from '../../shared/browser-harness'
import {
  WORKSPACE_WRITER_ROLES,
  outputKeyRejectionReason,
  workspaceRuntimeCapability
} from '../../shared/execution'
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
  drafts: Map<string, WorkspaceDraft>
  readRanges: Map<string, WorkspaceInputReadRange[]>
  budget: WorkspaceToolBudget
  readInputChunk: (artifactId: string, offset?: number, maxBytes?: number) => InputChunk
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
  body: z.string()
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
  allowedRoles: [...WORKSPACE_WRITER_ROLES],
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
  body: string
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
    const draft = { key, path: realTemp, sha256: digest, size: bytes.length, version }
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
  allowedRoles: ['coordinator', 'research', 'creative', 'compliance', 'growth_analyst'],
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
  description: 'Stage or replace the complete text body for a declared output key. Replaces the previous draft for that key only.',
  risk: 'write',
  allowedRoles: [...WORKSPACE_WRITER_ROLES],
  inputSchema: WRITE_DELIVERY_SCHEMA,
  maxBytes: WORKSPACE_MAX_DRAFT_BYTES,
  execute: (rawInput, ctx) => {
    const input = WRITE_DELIVERY_SCHEMA.parse(rawInput)
    assertDraftKeySyntax(input.key)
    const formatError = outputKeyRejectionReason(input.key)
    if (formatError) {
      throw new WorkspaceToolRecoverableError('INVALID_OUTPUT_KEY', formatError, { key: input.key })
    }
    if (!ctx.outputs.some((output) => output.key === input.key && output.kind !== 'image')) {
      throw new WorkspaceToolRecoverableError(
        'UNKNOWN_OUTPUT_KEY',
        `交付键「${input.key}」未在当前任务执行契约中声明`,
        { key: input.key }
      )
    }
    const body = input.body.trim()
    if (!body) {
      throw new WorkspaceToolRecoverableError('EMPTY_DELIVERY_BODY', '交付正文不能为空', { key: input.key })
    }
    if (Buffer.byteLength(body, 'utf8') > WORKSPACE_MAX_DRAFT_BYTES) {
      throw new WorkspaceToolRecoverableError(
        'OUTPUT_TOO_LARGE',
        `交付正文超过单文件 ${WORKSPACE_MAX_DRAFT_BYTES} 字节上限`,
        { key: input.key }
      )
    }
    const { draft, previousPath } = writeDraftExclusive(ctx, input.key, body)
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
  allowedRoles: [...WORKSPACE_WRITER_ROLES],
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
  }).strict()
}

const BROWSER_TOOL_DESCRIPTIONS: Record<BrowserToolName, string> = {
  browser_open: 'Open this Run\'s host-issued anonymous read-only research browser. Input: {}. Returns a leaseId; no account cookie or existing account session is used.',
  browser_navigate: 'Navigate the research lease to a URL allowed by the host-issued Grant. Input: {leaseId, url}. Returns a NavigationReceipt (loaded/failed/cancelled/blocked).',
  browser_snapshot: 'Observe the loaded page as bounded host-extracted text with links/headings. Input: {leaseId, offset?, maxChars?, expectedRevision?}. Returns pageRevision-bound text.',
  browser_screenshot: 'Capture the loaded page into a host-registered PNG evidence receipt. Input: {leaseId, expectedRevision?}.',
  browser_close: 'Release a research browser lease (idempotent). Input: {leaseId, reason?}. Never clears any account session storage.'
}

const BROWSER_WORKSPACE_TOOLS: WorkspaceToolDefinition[] = BROWSER_TOOL_NAMES.map((id) => ({
  id,
  description: BROWSER_TOOL_DESCRIPTIONS[id],
  risk: 'read' as const,
  allowedRoles: ['research'] as AgentRole[],
  inputSchema: BROWSER_TOOL_INPUT_SCHEMAS[id],
  maxBytes: 20_000,
  execute: () => {
    throw new WorkspaceToolViolationError(
      'BROWSER_TOOL_REQUIRES_HOST',
      '浏览器研究工具只能由宿主 Main 进程的 BrowserHarness 执行'
    )
  }
}))

export const BROWSER_WORKSPACE_TOOL_IDS: ReadonlySet<string> = new Set(BROWSER_TOOL_NAMES)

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
 * Intersection of ToolSpec.allowedRoles/implementation status, the task's
 * declared contract (readable inputs/writable outputs), and Runtime workspace
 * capability. Unknown or unauthorized tools are never returned.
 */
export function resolveWorkspaceTools(input: {
  runtimeId: RuntimeProviderId
  agentRole: AgentRole
  outputs: readonly OutputSpec[]
  inputs: readonly InputArtifactDescriptor[]
  /** True only when this Run has a host-issued browser research Grant. */
  browserAvailable?: boolean
}): WorkspaceToolDefinition[] {
  const capability = workspaceRuntimeCapability(input.runtimeId)
  if (!capability.supportsWorkspace || capability.nativeToolIsolation !== 'allowlist') return []
  return WORKSPACE_TOOLS.filter((tool) => {
    const spec = getToolSpec(tool.id) ?? tool.toolSpec
    if (!spec || spec.status !== 'implemented' || !spec.allowedRoles.includes(input.agentRole)) return false
    // Reading an artifact that is not in the task's accepted input list is a
    // recoverable tool error; keep the registered read tool available to
    // authorized roles even when the contract currently selects zero inputs.
    if (tool.id === 'agent_read_input') return true
    if (tool.id === 'agent_write_delivery' || tool.id === 'agent_read_delivery') return input.outputs.length > 0
    if (BROWSER_WORKSPACE_TOOL_IDS.has(tool.id)) return input.browserAvailable === true
    return false
  })
}

export function executeWorkspaceTool(
  tool: WorkspaceToolDefinition,
  rawInput: unknown,
  ctx: WorkspaceToolContext
): WorkspaceToolResult {
  const parsed = tool.inputSchema.safeParse(rawInput)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new WorkspaceToolRecoverableError(
      'INVALID_TOOL_INPUT',
      `${tool.id} 输入格式错误：${issue ? `${issue.path.join('.') || 'input'}: ${issue.message}` : parsed.error.message}`,
      { issues: parsed.error.issues }
    )
  }
  return tool.execute(parsed.data, ctx)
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
