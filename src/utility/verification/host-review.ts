import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { BROWSER_INTERACTION_CAPABILITIES, RESEARCH_BROWSER_CAPABILITIES } from '../../shared/browser-harness'
import type { BrowserGrant } from '../../shared/browser-harness'
import type { AgentRun, Task } from '../../shared/contracts'
import { REVIEW_EVIDENCE_OUTPUT_KEY, REVIEW_REPORT_OUTPUT_KEY, type ReviewFeatureMapBinding } from '../../shared/review-quality'
import { isLoopbackVerificationOrigin } from '../../shared/verification-evidence'
import { createBrowserResearchGrant, requireBrowserResearchGrant, revokeBrowserGrant } from '../browser/browser-client'
import { findConfirmedPlanForTask } from '../db/manager-state'
import type { AdeStore } from '../db/store'
import { nowIso, withTransaction } from '../db/store-shared'
import { getLatestTaskExecutionAuthorization, hasActiveTaskExecutionAuthorization } from '../db/task-execution-authorizations'
import { assertCurrentHostReviewCandidate, type ReviewCandidateArtifact } from '../db/task-quality'
import { getWorkerScope } from '../db/worker-collaboration'
import { createAbortError } from '../runtime/run-controller'
import { resolvePinnedFeatureMap } from './feature-map'
import { registerFeatureVerificationReview, runPlaywrightFeatureVerification } from './playwright-adapter'
import { isKnownSyntheticSiteOrigin } from './synthetic-site'
import { reserveStaticCandidate, readStaticCandidateEvidence, trustedChromiumExecutable, type StaticCandidateReservation } from './static-candidate-provisioner'

export interface CandidateVerificationBinding {
  projectId: string
  accountTrackId: string | null
  reviewTaskId: string
  instanceId: string
  reviewRunId: string
  reviewerSessionId: string | null
  reviewerScopeId: string
  confirmationId: string
  targetTaskId: string
  targetRunId: string | null
  targetRevision: number
  candidateArtifactId: string
  candidateVersionNo: number
  candidateRef: string
  artifactsSha256: string
  artifacts: ReviewCandidateArtifact[]
  definition: ReviewFeatureMapBinding
  checkIds: string[]
  origin: string
}

export interface RunningCandidateProvisioning {
  id: string
  binding: CandidateVerificationBinding
  expiresAt: string
}

export interface HostFeatureVerificationDependencies {
  /**
   * Read an existing host-managed reservation. The provisioner must own the listener
   * exclusively for this reservation and verify the bytes actually served are from
   * the bound artifact bundle. Return null on expiry, revocation, replacement, or
   * unknown provenance. This call only reads host state and must never start an app,
   * probe a URL, or accept a model/fixture assertion as proof.
   */
  lookupRunningCandidate(binding: CandidateVerificationBinding): RunningCandidateProvisioning | null
  run?: typeof runPlaywrightFeatureVerification
}

const inFlight = new WeakMap<AdeStore, Set<string>>()

