import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { RuntimeInfo } from '../../shared/contracts'
import { readAttachedEngineFailure } from '../../shared/engine-failure'
import { runStructuredCli, StructuredCliJsonError } from '../runtime/cli-runner'
import { CodexAppServerSession } from '../agent-session/legacy/codex-app-server-session'
import { AgentSessionService } from '../agent-session/service'
import type { AgentSessionHandle, AgentPromptOptions, AgentPromptResult } from '../agent-session/session-handle'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import { runTaskExecutor } from '../executor/task-executor'
import { TaskRuntimeUnavailable } from '../members/task-runtime'
import { genericDocumentExecution } from '../../shared/execution'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'

const cacheStub: { snapshot: { probedAt: string; runtimes: RuntimeInfo[] } | null } = { snapshot: null }

vi.mock('../runtime/cli-detector', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtime/cli-detector')>()
  return {
    ...actual,
    getCachedRuntimeDetection: vi.fn(() => cacheStub.snapshot)
  }
})

const tempDirs: string[] = []
const tempFiles: string[] = []

afterEach(() => {
  cacheStub.snapshot = null
  for (const file of tempFiles.splice(0)) {
    try {
      rmSync(file, { force: true })
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const OutputSchema = z.object({ title: z.string() })
const OutputJsonSchema = {
  type: 'object',
  properties: { title: { type: 'string' } },
  required: ['title'],
  additionalProperties: false
}

function cliReq(
  dir: string,
  script: string | null,
  overrides: Partial<Parameters<typeof runStructuredCli>[0]> = {}
) {
  return {
    runtimeId: 'cli_codex' as const,
    prompt: 'hello',
    jsonSchema: OutputJsonSchema,
    zodSchema: OutputSchema,
    workDir: dir,
    logPath: join(dir, 'run.log'),
    timeoutMs: 20_000,
    ...(script ? { commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script } } : {}),
    ...overrides
  }
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
    throw new Error('expected promise to reject')
  } catch (err) {
    return err
  }
}

describe('cli-runner 错误挂接 EngineFailure（保留 name 与 message）', () => {
  it('超时：TimeoutError + attached timeout（retryable=true, runtime 正确）', async () => {
    const dir = makeTempDir('cli-f-timeout-')
    const script = join(dir, 'hang.cjs')
    writeFileSync(script, `process.stdin.resume(); setInterval(() => {}, 1000)`)
    const err = await captureError(runStructuredCli(cliReq(dir, script, { timeoutMs: 300 })))
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).name).toBe('TimeoutError')
    expect((err as Error).message).toContain('timed out after 300ms')
    const failure = readAttachedEngineFailure(err)
    expect(failure).toMatchObject({
      kind: 'timeout',
      retryable: true,
      runtime: 'cli_codex',
      source: 'cli_runner'
    })
  }, 30_000)

  it('外部取消：AbortError + attached cancelled（retryable=false）', async () => {
    const dir = makeTempDir('cli-f-abort-')
    const script = join(dir, 'hang.cjs')
    writeFileSync(script, `process.stdin.resume(); setInterval(() => {}, 1000)`)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 400)
    try {
      const err = await captureError(
        runStructuredCli(cliReq(dir, script, { signal: controller.signal, timeoutMs: 15_000 }))
      )
      expect(err).toBeInstanceOf(Error)
      expect((err as Error).name).toBe('AbortError')
      const failure = readAttachedEngineFailure(err)
      expect(failure).toMatchObject({ kind: 'cancelled', retryable: false, runtime: 'cli_codex', source: 'cli_runner' })
    } finally {
      clearTimeout(timer)
    }
  }, 30_000)

  it('启动前 signal 已 aborted：AbortError 带 cancelled failure', async () => {
    const dir = makeTempDir('cli-f-preabort-')
    const controller = new AbortController()
    controller.abort()
    const err = await captureError(
      runStructuredCli(
        cliReq(dir, null, {
          signal: controller.signal,
          commandOverride: { executable: process.execPath, prefixArgs: [], resolvedPath: process.execPath }
        })
      )
    )
    expect((err as Error).name).toBe('AbortError')
    expect(readAttachedEngineFailure(err)).toMatchObject({ kind: 'cancelled', retryable: false })
  })

  it('spawn ENOENT：原 error code ENOENT 保留，attached engine_not_installed', async () => {
    const dir = makeTempDir('cli-f-enoent-')
    const missing = join(dir, 'definitely-missing-binary-xyz')
    const err = await captureError(
      runStructuredCli(
        cliReq(dir, null, {
          runtimeId: 'cli_agy',
          commandOverride: { executable: missing, prefixArgs: [], resolvedPath: missing }
        })
      )
    )
    expect((err as NodeJS.ErrnoException).code).toBe('ENOENT')
    expect(readAttachedEngineFailure(err)).toMatchObject({
      kind: 'engine_not_installed',
      retryable: false,
      runtime: 'cli_agy',
      source: 'cli_runner',
      code: 'ENOENT'
    })
  })

  it('Codex 非零退出额度事件：codexQuotaExceededError 挂 quota_exhausted（retryable=false）', async () => {
    const dir = makeTempDir('cli-f-quota-')
    const script = join(dir, 'quota.cjs')
    writeFileSync(
      script,
      `process.stdin.resume()
       console.log(JSON.stringify({ type: 'turn.failed', error: { message: "You've hit your usage limit. Resets in 5h" } }))
       process.exitCode = 1`
    )
    const err = await captureError(runStructuredCli(cliReq(dir, script)))
    const failure = readAttachedEngineFailure(err)
    expect(failure).toMatchObject({ kind: 'quota_exhausted', retryable: false, runtime: 'cli_codex', source: 'cli_runner' })
    expect(failure?.retryAfterMs ?? null).toBeNull()
    expect((err as Error).message).toContain('Codex 账号额度已用完')
  }, 30_000)

  it('非零退出通用错误：先判 stderr 文案（401 → auth_required；无特征 → agent_execution_failed）', async () => {
    const dir = makeTempDir('cli-f-exit-')
    const authScript = join(dir, 'auth.cjs')
    writeFileSync(authScript, `console.error('401 Unauthorized: token expired'); process.exitCode = 7`)
    const authErr = await captureError(runStructuredCli(cliReq(dir, authScript)))
    expect(readAttachedEngineFailure(authErr)).toMatchObject({ kind: 'auth_required', retryable: false })

    const plainScript = join(dir, 'plain.cjs')
    writeFileSync(plainScript, `console.error('some opaque worker crash'); process.exitCode = 3`)
    const plainErr = await captureError(runStructuredCli(cliReq(dir, plainScript)))
    expect(readAttachedEngineFailure(plainErr)).toMatchObject({ kind: 'agent_execution_failed', runtime: 'cli_codex' })
  }, 40_000)

  it('Zod 校验失败：ZodError name 保留，attached schema_incompatible（retryable=true, code=ZodError）', async () => {
    const dir = makeTempDir('cli-f-zod-')
    const script = join(dir, 'badjson.cjs')
    writeFileSync(
      script,
      `const fs = require('node:fs');
       const idx = process.argv.indexOf('-o');
       if (idx >= 0) fs.writeFileSync(process.argv[idx + 1], JSON.stringify({ title: 123 }));
       console.log(JSON.stringify({ type: 'turn.completed' }))`
    )
    const err = await captureError(runStructuredCli(cliReq(dir, script)))
    expect(err).toBeInstanceOf(z.ZodError)
    const failure = readAttachedEngineFailure(err)
    expect(failure).toMatchObject({ kind: 'schema_incompatible', retryable: true, code: 'ZodError' })
  }, 30_000)

  it('输出非 JSON：StructuredCliJsonError 实例与 name 保留，attached schema_incompatible', async () => {
    const dir = makeTempDir('cli-f-notjson-')
    const script = join(dir, 'notjson.cjs')
    writeFileSync(script, `process.stdin.resume(); process.stdout.write('plain non json text\\n'); process.exitCode = 0`)
    const err = await captureError(runStructuredCli(cliReq(dir, script)))
    expect(err).toBeInstanceOf(StructuredCliJsonError)
    expect(readAttachedEngineFailure(err)).toMatchObject({
      kind: 'schema_incompatible',
      retryable: true,
      code: 'StructuredCliJsonError'
    })
  }, 30_000)
})

