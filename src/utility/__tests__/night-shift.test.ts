import {describe,it,expect,vi} from 'vitest'
import {AdeStore} from '../db/store'
import {DEFAULT_NIGHT_SHIFT,type NightShiftPlan} from '../../shared/night-shift'
import {getNightShiftView,nightShiftOwnsAutomaticDispatch,nightShiftWindow,saveNightShiftPlan,tickNightShift} from '../scheduler/night-shift'
import {createAuthorizedTaskExecutionAuthorization,taskProposalDigest} from '../db/task-execution-authorizations'
import {updateManagerSettings} from '../db/manager-policy'
import {insertWorkflowTaskStart} from '../db/workflow-task-starts'
import {registerWorkflowRun, updateWorkflowItemState} from '../db/workflow-runs'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {WorkflowStartOutcome} from '../executor/workflow-start'

const now=Date.parse('2026-12-30T14:30:00Z')
const rejected:WorkflowStartOutcome={kind:'rejected',code:'WORKFLOW_NOT_READY',reason:'fixture',resolution:'human'}
function fixture(store:AdeStore){
  const p=store.createProject({name:'Night synthetic QA',category:'QA'})
  const o=store.createObjective({projectId:p.id,title:'Synthetic QA goal',cycleStart:'2026-12-01',cycleEnd:'2027-01-01',source:'ceo'})
  updateManagerSettings(store,p.id,{enabled:true,policy:{maxConcurrentTaskRuns:2}})
  function add(title:string,isDemo=false){
    const t=store.createTask({projectId:p.id,title,objectiveId:o.id,taskType:'content',agentRole:'creative',isDemo,execution:{mode:'builtin',executorId:'workflow_kit',runtimeBindingId:null,skillIds:[],inputArtifactIds:[],expectedOutputs:[{key:'report',kind:'text',required:true,acceptanceCriteria:[]}],workflow:{method:{source:'kit',kitId:'research-report',version:'1.0.0'},bindings:{source:{from:'literal',value:'synthetic'}},selectionReason:'fixture'}}})
    const auth=createAuthorizedTaskExecutionAuthorization(store,{projectId:p.id,taskId:t.id,proposalHash:taskProposalDigest(t),expectedVersion:1,grantedBy:'ceo'})
    return {t,auth}
  }
  const a=add('A'),b=add('B'),c=add('C'),demo=add('demo',true)
  const plan={...DEFAULT_NIGHT_SHIFT,enabled:true,mode:'scheduled' as const,objectiveId:o.id,taskIds:[a.t.id,b.t.id,c.t.id],maxTasks:2,targetAcceptedTasks:2}
  return {p,o,a,b,c,demo,plan,save:(patch:Partial<NightShiftPlan>={})=>saveNightShiftPlan(store,{projectId:p.id,expectedRevision:0,plan:{...plan,...patch}},now)}
}
function registered(store:AdeStore,projectId:string,taskId:string):WorkflowStartOutcome{
  const id='fixture-'+taskId,requestId=id+':request'
  insertWorkflowTaskStart(store,{id:requestId,projectId,taskId,requestDigest:id,attempt:1,kitId:'research-report',kitVersion:'1.0.0',planHash:id,confirmed:{planHash:id} as never,goal:'fixture'})
  const result=registerWorkflowRun(store,{id,projectId,taskId,requestId,requestDigest:id,kitId:'research-report',kitVersion:'1.0.0',planHash:id,revision:1,leaseOwner:'fixture',kit:{} as never,items:[{itemId:'item',input:{source:'synthetic'}}],modelConfig:null,budget:null,confirmed:{planHash:id} as never,goal:'fixture'})
  expect(result.ok).toBe(true)
  store.db.prepare("UPDATE workflow_task_starts SET state='registered',run_id=? WHERE id=?").run(id,requestId)
  store.db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(taskId)
  return {kind:'workflow_accepted',taskId,runId:id,revision:1,deduplicated:false}
}
const host=(start=vi.fn((_taskId:string)=>rejected))=>({start,health:()=>null})

