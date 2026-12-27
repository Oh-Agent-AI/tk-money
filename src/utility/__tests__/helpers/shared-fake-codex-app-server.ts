import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface SharedFakeCodexConfig {
  mcpServerName?: string
  mcpToolNames?: string[]
  mcpEmptyPolls?: number
  mcpReadyDelayMs?: number
  mcpNeverReady?: boolean
  interruptNeverAck?: boolean
  resumeFail?: boolean
  stderrBannerSecret?: string
}

const FAKE_SERVER_SOURCE = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')

const DIR = __dirname
const CONFIG_PATH = path.join(DIR, 'config.json')
const STATE_PATH = path.join(DIR, 'state.json')
const LOG_PATH = path.join(DIR, 'requests.jsonl')

function readConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
}
function loadState() {
  if (!fs.existsSync(STATE_PATH)) {
    return { nextThread: 0, nextTurn: 0, mcpListCount: 0, mcpReadyAt: 0, resumeCount: 0, threads: {} }
  }
  return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'))
}
function saveState(s) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(s), 'utf8')
}
function log(entry) {
  fs.appendFileSync(LOG_PATH, JSON.stringify(Object.assign({ t: Date.now() }, entry)) + '\\n', { mode: 0o600 })
}
function send(obj) {
  if (!process.stdout.writableEnded) {
    process.stdout.write(JSON.stringify(Object.assign({ jsonrpc: '2.0' }, obj)) + '\\n')
  }
}
function notify(method, params) {
  send({ method, params })
}

const activeTurns = new Map()
const pendingApprovals = new Map()
const serverName = (readConfig().mcpServerName) || 'tk-money-ade'

function scheduleMcpNotifications(threadId, cfg) {
  const name = cfg.mcpServerName || 'tk-money-ade'
  if (cfg.mcpNeverReady) {
    setTimeout(() => notify('mcpServer/startupStatus/updated', { threadId, name, status: 'starting' }), 10)
    return
  }
  if ((cfg.mcpEmptyPolls || 0) > 0 || (cfg.mcpReadyDelayMs || 0) > 0) {
    setTimeout(() => notify('mcpServer/startupStatus/updated', { threadId, name, status: 'starting' }), 10)
    setTimeout(() => notify('mcpServer/startupStatus/updated', { threadId, name, status: 'ready' }), Math.max(100, (cfg.mcpReadyDelayMs || 0) + 40))
  }
}

function emitCompletedText(threadId, turnId, text, status) {
  activeTurns.delete(turnId)
  notify('item/agentMessage/delta', { threadId, turnId, itemId: 'msg_' + turnId, delta: text })
  notify('item/completed', { threadId, turnId, item: { id: 'msg_' + turnId, type: 'agentMessage', text } })
  notify('turn/completed', { threadId, turn: { id: turnId, status: status || 'completed', error: null } })
}

