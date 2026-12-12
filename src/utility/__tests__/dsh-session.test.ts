import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DshAcpSession, type DshSessionEvent } from '../runtime/dsh-acp-client'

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

const PREAMBLE = `import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const chunk = (text) => send({ method: 'session/update', params: { sessionId: SESSION_ID, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
let SESSION_ID = 'sess-1'
`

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
    writeFileSync(
      script,
      `${PREAMBLE}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } }, authMethods: [] } })
  } else if (msg.method === 'session/resume') {
    send({ id: msg.id, result: { sessionId: msg.params.sessionId, configOptions: [] } })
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
      resumeSessionId: 'sess-stored-1',
      commandOverride: commandFor(script)
    })

    try {
      const started = await session.start()
      expect(started.sessionId).toBe('sess-stored-1')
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
})
