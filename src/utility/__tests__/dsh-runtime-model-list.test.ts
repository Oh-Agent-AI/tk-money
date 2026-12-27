import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  captureRequests,
  cleanupAgentDirs,
  commandFor,
  makeAgentScript,
  PREAMBLE,
  readCapturedRequests
} from './acp-agent-mock'
import { DshAcpSession, explainDshAcpError, resolveDshModelValue } from '../runtime/dsh-acp-client'
import { setDshCredentialTransportForTest } from '../runtime/dsh-credentials'
import {
  listCatalogModels,
  listRuntimeModels,
  probeDshModelList,
  resetRuntimeModelListCacheForTest
} from '../runtime/model-list'

// 实测形状（DSH 桌面版 0.3.0-rc.3）：session/new 的 model 配置项只列出以下三条；
// 静态目录里的 deepseek-official/deepseek-flash 与 deepseek-official/deepseek-v4-pro 不在其中。
const REAL_PROBED_MODEL_OPTION = {
  id: 'model',
  category: 'model',
  currentValue: '["deepseek-official","deepseek-v4-flash"]',
  options: [
    {
      group: 'deepseek-official',
      name: 'DeepSeek',
      options: [{ value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' }]
    },
    {
      group: 'deepseek-account',
      name: 'DeepSeek Account',
      options: [
        { value: '["deepseek-account","deepseek-flash"]', name: 'deepseek-flash' },
        { value: '["deepseek-account","deepseek-v4-pro"]', name: 'deepseek-v4-pro' }
      ]
    }
  ]
}

const tempDirs: string[] = []

afterEach(() => {
  setDshCredentialTransportForTest(null)
  resetRuntimeModelListCacheForTest()
  cleanupAgentDirs()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function modelListScript(capture: string): string {
  return `${PREAMBLE}
${captureRequests(capture, ['session/new', 'session/set_config_option', 'session/prompt'])}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  __captureRequest(msg)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'native-probe', configOptions: [${JSON.stringify(REAL_PROBED_MODEL_OPTION)}] } })
  } else if (msg.method === 'session/set_config_option') {
    send({ id: msg.id, result: { configOptions: [] } })
  }
})
process.on('SIGTERM', () => process.exit(0))
`
}

function setupFake(prefix: string) {
  const dir = makeTempDir(prefix)
  const capture = join(dir, 'requests.jsonl')
  return {
    dir,
    capture,
    workDir: dir,
    logPath: join(dir, 'probe.log'),
    commandOverride: commandFor(makeAgentScript(modelListScript(capture)))
  }
}

describe('DSH 实测模型列表', () => {
  it('把 session/new 宣告的模型解析成 RuntimeModelOption[]，id 能直接交给 resolveDshModelValue', async () => {
    const fake = setupFake('dsh-model-probe-')
    const models = await probeDshModelList({
      commandOverride: fake.commandOverride,
      workDir: fake.workDir,
      logPath: fake.logPath,
      timeoutMs: 8_000
    })

    expect(models.map((model) => model.id)).toEqual([
      'deepseek-official/deepseek-v4-flash',
      'deepseek-account/deepseek-flash',
      'deepseek-account/deepseek-v4-pro'
    ])
    expect(models[0].label).toBe('DeepSeek V4 Flash（API Key）')
    expect(models[1].label).toBe('DeepSeek V4.1 Flash（账号）')
    expect(models[2].label).toBe('DeepSeek V4 Pro（账号）')

    // id 直接走 resolveDshModelValue 得到协议 wire 值，且就是 session/new 列出的那一条
    for (const model of models) {
      const resolved = resolveDshModelValue(model.id, REAL_PROBED_MODEL_OPTION as never)
      expect(resolved.value).toBe(JSON.stringify(model.id.split('/')))
    }

    // 探测只读列表，不下发 set_config_option（不会改 CLI 默认模型）
    const requests = readCapturedRequests(fake.capture)
    expect(requests.map((request) => request.method)).toContain('session/new')
    expect(requests.map((request) => request.method)).not.toContain('session/set_config_option')
  }, 20_000)

  it('listRuntimeModels 返回 probed 列表，10 分钟内命中缓存不重复拉起 DSH', async () => {
    const fake = setupFake('dsh-model-cache-')
    let clock = 1_000_000
    const options = {
      commandOverride: fake.commandOverride,
      workDir: fake.workDir,
      logPath: fake.logPath,
      timeoutMs: 8_000,
      now: () => clock
    }

    const first = await listRuntimeModels('cli_dsh', options)
    expect(first.runtimeId).toBe('cli_dsh')
    expect(first.source).toBe('probed')
    expect(first.error).toBeNull()
    expect(first.models.map((model) => model.id)).toEqual([
      'deepseek-official/deepseek-v4-flash',
      'deepseek-account/deepseek-flash',
      'deepseek-account/deepseek-v4-pro'
    ])

    clock += 5 * 60_000
    const second = await listRuntimeModels('cli_dsh', options)
    expect(second.source).toBe('probed')
    expect(second.models).toEqual(first.models)
    expect(
      readCapturedRequests(fake.capture).filter((request) => request.method === 'session/new')
    ).toHaveLength(1)

    clock += 10 * 60_000 + 1
    const third = await listRuntimeModels('cli_dsh', options)
    expect(third.source).toBe('probed')
    expect(
      readCapturedRequests(fake.capture).filter((request) => request.method === 'session/new')
    ).toHaveLength(2)
  }, 30_000)

  it('探测失败回退静态目录并带可读 error，不静默兜底', async () => {
    const dir = makeTempDir('dsh-model-fail-')
    const script = makeAgentScript(`${PREAMBLE}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, error: { code: -32000, message: 'boom: dsh handshake refused' } })
  }
})
process.on('SIGTERM', () => process.exit(0))
`)
    const result = await listRuntimeModels('cli_dsh', {
      commandOverride: commandFor(script),
      workDir: dir,
      logPath: join(dir, 'probe.log'),
      timeoutMs: 8_000
    })

    expect(result.source).toBe('catalog')
    expect(result.error).toContain('DSH 模型列表探测失败')
    expect(result.error).toContain('boom: dsh handshake refused')
    expect(result.models).toEqual(listCatalogModels('cli_dsh').models)
  }, 20_000)

  it('会话没有宣告模型选项时视为探测失败，回退目录并说明原因', async () => {
    const dir = makeTempDir('dsh-model-empty-')
    const script = makeAgentScript(`${PREAMBLE}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'native-empty', configOptions: [] } })
  }
})
process.on('SIGTERM', () => process.exit(0))
`)
    const result = await listRuntimeModels('cli_dsh', {
      commandOverride: commandFor(script),
      workDir: dir,
      logPath: join(dir, 'probe.log'),
      timeoutMs: 8_000
    })

    expect(result.source).toBe('catalog')
    expect(result.error).toContain('没有宣告任何可选模型')
    expect(result.models.length).toBeGreaterThan(0)
  }, 20_000)

  it('不探测的运行时（zcode/gemini）保持静态目录行为', async () => {
    for (const runtimeId of ['cli_zcode', 'cli_gemini'] as const) {
      const result = await listRuntimeModels(runtimeId)
      expect(result.source).toBe('catalog')
      expect(result.error).toBeNull()
      expect(result.models).toEqual(listCatalogModels(runtimeId).models)
    }
  })

  it('探测超时后报错并回收子进程', async () => {
    const dir = makeTempDir('dsh-model-timeout-')
    const pidFile = join(dir, 'agent.pid')
    const script = makeAgentScript(`import readline from 'node:readline'
import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
readline.createInterface({ input: process.stdin })
process.on('SIGTERM', () => process.exit(0))
`)
    const startedAt = Date.now()
    await expect(
      probeDshModelList({
        commandOverride: commandFor(script),
        workDir: dir,
        logPath: join(dir, 'probe.log'),
        timeoutMs: 400
      })
    ).rejects.toThrow(/探测超时/)
    expect(Date.now() - startedAt).toBeLessThan(8_000)

    const pid = Number(readFileSync(pidFile, 'utf-8').trim())
    expect(pid).toBeGreaterThan(0)
    const deadline = Date.now() + 2_000
    let alive = true
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0)
      } catch {
        alive = false
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(alive).toBe(false)
  }, 20_000)
})

describe('DSH ACP 错误文案', () => {
  const RAW_OFFICIAL =
    'Internal error: turn failed: llm-deepseek: no API key for provider route "deepseek-official"; store DEEPSEEK_API_KEY through the credentials service or export DEEPSEEK_API_KEY'

  it('把缺 API Key 的原始 internal error 翻成可操作提示并保留原始错误', () => {
    const mapped = explainDshAcpError(RAW_OFFICIAL)
    expect(mapped).toContain('deepseek-official')
    expect(mapped).toContain('DEEPSEEK_API_KEY')
    expect(mapped).toContain('设置 → 密钥')
    expect(mapped).toContain('deepseek-account')
    expect(mapped).toContain(RAW_OFFICIAL)
    // 幂等：已经改写过的文案不重复套娃
    expect(explainDshAcpError(mapped)).toBe(mapped)
  })

  it('账号路由缺凭据时提示登录账号或改选 API Key 路由', () => {
    const raw =
      'Internal error: turn failed: llm-deepseek: no API key for provider route "deepseek-account"; login first'
    const mapped = explainDshAcpError(raw)
    expect(mapped).toContain('登录')
    expect(mapped).toContain('deepseek-account')
    expect(mapped).toContain(raw)
  })

  it('无法识别的错误原样返回', () => {
    expect(explainDshAcpError('ECONNRESET')).toBe('ECONNRESET')
  })

  it('会话的 session/prompt 错误响应走可操作中文提示，并保留原始错误', async () => {
    const dir = makeTempDir('dsh-model-prompt-error-')
    const script = makeAgentScript(`${PREAMBLE}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'native-prompt-error', configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    send({ id: msg.id, error: { code: -32603, message: ${JSON.stringify(RAW_OFFICIAL)} } })
  }
})
process.on('SIGTERM', () => process.exit(0))
`)
    const session = new DshAcpSession({
      runtimeId: 'cli_dsh',
      workDir: dir,
      logPath: join(dir, 'session.log'),
      modelOverride: null,
      fallbackModel: null,
      effort: null,
      commandOverride: commandFor(script)
    })
    try {
      await session.start()
      await expect(session.prompt('hello')).rejects.toThrow(/缺少 API Key/)
      try {
        await session.prompt('hello')
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        expect(message).toContain('DEEPSEEK_API_KEY')
        expect(message).toContain(RAW_OFFICIAL)
      }
    } finally {
      session.close({ captureTree: false })
      await session.waitForExit(2_000)
    }
  }, 20_000)
})
