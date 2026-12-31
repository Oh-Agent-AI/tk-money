import {createHash,randomUUID} from 'node:crypto'
import {z} from 'zod'
import {AGENT_ROLES} from '../../shared/contracts'
import {RUNTIME_PROVIDER_IDS,runtimeProviderLabel,type RuntimeProviderId} from '../../shared/runtime-descriptors'
import {agentRoleLabel} from '../../shared/agent-role-label'
import {PROJECT_CONFIGURATION_DOMAINS,type ConfigurationPatch,type ConfigurationDiff,type ProjectConfigurationDomain} from '../../shared/project-configuration'
import type {NightShiftPlan} from '../../shared/night-shift'
import type {AdeStore} from '../db/store'
import {getManagerSettings} from '../db/manager-policy'
import {getCostAuthorization} from '../db/cost-authorization'
import {isTaskAuthorizedForManagerDispatch} from '../db/task-execution-authorizations'
import {getNightShiftView,saveNightShiftPlan,validateNightShiftPlan,nightShiftTaskDigest} from '../scheduler/night-shift'
import {buildRuntimeCapabilityProfile,listRuntimeCapabilityProfiles} from '../runtime/runtime-capability-profile'
import {managerSettingsPolicyPatchSchema,updateManagerSettingsChecked} from './manager-settings-service'

