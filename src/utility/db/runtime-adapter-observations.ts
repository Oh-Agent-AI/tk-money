/**
 * HC-16: host-side Runtime adapter observation records.
 *
 * These rows are trustworthy only because the host itself writes them through
 * this main-process API (e.g. a future adapter verification harness that ran a
 * real probe). They are NEVER populated from model output, web content, task
 * contracts, user text or any renderer/IPC payload, and this module is not
 * registered as a model tool. No automatic probe exists yet, so a fresh
 * database has no observations and wired planning/execution decisions fail
 * closed with `observation_missing`; recording a `verified` row requires a
 * host that actually performed a verification (deterministic tests exercise
 * this through the same host API).
 *
 * `recordRuntimeAdapterObservation` appends (so conflicting observations are
 * visible and deny access). After a host re-verification of an upgraded
 * adapter, `replaceRuntimeAdapterObservations` atomically retires the older
 * observations for that Runtime and installs the newly verified fingerprint.
 */
import { randomUUID } from 'node:crypto'
import type {
  RuntimeAdapterCapabilityOptions,
  RuntimeAdapterCapabilityRecord,
  RuntimeAdapterObservation,
  RuntimeAdapterObservationInput
} from '../../shared/runtime-adapter-capability'
import {
  DEFAULT_RUNTIME_ADAPTER_REGISTRY,
  HOST_SESSION_ADAPTER_VERIFICATION_SOURCE,
  isHostRuntimeObservationSource
} from '../../shared/runtime-adapter-capability'
import type { AdeStore } from './store'
import { nowIso, withTransaction, type SqlRow } from './store-shared'

