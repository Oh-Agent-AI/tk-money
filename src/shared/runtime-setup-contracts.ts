import type { RuntimeProviderId } from './runtime-descriptors'
import type { RuntimeSource } from './contracts'

export type RuntimeBinaryStatus =
  | 'not_installed'
  | 'installed'
  | 'version_unknown'
  | 'unsupported'
  | 'invalid_path'

export type RuntimeSetupStatus =
  | RuntimeBinaryStatus
  | 'auth_missing'
  | 'protocol_unverified'
  | 'ready'
  | 'last_real_run_failed'
  | 'installing'
  | 'uncertain'

export type RuntimeProtocolStatus = 'not_applicable' | 'unverified' | 'verified' | 'failed'

export interface RuntimeSetupBinaryState {
  status: RuntimeBinaryStatus
  resolvedPath: string | null
  version: string | null
  minimumVersion: string | null
  overridePath: string | null
  source: RuntimeSource | null
  reason: string | null
}

export interface RuntimeSetupAuthState {
  status: 'ready' | 'missing_auth' | 'unknown'
  detail: string | null
  methods: readonly ('browser' | 'deviceCode' | 'terminal' | 'credentials')[]
  documentationUrl: string
}

export interface RuntimeSetupProtocolState {
  status: RuntimeProtocolStatus
  detail: string | null
  verifiedAt: string | null
  binaryPath?: string | null
  version?: string | null
}

export interface RuntimeSetupView {
  runtimeId: Exclude<RuntimeProviderId, 'local_builtin'>
  label: string
  kind: 'agent' | 'media'
  driverKind: string
  connection: string
  binary: RuntimeSetupBinaryState
  auth: RuntimeSetupAuthState
  protocol: RuntimeSetupProtocolState
  status: RuntimeSetupStatus
  realRun: { ok: boolean; at: string; error: string | null } | null
  install: {
    available: boolean
    sourceUrl: string | null
    documentationUrl: string
    reason: string | null
  }
  manualInstall: {
    commands: readonly string[]
    documentationUrl: string
  }
  activeInstall: RuntimeInstallState | null
  updatedAt: string
}

export interface RuntimeInstallPlan {
  planId: string
  runtimeId: Exclude<RuntimeProviderId, 'local_builtin'>
  strategy: 'official_script'
  platform: NodeJS.Platform
  arch: string
  sourceUrl: string
  documentationUrl: string
  displayCommand: string
  installDir: string
  modifiesShellProfile: false
  requiresNetwork: true
  usesSudo: false
  timeoutMs: number
  createdAt: string
  expiresAt: string
  planHash: string
}

export interface RuntimeInstallState {
  operationId: string
  runtimeId: Exclude<RuntimeProviderId, 'local_builtin'>
  planId: string
  planHash: string
  status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'uncertain'
  startedAt: string
  finishedAt: string | null
  exitCode: number | null
  error: string | null
  logAvailable: boolean
}

export interface RuntimeInstallLogs {
  operationId: string
  text: string
  truncated: boolean
}

export type RuntimeAuthPhase =
  | 'idle'
  | 'starting'
  | 'waiting_user'
  | 'verifying'
  | 'succeeded'
  | 'failed'
  | 'cancelled'

export type RuntimeAuthInteraction =
  | { kind: 'browser'; authorizationUrl: string; canPasteCallback: boolean }
  | { kind: 'deviceCode'; authorizationUrl: string; userCode: string | null }
  | { kind: 'terminal'; message: string; acceptsInput: boolean }
  | { kind: 'credentials'; fields: Array<{ key: string; label: string; secret: boolean }> }

export interface RuntimeAuthState {
  operationId: string | null
  runtimeId: Exclude<RuntimeProviderId, 'local_builtin'>
  phase: RuntimeAuthPhase
  interaction: RuntimeAuthInteraction | null
  error: string | null
  startedAt: string | null
  finishedAt: string | null
}

export interface RuntimeOnboardingOriginMap {
  global_board: { kind: 'global_board' }
  project_team: { kind: 'project_team'; projectId: string }
  project_manager_settings: { kind: 'project_manager_settings'; projectId: string }
  task_runtime_gate: { kind: 'task_runtime_gate'; projectId: string; taskId: string }
}

export type RuntimeOnboardingOrigin = RuntimeOnboardingOriginMap[keyof RuntimeOnboardingOriginMap]

export type RuntimeOnboardingStep =
  | 'create_project'
  | 'discover'
  | 'choose_source'
  | 'install'
  | 'authenticate'
  | 'verify'
  | 'bind_manager'
  | 'complete'

export interface RuntimeOnboardingState {
  schemaVersion: 1
  status: 'not_started' | 'in_progress' | 'skipped' | 'completed'
  projectId: string | null
  activeRuntimeId: RuntimeProviderId | null
  step: RuntimeOnboardingStep
  origin: RuntimeOnboardingOrigin
  updatedAt: string
  skippedAt: string | null
  completedAt: string | null
}

export interface RuntimeOnboardingStartInput {
  projectId: string
  origin: RuntimeOnboardingOrigin
}
