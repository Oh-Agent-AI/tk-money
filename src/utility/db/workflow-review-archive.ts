import { z } from 'zod'
import type { AdeStore } from './store'
import { withTransaction } from './store-shared'
import { getWorkflowItem, getWorkflowRun, updateWorkflowItemState, type WorkflowRunRow } from './workflow-runs'
import { canonicalJson, digestOf, sha256Hex } from '../workflow/canonical'
import type { ReceiptStore } from '../workflow/receipts'
import type { PendingReview } from '../workflow/run'

/** Read-only QA/authoring packet, not a checkpoint, approval, transferable
 * receipt, accepted output or publishable asset. Never use it to resume a graph. */
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const pendingSchema=z.object({stepId:z.string(),actions:z.array(z.string()),candidateDigest:z.string(),revision:z.number().int(),interruptId:z.string()}).strict()
const callSchema=z.object({stepId:z.string(),operationKey:z.string(),executorKey:z.string(),requestDigest:z.string(),receiptHash:hash}).strict()
const packetSchema=z.object({
  format:z.literal(1),runId:z.string(),projectId:z.string(),itemId:z.string(),threadId:z.string(),
  revision:z.number().int(),frozenHash:hash,planHash:z.string(),pending:pendingSchema,
  candidate:z.unknown(),candidateHash:hash,outputs:z.record(z.string(),z.unknown()),
  outputsHash:hash,receipts:z.array(callSchema)
}).strict()
export type ReviewSnapshotPacket=z.infer<typeof packetSchema>
export type StoredReviewSnapshot =
  | {status:'preserved';sha256:string;packet:ReviewSnapshotPacket;canContinue:false}
  | {status:'unavailable'|'invalid';canContinue:false}

const frozenHash=(run:WorkflowRunRow)=>digestOf({
  id:run.id,projectId:run.projectId,taskId:run.taskId,revision:run.revision,
  kit:run.kit,items:run.items,confirmed:run.confirmed,modelConfig:run.modelConfig,
  budget:run.budget,goal:run.goal,planHash:run.planHash,requestDigest:run.requestDigest
})
const MAX_SNAPSHOT_BYTES=8*1024*1024
const invalid=()=>({status:'invalid' as const,canContinue:false as const})

/** Preserve exactly the already observable pending data, then publish only the
 * waiting state in the same transaction. The legitimate running host remains
 * the sole authority. No receipt body/credential or executable state is copied. */
