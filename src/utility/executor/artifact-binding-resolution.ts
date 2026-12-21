import type { Asset, Task, TaskExecution } from '../../shared/contracts'
import {
  orderedPlanArtifactBindings,
  type PlanArtifactBindings,
  type ResolvedArtifactBinding
} from '../../shared/artifact-bindings'
import { acceptedArtifactRejectionReason } from '../acceptance/accepted-artifact'
import { placeholderShotIdsOf } from '../acceptance/content-acceptance'
import { getWorkOrderTaskLink } from '../db/work-orders'
import {
  getWorkerArtifactShare,
  listWorkerArtifactShares,
  listWorkerScopes,
  shareWorkerArtifact
} from '../db/worker-collaboration'
import { candidateRunArtifactInputSnapshot } from '../db/artifact-input-snapshots'
import { nowIso } from '../db/store-shared'
import type { AdeStore } from '../db/store'

export const ARTIFACT_BINDING_ERRORS = {
  invalid: 'ARTIFACT_BINDING_INVALID',
  stale: 'INPUT_VERSION_STALE',
  shareDenied: 'INPUT_SHARE_DENIED',
  artifactMissing: 'INPUT_ARTIFACT_MISSING',
  unavailable: 'ARTIFACT_BINDING_UNAVAILABLE',
  ambiguous: 'ARTIFACT_BINDING_AMBIGUOUS'
} as const

export type ArtifactBindingErrorCode =
  (typeof ARTIFACT_BINDING_ERRORS)[keyof typeof ARTIFACT_BINDING_ERRORS]

export interface ArtifactInputSnapshotItem {
  readonly port: string
  readonly projectId: string
  readonly sourceTaskId: string
  readonly outputKey: string
  readonly artifactId: string
  readonly version: number
  readonly schema: string
  readonly sha256: string
  /** 领取时实际使用的 WorkerScope 产物共享授权；运行期间据此核对撤销/重新授权边界。 */
  readonly shareId?: string
}

export interface ArtifactBindingResolutionFailure {
  readonly ok: false
  readonly code: ArtifactBindingErrorCode
  readonly port: string | null
  readonly reason: string
}

export interface ArtifactBindingResolutionSuccess {
  readonly ok: true
  readonly bindings: ResolvedArtifactBinding[]
  readonly snapshots: ArtifactInputSnapshotItem[]
}

export type ArtifactBindingResolution = ArtifactBindingResolutionSuccess | ArtifactBindingResolutionFailure

function fail(
  code: ArtifactBindingErrorCode,
  reason: string,
  port: string | null = null
): ArtifactBindingResolutionFailure {
  return { ok: false, code, port, reason }
}

function metadataOutputKey(asset: Asset): string | null {
  try {
    const parsed = JSON.parse(asset.metadataJson || '{}') as { outputKey?: unknown }
    return typeof parsed.outputKey === 'string' && parsed.outputKey.trim() ? parsed.outputKey.trim() : null
  } catch {
    return null
  }
}

export function outputKeyForAsset(asset: Asset): string | null {
  const metadataKey = metadataOutputKey(asset)
  if (metadataKey) return metadataKey
  return null
}

function outputSpec(upstream: Task, outputKey: string) {
  return upstream.execution?.expectedOutputs.find((output) => output.key === outputKey) ?? null
}

