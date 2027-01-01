import { PACK_FIXTURE_PYTHON_ARGS, packFixturePythonEnv, yieldPackFixtureIO } from './helpers/pack-fixture-python'
import { parseProposedExecution } from '../../shared/execution'
import {readWaitingReviewSnapshot} from '../db/workflow-review-archive'
import { readContentPackage } from '../acceptance/content-package'
import { rebuildCompactArticleProjection } from '../acceptance/pack-article-compact-proof'
import { createBotToolHandlers } from '../bot/tool-handlers'
import { ensureWorkflowDecisionApproval, resolveApprovalRequest } from '../bot/workflow-decision-approval'
import { grantBrowserSourceAuthorization } from '../db/browser-source-authorizations'
import { GOVUK_SCHOOL_POLICY_PURPOSE, deriveGovukSourceMaterial } from '../executor/govuk-source-adapter'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { executeControlledPublish, reconcilePublishOperation } from '../publish/external-effect-service'
import { configurePublishTarget } from '../publish/publish-targets'
import { getToolSpec } from '../tools/tool-registry'
import { FakeDiscourse } from './helpers/fake-discourse'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { cpSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WORKFLOW_KIT_EXECUTOR_ID } from '../../shared/execution-contract'
import { registerWorkflowDeliverables, workflowOutputsDir } from '../executor/workflow-deliverables'
import type { AgentSession, AgentSessionSendResult } from '../../shared/contracts'
import { HOST_SESSION_ADAPTER_VERIFICATION_SOURCE } from '../../shared/runtime-adapter-capability'
import { builtinKitCatalog } from '../kits'
import { confirmCostAuthorization } from '../db/cost-authorization'
import { recordRuntimeAdapterObservation } from '../db/runtime-adapter-observations'
import {
  getWorkflowRun, linkWorkflowItemOutputAsset, listWorkflowItemOutputs, persistWorkflowItemOutputs,
  registerWorkflowRun, updateWorkflowItemState
} from '../db/workflow-runs'
import { getProjectWorkflowHost, disposeProjectWorkflowHost, type WorkflowHostDeps } from '../executor/workflow-host'
import { articleDuplicateKeys, checkArticleReviewV2 } from '../workflow/article-review-v2'
import { adaptSegmentReviewForV2, buildReviewSegments, resolveArticleSegmentReview } from '../workflow/article-review-segments'
import { canonicalJson, digestOf, sha256Hex } from '../workflow/canonical'
import { compileKit } from '../workflow/compile'
import { confirmPlan, planRun, verifyPlanHash } from '../workflow/confirmation'
import type { IsolatedInvocation, ProvenPackSandbox } from '../workflow/pack-execution'
import { createLocalPackDockerSandbox, PACK_DOCKER_RUNTIME } from '../workflow/pack-docker-sandbox'
import type { LocalDockerPin } from '../workflow/pack-docker-transport'
import { inspectProjectPack, packBytesHash } from '../workflow/pack-manifest'
import { buildProjectPackCatalog } from '../workflow/project-pack-catalog'
import { govukSourceProfile, GOVUK_SOURCE_KEYS } from '../executor/govuk-source-profiles'
import { segmentFixture } from './fixtures/article-review-segments'
import { GOVUK_EVIDENCE, GOVUK_INPUTS, GOVUK_MATERIAL } from './fixtures/article-review-v2'
import { createRunFixture, disposeRunFixture, type RunFixture } from './helpers/workflow-run-fixture'

const approvedEditorial = JSON.stringify({topic:'School application route',questions:[{id:'q1',question:'Where to submit the school application?'}],excludedTopics:['Admission guarantees']})
const selection = { id: 'article-production', version: '3.0.0' }
const distribution = join(__dirname, '../../../packs/article-production@3.0.0')
const program = readFileSync(join(distribution, 'tools/check.py'))
const fixtureHash = 'a'.repeat(64)
const fixtures: RunFixture[] = []
const model = 'synthetic-compliance'
const NOW = Date.parse('2026-12-31T00:00:00Z')
afterEach(async () => {
  vi.restoreAllMocks()
  for (const fixture of fixtures.splice(0)) {
    disposeProjectWorkflowHost(fixture.store)
    disposeRunFixture(fixture)
  }
  await yieldPackFixtureIO()
})

