import { PACK_FIXTURE_PYTHON_ARGS, packFixturePythonEnv, yieldPackFixtureIO } from './helpers/pack-fixture-python'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentSessionService } from '../agent-session/service'
import { verifyCompactArticleReview } from '../acceptance/pack-article-compact-proof'
import { createUtilityRuntime } from '../index'
import { confirmCostAuthorization } from '../db/cost-authorization'
import { disposeProjectWorkflowHost } from '../executor/workflow-host'
import { confirmPlan, planRun } from '../workflow/confirmation'
import { inspectProjectPack, packBytesHash } from '../workflow/pack-manifest'
import { PACK_DOCKER_RUNTIME } from '../workflow/pack-docker-sandbox'
import type { IsolatedInvocation, ProvenPackSandbox } from '../workflow/pack-execution'
import type { RestrictedPackProjectApproval } from '../workflow/restricted-pack-composition'

const selection={id:'article-production',version:'3.1.0'}
const distribution=join(__dirname,'../../../packs/article-production@3.1.0')
const oldDistribution=join(__dirname,'../../../packs/article-production@3.0.0')
const program=readFileSync(join(distribution,'tools/check.py'))
const historical=join(__dirname,'fixtures/article-review-r43')
const material=readFileSync(join(historical,'sourceMaterial.txt'))
const evidence=readFileSync(join(historical,'sourceEvidence.json'))
const now=Date.parse('2027-01-01T02:40:08Z')
const python=process.platform==='win32'?'python':'python3'
// Several direct checker assertions are intentionally synchronous. Let the
// worker receive task-update acknowledgments between these cases.
afterEach(yieldPackFixtureIO)
const originalInputs={material:{base64:material.toString('base64')},evidence:{base64:evidence.toString('base64')}}
function tool(mode:string,inputs:Record<string,unknown>,old=false,scoped=false){
  const bytes=scoped?readFileSync(join(__dirname,'../../../packs/article-production@3.2.0/tools/check.py')):old?readFileSync(join(oldDistribution,'tools/check.py')):program
  const result=spawnSync(python,[...PACK_FIXTURE_PYTHON_ARGS,bytes.toString(),mode],{
    input:JSON.stringify({inputs,nowMs:now}),env:packFixturePythonEnv(),
    timeout:12000,maxBuffer:256*1024,windowsHide:true
  })
  if(result.error) throw result.error
  return {status:result.status,output:result.status===0?JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(result.stdout)):undefined}
}
function fixture(){
  const view=tool('index',originalInputs).output
  const scope=JSON.parse(view.evidence)
  const proof=JSON.parse(view.projectionProof)
  const segments=JSON.parse(view.segments) as Array<{alias:string;text:string}>
  const council=segments.find(s=>s.text.includes('You apply through your local council even if'))!
  const abroad=segments.find(s=>s.text.includes('If you’re applying from another country'))!
  expect(council).toBeDefined();expect(abroad).toBeDefined()
  const candidate={title:'英格兰正常跨区择校',summary:'正常跨区申请仍走本地 council。',bodyMarkdown:'从国外申请时联系计划居住地 council。',locale:'zh-CN',sourceIds:['govuk'],missingEvidence:[]}
  const facts={projectionHash:scope.projectionHash,facts:[
    {statement:candidate.summary,segmentAliases:[council.alias]},
    {statement:candidate.bodyMarkdown,segmentAliases:[abroad.alias]}
  ],missingEvidence:[]}
  const report={schemaVersion:4,projectionHash:scope.projectionHash,verdict:'pass',jurisdiction:'England',
    rubric:Object.fromEntries(['accuracy','scope','currentness','permission','readability','usefulness','duplicateScreening'].map(v=>[v,'pass'])),
    reasons:['Synthetic independent review fixture, no publication authority.'],
    claims:[candidate.title,candidate.summary,candidate.bodyMarkdown].map((claimText,i)=>({
      claimText,segmentAliases:[i===2?abroad.alias:council.alias],status:'supported',reason:'Source passage supports the stated scope.'
    }))}
  const inputs={...originalInputs,compactEvidence:view.evidence,compactSegments:view.segments,projectionProof:view.projectionProof,
    facts:JSON.stringify(facts),candidate:JSON.stringify(candidate),draft:JSON.stringify(candidate),report:JSON.stringify(report)}
  return {view,scope,proof,segments,candidate,facts,report,inputs}
}