/** 在当前已签收上游任务的产物中找到指定输出键的唯一可交接资产。 */
export function findAcceptedOutputAsset(
  store: AdeStore,
  upstream: Task,
  outputKey: string
): { ok: true; asset: Asset } | { ok: false; code: ArtifactBindingErrorCode; reason: string } {
  const spec = outputSpec(upstream, outputKey)
  if (!spec) {
    return { ok: false, code: ARTIFACT_BINDING_ERRORS.invalid, reason: `上游任务「${upstream.title}」没有声明输出「${outputKey}」` }
  }
  if (upstream.status !== 'done') {
    return { ok: false, code: ARTIFACT_BINDING_ERRORS.unavailable, reason: `上游任务「${upstream.title}」尚未签收（当前 ${upstream.status}）` }
  }
  const expectedKey = outputKey.trim()
  const candidates = store.listTaskArtifacts(upstream.id).filter((asset) => {
    if (asset.taskId !== upstream.id || asset.projectId !== upstream.projectId) return false
    const key = metadataOutputKey(asset)
    if (key) return key === expectedKey
    return upstream.execution?.expectedOutputs.length === 1 && asset.id === upstream.targetArtifactId
  })
  const accepted = candidates.filter((asset) => acceptedArtifactRejectionReason(store, upstream.projectId, asset) === null)
  if (accepted.length === 0) {
    if (candidates.length > 0) {
      const rejection = acceptedArtifactRejectionReason(store, upstream.projectId, candidates[0]!)
      return {
        ok: false,
        code: ARTIFACT_BINDING_ERRORS.unavailable,
        reason: `上游任务「${upstream.title}」的输出「${expectedKey}」不可交接（${rejection ?? '未通过验收'}）`
      }
    }
    return {
      ok: false,
      code: ARTIFACT_BINDING_ERRORS.artifactMissing,
      reason: `上游任务「${upstream.title}」没有可交接的输出「${expectedKey}」`
    }
  }
  const uniqueIds = [...new Set(accepted.map((asset) => asset.id))]
  if (uniqueIds.length !== 1) {
    return {
      ok: false,
      code: ARTIFACT_BINDING_ERRORS.ambiguous,
      reason: `上游任务「${upstream.title}」的输出「${expectedKey}」存在多个可交接候选（${uniqueIds.join('、')}），无法确定版本`
    }
  }
  return { ok: true, asset: accepted[0]! }
}

function formalShareLinkFailure(
  store: AdeStore,
  target: Task,
  upstream: Task,
  port: string
): ArtifactBindingResolutionFailure | null {
  const targetLink = getWorkOrderTaskLink(store, target.id)
  const sourceLink = getWorkOrderTaskLink(store, upstream.id)
  if (!targetLink || !sourceLink) {
    return fail(
      ARTIFACT_BINDING_ERRORS.shareDenied,
      `输入端口「${port}」是正式产物交接：上游「${upstream.title}」与下游「${target.title}」必须同属一个已确认工单和基线，并完成 WorkerScope 共享授权；请先补齐工单关联与授权`,
      port
    )
  }
  if (targetLink.orderId !== sourceLink.orderId || targetLink.baselineVersion !== sourceLink.baselineVersion) {
    return fail(
      ARTIFACT_BINDING_ERRORS.shareDenied,
      `输入端口「${port}」跨工单或跨基线：上游「${upstream.title}」与下游「${target.title}」不在同一工单基线`,
      port
    )
  }
  return null
}

/** 复用已有 WorkerArtifactShare 判据（撤销/版本/摘要/验收状态）核对正式产物交接授权。 */
function resolveBindingShare(
  store: AdeStore,
  target: Task,
  upstream: Task,
  asset: Asset,
  port: string
): { ok: true; shareId: string } | ArtifactBindingResolutionFailure {
  const linkFailure = formalShareLinkFailure(store, target, upstream, port)
  if (linkFailure) return linkFailure
  const sha = asset.sha256.trim().toLowerCase()
  const shares = listWorkerArtifactShares(store, { targetTaskId: target.id, artifactId: asset.id })
    .filter((share) =>
      share.sourceTaskId === upstream.id &&
      share.artifactVersionNo === asset.versionNo &&
      share.artifactSha256.trim().toLowerCase() === sha
    )
  const active = shares.find((share) => share.state === 'active')
  if (!active) {
    const latest = shares.find((share) => share.state === 'revoked') ?? shares.at(-1)
    const detail = latest?.stateReason ??
      (latest?.state === 'revoked' ? '共享已撤销' : '缺少有效的 WorkerScope 产物共享授权')
    return fail(
      ARTIFACT_BINDING_ERRORS.shareDenied,
      `输入端口「${port}」的共享授权无效：${detail}（${asset.id} → ${target.id}）`,
      port
    )
  }
  const sourceScope = listWorkerScopes(store, { taskId: upstream.id })
    .find((scope) => scope.id === active.sourceScopeId)
  if (!sourceScope || sourceScope.status === 'cancelled') {
    return fail(
      ARTIFACT_BINDING_ERRORS.shareDenied,
      `输入端口「${port}」的来源 WorkerScope 已取消，不能再读取共享产物 ${asset.id}`,
      port
    )
  }
  return { ok: true, shareId: active.id }
}

