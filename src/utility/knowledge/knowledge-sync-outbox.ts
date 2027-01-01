import { randomUUID } from 'node:crypto'
import { readKnowledgeWorkflow, type KnowledgeCandidateProposal } from './knowledge-workflow-evidence'
import type { ReceiptStore } from '../workflow/receipts'
import type { AdeStore } from '../db/store'
import { type SqlRow, withTransaction } from '../db/store-shared'
import { getTaskUnresolvedStopBlockReason } from '../db/stop-block-guard'
import { deliveryRejectionReason } from '../acceptance/content-acceptance'
import { isArticlePackage, readContentPackage } from '../acceptance/content-package'
import {
  assertDate, assertPositiveInt, assertText, evidenceHash, eventHash, knowledgeEndpoint,
  knowledgeSignature, KNOWLEDGE_SYNC_SCOPE, publicKnowledgeSource, sha256, validateKnowledgeEvent, verifyKnowledgeReceipt,
  type EvidenceRecord, type KnowledgeEvent, type KnowledgeLicense, type KnowledgeReceipt
} from './knowledge-sync-protocol'

// Deliberately not registered as a tool, scheduler, IPC action or Discourse publish approval.
// The host must display the complete snapshot then call confirm from a dedicated human UI.
export interface KnowledgeArticleProposal {
  projectId: string; artifactId: string; documentId: number; sourceId: string;
  title: string; body: string; publishedAt: string; reviewedAt: string;
  region: string; license: KnowledgeLicense; approvedBy: string;
}
export interface KnowledgeRevokeProposal {
  projectId: string; documentId: number; reason: string; approvedBy: string; reviewedAt: string;
}
interface ArticleArtifactBinding {
  artifactId: string; producerTaskId: string; artifactVersion: number; fileHash: string; contentHash: string;
  reviewId: string; sourceId: string; sourceUrl: string; sourceEvidenceHash: string;
  sourcePermission: string;
}
type ArtifactBinding = ArticleArtifactBinding | ReturnType<typeof readKnowledgeWorkflow>['binding']
type Status = 'pending' | 'approved' | 'sending' | 'unknown' | 'blocked' | 'invalidated' | 'applied'
export interface LocalKnowledgeRow {
  id:number; revision:number; approvalHash:string;
  localState:'eligible'|'revoked'|'withheld'|'stale';
  cloudState:Status; cloudReceipt:KnowledgeReceipt|null;
  evidence?:EvidenceRecord;
}
export interface LocalKnowledgeSnapshot {
  schema:'aiwojia-kb-local-snapshot-v1';projectId:string;
  rows:LocalKnowledgeRow[];hash:string;
}

