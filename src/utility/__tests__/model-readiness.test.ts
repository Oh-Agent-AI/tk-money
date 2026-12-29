import { expect, it, vi, afterEach } from 'vitest'
import type { AdeStore } from '../db/store'
import { modelScope, modelReadiness, observeModel } from '../runtime/model-readiness'

afterEach(() => { vi.unstubAllEnvs() })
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
