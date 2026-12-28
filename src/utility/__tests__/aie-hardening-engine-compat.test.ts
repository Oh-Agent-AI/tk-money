import { resolveLockedSidecarEntry } from './helpers/locked-sidecar'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentInteractionRuntimeHost } from '../agent-interaction/runtime-host'
import { loadAgentInteractionLock } from '../agent-interaction/process-manager'
import { supportsAieAcpUsageReporting } from '../agent-interaction/session-driver'
import { AgentSessionService } from '../agent-session/service'
import { AdeStore } from '../db/store'

const SIDECAR_ENTRY = resolveLockedSidecarEntry()
const LOCK = loadAgentInteractionLock()
const IS_ENGINE_066_PLUS = supportsAieAcpUsageReporting(LOCK.coreVersion)

const tempDirs: string[] = []
const orphanPids = new Set<number>()

afterEach(async () => {
  for (const pid of orphanPids) {
    try { process.kill(pid, 'SIGKILL') } catch { /* already exited */ }
    try { process.kill(-pid, 'SIGKILL') } catch { /* group gone */ }
  }
  orphanPids.clear()
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }) } catch { /* ignore */ }
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function waitFor(condition: () => boolean, timeoutMs = 8_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (condition()) return
    if (Date.now() >= deadline) throw new Error(`waitFor timeout: ${label}`)
    await new Promise((r) => setTimeout(r, 30))
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function writeHardAcpFake(dir: string): { script: string; wireLog: string; pidFile: string } {
  const script = join(dir, 'hard-acp.mjs')
  const wireLog = join(dir, 'acp-wire.jsonl')
  const pidFile = join(dir, 'acp-pids.json')
  writeFileSync(script, `
import { appendFileSync, writeFileSync, renameSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const wireLog = process.env.FAKE_WIRE_LOG
const pidFile = process.env.FAKE_PID_FILE
const usageJson = process.env.FAKE_USAGE_JSON || ''
function log(rec) { appendFileSync(wireLog, JSON.stringify(rec) + '\\n') }

let grandchild = null
if (process.env.FAKE_SPAWN_ESCAPE === '1') {
  grandchild = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{}); setTimeout(()=>{}, 30000)'], { stdio: 'ignore', detached: true })
}
if (pidFile) {
  const data = JSON.stringify({ rootPid: process.pid, grandchildPid: grandchild ? grandchild.pid : null })
  writeFileSync(pidFile + '.tmp', data)
  renameSync(pidFile + '.tmp', pidFile)
}
log({ kind: 'fake_started', pid: process.pid })

const pendingPerm = new Map()
let nativeSeq = 0
let permSeq = 0
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n')
const notify = (method, params) => send({ method, params })

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.id !== undefined && msg.method === undefined) {
    if (pendingPerm.has(msg.id)) {
      const cb = pendingPerm.get(msg.id)
      pendingPerm.delete(msg.id)
      cb(msg.result, msg.error)
    }
    return
  }
  const { id, method, params } = msg
  log({ kind: 'rpc', method, params: id !== undefined ? params : undefined })
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
    return
  }
  if (method === 'session/new') {
    nativeSeq += 1
    send({ id, result: { sessionId: 'native-' + nativeSeq, configOptions: [] } })
    return
  }
  if (method === 'session/resume') {
    send({ id, result: { sessionId: params.sessionId, configOptions: [] } })
    return
  }
  if (method === 'session/close') {
    send({ id, result: { closed: true } })
    setTimeout(() => process.exit(0), 30)
    return
  }
  if (method === 'session/cancel') {
    return
  }
  if (method === 'session/prompt') {
    const content = JSON.stringify(params?.prompt ?? params ?? [])
    if (content.includes('PERMISSION_TEST')) {
      const permId = 'perm-' + (++permSeq)
      pendingPerm.set(permId, (result, error) => {
        const outcome = result?.outcome ?? result ?? null
        log({ kind: 'permission_outcome', outcome, error })
        const chosen = outcome && outcome.outcome === 'selected' ? outcome.optionId : null
        if (chosen) notify('session/update', { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Picked:' + chosen } } })
        send({ id, result: { stopReason: chosen && !String(chosen).startsWith('opt-reject') ? 'end_turn' : 'cancelled' } })
      })
      send({
        id: permId,
        method: 'session/request_permission',
        params: {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'tc-hard-1', title: 'Run shell command', kind: 'execute', rawInput: { command: 'echo hi' } },
          options: [
            { optionId: 'opt-first', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'opt-once-2', name: 'Allow once (second)', kind: 'allow_once' },
            { optionId: 'opt-second', name: 'Allow session', kind: 'allow_session' },
            { optionId: 'opt-reject', name: 'Reject', kind: 'reject_once' }
          ]
        }
      })
      return
    }
    if (content.includes('HANG_FOREVER')) {
      return
    }
    notify('session/update', { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK_ECHO' } } })
    const result = { stopReason: 'end_turn' }
    if (usageJson) result.usage = JSON.parse(usageJson)
    send({ id, result })
    return
  }
  if (id !== undefined) send({ id, error: { code: -32601, message: 'method not found: ' + method } })
})
`, 'utf-8')
  return { script, wireLog, pidFile }
}

function readJsonLines(file: string): Array<Record<string, any>> {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

describe('AIE 宿主 × sidecar 跨版本兼容（同一宿主代码跑 0.6.5 正式锁与 0.6.6+ 引擎）', () => {
  it.runIf(Boolean(SIDECAR_ENTRY))(
    'ACP permission optionId 保真与 >=0.6.7 单次放行约束交叉组合：精确选 allow_once、会话授权降级原生单次，0.6.5 回退',
    async () => {
      const dir = tempDir('aie-xver-apr-')
      const wireLog = join(dir, 'wire.jsonl')
      const { script } = writeHardAcpFake(dir)
      const fakeEnv = { FAKE_WIRE_LOG: wireLog, FAKE_PID_FILE: '' }
      const launches = JSON.stringify({
        cli_kimi: {
          executable: process.execPath,
          args: [script],
          env: fakeEnv,
          envPolicy: 'isolated'
        }
      })
      const host = new AgentInteractionRuntimeHost({
        processManagerOptions: {
          entryPath: SIDECAR_ENTRY!,
          enforceHashForEntryPath: true,
          allowEnvOverride: false,
          extraEnv: { AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON: launches }
        }
      })
      try {
        let seenOptionsCount = 0
        let chosenOptionId = 'opt-once-2'
        const driver = await host.createDriver({
          hostSessionId: 'apr-xver-1',
          generation: 'g1',
          workDir: dir,
          runtimeId: 'cli_kimi',
          onPermission: async (req) => {
            seenOptionsCount = req.options.length
            return { decision: 'allow', optionId: chosenOptionId }
          }
        })
        await driver.start()
        // 第一轮：显式选择第二个原生 allow_once 选项
        await driver.prompt('PERMISSION_TEST please', { timeoutMs: 15_000, attemptId: 'att-apr-1' })
        await waitFor(() => readJsonLines(wireLog).filter((r) => r.kind === 'permission_outcome').length >= 1, 5_000, 'permission outcome 1')
        const out1 = readJsonLines(wireLog).filter((r) => r.kind === 'permission_outcome')[0]!.outcome
        if (IS_ENGINE_066_PLUS) {
          expect(seenOptionsCount).toBe(4)
          expect(out1).toMatchObject({ outcome: 'selected', optionId: 'opt-once-2' })
        } else {
          expect(seenOptionsCount).toBe(2)
          expect(out1?.outcome).toBe('selected')
          expect(String(out1?.optionId)).not.toBe('opt-reject')
        }

        // 第二轮：用户选择会话级 allow_session 选项 → 宿主记会话授权、原生按 allow_once 单次放行（0.6.6/0.6.7+ 均不误拒）
        chosenOptionId = 'opt-second'
        await driver.prompt('PERMISSION_TEST again', { timeoutMs: 15_000, attemptId: 'att-apr-2' })
        await waitFor(() => readJsonLines(wireLog).filter((r) => r.kind === 'permission_outcome').length >= 2, 5_000, 'permission outcome 2')
        const out2 = readJsonLines(wireLog).filter((r) => r.kind === 'permission_outcome')[1]!.outcome
        expect(out2?.outcome).toBe('selected')
        expect(String(out2?.optionId)).not.toContain('reject')
        expect(out2?.optionId).not.toBe('opt-second')
        if (IS_ENGINE_066_PLUS) {
          expect(out2).toMatchObject({ outcome: 'selected', optionId: 'opt-first' })
        }
        await driver.closeSession({ timeoutMs: 8_000 })
      } finally {
        await host.stop()
      }
    },
    60_000
  )

  it.runIf(Boolean(SIDECAR_ENTRY))(
    'ACP usage 在 0.6.6 进入 service.send 结果，在 0.6.5 保持未知不伪造',
    async () => {
      const dir = tempDir('aie-xver-usage-')
      const wireLog = join(dir, 'wire.jsonl')
      const { script } = writeHardAcpFake(dir)
      const launches = JSON.stringify({
        cli_kimi: {
          executable: process.execPath,
          args: [script],
          env: { FAKE_WIRE_LOG: wireLog, FAKE_USAGE_JSON: JSON.stringify({ inputTokens: 12, outputTokens: 5, totalTokens: 17 }) },
          envPolicy: 'isolated'
        }
      })
      const store = new AdeStore(':memory:')
      store.updateAppSettings({ agentAutoName: false })
      const service = new AgentSessionService(store, {
        dataDir: dir,
        mcpEnabled: false,
        agentInteraction: {
          runtimeBackends: { cli_kimi: 'agent-interaction-ts' },
          processManagerOptions: {
            entryPath: SIDECAR_ENTRY!,
            enforceHashForEntryPath: true,
            allowEnvOverride: false,
            extraEnv: { AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON: launches }
          }
        }
      })
      try {
        const projectId = store.createProject({ name: 'ACP usage 测试', category: 'SaaS', projectDir: dir }).id
        const opened = await service.open({ projectId, agentRole: 'research', runtimeId: 'cli_kimi' })
        const sent = await service.send(opened.id, '普通问候消息')
        expect(sent.text).toContain('OK_ECHO')
        if (IS_ENGINE_066_PLUS) {
          expect(sent.usage).toMatchObject({ inputTokens: 12, outputTokens: 5, totalTokens: 17 })
        } else {
          expect(sent.usage?.inputTokens ?? null).toBeNull()
        }
        await service.closeSession(opened.id, { timeoutMs: 8_000 })
      } finally {
        await service.closeAllAndWait(8_000)
        store.close()
      }
    },
    60_000
  )

  it.runIf(Boolean(SIDECAR_ENTRY) && IS_ENGINE_066_PLUS)(
    '0.6.6 空闲崩溃 durable engine.exited 写入真实 agent_interaction_receipts 表且 ack 落库不重复',
    async () => {
      const dir = tempDir('aie-066-idle-crash-')
      const wireLog = join(dir, 'wire.jsonl')
      const pidFile = join(dir, 'pids.json')
      const { script } = writeHardAcpFake(dir)
      const launches = JSON.stringify({
        cli_kimi: {
          executable: process.execPath,
          args: [script],
          env: { FAKE_WIRE_LOG: wireLog, FAKE_PID_FILE: pidFile },
          envPolicy: 'isolated'
        }
      })
      const store = new AdeStore(join(dir, 'business.sqlite'), dir)
      store.updateAppSettings({ agentAutoName: false })
      const service = new AgentSessionService(store, {
        dataDir: dir,
        mcpEnabled: false,
        agentInteraction: {
          runtimeBackends: { cli_kimi: 'agent-interaction-ts' },
          processManagerOptions: {
            entryPath: SIDECAR_ENTRY!,
            enforceHashForEntryPath: true,
            allowEnvOverride: false,
            extraEnv: { AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON: launches }
          }
        }
      })
      let crashedPid: number | null = null
      try {
        const projectId = store.createProject({ name: 'ACP 崩溃落库测试', category: 'SaaS', projectDir: dir }).id
        const opened = await service.open({ projectId, agentRole: 'research', runtimeId: 'cli_kimi' })
        await waitFor(() => existsSync(pidFile), 5_000, 'pid file')
        const pids = JSON.parse(readFileSync(pidFile, 'utf8'))
        crashedPid = pids.rootPid
        process.kill(crashedPid!, 'SIGKILL')

        await waitFor(() => {
          const row = store.db.prepare("SELECT COUNT(*) AS c FROM agent_interaction_receipts WHERE kind = 'engine.exited'").get() as { c: number }
          return row.c >= 1
        }, 10_000, 'engine.exited persisted in agent_interaction_receipts')

        const rows = store.db.prepare("SELECT attempt_id, kind FROM agent_interaction_receipts WHERE kind = 'engine.exited'").all() as Array<{ attempt_id: string | null; kind: string }>
        expect(rows.length).toBe(1)
        expect(rows[0]!.attempt_id).toBeNull()

        // 给 sidecar 一点潜在重试时间，验证幂等 ACK 后不会重复插行
        await new Promise((r) => setTimeout(r, 400))
        const countAfter = store.db.prepare("SELECT COUNT(*) AS c FROM agent_interaction_receipts WHERE kind = 'engine.exited'").get() as { c: number }
        expect(countAfter.c).toBe(1)
        // 引擎侧已对该会话标记关闭；后续 close 会话不再崩溃也不伪造新回合
        await service.closeSession(opened.id, { timeoutMs: 8_000 })
        expect(readJsonLines(wireLog).filter((r) => r.method === 'session/prompt')).toHaveLength(0)
      } finally {
        await service.closeAllAndWait(8_000)
        store.close()
      }
    },
    60_000
  )

  it.runIf(Boolean(SIDECAR_ENTRY) && IS_ENGINE_066_PLUS)(
    '0.6.6 AC13：忽略 SIGTERM 的 setsid 换组孙进程在 close 时被整树清理且绝不报虚假 tree_cleared',
    async () => {
      const dir = tempDir('aie-066-ac13-')
      const wireLog = join(dir, 'wire.jsonl')
      const pidFile = join(dir, 'pids.json')
      const { script } = writeHardAcpFake(dir)
      const launches = JSON.stringify({
        cli_kimi: {
          executable: process.execPath,
          args: [script],
          env: { FAKE_WIRE_LOG: wireLog, FAKE_PID_FILE: pidFile, FAKE_SPAWN_ESCAPE: '1' },
          envPolicy: 'isolated'
        }
      })
      const host = new AgentInteractionRuntimeHost({
        processManagerOptions: {
          entryPath: SIDECAR_ENTRY!,
          enforceHashForEntryPath: true,
          allowEnvOverride: false,
          extraEnv: { AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON: launches }
        }
      })
      let grandchildPid: number | null = null
      try {
        const driver = await host.createDriver({
          hostSessionId: 'ac13-host-1',
          generation: 'g1',
          workDir: dir,
          runtimeId: 'cli_kimi'
        })
        await driver.start()
        await waitFor(() => existsSync(pidFile), 5_000, 'pid file')
        const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as { rootPid: number; grandchildPid: number }
        grandchildPid = pids.grandchildPid
        orphanPids.add(grandchildPid)
        expect(grandchildPid).toBeGreaterThan(0)
        expect(grandchildPid).not.toBe(pids.rootPid)
        expect(isPidAlive(grandchildPid)).toBe(true)

        const stop = await driver.stopOwnedProcess({ timeoutMs: 10_000 })
        await waitFor(() => !isPidAlive(grandchildPid!), 5_000, 'setsid grandchild reaped after stop')
        orphanPids.delete(grandchildPid)
        // 0.6.6 全 PPID 快照清理完成才返回 tree_cleared；宿主据此映射 stopped/confirmed/descendants=released
        expect(stop).toMatchObject({ outcome: 'stopped', confirmed: true, descendants: 'released', mechanism: 'process_tree' })
      } finally {
        await host.stop()
      }
    },
    60_000
  )

  it.runIf(Boolean(SIDECAR_ENTRY) && IS_ENGINE_066_PLUS)(
    '0.6.6 AC12：expectedTools 缺必需工具时 requireHostMcpReady 阻断发送（0 帧 prompt），补齐后放行',
    async () => {
      const dir = tempDir('aie-066-mcp-gate-')
      const wireLog = join(dir, 'wire.jsonl')
      const { script } = writeHardAcpFake(dir)
      const launches = JSON.stringify({
        cli_kimi: {
          executable: process.execPath,
          args: [script],
          env: { FAKE_WIRE_LOG: wireLog },
          envPolicy: 'isolated'
        }
      })
      let lastToolNames = ['tool_present_only']
      const host = new AgentInteractionRuntimeHost({
        processManagerOptions: {
          entryPath: SIDECAR_ENTRY!,
          enforceHashForEntryPath: true,
          allowEnvOverride: false,
          extraEnv: { AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON: launches }
        },
        onMcpHandshake: () => ({
          initializeSeen: true,
          initializedNotificationSeen: true,
          toolsListSeen: true,
          initializeAt: new Date().toISOString(),
          initializedNotificationAt: new Date().toISOString(),
          toolsListAt: new Date().toISOString(),
          toolNamesCount: lastToolNames.length,
          lastToolNames,
          lastSeenAt: new Date().toISOString(),
          methods: ['initialize', 'tools/list']
        })
      })
      try {
        const driver = await host.createDriver({
          hostSessionId: 'mcp-gate-1',
          generation: 'g1',
          workDir: dir,
          runtimeId: 'cli_kimi',
          mcpServers: [{ name: 'host-mcp', url: 'http://127.0.0.1:45999/mcp', token: 'gate-test-token' }],
          mcpSessionId: 'mcp-gate-business',
          expectedTools: ['tool_present_only', 'ade_required_tool'],
          hostMcpSettleTimeoutMs: 3_000,
          requireHostMcpReady: true
        })
        await driver.start()
        await expect(driver.prompt('blocked while missing tool', { timeoutMs: 6_000, attemptId: 'att-block-1' })).rejects.toThrow()
        expect(readJsonLines(wireLog).filter((r) => r.method === 'session/prompt')).toHaveLength(0)

        // 补齐必需工具后，新的会话探测到真实工具清单包含全部 expectedTools 即可放行
        lastToolNames = ['tool_present_only', 'ade_required_tool']
        const driver2 = await host.createDriver({
          hostSessionId: 'mcp-gate-2',
          generation: 'g1',
          workDir: dir,
          runtimeId: 'cli_kimi',
          mcpServers: [{ name: 'host-mcp', url: 'http://127.0.0.1:45999/mcp', token: 'gate-test-token' }],
          mcpSessionId: 'mcp-gate-business',
          expectedTools: ['tool_present_only', 'ade_required_tool'],
          hostMcpSettleTimeoutMs: 4_000,
          requireHostMcpReady: true
        })
        await driver2.start()
        const okSent = await driver2.prompt('now ready, allow this prompt', { timeoutMs: 8_000, attemptId: 'att-allow-2' })
        expect(okSent.stopReason).toBe('end_turn')
        expect(readJsonLines(wireLog).filter((r) => r.method === 'session/prompt')).toHaveLength(1)
      } finally {
        await host.stop()
      }
    },
    60_000
  )
})
