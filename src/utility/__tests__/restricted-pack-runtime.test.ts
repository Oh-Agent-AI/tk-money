import { PACK_FIXTURE_PYTHON_ARGS, packFixturePythonEnv } from './helpers/pack-fixture-python'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentSessionService } from '../agent-session/service'
import { confirmCostAuthorization } from '../db/cost-authorization'
import { createUtilityRuntime } from '../index'
import { builtinKitCatalog } from '../kits'
import { confirmPlan, planRun } from '../workflow/confirmation'
import { createLocalPackDockerSandbox, PACK_DOCKER_RUNTIME } from '../workflow/pack-docker-sandbox'
import type { LocalDockerPin } from '../workflow/pack-docker-transport'
import type { IsolatedInvocation, ProvenPackSandbox } from '../workflow/pack-execution'
import { inspectProjectPack, packBytesHash } from '../workflow/pack-manifest'
import { canonicalJson, sha256Hex } from '../workflow/canonical'
import type { RestrictedPackProjectApproval } from '../workflow/restricted-pack-composition'
import { segmentFixture } from './fixtures/article-review-segments'
import { GOVUK_EVIDENCE, GOVUK_MATERIAL } from './fixtures/article-review-v2'

const kitId = { id: 'article-production', version: '3.0.0' }
const distribution = join(__dirname, '../../../packs/article-production@3.0.0')
const program = readFileSync(join(distribution, 'tools/check.py'))
const token = 'synthetic-r31-credential'
const cleanup: Array<() => void | Promise<void>> = []

async function bounded<T>(promise: Promise<T>, label: string, timeoutMs = 15_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error(label)), timeoutMs)
    })])
  } finally { clearTimeout(timer) }
}

afterEach(async () => {
  const errors: unknown[] = []
  try {
    for (const dispose of cleanup.splice(0).reverse()) {
      try { await dispose() } catch (error) { errors.push(error) }
    }
  } finally {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  }
  if (errors.length) throw new AggregateError(errors, 'R3.1 fixture cleanup failed')
}, 30_000)

