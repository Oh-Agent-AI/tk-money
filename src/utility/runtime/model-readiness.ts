import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { EngineFailureKind } from '../../shared/engine-failure'
import type { ModelReadiness } from '../../shared/model-readiness'
import { parseRateLimitObservation, type RateLimitObservation } from '../../shared/aie-host-observation'
import type { AdeStore } from '../db/store'
import { dshCapabilityPatchPath, dshCapabilityRevision } from './dsh-capability-file'
import { resolveBundledDshDataDirs } from './dsh-runtime'
import { currentEngineIdentityForRuntime } from './runtime-engine-identity'
import { dshCredentialRevision, resolveDshProvisionedCredentials } from './dsh-credentials'

export interface ModelTarget {
  runtimeId: string
  modelOverride?: string | null
  endpointId?: string | null
}
type Sample = {
  at: number
  until: number
  kind: EngineFailureKind | null
  delivery: boolean
  failureHint?: ModelReadiness['failureHint']
  rateLimit?: RateLimitObservation | null
}
// Deliberately ephemeral: a restart cannot inherit evidence from a previous login.
const observations = new WeakMap<AdeStore, Map<string, Sample>>()
const unknown: ModelReadiness = { status: 'unknown', evidence: null, checkedAt: null, expiresAt: null, failureKind: null }

function fileVersion(path: string) {
  try {
    const stat = statSync(path)
    return [stat.ino, stat.mtimeMs, stat.size]
  } catch { return null }
}

export function modelScope(target: ModelTarget) {
  const id = target.runtimeId
  const binary = currentEngineIdentityForRuntime(id)
  const home = process.env.CODEX_HOME || join(homedir(), '.codex')
  const provider = id === 'cli_codex'
    ? [home, fileVersion(join(home, 'auth.json')), fileVersion(join(home, 'config.toml')),
        process.env.OPENAI_API_KEY, process.env.OPENAI_BASE_URL, process.env.OPENAI_API_BASE]
    : id === 'cli_dsh'
      ? [dshCredentialRevision(), process.env.DSH_HOME, process.env.DEEPSEEK_API_KEY, process.env.DEEPSEEK_BASE_URL,
          dshCapabilityRevision(dshCapabilityPatchPath(resolveBundledDshDataDirs().dataDir))]
      : id === 'cli_dsh_external'
        ? [process.env.DSH_HOME || join(homedir(), '.dsh'), process.env.DSH_AGENTS_HOME,
            process.env.DEEPSEEK_API_KEY, process.env.DEEPSEEK_BASE_URL,
            dshCapabilityRevision(join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'cordis.patch.yml')),
            dshCapabilityRevision(join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles','acp','cordis.patch.yml'))]
        : []
  return createHash('sha256').update(JSON.stringify([id, target.modelOverride?.trim() || null,
    target.endpointId || null, binary.identityKey, provider])).digest('hex')
}

/** Capture the scope before a call; DSH credentials must be resolved first or the call itself changes the scope. */
export async function beginModelScope(target: ModelTarget): Promise<string> {
  if (target.runtimeId === 'cli_dsh') await resolveDshProvisionedCredentials()
  return modelScope(target)
}

export function observeModel(store: AdeStore, target: ModelTarget, kind: EngineFailureKind | null,
  delivery = false, startedScope = modelScope(target), now = Date.now(),
  failureHint?: ModelReadiness['failureHint'],
  rateLimit?: unknown): void {
  if (startedScope !== modelScope(target) || kind === 'cancelled') return
  const samples = observations.get(store) ?? new Map<string, Sample>()
  observations.set(store, samples)
  const key = startedScope
  samples.delete(key)
  if (samples.size >= 256) samples.delete(samples.keys().next().value!)
  const parsedLimit = parseRateLimitObservation(rateLimit)
  samples.set(key, {
    at: now,
    until: now + (kind ? 60_000 : 600_000),
    kind,
    delivery,
    failureHint,
    rateLimit: parsedLimit
  })
}

export function modelReadiness(store: AdeStore, target: ModelTarget, now = Date.now()): ModelReadiness {
  const item = observations.get(store)?.get(modelScope(target))
  if (!item || item.until <= now || item.at > now) return unknown
  const blocked = item.kind && ['auth_required', 'model_unavailable', 'quota_exhausted'].includes(item.kind)
  const temporaryRateLimit = Boolean(
    item.rateLimit && (item.rateLimit.retryAfterSec != null || item.rateLimit.resetsAt)
  ) || item.kind === 'rate_limited'
  return {
    status: blocked ? 'unavailable' : temporaryRateLimit ? 'unknown' : item.kind ? 'unknown' : 'available',
    evidence: item.kind ? 'failure' : item.delivery ? 'delivery' : 'turn',
    checkedAt: new Date(item.at).toISOString(),
    expiresAt: new Date(item.until).toISOString(),
    failureKind: item.kind,
    ...(item.failureHint ? { failureHint: item.failureHint } : {}),
    rateLimit: item.rateLimit ?? null,
    availabilityKind: blocked ? 'hard_unavailable' : temporaryRateLimit ? 'temporary_rate_limit' : null
  }
}

export function modelFailureHint(
  kind: EngineFailureKind, message: string, phase?: 'open' | 'turn'
): ModelReadiness['failureHint'] {
  if (kind === 'auth_required' && /invalid[\s_-]+api[\s_-]?key|api[\s_-]?key[^\r\n]*\binvalid\b/i.test(message)) {
    return 'invalid_api_key'
  }
  if (kind !== 'timeout') return undefined
  if (/initialize|handshake/i.test(message)) return 'handshake_timeout'
  if (phase === 'open' || /session[\s/]+(?:new|open)|thread\/start/i.test(message)) return 'session_open_timeout'
  if (phase === 'turn' || /prompt|turn\/(?:start|completed)/i.test(message)) return 'response_timeout'
  return undefined
}
