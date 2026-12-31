import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { it, expect, vi } from 'vitest'
import { AdeStore } from '../db/store'
import { AgentSessionService } from '../agent-session/service'
import { AgentInteractionRuntimeHost } from '../agent-interaction/runtime-host'
import { resolveLockedSidecarEntry } from './helpers/locked-sidecar'
import { configureRuntimeCliResolver, resetRuntimeCliResolverForTests, resolveRuntimeCliDetailed } from '../runtime/cli-detector'
import { buildDshCapabilityPatch } from '../../shared/dsh-model-capabilities'
import { writeDshCapabilityFile } from '../runtime/dsh-capability-file'

it.skipIf(process.env.ADE_DUAL_DSH_LIVE !== '1')('real native bundled and isolated external DSH run concurrently through separate locked AIE hosts', async () => {
  const data = process.env.ADE_DUAL_DSH_DATA!
  const realKey = process.env.ADE_DUAL_DSH_REAL_KEY!
  const externalEntry = process.env.ADE_DUAL_DSH_EXTERNAL_ENTRY!
  const locked = resolveLockedSidecarEntry()
  if (!data || existsSync(data) || !realKey || !externalEntry || !locked) throw Error('requires new isolated data directory, real local Strata, native DSH and locked AIE')
  mkdirSync(data, {recursive:true})
  const receipts: Array<{source: string; model: string; maxTokens: number; status: number}> = []
  const server = createServer(async (req,res) => {
    try {
      const key=req.headers['x-api-key']
      const source=key==='bundled-qa-only'?'bundled':key==='external-qa-only'?'external':null
      if(!source || req.url!=='/v1/messages'||req.method!=='POST') {res.writeHead(403).end();return}
      const chunks:Buffer[]=[]
      for await (const c of req) chunks.push(Buffer.from(c))
      const body=Buffer.concat(chunks), parsed=JSON.parse(body.toString('utf8'))
      const result=await fetch('http://127.0.0.1:8080/v1/messages',{method:'POST',headers:{'content-type':'application/json','x-api-key':realKey,'anthropic-version':'2023-06-01'},body,signal:AbortSignal.timeout(120_000)})
      receipts.push({source,model:parsed.model,maxTokens:parsed.max_tokens,status:result.status})
      res.writeHead(result.status,{'content-type':result.headers.get('content-type')??'application/json'})
      if (result.body) Readable.fromWeb(result.body as never).pipe(res); else res.end()
    } catch {if(!res.headersSent)res.writeHead(502);res.end()}
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const base='http://127.0.0.1:'+ (server.address() as {port:number}).port
  const externalHome=join(data,'external-user-home')
  mkdirSync(externalHome,{recursive:true})
  const id='qwen4-35b-a3b-compact'
  writeDshCapabilityFile(data,base,{defaultModel:id,models:[{id,contextWindow:262144,maxTokens:8192,headroomTokens:16384,thresholdRatio:.8}]})
  // External DSH reads its own user patch, not the OAW managed --patch.
  writeFileSync(join(externalHome,'cordis.patch.yml'),JSON.stringify(buildDshCapabilityPatch(base,{defaultModel:id,models:[{id,contextWindow:65536,maxTokens:2048,headroomTokens:4096,thresholdRatio:.7}]}),null,2))
  vi.stubEnv('ADE_DATA_DIR',data)
  vi.stubEnv('DSH_HOME',externalHome)
  vi.stubEnv('DSH_AGENTS_HOME',join(externalHome,'agents'))
  vi.stubEnv('DEEPSEEK_API_KEY','external-qa-only')
  vi.stubEnv('DEEPSEEK_BASE_URL',base)
  configureRuntimeCliResolver({overrides:{cli_dsh_external:externalEntry}})
  const store=new AdeStore(':memory:')
  const service=new AgentSessionService(store,{dataDir:data,agentInteraction:{processManagerOptions:{entryPath:locked,enforceHashForEntryPath:true,allowEnvOverride:false}}})
  try {
    const builtin=resolveRuntimeCliDetailed('cli_dsh'), external=resolveRuntimeCliDetailed('cli_dsh_external')
    expect(builtin.command?.dshSource).toBe('bundled');expect(external.command?.dshSource).toBe('external')
    expect(builtin.command?.prefixArgs).toContain('--patch')
    expect(external.command?.prefixArgs).not.toContain('--patch')
    const access=service as unknown as {getDshInteractionHost(id:'cli_dsh'|'cli_dsh_external'):Promise<AgentInteractionRuntimeHost>}
    const [a,b]=await Promise.all([access.getDshInteractionHost('cli_dsh'),access.getDshInteractionHost('cli_dsh_external')])
    expect(a).not.toBe(b)
    const workDir=join(data,'work');mkdirSync(workDir)
    const [da,db]=await Promise.all([
      a.createDriver({hostSessionId:'dual-bundled',generation:'g1',workDir,runtimeId:'cli_dsh',sessionPersistence:'ephemeral',modelOverride:null,resolveDshCredentials:async()=>({DEEPSEEK_API_KEY:'bundled-qa-only',DEEPSEEK_BASE_URL:base}),onPermission:async()=>null}),
      b.createDriver({hostSessionId:'dual-external',generation:'g1',workDir,runtimeId:'cli_dsh_external',sessionPersistence:'ephemeral',modelOverride:null,resolveDshCredentials:async()=>{throw Error('external must never read bundled secrets')},onPermission:async()=>null})
    ])
    const starts=await Promise.all([da.start(),db.start()])
    const turns=await Promise.all([da.prompt('Reply with exactly DUAL_OK. Do not use tools.',{timeoutMs:120000}),db.prompt('Reply with exactly DUAL_OK. Do not use tools.',{timeoutMs:120000})])
    const out={logicalIds:['cli_dsh','cli_dsh_external'],sources:[builtin.command?.dshSource,external.command?.dshSource],
      independentHosts:a!==b, models:starts.map(r=>r.modelUsed),turns:turns.map(r=>({reply:r.text,stopReason:r.stopReason})),requests:receipts}
    writeFileSync(join(data,'dual-dsh-live-receipt.json'),JSON.stringify(out,null,2))
    expect(turns.every(r=>r.stopReason==='end_turn'&&r.text.includes('DUAL_OK'))).toBe(true)
    expect(receipts).toEqual(expect.arrayContaining([{source:'bundled',model:id,maxTokens:8192,status:200},{source:'external',model:id,maxTokens:2048,status:200}]))
    expect(receipts.every(r=>r.status===200&&r.maxTokens===(r.source==='bundled'?8192:2048))).toBe(true)
    await Promise.all([da.closeSession(),db.closeSession()])
  } finally {
    await service.closeAllAndWait(15000)
    store.close()
    resetRuntimeCliResolverForTests();vi.unstubAllEnvs()
    server.closeAllConnections();server.close()
  }
},300_000)