export interface KnowledgeApprovalSnapshot {
  id: string; scope: typeof KNOWLEDGE_SYNC_SCOPE; projectId: string;
  binding: ArtifactBinding; revokedOperationId: string | null;
  event: KnowledgeEvent; approvalHash: string; status: Status;
  approvedAt: string | null; attempt: number; receipt: KnowledgeReceipt | null; lastError: string | null;
}
interface HostDeps {
  // Enable only via a future trusted host configuration, never model arguments.
  enabled?: boolean;
  readSecret: () => string | null;
  now?: () => Date;
  // test-only; rejects any non-loopback destination.
  localTestEndpoint?: string;
  knowledgeReceipts?: (projectId:string) => ReceiptStore | undefined;
}
const LEASE_MS = 90_000
const REQUEST_TIMEOUT_MS = 20_000
const MAX_RECEIPT_BYTES = 8192
const scope = KNOWLEDGE_SYNC_SCOPE
function actorAllowed(actor: string) {
  if (actor !== 'user' && actor !== 'host') throw Error('Knowledge sync: host/user only')
}
function snapshotDigest(s: Pick<KnowledgeApprovalSnapshot, 'id'|'scope'|'projectId'|'binding'|'revokedOperationId'|'event'>) {
  return sha256(JSON.stringify([s.id,s.scope,s.projectId,s.binding,s.revokedOperationId,s.event]))
}
function acceptedArticle(store: AdeStore, projectId: string, artifactId: string, sourceId: string) {
  const asset = store.getAsset(artifactId)
  const task = asset?.taskId ? store.getTask(asset.taskId) : null
  if (!asset || asset.kind !== 'content_package' || asset.projectId !== projectId ||
      !task || task.projectId !== projectId || task.status !== 'done' ||
      task.targetArtifactId !== asset.id || getTaskUnresolvedStopBlockReason(store,task)) {
    throw Error('Knowledge sync: current human accepted article required')
  }
  const review = store.db.prepare(`
    SELECT id, after_json FROM audit_logs WHERE project_id=? AND task_id=?
    AND action='task.review_approved' AND actor='user'
    ORDER BY created_at DESC, rowid DESC LIMIT 1
  `).get(projectId,task.id) as SqlRow | undefined
  const reviewed = review ? (JSON.parse(String(review.after_json)) as { verifiedArtifactIds?: unknown }).verifiedArtifactIds : null
  if (!review || !Array.isArray(reviewed) || !reviewed.includes(asset.id)) throw Error('Knowledge sync: article human review missing')
  const issue = deliveryRejectionReason(task,asset,id=>store.getAsset(id))
  if (issue) throw Error('Knowledge sync: current article bytes failed verification')
  const manifest = readContentPackage(asset)
  if (!isArticlePackage(manifest)) throw Error('Knowledge sync: article package required')
  const source = manifest.sources.find(s=>s.sourceId===sourceId)
  if (!source || source.permission==='unknown' || !publicKnowledgeSource(source.canonicalUrl)) {
    throw Error('Knowledge sync: selected public source and permission required')
  }
  const binding: ArticleArtifactBinding = {
    artifactId,producerTaskId:task.id,artifactVersion:asset.versionNo,fileHash:asset.sha256,contentHash:manifest.contentHash,
    reviewId:String(review.id),sourceId,sourceUrl:source.canonicalUrl,sourceEvidenceHash:source.evidenceHash,sourcePermission:source.permission
  }
  return { manifest,binding }
}
function parseRow(row: SqlRow): KnowledgeApprovalSnapshot {
  const event=validateKnowledgeEvent(JSON.parse(String(row.event_json)))
  const binding=JSON.parse(String(row.binding_json)) as ArtifactBinding
  const s: KnowledgeApprovalSnapshot = {
    id:String(row.id),scope:String(row.scope) as typeof scope,projectId:String(row.project_id),
    binding,revokedOperationId:row.revoked_operation_id===null?null:String(row.revoked_operation_id),
    event,approvalHash:String(row.approval_hash),status:String(row.status) as Status,
    approvedAt:row.approved_at===null?null:String(row.approved_at),attempt:Number(row.attempt),
    receipt:row.receipt_json===null?null:verifyKnowledgeReceipt(JSON.parse(String(row.receipt_json)),event),
    lastError:row.last_error===null?null:String(row.last_error)
  }
  if (s.scope!==scope || s.approvalHash!==snapshotDigest(s) || Number(row.document_id)!==event.record.id ||
      Number(row.revision)!==event.record.revision || row.event_hash!==eventHash(event) ||
      s.status==='applied' && !s.receipt) throw Error('Knowledge sync: stored snapshot integrity failure')
  return s
}
async function boundedReceipt(response: Response) {
  if (!response.body || Number(response.headers.get('content-length')??0)>MAX_RECEIPT_BYTES) throw Error('receipt size')
  const reader=response.body.getReader(), chunks:Uint8Array[]=[]
  let size=0
  try {
    while(true) {
      const {done,value}=await reader.read();if(done)break
      size+=value.byteLength
      if(size>MAX_RECEIPT_BYTES){await reader.cancel().catch(()=>undefined);throw Error('receipt size')}
      chunks.push(value)
    }
  }finally{reader.releaseLock()}
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))
}

export class KnowledgeSyncOutbox {
  private readonly endpoint:string
  constructor(private readonly store:AdeStore,private readonly deps:HostDeps) {
    this.endpoint=knowledgeEndpoint(deps.localTestEndpoint)
    // Registered in ADE migration v71; never silently create a second outbox.
  }
  private now(){return this.deps.now?.()??new Date()}
  get(id:string):KnowledgeApprovalSnapshot|null{
    const row=this.store.db.prepare('SELECT * FROM knowledge_sync_outbox_v1 WHERE id=?').get(id) as SqlRow|undefined
    return row?parseRow(row):null
  }
  list(projectId:string):KnowledgeApprovalSnapshot[]{
    return (this.store.db.prepare('SELECT * FROM knowledge_sync_outbox_v1 WHERE project_id=? ORDER BY document_id,revision DESC').all(projectId) as SqlRow[]).map(parseRow)
  }

