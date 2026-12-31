import { createHash } from 'node:crypto'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentRun, Task } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { listActiveBrowserSourceAuthorizations } from '../db/browser-source-authorizations'
import { nowIso, withTransaction } from '../db/store-shared'
import type { GuardrailEngine } from '../guardrails/guardrail-engine'
import { captureGovukSchoolSource, deriveGovukSourceMaterial, isApprovedPublicAddress } from './govuk-source-adapter'

import { govukSourceProfile, keyForGovukPurpose } from './govuk-source-profiles'

const sha = (value: string|Buffer) => createHash('sha256').update(value).digest('hex')
/** Existing explicit CEO authorization record, task-scoped, exact structured purpose (not a prose/model guess). */
export function requireGovukTaskPolicy(store:AdeStore,task:Task) {
  const policy=listActiveBrowserSourceAuthorizations(store,task.projectId).filter(a=>a.taskId===task.id&&a.basis==='ceo_approval'&&a.source==='ceo_grant'&&a.decidedBy==='ceo'&&a.origins.length===1&&a.origins[0]==='https://www.gov.uk'&&keyForGovukPurpose(a.purpose??'')!==undefined&&a.evidenceRef&&a.evidenceHash&&/^[a-f0-9]{64}$/i.test(a.evidenceHash))
  if(policy.length!==1)throw Error('GOVUK_SOURCE_EXPLICIT_TASK_POLICY_REQUIRED')
  return policy[0]
}