export async function executeHostFeatureReview(input: {
  store: AdeStore
  task: Task
  run: AgentRun
  signal: AbortSignal
  runWorkDir: string
  dependencies?: HostFeatureVerificationDependencies
  assertLease: () => void
  worker?: { scopeId: string; workerId: string; collaborationScopeId: string }
}): Promise<{ task: Task; run: AgentRun }> {
  const { store, task, run, signal, dependencies } = input
  const assertCurrent = () => {
    if (signal.aborted) throw createAbortError('Host feature verification cancelled')
    input.assertLease()
    const reviewer = store.getTask(task.id)
    const activeRun = store.getAgentRun(run.id)
    if (!reviewer || reviewer.status !== 'running' || reviewer.projectId !== task.projectId ||
        reviewer.accountTrackId !== task.accountTrackId || !isDeepStrictEqual(reviewer.execution, task.execution) ||
        !isDeepStrictEqual(reviewer.reviewTarget, task.reviewTarget) ||
        activeRun?.status !== 'running' || activeRun.stopBlockedReason ||
        activeRun.taskId !== reviewer.id || activeRun.projectId !== reviewer.projectId) {
      throw new Error('REVIEW_TARGET_STALE：宿主质检任务、运行或契约已变化')
    }
    const auth = getLatestTaskExecutionAuthorization(store, reviewer.projectId, reviewer.id)
    const confirmationId = auth
      ? ((auth.grantedBy === 'ceo' || auth.grantedBy === 'plan_confirmation') && !auth.revokedAt &&
          hasActiveTaskExecutionAuthorization(store, reviewer.projectId, reviewer.id) ? auth.id : null)
      : confirmedPlanId(store, reviewer)
    const origins = reviewer.execution?.browserResearch?.allowedOrigins
    const origin = origins?.[0]
    if (!confirmationId || reviewer.execution?.runtimeMode !== 'workspace' ||
        reviewer.execution.browserResearch?.allowInteractionTest !== true ||
        process.env.ADE_BROWSER_RESEARCH_ALLOW_PRIVATE !== '1' ||
        (reviewer.accountTrackId && store.getAccountTrack(reviewer.accountTrackId)?.projectId !== reviewer.projectId) ||
        origins?.length !== 1 || !origin || !isLoopbackVerificationOrigin(origin) ||
        new URL(origin).origin !== origin) {
      throw new Error('FEATURE_VERIFICATION_AUTH_REQUIRED：需要已确认且开启交互测试的任务，以及恰好一个已授权环回 origin')
    }
    const definition = reviewer.reviewTarget?.featureMap
    if (!definition?.sourcePath) throw new Error('REVIEW_TARGET_STALE：宿主验证需要精确的功能映射来源绑定')
    const outputs = reviewer.execution.expectedOutputs
    if (!outputs.some((output) => output.key === REVIEW_REPORT_OUTPUT_KEY && output.kind === 'structured_data' && output.required) ||
        !outputs.some((output) => output.key === REVIEW_EVIDENCE_OUTPUT_KEY && output.kind === 'document' && output.required) ||
        outputs.some((output) => output.required &&
          output.key !== REVIEW_REPORT_OUTPUT_KEY && output.key !== REVIEW_EVIDENCE_OUTPUT_KEY)) {
      throw new Error('FEATURE_VERIFICATION_CONTRACT_INVALID：宿主质检只能交付 review_report 与 review_evidence')
    }
    const pinned = resolvePinnedFeatureMap(store, reviewer.projectId, definition, reviewer.reviewTarget?.checkIds)
    if (!pinned.ok) throw new Error(`REVIEW_TARGET_STALE：${pinned.reason}`)
    const instance = assertCurrentHostReviewCandidate(store, reviewer, run.id)
    const scope = input.worker && getWorkerScope(store, input.worker.scopeId)
    if (!scope || scope.status !== 'active' || scope.runId !== run.id ||
        scope.taskId !== reviewer.id || scope.projectId !== reviewer.projectId ||
        scope.workerId !== input.worker?.workerId || scope.orderId !== input.worker?.collaborationScopeId) {
      throw new Error('REVIEWER_NOT_INDEPENDENT：宿主验证需要当前运行持有有效的独立 WorkerScope')
    }
    if (instance.reportArtifactId || store.listTaskArtifacts(task.id).some((asset) => asset.runId === run.id)) {
      throw new Error('REVIEW_REPORT_ALREADY_REGISTERED：当前质检运行已有交付产物')
    }
    const binding: CandidateVerificationBinding = {
      projectId: reviewer.projectId,
      accountTrackId: reviewer.accountTrackId,
      reviewTaskId: reviewer.id,
      instanceId: instance.id,
      reviewRunId: run.id,
      reviewerSessionId: instance.reviewerSessionId,
      reviewerScopeId: scope.id,
      confirmationId,
      targetTaskId: instance.targetTaskId,
      targetRunId: instance.targetRunId,
      targetRevision: instance.targetRevision,
      candidateArtifactId: instance.candidateArtifactId,
      candidateVersionNo: instance.candidateVersionNo,
      candidateRef: instance.candidateRef,
      artifactsSha256: instance.artifactsSha256,
      artifacts: instance.artifacts,
      definition,
      checkIds: pinned.matchedChecks.map((check) => check.id),
      origin
    }
    return { binding, map: pinned.map }
  }

  const runs = inFlight.get(store) ?? new Set<string>()
  inFlight.set(store, runs)
  if (runs.has(run.id)) throw new Error('REVIEW_REPORT_ALREADY_REGISTERED：宿主验证已在进行中')
  runs.add(run.id)

  let staticReservation: StaticCandidateReservation | undefined
  let grant: BrowserGrant | undefined
  let release: Promise<void> | undefined
  let outputDir: string | undefined
  let committed = false
  const revoke = () => {
    if (grant) release ??= revokeBrowserGrant(grant.id, signal.aborted ? 'run_stopped' : 'run_finished')
      .catch(() => undefined)
    return release
  }
  const onAbort = () => { void revoke() }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    const { binding, map } = assertCurrent()
    if (map.candidateProvisioning?.kind === 'single_html_artifact') {
      staticReservation = await reserveStaticCandidate(store, binding, signal)
    }
    const readProvisioning = () => {
      if (!isDeepStrictEqual(assertCurrent().binding, binding)) {
        throw new Error('REVIEW_TARGET_STALE：宿主验证绑定已变化')
      }
      const proof = staticReservation
        ? staticReservation.lookup(structuredClone(binding))
        : dependencies?.lookupRunningCandidate(structuredClone(binding))
      if (!proof?.id?.trim() || !(Date.parse(proof.expiresAt) > Date.now()) ||
          !isDeepStrictEqual(proof.binding, binding) || isKnownSyntheticSiteOrigin(binding.origin)) {
        throw new Error('FEATURE_VERIFICATION_PROVISIONING_REQUIRED：宿主须证明当前候选产物正在授权环回来源运行')
      }
      return proof.id
    }
    const provisioningId = readProvisioning()
    const allowedCapabilities = [...RESEARCH_BROWSER_CAPABILITIES, ...BROWSER_INTERACTION_CAPABILITIES]
    const scope = input.worker
      ? { workerId: input.worker.workerId, scopeId: input.worker.scopeId,
          contextScopeId: `work_order:${input.worker.collaborationScopeId}` }
      : {}
    grant = await createBrowserResearchGrant({
      projectId: binding.projectId, taskId: binding.reviewTaskId, runId: binding.reviewRunId,
      allowedOrigins: [binding.origin], allowedCapabilities, ttlMs: 30 * 60_000,
      ...scope
    })
    const assertGrant = (live: BrowserGrant) => {
      if (!live.id || live.id !== grant?.id || live.kind !== 'research' ||
          live.projectId !== binding.projectId || live.taskId !== binding.reviewTaskId ||
          live.runId !== binding.reviewRunId || (live.accountTrackId ?? null) !== binding.accountTrackId ||
          live.scopeId !== scope.scopeId || live.contextScopeId !== scope.contextScopeId ||
          (input.worker && live.workerId !== input.worker.workerId) ||
          !(Date.parse(live.expiresAt) > Date.now()) ||
          !isDeepStrictEqual(live.allowedOrigins, [binding.origin]) ||
          !isDeepStrictEqual([...live.allowedCapabilities].sort(), [...allowedCapabilities].sort())) {
        throw new Error('FEATURE_VERIFICATION_AUTH_REQUIRED：宿主浏览器 Grant 与当前运行和来源不匹配')
      }
    }
    const assertProvisioning = () => {
      if (readProvisioning() !== provisioningId) {
        throw new Error('FEATURE_VERIFICATION_PROVISIONING_REQUIRED：运行候选的供给凭证已变化')
      }
    }
    assertProvisioning()
    assertGrant(grant)
    let fenceFailure: { error: unknown } | undefined
    const beforeBrowserAction = async () => {
      if (fenceFailure) throw fenceFailure.error
      try {
        assertProvisioning()
        const live = await requireBrowserResearchGrant(grant!.id)
        assertGrant(live)
        assertProvisioning()
      } catch (error) {
        fenceFailure = { error }
        throw error
      }
    }
    await beforeBrowserAction()
    outputDir = mkdtempSync(join(input.runWorkDir, 'feature-verification-'))
    const staticHostBinding = staticReservation ? readStaticCandidateEvidence(staticReservation) : null
    if (staticReservation && !staticHostBinding) throw new Error('FEATURE_VERIFICATION_PROVISIONING_REQUIRED：静态候选租约已失效')
    const verification = await (staticReservation ? runPlaywrightFeatureVerification : (dependencies?.run ?? runPlaywrightFeatureVerification))({
      featureMap: map, checkIds: binding.checkIds, candidateRef: binding.candidateRef,
      baseUrl: binding.origin, targetKind: 'app_candidate', outputDir, signal, beforeBrowserAction,
      ...(staticHostBinding ? { staticHostBinding, executablePath: trustedChromiumExecutable() } : {})
    })
    await beforeBrowserAction()
    const result = withTransaction(store, () => {
      assertProvisioning()
      const registered = registerFeatureVerificationReview(store, {
        reviewTaskId: task.id, runId: run.id, verification,
        provisioning: { id: provisioningId, instanceId: binding.instanceId, origin: binding.origin },
        ...(staticReservation ? { staticReservation } : {})
      })
      const summary = `宿主功能验证：${registered.instance.verdict}。等待 D5 验收。`
      store.updateTask({ taskId: task.id, targetArtifactId: registered.reportAsset.id, blockedReason: null, actor: task.agentRole })
      const finalRun = store.updateAgentRun(run.id, { status: 'succeeded', summary, finishedAt: nowIso() })
      const finalTask = store.transitionTask({ taskId: task.id, toStatus: 'review', actor: task.agentRole, reason: summary, summary })
      return { task: finalTask, run: finalRun }
    })
    committed = true
    return result
  } finally {
    signal.removeEventListener('abort', onAbort)
    try {
      // The commit is synchronous. Avoid leaving a completed Run cancellable
      // while waiting for the cleanup RPC.
      if (committed) void revoke()
      else await revoke()
      await staticReservation?.close()
      if (!committed && outputDir) rmSync(outputDir, { recursive: true, force: true })
    } finally {
      runs.delete(run.id)
    }
  }
}

function confirmedPlanId(store: AdeStore, task: Task): string | null {
  const plan = findConfirmedPlanForTask(store, task.projectId, task.id)
  return plan ? `${plan.previewToken}:${plan.version}` : null
}
