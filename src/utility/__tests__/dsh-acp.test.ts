import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DshAcpSession,
  resolveDshModelValue,
  runDshAcp,
  type AcpMcpServer
} from '../runtime/dsh-acp-client'
import { setDshCredentialTransportForTest } from '../runtime/dsh-credentials'
import {
  BUNDLED_DSH_VERSION,
  bundledDshWarmMarkerPath,
  dshPlatformKey
} from '../runtime/dsh-runtime'
import {
  captureRequests,
  cleanupAgentDirs,
  commandFor,
  makeAgentScript,
  PREAMBLE,
  readCapturedRequests
} from './acp-agent-mock'

const MODEL_OPTION = {
  id: 'model',
  category: 'model',
  currentValue: '["deepseek-official","deepseek-v4-flash"]',
  options: [
    {
      group: 'deepseek-official',
      name: 'DeepSeek',
      options: [
        { value: '["deepseek-official","deepseek-flash"]', name: 'deepseek-flash' },
        { value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' },
        { value: '["deepseek-official","deepseek-v4-pro"]', name: 'deepseek-v4-pro' }
      ]
    },
    {
      group: 'openrouter',
      name: 'OpenRouter',
      options: [{ value: '["openrouter","deepseek-v4-flash"]', name: 'deepseek-v4-flash' }]
    }
  ]
}

const EFFORT_OPTION = {
  id: 'reasoning_effort',
  category: 'thought_level',
  currentValue: '',
  options: [
    { value: '', name: 'Provider default' },
    { value: 'low', name: 'Low' },
    { value: 'max', name: 'Max' }
  ]
}

const tempDirs: string[] = []

afterEach(() => {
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

describe('resolveDshModelValue', () => {
  it('accepts a tuple as-is and converts provider/model', () => {
    const option = MODEL_OPTION as never
    expect(resolveDshModelValue('["deepseek-official","deepseek-v4-flash"]', option).value).toBe(
      '["deepseek-official","deepseek-v4-flash"]'
    )
    expect(resolveDshModelValue('deepseek-official/deepseek-v4-pro', option).value).toBe(
      '["deepseek-official","deepseek-v4-pro"]'
    )
  })

  it('resolves a bare name only when unambiguous', () => {
    const option = MODEL_OPTION as never
    expect(resolveDshModelValue('deepseek-v4-pro', option).value).toBe(
      '["deepseek-official","deepseek-v4-pro"]'
    )
    // 两个 provider 都叫 deepseek-v4-flash
    expect(() => resolveDshModelValue('deepseek-v4-flash', option)).toThrow(/多个同名模型/)
    expect(() => resolveDshModelValue('nope', option)).toThrow(/没有列出模型/)
  })
})

describe('DshAcpSession fallback model', () => {
  // 账号路由：宿主目录的默认模型在这里。不带模型的 DSH 会话会落到要 API Key 的 deepseek-official 路由
  const ACCOUNT_MODEL_OPTION = {
    ...MODEL_OPTION,
    options: [
      ...MODEL_OPTION.options,
      {
        group: 'deepseek-account',
        name: 'DeepSeek Account',
        options: [{ value: '["deepseek-account","deepseek-flash"]', name: 'deepseek-flash' }]
      }
    ]
  }

  function agentListing(modelOption: unknown, capturePath: string) {
    return commandFor(
      makeAgentScript(`${PREAMBLE}
${captureRequests(capturePath, ['session/set_config_option', 'session/set_model'])}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  __captureRequest(msg)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-fallback', configOptions: [${JSON.stringify(modelOption)}] } })
  } else if (msg.method === 'session/set_config_option') {
    send({ id: msg.id, result: { configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    chunk('ok')
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
process.on('SIGTERM', () => process.exit(0))
`)
    )
  }

  function modelRequests(capturePath: string) {
    return readCapturedRequests(capturePath).filter(
      (request) => request.method === 'session/set_model' || request.params.configId === 'model'
    )
  }

  async function startWith(
    options: { modelOverride?: string | null; fallbackModel?: string | null },
    modelOption: unknown = ACCOUNT_MODEL_OPTION
  ) {
    const capture = join(makeTempDir('dsh-fallback-'), 'requests.jsonl')
    const logPath = join(makeTempDir('dsh-log-'), 'fallback.log')
    const session = new DshAcpSession({
      workDir: tmpdir(),
      logPath,
      commandOverride: agentListing(modelOption, capture),
      ...options
    })
    return { session, capture, logPath }
  }

  it("delivers the host catalog's default model when none is requested and the session lists it", async () => {
    const { session, capture } = await startWith({})
    try {
      const started = await session.start()
      // API Key 路由被下发，并记为实际使用的模型
      expect(started.modelUsed).toBe('deepseek-official/deepseek-flash')
      expect(modelRequests(capture)).toContainEqual({
        method: 'session/set_config_option',
        params: {
          sessionId: 'sess-fallback',
          configId: 'model',
          value: '["deepseek-official","deepseek-flash"]'
        }
      })
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('keeps the CLI default when the session does not list the fallback model', async () => {
    const accountOnlyModelOption = {
      ...MODEL_OPTION,
      options: [
        {
          group: 'deepseek-account',
          name: 'DeepSeek Account',
          options: [{ value: '["deepseek-account","deepseek-flash"]', name: 'deepseek-flash' }]
        }
      ]
    }
    const { session, capture, logPath } = await startWith({}, accountOnlyModelOption)
    try {
      const started = await session.start()
      expect(started.modelUsed).toBeNull()
      expect(modelRequests(capture)).toEqual([])
      expect(readFileSync(logPath, 'utf-8')).toContain(
        'does not list the fallback model deepseek-official/deepseek-flash'
      )
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('lets the caller opt out with fallbackModel: null', async () => {
    const { session, capture } = await startWith({ fallbackModel: null })
    try {
      const started = await session.start()
      expect(started.modelUsed).toBeNull()
      expect(modelRequests(capture)).toEqual([])
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('an explicit model wins over the fallback', async () => {
    const { session, capture } = await startWith({ modelOverride: 'openrouter/deepseek-v4-flash' })
    try {
      const started = await session.start()
      expect(started.modelUsed).toBe('openrouter/deepseek-v4-flash')
      expect(modelRequests(capture)).toEqual([
        {
          method: 'session/set_config_option',
          params: {
            sessionId: 'sess-fallback',
            configId: 'model',
            value: '["openrouter","deepseek-v4-flash"]'
          }
        }
      ])
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('still fails when an explicit model is not listed', async () => {
    const { session } = await startWith({ modelOverride: 'deepseek-account/nope' })
    try {
      await expect(session.start()).rejects.toThrow(/没有列出模型/)
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)
})

describe('runDshAcp', () => {
  it('runs initialize → session/new → set_config_option → session/prompt and joins chunk text', async () => {
    const script = makeAgentScript(`${PREAMBLE}
const frames = []
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  frames.push(msg.method + (msg.method === 'session/set_config_option' ? ':' + msg.params.configId + '=' + msg.params.value : ''))
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-1', configOptions: [${JSON.stringify(MODEL_OPTION)}, ${JSON.stringify(EFFORT_OPTION)}] } })
  } else if (msg.method === 'session/set_config_option') {
    send({ id: msg.id, result: { configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    chunk('{"ok":')
    chunk('true}')
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
process.on('SIGTERM', () => process.exit(0))
`)

    const logPath = join(makeTempDir('dsh-log-'), 'run.log')
    const result = await runDshAcp({
      prompt: 'return json',
      workDir: tmpdir(),
      modelOverride: 'deepseek-official/deepseek-v4-pro',
      effort: 'max',
      timeoutMs: 15_000,
      logPath,
      commandOverride: commandFor(script)
    })

    expect(result.text).toBe('{"ok":true}')
    expect(result.modelUsed).toBe('deepseek-official/deepseek-v4-pro')
    const log = readFileSync(logPath, 'utf-8')
    expect(log).toContain('runtime=cli_dsh')
    expect(log).toContain('session/set_config_option')
  }, 30_000)

  it('reports modelUsed as unknown when the session never advertised a way to deliver the requested model', async () => {
    const script = makeAgentScript(`${PREAMBLE}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-no-model', configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`)
    const logPath = join(makeTempDir('dsh-log-'), 'run.log')
    const session = new DshAcpSession({
      runtimeId: 'cli_dsh',
      workDir: makeTempDir('dsh-no-model-'),
      modelOverride: 'deepseek-official/deepseek-v4-pro',
      logPath,
      commandOverride: commandFor(script)
    })

    try {
      const started = await session.start()
      expect(started.sessionId).toBe('sess-no-model')
      // 请求的模型没有真正下发（Agent 沿用自身默认值）：实际模型对宿主未知
      expect(started.modelUsed).toBeNull()
      expect(readFileSync(logPath, 'utf-8')).toContain('modelUsed stays unknown')
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('forwards caller-provided mcpServers to its internal session/new and keeps [] by default', async () => {
    const script = makeAgentScript(`${PREAMBLE}
let received = null
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    received = msg.params.mcpServers
    send({ id: msg.id, result: { sessionId: 'sess-run-mcp', configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    chunk(JSON.stringify(received))
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`)
    // 锁定 ACP SDK 1.4.0 要求 stdio 的 args/env 与 http 的 headers 必填（缺字段会被 vecSkipError 静默丢弃）
    const mcpServers: AcpMcpServer[] = [
      {
        name: 'tk-money-stdio',
        command: process.execPath,
        args: ['tk-money-mcp-server.mjs', '--stdio'],
        env: [{ name: 'TK_MONEY_RUN_ID', value: 'run-1' }]
      },
      {
        type: 'http',
        name: 'tk-money-http',
        url: 'http://127.0.0.1:43119/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer test-token' }]
      }
    ]
    const withMcp = await runDshAcp({
      prompt: 'return mcp',
      workDir: tmpdir(),
      timeoutMs: 15_000,
      logPath: join(makeTempDir('dsh-log-'), 'run-mcp.log'),
      commandOverride: commandFor(script),
      mcpServers
    })
    expect(JSON.parse(withMcp.text)).toEqual(mcpServers)

    const withoutMcp = await runDshAcp({
      prompt: 'return mcp',
      workDir: tmpdir(),
      timeoutMs: 15_000,
      logPath: join(makeTempDir('dsh-log-'), 'run-default.log'),
      commandOverride: commandFor(script)
    })
    expect(JSON.parse(withoutMcp.text)).toEqual([])
  }, 30_000)

  it('answers a permission request with cancelled instead of hanging', async () => {
    const script = makeAgentScript(`${PREAMBLE}
let promptId = null
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-1', configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    promptId = msg.id
    send({ id: 900, method: 'session/request_permission', params: { sessionId: 'sess-1', toolCall: { toolCallId: 't1' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } })
  } else if (msg.id === 900) {
    chunk(JSON.stringify({ outcome: msg.result?.outcome ?? null }))
    send({ id: promptId, result: { stopReason: 'end_turn' } })
  }
})
`)

    const logPath = join(makeTempDir('dsh-log-'), 'run.log')
    const result = await runDshAcp({
      prompt: 'return json',
      workDir: tmpdir(),
      timeoutMs: 15_000,
      logPath,
      commandOverride: commandFor(script)
    })

    expect(result.text).toContain('"outcome":"cancelled"')
  }, 30_000)
})

describe('DshAcpSession bundled cold start, warm marker and provisioned credentials', () => {
  it('injects only allowlisted provisioned credentials, keeps isolated env, logs cold start, and marks the bundled runtime warm', async () => {
    const dataDir = makeTempDir('dsh-warm-data-')
    const logPath = join(makeTempDir('dsh-log-'), 'cold-env.log')
    const secondLogPath = join(makeTempDir('dsh-log-'), 'warm-env.log')
    const script = makeAgentScript(`${PREAMBLE}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-env', configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    chunk(JSON.stringify({
      keyOk: process.env.DEEPSEEK_API_KEY === 'provisioned-test-key',
      hostSecret: process.env.OPENAI_API_KEY ?? null,
      dshHome: process.env.DSH_HOME ?? null
    }))
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
process.on('SIGTERM', () => process.exit(0))
`)
    setDshCredentialTransportForTest(async () => ({
      DEEPSEEK_API_KEY: 'provisioned-test-key',
      OPENAI_API_KEY: 'must-not-pass'
    }))
    vi.stubEnv('OPENAI_API_KEY', 'host-openai-secret')
    vi.stubEnv('DEEPSEEK_API_KEY', 'host-deepseek-secret')
    const bundledCommand = {
      ...commandFor(script),
      envPolicy: 'isolated' as const,
      dshSource: 'bundled' as const,
      env: {
        DSH_HOME: join(dataDir, 'dsh', 'home'),
        DSH_AGENTS_HOME: join(dataDir, 'dsh', 'agents')
      }
    }
    const session = new DshAcpSession({
      runtimeId: 'cli_dsh',
      workDir: tmpdir(),
      logPath,
      commandOverride: bundledCommand,
      dataDir
    })
    try {
      await session.start()
      const result = await session.prompt('env', { timeoutMs: 10_000 })
      expect(JSON.parse(result.text)).toEqual({
        keyOk: true,
        hostSecret: null,
        dshHome: join(dataDir, 'dsh', 'home')
      })
      const markerPath = bundledDshWarmMarkerPath({ dataDir })
      expect(existsSync(markerPath)).toBe(true)
      expect(JSON.parse(readFileSync(markerPath, 'utf-8'))).toMatchObject({
        schemaVersion: 1,
        version: BUNDLED_DSH_VERSION,
        platform: dshPlatformKey()
      })
      const log = readFileSync(logPath, 'utf-8')
      expect(log).toContain('coldStart=true timeoutMs=120000')
      expect(log).toContain('credentialKeys=DEEPSEEK_API_KEY')
      expect(log).toContain('initialize ok')
      expect(log).toContain('session ready')
      expect(log).not.toContain('provisioned-test-key')
      expect(log).not.toContain('host-deepseek-secret')
    } finally {
      session.close()
    }

    // 第二次启动命中预热标记：回到默认 30s 时限，不再按冷启动处理
    const warmSession = new DshAcpSession({
      runtimeId: 'cli_dsh',
      workDir: tmpdir(),
      logPath: secondLogPath,
      commandOverride: bundledCommand,
      dataDir
    })
    try {
      await warmSession.start()
      const warmLog = readFileSync(secondLogPath, 'utf-8')
      expect(warmLog).toContain('coldStart=false timeoutMs=30000')
    } finally {
      warmSession.close()
    }
  }, 30_000)
})

describe('DshAcpSession stop semantics', () => {
  it('times out with TimeoutError after sending session/cancel and never treats an unsettled remote turn as idle', async () => {
    const capture = join(makeTempDir('dsh-stop-capture-'), 'requests.jsonl')
    const script = makeAgentScript(`${PREAMBLE}
${captureRequests(capture, ['session/prompt', 'session/cancel', 'session/close'])}
let prompts = 0
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  __captureRequest(msg)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-timeout', configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    prompts++
    if (prompts === 1) chunk('partial')
    else send({ id: msg.id, result: { stopReason: 'end_turn' } })
  } else if (msg.method === 'session/cancel') {
    // 故意不结算第一个 prompt：本地超时不能当作远端已空闲
  } else if (msg.method === 'session/close') {
    send({ id: msg.id, result: {} })
  }
})
process.on('SIGTERM', () => process.exit(0))
`)

    const session = new DshAcpSession({
      workDir: tmpdir(),
      logPath: join(makeTempDir('dsh-log-'), 'timeout.log'),
      commandOverride: commandFor(script)
    })
    try {
      await session.start()
      const firstError = await session
        .prompt('first', { timeoutMs: 150 })
        .then(() => null, (error: unknown) => error as Error)
      expect(firstError?.name).toBe('TimeoutError')
      expect(session.getStopDiagnostic()).toMatchObject({
        outcome: 'timeout',
        confirmed: false,
        scope: 'root_turn',
        mechanism: 'turn_cancel'
      })

      await new Promise((resolve) => setTimeout(resolve, 80))
      const captured = readCapturedRequests(capture)
      expect(
        captured.some(
          (request) =>
            request.method === 'session/cancel' && request.params.sessionId === 'sess-timeout'
        )
      ).toBe(true)
      expect(captured.filter((request) => request.method === 'session/prompt')).toHaveLength(1)

      // 远端第一回合还没结算：下一条 prompt 不能当作空闲，有界等待后如实报 unknown
      const secondError = await session
        .prompt('second', { timeoutMs: 100 })
        .then(() => null, (error: unknown) => error as Error)
      expect(secondError?.name).toBe('StopUnknownError')
      expect(readCapturedRequests(capture).filter((request) => request.method === 'session/prompt')).toHaveLength(1)
    } finally {
      await session.closeSession({ timeoutMs: 1_000 })
    }
  }, 30_000)

  it('closeSession sends native session/close with sessionId and only reports released descendants after peer confirmation', async () => {
    const capture = join(makeTempDir('dsh-close-capture-'), 'requests.jsonl')
    const script = makeAgentScript(`${PREAMBLE}
${captureRequests(capture, ['session/close'])}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  __captureRequest(msg)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-close', configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    chunk('ok')
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  } else if (msg.method === 'session/close') {
    send({ id: msg.id, result: {} })
  }
})
process.on('SIGTERM', () => process.exit(0))
`)

    const session = new DshAcpSession({
      workDir: tmpdir(),
      logPath: join(makeTempDir('dsh-log-'), 'close.log'),
      commandOverride: commandFor(script)
    })
    await session.start()
    const reply = await session.prompt('hello', { timeoutMs: 10_000 })
    expect(reply.text).toBe('ok')

    const stop = await session.closeSession({ timeoutMs: 1_500 })
    expect(stop).toMatchObject({
      outcome: 'stopped',
      scope: 'session',
      confirmed: true,
      mechanism: 'session_close',
      descendants: 'released',
      processExited: true
    })
    const captured = readCapturedRequests(capture)
    expect(captured).toContainEqual({
      method: 'session/close',
      params: { sessionId: 'sess-close' }
    })
  }, 30_000)

  it('closeSession takes the process-tree snapshot in the background before recycling the process', async () => {
    const script = makeAgentScript(`${PREAMBLE}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-bg-snapshot', configOptions: [] } })
  } else if (msg.method === 'session/close') {
    send({ id: msg.id, result: {} })
  }
})
process.on('SIGTERM', () => process.exit(0))
`)

    let prepared = 0
    class ObservedSession extends DshAcpSession {
      // 只验证调用时机：注入一份完整的快照，不依赖本机的 PowerShell 枚举
      override async prepareStopTreeSnapshot(): Promise<void> {
        prepared += 1
        this['stopTreeSnapshot'] = {
          rootPid: this['child']?.pid ?? 0,
          pids: [this['child']?.pid ?? 0],
          complete: true
        }
      }
    }
    const session = new ObservedSession({
      workDir: tmpdir(),
      logPath: join(makeTempDir('dsh-log-'), 'bg-snapshot.log'),
      commandOverride: commandFor(script)
    })
    await session.start()

    const stop = await session.closeSession({ timeoutMs: 1_500 })

    // 快照在回收进程之前拍了一次；close()/killChild() 里有快照就不再同步枚举
    expect(prepared).toBe(1)
    expect(session['stopTreeSnapshot']).toMatchObject({ complete: true })
    expect(stop).toMatchObject({
      outcome: 'stopped',
      scope: 'session',
      confirmed: true,
      mechanism: 'session_close',
      descendants: 'released'
    })
  }, 30_000)

  it('closeSession times out honestly when the peer ignores session/close and still recycles the host-owned process', async () => {
    const capture = join(makeTempDir('dsh-close-timeout-capture-'), 'requests.jsonl')
    const script = makeAgentScript(`${PREAMBLE}
${captureRequests(capture, ['session/close'])}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  __captureRequest(msg)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-close-timeout', configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  } else if (msg.method === 'session/close') {
    // 故意不回应：不能把进程回收冒充成原生关闭确认
  }
})
process.on('SIGTERM', () => process.exit(0))
`)

    const session = new DshAcpSession({
      workDir: tmpdir(),
      logPath: join(makeTempDir('dsh-log-'), 'close-timeout.log'),
      commandOverride: commandFor(script)
    })
    await session.start()
    await session.prompt('hello', { timeoutMs: 10_000 })

    const stop = await session.closeSession({ timeoutMs: 150 })
    expect(stop).toMatchObject({
      outcome: 'timeout',
      scope: 'session',
      confirmed: false,
      mechanism: 'session_close',
      processExited: true
    })
    expect(stop.detail).toContain('session/close timed out')
    expect(readCapturedRequests(capture)).toContainEqual({
      method: 'session/close',
      params: { sessionId: 'sess-close-timeout' }
    })
  }, 30_000)
})
