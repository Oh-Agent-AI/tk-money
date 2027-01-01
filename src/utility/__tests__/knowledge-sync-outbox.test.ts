import { createRequire } from 'node:module'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash,createHmac,randomBytes } from 'node:crypto'
import { existsSync,mkdtempSync,writeFileSync,rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir,userInfo } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe,it,expect } from 'vitest'
import { AdeStore } from '../db/store'
import { assembleArticlePackage } from '../acceptance/assemble-article-package'
import { exportLocalSnapshot,searchLocalSnapshot } from '../knowledge/knowledge-local-mirror'
import { runKnowledgeOperator } from '../knowledge/knowledge-sync-operator'
import { KnowledgeSyncOutbox,type KnowledgeArticleProposal } from '../knowledge/knowledge-sync-outbox'
import { KNOWLEDGE_SYNC_PATH,knowledgeEndpoint,KNOWLEDGE_SYNC_PRODUCTION_URL } from '../knowledge/knowledge-sync-protocol'

const today=new Date().toISOString().slice(0,10)
const sourceBody='Residents must compare the applicable local council procedures.'
const key=randomBytes(32).toString('hex')
const digest=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex')
async function fixture() {
  const dir=mkdtempSync(join(tmpdir(),'ade-knowledge-')),dbPath=join(dir,'store.sqlite')
  const store=new AdeStore(dbPath)
  const projectId=store.createProject({name:'Synthetic QA knowledge',category:'QA'}).id
  const task=store.createTask({projectId,title:'Fixture article',taskType:'general',agentRole:'coordinator'})
  const asset=await assembleArticlePackage(store,dir,{
    taskId:task.id,summary:'Fixture summary',bodyMarkdown:sourceBody+' Other source context is separate.',
    categoryKey:'education',jurisdictions:['England'],checkedAt:today+'T00:00:00.000Z',
    sources:[{sourceId:'fixture-source',canonicalUrl:'https://example.org/fixture',retrievedAt:today+'T00:00:00.000Z',
      evidenceHash:digest('fixture source'),permission:'licensed'}],
    attribution:{authorId:'fixture-writer',editorialDisclosure:'Only a synthetic local test'}
  })
  const review=()=>store.reviewTask({taskId:task.id,decision:'approve'})
  const proposal:KnowledgeArticleProposal={projectId,artifactId:asset.id,documentId:1001,sourceId:'fixture-source',
    title:'Fixture source title',body:sourceBody,publishedAt:'2026-01-02',reviewedAt:today,
    region:'England',license:'OGL-3.0',approvedBy:'editor-fixture'}
  return {dir,dbPath,store,task,asset,review,proposal}
}
type Mode='normal'|'disconnect'|'wrong-receipt'|'conflict'
async function mockReceiver(){
  const db=new DatabaseSync(':memory:')
  db.exec('CREATE TABLE latest(id INTEGER PRIMARY KEY, revision INTEGER, hash TEXT, operation TEXT); CREATE TABLE audit(id INTEGER,revision INTEGER,PRIMARY KEY(id,revision));')
  const observations:{body:string,signature:string,verified:boolean}[]=[]
  let mode:Mode='normal'
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[]
    for await(const chunk of req)chunks.push(Buffer.from(chunk))
    const body=Buffer.concat(chunks).toString('utf8')
    const ts=String(req.headers['x-aiwojia-kb-timestamp']??'')
    const sig=String(req.headers['x-aiwojia-kb-signature']??'')
    const expected='sha256='+createHmac('sha256',Buffer.from(key,'hex'))
      .update('aiwojia-kb-sync-v1\nPOST\n/api/internal/knowledge/sync\n'+ts+'\n'+digest(body)).digest('hex')
    const verified=req.url===KNOWLEDGE_SYNC_PATH&&req.method==='POST'&&sig===expected&&
      !req.headers.cookie&&!req.headers.origin&&req.headers['content-type']==='application/json'&&/^\d{10}$/.test(ts)
    observations.push({body,signature:sig,verified})
    if(!verified){res.writeHead(401);res.end();return}
    const event=JSON.parse(body),r=event.record
    // Independent b480f911 receiver field representation, not adapter hash helpers.
    const hash=event.operation==='approve'
      ? digest(JSON.stringify([r.id,r.revision,r.visibility,r.status,r.title,r.body,r.sourceUrl,r.publishedAt,r.reviewedAt,r.region,r.license,r.approvedBy]))
      : digest(JSON.stringify([r.id,r.revision,r.reason,r.approvedBy,r.reviewedAt]))
    if((event.operation==='approve'&&r.hash!==hash)||mode==='conflict'){res.writeHead(409);res.end();return}
    const prior=db.prepare('SELECT * FROM latest WHERE id=?').get(r.id)
    const duplicate=prior&&prior.revision===r.revision&&prior.hash===hash&&prior.operation===event.operation
    if(!duplicate){
      if(prior&&Number(prior.revision)>=r.revision){res.writeHead(409);res.end();return}
      db.prepare('INSERT INTO audit VALUES(?,?)').run(r.id,r.revision)
      db.prepare('INSERT INTO latest VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,hash=excluded.hash,operation=excluded.operation').run(r.id,r.revision,hash,event.operation)
    }
    if(mode==='disconnect'){req.socket.destroy();return}
    res.writeHead(200,{'Content-Type':'application/json'})
    res.end(JSON.stringify({result:duplicate?'duplicate':'applied',operation:event.operation,id:r.id,revision:r.revision,hash:mode==='wrong-receipt'?'0'.repeat(64):hash}))
  })
  await new Promise<void>((ok,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>ok())})
  const address=server.address() as {port:number}
  return {
    observations,endpoint:'http://127.0.0.1:'+address.port+KNOWLEDGE_SYNC_PATH,
    mode:(v:Mode)=>{mode=v},count:()=>Number(db.prepare('SELECT COUNT(*) AS n FROM audit').get()!.n),
    close:async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));db.close()}
  }
}
describe('dedicated knowledge outbox host boundary',()=>{
  it('cannot reuse publication approval or skip human artifact review and exact event consent',async()=>{
    const f=await fixture(),remote=await mockReceiver()
    try{
      const out=new KnowledgeSyncOutbox(f.store,{enabled:true,readSecret:()=>key,localTestEndpoint:remote.endpoint})
      expect(()=>out.stageApprove(f.proposal,'host')).toThrow(/human accepted/)
      f.review()
      const generic=f.store.createApproval({projectId:f.proposal.projectId,kind:'publish_confirm',title:'unrelated'})
      f.store.resolveApproval(generic.id,'approved')
      await expect(out.dispatch(generic.id,'irrelevant','host')).rejects.toThrow(/not found/)
      expect(()=>out.stageApprove({...f.proposal,license:'synthetic'} as unknown as KnowledgeArticleProposal,'host')).toThrow()
      expect(()=>out.stageApprove({...f.proposal,body:'not in the article'},'host')).toThrow(/excerpt/)
      expect(()=>out.stageApprove({...f.proposal,region:'Invented region'},'host')).toThrow(/region/)
      expect(()=>out.stageApprove({...f.proposal,sourceId:'does-not-exist'},'host')).toThrow(/source/)
      const pending=out.stageApprove(f.proposal,'host')
      expect(pending.scope).toBe('knowledge_sync_confirm')
      await expect(out.dispatch(pending.id,pending.approvalHash,'host')).rejects.toThrow(/approval required/)
      expect(()=>out.confirm(pending.id,pending.approvalHash,f.proposal.approvedBy,'agent')).toThrow(/human/)
      expect(()=>out.confirm(pending.id,'0'.repeat(64),f.proposal.approvedBy,'user')).toThrow(/binding/)
      expect(()=>out.confirm(pending.id,pending.approvalHash,'wrong editor','user')).toThrow(/binding/)
      const approved=out.confirm(pending.id,pending.approvalHash,f.proposal.approvedBy,'user')
      await expect(out.dispatch(approved.id,approved.approvalHash,'agent')).rejects.toThrow(/host\/user/)
      await expect(new KnowledgeSyncOutbox(f.store,{readSecret:()=>key,localTestEndpoint:remote.endpoint}).dispatch(approved.id,approved.approvalHash,'host')).rejects.toThrow(/disabled/)
      const noKey=new KnowledgeSyncOutbox(f.store,{enabled:true,readSecret:()=>null,localTestEndpoint:remote.endpoint})
      await expect(noKey.dispatch(approved.id,approved.approvalHash,'host')).rejects.toThrow(/signing configuration/)
      expect(out.get(approved.id)).toMatchObject({status:'approved',attempt:0})
      out.withdraw(approved.id,approved.approvalHash,'user')
      await expect(out.dispatch(approved.id,approved.approvalHash,'host')).rejects.toThrow(/not eligible/)
      expect(remote.count()).toBe(0);expect(remote.observations).toHaveLength(0)
    }finally{f.store.close();await remote.close();rmSync(f.dir,{recursive:true,force:true})}
  })
  it('uses actual signed HTTP, atomically claims, and persists unknown delivery and exact retry across local restart',async()=>{
    const f=await fixture(),remote=await mockReceiver();let store=f.store
    try{
      f.review()
      const deps={enabled:true,readSecret:()=>key,localTestEndpoint:remote.endpoint}
      let out=new KnowledgeSyncOutbox(store,deps)
      let snap=out.stageApprove(f.proposal,'host');snap=out.confirm(snap.id,snap.approvalHash,f.proposal.approvedBy,'user')
      remote.mode('disconnect')
      const first=out.dispatch(snap.id,snap.approvalHash,'host')
      await expect(out.dispatch(snap.id,snap.approvalHash,'host')).rejects.toThrow(/in flight/)
      expect((await first).status).toBe('unknown');expect(remote.count()).toBe(1)
      expect(()=>out.stageApprove(f.proposal,'host')).toThrow(/unsettled/)
      store.close();store=new AdeStore(f.dbPath);out=new KnowledgeSyncOutbox(store,deps)
      expect(out.get(snap.id)).toMatchObject({status:'unknown',attempt:1,receipt:null})
      remote.mode('normal')
      const settled=await out.dispatch(snap.id,snap.approvalHash,'host')
      expect(settled).toMatchObject({status:'applied',attempt:2,receipt:{result:'duplicate',id:1001,revision:1}})
      expect(remote.observations).toHaveLength(2)
      expect(remote.observations.every(o=>o.verified)).toBe(true)
      expect(remote.observations[0].body).toBe(remote.observations[1].body)
      expect(remote.count()).toBe(1)
      expect((await out.dispatch(snap.id,snap.approvalHash,'host')).receipt).toEqual(settled.receipt)
      expect(remote.observations).toHaveLength(2)
      const update=out.stageApprove({...f.proposal,title:'Edited title'},'host')
      expect(update.event.record.revision).toBe(2)
      out.confirm(update.id,update.approvalHash,f.proposal.approvedBy,'user')
      expect((await out.dispatch(update.id,update.approvalHash,'host')).receipt).toMatchObject({revision:2,result:'applied'})
      // Revocation can still be explicitly approved even if the original article subsequently disappears.
      writeFileSync(f.asset.filePath,'changed file after publication')
      const revoke=out.stageRevoke({projectId:f.proposal.projectId,documentId:1001,reason:'Correction',approvedBy:'editor-fixture',reviewedAt:today},'host')
      expect(revoke.event.operation).toBe('revoke');expect(revoke.event.record.revision).toBe(3)
      out.confirm(revoke.id,revoke.approvalHash,'editor-fixture','user')
      expect((await out.dispatch(revoke.id,revoke.approvalHash,'host')).receipt).toMatchObject({revision:3,operation:'revoke',result:'applied'})
      expect(remote.count()).toBe(3)
    }finally{store.close();await remote.close();rmSync(f.dir,{recursive:true,force:true})}
  })
  it('changed artifact, fake receipt, stale/conflict and arbitrary destination do not become success',async()=>{
    const f=await fixture(),remote=await mockReceiver()
    try{
      f.review()
      const out=new KnowledgeSyncOutbox(f.store,{enabled:true,readSecret:()=>key,localTestEndpoint:remote.endpoint})
      expect(knowledgeEndpoint()).toBe(KNOWLEDGE_SYNC_PRODUCTION_URL)
      expect(()=>knowledgeEndpoint('https://evil.example/'+KNOWLEDGE_SYNC_PATH)).toThrow(/loopback/)
      expect(()=>knowledgeEndpoint('http://127.0.0.1:9999/other')).toThrow(/loopback/)
      const pending=out.stageApprove(f.proposal,'host')
      out.confirm(pending.id,pending.approvalHash,f.proposal.approvedBy,'user')
      remote.mode('wrong-receipt')
      const incorrect=await out.dispatch(pending.id,pending.approvalHash,'host')
      expect(incorrect).toMatchObject({status:'unknown',receipt:null});expect(remote.count()).toBe(1)
      remote.mode('conflict')
      const conflict=await out.dispatch(pending.id,pending.approvalHash,'host')
      expect(conflict).toMatchObject({status:'blocked',receipt:null,lastError:'remote_revision_conflict'})
      expect(()=>out.stageApprove(f.proposal,'host')).toThrow(/operator reconciliation/)
      const other=out.stageApprove({...f.proposal,documentId:1002},'host')
      out.confirm(other.id,other.approvalHash,f.proposal.approvedBy,'user')
      writeFileSync(f.asset.filePath,'changed bytes')
      await expect(out.dispatch(other.id,other.approvalHash,'host')).rejects.toThrow(/bytes/)
      expect(remote.observations).toHaveLength(2)
    }finally{f.store.close();await remote.close();rmSync(f.dir,{recursive:true,force:true})}
  })
})


