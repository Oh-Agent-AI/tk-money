import { createServer } from 'node:http'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveDshRuntime } from '../runtime/dsh-runtime'
import { writeDshCapabilityFile } from '../runtime/dsh-capability-file'
import { resolveAcpSidecarLaunch } from '../agent-interaction/acp-launch'
import { AgentInteractionRuntimeHost } from '../agent-interaction/runtime-host'
import { resolveLockedSidecarEntry } from './helpers/locked-sidecar'

/** Opt-in, isolated local native DSH test. Only a loopback test model is contacted. */
describe('native bundled DSH + local Strata capabilities', () => {
  it.skipIf(process.env.ADE_DSH_CAPABILITY_LIVE !== '1')('proves actual ACP context and wire max_tokens', async () => {
    const root = process.env.ADE_DSH_RUNTIME_DIR!
    const node = process.env.ADE_DSH_NODE_EXECUTABLE!
    const dataDir = process.env.ADE_DSH_CAPABILITY_TEST_DATA!
    const key = process.env.ADE_DSH_CAPABILITY_TEST_KEY!
    if (!root || !node || !dataDir || !key) throw Error('missing isolated live test inputs')
    if (existsSync(dataDir)) throw Error('live test data directory must be new and isolated')
    mkdirSync(dataDir, { recursive: true })
    const requests: Array<{ path: string; model: string; maxTokens: number; status?: number }> = []
    const server = createServer(async (req, res) => {
      try {
        if (req.method !== 'POST' || req.url !== '/v1/messages' || req.headers['x-api-key'] !== key) {
          res.writeHead(403).end(); return
        }
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk))
        const body = Buffer.concat(chunks), parsed = JSON.parse(body.toString('utf8'))
        const receipt = { path: req.url, model: parsed.model, maxTokens: parsed.max_tokens, status: 0 }
        requests.push(receipt)
        const response = await fetch('http://127.0.0.1:8080/v1/messages', {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
          body, signal: AbortSignal.timeout(120_000)
        })
        receipt.status = response.status
        res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' })
        if (response.body) Readable.fromWeb(response.body as never).pipe(res); else res.end()
      } catch { res.writeHead(502).end() }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = (server.address() as { port: number }).port
    let child: ReturnType<typeof spawn> | undefined
    try {
      const id = 'qwen4-35b-a3b-compact'
      const baseUrl = `http://127.0.0.1:${port}`
      writeDshCapabilityFile(dataDir, baseUrl, { defaultModel: id, models: [{
        id, contextWindow: 262144, maxTokens: 8192, headroomTokens: 16384, thresholdRatio: 0.8
      }] })
      const resolution = resolveDshRuntime({ bundledRoot: root, sharedNodeExecutable: node, dataDir, preference: 'bundled', findExternal: () => null })
      expect(resolution.command).not.toBeNull()
      const launch = await resolveAcpSidecarLaunch('cli_dsh', dataDir, resolution.command!)
      expect(launch).not.toBeNull()
      const workDir = join(dataDir, 'empty-workspace')
      mkdirSync(workDir, { recursive: true })
      child = spawn(launch!.executable, launch!.args, {
        cwd: workDir, env: { ...launch!.env, DEEPSEEK_API_KEY: key, DEEPSEEK_BASE_URL: baseUrl, DSH_TELEMETRY_DISABLED: '1' },
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
      })
      const updates: Record<string, unknown>[] = []
      let reply = '', seq = 0
      const waiting = new Map<number, (value: Record<string, any>) => void>()
      const rl = createInterface({ input: child.stdout! })
      rl.on('line', line => {
        let message: Record<string, any>
        try { message = JSON.parse(line) } catch { return }
        if (message.method === 'session/update') {
          const u = message.params?.update
          if (u?.sessionUpdate === 'usage_update') updates.push(u)
          if (u?.sessionUpdate === 'agent_message_chunk') reply += u.content?.text ?? ''
        } else if (message.id !== undefined && message.method) {
          // No tool execution or permission grants in this model-only test.
          const result = message.method === 'session/request_permission'
            ? { outcome: { outcome: 'cancelled' } } : undefined
          child!.stdin!.write(JSON.stringify(result ? {jsonrpc:'2.0',id:message.id,result} : {jsonrpc:'2.0',id:message.id,error:{code:-32601,message:'disabled in test'}}) + '\n')
        } else if (message.id !== undefined) waiting.get(message.id)?.(message)
      })
      child.stderr!.resume()
      const rpc = async (method: string, params: object) => {
        const id = ++seq
        return new Promise<Record<string, any>>((resolve, reject) => {
          const timer = setTimeout(() => { waiting.delete(id); reject(Error(method + ' timeout')) }, 120_000)
          waiting.set(id, message => {
            clearTimeout(timer); waiting.delete(id)
            if (message.error) reject(Error(method + ' failed: ' + message.error.code))
            else resolve(message.result)
          })
          child!.stdin!.write(JSON.stringify({jsonrpc:'2.0',id,method,params}) + '\n')
        })
      }
      await rpc('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'oaw-capability-test', version: '1' } })
      const session = await rpc('session/new', { cwd: workDir, mcpServers: [] })
      const modelOption = session.configOptions?.find((o: Record<string, unknown>) => o.id === 'model')
      expect(modelOption?.currentValue).toContain(id)
      const result = await rpc('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Reply with exactly the text CAPABILITY_OK. Do not use any tools.' }] })
      const receipt = { model: id, currentValue: modelOption?.currentValue, stopReason: result.stopReason, reply, requests, usageUpdates: updates }
      writeFileSync(join(dataDir, 'native-capability-receipt.json'), JSON.stringify(receipt,null,2))
      expect(result.stopReason).toBe('end_turn')
      expect(reply).toContain('CAPABILITY_OK')
      expect(requests.length).toBeGreaterThan(0)
      expect(requests.every(r => r.model === id && r.maxTokens === 8192 && r.status === 200)).toBe(true)
      expect(updates.some(u => u.size === 262144 || u.contextWindow === 262144)).toBe(true)
      // Also pass the same production launch descriptor through the locked AIE sidecar.
      const entry = resolveLockedSidecarEntry()
      if (process.env.ADE_DSH_CAPABILITY_REQUIRE_AIE === '1') expect(entry).toBeTruthy()
      if (entry) {
        child.stdin?.end()
        child.kill()
        child = undefined
        const host = new AgentInteractionRuntimeHost({
          processManagerOptions: {
            entryPath: entry, enforceHashForEntryPath: true, allowEnvOverride: false,
            extraEnv: { AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON: JSON.stringify({ cli_dsh: launch }) }
          }
        })
        try {
          const previousRequests = requests.length
          const driver = await host.createDriver({
            hostSessionId: 'dsh-capabilities-native-aie', generation: 'qa-1',
            workDir, runtimeId: 'cli_dsh', modelOverride: 'deepseek-official/' + id,
            sessionPersistence: 'ephemeral', sandboxMode: 'read-only',
            resolveDshCredentials: async () => ({ DEEPSEEK_API_KEY: key, DEEPSEEK_BASE_URL: baseUrl }),
            onPermission: async () => null,
            acpUsageReportingSupported: true
          })
          const start = await driver.start()
          const turn = await driver.prompt('Reply with exactly CAPABILITY_OK. Do not use tools.', { timeoutMs: 120_000 })
          const aieRequests = requests.slice(previousRequests)
          const aieReceipt = { modelUsed: start.modelUsed, reply: turn.text, stopReason: turn.stopReason, usage: turn.usage, requests: aieRequests }
          writeFileSync(join(dataDir, 'aie-capability-receipt.json'), JSON.stringify(aieReceipt, null, 2))
          expect(turn.stopReason).toBe('end_turn')
          expect(turn.text).toContain('CAPABILITY_OK')
          expect(aieRequests.length).toBeGreaterThan(0)
          expect(aieRequests.every(r => r.model === id && r.maxTokens === 8192 && r.status === 200)).toBe(true)
          await driver.closeSession({ timeoutMs: 10_000 })
        } finally { await host.stop() }
      }
    } finally {
      if (child) { child.stdin?.end(); child.kill(); }
      server.closeAllConnections(); server.close()
    }
  }, 300_000)
})
