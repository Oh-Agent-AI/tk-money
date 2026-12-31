import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Task } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import { PROJECT_FEATURE_MAP_SCHEMA } from '../../shared/feature-map'
import { REVIEW_EVIDENCE_OUTPUT_KEY, REVIEW_REPORT_OUTPUT_KEY, REVIEW_REPORT_SCHEMA } from '../../shared/review-quality'
import { VERIFICATION_EVIDENCE_SCHEMA, type VerificationEvidenceManifest } from '../../shared/verification-evidence'
import { AdeStore } from '../db/store'
import {
  assertTaskReviewSessionIndependent,
  bindTaskReviewCandidates,
  bindTaskReviewExecution,
  listTaskReviewInstances,
  registerTaskReviewReport,
  reviewCandidateReference,
  taskQualityAcceptanceBlockers
} from '../db/task-quality'
import { queryProjectFeatureMap } from '../verification/feature-map'
import { recordHostVerificationRunnerReceipt } from '../verification/host-runner-receipt'

const tempDirs: string[] = []
const stores: AdeStore[] = []

function makeTempDir(prefix = 'ade-a02-d5-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function sha(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function buildFeatureMapJson(version = '1.0.0', extraNote = 'v1') {
  return {
    schema: PROJECT_FEATURE_MAP_SCHEMA,
    mapId: 'checkout-map',
    version,
    title: `Checkout Map ${extraNote}`,
    appType: 'web',
    checks: [
      {
        id: 'submit-order',
        title: 'Submit valid order',
        runner: 'playwright_loopback',
        entry: { route: '/orders/new', surface: 'web', method: 'UI' },
        preconditions: ['Loopback app running'],
        steps: [
          { action: 'fill', target: '#item-name', value: 'Keyboard' },
          { action: 'submit', target: '#submit-btn' }
        ],
        assertions: [
          { kind: 'text_visible', target: '#order-status', expected: 'Created', description: 'Order created' }
        ],
        edgeBehaviors: {
          exception: 'Show validation error on empty input',
          cancellation: 'Cancel clears draft',
          persistence: 'Persists after reload'
        },
        evidenceRequirements: [
          { kind: 'evidence_manifest', required: true, redactSensitive: true },
          { kind: 'screenshot', required: true },
          { kind: 'assertion_log', required: true, redactSensitive: true }
        ]
      },
      {
        id: 'cancel-order',
        title: 'Cancel draft order',
        runner: 'playwright_loopback',
        entry: { route: '/orders/new', surface: 'web', method: 'UI' },
        preconditions: ['Loopback app running'],
        steps: [
          { action: 'fill', target: '#item-name', value: 'Draft' },
          { action: 'cancel', target: '#cancel-btn' }
        ],
        assertions: [
          { kind: 'text_visible', target: '#order-status', expected: 'Draft cancelled', description: 'Cancelled banner visible' }
        ],
        edgeBehaviors: {
          exception: 'Resets form errors',
          cancellation: 'Clears inputs and does not save',
          persistence: 'No order written after reload'
        },
        evidenceRequirements: [
          { kind: 'evidence_manifest', required: true, redactSensitive: true },
          { kind: 'screenshot', required: true }
        ]
      }
    ]
  }
}

const FIXTURE_COMMIT_SHA = '33ed0a8000000000000000000000000000000000'

