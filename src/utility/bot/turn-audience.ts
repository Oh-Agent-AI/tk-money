import { AsyncLocalStorage } from 'node:async_hooks'
import type { MessageAudience } from '../../shared/orchestrator-audience'

interface TurnAudienceState {
  projectId: string
  audience: MessageAudience
}

const storage = new AsyncLocalStorage<TurnAudienceState>()

export function runWithTurnAudience<T>(projectId: string, audience: MessageAudience, fn: () => T): T {
  return storage.run({ projectId, audience }, fn)
}

export function currentTurnAudience(projectId?: string): MessageAudience | null {
  const state = storage.getStore()
  if (!state) return null
  if (projectId && state.projectId !== projectId) return null
  return state.audience
}
