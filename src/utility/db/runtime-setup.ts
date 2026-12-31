import { z } from 'zod'
import { RUNTIME_CLI_IDS, type RuntimeCliId } from '../../shared/runtime-cli-descriptors'
import type {
  RuntimeInstallState,
  RuntimeOnboardingState,
  RuntimeSetupProtocolState
} from '../../shared/runtime-setup-contracts'
import { nowIso } from './store-shared'
import type { AdeStore } from './store'

export const RUNTIME_CLI_OVERRIDES_KEY = 'runtime_cli_overrides_v1'
export const RUNTIME_ONBOARDING_KEY = 'runtime_onboarding_v1'
export const RUNTIME_INSTALL_OPERATIONS_KEY = 'runtime_install_operations_v1'
export const RUNTIME_PROTOCOL_OBSERVATIONS_KEY = 'runtime_protocol_observations_v1'
export const RUNTIME_LIVE_TEST_OBSERVATIONS_KEY = 'runtime_live_test_observations_v1'

/** 「实测一次」的落库记录（V1.5 运行时能力档案 §2.4 / 管家自主运营 §5.2）：引擎身份或交付契约版本变了由读取方作废。 */
export interface RuntimeLiveTestObservation {
  status: 'passed' | 'failed'
  at: string
  detail: string | null
  binaryPath: string | null
  version: string | null
  /** 写记录时的引擎身份（不含应用包路径）；旧记录没有该字段按过期处理 */
  engineIdentityKey?: string | null
  /** 写记录时的成员交付契约版本（MEMBER_DELIVERY_CONTRACT_VERSION） */
  contractVersion?: number
}

const RuntimeCliIdSchema = z.enum(RUNTIME_CLI_IDS as [RuntimeCliId, ...RuntimeCliId[]])

const OverridesSchema = z.object({
  schemaVersion: z.literal(1),
  values: z.record(RuntimeCliIdSchema, z.string().min(1).max(4096)).default({}),
  updatedAt: z.string()
})

const InstallOperationsSchema = z.object({
  schemaVersion: z.literal(1),
  operations: z.array(
    z.object({
      operationId: z.string(),
      runtimeId: RuntimeCliIdSchema,
      planId: z.string(),
      planHash: z.string(),
      status: z.enum(['running', 'succeeded', 'failed', 'cancelled', 'uncertain']),
      startedAt: z.string(),
      finishedAt: z.string().nullable(),
      exitCode: z.number().int().nullable(),
      error: z.string().nullable(),
      logAvailable: z.boolean()
    })
  ).max(100),
  updatedAt: z.string()
})

const ProtocolObservationsSchema = z.object({
  schemaVersion: z.literal(1),
  values: z.record(
    RuntimeCliIdSchema,
    z.object({
      status: z.enum(['not_applicable', 'unverified', 'verified', 'failed']),
      detail: z.string().nullable(),
      verifiedAt: z.string().nullable(),
      binaryPath: z.string().nullable().optional(),
      version: z.string().nullable().optional(),
      engineIdentityKey: z.string().nullable().optional()
    })
  ),
  updatedAt: z.string()
})

const LiveTestObservationsSchema = z.object({
  schemaVersion: z.literal(1),
  values: z.record(
    RuntimeCliIdSchema,
    z.object({
      status: z.enum(['passed', 'failed']),
      at: z.string(),
      detail: z.string().nullable(),
      binaryPath: z.string().nullable(),
      version: z.string().nullable(),
      engineIdentityKey: z.string().nullable().optional(),
      contractVersion: z.number().int().optional()
    })
  ),
  updatedAt: z.string()
})

const OnboardingOriginSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('global_board') }),
  z.object({ kind: z.literal('project_team'), projectId: z.string().min(1) }),
  z.object({ kind: z.literal('project_manager_settings'), projectId: z.string().min(1) }),
  z.object({
    kind: z.literal('task_runtime_gate'),
    projectId: z.string().min(1),
    taskId: z.string().min(1)
  })
])

const OnboardingStateSchema = z.object({
  schemaVersion: z.literal(1),
  status: z.enum(['not_started', 'in_progress', 'skipped', 'completed']),
  projectId: z.string().nullable(),
  activeRuntimeId: z.union([RuntimeCliIdSchema, z.literal('local_builtin')]).nullable(),
  step: z.enum([
    'create_project',
    'discover',
    'choose_source',
    'install',
    'authenticate',
    'verify',
    'bind_manager',
    'complete'
  ]),
  origin: OnboardingOriginSchema,
  updatedAt: z.string(),
  skippedAt: z.string().nullable(),
  completedAt: z.string().nullable()
})

