import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentSessionService } from '../agent-session/service'
import { AdeStore } from '../db/store'
import { DshAcpSession } from '../runtime/dsh-acp-client'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function setupProject(store: AdeStore): string {
  return store.createProject({
    name: '会话服务测试',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  }).id
}

const PREAMBLE = `import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const chunk = (text) => send({ method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
`

describe('AgentSessionService', () => {
  it('opens a session, streams events, answers a permission and persists the transcript', async () => {
    const dir = makeTempDir('agent-session-service-')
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
    send({ id: msg.id, result: { sessionId: 'sess-1', configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    promptId = msg.id
    send({ method: 'session/update', params: { sessionId: 'sess-1', update: { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Read file', status: 'pending', kind: 'read' } } })
    chunk('hello')
    send({ id: 900, method: 'session/request_permission', params: { sessionId: 'sess-1', toolCall: { toolCallId: 'call-1', title: 'Read file' }, options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }] } })
  } else if (msg.id === 900) {
    chunk(msg.result?.outcome?.outcome === 'selected' ? ' allowed' : ' denied')
    send({ id: promptId, result: { stopReason: 'end_turn' } })
  }
})
`,
      'utf-8'
    )

    const store = new AdeStore(':memory:')
    const service = new AgentSessionService(store, {
      dataDir: dir,
      createSession: (options) =>
        new DshAcpSession({
          ...options,
          commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
        })
    })

    try {
      const projectId = setupProject(store)
      service.onEvent(({ sessionId, event }) => {
        if (event.type === 'permission') {
          const payload = event.payload as { requestId: number }
          // 让 handlePermission 先注册 resolver
          setTimeout(() => service.answerPermission(sessionId, payload.requestId, 'allow'), 0)
        }
      })

      const session = await service.open({ projectId, agentRole: 'coordinator' })
      expect(session.nativeSessionId).toBe('sess-1')
      expect(session.status).toBe('active')

      const result = await service.send(session.id, 'hi')
      expect(result.stopReason).toBe('end_turn')
      expect(result.text).toBe('hello allowed')

      const types = service.listEvents(session.id).map((event) => event.type)
      expect(types).toContain('text')
      expect(types).toContain('tool')
      expect(types).toContain('permission')
      expect(types).toContain('permission-answer')
      expect(types).toContain('turn-end')

      await service.closeAndWait(session.id)
      expect(store.getAgentSession(session.id)!.status).toBe('closed')
    } finally {
      await service.closeAllAndWait()
      store.close()
    }
  }, 30_000)
})