describe('local knowledge-sync operator',()=>{
  it('preserves existing prototype history in v70 -> v71 migration and refuses piped approval in the real executable',async()=>{
    const f=await fixture()
    let store=f.store
    try{
      f.review()
      const out=new KnowledgeSyncOutbox(store,{readSecret:()=>null})
      const pending=out.stageApprove({...f.proposal,approvedBy:userInfo().username},'host')
      store.db.exec('DELETE FROM schema_migrations WHERE version=71')
      store.close()
      store=new AdeStore(f.dbPath)
      expect(store.db.prepare('SELECT name FROM schema_migrations WHERE version=71').get()).toEqual({name:'knowledge_sync_outbox_v71'})
      expect(existsSync(f.dbPath+'.before-knowledge-sync-outbox-v71.sqlite')).toBe(true)
      expect(new KnowledgeSyncOutbox(store,{readSecret:()=>null}).get(pending.id)).toEqual(pending)
      // Real executable built against repository code, run as a separate process.
      execFileSync(process.execPath,['scripts/build-knowledge-sync-operator.mjs'],{stdio:'pipe'})
      const cli=(...args:string[])=>spawnSync(process.execPath,['out/knowledge-sync/operator.cjs','--db',f.dbPath,...args],{encoding:'utf8'})
      const show=cli('show',pending.id)
      expect(show.status).toBe(0);expect(JSON.parse(show.stdout)).toEqual(pending)
      const list=cli('list',f.proposal.projectId)
      expect(list.status).toBe(0);expect(JSON.parse(list.stdout)[0]).toMatchObject({id:pending.id,status:'pending'})
      const denied=spawnSync(process.execPath,['out/knowledge-sync/operator.cjs','--db',f.dbPath,'confirm',pending.id],
        {encoding:'utf8',input:'confirm knowledge_sync_confirm '+pending.approvalHash+'\n'})
      expect(denied.status).not.toBe(0);expect(denied.stderr).toContain('Human terminal input required')
      expect(new KnowledgeSyncOutbox(store,{readSecret:()=>null}).get(pending.id)?.status).toBe('pending')
    }finally{store.close();rmSync(f.dir,{recursive:true,force:true})}
  },30000)
  it('operator stages, displays exact snapshot, requires independent human decision and reconciles unknown across process reopen',async()=>{
    const f=await fixture(),remote=await mockReceiver()
    let store=f.store
    try{
      f.review()
      const proposalPath=join(f.dir,'proposal.json')
      const {approvedBy,...proposal}=f.proposal
      writeFileSync(proposalPath,JSON.stringify(proposal))
      const messages:unknown[]=[]
      let answer=(q:string)=>Promise.resolve('cancel')
      const io={interactive:true,editor:approvedBy,write:(s:string)=>messages.push(JSON.parse(s)),prompt:(q:string)=>answer(q)}
      const make=()=>new KnowledgeSyncOutbox(store,{enabled:true,readSecret:()=>key,localTestEndpoint:remote.endpoint})
      let out=make()
      await runKnowledgeOperator(out,'stage',proposalPath,io)
      const p=out.list(proposal.projectId)[0]
      await expect(runKnowledgeOperator(out,'confirm',p.id,{...io,interactive:false})).rejects.toThrow(/Human terminal/)
      await expect(runKnowledgeOperator(out,'confirm',p.id,io)).rejects.toThrow(/cancelled/)
      expect(out.get(p.id)?.status).toBe('pending')
      answer=()=>Promise.resolve('confirm knowledge_sync_confirm '+p.approvalHash)
      await runKnowledgeOperator(out,'confirm',p.id,io)
      expect(out.get(p.id)?.status).toBe('approved')
      remote.mode('disconnect')
      answer=()=>Promise.resolve('dispatch knowledge_sync_confirm '+p.approvalHash)
      await expect(runKnowledgeOperator(out,'dispatch',p.id,io)).rejects.toThrow(/NOT settled/)
      expect(out.get(p.id)?.status).toBe('unknown')
      store.close();store=new AdeStore(f.dbPath);out=make();remote.mode('normal')
      await runKnowledgeOperator(out,'dispatch',p.id,io)
      expect(out.get(p.id)?.receipt?.result).toBe('duplicate')
      expect(remote.count()).toBe(1)
      expect(remote.observations.every(o=>o.verified)).toBe(true)
      expect(messages).toContainEqual(expect.objectContaining({destination:'https://aiwojia.net/api/internal/knowledge/sync'}))
    }finally{store.close();await remote.close();rmSync(f.dir,{recursive:true,force:true})}
  },30000)
})


