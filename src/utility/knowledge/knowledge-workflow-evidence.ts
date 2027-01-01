import { readFileSync, statSync } from 'node:fs'
import type { AdeStore } from '../db/store'
import type { SqlRow } from '../db/store-shared'
import { getWorkflowRun, listWorkflowItems, listWorkflowItemOutputsOfItem } from '../db/workflow-runs'
import { workflowAcceptanceRejectionReason } from '../db/task-lifecycle'
import { getTaskUnresolvedStopBlockReason } from '../db/stop-block-guard'
import { deliveryRejectionReason } from '../acceptance/content-acceptance'
import { parseWorkflowDecisionApproval } from '../bot/workflow-decision-approval'
import { canonicalJson, digestOf, sha256Hex } from '../workflow/canonical'
import type { ReceiptStore } from '../workflow/receipts'
import { verifyKnowledgeCandidate } from './knowledge-candidate'
export interface KnowledgeCandidateProposal {
  projectId:string; runId:string; itemId:string; documentId:number; approvedBy:string
}
function requireThat(ok:unknown, reason:string): asserts ok {if(!ok)throw Error('Knowledge workflow: '+reason)}
function audit(store:AdeStore,projectId:string,taskId:string,assets:string[]){
 const row=store.db.prepare("SELECT id,actor,action,after_json FROM audit_logs WHERE project_id=? AND task_id=? AND action IN ('task.review_approved','task.review_rejected') ORDER BY created_at DESC,rowid DESC LIMIT 1").get(projectId,taskId) as SqlRow|undefined
 requireThat(row?.actor==='user'&&row.action==='task.review_approved','current human review required')
 const verified=JSON.parse(String(row.after_json)).verifiedArtifactIds
 requireThat(Array.isArray(verified)&&assets.every(id=>verified.includes(id)),'reviewed asset mismatch')
 return String(row.id)
}
// Stage only from a live, trusted host ReceiptStore. The persisted snapshot may be
// revalidated on retry after a restart, not used to mint a new approval.
export function readKnowledgeWorkflow(store:AdeStore,input:Pick<KnowledgeCandidateProposal,'projectId'|'runId'|'itemId'>,today:string,receipts?:ReceiptStore){
 const {projectId,runId,itemId}=input
 const run=getWorkflowRun(store,runId), pack=run?.confirmed.pack
 requireThat(run?.projectId===projectId&&run.kitId==='knowledge-production'&&run.kitVersion==='1.0.0'&&pack?.id==='knowledge-production'&&pack.version==='1.0.0'&&!run.cancelRequestedAt&&run.confirmed.planHash===run.planHash,'exact Pack run required')
 const task=run.taskId?store.getTask(run.taskId):null
 requireThat(task?.projectId===projectId&&task.status==='done'&&!getTaskUnresolvedStopBlockReason(store,task)&&!workflowAcceptanceRejectionReason(store,task)&&store.listWorkflowRuns({taskId:task.id}).at(-1)?.id===runId,'current accepted workflow required')
 const items=listWorkflowItems(store,runId)
 requireThat(items.length===1&&items[0].itemId===itemId&&items[0].state==='completed','one exact completed item required')
 const rows=listWorkflowItemOutputsOfItem(store,runId,itemId)
 function output(name:string){
  const row=rows.find(r=>r.outputKey===name)
  requireThat(row&&row.revision===run!.revision&&row.assetId,'missing frozen output '+name)
  const value=JSON.parse(row.valueJson)
  requireThat(row.sha256===digestOf(value)&&row.byteLength===Buffer.byteLength(canonicalJson(value)),'altered output')
  const asset=store.getAsset(row.assetId)
  requireThat(asset&&asset.taskId===task!.id&&asset.projectId===projectId&&asset.versionNo===row.assetVersion&&!deliveryRejectionReason(task!,asset,id=>store.getAsset(id),typeof value==='boolean'?value:undefined),'invalid output asset')
  requireThat(statSync(asset.filePath).size<=256*1024&&readFileSync(asset.filePath,'utf8')===(typeof value==='string'?value:JSON.stringify(value))+'\n','output file mismatch')
  return {row,value,asset}
 }
 const c=output('knowledgeCandidate'),r=output('sourceReview'),p=output('reviewPassed'),s=output('qualityReceipt')
 requireThat(typeof c.value==='string'&&typeof r.value==='string'&&p.value===true&&typeof s.value==='string'&&task.targetArtifactId===c.asset.id,'candidate not accepted')
 const reviewId=audit(store,projectId,task.id,[c.asset.id,r.asset.id,p.asset.id,s.asset.id])
 const decisions=store.listApprovals(projectId).filter(a=>{const d=parseWorkflowDecisionApproval(a);return a.taskId===task.id&&d?.runId===runId&&d.itemId===itemId&&d.stepId==='accept'&&d.revision===run.revision})
 requireThat(decisions.length===1,'exact workflow approval required')
 const decision=decisions[0],d=parseWorkflowDecisionApproval(decision)
 requireThat(decision.status==='approved'&&d?.decidedAction==='approve'&&d.candidateDigest===s.row.sha256&&['accepted','duplicate'].includes(d.relay?.status??''),'workflow approval mismatch')
 requireThat(store.db.prepare("SELECT id FROM audit_logs WHERE project_id=? AND task_id=? AND actor='user' AND action='approval.approved' AND json_extract(metadata_json,'$.approvalId')=? LIMIT 1").get(projectId,task.id,decision.id),'human approval audit missing')
 const gate=JSON.parse(s.value),review=gate.upstream?.review,author=gate.upstream?.extract
 const material=JSON.parse(String(run.items[0]?.input.sourceMaterial))
 requireThat(gate.projectId===projectId&&gate.runId===runId&&gate.itemId===itemId&&gate.revision===run.revision&&gate.evidence?.verdict==='pass'&&gate.evidence?.valueHash===c.row.sha256&&digestOf(gate.evidence?.pack)===digestOf(pack)&&digestOf(gate.evidence?.inputs?.material)===digestOf(material)&&gate.ports?.candidate===c.row.sha256&&gate.ports?.report===r.row.sha256&&gate.ports?.pass===p.row.sha256,'quality receipt mismatch')
 requireThat(review?.evidence?.session?.role==='compliance'&&review.evidence.authorReceipt===author?.key&&review.evidence.session?.sessionId!==author?.evidence?.session?.sessionId,'independent reviewer missing')
 if(receipts){
  const exact=(key:string,step:string)=>{const live=receipts.lookup(key);requireThat(live.status==='recorded'&&live.intent.projectId===projectId&&live.intent.runId===runId&&live.intent.itemId===itemId&&live.intent.stepId===step,'missing live '+step+' receipt');return live.receipt}
  const lg=exact(gate.operationKey,'gate'),lr=exact(review.key,'review'),la=exact(author.key,'extract')
  requireThat(digestOf(lg.evidence)===digestOf(gate.evidence)&&digestOf(lr.evidence)===digestOf(review.evidence)&&digestOf(la.evidence)===digestOf(author.evidence),'live evidence mismatch')
  const go=lg.output as Record<string,unknown>,ro=lr.output as Record<string,unknown>,ao=la.output as Record<string,unknown>
  requireThat(go.receipt===s.value&&go.candidate===c.value&&go.report===r.value&&go.pass===true&&ro.candidate===c.value&&ro.report===r.value&&ao.candidate===c.value,'live output mismatch')
 }
 requireThat(material.projectId===projectId&&material.schema==='knowledge.material@1','source reference mismatch')
 const source=store.getAsset(material.artifactId),sourceTask=source?.taskId?store.getTask(source.taskId):null
 requireThat(source&&sourceTask&&sourceTask.id!==task.id&&source.projectId===projectId&&sourceTask.projectId===projectId&&sourceTask.status==='done'&&sourceTask.targetArtifactId===source.id&&source.versionNo===material.version&&source.sha256===material.sha256&&!getTaskUnresolvedStopBlockReason(store,sourceTask)&&!deliveryRejectionReason(sourceTask,source,id=>store.getAsset(id)),'source not human accepted')
 const sourceReviewId=audit(store,projectId,sourceTask.id,[source.id])
 requireThat(statSync(source.filePath).size<=128*1024,'source file too large')
 const parsed=verifyKnowledgeCandidate(JSON.parse(c.value),readFileSync(source.filePath),today)
 requireThat(parsed.materialHash===source.sha256,'source bytes mismatch')
 const binding={kind:'knowledge_candidate' as const,artifactId:c.asset.id,producerTaskId:task.id,artifactVersion:c.asset.versionNo,fileHash:c.asset.sha256,contentHash:c.row.sha256,reviewId,sourceId:sha256Hex(parsed.source.canonicalUrl),sourceUrl:parsed.source.canonicalUrl,sourceEvidenceHash:parsed.materialHash,sourcePermission:parsed.source.license,runId,itemId,revisionNo:run.revision,pack,decisionId:decision.id,sourceReviewId,sourceAssetId:source.id,gateDigest:s.row.sha256,reviewDigest:r.row.sha256,reviewDueAt:parsed.source.reviewDueAt,effectiveUntil:parsed.source.effectiveUntil}
 return {...parsed,binding}
}