describe('Compact external article Pack 3.1.0, historical public source only',()=>{
  it('advances a queued I/O turn rather than just the microtask queue', async () => {
    let delivered = false
    const queued = new Promise<void>(resolve => setImmediate(() => { delivered = true; resolve() }))
    await Promise.resolve()
    expect(delivered).toBe(false)
    await yieldPackFixtureIO()
    expect(delivered).toBe(true)
    await queued
  })

  it('reproduces ANSI piped stdout corruption and pins isolated CPython UTF-8 without editing Pack bytes',()=>{
    // Force the pipe codecs just for this negative fixture. This models a
    // Windows ANSI locale even when the developer machine is CP65001.
    const ansi=spawnSync(python,['-I','-B','-c',
      "import sys\nsys.stdin.reconfigure(encoding='cp1252')\nsys.stdout.reconfigure(encoding='cp1252')\n"+program.toString(),'index'],{
      input:JSON.stringify({inputs:originalInputs,nowMs:now}),env:packFixturePythonEnv(),timeout:12000,maxBuffer:256*1024,windowsHide:true
    })
    expect(ansi.error).toBeUndefined()
    expect(ansi.status,ansi.stderr.toString()).toBe(0)
    expect(ansi.stdout.includes(0x92)).toBe(true)
    expect(()=>new TextDecoder('utf-8',{fatal:true}).decode(ansi.stdout)).toThrow()
    const damaged=JSON.parse(ansi.stdout.toString('utf8'))
    expect(JSON.parse(damaged.segments).find((s:{text:string})=>s.text.includes('If you’re applying from another country'))).toBeUndefined()
    // -I discards env overrides; -X utf8 selects the wire encoding.
    const hostileEnv={...packFixturePythonEnv(),PYTHONUTF8:'0',PYTHONIOENCODING:'cp1252'}
    const probe=spawnSync(python,[...PACK_FIXTURE_PYTHON_ARGS,
      "import sys,json;print(json.dumps([sys.flags.utf8_mode,sys.stdin.encoding,sys.stdout.encoding]))"],{
      env:hostileEnv,timeout:12000,maxBuffer:4096,windowsHide:true
    })
    expect(probe.status,probe.stderr.toString()).toBe(0)
    expect(JSON.parse(probe.stdout.toString('utf8'))).toEqual([1,'utf-8','utf-8'])
    const fixed=spawnSync(python,[...PACK_FIXTURE_PYTHON_ARGS,program.toString(),'index'],{
      input:JSON.stringify({inputs:originalInputs,nowMs:now}),env:hostileEnv,timeout:12000,maxBuffer:256*1024,windowsHide:true
    })
    expect(fixed.status,fixed.stderr.toString()).toBe(0)
    const output=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(fixed.stdout))
    expect(JSON.parse(output.segments)).toHaveLength(77)
    expect(JSON.parse(output.segments).find((s:{text:string})=>s.text.includes('If you’re applying from another country'))).toBeDefined()
    expect(output).toEqual(fixture().view)
    console.info('PACK_UTF8_PROTOCOL_PROOF',JSON.stringify({ansiExit:ansi.status,ansiHasCp1252Apostrophe:true,ansiStrictUtf8:false,utf8Mode:1,segments:77,programSha256:packBytesHash(program)}))
  })

  it('retains all 77 source segments, exact raw references, and significantly reduces only technical prompt bytes',()=>{
    const old=tool('index',originalInputs,true).output
    const f=fixture()
    const originals=JSON.parse(old.segments) as Array<{segmentId:string;segmentSha256:string;startOffset:number;endOffset:number;text:string}>
    expect(packBytesHash(material)).toBe('d13b883e0ec02f9250c4a4c4d3648b16df17bb0d523c21ed0cf65bc916ec1888')
    expect(packBytesHash(evidence)).toBe('f3774f0637f6aecb847d03f848cb78ae1725f2624f196270250d25ad478440b2')
    expect(f.segments).toHaveLength(77)
    expect(f.proof.count).toBe(77)
    expect(f.segments.map(s=>s.text)).toEqual(originals.map(s=>s.text))
    expect(f.proof.refs).toEqual(originals.map(({text:_text,...ref},index)=>({alias:'s'+(index+1),...ref})))
    for(const [index,ref] of f.proof.refs.entries()){
      expect(material.toString().slice(ref.startOffset,ref.endOffset)).toBe(f.segments[index]!.text)
      expect(packBytesHash(Buffer.from(f.segments[index]!.text))).toBe(ref.segmentSha256)
    }
    expect(tool('index',originalInputs).output).toEqual(f.view)
    const before=Buffer.byteLength(JSON.stringify({evidence:old.evidence,segments:old.segments},null,2))
    const after=Buffer.byteLength(JSON.stringify({evidence:f.view.evidence,segments:f.view.segments},null,2))
    expect(after).toBeLessThan(before*0.40)
    console.info('R43_PUBLIC_FIXTURE_METRIC',JSON.stringify({eligibleSegments:77,before,after,sourceBytes:material.length,reduction:1-after/before}))
  })

  it('validates early facts, independently checks exact unchanged candidate, resolves original source/hash/offset fields without fabricating content',()=>{
    const f=fixture()
    expect(tool('facts',f.inputs)).toMatchObject({status:0,output:{facts:f.inputs.facts}})
    const checked=tool('validate',f.inputs)
    expect(checked.status).toBe(0)
    expect(checked.output).toMatchObject({status:'pass',candidate:f.inputs.candidate})
    const expanded=JSON.parse(checked.output.report)
    expect(expanded.modelOriginalReview).toBe(f.inputs.report)
    expect(expanded.compactProjectionHash).toBe(f.scope.projectionHash)
    expect(expanded.claims).toHaveLength(3)
    for(const [i,claim] of expanded.claims.entries()){
      const ref=f.proof.refs.find((r:{alias:string})=>r.alias===f.report.claims[i]!.segmentAliases[0])
      const {alias:_alias,...full}=ref
      expect(claim.segmentRefs).toEqual([full])
      expect(claim.claimText).toBe(f.report.claims[i]!.claimText)
      expect(claim).toMatchObject({sourceId:'govuk',materialSha256:packBytesHash(material),evidenceHash:JSON.parse(evidence.toString())[0].evidenceHash})
      expect(expanded.hostResolvedEvidence[i][0].text).toBe(f.segments.find(s=>s.alias===ref.alias)!.text)
    }
  })

  it.each(['missing-segment','modified-text','modified-offset','modified-proof-hash','unknown-alias','duplicate-alias',
    'foreign-projection','extra-claim','missing-claim','rewritten-candidate','forged-source','missing-facts',
    'unknown-fact-alias'] as const)('rejects %s with no passing receipt',scenario=>{
    const f=fixture()
    switch(scenario){
      case 'missing-segment': f.inputs.compactSegments=JSON.stringify(f.segments.slice(1));break
      case 'modified-text': f.segments[0]!.text='changed source';f.inputs.compactSegments=JSON.stringify(f.segments);break
      case 'modified-offset': f.proof.refs[0].endOffset++;f.inputs.projectionProof=JSON.stringify(f.proof);break
      case 'modified-proof-hash': f.proof.projectionHash='forged';f.inputs.projectionProof=JSON.stringify(f.proof);break
      case 'unknown-alias': f.report.claims[0]!.segmentAliases=['s9999'];break
      case 'duplicate-alias': f.report.claims[0]!.segmentAliases.push(f.report.claims[0]!.segmentAliases[0]!);break
      case 'foreign-projection': f.report.projectionHash='a'.repeat(64);break
      case 'extra-claim': f.report.claims.push({...f.report.claims[0]!,claimText:'fake added claim'});break
      case 'missing-claim': f.report.claims.pop();break
      case 'rewritten-candidate': f.inputs.candidate=JSON.stringify({...f.candidate,title:'unsupported extra fact'});break
      case 'forged-source': Object.assign(f.report.claims[0]!,{evidenceHash:'a'.repeat(64)});break
      case 'missing-facts': f.facts.missingEvidence.push('unresolved exception' as never);break
      case 'unknown-fact-alias': f.facts.facts[0]!.segmentAliases=['s9999'];break
    }
    f.inputs.report=JSON.stringify(f.report)
    f.inputs.facts=JSON.stringify(f.facts)
    expect(tool('validate',f.inputs).output.status).toBe('fail')
    if(scenario==='missing-facts'||scenario==='unknown-fact-alias'||scenario==='missing-segment'){
      expect(tool('facts',f.inputs).status).not.toBe(0)
    }
  })

  it.each(['expanded-source','expanded-offset','resolved-text','raw-alias','raw-projection','expanded-projection'] as const)(
    'bridge reconstructs compact evidence and rejects %s even from a syntactically valid report',scenario=>{
      const f=fixture()
      const checked=tool('validate',f.inputs).output
      const projection=verifyCompactArticleReview(material.toString(),evidence.toString(),f.inputs.candidate,checked.report)
      expect(projection.view).toEqual(f.view)
      const report=JSON.parse(checked.report)
      const raw=JSON.parse(report.modelOriginalReview)
      switch(scenario){
        case 'expanded-source': report.claims[0].canonicalUrl='https://example.invalid/foreign';break
        case 'expanded-offset': report.claims[0].segmentRefs[0].startOffset++;break
        case 'resolved-text': report.hostResolvedEvidence[0][0].text='forged';break
        case 'raw-alias': raw.claims[0].segmentAliases=['s9999'];break
        case 'raw-projection': raw.projectionHash='a'.repeat(64);break
        case 'expanded-projection': report.compactProjectionHash='a'.repeat(64);break
      }
      report.modelOriginalReview=JSON.stringify(raw)
      expect(()=>verifyCompactArticleReview(material.toString(),evidence.toString(),
        f.inputs.candidate,JSON.stringify(report))).toThrow(/PACK_ARTICLE_COMPACT/)
    }
  )
  it('rejects a genuine different source snapshot even when its ordinal aliases have the same values',()=>{
    const f=fixture()
    const another=JSON.parse(evidence.toString())
    another[0].retrievedAt='2026-12-31T03:47:00Z'
    const different={...originalInputs,evidence:{base64:Buffer.from(JSON.stringify(another)).toString('base64')}}
    const newView=tool('index',different).output
    expect(JSON.parse(newView.segments).map((s:{alias:string})=>s.alias)).toEqual(f.segments.map(s=>s.alias))
    expect(JSON.parse(newView.evidence).projectionHash).not.toBe(f.scope.projectionHash)
    expect(tool('validate',{...f.inputs,...different}).output.status).toBe('fail')
    expect(tool('validate',{...f.inputs,...different,compactEvidence:newView.evidence,compactSegments:newView.segments,
      projectionProof:newView.projectionProof}).output.status).toBe('fail')
  })

  it('does not impose a fixed article/claim count beyond authorized technical bounds',()=>{
    const title='合成测试标题，只作结构验收'
    const summary='合成测试摘要，不代表任何外部资料'
    const units=Array.from({length:35},(_,i)=>'合成来源第'+String(i+1)+'条独立陈述，只作结构验收。')
    const all=[title,summary,...units]
    const synthetic=Buffer.from(all.join('\n'))
    const metadata={sourceId:'synthetic',canonicalUrl:'https://example.invalid/fixture',retrievedAt:'2027-01-01T00:00:00Z',
      evidenceHash:packBytesHash(synthetic),materialSha256:packBytesHash(synthetic),permission:'own',jurisdiction:'Synthetic-QA',locator:'synthetic only'}
    const raw={material:{base64:synthetic.toString('base64')},evidence:{base64:Buffer.from(JSON.stringify([metadata])).toString('base64')}}
    const view=tool('index',raw).output
    const scope=JSON.parse(view.evidence)
    const aliases=JSON.parse(view.segments) as Array<{alias:string;text:string}>
    const candidate={title,summary,bodyMarkdown:units.join('\n'),locale:'zh-CN',sourceIds:['synthetic'],missingEvidence:[]}
    const facts={projectionHash:scope.projectionHash,facts:all.map((statement,i)=>({statement,segmentAliases:[aliases[i]!.alias]})),missingEvidence:[]}
    const review={schemaVersion:4,projectionHash:scope.projectionHash,verdict:'pass',jurisdiction:'Synthetic-QA',
      rubric:Object.fromEntries(['accuracy','scope','currentness','permission','readability','usefulness','duplicateScreening'].map(v=>[v,'pass'])),
      reasons:['Synthetic structural test only'],
      claims:all.map((claimText,i)=>({claimText,segmentAliases:[aliases[i]!.alias],status:'supported',reason:'Verbatim synthetic content'}))}
    const response=tool('validate',{...raw,compactEvidence:view.evidence,compactSegments:view.segments,projectionProof:view.projectionProof,
      facts:JSON.stringify(facts),draft:JSON.stringify(candidate),candidate:JSON.stringify(candidate),report:JSON.stringify(review)})
    expect(response.output.status).toBe('pass')
    expect(JSON.parse(response.output.report).claims).toHaveLength(37)
    expect(response.output.candidate).toBe(JSON.stringify(candidate))
  })
  it('runs new Pack via generic confirmed host, three synthetic loopback model turns and complete pending-review evidence; no publish',async()=>{
    const f=fixture()
    const dataDir=realpathSync.native(mkdtempSync(join(tmpdir(),'r43-compact-')))
    const prompts:Array<{model:string;prompt:string}>=[]
    const server=createServer(async(req,res)=>{
      const chunks:Buffer[]=[]
      for await(const c of req)chunks.push(c)
      const payload=JSON.parse(Buffer.concat(chunks).toString())
      const prompt=payload.messages[0].content as string
      prompts.push({model:payload.model,prompt})
      const out=prompt.startsWith('Extract')?{facts:JSON.stringify(f.facts)}
        :prompt.startsWith('Draft')?{draft:JSON.stringify(f.candidate)}
        :{candidate:JSON.stringify(f.candidate),report:JSON.stringify(f.report)}
      res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({id:'compact-fixture',object:'chat.completion',created:1,model:payload.model,choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:JSON.stringify(out)}}]}))
    })
    await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
    const url='http://127.0.0.1:'+(server.address() as AddressInfo).port+'/v1/chat/completions'
    const calls=vi.fn(()=> 'synthetic-compact-key')
    vi.stubEnv('ADE_SEED_DEMO','0');vi.stubEnv('ADE_DISABLE_PROTOCOL_REVERIFY','1');vi.stubEnv('ADE_RUNTIME_FORCE_LOGIN_SHELL','0')
    vi.spyOn(Date,'now').mockReturnValue(now)
    const unrestricted=vi.spyOn(AgentSessionService.prototype,'openForRun').mockRejectedValue(Error('unrestricted dispatch forbidden'))
    const sandbox:ProvenPackSandbox={
      resolve:id=>id===PACK_DOCKER_RUNTIME?'a'.repeat(64):undefined,
      open:()=>({run:async(inv: IsolatedInvocation)=>{
        expect(Buffer.from(inv.program)).toEqual(program)
        expect(inv.env).toEqual({})
        const result=spawnSync(python,[...PACK_FIXTURE_PYTHON_ARGS,program.toString(),...inv.argv],{
          input:inv.stdin,env:packFixturePythonEnv(),maxBuffer:inv.limits.outputBytes,timeout:inv.limits.wallMs,windowsHide:true})
        if(result.error||result.status===null)throw Error('checker failed')
        await yieldPackFixtureIO()
        return {status:'exited',exitCode:result.status,stdout:result.stdout,stderrBytes:result.stderr.length}
      },stop:async()=>true})
    }
    let policy:RestrictedPackProjectApproval|undefined
    const runtime=createUtilityRuntime({dataDir,dbPath:':memory:',restrictedPacks:{
      projectApproval:id=>policy?.installs[0]?.projectId===id?policy:undefined,sandboxFor:()=>sandbox}})
    const store=runtime.store
    try{
      const project=store.createProject({name:'R43 synthetic compact QA',category:'test'})
      const projectId=project.id
      const capture=store.createTask({projectId,title:'Historical fixture',taskType:'research',agentRole:'research'})
      const run=store.createAgentRun({projectId,taskId:capture.id,status:'succeeded'})
      const dir=join(dataDir,'runs',run.id);mkdirSync(dir,{recursive:true})
      const sources=[{bytes:material,name:'material',schema:'article.material@1'},{bytes:evidence,name:'evidence',schema:'article.evidence@1'}].map(input=>{
        const filePath=join(dir,input.name);writeFileSync(filePath,input.bytes)
        const asset=store.createAsset({projectId,taskId:capture.id,runId:run.id,kind:'text',filePath,sha256:packBytesHash(input.bytes),verificationStatus:'verified'})
        return {projectId,artifactId:asset.id,schema:input.schema,version:asset.versionNo,sha256:asset.sha256}
      })
      store.updateAgentRun(run.id,{artifactIds:sources.map(r=>r.artifactId)})
      store.db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(capture.id)
      const task=store.createTask({projectId,title:'Synthetic article',taskType:'content',agentRole:'creative'})
      const packDir=join(project.projectDir,'.oaw','packs','article-production@3.1.0');mkdirSync(packDir,{recursive:true})
      cpSync(distribution,packDir,{recursive:true})
      const pack=inspectProjectPack(project.projectDir,selection).snapshot.ref
      const host=runtime.workflowHostFor(projectId)
      expect(()=>host.previewPack(pack,selection,task.id)).toThrow()
      const roles=['creative','compliance'] as const
      policy={installs:[{projectId,pack,enabled:true,approvedBy:'synthetic-fixture',revision:1}],taskIds:[task.id],sourceArtifacts:sources,
        routes:roles.map(role=>({id:'compact-'+role,revision:1,approvedBy:'synthetic-fixture',enabled:true,projectId,role,
          provider:'openai-chat-text/v1',model:'fixture-'+role,url,allowPlainHttp:true,credential:calls,timeoutMs:5000})),
        authority:{executors:['article-index@3.1.0','article-facts-check@3.1.0','article-gate@3.1.0'],capabilities:['agent_session_execution','tool.run.isolated']}}
      for(const role of roles)store.setRuntimeBinding({projectId,agentRole:role,runtimeId:'local_builtin',modelOverride:'fixture-'+role})
      confirmCostAuthorization(store,{projectId,billingMode:'free',allowedRuntimeIds:['local_builtin'],extraSpendCapUsd:0})
      const {kit,plan}=host.previewPack(pack,selection,task.id)
      const items=[{itemId:'article',input:{sourceMaterial:JSON.stringify(sources[0]),sourceEvidence:JSON.stringify(sources[1])}}]
      const start=host.coordinator.startRun({kit,pack,projectId,taskId:task.id,items,requestId:'synthetic-compact-r43',confirmed:confirmPlan(planRun({plan,items,pack}))})
      await host.coordinator.waitUntilQuiescent(start.runId)
      const item=host.coordinator.status(start.runId).items[0]!
      expect(item,item.error).toMatchObject({state:'waiting_review',pendingReview:{stepId:'accept'}})
      expect(prompts.map(p=>p.model)).toEqual(['fixture-creative','fixture-creative','fixture-compliance'])
      expect(calls).toHaveBeenCalledTimes(3)
      for(const i of [0,2]){
        expect(prompts[i]!.prompt).toContain(JSON.stringify(f.view.segments))
        expect(prompts[i]!.prompt).not.toContain(f.proof.refs[0].segmentSha256)
        expect(prompts[i]!.prompt).not.toContain(f.proof.refs[0].segmentId)
      }
      expect(host.receiptStore.lookup(item.receiptRefs!['facts-check']!)).toMatchObject({status:'recorded'})
      expect(host.receiptStore.lookup(item.receiptRefs!.gate!)).toMatchObject({status:'recorded'})
      expect(unrestricted).not.toHaveBeenCalled()
      expect(store.listPublishRecords(projectId)).toHaveLength(0)
    }finally{
      disposeProjectWorkflowHost(store);store.close();vi.restoreAllMocks();vi.unstubAllEnvs()
      server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()))
      rmSync(dataDir,{recursive:true,force:true})
    }
  })
})
describe('Scoped immutable article 3.2.0',()=>{
  const editor={topic:'English school application route',questions:[
    {id:'q1',question:'Where to apply when already in England?'},
    {id:'q2',question:'Where to apply from abroad?'},
    {id:'q3',question:'Where to obtain paper application form?'}
  ],excludedTopics:['Admission eligibility','Appeals','Special school procedures']}
  const raw=JSON.stringify(editor)
  function scopedFixture(){
    const base=fixture()
    const view=tool('index',{...originalInputs,editorialScope:raw},false,true).output
    const scope=JSON.parse(view.evidence)
    const segments=JSON.parse(view.segments) as Array<{alias:string;text:string}>
    const council=segments.find(s=>s.text.includes('You apply through your local council even if'))!
    const abroad=segments.find(s=>s.text.includes('If you’re applying from another country'))!
    const paper=segments.find(s=>s.text.includes('copy of the application form on paper'))!
    expect(paper).toBeDefined()
    const body=['Apply through your local council, including cross-council applications.',
      'From another country, contact the council where you plan to live.',
      'For a paper form, contact your local council.']
    const candidate={...base.candidate,title:'Where to apply for English schools',summary:'Application routes for families in England and abroad.',bodyMarkdown:body.join('\n')}
    const facts={projectionHash:scope.projectionHash,scopeHash:scope.scopeHash,missingEvidence:[],
      facts:body.map((statement,i)=>({statement,segmentAliases:[[council,abroad,paper][i]!.alias],questionIds:['q'+(i+1)]}))}
    const report={...base.report,schemaVersion:5,projectionHash:scope.projectionHash,scopeHash:scope.scopeHash,
      claims:[candidate.title,candidate.summary,...body].map((claimText,i)=>({
        claimText,segmentAliases:[[council,council,council,abroad,paper][i]!.alias],
        questionIds:['q'+Math.max(1,i-1)],relevance:'in_scope',status:'supported',reason:'Synthetic independent scope testimony'
      }))}
    const inputs={...originalInputs,editorialScope:raw,compactEvidence:view.evidence,compactSegments:view.segments,
      projectionProof:view.projectionProof,candidate:JSON.stringify(candidate),draft:JSON.stringify(candidate),
      report:JSON.stringify(report),facts:JSON.stringify(facts)}
    return {view,scope,segments,inputs,report,facts,candidate}
  }
  it('preserves all 77 sources, binds exact scope, and requires every body question',()=>{
    const f=scopedFixture()
    expect(f.segments).toEqual(fixture().segments)
    expect(f.segments).toHaveLength(77)
    expect(f.scope.editorialScope).toEqual(editor)
    expect(tool('facts',f.inputs,false,true).status).toBe(0)
    const result=tool('validate',f.inputs,false,true).output
    expect(result.status).toBe('pass')
    expect(verifyCompactArticleReview(material.toString(),evidence.toString(),f.inputs.candidate,result.report,raw).view).toEqual(f.view)
    expect(()=>verifyCompactArticleReview(material.toString(),evidence.toString(),f.inputs.candidate,result.report,
      JSON.stringify({...editor,topic:'Changed scope'}))).toThrow()
  })
  it.each(['changedScope','forgedScopeHash','missingQuestion','unknownQuestion','unresolved','outOfScope','uncertain','absentBodyCoverage','reviewHash','rewritten'] as const)('rejects %s',scenario=>{
    const f=scopedFixture()
    switch(scenario){
      case 'changedScope': f.inputs.editorialScope=JSON.stringify({...editor,topic:'Other'});break
      case 'forgedScopeHash': f.facts.scopeHash='a'.repeat(64);break
      case 'missingQuestion': f.facts.facts.pop();break
      case 'unknownQuestion': f.facts.facts[0]!.questionIds=['q99'];break
      case 'unresolved': f.facts.missingEvidence.push('Unresolved question' as never);break
      case 'outOfScope': f.report.claims[2]!.relevance='out_of_scope';break
      case 'uncertain': f.report.claims[2]!.relevance='uncertain';break
      case 'absentBodyCoverage': f.report.claims[4]!.questionIds=['q1'];break
      case 'reviewHash': f.report.scopeHash='a'.repeat(64);break
      case 'rewritten': f.inputs.candidate=JSON.stringify({...f.candidate,bodyMarkdown:'Unreviewed text'});break
    }
    f.inputs.facts=JSON.stringify(f.facts);f.inputs.report=JSON.stringify(f.report)
    expect(tool('validate',f.inputs,false,true).output.status).toBe('fail')
  })
  it.each([{}, {...editor,topic:'???'}, {...editor,excludedTopics:['!!!']}, {...editor,questions:[{id:'q1',question:'...'}]}, {...editor,questions:[]},{...editor,excludedTopics:[]},{...editor,questions:[...editor.questions,editor.questions[0]]},
    {...editor,excludedTopics:[editor.questions[0]!.question]}])('refuses malformed or contradictory approved scope',bad=>{
    expect(tool('index',{...originalInputs,editorialScope:JSON.stringify(bad)},false,true).status).not.toBe(0)
  })
})