// ==================== Codex app-server 会话车道 ====================

const SESSION_PREAMBLE = `import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const THREAD_ID = 'thread-p2'
const HANDSHAKE = (msg) => send({ id: msg.id, result: { userAgent: 'tk-money/0.180.0 (Windows 10.0.26300; x86_64) xterm-256color (tk-money; 1)' } })
const HANDLE = (fn) => rl.on('line', (line) => { const msg = JSON.parse(line); fn(msg) })
`

async function startFakeCodexSession(dir: string, body: string): Promise<CodexAppServerSession> {
  const script = join(dir, 'app-server.mjs')
  writeFileSync(script, `${SESSION_PREAMBLE}\n${body}\n`, 'utf-8')
  const session = new CodexAppServerSession({
    workDir: dir,
    logPath: join(dir, 'session.log'),
    commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
  })
  await session.start()
  return session
}

const BASE_SERVER = `
HANDLE((msg) => {
  if (msg.method === 'initialize') HANDSHAKE(msg)
  else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: THREAD_ID } } })
  else if (msg.method === 'turn/start') {
    const turnId = 'turn-' + Math.random().toString(36).slice(2, 7)
    send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } })
    onTurn(msg, turnId)
  }
})
`

describe('codex-app-server-session 挂接 EngineFailure（source=codex_session）', () => {
  it('turn/completed failed 额度错误：quota_exhausted（retryable=false）且原 message 含中文提示', async () => {
    const dir = makeTempDir('codex-s-quota-')
    const session = await startFakeCodexSession(
      dir,
      BASE_SERVER.replace('onTurn(msg, turnId)', `
    send({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'failed', error: { message: 'You’ve hit your usage limit. Resets in 12h' } } } })
    return`)
    )
    try {
      const err = await captureError(session.prompt('写文案', { timeoutMs: 10_000 }))
      expect((err as Error).message).toContain('Codex 账号额度已用完')
      expect(readAttachedEngineFailure(err)).toMatchObject({
        kind: 'quota_exhausted',
        retryable: false,
        runtime: 'cli_codex',
        source: 'codex_session'
      })
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('error(willRetry=false) Invalid schema → schema_incompatible；模型不存在 → model_unavailable', async () => {
    // 用显式 turn 序列分别测 schema 与模型不存在（避免闭包外部变量不可见）
    const dir2 = makeTempDir('codex-s-two-')
    const script = join(dir2, 'app-server.mjs')
    writeFileSync(
      script,
      `${SESSION_PREAMBLE}
let turns = 0
HANDLE((msg) => {
  if (msg.method === 'initialize') HANDSHAKE(msg)
  else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: THREAD_ID } } })
  else if (msg.method === 'turn/start') {
    turns += 1
    const turnId = 'turn-' + turns
    send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } })
    if (turns === 1) {
      send({ method: 'error', params: { threadId: THREAD_ID, turnId, error: { message: "Invalid schema for response_format: missing additionalProperties" }, willRetry: false } })
    } else {
      send({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'failed', error: { message: 'model_not_found: model "gpt-9-x" does not exist' } } } })
    }
  }
})`,
      'utf-8'
    )
    const s2 = new CodexAppServerSession({
      workDir: dir2,
      logPath: join(dir2, 'session.log'),
      commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
    })
    try {
      await s2.start()
      const err1 = await captureError(s2.prompt('第一次', { timeoutMs: 10_000 }))
      expect(readAttachedEngineFailure(err1)).toMatchObject({ kind: 'schema_incompatible', runtime: 'cli_codex', source: 'codex_session' })
      const err2 = await captureError(s2.prompt('第二次', { timeoutMs: 10_000 }))
      expect(readAttachedEngineFailure(err2)).toMatchObject({ kind: 'model_unavailable', runtime: 'cli_codex', source: 'codex_session' })
    } finally {
      s2.close()
      await s2.waitForExit()
    }
  }, 30_000)

  it('turn/start JSON-RPC error 响应：401 → auth_required；取消 → cancelled；超时 → timeout', async () => {
    const dir = makeTempDir('codex-s-rpc-')
    const script = join(dir, 'app-server.mjs')
    writeFileSync(
      script,
      `${SESSION_PREAMBLE}
let turns = 0
HANDLE((msg) => {
  if (msg.method === 'initialize') HANDSHAKE(msg)
  else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: THREAD_ID } } })
  else if (msg.method === 'turn/interrupt') send({ id: msg.id, result: {} })
  else if (msg.method === 'turn/start') {
    turns += 1
    if (turns === 1) {
      send({ id: msg.id, error: { code: -32001, message: '401 Unauthorized: token expired' } })
      return
    }
    const turnId = 'turn-' + turns
    send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } })
  }
})`,
      'utf-8'
    )
    const s = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'session.log'),
      commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
    })
    try {
      await s.start()
      const authErr = await captureError(s.prompt('认证测试', { timeoutMs: 10_000 }))
      expect(readAttachedEngineFailure(authErr)).toMatchObject({ kind: 'auth_required', retryable: false, source: 'codex_session' })

      const timeoutErr = await captureError(s.prompt('超时测试', { timeoutMs: 300 }))
      expect((timeoutErr as Error).name).toBe('TimeoutError')
      expect(readAttachedEngineFailure(timeoutErr)).toMatchObject({ kind: 'timeout', retryable: true, source: 'codex_session' })

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 200)
      try {
        const cancelErr = await captureError(s.prompt('取消测试', { timeoutMs: 10_000, signal: controller.signal }))
        expect((cancelErr as Error).name).toBe('AbortError')
        expect(readAttachedEngineFailure(cancelErr)).toMatchObject({ kind: 'cancelled', retryable: false, source: 'codex_session' })
      } finally {
        clearTimeout(timer)
      }
    } finally {
      s.close()
      await s.waitForExit()
    }
  }, 30_000)
})

