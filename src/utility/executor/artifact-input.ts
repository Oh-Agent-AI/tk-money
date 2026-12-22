import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { open as openAsync } from 'node:fs/promises'
import { MAX_VIDEO_ASSEMBLY_INPUTS, VIDEO_ASSEMBLY_INPUT_KINDS } from '../../shared/execution'
import type { Asset, PromptReferenceTrace, Task, TaskExecution } from '../../shared/contracts'
import { parseContentPackage } from '../acceptance/content-package'
import { acceptedArtifactRejectionReason } from '../acceptance/accepted-artifact'
import { assertStructuredCsv, parseStructuredDelivery } from '../acceptance/structured-data'
import type { AdeStore } from '../db/store'
import { assertReviewCandidateReadAllowed, reviewInputAssets } from '../db/task-quality'
import {
  frozenArtifactInputShareRejectionReason,
  resolveTaskArtifactBindings,
  type ArtifactInputSnapshotItem
} from './artifact-binding-resolution'

export const TEXT_INPUT_KINDS: ReadonlySet<Asset['kind']> = new Set([
  'document',
  'text',
  'structured_data',
  'content_package'
])
export const MAX_INPUT_BYTES = 64 * 1024
export const MAX_INPUT_FILES = 12
export const DEFAULT_INPUT_CHUNK_BYTES = 16 * 1024
export const MAX_INPUT_CHUNK_BYTES = 32 * 1024
export const MAX_WORKSPACE_INPUT_READ_BYTES = 1024 * 1024
export const INPUT_LIMIT_REMEDIATION =
  '缩小选择（推理模式最多 12 个文本输入、合计 64 KiB）；先生成摘要产物，或改用受控工作区的分块读取。'

export const INPUT_ERROR_CODES = {
  notAccepted: 'INPUT_NOT_ACCEPTED',
  duplicate: 'INPUT_ARTIFACT_DUPLICATE',
  unsupportedKind: 'INPUT_ARTIFACT_UNSUPPORTED',
  fileUnreadable: 'INPUT_FILE_UNREADABLE',
  limitExceeded: 'INPUT_LIMIT_EXCEEDED',
  contentInvalid: 'INPUT_CONTENT_INVALID',
  changed: 'INPUT_CHANGED_DURING_RUN',
  readInvalid: 'INPUT_READ_INVALID',
  readOutOfRange: 'INPUT_READ_OUT_OF_RANGE',
  readBudgetExceeded: 'INPUT_READ_BUDGET_EXCEEDED'
} as const

export type InputArtifactSource = 'accepted_parent' | 'accepted_input' | 'imported_asset' | 'review_candidate'

export interface WorkspaceInputReadRange {
  offset: number
  size: number
  /** SHA-256 of the complete input artifact. */
  sha256: string
  /** SHA-256 of the exact bytes returned by the read tool. */
  chunkSha256: string
}

export type WorkspacePromptReferenceTrace = PromptReferenceTrace & {
  /** Explicit sent/read/indexed/omitted distinction kept locally until contracts.ts is extended. */
  delivery?: 'sent' | 'read' | 'indexed' | 'omitted'
  byteLength?: number
  readRanges?: WorkspaceInputReadRange[]
  readBytes?: number
  readComplete?: boolean
}

export interface InputArtifact {
  id: string
  kind: Asset['kind']
  version: number
  sha256: string
  content: string
  byteLength: number
  source: InputArtifactSource
}

export interface InputArtifactDescriptor {
  id: string
  kind: Asset['kind']
  version: number
  sha256: string
  byteLength: number
  source: InputArtifactSource
}

export interface InputArtifactPreflightIssue {
  code:
    | typeof INPUT_ERROR_CODES.notAccepted
    | typeof INPUT_ERROR_CODES.duplicate
    | typeof INPUT_ERROR_CODES.unsupportedKind
    | typeof INPUT_ERROR_CODES.fileUnreadable
    | typeof INPUT_ERROR_CODES.limitExceeded
    | typeof INPUT_ERROR_CODES.contentInvalid
    | 'INPUT_VERSION_STALE'
    | 'INPUT_SHARE_DENIED'
    | 'ARTIFACT_BINDING_INVALID'
    | 'INPUT_ARTIFACT_MISSING'
    | 'ARTIFACT_BINDING_UNAVAILABLE'
    | 'ARTIFACT_BINDING_AMBIGUOUS'
  artifactId?: string
  reason: string
  remediation?: string
}

export interface InputChunk {
  artifactId: string
  offset: number
  size: number
  nextOffset: number
  totalBytes: number
  eof: boolean
  content: string
  /** SHA-256 of the complete input artifact. */
  sha256: string
  /** SHA-256 of the exact bytes returned in this chunk. */
  chunkSha256: string
}

export class ArtifactInputError extends Error {
  readonly code: string
  readonly artifactId: string | null
  readonly remediation: string | null
  readonly recoverable: boolean

