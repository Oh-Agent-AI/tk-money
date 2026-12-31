import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { RestrictedTextSessions } from '../agent-session/restricted-text'
import { AdeStore } from '../db/store'
import { digestOf } from '../workflow/canonical'

it.skipIf(process.env.OAW_R31_REAL_STRATA !== '1')('makes one real text-only request to the already-authorized local Strata loopback', async () => {
  const model = process.env.OAW_R31_REAL_STRATA_MODEL
  const credential = process.env.OAW_R31_REAL_STRATA_KEY
  if (!model?.trim() || !credential?.trim()) throw Error('Approved existing Strata model/key unavailable')
  delete process.env.OAW_R31_REAL_STRATA_KEY
  const dir = mkdtempSync(join(tmpdir(), 'oaw-r31-strata-fixture-'))
  const store = new AdeStore(':memory:', dir)
  const project = store.createProject({ name: 'Synthetic R3.1 text-only probe', category: 'fixture' })
  const task = store.createTask({ projectId: project.id, title: 'Synthetic model probe', description: 'No user data', taskType: 'content', agentRole: 'creative' })
  store.setRuntimeBinding({ projectId: project.id, agentRole: 'creative', runtimeId: 'local_builtin', modelOverride: model })
  const run = store.createAgentRun({ projectId: project.id, taskId: task.id, agentRole: 'creative', runtimeId: 'local_builtin', triggeredBy: 'workflow_delegation', status: 'running' })
  const provider = new RestrictedTextSessions(store, () => [{
    id: 'approved-loopback-fixture', revision: 1, approvedBy: 'qa-operator', enabled: true,
    projectId: project.id, role: 'creative', provider: 'openai-chat-text/v1', model,
    url: 'http://127.0.0.1:8080/v1/chat/completions', allowPlainHttp: true,
    credential: () => credential, timeoutMs: 120_000
  }])
  const marker = 'OAW_R31_LOCAL_OK'
  try {
    const route = provider.resolve(project.id, 'creative')
    const session = provider.openRestrictedForRun(run.id, route.hash)
    try {
      const result = await provider.send(session, 'Reply only with this synthetic test marker: ' + marker, { runId: run.id, timeoutMs: 120_000 })
      expect(result.modelUsed).toBe(model)
      expect(result.stopReason).toBe('end_turn')
      expect(result.text.includes(credential)).toBe(false)
      expect(result.text.trim() === marker).toBe(true)
      expect(await provider.stopRun(run.id)).toMatchObject({ confirmed: true })
      console.info(JSON.stringify({ evidence: 'real-local-strata-text-only-synthetic-input', model: result.modelUsed, routeHash: route.hash, outputHash: digestOf(result.text), markerMatched: true, usage: result.usage }))
    } finally { provider.close(session) }
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
}, 150000)
