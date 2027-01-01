import { createServer } from 'node:http'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ExecutorRegistry } from '../../shared/workflow/executor-registry'
import { confirmPlan, planRun } from '../workflow/confirmation'
import { buildReviewSegments } from '../workflow/article-review-segments'
import { REVIEW_RUBRIC } from '../workflow/article-review-v2'
import { digestOf } from '../workflow/canonical'
import { AdeStore } from '../db/store'
import { confirmCostAuthorization } from '../db/cost-authorization'
import { getProjectWorkflowHost } from '../executor/workflow-host'
import { PACK_DOCKER_RUNTIME } from '../workflow/pack-docker-sandbox'
import type { ProvenPackSandbox } from '../workflow/pack-execution'
import { inspectProjectPack, packBytesHash } from '../workflow/pack-manifest'
import { composeRestrictedPacks, type RestrictedPackProjectApproval } from '../workflow/restricted-pack-composition'
import { proposal } from './protocol'
import { FirstFailure } from './diagnostics'

const kitId = { id: 'article-production', version: '3.0.0' }
const expectedPack = {
  ...kitId,
  manifestHash: 'afe9fedaafededa27021449acd11113e7f58c7a193b5cb9ad7513d471e70df42',
  contentHash: '9feef95bac429b1ba1aa296e140c812f1b4554a93d4d9a83724149a50281468c'
}
const roles = ['creative', 'compliance'] as const
const material = 'This synthetic fixture describes a fictional school application and is used only to test provenance.'
const candidate = JSON.stringify({
  title: '合成择校材料', summary: '本材料用于流程验证。', bodyMarkdown: '该案例描述虚构的择校申请。',
  locale: 'zh-CN', sourceIds: ['r33-fixture'], missingEvidence: []
})
const url = 'http://127.0.0.1/v1/chat/completions'
const budget = { spendUsd: 0, calls: 3, outputBytes: 262144, wallMs: 60000 } as const

function taskRevision(task: ReturnType<AdeStore['getTask']>) {
  if (!task) throw Error('FIXTURE_TASK')
  // The existing cost ledger records settlement while the workflow is active.
  const { actualCostRecorded: _meteringState, ...intent } = task
  return digestOf(intent)
}

function bootstrap(store: AdeStore, dir: string, distribution: string) {
  if (store.db.prepare('SELECT 1 FROM projects LIMIT 1').get()) throw Error('FIXTURE_BOOTSTRAP_INCOMPLETE')
  const project = store.createProject({ name: 'R3.3 synthetic only', category: 'fixture' })
  const projectId = project.id
  const packDir = join(project.projectDir, '.oaw', 'packs', 'article-production@3.0.0')
  mkdirSync(packDir, { recursive: true })
  cpSync(distribution, packDir, { recursive: true })
  const task = store.createTask({ projectId, title: 'Synthetic workflow', description: 'Fixture', taskType: 'content', agentRole: 'creative' })
  const capture = store.createTask({ projectId, title: 'Synthetic capture', description: 'Fixture', taskType: 'research', agentRole: 'research' })
  const run = store.createAgentRun({ projectId, taskId: capture.id, agentRole: 'research', status: 'running' })
  const captureDir = join(dir, 'runs', run.id)
  mkdirSync(captureDir, { recursive: true })
  const evidence = {
    sourceId: 'r33-fixture', canonicalUrl: 'https://fixture.invalid/capture', retrievedAt: new Date().toISOString(),
    evidenceHash: digestOf({ material, fixture: 1 }), materialSha256: packBytesHash(Buffer.from(material)),
    permission: 'own', jurisdiction: 'Synthetic', locator: 'Fixture paragraph'
  }
  const sources = [
    { name: 'material', schema: 'article.material@1', content: material },
    { name: 'evidence', schema: 'article.evidence@1', content: JSON.stringify([evidence]) }
  ].map(({ name, schema, content }) => {
    const filePath = join(captureDir, name)
    writeFileSync(filePath, content, { flag: 'wx' })
    const sha256 = packBytesHash(Buffer.from(content))
    const asset = store.createAsset({ projectId, taskId: capture.id, runId: run.id, skuId: null, kind: 'text',
      filePath, sha256, verificationStatus: 'verified', versionNo: 1, durationMs: null })
    return { projectId, artifactId: asset.id, schema, version: 1, sha256 }
  })
  store.updateAgentRun(run.id, { status: 'succeeded', artifactIds: sources.map((ref) => ref.artifactId) })
  store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(capture.id)
  for (const role of roles) {
    store.setRuntimeBinding({ projectId, agentRole: role, runtimeId: 'local_builtin', modelOverride: 'fixture-' + role })
  }
  confirmCostAuthorization(store, { projectId, billingMode: 'free', allowedRuntimeIds: ['local_builtin'], extraSpendCapUsd: 0 })
  return { projectId, taskId: task.id, capture: capture.id, run: run.id, sources, evidence }
}

