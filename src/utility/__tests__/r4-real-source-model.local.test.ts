import { PACK_FIXTURE_PYTHON_ARGS, packFixturePythonEnv } from './helpers/pack-fixture-python'
/** Opt-in BEAR4090 real fixed-source + restricted text test. The checker runs locally as
 * a test double, not an isolation claim. Never executes publication or real owner approval. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import { AgentSessionService } from '../agent-session/service'
import { confirmCostAuthorization } from '../db/cost-authorization'
import { createUtilityRuntime } from '../index'
import { disposeProjectWorkflowHost } from '../executor/workflow-host'
import { confirmPlan, planRun } from '../workflow/confirmation'
import { PACK_DOCKER_RUNTIME } from '../workflow/pack-docker-sandbox'
import type { IsolatedInvocation, ProvenPackSandbox } from '../workflow/pack-execution'
import { inspectProjectPack, packBytesHash } from '../workflow/pack-manifest'
import type { RestrictedPackProjectApproval } from '../workflow/restricted-pack-composition'
import { govukPolicyPurpose, govukSourceProfile } from '../executor/govuk-source-profiles'
import { grantBrowserSourceAuthorization } from '../db/browser-source-authorizations'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { runTaskExecutor } from '../executor/task-executor'
import { parseProposedExecution } from '../../shared/execution'

const enabled = process.env.OAW_R4_REAL_SOURCE_MODEL === '1'
const kitId = { id: 'article-production', version: '3.0.0' }
const sourceKey = 'school'
const distribution = join(__dirname, '../../../packs/article-production@3.0.0')
const program = readFileSync(join(distribution, 'tools/check.py'))
const sha = (v: string|Buffer) => createHash('sha256').update(v).digest('hex')

describe('R4 local-source and actual Strata opt-in QA', () => {
  it.skipIf(!enabled)('captures an authorized official page, runs actual restricted model turns and parks for review', async () => {
    if (process.platform !== 'win32' || process.env.COMPUTERNAME?.toUpperCase() !== 'BEAR4090') throw Error('BEAR4090 only')
    const qaRoot = process.env.OAW_R4_QA_ROOT
    const config = process.env.OAW_R4_STRATA_CONFIG
    const python = process.env.OAW_R4_PYTHON
    if (!qaRoot || !isAbsolute(qaRoot) || existsSync(qaRoot) || !config || !isAbsolute(config) ||
        !python || !isAbsolute(python) || !existsSync(python)) throw Error('fresh QA directory, local config and Python executable required')
    if (!process.env.ADE_GOVUK_REMOTE_SSH_HOST || !process.env.ADE_GOVUK_REMOTE_SSH_IDENTITY || !process.env.ADE_GOVUK_REMOTE_SSH_KNOWN_HOSTS) {
      throw Error('existing authorized restricted collector configuration required; no fallback')
    }
    const configValue: unknown = JSON.parse(readFileSync(config, 'utf8').replace(/^\uFEFF/, ''))
    const key = (configValue as {api_key?: string}).api_key
    if (!key || typeof key !== 'string') throw Error('local model credential unavailable')
    const model = 'qwen4-35b-a3b-compact'
    mkdirSync(qaRoot, { recursive: true })
    const dataDir = realpathSync.native(qaRoot)
    let attempted = 0
    const receipt: Record<string, unknown> = {
      scope: 'staging-only approved fixed-source and local text; no external effect',
      startedAt: new Date().toISOString(), model, checker: 'exact Pack Python bytes; local test double, NOT kernel-isolated',
      packToolHash: packBytesHash(program), sourceUrl: govukSourceProfile(sourceKey).url
    }
    const save = () => {
      const value = JSON.stringify({ ...receipt, modelDispatchAttempts: attempted }, null, 2)
      if (value.includes(key)) throw Error('credential in evidence')
      writeFileSync(join(dataDir, 'r4-real-source-model-receipt.json'), value)
    }
    vi.stubEnv('ADE_SEED_DEMO', '0')
    vi.stubEnv('ADE_DISABLE_PROTOCOL_REVERIFY', '1')
    vi.stubEnv('ADE_RUNTIME_FORCE_LOGIN_SHELL', '0')
    const sandbox: ProvenPackSandbox = {
      resolve: id => id === PACK_DOCKER_RUNTIME ? sha('R4 local checker DOUBLE - not isolation') : undefined,
      open: () => ({
        run: async (invocation: IsolatedInvocation) => {
          expect(Buffer.from(invocation.program)).toEqual(program)
          expect(invocation.env).toEqual({})
          const result = spawnSync(python, [...PACK_FIXTURE_PYTHON_ARGS, program.toString(), ...invocation.argv], {
            input: invocation.stdin, env: packFixturePythonEnv(),
            maxBuffer: invocation.limits.outputBytes, timeout: invocation.limits.wallMs, windowsHide: true
          })
          if (result.error || result.status === null) throw Error('reviewed checker failed')
          return { status: 'exited', exitCode: result.status, stdout: result.stdout, stderrBytes: result.stderr.length }
        },
        stop: async () => true
      })
    }
    let policy: RestrictedPackProjectApproval | undefined
    const untrusted = vi.spyOn(AgentSessionService.prototype, 'openForRun').mockRejectedValue(Error('unrestricted session forbidden in staging'))
    const runtime = createUtilityRuntime({
      dataDir, dbPath: join(dataDir, 'isolated.sqlite'),
      restrictedPacks: { projectApproval: id => policy?.installs[0]?.projectId === id ? policy : undefined, sandboxFor: () => sandbox }
    })
    const store = runtime.store
    try {
      const project = store.createProject({ name: 'R4 local real source + model QA (never publish)', category: 'isolated test' })
      const projectId = project.id
      const captureExecution = parseProposedExecution({
        mode: 'builtin', executorId: 'govuk_source_capture', inputArtifactIds: [],
        expectedOutputs: ['sourceMaterial', 'sourceEvidence'].map(key => ({key, kind:'text', required:true, acceptanceCriteria:[]}))
      }, {skillIds: []})
      if ('error' in captureExecution) throw Error(captureExecution.error)
      const sourceTask = store.createTask({ projectId, taskType:'research', title:'Fixed GOV.UK source in isolated QA', agentRole:'research',
        execution: captureExecution.execution, estimatedCostUsd:0 })
      grantBrowserSourceAuthorization(store, { projectId, taskId:sourceTask.id,
        origins:['https://www.gov.uk'], purpose:govukPolicyPurpose(sourceKey),
        evidenceRef:'Owner-authorized isolated fixed-source QA only, 2027-01-01; OGL v3 except otherwise stated; no production approval',
        evidenceHash:sha('2027-01-01 owner authorized isolated read-only official-page QA') })
      const captured = await runTaskExecutor({store, dataDir, guardrails:new GuardrailEngine(store,getToolSpec), taskId:sourceTask.id})
      receipt.sourceState = captured.run.status; receipt.sourceFailure = captured.run.errorMessage; receipt.sourceTask = sourceTask.id
      save()
      expect(captured.run.status, captured.run.errorMessage ?? '').toBe('succeeded')
      expect(captured.task.status).toBe('review')
      const assets = captured.run.artifactIds.map(id => store.getAsset(id)!)
      const material = assets.find(a => JSON.parse(a.metadataJson).outputKey === 'sourceMaterial')!
      const evidence = assets.find(a => JSON.parse(a.metadataJson).outputKey === 'sourceEvidence')!
      expect(assets).toHaveLength(2)
      for (const asset of assets) expect(sha(readFileSync(asset.filePath))).toBe(asset.sha256)
      const sourceEvidence = JSON.parse(readFileSync(evidence.filePath,'utf8'))[0]
      expect(sourceEvidence.canonicalUrl).toBe(govukSourceProfile(sourceKey).url)
      expect(sourceEvidence.permission).toBe('public_authorized')
      expect(sourceEvidence.materialSha256).toBe(material.sha256)
      receipt.source = {runId:captured.run.id, evidence:sourceEvidence,
        materialId:material.id, materialVersion:material.versionNo, evidenceId:evidence.id, evidenceVersion:evidence.versionNo, evidenceSha256:evidence.sha256,
        sourceTransport:JSON.parse(material.metadataJson).transport}
      save()
      // Staging only, a source-bytes review in the disposable database. This is not article or production authorization.
      store.reviewTask({ taskId: sourceTask.id, decision:'approve', actor:'user', candidateArtifactId:material.id,
        candidateVersionNo:material.versionNo, feedback:'Isolated source-only QA byte and official-scope check, no article/publish approval' })
      const sourceArtifacts = [
        { projectId, artifactId:material.id, schema:'article.material@1', version:material.versionNo, sha256:material.sha256 },
        { projectId, artifactId:evidence.id, schema:'article.evidence@1', version:evidence.versionNo, sha256:evidence.sha256 }
      ]
      const task = store.createTask({projectId, title:'Staging article candidate, no publication', description:'public source only',
        taskType:'content', agentRole:'creative'})
      const packDir = join(project.projectDir, '.oaw', 'packs', 'article-production@3.0.0')
      mkdirSync(packDir, { recursive:true }); cpSync(distribution, packDir, { recursive:true })
      const pack = inspectProjectPack(project.projectDir, kitId).snapshot.ref
      const credential = () => { attempted++; if (attempted > 3) throw Error('3 attempts maximum'); return key }
      const roles = ['creative','compliance'] as const
      policy = {
        installs:[{pack, projectId, enabled:true, approvedBy:'owner-authorized-isolated-qa', revision:1}],
        routes: roles.map(role=>({ id:'r4-local-'+role, revision:1, approvedBy:'owner-authorized-isolated-qa',
          enabled:true, projectId, role, provider:'openai-chat-text/v1', model, url:'http://127.0.0.1:8080/v1/chat/completions',
          allowPlainHttp:true, credential, timeoutMs:120000 })),
        sourceArtifacts, taskIds:[task.id], authority:{executors:['article-index@3.0.0','article-gate@3.0.0'],capabilities:['agent_session_execution','tool.run.isolated']}
      }
      for(const role of roles) store.setRuntimeBinding({projectId,agentRole:role,runtimeId:'local_builtin',modelOverride:model})
      confirmCostAuthorization(store,{projectId,billingMode:'free',allowedRuntimeIds:['local_builtin'],extraSpendCapUsd:0})
      const host=runtime.workflowHostFor(projectId)
      const {kit,plan}=host.previewPack(pack,kitId,task.id)
      const items=[{itemId:'article', input:{ sourceMaterial:JSON.stringify(sourceArtifacts[0]),sourceEvidence:JSON.stringify(sourceArtifacts[1]) }}]
      const start = host.coordinator.startRun({kit,pack,projectId,taskId:task.id,items,
        requestId:'r4-isolated-real-source-model', confirmed:confirmPlan(planRun({plan,items,pack}))})
      receipt.pack=pack;receipt.runId=start.runId;receipt.articleTask=task.id;save()
      await host.coordinator.waitUntilQuiescent(start.runId)
      const item = host.coordinator.status(start.runId).items[0]!
      const stepReceipts = Object.entries(item.receiptRefs ?? {}).map(([step, hash])=>({step,receipt:host.receiptStore.lookup(hash)}))
      // Source is public; retain actual content/receipt for independent local review.
      receipt.workflow={state:item.state,error:item.error,gaps:item.gaps,outputs:item.outputs,pendingReview:item.pendingReview,stepReceipts}
      receipt.unrestrictedCalls=untrusted.mock.calls.length
      receipt.publishRecords=store.listPublishRecords(projectId).length
      save()
      expect(attempted).toBeLessThanOrEqual(3)
      expect(untrusted).not.toHaveBeenCalled()
      expect(store.listPublishRecords(projectId)).toHaveLength(0)
      expect(item, item.error ?? JSON.stringify(item.gaps)).toMatchObject({state:'waiting_review',pendingReview:{stepId:'accept'}})
      // No automatic article approval, no downstream package or publish task.
    } finally {
      receipt.endedAt=new Date().toISOString()
      save()
      disposeProjectWorkflowHost(store)
      store.close()
      vi.restoreAllMocks();vi.unstubAllEnvs()
    }
  }, 420000)
})