  /**
   * Project-local read model. The durable approval journal is the source of truth; no remote
   * availability, key, retry, publication receipt, or second writer is needed.
   * Never expose unreviewed, obsolete, withdrawn or revoked bodies through this projection.
   */
  localSnapshot(projectId:string):LocalKnowledgeSnapshot{
    return withTransaction(this.store,()=>{
      if(!this.store.getProject(projectId))throw Error('Knowledge mirror: project not found')
      const rows:LocalKnowledgeRow[]=[],seen=new Set<number>()
      for(const s of this.list(projectId)){
        if(!s.approvedAt||seen.has(s.event.record.id))continue
        seen.add(s.event.record.id)
        const row:LocalKnowledgeRow={id:s.event.record.id,revision:s.event.record.revision,
          approvalHash:s.approvalHash,localState:'withheld',cloudState:s.status,cloudReceipt:s.receipt}
        if(s.status==='invalidated'){rows.push(row);continue}
        if(s.event.operation==='revoke'){
          // Separate local effective revocation at human approval, not cloud settlement.
          row.localState='revoked';rows.push(row);continue
        }
        try{this.assertCurrent(s);row.localState='eligible';row.evidence=s.event.record}
        catch{row.localState='stale'}
        rows.push(row)
      }
      const payload={schema:'aiwojia-kb-local-snapshot-v1' as const,projectId,rows}
      return {...payload,hash:sha256(JSON.stringify(payload))}
    })
  }
  private require(id:string){const s=this.get(id);if(!s)throw Error('Knowledge sync: approval not found');return s}
  private history(documentId:number):KnowledgeApprovalSnapshot[]{
    return (this.store.db.prepare('SELECT * FROM knowledge_sync_outbox_v1 WHERE document_id=? ORDER BY revision DESC').all(documentId) as SqlRow[]).map(parseRow)
  }
  private noOutstanding(history:KnowledgeApprovalSnapshot[]){
    if(history.some(h=>['pending','approved','sending','unknown'].includes(h.status))) throw Error('Knowledge sync: unsettled operation; reconcile or explicitly withdraw first')
    if(history[0]?.status==='blocked') throw Error('Knowledge sync: previous remote conflict needs operator reconciliation')
  }
  private insert(s:Omit<KnowledgeApprovalSnapshot,'approvalHash'|'status'|'approvedAt'|'attempt'|'receipt'|'lastError'>){
    const approvalHash=snapshotDigest(s), now=this.now().toISOString()
    validateKnowledgeEvent(s.event)
    this.store.db.prepare(`INSERT INTO knowledge_sync_outbox_v1
      (id,scope,project_id,document_id,revision,binding_json,revoked_operation_id,event_json,event_hash,approval_hash,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?,?)`).run(
        s.id,scope,s.projectId,s.event.record.id,s.event.record.revision,JSON.stringify(s.binding),s.revokedOperationId,
        JSON.stringify(s.event),eventHash(s.event),approvalHash,now,now)
    return this.require(s.id)
  }
  stageApprove(input:KnowledgeArticleProposal,actor:string):KnowledgeApprovalSnapshot{
    actorAllowed(actor)
    assertPositiveInt(input.documentId,'document id')
    assertText(input.sourceId,256,'source id');assertText(input.body,12000,'body')
    return withTransaction(this.store,()=>{
      const {manifest,binding}=acceptedArticle(this.store,input.projectId,input.artifactId,input.sourceId)
      // The editorial UI must confirm this exact excerpt against the selected source, not blindly reuse the article as evidence.
      if(!manifest.bodyMarkdown.includes(input.body) || !manifest.jurisdictions.includes(input.region) ||
         (manifest.sources.length>1 && input.body===manifest.bodyMarkdown) ||
         (binding.sourcePermission==='own') !== (input.license==='owned')) {
        throw Error('Knowledge sync: excerpt, region or explicit license does not match the accepted article')
      }
      assertDate(input.reviewedAt,'review date')
      if(input.reviewedAt<manifest.checkedAt.slice(0,10)||input.reviewedAt>this.now().toISOString().slice(0,10)) {
        throw Error('Knowledge sync: editorial review date must be explicit and current')
      }
      const history=this.history(input.documentId);this.noOutstanding(history)
      if(history.some(h=>h.projectId!==input.projectId||h.binding.sourceId!==binding.sourceId||h.binding.sourceUrl!==binding.sourceUrl||'kind' in h.binding)){
        throw Error('Knowledge sync: document id is already bound to another project/source')
      }
      const record={
        id:input.documentId,revision:(history[0]?.event.record.revision??0)+1,
        visibility:'public' as const,status:'approved' as const,title:input.title,body:input.body,
        sourceUrl:binding.sourceUrl,publishedAt:input.publishedAt,reviewedAt:input.reviewedAt,
        region:input.region,license:input.license,approvedBy:input.approvedBy
      }
      return this.insert({id:randomUUID(),scope,projectId:input.projectId,binding,revokedOperationId:null,
        event:{schema:'aiwojia-kb-v1',operation:'approve',record:{...record,hash:evidenceHash(record)}}})
    })
  }
  stageKnowledgeCandidate(input:KnowledgeCandidateProposal,actor:string):KnowledgeApprovalSnapshot{
    actorAllowed(actor)
    if(!this.deps.localTestEndpoint)throw Error('Knowledge workflow: staging endpoint required')
    assertPositiveInt(input.documentId,'document id')
    const receipts=this.deps.knowledgeReceipts?.(input.projectId)
    if(!receipts)throw Error('Knowledge workflow: live host receipt store required')
    return withTransaction(this.store,()=>{
      const today=this.now().toISOString().slice(0,10)
      const {binding,source,body}=readKnowledgeWorkflow(this.store,input,today,receipts)
      const history=this.history(input.documentId);this.noOutstanding(history)
      if(history.some(h=>h.projectId!==input.projectId||h.binding.sourceId!==binding.sourceId||h.binding.sourceUrl!==binding.sourceUrl||!('kind' in h.binding)))throw Error('Knowledge sync: document source mismatch')
      if(history.some(h=>'kind' in h.binding&&h.binding.runId===input.runId&&h.binding.itemId===input.itemId))throw Error('Knowledge sync: candidate already staged')
      const record={id:input.documentId,revision:(history[0]?.event.record.revision??0)+1,
        visibility:'public' as const,status:'approved' as const,title:source.title,body,
        sourceUrl:source.canonicalUrl,publishedAt:source.publishedAt,reviewedAt:today,region:source.region,
        license:source.license,approvedBy:input.approvedBy}
      return this.insert({id:randomUUID(),scope,projectId:input.projectId,binding,revokedOperationId:null,
        event:{schema:'aiwojia-kb-v1',operation:'approve',record:{...record,hash:evidenceHash(record)}}})
    })
  }

