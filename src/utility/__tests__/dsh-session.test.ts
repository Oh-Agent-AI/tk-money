import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DshAcpSession,
  type AcpMcpHttpServer,
  type AcpMcpStdioServer,
  type DshSessionEvent
} from '../runtime/dsh-acp-client'
import {
  captureRequests,
  cleanupAgentDirs,
  commandFor,
  PREAMBLE,
  readCapturedRequests
} from './acp-agent-mock'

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

/**
 * 覆盖 stdio（args/env）与 Streamable HTTP（headers）两种声明；每个用例重新构造以断言调用方数组未被修改。
 * 锁定 ACP SDK 1.4.0 的 zod schema 将 args/env/headers 设为必填，缺失会被 vecSkipError 静默丢弃，
 * 所以这里一律显式提供数组（即使为空也要传 []）。
 */
function mcpServersFixture(): [AcpMcpStdioServer, AcpMcpHttpServer] {
  return [
    {
      name: 'tk-money-stdio',
      command: process.execPath,
      args: ['tk-money-mcp-server.mjs', '--stdio'],
      env: [
        { name: 'TK_MONEY_PROJECT_ID', value: 'proj-1' },
        { name: 'TK_MONEY_RUN_ID', value: 'run-1' }
      ]
    },
    {
      type: 'http',
      name: 'tk-money-http',
      url: 'http://127.0.0.1:43119/mcp',
      headers: [
        { name: 'Authorization', value: 'Bearer test-token' },
        { name: 'X-TK-Run', value: 'run-1' }
      ]
    }
  ]
}

