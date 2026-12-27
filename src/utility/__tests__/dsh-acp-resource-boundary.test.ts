import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DshAcpSession } from '../runtime/dsh-acp-client'
import * as dshRuntime from '../runtime/dsh-runtime'
import { setDshCredentialTransportForTest } from '../runtime/dsh-credentials'
import {
  isConfirmedStop,
  mustHoldResourcesForRunStop
} from '../agent-session/stop-result'
import {
  cleanupAgentDirs,
  commandFor,
  makeAgentScript,
  PREAMBLE
} from './acp-agent-mock'

const MODEL_OPTION = {
  id: 'model',
  category: 'model',
  currentValue: '["deepseek-official","deepseek-v4-flash"]',
  options: [
    {
      group: 'deepseek-official',
      name: 'DeepSeek',
      options: [{ value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' }]
    }
  ]
}

const EFFORT_OPTION = {
  id: 'reasoning_effort',
  category: 'thought_level',
  currentValue: '',
  options: [
    { value: '', name: 'Provider default' },
    { value: 'max', name: 'Max' }
  ]
}

const MCP_SERVERS = [
  { name: 'ade-test', command: '/usr/bin/true', args: [] as string[], env: [] }
]

const tempDirs: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  setDshCredentialTransportForTest(null)
  cleanupAgentDirs()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForPidGone(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`process ${pid} is still alive after ${timeoutMs}ms`)
}

function isProcessExited(session: DshAcpSession, timeoutMs = 1_000): Promise<boolean> {
  return session.waitForExitConfirmed(timeoutMs)
}

/**
 * 假 Agent：在 readyFile 写入 rootPid 与一个孙进程 pid，便于在 start/close 失败后
 * 独立核对整棵 OS 进程树（不只是 DshAcpSession 内部句柄状态）都已回收。
 */
function scriptWithDescendant(extraSource: string): { script: string; treeFile: string } {
  const treeFile = join(makeTempDir('dsh-tree-pids-'), 'pids.json')
  const script = makeAgentScript(`${PREAMBLE}
import { spawn as __spawn } from 'node:child_process'
import { writeFileSync as __writeFileSync } from 'node:fs'
const __grandchild = __spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000)'], { stdio: 'ignore' })
__writeFileSync(${JSON.stringify(treeFile)}, JSON.stringify({ rootPid: process.pid, grandchildPid: __grandchild.pid }))
${extraSource}
`)
  return { script, treeFile }
}

function readTreePids(treeFile: string): { rootPid: number; grandchildPid: number } {
  return JSON.parse(readFileSync(treeFile, 'utf-8')) as { rootPid: number; grandchildPid: number }
}

async function expectFailedStartReaped(session: DshAcpSession, treeFile: string, pattern: RegExp) {
  let caught: unknown
  try {
    await session.start()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(Error)
  expect((caught as Error).message).toMatch(pattern)
  const expectedMessage = (caught as Error).message
  expect(session.isClosed).toBe(true)
  expect(await isProcessExited(session, 1_000)).toBe(true)
  const pids = readTreePids(treeFile)
  expect(pids.rootPid).toBe((session as unknown as { child: { pid: number } })['child'].pid)
  await waitForPidGone(pids.rootPid)
  await waitForPidGone(pids.grandchildPid)
  // start 失败后句柄不可再用于 prompt
  await expect(session.prompt('after failed start')).rejects.toThrow()
  return expectedMessage
}

describe('DshAcpSession start() failure resource reclamation', () => {
  it('reaps child and grandchild when initialize fails and preserves the original error', async () => {
    const { script, treeFile } = scriptWithDescendant(`
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, error: { code: -32000, message: 'initialize rejected by test' } })
  }
})
`)
    const session = new DshAcpSession({
      workDir: tmpdir(),
      logPath: join(makeTempDir('dsh-init-fail-log-'), 'start.log'),
      commandOverride: commandFor(script)
    })
    const message = await expectFailedStartReaped(session, treeFile, /initialize rejected by test/)
    expect(message).toBe('initialize rejected by test')
    expect(readFileSync(sessionLog(session), 'utf-8')).toContain('initialize')
  }, 30_000)

  it('reaps child and grandchild when both session/new with MCP and retry without MCP fail', async () => {
    const { script, treeFile } = scriptWithDescendant(`
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    const hasMcp = Array.isArray(msg.params.mcpServers) && msg.params.mcpServers.length > 0
    send({ id: msg.id, error: { code: -32602, message: hasMcp ? 'new failed with mcp' : 'new failed without mcp' } })
  }
})
`)
    const session = new DshAcpSession({
      workDir: tmpdir(),
      logPath: join(makeTempDir('dsh-new-mcp-log-'), 'start.log'),
      mcpServers: MCP_SERVERS,
      commandOverride: commandFor(script)
    })
    // openSessionCall 抛出的是第二次（不带 MCP 重试）失败的原始 Error
    const message = await expectFailedStartReaped(session, treeFile, /new failed without mcp/)
    expect(message).toBe('new failed without mcp')
    expect(readFileSync(sessionLog(session), 'utf-8')).toContain('new failed with mcp')
  }, 30_000)

  it('reaps child and grandchild when plain session/new fails without MCP', async () => {
    const { script, treeFile } = scriptWithDescendant(`
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, error: { code: -32603, message: 'session/new plain failure' } })
  }
})
`)
    const session = new DshAcpSession({
      workDir: tmpdir(),
      logPath: join(makeTempDir('dsh-new-plain-log-'), 'start.log'),
      commandOverride: commandFor(script)
    })
    const message = await expectFailedStartReaped(session, treeFile, /session\/new plain failure/)
    expect(message).toBe('session/new plain failure')
  }, 30_000)

  it('reaps child and grandchild when session/resume fails and fallback session/new also fails', async () => {
    const { script, treeFile } = scriptWithDescendant(`
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/resume') {
    send({ id: msg.id, error: { code: -32601, message: 'resume session expired' } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, error: { code: -32602, message: 'fallback new after resume failed' } })
  }
})
`)
    const session = new DshAcpSession({
      workDir: tmpdir(),
      logPath: join(makeTempDir('dsh-resume-fail-log-'), 'start.log'),
      sessionPersistence: 'persistent',
      resumeSessionId: 'sess-stale-id',
      commandOverride: commandFor(script)
    })
    const message = await expectFailedStartReaped(session, treeFile, /fallback new after resume failed/)
    expect(message).toBe('fallback new after resume failed')
    expect(readFileSync(sessionLog(session), 'utf-8')).toContain('resume session expired')
  }, 30_000)

  it('reaps child and grandchild when session/new omits sessionId', async () => {
    const { script, treeFile } = scriptWithDescendant(`
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { configOptions: [] } })
  }
})
`)
    const session = new DshAcpSession({
      workDir: tmpdir(),
      logPath: join(makeTempDir('dsh-no-sid-log-'), 'start.log'),
      commandOverride: commandFor(script)
    })
    await expectFailedStartReaped(session, treeFile, /did not return a sessionId/)
  }, 30_000)

  it('reaps child and grandchild when model set_config_option fails', async () => {
    const { script, treeFile } = scriptWithDescendant(`
const modelOpt = ${JSON.stringify(MODEL_OPTION)}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-model-fail', configOptions: [modelOpt] } })
  } else if (msg.method === 'session/set_config_option' && msg.params.configId === 'model') {
    send({ id: msg.id, error: { code: -32001, message: 'model switch rejected by provider' } })
  }
})
`)
    const session = new DshAcpSession({
      workDir: tmpdir(),
      logPath: join(makeTempDir('dsh-model-fail-log-'), 'start.log'),
      modelOverride: 'deepseek-official/deepseek-v4-flash',
      commandOverride: commandFor(script)
    })
    await expectFailedStartReaped(session, treeFile, /model switch rejected by provider/)
  }, 30_000)

  it('reaps child and grandchild when effort set_config_option fails', async () => {
    const { script, treeFile } = scriptWithDescendant(`
const effortOpt = ${JSON.stringify(EFFORT_OPTION)}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-effort-fail', configOptions: [effortOpt] } })
  } else if (msg.method === 'session/set_config_option' && msg.params.configId === 'reasoning_effort') {
    send({ id: msg.id, error: { code: -32002, message: 'effort set_config boom' } })
  }
})
`)
    const session = new DshAcpSession({
      workDir: tmpdir(),
      logPath: join(makeTempDir('dsh-effort-fail-log-'), 'start.log'),
      effort: 'max',
      commandOverride: commandFor(script)
    })
    await expectFailedStartReaped(session, treeFile, /effort set_config boom/)
  }, 30_000)

  it('reaps child and grandchild when startup timeout fires (fail() already marked closed)', async () => {
    vi.spyOn(dshRuntime, 'resolveDshStartTimeoutPolicy').mockReturnValue({
      timeoutMs: 500,
      coldStart: false,
      warmed: false,
      markerPath: '',
      reason: 'test short start timeout'
    })
    const { script, treeFile } = scriptWithDescendant(`
rl.on('line', () => {
  // 故意不应答 initialize，触发启动总超时
})
`)
    const session = new DshAcpSession({
      workDir: tmpdir(),
      logPath: join(makeTempDir('dsh-timeout-fail-log-'), 'start.log'),
      commandOverride: commandFor(script)
    })
    await expectFailedStartReaped(session, treeFile, /ACP start timed out after 500ms/)
  }, 30_000)

  it('keeps the original startup error when snapshot cleanup fails and force-kills a SIGTERM-ignoring child', async () => {
    const { script, treeFile } = scriptWithDescendant(`
process.on('SIGTERM', () => {
  // 忽略 SIGTERM 且保持事件循环存活，检验有界升级 SIGKILL 回收
})
setInterval(() => {}, 1000)
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, error: { code: -32603, message: 'original startup error survives cleanup' } })
  }
})
`)
    class BrokenSnapshotSession extends DshAcpSession {
      override async prepareStopTreeSnapshot(): Promise<void> {
        throw new Error('snapshot enumeration boom')
      }
    }
    const session = new BrokenSnapshotSession({
      workDir: tmpdir(),
      logPath: join(makeTempDir('dsh-cleanup-err-log-'), 'start.log'),
      commandOverride: commandFor(script)
    })
    const startedAt = Date.now()
    const message = await expectFailedStartReaped(session, treeFile, /original startup error survives cleanup/)
    expect(message).toBe('original startup error survives cleanup')
    // 3s 首轮退出等待 + 2s SIGKILL 后等待上限（测试脚本忽略 SIGTERM 会走首轮超时后的升级）
    expect(Date.now() - startedAt).toBeLessThan(8_000)
    expect(readFileSync(sessionLog(session), 'utf-8')).toContain('snapshot enumeration boom')
  }, 30_000)

  it('also reaps a failed generic ACP runtime (cli_kimi) startup', async () => {
    const { script, treeFile } = scriptWithDescendant(`
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, error: { code: -32603, message: 'kimi session/new failed' } })
  }
})
`)
    const session = new DshAcpSession({
      runtimeId: 'cli_kimi',
      workDir: tmpdir(),
      logPath: join(makeTempDir('kimi-start-fail-log-'), 'start.log'),
      commandOverride: commandFor(script)
    })
    await expectFailedStartReaped(session, treeFile, /kimi session\/new failed/)
  }, 30_000)
})

function sessionLog(session: DshAcpSession): string {
  return (session as unknown as { opts: { logPath: string } }).opts.logPath
}

describe('DshAcpSession closeSession process exit requirement', () => {
  it('still confirms session_close + released when peer confirms and process actually exits', async () => {
    const script = makeAgentScript(`${PREAMBLE}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-close-ok', configOptions: [] } })
  } else if (msg.method === 'session/close') {
    send({ id: msg.id, result: { released: true } })
    process.exit(0)
  }
})
`)
    const session = new DshAcpSession({
      workDir: tmpdir(),
      logPath: join(makeTempDir('dsh-close-ok-log-'), 'close.log'),
      commandOverride: commandFor(script)
    })
    await session.start()
    const stop = await session.closeSession({ timeoutMs: 1_500 })
    expect(stop).toMatchObject({
      outcome: 'stopped',
      scope: 'session',
      confirmed: true,
      mechanism: 'session_close',
      descendants: 'released',
      processExited: true
    })
    expect(isConfirmedStop(stop)).toBe(true)
    expect(mustHoldResourcesForRunStop(stop)).toBe(false)
  }, 30_000)

  it('fails closed with confirmed=false and no released descendants when session/close is confirmed but process never exits', async () => {
    const { script, treeFile } = scriptWithDescendant(`
process.on('SIGTERM', () => {
  // 忽略关闭时的 SIGTERM 且保持事件循环存活，模拟 session/close 成功但本地 OS 进程树不退出
})
setInterval(() => {}, 1000)
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-close-stuck', configOptions: [] } })
  } else if (msg.method === 'session/close') {
    // 协议层 session/close 已确认；但本进程故意继续存活
    send({ id: msg.id, result: { closed: true } })
  }
})
`)
    const session = new DshAcpSession({
      workDir: tmpdir(),
      logPath: join(makeTempDir('dsh-close-stuck-log-'), 'close.log'),
      commandOverride: commandFor(script)
    })
    await session.start()
    // Windows 没有可忽略的 SIGTERM：Node 的 child.kill() 走 TerminateProcess 直接强杀，
    // taskkill /T /F 同样是强制终止，无法用信号处理器构造「对端已确认但本地进程不退出」。
    // 这里让本句柄的终止尝试失效，模拟 OS 未能终止自有进程树；真实进程存活、快照枚举、
    // 退出确认与 closeSession 状态机仍全部走真实路径。
    if (process.platform === 'win32') {
      const child = (session as unknown as { child: { kill: () => boolean } }).child
      child.kill = () => false
      ;(session as unknown as { killChild: () => void }).killChild = () => undefined
    }
    const { rootPid, grandchildPid } = readTreePids(treeFile)
    try {
      const first = await session.closeSession({ timeoutMs: 500 })
      expect(first).toMatchObject({
        outcome: 'timeout',
        scope: 'session',
        confirmed: false,
        mechanism: 'session_close',
        processExited: false
      })
      expect(first.descendants).not.toBe('released')
      expect(first.detail).toMatch(/session\/close.*confirmed|confirmed.*session\/close/i)
      expect(isConfirmedStop(first)).toBe(false)
      expect(mustHoldResourcesForRunStop(first)).toBe(true)
      expect(isPidAlive(rootPid)).toBe(true)

      // 已缓存 nativeCloseConfirmed 的重复 closeSession 也不能在进程未退出时虚报 released
      const second = await session.closeSession({ timeoutMs: 500 })
      expect(second).toMatchObject({
        confirmed: false,
        mechanism: 'session_close',
        processExited: false
      })
      expect(second.descendants).not.toBe('released')
      expect(isConfirmedStop(second)).toBe(false)
      expect(mustHoldResourcesForRunStop(second)).toBe(true)
    } finally {
      // 外部清理顽固进程树，验证句柄之后能复核为真实退出
      for (const pid of [rootPid, grandchildPid]) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // ignore
        }
      }
      await waitForPidGone(rootPid)
    }

    const afterKill = await session.closeSession({ timeoutMs: 500 })
    expect(afterKill.processExited).toBe(true)
    expect(afterKill.confirmed).toBe(true)
    expect(isConfirmedStop(afterKill)).toBe(true)
  }, 30_000)
})
