// Minimal ACP peer for host-side handshake mapping. No engine checkout required.
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  appendFileSync(process.env.FAKE_ACP_LOG_FILE, JSON.stringify({ method, params }) + '\n')
  if (id == null) continue
  let result = {}
  if (method === 'initialize') result = { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
  if (method === 'session/new') result = { sessionId: 'handshake-test', configOptions: [] }
  if (method === 'session/prompt') result = { stopReason: 'end_turn' }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
}
