import {createAuthorizedTaskExecutionAuthorization,taskProposalDigest} from '../db/task-execution-authorizations'
import {beforeEach,afterEach,describe,it,expect} from 'vitest'
import {mkdtempSync,rmSync,writeFileSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {AdeStore} from '../db/store'
import {getManagerSettings,updateManagerSettings} from '../db/manager-policy'
import {createManagerActionTool} from '../bot/manager-executor'
import {createManagerTurnRunner,renderTurnActionFactsSection} from '../bot/manager-runtime'
import type {ManagerTurnStep} from '../bot/manager-turn'
import {validateNumberClaim,type ManagerActionProposal,type ManagerActionReceipt} from '../../shared/manager-contracts'
import {readProjectConfiguration,configurationPatchSchema} from '../bot/project-configuration-service'
import {executeManagerReadCall} from '../bot/manager-read-tools'
import {respondManagerDecision,createManagerDecisionCard} from '../bot/manager-decisions'
import {parseManagerDecisionApprovalPayload} from '../../shared/manager-decision-contracts'
import {applyBotAction,type BotActionContext} from '../bot/actions'
import {createBotRuntime} from '../bot/runtime'
import {GuardrailEngine} from '../guardrails/guardrail-engine'
import {getToolSpec} from '../tools/tool-registry'
import {allowFreeManagerRuntime} from './manager-cost-test-support'
import type {ConfigurationPatch} from '../../shared/project-configuration'
import type {ManagerActionEnvelope,ManagerTurn} from '../../shared/manager-contracts'
import type {runStructuredCli} from '../runtime/cli-runner'
import {getNightShiftView} from '../scheduler/night-shift'



let tmp:string
beforeEach(()=>{tmp=mkdtempSync(join(tmpdir(),'manager-configuration-'))})
afterEach(()=>{rmSync(tmp,{recursive:true,force:true,maxRetries:10,retryDelay:50})})
function setup(db=':memory:'){
 const store=new AdeStore(db,tmp),p=store.createProject({name:'QA Configuration',category:'QA'})
 return {store,p}
}
function patch(store:AdeStore,projectId:string,changes:Extract<ConfigurationPatch,{domain:'night_shift'}>['changes']={mode:'scheduled',startLocal:'22:45'}):ConfigurationPatch{
 return {domain:'night_shift',baseVersion:readProjectConfiguration(store,projectId).nightShift.version,changes}
}
function env(projectId:string,payload:ConfigurationPatch,actionId='config-1'):ManagerActionEnvelope{
 return {projectId,targetRef:projectId,expectedVersion:0,actionId,reason:'QA test',action:{kind:'propose_configuration_patch',payload}}
}
async function submit(store:AdeStore,projectId:string,payload:ConfigurationPatch,actionId='config-1'){
 const tool=createManagerActionTool({store,projectId,policy:getManagerSettings(store,projectId).policy})
 const receipt=await tool.execute(env(projectId,payload,actionId))
 expect(receipt.status,receipt.reason).toBe('applied')
 const data=receipt.data as {approvalId:string;messageId:string;proposalId:string;digest:string}
 const approval=store.getApproval(data.approvalId)!,message=store.listBotMessages(projectId).find(m=>m.id===data.messageId)!
 return {receipt,approval,message,data}
}
function context(store:AdeStore):BotActionContext{
 return {store,guardrails:new GuardrailEngine(store,getToolSpec),dataDir:tmp,runTask:async()=>{throw Error('must not run task')},startWorkflow:()=>{throw Error('must not wake workflow')},resetTaskFailures:()=>{},configurationHealth:()=>true}
}
async function choose(store:AdeStore,projectId:string,card:Awaited<ReturnType<typeof submit>>,key:'approve'|'reject'){
 return applyBotAction(context(store),{projectId,message:card.message,action:card.message.actions.find(a=>a.decisionKey===key)!})
}
describe('Manager configuration API (all effects gated by current project CEO card)',()=>{
 it('read only exact allowlist, no paths/private records/cross-project settings; strict patch schema',()=>{
  const {store,p}=setup()
  try{
   const q=store.createProject({name:'PRIVATE-OTHER-PROJECT',category:'QA'})
   store.setRuntimeBinding({projectId:q.id,agentRole:'creative',runtimeId:'cli_codex',modelOverride:'PRIVATE-SECRET'})
   const before=store.db.prepare('select total_changes() n').get()
   const result=executeManagerReadCall(store,p.id,{callId:'1',tool:'get_project_configuration',input:{}})
   expect(result.status).toBe('ok');const json=JSON.stringify(result.result)
   expect(json).toContain('nightShift');expect(json).not.toContain('PRIVATE-')
   expect(json).not.toContain(q.id);expect(json).not.toContain('"path":')
   expect(store.db.prepare('select total_changes() n').get()).toEqual(before)
   expect(executeManagerReadCall(store,p.id,{callId:'x',tool:'get_project_configuration',input:{projectId:q.id}}).status).toBe('rejected')
   expect(configurationPatchSchema.safeParse({...patch(store,p.id),actor:'ceo'}).success).toBe(false)
   expect(configurationPatchSchema.safeParse({...patch(store,p.id),changes:{holdAutomatic:true}}).success).toBe(false)
   expect(configurationPatchSchema.safeParse({...patch(store,p.id),changes:{budget:1}}).success).toBe(false)
  }finally{store.close()}
 })
 it('native Manager action proposal is frozen, no setting change before current CEO actual chat decision; duplicate receipt and reject flip fenced',async()=>{
  const {store,p}=setup()
  try{
   const payload=patch(store,p.id),before=getNightShiftView(store,p.id).plan
   const c=await submit(store,p.id,payload)
   expect(getNightShiftView(store,p.id).plan).toEqual(before)
   expect(c.approval.status).toBe('pending')
   expect(c.message.text).toContain('未确认前不改变设置')
   expect(parseManagerDecisionApprovalPayload(c.approval.payloadJson)?.options[0]?.proposal).toMatchObject({kind:'configuration_patch',digest:c.data.digest})
   expect(()=>respondManagerDecision(store,{approvalId:c.approval.id,optionKey:'approve',actor:'ceo'})).toThrow(/原始 CEO/)
   expect(()=>respondManagerDecision(store,{approvalId:c.approval.id,optionKey:'approve',actor:'manager',configurationContext:{projectId:p.id,messageId:c.message.id,health:()=>true}})).toThrow()
   await choose(store,p.id,c,'approve')
   const updated=getNightShiftView(store,p.id).plan
   expect(updated).toMatchObject({enabled:false,holdAutomatic:false,mode:'scheduled',startLocal:'22:45',revision:1})
   await choose(store,p.id,c,'approve')
   expect(getNightShiftView(store,p.id).plan).toEqual(updated)
   expect(store.db.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action='manager.configuration_resolved'").get()).toEqual({n:1})
   await expect(choose(store,p.id,c,'reject')).rejects.toThrow(/不能改判/)
   const replay=await createManagerActionTool({store,projectId:p.id,policy:getManagerSettings(store,p.id).policy}).execute(env(p.id,payload))
   expect(replay).toEqual(c.receipt)
  }finally{store.close()}
 })
 it('reject, stale config, non-CEO context, cross-project and fake digest never modify settings',async()=>{
  const {store,p}=setup()
  try{
   const c=await submit(store,p.id,patch(store,p.id),'reject')
   const q=store.createProject({name:'QA Other',category:'QA'})
   expect(()=>respondManagerDecision(store,{approvalId:c.approval.id,optionKey:'approve',actor:'ceo',configurationContext:{projectId:q.id,messageId:c.message.id,health:()=>true}})).toThrow()
   await choose(store,p.id,c,'reject');expect(getNightShiftView(store,p.id).plan.revision).toBe(0)
   const c2=await submit(store,p.id,patch(store,p.id),'stale')
   const c3=await submit(store,p.id,patch(store,p.id,{startLocal:'23:00'}),'winner')
   await choose(store,p.id,c3,'approve')
   await expect(choose(store,p.id,c2,'approve')).rejects.toThrow(/配置已变化/)
   const c4=await submit(store,p.id,patch(store,p.id,{startLocal:'23:15'}),'tampered')
   const parsed=JSON.parse(c4.approval.payloadJson!)
   parsed.options[0].proposal.digest='0'.repeat(64)
   store.db.prepare('UPDATE approvals SET payload_json=? WHERE id=?').run(JSON.stringify(parsed),c4.approval.id)
   await expect(choose(store,p.id,c4,'approve')).rejects.toThrow(/摘要/)
   expect(getNightShiftView(store,p.id).plan.startLocal).toBe('23:00')
  }finally{store.close()}
 })
 it('restart persists exact sealed proposal and response, no duplicate, rejects expired proposal',async()=>{
  const db=join(tmp,'config.sqlite');const initial=setup(db);let store=initial.store
  try{
   const c=await submit(store,initial.p.id,patch(store,initial.p.id),'persist')
   store.close();store=new AdeStore(db,tmp)
   await choose(store,initial.p.id,c,'approve')
   expect(getNightShiftView(store,initial.p.id).plan.revision).toBe(1)
   store.close();store=new AdeStore(db,tmp)
   await choose(store,initial.p.id,c,'approve');expect(getNightShiftView(store,initial.p.id).plan.revision).toBe(1)
   const expired=await submit(store,initial.p.id,patch(store,initial.p.id,{startLocal:'23:30'}),'expired')
   const row=store.db.prepare("SELECT id,metadata_json FROM audit_logs WHERE action='manager.configuration_proposed' AND json_extract(metadata_json,'$.proposalId')=?").get(expired.data.proposalId) as {id:string;metadata_json:string}
   // Tampering expiry cannot produce a valid replacement digest; genuine expiry tested on the fake clock below.
   expect(row.metadata_json).toContain('expiresAt')
   const {vi}=await import('vitest')
   vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(Date.now()+31*60_000)
   try{await expect(choose(store,initial.p.id,expired,'approve')).rejects.toThrow(/过期/)}finally{vi.useRealTimers()}
   expect(getNightShiftView(store,initial.p.id).plan.revision).toBe(1)
  }finally{store.close()}
 })
 it('policy only one field, no self-grant or invalid upper limit; confirmed exact change audited, never immediate dispatch',async()=>{
  const {store,p}=setup()
  try{
   const cfg=readProjectConfiguration(store,p.id)
   const initial=getManagerSettings(store,p.id).policy.autoDispatchApprovedTasks
   const c=await submit(store,p.id,{domain:'manager_policy',baseVersion:cfg.managerPolicy.version,changes:{autoDispatchApprovedTasks:!initial}},'policy')
   expect(getManagerSettings(store,p.id).policy.autoDispatchApprovedTasks).toBe(initial)
   await choose(store,p.id,c,'approve')
   expect(getManagerSettings(store,p.id).policy.autoDispatchApprovedTasks).toBe(!initial)
   const current=readProjectConfiguration(store,p.id).managerPolicy.version,tool=createManagerActionTool({store,projectId:p.id,policy:getManagerSettings(store,p.id).policy})
   expect((await tool.execute(env(p.id,{domain:'manager_policy',baseVersion:current,changes:{autoDispatchApprovedTasks:true,autoConfirmPlan:true}},'multi'))).status).toBe('rejected')
   expect((await tool.execute(env(p.id,{domain:'manager_policy',baseVersion:current,changes:{maxConcurrentTaskRuns:100}},'range'))).status).toBe('rejected')
  }finally{store.close()}
 })
 it('unverified runtime preview may create card, cannot bind on new or old Manager path',async()=>{
  const {store,p}=setup()
  try{
   const current=store.getRuntimeBinding('creative',p.id)
   const version=readProjectConfiguration(store,p.id).runtimeBinding.roles.find(r=>r.role==='creative')!.version
   const c=await submit(store,p.id,{domain:'runtime_binding',baseVersion:version,changes:{agentRole:'creative',runtimeId:'cli_kimi'}},'runtime')
   await expect(choose(store,p.id,c,'approve')).rejects.toThrow(/验证|授权/)
   expect(store.getRuntimeBinding('creative',p.id)).toEqual(current)
   const old=createManagerDecisionCard({store,projectId:p.id,taskId:null,decisionKind:'request_decision',subject:'legacy binding',detail:'legacy',reason:'test',options:[{key:'switch',label:'switch',proposal:{kind:'role_binding',agentRole:'creative',runtimeId:'cli_kimi'}},{key:'keep',label:'keep'}],managerActionId:'legacy'})
   expect(()=>respondManagerDecision(store,{approvalId:old.approval.id,optionKey:'switch',actor:'ceo'})).toThrow(/验证/)
   expect(store.getRuntimeBinding('creative',p.id)).toEqual(current)
  }finally{store.close()}
 })
 it('cannot enable Night Shift without exact approved candidate scope; model cannot inject card proposal/digest into generic decision',async()=>{
  const {store,p}=setup()
  try{
   const tool=createManagerActionTool({store,projectId:p.id,policy:getManagerSettings(store,p.id).policy})
   const invalid=await tool.execute(env(p.id,patch(store,p.id,{enabled:true,mode:'scheduled'}),'invalid'))
   expect(invalid.status).toBe('rejected');expect(getNightShiftView(store,p.id).plan.enabled).toBe(false)
   const e={...env(p.id,patch(store,p.id),'fake'),action:{kind:'request_approval',payload:{subject:'fake',detail:'fake',proposal:{kind:'configuration_patch',proposalId:'fake',digest:'0'.repeat(64),decision:'approve'}}}} as unknown as ManagerActionEnvelope
   expect((await tool.execute(e)).status).toBe('rejected')
  }finally{store.close()}
 })
})
it('natural-language BotRuntime with fake driver reads config, proposes and projects actual pending CEO chat card; optional persistent desktop fixture',async()=>{
 const persistent=process.env.CONFIGURATION_QA_PROFILE
 if(persistent&&existsSync(join(persistent,'ade.sqlite')))throw Error('Use fresh isolated UI profile')
 const store=new AdeStore(persistent?join(persistent,'ade.sqlite'):':memory:',persistent??tmp)
 try{
  const p=store.createProject({name:'Manager 配置 QA（仅合成驱动）',category:'QA'})
  store.setRuntimeBinding({projectId:p.id,agentRole:'coordinator',runtimeId:'cli_codex'})
  allowFreeManagerRuntime(store,p.id,'cli_codex')
  updateManagerSettings(store,p.id,{enabled:true})
  const read=readProjectConfiguration(store,p.id),calls:string[]=[]
  const script:ManagerTurn[]=[
   {reply:null,reads:[{callId:'qa-read',tool:'get_project_configuration',input:{}}]},
   {reply:'已生成配置提案，等待你确认。',actions:[{actionId:'qa-config-natural',targetRef:p.id,expectedVersion:0,reason:'用户要求保存定时模式草稿，不执行',action:{kind:'propose_configuration_patch',payload:{domain:'night_shift',baseVersion:read.nightShift.version,changes:{mode:'scheduled',startLocal:'22:45',reportLocal:'07:15'}}}}]},
   {reply:'待确认；没有修改真实设置。',actions:[]}
  ]
  const fake=(async(request:{prompt:string})=>{calls.push(request.prompt);return {data:script[Math.min(calls.length-1,2)],modelUsed:'FAKE-QA'}}) as unknown as typeof runStructuredCli
  const bot=createBotRuntime({store,guardrails:new GuardrailEngine(store,getToolSpec),dataDir:persistent??tmp,getSkills:()=>[],cliRunnerOverride:fake})
  await bot.send(p.id,'请设置夜班为22:45到次日06:30，晨报07:15，先仅保存草稿，不启用。')
  const card=store.listBotMessages(p.id).find(m=>m.kind==='needs_you'&&m.text.includes('确认项目配置'))!
  expect(card).toBeTruthy();expect(calls.length).toBeGreaterThanOrEqual(2)
  expect(calls[0]).toContain('kind 只能是：propose_configuration_patch')
  expect(calls[0]).toContain('get_project_configuration')
  expect(calls[1]).toContain(read.nightShift.version)
  expect(calls[1]).toContain('qa-read')
  expect(getNightShiftView(store,p.id).plan.revision).toBe(0)
  const approvalId=card.actions[0]!.approvalId!
  expect(store.getApproval(approvalId)?.status).toBe('pending')
  if(persistent){
   // Disable Manager before opening actual desktop, preventing follow-up model calls from fixture.
   updateManagerSettings(store,p.id,{enabled:false})
   writeFileSync(join(persistent,'configuration-qa-receipt.json'),JSON.stringify({syntheticDriver:true,actualBotRuntime:true,projectId:p.id,approvalId,messageId:card.id,calls:calls.length,prior:getNightShiftView(store,p.id).plan,actualExternalCalls:0},null,2))
  }else{
   updateManagerSettings(store,p.id,{enabled:false})
   await bot.act(p.id,card.id,card.actions[0]!.id)
   expect(getNightShiftView(store,p.id).plan).toMatchObject({enabled:false,startLocal:'22:45',reportLocal:'07:15',revision:1})
  }
 }finally{store.close()}
},30000)

it('Night Shift enable requires original fixed authorized task scope; changed authorization blocks, no scheduler started',async()=>{
 const {store,p}=setup()
 try{
  const o=store.createObjective({projectId:p.id,title:'合成目标',cycleStart:'2026-12-01',cycleEnd:'2027-01-01',source:'ceo'})
  const t=store.createTask({projectId:p.id,title:'合成任务',objectiveId:o.id,taskType:'content',agentRole:'creative',execution:{mode:'builtin',executorId:'workflow_kit',runtimeBindingId:null,skillIds:[],inputArtifactIds:[],expectedOutputs:[{key:'report',kind:'text',required:true,acceptanceCriteria:[]}],workflow:{method:{source:'kit',kitId:'research-report',version:'1.0.0'},bindings:{source:{from:'literal',value:'synthetic'}},selectionReason:'fixture'}}})
  const a=createAuthorizedTaskExecutionAuthorization(store,{projectId:p.id,taskId:t.id,proposalHash:taskProposalDigest(t),expectedVersion:1,grantedBy:'ceo'})
  const desired={mode:'scheduled' as const,enabled:true,objectiveId:o.id,taskIds:[t.id]}
  const c=await submit(store,p.id,patch(store,p.id,desired),'enabled-revoked')
  store.db.prepare("UPDATE task_execution_authorizations SET status='revoked' WHERE id=?").run(a.id)
  await expect(choose(store,p.id,c,'approve')).rejects.toThrow(/任务未批准/)
  expect(getNightShiftView(store,p.id).plan.enabled).toBe(false)
  createAuthorizedTaskExecutionAuthorization(store,{projectId:p.id,taskId:t.id,proposalHash:taskProposalDigest(t),expectedVersion:2,grantedBy:'ceo'})
  const good=await submit(store,p.id,patch(store,p.id,desired),'enabled-exact')
  await choose(store,p.id,good,'approve')
  expect(getNightShiftView(store,p.id).plan).toMatchObject({enabled:true,holdAutomatic:true,taskIds:[t.id],objectiveId:o.id})
  expect(store.db.prepare('SELECT COUNT(*) n FROM night_shift_cycles').get()).toEqual({n:0})
  expect(store.db.prepare('SELECT COUNT(*) n FROM workflow_runs').get()).toEqual({n:0})
  const stop=await submit(store,p.id,patch(store,p.id,{enabled:false}),'stop')
  await choose(store,p.id,stop,'approve')
  expect(getNightShiftView(store,p.id).plan.enabled).toBe(false)
 }finally{store.close()}
})
it('configuration domain update and receipt transaction roll back together on audit failure',async()=>{
 const {store,p}=setup()
 try{
  const c=await submit(store,p.id,patch(store,p.id),'rollback')
  store.db.exec("CREATE TRIGGER qa_config_receipt_failure BEFORE INSERT ON audit_logs WHEN NEW.action='manager.configuration_resolved' BEGIN SELECT RAISE(ABORT,'fixture receipt failure'); END")
  await expect(choose(store,p.id,c,'approve')).rejects.toThrow(/fixture receipt failure/)
  expect(getNightShiftView(store,p.id).plan.revision).toBe(0)
  expect(store.getApproval(c.approval.id)?.status).toBe('pending')
  store.db.exec('DROP TRIGGER qa_config_receipt_failure')
  await choose(store,p.id,c,'approve')
  expect(getNightShiftView(store,p.id).plan.revision).toBe(1)
 }finally{store.close()}
})
// Real Manager runner + synthetic model reply: no provider call, no production configuration.
it.each(['pending-valid','pending-false-effect','stale','no-receipt','no-receipt-effect'] as const)('configuration final message fact guard: %s',async(mode)=>{
 const {store,p}=setup()
 try{
  store.setRuntimeBinding({projectId:p.id,agentRole:'coordinator',runtimeId:'cli_codex'})
  allowFreeManagerRuntime(store,p.id,'cli_codex')
  updateManagerSettings(store,p.id,{enabled:true})
  const before=getNightShiftView(store,p.id).plan
  const payload=patch(store,p.id,{enabled:false,mode:'scheduled',startLocal:'22:45'})
  if(mode==='stale')payload.baseVersion='0'.repeat(64)
  const a:ManagerActionProposal={actionId:'config-final-message',targetRef:p.id,expectedVersion:0,reason:'草稿',action:{kind:'propose_configuration_patch',payload}}
  const finalReply=mode==='pending-false-effect'?'夜班配置已经生效，已启动夜班。':mode==='no-receipt-effect'?'我已修改夜班配置。':'已提交配置提案，等你确认；本次草稿不启用。'
  const script:ManagerTurn[]=mode.startsWith('no-receipt')?[{reply:finalReply,actions:[]}]:[{reply:null,actions:[a]},{reply:finalReply,actions:[]}]
  let calls=0
  const fake=(async()=>({data:script[Math.min(calls++,script.length-1)],modelUsed:'FAKE-QA'})) as unknown as typeof runStructuredCli
  const runner=createManagerTurnRunner({store,dataDir:tmp,cliRunnerOverride:fake})
  const {message,result}=await runner.run({projectId:p.id,text:'只提交夜班配置草稿，先不启用',binding:store.getRuntimeBinding('coordinator',p.id)})
  expect(getNightShiftView(store,p.id).plan).toEqual(before)
  if(mode==='pending-valid'||mode==='pending-false-effect'){
   expect(result.receipts[0]?.status).toBe('applied')
   expect(message.text).toContain('已提交配置提案')
   expect(message.text).toContain('本次提案未修改真实设置')
   expect(message.text).not.toContain('：已生效')
   const data=result.receipts[0]?.data as {approvalId:string;messageId:string;proposalId:string;digest:string}
   const approval=store.getApproval(data.approvalId)!,card=store.listBotMessages(p.id).find(m=>m.id===data.messageId)!
   expect(approval.status).toBe('pending')
   if(mode==='pending-valid')expect(message.text).toContain(finalReply)
   else expect(message.text).not.toContain(finalReply)
   // Actual CEO decision publishes a distinct, auditable configuration effect.
   const submitted={receipt:result.receipts[0]!,approval,message:card,data}
   await choose(store,p.id,submitted,'approve')
   expect(getNightShiftView(store,p.id).plan).toMatchObject({mode:'scheduled',enabled:false,startLocal:'22:45',revision:1})
   expect(store.listBotMessages(p.id).some(m=>m.text.includes('配置已按确认版本生效；未立即启动任何任务。'))).toBe(true)
   const replay=await createManagerActionTool({store,projectId:p.id,policy:getManagerSettings(store,p.id).policy}).execute({...a,projectId:p.id})
   expect(replay).toEqual(result.receipts[0])
   const duplicateConflict=await createManagerActionTool({store,projectId:p.id,policy:getManagerSettings(store,p.id).policy}).execute({...a,projectId:p.id,reason:'different request'})
   expect(duplicateConflict.status).toBe('conflict')

   // Replay is the original proposal receipt, not a second configuration application.
   const step:ManagerTurnStep={iteration:1,turn:{reply:null,actions:[a]},receipts:[replay],readReceipts:[],budgetState:{modelCalls:1,toolActions:1,costUsd:0,startedAtMs:0}}
   expect(renderTurnActionFactsSection([replay], [step])).toContain('已提交配置提案（提交时待你确认；本次提案未修改真实设置）')
   expect(store.db.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action='manager.configuration_resolved'").get()).toEqual({n:1})
  }else{
   expect(message.text).not.toContain(finalReply)
   expect(message.text).toContain(mode==='no-receipt-effect'?'没有配置已生效的宿主回执':'没有相应的配置提案登记成功回执')
   expect(store.listBotMessages(p.id).filter(m=>m.kind==='needs_you'&&m.text.includes('确认项目配置'))).toHaveLength(0)
   if(mode==='stale')expect(result.receipts[0]?.status).not.toBe('applied')
   if(mode.startsWith('no-receipt'))expect(result.receipts).toHaveLength(0)
  }
 }finally{store.close()}
})

it('configuration receipt status words distinguish proposal/authorization/conflict and malformed applied',()=>{
 const {store,p}=setup()
 try{
  const a:ManagerActionProposal={actionId:'configuration-status',targetRef:p.id,expectedVersion:0,reason:'草稿',action:{kind:'propose_configuration_patch',payload:patch(store,p.id)}}
  const step:ManagerTurnStep={iteration:1,turn:{reply:null,actions:[a]},receipts:[],readReceipts:[],budgetState:{modelCalls:1,toolActions:1,costUsd:0,startedAtMs:0}}
  const cases:[ManagerActionReceipt,string][]=[
   [{actionId:a.actionId,status:'approval_required',reason:'policy'},'尚未提交配置提案，需要授权'],
   [{actionId:a.actionId,status:'rejected'},'未执行'],
   [{actionId:a.actionId,status:'conflict'},'未执行（版本已变）'],
   [{actionId:a.actionId,status:'applied',data:{kind:'configuration_proposal'}},'配置提案结果待核实（缺少有效登记回执）']
  ]
  for(const [receipt,expected] of cases)expect(renderTurnActionFactsSection([receipt],[step])).toContain(expected)
 }finally{store.close()}
})

it('post-CEO readonly current configuration answer is not mistaken for a new applied action',async()=>{
 const {store,p}=setup()
 try{
  store.setRuntimeBinding({projectId:p.id,agentRole:'coordinator',runtimeId:'cli_codex'})
  allowFreeManagerRuntime(store,p.id,'cli_codex')
  updateManagerSettings(store,p.id,{enabled:true})
  const c=await submit(store,p.id,patch(store,p.id,{enabled:false,mode:'scheduled',startLocal:'22:45'}),'current-read')
  await choose(store,p.id,c,'approve')
  const reply='当前夜班配置已生效；仍未启用。'
  const script:ManagerTurn[]=[{reply:null,reads:[{callId:'config-read-current',tool:'get_project_configuration',input:{}}]},{reply,actions:[]}]
  let calls=0
  const fake=(async()=>({data:script[Math.min(calls++,1)],modelUsed:'FAKE-QA'})) as unknown as typeof runStructuredCli
  const runner=createManagerTurnRunner({store,dataDir:tmp,cliRunnerOverride:fake})
  const {message,result}=await runner.run({projectId:p.id,text:'现在的夜班配置状态？',binding:store.getRuntimeBinding('coordinator',p.id)})
  expect(result.readReceipts.some(r=>r.tool==='get_project_configuration'&&r.status==='ok')).toBe(true)
  expect(result.receipts).toHaveLength(0)
  expect(message.text).toContain(reply)
  expect(getNightShiftView(store,p.id).plan).toMatchObject({mode:'scheduled',enabled:false,revision:1})
 }finally{store.close()}
})

it('documents current numeric claim validation shape, not semantic reclassification',()=>{
 // Live probe used observed with a sourceRef and formula for a computed 8h duration.
 // Existing generic validator checks shape, not whether the number was observed vs derived.
 const computed={kind:'observed' as const,label:'夜班窗口时长',value:8,sourceRef:'get_project_configuration.nightShift.current',formula:'1.5+6.5=8'}
 expect(validateNumberClaim(computed)).toEqual({ok:true})
 expect(validateNumberClaim({...computed,kind:'derived'})).toEqual({ok:true})
})