describe('DshAcpSession', () => {
  it('keeps one process and one session across two prompts, and streams a tool call', async () => {
    const dir = makeTempDir('dsh-session-')
    const script = join(dir, 'agent.mjs')
    writeFileSync(
      script,
      `${PREAMBLE}
let inits = 0
let prompts = 0
let firstPromptId = null
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    inits++
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: SESSION_ID, configOptions: [{ id: 'model', category: 'model', currentValue: '["deepseek-account","deepseek-flash"]', options: [{ group: 'deepseek-account', name: 'DeepSeek Account', options: [{ value: '["deepseek-account","deepseek-flash"]', name: 'DeepSeek-V4.1-Flash' }] }] }] } })
  } else if (msg.method === 'session/set_config_option') {
    // 宿主在没人指定模型时会把目录默认（账号路由）下发到这里；真实 DSH 会应答，假 Agent 也必须应答
    send({ id: msg.id, result: { configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    prompts++
    if (prompts === 1) {
      firstPromptId = msg.id
      send({ method: 'session/update', params: { sessionId: SESSION_ID, update: { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Read file', status: 'pending', kind: 'read' } } })
      send({ id: 900, method: 'session/request_permission', params: { sessionId: SESSION_ID, toolCall: { toolCallId: 'call-1', title: 'Read file' }, options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } })
    } else {
      chunk(JSON.stringify({ turn: prompts, inits }))
      send({ id: msg.id, result: { stopReason: 'end_turn' } })
    }
  } else if (msg.id === 900) {
    chunk(JSON.stringify({ turn: 1, allowed: msg.result?.outcome?.outcome === 'selected' }))
    send({ id: firstPromptId, result: { stopReason: 'end_turn' } })
  }
})
`,
      'utf-8'
    )

    const events: DshSessionEvent[] = []
    const session = new DshAcpSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      onEvent: (event) => events.push(event),
      onPermission: (request) => {
        expect(request.title).toBe('Read file')
        expect(request.options.map((option) => option.optionId)).toEqual(['allow', 'deny'])
        return { decision: 'allow', optionId: 'allow' }
      },
      commandOverride: commandFor(script)
    })

    try {
      const started = await session.start()
      expect(started.sessionId).toBe('sess-1')

      const first = await session.prompt('first', { timeoutMs: 15_000 })
      expect(first.stopReason).toBe('end_turn')
      expect(JSON.parse(first.text)).toEqual({ turn: 1, allowed: true })

      const second = await session.prompt('second', { timeoutMs: 15_000 })
      expect(JSON.parse(second.text)).toEqual({ turn: 2, inits: 1 })

      const toolEvents = events.filter((event) => event.type === 'tool')
      expect(toolEvents).toHaveLength(1)
      expect(toolEvents[0]).toMatchObject({ id: 'call-1', title: 'Read file', status: 'pending' })
      expect(events.filter((event) => event.type === 'permission')).toHaveLength(1)
      expect(events.filter((event) => event.type === 'turn-end')).toHaveLength(2)
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('resumes an existing DSH session instead of opening a new one', async () => {
    const dir = makeTempDir('dsh-session-resume-')
    const script = join(dir, 'agent.mjs')
    const callsLog = join(dir, 'calls.log')
    // 实测 DSH（2026-12-13）：session/resume 的应答里只有 configOptions，不回 sessionId
    writeFileSync(
      script,
      `${PREAMBLE}
import { appendFileSync } from 'node:fs'
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  appendFileSync(${JSON.stringify(callsLog)}, msg.method + '\\n')
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } }, authMethods: [] } })
  } else if (msg.method === 'session/resume') {
    send({ id: msg.id, result: { configOptions: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-brand-new', configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    chunk('接着说', msg.params.sessionId)
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`,
      'utf-8'
    )

    const session = new DshAcpSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      sessionPersistence: 'persistent',
      resumeSessionId: 'sess-stored-1',
      commandOverride: commandFor(script)
    })

    try {
      const started = await session.start()
      // 续接成功：沿用库里存的会话 id，之后的消息也发到同一个原生会话
      expect(started.sessionId).toBe('sess-stored-1')
      const reply = await session.prompt('continue', { timeoutMs: 15_000 })
      expect(reply.stopReason).toBe('end_turn')
      expect(readFileSync(callsLog, 'utf-8').trim().split('\n')).toEqual([
        'initialize',
        'session/resume',
        'session/prompt'
      ])
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('ephemeral 忽略旧原生会话并在本地关闭时请求 session/close', async () => {
    const dir = makeTempDir('dsh-session-ephemeral-')
    const script = join(dir, 'agent.mjs')
    const callsLog = join(dir, 'calls.log')
    const runLog = join(dir, 'run.log')
    writeFileSync(
      script,
      `${PREAMBLE}
import { appendFileSync } from 'node:fs'
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  appendFileSync(${JSON.stringify(callsLog)}, msg.method + '\\n')
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } }, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-ephemeral-new', configOptions: [] } })
  } else if (msg.method === 'session/resume') {
    send({ id: msg.id, result: { configOptions: [] } })
  }
})
`,
      'utf-8'
    )
    const session = new DshAcpSession({
      workDir: dir,
      logPath: runLog,
      sessionPersistence: 'ephemeral',
      resumeSessionId: 'sess-old-native',
      commandOverride: commandFor(script)
    })
    try {
      expect((await session.start()).sessionId).toBe('sess-ephemeral-new')
      expect(readFileSync(callsLog, 'utf-8').trim().split('\n')).toEqual(['initialize', 'session/new'])
      session.close()
      await session.waitForExit()
      expect(readFileSync(runLog, 'utf-8')).toContain('[sent] session/close')
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('falls back to a new session when the stored one cannot be resumed', async () => {
    const dir = makeTempDir('dsh-session-resume-fallback-')
    const script = join(dir, 'agent.mjs')
    writeFileSync(
      script,
      `${PREAMBLE}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } }, authMethods: [] } })
  } else if (msg.method === 'session/resume') {
    send({ id: msg.id, error: { code: -32000, message: 'session not found' } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-brand-new', configOptions: [] } })
  }
})
`,
      'utf-8'
    )

    const session = new DshAcpSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      sessionPersistence: 'persistent',
      resumeSessionId: 'sess-stored-1',
      commandOverride: commandFor(script)
    })

    try {
      // 续接失败就另开一个：如实报告新会话的 id，不冒充旧的
      expect((await session.start()).sessionId).toBe('sess-brand-new')
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('sends caller-provided stdio and http mcpServers unchanged to session/new', async () => {
    const dir = makeTempDir('dsh-session-mcp-new-')
    const script = join(dir, 'agent.mjs')
    const capturePath = join(dir, 'capture.jsonl')
    writeFileSync(
      script,
      `${PREAMBLE}
${captureRequests(capturePath)}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  __captureRequest(msg)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-mcp-new', configOptions: [] } })
  }
})
`,
      'utf-8'
    )
    const mcpServers = mcpServersFixture()
    const before = JSON.stringify(mcpServers)
    const session = new DshAcpSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      mcpServers,
      commandOverride: commandFor(script)
    })

    try {
      expect((await session.start()).sessionId).toBe('sess-mcp-new')
      const captured = readCapturedRequests(capturePath)
      expect(captured.map((request) => request.method)).toEqual(['session/new'])
      expect(captured[0].params.cwd).toBe(dir)
      expect(captured[0].params.mcpServers).toEqual(mcpServers)
      // env / headers 在 wire 上仍是 { name, value }[]，不能丢字段或变成对象映射
      const wire = captured[0].params.mcpServers as [AcpMcpStdioServer, AcpMcpHttpServer]
      expect(wire[0].args).toEqual(mcpServers[0].args)
      expect(wire[0].env).toEqual(mcpServers[0].env)
      expect(Array.isArray(wire[0].env)).toBe(true)
      expect(wire[1].headers).toEqual(mcpServers[1].headers)
      expect(Array.isArray(wire[1].headers)).toBe(true)
      expect(JSON.stringify(mcpServers)).toBe(before)
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('keeps mcpServers as [] on session/new and session/resume when not provided', async () => {
    const dir = makeTempDir('dsh-session-mcp-default-')
    const script = join(dir, 'agent.mjs')
    const capturePath = join(dir, 'capture.jsonl')
    writeFileSync(
      script,
      `${PREAMBLE}
${captureRequests(capturePath)}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  __captureRequest(msg)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } }, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-default-new', configOptions: [] } })
  } else if (msg.method === 'session/resume') {
    send({ id: msg.id, result: { configOptions: [] } })
  }
})
`,
      'utf-8'
    )

    const fresh = new DshAcpSession({
      workDir: dir,
      logPath: join(dir, 'new.log'),
      commandOverride: commandFor(script)
    })
    try {
      expect((await fresh.start()).sessionId).toBe('sess-default-new')
    } finally {
      fresh.close()
      await fresh.waitForExit()
    }

    const resumed = new DshAcpSession({
      workDir: dir,
      logPath: join(dir, 'resume.log'),
      sessionPersistence: 'persistent',
      resumeSessionId: 'sess-default-resume',
      commandOverride: commandFor(script)
    })
    try {
      expect((await resumed.start()).sessionId).toBe('sess-default-resume')
    } finally {
      resumed.close()
      await resumed.waitForExit()
    }

    const captured = readCapturedRequests(capturePath)
    expect(captured.map((request) => request.method)).toEqual(['session/new', 'session/resume'])
    expect(captured[0].params.mcpServers).toEqual([])
    expect(captured[1].params.mcpServers).toEqual([])
  }, 30_000)

  it('sends the same mcpServers on a successful session/resume', async () => {
    const dir = makeTempDir('dsh-session-mcp-resume-')
    const script = join(dir, 'agent.mjs')
    const capturePath = join(dir, 'capture.jsonl')
    writeFileSync(
      script,
      `${PREAMBLE}
${captureRequests(capturePath)}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  __captureRequest(msg)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } }, authMethods: [] } })
  } else if (msg.method === 'session/resume') {
    send({ id: msg.id, result: { configOptions: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-unexpected-new', configOptions: [] } })
  }
})
`,
      'utf-8'
    )
    const mcpServers = mcpServersFixture()
    const before = JSON.stringify(mcpServers)
    const session = new DshAcpSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      sessionPersistence: 'persistent',
      resumeSessionId: 'sess-mcp-resume',
      mcpServers,
      commandOverride: commandFor(script)
    })

    try {
      expect((await session.start()).sessionId).toBe('sess-mcp-resume')
      const captured = readCapturedRequests(capturePath)
      expect(captured.map((request) => request.method)).toEqual(['session/resume'])
      expect(captured[0].params.sessionId).toBe('sess-mcp-resume')
      expect(captured[0].params.cwd).toBe(dir)
      expect(captured[0].params.mcpServers).toEqual(mcpServers)
      const wire = captured[0].params.mcpServers as [AcpMcpStdioServer, AcpMcpHttpServer]
      expect(wire[0].env).toEqual(mcpServers[0].env)
      expect(wire[1].headers).toEqual(mcpServers[1].headers)
      expect(JSON.stringify(mcpServers)).toBe(before)
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('sends the same mcpServers when session/resume fails and falls back to session/new', async () => {
    const dir = makeTempDir('dsh-session-mcp-fallback-')
    const script = join(dir, 'agent.mjs')
    const capturePath = join(dir, 'capture.jsonl')
    writeFileSync(
      script,
      `${PREAMBLE}
${captureRequests(capturePath)}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  __captureRequest(msg)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } }, authMethods: [] } })
  } else if (msg.method === 'session/resume') {
    send({ id: msg.id, error: { code: -32000, message: 'session not found' } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-mcp-fallback', configOptions: [] } })
  }
})
`,
      'utf-8'
    )
    const mcpServers = mcpServersFixture()
    const before = JSON.stringify(mcpServers)
    const logPath = join(dir, 'run.log')
    const session = new DshAcpSession({
      workDir: dir,
      logPath,
      sessionPersistence: 'persistent',
      resumeSessionId: 'sess-mcp-stale',
      mcpServers,
      commandOverride: commandFor(script),
      readHostMcpHandshake: () => ({
        initializeSeen: true,
        toolsListSeen: true,
        lastToolNames: ['ade_work_order_read']
      })
    })

    try {
      expect((await session.start()).sessionId).toBe('sess-mcp-fallback')
      const captured = readCapturedRequests(capturePath)
      // spec 8.4：带声明续接失败后去掉声明重试一次，仍失败才退回 session/new
      expect(captured.map((request) => request.method)).toEqual([
        'session/resume',
        'session/resume',
        'session/new'
      ])
      expect(captured[0].params.mcpServers).toEqual(mcpServers)
      // 重试的那次不带声明（挂不上退信封模式，不换通道）
      expect(captured[1].params.mcpServers).toEqual([])
      expect(captured[2].params.mcpServers).toEqual(mcpServers)
      expect(captured[2].params.mcpServers).toEqual(captured[0].params.mcpServers)
      expect(JSON.stringify(mcpServers)).toBe(before)
      expect(session.hostMcpStatus).toBe('ready')
      // 已观测到证据前未置 ready（回调在核验阶段才返回证据的场景另由单测覆盖）
      const log = readFileSync(logPath, 'utf-8')
      expect(log).toContain('[resume] failed: session not found; opening a new session')
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('retries session/new without the host declarations when mounting them fails (spec 8.4)', async () => {
    const dir = makeTempDir('dsh-session-mcp-new-retry-')
    const script = join(dir, 'agent.mjs')
    const capturePath = join(dir, 'capture.jsonl')
    writeFileSync(
      script,
      `${PREAMBLE}
${captureRequests(capturePath)}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  __captureRequest(msg)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    if (Array.isArray(msg.params.mcpServers) && msg.params.mcpServers.length > 0) {
      send({ id: msg.id, error: { code: -32602, message: 'mcp server failed to start: boom' } })
    } else {
      send({ id: msg.id, result: { sessionId: 'sess-no-mcp', configOptions: [] } })
    }
  }
})
`,
      'utf-8'
    )
    const logPath = join(dir, 'run.log')
    const session = new DshAcpSession({
      workDir: dir,
      logPath,
      mcpServers: mcpServersFixture(),
      commandOverride: commandFor(script)
    })

    try {
      // 挂不上不换通道：去掉声明重试成功，会话正常建立，只是没有工具
      expect((await session.start()).sessionId).toBe('sess-no-mcp')
      expect(session.hostMcpStatus).toBeNull()
      const captured = readCapturedRequests(capturePath)
      expect(captured.map((request) => request.method)).toEqual(['session/new', 'session/new'])
      expect(captured[0].params.mcpServers).toEqual(mcpServersFixture())
      expect(captured[1].params.mcpServers).toEqual([])
      const log = readFileSync(logPath, 'utf-8')
      expect(log).toContain(
        '[new] failed with host mcpServers (mcp server failed to start: boom); retrying without them (spec 8.4)'
      )
      // 原因行不带令牌与地址（spec §7.3 同一纪律）
      expect(log).not.toContain('test-token')
      expect(log).not.toContain('http://127.0.0.1:43119/mcp')
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('still rejects when session/new fails with and without the host declarations', async () => {
    const dir = makeTempDir('dsh-session-mcp-new-fail-')
    const script = join(dir, 'agent.mjs')
    writeFileSync(
      script,
      `${PREAMBLE}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, error: { code: -32602, message: 'mcp server failed to start: boom' } })
  }
})
`,
      'utf-8'
    )
    const logPath = join(dir, 'run.log')
    const session = new DshAcpSession({
      workDir: dir,
      logPath,
      mcpServers: mcpServersFixture(),
      commandOverride: commandFor(script)
    })

    try {
      // 去掉声明重试仍失败：照旧抛错
      await expect(session.start()).rejects.toThrow('mcp server failed to start: boom')
      const log = readFileSync(logPath, 'utf-8')
      expect(log).toContain(
        '[new] failed with host mcpServers (mcp server failed to start: boom); retrying without them (spec 8.4)'
      )
      expect(log).toContain('[new] failed without host mcpServers (mcp server failed to start: boom); giving up')
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('answers a denied permission with cancelled and still completes the turn', async () => {
    const dir = makeTempDir('dsh-session-deny-')
    const script = join(dir, 'agent.mjs')
    writeFileSync(
      script,
      `${PREAMBLE}
let promptId = null
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: SESSION_ID, configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    promptId = msg.id
    send({ id: 901, method: 'session/request_permission', params: { sessionId: SESSION_ID, toolCall: { toolCallId: 'call-9', title: 'Write file' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } })
  } else if (msg.id === 901) {
    chunk(JSON.stringify({ outcome: msg.result?.outcome?.outcome ?? null }))
    send({ id: promptId, result: { stopReason: 'end_turn' } })
  }
})
`,
      'utf-8'
    )

    const session = new DshAcpSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      onPermission: () => null,
      commandOverride: commandFor(script)
    })

    try {
      await session.start()
      const result = await session.prompt('deny me', { timeoutMs: 15_000 })
      expect(JSON.parse(result.text)).toEqual({ outcome: 'cancelled' })
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('非 allow 且存在 reject 选项时回 selected reject option（不拿 cancelled 挂住 ACP 回合）', async () => {
    const dir = makeTempDir('dsh-perm-reject-')
    const script = join(dir, 'agent.mjs')
    writeFileSync(
      script,
      `${PREAMBLE}
let promptId = null
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: SESSION_ID, configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    promptId = msg.id
    send({ id: 902, method: 'session/request_permission', params: { sessionId: SESSION_ID, toolCall: { toolCallId: 'call-r', title: 'ls -la' }, options: [
      { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject-1', name: 'Reject', kind: 'reject_once' },
      { optionId: 'reject-always', name: 'Always reject', kind: 'reject_always' }
    ] } })
  } else if (msg.id === 902) {
    chunk(JSON.stringify({ outcome: msg.result?.outcome ?? null }))
    send({ id: promptId, result: { stopReason: 'end_turn' } })
  }
})
`,
      'utf-8'
    )
    const session = new DshAcpSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      onPermission: () => null,
      commandOverride: commandFor(script)
    })
    try {
      await session.start()
      const result = await session.prompt('deny with reject option', { timeoutMs: 15_000 })
      expect(JSON.parse(result.text)).toEqual({
        outcome: { outcome: 'selected', optionId: 'reject-1' }
      })
      expect(result.stopReason).toBe('end_turn')
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('does not call session/list for cli_dsh when readNativeTitle is invoked', async () => {
    const dir = makeTempDir('dsh-session-no-list-')
    const script = join(dir, 'agent.mjs')
    const callsLog = join(dir, 'calls.log')
    writeFileSync(
      script,
      `${PREAMBLE}
import { appendFileSync } from 'node:fs'
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  appendFileSync(${JSON.stringify(callsLog)}, msg.method + '\\n')
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-dsh-1', configOptions: [] } })
  }
})
`,
      'utf-8'
    )

    const session = new DshAcpSession({
      runtimeId: 'cli_dsh',
      workDir: dir,
      logPath: join(dir, 'run.log'),
      commandOverride: commandFor(script)
    })

    try {
      await session.start()
      expect(await session.readNativeTitle(5_000)).toBeNull()
      expect(readFileSync(callsLog, 'utf-8').trim().split('\n')).toEqual([
        'initialize',
        'session/new'
      ])
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('spawns an isolated bundled command without unrelated host secrets', async () => {
    const dir = makeTempDir('dsh-session-env-')
    const script = join(dir, 'agent.mjs')
    const envFile = join(dir, 'child-env.json')
    writeFileSync(
      script,
      `${PREAMBLE}
import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env))
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-env-1', configOptions: [] } })
  }
})
`,
      'utf-8'
    )

    const previous = new Map<string, string | undefined>()
    for (const key of ['TK_MONEY_TEST_SECRET', 'ADE_DATA_DIR', 'DSH_HOME']) {
      previous.set(key, process.env[key])
    }
    process.env.TK_MONEY_TEST_SECRET = 'do-not-leak'
    process.env.ADE_DATA_DIR = join(dir, 'host-data')
    process.env.DSH_HOME = join(dir, 'host-home')

    const session = new DshAcpSession({
      runtimeId: 'cli_dsh',
      workDir: dir,
      logPath: join(dir, 'run.log'),
      commandOverride: {
        ...commandFor(script),
        envPolicy: 'isolated',
        dshSource: 'bundled',
        dshVersion: '0.3.0-rc.3',
        env: { DSH_HOME: join(dir, 'isolated-home'), DSH_AGENTS_HOME: join(dir, 'isolated-agents') }
      }
    })

    try {
      await session.start()
      const childEnv = JSON.parse(readFileSync(envFile, 'utf-8')) as Record<string, string>
      expect(childEnv.DSH_HOME).toBe(join(dir, 'isolated-home'))
      expect(childEnv.DSH_AGENTS_HOME).toBe(join(dir, 'isolated-agents'))
      expect(childEnv.TK_MONEY_TEST_SECRET).toBeUndefined()
      expect(childEnv.ADE_DATA_DIR).toBeUndefined()
      expect(childEnv.DSH_HOME).not.toBe(join(dir, 'host-home'))
      expect(readFileSync(join(dir, 'run.log'), 'utf-8')).toContain(
        'source=bundled version=0.3.0-rc.3'
      )
    } finally {
      session.close()
      await session.waitForExit()
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }, 30_000)
})


describe('DshAcpSession hostMcpStatus 真实握手核验（G13）', () => {
  const readyEvidence = {
    initializeSeen: true,
    toolsListSeen: true,
    lastToolNames: ['ade_work_order_read', 'ade_team_list_members'],
    toolNamesCount: 2
  }

  async function runWithScript(body: string, extraOptions: Record<string, unknown> = {}) {
    const dir = makeTempDir('dsh-mcp-handshake-')
    const script = join(dir, 'agent.mjs')
    writeFileSync(script, `${PREAMBLE}\n${body}\n`, 'utf-8')
    const session = new DshAcpSession({
      workDir: dir,
      logPath: join(dir, 'run.log'),
      commandOverride: commandFor(script),
      mcpServers: mcpServersFixture(),
      hostMcpHandshakeTimeoutMs: 150,
      hostMcpHandshakePollMs: 10,
      ...extraOptions
    })
    try {
      const startedAt = Date.now()
      const started = await session.start()
      const startMs = Date.now() - startedAt
      return { session, statusAtReturn: session.hostMcpStatus, started, startMs }
    } finally {
      session.close()
      await session.waitForExit(3_000)
    }
  }

  const plainNewScript = `
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-mcp-pending', configOptions: [] } })
  }
})`

  it('session/new 成功但未观测到真实 MCP 证据（无观测回调）→ 保持 pending，不谎报 ready', async () => {
    const { statusAtReturn, started } = await runWithScript(plainNewScript)
    expect(started.sessionId).toBe('sess-mcp-pending')
    expect(statusAtReturn).toBe('pending')
  })

  it('只有 initialize 没有 tools/list → 有界超时后仍 pending，start 正常返回', async () => {
    const { statusAtReturn, startMs } = await runWithScript(plainNewScript, {
      readHostMcpHandshake: () => ({
        initializeSeen: true,
        toolsListSeen: false,
        lastToolNames: null
      })
    })
    expect(statusAtReturn).toBe('pending')
    // 只量 start()：原先的窗口把 finally 里的 close() + waitForExit(3_000) 收尾也算进去了，
    // 机器一忙就超 3s（全量并行下实测 5110ms），量到的不是「握手等待是否有界」。
    expect(startMs).toBeGreaterThanOrEqual(120)
    // 上界只为排除「无限等待」：start() 里还有拉起子进程与 ACP 往返，繁忙时给足余量。
    expect(startMs).toBeLessThan(15_000)
  })

  it('延迟到达的 initialize + tools/list 证据在有界宽限内被捕获 → ready', async () => {
    let ready = false
    setTimeout(() => {
      ready = true
    }, 40)
    const { statusAtReturn } = await runWithScript(plainNewScript, {
      readHostMcpHandshake: () => (ready ? readyEvidence : { initializeSeen: false, toolsListSeen: false })
    })
    expect(statusAtReturn).toBe('ready')
  })

  it('mcpServers 为空时不读握手回调，hostMcpStatus 恒为 null', async () => {
    const { statusAtReturn } = await runWithScript(plainNewScript, {
      mcpServers: [],
      readHostMcpHandshake: () => {
        throw new Error('should not read handshake observer without mcpServers')
      }
    })
    expect(statusAtReturn).toBeNull()
  })
})