const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const baseVersion=z.string().regex(/^[a-f0-9]{64}$/)
const localTime=z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const nightFields=z.object({
  enabled:z.boolean().optional(),mode:z.enum(['manual','scheduled']).optional(),timezone:z.string().min(1).max(100).optional(),
  startLocal:localTime.optional(),endLocal:localTime.optional(),reportLocal:localTime.optional(),objectiveId:z.string().max(200).optional(),
  targetAcceptedTasks:z.number().int().min(1).max(500).optional(),maxTasks:z.number().int().min(1).max(500).optional(),
  maxConcurrent:z.number().int().min(1).max(2).optional(),maxAdmissionMinutes:z.number().int().min(1).max(1440).optional(),
  taskIds:z.array(z.string().min(1).max(200)).max(50).optional()
}).strict()
export const configurationPatchSchema:z.ZodType<ConfigurationPatch>=z.discriminatedUnion('domain',[
  z.object({domain:z.literal('night_shift'),baseVersion,changes:nightFields}).strict(),
  z.object({domain:z.literal('runtime_binding'),baseVersion,changes:z.object({agentRole:z.enum(AGENT_ROLES),runtimeId:z.custom<RuntimeProviderId>(v=>typeof v==='string'&&(RUNTIME_PROVIDER_IDS as readonly string[]).includes(v))}).strict()}).strict(),
  z.object({domain:z.literal('manager_policy'),baseVersion,changes:managerSettingsPolicyPatchSchema}).strict()
])
const nightLabels:Record<string,string>={enabled:'启用真实夜班',mode:'经营模式',timezone:'时区',startLocal:'开始',endLocal:'结束',reportLocal:'晨报时间',objectiveId:'现有目标 ID',targetAcceptedTasks:'验收任务目标（不是文章数）',maxTasks:'周期派发/尝试上限',maxConcurrent:'并发上限',maxAdmissionMinutes:'最大派发窗口（分钟）',taskIds:'固定已批准任务 ID'}
const policyLabels:Record<string,string>={autoDispatchApprovedTasks:'自动派发已批准任务',autoReprioritizePendingTasks:'自动重排待办',autoReviewInternalDeliveries:'自动签收内部交付',autoRecoverFailedTasks:'自动恢复失败任务',maxRecoveryAttempts:'最大恢复次数',maxAdditionalTasks:'最大新增任务数',autoTeamMemberLifecycle:'自动组队/停用成员',autoConfirmPlan:'自动确认纯任务计划',autoReassignTasks:'自动改派任务',autoCancelTasks:'自动取消任务',autoWriteMemory:'自动写入项目记忆',autoCreateLightweightTasks:'自动创建轻量任务',maxConcurrentTaskRuns:'项目任务并发上限'}
const policyNumeric:Record<string,[number,number]>={maxRecoveryAttempts:[0,100],maxAdditionalTasks:[0,500],maxConcurrentTaskRuns:[1,8]}
const ttlMs=30*60_000
type Snapshot={version:string;current:Record<string,unknown>}
function assertProject(store:AdeStore,projectId:string){if(!store.getProject(projectId))throw Error('项目不存在')}
function nightSnapshot(store:AdeStore,projectId:string):Snapshot{
 const plan=getNightShiftView(store,projectId).plan
 const {revision,holdAutomatic,maxAttemptsPerTask,...current}=plan
 return {version:hash({projectId,domain:'night_shift',plan}),current}
}
function policySnapshot(store:AdeStore,projectId:string):Snapshot{
 const settings=getManagerSettings(store,projectId)
 const current=Object.fromEntries(Object.keys(policyLabels).map(k=>[k,(settings.policy as unknown as Record<string,unknown>)[k]??null]))
 return {version:hash({projectId,domain:'manager_policy',revision:settings.revision,policy:current}),current}
}
function bindingSnapshot(store:AdeStore,projectId:string,role:typeof AGENT_ROLES[number]):Snapshot{
 const binding=store.getRuntimeBinding(role,projectId)
 return {version:hash({projectId,domain:'runtime_binding',binding}),current:{agentRole:role,runtimeId:binding.runtimeId,scope:binding.scope??'default',modelOverrideConfigured:binding.modelOverride!=null,effortConfigured:binding.effort!=null,endpointConfigured:binding.endpointId!=null}}
}
export function runtimeConfigurationEligible(store:AdeStore,projectId:string,role:typeof AGENT_ROLES[number],runtimeId:typeof RUNTIME_PROVIDER_IDS[number]):boolean{
 const p=buildRuntimeCapabilityProfile(store,runtimeId),auth=getCostAuthorization(store,projectId)
 return p.install.status==='installed'&&p.auth.status==='ready'&&p.liveTest.status==='passed'&&(role==='coordinator'?p.verdict.manager:p.verdict.member)==='ready'
   &&auth.status==='active'&&auth.allowedRuntimeIds.includes(runtimeId)&&(auth.billingMode!=='pay_as_you_go'||(auth.extraSpendCapUsd>0&&auth.perCallCap!=null))
}
export function readProjectConfiguration(store:AdeStore,projectId:string){
 assertProject(store,projectId)
 const night=getNightShiftView(store,projectId)
 return {projectId,domains:PROJECT_CONFIGURATION_DOMAINS,nightShift:{...nightSnapshot(store,projectId),fields:nightLabels,options:{modes:['manual','scheduled'],maxAttemptsPerTask:1,maxConcurrent:[1,2],targetAcceptedTasks:[1,500],maxTasks:[1,500],maxAdmissionMinutes:[1,1440],timezone:'IANA',objectiveCandidates:night.objectives,taskCandidates:night.candidates},holdAutomatic:night.plan.holdAutomatic===true},
  managerPolicy:{...policySnapshot(store,projectId),fields:policyLabels,numericOptions:policyNumeric,authorization:'每张卡只变更一个策略字段；任何变化均需 CEO 确认'},
  runtimeBinding:{roles:AGENT_ROLES.map(r=>({role:r,label:agentRoleLabel(r),...bindingSnapshot(store,projectId,r)})),runtimes:listRuntimeCapabilityProfiles(store).map(p=>({runtimeId:p.runtimeId,label:p.displayName,install:p.install.status,auth:p.auth.status,protocol:p.protocol.status,liveTest:p.liveTest.status,manager:p.verdict.manager,member:p.verdict.member,projectCostAuthorized:(()=>{const a=getCostAuthorization(store,projectId);return a.status==='active'&&a.allowedRuntimeIds.includes(p.runtimeId)})()})),authorization:'必须已有真实验证和本项目费用授权，不会触发检测/登录或付费'}
 }
}
interface PreparedConfiguration {
  projectId:string;proposalId:string;managerActionId:string;createdAt:string;expiresAt:string;patch:ConfigurationPatch;diff:ConfigurationDiff[];impact:string;taskPins:{id:string;digest:string}[];digest:string
}
const CONFIGURATION_DOMAIN_REGISTRY:Record<ProjectConfigurationDomain,{snapshot:(store:AdeStore,projectId:string,p:ConfigurationPatch)=>Snapshot;approval:'explicit_ceo'}>={
 night_shift:{snapshot:(store,projectId)=>nightSnapshot(store,projectId),approval:'explicit_ceo'},
 manager_policy:{snapshot:(store,projectId)=>policySnapshot(store,projectId),approval:'explicit_ceo'},
 runtime_binding:{snapshot:(store,projectId,p)=>{
   if(p.domain!=='runtime_binding')throw Error('域不匹配')
   return bindingSnapshot(store,projectId,p.changes.agentRole)
 },approval:'explicit_ceo'}
}
function snapshotFor(store:AdeStore,projectId:string,p:ConfigurationPatch):Snapshot{
 return CONFIGURATION_DOMAIN_REGISTRY[p.domain].snapshot(store,projectId,p)
}
function validateNight(store:AdeStore,projectId:string,changes:Extract<ConfigurationPatch,{domain:'night_shift'}>['changes']):{plan:NightShiftPlan;pins:{id:string;digest:string}[]}{
 const view=getNightShiftView(store,projectId),plan={...view.plan,...changes}
 validateNightShiftPlan(plan)
 if(plan.objectiveId&&!view.objectives.some(o=>o.id===plan.objectiveId))throw Error('目标不属于当前项目或已失效')
 const pins=plan.taskIds.map(id=>{
  const task=store.getTask(id)
  if(!task||task.projectId!==projectId||task.isDemo||task.objectiveId!==plan.objectiveId||!['research','content','general'].includes(task.taskType)||task.execution?.executorId!=='workflow_kit'||task.executionContractError||!isTaskAuthorizedForManagerDispatch(store,projectId,task))throw Error('固定任务未批准或不属于当前项目/目标')
  return {id,digest:nightShiftTaskDigest(store,task)}
 })
 // Disabling must remain possible after scope revocation. Exact retained invalid scopes may be cleared explicitly in proposal.
 return {plan,pins}
}
function derivePatch(store:AdeStore,projectId:string,p:ConfigurationPatch):{diff:ConfigurationDiff[];impact:string;taskPins:{id:string;digest:string}[]}{
 assertProject(store,projectId)
 const snap=snapshotFor(store,projectId,p)
 if(p.baseVersion!==snap.version)throw Error('配置已变化，请重新读取当前版本并发起提案')
 let diff:ConfigurationDiff[]=[],impact='',taskPins:PreparedConfiguration['taskPins']=[]
 if(p.domain==='night_shift'){
  const {plan,pins}=validateNight(store,projectId,p.changes);taskPins=pins
  const view=getNightShiftView(store,projectId)
  const human=(k:string,v:unknown):unknown=>{
   if(k==='objectiveId'&&typeof v==='string')return v?(view.objectives.find(o=>o.id===v)?.title??'当前项目目标')+' ('+v+')':'未选择目标'
   if(k==='taskIds'&&Array.isArray(v))return v.map(id=>{const t=store.getTask(String(id));return t?.projectId===projectId?t.title+' ('+t.id+')':String(id)})
   return v
  }
  diff=Object.entries(p.changes).filter(([k,v])=>JSON.stringify(snap.current[k])!==JSON.stringify(v)).map(([k,v])=>({field:k,label:nightLabels[k]!,before:human(k,snap.current[k]),after:human(k,v)}))
  impact=plan.enabled?'明确确认后，夜班只会在规定窗口派发上述固定且已批准工作流；接管原自动调度。不新建任务、不自动签收或发布。':plan.mode==='manual'?'明确恢复手动经营；不启动夜班，普通调度沿用既有行为。':'只保存停用计划；不会启动夜班。曾启用的定时模式保持暂停普通自动派工。'
 } else if(p.domain==='manager_policy'){
  const fields=Object.entries(p.changes)
  if(fields.length!==1)throw Error('每张策略审批卡仅允许一个字段，请逐项确认权限变化')
  const [k,v]=fields[0]!
  if(!Object.hasOwn(policyLabels,k))throw Error('非法策略字段')
  const bounds=policyNumeric[k]
  if(bounds&&(typeof v!=='number'||v<bounds[0]||v>bounds[1]))throw Error('策略数值超出允许范围')
  if(snap.current[k]!==v)diff=[{field:k,label:policyLabels[k]!,before:snap.current[k],after:v}]
  const expanding=typeof v==='boolean'?v===true:typeof v==='number'&&v>Number(snap.current[k]??0)
  impact=expanding?'权限扩大：仅在 CEO 确认此一个明确字段后生效；继续受既有执行、预算和发布审批门禁约束。不立即派工。':'权限收窄：仅在 CEO 确认后生效，不立即派工或中断在途任务。'
 }else{
  const {agentRole,runtimeId}=p.changes
  const before=snap.current.runtimeId
  if(before!==runtimeId)diff=[{field:'runtimeId',label:agentRoleLabel(agentRole)+'执行引擎',before:runtimeProviderLabel(String(before)),after:runtimeProviderLabel(runtimeId)}]
  impact=runtimeConfigurationEligible(store,projectId,agentRole,runtimeId)?'已通过已知宿主运行能力与费用授权；确认时重新核验，不启动推理。':'当前引擎未通过真实运行能力/项目费用授权验证；本次仅可预览，确认将被拒绝，需验证后重新提案。'
  if(snap.current.modelOverrideConfigured||snap.current.effortConfigured)impact+=' 更换引擎将清除原模型与推理强度覆盖，使用新引擎默认值。'
  if(snap.current.endpointConfigured)impact+=' 更换引擎将清除原端点覆盖；不修改端点本身。'
 }
 if(!diff.length)throw Error('没有真实配置变更')
 return {diff,impact,taskPins}
}
export function prepareConfigurationPatch(store:AdeStore,projectId:string,managerActionId:string,raw:ConfigurationPatch,now=Date.now()):PreparedConfiguration{
 const patch=configurationPatchSchema.parse(raw)
 const derived=derivePatch(store,projectId,patch)
 const frozen={projectId,proposalId:randomUUID(),managerActionId,createdAt:new Date(now).toISOString(),expiresAt:new Date(now+ttlMs).toISOString(),patch,...derived}
 return {...frozen,digest:hash(frozen)}
}
export function configurationProposalDetail(p:PreparedConfiguration):string{
 const display=(v:unknown)=>JSON.stringify(v)??'未设置'
 return p.diff.map(d=>d.label+'：'+display(d.before)+' → '+display(d.after)).join('\n')+'\n影响：'+p.impact+'\n有效至：'+p.expiresAt+'。未确认前不改变设置。'
}
export function sealConfigurationProposal(store:AdeStore,p:PreparedConfiguration,approvalId:string):void{
 store.recordAudit({projectId:p.projectId,actor:'host:configuration',action:'manager.configuration_proposed',decision:'allowed',metadataJson:JSON.stringify({approvalId,...p})})
}
function loadSealed(store:AdeStore,projectId:string,approvalId:string,proposalId:string,digest:string):PreparedConfiguration{
 const records=store.db.prepare("SELECT metadata_json FROM audit_logs WHERE project_id=? AND actor='host:configuration' AND action='manager.configuration_proposed' AND json_extract(metadata_json,'$.proposalId')=?").all(projectId,proposalId) as {metadata_json:string}[]
 if(records.length!==1)throw Error('配置提案凭据不存在或重复')
 const raw=JSON.parse(records[0]!.metadata_json) as PreparedConfiguration&{approvalId:string}
 const {approvalId:bound,digest:sealedDigest,...body}=raw
 if(bound!==approvalId||body.projectId!==projectId||sealedDigest!==digest||hash(body)!==digest)throw Error('配置提案摘要或审批绑定不匹配')
 return raw
}
export function decideConfigurationPatch(store:AdeStore,input:{projectId:string;approvalId:string;proposalId:string;digest:string;decision:'approve'|'reject';cardDetail:string;health?:()=>boolean;now?:number}):{domain:ProjectConfigurationDomain;summary:string;receiptId:string;decision:'approve'|'reject'}{
 const p=loadSealed(store,input.projectId,input.approvalId,input.proposalId,input.digest)
 if(input.cardDetail!==configurationProposalDetail(p))throw Error('配置卡片显示内容与冻结提案不一致')
 if(store.db.prepare("SELECT 1 FROM audit_logs WHERE project_id=? AND action='manager.configuration_resolved' AND json_extract(metadata_json,'$.proposalId')=?").get(input.projectId,p.proposalId))throw Error('配置提案已有执行回执')
 if(input.decision==='approve'){
  if((input.now??Date.now())>=Date.parse(p.expiresAt))throw Error('配置提案已过期，请重新发起')
  const derived=derivePatch(store,input.projectId,p.patch)
  if(hash(derived.diff)!==hash(p.diff)||hash(derived.taskPins)!==hash(p.taskPins)||derived.impact!==p.impact)throw Error('配置范围、运行能力或影响已变化，请重新发起')
  if(p.patch.domain==='night_shift'){
   const {plan}=validateNight(store,input.projectId,p.patch.changes)
   if(plan.enabled&&!input.health?.())throw Error('宿主当前不能安全启用夜班，请等待运行/Manager 回合结算')
   saveNightShiftPlan(store,{projectId:input.projectId,expectedRevision:plan.revision,plan},input.now)
  }else if(p.patch.domain==='manager_policy'){
   const current=getManagerSettings(store,input.projectId)
   updateManagerSettingsChecked(store,input.projectId,{policy:p.patch.changes},{expectedRevision:current.revision,actor:'ceo'})
  }else{
   const {agentRole,runtimeId}=p.patch.changes
   if(!runtimeConfigurationEligible(store,input.projectId,agentRole,runtimeId)||!input.health?.())throw Error('引擎尚未通过真实验证、费用授权或宿主空闲门禁，不修改绑定')
   const current=store.getRuntimeBinding(agentRole,input.projectId)
   store.setRuntimeBinding({projectId:input.projectId,agentRole,runtimeId,modelOverride:current.runtimeId===runtimeId?current.modelOverride:null,effort:current.runtimeId===runtimeId?current.effort:null})
  }
 }
 const summary=input.decision==='approve'?'配置已按确认版本生效；未立即启动任何任务。':'已拒绝配置提案；原设置未变更。'
 const receipt=store.recordAudit({projectId:input.projectId,actor:'ceo',action:'manager.configuration_resolved',decision:'allowed',metadataJson:JSON.stringify({approvalId:input.approvalId,proposalId:p.proposalId,digest:p.digest,domain:p.patch.domain,decision:input.decision,summary})})
 return {domain:p.patch.domain,summary,receiptId:receipt.id,decision:input.decision}
}
