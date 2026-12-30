/**
 * Live mid-turn steer registry. Steer is delivered only when a live session
 * reports capabilities.steer === true and the RPC succeeds. Otherwise callers
 * must queue next-turn delivery and report queued_next_turn.
 */
import { runtimeSteerSupported } from '../../shared/aie-host-observation'

export interface LiveSteerHandle {
  sessionId: string
  memberId: string | null
  projectId: string
  capabilities: unknown
  steer: (text: string) => Promise<{ delivered: boolean; reason?: string }>
}

const handles = new Map<string, LiveSteerHandle>()

export function registerLiveSteerHandle(handle: LiveSteerHandle): void {
  handles.set(handle.sessionId, handle)
}

export function unregisterLiveSteerHandle(sessionId: string): void {
  handles.delete(sessionId)
}

export function liveSteerSupported(sessionId: string | null | undefined): boolean {
  if (!sessionId) return false
  const handle = handles.get(sessionId)
  return Boolean(handle && runtimeSteerSupported(handle.capabilities))
}

export async function trySteerMemberSession(input: {
  projectId: string
  memberId: string
  sessionId?: string | null
  text: string
}): Promise<{ delivered: boolean; reason: string }> {
  const candidates = [...handles.values()].filter((handle) => {
    if (handle.projectId !== input.projectId) return false
    if (input.sessionId && handle.sessionId === input.sessionId) return true
    return handle.memberId === input.memberId
  })
  const handle = candidates.find((item) => runtimeSteerSupported(item.capabilities))
  if (!handle) {
    return { delivered: false, reason: 'capability_unsupported' }
  }
  try {
    const result = await handle.steer(input.text)
    if (result.delivered) return { delivered: true, reason: 'steered' }
    return { delivered: false, reason: result.reason ?? 'steer_failed' }
  } catch {
    return { delivered: false, reason: 'steer_failed' }
  }
}
