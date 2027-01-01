import { PACK_FIXTURE_PYTHON_ARGS, packFixturePythonEnv, yieldPackFixtureIO } from './helpers/pack-fixture-python'
import {spawnSync} from 'node:child_process'
import {cpSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {createRequire} from 'node:module'
import {afterEach,describe,it,expect,vi} from 'vitest'
import type {AgentSession,AgentSessionSendResult} from '../../shared/contracts'
import {parseProposedExecution} from '../../shared/execution'
import {HOST_SESSION_ADAPTER_VERIFICATION_SOURCE} from '../../shared/runtime-adapter-capability'
import {confirmCostAuthorization} from '../db/cost-authorization'
import {recordRuntimeAdapterObservation} from '../db/runtime-adapter-observations'
import {getWorkflowRun} from '../db/workflow-runs'
import {getProjectWorkflowHost,disposeProjectWorkflowHost,type WorkflowHostDeps} from '../executor/workflow-host'
import {registerWorkflowDeliverables} from '../executor/workflow-deliverables'
import {ensureWorkflowDecisionApproval,resolveApprovalRequest} from '../bot/workflow-decision-approval'
import {createBotToolHandlers} from '../bot/tool-handlers'
import {confirmPlan,planRun} from '../workflow/confirmation'
import type {IsolatedInvocation} from '../workflow/pack-execution'
import {PACK_DOCKER_RUNTIME} from '../workflow/pack-docker-sandbox'
import {inspectProjectPack,packBytesHash} from '../workflow/pack-manifest'
import {createRunFixture,disposeRunFixture} from './helpers/workflow-run-fixture'
import {indexKnowledgeSource,sha256Text,verifyKnowledgeCandidate} from '../knowledge/knowledge-candidate'
import {KnowledgeSyncOutbox} from '../knowledge/knowledge-sync-outbox'
import {searchLocalSnapshot} from '../knowledge/knowledge-local-mirror'
afterEach(yieldPackFixtureIO)
const selection={id:'knowledge-production',version:'1.0.0'}
const dist=join(__dirname,'../../../packs/knowledge-production@1.0.0'),program=readFileSync(join(dist,'tools/check.py'))
const today=new Date().toISOString().slice(0,10), tomorrow=new Date(Date.now()+86400000).toISOString().slice(0,10)
const quote='1,140 hours of free provision over at least 38 weeks for eligible children aged 9 months and above'
const sourceUrl='https://www.gov.uk/government/publications/early-education-and-childcare--2/early-education-and-childcare-valid-from-1-april-2026'
function sourceBytes(rev:number){
 return Buffer.from(JSON.stringify({sourceVersionId:'govuk-dfe-childcare-'+rev,canonicalUrl:sourceUrl,title:'英国英格兰托育指导 '+rev,
 publisher:'Department for Education',publishedAt:'2026-04-01',checkedAt:today,reviewDueAt:tomorrow,effectiveUntil:tomorrow,region:'England',license:'OGL-3.0',attribution:'Contains public sector information licensed under the Open Government Licence v3.0.',authorizationId:'QA-public-ogl-fixture',text:quote}))
}
function candidate(bytes:Buffer){
 const x=indexKnowledgeSource(bytes,today)
 return {schemaVersion:1,sourceVersionId:x.source.sourceVersionId,materialHash:x.materialHash,normalizedHash:x.normalizedHash,facts:[{text:quote,segmentId:'s0',startUtf16:0,endUtf16:quote.length,quoteHash:sha256Text(quote),kind:'condition'}],qa:[{question:'How many hours for eligible children?',answerFactIndex:0}],tags:['childcare','England']}
}
describe('R56 actual Pack host and knowledge staging only',()=>{
 it('checks exact material, offsets, dates, and unsupported facts',()=>{
  const bytes=sourceBytes(1),c=candidate(bytes)
  expect(verifyKnowledgeCandidate(c,bytes,today).body).toContain(quote)
  expect(()=>verifyKnowledgeCandidate({...c,facts:[{...c.facts[0],text:'wrong'}]},bytes,today)).toThrow()
  expect(()=>verifyKnowledgeCandidate(c,bytes,tomorrow)).toThrow()
 })
 it.runIf(!!process.env.R56_ACTUAL_RECEIVER)('runs actual coordinator, human workflow audit, signed localhost receiver, and local retrieval/revoke',async()=>{
  const f=createRunFixture(),{store,projectId,dataDir,artifacts}=f
  const remote=await createRequire(__filename)(process.env.R56_ACTUAL_RECEIVER!).startReceiver(join(dataDir,'receiver.sqlite'))
  try{
   const packDir=join(dataDir,'.oaw','packs','knowledge-production@1.0.0');mkdirSync(packDir,{recursive:true});cpSync(dist,packDir,{recursive:true})
   const pack=inspectProjectPack(dataDir,selection).snapshot.ref, inputs=new Map<string,Buffer>()
   let activeCandidate='',serial=0
   const fingerprint={runtime:'cli_codex' as const,adapterVersion:'synthetic',os:process.platform,configDigest:'synthetic-config'}
   recordRuntimeAdapterObservation(store,{...fingerprint,verifiedAt:new Date().toISOString(),result:'verified',source:HOST_SESSION_ADAPTER_VERIFICATION_SOURCE})
   confirmCostAuthorization(store,{projectId,billingMode:'free',allowedRuntimeIds:['cli_codex'],extraSpendCapUsd:0})
   store.setRuntimeBinding({projectId,agentRole:'compliance',runtimeId:'cli_codex',modelOverride:'synthetic-reviewer'})
   const packExecution={projectId,projectRoot:dataDir,approvals:()=>[{projectId,pack,approvedBy:'QA-operator',enabled:true}],
    artifacts,readArtifact:(ref:{artifactId:string})=>inputs.get(ref.artifactId)!,
    sandbox:{resolve:(id:string)=>id===PACK_DOCKER_RUNTIME?'a'.repeat(64):undefined,open:()=>({run:async(inv: IsolatedInvocation)=>{
     expect(Buffer.from(inv.program)).toEqual(program)
     const r=spawnSync(process.env.R56_PYTHON??'python',[...PACK_FIXTURE_PYTHON_ARGS,program.toString(),...inv.argv],{input:inv.stdin,env:packFixturePythonEnv(),maxBuffer:inv.limits.outputBytes,timeout:inv.limits.wallMs})
     if(r.error||r.status===null)throw r.error??Error('Python did not exit')
     await yieldPackFixtureIO()
     return {status:'exited' as const,exitCode:r.status,stdout:r.stdout,stderrBytes:r.stderr.length}
    },stop:async()=>true})}}
   const roles=new Map<string,string>()
   const deps:WorkflowHostDeps={registry:f.registry,dataDir,packExecutionFor:()=>packExecution,artifactsFor:()=>artifacts,
    authorityFor:()=>({executors:['knowledge-index@1.0.0','knowledge-gate@1.0.0'],capabilities:['tool.run.isolated','agent_session_execution']}),
    sessions:{openForRun:async()=>{throw Error('unrestricted')},openRestrictedForRun:async({runId})=>{
      const role=store.getAgentRun(runId)!.agentRole,id='session-'+(++serial);roles.set(id,role)
      return {id,nativeSessionId:'native-'+serial,projectId,agentRole:role,runtimeId:'cli_codex',modelOverride:role==='compliance'?'synthetic-reviewer':'synthetic-author'} as AgentSession
    },send:async(id)=>{
      const review=roles.get(id)==='compliance'
      return {text:JSON.stringify(review?{candidate:activeCandidate,report:JSON.stringify({verdict:'pass',reviewedFactIndexes:[0],reason:'QA deterministic source fixture'})}:{candidate:activeCandidate}),stopReason:'end_turn',modelUsed:review?'synthetic-reviewer':'synthetic-author'} as AgentSessionSendResult
    },close:()=>{},cancelRun:()=>true,stopRun:vi.fn(),sessionAdapterFingerprint:r=>r==='cli_codex'?fingerprint:null}}
   const host=getProjectWorkflowHost(store,projectId,deps)
   const out=new KnowledgeSyncOutbox(store,{enabled:true,readSecret:()=>remote.key,localTestEndpoint:remote.endpoint,knowledgeReceipts:()=>host.receiptStore})
   async function produce(rev:number){
    const bytes=sourceBytes(rev),sourceTask=store.createTask({projectId,title:'Authorized frozen source QA '+rev,taskType:'research',agentRole:'coordinator'})
    const path=join(dataDir,'source-'+rev+'.json');writeFileSync(path,bytes)
    const asset=store.createAsset({projectId,taskId:sourceTask.id,kind:'text',filePath:path,sha256:packBytesHash(bytes),versionNo:1,outputLabel:'source'})
    store.updateTask({taskId:sourceTask.id,targetArtifactId:asset.id})
    store.transitionTask({taskId:sourceTask.id,toStatus:'review',actor:'user'})
    store.reviewTask({taskId:sourceTask.id,actor:'user',decision:'approve',candidateArtifactId:asset.id,candidateVersionNo:asset.versionNo})
    const sourceRef={projectId,artifactId:asset.id,version:asset.versionNo,schema:'knowledge.material@1',sha256:asset.sha256}
    inputs.set(asset.id,bytes);artifacts.put({...sourceRef,byteLength:bytes.length})
    activeCandidate=JSON.stringify(candidate(bytes))
    const parsed=parseProposedExecution({executorId:'workflow_kit',mode:'builtin',inputArtifactIds:[],workflow:{method:{source:'kit',kitId:selection.id,version:selection.version},bindings:{sourceMaterial:{from:'literal',value:JSON.stringify(sourceRef)}},selectionReason:'Explicit staging Pack route'},expectedOutputs:['knowledgeCandidate','sourceReview','reviewPassed','qualityReceipt'].map(key=>({key,kind:key==='reviewPassed'?'structured_data':'text',required:true,acceptanceCriteria:[]}))},{skillIds:[]})
    if(!('execution' in parsed))throw Error('invalid task: '+parsed.error)
    const task=store.createTask({projectId,taskType:'general',agentRole:'creative',title:'Knowledge staging '+rev,execution:parsed.execution})
    store.transitionTask({taskId:task.id,toStatus:'running',actor:'user'})
    const {kit,plan}=host.previewPack(pack,selection),items=[{itemId:'knowledge',input:{sourceMaterial:JSON.stringify(sourceRef)}}]
    const runId=host.coordinator.startRun({kit,pack,projectId,taskId:task.id,items,requestId:'knowledge-'+rev,confirmed:confirmPlan(planRun({plan,items,pack}))}).runId
    const proposal={projectId,runId,itemId:'knowledge',documentId:73001,approvedBy:'QA-editor'}
    await host.coordinator.waitUntilQuiescent(runId)
    const parked=host.coordinator.status(runId).items[0]!
    expect(parked,parked.error).toMatchObject({state:'waiting_review',pendingReview:{stepId:'accept'}})
    expect(()=>out.stageKnowledgeCandidate(proposal,'host')).toThrow()
    const run=getWorkflowRun(store,runId)!
    const card=ensureWorkflowDecisionApproval(store,{projectId,task,run,itemId:'knowledge',pending:parked.pendingReview!})
    const handlers=createBotToolHandlers({store,workflowHostDeps:deps,turnDeps:{} as never})
    await resolveApprovalRequest({store,workflowHandlers:handlers},{approvalId:card.id,status:'approved',action:'approve'})
    await host.coordinator.waitUntilQuiescent(runId)
    expect(host.coordinator.status(runId).items[0]?.state).toBe('completed')
    const delivery=registerWorkflowDeliverables(store,store.getTask(task.id)!,run,{dataDir})
    expect(delivery.ok,JSON.stringify(delivery)).toBe(true)
    const first=delivery.assets[0]
    store.transitionTask({taskId:task.id,toStatus:'review',actor:'bot'})
    store.reviewTask({taskId:task.id,actor:'user',decision:'approve',candidateArtifactId:first.id,candidateVersionNo:first.versionNo})
    return proposal
   }
   const p1=await produce(1)
   expect(()=>new KnowledgeSyncOutbox(store,{enabled:true,readSecret:()=>remote.key,knowledgeReceipts:()=>host.receiptStore}).stageKnowledgeCandidate(p1,'host')).toThrow(/staging/)
   expect(()=>out.stageKnowledgeCandidate({...p1,projectId:'foreign'},'host')).toThrow()
   const s=out.stageKnowledgeCandidate(p1,'host')
   expect(()=>out.stageKnowledgeCandidate(p1,'host')).toThrow(/unsettled/)
   const target=store.getAsset(s.binding.artifactId)!
   const original=readFileSync(target.filePath)
   writeFileSync(target.filePath,Buffer.concat([original,Buffer.from('tampered')]))
   expect(()=>out.confirm(s.id,s.approvalHash,'QA-editor','user')).toThrow()
   writeFileSync(target.filePath,original)
   expect(searchLocalSnapshot(out.localSnapshot(projectId),'childcare')).toHaveLength(0)
   expect(()=>out.confirm(s.id,s.approvalHash,'QA-editor','agent')).toThrow()
   expect(()=>out.confirm(s.id,'0'.repeat(64),'QA-editor','user')).toThrow()
   out.confirm(s.id,s.approvalHash,'QA-editor','user')
   remote.setMode('disconnect')
   expect((await out.dispatch(s.id,s.approvalHash,'host')).status).toBe('unknown')
   const s1=await out.dispatch(s.id,s.approvalHash,'host')
   expect(s1.receipt?.result).toBe('duplicate')
   expect(()=>out.stageKnowledgeCandidate(p1,'host')).toThrow(/already staged/)
   expect(searchLocalSnapshot(out.localSnapshot(projectId),'childcare')).toMatchObject([{id:73001,revision:1}])
   expect(remote.search('childcare')).toHaveLength(1)
   const p2=await produce(2),s2=out.stageKnowledgeCandidate(p2,'host')
   out.confirm(s2.id,s2.approvalHash,'QA-editor','user')
   expect((await out.dispatch(s2.id,s2.approvalHash,'host')).receipt?.revision).toBe(2)
   expect(searchLocalSnapshot(out.localSnapshot(projectId),'childcare')).toMatchObject([{id:73001,revision:2}])
   const expired=new KnowledgeSyncOutbox(store,{readSecret:()=>null,now:()=>new Date(tomorrow+'T00:00:00Z')})
   expect(searchLocalSnapshot(expired.localSnapshot(projectId),'childcare')).toHaveLength(0)
   expect(remote.search('childcare')).toHaveLength(1) // V1 requires explicit remote revoke.
   const revoke=out.stageRevoke({projectId,documentId:73001,reason:'QA expiry',approvedBy:'QA-editor',reviewedAt:today},'host')
   out.confirm(revoke.id,revoke.approvalHash,'QA-editor','user')
   expect(searchLocalSnapshot(out.localSnapshot(projectId),'childcare')).toHaveLength(0)
   expect((await out.dispatch(revoke.id,revoke.approvalHash,'host')).receipt?.revision).toBe(3)
   expect(remote.search('childcare')).toHaveLength(0)
   if(process.env.R56_EVIDENCE_FILE)writeFileSync(process.env.R56_EVIDENCE_FILE,JSON.stringify({sourceUrl,source:quote,mode:'synthetic distinct sessions + reviewed Python test double + actual localhost receiver',receipts:remote.responses},null,2))
  }finally{disposeProjectWorkflowHost(store);await remote.close();disposeRunFixture(f)}
 },60000)
})
