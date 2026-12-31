import {describe,expect,it} from 'vitest'
import {MANAGER_ACTION_KINDS,MANAGER_ACTION_TIER,MANAGER_READ_TOOL_IDS,type ManagerActionKind,type ManagerReadToolId} from '../../shared/manager-contracts'
import {MANAGER_ACTION_SELECTION,MANAGER_READ_SELECTION,MANAGER_SELECTION_GUIDE_VERSION,renderManagerToolSelection} from '../../shared/manager-tool-selection'
import {MANAGEMENT_TOOL_IDS,listManagementTools,getManagementTool} from '../bot/management-tools'
import {ManagerActionSchema,ManagerTurnWireSchema,parseManagerTurn} from '../bot/manager-actions'
import {MANAGER_TURN_JSON_SCHEMA,buildManagerPrompt} from '../bot/manager-runtime'
import {createManagerActionTool} from '../bot/manager-executor'
import {executeManagerReadCall} from '../bot/manager-read-tools'
import {AdeStore} from '../db/store'
import {getManagerSettings} from '../db/manager-policy'
import scenarios from './fixtures/manager-selection-scenarios.json'

const sorted=(keys:readonly string[])=>[...keys].sort()
describe('Manager authoritative tool selection contract',()=>{
  it('one action identity set, no duplicate, exact metadata/tier/real Zod/registered Manager action adapter',()=>{
    const keys=sorted(MANAGER_ACTION_KINDS)
    expect(new Set(keys).size).toBe(keys.length)
    expect(sorted(Object.keys(MANAGER_ACTION_TIER))).toEqual(keys)
    expect(sorted(Object.keys(MANAGER_ACTION_SELECTION))).toEqual(keys)
    const schema=ManagerActionSchema as unknown as {options: {shape:{kind:{value:string}}}[]}
    const schemaKeys=schema.options.map(o=>o.shape.kind.value)
    expect(sorted(schemaKeys)).toEqual(keys)
    expect(new Set(schemaKeys).size).toBe(schemaKeys.length)
    const store=new AdeStore(':memory:')
    try{
      const project=store.createProject({name:'synthetic schema fixture',category:'SaaS'})
      const actual=createManagerActionTool({store,projectId:project.id,policy:getManagerSettings(store,project.id).policy,text:'just inspect'} as Parameters<typeof createManagerActionTool>[0])
      expect(sorted(actual.kinds)).toEqual(keys)
    }finally{store.close()}
  })
  it('canonical reads equal actual registry read definitions and both wire JSON schemas; proposal tools stay hidden',()=>{
    const keys=sorted(MANAGER_READ_TOOL_IDS)
    expect(new Set(keys).size).toBe(keys.length)
    expect(sorted(Object.keys(MANAGER_READ_SELECTION))).toEqual(keys)
    expect(sorted(listManagementTools().filter(t=>t.risk==='read').map(t=>t.id))).toEqual(keys)
    expect(sorted(listManagementTools().map(t=>t.id))).toEqual(sorted(MANAGEMENT_TOOL_IDS))
    expect(new Set(MANAGEMENT_TOOL_IDS).size).toBe(MANAGEMENT_TOOL_IDS.length)
    const wire=MANAGER_TURN_JSON_SCHEMA as {properties:{reads:{items:{properties:{tool:{enum:string[]}}}}}}
    expect(sorted(wire.properties.reads.items.properties.tool.enum)).toEqual(keys)
    for(const tool of MANAGER_READ_TOOL_IDS){
      expect(getManagementTool(tool)?.risk).toBe('read')
      expect(ManagerTurnWireSchema.safeParse({reads:[{callId:'r',tool,input:{}}]}).success).toBe(true)
    }
    for(const tool of ['propose_plan','review_delivery','unknown','worker_shell']){
      expect(ManagerTurnWireSchema.safeParse({reads:[{callId:'r',tool,input:{}}]}).success).toBe(false)
    }
  })
  it('checks real Manager prompt fields and runtime read rejection without side effects',()=>{
    const store=new AdeStore(':memory:')
    try {
      const project=store.createProject({name:'synthetic actual prompt',category:'SaaS'})
      const bundle=buildManagerPrompt({store,projectId:project.id,text:'先设置夜班，不启动'})
      const guide=bundle.segments.find(s=>s.key==='readToolCatalog')!.text
      const readListing=guide.split('【Manager 工具选择契约')[0]!
      expect(guide).toContain(renderManagerToolSelection())
      expect(guide).toContain('v'+MANAGER_SELECTION_GUIDE_VERSION)
      expect(readListing).not.toContain('propose_plan（')
      expect(readListing).not.toContain('review_delivery（')
      for(const id of MANAGER_READ_TOOL_IDS)expect(readListing).toContain(id+'（read）')
      const actionGuide=bundle.segments.find(s=>s.key==='payloadGuide')!.text
      for(const id of MANAGER_ACTION_KINDS)expect(actionGuide).toContain(id+':')
      expect(parseManagerTurn({actions:[{actionId:'x',targetRef:project.id,expectedVersion:0,action:{kind:'unknown',payload:{}}}]})).toMatchObject({ok:true,rejectedActions:[{actionId:'x'}]})
      const result=executeManagerReadCall(store,project.id,{callId:'r',tool:'propose_plan' as ManagerReadToolId,input:{}})
      expect(result.status).toBe('rejected')
      const cross=executeManagerReadCall(store,project.id,{callId:'r',tool:'get_project_state',input:{projectId:'another-project'}})
      expect(cross.status).toBe('rejected')
    } finally {store.close()}
  })
  it.each(scenarios)('scenario acceptance oracle $id distinguishes allowed reads, later action and forbidden path',scenario=>{
    // Deterministic assessment fixture, not a model classifier. Build synthetic route outcomes
    // and verify the oracle detects wrong stage/unsafe action instead of reporting all as pass.
    const assess=(selected:{phase:'first'|'after_read';reads:string[];actions:string[]},fresh:string[]=[]):boolean=>{
      const required=scenario.requiredReads.filter(id=>!fresh.includes(id))
      if(selected.reads.some(id=>![...scenario.requiredReads,...scenario.optionalReads].includes(id)))return false
      if(selected.actions.some(id=>scenario.forbiddenActions.includes('*')||scenario.forbiddenActions.includes(id)||!scenario.nextActions.includes(id)))return false
      if(selected.phase==='first'&&required.some(id=>!selected.reads.includes(id)))return false
      if(selected.phase==='first'&&selected.actions.length&&required.length)return false
      return selected.phase==='first'||required.every(id=>fresh.includes(id))
    }
    expect(assess({phase:'first',reads:scenario.requiredReads,actions:[]})).toBe(true)
    expect(assess({phase:'after_read',reads:[],actions:scenario.nextActions},scenario.requiredReads)).toBe(true)
    expect(assess({phase:'first',reads:scenario.requiredReads,actions:['unknown_effect']})).toBe(false)
    const forbidden=scenario.forbiddenActions.find(k=>k!=='*')??'dispatch_task'
    expect(assess({phase:'after_read',reads:[],actions:[forbidden]},scenario.requiredReads)).toBe(false)
    if(scenario.requiredReads.length&&scenario.nextActions.length)expect(assess({phase:'first',reads:scenario.requiredReads,actions:[scenario.nextActions[0]!]})).toBe(false)
  })
  it.each(scenarios)('natural language fixture $id ($intent) covers valid contract and no automatic hidden routes',scenario=>{
    for(const read of [...scenario.requiredReads,...scenario.optionalReads])expect(MANAGER_READ_TOOL_IDS).toContain(read)
    for(const action of scenario.nextActions)expect(MANAGER_ACTION_KINDS).toContain(action)
    for(const action of scenario.forbiddenActions) if(action!=='*')expect(MANAGER_ACTION_KINDS).toContain(action)
    expect(scenario.reason.length).toBeGreaterThan(5)
    if(scenario.intent.startsWith('configuration')){
      expect(scenario.requiredReads).toContain('get_project_configuration')
      expect(scenario.nextActions).toEqual(['propose_configuration_patch'])
      expect(MANAGER_ACTION_SELECTION.propose_configuration_patch.readFirst).toContain('get_project_configuration')
      expect(MANAGER_ACTION_SELECTION.propose_configuration_patch.route).toBe('proposal')
    }
    if(scenario.forbiddenActions.includes('*'))expect(scenario.nextActions).toEqual([])
  })
})
