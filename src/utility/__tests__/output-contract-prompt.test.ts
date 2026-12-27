import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { AgentSessionEventRecord } from '../../shared/contracts'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentDriverEvent } from '../agent-session/driver-events'
import { AgentSessionService } from '../agent-session/service'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { AdeStore } from '../db/store'
import { runBotTurn } from '../bot/turn'
import { runStructuredCli } from '../runtime/cli-runner'

const SCHEMA = {
  type: 'object',
  properties: { ok: { type: 'boolean' } },
  required: ['ok'],
  additionalProperties: false
} as const
const ZOD = z.object({ ok: z.boolean() })

const tempDirs: string[] = []
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

class PromptCaptureDriver implements AgentSessionHandle {
  readonly capabilities: { streams: boolean; structuredOutput: boolean }
  calls: Array<{ text: string; options: AgentPromptOptions }> = []
  private closed = false
  private readonly replies: string[]

  constructor(structuredOutput: boolean, replies: string[]) {
    this.capabilities = { streams: true, structuredOutput }
    this.replies = [...replies]
  }

  get sessionId(): string {
    return 'native-g2'
  }
  get isClosed(): boolean {
    return this.closed
  }
  async start(): Promise<{ sessionId: string }> {
    return { sessionId: 'native-g2' }
  }
  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.calls.push({ text, options })
    const reply = this.replies.length > 1 ? this.replies.shift()! : this.replies[0]
    const result = { stopReason: 'end_turn', text: reply }
    options.onEvent?.({ type: 'text', text: reply } as AgentDriverEvent)
    return result
  }
  close(): void {
    this.closed = true
  }
  async waitForExit(): Promise<void> {}
}

function setupService(structuredOutput: boolean, replies: string[]) {
  const dir = tempDir('g2-session-')
  const store = new AdeStore(':memory:')
  const drivers: PromptCaptureDriver[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (_options: SessionDriverOptions) => {
      const driver = new PromptCaptureDriver(structuredOutput, replies)
      drivers.push(driver)
      return driver
    }
  })
  cleanups.push(() => {
    service.closeAll()
    store.close()
  })
  const projectId = store.createProject({
    name: 'G2 契约测试',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  }).id
  const events: AgentSessionEventRecord[] = []
  service.onEvent((event) => events.push(event))
  return { dir, store, service, drivers, projectId, events }
}

