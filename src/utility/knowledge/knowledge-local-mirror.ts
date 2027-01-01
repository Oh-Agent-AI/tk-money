import { DatabaseSync } from 'node:sqlite'
import { existsSync, linkSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { LocalKnowledgeSnapshot } from './knowledge-sync-outbox'
import { sha256, validateKnowledgeEvent } from './knowledge-sync-protocol'

const stop = new Set(['家庭','可以','我们','怎么','如何','请问','关于','告诉','资料','来源','需要','什么','一个','一下','情况'])
// Same lexical token semantics as AIwojia local/cloud RAG ledger (b480f911).
function grams(text:string){
  const terms=new Set<string>()
  for(const block of text.normalize('NFKC').toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9]{2,}/gu)??[]){
    if(/^[a-z0-9]+$/.test(block)){terms.add(block);continue}
    const chars=[...block];for(let i=0;i+1<chars.length;i++)terms.add(chars[i]+chars[i+1])
  }
  return [...terms].filter(x=>!stop.has(x)).slice(0,1024)
}
function validateSnapshot(snapshot:LocalKnowledgeSnapshot){
  const {hash,...payload}=snapshot
  if(snapshot.schema!=='aiwojia-kb-local-snapshot-v1'||hash!==sha256(JSON.stringify(payload)))throw Error('Knowledge mirror: invalid snapshot integrity')
  const ids=new Set<number>()
  for(const row of snapshot.rows){
    if(ids.has(row.id)||!Number.isSafeInteger(row.id)||row.id<1||!Number.isSafeInteger(row.revision)||row.revision<1)throw Error('Knowledge mirror: invalid snapshot identity')
    ids.add(row.id)
    if(row.localState==='eligible'){
      if(!row.evidence||row.id!==row.evidence.id||row.revision!==row.evidence.revision)throw Error('Knowledge mirror: invalid evidence binding')
      validateKnowledgeEvent({schema:'aiwojia-kb-v1',operation:'approve',record:row.evidence})
    }else if(row.evidence)throw Error('Knowledge mirror: withheld evidence leaked')
  }
}
function populate(db:DatabaseSync,snapshot:LocalKnowledgeSnapshot){
  validateSnapshot(snapshot)
  db.exec("CREATE TABLE latest(id INTEGER PRIMARY KEY,revision INTEGER NOT NULL,status TEXT NOT NULL,hash TEXT NOT NULL,payload TEXT NOT NULL);"+
    "CREATE TABLE audit(id INTEGER NOT NULL,revision INTEGER NOT NULL,status TEXT NOT NULL,hash TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(id,revision));"+
    "CREATE VIRTUAL TABLE search USING fts5(id UNINDEXED, terms, tokenize='unicode61');"+
    "CREATE TABLE local_snapshot_meta(project_id TEXT PRIMARY KEY,snapshot_hash TEXT NOT NULL);"+
    "CREATE TABLE local_snapshot_status(id INTEGER PRIMARY KEY,revision INTEGER NOT NULL,local_state TEXT NOT NULL,cloud_state TEXT NOT NULL,cloud_receipt_json TEXT);")
  db.exec('BEGIN IMMEDIATE')
  try{
    db.prepare('INSERT INTO local_snapshot_meta VALUES (?,?)').run(snapshot.projectId,snapshot.hash)
    for(const row of snapshot.rows){
      db.prepare('INSERT INTO local_snapshot_status VALUES (?,?,?,?,?)').run(row.id,row.revision,row.localState,row.cloudState,row.cloudReceipt?JSON.stringify(row.cloudReceipt):null)
      // Non-eligible rows contain no evidence body; retain revision tombstone/state only.
      const status=row.localState==='eligible'?'approved':row.localState==='revoked'?'revoked':'withheld'
      const hash=row.evidence?.hash??row.approvalHash,payload=row.evidence?JSON.stringify(row.evidence):'{}'
      db.prepare('INSERT INTO latest VALUES (?,?,?,?,?)').run(row.id,row.revision,status,hash,payload)
      db.prepare('INSERT INTO audit VALUES (?,?,?,?,?)').run(row.id,row.revision,status,hash,payload)
      if(row.evidence)db.prepare('INSERT INTO search(id,terms) VALUES (?,?)').run(row.id,grams(row.evidence.title+' '+row.evidence.region+' '+row.evidence.body).join(' '))
    }
    db.exec('COMMIT')
  }catch(e){db.exec('ROLLBACK');throw e}
}
export function searchLocalSnapshot(snapshot:LocalKnowledgeSnapshot,query:string){
  const db=new DatabaseSync(':memory:')
  try{
    populate(db,snapshot)
    const terms=grams(query.slice(0,4000)).slice(0,32)
    if(!terms.length)return []
    const expr=terms.map(x=>'"'+x+'"').join(' OR ')
    return db.prepare("SELECT latest.id,latest.revision,latest.hash,latest.payload FROM search JOIN latest ON CAST(search.id AS INTEGER)=latest.id WHERE search MATCH ? AND latest.status='approved' ORDER BY bm25(search),latest.id LIMIT 3").all(expr)
      .map(row=>JSON.parse(String(row.payload)))
  }finally{db.close()}
}
/** Read-only snapshot, not a mutable receiver ledger. Never overwrite an existing export. */
export function exportLocalSnapshot(snapshot:LocalKnowledgeSnapshot,outputFile:string){
  const target=resolve(outputFile)
  if(existsSync(target)||target.split(/[\\/]/).some(part=>part.toLowerCase()==='public')) throw Error('Knowledge mirror: export must be new and outside public web assets')
  mkdirSync(dirname(target),{recursive:true})
  const tmp=target+'.'+randomUUID()+'.tmp'
  try{
    const db=new DatabaseSync(tmp)
    try{populate(db,snapshot)}finally{db.close()}
    // Avoid replacement even if another writer created the requested target.
    if(existsSync(target))throw Error('Knowledge mirror: export already exists')
    linkSync(tmp,target)
  }finally{rmSync(tmp,{force:true})}
  return {file:target,projectId:snapshot.projectId,hash:snapshot.hash,evidenceCount:snapshot.rows.filter(r=>r.localState==='eligible').length}
}
