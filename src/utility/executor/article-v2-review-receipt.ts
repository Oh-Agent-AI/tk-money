import type { AdeStore } from '../db/store'
import type { AgentRun } from '../../shared/contracts'
import { digestOf } from '../workflow/canonical'
import type { AgentDelegationRequest } from '../workflow/ade-execution-port'

export interface ArticleStepReceipt {
  type:'article-v2-host-receipt'
  workflowRunId:string
  itemId:string
  revision:number
  step:'draft'|'source-check'
  outputDigest:string
  draftDigest:string
  sessionId:string
  modelUsed:string|null
  modelIndependence?:'same-model-separate-session'|'different-reported-model'|'unknown-model-separate-session'
  writerRunId?:string
}

function parseReceipt(run:AgentRun):ArticleStepReceipt|null {
  try { const r=JSON.parse(run.summary??'null');return r?.type==='article-v2-host-receipt'?r:null } catch {return null}
}
export function articleV2Receipt(store:AdeStore,request:AgentDelegationRequest,runId:string,output:Record<string,unknown>,modelUsed:string|null):ArticleStepReceipt|null {
  const workflow=store.getWorkflowRun(request.workflowRunId)
  if(!workflow||workflow.kitId!=='article-production'||!['2.0.0','2.1.0','2.2.0'].includes(workflow.kitVersion)||workflow.taskId!==request.taskId||
      workflow.projectId!==request.projectId||!['draft','source-check'].includes(request.nodeId))return null
  const link=store.getAgentSessionRunLink(runId)
  if(!link||link.taskId!==request.taskId||link.projectId!==request.projectId)throw Error('文章 v2 缺少宿主会话链接')
  const base={type:'article-v2-host-receipt' as const,workflowRunId:request.workflowRunId,itemId:request.itemId,revision:request.revision,
    sessionId:link.sessionId,modelUsed,outputDigest:digestOf(Object.fromEntries(Object.keys(request.outputs).map(k=>[k,output[k]])))}
  if(request.nodeId==='draft')return {...base,step:'draft',draftDigest:digestOf(output.draft)}
  const draftDigest=digestOf(request.inputs.draft)
  const writers=store.listAgentRuns(request.taskId).filter(r=>{
    const receipt=parseReceipt(r)
    return r.status==='succeeded'&&r.projectId===request.projectId&&r.triggeredBy==='workflow_delegation'&&receipt?.step==='draft'&&
      receipt.workflowRunId===request.workflowRunId&&receipt.itemId===request.itemId&&receipt.revision===request.revision&&receipt.draftDigest===draftDigest
  })
  if(writers.length!==1)throw Error('文章 v2 没有唯一的实际写作会话回执')
  const writer=writers[0]!,writerLink=store.getAgentSessionRunLink(writer.id)
  if(!writerLink||writerLink.sessionId===link.sessionId)throw Error('文章 v2 写作与审稿没有独立会话')
  return {...base,step:'source-check',draftDigest,writerRunId:writer.id,
    modelIndependence:!writer.modelUsed||!modelUsed?'unknown-model-separate-session':writer.modelUsed===modelUsed?'same-model-separate-session':'different-reported-model'}
}

/** The summary is authored by the host, never by the model. At acceptance compare exact
 * output digest, workflow/item/revision and both real persisted run/session identities. */
export function checkArticleV2HostReceipt(store:AdeStore,ctx:{projectId:string;taskId:string;workflowRunId:string;itemId:string;revision:number},outputs:Record<string,unknown>):string|null {
  const digest=digestOf({articleCandidate:outputs.articleCandidate,sourceReview:outputs.sourceReview,reviewPassed:outputs.reviewPassed})
  const reviews=store.listAgentRuns(ctx.taskId).filter(r=>{
    const receipt=parseReceipt(r)
    return r.status==='succeeded'&&!r.stopBlockedReason&&r.agentRole==='compliance'&&r.projectId===ctx.projectId&&
      r.triggeredBy==='workflow_delegation'&&receipt?.step==='source-check'&&receipt.workflowRunId===ctx.workflowRunId&&
      receipt.itemId===ctx.itemId&&receipt.revision===ctx.revision&&receipt.outputDigest===digest
  })
  if(reviews.length!==1)return '缺少唯一且绑定实际候选的宿主独立审稿回执'
  const review=reviews[0]!,receipt=parseReceipt(review)!,writer=receipt.writerRunId&&store.getAgentRun(receipt.writerRunId)
  const prior=writer&&parseReceipt(writer),reviewLink=store.getAgentSessionRunLink(review.id),writerLink=writer&&store.getAgentSessionRunLink(writer.id)
  if(!writer||!prior||writer.status!=='succeeded'||writer.stopBlockedReason||writer.taskId!==ctx.taskId||writer.projectId!==ctx.projectId||
     prior.step!=='draft'||prior.workflowRunId!==ctx.workflowRunId||prior.itemId!==ctx.itemId||prior.revision!==ctx.revision||
     prior.draftDigest!==receipt.draftDigest||!reviewLink||!writerLink||reviewLink.sessionId!==receipt.sessionId||
     writerLink.sessionId!==prior.sessionId||reviewLink.sessionId===writerLink.sessionId||receipt.modelUsed!==review.modelUsed||
     receipt.modelIndependence!==(!writer.modelUsed||!review.modelUsed?'unknown-model-separate-session':writer.modelUsed===review.modelUsed?'same-model-separate-session':'different-reported-model'))return '宿主审稿和写作回执不一致'
  return null
}