  constructor(
    code: string,
    message: string,
    options: { artifactId?: string | null; remediation?: string | null; recoverable?: boolean; cause?: unknown } = {}
  ) {
    super(`[${code}] ${message}`, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ArtifactInputError'
    this.code = code
    this.artifactId = options.artifactId ?? null
    this.remediation = options.remediation ?? null
    this.recoverable = options.recoverable ?? false
  }
}

function openRegularInput(asset: Asset): { fd: number; size: number } {
  let fd: number | undefined
  try {
    fd = openSync(
      asset.filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    )
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw new Error('not a regular file')
    return { fd, size: stat.size }
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // ignore close failure while translating the original error
      }
    }
    throw new ArtifactInputError(
      INPUT_ERROR_CODES.fileUnreadable,
      `输入产物 ${asset.id} 的文件缺失或不可读`,
      { artifactId: asset.id, cause: error }
    )
  }
}

function readInput(asset: Asset, remaining: number): Buffer {
  let opened: { fd: number; size: number } | undefined
  try {
    opened = openRegularInput(asset)
    if (opened.size < 1 || opened.size > remaining) {
      throw new ArtifactInputError(
        INPUT_ERROR_CODES.limitExceeded,
        `输入产物 ${asset.id} 不是可读的非空文件，或超过本次输入大小限制`,
        { artifactId: asset.id, remediation: INPUT_LIMIT_REMEDIATION }
      )
    }
    const bytes = Buffer.alloc(opened.size + 1)
    let count = 0
    while (count < opened.size) {
      const read = readSync(opened.fd, bytes, count, opened.size - count, count)
      if (!read) break
      count += read
    }
    if (count !== opened.size) {
      throw new ArtifactInputError(
        INPUT_ERROR_CODES.changed,
        `输入产物 ${asset.id} 在读取期间发生变化`,
        { artifactId: asset.id }
      )
    }
    const after = fstatSync(opened.fd)
    if (after.size !== opened.size) {
      throw new ArtifactInputError(
        INPUT_ERROR_CODES.changed,
        `输入产物 ${asset.id} 在读取期间发生变化`,
        { artifactId: asset.id }
      )
    }
    return bytes.subarray(0, count)
  } finally {
    if (opened !== undefined) closeSync(opened.fd)
  }
}

function hashInput(asset: Asset): { sha256: string; size: number } {
  const opened = openRegularInput(asset)
  try {
    if (opened.size < 1) {
      throw new ArtifactInputError(
        INPUT_ERROR_CODES.contentInvalid,
        `输入产物 ${asset.id} 是空文件`,
        { artifactId: asset.id }
      )
    }
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(64 * 1024)
    let position = 0
    while (position < opened.size) {
      const read = readSync(opened.fd, buffer, 0, Math.min(buffer.length, opened.size - position), position)
      if (!read) break
      hash.update(buffer.subarray(0, read))
      position += read
    }
    if (position !== opened.size) {
      throw new ArtifactInputError(
        INPUT_ERROR_CODES.changed,
        `输入产物 ${asset.id} 在读取期间发生变化`,
        { artifactId: asset.id }
      )
    }
    return { sha256: hash.digest('hex'), size: opened.size }
  } finally {
    closeSync(opened.fd)
  }
}

