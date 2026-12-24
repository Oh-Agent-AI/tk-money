import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RuntimeBinding } from '../../shared/contracts'
import type { AdeStore } from '../db/store'

export interface BotTurnObservation {
  toolEvents: number
  permissionEvents: number
  textChars: number
  thoughtChars: number
  lastEventType: string | null
  lastToolTitle: string | null
  textTail: string
}

export function readBotTurnObservation(error: unknown): BotTurnObservation | null {
  if (!error || typeof error !== 'object') return null
  const raw = (error as { turnObservation?: unknown }).turnObservation
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Partial<BotTurnObservation>
  return {
    toolEvents: Number.isFinite(value.toolEvents) ? Number(value.toolEvents) : 0,
    permissionEvents: Number.isFinite(value.permissionEvents) ? Number(value.permissionEvents) : 0,
    textChars: Number.isFinite(value.textChars) ? Number(value.textChars) : 0,
    thoughtChars: Number.isFinite(value.thoughtChars) ? Number(value.thoughtChars) : 0,
    lastEventType: typeof value.lastEventType === 'string' ? value.lastEventType : null,
    lastToolTitle: typeof value.lastToolTitle === 'string' ? value.lastToolTitle : null,
    textTail: typeof value.textTail === 'string' ? value.textTail.slice(-500) : ''
  }
}

export function persistPlanFailureDiagnostic(
  store: Pick<AdeStore, 'dataDir'>,
  input: {
    projectId: string
    prompt: string
    binding: Pick<RuntimeBinding, 'runtimeId' | 'modelOverride' | 'effort'>
    startedAt: number
    error: unknown
  },
  fallbackDataDir?: string | null
): string | null {
  const dataDir = store.dataDir ?? fallbackDataDir
  if (!dataDir) return null
  try {
    const dir = join(dataDir, 'bot-plan-diagnostics', input.projectId)
    mkdirSync(dir, { recursive: true })
    const at = new Date()
    const path = join(dir, `${at.toISOString().replace(/[:.]/g, '-')}.json`)
    const error = input.error
    const message = error instanceof Error ? error.message : String(error)
    const payload = {
      schema: 'tk-money/plan-failure-diagnostic/v1',
      projectId: input.projectId,
      createdAt: at.toISOString(),
      durationMs: Date.now() - input.startedAt,
      runtimeId: input.binding.runtimeId,
      modelOverride: input.binding.modelOverride ?? null,
      effort: input.binding.effort ?? null,
      promptChars: input.prompt.length,
      errorName: error instanceof Error ? error.name : null,
      errorMessage: message.slice(0, 1_000),
      observation: readBotTurnObservation(error)
    }
    writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    return path
  } catch {
    return null
  }
}