/** 已启动运行只认可领取快照记录的授权记录：撤销后即使重新授权，旧运行也不能自动继承新授权。 */
export function frozenArtifactInputShareRejectionReason(
  store: AdeStore,
  task: Task,
  snapshot: ArtifactInputSnapshotItem
): string | null {
  const upstream = store.getTask(snapshot.sourceTaskId)
  if (!upstream) return `输入端口「${snapshot.port}」的来源任务不存在`
  const linkFailure = formalShareLinkFailure(store, task, upstream, snapshot.port)
  if (linkFailure) return linkFailure.reason
  const share = snapshot.shareId
    ? getWorkerArtifactShare(store, snapshot.shareId)
    : listWorkerArtifactShares(store, { targetTaskId: task.id, artifactId: snapshot.artifactId })
        .find((candidate) =>
          candidate.sourceTaskId === snapshot.sourceTaskId &&
          candidate.artifactVersionNo === snapshot.version &&
          candidate.artifactSha256.trim().toLowerCase() === snapshot.sha256 &&
          candidate.status !== 'revoked'
        ) ?? null
  if (!share) {
    return `输入端口「${snapshot.port}」领取时记录的共享授权不存在或已被移除`
  }
  if (share.sourceTaskId !== snapshot.sourceTaskId || share.artifactId !== snapshot.artifactId ||
      share.artifactVersionNo !== snapshot.version ||
      share.artifactSha256.trim().toLowerCase() !== snapshot.sha256) {
    return `输入端口「${snapshot.port}」领取时记录的共享授权与输入版本不符`
  }
  if (share.status === 'revoked' || share.state === 'revoked') {
    return `输入端口「${snapshot.port}」的共享授权已在运行期间撤销（原授权 ${share.id} 不会被新授权替换）：${share.stateReason ?? '共享已撤销'}`
  }
  const sourceScope = listWorkerScopes(store, { taskId: snapshot.sourceTaskId })
    .find((scope) => scope.id === share.sourceScopeId)
  if (!sourceScope || sourceScope.status === 'cancelled') {
    return `输入端口「${snapshot.port}」的来源 WorkerScope 已取消`
  }
  return null
}

export function resolveTaskArtifactBindings(
  store: AdeStore,
  task: Task,
  execution: TaskExecution,
  options: { verifyApproved?: boolean } = {}
): ArtifactBindingResolution {
  const stored = execution.artifactBindings
  if (!stored || stored.length === 0) return { ok: true, bindings: [], snapshots: [] }
  const verifyApproved = options.verifyApproved !== false
  const snapshots: ArtifactInputSnapshotItem[] = []
  for (const binding of stored) {
    const upstream = store.getTask(binding.upstreamTaskId)
    if (!upstream || upstream.projectId !== task.projectId) {
      return fail(
        ARTIFACT_BINDING_ERRORS.invalid,
        `输入端口「${binding.port}」的上游任务不存在或不属于当前项目（${binding.upstreamTaskId}）`,
        binding.port
      )
    }
    if (upstream.id === task.id) {
      return fail(ARTIFACT_BINDING_ERRORS.invalid, `输入端口「${binding.port}」不能引用任务自己`, binding.port)
    }
    const resolved = findAcceptedOutputAsset(store, upstream, binding.outputKey)
    if (!resolved.ok) return fail(resolved.code, `输入端口「${binding.port}」：${resolved.reason}`, binding.port)
    const asset = resolved.asset
    const actualOutputKind = asset.kind === 'generated_video' ? 'video' : asset.kind
    if (actualOutputKind !== binding.expectedKind) {
      return fail(
        ARTIFACT_BINDING_ERRORS.invalid,
        `输入端口「${binding.port}」期望 ${binding.expectedKind}，上游输出「${binding.outputKey}」实际是 ${actualOutputKind}`,
        binding.port
      )
    }
    if (placeholderShotIdsOf(asset).length > 0) {
      return fail(
        ARTIFACT_BINDING_ERRORS.unavailable,
        `输入端口「${binding.port}」的上游输出「${binding.outputKey}」含占位镜头，不能交给下游`,
        binding.port
      )
    }
    if (verifyApproved && binding.approvedArtifactId) {
      const mismatched = asset.id !== binding.approvedArtifactId ||
        (binding.approvedVersion !== undefined && asset.versionNo !== binding.approvedVersion) ||
        (binding.approvedSha256 !== undefined && asset.sha256.trim().toLowerCase() !== binding.approvedSha256)
      if (mismatched) {
        return fail(
          ARTIFACT_BINDING_ERRORS.stale,
          `输入端口「${binding.port}」的上游「${upstream.title}」输出「${binding.outputKey}」已换版：计划确认的是 ${binding.approvedArtifactId} v${binding.approvedVersion ?? '?'}，当前是 ${asset.id} v${asset.versionNo}；请重新确认输入版本后再推进`,
          binding.port
        )
      }
    }
    const share = resolveBindingShare(store, task, upstream, asset, binding.port)
    if (!share.ok) return share
    snapshots.push({
      port: binding.port,
      projectId: task.projectId,
      sourceTaskId: upstream.id,
      outputKey: binding.outputKey,
      artifactId: asset.id,
      version: asset.versionNo,
      schema: asset.kind,
      sha256: asset.sha256.trim().toLowerCase(),
      shareId: share.shareId
    })
  }
  return { ok: true, bindings: stored, snapshots }
}