function setupBoundReviewFixture(opts: { withGitHead?: boolean; commitSha?: string } = {}) {
  const dataDir = makeTempDir('ade-a02-data-')
  const projectDir = makeTempDir('ade-a02-proj-')
  const workDir = makeTempDir('ade-a02-work-')
  if (opts.withGitHead !== false) {
    mkdirSync(join(projectDir, '.git'), { recursive: true })
    writeFileSync(join(projectDir, '.git', 'HEAD'), `${opts.commitSha ?? FIXTURE_COMMIT_SHA}\n`, 'utf8')
  }
  const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
  stores.push(store)

  const project = store.createProject({
    name: 'D5 Map Binding Project',
    category: 'SaaS',
    projectDir,
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })

  const featuresDir = join(projectDir, 'verification', 'features')
  mkdirSync(featuresDir, { recursive: true })
  const mapFilePath = join(featuresDir, 'checkout.json')
  writeFileSync(mapFilePath, JSON.stringify(buildFeatureMapJson('1.0.0', 'v1'), null, 2), 'utf8')

  const queried = queryProjectFeatureMap(store, project.id, { mapId: 'checkout-map' })
  const binding = queried.reviewTargetBinding!

  const target = store.createTask({
    projectId: project.id,
    taskType: 'general',
    agentRole: 'coordinator',
    title: '实现结账与订单页',
    execution: genericDocumentExecution()
  })
  const reviewer = store.createTask({
    projectId: project.id,
    taskType: 'general',
    agentRole: 'coordinator',
    title: '独立功能映射验证',
    execution: genericDocumentExecution(),
    reviewTarget: {
      targetTaskId: target.id,
      required: true,
      independentReviewer: true,
      ...binding
    }
  })

  const producerRun = store.createAgentRun({ taskId: target.id, projectId: project.id, runtimeId: 'cli_codex', status: 'succeeded' })
  const candPath = join(workDir, 'candidate-v1.txt')
  writeFileSync(candPath, 'candidate-v1-body', 'utf8')
  const candidateAsset = store.createAsset({
    projectId: project.id,
    taskId: target.id,
    runId: producerRun.id,
    kind: 'document',
    filePath: candPath,
    sha256: sha('candidate-v1-body'),
    verificationStatus: 'verified'
  })
  store.updateAgentRun(producerRun.id, { artifactIds: [candidateAsset.id] })
  store.db.prepare("UPDATE tasks SET status = 'review', target_artifact_id = ? WHERE id = ?").run(candidateAsset.id, target.id)
  bindTaskReviewCandidates(store, target.id)

  const reviewerRun = store.createAgentRun({ taskId: reviewer.id, projectId: project.id, runtimeId: 'cli_codex', status: 'succeeded' })
  const producerSession = store.createAgentSession({ projectId: project.id, agentRole: 'coordinator', runtimeId: 'cli_codex', nativeSessionId: 'native-prod-1', purpose: 'task_run' })
  const reviewerSession = store.createAgentSession({ projectId: project.id, agentRole: 'coordinator', runtimeId: 'cli_codex', nativeSessionId: 'native-rev-1', purpose: 'task_run' })
  store.createAgentSessionRunLink({ runId: producerRun.id, sessionId: producerSession.id })
  store.createAgentSessionRunLink({ runId: reviewerRun.id, sessionId: reviewerSession.id })
  bindTaskReviewExecution(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id })

  const candidateRef = reviewCandidateReference(store, target.id)!
  const activeInstance = listTaskReviewInstances(store, { reviewTaskId: reviewer.id, activeOnly: true })[0]!
  return {
    store,
    project,
    projectDir,
    workDir,
    mapFilePath,
    binding,
    target,
    reviewer,
    producerRun,
    reviewerRun,
    producerSession,
    reviewerSession,
    candidateAsset,
    candidateRef,
    candidateArtifactsSha256: activeInstance.artifactsSha256
  }
}

