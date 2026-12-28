import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { sidecarCodex } from './helpers/sidecar-codex'

const PREAMBLE = `import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const THREAD_ID = 'thread-1'
let turns = 0
const HANDSHAKE = (msg) => send({ id: msg.id, result: { userAgent: 'tk-money/0.175.0 (Windows 10.0.26300; x86_64) xterm-256color (tk-money; 1)' } })
`
it('读取 item 与 turn 的原生 structured_output，优先于普通 agentMessage 文本', async ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-session-structured-output-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }))
  const script = join(dir, 'app-server.mjs')
  writeFileSync(script, `${PREAMBLE}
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
`)
  const session = await sidecarCodex(dir, script)
  try {
    const fromItem = await session.prompt('item 结构', { timeoutMs: 20_000 })
    expect(JSON.parse(fromItem.text)).toEqual({ source: 'item', ok: true })
    const fromTurn = await session.prompt('turn 结构', { timeoutMs: 20_000 })
    expect(JSON.parse(fromTurn.text)).toEqual({ source: 'turn', ok: true })
  } finally {
    await session.dispose()
  }
}, 60_000)
