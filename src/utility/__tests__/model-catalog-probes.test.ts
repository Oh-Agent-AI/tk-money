import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  defaultAgentModelId,
  getAgentModelChoices
} from '../../shared/agent-model-catalog'
import type { RuntimeProviderId } from '../../shared/contracts'
import {
  cleanupAgentDirs,
  commandFor,
  makeAgentScript,
  PREAMBLE,
  readCapturedRequests
} from './acp-agent-mock'
import { parseAcpSessionModelDiscovery } from '../runtime/model-probes/acp-model-offers'
import { probeAcpModelList } from '../runtime/model-probes/acp-model-probe'
import {
  parseAgyModelsOutput,
  probeAgyModelsCli
} from '../runtime/model-probes/agy-models-probe'
import {
  CLAUDE_MODEL_LIST_ARGS,
  parseClaudeModelList,
  probeClaudeModelList
} from '../runtime/model-probes/claude-model-probe'
import {
  listCodexModelPages,
  parseCodexModelListPage,
  probeCodexModelList, readCodexAccountMetadata
} from '../runtime/model-probes/codex-model-probe'
import {
  listCatalogModels,
  listRuntimeModels,
  resetRuntimeModelListCacheForTest
} from '../runtime/model-list'

const tempDirs: string[] = []

afterEach(() => {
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

async function waitForPidsGone(pids: number[], timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (const pid of pids) {
    let alive = true
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0)
      } catch {
        alive = false
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
    expect(alive, `pid ${pid} should have exited`).toBe(false)
  }
}

function readPids(path: string): number[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf-8')
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((n) => Number.isInteger(n) && n > 0)
}

/** 本机 agy 1.6.4 实测输出（stdout 为 id<TAB>label；首行 Fetching... 在 stderr，不在 stdout） */
const AGY_1_6_4_REAL_STDOUT = `gemini-4-neon-high\tGemini Neon (High)
gemini-4-neon-xhigh\tGemini Neon (XHigh)
gemini-4-neon-medium\tGemini Neon (Medium)
gemini-4-neon-low\tGemini Neon (Low)
gemini-4-carbon-medium\tGemini Carbon (Medium)
gemini-4-carbon-high\tGemini Carbon (High)
gemini-4-carbon-low\tGemini Carbon (Low)
gemini-helium-high\tGemini Helium (High)
gemini-helium-xhigh\tGemini Helium (XHigh)
gemini-helium-medium\tGemini Helium (Medium)
gemini-helium-low\tGemini Helium (Low)
gemini-4-hydrogen-high\tGemini Hydrogen (High)
gemini-4-hydrogen-xhigh\tGemini Hydrogen (XHigh)
gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)
gemini-4-hydrogen-low\tGemini Hydrogen (Low)
gemini-pro-orchestrator-neon\tOrchestrator (Neon)
gemini-pro-orchestrator\tOrchestrator (Carbon)
claude-opus-5-5-low\tClaude Opus 5.5 (Low)
claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)
claude-opus-5-5-high\tClaude Opus 5.5 (High)
claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)
claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)
claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)
`

describe('Codex model/list 纯解析与分页', () => {
  it('兼容对象/字符串 effort、id/model 字段、default 标记与 serviceTiers，过滤 hidden 并容错缺字段', () => {
    const page = parseCodexModelListPage({
      nextCursor: '  cursor-2  ',
      data: [
        {
          id: 'm-1',
          model: 'm-1',
          displayName: 'Model One',
          description: 'desc',
          isDefault: true,
          supportedReasoningEfforts: [
            { reasoningEffort: 'low', description: 'Light' },
            'high',
            { reasoningEffort: 'low' },
            { bad: 1 }
          ],
          defaultReasoningEffort: 'low',
          serviceTiers: [{ id: 'priority', name: 'Fast' }, 'standard']
        },
        { model: 'm-2-from-model-field', default: true },
        { id: 'hidden-m', model: 'hidden-m', hidden: true },
        { label: 'no id at all' },
        null
      ]
    })
    expect(page.nextCursor).toBe('cursor-2')
    expect(page.malformed).toBe(false)
    expect(page.models).toHaveLength(2)
    expect(page.models[0]).toEqual({
      id: 'm-1',
      label: 'Model One',
      description: 'desc',
      isDefault: true,
      effortOptions: ['low', 'high'],
      defaultEffort: 'low',
      serviceTiers: ['priority', 'standard']
    })
    expect(page.models[1]).toEqual({
      id: 'm-2-from-model-field',
      label: 'm-2-from-model-field',
      isDefault: true
    })
  })

  it('支持 models 字段兜底；非对象或无数组字段标 malformed', () => {
    expect(parseCodexModelListPage({ models: [{ id: 'a' }] }).models.map((m) => m.id)).toEqual(['a'])
    expect(parseCodexModelListPage({ data: 'bad', nextCursor: 'x' })).toEqual({
      models: [],
      nextCursor: 'x',
      malformed: true
    })
    expect(parseCodexModelListPage(null).malformed).toBe(true)
  })

  it('按 cursor 分页并传 includeHidden:false，去重且支持 models 数组', async () => {
    const seenParams: Array<Record<string, unknown>> = []
    const listing = await listCodexModelPages(async (params) => {
      seenParams.push(params)
      if (seenParams.length === 1) {
        return { data: [{ id: 'a' }, { id: 'b' }], nextCursor: 'page-2' }
      }
      return { models: [{ id: 'b' }, { id: 'c' }], nextCursor: null }
    })
    expect(listing.models.map((m) => m.id)).toEqual(['a', 'b', 'c'])
    expect(listing.complete).toBe(true)
    expect(seenParams).toEqual([
      { limit: 100, includeHidden: false },
      { limit: 100, includeHidden: false, cursor: 'page-2' }
    ])
  })

  it('超过 20 页上限即停止并标 complete=false；游标重复时不死循环', async () => {
    let calls = 0
    const capped = await listCodexModelPages(async () => {
      calls += 1
      return { data: [{ id: `m-${calls}` }], nextCursor: `cursor-${calls + 1}` }
    })
    expect(calls).toBe(20)
    expect(capped.models).toHaveLength(20)
    expect(capped.complete).toBe(false)

    let loopCalls = 0
    const looped = await listCodexModelPages(async () => {
      loopCalls += 1
      return { data: [{ id: 'same' }], nextCursor: 'stuck-cursor' }
    })
    expect(loopCalls).toBe(2)
    expect(looped.models.map((m) => m.id)).toEqual(['same'])
    expect(looped.complete).toBe(false)
  })
})

describe('Codex app-server 假子进程通信与超时回收（夹具）', () => {
  it('spawn app-server → initialize → model/list 分页并回收子进程，下发 includeHidden:false', async () => {
    const dir = makeTempDir('codex-probe-fake-')
    const capture = join(dir, 'params.jsonl')
    const script = makeAgentScript(`import readline from 'node:readline'
import { appendFileSync } from 'node:fs'
if (!process.argv.slice(2).includes('app-server')) process.exit(97)
const rl = readline.createInterface({ input: process.stdin })
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { userAgent: 'codex/0.178.0' } })
  } else if (msg.method === 'model/list') {
    appendFileSync(${JSON.stringify(capture)}, JSON.stringify(msg.params) + '\\n')
    if (!msg.params.cursor) {
      send({ id: msg.id, result: { data: [
        { id: 'gpt-real-1', displayName: 'GPT Real 1', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }], serviceTiers: [{ id: 'priority' }] },
        { id: 'hidden-one', hidden: true }
      ], nextCursor: 'cursor-2' } })
    } else if (msg.params.cursor === 'cursor-2') {
      send({ id: msg.id, result: { data: [{ id: 'gpt-real-2', displayName: 'GPT Real 2' }], nextCursor: null } })
    } else {
      send({ id: msg.id, error: { code: -32602, message: 'unexpected cursor' } })
    }
  }
})
process.on('SIGTERM', () => process.exit(0))
`)
    const models = await probeCodexModelList({
      commandOverride: commandFor(script),
      workDir: dir,
      timeoutMs: 6_000
    })
    expect(models.map((m) => m.id)).toEqual(['gpt-real-1', 'gpt-real-2'])
    expect(models[0]).toMatchObject({
      label: 'GPT Real 1',
      isDefault: true,
      defaultEffort: 'medium',
      effortOptions: ['low', 'medium'],
      serviceTiers: ['priority']
    })

    const params = readFileSync(capture, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(params).toEqual([
      { limit: 100, includeHidden: false },
      { limit: 100, includeHidden: false, cursor: 'cursor-2' }
    ])
  }, 15_000)

  it('reads only a sanitized Codex account observation without creating a thread or refreshing login', async () => {
    const dir = makeTempDir('codex-account-probe-')
    const script = makeAgentScript(`${PREAMBLE}
rl.on('line', line => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') send({ id: msg.id, result: {} })
  else if (msg.method === 'account/read' && msg.params.refreshToken === false) {
    send({ id: msg.id, result: { account: { type: 'chatgpt', email: 'private@example.invalid' } } })
  } else if (msg.id != null) send({ id: msg.id, error: { code: -32601, message: 'unexpected RPC' } })
})
`)
    const account = await readCodexAccountMetadata({ commandOverride: commandFor(script), workDir: dir })
    expect(account).toEqual({
      accountPresent: true, authStatus: 'unknown', quotaStatus: 'unknown', checkedAt: expect.any(String)
    })
  }, 15_000)

  it('忽略 SIGTERM 的卡死 app-server 超时后被 SIGKILL 回收（pid 不存在）', async () => {
    const dir = makeTempDir('codex-probe-kill-')
    const pidFile = join(dir, 'child.pid')
    const script = makeAgentScript(`import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
process.stdin.resume()
process.on('SIGTERM', () => { /* 故意忽略 SIGTERM */ })
setInterval(() => {}, 60_000)
`)
    await expect(
      probeCodexModelList({
        commandOverride: commandFor(script),
        workDir: dir,
        timeoutMs: 350
      })
    ).rejects.toThrow(/超时/)

    const pid = Number(readFileSync(pidFile, 'utf-8').trim())
    expect(pid).toBeGreaterThan(0)
    await waitForPidsGone([pid])
  }, 10_000)
})

describe('Claude list_models 解析与假 CLI 探测（本机未安装，夹具非实测）', () => {
  const claudeFixture = {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: 'tk-money-model-discovery',
      response: {
        models: [
          {
            value: 'default',
            displayName: 'Default (recommended)',
            resolvedModel: 'claude-sonnet-5-5'
          },
          {
            value: 'sonnet',
            displayName: 'Claude Sonnet 5.5',
            description: 'Everyday tasks',
            supportsEffort: true,
            supportedEffortLevels: ['low', 'medium', 'high', 'max'],
            supportsFastMode: false,
            supportsAutoMode: true,
            resolvedModel: 'claude-sonnet-5-5'
          },
          {
            value: 'opus',
            displayName: 'Claude Opus 5.5',
            supportsEffort: true,
            supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
            supportsFastMode: true,
            resolvedModel: 'claude-opus-5-5'
          },
          {
            value: 'haiku',
            displayName: 'Claude Haiku 4.5',
            supportsEffort: false,
            supportsFastMode: false
          },
          { value: 'cc-update-required', displayName: 'Update Required', disabled: true }
        ]
      }
    }
  }

  it('解析 control_response：丢 disabled、default 不单独列出且标默认模型、resolvedModel 优先与别名去重、effort 透传', () => {
    const lines = [
      'not json',
      JSON.stringify({ type: 'system', subtype: 'init' }),
      '\u001b[32m' + JSON.stringify(claudeFixture)
    ].join('\n')
    const models = parseClaudeModelList(lines)
    const ids = models.map((m) => m.id)

    expect(ids).not.toContain('default')
    expect(ids).not.toContain('cc-update-required')
    expect(ids).toContain('claude-sonnet-5-5')
    expect(ids.filter((id) => id === 'claude-sonnet-5-5')).toHaveLength(1)
    // 别名 id 仅在尚未列出时作为单独可选别名保留，label 消歧
    expect(ids.filter((id) => id === 'sonnet')).toHaveLength(1)
    expect(ids).toContain('claude-opus-5-5')
    expect(ids).toContain('haiku')

    const sonnetResolved = models.find((m) => m.id === 'claude-sonnet-5-5')
    expect(sonnetResolved).toMatchObject({
      effortOptions: ['low', 'medium', 'high', 'max'],
      isDefault: true,
      resolvedModel: 'claude-sonnet-5-5',
      supportsAutoMode: true
    })
    const opusResolved = models.find((m) => m.id === 'claude-opus-5-5')
    expect(opusResolved).toMatchObject({
      effortOptions: ['low', 'medium', 'high', 'xhigh', 'max'],
      supportsFastMode: true
    })
    const haiku = models.find((m) => m.id === 'haiku')
    expect(haiku?.effortOptions).toEqual([])
  })

  it('非 success subtype 或空 models 返回空数组', () => {
    expect(parseClaudeModelList('')).toEqual([])
    expect(
      parseClaudeModelList(
        JSON.stringify({
          type: 'control_response',
          response: { subtype: 'error', error: 'unsupported subtype' }
        })
      )
    ).toEqual([])
  })

  it('按约定 argv 写 control_request 并关闭 stdin，成功返回 probed 且不含 disabled 项', async () => {
    const dir = makeTempDir('claude-fake-ok-')
    const capture = join(dir, 'stdin.txt')
    const script = makeAgentScript(`import { writeFileSync, appendFileSync } from 'node:fs'
const expected = ${JSON.stringify([...CLAUDE_MODEL_LIST_ARGS])}
const actual = process.argv.slice(2)
if (JSON.stringify(actual) !== JSON.stringify(expected)) {
  process.stderr.write('argv mismatch: ' + JSON.stringify(actual))
  process.exit(42)
}
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', () => {
  writeFileSync(${JSON.stringify(capture)}, input)
  const req = JSON.parse(input.trim())
  if (req.type !== 'control_request' || req.request?.subtype !== 'list_models') process.exit(43)
  process.stdout.write(JSON.stringify(${JSON.stringify(claudeFixture)}) + '\\n')
  process.exit(0)
})
`)
    const result = await listRuntimeModels('cli_claude', {
      commandOverride: commandFor(script),
      workDir: dir,
      force: true,
      timeoutMs: 5_000
    })
    expect(result.source).toBe('probed')
    expect(result.error).toBeNull()
    expect(result.models.some((m) => m.id === 'claude-sonnet-5-5' && m.isDefault)).toBe(true)
    expect(result.models.some((m) => m.id === 'cc-update-required')).toBe(false)
    expect(readFileSync(capture, 'utf-8').endsWith('\n')).toBe(true)
  }, 10_000)

  it.each([
    {
      name: '返回 error subtype 且 exit 0',
      body: `process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'error', error: 'unknown control subtype list_models' } }) + '\\n')`
    },
    {
      name: 'exit 0 但完全无模型输出',
      body: `process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init' }) + '\\n')`
    },
    {
      name: '非零退出并带 stderr',
      body: `process.stderr.write('boom claude not logged in\\n'); process.exit(3)`
    }
  ])('失败回退静态种子并带 error：$name', async ({ body }) => {
    const script = makeAgentScript(`
process.stdin.resume()
process.stdin.on('end', () => { ${body} })
setTimeout(() => process.exit(0), 50).unref?.()
`)
    const result = await listRuntimeModels('cli_claude', {
      commandOverride: commandFor(script),
      timeoutMs: 4_000,
      force: true
    })
    expect(result.source).toBe('catalog')
    expect(result.error).toBeTruthy()
    expect(result.models.map((m) => m.id)).toEqual(['fable', 'opus', 'sonnet', 'haiku'])
    expect(result.models.find((m) => m.id === 'sonnet')).toMatchObject({
      effortOptions: ['low', 'medium', 'high', 'xhigh', 'max']
    })
    expect(result.models.find((m) => m.id === 'haiku')?.effortOptions).toBeUndefined()
  }, 10_000)
})

describe('通用 ACP 模型宣告纯解析', () => {
  it('configOptions 分组 + tuple value、category=model 识别与 currentValue 规范化，及 thought_level effort', () => {
    const result = parseAcpSessionModelDiscovery({
      configOptions: [
        { id: 'perm', category: 'permission', options: [{ value: 'auto', name: 'Auto' }] },
        {
          id: 'model-select',
          category: 'model',
          currentValue: '["kimi-code","k3"]',
          options: [
            {
              group: 'kimi-code',
              name: 'Kimi Code',
              options: [
                { value: '["kimi-code","k3"]', name: 'Kimi K3' },
                { value: '["kimi-code","k3"]', name: 'duplicate' }
              ]
            },
            { value: '["other-provider","other-model"]', name: 'Other Model', description: 'D' }
          ]
        },
        {
          id: 'thought_level',
          category: 'thought_level',
          currentValue: 'high',
          options: [
            { group: 'levels', name: 'Levels', options: [{ value: 'low' }, { value: 'high' }] },
            { value: 'max' }
          ]
        }
      ]
    })
    expect(result.models.map((m) => m.id)).toEqual(['kimi-code/k3', 'other-provider/other-model'])
    expect(result.models[0]).toMatchObject({ name: 'Kimi K3', provider: 'kimi-code' })
    expect(result.currentModelId).toBe('kimi-code/k3')
    expect(result.effortOptions).toEqual(['low', 'high', 'max'])
    expect(result.currentEffort).toBe('high')
  })

  it('无 configOptions 时回退 models.availableModels + currentModelId，裸字符串与对象项均可', () => {
    const result = parseAcpSessionModelDiscovery({
      models: {
        currentModelId: 'minimax/MiniMax-M4',
        availableModels: [
          { modelId: 'minimax/MiniMax-M4', name: 'M4', description: 'flagship' },
          'minimax/MiniMax-M3.1',
          { modelId: 'minimax/MiniMax-M4', name: 'dup' },
          { bad: true }
        ]
      }
    })
    expect(result.models.map((m) => m.id)).toEqual(['minimax/MiniMax-M4', 'minimax/MiniMax-M3.1'])
    expect(result.currentModelId).toBe('minimax/MiniMax-M4')
    expect(result.effortOptions).toEqual([])
    expect(parseAcpSessionModelDiscovery({ configOptions: [] })).toEqual({
      models: [],
      currentModelId: null,
      effortOptions: [],
      currentEffort: null
    })
  })
})

describe('Kimi / mcode 独立 ACP 探测（本机未安装，假 ACP 夹具非实测）', () => {
  it('Kimi 用 kimi acp 入口开会话读宣告，不下发 set_config_option，保留 provider/model id', async () => {
    const dir = makeTempDir('kimi-acp-fake-')
    const capture = join(dir, 'requests.jsonl')
    const script = makeAgentScript(`${PREAMBLE}
import { appendFileSync } from 'node:fs'
if (!process.argv.slice(2).includes('acp')) process.exit(98)
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n')
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1 } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'kimi-probe-s', configOptions: [
      { id: 'model', category: 'model', currentValue: 'kimi-code/k3', options: [
        { value: 'kimi-code/k3', name: 'Kimi K3' },
        { value: 'kimi-code/kimi-for-coding', name: 'Kimi For Coding' }
      ] }
    ] } })
  }
})
process.on('SIGTERM', () => process.exit(0))
`)
    const result = await listRuntimeModels('cli_kimi', {
      commandOverride: commandFor(script),
      workDir: dir,
      timeoutMs: 6_000,
      force: true
    })
    expect(result.source).toBe('probed')
    expect(result.error).toBeNull()
    expect(result.models.map((m) => m.id)).toEqual(['kimi-code/k3', 'kimi-code/kimi-for-coding'])
    expect(result.models[0]?.label).toBe('Kimi K3')

    const requests = readCapturedRequests(capture)
    expect(requests.map((r) => r.method)).toEqual(['initialize', 'session/new'])
    expect(requests[1]?.params).toMatchObject({ mcpServers: [] })
  }, 15_000)

  it('mcode ACP 走 models.availableModels 宣告（即使 configOptions model 项无 options）', async () => {
    const script = makeAgentScript(`${PREAMBLE}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1 } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'mvs-1',
      models: { currentModelId: 'minimax/MiniMax-M4', availableModels: [{ modelId: 'minimax/MiniMax-M4', name: 'M4' }] },
      configOptions: [{ id: 'model', name: 'Model' }] } })
  }
})
process.on('SIGTERM', () => process.exit(0))
`)
    const models = await probeAcpModelList('cli_mcode', {
      commandOverride: commandFor(script),
      timeoutMs: 5_000
    })
    expect(models.models.map((m) => m.id)).toEqual(['minimax/MiniMax-M4'])
    expect(models.currentModelId).toBe('minimax/MiniMax-M4')
  }, 10_000)

  it('Kimi 探测失败回退 3 个静态种子（default 带 doNotPassAsFlag）且带 error；mcode 回退空种子 + error', async () => {
    const failingScript = makeAgentScript(`
process.stdin.resume()
process.stderr.write('auth required for ACP')
process.exit(5)
`)
    const kimi = await listRuntimeModels('cli_kimi', {
      commandOverride: commandFor(failingScript),
      timeoutMs: 3_000,
      force: true
    })
    expect(kimi.source).toBe('catalog')
    expect(kimi.error).toBeTruthy()
    expect(kimi.models.map((m) => m.id)).toEqual([
      'default',
      'kimi-code/kimi-for-coding',
      'kimi-code/k3'
    ])
    expect(kimi.models[0]?.doNotPassAsFlag).toBe(true)

    const mcode = await listRuntimeModels('cli_mcode', {
      commandOverride: commandFor(failingScript),
      timeoutMs: 3_000,
      force: true
    })
    expect(mcode.source).toBe('catalog')
    expect(mcode.error).toBeTruthy()
    expect(mcode.models).toEqual([])
  }, 10_000)
})

describe('agy models 解析与 ACP/CLI 竞速来源', () => {
  it('按本机 agy 1.6.4 实测输出解析 id<TAB>label，兼容旧版单列格式并跳过表头/噪声', () => {
    const models = parseAgyModelsOutput(AGY_1_6_4_REAL_STDOUT)
    expect(models).toHaveLength(23)
    expect(models[0]).toEqual({ id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' })
    expect(models.at(-1)).toEqual({
      id: 'claude-sonnet-5-5-high',
      label: 'Claude Sonnet 5.5 (High)'
    })

    const noisy = [
      'Fetching available models...',
      'id\tModel',
      '  ',
      'display only no tab',
      'Legacy Display (High)',
      'gemini-pro-orchestrator\tOrchestrator (Carbon)',
      'gemini-pro-orchestrator\tDuplicate'
    ].join('\n')
    expect(parseAgyModelsOutput(noisy)).toEqual([
      { id: 'Legacy Display (High)', label: 'Legacy Display (High)' },
      { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' }
    ])
  })

  it('agy models 脚本收到 models 参数且 15s 内解析返回（stderr 提示语不混入 stdout）', async () => {
    const script = makeAgentScript(`
if (process.argv[2] !== 'models') { process.stderr.write('bad argv'); process.exit(2) }
process.stderr.write('Fetching available models...\\n')
process.stdout.write(${JSON.stringify(AGY_1_6_4_REAL_STDOUT)})
process.exit(0)
`)
    const models = await probeAgyModelsCli({
      commandOverride: commandFor(script),
      timeoutMs: 5_000
    })
    expect(models).toHaveLength(23)
  }, 10_000)

  it('并行来源任一先成功即返回，并立即回收仍挂着的另一个来源子进程', async () => {
    const dir = makeTempDir('agy-race-')
    const pidFile = join(dir, 'pids.txt')
    // acp 分支挂起不回 session/new（仅在被 SIGTERM/SIGKILL 时退出）；agy models 分支快速返回
    const script = makeAgentScript(`
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(pidFile)}, String(process.pid) + '\\n')
if (process.argv.includes('models')) {
  setTimeout(() => {
    process.stdout.write(${JSON.stringify(AGY_1_6_4_REAL_STDOUT)})
    process.exit(0)
  }, 120)
} else {
  process.stdin.resume()
  process.on('SIGTERM', () => { /* 忽略，等超时回收 */ })
  setInterval(() => {}, 60_000)
}
`)
    const result = await listRuntimeModels('cli_agy', {
      commandOverride: commandFor(script),
      workDir: dir,
      force: true,
      timeoutMs: 8_000
    })
    expect(result.source).toBe('probed')
    expect(result.error).toBeNull()
    expect(result.models).toHaveLength(23)

    const deadline = Date.now() + 2_000
    while (readPids(pidFile).length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    const pids = readPids(pidFile)
    expect(pids.length).toBe(2)
    await waitForPidsGone(pids)
  }, 15_000)

  it('ACP 快速失败时 agy models 仍能提供 probed 列表；两者都失败则回退 default 哨兵并带 error', async () => {
    const dir = makeTempDir('agy-fallback-')
    const okCliScript = makeAgentScript(`
if (process.argv.includes('models')) {
  process.stdout.write(${JSON.stringify(AGY_1_6_4_REAL_STDOUT)})
  process.exit(0)
}
process.exit(7)
`)
    const fromCli = await listRuntimeModels('cli_agy', {
      commandOverride: commandFor(okCliScript),
      workDir: dir,
      force: true,
      timeoutMs: 6_000
    })
    expect(fromCli.source).toBe('probed')
    expect(fromCli.models.length).toBe(23)

    const allFailScript = makeAgentScript(`process.exit(7)`)
    const fallback = await listRuntimeModels('cli_agy', {
      commandOverride: commandFor(allFailScript),
      workDir: dir,
      force: true,
      timeoutMs: 4_000
    })
    expect(fallback.source).toBe('catalog')
    expect(fallback.error).toBeTruthy()
    expect(fallback.models.map((m) => m.id)).toEqual(['default'])
    expect(fallback.models[0]?.doNotPassAsFlag).toBe(true)
  }, 15_000)
})

describe('listRuntimeModels 10 runtime 分派、缓存 TTL、force 与 in-flight 去重', () => {
  it('cli_gemini / cli_mmx / local_builtin 返回 catalog 且不拉起任何探测子进程', async () => {
    const dir = makeTempDir('no-spawn-')
    const marker = join(dir, 'spawned.marker')
    const spawnProbeScript = makeAgentScript(`
import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(marker)}, 'spawned')
process.exit(1)
`)
    const gemini = await listRuntimeModels('cli_gemini', {
      commandOverride: commandFor(spawnProbeScript)
    })
    expect(gemini).toMatchObject({ source: 'catalog', error: null })
    expect(gemini.models.map((m) => m.id)).toEqual([
      'gemini-3.1-pro-preview',
      'gemini-3.8-flash',
      'gemini-3-flash-preview',
      'gemini-2.5-pro',
      'gemini-3.5-flash-lite'
    ])

    for (const runtimeId of ['cli_mmx', 'local_builtin'] as const) {
      const view = await listRuntimeModels(runtimeId, {
        commandOverride: commandFor(spawnProbeScript)
      })
      expect(view).toMatchObject({ source: 'catalog', error: null, models: [] })
    }
    expect(existsSync(marker)).toBe(false)
  })

  it('10 个 runtime 全部覆盖且有界返回（每个都有合法 view 结构）', async () => {
    const dir = makeTempDir('all-ten-')
    const allTen: RuntimeProviderId[] = [
      'cli_agy',
      'cli_codex',
      'cli_claude',
      'cli_gemini',
      'cli_dsh',
      'cli_mcode',
      'cli_zcode',
      'cli_kimi',
      'cli_mmx',
      'local_builtin'
    ]
    expect(allTen).toHaveLength(10)
    // 为 7 个可探测 runtime 提供快失败脚本（不触真机，不联网），验证各自独立缓存键与回退
    const failScript = makeAgentScript(`process.exit(1)`)
    for (const runtimeId of allTen) {
      const view = await listRuntimeModels(runtimeId, {
        commandOverride: commandFor(failScript),
        workDir: dir,
        timeoutMs: 2_000,
        force: true
      })
      expect(view.runtimeId).toBe(runtimeId)
      expect(['probed', 'catalog']).toContain(view.source)
      expect(Array.isArray(view.models)).toBe(true)
      if (view.source === 'catalog') expect(view.error === null || typeof view.error === 'string').toBe(true)
    }
  }, 30_000)

  it('同一 runtime 成功缓存 10 分钟、force 绕过缓存、并发 in-flight 只拉起一次进程', async () => {
    const dir = makeTempDir('cache-ok-')
    const counterFile = join(dir, 'count.txt')
    writeFileSync(counterFile, '0')
    const script = makeAgentScript(`
import { readFileSync, writeFileSync } from 'node:fs'
import readline from 'node:readline'
const f = ${JSON.stringify(counterFile)}
writeFileSync(f, String(Number(readFileSync(f, 'utf-8')) + 1))
const rl = readline.createInterface({ input: process.stdin })
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    setTimeout(() => send({ id: msg.id, result: { userAgent: 'codex/0.178.0' } }), 150)
  } else if (msg.method === 'model/list') {
    send({ id: msg.id, result: { data: [{ id: 'cached-model', displayName: 'Cached Model' }], nextCursor: null } })
  }
})
process.on('SIGTERM', () => process.exit(0))
`)
    let clock = 1_000_000
    const options = {
      commandOverride: commandFor(script),
      workDir: dir,
      timeoutMs: 6_000,
      now: () => clock
    }

    const [first, secondConcurrent] = await Promise.all([
      listRuntimeModels('cli_codex', options),
      listRuntimeModels('cli_codex', options)
    ])
    expect(first.source).toBe('probed')
    expect(secondConcurrent.source).toBe('probed')
    expect(Number(readFileSync(counterFile, 'utf-8'))).toBe(1)

    clock += 5 * 60_000
    await listRuntimeModels('cli_codex', options)
    expect(Number(readFileSync(counterFile, 'utf-8'))).toBe(1)

    const forced = await listRuntimeModels('cli_codex', { ...options, force: true })
    expect(forced.source).toBe('probed')
    expect(Number(readFileSync(counterFile, 'utf-8'))).toBe(2)

    clock += 10 * 60_000 + 1
    await listRuntimeModels('cli_codex', options)
    expect(Number(readFileSync(counterFile, 'utf-8'))).toBe(3)
  }, 20_000)

  it('失败结果只缓存 30 秒，到期自动重试', async () => {
    const dir = makeTempDir('cache-fail-')
    const counterFile = join(dir, 'fail-count.txt')
    writeFileSync(counterFile, '0')
    const script = makeAgentScript(`
import { readFileSync, writeFileSync } from 'node:fs'
const f = ${JSON.stringify(counterFile)}
writeFileSync(f, String(Number(readFileSync(f, 'utf-8')) + 1))
process.stderr.write('claude offline')
process.exit(2)
`)
    let clock = 2_000_000
    const options = {
      commandOverride: commandFor(script),
      workDir: dir,
      timeoutMs: 4_000,
      now: () => clock
    }
    const r1 = await listRuntimeModels('cli_claude', options)
    expect(r1.source).toBe('catalog')
    expect(r1.error).toContain('Claude 模型列表探测失败')
    expect(Number(readFileSync(counterFile, 'utf-8'))).toBe(1)

    clock += 29_000
    await listRuntimeModels('cli_claude', options)
    expect(Number(readFileSync(counterFile, 'utf-8'))).toBe(1)

    clock += 2_000
    await listRuntimeModels('cli_claude', options)
    expect(Number(readFileSync(counterFile, 'utf-8'))).toBe(2)
  }, 15_000)

  it('缓存按 runtimeId 分键：同一 commandOverride 下不同 runtime 互不污染', async () => {
    const script = makeAgentScript(`
if (process.argv.includes('models')) {
  process.stdout.write('model-from-agy\\tAGY Model\\n')
  process.exit(0)
}
process.exit(1)
`)
    const agy = await listRuntimeModels('cli_agy', {
      commandOverride: commandFor(script),
      timeoutMs: 5_000
    })
    const mcode = await listRuntimeModels('cli_mcode', {
      commandOverride: commandFor(script),
      timeoutMs: 5_000
    })
    expect(agy.source).toBe('probed')
    expect(agy.models.map((m) => m.id)).toEqual(['model-from-agy'])
    expect(mcode.source).toBe('catalog')
    expect(mcode.models).toEqual([])
  }, 15_000)
})

describe("'default' 哨兵与 doNotPassAsFlag 保护", () => {
  it('Kimi/agy 的 default 不作为 isDefault 自动回填，也不传给 CLI model 参数路径', () => {
    expect(defaultAgentModelId('cli_kimi')).toBeNull()
    expect(defaultAgentModelId('cli_agy')).toBeNull()
    expect(defaultAgentModelId('cli_kimi')).not.toBe('default')

    for (const runtimeId of ['cli_kimi', 'cli_agy'] as const) {
      const sentinel = listCatalogModels(runtimeId).models.find((m) => m.id === 'default')
      expect(sentinel?.doNotPassAsFlag).toBe(true)
    }
    expect(listCatalogModels('cli_claude').models.find((m) => m.id === 'haiku')).toBeTruthy()
  })
})
