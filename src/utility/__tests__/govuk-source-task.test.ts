import { describe,it,expect,vi } from 'vitest'
import { mkdtempSync,rmSync,readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { parseProposedExecution } from '../../shared/execution'
import { runTaskExecutor } from '../executor/task-executor'
import { grantBrowserSourceAuthorization, revokeBrowserSourceAuthorization } from '../db/browser-source-authorizations'
import { GOVUK_SCHOOL_POLICY_PURPOSE, GOVUK_SCHOOL_SOURCE_URL, deriveGovukSourceMaterial } from '../executor/govuk-source-adapter'
import { acceptedArtifactRejectionReason } from '../acceptance/accepted-artifact'
import { GOVUK_SOURCE_KEYS, govukSourceProfile, govukPolicyPurpose } from '../executor/govuk-source-profiles'
const sha=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex')
function setup(){const store=new AdeStore(':memory:'),dataDir=mkdtempSync(join(tmpdir(),'govuk-source-task-'));const project=store.createProject({name:'GOVUK isolated source',category:'education'});const parsed=parseProposedExecution({mode:'builtin',executorId:'govuk_source_capture',inputArtifactIds:[],expectedOutputs:['sourceMaterial','sourceEvidence'].map(key=>({key,kind:'text',required:true,acceptanceCriteria:[]}))},{skillIds:[]});if('error'in parsed)throw Error(parsed.error);const task=store.createTask({projectId:project.id,taskType:'research',title:'read official source',agentRole:'research',execution:parsed.execution,estimatedCostUsd:0});const guardrails=new GuardrailEngine(store,getToolSpec);const grant=()=>grantBrowserSourceAuthorization(store,{projectId:project.id,taskId:task.id,origins:['https://www.gov.uk'],purpose:GOVUK_SCHOOL_POLICY_PURPOSE,evidenceRef:'synthetic explicit CEO approval',evidenceHash:sha('synthetic approval only')});return {store,dataDir,project,task,guardrails,grant,close:()=>{store.close();rmSync(dataDir,{recursive:true,force:true})}}}
const fixture=async(input:{revalidate:()=>Promise<void>})=>{await input.revalidate();const raw=Buffer.from(`<main><h1>School admissions</h1><p>${'Read the official guidance for the application process before applying. '.repeat(3)}</p></main>`),sourceMaterial=deriveGovukSourceMaterial(raw),retrievedAt=new Date().toISOString(),rawSha256=sha(raw);return {raw,rawSha256,sourceMaterial,materialSha256:sha(sourceMaterial),retrievedAt,peerAddress:'8.8.8.8',sourceEvidence:[{sourceId:'govuk',canonicalUrl:GOVUK_SCHOOL_SOURCE_URL,retrievedAt,evidenceHash:rawSha256,permission:'public_authorized' as const}]}}
describe('GOVUK source task host dispatcher (no real network; synthetic fixture)',()=>{
  it('requires explicit exact task approval before creating a run',async()=>{const f=setup();try{const capture=vi.fn(fixture);await expect(runTaskExecutor({...f,taskId:f.task.id,govukSourceCaptureOverride:capture})).rejects.toThrow('GOVUK_SOURCE_EXPLICIT_TASK_POLICY_REQUIRED');expect(capture).not.toHaveBeenCalled();expect(f.store.listAgentRuns(f.task.id)).toHaveLength(0)}finally{f.close()}})
  it('creates real claimed Run, registers both output keys + raw hash, waits review then accepted artifact gate allows both',async()=>{const f=setup();try{f.grant();const result=await runTaskExecutor({...f,taskId:f.task.id,govukSourceCaptureOverride:fixture});expect(result.run.status).toBe('succeeded');expect(result.task.status).toBe('review');expect(result.run.runtimeId).toBe('local_builtin');const assets=result.run.artifactIds.map(id=>f.store.getAsset(id)!);expect(assets).toHaveLength(2);expect(assets.map(a=>JSON.parse(a.metadataJson).outputKey)).toEqual(['sourceMaterial','sourceEvidence']);for(const a of assets){expect(sha(readFileSync(a.filePath))).toBe(a.sha256);expect(acceptedArtifactRejectionReason(f.store,f.project.id,a)).toBe('ARTIFACT_PRODUCER_NOT_DONE')};f.store.reviewTask({taskId:f.task.id,decision:'approve',actor:'user',feedback:'synthetic QA source verified; not publication'});for(const a of assets)expect(acceptedArtifactRejectionReason(f.store,f.project.id,a)).toBeNull()}finally{f.close()}})
  it('rejects revoked policy after capture without registering assets',async()=>{const f=setup();try{const p=f.grant();const result=await runTaskExecutor({...f,taskId:f.task.id,govukSourceCaptureOverride:async i=>{const r=await fixture(i);revokeBrowserSourceAuthorization(f.store,{projectId:f.project.id,authorizationId:p.id,revokedBy:'ceo'});return r}});expect(result.run.status).not.toBe('succeeded');expect(result.run.artifactIds).toEqual([])}finally{f.close()}})
})

// Opt-in isolated task acceptance for all five fixed, owner-authorized public sources.
it.runIf(process.env.ADE_QA_GOVUK_REMOTE === '1')('real remote capture travels through all five claimed task/run and review gates', async () => {
  for (const sourceKey of GOVUK_SOURCE_KEYS) {
    const f = setup()
    try {
      const profile = govukSourceProfile(sourceKey)
      grantBrowserSourceAuthorization(f.store, { projectId: f.project.id, taskId: f.task.id,
        origins: ['https://www.gov.uk'], purpose: govukPolicyPurpose(sourceKey),
        evidenceRef: 'Owner approved isolated GOV.UK remote capture test 2026-12-31',
        evidenceHash: sha('owner authorized isolated remote capture test 2026-12-31:' + profile.url) })
      const result = await runTaskExecutor({ ...f, taskId: f.task.id })
      expect(result.run.status).toBe('succeeded')
      expect(result.task.status).toBe('review')
      expect(result.run.artifactIds).toHaveLength(2)
      const assets = result.run.artifactIds.map(id => f.store.getAsset(id)!)
      for (const a of assets) {
        expect(sha(readFileSync(a.filePath))).toBe(a.sha256)
        expect(acceptedArtifactRejectionReason(f.store, f.project.id, a)).toBe('ARTIFACT_PRODUCER_NOT_DONE')
        expect(JSON.parse(a.metadataJson).transport).toBe('remote_ssh')
      }
      const evidence = JSON.parse(readFileSync(assets.find(a => JSON.parse(a.metadataJson).outputKey === 'sourceEvidence')!.filePath, 'utf8'))[0]
      expect(evidence.locator).toContain('pinned SSH collector')
      expect(evidence.canonicalUrl).toBe(profile.url)
      console.info(JSON.stringify({ realRemoteTask: f.task.id, run: result.run.id, status: result.task.status, sourceKey, evidence, assets: assets.map(a=>({ key:JSON.parse(a.metadataJson).outputKey,sha256:a.sha256 })) }))
    } finally { f.close() }
    // Rate-limit the opted-in SSH collector between requests, never after the final one.
    if (sourceKey !== GOVUK_SOURCE_KEYS[GOVUK_SOURCE_KEYS.length - 1]) {
      await delay(7000, undefined, { signal: AbortSignal.timeout(8000) })
    }
  }
}, 90000)
