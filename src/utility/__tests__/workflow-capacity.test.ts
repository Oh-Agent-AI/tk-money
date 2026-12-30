import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe,it,expect } from 'vitest'
import { AdeStore } from '../db/store'
import { registerWorkflowRun, updateWorkflowItemState } from '../db/workflow-runs'
import { workflowCapacity } from '../executor/workflow-capacity'
import { buildManagementContext,renderManagementContextAsText } from '../bot/management-context'
import { insertWorkflowTaskStart } from '../db/workflow-task-starts'
import { setAgentRunStopBlock,clearAgentRunStopBlock } from '../db/agent-runs'
import { updateManagerSettings } from '../db/manager-policy'

function addTask(store:AdeStore,projectId:string,title:string){return store.createTask({projectId,title,taskType:'content',agentRole:'creative',execution:{mode:'builtin',executorId:'workflow_kit',runtimeBindingId:null,skillIds:[],inputArtifactIds:[],expectedOutputs:[{key:'report',kind:'text',required:true,acceptanceCriteria:[]}],workflow:{method:{source:'kit',kitId:'research-report',version:'1.0.0'},bindings:{source:{from:'literal',value:'synthetic'}},selectionReason:'fixture'}}})}
function register(store:AdeStore,projectId:string,taskId:string,id:string){const result=registerWorkflowRun(store,{id,projectId,taskId,requestId:`${id}:req`,requestDigest:`digest-${id}`,kitId:'research-report',kitVersion:'1.0.0',planHash:id,revision:1,leaseOwner:'fixture',kit:{} as never,items:[{itemId:'item',input:{source:'synthetic'}}],modelConfig:null,budget:null,confirmed:{planHash:id} as never,goal:'fixture'});expect(result.ok).toBe(true)}

describe('durable workflow capacity guard (one DB, no network)',()=>{
  it('retains running/paused/claiming/unknown across actual SQLite reopen; known terminal frees',()=>{
    const dir=mkdtempSync(join(tmpdir(),'workflow-capacity-'));const db=join(dir,'ade.sqlite');let store=new AdeStore(db)
    try{
      const p=store.createProject({name:'P',category:'QA'}),q=store.createProject({name:'Q',category:'QA'})
      const a=addTask(store,p.id,'A'),b=addTask(store,p.id,'B'),c=addTask(store,q.id,'C')
      updateManagerSettings(store,p.id,{policy:{maxConcurrentTaskRuns:8}})
      register(store,p.id,a.id,'run-a');register(store,p.id,b.id,'run-b')
      expect(workflowCapacity(store,q.id)).toMatchObject({deviceOccupied:2,projectOccupied:0,available:false})
      updateWorkflowItemState(store,'run-a','item','waiting_review')
      expect(workflowCapacity(store,p.id)).toMatchObject({deviceOccupied:2,projectLimit:2,available:false})
      store.close();store=new AdeStore(db)
      expect(workflowCapacity(store,q.id)).toMatchObject({deviceOccupied:2,available:false})
      updateWorkflowItemState(store,'run-a','item','completed')
      expect(workflowCapacity(store,q.id)).toMatchObject({deviceOccupied:1,available:true})
      // Confirmed failed projection with separately persisted unresolved stop retains slot.
      const delegated=store.createAgentRun({taskId:a.id,projectId:p.id,agentRole:'creative',runtimeId:'cli_codex',triggeredBy:'user',status:'failed'})
      setAgentRunStopBlock(store,delegated.id,'STOP_UNVERIFIED: fixture cancellation unknown')
      expect(workflowCapacity(store,q.id)).toMatchObject({deviceOccupied:2,available:false})
      store.close();store=new AdeStore(db)
      expect(workflowCapacity(store,q.id)).toMatchObject({deviceOccupied:2,available:false})
      clearAgentRunStopBlock(store,delegated.id)
      expect(workflowCapacity(store,q.id)).toMatchObject({deviceOccupied:1,available:true})
      insertWorkflowTaskStart(store,{id:'claim-c',projectId:q.id,taskId:c.id,requestDigest:'claim-digest',attempt:1,kitId:'research-report',kitVersion:'1.0.0',planHash:'claim-plan',confirmed:{planHash:'claim-plan'} as never,goal:'claimed'})
      expect(workflowCapacity(store,p.id)).toMatchObject({deviceOccupied:2,available:false})
      store.close();store=new AdeStore(db)
      expect(workflowCapacity(store,p.id)).toMatchObject({deviceOccupied:2,available:false})
    }finally{store.close();rmSync(dir,{recursive:true,force:true})}
  })
})

it('Manager resource snapshot exposes only aggregate other-project capacity; corrupt registry fails closed, no writes or stale allowance',()=>{
  const store=new AdeStore(':memory:')
  try{
    const p=store.createProject({name:'visible P',category:'QA'}),q=store.createProject({name:'PRIVATE-OTHER-PROJECT',category:'QA'})
    const a=addTask(store,p.id,'Visible own'),b=addTask(store,q.id,'PRIVATE-OTHER-TASK'),c=addTask(store,q.id,'Other legacy')
    const first=buildManagementContext(store,p.id).resource.workflowStartCapacity!
    expect(first.availableStartSlots).toBe(2)
    register(store,p.id,a.id,'own-run');register(store,q.id,b.id,'PRIVATE-OTHER-RUN');register(store,q.id,c.id,'legacy-over-capacity')
    updateWorkflowItemState(store,'own-run','item','waiting_review')
    const before=store.db.prepare('select total_changes() n').get()
    const ctx=buildManagementContext(store,p.id),summary=ctx.resource.workflowStartCapacity!
    expect(summary).toMatchObject({scope:'single_utility_db_workflow_only',projectOccupied:1,storeOccupied:3,availableStartSlots:0,pausedRetainsSlot:true,unknownRetainsSlot:true,ordinaryNativeIncluded:false,projectReasons:{paused:1}})
    const serialized=JSON.stringify(ctx.resource),render=renderManagementContextAsText(ctx)
    expect(serialized).not.toContain(q.id);expect(serialized).not.toContain(b.id);expect(serialized).not.toContain('PRIVATE-OTHER');expect(render).not.toContain(q.id);expect(render).toContain('当前可新增 0 个');expect(render).toContain('容量不是授权')
    expect(store.db.prepare('select total_changes() n').get()).toEqual(before)
    // Corrupt persisted declaration must not look terminal/free. No JSON body is surfaced to Manager.
    store.db.prepare("UPDATE workflow_runs SET items_json='not-json' WHERE id='own-run'").run()
    updateWorkflowItemState(store,'own-run','item','completed');updateWorkflowItemState(store,'PRIVATE-OTHER-RUN','item','completed')
    const corrupt=buildManagementContext(store,p.id).resource.workflowStartCapacity!
    expect(corrupt).toMatchObject({projectOccupied:1,storeOccupied:2,availableStartSlots:0,projectReasons:{registry_inconsistent:1}})
    expect(first.availableStartSlots).toBe(2) // old immutable snapshot not authority; live host now denies
  }finally{store.close()}
})