describe('task-executor 运行时不可用错误带 attached failure', () => {
  it('TaskRuntimeUnavailable 外层带 RUNTIME_UNAVAILABLE 与 attached failure，内部原因分别映射精确 kind', async () => {
    const cases: Array<{ note: string; authStatus: RuntimeInfo['authStatus']; kind: string }> = [
      { note: '管理员已停用该引擎连接', authStatus: 'unknown', kind: 'engine_unavailable' },
      { note: '未检测到已安装可执行程序', authStatus: 'unknown', kind: 'engine_not_installed' },
      { note: '缺少登录授权', authStatus: 'missing_auth', kind: 'auth_required' }
    ]
    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i]!
      cacheStub.snapshot = {
        probedAt: '2026-12-27T00:00:00.000Z',
        runtimes: [
          {
            id: 'cli_codex',
            label: 'Codex',
            category: 'brain',
            available: false,
            version: null,
            resolvedPath: null,
            supportsNativeVideo: false,
            supportsStructuredSchema: false,
            supportsMediaGen: false,
            supportsCancel: true,
            authStatus: c.authStatus,
            note: c.note,
            lastRealRun: null
          }
        ]
      }
      const dir = makeTempDir(`task-exec-unavail-${i}-`)
      const store = new (await import('../db/store')).AdeStore(':memory:')
      try {
        const projectId = store.createProject({ name: '执行器不可用测试', category: '玩具' }).id
        const task = store.createTask({
          projectId,
          taskType: 'general',
          agentRole: 'creative',
          title: '写文案',
          execution: { ...genericDocumentExecution(), runtimeId: 'cli_codex' }
        })
        const err = await captureError(
          runTaskExecutor({
            store,
            taskId: task.id,
            dataDir: dir,
            guardrails: new GuardrailEngine(store, getToolSpec)
          })
        )
        expect(err).toBeInstanceOf(TaskRuntimeUnavailable)
        expect((err as Error).message).toContain('RUNTIME_UNAVAILABLE')
        expect(readAttachedEngineFailure(err)).toMatchObject({
          kind: c.kind,
          retryable: false,
          runtime: 'cli_codex'
        })
      } finally {
        store.close()
      }
    }
  }, 20_000)
})

