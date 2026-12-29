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
  /** 当前解析出的引擎身份（V1.5 §5.2，不含应用包绝对路径）；解析不出时为 null。 */
  engineIdentityKey?: string | null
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
  /**
   * 引擎身份（V1.5 §5.2）：内置引擎为「版本 + 内容哈希」，外部 CLI 为「解析路径 + 版本」；
   * 不含应用包绝对路径。旧记录没有该字段时按过期处理。
   */
  engineIdentityKey?: string | null
}

/**
 * 「实测一次」的落库结果（V1.5 运行时能力档案 §2.4）。记录的身份（引擎身份 + 交付契约版本）
 * 与当前对不上时返回 not_run（旧结果作废），at/detail 一并置空。
 */
export interface RuntimeSetupLiveTestState {
  status: 'passed' | 'failed' | 'not_run'
  at: string | null
  detail: string | null
  /** 写记录时的引擎身份；与当前身份不一致按过期处理 */
  engineIdentityKey?: string | null
  /** 写记录时的成员交付契约版本（MEMBER_DELIVERY_CONTRACT_VERSION） */
  contractVersion?: number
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
  /** 落库的「实测一次」结果；从没跑过或已随版本作废时是 not_run */
  liveTest: RuntimeSetupLiveTestState
  modelReadiness?: import('./model-readiness').ModelReadiness
  accountObservation?: {
    accountPresent: boolean | null
    authStatus: 'expired' | 'missing' | 'unknown'
    quotaStatus: 'exhausted' | 'unknown'
    checkedAt: string
    detail?: string
  } | null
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
