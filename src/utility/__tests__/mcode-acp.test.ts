import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createSessionDriver } from '../agent-session/driver-factory'
import {
  ACP_LAUNCH_PROFILES,
  DshAcpSession,
  type DshSessionEvent
} from '../runtime/dsh-acp-client'
import { cleanupAgentDirs, commandFor, makeAgentScript, PREAMBLE } from './acp-agent-mock'

const tempDirs: string[] = []

afterEach(() => {
  cleanupAgentDirs()
  for (const dir of tempDirs.splice(0)) {
    // Windows 上子进程退出可能滞后于 close()（尤其测试超时被中断时），给目录删除足够的重试窗口
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/** mcode 的 initialize 应答，形状照 2026-12-13 本机实测 */
const MCODE_INIT_RESULT =
  '{ protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: \'minimax-code\', title: \'MiniMax Code\', version: \'0.8.8\' } }'

describe('DshAcpSession (cli_mcode)', () => {
  it('launches mcode with `acp`, sends set_config_option only for advertised options, and maps usage', async () => {
    const script = makeAgentScript(`${PREAMBLE}
const frames = []
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: ${MCODE_INIT_RESULT} })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'mvs-1', modes: { currentModeId: 'default' }, models: { currentModelId: 'minimax/MiniMax-M3.1-Flash', availableModels: [{ modelId: 'minimax/MiniMax-M4', name: 'M4' }] }, configOptions: [{ id: 'permissionMode', name: 'Permission mode' }, { id: 'model', name: 'Model' }, { id: 'thinkingEffort', name: 'Thinking effort', options: [{ group: 'reasoning', name: 'Reasoning', options: [{ value: 'high', name: 'High' }] }, { value: 'low', name: 'Low' }] }] } })
  } else if (msg.method === 'session/set_config_option') {
    frames.push(msg.method + ':' + msg.params.configId + '=' + msg.params.value)
    send({ id: msg.id, result: {} })
  } else if (msg.method === 'session/prompt') {
    chunk(JSON.stringify({ argv: process.argv.slice(2), frames }))
    send({ id: msg.id, result: { stopReason: 'end_turn', usage: { totalTokens: 321, inputTokens: 210, outputTokens: 111, cachedReadTokens: 180 } } })
  }
})
process.on('SIGTERM', () => process.exit(0))
`)

    const dir = makeTempDir('mcode-acp-')
    const logPath = join(dir, 'run.log')
    const session = new DshAcpSession({
      runtimeId: 'cli_mcode',
      workDir: dir,
      modelOverride: 'minimax/MiniMax-M4',
      effort: 'high',
      logPath,
      commandOverride: commandFor(script)
    })

    try {
      const started = await session.start()
      expect(started.sessionId).toBe('mvs-1')
      expect(started.modelUsed).toBe('minimax/MiniMax-M4')

      const result = await session.prompt('hi', { timeoutMs: 15_000 })
      const payload = JSON.parse(result.text) as { argv: string[]; frames: string[] }
      // mcode 的启动参数是 `acp`，不是 DSH 的 `--profile acp`
      expect(payload.argv).toEqual(['acp'])
      // 模型值原样下发（不走 DSH 的 provider/model tuple）；嵌套宣告的 thinkingEffort 拍平后命中才下发
      expect(payload.frames).toEqual([
        'session/set_config_option:model=minimax/MiniMax-M4',
        'session/set_config_option:thinkingEffort=high'
      ])
      expect(result.stopReason).toBe('end_turn')
      // prompt 结果的 usage 映射成 AgentTurnUsage（cachedReadTokens → cachedInputTokens）
      expect(result.usage).toEqual({
        inputTokens: 210,
        cachedInputTokens: 180,
        outputTokens: 111,
        totalTokens: 321,
        source: 'root_turn',
        coverage: 'complete',
        costUsd: null,
        costStatus: 'unknown'
      })
      // 日志里的 runtime= 写实际的运行时
      expect(readFileSync(logPath, 'utf-8')).toContain('runtime=cli_mcode')
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('skips model and effort with a log line when the session does not advertise them', async () => {
    const script = makeAgentScript(`${PREAMBLE}
const setCalls = []
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: ${MCODE_INIT_RESULT} })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'mvs-2', configOptions: [{ id: 'permissionMode', name: 'Permission mode' }] } })
  } else if (msg.method === 'session/set_config_option') {
    setCalls.push(msg.params.configId)
    send({ id: msg.id, result: {} })
  } else if (msg.method === 'session/prompt') {
    chunk(JSON.stringify({ setCalls }))
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`)

    const dir = makeTempDir('mcode-acp-skip-')
    const logPath = join(dir, 'run.log')
    const session = new DshAcpSession({
      runtimeId: 'cli_mcode',
      workDir: dir,
      modelOverride: 'minimax/MiniMax-M4',
      effort: 'high',
      logPath,
      commandOverride: commandFor(script)
    })

    try {
      // 未宣告对应选项：跳过且不报错
      const started = await session.start()
      expect(started.sessionId).toBe('mvs-2')
      // 请求的模型没有真正下发：实际模型对宿主未知，不能把请求值当成已生效的模型
      expect(started.modelUsed).toBeNull()
      const result = await session.prompt('hi', { timeoutMs: 15_000 })
      expect(JSON.parse(result.text)).toEqual({ setCalls: [] })
      const log = readFileSync(logPath, 'utf-8')
      expect(log).toContain('did not advertise a model option')
      expect(log).toContain('did not advertise an effort option')
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('sends the model even without a value list but holds effort back when the value is not offered', async () => {
    const script = makeAgentScript(`${PREAMBLE}
const setCalls = []
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: ${MCODE_INIT_RESULT} })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'mvs-3', configOptions: [{ id: 'model', name: 'Model' }, { id: 'thinkingEffort', name: 'Thinking effort', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }] }] } })
  } else if (msg.method === 'session/set_config_option') {
    setCalls.push(msg.params.configId + '=' + msg.params.value)
    send({ id: msg.id, result: {} })
  } else if (msg.method === 'session/prompt') {
    chunk(JSON.stringify({ setCalls }))
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`)

    const dir = makeTempDir('mcode-acp-effort-')
    const session = new DshAcpSession({
      runtimeId: 'cli_mcode',
      workDir: dir,
      modelOverride: 'minimax/MiniMax-M4',
      effort: 'high',
      logPath: join(dir, 'run.log'),
      commandOverride: commandFor(script)
    })

    try {
      await session.start()
      const result = await session.prompt('hi', { timeoutMs: 15_000 })
      expect(JSON.parse(result.text)).toEqual({ setCalls: ['model=minimax/MiniMax-M4'] })
      const log = readFileSync(join(dir, 'run.log'), 'utf-8')
      expect(log).toContain('not offered')
      expect(log).toContain('offered: low, medium')
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('maps agent_thought_chunk to thought events and emits submitted → thinking → writing per turn', async () => {
    const script = makeAgentScript(`${PREAMBLE}
const thoughtChunk = (text) => send({ method: 'session/update', params: { sessionId: SESSION_ID, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } } } })
const toolCall = (id) => send({ method: 'session/update', params: { sessionId: SESSION_ID, update: { sessionUpdate: 'tool_call', toolCallId: id, title: 'Read file', status: 'pending' } } })
let prompts = 0
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: ${MCODE_INIT_RESULT} })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'mvs-4', configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    prompts++
    thoughtChunk('先想一想 ' + prompts)
    if (prompts === 1) {
      chunk('第一回合正文')
    } else {
      toolCall('call-' + prompts)
    }
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`)

    const dir = makeTempDir('mcode-acp-status-')
    const events: DshSessionEvent[] = []
    const session = new DshAcpSession({
      runtimeId: 'cli_mcode',
      workDir: dir,
      logPath: join(dir, 'run.log'),
      onEvent: (event) => events.push(event),
      commandOverride: commandFor(script)
    })

    try {
      await session.start()
      const first = await session.prompt('one', { timeoutMs: 15_000 })
      expect(first.text).toBe('第一回合正文')
      const second = await session.prompt('two', { timeoutMs: 15_000 })
      // 第二回合只有思考和一个 tool_call，没有正文
      expect(second.text).toBe('')

      const thoughts = events.filter((event) => event.type === 'thought')
      expect(thoughts).toHaveLength(2)
      expect(events.some((event) => event.type === 'tool')).toBe(true)
      // 每个回合各自重新判断：submitted → thinking → writing × 2（第二回合的 writing 由 tool_call 触发）
      const stages: string[] = []
      for (const event of events) {
        if (event.type === 'status') stages.push(event.stage)
      }
      expect(stages).toEqual([
        'submitted',
        'thinking',
        'writing',
        'submitted',
        'thinking',
        'writing'
      ])
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('emits a usage event for usage_update and leaves result usage null without prompt usage', async () => {
    const script = makeAgentScript(`${PREAMBLE}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: ${MCODE_INIT_RESULT} })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'mvs-5', configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: SESSION_ID, update: { sessionUpdate: 'usage_update', used: 1200, size: 204800, cost: { amount: 0.02, currency: 'CNY' } } } })
    chunk('done')
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`)

    const dir = makeTempDir('mcode-acp-usage-')
    const events: DshSessionEvent[] = []
    const session = new DshAcpSession({
      runtimeId: 'cli_mcode',
      workDir: dir,
      logPath: join(dir, 'run.log'),
      onEvent: (event) => events.push(event),
      commandOverride: commandFor(script)
    })

    try {
      await session.start()
      const result = await session.prompt('hi', { timeoutMs: 15_000 })
      const usageEvents: Record<string, unknown>[] = []
      for (const event of events) {
        if (event.type === 'usage') usageEvents.push(event.usage)
      }
      // usage_update 原样成为 usage 事件
      expect(usageEvents).toHaveLength(1)
      expect(usageEvents[0]).toEqual({
        sessionUpdate: 'usage_update',
        used: 1200,
        size: 204800,
        cost: { amount: 0.02, currency: 'CNY' }
      })
      // session/prompt 结果没带 usage：返回值里是 null
      expect(result.usage).toBeNull()
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('passes turn events to the per-turn onEvent and survives a throwing consumer', async () => {
    const script = makeAgentScript(`${PREAMBLE}
let prompts = 0
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: ${MCODE_INIT_RESULT} })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'mvs-6', configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    prompts++
    chunk('回合正文 ' + prompts)
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`)

    const dir = makeTempDir('mcode-acp-onevent-')
    const ctorEvents: DshSessionEvent[] = []
    const session = new DshAcpSession({
      runtimeId: 'cli_mcode',
      workDir: dir,
      logPath: join(dir, 'run.log'),
      onEvent: (event) => ctorEvents.push(event),
      commandOverride: commandFor(script)
    })

    try {
      await session.start()
      const turnEvents: string[] = []
      const first = await session.prompt('one', {
        timeoutMs: 15_000,
        onEvent: (event) => {
          turnEvents.push(event.type)
          throw new Error('consumer boom')
        }
      })
      // 消费者抛错没有打断回合，本回合 onEvent 收到了全部事件
      expect(first.text).toBe('回合正文 1')
      expect(turnEvents).toContain('status')
      expect(turnEvents).toContain('text')
      expect(turnEvents).toContain('turn-end')

      // 构造时的 onEvent 与回合的并存，两回合都收得到
      const second = await session.prompt('two', { timeoutMs: 15_000 })
      expect(second.text).toBe('回合正文 2')
      expect(ctorEvents.filter((event) => event.type === 'turn-end')).toHaveLength(2)
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('reads native session title via session/list and returns null when missing or failed', async () => {
    const script = makeAgentScript(`${PREAMBLE}
let listCount = 0
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: ${MCODE_INIT_RESULT} })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'mvs-title-1', configOptions: [] } })
  } else if (msg.method === 'session/list') {
    listCount++
    if (listCount === 1) {
      send({
        id: msg.id,
        result: {
          sessions: [
            { sessionId: 'mvs-other', cwd: '/tmp', title: '别的话题' },
            { sessionId: 'mvs-title-1', cwd: '/tmp', title: '  东南亚童鞋选品思路  ' }
          ]
        }
      })
    } else if (listCount === 2) {
      send({ id: msg.id, result: { sessions: [{ sessionId: 'mvs-other', title: '无匹配' }] } })
    } else {
      send({ id: msg.id, error: { code: -32601, message: 'Method not found' } })
    }
  }
})
`)

    const dir = makeTempDir('mcode-acp-title-')
    const session = new DshAcpSession({
      runtimeId: 'cli_mcode',
      workDir: dir,
      logPath: join(dir, 'run.log'),
      commandOverride: commandFor(script)
    })

    try {
      await session.start()
      expect(await session.readNativeTitle(5_000)).toBe('东南亚童鞋选品思路')
      expect(await session.readNativeTitle(5_000)).toBeNull()
      expect(await session.readNativeTitle(5_000)).toBeNull()
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)
})

describe('ACP launch profiles', () => {
  it('maps cli_dsh to `--profile acp` and cli_mcode to `acp`', () => {
    expect(ACP_LAUNCH_PROFILES.cli_dsh.resolveId).toBe('cli_dsh')
    expect(ACP_LAUNCH_PROFILES.cli_dsh.extraArgs).toEqual(['--profile', 'acp'])
    expect(ACP_LAUNCH_PROFILES.cli_dsh.missingMessage).toContain('dsh')
    expect(ACP_LAUNCH_PROFILES.cli_mcode.resolveId).toBe('cli_mcode')
    expect(ACP_LAUNCH_PROFILES.cli_mcode.extraArgs).toEqual(['acp'])
    expect(ACP_LAUNCH_PROFILES.cli_mcode.missingMessage).toContain('mcode')
  })
})

describe('createSessionDriver (cli_mcode)', () => {
  it('dispatches cli_mcode to the ACP driver with mcode launch args', async () => {
    const script = makeAgentScript(`${PREAMBLE}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: ${MCODE_INIT_RESULT} })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'mvs-7', configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    chunk(JSON.stringify(process.argv.slice(2)))
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`)

    const dir = makeTempDir('mcode-acp-factory-')
    const driver = createSessionDriver('cli_mcode', {
      workDir: dir,
      logPath: join(dir, 'run.log'),
      commandOverride: commandFor(script)
    })
    expect(driver).toBeInstanceOf(DshAcpSession)

    try {
      const started = await driver.start()
      expect(started.sessionId).toBe('mvs-7')
      const result = await driver.prompt('argv?', { timeoutMs: 15_000 })
      expect(JSON.parse(result.text)).toEqual(['acp'])
    } finally {
      driver.close()
      await driver.waitForExit()
    }
  }, 30_000)
})
