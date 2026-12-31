import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WORKFLOW_KIT_EXECUTOR_ID } from '../../shared/execution-contract'
import { workflowOutputsDir } from '../executor/workflow-deliverables'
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
import { confirmPlan, planRun } from '../workflow/confirmation'
import type { IsolatedInvocation, ProvenPackSandbox } from '../workflow/pack-execution'
import { createLocalPackDockerSandbox, PACK_DOCKER_RUNTIME } from '../workflow/pack-docker-sandbox'
import type { LocalDockerPin } from '../workflow/pack-docker-transport'
import { inspectProjectPack, packBytesHash } from '../workflow/pack-manifest'
import { buildProjectPackCatalog } from '../workflow/project-pack-catalog'
import { govukSourceProfile, GOVUK_SOURCE_KEYS } from '../executor/govuk-source-profiles'
import { segmentFixture } from './fixtures/article-review-segments'
import { GOVUK_EVIDENCE, GOVUK_INPUTS, GOVUK_MATERIAL } from './fixtures/article-review-v2'
import { createRunFixture, disposeRunFixture, type RunFixture } from './helpers/workflow-run-fixture'

const selection = { id: 'article-production', version: '3.0.0' }
const distribution = join(__dirname, '../../../packs/article-production@3.0.0')
const program = readFileSync(join(distribution, 'tools/check.py'))
const fixtureHash = 'a'.repeat(64)
const fixtures: RunFixture[] = []
const model = 'synthetic-compliance'
const NOW = Date.parse('2026-12-31T00:00:00Z')
afterEach(() => {
  vi.restoreAllMocks()
  for (const fixture of fixtures.splice(0)) {
    disposeProjectWorkflowHost(fixture.store)
    disposeRunFixture(fixture)
  }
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
} = {}) {
  vi.spyOn(Date, 'now').mockReturnValue(NOW)
  const fixture = createRunFixture()
  fixtures.push(fixture)
  const { store, projectId, dataDir: projectRoot, artifacts } = fixture
  const packDir = join(projectRoot, '.oaw', 'packs', 'article-production@3.0.0')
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
    const result = spawnSync('python3', ['-I', '-B', '-c', program.toString(), ...invocation.argv], {
      input: invocation.stdin, env: { PATH: process.env.PATH }, maxBuffer: invocation.limits.outputBytes,
      timeout: invocation.limits.wallMs, stdio: ['pipe', 'pipe', 'pipe']
    })
    if (result.error || result.status === null) throw result.error ?? Error('Python fixture did not exit normally')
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
    ...fingerprint, verifiedAt: new Date(NOW).toISOString(), result: 'verified', source: HOST_SESSION_ADAPTER_VERIFICATION_SOURCE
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
    registry: fixture.registry, dataDir: projectRoot, packExecutionFor: () => packExecution,
    sessions: {
      openForRun: unrestrictedOpen,
      ...(options.noRestricted ? {} : { openRestrictedForRun: restrictedOpen }),
      send, close: () => {}, cancelRun: () => true,
      stopRun: vi.fn(),
      sessionAdapterFingerprint: (runtime) => runtime === 'cli_codex' ? fingerprint : null
    },
    authorityFor: () => ({ executors: ['article-index@3.0.0', 'article-gate@3.0.0'],
      capabilities: ['tool.run.isolated', 'agent_session_execution'] }),
    artifactsFor: () => artifacts
  }
  const host = getProjectWorkflowHost(store, projectId, deps)
  let request = 0
  const start = (patch: Partial<typeof source> = {}) => {
    const { kit, plan } = host.previewPack(pack, selection)
    const items = [{ itemId: 'article', input: {
      sourceMaterial: JSON.stringify({ ...source, ...patch }), sourceEvidence: JSON.stringify(metadata)
    } }]
    return host.coordinator.startRun({ kit, pack, projectId, taskId: task.id, items,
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