function createEvidenceAndReport(
  store: AdeStore,
  reviewer: Task,
  runId: string,
  workDir: string,
  opts: {
    mapId: string
    version: string
    definitionHash: string
    candidateRef: string
    candidateArtifactsSha256?: string
    reviewerSessionId?: string | null
    verdict?: 'pass' | 'changes_required' | 'inconclusive'
    browserAvailable?: boolean
    envOk?: boolean
    tamperScreenshotAfter?: boolean
    omitScreenshot?: boolean
    missingCheck?: boolean
    plainTextEvidenceOnly?: boolean
    leakCookieInLog?: boolean
    escapeArtifactPath?: boolean
    commitSha?: string | null
    recordHostReceipt?: boolean
    receiptTargetKind?: 'app_candidate' | 'synthetic_fixture'
    receiptCommitSha?: string | null
    receiptCandidateRef?: string
    receiptCandidateArtifactsSha256?: string
    receiptMapVersion?: string
    receiptStepsExecuted?: number
    forgedHostVerifiedFlag?: boolean
  }
) {
  const verdict = opts.verdict ?? 'pass'
  const runDir = join(workDir, `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  const evSubDir = join(runDir, 'evidence')
  mkdirSync(evSubDir, { recursive: true })

  const shot1Abs = join(evSubDir, 'submit-order.png')
  const shot2Abs = join(evSubDir, 'cancel-order.png')
  const log1Abs = join(evSubDir, 'submit-order-assertions.json')
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
  writeFileSync(shot1Abs, pngHeader)
  writeFileSync(shot2Abs, Buffer.concat([pngHeader, Buffer.from('cancel')]))
  const logContent = opts.leakCookieInLog
    ? JSON.stringify({ header: 'Cookie: session_id=prod_secret_12345' })
    : JSON.stringify({ checkId: 'submit-order', passed: true })
  writeFileSync(log1Abs, logContent, 'utf8')

  const artifacts: VerificationEvidenceManifest['artifacts'] = []
  if (!opts.omitScreenshot) {
    artifacts.push({
      id: 'ev_shot_1',
      kind: 'screenshot',
      relativePath: opts.escapeArtifactPath ? '../escaped.png' : 'evidence/submit-order.png',
      sha256: sha(pngHeader),
      bytes: pngHeader.length,
      mimeType: 'image/png',
      sanitized: true,
      checkId: 'submit-order'
    })
    artifacts.push({
      id: 'ev_shot_2',
      kind: 'screenshot',
      relativePath: 'evidence/cancel-order.png',
      sha256: sha(Buffer.concat([pngHeader, Buffer.from('cancel')])),
      bytes: Buffer.concat([pngHeader, Buffer.from('cancel')]).length,
      mimeType: 'image/png',
      sanitized: true,
      checkId: 'cancel-order'
    })
  }
  artifacts.push({
    id: 'ev_log_1',
    kind: 'assertion_log',
    relativePath: 'evidence/submit-order-assertions.json',
    sha256: sha(logContent),
    bytes: Buffer.byteLength(logContent, 'utf8'),
    mimeType: 'application/json',
    sanitized: true,
    checkId: 'submit-order'
  })

  const resolvedCommitSha = opts.commitSha ?? null
  const manifest: VerificationEvidenceManifest & { hostVerified?: boolean } = {
    schema: VERIFICATION_EVIDENCE_SCHEMA,
    generatedAt: new Date().toISOString(),
    checkDefinitionId: opts.mapId,
    checkDefinitionVersion: opts.version,
    checkDefinitionHash: opts.definitionHash,
    sourcePath: 'checkout.json',
    candidateRef: opts.candidateRef,
    commitSha: resolvedCommitSha,
    targetKind: opts.receiptTargetKind ?? 'app_candidate',
    ...(opts.forgedHostVerifiedFlag ? { hostVerified: true } : {}),
    environment: {
      ok: opts.envOk ?? true,
      runner: 'playwright_loopback',
      browserAvailable: opts.browserAvailable ?? true,
      browserName: (opts.browserAvailable ?? true) ? 'chromium' : null,
      browserVersion: (opts.browserAvailable ?? true) ? '135.0.0' : null,
      loopbackOnly: true,
      allowedOrigin: 'http://127.0.0.1:43123',
      blockedExternalRequests: [],
      cookiesCleared: true
    },
    checks: [
      {
        checkId: 'submit-order',
        status: verdict === 'pass' ? 'pass' : verdict === 'changes_required' ? 'fail' : 'inconclusive',
        runner: 'playwright_loopback',
        entryUrl: 'http://127.0.0.1:43123/orders/new',
        finalUrl: 'http://127.0.0.1:43123/orders',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 42,
        stepsExecuted: opts.receiptStepsExecuted ?? 2,
        assertions: [{ kind: 'text_visible', description: 'Order created', passed: verdict === 'pass' }],
        artifactIds: opts.omitScreenshot ? ['ev_log_1'] : ['ev_shot_1', 'ev_log_1']
      },
      {
        checkId: 'cancel-order',
        status: verdict === 'pass' ? 'pass' : verdict === 'changes_required' ? 'fail' : 'inconclusive',
        runner: 'playwright_loopback',
        entryUrl: 'http://127.0.0.1:43123/orders/new',
        finalUrl: 'http://127.0.0.1:43123/orders/new',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 31,
        stepsExecuted: 2,
        assertions: [{ kind: 'text_visible', description: 'Cancelled banner visible', passed: verdict === 'pass' }],
        artifactIds: opts.omitScreenshot ? [] : ['ev_shot_2']
      }
    ],
    artifacts,
    sanitized: true
  }

  const evidenceBody = opts.plainTextEvidenceOnly
    ? 'just a text note without verification-evidence/v1 manifest'
    : JSON.stringify(manifest, null, 2)
  const evidencePath = join(runDir, 'review_evidence.json')
  writeFileSync(evidencePath, evidenceBody, 'utf8')
  const evidenceSha = sha(evidenceBody)
  const evidenceAsset = store.createAsset({
    projectId: reviewer.projectId,
    taskId: reviewer.id,
    runId,
    kind: 'document',
    filePath: evidencePath,
    sha256: evidenceSha,
    verificationStatus: 'verified',
    metadataJson: JSON.stringify({ outputKey: REVIEW_EVIDENCE_OUTPUT_KEY, outputKind: 'document' })
  })

  if (opts.recordHostReceipt) {
    const activeInstance = listTaskReviewInstances(store, { reviewTaskId: reviewer.id, activeOnly: true })[0]
    recordHostVerificationRunnerReceipt(store, {
      projectId: reviewer.projectId,
      reviewTaskId: reviewer.id,
      runId,
      reviewerSessionId: opts.reviewerSessionId ?? activeInstance?.reviewerSessionId ?? null,
      candidateRef: opts.receiptCandidateRef ?? opts.candidateRef,
      candidateArtifactsSha256: opts.receiptCandidateArtifactsSha256 ?? opts.candidateArtifactsSha256 ?? activeInstance?.artifactsSha256 ?? '',
      candidateProvisioningId: 'test-provisioned-artifacts',
      commitSha: opts.receiptCommitSha !== undefined ? opts.receiptCommitSha : resolvedCommitSha,
      targetKind: opts.receiptTargetKind ?? 'app_candidate',
      executionMode: 'real_playwright',
      runner: 'playwright_loopback',
      checkDefinitionId: opts.mapId,
      checkDefinitionVersion: opts.receiptMapVersion ?? opts.version,
      checkDefinitionHash: opts.definitionHash,
      checkIds: manifest.checks.map((c) => c.checkId),
      manifestArtifactId: evidenceAsset.id,
      manifestSha256: evidenceSha,
      environment: manifest.environment,
      checks: manifest.checks,
      artifacts: manifest.artifacts
    })
  }

  if (opts.tamperScreenshotAfter) {
    writeFileSync(shot1Abs, Buffer.from('tampered-screenshot-bytes'))
  }

  const checks = [
    {
      id: 'submit-order',
      result: verdict === 'pass' ? 'pass' as const : verdict === 'changes_required' ? 'fail' as const : 'inconclusive' as const,
      evidenceRefs: [evidenceAsset.id]
    },
    ...(opts.missingCheck
      ? []
      : [{
          id: 'cancel-order',
          result: verdict === 'pass' ? 'pass' as const : verdict === 'changes_required' ? 'fail' as const : 'inconclusive' as const,
          evidenceRefs: [evidenceAsset.id]
        }])
  ]

  const reportPayload = {
    schema: REVIEW_REPORT_SCHEMA,
    verdict,
    checks,
    definitionBinding: {
      checkDefinitionId: opts.mapId,
      checkDefinitionVersion: opts.version,
      checkDefinitionHash: opts.definitionHash,
      sourcePath: 'checkout.json',
      candidateRef: opts.candidateRef,
      commitSha: resolvedCommitSha
    },
    environment: {
      ok: opts.envOk ?? true,
      runner: 'playwright_loopback',
      browserAvailable: opts.browserAvailable ?? true,
      loopbackOnly: true
    }
  }
  const reportBody = JSON.stringify(reportPayload, null, 2)
  const reportPath = join(runDir, 'review_report.json')
  writeFileSync(reportPath, reportBody, 'utf8')
  const reportAsset = store.createAsset({
    projectId: reviewer.projectId,
    taskId: reviewer.id,
    runId,
    kind: 'structured_data',
    filePath: reportPath,
    sha256: sha(reportBody),
    verificationStatus: 'verified',
    metadataJson: JSON.stringify({ outputKey: REVIEW_REPORT_OUTPUT_KEY, reviewReport: reportPayload })
  })

  return { evidenceAsset, reportAsset, shot1Abs }
}

describe('Work Package A · D5 显式 opt-in Feature Map 绑定与防复用门禁', () => {
  it('正常全链路：绑定 map 版本+hash、宿主持久化 runner 回执、真实脱敏证据清单与独立 reviewer 后允许最终签收', () => {
    const fx = setupBoundReviewFixture()
    const { reportAsset } = createEvidenceAndReport(fx.store, fx.reviewer, fx.reviewerRun.id, fx.workDir, {
      mapId: fx.binding.featureMap.mapId,
      version: fx.binding.featureMap.version,
      definitionHash: fx.binding.featureMap.definitionHash,
      candidateRef: fx.candidateRef,
      candidateArtifactsSha256: fx.candidateArtifactsSha256,
      recordHostReceipt: true
    })

    const registered = registerTaskReviewReport(fx.store, {
      reviewTaskId: fx.reviewer.id,
      runId: fx.reviewerRun.id,
      reportArtifactId: reportAsset.id
    })
    expect(registered.verdict).toBe('pass')

    fx.store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(fx.reviewer.id)
    expect(taskQualityAcceptanceBlockers(fx.store, fx.target.id, undefined, { verifyFiles: true })).toEqual([])

    const approved = fx.store.reviewTask({
      taskId: fx.target.id,
      decision: 'approve',
      actor: 'user',
      candidateArtifactId: fx.candidateAsset.id
    })
    expect(approved.status).toBe('done')
  })

  it('不误伤普通 checkDefinitionId：无 map 旧项目与未 opt-in 任务照常通过', () => {
    const workDir = makeTempDir('ade-a02-legacy-')
    const store = new AdeStore(':memory:')
    stores.push(store)
    const projectId = store.createProject({ name: 'Legacy No Map', category: 'SaaS' }).id
    const target = store.createTask({ projectId, taskType: 'general', agentRole: 'coordinator', title: '开发', execution: genericDocumentExecution() })
    const reviewer = store.createTask({
      projectId,
      taskType: 'general',
      agentRole: 'coordinator',
      title: '普通质检',
      execution: genericDocumentExecution(),
      reviewTarget: {
        targetTaskId: target.id,
        required: true,
        independentReviewer: true,
        checkDefinitionId: 'plain-check-v1',
        checkIds: ['delivery']
      }
    })
    const prodRun = store.createAgentRun({ taskId: target.id, projectId, runtimeId: 'cli_codex', status: 'succeeded' })
    const candPath = join(workDir, 'c.txt')
    writeFileSync(candPath, 'c1', 'utf8')
    const cand = store.createAsset({ projectId, taskId: target.id, runId: prodRun.id, kind: 'document', filePath: candPath, sha256: sha('c1'), verificationStatus: 'verified' })
    store.updateAgentRun(prodRun.id, { artifactIds: [cand.id] })
    store.db.prepare("UPDATE tasks SET status = 'review', target_artifact_id = ? WHERE id = ?").run(cand.id, target.id)
    bindTaskReviewCandidates(store, target.id)

    const revRun = store.createAgentRun({ taskId: reviewer.id, projectId, runtimeId: 'cli_codex', status: 'succeeded' })
    const s1 = store.createAgentSession({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', nativeSessionId: 'leg-a', purpose: 'task_run' })
    const s2 = store.createAgentSession({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', nativeSessionId: 'leg-b', purpose: 'task_run' })
    store.createAgentSessionRunLink({ runId: prodRun.id, sessionId: s1.id })
    store.createAgentSessionRunLink({ runId: revRun.id, sessionId: s2.id })
    bindTaskReviewExecution(store, { reviewTaskId: reviewer.id, runId: revRun.id })

    const evPath = join(workDir, 'ev.txt')
    writeFileSync(evPath, 'manual observation', 'utf8')
    const ev = store.createAsset({
      projectId, taskId: reviewer.id, runId: revRun.id, kind: 'document', filePath: evPath, sha256: sha('manual observation'),
      verificationStatus: 'verified', metadataJson: JSON.stringify({ outputKey: REVIEW_EVIDENCE_OUTPUT_KEY })
    })
    const rep = { schema: REVIEW_REPORT_SCHEMA, verdict: 'pass', checks: [{ id: 'delivery', result: 'pass', evidenceRefs: [ev.id] }] }
    const repPath = join(workDir, 'rep.json')
    writeFileSync(repPath, JSON.stringify(rep), 'utf8')
    const repAsset = store.createAsset({
      projectId, taskId: reviewer.id, runId: revRun.id, kind: 'structured_data', filePath: repPath, sha256: sha(JSON.stringify(rep)),
      verificationStatus: 'verified', metadataJson: JSON.stringify({ outputKey: REVIEW_REPORT_OUTPUT_KEY, reviewReport: rep })
    })
    registerTaskReviewReport(store, { reviewTaskId: reviewer.id, runId: revRun.id, reportArtifactId: repAsset.id })
    store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(reviewer.id)
    expect(store.reviewTask({ taskId: target.id, decision: 'approve', actor: 'user', candidateArtifactId: cand.id }).status).toBe('done')
  })

  it('版本或内容哈希变化：启动、会话核验、报告登记与最终签收均拒绝旧 map/旧审批复用', () => {
    const fx = setupBoundReviewFixture()
    const { reportAsset } = createEvidenceAndReport(fx.store, fx.reviewer, fx.reviewerRun.id, fx.workDir, {
      mapId: fx.binding.featureMap.mapId,
      version: fx.binding.featureMap.version,
      definitionHash: fx.binding.featureMap.definitionHash,
      candidateRef: fx.candidateRef,
      candidateArtifactsSha256: fx.candidateArtifactsSha256,
      recordHostReceipt: true
    })
    registerTaskReviewReport(fx.store, {
      reviewTaskId: fx.reviewer.id,
      runId: fx.reviewerRun.id,
      reportArtifactId: reportAsset.id
    })
    fx.store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(fx.reviewer.id)

    // Mutate the map on disk to version 1.1.0 AFTER reviewer already passed!
    writeFileSync(fx.mapFilePath, JSON.stringify(buildFeatureMapJson('1.1.0', 'v2-changed'), null, 2), 'utf8')

    // 1. Session dispatch guard rejects stale map
    expect(() => assertTaskReviewSessionIndependent(fx.store, fx.reviewerRun.id, fx.reviewerSession.id))
      .toThrow(/REVIEW_TARGET_STALE/)

    // 2. Final signoff via reviewTask AND updateTaskStatus rejects reusing old map approval!
    const blockers = taskQualityAcceptanceBlockers(fx.store, fx.target.id, undefined, { verifyFiles: true })
    expect(blockers[0]?.code).toBe('REVIEW_TARGET_STALE')
    expect(() =>
      fx.store.reviewTask({
        taskId: fx.target.id,
        decision: 'approve',
        actor: 'user',
        candidateArtifactId: fx.candidateAsset.id
      })
    ).toThrow(/REVIEW_TARGET_STALE/)
    expect(() => fx.store.updateTaskStatus(fx.target.id, 'done', 'stale map bypass')).toThrow(/REVIEW_TARGET_STALE/)
    expect(fx.store.getTask(fx.target.id)!.status).toBe('review')
  })

  it('伪证据、缺证据、环境不符、证据越界、凭据泄漏、报告缺项与同会话非独立 reviewer 全部被拒绝', () => {
    const fx = setupBoundReviewFixture()
    const baseOpts = {
      mapId: fx.binding.featureMap.mapId,
      version: fx.binding.featureMap.version,
      definitionHash: fx.binding.featureMap.definitionHash,
      candidateRef: fx.candidateRef
    }

    // 1. Missing structured manifest for playwright_loopback check -> cannot pass
    const plainOnly = createEvidenceAndReport(fx.store, fx.reviewer, fx.reviewerRun.id, fx.workDir, {
      ...baseOpts,
      plainTextEvidenceOnly: true
    })
    expect(() =>
      registerTaskReviewReport(fx.store, { reviewTaskId: fx.reviewer.id, runId: fx.reviewerRun.id, reportArtifactId: plainOnly.reportAsset.id })
    ).toThrow(/REVIEW_REPORT_EVIDENCE_INVALID/)

    // 2. Missing real browser (browserAvailable=false) with verdict=pass -> rejected!
    const noBrowser = createEvidenceAndReport(fx.store, fx.reviewer, fx.reviewerRun.id, fx.workDir, {
      ...baseOpts,
      browserAvailable: false,
      envOk: false
    })
    expect(() =>
      registerTaskReviewReport(fx.store, { reviewTaskId: fx.reviewer.id, runId: fx.reviewerRun.id, reportArtifactId: noBrowser.reportAsset.id })
    ).toThrow(/REVIEW_REPORT_CONTRADICTORY/)

    // 3. Missing required screenshot artifact -> rejected!
    const noShot = createEvidenceAndReport(fx.store, fx.reviewer, fx.reviewerRun.id, fx.workDir, {
      ...baseOpts,
      omitScreenshot: true
    })
    expect(() =>
      registerTaskReviewReport(fx.store, { reviewTaskId: fx.reviewer.id, runId: fx.reviewerRun.id, reportArtifactId: noShot.reportAsset.id })
    ).toThrow(/REVIEW_REPORT_EVIDENCE_INVALID/)

    // 4. Tampered screenshot bytes on disk -> rejected!
    const tampered = createEvidenceAndReport(fx.store, fx.reviewer, fx.reviewerRun.id, fx.workDir, {
      ...baseOpts,
      tamperScreenshotAfter: true
    })
    expect(() =>
      registerTaskReviewReport(fx.store, { reviewTaskId: fx.reviewer.id, runId: fx.reviewerRun.id, reportArtifactId: tampered.reportAsset.id })
    ).toThrow(/REVIEW_REPORT_EVIDENCE_INVALID/)

    // 5. Path escape in manifest artifact relativePath -> rejected!
    const escaped = createEvidenceAndReport(fx.store, fx.reviewer, fx.reviewerRun.id, fx.workDir, {
      ...baseOpts,
      escapeArtifactPath: true
    })
    expect(() =>
      registerTaskReviewReport(fx.store, { reviewTaskId: fx.reviewer.id, runId: fx.reviewerRun.id, reportArtifactId: escaped.reportAsset.id })
    ).toThrow(/REVIEW_REPORT_EVIDENCE_INVALID/)

    // 6. Unsanitized cookie leak in assertion log -> rejected!
    const leaked = createEvidenceAndReport(fx.store, fx.reviewer, fx.reviewerRun.id, fx.workDir, {
      ...baseOpts,
      leakCookieInLog: true
    })
    expect(() =>
      registerTaskReviewReport(fx.store, { reviewTaskId: fx.reviewer.id, runId: fx.reviewerRun.id, reportArtifactId: leaked.reportAsset.id })
    ).toThrow(/REVIEW_REPORT_EVIDENCE_INVALID/)

    // 7. Incomplete report coverage (missing checkId) -> rejected!
    const incomplete = createEvidenceAndReport(fx.store, fx.reviewer, fx.reviewerRun.id, fx.workDir, {
      ...baseOpts,
      missingCheck: true
    })
    expect(() =>
      registerTaskReviewReport(fx.store, { reviewTaskId: fx.reviewer.id, runId: fx.reviewerRun.id, reportArtifactId: incomplete.reportAsset.id })
    ).toThrow(/REVIEW_REPORT_INCOMPLETE/)

    // 8. Non-independent reviewer (reusing producer nativeSessionId) -> rejected!
    fx.store.db.prepare('UPDATE agent_session_run_links SET session_id = ? WHERE run_id = ?')
      .run(fx.producerSession.id, fx.reviewerRun.id)
    expect(() => assertTaskReviewSessionIndependent(fx.store, fx.reviewerRun.id, fx.producerSession.id))
      .toThrow(/REVIEWER_NOT_INDEPENDENT/)
  })

  it('P0 fail-closed：拒绝 Agent 自造自洽 JSON（即使带 hostVerified=true）通过 PASS，允许诚实 inconclusive，并校验回执候选/版本/提交/步数与防 synthetic 冒充', () => {
    const fx = setupBoundReviewFixture()
    const baseOpts = {
      mapId: fx.binding.featureMap.mapId,
      version: fx.binding.featureMap.version,
      definitionHash: fx.binding.featureMap.definitionHash,
      candidateRef: fx.candidateRef,
      candidateArtifactsSha256: fx.candidateArtifactsSha256
    }

    // 1. Self-consistent forged JSON + valid file SHA + hostVerified=true WITHOUT host receipt -> REJECTED!
    const forgedSelfConsistent = createEvidenceAndReport(fx.store, fx.reviewer, fx.reviewerRun.id, fx.workDir, {
      ...baseOpts,
      recordHostReceipt: false,
      forgedHostVerifiedFlag: true
    })
    expect(() =>
      registerTaskReviewReport(fx.store, {
        reviewTaskId: fx.reviewer.id,
        runId: fx.reviewerRun.id,
        reportArtifactId: forgedSelfConsistent.reportAsset.id
      })
    ).toThrow(/REVIEW_REPORT_EVIDENCE_INVALID/)

    // 2. Synthetic fixture host receipt attempting PASS for app candidate -> REJECTED!
    const syntheticImpersonation = createEvidenceAndReport(fx.store, fx.reviewer, fx.reviewerRun.id, fx.workDir, {
      ...baseOpts,
      recordHostReceipt: true,
      receiptTargetKind: 'synthetic_fixture'
    })
    expect(() =>
      registerTaskReviewReport(fx.store, {
        reviewTaskId: fx.reviewer.id,
        runId: fx.reviewerRun.id,
        reportArtifactId: syntheticImpersonation.reportAsset.id
      })
    ).toThrow(/REVIEW_REPORT_EVIDENCE_INVALID/)

    // 3. A claimed commit without artifact deployment provenance -> REJECTED!
    const wrongCommit = createEvidenceAndReport(fx.store, fx.reviewer, fx.reviewerRun.id, fx.workDir, {
      ...baseOpts,
      recordHostReceipt: true,
      commitSha: 'deadbeef00000000000000000000000000000000',
      receiptCommitSha: 'deadbeef00000000000000000000000000000000'
    })
    expect(() =>
      registerTaskReviewReport(fx.store, {
        reviewTaskId: fx.reviewer.id,
        runId: fx.reviewerRun.id,
        reportArtifactId: wrongCommit.reportAsset.id
      })
    ).toThrow(/REVIEW_REPORT_EVIDENCE_INVALID/)

    // 4. Candidate artifacts content hash mismatch on host receipt -> REJECTED!
    const wrongCandidateHash = createEvidenceAndReport(fx.store, fx.reviewer, fx.reviewerRun.id, fx.workDir, {
      ...baseOpts,
      recordHostReceipt: true,
      receiptCandidateArtifactsSha256: '0'.repeat(64)
    })
    expect(() =>
      registerTaskReviewReport(fx.store, {
        reviewTaskId: fx.reviewer.id,
        runId: fx.reviewerRun.id,
        reportArtifactId: wrongCandidateHash.reportAsset.id
      })
    ).toThrow(/REVIEW_TARGET_STALE/)

    // 5. Map version mismatch on host receipt -> REJECTED!
    const wrongVersion = createEvidenceAndReport(fx.store, fx.reviewer, fx.reviewerRun.id, fx.workDir, {
      ...baseOpts,
      recordHostReceipt: true,
      receiptMapVersion: '0.9.0'
    })
    expect(() =>
      registerTaskReviewReport(fx.store, {
        reviewTaskId: fx.reviewer.id,
        runId: fx.reviewerRun.id,
        reportArtifactId: wrongVersion.reportAsset.id
      })
    ).toThrow(/REVIEW_TARGET_STALE/)

    // 6. Steps executed mismatch against Feature Map spec -> REJECTED!
    const wrongSteps = createEvidenceAndReport(fx.store, fx.reviewer, fx.reviewerRun.id, fx.workDir, {
      ...baseOpts,
      recordHostReceipt: true,
      receiptStepsExecuted: 1
    })
    expect(() =>
      registerTaskReviewReport(fx.store, {
        reviewTaskId: fx.reviewer.id,
        runId: fx.reviewerRun.id,
        reportArtifactId: wrongSteps.reportAsset.id
      })
    ).toThrow(/REVIEW_REPORT_EVIDENCE_INVALID/)

    // 7. Non-git workspace rejects fabricated non-null commitSha
    const nonGitFx = setupBoundReviewFixture({ withGitHead: false })
    const fabricatedCommitOnNonGit = createEvidenceAndReport(nonGitFx.store, nonGitFx.reviewer, nonGitFx.reviewerRun.id, nonGitFx.workDir, {
      mapId: nonGitFx.binding.featureMap.mapId,
      version: nonGitFx.binding.featureMap.version,
      definitionHash: nonGitFx.binding.featureMap.definitionHash,
      candidateRef: nonGitFx.candidateRef,
      candidateArtifactsSha256: nonGitFx.candidateArtifactsSha256,
      commitSha: FIXTURE_COMMIT_SHA,
      receiptCommitSha: FIXTURE_COMMIT_SHA,
      recordHostReceipt: true
    })
    expect(() =>
      registerTaskReviewReport(nonGitFx.store, {
        reviewTaskId: nonGitFx.reviewer.id,
        runId: nonGitFx.reviewerRun.id,
        reportArtifactId: fabricatedCommitOnNonGit.reportAsset.id
      })
    ).toThrow(/REVIEW_REPORT_EVIDENCE_INVALID/)

    // 8. Without host receipt, honest verdict=inconclusive IS allowed (does not pass signoff)
    const honestInconclusive = createEvidenceAndReport(fx.store, fx.reviewer, fx.reviewerRun.id, fx.workDir, {
      ...baseOpts,
      verdict: 'inconclusive',
      envOk: false,
      browserAvailable: false,
      recordHostReceipt: false
    })
    const incRegistered = registerTaskReviewReport(fx.store, {
      reviewTaskId: fx.reviewer.id,
      runId: fx.reviewerRun.id,
      reportArtifactId: honestInconclusive.reportAsset.id
    })
    expect(incRegistered.verdict).toBe('inconclusive')
  })
})
