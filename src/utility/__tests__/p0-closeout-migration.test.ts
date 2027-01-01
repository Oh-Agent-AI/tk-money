import {describe,it,expect} from 'vitest'
import {copyFileSync,existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {AdeStore} from '../db/store'
import {SCHEMA_VERSION} from '../db/schema'
import {getNightShiftView} from '../scheduler/night-shift'
import {getPublishTarget} from '../publish/publish-targets'
const migrations=[{version:67,name:'night_shift_v67'},{version:68,name:'feishu_channel_v68'},{version:69,name:'publish_after_approval_v69'},{version:70,name:'dual_dsh_engine_v70'},{version:71,name:'knowledge_sync_outbox_v71'},{version:72,name:'workflow_review_snapshot_v72'}]
function assertIntegrated(store:AdeStore){
 expect(store.db.prepare('SELECT version,name FROM schema_migrations WHERE version>=67 ORDER BY version').all()).toEqual(migrations)
 for(const name of ['night_shift_plans','night_shift_cycles','night_shift_admissions','feishu_channel_receipts','feishu_manager_results','feishu_approval_challenges','publish_targets','external_effect_operations']){
   expect(store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name)).toEqual({name})
 }
 expect(store.db.prepare('PRAGMA table_info(publish_targets)').all().some(c=>c.name==='dispatch_after_approval')).toBe(true)
 expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
}
function seed(path:string){
 const store=new AdeStore(path)
 const project=store.createProject({name:'P0 migration synthetic legacy',category:'QA'})
 const account=store.createAccountTrack({projectId:project.id,name:'Synthetic no key',platform:'discourse',accountKind:'discourse_site',stage:'warmup'})
 const task=store.createTask({projectId:project.id,title:'Legacy task',taskType:'research',agentRole:'research'})
 const at='2026-12-30T00:00:00.000Z'
 store.db.prepare("INSERT INTO publish_targets(id,project_id,account_track_id,connector_id,connector_version,site_id,site_url,category_id,api_username,credential_ref,created_at,updated_at) VALUES('legacy-target',?,?, 'discourse','1','qa','http://127.0.0.1:65534','77','qa','fixture-no-secret',?,?)").run(project.id,account.id,at,at)
 store.close()
 return {projectId:project.id,accountId:account.id,taskId:task.id}
}
function dropNight(db:DatabaseSync){db.exec('DROP TABLE night_shift_admissions; DROP TABLE night_shift_cycles; DROP TABLE night_shift_plans;')}
function dropFeishu(db:DatabaseSync){db.exec('DROP TABLE feishu_approval_challenges; DROP TABLE feishu_manager_results; DROP TABLE feishu_channel_receipts;')}
function dropPublish(db:DatabaseSync){db.exec('ALTER TABLE publish_targets DROP COLUMN dispatch_after_approval;')}
describe('P0 integrated migration journal and historical data',()=>{
 it('fresh v69 has all three modules with default-disabled runtime/publish switches',()=>{
  const store=new AdeStore(':memory:')
  try{
   expect(SCHEMA_VERSION).toBe(72);assertIntegrated(store)
   const p=store.createProject({name:'fresh',category:'QA'});expect(getNightShiftView(store,p.id).plan.enabled).toBe(false)
  }finally{store.close()}
 })
 it('actual pinned v66 fixture when provided, otherwise precisely remove the three additive migrations; preserve old target, project and task across upgrade/restart',()=>{
  const dir=mkdtempSync(join(tmpdir(),'p0-v66-integrated-')),path=join(dir,'legacy.sqlite')
  try{
   const actual=process.env.P0_V66_NATIVE_FIXTURE
   let ids:{projectId:string;accountId:string;taskId:string}
   if(actual){
    copyFileSync(join(actual,'legacy-v66.sqlite'),path)
    const record=JSON.parse(readFileSync(join(actual,'legacy-v66-ids.json'),'utf8'))
    expect(record.base).toBe('12c1d25');expect(record.version).toBe(66);ids=record
   }else{
    ids=seed(path);const raw=new DatabaseSync(path)
    dropNight(raw);dropFeishu(raw);dropPublish(raw);raw.exec('DELETE FROM schema_migrations WHERE version>=67')
    raw.close()
   }
   const before=new DatabaseSync(path,{readOnly:true})
   expect(before.prepare('SELECT MAX(version) v FROM schema_migrations').get()).toEqual({v:66});before.close()
   for(let pass=0;pass<2;pass++){
    const store=new AdeStore(path)
    try{
     assertIntegrated(store)
     expect(store.getProject(ids.projectId)).toBeTruthy()
     expect(store.getTask(ids.taskId)).toBeTruthy()
     expect(getPublishTarget(store,ids.accountId)).toMatchObject({id:'legacy-target',categoryId:'77',siteUrl:'http://127.0.0.1:65534',dispatchAfterApproval:false})
     expect(getNightShiftView(store,ids.projectId).plan.enabled).toBe(false)
    }finally{store.close()}
   }
   for(const name of ['night-shift-v67','feishu-channel-v68','publish-after-approval-v69']){
    const backup=path+'.before-'+name+'.sqlite';expect(existsSync(backup)).toBe(true)
    const raw=new DatabaseSync(backup,{readOnly:true});expect(raw.prepare('SELECT MAX(version) v FROM schema_migrations').get()).toEqual({v:66});raw.close()
   }
  }finally{rmSync(dir,{recursive:true,force:true,maxRetries:20,retryDelay:50})}
 })
 it.each(['feishu_channel_v67','publish_after_approval_v67'] as const)('known unreleased local lineage %s backed up, remapped and preserves local records',name=>{
  const dir=mkdtempSync(join(tmpdir(),'p0-v67-branch-')),path=join(dir,'local.sqlite')
  try{
   const ids=seed(path),raw=new DatabaseSync(path)
   dropNight(raw)
   if(name==='feishu_channel_v67'){
    dropPublish(raw)
    raw.exec("INSERT INTO feishu_channel_receipts(account_id,app_id,tenant_key,event_id,event_kind,request_id,state) VALUES('qa','qa','qa','qa','message','qa-request','rejected')")
   }else{
    dropFeishu(raw);raw.exec("UPDATE publish_targets SET dispatch_after_approval=1 WHERE id='legacy-target'")
   }
   raw.prepare('DELETE FROM schema_migrations WHERE version>=67').run()
   raw.prepare('INSERT INTO schema_migrations VALUES(67,?,?)').run(name,'2026-12-30T00:00:00.000Z');raw.close()
   const store=new AdeStore(path)
   try{
    assertIntegrated(store);expect(getNightShiftView(store,ids.projectId).plan.enabled).toBe(false)
    if(name==='feishu_channel_v67')expect(store.db.prepare("SELECT state FROM feishu_channel_receipts WHERE request_id='qa-request'").get()).toEqual({state:'rejected'})
    else expect(getPublishTarget(store,ids.accountId)?.dispatchAfterApproval).toBe(true)
   }finally{store.close()}
   const saved=new DatabaseSync(path+'.before-p0-local-v67-lineage.sqlite',{readOnly:true})
   expect(saved.prepare('SELECT name FROM schema_migrations WHERE version=67').get()).toEqual({name});saved.close()
  }finally{rmSync(dir,{recursive:true,force:true,maxRetries:20,retryDelay:50})}
 })
 it('unknown local version 67 fails closed without rewriting journal',()=>{
  const dir=mkdtempSync(join(tmpdir(),'p0-v67-unknown-')),path=join(dir,'local.sqlite')
  try{
   seed(path);const raw=new DatabaseSync(path);raw.exec("DELETE FROM schema_migrations WHERE version>=67; INSERT INTO schema_migrations VALUES(67,'unknown-local-migration','2026-12-30')");raw.close()
   expect(()=>new AdeStore(path)).toThrow(/未知的本地 v67/)
   const still=new DatabaseSync(path,{readOnly:true});expect(still.prepare('SELECT name FROM schema_migrations WHERE version=67').get()).toEqual({name:'unknown-local-migration'});still.close()
  }finally{rmSync(dir,{recursive:true,force:true,maxRetries:20,retryDelay:50})}
 })
})