/**
 * 计划确认/补丁写入时把 taskKey 绑定解析为真实任务 ID；上游此时已完成就把当前已签收版本记为 approved 快照。
 * 上游尚未完成时不写 approved：首次领取时按当时唯一已签收输出冻结。
 */
/**
 * 上游签收时把当前已签收版本登记为未启动下游的 approved 快照（只在尚未批准过版本时写入）。
 * 这样上游之后再次换版时，旧的下游输入批准会失效并要求重新确认，而不会被静默换成新版本。
 */
export function freezeAcceptedArtifactBindingsForPendingDownstream(
  store: AdeStore,
  sourceTaskId: string
): string[] {
  const source = store.getTask(sourceTaskId)
  if (!source || source.status !== 'done') return []
  const updatedTaskIds: string[] = []
  for (const candidate of store.listTasks(source.projectId)) {
    if (candidate.status !== 'todo' || candidate.id === sourceTaskId) continue
    const bindings = candidate.execution?.artifactBindings
    if (!bindings?.length) continue
    let changed = false
    const nextBindings = bindings.map((binding) => {
      if (binding.upstreamTaskId !== sourceTaskId || binding.approvedArtifactId) return binding
      const resolved = findAcceptedOutputAsset(store, source, binding.outputKey)
      if (!resolved.ok) return binding
      const actualOutputKind = resolved.asset.kind === 'generated_video' ? 'video' : resolved.asset.kind
      if (actualOutputKind !== binding.expectedKind) return binding
      changed = true
      return {
        ...binding,
        approvedArtifactId: resolved.asset.id,
        approvedVersion: resolved.asset.versionNo,
        approvedSha256: resolved.asset.sha256.trim().toLowerCase()
      }
    })
    if (!changed || !candidate.execution) continue
    const nextExecution = { ...candidate.execution, artifactBindings: nextBindings }
    store.db
      .prepare('UPDATE tasks SET execution_json = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(nextExecution), nowIso(), candidate.id)
    updatedTaskIds.push(candidate.id)
  }
  return updatedTaskIds
}

/**
 * 绑定建立/确认时，对已经签收的上游在同工单同基线且存在 WorkerScope 的情况下补建共享授权。
 * 失败不会伪造共享；后续解析仍按 INPUT_SHARE_DENIED 如实阻塞。
 */
export function ensureArtifactBindingShares(store: AdeStore, taskId: string): string[] {
  const task = store.getTask(taskId)
  if (!task?.execution?.artifactBindings?.length) return []
  const targetLink = getWorkOrderTaskLink(store, task.id)
  if (!targetLink) return []
  const shared: string[] = []
  for (const binding of task.execution.artifactBindings) {
    const upstream = store.getTask(binding.upstreamTaskId)
    if (!upstream) continue
    const sourceLink = getWorkOrderTaskLink(store, upstream.id)
    if (!sourceLink || sourceLink.orderId !== targetLink.orderId ||
        sourceLink.baselineVersion !== targetLink.baselineVersion) continue
    const resolved = findAcceptedOutputAsset(store, upstream, binding.outputKey)
    if (!resolved.ok) continue
    const existingShares = listWorkerArtifactShares(store, {
      targetTaskId: task.id,
      artifactId: resolved.asset.id
    })
    // 已存在有效共享或曾被明确撤销的共享都不自动重建；撤销后的恢复必须由授权入口显式完成。
    if (existingShares.some((share) => share.state === 'active' || share.status === 'revoked')) continue
    const scopes = listWorkerScopes(store, { taskId: upstream.id }).filter((scope) =>
      scope.status !== 'cancelled' &&
      scope.orderId === targetLink.orderId &&
      scope.baselineVersion === targetLink.baselineVersion
    )
    const scope = [...scopes].reverse().find((candidate) => candidate.status === 'active') ?? scopes.at(-1)
    if (!scope) continue
    try {
      const result = shareWorkerArtifact(store, {
        sourceScopeId: scope.id,
        artifactId: resolved.asset.id,
        targetTaskId: task.id
      })
      if (result.created) shared.push(result.share.id)
    } catch {
      // 共享授权条件不满足时由 resolveTaskArtifactBindings 返回可操作原因，不在这里吞成成功。
    }
  }
  return shared
}

/** 工单关联或 WorkerScope 建立后，为项目里已具备条件的正式绑定补建共享；已撤销共享不会自动恢复。 */
export function ensureArtifactBindingSharesForProject(store: AdeStore, projectId: string): string[] {
  const created: string[] = []
  for (const task of store.listTasks(projectId)) {
    if (!task.execution?.artifactBindings?.length) continue
    created.push(...ensureArtifactBindingShares(store, task.id))
  }
  return created
}

/** 运行领取后上游换版：保留旧快照与费用，但旧运行不能作为最新输入组合签收。 */
export function taskInputSnapshotStalenessReason(store: AdeStore, task: Task): string | null {
  if (!task.execution?.artifactBindings?.length) return null
  const snapshot = candidateRunArtifactInputSnapshot(store, task)
  if (!snapshot) {
    return `INPUT_SNAPSHOT_MISSING：任务声明了正式输入绑定，但当前候选运行没有可核对的有序输入快照；不能签收`
  }
  if (snapshot.taskId !== task.id) {
    return `INPUT_SNAPSHOT_MISMATCH：候选运行快照属于其他任务（${snapshot.taskId}），不能用于当前签收`
  }
  const resolved = resolveTaskArtifactBindings(store, task, task.execution, { verifyApproved: false })
  if (!resolved.ok) return `${resolved.code}：${resolved.reason}`
  if (JSON.stringify(resolved.snapshots) !== JSON.stringify(snapshot.items)) {
    return `INPUT_VERSION_STALE：输入端口快照已过期（任务 ${task.id} 运行领取后上游产物已换版或共享状态变化），旧快照不能作为新组合签收；请重新执行或开新修订`
  }
  return null
}

export function resolvePlanArtifactBindingsForConfirmation(
  store: AdeStore,
  projectId: string,
  planBindings: PlanArtifactBindings | undefined,
  taskIdByKey: ReadonlyMap<string, string>
): { ok: true; bindings: ResolvedArtifactBinding[] } | { ok: false; code: string; reason: string } {
  const bindings: ResolvedArtifactBinding[] = []
  for (const { port, binding } of orderedPlanArtifactBindings(planBindings)) {
    const upstreamTaskId = taskIdByKey.get(binding.taskKey)
    if (!upstreamTaskId) {
      return { ok: false, code: ARTIFACT_BINDING_ERRORS.invalid, reason: `输入端口「${port}」引用的上游任务 key「${binding.taskKey}」尚未创建` }
    }
    const upstream = store.getTask(upstreamTaskId)
    if (!upstream || upstream.projectId !== projectId) {
      return { ok: false, code: ARTIFACT_BINDING_ERRORS.invalid, reason: `输入端口「${port}」的上游任务不存在或不属于当前项目` }
    }
    const spec = outputSpec(upstream, binding.outputKey)
    if (!spec) {
      return { ok: false, code: ARTIFACT_BINDING_ERRORS.invalid, reason: `上游任务「${upstream.title}」没有声明输出「${binding.outputKey}」` }
    }
    let approved: { artifactId: string; version: number; sha256: string } | undefined
    if (upstream.status === 'done') {
      const resolved = findAcceptedOutputAsset(store, upstream, binding.outputKey)
      if (resolved.ok) {
        approved = {
          artifactId: resolved.asset.id,
          version: resolved.asset.versionNo,
          sha256: resolved.asset.sha256.trim().toLowerCase()
        }
      }
    }
    bindings.push({
      port,
      upstreamTaskId,
      outputKey: binding.outputKey,
      expectedKind: spec.kind,
      ...(approved ? {
        approvedArtifactId: approved.artifactId,
        approvedVersion: approved.version,
        approvedSha256: approved.sha256
      } : {})
    })
  }
  return { ok: true, bindings }
}
