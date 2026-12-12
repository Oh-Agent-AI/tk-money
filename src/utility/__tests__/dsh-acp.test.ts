import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveDshModelValue, runDshAcp } from '../runtime/dsh-acp-client'

const MODEL_OPTION = {
  id: 'model',
  category: 'model',
  currentValue: '["deepseek-official","deepseek-v4-flash"]',
  options: [
    {
      group: 'deepseek-official',
      name: 'DeepSeek',
      options: [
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
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeAgentScript(body: string): string {
  const script = join(makeTempDir('dsh-acp-'), 'agent.mjs')
  writeFileSync(script, body, 'utf-8')
  return script
}

function commandFor(script: string): {
  executable: string
  prefixArgs: string[]
  resolvedPath: string
} {
  return { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
}

const PREAMBLE = `import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const chunk = (text, sessionId = 'sess-1') => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
`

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
  })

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
  })
})