  stageRevoke(input:KnowledgeRevokeProposal,actor:string):KnowledgeApprovalSnapshot{
    actorAllowed(actor);assertPositiveInt(input.documentId,'document id');assertDate(input.reviewedAt,'review date')
    if(input.reviewedAt>this.now().toISOString().slice(0,10))throw Error('Knowledge sync: future review date')
    return withTransaction(this.store,()=>{
      const history=this.history(input.documentId);this.noOutstanding(history)
      const target=history.find(h=>h.status==='applied')
      if(!target||target.projectId!==input.projectId||target.event.operation!=='approve')throw Error('Knowledge sync: applied evidence required for revocation')
      if(input.reviewedAt<target.event.record.reviewedAt)throw Error('Knowledge sync: revocation date precedes approval')
      return this.insert({id:randomUUID(),scope,projectId:input.projectId,binding:target.binding,revokedOperationId:target.id,
        event:{schema:'aiwojia-kb-v1',operation:'revoke',record:{id:input.documentId,revision:history[0].event.record.revision+1,
          reason:input.reason,approvedBy:input.approvedBy,reviewedAt:input.reviewedAt}}})
    })
  }
  private assertCurrent(s:KnowledgeApprovalSnapshot) {
    if(s.event.operation==='approve'){
      const {binding}='kind' in s.binding ? readKnowledgeWorkflow(this.store,{projectId:s.projectId,runId:s.binding.runId,itemId:s.binding.itemId},this.now().toISOString().slice(0,10)) : acceptedArticle(this.store,s.projectId,s.binding.artifactId,s.binding.sourceId)
      if(JSON.stringify(binding)!==JSON.stringify(s.binding))throw Error('Knowledge sync: accepted artifact changed')
    }else{
      const target=this.history(s.event.record.id).find(h=>h.status==='applied')
      if(!target || target.id!==s.revokedOperationId || target.projectId!==s.projectId || target.event.operation!=='approve') {
        throw Error('Knowledge sync: revocation target changed')
      }
    }
  }
  /** Human-only dedicated decision; exact review hash and editor identity must match display. */
  confirm(id:string,approvalHash:string,editor:string,actor:string):KnowledgeApprovalSnapshot {
    if(actor!=='user')throw Error('Knowledge sync: explicit human decision required')
    return withTransaction(this.store,()=>{
      const s=this.require(id)
      if(s.status!=='pending'||s.approvalHash!==approvalHash||s.event.record.approvedBy!==editor)throw Error('Knowledge sync: decision binding mismatch')
      this.assertCurrent(s)
      const now=this.now().toISOString()
      const change=this.store.db.prepare(`UPDATE knowledge_sync_outbox_v1 SET status='approved',approved_at=?,updated_at=?
        WHERE id=? AND status='pending' AND approval_hash=?`).run(now,now,id,approvalHash)
      if(change.changes!==1)throw Error('Knowledge sync: approval changed')
      return this.require(id)
    })
  }
  withdraw(id:string,approvalHash:string,actor:string):KnowledgeApprovalSnapshot {
    if(actor!=='user')throw Error('Knowledge sync: explicit human decision required')
    return withTransaction(this.store,()=>{
      const change=this.store.db.prepare(`UPDATE knowledge_sync_outbox_v1 SET status='invalidated',updated_at=?
        WHERE id=? AND approval_hash=? AND status IN ('pending','approved')`).run(this.now().toISOString(),id,approvalHash)
      if(change.changes!==1)throw Error('Knowledge sync: cannot withdraw an issued/in-flight operation')
      return this.require(id)
    })
  }
  async dispatch(id:string,approvalHash:string,actor:string):Promise<KnowledgeApprovalSnapshot>{
    actorAllowed(actor);if(this.deps.enabled!==true)throw Error('Knowledge sync: disabled')
    const token=randomUUID()
    const claimed=withTransaction(this.store,()=>{
      const s=this.require(id)
      if('kind' in s.binding&&!this.deps.localTestEndpoint)throw Error('Knowledge workflow: staging endpoint required')
      if(s.approvalHash!==approvalHash||!s.approvedAt)throw Error('Knowledge sync: valid bound approval required')
      if(s.status==='applied')return {s,skip:true as const}
      this.assertCurrent(s)
      const now=this.now(), expires=now.getTime()+LEASE_MS
      // Atomically claim an exact consented revision before resolving private credentials.
      const change=this.store.db.prepare(`UPDATE knowledge_sync_outbox_v1 SET status='sending',attempt=attempt+1,
        lease_token=?,lease_until=?,updated_at=?,last_error=NULL WHERE id=? AND approval_hash=?
        AND (status IN ('approved','unknown') OR (status='sending' AND lease_until<=?))`).run(token,expires,now.toISOString(),id,approvalHash,now.getTime())
      if(change.changes!==1)throw Error('Knowledge sync: operation already in flight or not eligible')
      // A missing/invalid secret rolls the claim back in the same transaction without dispatch.
      const key=this.deps.readSecret()
      if(!key||! /^[a-f0-9]{64}$/i.test(key))throw Error('Knowledge sync: private signing configuration unavailable')
      return {s:this.require(id),skip:false as const,key}
    })
    if(claimed.skip)return claimed.s
    const event=claimed.s.event, body=JSON.stringify(event)
    let receipt:KnowledgeReceipt|null=null,status:Status='unknown',error='unverified_response'
    try {
      const timestamp=String(Math.floor(this.now().getTime()/1000))
      const res=await fetch(this.endpoint,{method:'POST',redirect:'error',signal:AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers:{'Content-Type':'application/json','X-Aiwojia-Kb-Timestamp':timestamp,
          'X-Aiwojia-Kb-Signature':'sha256='+knowledgeSignature(claimed.key,timestamp,body)},body})
      if(res.status===200){
        receipt=verifyKnowledgeReceipt(await boundedReceipt(res),event);status='applied';error=''
      }else{
        await res.body?.cancel().catch(()=>undefined)
        if(res.status===409){status='blocked';error='remote_revision_conflict'}
        else error='unverified_http_'+res.status
      }
    }catch{/* unknown means no verified delivery, retry only exact event */}
    return withTransaction(this.store,()=>{
      const change=this.store.db.prepare(`UPDATE knowledge_sync_outbox_v1 SET status=?,receipt_json=?,last_error=?,
        lease_token=NULL,lease_until=NULL,updated_at=? WHERE id=? AND status='sending' AND lease_token=?`).run(
          status,receipt?JSON.stringify(receipt):null,error||null,this.now().toISOString(),id,token)
      if(change.changes!==1)throw Error('Knowledge sync: lease changed, do not claim settlement')
      return this.require(id)
    })
  }
}