interface NormalizedObservation {
  runtime: string
  adapterVersion: string
  os: string
  configDigest: string
  verifiedAt: string
  result: RuntimeAdapterObservation['result']
  reason: string | null
  source: string
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Runtime 适配器观测缺少 ${field}`)
  }
  return value.trim()
}

function normalizeObservationInput(input: RuntimeAdapterObservationInput): NormalizedObservation {
  const runtime = requireText(input?.runtime, 'runtime')
  const adapterVersion = requireText(input?.adapterVersion, 'adapterVersion')
  const os = requireText(input?.os, 'os')
  const configDigest = requireText(input?.configDigest, 'configDigest')
  const verifiedAtRaw = requireText(input?.verifiedAt, 'verifiedAt')
  const parsedVerifiedAt = Date.parse(verifiedAtRaw)
  if (!Number.isFinite(parsedVerifiedAt)) {
    throw new Error('Runtime 适配器观测的 verifiedAt 必须是有效 ISO 时间')
  }
  const result = input?.result
  if (result !== 'verified' && result !== 'failed' && result !== 'unverified') {
    throw new Error('Runtime 适配器观测的 result 只能是 verified、failed 或 unverified')
  }
  const source = requireText(input?.source, 'source')
  if (!isHostRuntimeObservationSource(source)) {
    throw new Error('Runtime 适配器观测的 source 必须是由宿主提供的 host:... 来源标识')
  }
  const reason = typeof input?.reason === 'string' && input.reason.trim().length > 0
    ? input.reason.trim()
    : null
  if (result !== 'verified' && reason === null) {
    throw new Error('failed/unverified 的 Runtime 适配器观测必须写明失败原因 reason')
  }
  return {
    runtime,
    adapterVersion,
    os,
    configDigest,
    verifiedAt: new Date(parsedVerifiedAt).toISOString(),
    result,
    reason,
    source
  }
}

function rowToObservation(row: SqlRow): RuntimeAdapterObservation {
  return {
    id: String(row.id),
    runtime: String(row.runtime),
    adapterVersion: String(row.adapter_version),
    os: String(row.os),
    configDigest: String(row.config_digest),
    verifiedAt: String(row.verified_at),
    result: String(row.result) as RuntimeAdapterObservation['result'],
    ...(row.reason === null || row.reason === undefined ? {} : { reason: String(row.reason) }),
    source: String(row.source),
    recordedAt: String(row.recorded_at)
  }
}

function insertObservation(store: AdeStore, normalized: NormalizedObservation): string {
  const id = `rao_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  store.db
    .prepare(
      `INSERT INTO runtime_adapter_observations (
         id, runtime, adapter_version, os, config_digest, verified_at,
         result, reason, source, recorded_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      normalized.runtime,
      normalized.adapterVersion,
      normalized.os,
      normalized.configDigest,
      normalized.verifiedAt,
      normalized.result,
      normalized.reason,
      normalized.source,
      nowIso()
    )
  return id
}

export function listRuntimeAdapterObservations(
  store: AdeStore,
  runtime?: string
): RuntimeAdapterObservation[] {
  const rows = runtime === undefined
    ? store.db
        .prepare('SELECT * FROM runtime_adapter_observations ORDER BY recorded_at ASC, rowid ASC')
        .all() as SqlRow[]
    : store.db
        .prepare('SELECT * FROM runtime_adapter_observations WHERE runtime = ? ORDER BY recorded_at ASC, rowid ASC')
        .all(runtime) as SqlRow[]
  return rows.map(rowToObservation)
}

/** HOST-ONLY write API. Appends an observation (used by a host probe/verification). */
export function recordRuntimeAdapterObservation(
  store: AdeStore,
  input: RuntimeAdapterObservationInput
): RuntimeAdapterObservation {
  const normalized = normalizeObservationInput(input)
  const id = insertObservation(store, normalized)
  const row = store.db
    .prepare('SELECT * FROM runtime_adapter_observations WHERE id = ?')
    .get(id) as SqlRow
  return rowToObservation(row)
}

/**
 * HOST-ONLY write API: retire the Runtime's previous observations and install the
 * freshly verified fingerprint in one transaction (adapter upgrade / recheck).
 *
 * A Runtime can carry a verified adapter per lane (cli_codex: host-tools
 * workspace adapter + app-server session adapter), so the default keeps rows of
 * the session-verification lane; `onlySource` retires exactly one host source.
 */
export function replaceRuntimeAdapterObservations(
  store: AdeStore,
  runtime: string,
  inputs: readonly RuntimeAdapterObservationInput[],
  options: { onlySource?: string } = {}
): RuntimeAdapterObservation[] {
  const expectedRuntime = requireText(runtime, 'runtime')
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new Error('替换 Runtime 适配器观测至少需要一条新观测')
  }
  const onlySource = typeof options.onlySource === 'string' ? requireText(options.onlySource, 'onlySource') : null
  const normalized = inputs.map((input) => {
    const entry = normalizeObservationInput(input)
    if (entry.runtime !== expectedRuntime) {
      throw new Error('替换 Runtime 适配器观测的 runtime 必须一致')
    }
    if (onlySource !== null && entry.source !== onlySource) {
      throw new Error('替换 Runtime 适配器观测的 source 必须与 onlySource 一致')
    }
    return entry
  })
  withTransaction(store, () => {
    store.db
      .prepare(
        onlySource !== null
          ? 'DELETE FROM runtime_adapter_observations WHERE runtime = ? AND source = ?'
          : 'DELETE FROM runtime_adapter_observations WHERE runtime = ? AND source <> ?'
      )
      .run(...(onlySource !== null ? [expectedRuntime, onlySource] : [expectedRuntime, HOST_SESSION_ADAPTER_VERIFICATION_SOURCE]))
    for (const entry of normalized) insertObservation(store, entry)
  })
  return listRuntimeAdapterObservations(store, expectedRuntime)
}

/**
 * Most recent observation a host source recorded for a Runtime (null when that
 * source never wrote one). Used to decide whether a verification is current.
 */
export function latestRuntimeAdapterObservation(
  store: AdeStore,
  runtime: string,
  source: string
): RuntimeAdapterObservation | null {
  const row = store.db
    .prepare(
      'SELECT * FROM runtime_adapter_observations WHERE runtime = ? AND source = ? ORDER BY recorded_at DESC, rowid DESC LIMIT 1'
    )
    .get(runtime, source) as SqlRow | undefined
  return row ? rowToObservation(row) : null
}

/**
 * REL-06: derive a host verification record for the native_session capability
 * from observations written with the dedicated host session-verification
 * source. Only verified rows produce a record; the fingerprint (runtime,
 * adapterVersion, os, configDigest) comes from the observation itself so the
 * existing HC-16 matching/conflict rules apply unchanged.
 */
export function hostSessionAdapterVerificationRecords(
  observations: readonly RuntimeAdapterObservation[]
): RuntimeAdapterCapabilityRecord[] {
  return observations
    .filter(
      (observation) =>
        observation.source === HOST_SESSION_ADAPTER_VERIFICATION_SOURCE &&
        observation.result === 'verified'
    )
    .map((observation) => ({
      runtime: observation.runtime,
      adapterVersion: observation.adapterVersion,
      os: observation.os,
      configDigest: observation.configDigest,
      capabilities: {
        supportsWorkspace: false,
        nativeToolIsolation: 'none' as const,
        nativeSession: true
      },
      verifiedAt: observation.verifiedAt,
      result: 'verified' as const,
      evidence: `${observation.source}:${observation.id ?? 'recorded'}`
    }))
}

/**
 * Options for the wiring path: planning/execution passes host observations
 * (even an empty list) so a missing fingerprint fails closed instead of
 * falling back to the legacy static Runtime-name admission. REL-06 also makes
 * host-verified session adapter records available to the same lookup.
 */
export function hostRuntimeAdapterCapabilityOptions(
  store: AdeStore,
  runtimeId: string
): RuntimeAdapterCapabilityOptions {
  const hostObservations = listRuntimeAdapterObservations(store, runtimeId)
  const sessionRecords = hostSessionAdapterVerificationRecords(hostObservations)
  return {
    hostObservations,
    registry: [...DEFAULT_RUNTIME_ADAPTER_REGISTRY, ...sessionRecords]
  }
}
