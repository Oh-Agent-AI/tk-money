import { RUNTIME_PROVIDER_IDS } from '../../shared/runtime-descriptors'
import type { AdeStore } from '../db/store'
import type { RuntimeProviderId } from '../../shared/contracts'
import { createMemberProfileRepository } from '../members/member-profile-repository'
import { defaultMemberRuntimeAvailability, resolveMemberRuntimeForMember } from '../members/runtime-resolver'
import { nowIso, withTransaction } from '../db/store-shared'

const KEY_PREFIX = 'runtime_fallback_chain:'

export function runtimeFallbackChainKey(projectId: string): string {
  return `${KEY_PREFIX}${projectId.trim()}`
}

export function getRuntimeFallbackChain(store: AdeStore, projectId: string): string[] {
  const raw = (store.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(runtimeFallbackChainKey(projectId)) as { value?: string } | undefined)?.value
  if (!raw) return []
  try {
    const parsed = JSON.parse(String(raw)) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => (RUNTIME_PROVIDER_IDS as readonly string[]).includes(item))
  } catch {
    return []
  }
}

/** CEO / project config only. Members and manager turns must not write this. */
export function setRuntimeFallbackChain(store: AdeStore, projectId: string, chain: string[]): string[] {
  if (!store.getProject(projectId)) throw new Error(`项目不存在：${projectId}`)
  const cleaned: string[] = []
  for (const item of chain) {
    const id = item.trim()
    if (!(RUNTIME_PROVIDER_IDS as readonly string[]).includes(id)) {
      throw new Error(`未知运行时：${id}`)
    }
    if (!cleaned.includes(id)) cleaned.push(id)
  }
  store.db
    .prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .run(runtimeFallbackChainKey(projectId), JSON.stringify(cleaned), nowIso())
  store.recordAudit({
    projectId,
    actor: 'ceo',
    action: 'runtime.fallback_chain',
    eventType: 'runtime_fallback_chain',
    decision: 'allowed',
    reason: cleaned.length > 0 ? `预批准备选链：${cleaned.join(' → ')}` : '清空预批准备选链',
    metadataJson: JSON.stringify({ chain: cleaned })
  })
  return cleaned
}

export interface RuntimeFallbackDecision {
  switched: boolean
  fromRuntimeId: string
  toRuntimeId: string | null
  reason: string
}

/**
 * A4: switch only on confirmed quota_exhausted / auth_required, only along a
 * project-level pre-approved chain, and always leave an explicit record.
 * Timeout, unknown cost, and unconfirmed failures never switch.
 */
export function maybeApplyApprovedRuntimeFallback(input: {
  store: AdeStore
  projectId: string
  fromRuntimeId: string
  failureKind: string | null | undefined
  costUsd?: number | null
  pinnedRuntimeId?: string | null
  memberId?: string | null
}): RuntimeFallbackDecision {
  const { store, projectId, memberId, costUsd, fromRuntimeId, failureKind } = input
  if (failureKind !== 'quota_exhausted' && failureKind !== 'auth_required') {
    return { switched: false, fromRuntimeId, toRuntimeId: null, reason: 'failure_not_confirmed_for_fallback' }
  }
  const blocked = (reason: string): RuntimeFallbackDecision => {
    const decision = { switched: false, fromRuntimeId, toRuntimeId: null, reason }
    recordFallback(store, projectId, decision, memberId)
    return decision
  }
  if (input.pinnedRuntimeId) return blocked('execution_contract_pins_runtime')
  const chain = getRuntimeFallbackChain(store, projectId)
  const index = chain.indexOf(fromRuntimeId)
  if (index < 0) return blocked('current_runtime_not_on_chain')
  const next = chain[index + 1]
  if (!next) return blocked('no_preapproved_fallback')
  if (costUsd == null || !Number.isFinite(costUsd) || costUsd < 0) return blocked('unknown_cost')
  if (!memberId) return blocked('missing_member')
  if (!defaultMemberRuntimeAvailability(next).available) return blocked('fallback_unavailable')

  // Only change future dispatches. An old session must not overwrite a newer binding.
  try {
    return withTransaction(store, () => {
      const target = { projectId, memberId }
      const profiles = createMemberProfileRepository(store, { actor: 'host' })
      const member = profiles.getDetail(projectId, memberId)
      if (!member || member.kind !== 'agent' || member.status !== 'active') return blocked('ineligible_member')
      if (resolveMemberRuntimeForMember(store, target).runtimeId !== fromRuntimeId) {
        return blocked('binding_changed')
      }
      profiles.saveRuntimePreference({
        ...target, expectedRevision: member.profileRevision,
        runtimeId: next as RuntimeProviderId, modelOverride: null, effort: null, endpointId: null
      })
      store.db.prepare(
        'UPDATE team_members SET runtime_binding_ref = ?, updated_at = ? WHERE id = ? AND project_id = ?'
      ).run(next, nowIso(), memberId, projectId)
      const effective = resolveMemberRuntimeForMember(store, target)
      if (effective.runtimeId !== next || !effective.available) throw new Error('fallback binding not effective')
      const decision = { switched: true, fromRuntimeId, toRuntimeId: next, reason: `confirmed_${input.failureKind}` }
      recordFallback(store, projectId, decision, memberId)
      return decision
    })
  } catch {
    // Preserve the original turn failure after a rejected binding or transaction rollback.
    return blocked('fallback_binding_rejected')
  }
}

function recordFallback(store: AdeStore, projectId: string, decision: RuntimeFallbackDecision, memberId?: string | null): void {
  store.recordAudit({
    projectId,
    actor: 'host',
    action: 'runtime.fallback',
    eventType: 'runtime_fallback',
    decision: decision.switched ? 'allowed' : 'blocked',
    reason: decision.reason,
    metadataJson: JSON.stringify({ ...decision, memberId })
  })
}
