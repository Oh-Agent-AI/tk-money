import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe,it,expect } from 'vitest'
import { AdeStore } from '../db/store'
import { registerWorkflowRun, updateWorkflowItemState } from '../db/workflow-runs'
import { workflowCapacity } from '../executor/workflow-capacity'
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
