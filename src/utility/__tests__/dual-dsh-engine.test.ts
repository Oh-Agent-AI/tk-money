import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi, afterEach } from 'vitest'
import { configureRuntimeCliResolver, resetRuntimeCliResolverForTests, resolveRuntimeCliDetailed } from '../runtime/cli-detector'
import { BUNDLED_DSH_PACKAGE, BUNDLED_DSH_VERSION, BUNDLED_DSH_NODE_VERSION, dshPlatformKey } from '../runtime/dsh-runtime'
import { resolveAcpSidecarLaunch } from '../agent-interaction/acp-launch'
import { externalDshCredentials } from '../runtime/dsh-engine-routing'
import { AdeStore } from '../db/store'
import { assertDshNativeSource } from '../db/agent-sessions'
import { ensureDefaultTeam } from '../db/team-collaboration'
import { RUNTIME_PROVIDER_IDS } from '../../shared/runtime-descriptors'
import { getRuntimeCliOverrides, setRuntimeCliOverride, RUNTIME_CLI_OVERRIDES_KEY } from '../db/runtime-setup'

const dirs:string[]=[]
const temp=()=>{const p=mkdtempSync(join(tmpdir(),'dual-dsh-'));dirs.push(p);return p}
afterEach(()=>{vi.unstubAllEnvs();resetRuntimeCliResolverForTests();for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true,maxRetries:10,retryDelay:100})})
describe('dual DSH engine identities',()=>{
 it('resolves explicit sources independently; global legacy preference cannot switch engines', async()=>{
  const root=temp(),external=temp(),entry=join(external,'dsh.js')
  writeFileSync(entry,'#!/usr/bin/env node\n');chmodSync(entry,0o755)
  writeFileSync(join(root,'entry.js'),'')
  writeFileSync(join(root,'manifest.json'),JSON.stringify({schemaVersion:1,package:BUNDLED_DSH_PACKAGE,version:BUNDLED_DSH_VERSION,node:BUNDLED_DSH_NODE_VERSION,platform:dshPlatformKey(),entry:'entry.js',nodeExecutable:'shared',nodeSource:'shared'}))
  vi.stubEnv('ADE_DSH_RUNTIME_DIR',root);vi.stubEnv('ADE_DSH_NODE_EXECUTABLE',process.execPath)
  vi.stubEnv('ADE_DATA_DIR',temp());vi.stubEnv('DSH_HOME',external);vi.stubEnv('TK_MONEY_DSH_SOURCE','external')
  configureRuntimeCliResolver({overrides:{cli_dsh_external:entry}})
  const bi=resolveRuntimeCliDetailed('cli_dsh'),ex=resolveRuntimeCliDetailed('cli_dsh_external')
  expect(bi.command?.dshSource).toBe('bundled');expect(ex.command?.dshSource).toBe('external')
  const b=await resolveAcpSidecarLaunch('cli_dsh',undefined,bi.command!)
  const x=await resolveAcpSidecarLaunch('cli_dsh_external',undefined,ex.command!)
  expect(b?.env?.DSH_HOME).not.toBe(external);expect(x?.env?.DSH_HOME).toBe(external)
  vi.stubEnv('ADE_DSH_RUNTIME_DIR',join(root,'missing'))
  expect(resolveRuntimeCliDetailed('cli_dsh').command).toBeNull()
  expect(resolveRuntimeCliDetailed('cli_dsh_external').command).not.toBeNull()
  vi.stubEnv('ADE_DSH_RUNTIME_DIR',root)
  configureRuntimeCliResolver({overrides:{cli_dsh_external:join(external,'missing.js')}})
  expect(resolveRuntimeCliDetailed('cli_dsh_external').command).toBeNull()
  expect(resolveRuntimeCliDetailed('cli_dsh').command).not.toBeNull()
 })
 it('external credentials are sourced only from inherited user environment',()=>{
  expect(externalDshCredentials({DEEPSEEK_API_KEY:'external-only', DEEPSEEK_BASE_URL:'http://127.0.0.1:8080/'})).toEqual({DEEPSEEK_API_KEY:'external-only',DEEPSEEK_BASE_URL:'http://127.0.0.1:8080'})
  expect(externalDshCredentials({})).toEqual({})
  expect(()=>externalDshCredentials({DEEPSEEK_BASE_URL:'http://u:p@localhost'})).toThrow()
 })
 it('moves obsolete binary override to external without modifying others',()=>{
  const store=new AdeStore(':memory:')
  try{
   store.db.prepare('INSERT INTO app_settings(key,value,updated_at) VALUES (?,?,?)').run(RUNTIME_CLI_OVERRIDES_KEY,JSON.stringify({schemaVersion:1,values:{cli_dsh:'user-dsh',cli_codex:'codex'},updatedAt:'2026-12-31'}),'2026-12-31')
   expect(getRuntimeCliOverrides(store)).toEqual({cli_dsh_external:'user-dsh',cli_codex:'codex'})
   expect(()=>setRuntimeCliOverride(store,'cli_dsh','another')).toThrow()
   expect(setRuntimeCliOverride(store,'cli_dsh_external',null)).toEqual({cli_codex:'codex'})
  }finally{store.close()}
 })
 it('v69->v70 preserves member preferences and admits separate external runtime, idempotently',()=>{
  const dir=temp(),dbPath=join(dir,'store.sqlite'),store=new AdeStore(dbPath)
  const project=store.createProject({name:'dual migration',category:'community'})
  ensureDefaultTeam(store,project.id)
  const member=store.db.prepare('SELECT id FROM team_members WHERE project_id=? LIMIT 1').get(project.id) as {id:string}
  store.db.prepare('INSERT OR REPLACE INTO team_member_runtime_prefs (member_id,project_id,runtime_id,model_override,effort,endpoint_id,revision,updated_at) VALUES (?,?,?,?,?,?,?,?)').run(member.id,project.id,'cli_dsh','legacy-model','high',null,3,'2026-12-31')
  const historical=store.createAgentSession({projectId:project.id,agentRole:'coordinator',runtimeId:'cli_dsh',nativeSessionId:'old-ambiguous-id'})
  store.close()
  const old=new DatabaseSync(dbPath)
  old.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE old_prefs (member_id TEXT PRIMARY KEY REFERENCES team_members(id) ON DELETE CASCADE, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      runtime_id TEXT CHECK(runtime_id IS NULL OR runtime_id IN (${RUNTIME_PROVIDER_IDS.filter(id=>id!=='cli_dsh_external').map(id=>"'"+id+"'").join(',')})),
      model_override TEXT,effort TEXT,endpoint_id TEXT,revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0),updated_at TEXT NOT NULL);
    INSERT INTO old_prefs SELECT * FROM team_member_runtime_prefs;
    DROP TABLE team_member_runtime_prefs;
    ALTER TABLE old_prefs RENAME TO team_member_runtime_prefs;
    CREATE INDEX idx_team_member_runtime_prefs_project ON team_member_runtime_prefs(project_id,runtime_id);
    UPDATE agent_sessions SET dsh_native_source=NULL;
    DROP TABLE knowledge_sync_outbox_v1;
    DELETE FROM schema_migrations WHERE version>=70;
  `)
  expect(old.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()).toEqual({version:69})
  expect(()=>old.prepare('UPDATE team_member_runtime_prefs SET runtime_id=? WHERE member_id=?').run('cli_dsh_external',member.id)).toThrow()
  old.close()
  for(let pass=0;pass<2;pass++){
   const reopened=new AdeStore(dbPath)
   try{
    expect(reopened.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(reopened.db.prepare('SELECT version, name FROM schema_migrations WHERE version>=70 ORDER BY version').all()).toEqual([{version:70,name:'dual_dsh_engine_v70'},{version:71,name:'knowledge_sync_outbox_v71'},{version:72,name:'workflow_review_snapshot_v72'}])
    expect(reopened.db.prepare('SELECT COUNT(*) AS n FROM knowledge_sync_outbox_v1').get()).toEqual({n:0})
    const oldSession=reopened.getAgentSession(historical.id)!
    expect(oldSession.nativeSessionId).toBe('old-ambiguous-id')
    expect(()=>assertDshNativeSource(reopened,oldSession)).toThrow(/来源未知/)
    if(!pass){
      const newSession=reopened.createAgentSession({projectId:project.id,agentRole:'coordinator',runtimeId:'cli_dsh_external',nativeSessionId:'external-native'})
      expect(()=>assertDshNativeSource(reopened,newSession)).not.toThrow()
      reopened.db.prepare("UPDATE agent_sessions SET dsh_native_source='bundled' WHERE id=?").run(newSession.id)
      expect(()=>assertDshNativeSource(reopened,newSession)).toThrow(/不匹配/)
    }
    const row=reopened.db.prepare('SELECT runtime_id,model_override,revision FROM team_member_runtime_prefs WHERE member_id=?').get(member.id)
    expect(row).toEqual({runtime_id:pass?'cli_dsh_external':'cli_dsh',model_override:'legacy-model',revision:3})
    if(!pass)reopened.db.prepare('UPDATE team_member_runtime_prefs SET runtime_id=? WHERE member_id=?').run('cli_dsh_external',member.id)
    expect(existsSync(dbPath+'.before-dual-dsh-engine-v70.sqlite')).toBe(true)
   }finally{reopened.close()}
  }
 })
})
