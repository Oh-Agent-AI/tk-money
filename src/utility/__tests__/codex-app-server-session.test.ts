import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CODEX_APP_SERVER_SESSION_ADAPTER_VERSION,
  CodexAppServerSession
} from '../agent-session/legacy/codex-app-server-session'
import type { AcpMcpHttpServer } from '../runtime/dsh-acp-client'
import type { AgentDriverEvent } from '../agent-session/driver-events'
import { resolveAgentCapability } from '../../shared/agent-capabilities'

const tempDirs: string[] = []

afterEach(() => {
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

function commandFor(script: string): {
  executable: string
  prefixArgs: string[]
  resolvedPath: string
} {
  return { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
}

function hostMcpServer(token: string): AcpMcpHttpServer {
  return {
    type: 'http',
    name: 'tk-money-ade',
    url: 'http://127.0.0.1:4545/mcp',
    headers: [{ name: 'Authorization', value: `Bearer ${token}` }]
  }
}

// 假 app-server：读 stdin 一行一条 JSON-RPC，按真实 Codex 的消息序列回放（设计文档附录 C）
const PREAMBLE = `import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
let THREAD_ID = 'thread-1'
const HANDSHAKE = (msg) => send({ id: msg.id, result: { userAgent: 'tk-money/0.175.0 (Windows 10.0.26300; x86_64) xterm-256color (tk-money; 1)' } })
`

function thoughtEvents(events: AgentDriverEvent[]): string[] {
  return events.flatMap((event) => (event.type === 'thought' ? [event.text] : []))
}

function textEvents(events: AgentDriverEvent[]): string[] {
  return events.flatMap((event) => (event.type === 'text' ? [event.text] : []))
}

function statusStages(events: AgentDriverEvent[]): string[] {
  return events.flatMap((event) => (event.type === 'status' ? [event.stage] : []))
}

/** 回显 thread/start 参数的假服务器：turn 回复里带 start/resume 的 params */
const ECHO_THREAD_START = (extra = '') => `
let startParams = null
let resumeParams = null
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    HANDSHAKE(msg)
  } else if (msg.method === 'thread/start') {
    startParams = msg.params
    send({ id: msg.id, result: { thread: { id: THREAD_ID } } })
  } else if (msg.method === 'thread/resume') {
    resumeParams = msg.params
    send({ id: msg.id, result: { thread: { id: msg.params.threadId } } })
  } else if (msg.method === 'turn/start') {
    const turnId = 'turn-e1'
    send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } })
    send({ method: 'item/completed', params: { threadId: THREAD_ID, turnId, item: { type: 'agentMessage', id: 'm1', text: JSON.stringify({ start: startParams, resume: resumeParams }) } } })
    send({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'completed', error: null } } })
  }
})
${extra}
`

/**
 * thread/start（和续接）参数写到单独文件的假服务器：参数里带令牌，不能从回合正文回显——
 * 驱动会把收到的每一行 JSON 原样写进会话日志，回显等于把令牌写进日志。
 * `listAnswer`：mcpServerStatus/list 的应答（默认 connected + 对象形状的工具表）；
 * `startupStatus`：线程建立后补发的 mcpServer/startupStatus/updated 通知状态（null 不发）；
 * `extraNotifications`：跟着补发的其它通知（宽容解析用例）。
 */
interface DumpOptions {
  resumeOk?: boolean
  listAnswer?: unknown
  startupStatus?: string | null
  extraNotifications?: Array<{ name?: string; status: string }>
}

const DEFAULT_LIST_ANSWER = {
  data: [
    {
      name: 'tk-money-ade',
      runtimeStatus: 'connected',
      tools: { probe_tool: { name: 'probe_tool', description: 'probe', inputSchema: { type: 'object' } } }
    }
  ],
  nextCursor: null
}

const DUMP_THREAD_START = (paramsPath: string, options: DumpOptions = {}): string => {
  const {
    resumeOk = true,
    listAnswer = DEFAULT_LIST_ANSWER,
    startupStatus = null,
    extraNotifications = []
  } = options
  const startupLine =
    startupStatus === null ? '' : `notify(${JSON.stringify(startupStatus)}, 'tk-money-ade')`
  const extraLines = extraNotifications
    .map((n) => `notify(${JSON.stringify(n.status)}, ${JSON.stringify(n.name ?? 'tk-money-ade')})`)
    .join('\n  ')
  return `${PREAMBLE.replace(
    "let THREAD_ID = 'thread-1'",
    "let THREAD_ID = 'thread-stored'\nlet startParams = null\nlet resumeParams = null"
  ).replace(
    "import readline from 'node:readline'",
    "import readline from 'node:readline'\nimport { appendFileSync } from 'node:fs'"
  )}
let notified = false
function notify(status, name) {
  send({ method: 'mcpServer/startupStatus/updated', params: { threadId: THREAD_ID, name, environmentId: null, status, durationMs: 2, error: null, failureReason: null } })
}
function notifyStartup() {
  if (notified) return
  notified = true
  ${startupLine}
  ${extraLines}
}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    HANDSHAKE(msg)
  } else if (msg.method === 'thread/resume') {
    resumeParams = msg.params
    appendFileSync(${JSON.stringify(paramsPath)}, JSON.stringify({ kind: 'resume', params: msg.params }) + '\\n')
    if (${resumeOk}) {
      send({ id: msg.id, result: { thread: { id: msg.params.threadId } } })
      notifyStartup()
    } else {
      send({ id: msg.id, error: { code: -32000, message: 'thread not found' } })
    }
  } else if (msg.method === 'thread/start') {
    startParams = msg.params
    appendFileSync(${JSON.stringify(paramsPath)}, JSON.stringify({ kind: 'start', params: msg.params }) + '\\n')
    THREAD_ID = 'thread-fresh'
    process.stdout.cork()
    send({ id: msg.id, result: { thread: { id: THREAD_ID } } })
    notifyStartup()
    process.stdout.uncork()
  } else if (msg.method === 'mcpServerStatus/list') {
    send({ id: msg.id, result: ${JSON.stringify(listAnswer)} })
  } else if (msg.method === 'turn/start') {
    const turnId = 'turn-d1'
    send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } })
    send({ method: 'item/completed', params: { threadId: THREAD_ID, turnId, item: { type: 'agentMessage', id: 'm1', text: 'started' } } })
    send({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'completed', error: null } } })
  }
})
`
}


describe('CodexAppServerSession', () => {
  it('握手后建线程、同一进程连续两回合，事件按 submitted → thinking → writing 流出', async () => {
    const dir = makeTempDir('codex-session-')
    const script = join(dir, 'app-server.mjs')
    writeFileSync(
      script,
      `${PREAMBLE.replace(
        "let THREAD_ID = 'thread-1'",
        "let THREAD_ID = 'thread-1'\nlet inits = 0\nlet starts = 0\nlet turns = 0"
      )}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    inits++
    HANDSHAKE(msg)
  } else if (msg.method === 'thread/start') {
    starts++
    send({ id: msg.id, result: { thread: { id: THREAD_ID }, model: 'gpt-6-luna' } })
  } else if (msg.method === 'turn/start') {
    turns++
    const turnId = 'turn-' + turns
    send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } })
    send({ method: 'item/started', params: { threadId: THREAD_ID, turnId, item: { type: 'reasoning', id: 'rs_1', summary: [] } } })
    send({ method: 'item/reasoning/summaryTextDelta', params: { threadId: THREAD_ID, turnId, itemId: 'rs_1', summaryIndex: 0, delta: '想一' } })
    send({ method: 'item/reasoning/summaryTextDelta', params: { threadId: THREAD_ID, turnId, itemId: 'rs_1', summaryIndex: 0, delta: '下再答' } })
    send({ method: 'item/completed', params: { threadId: THREAD_ID, turnId, item: { type: 'reasoning', id: 'rs_1', summary: ['想一下再答'] } } })
    send({ method: 'item/started', params: { threadId: THREAD_ID, turnId, item: { type: 'agentMessage', id: 'msg_1', text: '' } } })
    send({ method: 'item/agentMessage/delta', params: { threadId: THREAD_ID, turnId, itemId: 'msg_1', delta: '你好' } })
    send({ method: 'item/agentMessage/delta', params: { threadId: THREAD_ID, turnId, itemId: 'msg_1', delta: '，世界' } })
    if (turns === 1) {
      send({ method: 'thread/tokenUsage/updated', params: { threadId: THREAD_ID, turnId, tokenUsage: { last: { inputTokens: 100, cachedInputTokens: 80, outputTokens: 20, reasoningOutputTokens: 5, totalTokens: 120 }, total: { totalTokens: 120 }, modelContextWindow: 258400 } } })
    }
    send({ method: 'item/completed', params: { threadId: THREAD_ID, turnId, item: { type: 'agentMessage', id: 'msg_1', text: turns === 1 ? '你好，世界' : 'again inits=' + inits + ' starts=' + starts } } })
    send({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'completed', error: null, durationMs: 12 } } })
  }
})
`,
      'utf-8'
    )

    const sessionEvents: AgentDriverEvent[] = []
    const session = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      onEvent: (event) => sessionEvents.push(event),
      commandOverride: commandFor(script)
    })

    try {
      const started = await session.start()
      expect(started.sessionId).toBe('thread-1')
      expect(started.modelUsed).toBe('gpt-6-luna')
      expect(session.sessionId).toBe('thread-1')
      expect(session.capabilities).toEqual({ streams: true, structuredOutput: true })

      const promptEvents: AgentDriverEvent[] = []
      const first = await session.prompt('第一回合', {
        timeoutMs: 20_000,
        onEvent: (event) => promptEvents.push(event)
      })
      expect(first.stopReason).toBe('end_turn')
      // 收到过 agentMessage 的 item/completed，以它的 item.text 为准
      expect(first.text).toBe('你好，世界')
      expect(first.usage).toEqual({
        inputTokens: 100,
        cachedInputTokens: 80,
        outputTokens: 20,
        reasoningOutputTokens: 5,
        totalTokens: 120,
        contextWindow: 258400,
        source: 'root_turn',
        coverage: 'complete',
        costUsd: null,
        costStatus: 'unknown'
      })

      // prompt 级和会话级两个事件通道都要收到完整阶段序列
      expect(statusStages(promptEvents)).toEqual(['submitted', 'thinking', 'writing'])
      expect(statusStages(sessionEvents)).toEqual(['submitted', 'thinking', 'writing'])
      expect(thoughtEvents(promptEvents)).toEqual(['想一', '下再答'])
      expect(textEvents(promptEvents)).toEqual(['你好', '，世界'])
      expect(promptEvents.filter((event) => event.type === 'usage')).toHaveLength(1)
      expect(promptEvents.filter((event) => event.type === 'turn-end')).toEqual([
        { type: 'turn-end', stopReason: 'end_turn' }
      ])

      // 第二回合：initialize / thread/start 都只发生过一次（进程和线程都复用）
      const second = await session.prompt('第二回合', { timeoutMs: 20_000 })
      expect(second.text).toBe('again inits=1 starts=1')
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 60_000)

  it('userAgent 里版本过低或读不出版本时 start() 失败', async () => {
    const startWithError = async (userAgent: string): Promise<Error> => {
      const dir = makeTempDir('codex-session-version-')
      const script = join(dir, 'app-server.mjs')
      writeFileSync(
        script,
        `${PREAMBLE}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { userAgent: ${JSON.stringify(userAgent)} } })
  }
})
`,
        'utf-8'
      )
      const session = new CodexAppServerSession({
        workDir: dir,
        logPath: join(dir, 'run.log'),
        commandOverride: commandFor(script)
      })
      try {
        return await session.start().then(
          () => new Error('start() 应该失败'),
          (err: unknown) => (err instanceof Error ? err : new Error(String(err)))
        )
      } finally {
        session.close()
        await session.waitForExit()
      }
    }

    const low = await startWithError('tk-money/0.174.0 (Windows 10.0.26300; x86_64) xterm-256color')
    expect(low.message).toContain('0.174.0')
    expect(low.message).toContain('0.175.0')

    const unreadable = await startWithError('codex-app-server (Windows; x86_64) xterm-256color')
    expect(unreadable.message).toContain('userAgent')
    expect(unreadable.message).toContain('0.175.0')
  }, 60_000)

  it('thread/resume 失败时退回 thread/start，续接请求带 excludeTurns: true', async () => {
    const dir = makeTempDir('codex-session-resume-')
    const script = join(dir, 'app-server.mjs')
    writeFileSync(
      script,
      `${PREAMBLE.replace(
        "let THREAD_ID = 'thread-1'",
        "let THREAD_ID = 'thread-1'\nlet resumeParams = null"
      )}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    HANDSHAKE(msg)
  } else if (msg.method === 'thread/resume') {
    resumeParams = msg.params
    send({ id: msg.id, error: { code: -32000, message: 'thread not found' } })
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: 'thread-new' } } })
  } else if (msg.method === 'turn/start') {
    const turnId = 'turn-r1'
    send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } })
    send({ method: 'item/completed', params: { threadId: 'thread-new', turnId, item: { type: 'agentMessage', id: 'm1', text: JSON.stringify({ resume: resumeParams }) } } })
    send({ method: 'turn/completed', params: { threadId: 'thread-new', turn: { id: turnId, status: 'completed', error: null } } })
  }
})
`,
      'utf-8'
    )

    const session = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      resumeSessionId: 'sess-stored-1',
      commandOverride: commandFor(script)
    })

    try {
      const started = await session.start()
      expect(started.sessionId).toBe('thread-new')

      const result = await session.prompt('续接后问一句', { timeoutMs: 20_000 })
      const echoed = JSON.parse(result.text) as { resume: Record<string, unknown> }
      expect(echoed.resume).toMatchObject({
        threadId: 'sess-stored-1',
        excludeTurns: true,
        approvalPolicy: 'never',
        sandbox: 'read-only'
      })
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 60_000)

  it('outputSchema 原样进 turn/start；ephemeral 跟着 threadPersistence，model 覆盖进 thread/start 和 turn/start', async () => {
    const dir = makeTempDir('codex-session-schema-')
    const script = join(dir, 'app-server.mjs')
    writeFileSync(
      script,
      `${PREAMBLE.replace(
        "let THREAD_ID = 'thread-1'",
        "let THREAD_ID = 'thread-1'\nlet startParams = null"
      )}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    HANDSHAKE(msg)
  } else if (msg.method === 'thread/start') {
    startParams = msg.params
    send({ id: msg.id, result: { thread: { id: THREAD_ID }, model: msg.params.model ?? 'cli-default' } })
  } else if (msg.method === 'turn/start') {
    const turnId = 'turn-p' + msg.id
    send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } })
    send({ method: 'item/completed', params: { threadId: THREAD_ID, turnId, item: { type: 'agentMessage', id: 'm1', text: JSON.stringify({ start: startParams, turn: msg.params }) } } })
    send({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'completed', error: null } } })
  }
})
`,
      'utf-8'
    )

    const outputSchema = {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
      additionalProperties: false
    }

    // 会话 A：默认 ephemeral，prompt 带 outputSchema
    const ephemeralSession = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'run-ephemeral.log'),
      commandOverride: commandFor(script)
    })
    try {
      const started = await ephemeralSession.start()
      expect(started.modelUsed).toBe('cli-default')
      const echoed = JSON.parse(
        (await ephemeralSession.prompt('给个结构', { timeoutMs: 20_000, outputSchema })).text
      ) as {
        start: Record<string, unknown>
        turn: Record<string, unknown>
      }
      expect(echoed.start).toMatchObject({
        ephemeral: true,
        cwd: dir,
        approvalPolicy: 'never',
        sandbox: 'read-only'
      })
      expect(echoed.start.model).toBeUndefined()
      expect(echoed.turn.outputSchema).toEqual(outputSchema)
      const optional = { ...outputSchema, required: [] }
      const flexible = JSON.parse((await ephemeralSession.prompt('允许省略', { timeoutMs: 5000, outputSchema: optional })).text)
      expect(flexible.turn.outputSchema).toBeUndefined()
      expect(flexible.turn.input[0].text).toContain(JSON.stringify(optional))
      expect(echoed.turn.summary).toBe('auto')
      expect(echoed.turn.model).toBeUndefined()
    } finally {
      ephemeralSession.close()
      await ephemeralSession.waitForExit()
    }

    // 会话 B：persistent + model/effort 覆盖
    const persistentSession = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'run-persistent.log'),
      modelOverride: 'gpt-6.2-sol',
      effort: 'high',
      threadPersistence: 'persistent',
      commandOverride: commandFor(script)
    })
    try {
      const started = await persistentSession.start()
      expect(started.modelUsed).toBe('gpt-6.2-sol')
      const echoed = JSON.parse(
        (await persistentSession.prompt('普通回合', { timeoutMs: 20_000 })).text
      ) as {
        start: Record<string, unknown>
        turn: Record<string, unknown>
      }
      expect(echoed.start).toMatchObject({ ephemeral: false, model: 'gpt-6.2-sol' })
      expect(echoed.turn.outputSchema).toBeUndefined()
      expect(echoed.turn.model).toBe('gpt-6.2-sol')
      expect(echoed.turn.effort).toBe('high')
    } finally {
      persistentSession.close()
      await persistentSession.waitForExit()
    }
  }, 60_000)

  it('读取 item 与 turn 的原生 structured_output，优先于普通 agentMessage 文本', async () => {
    const dir = makeTempDir('codex-session-structured-output-')
    const script = join(dir, 'app-server.mjs')
    writeFileSync(
      script,
      `${PREAMBLE.replace(
        "let THREAD_ID = 'thread-1'",
        "let THREAD_ID = 'thread-1'\nlet turns = 0"
      )}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    HANDSHAKE(msg)
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: THREAD_ID } } })
  } else if (msg.method === 'turn/start') {
    turns++
    const turnId = 'turn-structured-' + turns
    send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } })
    if (turns === 1) {
      send({ method: 'item/completed', params: { threadId: THREAD_ID, turnId, item: { type: 'agentMessage', id: 'structured-item', structured_output: { source: 'item', ok: true } } } })
      send({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'completed', error: null } } })
    } else {
      send({ method: 'item/completed', params: { threadId: THREAD_ID, turnId, item: { type: 'agentMessage', id: 'plain-item', text: '普通文本' } } })
      send({ method: 'turn/completed', params: { threadId: THREAD_ID, turnId, structured_output: { source: 'turn', ok: true }, turn: { id: turnId, status: 'completed', error: null } } })
    }
  }
})
`,
      'utf-8'
    )
    const session = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      commandOverride: commandFor(script)
    })
    try {
      await session.start()
      const fromItem = await session.prompt('item 结构', { timeoutMs: 20_000 })
      expect(JSON.parse(fromItem.text)).toEqual({ source: 'item', ok: true })
      const fromTurn = await session.prompt('turn 结构', { timeoutMs: 20_000 })
      expect(JSON.parse(fromTurn.text)).toEqual({ source: 'turn', ok: true })
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 60_000)

  it('turn/completed 是 failed 时 prompt 失败；error 通知 willRetry=true 不打断回合', async () => {
    const dir = makeTempDir('codex-session-failed-')
    const script = join(dir, 'app-server.mjs')
    writeFileSync(
      script,
      `${PREAMBLE.replace(
        "let THREAD_ID = 'thread-1'",
        "let THREAD_ID = 'thread-1'\nlet turns = 0"
      )}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    HANDSHAKE(msg)
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: THREAD_ID } } })
  } else if (msg.method === 'turn/start') {
    turns++
    const turnId = 'turn-' + turns
    send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } })
    if (turns === 1) {
      send({ method: 'error', params: { threadId: THREAD_ID, turnId, error: { message: '速率限制，正在重试' }, willRetry: true } })
      send({ method: 'item/completed', params: { threadId: THREAD_ID, turnId, item: { type: 'agentMessage', id: 'm1', text: '恢复后继续' } } })
      send({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'completed', error: null } } })
    } else {
      send({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'failed', error: { message: '模型超载，请稍后再试' }, durationMs: 5 } } })
    }
  }
})
`,
      'utf-8'
    )

    const session = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      commandOverride: commandFor(script)
    })

    try {
      await session.start()
      const first = await session.prompt('先试一次', { timeoutMs: 20_000 })
      expect(first.stopReason).toBe('end_turn')
      expect(first.text).toBe('恢复后继续')
      await expect(session.prompt('再试一次', { timeoutMs: 20_000 })).rejects.toThrow(
        '模型超载，请稍后再试'
      )
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 60_000)

  it('没有 onPermission 时审批请求按协议回「拒绝」', async () => {
    const dir = makeTempDir('codex-session-approval-')
    const script = join(dir, 'app-server.mjs')
    writeFileSync(
      script,
      `${PREAMBLE.replace(
        "let THREAD_ID = 'thread-1'",
        "let THREAD_ID = 'thread-1'\nlet approvals = {}"
      )}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    HANDSHAKE(msg)
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: THREAD_ID } } })
  } else if (msg.method === 'turn/start') {
    const turnId = 'turn-a1'
    send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } })
    send({ id: 900, method: 'item/commandExecution/requestApproval', params: { threadId: THREAD_ID, turnId, itemId: 'item-1', command: 'npm publish', startedAtMs: 1 } })
    send({ id: 901, method: 'item/tool/requestUserInput', params: { threadId: THREAD_ID, turnId, itemId: 'item-2', isBlocking: true, questions: [{ id: 'q1', header: 'Confirm', question: '继续吗？', options: [{ label: 'Yes', description: 'ok' }, { label: 'No', description: 'no' }] }] } })
  } else if (msg.id === 900) {
    approvals.commandApproval = msg.result
  } else if (msg.id === 901) {
    approvals.userInput = msg.result
    send({ method: 'item/completed', params: { threadId: THREAD_ID, turnId: 'turn-a1', item: { type: 'agentMessage', id: 'm1', text: JSON.stringify(approvals) } } })
    send({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: 'turn-a1', status: 'completed', error: null } } })
  }
})
`,
      'utf-8'
    )

    const events: AgentDriverEvent[] = []
    const session = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      onEvent: (event) => events.push(event),
      commandOverride: commandFor(script)
    })

    try {
      await session.start()
      const result = await session.prompt('试试审批', { timeoutMs: 20_000 })
      // 协议定义里的「拒绝」：commandExecution 是 decline（cancel 会打断回合），requestUserInput 是空 answers
      expect(JSON.parse(result.text)).toEqual({
        commandApproval: { decision: 'decline' },
        userInput: { answers: {} }
      })
      const permissionEvents = events.filter(
        (event): event is Extract<AgentDriverEvent, { type: 'permission' }> =>
          event.type === 'permission'
      )
      expect(permissionEvents.map((event) => event.request.title)).toEqual([
        'npm publish',
        '继续吗？'
      ])
      expect(permissionEvents[0].request.toolCallId).toBe('item-1')
      expect(permissionEvents[1].request.options.map((option) => option.optionId)).toEqual([
        'Yes',
        'No'
      ])
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 60_000)

  it('busy 保护拒绝并发 prompt；signal 取消时发出 turn/interrupt，本回合以 abort 结束', async () => {
    const dir = makeTempDir('codex-session-cancel-')
    const script = join(dir, 'app-server.mjs')
    writeFileSync(
      script,
      `${PREAMBLE.replace(
        "let THREAD_ID = 'thread-1'",
        "let THREAD_ID = 'thread-1'\nlet interruptSeen = false\nlet turns = 0"
      )}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    HANDSHAKE(msg)
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: THREAD_ID } } })
  } else if (msg.method === 'turn/start') {
    turns++
    const turnId = 'turn-' + turns
    send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } })
    if (turns === 1) {
      // 第一回合不主动完成，先报个阶段，等 turn/interrupt
      send({ method: 'item/started', params: { threadId: THREAD_ID, turnId, item: { type: 'reasoning', id: 'rs_1', summary: [] } } })
    } else {
      send({ method: 'item/completed', params: { threadId: THREAD_ID, turnId, item: { type: 'agentMessage', id: 'm2', text: JSON.stringify({ interruptSeen }) } } })
      send({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'completed', error: null } } })
    }
  } else if (msg.method === 'turn/interrupt') {
    interruptSeen = true
    send({ id: msg.id, result: {} })
    send({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: 'turn-1', status: 'interrupted', error: null } } })
  }
})
`,
      'utf-8'
    )

    const session = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      commandOverride: commandFor(script)
    })

    try {
      await session.start()
      const controller = new AbortController()
      // 等到 thinking 事件（服务端先回 turn/start 响应、再发通知，此时客户端已拿到 turnId）再取消
      let resolveThinking!: () => void
      const thinkingSeen = new Promise<void>((resolve) => {
        resolveThinking = resolve
      })
      const first = session.prompt('长任务', {
        signal: controller.signal,
        timeoutMs: 20_000,
        onEvent: (event) => {
          if (event.type === 'status' && event.stage === 'thinking') resolveThinking()
        }
      })
      await thinkingSeen
      // 上一回合没结束：busy 保护
      await expect(session.prompt('第二条')).rejects.toThrow(
        'Codex app-server session is busy with another prompt'
      )
      controller.abort()
      const firstError = await first.then(
        () => null,
        (err: unknown) => err as Error
      )
      expect(firstError?.name).toBe('AbortError')

      // 取消后的迟到 turn/completed（turn-1）不能打断新回合；服务端确实收到过 turn/interrupt
      const echoed = await session.prompt('现在回我', { timeoutMs: 20_000 })
      expect(JSON.parse(echoed.text)).toEqual({ interruptSeen: true })
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 60_000)

  it('close() 让进行中的回合立刻失败并发出 closed 事件', async () => {
    const dir = makeTempDir('codex-session-close-')
    const script = join(dir, 'app-server.mjs')
    // 这个假服务器对 turn/start 不回完成，回合悬着等 close()
    writeFileSync(
      script,
      `${PREAMBLE}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    HANDSHAKE(msg)
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: THREAD_ID } } })
  } else if (msg.method === 'turn/start') {
    send({ id: msg.id, result: { turn: { id: 'turn-1', status: 'inProgress' } } })
  }
})
`,
      'utf-8'
    )

    const events: AgentDriverEvent[] = []
    const session = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      onEvent: (event) => events.push(event),
      commandOverride: commandFor(script)
    })

    try {
      await session.start()
      const inFlight = session.prompt('不会被回答', { timeoutMs: 20_000 })
      session.close()
      const err = await inFlight.then(
        () => null,
        (e: unknown) => e as Error
      )
      expect(err?.message).toContain('session closed')
      expect(session.isClosed).toBe(true)
      expect(events.some((event) => event.type === 'closed')).toBe(true)
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 60_000)

  it('turn/start 响应还没带 turnId 时取消：先保持 busy 不当作空闲，拿到 turnId 后补发 turn/interrupt，迟到完成不干扰新回合', async () => {
    const dir = makeTempDir('codex-session-cancel-race-')
    const script = join(dir, 'app-server.mjs')
    writeFileSync(
      script,
      `${PREAMBLE.replace(
        "let THREAD_ID = 'thread-1'",
        "let THREAD_ID = 'thread-1'\nlet interruptSeen = false\nlet turnStarts = 0"
      )}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    HANDSHAKE(msg)
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: THREAD_ID } } })
  } else if (msg.method === 'turn/start') {
    turnStarts++
    const turnId = 'turn-' + turnStarts
    const first = turnStarts === 1
    setTimeout(() => {
      send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } })
      if (!first) {
        send({ method: 'item/completed', params: { threadId: THREAD_ID, turnId, item: { type: 'agentMessage', id: 'm2', text: JSON.stringify({ interruptSeen }) } } })
        send({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'completed', error: null } } })
      }
    }, 80)
  } else if (msg.method === 'turn/interrupt') {
    interruptSeen = true
    send({ id: msg.id, result: {} })
    if (msg.params.turnId === 'turn-1') {
      setTimeout(() => {
        send({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: 'turn-1', status: 'interrupted', error: null } } })
      }, 140)
    }
  }
})
`,
      'utf-8'
    )

    const session = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      commandOverride: commandFor(script)
    })
    try {
      await session.start()
      const controller = new AbortController()
      const first = session.prompt('等待 turnId 的长任务', {
        signal: controller.signal,
        timeoutMs: 20_000
      })
      // turn/start 响应还没回来：本地先取消，此时 turnId 未知
      controller.abort()
      const firstErr = await first.then(
        () => null,
        (error: unknown) => error as Error
      )
      expect(firstErr?.name).toBe('AbortError')
      // 还不知道 turnId 的已取消回合不能被当作空闲
      await expect(session.prompt('第二条')).rejects.toThrow(
        'Codex app-server session is busy with another prompt'
      )

      // 等 turn/start 响应到达、补发 turn/interrupt 并收到远端 interrupted
      const deadline = Date.now() + 3_000
      let echoed: AgentDriverEvent[] = []
      let nextText: string | null = null
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 60))
        try {
          const next = await session.prompt('现在回我', {
            timeoutMs: 20_000,
            onEvent: (event) => echoed.push(event)
          })
          nextText = next.text
          break
        } catch (error) {
          if (!(error instanceof Error) || !error.message.includes('busy with another prompt')) throw error
        }
      }
      expect(nextText).not.toBeNull()
      expect(JSON.parse(nextText!)).toEqual({ interruptSeen: true })
      void echoed
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 60_000)

  it('turn/interrupt 返回失败时不静默：诊断保留 failed 且不冒充已取消', async () => {
    const dir = makeTempDir('codex-session-interrupt-failed-')
    const script = join(dir, 'app-server.mjs')
    writeFileSync(
      script,
      `${PREAMBLE}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    HANDSHAKE(msg)
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: THREAD_ID } } })
  } else if (msg.method === 'turn/start') {
    setTimeout(() => {
      send({ id: msg.id, result: { turn: { id: 'turn-1', status: 'inProgress' } } })
    }, 60)
  } else if (msg.method === 'turn/interrupt') {
    send({ id: msg.id, error: { code: -32000, message: 'interrupt denied by server' } })
  }
})
`,
      'utf-8'
    )

    const session = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      commandOverride: commandFor(script)
    })
    try {
      await session.start()
      const controller = new AbortController()
      const first = session.prompt('打断会被拒绝的任务', {
        signal: controller.signal,
        timeoutMs: 20_000
      })
      controller.abort()
      const firstErr = await first.then(
        () => null,
        (error: unknown) => error as Error
      )
      expect(firstErr?.name).toBe('AbortError')

      const deadline = Date.now() + 3_000
      while (Date.now() < deadline && session.getStopDiagnostic()?.outcome !== 'failed') {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      const diagnostic = session.getStopDiagnostic()
      expect(diagnostic).toMatchObject({
        outcome: 'failed',
        scope: 'root_turn',
        confirmed: false,
        mechanism: 'turn_cancel',
        descendants: 'not_verified'
      })
      expect(diagnostic?.detail).toContain('interrupt denied by server')
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 60_000)

  it('挂上宿主 MCP 时 thread/start 带线程配置；启动后核实 ready；日志与护照如实且不泄令牌（规格 §7.2）', async () => {
    const dir = makeTempDir('codex-session-hostmcp-')
    const script = join(dir, 'app-server.mjs')
    const paramsPath = join(dir, 'start-params.jsonl')
    writeFileSync(script, DUMP_THREAD_START(paramsPath), 'utf-8')

    const token = 'a'.repeat(64)
    const session = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      hostMcpServer: hostMcpServer(token),
      commandOverride: commandFor(script)
    })
    try {
      // 挂上即 pending：配置已交给线程，还没收到就绪证据
      expect(session.hostMcpStatus).toBe('pending')
      await session.start()
      // 不发提示词核实：mcpServerStatus/list 里 connected 且 tools 有工具 → ready
      expect(session.hostMcpStatus).toBe('ready')
      await session.prompt('看一眼线程配置', { timeoutMs: 20_000 })
      const records = readFileSync(paramsPath, 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { kind: string; params: Record<string, unknown> })
      expect(records).toHaveLength(1)
      const config = records[0].params.config as Record<string, unknown>
      expect(config['mcp_servers.tk-money-ade.url']).toBe('http://127.0.0.1:4545/mcp')
      expect(config['mcp_servers.tk-money-ade.http_headers']).toEqual({
        Authorization: `Bearer ${token}`
      })

      // 日志里不能出现令牌和地址；[thread] 行只标 mcp=yes，结算行带 tools 数
      const log = readFileSync(join(dir, 'run.log'), 'utf-8')
      expect(log).not.toContain(token)
      expect(log).not.toContain('127.0.0.1:4545')
      expect(log).toMatch(/\[thread\] id=thread-fresh model=default ephemeral=true mcp=yes/)
      expect(log).toContain('[mcp] tk-money-ade state=ready tools=1')
      expect(log).toMatch(/\[sent\] thread\/start/)

      // 能力护照：mcp.http 是 unverified（路径已实现，无宿主验证记录），没有任何 verified
      const snapshot = session.capabilityPassport!
      expect(resolveAgentCapability(snapshot, 'mcp.http').state).toBe('unverified')
      expect(resolveAgentCapability(snapshot, 'mcp.stdio').state).toBe('unsupported')
      for (const claim of snapshot.claims) {
        expect(claim.state).not.toBe('verified')
      }
      expect(snapshot.adapterVersion).toBe(CODEX_APP_SERVER_SESSION_ADAPTER_VERSION)
      expect(CODEX_APP_SERVER_SESSION_ADAPTER_VERSION).toBe('codex-app-server-session/v3')
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 60_000)

  it('mcpServerStatus/list 的 tools 是对象或数组都能数出工具数（2026-12-19 实测对象形状）', async () => {
    const dir = makeTempDir('codex-session-mcp-tools-')
    const arrayAnswer = {
      data: [
        {
          name: 'tk-money-ade',
          runtimeStatus: 'connected',
          tools: [
            { name: 'ade_work_order_read', description: 'read', inputSchema: {} },
            { name: 'ade_workspace_read', description: 'read', inputSchema: {} }
          ]
        }
      ],
      nextCursor: null
    }
    const paramsPath = join(dir, 'params.jsonl')
    const script = join(dir, 'app-server.mjs')
    writeFileSync(script, DUMP_THREAD_START(paramsPath, { listAnswer: arrayAnswer }), 'utf-8')

    const session = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      hostMcpServer: hostMcpServer('e'.repeat(64)),
      commandOverride: commandFor(script)
    })
    try {
      await session.start()
      expect(session.hostMcpStatus).toBe('ready')
      const log = readFileSync(join(dir, 'run.log'), 'utf-8')
      expect(log).toContain('[mcp] tk-money-ade state=ready tools=2')
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 60_000)

  it('startupStatus/updated 通知先定论：ready 收下，failed/cancelled 判失败，start() 都不失败', async () => {
    const startingList = {
      data: [{ name: 'tk-money-ade', runtimeStatus: 'starting', tools: [] }],
      nextCursor: null
    }
    for (const [notify, expected] of [
      ['ready', 'ready'],
      ['failed', 'failed'],
      ['cancelled', 'failed']
    ] as const) {
      const dir = makeTempDir('codex-session-mcp-notify-')
      const paramsPath = join(dir, 'params.jsonl')
      const script = join(dir, 'app-server.mjs')
      writeFileSync(
        script,
        DUMP_THREAD_START(paramsPath, { listAnswer: startingList, startupStatus: notify }),
        'utf-8'
      )
      const session = new CodexAppServerSession({
        workDir: dir,
        logPath: join(dir, 'run.log'),
        hostMcpServer: hostMcpServer('f'.repeat(64)),
        commandOverride: commandFor(script)
      })
      try {
        // 挂载失败不让 start 失败：这条会话留在常驻通道上退信封模式（规格 §8.4）
        await expect(session.start()).resolves.toMatchObject({ sessionId: 'thread-fresh' })
        expect(session.hostMcpStatus).toBe(expected)
        const log = readFileSync(join(dir, 'run.log'), 'utf-8')
        expect(log).toContain(`[mcp] tk-money-ade state=${expected} tools=`)
        expect(log).not.toContain('state=starting')
      } finally {
        session.close()
        await session.waitForExit()
      }
    }
  }, 60_000)

  it('宽容解析：别的服务和认不出的状态不更新 hostMcpStatus（保持不猜）', async () => {
    const dir = makeTempDir('codex-session-mcp-notify-tolerant-')
    const paramsPath = join(dir, 'params.jsonl')
    const script = join(dir, 'app-server.mjs')
    writeFileSync(
      script,
      DUMP_THREAD_START(paramsPath, {
        listAnswer: { data: [{ name: 'tk-money-ade', runtimeStatus: 'starting', tools: [] }], nextCursor: null },
        startupStatus: 'starting',
        extraNotifications: [
          { name: 'other-server', status: 'failed' },
          { status: 'weird-shape' },
          { status: 'ready' }
        ]
      }),
      'utf-8'
    )
    const session = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      hostMcpServer: hostMcpServer('1'.repeat(64)),
      commandOverride: commandFor(script)
    })
    try {
      await session.start()
      expect(session.hostMcpStatus).toBe('ready')
      const log = readFileSync(join(dir, 'run.log'), 'utf-8')
      expect(log).toContain('[mcp] tk-money-ade state=ready tools=')
      // 别的服务和认不出的状态都不能更新宿主这个服务的状态
      expect(log).not.toContain('[mcp] tk-money-ade state=failed')
      expect(log).not.toContain('state=weird')
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 60_000)

  it('挂载失败不算就绪：toolsError 判 failed，列表里没有宿主条目到上限保持 pending', async () => {
    // connected 但带 toolsError → failed
    const withToolsError = {
      data: [
        {
          name: 'tk-money-ade',
          runtimeStatus: 'connected',
          tools: {},
          toolsError: 'tools/list failed after 3 attempts'
        }
      ],
      nextCursor: null
    }
    // 列表里没有宿主这个服务 → 一直等到上限，保持 pending
    const missing = {
      data: [{ name: 'other-server', runtimeStatus: 'connected', tools: {} }],
      nextCursor: null
    }
    for (const [listAnswer, expected] of [
      [withToolsError, 'failed'],
      [missing, 'pending']
    ] as const) {
      const dir = makeTempDir('codex-session-mcp-fail-')
      const paramsPath = join(dir, 'params.jsonl')
      const script = join(dir, 'app-server.mjs')
      writeFileSync(
        script,
        DUMP_THREAD_START(paramsPath, { listAnswer }),
        'utf-8'
      )
      const session = new CodexAppServerSession({
        workDir: dir,
        logPath: join(dir, 'run.log'),
        hostMcpServer: hostMcpServer('2'.repeat(64)),
        // 到上限不让 start 卡太久：pending 用短上限
        ...(expected === 'pending' ? { hostMcpSettleTimeoutMs: 400 } : {}),
        commandOverride: commandFor(script)
      })
      try {
        await expect(session.start()).resolves.toMatchObject({ sessionId: 'thread-fresh' })
        expect(session.hostMcpStatus).toBe(expected)
        const log = readFileSync(join(dir, 'run.log'), 'utf-8')
        if (expected === 'failed') {
          expect(log).toContain('[mcp] tk-money-ade state=failed tools=')
        } else {
          expect(log).toContain('[mcp] tk-money-ade state=pending tools=?')
        }
      } finally {
        session.close()
        await session.waitForExit()
      }
    }
  }, 60_000)

  it('续接带同一份声明（2026-12-19 实测 resume config 生效）；续接失败退回新开也用它', async () => {
    const dir = makeTempDir('codex-session-mcp-resume-')
    // 参数落到单独文件，日志里不能出现令牌
    const resumeOkParams = join(dir, 'params-ok.jsonl')
    const resumeFailParams = join(dir, 'params-fail.jsonl')
    const resumeOkScript = join(dir, 'app-server-ok.mjs')
    writeFileSync(resumeOkScript, DUMP_THREAD_START(resumeOkParams, { resumeOk: true }), 'utf-8')
    const resumeFailScript = join(dir, 'app-server-fail.mjs')
    writeFileSync(resumeFailScript, DUMP_THREAD_START(resumeFailParams, { resumeOk: false }), 'utf-8')

    const readRecords = (path: string): Array<{ kind: string; params: Record<string, unknown> }> =>
      readFileSync(path, 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { kind: string; params: Record<string, unknown> })

    const token = 'b'.repeat(64)
    const session = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      resumeSessionId: 'thread-stored',
      hostMcpServer: hostMcpServer(token),
      commandOverride: commandFor(resumeOkScript)
    })
    try {
      await session.start()
      expect(session.sessionId).toBe('thread-stored')
      // 续接请求带 config，且与本次构建签发的声明相同（服务每次重签，令牌轮换由它负责）
      const resumed = readRecords(resumeOkParams)
      expect(resumed).toHaveLength(1)
      expect(resumed[0]).toMatchObject({ kind: 'resume', params: { threadId: 'thread-stored', excludeTurns: true } })
      const resumeConfig = resumed[0].params.config as Record<string, unknown>
      expect(resumeConfig['mcp_servers.tk-money-ade.url']).toBe('http://127.0.0.1:4545/mcp')
      expect(resumeConfig['mcp_servers.tk-money-ade.http_headers']).toEqual({
        Authorization: `Bearer ${token}`
      })
      expect(session.hostMcpStatus).toBe('ready')
      const log = readFileSync(join(dir, 'run.log'), 'utf-8')
      expect(log).not.toContain(token)
      expect(log).not.toContain('127.0.0.1:4545')
    } finally {
      session.close()
      await session.waitForExit()
    }

    // 空线程没有 rollout，续接失败退回新开：同一份声明跟着写进新线程的 thread/start
    const fallback = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'run2.log'),
      resumeSessionId: 'thread-stored',
      hostMcpServer: hostMcpServer(token),
      commandOverride: commandFor(resumeFailScript)
    })
    try {
      await fallback.start()
      expect(fallback.sessionId).toBe('thread-fresh')
      const records = readRecords(resumeFailParams)
      expect(records.map((record) => record.kind)).toEqual(['resume', 'start'])
      const startConfig = records[1].params.config as Record<string, unknown>
      expect(startConfig['mcp_servers.tk-money-ade.http_headers']).toEqual({
        Authorization: `Bearer ${token}`
      })
      const log = readFileSync(join(dir, 'run2.log'), 'utf-8')
      expect(log).not.toContain(token)
      expect(log).not.toContain('127.0.0.1:4545')
      expect(log).toContain('starting a new thread')
    } finally {
      fallback.close()
      await fallback.waitForExit()
    }
  }, 60_000)

  it('没挂宿主 MCP 时行为与改动前一致：不带 config、不轮询、hostMcpStatus 恒为 null', async () => {
    const dir = makeTempDir('codex-session-nomcp-')
    const script = join(dir, 'app-server.mjs')
    writeFileSync(script, `${PREAMBLE}${ECHO_THREAD_START()}`, 'utf-8')

    const session = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      commandOverride: commandFor(script)
    })
    try {
      await session.start()
      const echoed = JSON.parse((await session.prompt('普通回合', { timeoutMs: 20_000 })).text) as {
        start: Record<string, unknown>
      }
      expect(echoed.start.config).toBeUndefined()
      const log = readFileSync(join(dir, 'run.log'), 'utf-8')
      expect(log).toMatch(/mcp=no/)
      expect(log).not.toContain('[mcp] tk-money-ade')
      expect(resolveAgentCapability(session.capabilityPassport!, 'mcp.http').state).toBe('unsupported')
      expect(session.hostMcpStatus).toBeNull()
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 60_000)

  it('spawn 参数携带 app-server 与裁剪覆盖（-c mcp_servers={} / features.apps=false）', async () => {
    const dir = makeTempDir('codex-session-')
    const script = join(dir, 'app-server.mjs')
    const argvPath = join(dir, 'argv.json')
    writeFileSync(
      script,
      `${PREAMBLE}
import { writeFileSync as writeArgv } from 'node:fs'
writeArgv(${JSON.stringify(argvPath)}, JSON.stringify(process.argv.slice(2)))
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') HANDSHAKE(msg)
  else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: THREAD_ID }, model: 'gpt-argv' } })
})
`,
      'utf-8'
    )

    const session = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      commandOverride: commandFor(script)
    })
    try {
      await session.start()
      const argv: string[] = JSON.parse(readFileSync(argvPath, 'utf8'))
      expect(argv[0]).toBe('app-server')
      expect(argv.slice(1)).toEqual(['-c', 'mcp_servers={}', '-c', 'features.apps=false'])
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)
})
