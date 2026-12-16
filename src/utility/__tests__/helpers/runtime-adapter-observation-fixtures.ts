/** Deterministic host-observation fixtures for HC-16 wiring tests. */
import {
  VERIFIED_CODEX_WORKSPACE_ADAPTER,
  type RuntimeAdapterObservationInput
} from '../../../shared/runtime-adapter-capability'
import { recordRuntimeAdapterObservation } from '../../db/runtime-adapter-observations'
import type { AdeStore } from '../../db/store'

export function verifiedCodexObservationInput(
  overrides: Partial<RuntimeAdapterObservationInput> = {}
): RuntimeAdapterObservationInput {
  return {
    runtime: VERIFIED_CODEX_WORKSPACE_ADAPTER.runtime,
    adapterVersion: VERIFIED_CODEX_WORKSPACE_ADAPTER.adapterVersion,
    os: VERIFIED_CODEX_WORKSPACE_ADAPTER.os,
    configDigest: VERIFIED_CODEX_WORKSPACE_ADAPTER.configDigest,
    verifiedAt: VERIFIED_CODEX_WORKSPACE_ADAPTER.verifiedAt,
    result: 'verified',
    source: 'host:test-fixture',
    ...overrides
  }
}

/** Seeds the exact verified Codex fingerprint through the real host repository API. */
export function seedVerifiedCodexObservation(
  store: AdeStore,
  overrides: Partial<RuntimeAdapterObservationInput> = {}
) {
  return recordRuntimeAdapterObservation(store, verifiedCodexObservationInput(overrides))
}