describe('G2 非原生 outputSchema 车道的 prompt 契约补全', () => {
  it('会话服务对 structuredOutput=false 驱动拼契约到 prompt 末尾，user 事件只记原话', async () => {
    const { store, service, drivers, projectId } = setupService(false, ['{"ok":true}'])
    const session = await service.open({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh',
      surface: 'bot'
    })
    const result = await service.send(session.id, '请给我结果', { outputSchema: SCHEMA })
    expect(result.text).toBe('{"ok":true}')
    expect(drivers).toHaveLength(1)
    const sent = drivers[0].calls[0]
    expect(sent.options.outputSchema).toEqual(SCHEMA)
    expect(sent.text.startsWith('请给我结果')).toBe(true)
    expect(sent.text).toContain('[OUTPUT CONTRACT]')
    expect(sent.text.endsWith(JSON.stringify(SCHEMA))).toBe(true)
    const userEvents = store.listAgentSessionEvents(session.id).filter((event) => event.type === 'user')
    expect(userEvents).toHaveLength(1)
    expect((userEvents[0].payload as { text: string }).text).toBe('请给我结果')
  })

  it('会话服务对 structuredOutput=true 驱动不重复拼契约（Codex 自处理双路径）', async () => {
    const { service, drivers, projectId } = setupService(true, ['{"ok":true}'])
    const session = await service.open({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      surface: 'bot'
    })
    await service.send(session.id, '原提示', { outputSchema: SCHEMA })
    expect(drivers[0].calls[0].text).toBe('原提示')
    expect(drivers[0].calls[0].options.outputSchema).toEqual(SCHEMA)
  })

  it('runBotTurn 在 ACP/ZCode 类会话的首次与格式修复回合都带完整 schema 契约', async () => {
    const { store, service, drivers, projectId } = setupService(false, ['这不是 JSON', '{"ok":true}'])
    const binding = store.getRuntimeBinding('coordinator', projectId)
    const result = await runBotTurn({
      store,
      sessions: service,
      projectId,
      binding: { ...binding, runtimeId: 'cli_dsh' },
      prompt: '输出结构化结果',
      jsonSchema: SCHEMA as Record<string, unknown>,
      zodSchema: ZOD,
      timeoutMs: 5000,
      phase: 'plan',
      repair: true
    })
    expect(result.data).toEqual({ ok: true })
    expect(result.repair?.attempts).toBe(2)
    expect(drivers).toHaveLength(1)
    expect(drivers[0].calls).toHaveLength(2)
    expect(drivers[0].calls[0].text).toContain('输出结构化结果')
    expect(drivers[0].calls[0].text).toContain(JSON.stringify(SCHEMA))
    expect(drivers[0].calls[1].options.repair).toBe(true)
    expect(drivers[0].calls[1].text).toContain('【格式修复】')
    expect(drivers[0].calls[1].text).toContain('[OUTPUT CONTRACT]')
    expect(drivers[0].calls[1].text).toContain(JSON.stringify(SCHEMA))
  })

  it('ZCode CLI 一次性车道（ADE_ZCODE_TRANSPORT=cli）把 schema 拼进 -p prompt', async () => {
    const dir = tempDir('g2-zcode-cli-')
    const promptOut = join(dir, 'prompt.txt')
    const builtinPath = join(dir, 'builtin.json')
    writeFileSync(builtinPath, '{"schemaVersion":1}', 'utf-8')
    const mockScript = join(dir, 'mock-zcode.cjs')
    writeFileSync(
      mockScript,
      `const fs = require('node:fs');
const idx = process.argv.indexOf('-p');
fs.writeFileSync(process.env.PROMPT_OUT, idx >= 0 ? process.argv[idx + 1] : '', 'utf8');
process.stdin.resume();
process.stdin.on('end', () => process.stdout.write(JSON.stringify({ result: { ok: true } }) + '\\n'));
`,
      'utf-8'
    )
    const prevTransport = process.env.ADE_ZCODE_TRANSPORT
    const prevBuiltin = process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE
    const prevPersonal = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE
    process.env.ADE_ZCODE_TRANSPORT = 'cli'
    process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtinPath
    delete process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE
    try {
      const res = await runStructuredCli({
        runtimeId: 'cli_zcode',
        prompt: '分析并输出 ok',
        jsonSchema: SCHEMA as Record<string, unknown>,
        zodSchema: ZOD,
        workDir: join(dir, 'work'),
        logPath: join(dir, 'work', 'run.log'),
        commandOverride: {
          executable: process.execPath,
          prefixArgs: [mockScript],
          resolvedPath: mockScript,
          env: { PROMPT_OUT: promptOut }
        }
      })
      expect(res.data).toEqual({ ok: true })
      const captured = readFileSync(promptOut, 'utf8')
      expect(captured).toContain('分析并输出 ok')
      expect(captured).toContain('[OUTPUT CONTRACT]')
      expect(captured).toContain(JSON.stringify(SCHEMA))
    } finally {
      if (prevTransport === undefined) delete process.env.ADE_ZCODE_TRANSPORT
      else process.env.ADE_ZCODE_TRANSPORT = prevTransport
      if (prevBuiltin === undefined) delete process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE
      else process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = prevBuiltin
      if (prevPersonal === undefined) delete process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE
      else process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = prevPersonal
    }
  })

  it('Gemini 一次性车道（无原生 schema 参数）把 schema 拼进 stdin prompt', async () => {
    const dir = tempDir('g2-gemini-cli-')
    const promptOut = join(dir, 'prompt.txt')
    const mockScript = join(dir, 'mock-gemini.cjs')
    writeFileSync(
      mockScript,
      `const fs = require('node:fs');
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { data += chunk });
process.stdin.on('end', () => {
  fs.writeFileSync(process.env.PROMPT_OUT, data, 'utf8');
  process.stdout.write(JSON.stringify({ response: JSON.stringify({ ok: true }) }) + '\\n');
});
`,
      'utf-8'
    )
    const res = await runStructuredCli({
      runtimeId: 'cli_gemini',
      prompt: 'gemini 输出 ok',
      jsonSchema: SCHEMA as Record<string, unknown>,
      zodSchema: ZOD,
      workDir: join(dir, 'work'),
      logPath: join(dir, 'work', 'run.log'),
      commandOverride: {
        executable: process.execPath,
        prefixArgs: [mockScript],
        resolvedPath: mockScript,
        env: { PROMPT_OUT: promptOut }
      }
    })
    expect(res.data).toEqual({ ok: true })
    const captured = readFileSync(promptOut, 'utf8')
    expect(captured).toContain('gemini 输出 ok')
    expect(captured).toContain('[OUTPUT CONTRACT]')
    expect(captured).toContain(JSON.stringify(SCHEMA))
  })
})