function readJson(store: AdeStore, key: string): unknown {
  const row = store.db
    .prepare('SELECT value FROM app_settings WHERE key = ?')
    .get(key) as { value?: unknown } | undefined
  if (!row || typeof row.value !== 'string') return null
  try {
    return JSON.parse(row.value)
  } catch {
    return null
  }
}

function writeJson(store: AdeStore, key: string, value: unknown): void {
  store.db
    .prepare(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .run(key, JSON.stringify(value), nowIso())
}

export function getRuntimeCliOverrides(store: AdeStore): Partial<Record<RuntimeCliId, string>> {
  const parsed = OverridesSchema.safeParse(readJson(store, RUNTIME_CLI_OVERRIDES_KEY))
  if (!parsed.success) return {}
  const values = { ...parsed.data.values }
  // Old custom DSH binaries were external. Move their setting, not existing session IDs.
  if (values.cli_dsh && !values.cli_dsh_external) values.cli_dsh_external = values.cli_dsh
  delete values.cli_dsh
  return values
}

export function setRuntimeCliOverride(
  store: AdeStore,
  runtimeId: RuntimeCliId,
  binaryPath: string | null
): Partial<Record<RuntimeCliId, string>> {
  if (runtimeId === 'cli_dsh') throw new Error('内置 DSH 不允许设置外部 Binary Path，请选择外置 DSH')
  const values = { ...getRuntimeCliOverrides(store) }
  if (binaryPath === null) {
    delete values[runtimeId]
  } else {
    values[runtimeId] = binaryPath
  }
  writeJson(store, RUNTIME_CLI_OVERRIDES_KEY, {
    schemaVersion: 1,
    values,
    updatedAt: nowIso()
  })
  return values
}

export function getRuntimeOnboardingState(store: AdeStore): RuntimeOnboardingState | null {
  const parsed = OnboardingStateSchema.safeParse(readJson(store, RUNTIME_ONBOARDING_KEY))
  return parsed.success ? parsed.data : null
}

export function saveRuntimeOnboardingState(
  store: AdeStore,
  state: RuntimeOnboardingState
): RuntimeOnboardingState {
  writeJson(store, RUNTIME_ONBOARDING_KEY, state)
  return state
}

export function listRuntimeInstallOperations(store: AdeStore): RuntimeInstallState[] {
  const parsed = InstallOperationsSchema.safeParse(readJson(store, RUNTIME_INSTALL_OPERATIONS_KEY))
  return parsed.success ? parsed.data.operations : []
}

export function saveRuntimeInstallOperations(
  store: AdeStore,
  operations: readonly RuntimeInstallState[]
): void {
  writeJson(store, RUNTIME_INSTALL_OPERATIONS_KEY, {
    schemaVersion: 1,
    operations: operations.slice(-100),
    updatedAt: nowIso()
  })
}

export function listRuntimeProtocolObservations(
  store: AdeStore
): Partial<Record<RuntimeCliId, RuntimeSetupProtocolState>> {
  const parsed = ProtocolObservationsSchema.safeParse(
    readJson(store, RUNTIME_PROTOCOL_OBSERVATIONS_KEY)
  )
  return parsed.success ? parsed.data.values : {}
}

export function saveRuntimeProtocolObservation(
  store: AdeStore,
  runtimeId: RuntimeCliId,
  observation: RuntimeSetupProtocolState
): void {
  const values = { ...listRuntimeProtocolObservations(store), [runtimeId]: observation }
  writeJson(store, RUNTIME_PROTOCOL_OBSERVATIONS_KEY, {
    schemaVersion: 1,
    values,
    updatedAt: nowIso()
  })
}

export function clearRuntimeProtocolObservation(store: AdeStore, runtimeId: RuntimeCliId): void {
  const values = { ...listRuntimeProtocolObservations(store) }
  delete values[runtimeId]
  writeJson(store, RUNTIME_PROTOCOL_OBSERVATIONS_KEY, {
    schemaVersion: 1,
    values,
    updatedAt: nowIso()
  })
}

export function listRuntimeLiveTestObservations(
  store: AdeStore
): Partial<Record<RuntimeCliId, RuntimeLiveTestObservation>> {
  const parsed = LiveTestObservationsSchema.safeParse(
    readJson(store, RUNTIME_LIVE_TEST_OBSERVATIONS_KEY)
  )
  return parsed.success ? parsed.data.values : {}
}

export function saveRuntimeLiveTestObservation(
  store: AdeStore,
  runtimeId: RuntimeCliId,
  observation: RuntimeLiveTestObservation
): void {
  const values = { ...listRuntimeLiveTestObservations(store), [runtimeId]: observation }
  writeJson(store, RUNTIME_LIVE_TEST_OBSERVATIONS_KEY, {
    schemaVersion: 1,
    values,
    updatedAt: nowIso()
  })
}
