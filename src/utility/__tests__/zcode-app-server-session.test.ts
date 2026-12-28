import { writeFakeZcodeAppServer } from './helpers/fake-zcode-app-server'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ZCodeAppServerSession,
  ZCODE_APP_SERVER_SESSION_ADAPTER_VERSION,
  zcodeAppServerSessionCapabilitySnapshot
} from '../agent-session/zcode-app-server-session'
import { sessionSupportsTurnCancel } from '../agent-session/session-capabilities'
import { createAgentDriverCapabilitySnapshot } from '../../shared/agent-capabilities'
import { isTimeoutStopError } from '../agent-session/stop-result'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-zcode-app-server-'))
  dirs.push(dir)
  return dir
}


function options(dir: string, script: string, extra: Record<string, unknown> = {}) {
  return {
    runtimeId: 'cli_zcode' as const,
    workDir: dir,
    logPath: join(dir, 'session.log'),
    providerEnvOverride: null,
    ...extra,
    commandOverride: {
      executable: process.execPath,
      prefixArgs: [script],
      resolvedPath: script,
      ...(extra.env ? { env: extra.env as Record<string, string> } : {})
    }
  }
}

const sessions: ZCodeAppServerSession[] = []

function trackSession(session: ZCodeAppServerSession): ZCodeAppServerSession {
  sessions.push(session)
  return session
}

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    try {
      session.close()
    } catch {
      // 已关闭的会话忽略
    }
    try {
      await session.waitForExitConfirmed(3_000)
    } catch {
      // 等待退出失败仍继续清理目录
    }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

