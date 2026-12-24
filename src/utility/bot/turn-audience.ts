import { AsyncLocalStorage } from 'node:async_hooks'
import type { MessageAudience } from '../../shared/orchestrator-audience'

interface TurnAudienceState {
  projectId: string
  audience: MessageAudience
  turnId?: string
  replyToId?: string | null
}

const storage = new AsyncLocalStorage<TurnAudienceState>()
const delegatedTurns = new Map<string, string>()

export function runWithTurnAudience<T>(projectId: string, audience: MessageAudience, fn: () => T): T {
  const current = storage.getStore()
  return storage.run({
    projectId,
    audience,
    ...(current?.projectId === projectId && current.turnId ? { turnId: current.turnId } : {}),
    ...(current?.projectId === projectId && current.replyToId ? { replyToId: current.replyToId } : {})
  }, fn)
}

export function runWithTurnId<T>(projectId: string, turnId: string, fn: () => T): T {
  const current = storage.getStore()
  return storage.run({
    projectId,
    audience: current?.projectId === projectId ? current.audience : 'team',
    turnId,
    ...(current?.projectId === projectId && current.replyToId ? { replyToId: current.replyToId } : {})
  }, fn)
}

export function runWithTurnReplyTo<T>(projectId: string, replyToId: string | null, fn: () => T): T {
  const current = storage.getStore()
  return storage.run({
    projectId,
    audience: current?.projectId === projectId ? current.audience : 'team',
    ...(current?.projectId === projectId && current.turnId ? { turnId: current.turnId } : {}),
    ...(replyToId ? { replyToId } : {})
  }, fn)
}

export function currentTurnAudience(projectId?: string): MessageAudience | null {
  const state = storage.getStore()
  if (!state) return null
  if (projectId && state.projectId !== projectId) return null
  return state.audience
}

export function currentTurnId(projectId?: string): string | null {
  const state = storage.getStore()
  if (!state?.turnId) return null
  if (projectId && state.projectId !== projectId) return null
  return state.turnId
}

export function currentTurnReplyToId(projectId?: string): string | null {
  const state = storage.getStore()
  if (!state?.replyToId) return null
  if (projectId && state.projectId !== projectId) return null
  return state.replyToId
}

/** Manager 回合结束后工作流仍可能派工：记住该项目最近一次宿主回合，供子会话记父级。 */
export function rememberDelegatedTurn(projectId: string, turnId: string): void {
  const trimmed = turnId.trim()
  if (!trimmed) return
  delegatedTurns.set(projectId, trimmed)
}

export function currentDelegatedTurn(projectId: string): string | null {
  return delegatedTurns.get(projectId) ?? null
}

export function clearDelegatedTurn(projectId: string): void {
  delegatedTurns.delete(projectId)
}