function fixture(url = 'http://127.0.0.1:4090/v1/chat/completions', timeoutMs = 5000, optedIn = true, realSandbox?: ProvenPackSandbox) {
  vi.stubEnv('ADE_SEED_DEMO', '0')
  vi.stubEnv('ADE_DISABLE_PROTOCOL_REVERIFY', '1')
  vi.stubEnv('ADE_RUNTIME_FORCE_LOGIN_SHELL', '0')
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-31T00:00:00Z'))
  const dataDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'r31-pack-')))
  let policy: RestrictedPackProjectApproval | undefined
  const runTool = vi.fn(async (invocation: IsolatedInvocation) => {
    expect(Buffer.from(invocation.program)).toEqual(program)
    const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', [...PACK_FIXTURE_PYTHON_ARGS, program.toString(), ...invocation.argv], {
      input: invocation.stdin, env: packFixturePythonEnv(), maxBuffer: invocation.limits.outputBytes,
      timeout: invocation.limits.wallMs
    })
    if (result.error || result.status === null) throw result.error ?? Error('Fixture checker failed')
    return { status: 'exited' as const, exitCode: result.status, stdout: result.stdout, stderrBytes: result.stderr.length }
  })
  const sandbox = realSandbox ?? {
    resolve: (id: string) => id === PACK_DOCKER_RUNTIME ? 'a'.repeat(64) : undefined,
    open: () => ({ run: runTool, stop: async () => true })
  }
  const unrestricted = vi.spyOn(AgentSessionService.prototype, 'openForRun').mockRejectedValue(Error('unrestricted session'))
  const credential = vi.fn(() => token)
  const runtime = createUtilityRuntime({
    dataDir, dbPath: ':memory:',
    ...(optedIn ? { restrictedPacks: {
      projectApproval: (id: string) => policy?.installs[0]?.projectId === id ? policy : undefined,
      sandboxFor: () => sandbox
    } } : {})
  })
  const runs = new Set<string>()
  let workflowHost: ReturnType<typeof runtime.workflowHostFor> | undefined
  cleanup.push(async () => {
    await bounded(runtime.stopPeriodicChecks(), 'R3.1 periodic checks did not stop')
    // Cancel and join any interrupted case before closing the real store. Do
    // not dispose underneath an in-flight host or treat an unjoined run as success.
    for (const runId of runs) {
      const coordinator = workflowHost!.coordinator
      if (coordinator.status(runId).items.some(item => item.state === 'running')) coordinator.cancelRun(runId)
      await bounded(coordinator.waitUntilQuiescent(runId), 'R3.1 workflow did not quiesce during cleanup')
    }
    runtime.store.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const { store } = runtime
  const project = store.createProject({ name: 'Synthetic R3.1 project', category: 'article fixture' })
  const projectId = project.id
  const packDir = join(project.projectDir, '.oaw', 'packs', 'article-production@3.0.0')
  mkdirSync(packDir, { recursive: true })
  cpSync(distribution, packDir, { recursive: true })
  const pack = inspectProjectPack(project.projectDir, kitId).snapshot.ref
  const task = store.createTask({ projectId, title: 'Synthetic workflow', description: 'Fixtures', taskType: 'content', agentRole: 'creative' })
  const capture = store.createTask({ projectId, title: 'Synthetic source', description: 'Fixtures', taskType: 'research', agentRole: 'research' })
  const sourceRun = store.createAgentRun({ projectId, taskId: capture.id, agentRole: 'research', status: 'running' })
  const captureDir = join(dataDir, 'runs', sourceRun.id)
  mkdirSync(captureDir, { recursive: true })
  const sourceArtifacts = [
    { name: 'material', schema: 'article.material@1', text: GOVUK_MATERIAL },
    { name: 'evidence', schema: 'article.evidence@1', text: JSON.stringify([GOVUK_EVIDENCE]) }
  ].map(({ name, schema, text }, index) => {
    const filePath = join(captureDir, name)
    writeFileSync(filePath, text)
    const versionNo = index + 1
    const sha256 = packBytesHash(Buffer.from(text))
    const asset = store.createAsset({ projectId, taskId: capture.id, runId: sourceRun.id, skuId: null,
      kind: 'text', filePath, sha256, verificationStatus: 'verified', versionNo, durationMs: null })
    return { projectId, artifactId: asset.id, schema, version: versionNo, sha256 }
  })
  store.updateAgentRun(sourceRun.id, { status: 'succeeded', artifactIds: sourceArtifacts.map((ref) => ref.artifactId) })
  // Fixture state for an independently accepted capture.
  store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(capture.id)
  const roles = ['creative', 'compliance'] as const
  policy = {
    installs: [{ pack, projectId, enabled: true, approvedBy: 'fixture-operator', revision: 1 }],
    routes: roles.map((role) => ({ id: `route-${role}`, revision: 1, approvedBy: 'fixture-operator', enabled: true,
      projectId, role, provider: 'openai-chat-text/v1', model: `fixture-${role}`, url, allowPlainHttp: true, credential, timeoutMs })),
    sourceArtifacts, taskIds: [task.id],
    authority: { executors: ['article-index@3.0.0', 'article-gate@3.0.0'],
      capabilities: ['agent_session_execution', 'tool.run.isolated'] }
  }
  for (const role of roles) store.setRuntimeBinding({ projectId, agentRole: role, runtimeId: 'local_builtin', modelOverride: `fixture-${role}` })
  confirmCostAuthorization(store, { projectId, billingMode: 'free', allowedRuntimeIds: ['local_builtin'], extraSpendCapUsd: 0 })
  const host = workflowHost = runtime.workflowHostFor(projectId)
  const preview = () => host.previewPack(pack, kitId, task.id)
  const items = [{ itemId: 'article', input: {
    sourceMaterial: JSON.stringify(sourceArtifacts[0]), sourceEvidence: JSON.stringify(sourceArtifacts[1])
  } }]
  const prepare = () => {
    const { kit, plan } = preview()
    return { kit, pack, projectId, taskId: task.id, items, requestId: 'synthetic-r31', confirmed: confirmPlan(planRun({ plan, items, pack })) }
  }
  const start = () => {
    const runId = host.coordinator.startRun(prepare()).runId
    runs.add(runId)
    return runId
  }
  const result = async (runId: string) => {
    runs.add(runId)
    await host.coordinator.waitUntilQuiescent(runId)
    return host.coordinator.status(runId).items[0]!
  }
  return { store, projectId, dataDir, task, host, pack, preview, prepare, start, result, unrestricted, credential, runTool,
    stopPeriodicChecks: runtime.stopPeriodicChecks, bot: runtime.bot,
    replacePolicy: (change: (current: RestrictedPackProjectApproval) => RestrictedPackProjectApproval) => {
      policy = change(policy!)
    } }
}

describe('R3.1 trusted utility host preview', () => {
  it('stops embedded periodic checks before closing the store (idempotently)', async () => {
    vi.useFakeTimers()
    try {
      const ctx = fixture()
      const check = vi.spyOn(ctx.bot, 'runDueChecksForAllProjects')
      await ctx.stopPeriodicChecks()
      await ctx.stopPeriodicChecks()
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
      expect(check).not.toHaveBeenCalled()
      expect(ctx.store.getProject(ctx.projectId)).toBeTruthy()
    } finally { vi.useRealTimers() }
  })

  it.skipIf(process.platform !== 'win32')('denies even a syntactically valid POSIX fixtureSocket on Windows before dispatch', () => {
    const ctx = fixture()
    ctx.replacePolicy(policy => ({ ...policy, routes: policy.routes.map(({ credential: _credential, ...entry }) =>
      ({ ...entry, url: 'http://127.0.0.1/v1/chat/completions', fixtureSocket: '/tmp/r33-fixture.sock' })) }))
    expect(() => ctx.preview()).toThrow('PACK_TEXT_ROUTE_INVALID')
    expect(ctx.credential).not.toHaveBeenCalled()
    expect(ctx.runTool).not.toHaveBeenCalled()
    expect(ctx.unrestricted).not.toHaveBeenCalled()
  })

  it('leaves the default utility host blocked even with files on disk', () => {
    const ctx = fixture(undefined, undefined, false)
    expect(() => ctx.preview()).toThrow('PACK_PROJECT_UNAVAILABLE')
    expect(ctx.credential).not.toHaveBeenCalled()
    expect(ctx.unrestricted).not.toHaveBeenCalled()
  })

  it('stages registered capture bytes and rejects a provider revoked before dispatch', async () => {
    const ctx = fixture()
    const runTool = ctx.runTool.getMockImplementation()!
    ctx.runTool.mockImplementationOnce(async (invocation) => {
      const result = await runTool(invocation)
      expect(result.exitCode).toBe(0)
      ctx.replacePolicy((policy) => ({
        ...policy,
        routes: policy.routes.map((route) => ({ ...route, enabled: false }))
      }))
      return result
    })
    const runId = ctx.start()
    expect(await ctx.result(runId)).toMatchObject({ state: 'failed', error: 'PACK_TEXT_ROUTE_UNAVAILABLE' })
    expect(ctx.runTool).toHaveBeenCalledOnce()
    expect(ctx.store.listAgentRuns(ctx.task.id)).toHaveLength(0)
    expect(ctx.credential).not.toHaveBeenCalled()
    expect(ctx.unrestricted).not.toHaveBeenCalled()
  })

  it('binds exact install, route and task revisions without reading credentials', () => {
    const ctx = fixture()
    const prepared = ctx.prepare()
    expect(ctx.preview()).toMatchObject({ kit: kitId, plan: { packHostApprovalHash: expect.stringMatching(/^[a-f0-9]{64}$/) } })
    expect(builtinKitCatalog().lookup(kitId.id, '2.1.0').status).toBe('ok')
    expect(builtinKitCatalog().lookup(kitId.id, kitId.version).status).toBe('unknown_version')
    expect(() => ctx.host.previewPack({ ...ctx.pack, contentHash: 'b'.repeat(64) }, kitId, ctx.task.id)).toThrow('PACK_APPROVAL_INVALID')
    expect(() => ctx.host.previewPack(ctx.pack, kitId)).toThrow('PACK_TASK_NOT_APPROVED')
    ctx.replacePolicy((policy) => ({ ...policy, installs: policy.installs.map((entry) => ({ ...entry, revision: 2 })) }))
    expect(() => ctx.host.coordinator.startRun(prepared)).toThrow()
    const second = ctx.prepare()
    ctx.replacePolicy((policy) => ({ ...policy, routes: policy.routes.map((entry) => ({ ...entry, revision: 2 })) }))
    expect(() => ctx.host.coordinator.startRun(second)).toThrow()
    expect(ctx.credential).not.toHaveBeenCalled()
    expect(ctx.unrestricted).not.toHaveBeenCalled()
  })

  it('binds each schema prompt in confirmation and rejects old Pack plans after a schema relock', () => {
    const ctx=fixture()
    const stale=ctx.prepare()
    const initial=ctx.preview()
    const projectDir=ctx.store.getProject(ctx.projectId)!.projectDir
    const dir=join(projectDir,'.oaw','packs','article-production@3.0.0')
    const path='schemas/extract.schema.json'
    const contents=JSON.parse(readFileSync(join(dir,path),'utf8'))
    contents.properties.contextNote={type:'string'}
    const bytes=Buffer.from(JSON.stringify(contents))
    writeFileSync(join(dir,path),bytes)
    const lockPath=join(dir,'lock.json')
    const lock=JSON.parse(readFileSync(lockPath,'utf8'))
    lock.files.find((member:{path:string})=>member.path===path).sha256=packBytesHash(bytes)
    writeFileSync(lockPath,JSON.stringify(lock))
    const changed=inspectProjectPack(projectDir,kitId).snapshot.ref
    expect(changed.contentHash).not.toBe(ctx.pack.contentHash)
    expect(()=>ctx.preview()).toThrow()
    expect(()=>ctx.host.previewPack(changed,kitId,ctx.task.id)).toThrow('PACK_APPROVAL_INVALID')
    ctx.replacePolicy(policy=>({...policy,installs:policy.installs.map(install=>({...install,pack:changed,revision:install.revision+1}))}))
    const fresh=ctx.host.previewPack(changed,kitId,ctx.task.id)
    expect(fresh.plan.packHostApprovalHash).not.toBe(initial.plan.packHostApprovalHash)
    expect(()=>ctx.host.coordinator.startRun(stale)).toThrow()
    expect(()=>ctx.host.coordinator.startRun({...stale,pack:changed})).toThrow()
    expect(ctx.credential).not.toHaveBeenCalled()
  })
  it('reports live capability, runtime binding, route and installation denials', () => {
    const ctx = fixture()
    const initial = ctx.preview()
    ctx.store.setRuntimeBinding({ projectId: ctx.projectId, agentRole: 'compliance', runtimeId: 'cli_dsh_external', modelOverride: 'fixture-compliance' })
    expect(() => ctx.preview()).toThrow('PACK_TEXT_BINDING_MISMATCH')
    ctx.store.setRuntimeBinding({ projectId: ctx.projectId, agentRole: 'compliance', runtimeId: 'local_builtin', modelOverride: 'fixture-compliance' })
    ctx.replacePolicy((policy) => ({ ...policy, routes: policy.routes.map((entry) => ({ ...entry, enabled: false })) }))
    expect(() => ctx.preview()).toThrow('PACK_TEXT_ROUTE_UNAVAILABLE')
    ctx.replacePolicy((policy) => ({ ...policy, routes: policy.routes.map((entry) =>
      Object.assign({ ...entry, enabled: true }, { provider: 'unknown' })) }))
    expect(() => ctx.preview()).toThrow('PACK_TEXT_ROUTE_INVALID')
    ctx.replacePolicy((policy) => ({ ...policy, routes: [], authority: { ...policy.authority, capabilities: ['tool.run.isolated'] } }))
    expect(() => ctx.preview()).toThrow('PACK_AGENT_CAPABILITY_UNAVAILABLE')
    ctx.replacePolicy((policy) => ({ ...policy, authority: { ...policy.authority, capabilities: initial.plan.requiredCapabilities } }))
    expect(() => ctx.preview()).toThrow('PACK_TEXT_ROUTE_UNAVAILABLE')
    ctx.replacePolicy((policy) => ({ ...policy, installs: policy.installs.map((entry) => ({ ...entry, enabled: false })) }))
    expect(() => ctx.preview()).toThrow('PACK_APPROVAL_INVALID')
    expect(ctx.credential).not.toHaveBeenCalled()
    expect(ctx.unrestricted).not.toHaveBeenCalled()
  })

  it('denies a hostname route without a DNS lookup and rejects unregistered refs before tool or model dispatch', async () => {
    const ctx = fixture()
    const prepared = ctx.prepare()
    prepared.items[0]!.input.sourceMaterial = JSON.stringify({ projectId: ctx.projectId, artifactId: 'foreign', version: 1,
      schema: 'article.material@1', sha256: 'a'.repeat(64), path: '/private/synthetic' })
    const { plan } = ctx.preview()
    prepared.confirmed = confirmPlan(planRun({ plan, items: prepared.items, pack: ctx.pack }))
    const runId = ctx.host.coordinator.startRun(prepared).runId
    expect(await ctx.result(runId)).toMatchObject({ state: 'failed', error: 'PACK_ARTIFACT_INVALID' })
    expect(ctx.runTool).not.toHaveBeenCalled()
    ctx.replacePolicy((policy) => ({ ...policy, routes: policy.routes.map((entry) => ({ ...entry, url: 'https://example.invalid/v1/chat/completions' })) }))
    expect(() => ctx.preview()).toThrow('PACK_TEXT_ROUTE_INVALID')
    expect(ctx.credential).not.toHaveBeenCalled()
  })
})

async function loopback(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = createServer(handler)
  cleanup.push(() => bounded(new Promise<void>((resolve, reject) => {
    server.closeAllConnections()
    server.close(error => error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve())
  }), 'R3.1 loopback server did not close'))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('Missing loopback address')
  return `http://127.0.0.1:${address.port}/v1/chat/completions`
}

function response(model: string, content: string) {
  return { id: 'fixture-completion', object: 'chat.completion', created: 1, model,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }
}
const strataTimings = {
  cache_n: 4, prompt_n: 6, prompt_ms: 12.5, prompt_per_token_ms: 2, prompt_per_second: 480,
  predicted_n: 5, predicted_ms: 20, predicted_per_token_ms: 4, predicted_per_second: 250,
  draft_n: 4, draft_n_accepted: 2
}
const discardedReasoning = 'synthetic reasoning must not enter outputs or receipts'


async function body(req: IncomingMessage) {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

async function waitForLoopbackRequest(requestReceived: Promise<void>,
  completed: Promise<{ error?: string; state: string }>): Promise<void> {
  // A pre-dispatch checker/provider failure must fail with its actual outcome,
  // not hang awaiting a nonexistent HTTP request.
  await bounded(Promise.race([requestReceived, completed.then(result => {
    throw Error('R3.1 terminated before loopback request: ' + (result.error ?? result.state))
  })]), 'R3.1 loopback request was never received')
}

describe('R3.1 loopback transport through the utility host', () => {
  it('reports the real pre-dispatch terminal failure instead of waiting for HTTP', async () => {
    let calls = 0
    let received!: () => void
    const requestReceived = new Promise<void>(resolve => { received = resolve })
    const url = await loopback((_req, res) => { calls++; received(); res.writeHead(500).end() })
    const ctx = fixture(url)
    ctx.runTool.mockRejectedValueOnce(Error('SYNTHETIC_INDEX_FAILURE'))
    const completed = ctx.result(ctx.start())
    const result = await completed
    expect(result.state).toBe('failed')
    expect(result.error).toBeTruthy()
    await expect(waitForLoopbackRequest(requestReceived, completed))
      .rejects.toThrow('R3.1 terminated before loopback request: ' + result.error)
    expect(calls).toBe(0)
    expect(ctx.credential).not.toHaveBeenCalled()
    expect(ctx.unrestricted).not.toHaveBeenCalled()
  })

  it('sends only text and binds observed model and distinct role sessions to receipts', async () => {
    const requests: Array<{ url?: string; authorization?: string; payload: Awaited<ReturnType<typeof body>> }> = []
    const author = segmentFixture()
    const url = await loopback(async (req, res) => {
      const payload = await body(req)
      requests.push({ url: req.url, authorization: req.headers.authorization, payload })
      const prompt = payload.messages[0].content
      const output = prompt.startsWith('Extract') ? { facts: 'Synthetic source facts' }
        : prompt.startsWith('Draft') ? { draft: author.outputs.articleCandidate }
        : { candidate: author.outputs.articleCandidate, report: JSON.stringify(author.review) }
      const compatible = response(payload.model, JSON.stringify(output))
      Object.assign(compatible, { timings: strataTimings })
      Object.assign(compatible.choices[0]!.message, { reasoning_content: discardedReasoning })
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(compatible))
    })
    const ctx = fixture(url)
    const result = await ctx.result(ctx.start())
    expect(result, result.error).toMatchObject({ state: 'waiting_review' })
    expect(requests.map(({ payload }) => payload.model)).toEqual(['fixture-creative', 'fixture-creative', 'fixture-compliance'])
    for (const { url: path, authorization, payload } of requests) {
      expect(path).toBe('/v1/chat/completions')
      expect(authorization).toBe(`Bearer ${token}`)
      expect(payload).toEqual({ model: expect.any(String), messages: [{ role: 'user', content: expect.any(String) }],
        stream: false, max_tokens: 8192 })
      expect(JSON.stringify(payload)).not.toContain(ctx.dataDir)
      expect(JSON.stringify(payload)).not.toContain(token)
    }
    for (const [index, schemaFile] of ['extract','draft','review'].entries()) {
      const bytes=readFileSync(join(distribution,'schemas',schemaFile+'.schema.json'))
      const modelPrompt=requests[index]!.payload.messages[0].content as string
      expect(modelPrompt).toContain('Host-verified output JSON Schema (pack-schema-prompt@1, SHA-256 '+packBytesHash(bytes)+')')
      expect(modelPrompt).toContain(canonicalJson(JSON.parse(bytes.toString())))
      expect(modelPrompt).toContain('Type-only example')
      expect(modelPrompt).not.toContain(token)
    }
    const extract=ctx.host.receiptStore.lookup(result.receiptRefs!.extract!)
    expect(extract).toMatchObject({status:'recorded',receipt:{evidence:{
      schemaHash:packBytesHash(readFileSync(join(distribution,'schemas','extract.schema.json'))),
      promptSha256:sha256Hex(requests[0]!.payload.messages[0].content)
    }}})
    const draft = ctx.host.receiptStore.lookup(result.receiptRefs!.draft!)
    const review = ctx.host.receiptStore.lookup(result.receiptRefs!.review!)
    expect(draft).toMatchObject({ status: 'recorded', receipt: { evidence: { session: { role: 'creative', modelUsed: 'fixture-creative' } } } })
    expect(review).toMatchObject({ status: 'recorded', receipt: { evidence: { session: { role: 'compliance', modelUsed: 'fixture-compliance' },
      review: { distinctModel: true }, authorReceipt: result.receiptRefs!.draft } } })
    if (draft.status !== 'recorded' || review.status !== 'recorded') throw Error('Missing receipts')
    const writerSession = draft.receipt.evidence?.session as { sessionId: string; routeHash: string }
    expect(review.receipt.evidence?.session).toMatchObject({
      sessionId: expect.any(String), routeHash: expect.any(String), usage: { totalTokens: 15, costStatus: 'unknown' }
    })
    expect(review.receipt.evidence?.session).not.toMatchObject({ sessionId: writerSession.sessionId })
    expect(review.receipt.evidence?.session).not.toMatchObject({ routeHash: writerSession.routeHash })
    expect(JSON.stringify([draft, review, result.outputs])).not.toContain(discardedReasoning)
    expect(JSON.stringify([draft, review, result.outputs])).not.toContain('prompt_per_second')
    expect(ctx.unrestricted).not.toHaveBeenCalled()
  })

  it.each(['{"facts":null}','{"facts":["x"]}','["x"]','{"facts":"x","extra":"y"}','{}'])(
    'rejects complete transport but wrong Pack output shape %s without repair or second dispatch', async invalid => {
      let calls=0
      const url=await loopback(async (req,res)=>{
        calls++
        const payload=await body(req)
        expect(payload.messages[0].content).toContain('Host-verified output JSON Schema')
        res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(response(payload.model,invalid)))
      })
      const ctx=fixture(url)
      const result=await ctx.result(ctx.start())
      expect(result).toMatchObject({state:'failed',error:expect.stringContaining('PACK_MODEL_OUTPUT_INVALID')})
      expect(result.receiptRefs?.draft).toBeUndefined()
      expect(result.pendingReview).toBeUndefined()
      expect(calls).toBe(1)
      expect(ctx.unrestricted).not.toHaveBeenCalled()
    }
  )
  it('binds an explicitly authorized output budget and denies a changed or over-budget route', async () => {
    const requests: number[] = []
    const author = segmentFixture()
    const url = await loopback(async (req,res) => {
      const payload = await body(req)
      requests.push(payload.max_tokens)
      const prompt = payload.messages[0].content
      const output = prompt.startsWith('Extract') ? { facts: 'Synthetic source facts' }
        : prompt.startsWith('Draft') ? { draft: author.outputs.articleCandidate }
        : { candidate: author.outputs.articleCandidate, report: JSON.stringify(author.review) }
      res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify(response(payload.model, JSON.stringify(output))))
    })
    const ctx = fixture(url)
    const configure = (requested: number, modelLimit: number, authorizedLimit: number) =>
      ctx.replacePolicy(policy => ({ ...policy, routes: policy.routes.map(route => ({ ...route,
        outputBudget: { maxOutputTokens: requested, modelMaxOutputTokens: modelLimit, authorizedMaxOutputTokens: authorizedLimit }
      })) }))
    configure(5000, 4096, 6000)
    expect(() => ctx.preview()).toThrow('PACK_TEXT_OUTPUT_BUDGET_INVALID')
    configure(5000, 8192, 4000)
    expect(() => ctx.preview()).toThrow('PACK_TEXT_OUTPUT_BUDGET_INVALID')
    configure(16_385, 32_768, 32_768)
    expect(() => ctx.preview()).toThrow('PACK_TEXT_OUTPUT_BUDGET_INVALID')
    expect(ctx.credential).not.toHaveBeenCalled()
    configure(4096, 8192, 4096)
    const stale = ctx.prepare()
    configure(3072, 8192, 4096)
    expect(() => ctx.host.coordinator.startRun(stale)).toThrow()
    expect(requests).toEqual([])
    const parked = await ctx.result(ctx.start())
    expect(parked, parked.error).toMatchObject({state: 'waiting_review'})
    expect(requests).toEqual([3072,3072,3072])
  })
  it.each(['redirect', 'tool_calls', 'function_call', 'unknown_shape', 'wrong_role', 'wrong_model', 'malformed_json',
    'overflow', 'timeout', 'cancel', 'revoked_install', 'revoked_route', 'revoked_capability',
    'reasoning_non_string', 'reasoning_credential_echo', 'timing_unknown', 'timing_negative',
    'strata_mcp', 'strata_rejected_tool_calls', 'strata_unread_tool_markup', 'truncated', 'content_null', 'content_missing', 'finish_other', 'schema_missing'] as const)(
    'rejects %s without fallback', async (scenario) => {
      let calls = 0
      let received!: () => void
      let closed!: () => void
      let respond!: () => void
      const requestReceived = new Promise<void>((resolve) => { received = resolve })
      const socketClosed = new Promise<void>((resolve) => { closed = resolve })
      const url = await loopback(async (req, res) => {
        calls++
        req.socket.once('close', closed)
        const payload = await body(req)
        const value = response(scenario === 'wrong_model' ? 'unexpected' : payload.model, '{"facts":"synthetic"}')
        const message = value.choices[0]!.message
        if (scenario === 'tool_calls' || scenario === 'function_call' || scenario === 'unknown_shape') {
          Object.assign(message, { [scenario]: {} })
        }
        if (scenario === 'wrong_role') message.role = 'user'
        if (scenario === 'reasoning_non_string') Object.assign(message, { reasoning_content: { unknown: true } })
        if (scenario === 'reasoning_credential_echo') Object.assign(message, { reasoning_content: token })
        if (scenario === 'timing_unknown') Object.assign(value, { timings: { ...strataTimings, arbitrary: 1 } })
        if (scenario === 'timing_negative') Object.assign(value, { timings: { ...strataTimings, prompt_ms: -1 } })
        if (scenario === 'strata_mcp') Object.assign(message, { strata_mcp: [] })
        if (scenario === 'strata_rejected_tool_calls' || scenario === 'strata_unread_tool_markup') Object.assign(value, { [scenario]: [] })
        if (scenario === 'truncated') value.choices[0]!.finish_reason = 'length'
        if (scenario === 'content_null') Object.assign(message, { content: null })
        if (scenario === 'content_missing') Reflect.deleteProperty(message, 'content')
        if (scenario === 'finish_other') value.choices[0]!.finish_reason = 'tool_calls'
        if (scenario === 'schema_missing') Reflect.deleteProperty(value, 'created')
        respond = () => {
          if (scenario === 'redirect') res.writeHead(307, { Location: '/must-not-follow' }).end()
          else res.writeHead(200, { 'Content-Type': 'application/json' }).end(scenario === 'overflow' ? 'x'.repeat(300_000)
            : scenario === 'malformed_json' ? '{' : JSON.stringify(value))
        }
        received()
      })
      const ctx = fixture(url, scenario === 'timeout' ? 500 : 5000)
      const runId = ctx.start()
      const completed = ctx.result(runId)
      // All transport negatives still require a real request first.
      await waitForLoopbackRequest(requestReceived, completed)
      if (scenario === 'cancel') ctx.host.coordinator.cancelRun(runId)
      if (scenario === 'revoked_install') ctx.replacePolicy((p) => ({ ...p, installs: p.installs.map((i) => ({ ...i, enabled: false })) }))
      if (scenario === 'revoked_route') ctx.replacePolicy((p) => ({ ...p, routes: p.routes.map((r) => ({ ...r, enabled: false })) }))
      if (scenario === 'revoked_capability') ctx.replacePolicy((p) => ({ ...p, authority: { ...p.authority, capabilities: [] } }))
      if (scenario !== 'cancel' && scenario !== 'timeout') respond()
      const result = await bounded(completed, 'R3.1 loopback workflow did not quiesce')
      await bounded(socketClosed, 'R3.1 loopback request did not close')
      const diagnostics: Partial<Record<typeof scenario, string>> = {
        wrong_model: 'PACK_TEXT_MODEL_MISMATCH', malformed_json: 'PACK_TEXT_REPLY_JSON_INVALID',
        truncated: 'PACK_TEXT_REPLY_TRUNCATED', content_null: 'PACK_TEXT_REPLY_CONTENT_MISSING',
        content_missing: 'PACK_TEXT_REPLY_CONTENT_MISSING', finish_other: 'PACK_TEXT_REPLY_FINISH_INVALID',
        schema_missing: 'PACK_TEXT_REPLY_SCHEMA_INVALID', wrong_role: 'PACK_TEXT_REPLY_SCHEMA_INVALID',
        reasoning_non_string: 'PACK_TEXT_REPLY_SCHEMA_INVALID', timing_negative: 'PACK_TEXT_REPLY_SCHEMA_INVALID',
        reasoning_credential_echo: 'PACK_TEXT_REPLY_CREDENTIAL_ECHO', tool_calls: 'PACK_TEXT_REPLY_UNKNOWN_FIELDS',
        function_call: 'PACK_TEXT_REPLY_UNKNOWN_FIELDS', unknown_shape: 'PACK_TEXT_REPLY_UNKNOWN_FIELDS',
        timing_unknown: 'PACK_TEXT_REPLY_UNKNOWN_FIELDS', strata_mcp: 'PACK_TEXT_REPLY_UNKNOWN_FIELDS',
        strata_rejected_tool_calls: 'PACK_TEXT_REPLY_UNKNOWN_FIELDS', strata_unread_tool_markup: 'PACK_TEXT_REPLY_UNKNOWN_FIELDS'
      }
      if (diagnostics[scenario]) expect(result.error).toBe(diagnostics[scenario])
      expect(JSON.stringify(result)).not.toContain(token)
      expect(result.receiptRefs?.draft).toBeUndefined()
      expect(result.receiptRefs?.review).toBeUndefined()
      expect(result.pendingReview).toBeUndefined()
      expect(calls).toBe(1)
      expect(ctx.unrestricted).not.toHaveBeenCalled()
      const [run] = ctx.store.listAgentRuns(ctx.task.id)
      expect(run?.status).not.toBe('succeeded')
      if (scenario === 'timeout' || scenario === 'cancel') expect(run?.stopBlockedReason).toBeTruthy()
    }
  )
})