describe('ZCodeAppServerSession', () => {
  it('does not submit an already cancelled turn or reuse stale history/terminal events', async () => {
    const dir = tempDir()
    const session = trackSession(new ZCodeAppServerSession(options(dir, writeFakeZcodeAppServer(dir), {
      env: { CAPTURE_FILE: join(dir, 'rpc-calls.jsonl') }
    })))
    await session.start()
    await expect(session.prompt('pre', { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' })
    expect(readCapturedMethods(dir).map(m => m.method)).not.toContain('session/send')
    expect((await session.prompt('first')).text).toBe('OK')
    expect((await session.prompt('SECOND')).text).toBe('NEW')
    session.close()
  })

  it('creates a native session, sends content, streams text and reads the completed turn', async () => {
    const dir = tempDir()
    const session = trackSession(new ZCodeAppServerSession(options(dir, writeFakeZcodeAppServer(dir))))
    const started = await session.start()
    expect(started.sessionId).toBe('sess-fake')
    const result = await session.prompt('请只回复 OK')
    expect(result.stopReason).toBe('completed')
    expect(result.text).toBe('OK')
    session.close()
    expect(await session.waitForExitConfirmed(3_000)).toBe(true)
  })

  it('resumes an existing native session instead of creating a replacement', async () => {
    const dir = tempDir()
    const session = trackSession(new ZCodeAppServerSession(options(dir, writeFakeZcodeAppServer(dir), {
      sessionPersistence: 'persistent',
      resumeSessionId: 'sess-resume'
    })))
    expect((await session.start()).sessionId).toBe('sess-resume')
    session.close()
  })

  it('ephemeral 忽略旧原生会话并在本地关闭时请求 session/close', async () => {
    const dir = tempDir()
    const script = writeFakeZcodeAppServer(dir)
    const session = trackSession(new ZCodeAppServerSession(options(dir, script, {
      sessionPersistence: 'ephemeral',
      resumeSessionId: 'sess-old-native',
      env: { CAPTURE_FILE: join(dir, 'rpc-calls.jsonl') }
    })))
    expect((await session.start()).sessionId).toBe('sess-fake')
    const methods = readCapturedMethods(dir).map((entry) => entry.method)
    expect(methods).toContain('session/create')
    expect(methods).not.toContain('session/resume')
    session.close()
    expect(await session.waitForExitConfirmed(3_000)).toBe(true)
    expect(readFileSync(join(dir, 'session.log'), 'utf-8')).toContain('ephemeral session/close requested')
  })

  it('fails before prompting when the registry has no available models', async () => {
    const dir = tempDir()
    const session = trackSession(new ZCodeAppServerSession(options(dir, writeFakeZcodeAppServer(dir), {
      env: { FAKE_EMPTY: '1' }
    })))
    await expect(session.start()).rejects.toThrow(/zcode login bigmodel/)
    session.close()
  })

  it('surfaces the protocol terminal error for a failed turn', async () => {
    const dir = tempDir()
    const session = trackSession(new ZCodeAppServerSession(options(dir, writeFakeZcodeAppServer(dir))))
    await session.start()
    await expect(session.prompt('FAIL')).rejects.toThrow(/Select a model before sending a message/)
    session.close()
  })

  function readCapturedMethods(dir: string): Array<{ method: string; params: Record<string, unknown> }> {
    const file = join(dir, 'rpc-calls.jsonl')
    return readFileSync(file, 'utf-8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  }

  it('capabilities 与 capabilityPassport 同源，cancel.turn 声明 unverified 且与机械 supportsTurnCancel 一致', () => {
    const dir = tempDir()
    const session = trackSession(new ZCodeAppServerSession(options(dir, writeFakeZcodeAppServer(dir))))
    expect(session.supportsTurnCancel).toBe(true)
    expect(session.capabilities).toEqual({ streams: true, structuredOutput: false })
    expect(session.capabilityPassport).toEqual(zcodeAppServerSessionCapabilitySnapshot())
    expect(session.capabilityPassport.adapterVersion).toBe(ZCODE_APP_SERVER_SESSION_ADAPTER_VERSION)
    const cancelClaim = session.capabilityPassport.claims.find((c) => c.key === 'cancel.turn')
    expect(cancelClaim).toMatchObject({ key: 'cancel.turn', state: 'unverified', scope: 'root_turn' })
    expect(sessionSupportsTurnCancel(session.supportsTurnCancel, session.capabilityPassport)).toBe(true)
    const unsupportedPassport = createAgentDriverCapabilitySnapshot({
      runtimeId: 'cli_zcode',
      adapterVersion: session.capabilityPassport.adapterVersion,
      claims: [{ key: 'cancel.turn', state: 'unsupported' }]
    })
    expect(sessionSupportsTurnCancel(session.supportsTurnCancel, unsupportedPassport)).toBe(false)
  })

  it('用户取消真实发送 session/stop 并等确认，诊断 confirmed=true，业务层可归一为 cancelled', async () => {
    const dir = tempDir()
    const script = writeFakeZcodeAppServer(dir)
    const session = trackSession(new ZCodeAppServerSession(options(dir, script, { env: { CAPTURE_FILE: join(dir, 'rpc-calls.jsonl') } })))
    await session.start()
    const controller = new AbortController()
    const running = session.prompt('HANG 等待取消', { signal: controller.signal, timeoutMs: 5_000 })
    const expectReject = expect(running).rejects.toMatchObject({ name: 'AbortError' })
    setTimeout(() => controller.abort(), 50)
    await expectReject
    expect(session.getStopDiagnostic()).toMatchObject({
      outcome: 'cancelled',
      confirmed: true,
      scope: 'root_turn',
      mechanism: 'turn_cancel',
      descendants: 'not_verified'
    })
    const methods = readCapturedMethods(dir).map((m) => m.method)
    expect(methods).toContain('session/stop')
    session.close()
  })

  it('取消时 session/stop 明确失败：停止未确认，诊断 outcome=failed confirmed=false，不虚报已取消', async () => {
    const dir = tempDir()
    const script = writeFakeZcodeAppServer(dir)
    const session = trackSession(new ZCodeAppServerSession(options(dir, script, {
      env: { CAPTURE_FILE: join(dir, 'rpc-calls.jsonl'), FAKE_STOP_FAIL: '1' }
    })))
    await session.start()
    const controller = new AbortController()
    const running = session.prompt('HANG 等待取消', { signal: controller.signal, timeoutMs: 5_000 })
    const expectReject = expect(running).rejects.toMatchObject({ name: 'AbortError' })
    setTimeout(() => controller.abort(), 50)
    await expectReject
    expect(session.getStopDiagnostic()).toMatchObject({
      outcome: 'failed',
      confirmed: false,
      scope: 'root_turn',
      mechanism: 'turn_cancel'
    })
    session.close()
  })

  it('回合超时同样发送 session/stop，但保持 TimeoutError 与 timeout/未确认诊断，不误报 cancelled', async () => {
    const dir = tempDir()
    const script = writeFakeZcodeAppServer(dir)
    const session = trackSession(new ZCodeAppServerSession(options(dir, script, { env: { CAPTURE_FILE: join(dir, 'rpc-calls.jsonl') } })))
    await session.start()
    await expect(session.prompt('HANG 超时回合', { timeoutMs: 100 })).rejects.toSatisfy((err: unknown) => isTimeoutStopError(err))
    expect(session.getStopDiagnostic()).toMatchObject({
      outcome: 'timeout',
      confirmed: false,
      scope: 'root_turn',
      mechanism: 'turn_cancel'
    })
    const stopCalls = readCapturedMethods(dir).filter((m) => m.method === 'session/stop')
    expect(stopCalls).toHaveLength(1)
    session.close()
  })

  it('session/resume 失败回退 session/create，旧 nativeSessionId 不污染新会话；本地 close 不发 session/close', async () => {
    const dir = tempDir()
    const script = writeFakeZcodeAppServer(dir)
    const session = trackSession(new ZCodeAppServerSession(options(dir, script, {
      sessionPersistence: 'persistent',
      resumeSessionId: 'sess-missing',
      env: { CAPTURE_FILE: join(dir, 'rpc-calls.jsonl'), FAKE_NEW_ID: '1' }
    })))
    const started = await session.start()
    expect(started.sessionId).toBe('sess-created-fallback')
    expect(session.sessionId).toBe('sess-created-fallback')
    const calls = readCapturedMethods(dir)
    expect(calls.map((m) => m.method)).toEqual([
      'session/resume',
      'session/create',
      'session/setModel',
      'session/setThoughtLevel'
    ])
    expect(calls[0]?.params.sessionId).toBe('sess-missing')
    expect((calls[1]?.params.model as { modelId?: string } | undefined)?.modelId).toBe(session.modelSelection.modelId)
    expect((calls[2]?.params.model as { options?: { reasoningLevel?: string } } | undefined)?.options?.reasoningLevel).toBe('max')
    expect(calls[3]?.params.thoughtLevel).toBe('max')
    expect(readFileSync(join(dir, 'session.log'), 'utf-8')).toContain('falling back to session/create')

    session.close()
    await session.waitForExitConfirmed(3_000)
    expect(readCapturedMethods(dir).map((m) => m.method)).not.toContain('session/close')
  })

  it('显式 closeSession 发送 session/close 并返回已确认的原生会话关闭结果', async () => {
    const dir = tempDir()
    const script = writeFakeZcodeAppServer(dir)
    const session = trackSession(new ZCodeAppServerSession(options(dir, script, { env: { CAPTURE_FILE: join(dir, 'rpc-calls.jsonl') } })))
    await session.start()
    const result = await session.closeSession({ timeoutMs: 5_000 })
    expect(result).toMatchObject({
      outcome: 'stopped',
      scope: 'session',
      confirmed: true,
      mechanism: 'session_close',
      processExited: true
    })
    expect(readCapturedMethods(dir).map((m) => m.method)).toContain('session/close')
  })
})

describe('ZCode 驱动工厂与 AgentSessionService 取消集成（P4）', () => {
  it('createSessionDriver / sessionAdapterVersion 与 cli_zcode descriptor 同源', async () => {
    const { createSessionDriver, sessionAdapterVersion, sessionDriverSupportsAdeMcp } = await import('../agent-session/driver-factory')
    const { isSessionDriverRuntime } = await import('../../shared/runtime-descriptors')
    const dir = tempDir()
    const driver = createSessionDriver('cli_zcode', { workDir: dir, logPath: join(dir, 'factory.log') })
    try {
      expect(driver).toBeInstanceOf(ZCodeAppServerSession)
      expect(sessionAdapterVersion('cli_zcode')).toBe(ZCODE_APP_SERVER_SESSION_ADAPTER_VERSION)
      expect(driver.capabilityPassport?.adapterVersion).toBe(sessionAdapterVersion('cli_zcode'))
      expect(sessionDriverSupportsAdeMcp('cli_zcode')).toBe(false)
      expect(isSessionDriverRuntime('cli_zcode')).toBe(true)
    } finally {
      driver.close()
      await driver.waitForExit(2_000)
    }
  })

  it('业务 service.cancelTurn 对 ZCodeAppServerSession 返回 true，真发 session/stop 并收敛为 cancelled', async () => {
    const { AgentSessionService } = await import('../agent-session/service')
    const { AdeStore } = await import('../db/store')
    const dir = tempDir()
    const script = writeFakeZcodeAppServer(dir)
    const captureFile = join(dir, 'rpc-calls.jsonl')
    const store = new AdeStore(':memory:')
    const service = new AgentSessionService(store, {
      dataDir: dir,
      mcpEnabled: false,
      createSession: (driverOptions) =>
        new ZCodeAppServerSession({
          ...driverOptions,
          runtimeId: 'cli_zcode',
          providerEnvOverride: null,
          commandOverride: {
            executable: process.execPath,
            prefixArgs: [script],
            resolvedPath: script,
            env: { CAPTURE_FILE: captureFile }
          }
        })
    })
    try {
      const projectId = store.createProject({ name: 'ZCode 取消集成', category: 'SaaS' }).id
      const opened = await service.open({ projectId, agentRole: 'research', runtimeId: 'cli_zcode' })
      expect(service.getStopCapabilities(opened.id)).toMatchObject({
        legacyTurnCancel: true,
        rootTurnCancelScope: 'root_turn',
        cancelTurn: { state: 'unverified' },
        descendantsStopAvailable: false
      })

      const sending = service.send(opened.id, 'HANG 等待服务取消', { timeoutMs: 5_000 })
      const deadline = Date.now() + 3_000
      for (;;) {
        const content = readFileSync(captureFile, 'utf-8')
        if (content.includes('"method":"session/send"')) break
        if (Date.now() > deadline) throw new Error('session/send not received by fake app-server')
        await new Promise((r) => setTimeout(r, 20))
      }
      expect(service.cancelTurn(opened.id)).toBe(true)
      const result = await sending
      expect(result.stopReason).toBe('cancelled')
      const methods = readFileSync(captureFile, 'utf-8').trim().split('\n').map((line) => JSON.parse(line).method)
      expect(methods).toContain('session/stop')
    } finally {
      await service.closeAllAndWait(3_000)
      store.close()
    }
  }, 20_000)
})