function handleTurnStart(msg) {
  const params = msg.params || {}
  const text = Array.isArray(params.input)
    ? params.input.map((i) => (i && typeof i.text === 'string') ? i.text : '').join('\\n')
    : String(params.text || '')
  if (text.includes('[turn-start-rpc-model-error]')) {
    send({ id: msg.id, error: { code: -32001, message: 'model gpt-missing-1 not found', data: { code: 'model_not_found' } } })
    return
  }

  const s = loadState()
  s.nextTurn += 1
  const turnId = 'turn_' + s.nextTurn
  saveState(s)
  const threadId = String(params.threadId || '')

  const delay = text.includes('[slow-start]') ? 220 : 0
  setTimeout(() => {
    send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } })
    activeTurns.set(turnId, { threadId, turnId })
    notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress' } })

    if (text.includes('[engine-crash-mid-turn]')) {
      setTimeout(() => process.exit(19), 25)
      return
    }

    if (text.includes('[hang]')) return

    if (text.includes('[late-turn]')) {
      setTimeout(() => {
        notify('turn/started', { threadId, turn: { id: 'turn_stale_777', status: 'inProgress' } })
        notify('item/agentMessage/delta', { threadId, turnId: 'turn_stale_777', itemId: 'stale_m', delta: 'STALE_DELTA_POISON' })
        notify('item/completed', { threadId, turnId: 'turn_stale_777', item: { id: 'stale_m', type: 'agentMessage', text: 'STALE_ITEM_POISON' } })
        notify('turn/completed', { threadId, turn: { id: 'turn_stale_777', status: 'completed', error: null } })
      }, 10)
      setTimeout(() => {
        emitCompletedText(threadId, turnId, 'CURRENT:' + text, 'completed')
      }, 90)
      return
    }

    if (text.includes('[approval]')) {
      setTimeout(() => {
        const serverReqId = 'srv_' + turnId
        pendingApprovals.set(serverReqId, { threadId, turnId })
        send({
          id: serverReqId,
          method: 'item/commandExecution/requestApproval',
          params: { threadId, turnId, itemId: 'ci_' + turnId, command: 'echo gated-check', reason: 'conformance approval test' }
        })
      }, 20)
      return
    }

    if (text.includes('[quota-fail]')) {
      const secret = (readConfig().stderrBannerSecret) || 'sk-stderrsecret1234567890'
      process.stderr.write('WARN banner Authorization: Bearer ' + secret + ' noise warning only\\n')
      setTimeout(() => {
        activeTurns.delete(turnId)
        notify('turn/completed', {
          threadId,
          turn: {
            id: turnId,
            status: 'failed',
            error: {
              message: 'You hit your usage limit (insufficient_quota). Authorization: Bearer sk-live-abcdef1234567890; Cookie: session=cookie-secret-999; refresh_token="rt-secret-777"',
              code: 'insufficient_quota'
            }
          }
        })
      }, 20)
      return
    }

    setTimeout(() => {
      emitCompletedText(threadId, turnId, 'REPLY:' + text, 'completed')
    }, 20)
  }, delay)
}

function handleTurnInterrupt(msg) {
  const turnId = String((msg.params && msg.params.turnId) || '')
  const cfg = readConfig()
  send({ id: msg.id, result: {} })
  const entry = activeTurns.get(turnId)
  if (!entry || cfg.interruptNeverAck) return
  setTimeout(() => {
    if (!activeTurns.has(turnId)) return
    activeTurns.delete(turnId)
    notify('turn/completed', { threadId: entry.threadId, turn: { id: turnId, status: 'interrupted', error: null } })
  }, 25)
}

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (!msg || typeof msg !== 'object') return

  if (typeof msg.method === 'string') {
    if (msg.id !== undefined && msg.id !== null) {
      log({ kind: 'req', method: msg.method, params: msg.params || {} })
      if (msg.method === 'initialize') {
        send({ id: msg.id, result: { userAgent: 'codex-cli/0.178.0 (fake-conformance)' } })
        return
      }
      if (msg.method === 'thread/start') {
        const cfg = readConfig()
        const s = loadState()
        s.nextThread += 1
        const tid = 'thr_' + s.nextThread
        s.threads[tid] = { createdAt: Date.now() }
        s.mcpListCount = 0
        s.mcpReadyAt = Date.now() + (cfg.mcpReadyDelayMs || 0)
        saveState(s)
        send({ id: msg.id, result: { thread: { id: tid }, model: (msg.params && msg.params.model) || 'gpt-fake-model' } })
        scheduleMcpNotifications(tid, cfg)
        return
      }
      if (msg.method === 'thread/resume') {
        const cfg = readConfig()
        const s = loadState()
        s.resumeCount = (s.resumeCount || 0) + 1
        const tid = String((msg.params && msg.params.threadId) || '')
        const ok = !cfg.resumeFail && Boolean(s.threads[tid])
        saveState(s)
        if (!ok) {
          send({ id: msg.id, error: { code: -32603, message: 'thread not found: ' + tid, data: { code: 'thread_not_found' } } })
          return
        }
        s.mcpListCount = 0
        s.mcpReadyAt = Date.now() + (cfg.mcpReadyDelayMs || 0)
        saveState(s)
        send({ id: msg.id, result: { thread: { id: tid }, model: (msg.params && msg.params.model) || 'gpt-fake-model' } })
        scheduleMcpNotifications(tid, cfg)
        return
      }
      if (msg.method === 'mcpServerStatus/list') {
        const cfg = readConfig()
        const s = loadState()
        s.mcpListCount = (s.mcpListCount || 0) + 1
        saveState(s)
        const toolsReady = !cfg.mcpNeverReady && s.mcpListCount > (cfg.mcpEmptyPolls || 0) && Date.now() >= (s.mcpReadyAt || 0)
        const names = cfg.mcpToolNames || ['probe_tool']
        const tools = toolsReady ? {} : {}
        if (toolsReady) {
          for (const n of names) tools[n] = { name: n, description: 'fake tool', inputSchema: { type: 'object' } }
        }
        send({ id: msg.id, result: { data: [{ name: cfg.mcpServerName || 'tk-money-ade', runtimeStatus: toolsReady ? 'connected' : 'starting', tools }], nextCursor: null } })
        return
      }
      if (msg.method === 'turn/start') {
        handleTurnStart(msg)
        return
      }
      if (msg.method === 'turn/interrupt') {
        handleTurnInterrupt(msg)
        return
      }
      send({ id: msg.id, error: { code: -32601, message: 'fake unsupported method ' + msg.method } })
      return
    }
    log({ kind: 'notif', method: msg.method, params: msg.params || {} })
    return
  }

  if (msg.id !== undefined && msg.id !== null) {
    log({ kind: 'res', id: msg.id, result: msg.result !== undefined ? msg.result : null, error: msg.error || null })
    const pending = pendingApprovals.get(String(msg.id))
    if (pending) {
      pendingApprovals.delete(String(msg.id))
      const accepted = Boolean(msg.result && msg.result.decision === 'accept')
      log({ kind: 'approval-decision', accepted, decision: (msg.result && msg.result.decision) || null })
      emitCompletedText(pending.threadId, pending.turnId, accepted ? 'APPROVED_OK' : 'DECLINED_OK', 'completed')
    }
  }
})