it.skipIf(process.env.OAW_R31_REAL_DOCKER !== '1')('combines the production restricted text provider with approved real rootless Pack tools', async () => {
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
  const author = segmentFixture()
  const models: string[] = []
  const url = await loopback(async (req, res) => {
    const payload = await body(req)
    models.push(payload.model)
    expect(Object.keys(payload).sort()).toEqual(['max_tokens', 'messages', 'model', 'stream'])
    expect(req.headers.authorization).toBe(`Bearer ${token}`)
    const prompt = payload.messages[0].content
    const output = prompt.startsWith('Extract') ? { facts: 'Synthetic source facts' }
      : prompt.startsWith('Draft') ? { draft: author.outputs.articleCandidate }
      : { candidate: author.outputs.articleCandidate, report: JSON.stringify(author.review) }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(response(payload.model, JSON.stringify(output))))
  })
  const ctx = fixture(url, 5000, true, sandbox)
  const id = ctx.start()
  const parked = await ctx.result(id)
  expect(parked, parked.error).toMatchObject({ state: 'waiting_review' })
  expect(parked.artifactRefs).toBeUndefined()
  expect(ctx.host.coordinator.submitDecision(id, 'article', { action: 'approve', digest: parked.pendingReview!.candidateDigest })).toMatchObject({ status: 'accepted' })
  const item = await ctx.result(id)
  expect(item, item.error).toMatchObject({ state: 'completed', outputs: { reviewPassed: true } })
  expect(models).toEqual(['fixture-creative', 'fixture-creative', 'fixture-compliance'])
  const receipt = JSON.parse(String(item.outputs!.qualityReceipt))
  expect(receipt.evidence.runtimeHash).toBe(sandbox!.resolve!(PACK_DOCKER_RUNTIME))
  expect(receipt.evidence.verdict).toBe('pass')
  expect(receipt.upstream.review.evidence.session.role).toBe('compliance')
  expect(receipt.upstream.review.evidence.session.routeHash).toMatch(/^[a-f0-9]{64}$/)
  expect(receipt.upstream.review.evidence.review.distinctModel).toBe(true)
  expect(ctx.unrestricted).not.toHaveBeenCalled()
  expect(ctx.runTool).not.toHaveBeenCalled()
  console.info(JSON.stringify({ evidence: 'real-rootless-and-real-loopback-text-provider-synthetic-model', id, receipt }))
}, 60000)