export function createFixture(dir: string, distribution: string, sandbox: ProvenPackSandbox, audience: string, epoch: number) {
  // This staging fixture requires HTTP over a private Unix-domain socket.
  // The desktop's authenticated TCP restricted-text route is separate.
  if (process.platform === 'win32') throw Error('UNIX_FIXTURE_REQUIRED')
  const store = new AdeStore(join(dir, 'fixture.sqlite'), dir)
  const marker = join(dir, 'fixture.json')
  if (!existsSync(marker)) {
    writeFileSync(marker, JSON.stringify(bootstrap(store, dir, distribution)), { flag: 'wx' })
  }
  const { projectId, taskId, capture, run, sources, evidence } = JSON.parse(readFileSync(marker, 'utf8')) as ReturnType<typeof bootstrap>
  const socket = join(dir, 'fixture.sock')
  const policy: RestrictedPackProjectApproval = {
    installs: [{ pack: expectedPack, projectId, enabled: true, approvedBy: 'r33-staging-authority', revision: 1 }],
    taskIds: [taskId], sourceArtifacts: sources,
    routes: roles.map((role) => ({
      id: 'fixture-' + role, revision: 1, approvedBy: 'r33-staging-authority', enabled: true,
      projectId, role, provider: 'openai-chat-text/v1', model: 'fixture-' + role, url, allowPlainHttp: true,
      timeoutMs: 5000, fixtureSocket: socket
    })),
    authority: { executors: ['article-index@3.0.0', 'article-gate@3.0.0'],
      capabilities: ['agent_session_execution', 'tool.run.isolated'] }
  }

  // Synchronous host construction and preview compute digests without dispatch.
  let diagnostics: FirstFailure | undefined
  let live: () => void = () => undefined
  const composed = composeRestrictedPacks(store, dir, {
    projectApproval(id) {
      if (id !== projectId) return
      live()
      return policy
    },
    sandboxFor: () => sandbox
  })
  const denied = async () => { throw Error('UNRESTRICTED_SESSION_UNAVAILABLE') }
  const host = getProjectWorkflowHost(store, projectId, {
    observeItemFailure: (error, state) => diagnostics?.workflow(error, state),
    ...composed, dataDir: dir, registry: new ExecutorRegistry(),
    authorityFor: () => ({ executors: [], capabilities: [] }),
    sessions: { openForRun: denied, send: denied, stopRun: denied,
      cancelRun: () => false, close: () => undefined, sessionAdapterFingerprint: () => null }
  })
  const items = [{ itemId: 'article', input: {
    sourceMaterial: JSON.stringify(sources[0]), sourceEvidence: JSON.stringify(sources[1])
  } }]
  const task = store.getTask(taskId)
  const project = store.getProject(projectId)
  if (!task || !project) throw Error('FIXTURE_STATE')
  const pack = inspectProjectPack(project.projectDir, kitId).snapshot.ref
  if (digestOf(pack) !== digestOf(expectedPack)) throw Error('FIXTURE_PACK')
  const { kit, plan } = host.previewPack(pack, kitId, taskId)
  const routes = roles.map((role) => {
    const route = policy.routes.find((r) => r.role === role)!
    return { role, id: route.id, revision: route.revision, model: route.model, protocol: route.provider,
      hash: composed.restrictedText!.resolve(projectId, role).hash, destination: digestOf({ url, socket }) }
  })
  live = () => { throw Error('GRANT_REQUIRED') }
  const draft = planRun({ plan, items, pack, budget, modelConfig: routes })
  const binding = proposal.parse({
    version: 1, scope: 'synthetic-only', audience, epoch, projectId, taskId,
    taskRevision: taskRevision(task), operationKey: digestOf({ projectId, taskId, itemId: 'article', action: 'stage-review-candidate' }),
    itemId: 'article', pack, kit: { ...kitId, digest: digestOf(kit) },
    planHash: draft.planHash, inputDigest: draft.sections.inputs, runtimeHash: sandbox.resolve!(PACK_DOCKER_RUNTIME),
    routes, sources: sources.map((s) => ({ ...s, acceptedTask: capture, successfulRun: run })),
    action: 'stage-review-candidate', destination: 'worker-private', budget
  })
  const segmentRefs = buildReviewSegments(material, JSON.stringify([evidence])).map(({ text: _text, ...ref }) => ref)
  const article = JSON.parse(candidate)
  const review = JSON.stringify({
    schemaVersion: 3, verdict: 'pass', jurisdiction: evidence.jurisdiction,
    rubric: Object.fromEntries(REVIEW_RUBRIC.map((key) => [key, 'pass'])),
    reasons: ['合成审核结果。'],
    claims: [article.title, article.summary, article.bodyMarkdown].map((claimText) => ({
      ...evidence, claimText, segmentRefs, status: 'supported', reason: '合成演练。'
    }))
  })
  const replies = [
    { model: 'fixture-creative', output: { facts: 'Synthetic source facts' } },
    { model: 'fixture-creative', output: { draft: candidate } },
    { model: 'fixture-compliance', output: { candidate, report: review } }
  ]
  let calls = 0
  const responder = createServer(async (request, response) => {
    try {
      live()
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions' || request.headers.authorization) {
        throw Error('FIXTURE_REQUEST')
      }
      let bytes = 0
      const chunks: Buffer[] = []
      for await (const chunk of request) {
        bytes += chunk.length
        if (bytes > budget.outputBytes) throw Error('FIXTURE_REQUEST')
        chunks.push(chunk)
      }
      live()
      const payload = JSON.parse(Buffer.concat(chunks).toString())
      const reply = replies[calls]
      if (!reply || payload.model !== reply.model) throw Error('FIXTURE_MODEL')
      calls++
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        id: 'r33-synthetic-' + calls, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: reply.model,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(reply.output) } }]
      }))
    } catch (error) {
      diagnostics?.modelRequest(error)
      response.writeHead(403).end()
    }
  })
  let runId: string | undefined
  return {
    binding, responder, socket,
    check() { live() },
    cancel() { if (runId) host.coordinator.cancelRun(runId) },
    async execute(check: () => void, onStarted?: (runId: string) => void, failure = new FirstFailure()) {
      diagnostics = failure
      const end = performance.now() + budget.wallMs
      live = () => {
        try { check() } catch (error) {
          failure.policy(error)
          throw error
        }
        if (performance.now() >= end) {
          failure.deadline()
          throw Error('FIXTURE_DEADLINE_OR_REVISION')
        }
        try {
          if (taskRevision(store.getTask(taskId)) !== binding.taskRevision) throw Error('FIXTURE_DEADLINE_OR_REVISION')
        } catch (error) {
          failure.revision()
          throw error
        }
      }
      const watchdog = setInterval(() => {
        try { live() } catch { if (runId) host.coordinator.cancelRun(runId) }
      }, 100)
      try {
        live()
        const confirmed = confirmPlan(draft)
        const run = host.coordinator.startRun({ kit, pack, projectId, taskId, items, confirmed,
          requestId: binding.operationKey, budget, modelConfig: routes })
        runId = run.runId
        if (run.status !== 'started' || run.planHash !== binding.planHash || run.taskId !== taskId) throw Error('RUN_CORRELATION')
        onStarted?.(runId)
        await host.coordinator.waitUntilQuiescent(runId)
        live()
        const item = host.coordinator.status(runId).items[0]
        if (item?.state !== 'waiting_review') failure.workflow(undefined, item?.state)
        if (calls !== budget.calls || item?.itemId !== binding.itemId || item.state !== 'waiting_review' ||
            item.pendingReview?.stepId !== 'accept' || item.outputs?.articleCandidate !== candidate ||
            item.outputs.reviewPassed !== true || item.artifactRefs?.length ||
            item.pendingReview.candidateDigest !== digestOf(item.outputs.qualityReceipt)) throw Error('FIXTURE_OUTPUT')
        const workflowRecords = ['index', 'extract', 'draft', 'review', 'gate'].map((node) => {
          const key = item.receiptRefs?.[node] ?? ''
          const found = host.receiptStore.lookup(key)
          if (found.status !== 'recorded' || found.intent.projectId !== projectId || found.intent.runId !== runId ||
              found.intent.itemId !== binding.itemId || found.intent.stepId !== node || found.receipt.operationKey !== key) {
            throw Error('WORKFLOW_RECEIPT')
          }
          return { node, operationKey: key, record: found }
        })
        return { runId, workflowRecords, outputs: item.outputs }
      } catch (error) {
        failure.fixture(error)
        if (runId) host.coordinator.cancelRun(runId)
        throw error
      } finally {
        clearInterval(watchdog)
        diagnostics = undefined
        live = () => { throw Error('GRANT_REQUIRED') }
      }
    },
    close() { store.close() }
  }
}