process.stdin.on('end', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
`

export function createSharedFakeCodex(dir: string, config: SharedFakeCodexConfig): string {
  mkdirSync(dir, { recursive: true })
  const scriptPath = join(dir, 'fake-codex.cjs')
  writeFileSync(scriptPath, FAKE_SERVER_SOURCE, 'utf8')
  chmodSync(scriptPath, 0o755)
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config), 'utf8')
  return scriptPath
}

export function updateFakeCodexConfig(dir: string, patch: Partial<SharedFakeCodexConfig>): void {
  const path = join(dir, 'config.json')
  const current = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify({ ...current, ...patch }), 'utf8')
}

export interface FakeLoggedEntry {
  kind: string
  method?: string
  params?: Record<string, unknown>
  result?: Record<string, unknown> | null
  accepted?: boolean
  decision?: string | null
  t: number
}

export function readFakeLog(dir: string): FakeLoggedEntry[] {
  const logPath = join(dir, 'requests.jsonl')
  if (!existsSync(logPath)) return []
  const out: FakeLoggedEntry[] = []
  for (const line of readFileSync(logPath, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line) as FakeLoggedEntry) } catch { /* partial */ }
  }
  return out
}

export function countMethod(dir: string, method: string): number {
  return readFakeLog(dir).filter((e) => e.kind === 'req' && e.method === method).length
}

export function extractMcpTokenFromThreadConfig(params: Record<string, unknown> | undefined, serverName = 'tk-money-ade'): string | null {
  const config = params && typeof params.config === 'object' && params.config !== null ? params.config as Record<string, unknown> : null
  if (!config) return null
  const headers = config[`mcp_servers.${serverName}.http_headers`]
  if (!headers || typeof headers !== 'object') return null
  const auth = (headers as Record<string, unknown>).Authorization
  if (typeof auth !== 'string') return null
  return auth.replace(/^Bearer\s+/i, '').trim() || null
}
