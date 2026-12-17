/** Deterministic host-verified session adapter observation fixtures (REL-06). */
import {
  HOST_SESSION_ADAPTER_VERIFICATION_SOURCE,
  type RuntimeAdapterObservationInput
} from '../../../shared/runtime-adapter-capability'
import { recordRuntimeAdapterObservation } from '../../db/runtime-adapter-observations'
import type { AdeStore } from '../../db/store'

export function verifiedSessionObservationInput(
  overrides: Partial<RuntimeAdapterObservationInput> = {}
): RuntimeAdapterObservationInput {
  return {
    runtime: 'cli_codex',
    adapterVersion: 'codex-app-server-session/v1',
    os: process.platform,
    configDigest: 'sha256:rel06-session-adapter-fixture',
    verifiedAt: '2026-12-18T00:00:00.000Z',
    result: 'verified',
    source: HOST_SESSION_ADAPTER_VERIFICATION_SOURCE,
    ...overrides
  }
}

/** Seeds one host session-adapter verification through the real host repository API. */
export function seedVerifiedSessionObservation(
  store: AdeStore,
  overrides: Partial<RuntimeAdapterObservationInput> = {}
) {
  return recordRuntimeAdapterObservation(store, verifiedSessionObservationInput(overrides))
}