function setup(options: {
  review?: ReturnType<typeof segmentFixture>['review']
  reviewerModel?: string
  reuseSession?: boolean
  extraModelField?: boolean
  sandbox?: ProvenPackSandbox
  material?: string
  evidence?: typeof GOVUK_EVIDENCE
  noRestricted?: boolean
  stagingAssembly?: boolean
  version?: '3.0.0' | '3.1.0' | '3.2.0'
} = {}) {
  const selection={id:'article-production',version:options.version??'3.0.0'}
  const distribution=join(__dirname,'../../../packs/article-production@'+selection.version)
  const program=readFileSync(join(distribution,'tools/check.py'))
  if (!options.stagingAssembly) vi.spyOn(Date, 'now').mockReturnValue(NOW)
  const fixture = createRunFixture()
  fixtures.push(fixture)
  const { store, projectId, dataDir: projectRoot, artifacts } = fixture
  const packDir = join(projectRoot, '.oaw', 'packs', 'article-production@'+selection.version)
  mkdirSync(packDir, { recursive: true })
  cpSync(distribution, packDir, { recursive: true })
  const inspected = inspectProjectPack(projectRoot, selection)
  const pack = inspected.snapshot.ref
  const approval = { projectId, pack, approvedBy: 'synthetic-operator', enabled: true }
  const material = Buffer.from(options.material ?? GOVUK_MATERIAL)
  const evidence = Buffer.from(JSON.stringify([options.evidence ?? GOVUK_EVIDENCE]))
  const source = { projectId, artifactId: 'source-material', version: 1, schema: 'article.material@1', sha256: packBytesHash(material) }
  const metadata = { projectId, artifactId: 'source-evidence', version: 2, schema: 'article.evidence@1', sha256: packBytesHash(evidence) }
  artifacts.put({ ...source, byteLength: material.length })
  artifacts.put({ ...metadata, byteLength: evidence.length })
  // Executes only the reviewed fixture bytes in local Python. This is a sandbox test double.
  const runPython = vi.fn(async (invocation: IsolatedInvocation) => {
    expect(Buffer.from(invocation.program)).toEqual(program)
    expect(invocation.env).toEqual({})
    const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', [...PACK_FIXTURE_PYTHON_ARGS, program.toString(), ...invocation.argv], {
      input: invocation.stdin, env: packFixturePythonEnv(), maxBuffer: invocation.limits.outputBytes,
      timeout: invocation.limits.wallMs, stdio: ['pipe', 'pipe', 'pipe']
    })
    if (result.error || result.status === null) throw result.error ?? Error('Python fixture did not exit normally')
    // The synchronous child has already exited; yield for runner IPC before
    // returning its receipt, keeping the test double's stop contract intact.
    await yieldPackFixtureIO()
    return { status: 'exited' as const, exitCode: result.status, stdout: result.stdout, stderrBytes: result.stderr.length }
  })
  const sandbox = options.sandbox ?? {
    resolve: (id: string) => id === PACK_DOCKER_RUNTIME ? fixtureHash : undefined,
    open: () => ({ run: runPython, stop: async () => true })
  }
  const readArtifact = vi.fn((ref: typeof source) => ref.artifactId === source.artifactId ? material : evidence)
  const packExecution = { projectId, projectRoot, approvals: () => [approval], sandbox, artifacts, readArtifact }
  const fingerprint = { runtime: 'cli_codex' as const, adapterVersion: 'synthetic', os: process.platform, configDigest: 'synthetic-config' }
  recordRuntimeAdapterObservation(store, {
    ...fingerprint, verifiedAt: new Date(Date.now()).toISOString(), result: 'verified', source: HOST_SESSION_ADAPTER_VERIFICATION_SOURCE
  })
  confirmCostAuthorization(store, { projectId, billingMode: 'free', allowedRuntimeIds: ['cli_codex'], extraSpendCapUsd: 0 })
  store.setRuntimeBinding({ projectId, agentRole: 'compliance', runtimeId: 'cli_codex', modelOverride: model })
  const task = store.createTask({ projectId, taskType: 'content', title: 'Synthetic article', description: 'Fixtures', agentRole: 'creative' })
  const author = segmentFixture()
  const prompts: string[] = []
  let sequence = 0
  const restrictedOpen = vi.fn(async ({ runId }) => {
    const agentRole = store.getAgentRun(runId)!.agentRole
    const serial = ++sequence
    return {
      id: `session-${serial}`, nativeSessionId: options.reuseSession && agentRole === 'compliance' ? 'native-2' : `native-${serial}`,
      projectId, agentRole, runtimeId: 'cli_codex', modelOverride: agentRole === 'compliance' ? model : 'synthetic-author'
    } as AgentSession
  })
  const send = vi.fn(async (_sessionId: string, prompt: string) => {
    prompts.push(prompt)
    let value: Record<string, unknown>
    const reviewing = prompt.startsWith('Independently review')
    if (reviewing) {
      value = { candidate: author.outputs.articleCandidate, report: JSON.stringify(options.review ?? author.review) }
      if (options.extraModelField) value.reviewPassed = true
    } else {
      value = prompt.startsWith('Extract') ? { facts: 'Synthetic fact fixture' } : { draft: author.outputs.articleCandidate }
    }
    return {
      text: JSON.stringify(value), stopReason: 'end_turn',
      modelUsed: reviewing ? options.reviewerModel ?? model : 'synthetic-author'
    } as AgentSessionSendResult
  })
  const unrestrictedOpen = vi.fn(async () => { throw Error('Unrestricted session dispatched') })
  const deps: WorkflowHostDeps = {
    registry: fixture.registry, dataDir: projectRoot, enableStagingArticleAssembly: options.stagingAssembly, packExecutionFor: () => packExecution,
    sessions: {
      openForRun: unrestrictedOpen,
      ...(options.noRestricted ? {} : { openRestrictedForRun: restrictedOpen }),
      send, close: () => {}, cancelRun: () => true,
      stopRun: vi.fn(),
      sessionAdapterFingerprint: (runtime) => runtime === 'cli_codex' ? fingerprint : null
    },
    authorityFor: () => ({ executors: ['article-index@'+selection.version, 'article-gate@'+selection.version,
      ...(selection.version!=='3.0.0'?['article-facts-check@'+selection.version]:[])],
      capabilities: ['tool.run.isolated', 'agent_session_execution'] }),
    artifactsFor: () => artifacts
  }
  const host = getProjectWorkflowHost(store, projectId, deps)
  let request = 0
  const start = (patch: Partial<typeof source> = {}, approved?: {
    taskId: string; source: typeof source; metadata: typeof metadata
  }) => {
    const { kit, plan } = host.previewPack(pack, selection)
    const items = [{ itemId: 'article', input: {
      sourceMaterial: JSON.stringify({ ...(approved?.source ?? source), ...patch }), sourceEvidence: JSON.stringify(approved?.metadata ?? metadata),
      ...(selection.version==='3.2.0'?{editorialScope:approvedEditorial}:{})
    } }]
    return host.coordinator.startRun({ kit, pack, projectId, taskId: approved?.taskId ?? task.id, items,
      requestId: `article-${++request}`, confirmed: confirmPlan(planRun({ plan, items, pack })) }).runId
  }
  const status = async (id: string) => {
    await host.coordinator.waitUntilQuiescent(id)
    return host.coordinator.status(id).items[0]!
  }
  return { ...fixture, ...host, task, deps, packExecution, pack, packDir, approval, start, status,
    source, metadata, readArtifact, runPython, prompts, restrictedOpen, unrestrictedOpen, send }
}

function legacyResult(review: ReturnType<typeof segmentFixture>['review']) {
  try {
    const legacy = adaptSegmentReviewForV2(GOVUK_INPUTS, {
      ...segmentFixture().outputs, sourceReview: resolveArticleSegmentReview(GOVUK_MATERIAL, GOVUK_INPUTS.sourceEvidence, JSON.stringify(review)),
      reviewPassed: true
    })
    return checkArticleReviewV2(GOVUK_INPUTS, legacy, NOW).length === 0
  } catch { return false }
}

async function verifyGold(ctx: ReturnType<typeof setup>) {
  const id = ctx.start()
  const parked = await ctx.status(id)
  expect(parked, parked.error).toMatchObject({ state: 'waiting_review', pendingReview: { stepId: 'accept' } })
  expect(parked.artifactRefs).toBeUndefined()
  expect(ctx.coordinator.submitDecision(id, 'article', { action: 'approve', digest: fixtureHash }))
    .toMatchObject({ status: 'rejected', reason: 'stale_candidate' })
  expect(ctx.coordinator.submitDecision(id, 'article', {
    action: 'approve', digest: parked.pendingReview!.candidateDigest
  })).toMatchObject({ status: 'accepted' })
  const item = await ctx.status(id)
  expect(item, item.error).toMatchObject({ state: 'completed', outputs: { reviewPassed: true } })
  const outputs = item.outputs!
  const legacyKeys = articleDuplicateKeys(outputs.articleCandidate)!
  expect(outputs).toMatchObject({ titleKey: sha256Hex(legacyKeys.title), bodyKey: sha256Hex(legacyKeys.body) })
  const candidate = item.artifactRefs!.find((ref) => ref.artifactId.endsWith(':articleCandidate'))
  expect(candidate).toMatchObject({ projectId: ctx.projectId, version: 1, sha256: digestOf(outputs.articleCandidate) })
  const receiptKey = item.receiptRefs!.gate
  const receipt = JSON.parse(String(outputs.qualityReceipt))
  expect(receipt).toMatchObject({
    projectId: ctx.projectId, runId: id, itemId: 'article', revision: 1, operationKey: receiptKey,
    evidence: { pack: ctx.pack, verdict: 'pass', valueHash: candidate!.sha256, inputs: { material: ctx.source, evidence: ctx.metadata }, programHash: packBytesHash(program) },
    ports: { candidate: candidate!.sha256, report: digestOf(outputs.sourceReview) },
    upstream: { review: { evidence: { review: { distinctModel: true }, authorReceipt: item.receiptRefs!.draft,
      session: { role: 'compliance', modelUsed: model } } } }
  })
  expect(ctx.receiptStore.lookup(receiptKey)).toMatchObject({ status: 'recorded', receipt: { evidence: receipt.evidence } })
  const row = getWorkflowRun(ctx.store, id)!
  expect(row.confirmed.pack).toEqual(ctx.pack)
  expect(JSON.parse(listWorkflowItemOutputs(ctx.store, id).find((output) => output.outputKey === 'qualityReceipt')!.valueJson))
    .toBe(outputs.qualityReceipt)
  expect(ctx.prompts[2]).toContain('# Independently review against the frozen source')
  expect(ctx.unrestrictedOpen).not.toHaveBeenCalled()
  expect(JSON.parse(String(outputs.sourceReview)).hostResolvedEvidence).toEqual(
    JSON.parse(resolveArticleSegmentReview(GOVUK_MATERIAL, GOVUK_INPUTS.sourceEvidence, segmentFixture().outputs.sourceReview)).hostResolvedEvidence
  )
  return { id, receipt }
}