describe('AgentSessionService 回合失败公共收口', () => {
  it('未挂接的 ACP/驱动普通 Error 经 service.send 冒泡时自动挂上精确 failure（不改 message/name）', async () => {
    const dir = makeTempDir('svc-funnel-')
    const store = new (await import('../db/store')).AdeStore(':memory:')
    const projectId = store.createProject({ name: '服务收口测试', category: '玩具', budgetDailyUsd: 50, budgetMonthlyUsd: 500 }).id
    const rawError = new Error('Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 9h')
    const fakeDriver: AgentSessionHandle = {
      capabilities: { streams: true, structuredOutput: true } as AgentSessionHandle['capabilities'],
      sessionId: 'native-svc-1',
      isClosed: false,
      async start() {
        return { sessionId: 'native-svc-1', modelUsed: null }
      },
      async prompt(_text: string, _options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
        throw rawError
      },
      close() {},
      async waitForExit() {}
    }
    const service = new AgentSessionService(store, {
      dataDir: dir,
      createSession: (_opts: SessionDriverOptions) => fakeDriver
    })
    try {
      const session = await service.open({ projectId, agentRole: 'creative', runtimeId: 'cli_agy', surface: 'bot' })
      const caught = await captureError(service.send(session.id, '写一句文案'))
      expect(caught).toBe(rawError)
      expect((caught as Error).message).toBe(rawError.message)
      expect(readAttachedEngineFailure(caught)).toMatchObject({
        kind: 'quota_exhausted',
        retryable: false,
        runtime: 'cli_agy',
        source: 'agent_session_service'
      })
    } finally {
      service.closeAll()
      store.close()
    }
  }, 20_000)
})