describe('project-local knowledge mirror (independent from cloud settlement)',()=>{
  it('only returns current approved evidence, exports compatible durable FTS, and removes the latest revision on explicit revoke before cloud response',async()=>{
    const f=await fixture(),remote=await mockReceiver()
    let store=f.store
    // Optional independent consumer bundle from b480f911 for cross-repo compatibility validation.
    const receiver=process.env.KNOWLEDGE_TEST_RECEIVER_BUNDLE
      ? createRequire(import.meta.url)(process.env.KNOWLEDGE_TEST_RECEIVER_BUNDLE) as {retrieveKnowledgeSources:(path:string,query:string)=>{id:number;revision:number}[]}
      : null
    try{
      f.review()
      const make=()=>new KnowledgeSyncOutbox(store,{enabled:true,readSecret:()=>key,localTestEndpoint:remote.endpoint})
      let out=make()
      const pending=out.stageApprove(f.proposal,'host')
      expect(out.localSnapshot(f.proposal.projectId).rows).toEqual([])
      out.confirm(pending.id,pending.approvalHash,f.proposal.approvedBy,'user')
      const local=out.localSnapshot(f.proposal.projectId)
      expect(local.rows[0]).toMatchObject({id:1001,revision:1,localState:'eligible',cloudState:'approved',cloudReceipt:null})
      expect(searchLocalSnapshot(local,'council')).toHaveLength(1)
      expect(remote.count()).toBe(0)
      const cli=(...args:string[])=>spawnSync(process.execPath,['out/knowledge-sync/operator.cjs','--db',f.dbPath,...args],{encoding:'utf8'})
      const fromCli=cli('mirror',f.proposal.projectId)
      expect(fromCli.status).toBe(0);expect(JSON.parse(fromCli.stdout)).toEqual(local)
      const searchCli=cli('search',f.proposal.projectId,'council')
      expect(searchCli.status).toBe(0);expect(JSON.parse(searchCli.stdout).sources).toMatchObject([{id:1001,revision:1}])
      const exportCli=join(f.dir,'operator-local.sqlite')
      const exported=cli('export',f.proposal.projectId,exportCli)
      expect(exported.status).toBe(0);expect(JSON.parse(exported.stdout)).toMatchObject({evidenceCount:1,hash:local.hash})
      if(receiver)expect(receiver.retrieveKnowledgeSources(exportCli,'council')).toMatchObject([{id:1001,revision:1}])
      const export1=join(f.dir,'local-rag-v1.sqlite')
      expect(exportLocalSnapshot(local,export1)).toMatchObject({evidenceCount:1,hash:local.hash})
      expect(()=>exportLocalSnapshot(local,export1)).toThrow(/new/)
      const db=new DatabaseSync(export1,{readOnly:true})
      expect(db.prepare('SELECT status,revision FROM latest').get()).toEqual({status:'approved',revision:1})
      expect(db.prepare("SELECT count(*) AS n FROM search WHERE search MATCH 'council'").get()).toEqual({n:1})
      db.close()
      if(receiver)expect(receiver.retrieveKnowledgeSources(export1,'council')).toMatchObject([{id:1001,revision:1}])
      const other=store.createProject({name:'other private workspace',category:'QA'})
      expect(out.localSnapshot(other.id).rows).toEqual([])
      remote.mode('disconnect')
      expect((await out.dispatch(pending.id,pending.approvalHash,'host')).status).toBe('unknown')
      store.close();store=new AdeStore(f.dbPath);out=make()
      expect(out.localSnapshot(f.proposal.projectId).rows[0]).toMatchObject({localState:'eligible',cloudState:'unknown'})
      expect(searchLocalSnapshot(out.localSnapshot(f.proposal.projectId),'council')).toHaveLength(1)
      remote.mode('normal')
      expect((await out.dispatch(pending.id,pending.approvalHash,'host')).receipt?.result).toBe('duplicate')
      const update=out.stageApprove({...f.proposal,title:'Revised council title'},'host')
      // Pending new revision never leaks; previous accepted remains current.
      expect(searchLocalSnapshot(out.localSnapshot(f.proposal.projectId),'council')[0].revision).toBe(1)
      out.confirm(update.id,update.approvalHash,f.proposal.approvedBy,'user')
      expect(searchLocalSnapshot(out.localSnapshot(f.proposal.projectId),'council')[0].revision).toBe(2)
      await out.dispatch(update.id,update.approvalHash,'host')
      const rev=out.stageRevoke({projectId:f.proposal.projectId,documentId:1001,reason:'corrected evidence',approvedBy:f.proposal.approvedBy,reviewedAt:today},'host')
      out.confirm(rev.id,rev.approvalHash,f.proposal.approvedBy,'user')
      const revoked=out.localSnapshot(f.proposal.projectId)
      expect(revoked.rows[0]).toMatchObject({revision:3,localState:'revoked',cloudState:'approved'})
      expect(revoked.rows[0].evidence).toBeUndefined()
      expect(searchLocalSnapshot(revoked,'council')).toEqual([])
      const export2=join(f.dir,'local-rag-v3.sqlite')
      exportLocalSnapshot(revoked,export2)
      const reopened=new DatabaseSync(export2,{readOnly:true})
      expect(reopened.prepare('SELECT revision,status,payload FROM latest').get()).toEqual({revision:3,status:'revoked',payload:'{}'})
      expect(reopened.prepare('SELECT COUNT(*) AS n FROM search').get()).toEqual({n:0})
      reopened.close()
      if(receiver)expect(receiver.retrieveKnowledgeSources(export2,'council')).toEqual([])
      // Cloud remains independently at revision 2 until the distinct revocation dispatch.
      expect(remote.count()).toBe(2)
      store.close();store=new AdeStore(f.dbPath);out=make()
      expect(out.localSnapshot(f.proposal.projectId)).toEqual(revoked)
    }finally{store.close();await remote.close();rmSync(f.dir,{recursive:true,force:true})}
  },30000)
  it('withholds locally withdrawn and stale evidence instead of falling back to an earlier revision',async()=>{
    const f=await fixture()
    try{
      f.review()
      const out=new KnowledgeSyncOutbox(f.store,{readSecret:()=>null})
      const p=out.stageApprove(f.proposal,'host')
      out.confirm(p.id,p.approvalHash,f.proposal.approvedBy,'user')
      out.withdraw(p.id,p.approvalHash,'user')
      const withdrawn=out.localSnapshot(f.proposal.projectId)
      expect(withdrawn.rows[0]).toMatchObject({revision:1,localState:'withheld',cloudState:'invalidated'})
      expect(withdrawn.rows[0].evidence).toBeUndefined()
      const replacement=out.stageApprove({...f.proposal,title:'Replacement council'},'host')
      out.confirm(replacement.id,replacement.approvalHash,f.proposal.approvedBy,'user')
      writeFileSync(f.asset.filePath!,'tampered')
      const stale=out.localSnapshot(f.proposal.projectId)
      expect(stale.rows[0]).toMatchObject({revision:2,localState:'stale'})
      expect(stale.rows[0].evidence).toBeUndefined()
      expect(searchLocalSnapshot(stale,'council')).toEqual([])
    }finally{f.store.close();rmSync(f.dir,{recursive:true,force:true})}
  },30000)
})
