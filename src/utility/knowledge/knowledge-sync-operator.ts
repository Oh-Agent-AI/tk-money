import { existsSync, readFileSync, statSync } from 'node:fs'
import { userInfo } from 'node:os'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { DatabaseSync } from 'node:sqlite'
import { AdeStore } from '../db/store'
import { SCHEMA_VERSION } from '../db/schema'
import { KnowledgeSyncOutbox, type KnowledgeArticleProposal, type KnowledgeRevokeProposal } from './knowledge-sync-outbox'
import { exportLocalSnapshot, searchLocalSnapshot } from './knowledge-local-mirror'
import { KNOWLEDGE_SYNC_PRODUCTION_URL, KNOWLEDGE_SYNC_SCOPE } from './knowledge-sync-protocol'

const HELP = 'Usage: node out/knowledge-sync/operator.cjs --db <existing ADE db> <list projectId|show id|stage proposal.json|revoke proposal.json|confirm id|withdraw id|dispatch id|mirror projectId|search projectId query|export projectId newDbPath>'
type OperatorIO = {
  write: (s:string)=>void
  prompt: (s:string)=>Promise<string>
  interactive: boolean
  editor: string
}
function readObject(file:string):Record<string,unknown>{
  if(statSync(file).size>64*1024)throw Error('Proposal exceeds 64 KiB')
  const v=JSON.parse(readFileSync(file,'utf8')) as unknown
  if(!v || typeof v!=='object' || Array.isArray(v))throw Error('Invalid proposal object')
  return v as Record<string,unknown>
}
function assertFields(value:Record<string,unknown>,keys:string[]){
  if(Object.keys(value).length!==keys.length||keys.some(k=>!Object.hasOwn(value,k))) throw Error('Invalid proposal fields; do not supply actor, editor, scope, signature or secrets')
}
function safeJSON(v:unknown) {
  // Avoid source/body control sequences being interpreted as terminal instructions.
  return JSON.stringify(v,null,2).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))
}
/** Explicit, local operator only. Never wrap in a Manager command runner or remote IPC. */
export async function runKnowledgeOperator(out:KnowledgeSyncOutbox,command:string,value:string,io:OperatorIO,extra?:string) {
  const emit=(v:unknown)=>io.write(safeJSON(v))
  const existing=()=>{ const s=out.get(value);if(!s)throw Error('Unknown outbox operation');return s }
  if(command==='list'){
    emit(out.list(value).map(s=>({id:s.id,scope:s.scope,projectId:s.projectId,documentId:s.event.record.id,revision:s.event.record.revision,
      operation:s.event.operation,editor:s.event.record.approvedBy,status:s.status,attempt:s.attempt,
      approvalHash:s.approvalHash,approvedAt:s.approvedAt,receipt:s.receipt,lastError:s.lastError})));return
  }
  if(command==='show'){emit(existing());return}
  if(command==='mirror'){emit(out.localSnapshot(value));return}
  if(command==='search'||command==='export'){
    if(!extra)throw Error(HELP)
    const snapshot=out.localSnapshot(value)
    if(command==='search')emit({snapshotHash:snapshot.hash,sources:searchLocalSnapshot(snapshot,extra)})
    else emit(exportLocalSnapshot(snapshot,extra))
    return
  }
  if(command==='stage'||command==='revoke'){
    const proposal=readObject(value)
    if(command==='stage'){
      assertFields(proposal,['projectId','artifactId','documentId','sourceId','title','body','publishedAt','reviewedAt','region','license'])
      emit(out.stageApprove({...proposal,approvedBy:io.editor} as unknown as KnowledgeArticleProposal,'host'))
    }else{
      assertFields(proposal,['projectId','documentId','reason','reviewedAt'])
      emit(out.stageRevoke({...proposal,approvedBy:io.editor} as unknown as KnowledgeRevokeProposal,'host'))
    }return
  }
  if(!['confirm','withdraw','dispatch'].includes(command))throw Error(HELP)
  if(!io.interactive)throw Error('Human terminal input required; noninteractive approval/dispatch is forbidden')
  const s=existing()
  if(s.event.record.approvedBy!==io.editor)throw Error('Current OS operator does not match snapshot editor')
  // Display entire exact event and source/artifact binding before asking for the digest.
  emit({destination:KNOWLEDGE_SYNC_PRODUCTION_URL,editor:io.editor,snapshot:s})
  const expected=command+' '+KNOWLEDGE_SYNC_SCOPE+' '+s.approvalHash
  if(await io.prompt('Review exact record above. Type '+expected+' to continue: ')!==expected)throw Error('Operator cancelled or digest did not match')
  if(command==='confirm')emit(out.confirm(s.id,s.approvalHash,io.editor,'user'))
  else if(command==='withdraw')emit(out.withdraw(s.id,s.approvalHash,'user'))
  else {
    const result=await out.dispatch(s.id,s.approvalHash,'user');emit(result)
    if(result.status!=='applied')throw Error('NOT settled: inspect persisted '+result.status+' operation and reconcile exact event')
  }
}
function requireCurrentSchema(dbPath:string) {
  if(!existsSync(dbPath)||!statSync(dbPath).isFile())throw Error('Existing ADE database required')
  const db=new DatabaseSync(dbPath,{readOnly:true})
  try{
    const row=db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()
    if(Number(row?.version)!==SCHEMA_VERSION ||
      !db.prepare("SELECT 1 FROM schema_migrations WHERE version=71 AND name='knowledge_sync_outbox_v71'").get()){
      throw Error('Use matching upgraded ADE application first; CLI will not migrate the database')
    }
  }finally{db.close()}
}
export async function operatorMain(args:string[]){
  if(args[0]!=='--db')throw Error(HELP)
  const [,file,command,value,extra]=args
  if(args.length!==(['search','export'].includes(command)?5:4))throw Error(HELP)
  // Require an actual TTY before opening the DB for any human decision. This is a UX gate,
  // not proof of identity against arbitrary processes with the same OS account.
  const interactive=Boolean(process.stdin.isTTY&&process.stdout.isTTY)
  if(['confirm','withdraw','dispatch'].includes(command)&&!interactive)throw Error('Human terminal input required')
  if(!['list','show','stage','revoke','confirm','withdraw','dispatch','mirror','search','export'].includes(command))throw Error(HELP)
  const dbPath=resolve(file)
  requireCurrentSchema(dbPath)
  const store=new AdeStore(dbPath,undefined,{recoverInterruptedRuns:false})
  let rl:ReturnType<typeof createInterface>|undefined
  try{
    const out=new KnowledgeSyncOutbox(store,{enabled:command==='dispatch' && interactive,readSecret:()=>{
      // Never accept a secret argument, proposal field or broad app config. Operator must keep the
      // separately ACL-restricted file out of Agent workspaces and child process environment.
      const path=process.env.AIWOJIA_KB_SYNC_KEY_FILE
      if(!path || !statSync(path).isFile() || statSync(path).size>256)return null
      if(process.platform!=='win32' && (statSync(path).mode&0o077)!==0)return null
      return readFileSync(path,'utf8').trim()
    }})
    await runKnowledgeOperator(out,command,value,{interactive,editor:userInfo().username,write:s=>console.log(s),
      prompt:async s=>{rl??=createInterface({input:process.stdin,output:process.stdout});return rl.question(s)}},extra)
  }finally{rl?.close();store.close()}
}