const differentCandidate = { title: '独立的旧标题', bodyMarkdown: 'A separate historical candidate.' }

function registerLegacy(
  ctx: ReturnType<typeof setup>, version: string, candidate: object,
  options: { sameTask?: boolean; foreign?: boolean; unregistered?: boolean } = {}
) {
  const legacy = builtinKitCatalog().lookup(selection.id, version)
  if (legacy.status !== 'ok') throw Error(legacy.status)
  const compiled = compileKit(legacy.kit, ctx.registry)
  if (!compiled.ok) throw Error('legacy compile failed')
  const items = [{ itemId: 'older', input: GOVUK_INPUTS }]
  const confirmed = confirmPlan(planRun({ plan: compiled.plan, items }))
  const projectId = options.foreign ? 'foreign' : ctx.projectId
  if (options.foreign) {
    const now = new Date().toISOString()
    ctx.store.db.prepare('INSERT INTO projects (id, name, category, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(projectId, 'Foreign', 'fixture', now, now)
  }
  const task = options.sameTask ? ctx.task : ctx.store.createTask({
    projectId, taskType: 'content', title: 'Legacy article', description: 'Fixtures', agentRole: 'creative'
  })
  const id = 'previous-' + task.id
  expect(registerWorkflowRun(ctx.store, {
    id, projectId, taskId: task.id, requestId: id, requestDigest: digestOf(items), kitId: selection.id,
    kitVersion: version, planHash: confirmed.planHash, leaseOwner: 'fixture', revision: 1,
    kit: legacy.kit, items, goal: '', confirmed
  }).ok).toBe(true)
  updateWorkflowItemState(ctx.store, id, 'older', 'completed')
  const value = JSON.stringify(candidate)
  const outputKey = 'articleCandidate'
  const outputDigest = digestOf(value)
  const valueJson = canonicalJson(value)
  persistWorkflowItemOutputs(ctx.store, id, 1, 'older', [{
    outputKey, portSchema: 'string', valueJson, sha256: outputDigest, byteLength: valueJson.length
  }])
  const dir = workflowOutputsDir(ctx.dataDir, id)
  const path = join(dir, 'older--articleCandidate.txt')
  let assetId: string | undefined
  if (!options.unregistered) {
    mkdirSync(dir, { recursive: true })
    const content = value + '\n'
    writeFileSync(path, content)
    const asset = ctx.store.createAsset({
      projectId, taskId: task.id, kind: 'text', filePath: path, sha256: packBytesHash(Buffer.from(content)), versionNo: 1,
      metadataJson: JSON.stringify({
        executorId: WORKFLOW_KIT_EXECUTOR_ID, workflowRunId: id, itemId: 'older', revision: 1,
        outputKey, outputKind: 'text', outputSchema: 'string', outputDigest
      })
    })
    assetId = asset.id
    expect(linkWorkflowItemOutputAsset(ctx.store, id, 'older', outputKey, assetId, 1)).toBe(true)
  }
  return { id, path, assetId, rows: listWorkflowItemOutputs(ctx.store, id) }
}

async function settle(ctx: ReturnType<typeof setup>) {
  const id = ctx.start()
  const parked = await ctx.status(id)
  expect(parked, parked.error).toMatchObject({ state: 'waiting_review' })
  expect(ctx.coordinator.submitDecision(id, 'article', {
    action: 'approve', digest: parked.pendingReview!.candidateDigest
  })).toMatchObject({ status: 'accepted' })
  const result = await ctx.status(id)
  expect(listWorkflowItemOutputs(ctx.store, id)).toEqual([])
  return result
}

describe('external article-production Pack through the normal project Workflow host', () => {
  it('installs exact bytes, discovers v3, executes Gold and persists a bound receipt', async () => {
    const ctx = setup()
    expect(buildProjectPackCatalog({ ...ctx, projectRoot: ctx.dataDir, approvals: [ctx.approval] })).toMatchObject([
      { status: 'installed', snapshot: { ref: ctx.pack }, kits: [{ id: selection.id, version: selection.version }] }
    ])
    expect(legacyResult(segmentFixture().review)).toBe(true)
    const { id, receipt } = await verifyGold(ctx)
    expect(() => ctx.assembleAcceptedArticle({} as never)).toThrow(/STAGING_ASSEMBLY_DISABLED/)
    if (process.env.OAW_R3_TEST_EVIDENCE === '1') console.info(JSON.stringify({ id, receipt }))
    const staged = JSON.parse(Buffer.from(ctx.runPython.mock.calls[0]![0].stdin).toString())
    expect(staged.nowMs).toBe(NOW)
    expect(staged.inputs.material.ref).toEqual(ctx.source)
    expect(staged.inputs.evidence.ref).toEqual(ctx.metadata)
    // Historical projection stays readable with the Pack absent from the enabled catalog.
    ctx.approval.enabled = false
    disposeProjectWorkflowHost(ctx.store)
    expect(getProjectWorkflowHost(ctx.store, ctx.projectId, ctx.deps).coordinator.status(id)).toMatchObject({ source: 'stored' })
    expect(listWorkflowItemOutputs(ctx.store, id).length).toBeGreaterThan(0)
    for (const version of ['1.0.0', '2.0.0', '2.1.0', '2.2.0']) {
      expect(builtinKitCatalog().lookup(selection.id, version).status).toBe('ok')
    }
    expect(builtinKitCatalog().lookup(selection.id, selection.version).status).toBe('unknown_version')
  })

  it.each(['contradicted', 'hash', 'offset', 'unknown', 'foreign', 'stale', 'quote', 'duplicate', 'malformed'] as const)(
    'rejects %s review evidence in both versions', async (scenario) => {
      const f = segmentFixture(scenario === 'contradicted')
      const claim = f.review.claims[0]!
      const ref = claim.segmentRefs[0]!
      if (scenario === 'hash') ref.segmentSha256 = 'b'.repeat(64)
      if (scenario === 'offset') ref.endOffset++
      if (scenario === 'unknown') ref.segmentId = 'unknown'
      if (scenario === 'foreign' || scenario === 'stale') {
        const version = scenario === 'foreign' ? { sourceId: 'foreign' } : { retrievedAt: '2026-12-29T00:00:00Z' }
        ref.segmentId = buildReviewSegments(GOVUK_MATERIAL, JSON.stringify([{ ...GOVUK_EVIDENCE, ...version }]))[0]!.segmentId
      }
      if (scenario === 'quote') Object.assign(claim, { quote: 'fabricated quote' })
      if (scenario === 'duplicate') claim.segmentRefs.push(ref)
      if (scenario === 'malformed') Object.assign(f.review, { claims: {} })
      expect(legacyResult(f.review)).toBe(false)
      const ctx = setup({ review: f.review })
      const item = await ctx.status(ctx.start())
      expect(item, item.error).toMatchObject({ state: 'needs_review', outputs: { reviewPassed: false }, artifactRefs: [] })
    }
  )

  it.each(['project', 'version', 'hash', 'unknown'] as const)('rejects an invalid source artifact %s before sessions open', async (field) => {
    const ctx = setup()
    const patches = { project: { projectId: 'other' }, version: { version: 2 }, hash: { sha256: 'c'.repeat(64) },
      unknown: { artifactId: 'unknown' } }
    expect(await ctx.status(ctx.start(patches[field]))).toMatchObject({ state: 'failed', error: 'PACK_ARTIFACT_INVALID' })
    expect(ctx.readArtifact).not.toHaveBeenCalled()
    expect(ctx.restrictedOpen).not.toHaveBeenCalled()
  })

  it.each([
    { reuseSession: true, error: /REVIEWER_ROUTE_CHANGED/ },
    { reviewerModel: 'wrong-model', error: /审稿模型/ },
    { extraModelField: true, error: /PACK_MODEL_OUTPUT_INVALID/ },
    { noRestricted: true, error: /PACK_AGENT_UNAVAILABLE/ }
  ])('fails closed for invalid model transport or reviewer $error', async ({ error, ...options }) => {
    const ctx = setup(options)
    expect(await ctx.status(ctx.start())).toMatchObject({ state: 'failed', error: expect.stringMatching(error) })
    expect(ctx.runPython).toHaveBeenCalledTimes(1)
    expect(ctx.unrestrictedOpen).not.toHaveBeenCalled()
  })

  it('blocks same-project duplicates without registering a second artifact', async () => {
    const ctx = setup()
    await verifyGold(ctx)
    const nextId = ctx.start()
    const parked = await ctx.status(nextId)
    expect(parked.state).toBe('waiting_review')
    ctx.coordinator.submitDecision(nextId, 'article', { action: 'approve', digest: parked.pendingReview!.candidateDigest })
    const next = await ctx.status(nextId)
    expect(next).toMatchObject({ state: 'needs_review', gaps: ['PACK_DUPLICATE_OUTPUT'], artifactRefs: [], outputs: {} })
  })

  it.each([
    ['1.0.0', 'title'],
    ['2.0.0', 'bodyMarkdown'],
    ['2.1.0', 'title'],
    ['2.2.0', 'bodyMarkdown']
  ] as const)('blocks a registered %s duplicate by %s alone', async (version, field) => {
    const ctx = setup()
    const current = JSON.parse(segmentFixture().outputs.articleCandidate)
    const history = registerLegacy(ctx, version, {
      ...differentCandidate,
      [field]: '\uFEFF“' + current[field].toUpperCase() + '。\u00A0'
    })
    expect(await settle(ctx)).toMatchObject({
      state: 'needs_review', gaps: ['PACK_DUPLICATE_OUTPUT'], artifactRefs: [], outputs: {}
    })
    expect(listWorkflowItemOutputs(ctx.store, history.id)).toEqual(history.rows)
  })

  it('hands off after valid nonduplicate history and ignores unregistered and cross-project candidates', async () => {
    const ctx = setup()
    const history = registerLegacy(ctx, '2.1.0', differentCandidate)
    const duplicate = JSON.parse(segmentFixture().outputs.articleCandidate)
    registerLegacy(ctx, '2.0.0', duplicate, { unregistered: true })
    const foreign = registerLegacy(ctx, '2.2.0', duplicate, { foreign: true })
    unlinkSync(foreign.path)
    await verifyGold(ctx)
    expect(listWorkflowItemOutputs(ctx.store, history.id)).toEqual(history.rows)
  })

  it('permits a duplicate registered by the same task in a legacy run', async () => {
    const ctx = setup()
    registerLegacy(ctx, '2.2.0', JSON.parse(segmentFixture().outputs.articleCandidate), { sameTask: true })
    await verifyGold(ctx)
  })

  it.each(['row', 'file', 'missing file', 'wrong asset', 'foreign asset', 'asset version', 'oversized', 'malformed'] as const)(
    'requires a trusted historical index for %s', async (problem) => {
      const ctx = setup()
      const history = registerLegacy(ctx, '2.1.0', problem === 'malformed'
        ? { title: differentCandidate.title, bodyMarkdown: 1 }
        : problem === 'oversized' ? { ...differentCandidate, bodyMarkdown: 'a'.repeat(256 * 1024) } : differentCandidate)
      if (problem === 'row') {
        ctx.store.db.prepare('UPDATE workflow_item_outputs SET sha256 = ? WHERE run_id = ?').run(fixtureHash, history.id)
      }
      if (problem === 'file') writeFileSync(history.path, 'modified')
      if (problem === 'missing file') unlinkSync(history.path)
      if (problem === 'asset version') {
        ctx.store.db.prepare('UPDATE workflow_item_outputs SET asset_version = 2 WHERE run_id = ?').run(history.id)
      }
      if (problem === 'wrong asset' || problem === 'foreign asset') {
        const wrong = registerLegacy(ctx, '2.0.0', differentCandidate, { foreign: problem === 'foreign asset' })
        ctx.store.db.prepare('UPDATE workflow_item_outputs SET asset_id = ? WHERE run_id = ?').run(wrong.assetId!, history.id)
      }
      expect(await settle(ctx)).toMatchObject({
        state: 'needs_review', gaps: ['PACK_HISTORICAL_DUPLICATE_INDEX_REQUIRED'], artifactRefs: [], outputs: {}
      })
    }
  )

  it('rejects a validator supplying a valid-looking uniqueness digest', async () => {
    const ctx = setup()
    const run = ctx.runPython.getMockImplementation()!
    ctx.runPython.mockImplementation(async (invocation) => {
      const result = await run(invocation)
      if (invocation.argv[0] !== 'validate') return result
      const output = JSON.parse(result.stdout.toString())
      return { ...result, stdout: Buffer.from(JSON.stringify({ ...output, titleKey: fixtureHash })) }
    })
    const id = ctx.start()
    expect(await ctx.status(id)).toMatchObject({ state: 'failed', error: 'PACK_OUTPUT_INVALID' })
    expect(listWorkflowItemOutputs(ctx.store, id)).toEqual([])
  })

  it.each([
    { material: GOVUK_MATERIAL + ' altered bytes' },
    { evidence: { ...GOVUK_EVIDENCE, retrievedAt: '2026-09-01T00:00:00Z' } }
  ])('rejects mismatched or expired evidence before opening any session', async (options) => {
    const ctx = setup(options)
    const item = await ctx.status(ctx.start())
    expect(item).toMatchObject({ state: 'failed', error: 'PACK_TOOL_EXIT' })
    expect(ctx.restrictedOpen).not.toHaveBeenCalled()
  })

  it('matches the frozen UTF-16 index across CRLF and a surrogate at a segment boundary', async () => {
    const material = `
${'a'.repeat(999)}🧪boundary
${GOVUK_MATERIAL}`
    const evidence = { ...GOVUK_EVIDENCE, materialSha256: packBytesHash(Buffer.from(material)) }
    const expected = buildReviewSegments(material, JSON.stringify([evidence]))
    expect(expected[0]!.endOffset).toBe(1000)
    expect(expected[1]!.text.startsWith('🧪')).toBe(true)
    const ctx = setup({ evidence, material })
    expect(await ctx.status(ctx.start())).toMatchObject({ state: 'needs_review', outputs: { reviewPassed: false } })
    for (const { segmentId } of expected) expect(ctx.prompts[2]).toContain(segmentId)
  })

  it('rejects a validator attempting to replace the subject after review', async () => {
    const ctx = setup()
    const run = ctx.runPython.getMockImplementation()!
    ctx.runPython.mockImplementation(async (invocation) => {
      const result = await run(invocation)
      if (invocation.argv[0] !== 'validate') return result
      const parsed = JSON.parse(result.stdout.toString())
      return { ...result, stdout: Buffer.from(JSON.stringify({ ...parsed, candidate: 'replaced' })) }
    })
    expect(await ctx.status(ctx.start())).toMatchObject({ state: 'failed', error: 'PACK_SUBJECT_INVALID' })
  })

  it('does not honor model or caller supplied approval payloads', async () => {
    const ctx = setup()
    const id = ctx.start()
    const parked = await ctx.status(id)
    const digest = parked.pendingReview!.candidateDigest
    expect(ctx.coordinator.submitDecision(id, 'article', { action: 'publish', digest }))
      .toMatchObject({ status: 'rejected', reason: 'action_not_allowed' })
    ctx.coordinator.submitDecision(id, 'article', { action: 'reject', digest, payload: { approved: true } })
    expect(await ctx.status(id)).toMatchObject({ state: 'needs_review', artifactRefs: [] })
  })

  it('rejects isolated capability revocation after review and before validation', async () => {
    const ctx = setup()
    const send = ctx.send.getMockImplementation()!
    ctx.send.mockImplementation(async (id, prompt) => {
      const reply = await send(id, prompt)
      if (prompt.startsWith('Independently review')) ctx.grant.revokeCapability('tool.run.isolated')
      return reply
    })
    expect(await ctx.status(ctx.start())).toMatchObject({ state: 'failed', error: expect.stringContaining('AUTHORITY_REVOKED') })
    expect(ctx.runPython).toHaveBeenCalledTimes(1)
  })

  it('locks public source profile data without changing the capture allowlist', () => {
    const ctx = setup()
    const sourceProfiles = JSON.parse(inspectProjectPack(ctx.dataDir, ctx.pack, ctx.pack).readAsset('data/public-source-profiles.json').toString())
    for (const key of GOVUK_SOURCE_KEYS) expect(sourceProfiles[key]).toMatchObject(govukSourceProfile(key))
    writeFileSync(join(ctx.packDir, 'data/public-source-profiles.json'), '{}')
    expect(() => ctx.start()).toThrow('PACK_APPROVAL_INVALID')
  })
})

it.skipIf(process.env.OAW_R3_REAL_DOCKER !== '1')('runs the same exact installed Pack on an approved rootless Linux Docker runtime', async () => {
  const pin: LocalDockerPin = {
    cli: process.env.OAW_R21_DOCKER_CLI as LocalDockerPin['cli'],
    cliSha256: process.env.OAW_R21_CLI_SHA256 ?? '',
    daemonId: process.env.OAW_R21_DAEMON_ID ?? '',
    engineVersion: process.env.OAW_R21_ENGINE_VERSION ?? '',
    runcCommit: process.env.OAW_R21_RUNC_COMMIT ?? '',
    containerdCommit: process.env.OAW_R21_CONTAINERD_COMMIT ?? '',
    image: process.env.OAW_R21_IMAGE_ID ?? ''
  }
  const sandbox = createLocalPackDockerSandbox(pin)
  expect(sandbox).toBeDefined()
  const result = await verifyGold(setup({ sandbox }))
  console.info(JSON.stringify(result))
}, 60000)

async function stageArticle(options: { badReview?: boolean; siteUrl?: string; version?: '3.0.0'|'3.1.0'|'3.2.0' } = {}) {
  const version=options.version??'3.0.0'
  const ctx = setup({ stagingAssembly: true,version })
  const { store, projectId, dataDir } = ctx
  const execution = (executorId: string, outputs: string[], workflow?: unknown) => {
    const parsed = parseProposedExecution({
      executorId, mode: 'builtin', inputArtifactIds: [], workflow,
      expectedOutputs: outputs.map(key => ({ key, kind: 'text', required: true, acceptanceCriteria: [] }))
    }, { skillIds: [] })
    if ('error' in parsed) throw Error(parsed.error)
    return parsed.execution
  }
  const capture = store.createTask({
    projectId, taskType: 'research', agentRole: 'research', title: 'Staging source capture',
    execution: execution('govuk_source_capture', ['sourceMaterial', 'sourceEvidence']), estimatedCostUsd: 0
  })
  const policy = grantBrowserSourceAuthorization(store, {
    projectId, taskId: capture.id, origins: ['https://www.gov.uk'], purpose: GOVUK_SCHOOL_POLICY_PURPOSE,
    evidenceRef: 'synthetic owner source grant', evidenceHash: sha256Hex('synthetic owner source grant')
  })
  const raw = Buffer.from('<main>' + GOVUK_MATERIAL
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;') + '</main>')
  const sourceMaterial = deriveGovukSourceMaterial(raw)
  const retrievedAt = new Date().toISOString()
  const sourceEvidence = [{
    ...GOVUK_EVIDENCE, permission: 'public_authorized' as const, retrievedAt, evidenceHash: packBytesHash(raw), materialSha256: sha256Hex(sourceMaterial),
    locator: 'Synthetic local fixture, permission evidence ' + policy.evidenceRef
  }]
  const captured = await runTaskExecutor({
    store, dataDir, taskId: capture.id, guardrails: new GuardrailEngine(store, getToolSpec),
    govukSourceCaptureOverride: async input => {
      await input.revalidate()
      return { sourceMaterial, sourceEvidence, raw, rawSha256: packBytesHash(raw),
        materialSha256: sha256Hex(sourceMaterial), retrievedAt, peerAddress: '8.8.8.8' }
    }
  })
  expect(captured.run.status, captured.run.errorMessage ?? '').toBe('succeeded')
  const [material, evidence] = captured.run.artifactIds.map(id => store.getAsset(id)!)
  expect(captured.task.status).toBe('review')
  store.reviewTask({ taskId: capture.id, actor: 'user', decision: 'approve',
    candidateArtifactId: material.id, candidateVersionNo: material.versionNo })
  const source = { ...ctx.source, artifactId: material.id, version: material.versionNo, sha256: material.sha256 }
  const metadata = { ...ctx.metadata, artifactId: evidence.id, version: evidence.versionNo, sha256: evidence.sha256 }
  const captureBytes = new Map([material, evidence].map(asset => [asset.id, readFileSync(asset.filePath)]))
  for (const ref of [source, metadata]) {
    ctx.artifacts.put({ ...ref, byteLength: captureBytes.get(ref.artifactId)!.length })
  }
  ctx.readArtifact.mockImplementation(ref => captureBytes.get(ref.artifactId)!)
  const draft = segmentFixture(options.badReview)
  const segments = buildReviewSegments(sourceMaterial, JSON.stringify(sourceEvidence))
  const claims = draft.review.claims.map((claim, index) => {
    const original = buildReviewSegments(GOVUK_MATERIAL, GOVUK_INPUTS.sourceEvidence)
      .find(segment => segment.segmentId === claim.segmentRefs[0]!.segmentId)!
    const match = segments.find(segment => segment.text.includes(original.text.trim()))!
    expect(match, `fixture claim ${index}`).toBeDefined()
    const { text: _text, ...ref } = match
    return { ...claim, ...sourceEvidence[0], segmentRefs: [ref] }
  })
  const scoped=version==='3.2.0'
  const projection=version!=='3.0.0'?rebuildCompactArticleProjection(sourceMaterial,JSON.stringify(sourceEvidence),scoped?approvedEditorial:undefined):undefined
  const compactClaims=projection?claims.map(claim=>({
    claimText:claim.claimText,segmentAliases:claim.segmentRefs.map(ref=>projection.refs.find(p=>p.segmentId===ref.segmentId)!.alias),
    status:claim.status,reason:claim.reason,...(scoped?{questionIds:['q1'],relevance:'in_scope'}:{})
  })):undefined
  const compactFacts=projection?JSON.stringify({projectionHash:projection.projectionHash,
    ...(scoped?{scopeHash:projection.editorial!.scopeHash}:{}),
    facts:compactClaims!.map(claim=>({statement:claim.claimText,segmentAliases:claim.segmentAliases,...(scoped?{questionIds:['q1']}: {})})),missingEvidence:[]}):undefined
  const compactReview=projection?{schemaVersion:scoped?5:4,projectionHash:projection.projectionHash,...(scoped?{scopeHash:projection.editorial!.scopeHash}:{}),verdict:draft.review.verdict,
    jurisdiction:draft.review.jurisdiction,rubric:draft.review.rubric,reasons:draft.review.reasons,claims:compactClaims}:undefined
  const defaultSend = ctx.send.getMockImplementation()!
  ctx.send.mockImplementation(async (id, prompt) => {
    if (projection && prompt.startsWith('Extract')) return {text:JSON.stringify({facts:compactFacts}),stopReason:'end_turn',modelUsed:'synthetic-author'} as AgentSessionSendResult
    if (!prompt.startsWith('Independently review')) return defaultSend(id, prompt)
    const opts = compactReview ?? { ...draft.review, claims }
    return {
      text: JSON.stringify({ candidate: draft.outputs.articleCandidate, report: JSON.stringify(opts) }),
      stopReason: 'end_turn', modelUsed: model
    } as AgentSessionSendResult
  })
  const task = store.createTask({
    projectId, taskType: 'content', agentRole: 'creative', title: 'Staging Pack article',
    execution: execution('workflow_kit', ['articleCandidate', 'sourceReview', 'qualityReceipt'], {
      method: { source: 'kit', kitId: 'article-production', version },
      bindings: {
        sourceMaterial: { from: 'literal', value: JSON.stringify(source) },
        sourceEvidence: { from: 'literal', value: JSON.stringify(metadata) },
        ...(scoped?{editorialScope:{from:'literal',value:approvedEditorial}}:{})
      },
      selectionReason: 'Explicit staging Pack route'
    })
  })
  store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'user' })
  const runId = ctx.start({}, { taskId: task.id, source, metadata })
  const run = getWorkflowRun(store, runId)!
  const account = store.createAccountTrack({
    projectId, name: 'Fixture site', platform: 'discourse', accountKind: 'discourse_site', stage: 'warmup'
  })
  const configure = (categoryId: string) => configurePublishTarget(store, {
    accountTrackId: account.id, connectorId: 'discourse', siteId: 'fixture',
    siteUrl: options.siteUrl ?? 'http://127.0.0.1:18080', categoryId, apiUsername: 'fixture_editor'
  })
  const target = configure('7')
  const selection = {
    taskId: task.id, runId, candidateAssetId: 'pending', candidateVersion: 1,
    accountTrackId: account.id, targetId: target.id, policyVersion: target.policyVersion, categoryId: target.categoryId
  }
  const parked = await ctx.status(runId)
  const approveWorkflow = async () => {
    const card = ensureWorkflowDecisionApproval(store, { projectId, task, run, itemId: 'article', pending: parked.pendingReview! })
    const handlers = createBotToolHandlers({ store, workflowHostDeps: ctx.deps, turnDeps: {} as never })
    expect(await handlers.workflowDecision(projectId, { runId, itemId: 'article', approvalId: card.id }))
      .toMatchObject({ status: 'error' })
    expect(await resolveApprovalRequest({ store, workflowHandlers: handlers }, {
      approvalId: card.id, status: 'approved', action: 'approve'
    })).toMatchObject({ status: 'approved' })
    expect(await ctx.status(runId)).toMatchObject({ state: 'completed' })
    const delivery = registerWorkflowDeliverables(store, store.getTask(task.id)!, run, { dataDir })
    expect(delivery, delivery.reason ?? '').toMatchObject({ ok: true, registered: 3 })
    const candidate = delivery.assets[0]!
    selection.candidateAssetId = candidate.id
    selection.candidateVersion = candidate.versionNo
    store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'bot' })
    return candidate
  }
  const review = (asset: import('../../shared/contracts').Asset, decision: 'approve' | 'reject' = 'approve') =>
    store.reviewTask({ taskId: asset.taskId!, decision, actor: 'user', candidateArtifactId: asset.id,
      candidateVersionNo: asset.versionNo, ...(decision === 'reject' ? { feedback: 'Fixture owner declined' } : {}) })
  return { ...ctx, material, evidence, selection, sourceEvidence, parked, account, configure, approveWorkflow, review }
}