export function persistWaitingReviewSnapshot(store:AdeStore,input:{
  runId:string;itemId:string;projectId:string;owner:string;revision:number
  pending:PendingReview;candidate:unknown;outputs:Record<string,unknown>
  receiptRefs:Readonly<Record<string,string>>;receiptStore:ReceiptStore
}):void{
  withTransaction(store,()=>{
    const run=getWorkflowRun(store,input.runId)
    const item=getWorkflowItem(store,input.runId,input.itemId)
    if(!run||!item||run.projectId!==input.projectId||run.leaseOwner!==input.owner||
      run.revision!==input.revision||!(item.state==='running'||item.state==='waiting_review')||run.cancelRequestedAt||input.pending.revision!==run.revision||
      run.planHash!==run.confirmed.planHash||!run.items.some(spec=>spec.itemId===item.itemId))
      throw Error('WORKFLOW_REVIEW_SNAPSHOT_BINDING')
    if(item.state==='waiting_review'){
      const latest=store.db.prepare('SELECT step_id,interrupt_id FROM workflow_review_snapshots WHERE run_id=? AND item_id=? AND revision=? ORDER BY rowid DESC LIMIT 1')
        .get(run.id,item.itemId,run.revision)
      if(latest&&(latest.step_id!==input.pending.stepId||latest.interrupt_id!==input.pending.interruptId))
        throw Error('WORKFLOW_REVIEW_SNAPSHOT_CONFLICT')
    }
    const receipts=Object.entries(input.receiptRefs).map(([stepId,operationKey])=>{
      const call=input.receiptStore.lookup(operationKey)
      if(call.status!=='recorded'||call.intent.projectId!==run.projectId||call.intent.runId!==run.id||
          call.intent.itemId!==item.itemId||call.intent.stepId!==stepId||call.receipt.operationKey!==operationKey)
        throw Error('WORKFLOW_REVIEW_SNAPSHOT_RECEIPT')
      return {stepId,operationKey,executorKey:call.intent.executorKey,requestDigest:call.intent.requestDigest,receiptHash:digestOf(call.receipt)}
    })
    const packet=packetSchema.parse({format:1,runId:run.id,projectId:run.projectId,itemId:item.itemId,threadId:item.threadId,
      revision:run.revision,frozenHash:frozenHash(run),planHash:run.planHash,pending:input.pending,
      candidate:input.candidate,candidateHash:digestOf(input.candidate),outputs:input.outputs,outputsHash:digestOf(input.outputs),receipts})
    if(run.confirmed.pack&&packet.candidateHash!==packet.pending.candidateDigest)throw Error('WORKFLOW_REVIEW_SNAPSHOT_SUBJECT')
    const text=canonicalJson(packet), sha=sha256Hex(text), bytes=Buffer.byteLength(text)
    if(bytes>MAX_SNAPSHOT_BYTES)throw Error('WORKFLOW_REVIEW_SNAPSHOT_SIZE')
    const existing=store.db.prepare(
      'SELECT sha256,snapshot_json,byte_length,interrupt_id FROM workflow_review_snapshots WHERE run_id=? AND item_id=? AND revision=? AND step_id=?'
    ).get(run.id,item.itemId,run.revision,input.pending.stepId)
    if(existing){
      if(existing.sha256!==sha||existing.snapshot_json!==text||existing.byte_length!==bytes||existing.interrupt_id!==input.pending.interruptId)
        throw Error('WORKFLOW_REVIEW_SNAPSHOT_CONFLICT')
    }else{
      store.db.prepare('INSERT INTO workflow_review_snapshots(run_id,item_id,revision,step_id,interrupt_id,snapshot_json,sha256,byte_length,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(run.id,item.itemId,run.revision,input.pending.stepId,input.pending.interruptId,text,sha,bytes,new Date().toISOString())
    }
    if(!updateWorkflowItemState(store,run.id,item.itemId,'waiting_review'))throw Error('WORKFLOW_REVIEW_SNAPSHOT_STATE')
  })
}

/** Read without acquiring a lease or hydrating executable state. Project and
 * row identities are supplied by the authenticated task/run view, not user input. */
export function readWaitingReviewSnapshot(store:AdeStore,projectId:string,runId:string,itemId:string):StoredReviewSnapshot{
  try{
    const run=getWorkflowRun(store,runId),item=getWorkflowItem(store,runId,itemId)
    if(!run||run.projectId!==projectId||!item||item.state!=='waiting_review'||run.cancelRequestedAt)return invalid()
    const row=store.db.prepare('SELECT * FROM workflow_review_snapshots WHERE run_id=? AND item_id=? AND revision=? ORDER BY rowid DESC LIMIT 1').get(runId,itemId,run.revision)
    if(!row)return {status:'unavailable',canContinue:false}
    if(typeof row.snapshot_json!=='string'||Buffer.byteLength(row.snapshot_json)!==row.byte_length||
      Number(row.byte_length)>MAX_SNAPSHOT_BYTES||sha256Hex(row.snapshot_json)!==row.sha256)return invalid()
    const packet=packetSchema.parse(JSON.parse(row.snapshot_json))
    if(canonicalJson(packet)!==row.snapshot_json||packet.projectId!==projectId||packet.runId!==runId||
      packet.itemId!==itemId||packet.threadId!==item.threadId||packet.revision!==run.revision||
      packet.pending.revision!==run.revision||packet.pending.stepId!==row.step_id||packet.pending.interruptId!==row.interrupt_id||
      packet.frozenHash!==frozenHash(run)||packet.planHash!==run.planHash||run.planHash!==run.confirmed.planHash||
      packet.candidateHash!==digestOf(packet.candidate)||packet.outputsHash!==digestOf(packet.outputs)||
      (run.confirmed.pack&&packet.candidateHash!==packet.pending.candidateDigest))return invalid()
    return {status:'preserved',sha256:String(row.sha256),packet,canContinue:false}
  }catch{return invalid()}
}

/** Generic graph boundary: storage details and the existing read-only public
 * status field stay owned by the DB projection, not the execution engine. */
export interface StoredReviewProjection {
  readonly storedReviewSnapshot?: StoredReviewSnapshot
}
export function readStoredReviewProjection(store:AdeStore,projectId:string,runId:string,itemId:string):StoredReviewProjection {
  return {storedReviewSnapshot:readWaitingReviewSnapshot(store,projectId,runId,itemId)}
}
export const persistReviewArchive=persistWaitingReviewSnapshot
export const readReviewArchive=readWaitingReviewSnapshot