function decodeText(bytes: Buffer, id: string): string {
  let content: string
  try {
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch (error) {
    throw new ArtifactInputError(
      INPUT_ERROR_CODES.contentInvalid,
      `输入产物 ${id} 不是可读的 UTF-8 文本`,
      { artifactId: id, cause: error }
    )
  }
  if (!content.trim() || content.includes(String.fromCharCode(0))) {
    throw new ArtifactInputError(
      INPUT_ERROR_CODES.contentInvalid,
      `输入产物 ${id} 不包含可用文本`,
      { artifactId: id }
    )
  }
  return content
}

function validateTextFormat(asset: Asset, content: string): void {
  try {
    if (asset.kind === 'structured_data') {
      const metadata = JSON.parse(asset.metadataJson) as { structuredOutputFormat?: string } | null
      if (metadata?.structuredOutputFormat === 'csv') assertStructuredCsv(content)
      else parseStructuredDelivery(content)
    }
    if (asset.kind === 'content_package') parseContentPackage(content)
  } catch (error) {
    throw new ArtifactInputError(
      INPUT_ERROR_CODES.contentInvalid,
      `输入产物 ${asset.id} 不符合登记的格式`,
      { artifactId: asset.id, cause: error }
    )
  }
}

function sourceForAsset(asset: Asset, parentTargetId: string | null): InputArtifactSource {
  if (asset.taskId === null) return 'imported_asset'
  if (parentTargetId !== null && asset.id === parentTargetId) return 'accepted_parent'
  return 'accepted_input'
}

/**
 * Selection and limit checks usable by planner/confirmation and by the runtime.
 * No file contents are returned or put in a prompt. Inference mode preserves
 * the 12-file/64 KiB total limit; workspace mode keeps the file-count bound
 * and lets agent_read_input enforce a host-controlled byte budget in chunks.
 */
export function preflightArtifactInputs(
  store: AdeStore,
  scope: { projectId: string; parentTaskId?: string | null; taskId?: string | null },
  execution: Pick<TaskExecution, 'inputArtifactIds' | 'runtimeMode'> & Partial<Pick<TaskExecution, 'executorId' | 'expectedOutputs' | 'artifactBindings'>>,
  options: { frozenArtifactInputs?: readonly ArtifactInputSnapshotItem[] } = {}
): {
  issues: InputArtifactPreflightIssue[]
  selected: InputArtifactDescriptor[]
  videos: Asset[]
  omitted: Array<{
    id: string
    version: number
    sha256: string
    source: InputArtifactSource
    byteLength: number | null
  }>
  totalBytes: number
  mode: 'inference' | 'workspace'
} {
  const videos: Asset[] = []
  const assembly = execution.executorId === 'video_assembly'
  const capture = execution.executorId === 'generic_agent' && execution.runtimeMode === 'workspace' &&
    execution.expectedOutputs?.some(({ kind }) => kind === 'image')
  const issues: InputArtifactPreflightIssue[] = []
  const selected: InputArtifactDescriptor[] = []
  const omitted: Array<{
    id: string
    version: number
    sha256: string
    source: InputArtifactSource
    byteLength: number | null
  }> = []
  const mode = execution.runtimeMode === 'workspace' ? 'workspace' : 'inference'
  const dependencyCount = scope.taskId ? store.listTaskDependencies(scope.taskId).length : 0
  const parent = dependencyCount <= 1 && scope.parentTaskId && scope.parentTaskId !== scope.taskId
    ? store.getTask(scope.parentTaskId)
    : null
  const parentTargetId = parent?.projectId === scope.projectId ? (parent.targetArtifactId ?? null) : null
  const candidates: Array<{ id: string; explicit: boolean; frozen?: boolean }> = []
  const seen = new Set<string>()

  if (execution.artifactBindings && execution.artifactBindings.length > 0) {
    const scopedTask = scope.taskId ? store.getTask(scope.taskId) : null
    if (!scopedTask) {
      issues.push({
        code: 'ARTIFACT_BINDING_INVALID',
        reason: '端口绑定需要在已持久化的任务上解析上游已签收输出',
        remediation: '重新确认任务和输入端口绑定。'
      })
    } else {
      const frozen = options.frozenArtifactInputs
      if (frozen) {
        // 已启动运行只认可领取时冻结的精确版本：上游后来换版不回写旧运行，但旧快照仍可读完，
        // 是否允许作为新组合签收由验收阶段的 taskInputSnapshotStalenessReason 决定。
        for (const snapshot of frozen) {
          const asset = store.getAsset(snapshot.artifactId)
          if (!asset || asset.projectId !== scope.projectId || asset.taskId !== snapshot.sourceTaskId ||
              asset.versionNo !== snapshot.version ||
              asset.sha256.trim().toLowerCase() !== snapshot.sha256 ||
              asset.kind !== snapshot.schema) {
            issues.push({
              code: 'INPUT_VERSION_STALE',
              artifactId: snapshot.artifactId,
              reason: `输入端口「${snapshot.port}」冻结的产物 ${snapshot.artifactId} v${snapshot.version} 与登记记录不一致，旧运行不能继续混用`,
              remediation: '重新执行该任务并按最新确认的输入重新冻结快照。'
            })
            continue
          }
          if (asset.verificationStatus === 'unplayable') {
            issues.push({
              code: INPUT_ERROR_CODES.unsupportedKind,
              artifactId: asset.id,
              reason: `输入端口「${snapshot.port}」的冻结产物 ${asset.id} 不可用（unplayable）`,
              remediation: '重新生成或重新选择可用输入。'
            })
            continue
          }
          const shareFailure = frozenArtifactInputShareRejectionReason(store, scopedTask, snapshot)
          if (shareFailure) {
            issues.push({
              code: 'INPUT_SHARE_DENIED',
              artifactId: snapshot.artifactId,
              reason: shareFailure,
              remediation: '停止本次读取并重新申请共享授权，或由 CEO 重新确认输入交接。'
            })
            continue
          }
          candidates.push({ id: snapshot.artifactId, explicit: true, frozen: true })
        }
      } else {
        const resolved = resolveTaskArtifactBindings(store, scopedTask, execution as TaskExecution)
        if (!resolved.ok) {
          const bound = resolved.port
            ? execution.artifactBindings.find((binding) => binding.port === resolved.port)
            : undefined
          issues.push({
            code: resolved.code,
            ...(bound ? { artifactId: bound.upstreamTaskId } : {}),
            reason: resolved.reason,
            remediation: '重新确认输入版本或补齐共享授权后再执行；宿主不会悄悄改用最新版本。'
          })
        } else {
          for (const snapshot of resolved.snapshots) {
            candidates.push({ id: snapshot.artifactId, explicit: true })
          }
        }
      }
    }
  } else if (execution.inputArtifactIds.length > 0) {
    for (const id of execution.inputArtifactIds) {
      if (seen.has(id)) {
        issues.push({
          code: INPUT_ERROR_CODES.duplicate,
          artifactId: id,
          reason: `输入产物 ${id} 重复声明`,
          remediation: '每个输入产物 ID 只声明一次。'
        })
        continue
      }
      seen.add(id)
      candidates.push({ id, explicit: true })
    }
  } else if (parentTargetId) {
    candidates.push({ id: parentTargetId, explicit: false })
  }

  let totalBytes = 0
  for (const candidate of candidates) {
    const asset = store.getAsset(candidate.id)
    if (!asset) {
      issues.push({
        code: INPUT_ERROR_CODES.notAccepted,
        artifactId: candidate.id,
        reason: `输入产物 ${candidate.id} 不存在`,
        remediation: '仅引用当前项目中仍存在且已验收的产物 ID。'
      })
      continue
    }
    if (!candidate.frozen) {
      const rejection = acceptedArtifactRejectionReason(store, scope.projectId, asset)
      if (rejection) {
        issues.push({
          code: INPUT_ERROR_CODES.notAccepted,
          artifactId: candidate.id,
          reason: `输入产物 ${candidate.id} 不是可引用的已验收输入（${rejection}）`,
          remediation:
            '仅引用当前项目中已验收且仍为产生任务当前 target 的产物；导入素材可显式引用，但会标记为 imported_asset，不是已验收上游。'
        })
        continue
      }
    }
    if ((assembly || capture) && candidate.explicit && VIDEO_ASSEMBLY_INPUT_KINDS.has(asset.kind)) {
      videos.push(asset)
      continue
    }
    if (assembly || !TEXT_INPUT_KINDS.has(asset.kind)) {
      if (candidate.explicit) {
        issues.push({
          code: INPUT_ERROR_CODES.unsupportedKind,
          artifactId: candidate.id,
          reason: `输入产物 ${candidate.id} 的类型 ${asset.kind} 暂无文本交接能力`,
          remediation: '引用文档、文本、结构化数据或内容包产物。'
        })
      } else {
        omitted.push({
          id: asset.id,
          version: asset.versionNo,
          sha256: asset.sha256,
          source: sourceForAsset(asset, parentTargetId),
          byteLength: null
        })
      }
      continue
    }

    let size: number
    try {
      const stat = statSync(asset.filePath)
      if (!stat.isFile() || stat.size < 1) {
        issues.push({
          code: INPUT_ERROR_CODES.contentInvalid,
          artifactId: candidate.id,
          reason: `输入产物 ${candidate.id} 不是可读的非空文件`,
          remediation: '重新登记可读的非空输入文件。'
        })
        continue
      }
      size = stat.size
    } catch {
      issues.push({
        code: INPUT_ERROR_CODES.fileUnreadable,
        artifactId: candidate.id,
        reason: `输入产物 ${candidate.id} 的文件缺失或不可读`,
        remediation: '重新登记输入文件或重新规划上游产物。'
      })
      continue
    }

    selected.push({
      id: asset.id,
      kind: asset.kind,
      version: asset.versionNo,
      sha256: asset.sha256,
      byteLength: size,
      source: sourceForAsset(asset, parentTargetId)
    })
    totalBytes += size
  }

  if (selected.length > MAX_INPUT_FILES) {
    issues.push({
      code: INPUT_ERROR_CODES.limitExceeded,
      reason: `一次最多加载 ${MAX_INPUT_FILES} 个文本输入产物（当前 ${selected.length} 个）`,
      remediation: INPUT_LIMIT_REMEDIATION
    })
  }
  if (mode === 'inference' && totalBytes > MAX_INPUT_BYTES) {
    issues.push({
      code: INPUT_ERROR_CODES.limitExceeded,
      reason: `推理模式文本输入合计 ${totalBytes} 字节，超过 ${MAX_INPUT_BYTES} 字节上限`,
      remediation: INPUT_LIMIT_REMEDIATION
    })
  }

  if ((capture || assembly) && (videos.length === 0 || videos.length > MAX_VIDEO_ASSEMBLY_INPUTS)) {
    issues.push({
      code: INPUT_ERROR_CODES.limitExceeded,
      reason: `此任务需声明 1–${MAX_VIDEO_ASSEMBLY_INPUTS} 个不同的可用项目视频`,
      remediation: '引用当前项目的视频素材或已验收的成片。'
    })
  }
  return { issues, selected, videos, omitted, totalBytes, mode }
}

/**
 * Produce the prompt-reference trace for a workspace Run. Merely indexing an
 * input is `indexed`; only bytes returned by agent_read_input become a `read`
 * range. Inference references keep their original `included`/`sent` shape.
 */
export function withWorkspaceReadRanges(
  references: readonly WorkspacePromptReferenceTrace[],
  readRanges: ReadonlyMap<string, readonly WorkspaceInputReadRange[]> | Record<string, readonly WorkspaceInputReadRange[]>
): WorkspacePromptReferenceTrace[] {
  const lookup = (id: string): readonly WorkspaceInputReadRange[] | undefined =>
    readRanges instanceof Map ? readRanges.get(id) : (readRanges as Record<string, readonly WorkspaceInputReadRange[]>)[id]
  return references.map((entry) => {
    if (entry.kind !== 'artifact' || entry.status === 'omitted') return entry
    const ranges = lookup(entry.id)
    if (!ranges || ranges.length === 0) return entry
    const copied = ranges.map((range) => ({ ...range }))
    const readBytes = copied.reduce((total, range) => total + range.size, 0)
    const normalized = [...copied].sort((a, b) => a.offset - b.offset)
    let cursor = 0
    let complete = true
    for (const range of normalized) {
      if (range.offset > cursor) complete = false
      cursor = Math.max(cursor, range.offset + range.size)
    }
    if (entry.byteLength !== undefined && cursor < entry.byteLength) complete = false
    return {
      ...entry,
      status: 'included',
      delivery: 'read',
      readRanges: copied,
      readBytes,
      readComplete: complete
    }
  })
}

export function loadArtifactInputs(
  store: AdeStore,
  // 只用到项目与上游两个字段：尚无 Task 行的调用方（工作流试算）也能走同一条读取路径
  task: Pick<Task, 'projectId' | 'parentTaskId'> & Partial<Pick<Task, 'id'>>,
  execution: TaskExecution,
  options: { frozenArtifactInputs?: readonly ArtifactInputSnapshotItem[] } = {}
): {
  artifacts: InputArtifact[]
  videos: Asset[]
  inputs: InputArtifactDescriptor[]
  references: WorkspacePromptReferenceTrace[]
  readChunk: (artifactId: string, offset?: number, maxBytes?: number) => InputChunk
  readChunkAsync: (artifactId: string, offset?: number, maxBytes?: number) => Promise<InputChunk>
  assertCurrent: () => void
} {
  const preflight = preflightArtifactInputs(
    store,
    { projectId: task.projectId, parentTaskId: task.parentTaskId, taskId: task.id ?? null },
    execution,
    options
  )
  const firstIssue = preflight.issues[0]
  if (firstIssue) {
    throw new ArtifactInputError(firstIssue.code, firstIssue.reason, {
      artifactId: firstIssue.artifactId,
      remediation: firstIssue.remediation
    })
  }
  const workspace = preflight.mode === 'workspace'
  const descriptors = [...preflight.selected]
  const reviewAssets = task.id ? reviewInputAssets(store, task.id) : []
  if (task.id && store.getTask(task.id)?.reviewTarget && reviewAssets.length === 0) {
    throw new ArtifactInputError('INPUT_SHARE_DENIED', '当前质检实例没有可用的候选读取授权，停止派发')
  }
  const reviewIds = new Set(reviewAssets.map((asset) => asset.id))
  for (const asset of reviewAssets) {
    if (descriptors.some((descriptor) => descriptor.id === asset.id)) {
      throw new ArtifactInputError('INPUT_SHARE_DENIED', `候选 ${asset.id} 不能同时冒充已验收下游输入与质检候选`)
    }
    if (!workspace && !TEXT_INPUT_KINDS.has(asset.kind)) {
      throw new ArtifactInputError(INPUT_ERROR_CODES.unsupportedKind, `推理模式不能读取候选 ${asset.id} 的 ${asset.kind} 内容，请使用受控工作区`)
    }
    descriptors.push({
      id: asset.id,
      kind: asset.kind,
      version: asset.versionNo,
      sha256: asset.sha256,
      byteLength: statSync(asset.filePath).size,
      source: 'review_candidate'
    })
  }
  if (descriptors.length > MAX_INPUT_FILES) {
    throw new ArtifactInputError(INPUT_ERROR_CODES.limitExceeded, `质检候选与普通输入合计 ${descriptors.length} 个，超过 ${MAX_INPUT_FILES} 个上限`)
  }
  const frozenIds = new Set((options.frozenArtifactInputs ?? []).map((item) => item.artifactId))
  const frozenByArtifactId = new Map((options.frozenArtifactInputs ?? []).map((item) => [item.artifactId, item]))
  const descriptorById = new Map(descriptors.map((descriptor) => [descriptor.id, descriptor]))
  const assets = new Map(preflight.videos.map((asset) => [asset.id, asset]))
  for (const asset of reviewAssets) assets.set(asset.id, asset)
  for (const descriptor of descriptors) {
    const asset = store.getAsset(descriptor.id)
    if (!asset) {
      throw new ArtifactInputError(INPUT_ERROR_CODES.notAccepted, `输入产物 ${descriptor.id} 不存在`, {
        artifactId: descriptor.id
      })
    }
    assets.set(asset.id, asset)
  }

  const references: WorkspacePromptReferenceTrace[] = []
  for (const omitted of preflight.omitted) {
    references.push({
      kind: 'artifact',
      id: omitted.id,
      version: String(omitted.version),
      status: 'omitted',
      source: omitted.source,
      contentHash: omitted.sha256,
      delivery: 'omitted'
    })
  }

  const artifacts: InputArtifact[] = []
  let remaining = MAX_INPUT_BYTES
  for (const descriptor of descriptors) {
    const asset = assets.get(descriptor.id)!
    if (workspace) {
      // Hash the complete file for integrity, but do not load its body into the
      // prompt or even into the in-memory artifact list.
      const checked = hashInput(asset)
      if (checked.sha256 !== asset.sha256) {
        throw new ArtifactInputError(
          INPUT_ERROR_CODES.contentInvalid,
          `输入产物 ${asset.id} 的文件哈希已改变，请重新登记或规划`,
          { artifactId: asset.id }
        )
      }
      references.push({
        kind: 'artifact',
        id: asset.id,
        version: String(asset.versionNo),
        status: 'indexed',
        source: descriptor.source,
        contentHash: asset.sha256,
        delivery: 'indexed',
        byteLength: checked.size
      })
      continue
    }

    const bytes = readInput(asset, remaining)
    remaining -= bytes.length
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (sha256 !== asset.sha256) {
      throw new ArtifactInputError(
        INPUT_ERROR_CODES.contentInvalid,
        `输入产物 ${asset.id} 的文件哈希已改变，请重新登记或规划`,
        { artifactId: asset.id }
      )
    }
    const content = decodeText(bytes, asset.id)
    validateTextFormat(asset, content)
    artifacts.push({
      id: asset.id,
      kind: asset.kind,
      version: asset.versionNo,
      sha256,
      content,
      byteLength: bytes.length,
      source: descriptor.source
    })
    references.push({
      kind: 'artifact',
      id: asset.id,
      version: String(asset.versionNo),
      status: 'included',
      source: descriptor.source,
      contentHash: sha256,
      sentHash: sha256,
      sentChars: content.length,
      delivery: 'sent',
      byteLength: bytes.length
    })
  }

  const inspectCurrent = (id: string): Asset => {
    const existing = assets.get(id)
    if (!existing) {
      throw new ArtifactInputError(INPUT_ERROR_CODES.notAccepted, `输入产物 ${id} 不在本任务输入清单中`, {
        artifactId: id
      })
    }
    const current = store.getAsset(id)
    if (!current) {
      throw new ArtifactInputError(INPUT_ERROR_CODES.notAccepted, `输入产物 ${id} 已不存在`, {
        artifactId: id
      })
    }
    if (reviewIds.has(id)) {
      assertReviewCandidateReadAllowed(store, task.id!, id)
    } else if (!frozenIds.has(id)) {
      const rejection = acceptedArtifactRejectionReason(store, task.projectId, current)
      if (rejection) {
        throw new ArtifactInputError(
          INPUT_ERROR_CODES.notAccepted,
          `输入产物 ${id} 的验收状态已发生变化（${rejection}），请重新规划`,
          { artifactId: id, remediation: '重新确认上游验收状态与输入版本后再执行。' }
        )
      }
    } else {
      const frozen = frozenByArtifactId.get(id)
      const fullTask = task.id ? store.getTask(task.id) : null
      if (frozen && fullTask) {
        const shareFailure = frozenArtifactInputShareRejectionReason(store, fullTask, frozen)
        if (shareFailure) {
          throw new ArtifactInputError('INPUT_SHARE_DENIED', shareFailure, {
            artifactId: id,
            remediation: '停止本次读取并重新申请共享授权，或由 CEO 重新确认输入交接。'
          })
        }
      }
    }
    if (current.versionNo !== existing.versionNo || current.sha256 !== existing.sha256 ||
        current.filePath !== existing.filePath) {
      throw new ArtifactInputError(
        INPUT_ERROR_CODES.changed,
        `输入产物 ${id} 在运行期间发生变化，请重新执行`,
        { artifactId: id }
      )
    }
    return current
  }

  const readChunk = (artifactId: string, offset = 0, maxBytes = DEFAULT_INPUT_CHUNK_BYTES): InputChunk => {
    const descriptor = descriptorById.get(artifactId)
    if (!descriptor) {
      throw new ArtifactInputError(
        INPUT_ERROR_CODES.notAccepted,
        `输入产物 ${artifactId} 不在本任务已验收输入清单中`,
        { artifactId, recoverable: true }
      )
    }
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new ArtifactInputError(INPUT_ERROR_CODES.readInvalid, 'offset 必须是非负安全整数', {
        artifactId,
        recoverable: true
      })
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new ArtifactInputError(INPUT_ERROR_CODES.readInvalid, 'maxBytes 必须是正整数', {
        artifactId,
        recoverable: true
      })
    }
    const appliedMaxBytes = Math.min(maxBytes, MAX_INPUT_CHUNK_BYTES)
    const asset = inspectCurrent(artifactId)
    const opened = openRegularInput(asset)
    try {
      if (opened.size !== descriptor.byteLength) {
        throw new ArtifactInputError(
          INPUT_ERROR_CODES.changed,
          `输入产物 ${artifactId} 在运行期间发生变化，请重新执行`,
          { artifactId }
        )
      }
      if (offset > opened.size) {
        throw new ArtifactInputError(
          INPUT_ERROR_CODES.readOutOfRange,
          `offset ${offset} 超出输入产物 ${artifactId} 的总字节数 ${opened.size}`,
          { artifactId, recoverable: true }
        )
      }

      // Verify the complete file on every read, not just the requested slice.
      const fullHash = createHash('sha256')
      const hashBuffer = Buffer.allocUnsafe(64 * 1024)
      let hashPosition = 0
      while (hashPosition < opened.size) {
        const read = readSync(
          opened.fd,
          hashBuffer,
          0,
          Math.min(hashBuffer.length, opened.size - hashPosition),
          hashPosition
        )
        if (!read) break
        fullHash.update(hashBuffer.subarray(0, read))
        hashPosition += read
      }
      const actualFullSha = fullHash.digest('hex')
      if (hashPosition !== opened.size || actualFullSha !== asset.sha256) {
        throw new ArtifactInputError(
          INPUT_ERROR_CODES.changed,
          `输入产物 ${artifactId} 在运行期间发生变化，请重新执行`,
          { artifactId }
        )
      }

      const requested = Math.min(appliedMaxBytes, opened.size - offset)
      const buffer = Buffer.alloc(requested)
      let readTotal = 0
      while (readTotal < requested) {
        const read = readSync(opened.fd, buffer, readTotal, requested - readTotal, offset + readTotal)
        if (!read) break
        readTotal += read
      }
      if (readTotal !== requested) {
        throw new ArtifactInputError(
          INPUT_ERROR_CODES.changed,
          `输入产物 ${artifactId} 在读取期间发生变化`,
          { artifactId }
        )
      }
      let bytes = buffer.subarray(0, readTotal)
      let content = ''
      let decoderError: unknown = null
      const end = offset + readTotal
      for (let trim = 0; trim <= Math.min(3, bytes.length); trim++) {
        const candidate = bytes.subarray(0, bytes.length - trim)
        try {
          content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(candidate)
          bytes = candidate
          decoderError = null
          break
        } catch (error) {
          decoderError = error
          // Only trim incomplete UTF-8 code points at a non-EOF chunk boundary.
          if (end >= opened.size) break
        }
      }
      if (decoderError !== null || (bytes.length === 0 && requested > 0)) {
        throw new ArtifactInputError(
          INPUT_ERROR_CODES.contentInvalid,
          bytes.length === 0 && end < opened.size
            ? `输入产物 ${artifactId} 的 maxBytes 太小，无法包含一个完整 UTF-8 字符`
            : `输入产物 ${artifactId} 不是可读的 UTF-8 文本`,
          { artifactId, cause: decoderError, recoverable: bytes.length === 0 && end < opened.size }
        )
      }
      if (content.includes(String.fromCharCode(0))) {
        throw new ArtifactInputError(
          INPUT_ERROR_CODES.contentInvalid,
          `输入产物 ${artifactId} 不包含可用文本`,
          { artifactId }
        )
      }
      const after = fstatSync(opened.fd)
      if (after.size !== opened.size) {
        throw new ArtifactInputError(
          INPUT_ERROR_CODES.changed,
          `输入产物 ${artifactId} 在读取期间发生变化`,
          { artifactId }
        )
      }
      return {
        artifactId,
        offset,
        size: bytes.length,
        nextOffset: offset + bytes.length,
        totalBytes: opened.size,
        eof: offset + bytes.length >= opened.size,
        content,
        sha256: asset.sha256,
        chunkSha256: createHash('sha256').update(bytes).digest('hex')
      }
    } finally {
      closeSync(opened.fd)
    }
  }

  const readChunkAsync = async (
    artifactId: string,
    offset = 0,
    maxBytes = DEFAULT_INPUT_CHUNK_BYTES
  ): Promise<InputChunk> => {
    const descriptor = descriptorById.get(artifactId)
    if (!descriptor) {
      throw new ArtifactInputError(
        INPUT_ERROR_CODES.notAccepted,
        `输入产物 ${artifactId} 不在本任务已验收输入清单中`,
        { artifactId, recoverable: true }
      )
    }
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new ArtifactInputError(INPUT_ERROR_CODES.readInvalid, 'offset 必须是非负安全整数', {
        artifactId,
        recoverable: true
      })
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new ArtifactInputError(INPUT_ERROR_CODES.readInvalid, 'maxBytes 必须是正整数', {
        artifactId,
        recoverable: true
      })
    }
    const appliedMaxBytes = Math.min(maxBytes, MAX_INPUT_CHUNK_BYTES)
    const asset = inspectCurrent(artifactId)
    let handle: Awaited<ReturnType<typeof openAsync>> | undefined
    try {
      try {
        handle = await openAsync(
          asset.filePath,
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
        )
      } catch (error) {
        throw new ArtifactInputError(
          INPUT_ERROR_CODES.fileUnreadable,
          `输入产物 ${asset.id} 的文件缺失或不可读`,
          { artifactId: asset.id, cause: error }
        )
      }
      const stat = await handle.stat()
      if (!stat.isFile()) {
        throw new ArtifactInputError(
          INPUT_ERROR_CODES.fileUnreadable,
          `输入产物 ${asset.id} 的文件缺失或不可读`,
          { artifactId: asset.id }
        )
      }
      if (stat.size !== descriptor.byteLength) {
        throw new ArtifactInputError(
          INPUT_ERROR_CODES.changed,
          `输入产物 ${artifactId} 在运行期间发生变化，请重新执行`,
          { artifactId }
        )
      }
      if (offset > stat.size) {
        throw new ArtifactInputError(
          INPUT_ERROR_CODES.readOutOfRange,
          `offset ${offset} 超出输入产物 ${artifactId} 的总字节数 ${stat.size}`,
          { artifactId, recoverable: true }
        )
      }

      // Verify the complete file on every read, not just the requested slice.
      const fullHash = createHash('sha256')
      const hashBuffer = Buffer.allocUnsafe(64 * 1024)
      let hashPosition = 0
      while (hashPosition < stat.size) {
        const { bytesRead } = await handle.read(
          hashBuffer,
          0,
          Math.min(hashBuffer.length, stat.size - hashPosition),
          hashPosition
        )
        if (!bytesRead) break
        fullHash.update(hashBuffer.subarray(0, bytesRead))
        hashPosition += bytesRead
      }
      const actualFullSha = fullHash.digest('hex')
      if (hashPosition !== stat.size || actualFullSha !== asset.sha256) {
        throw new ArtifactInputError(
          INPUT_ERROR_CODES.changed,
          `输入产物 ${artifactId} 在运行期间发生变化，请重新执行`,
          { artifactId }
        )
      }

      const requested = Math.min(appliedMaxBytes, stat.size - offset)
      const buffer = Buffer.alloc(requested)
      let readTotal = 0
      while (readTotal < requested) {
        const { bytesRead } = await handle.read(
          buffer,
          readTotal,
          requested - readTotal,
          offset + readTotal
        )
        if (!bytesRead) break
        readTotal += bytesRead
      }
      if (readTotal !== requested) {
        throw new ArtifactInputError(
          INPUT_ERROR_CODES.changed,
          `输入产物 ${artifactId} 在读取期间发生变化，请重新执行`,
          { artifactId }
        )
      }
      let bytes = buffer.subarray(0, readTotal)
      let content = ''
      let decoderError: unknown = null
      const end = offset + readTotal
      for (let trim = 0; trim <= Math.min(3, bytes.length); trim++) {
        const candidate = bytes.subarray(0, bytes.length - trim)
        try {
          content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(candidate)
          bytes = candidate
          decoderError = null
          break
        } catch (error) {
          decoderError = error
          // Only trim incomplete UTF-8 code points at a non-EOF chunk boundary.
          if (end >= stat.size) break
        }
      }
      if (decoderError !== null || (bytes.length === 0 && requested > 0)) {
        throw new ArtifactInputError(
          INPUT_ERROR_CODES.contentInvalid,
          bytes.length === 0 && end < stat.size
            ? `输入产物 ${artifactId} 的 maxBytes 太小，无法包含一个完整 UTF-8 字符`
            : `输入产物 ${artifactId} 不是可读的 UTF-8 文本`,
          { artifactId, cause: decoderError, recoverable: bytes.length === 0 && end < stat.size }
        )
      }
      if (content.includes(String.fromCharCode(0))) {
        throw new ArtifactInputError(
          INPUT_ERROR_CODES.contentInvalid,
          `输入产物 ${artifactId} 不包含可用文本`,
          { artifactId }
        )
      }
      const after = await handle.stat()
      if (after.size !== stat.size) {
        throw new ArtifactInputError(
          INPUT_ERROR_CODES.changed,
          `输入产物 ${artifactId} 在读取期间发生变化，请重新执行`,
          { artifactId }
        )
      }
      return {
        artifactId,
        offset,
        size: bytes.length,
        nextOffset: offset + bytes.length,
        totalBytes: stat.size,
        eof: offset + bytes.length >= stat.size,
        content,
        sha256: asset.sha256,
        chunkSha256: createHash('sha256').update(bytes).digest('hex')
      }
    } finally {
      if (handle) {
        try {
          await handle.close()
        } catch {
          // ignore close failure while translating the original error
        }
      }
    }
  }

  return {
    artifacts,
    videos: preflight.videos,
    inputs: descriptors,
    references,
    readChunk,
    readChunkAsync,
    assertCurrent: () => {
      for (const video of preflight.videos) inspectCurrent(video.id)
      for (const descriptor of descriptors) {
        const current = inspectCurrent(descriptor.id)
        const checked = workspace ? hashInput(current) : null
        if (checked ? checked.sha256 !== descriptor.sha256 : (
          createHash('sha256').update(readInput(current, MAX_INPUT_BYTES)).digest('hex') !== descriptor.sha256
        )) {
          throw new ArtifactInputError(
            INPUT_ERROR_CODES.changed,
            `输入产物 ${descriptor.id} 在运行期间发生变化，请重新执行`,
            { artifactId: descriptor.id }
          )
        }
      }
    }
  }
}