describe('Night Shift durable project-level admission (no model, no network)',()=>{
  it('IANA cross-midnight and DST uses existing scheduler exact occurrence semantics',()=>{
    const w=nightShiftWindow(DEFAULT_NIGHT_SHIFT,Date.parse('2026-12-30T20:00:00Z'))
    expect(w).toEqual({cycleId:'2026-12-30',startAt:'2026-12-30T14:30:00.000Z',endAt:'2026-12-30T22:30:00.000Z',reportAt:'2026-12-30T23:00:00.000Z'})
    expect(nightShiftWindow({...DEFAULT_NIGHT_SHIFT,timezone:'America/New_York',startLocal:'22:30',endLocal:'02:30',reportLocal:'03:30'},Date.parse('2026-03-08T05:00:00Z')).endAt).toBe('2026-03-08T07:00:00.000Z')
    expect(nightShiftWindow({...DEFAULT_NIGHT_SHIFT,timezone:'America/New_York',startLocal:'22:30',endLocal:'01:30',reportLocal:'03:30'},Date.parse('2026-11-01T05:00:00Z')).endAt).toBe('2026-11-01T05:30:00.000Z')
  })
  it('default and outside window do not dispatch; stale revision and cross-project/demo rejected',()=>{
    const store=new AdeStore(':memory:')
    try{
      const f=fixture(store),q=fixture(store),h=host()
      expect(getNightShiftView(store,f.p.id,now).plan.enabled).toBe(false)
      tickNightShift(store,f.p.id,h,now);expect(h.start).not.toHaveBeenCalled()
      saveNightShiftPlan(store,{projectId:q.p.id,expectedRevision:0,plan:{...DEFAULT_NIGHT_SHIFT,mode:'scheduled',enabled:false}},now)
      expect(nightShiftOwnsAutomaticDispatch(store,q.p.id)).toBe(false)
      expect(()=>f.save({taskIds:[q.a.t.id]})).toThrow()
      expect(()=>f.save({taskIds:[f.demo.t.id]})).toThrow()
      expect(()=>f.save({timezone:'xyz'})).toThrow()
      f.save()
      expect(()=>f.save()).toThrow(/改变/)
      tickNightShift(store,f.p.id,h,now-60000);expect(h.start).not.toHaveBeenCalled()
      expect(JSON.stringify(getNightShiftView(store,f.p.id,now))).not.toContain(q.a.t.id)
    }finally{store.close()}
  })
  it('durable ledger survives restart; attempts stop at cap and report is immutable with no invented accepted/published/cost',()=>{
    const dir=mkdtempSync(join(tmpdir(),'night-shift-')),db=join(dir,'qa.sqlite');let store=new AdeStore(db)
    try{
      const f=fixture(store),h=host()
      f.save();tickNightShift(store,f.p.id,h,now)
      expect(h.start).toHaveBeenCalledTimes(1)
      store.close();store=new AdeStore(db)
      tickNightShift(store,f.p.id,h,now+60000);tickNightShift(store,f.p.id,h,now+120000)
      expect(h.start).toHaveBeenCalledTimes(2)
      expect(new Set(h.start.mock.calls.map(call=>call[0])).size).toBe(2)
      const report=tickNightShift(store,f.p.id,h,now+510*60000).report!
      expect(report).toMatchObject({reserved:2,accepted:0,pending:0,failed:2,unknown:0,published:0,measuredCostUsd:null,phase:'closed'})
      expect(report.generatedAt).not.toBeNull()
      store.close();store=new AdeStore(db)
      expect(tickNightShift(store,f.p.id,h,now+520*60000).report).toEqual(report)
      expect(h.start).toHaveBeenCalledTimes(2)
    }finally{store.close();rmSync(dir,{recursive:true,force:true})}
  })
  it('real workflow ledger occupies concurrency and pending deficit, fake done without native receipt not accepted',()=>{
    const store=new AdeStore(':memory:')
    try{
      const f=fixture(store),start=vi.fn((taskId:string)=>registered(store,f.p.id,taskId)),h={start,health:()=>null};f.save({maxTasks:3,targetAcceptedTasks:1})
      tickNightShift(store,f.p.id,h,now);tickNightShift(store,f.p.id,h,now+60000)
      expect(start).toHaveBeenCalledTimes(1)
      const taskId=start.mock.calls[0]![0]
      updateWorkflowItemState(store,'fixture-'+taskId,'item','completed')
      store.db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(taskId)
      const next=tickNightShift(store,f.p.id,h,now+120000)
      expect(next.report).toMatchObject({accepted:0,pending:1,published:0})
      expect(start).toHaveBeenCalledTimes(1)
    }finally{store.close()}
  })
  it('ambiguous dispatch becomes unknown; no another attempt or bypass next wake',()=>{
    const store=new AdeStore(':memory:')
    try{
      const f=fixture(store),h={start:vi.fn(()=>{throw Error('lost response')}),health:()=>null};f.save()
      const r=tickNightShift(store,f.p.id,h,now)
      expect(r.report).toMatchObject({reserved:1,unknown:1,accepted:0})
      expect(tickNightShift(store,f.p.id,h,now+60000).report?.phase).toBe('closed')
      expect(h.start).toHaveBeenCalledTimes(1)
    }finally{store.close()}
  })
  it('stop works even when pinned task auth later changed, and no re-enable same night',()=>{
    const store=new AdeStore(':memory:')
    try{
      const f=fixture(store),h=host();f.save();tickNightShift(store,f.p.id,h,now)
      const plan=getNightShiftView(store,f.p.id,now).plan
      store.db.prepare("UPDATE task_execution_authorizations SET status='revoked' WHERE id=?").run(f.a.auth.id)
      saveNightShiftPlan(store,{projectId:f.p.id,expectedRevision:plan.revision,plan:{...plan,enabled:false}},now+1000)
      expect(nightShiftOwnsAutomaticDispatch(store,f.p.id)).toBe(true)
      expect(tickNightShift(store,f.p.id,h,now+2000).report?.phase).toBe('stopped')
      expect(h.start).toHaveBeenCalledTimes(1)
      expect(()=>saveNightShiftPlan(store,{projectId:f.p.id,expectedRevision:plan.revision+1,plan},now+3000)).toThrow()
    }finally{store.close()}
  })
  it('expired hard admission cutoff and failed health do not start tasks',()=>{
    const store=new AdeStore(':memory:')
    try{
      const f=fixture(store),g=fixture(store),h=host();f.save({maxAdmissionMinutes:1});g.save()
      expect(tickNightShift(store,f.p.id,h,now+60000).report?.phase).toBe('closed')
      expect(tickNightShift(store,g.p.id,{...h,health:()=> 'offline'},now).report?.phase).toBe('closed')
      expect(h.start).not.toHaveBeenCalled()
    }finally{store.close()}
  })
})

it('last canonical claim fence refuses deadline crossed after reservation',()=>{
  const store=new AdeStore(':memory:')
  try{
    const f=fixture(store);f.save({maxAdmissionMinutes:1})
    let time=now
    const h={clock:()=>time,health:()=>null,start:vi.fn((_id:string,guard?:()=>void)=>{
      time=now+60000
      expect(()=>guard?.()).toThrow(/截止/)
      return rejected
    })}
    const result=tickNightShift(store,f.p.id,h,now)
    expect(result.report).toMatchObject({reserved:1,failed:1,accepted:0})
    expect(tickNightShift(store,f.p.id,h,now+60000).report?.phase).toBe('closed')
    expect(h.start).toHaveBeenCalledTimes(1)
  }finally{store.close()}
})