export async function executeGovukSourceTask(input:{store:AdeStore;guardrails:GuardrailEngine;task:Task;run:AgentRun;runWorkDir:string;signal:AbortSignal;captureOverride?:typeof captureGovukSchoolSource;assertCollaboration?:()=>void}):Promise<{task:Task;run:AgentRun}> {
  const {store,task,run,runWorkDir,signal,guardrails}=input
  if(task.execution?.executorId!=='govuk_source_capture'||task.taskType!=='research'||task.agentRole!=='research'||task.accountTrackId||task.skuId)throw Error('GOVUK_SOURCE_TASK_INVALID')
  const allowed=guardrails.check({projectId:task.projectId,taskId:task.id,accountTrackId:null,skuId:null,agentRole:'research',toolName:'govuk_school_source_capture',forecastOnly:true,estimatedCostUsd:0})
  if(!allowed.allowed)throw Error(allowed.reason)
  const policy=requireGovukTaskPolicy(store,task)
  const sourceKey=keyForGovukPurpose(policy.purpose??'')!
  const sourceProfile=govukSourceProfile(sourceKey)
  const revalidate=async()=>{
    if(signal.aborted)throw Error('GOVUK_SOURCE_CANCELLED')
    input.assertCollaboration?.()
    const current=store.getTask(task.id), currentRun=store.getAgentRun(run.id)
    if(!current||current.projectId!==task.projectId||current.status!=='running'||JSON.stringify(current.execution)!==JSON.stringify(task.execution)||current.accountTrackId||current.skuId||!currentRun||currentRun.status!=='running'||currentRun.taskId!==task.id||currentRun.projectId!==task.projectId)throw Error('GOVUK_SOURCE_RUN_NOT_ACTIVE')
    const currentPolicy=requireGovukTaskPolicy(store,current)
    if(currentPolicy.id!==policy.id||currentPolicy.revision!==policy.revision||currentPolicy.evidenceHash!==policy.evidenceHash) throw Error('GOVUK_SOURCE_POLICY_CHANGED')
  }
  await revalidate()
  const result=await (input.captureOverride??captureGovukSchoolSource)({signal,revalidate,permissionEvidenceRef:policy.evidenceRef!,sourceKey})
  await revalidate()
  if(result.rawSha256!==sha(result.raw)||result.materialSha256!==sha(result.sourceMaterial)||deriveGovukSourceMaterial(result.raw)!==result.sourceMaterial||!isApprovedPublicAddress(result.peerAddress)||!Number.isFinite(Date.parse(result.retrievedAt))||Date.parse(result.retrievedAt)>Date.now()||Date.parse(result.retrievedAt)>=Date.parse(policy.expiresAt)||result.sourceEvidence.length!==1)throw Error('GOVUK_SOURCE_RECEIPT_INVALID')
  const evidence=result.sourceEvidence[0]
  if(evidence.sourceId!=='govuk'||evidence.canonicalUrl!==sourceProfile.url||evidence.evidenceHash!==result.rawSha256||evidence.retrievedAt!==result.retrievedAt||evidence.permission!=='public_authorized')throw Error('GOVUK_SOURCE_EVIDENCE_INVALID')
  const staging=join(runWorkDir,'official-source');await mkdir(staging,{mode:0o700})
  const rawPath=join(staging,'source-response.html'), materialPath=join(staging,'sourceMaterial.txt'),evidencePath=join(staging,'sourceEvidence.json')
  const evidenceBytes=JSON.stringify(result.sourceEvidence)
  await writeFile(rawPath,result.raw,{flag:'wx'});await writeFile(materialPath,result.sourceMaterial,{flag:'wx'});await writeFile(evidencePath,evidenceBytes,{flag:'wx'})
  if(sha(await readFile(rawPath))!==result.rawSha256||sha(await readFile(materialPath))!==result.materialSha256||sha(await readFile(evidencePath))!==sha(evidenceBytes))throw Error('GOVUK_SOURCE_FILE_SHA_MISMATCH')
  await revalidate()
  // No automatic CEO approval: verify host bytes, then existing review + artifact handoff gates.
  return withTransaction(store,()=>{
    input.assertCollaboration?.()
    const current=store.getTask(task.id),currentRun=store.getAgentRun(run.id),latest=requireGovukTaskPolicy(store,task)
    if(signal.aborted||current?.status!=='running'||JSON.stringify(current.execution)!==JSON.stringify(task.execution)||currentRun?.status!=='running'||latest.id!==policy.id||latest.revision!==policy.revision)throw Error('GOVUK_SOURCE_COMMIT_GATE_CHANGED')
    const inputHash=sha(JSON.stringify({policyId:policy.id,revision:policy.revision,url:sourceProfile.url,rawSha256:result.rawSha256,retrievedAt:result.retrievedAt}))
    const assets=[{key:'sourceMaterial',path:materialPath,sha256:result.materialSha256},{key:'sourceEvidence',path:evidencePath,sha256:sha(evidenceBytes)}].map(file=>store.createAsset({projectId:task.projectId,taskId:task.id,runId:run.id,skuId:null,kind:'text',filePath:file.path,sha256:file.sha256,durationMs:null,versionNo:store.getNextAssetVersion(task.id),inputHash,outputLabel:file.key,verificationStatus:'verified',metadataJson:JSON.stringify({outputKey:file.key,outputKind:'text',executorId:'govuk_source_capture',url:sourceProfile.url,policyId:policy.id,policyRevision:policy.revision,rawPath,rawSha256:result.rawSha256,retrievedAt:result.retrievedAt,peerAddress:result.peerAddress,source:'pinned_https_official_source',transport:result.transport??'local_https'})}))
    store.updateTask({taskId:task.id,targetArtifactId:assets[0].id,blockedReason:null,actor:'research'})
    const summary='GOV.UK 官方只读源采集已核验，两个产物等待人工验收；非浏览器自动化，未发布。'
    const finalRun=store.updateAgentRun(run.id,{status:'succeeded',artifactIds:assets.map(a=>a.id),inputVersion:inputHash,summary,finishedAt:nowIso()})
    const finalTask=store.transitionTask({taskId:task.id,toStatus:'review',actor:'research',reason:summary,summary})
    return {task:finalTask,run:finalRun}
  })
}
