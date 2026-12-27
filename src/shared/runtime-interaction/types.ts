import type {
  EngineFailureKind,
  EngineRecoveryPolicy,
  RuntimeErrorMatcher
} from '../engine-failure'
import type {
  RuntimeDriverKind,
  RuntimeSessionAttachment,
  RuntimeToolChannel
} from '../runtime-descriptors'
import type { RuntimeProviderId } from '../runtime-descriptors'

/** 走一次性 CLI 子进程的 6 个 Runtime（cli_dsh / cli_kimi 走 ACP，不在此列）。 */
export type StructuredCliRuntimeId = Extract<
  RuntimeProviderId,
  'cli_agy' | 'cli_codex' | 'cli_claude' | 'cli_gemini' | 'cli_mcode' | 'cli_zcode'
>

export const STRUCTURED_CLI_RUNTIME_IDS: readonly StructuredCliRuntimeId[] = [
  'cli_agy',
  'cli_codex',
  'cli_claude',
  'cli_gemini',
  'cli_mcode',
  'cli_zcode'
]

export type PromptDelivery =
  | { readonly kind: 'stdin_text' }
  | { readonly kind: 'stdin_ndjson_agy' }
  | { readonly kind: 'argv_prompt'; readonly flag: string; readonly budgetBytes?: number }

export type SchemaPolicy =
  | { readonly kind: 'native_file_json_schema_flag'; readonly flag: string }
  | { readonly kind: 'codex_dual_output_schema'; readonly flag: string }
  | { readonly kind: 'native_file_output_schema'; readonly flag: string }
  | { readonly kind: 'cli_flag_json_schema'; readonly flag: string }
  | { readonly kind: 'prompt_only' }

export interface ModelEffortSpec {
  /** 模型下发的 CLI flag（如 '--model'、'-m'）；null 表示不下发 CLI 模型参数 */
  readonly modelFlag: string | null
  /** 独立 effort flag（如 '--effort'）；与 effortConfigKey 互斥 */
  readonly effortFlag: string | null
  /** 通过 config 覆盖下发 effort 的键（如 Codex 的 model_reasoning_effort） */
  readonly effortConfigKey: string | null
  /** modelOverride 为空字符串 / 'default' 哨兵时不传 flag */
  readonly skipSentinelValues: readonly string[]
}

export type ModelsDiscoverySpec =
  | { readonly kind: 'codex_app_server'; readonly method: 'model/list' }
  | { readonly kind: 'claude_control_request'; readonly subtype: 'list_models' }
  | { readonly kind: 'acp_session_offers' }
  | { readonly kind: 'acp_or_cli_command'; readonly cliArgs: readonly string[] }
  | { readonly kind: 'static_catalog' }
  | { readonly kind: 'manual_provider_config' }

export interface SessionCapabilitiesSpec {
  readonly sessionAttachment: RuntimeSessionAttachment
  readonly driverKind: RuntimeDriverKind
  readonly toolChannel: RuntimeToolChannel
  /** 一次性调用是否显式带临时/不持久化会话参数（如 Codex --ephemeral、Claude --no-session-persistence） */
  readonly oneShotExplicitEphemeral: boolean
}

export interface RetryPolicySpec {
  readonly source: 'engine-failure.engineRecoveryPolicy'
  readonly byFailureKind: Readonly<Record<EngineFailureKind, EngineRecoveryPolicy>>
}

export interface CodexIsolationSpec {
  readonly disabledFeatures: readonly string[]
  readonly configArgs: readonly string[]
  readonly hostExecArgs: (omitRemovedFlag?: boolean) => string[]
  readonly hostToolExecArgs: readonly string[]
  readonly hostToolProbeArgs: readonly string[]
}

export interface RuntimeInteractionBuildArgsInput {
  readonly schemaFilePath: string
  readonly schemaJsonCompact: string
  readonly codexPromptSchema?: boolean
  readonly codexOmitRemovedFlag?: boolean
  readonly outputFilePath: string
  readonly workDir: string
  readonly addDirs?: string[]
  readonly imagePaths?: string[]
  readonly modelOverride?: string | null
  readonly effort?: string | null
  readonly prompt?: string
  readonly hostToolsOnly?: boolean
  readonly timeoutSec: number
}

export interface RuntimeInteractionSpec {
  readonly runtimeId: StructuredCliRuntimeId
  /** 可执行文件解析 id（不含路径前缀），如 'agy' / 'codex' */
  readonly binary: string
  readonly displayName: string
  readonly promptDelivery: PromptDelivery
  readonly schemaPolicy: SchemaPolicy
  readonly modelEffort: ModelEffortSpec
  /** 原生图片参数 flag（如 '-i' / '--file' / '--attach'）；null 表示由 prompt 告知路径 */
  readonly nativeImageFlag: string | null
  /** 结构化结果是否落在 -o 输出文件（codex / mcode），而非仅从 stdout 解析 */
  readonly usesOutputFile: boolean
  readonly sessionCapabilities: SessionCapabilitiesSpec
  readonly modelsDiscovery: ModelsDiscoverySpec
  readonly retryPolicy: RetryPolicySpec
  readonly errorMatchers: readonly RuntimeErrorMatcher[]
  /** 一次性只读推理权限配置（如 agy 硬阻断 shell 命令的 --settings） */
  readonly readOnlyPolicy?: {
    readonly flag: string
    readonly settingsJson: string
    readonly deniesCommandExecution: true
  }
  readonly codexIsolation?: CodexIsolationSpec
  readonly buildArgs: (input: RuntimeInteractionBuildArgsInput) => string[]
}

export class RuntimePromptBudgetExceededError extends Error {
  readonly runtimeId: string
  readonly promptBytes: number
  readonly maxBytes: number

  constructor(message: string, runtimeId: string, promptBytes: number, maxBytes: number) {
    super(message)
    this.name = 'RuntimePromptBudgetExceededError'
    this.runtimeId = runtimeId
    this.promptBytes = promptBytes
    this.maxBytes = maxBytes
  }
}
