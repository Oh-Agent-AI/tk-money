import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi, afterEach } from 'vitest'
import { attachEngineFailure } from '../../shared/engine-failure'
import { AgentSessionService } from '../agent-session/service'
import type { AgentSessionHandle } from '../agent-session/session-handle'
import { AdeStore } from '../db/store'
import type { runStructuredCli } from '../runtime/cli-runner'
import { resolveDshProvisionedCredentials, setDshCredentialTransportForTest } from '../runtime/dsh-credentials'
import { runMemberDeliveryLiveTest } from '../runtime/member-delivery-live-test'
import { modelFailureHint, modelScope, modelReadiness, observeModel } from '../runtime/model-readiness'

const cleanups: Array<() => void> = []
afterEach(() => {
  vi.unstubAllEnvs()
  setDshCredentialTransportForTest(null)
  for (const cleanup of cleanups.splice(0)) cleanup()
})
const target = { runtimeId: 'cli_codex', modelOverride: 'alpha', endpointId: 'test' }

it('isolates models, endpoints, stores and configuration changes', () => {
  const store = {} as AdeStore
  const initial = modelScope(target)
  observeModel(store, target, 'model_unavailable')
  expect(modelReadiness(store, target).status).toBe('unavailable')
  expect(modelReadiness(store, {...target, modelOverride: 'beta'}).status).toBe('unknown')
  expect(modelReadiness(store, {...target, endpointId: 'other'}).status).toBe('unknown')
  expect(modelReadiness({} as AdeStore, target).status).toBe('unknown')
  vi.stubEnv('OPENAI_BASE_URL', 'https://new.example.invalid')
  observeModel(store, target, null, true, initial)
  expect(modelReadiness(store, target).status).toBe('unknown')
})

it('expires failures, separates delivery from chat, and does not block on timeout or cancellation', () => {
  const store = {} as AdeStore
  observeModel(store, target, 'auth_required', false, undefined, 1)
  expect(modelReadiness(store, target, 60_001).status).toBe('unknown')
  observeModel(store, target, 'timeout')
  expect(modelReadiness(store, target)).toMatchObject({status:'unknown', failureKind:'timeout'})
  observeModel(store, target, null)
  expect(modelReadiness(store, target).evidence).toBe('turn')
  observeModel(store, target, null, true)
  observeModel(store, target, 'cancelled')
  expect(modelReadiness(store, target)).toMatchObject({status:'available',evidence:'delivery'})
})

it('records the first DSH delivery probe before credentials were ever resolved', async () => {
  setDshCredentialTransportForTest(async () => ({ DEEPSEEK_API_KEY: 'first-probe-key' }))
  const store = new AdeStore(':memory:')
  cleanups.push(() => store.close())
  const dsh = { runtimeId: 'cli_dsh', modelOverride: 'deepseek-official/deepseek-flash' }
  const runner = (async () => {
    await resolveDshProvisionedCredentials()
    return { data: { summary: '交付完成', body: '这是完整正文' }, rawOutput: '{}', modelUsed: dsh.modelOverride, durationMs: 1 }
  }) as unknown as typeof runStructuredCli
  const result = await runMemberDeliveryLiveTest(store, 'cli_dsh', {
    modelOverride: dsh.modelOverride, cliRunnerOverride: runner, identity: { resolvedPath: '/tmp/dsh', version: '0.3.0' }
  })
  expect(result.ok).toBe(true)
  expect(modelReadiness(store, dsh)).toMatchObject({ status: 'available', evidence: 'delivery' })
})

it('records blocking start failures from direct open and run sessions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'model-readiness-'))
  const store = new AdeStore(':memory:')
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: () => ({
      capabilities: { streams: true, structuredOutput: true },
      sessionId: '',
      isClosed: false,
      start: async () => {
        throw attachEngineFailure(new Error('model rejected'), {
          runtime: 'cli_codex', kind: 'model_unavailable', code: null, retryable: false, message: 'model rejected', source: 'test'
        })
      },
      prompt: async () => ({ stopReason: 'end_turn', text: '' }),
      close: () => undefined,
      waitForExit: async () => undefined
    }) as unknown as AgentSessionHandle
  })
  cleanups.push(() => {
    service.closeAll()
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const projectId = store.createProject({ name: 'readiness', category: 'SaaS' }).id

  await expect(service.open({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', modelOverride: 'panel-model' })).rejects.toThrow('model rejected')
  expect(modelReadiness(store, { runtimeId: 'cli_codex', modelOverride: 'panel-model' })).toMatchObject({ status: 'unavailable', failureKind: 'model_unavailable' })

  const task = store.createTask({ projectId, title: 'task', description: 'task', agentRole: 'coordinator' })
  const run = store.createAgentRun({
    taskId: task.id, projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', modelUsed: null,
    triggeredBy: 'test', status: 'running', inputVersion: 'input-1'
  })
  await expect(service.openForRun({ runId: run.id, modelOverride: 'run-model', configurationFingerprint: 'fp', workDir: dir })).rejects.toThrow('model rejected')
  expect(modelReadiness(store, { runtimeId: 'cli_codex', modelOverride: 'run-model' })).toMatchObject({ status: 'unavailable', failureKind: 'model_unavailable' })
})

it('reports safe recovery hints for invalid keys and known timeout phases', () => {
  expect(modelFailureHint('auth_required', 'Authentication Fails, your API key: ****1230 is invalid')).toBe('invalid_api_key')
  expect(modelFailureHint('auth_required', 'login required')).toBeUndefined()
  expect(modelFailureHint('timeout', 'request timed out: initialize', 'turn')).toBe('handshake_timeout')
  expect(modelFailureHint('timeout', 'request timed out: thread/start')).toBe('session_open_timeout')
  expect(modelFailureHint('timeout', 'request timed out: session/prompt')).toBe('response_timeout')
})

it.each([
  ['failed', 'alpha'],
  ['waiting_external', 'alpha'],
  ['succeeded', null],
  ['succeeded', 'beta']
])('does not verify a named model from outcome=%s and reported model=%s', async (outcome, modelUsed) => {
  const store = new AdeStore(':memory:')
  cleanups.push(() => store.close())
  const probe = { runtimeId: 'cli_codex', modelOverride: 'alpha' }
  const result = await runMemberDeliveryLiveTest(store, 'cli_codex', {
    modelOverride: probe.modelOverride,
    identity: { resolvedPath: '/tmp/codex', version: '1' },
    cliRunnerOverride: (async () => ({
      data: { summary: '交付摘要', body: '部分正文', outcome }, rawOutput: '{}', modelUsed, durationMs: 1
    })) as unknown as typeof runStructuredCli
  })
  expect(result.ok).toBe(false)
  expect(result.error).toContain(outcome === 'succeeded' ? '模型' : outcome)
  expect(modelReadiness(store, probe).status).toBe('unknown')
})