describe('R4 content closure through the opt-in Pack host and existing publisher', () => {
  it('requires fresh confirmation when the editorial topic/questions/exclusions change',()=>{
    const ctx=setup({version:'3.2.0'})
    const {plan}=ctx.previewPack(ctx.pack,{id:'article-production',version:'3.2.0'})
    const item={itemId:'article',input:{sourceMaterial:JSON.stringify(ctx.source),sourceEvidence:JSON.stringify(ctx.metadata),editorialScope:approvedEditorial}}
    const confirmed=confirmPlan(planRun({plan,items:[item],pack:ctx.pack}))
    const changed={...item,input:{...item.input,editorialScope:JSON.stringify({...JSON.parse(approvedEditorial),excludedTopics:['Changed exclusion']})}}
    const trial=planRun({plan,items:[changed],pack:ctx.pack})
    expect(verifyPlanHash(confirmed,trial)).toMatchObject({ok:false,section:'inputs'})
    expect(verifyPlanHash(confirmPlan(trial),trial)).toMatchObject({ok:true})
  })

  it.each(['3.0.0','3.1.0','3.2.0'] as const)('uses actual loopback HTTP transport with a private %s protocol fixture; never marks it public', async version => {
    const fixture = new FakeDiscourse()
    fixture.publicAccess = false
    const seen: string[] = []
    const server = createServer(async (req, res) => {
      const method = req.method ?? ''
      const headers: Record<string, string> = {}
      for (const key of ['api-key', 'api-username']) {
        const value = req.headers[key]
        if (typeof value === 'string') headers[key === 'api-key' ? 'Api-Key' : 'Api-Username'] = value
      }
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 1024 * 1024) { res.writeHead(413).end(); return }
        chunks.push(chunk)
      }
      if ((method === 'POST' || headers['Api-Key']) &&
          (headers['Api-Key'] !== 'loopback-fixture-key' || headers['Api-Username'] !== 'fixture_editor')) {
        res.writeHead(403).end(); return
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      seen.push(method + ' ' + url.pathname)
      try {
        const result = await fixture.request({ method, url: url.href, headers,
          body: Buffer.concat(chunks).toString(), timeoutMs: 1000 })
        res.writeHead(result.status, { 'Content-Type': 'application/json' }).end(result.body)
      } catch { res.writeHead(500).end() }
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    try {
      const siteUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
      const ctx = await stageArticle({ siteUrl,version })
      const snapshot=readWaitingReviewSnapshot(ctx.store,ctx.projectId,ctx.selection.runId,'article')
      expect(snapshot.status).toBe('preserved')
      if(snapshot.status!=='preserved')throw Error('snapshot missing')
      expect(snapshot.packet.pending.candidateDigest).toBe(ctx.parked.pendingReview!.candidateDigest)
      expect(snapshot.packet.outputs.articleCandidate).toBeDefined()
      expect(snapshot.packet.outputs.sourceReview).toBeDefined()
      expect(listWorkflowItemOutputs(ctx.store,ctx.selection.runId)).toHaveLength(0)
      expect(()=>ctx.assembleAcceptedArticle(ctx.selection)).toThrow()
      const raw = await ctx.approveWorkflow()
      ctx.review(raw)
      const asset = ctx.assembleAcceptedArticle(ctx.selection)
      ctx.review(asset)
      const publish = ctx.store.createTask({
        projectId: ctx.projectId, taskType: 'publish', agentRole: 'channel_discourse', title: 'R4 QA protocol only',
        parentTaskId: asset.taskId, accountTrackId: ctx.account.id, targetArtifactId: asset.id
      })
      const approval = ctx.store.requestPublishApproval(publish.id)
      const deps = { dataDir: ctx.dataDir, readCredential: () => 'loopback-fixture-key' }
      await expect(executeControlledPublish(ctx.store, deps, { taskId: publish.id })).rejects.toThrow(/审批/)
      expect(seen).toEqual([])
      ctx.store.resolveApproval(approval.id, 'approved')
      const response = await executeControlledPublish(ctx.store, deps, { taskId: publish.id })
      expect(response.record).toBeNull()
      expect(response.operation.status).toBe('submitted')
      const receipt = JSON.parse(response.operation.receiptJson!)
      expect(receipt).toMatchObject({ externalId: '10', categoryId: '7', visible: false, authenticatedVerified: true })
      expect(fixture.topics.get('10')).toMatchObject({ username: 'fixture_editor', category: '7' })
      expect(fixture.posts).toBe(1)
      expect(seen).toEqual(expect.arrayContaining(['POST /posts.json','GET /t/10.json']))
      expect(ctx.store.listPublishRecords(ctx.projectId)).toHaveLength(0)
      await expect(executeControlledPublish(ctx.store, deps, { taskId: publish.id })).rejects.toThrow(/对账/)
      expect(fixture.posts).toBe(1)
      const duplicate=ctx.store.createTask({projectId:ctx.projectId,taskType:'publish',agentRole:'channel_discourse',
        title:'Duplicate of exact reviewed article',parentTaskId:asset.taskId,accountTrackId:ctx.account.id,targetArtifactId:asset.id})
      ctx.store.resolveApproval(ctx.store.requestPublishApproval(duplicate.id).id,'approved')
      await expect(executeControlledPublish(ctx.store,deps,{taskId:duplicate.id})).rejects.toThrow(/对账/)
      expect(fixture.posts).toBe(1)
      // This is a protocol fixture receipt, never real Discourse or public content.
      console.info('R4_PROTOCOL_FIXTURE_ONLY', JSON.stringify({
        requestTrace: seen, status: response.operation.status,
        syntheticTopicId: receipt.externalId, syntheticCategory: receipt.categoryId, authenticatedVerified: receipt.authenticatedVerified,
        publishedRecords: ctx.store.listPublishRecords(ctx.projectId).length,
        postCount: fixture.posts
      }))
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
  it.each(['3.1.0','3.2.0'] as const)('refuses %s forged edition and altered live projection proof before assembly',async version=>{
    const ctx=await stageArticle({version})
    const raw=await ctx.approveWorkflow()
    ctx.review(raw)
    const run=getWorkflowRun(ctx.store,ctx.selection.runId)!
    const original=JSON.stringify(run.confirmed)
    const forged={...run.confirmed,pack:{...run.confirmed.pack,contentHash:'f'.repeat(64)}}
    ctx.store.db.prepare("UPDATE workflow_runs SET confirmed_json=? WHERE id=?").run(JSON.stringify(forged),run.id)
    expect(()=>ctx.assembleAcceptedArticle(ctx.selection)).toThrow(/PACK_APPROVAL_INVALID|PACK_ARTICLE_EDITION_UNAVAILABLE|current successful article Pack/)
    const cross={...run.confirmed,pack:{...run.confirmed.pack,version:'3.0.0'}}
    ctx.store.db.prepare("UPDATE workflow_runs SET confirmed_json=? WHERE id=?").run(JSON.stringify(cross),run.id)
    expect(()=>ctx.assembleAcceptedArticle(ctx.selection)).toThrow(/PACK_APPROVAL_INVALID|PACK_ARTICLE_EDITION_UNAVAILABLE|current successful article Pack/)
    ctx.store.db.prepare("UPDATE workflow_runs SET confirmed_json=? WHERE id=?").run(original,run.id)
    if(version==='3.2.0'){
      const originalItems=JSON.stringify(run.items)
      const changed=run.items.map(item=>({...item,input:{...item.input,editorialScope:JSON.stringify({topic:'Changed'})}}))
      ctx.store.db.prepare("UPDATE workflow_runs SET items_json=? WHERE id=?").run(JSON.stringify(changed),run.id)
      expect(()=>ctx.assembleAcceptedArticle(ctx.selection)).toThrow(/confirmed editorial input digest/)
      ctx.store.db.prepare("UPDATE workflow_runs SET items_json=? WHERE id=?").run(originalItems,run.id)
    }
    const sealed=listWorkflowItemOutputs(ctx.store,run.id).find(row=>row.outputKey==='qualityReceipt')!
    const proof=JSON.parse(JSON.parse(sealed.valueJson))
    const indexKey=proof.upstream.index.key as string
    const originalLookup=ctx.receiptStore.lookup.bind(ctx.receiptStore)
    const mock=vi.spyOn(ctx.receiptStore,'lookup').mockImplementation(key=>{
      const value=originalLookup(key)
      if(key!==indexKey||value.status!=='recorded')return value
      return {...value,receipt:{...value.receipt,output:{...(value.receipt.output as object),projectionProof:'forged'}}}
    })
    expect(()=>ctx.assembleAcceptedArticle(ctx.selection)).toThrow(/compact live projection/)
    mock.mockRestore()
    const intentList=ctx.receiptStore.listIntents.bind(ctx.receiptStore)
    const fake=vi.spyOn(ctx.receiptStore,'listIntents').mockImplementation(()=>{
      const intents=intentList()
      const real=intents.find(i=>i.runId===run.id)!
      return [...intents,{...real,operationKey:'synthetic-extra-effect',stepId:'unexpected-effect'}]
    })
    expect(()=>ctx.assembleAcceptedArticle(ctx.selection)).toThrow(/compact unexpected execution intent/)
    fake.mockRestore()
    const asset=ctx.assembleAcceptedArticle(ctx.selection)
    expect(ctx.assembleAcceptedArticle(ctx.selection).id).toBe(asset.id)
  })
  it.each(['public', 'private', 'unknown'] as const)('preserves the exact article and handles %s receipt', async outcome => {
    const ctx = await stageArticle()
    const { store, projectId, dataDir, selection } = ctx
    expect(ctx.parked).toMatchObject({ state: 'waiting_review', pendingReview: { stepId: 'accept' } })
    expect(() => ctx.assembleAcceptedArticle(selection)).toThrow(/PACK_ARTICLE/)
    const raw = await ctx.approveWorkflow()
    expect(() => ctx.assembleAcceptedArticle(selection)).toThrow(/owner artifact review/)
    ctx.review(raw)
    expect(() => ctx.assembleAcceptedArticle({ ...selection, bodyMarkdown: 'replacement' } as never)).toThrow()
    expect(() => ctx.assembleAcceptedArticle({ ...selection, candidateVersion: raw.versionNo + 1 })).toThrow(/version/)
    expect(() => ctx.assembleAcceptedArticle({ ...selection, categoryId: '99' })).toThrow(/destination/)
    const report = listWorkflowItemOutputs(store, selection.runId).find(row => row.outputKey === 'sourceReview')!
    const reportAsset = store.getAsset(report.assetId!)!
    const reportBytes = readFileSync(reportAsset.filePath)
    writeFileSync(reportAsset.filePath, 'replacement')
    expect(() => ctx.assembleAcceptedArticle(selection)).toThrow(/artifact bytes changed|successful article Pack/)
    writeFileSync(reportAsset.filePath, reportBytes)
    const foreign = store.createProject({ name: 'Other fixture', category: 'test' })
    const other = getProjectWorkflowHost(store, foreign.id, { ...ctx.deps })
    expect(() => other.assembleAcceptedArticle(selection)).toThrow(/RUN_UNAVAILABLE/)

    const asset = ctx.assembleAcceptedArticle(selection)
    expect(ctx.assembleAcceptedArticle(selection).id).toBe(asset.id)
    expect(asset.taskId).not.toBe(raw.taskId)
    expect(store.getTask(asset.taskId!)?.status).toBe('review')
    expect(store.getTask(raw.taskId!)?.targetArtifactId).toBe(raw.id)
    const exact = JSON.parse(readFileSync(raw.filePath, 'utf8'))
    const article = readContentPackage(asset)
    expect(article).toMatchObject({ title: exact.title, summary: exact.summary, bodyMarkdown: exact.bodyMarkdown,
      categoryKey: '7', sources: [expect.objectContaining({ evidenceHash: ctx.sourceEvidence[0]!.evidenceHash })] })
    const publish = store.createTask({
      projectId, taskType: 'publish', agentRole: 'channel_discourse', title: 'Fixture publication',
      parentTaskId: asset.taskId, accountTrackId: ctx.account.id
    })
    store.updateTask({ taskId: publish.id, targetArtifactId: asset.id })
    expect(() => store.requestPublishApproval(publish.id)).toThrow()
    ctx.review(asset)
    const approval = store.requestPublishApproval(publish.id)
    const http = new FakeDiscourse()
    http.publicAccess = outcome !== 'private'
    if (outcome === 'unknown') {
      http.mode = 'timeout-after-write'
      http.searchUnavailable = true
    }
    const deps = { dataDir, http, readCredential: () => 'fixture-key' }
    const request = { taskId: publish.id }
    await expect(executeControlledPublish(store, deps, request)).rejects.toThrow(/审批/)
    expect(http.posts).toBe(0)
    store.resolveApproval(approval.id, 'approved')
    await expect(executeControlledPublish(store, deps, { ...request, actor: 'agent' })).rejects.toThrow(/Agent/)
    // Re-open the immutable source evidence on the actual approval/dispatch path.
    const evidenceBytes = readFileSync(ctx.evidence.filePath)
    writeFileSync(ctx.evidence.filePath, '[]')
    await expect(executeControlledPublish(store, deps, request)).rejects.toThrow(/artifact bytes changed/)
    expect(http.posts).toBe(0)
    writeFileSync(ctx.evidence.filePath, evidenceBytes)

    const first = await executeControlledPublish(store, deps, request)
    expect(http.posts).toBe(1)
    expect([...http.topics.values()][0]).toMatchObject({ title: exact.title, category: '7' })
    expect([...http.topics.values()][0]!.raw).toContain(exact.bodyMarkdown)
    if (outcome !== 'public') {
      expect(() => store.registerPublish({
        ...request, accountTrackId: ctx.account.id, artifactId: asset.id, platformContentId: '10',
        publishedAt: new Date().toISOString(), publishedUrl: 'http://127.0.0.1:18080/t/10', evidenceRef: 'fixture'
      })).toThrow(/CONTROLLED_RECEIPT_REQUIRED/)
      await expect(executeControlledPublish(store, deps, request)).rejects.toThrow(/对账/)
      const duplicate = store.createTask({
        projectId, taskType: 'publish', agentRole: 'channel_discourse', title: 'Duplicate fixture publication',
        parentTaskId: asset.taskId, accountTrackId: ctx.account.id, targetArtifactId: asset.id
      })
      store.resolveApproval(store.requestPublishApproval(duplicate.id).id, 'approved')
      await expect(executeControlledPublish(store, deps, { taskId: duplicate.id })).rejects.toThrow(/对账/)
    }
    if (outcome === 'unknown') {
      expect(first).toMatchObject({ operation: { status: 'unknown' } })
      expect(first.record).toBeNull()
      const unknown = await reconcilePublishOperation(store, deps, { operationKey: first.operation.operationKey })
      expect(unknown.operation.status).toBe('unknown')
      expect(unknown.record).toBeNull()
      http.searchUnavailable = false
      const recovered = await reconcilePublishOperation(store, deps, { operationKey: first.operation.operationKey })
      expect(recovered.record).toMatchObject({ source: 'platform_api', platformContentId: '10' })
    } else if (outcome === 'private') {
      expect(first.operation).toMatchObject({ status: 'submitted' })
      expect(JSON.parse(first.operation.receiptJson!)).toMatchObject({
        externalId: '10', categoryId: '7', visible: false, authenticatedVerified: true
      })
      expect(first.record).toBeNull()
      expect(store.getTask(publish.id)?.status).toBe('needs_you')
    } else {
      expect(first.record).toMatchObject({ source: 'platform_api', platformContentId: '10' })
      expect(JSON.parse(first.operation.receiptJson!)).toMatchObject({
        authorUsername: 'fixture_editor', externalId: '10', categoryId: '7', visible: true, visibility: 'public'
      })
      const replay = await executeControlledPublish(store, deps, request)
      expect(replay.operation.operationKey).toBe(first.operation.operationKey)
      expect(replay.record?.id).toBe(first.record?.id)
    }
    expect(http.posts).toBe(1)
  })

  it('refuses a failed independent reviewer', async () => {
    const ctx = await stageArticle({ badReview: true })
    expect(ctx.parked).toMatchObject({ state: 'needs_review', outputs: { reviewPassed: false } })
    expect(() => ctx.assembleAcceptedArticle(ctx.selection)).toThrow(/successful article Pack/)
  })

  it('refuses a returned workflow output', async () => {
    const ctx = await stageArticle()
    const raw = await ctx.approveWorkflow()
    ctx.review(raw, 'reject')
    expect(() => ctx.assembleAcceptedArticle(ctx.selection)).toThrow(/PACK_ARTICLE/)
  })

  it('refuses dispatch after the destination category changes', async () => {
    const ctx = await stageArticle()
    ctx.review(await ctx.approveWorkflow())
    const asset = ctx.assembleAcceptedArticle(ctx.selection)
    ctx.review(asset)
    const publish = ctx.store.createTask({
      projectId: ctx.projectId, taskType: 'publish', agentRole: 'channel_discourse', title: 'Fixture publish',
      parentTaskId: asset.taskId, accountTrackId: ctx.account.id
    })
    ctx.store.updateTask({ taskId: publish.id, targetArtifactId: asset.id })
    const approval = ctx.store.requestPublishApproval(publish.id)
    ctx.store.resolveApproval(approval.id, 'approved')
    ctx.configure('8')
    const http = new FakeDiscourse()
    await expect(executeControlledPublish(ctx.store, { dataDir: ctx.dataDir, http, readCredential: () => 'fixture' },
      { taskId: publish.id })).rejects.toThrow(/destination/)
    expect(http.posts).toBe(0)
  })
})
