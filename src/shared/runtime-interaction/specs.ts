import {
  ENGINE_FAILURE_KINDS,
  RUNTIME_ERROR_MATCHERS,
  engineRecoveryPolicy,
  type EngineFailureKind,
  type EngineRecoveryPolicy,
  type RuntimeErrorMatcher
} from '../engine-failure'
import { RUNTIME_DESCRIPTORS, RUNTIME_PROVIDER_LABELS } from '../runtime-descriptors'
import {
  CODEX_HOST_TOOL_CONFIG_ARGS,
  CODEX_HOST_TOOL_EXEC_ARGS,
  CODEX_HOST_TOOL_PROBE_ARGS,
  CODEX_HOST_TOOLS_DISABLED_FEATURES,
  CODEX_ONE_SHOT_EPHEMERAL_ARGS,
  codexFeatureArgs,
  codexHostExecArgs
} from './codex-args'
import type {
  ModelEffortSpec,
  PromptDelivery,
  RetryPolicySpec,
  RuntimeInteractionBuildArgsInput,
  RuntimeInteractionSpec,
  SchemaPolicy,
  SessionCapabilitiesSpec,
  StructuredCliRuntimeId
} from './types'
import { RuntimePromptBudgetExceededError, STRUCTURED_CLI_RUNTIME_IDS } from './types'

/** Linux MAX_ARG_STRLEN 约 128 KiB，这里留足余量取 80 KiB；超限拒绝启动，绝不截断。 */
export const ZCODE_ARGV_PROMPT_MAX_BYTES = 80 * 1024

/** agy 一次性推理硬阻断 shell 命令（permissions.deny 立即拒绝而非询问自动拒绝导致整轮空输出）。 */
export const AGY_READ_ONLY_SETTINGS_JSON = '{"permissions":{"deny":["command(*)"]}}'

export function isStructuredCliRuntimeId(runtimeId: string): runtimeId is StructuredCliRuntimeId {
  return (STRUCTURED_CLI_RUNTIME_IDS as readonly string[]).includes(runtimeId)
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

function normalizeArgsInput(input: RuntimeInteractionBuildArgsInput) {
  const addDirs = (input.addDirs ?? []).map((d) => d.trim()).filter(Boolean)
  const imagePaths = (input.imagePaths ?? []).map((p) => p.trim()).filter(Boolean)
  const modelOverride = input.modelOverride?.trim() || null
  const effort = input.effort?.trim() || null
  const timeoutSec = Math.max(1, Math.ceil(input.timeoutSec))
  return { addDirs, imagePaths, modelOverride, effort, timeoutSec }
}

function isWindowsHost(): boolean {
  return (globalThis as { process?: { platform?: string } }).process?.platform === 'win32'
}

/** 与 node:path.dirname 在非 win32 上对 POSIX 路径行为一致的纯函数实现（避免 shared 依赖 node:path）。 */
function posixDirname(path: string): string {
  if (path.length === 0) return '.'
  const hasRoot = path.charCodeAt(0) === 47
  let end = -1
  let matchedSlash = true
  for (let i = path.length - 1; i >= 1; --i) {
    if (path.charCodeAt(i) === 47) {
      if (!matchedSlash) {
        end = i
        break
      }
    } else {
      matchedSlash = false
    }
  }
  if (end === -1) return hasRoot ? '/' : '.'
  if (hasRoot && end === 1) return '//'
  return path.slice(0, end)
}

function imageParentDir(imagePath: string): string {
  if (!isWindowsHost()) return posixDirname(imagePath)
  const trimmedEnd = imagePath.replace(/[\\/]+$/, '')
  const slash = Math.max(trimmedEnd.lastIndexOf('\\'), trimmedEnd.lastIndexOf('/'))
  if (slash <= 0) return '.'
  if (slash === 2 && /^[A-Za-z]:/.test(trimmedEnd)) return trimmedEnd.slice(0, 3)
  return trimmedEnd.slice(0, slash)
}

function buildRetryPolicy(): RetryPolicySpec {
  const entries = ENGINE_FAILURE_KINDS.map(
    (kind) => [kind, engineRecoveryPolicy(kind)] as const
  )
  return {
    source: 'engine-failure.engineRecoveryPolicy',
    byFailureKind: Object.freeze(Object.fromEntries(entries)) as Record<
      EngineFailureKind,
      EngineRecoveryPolicy
    >
  }
}

const RETRY_POLICY = buildRetryPolicy()

function errorMatchersFor(runtimeId: StructuredCliRuntimeId): readonly RuntimeErrorMatcher[] {
  return RUNTIME_ERROR_MATCHERS[runtimeId] ?? []
}

function sessionCapabilitiesFor(
  runtimeId: StructuredCliRuntimeId,
  oneShotExplicitEphemeral: boolean
): SessionCapabilitiesSpec {
  const descriptor = RUNTIME_DESCRIPTORS[runtimeId]
  return {
    sessionAttachment: descriptor.sessionAttachment,
    driverKind: descriptor.driverKind,
    toolChannel: descriptor.toolChannel,
    oneShotExplicitEphemeral
  }
}

const AGY_PROMPT_DELIVERY: PromptDelivery = { kind: 'stdin_ndjson_agy' }
const STDIN_TEXT_DELIVERY: PromptDelivery = { kind: 'stdin_text' }
const ZCODE_ARGV_DELIVERY: PromptDelivery = {
  kind: 'argv_prompt',
  flag: '-p',
  budgetBytes: ZCODE_ARGV_PROMPT_MAX_BYTES
}

const NATIVE_JSON_SCHEMA_FLAG: SchemaPolicy = {
  kind: 'native_file_json_schema_flag',
  flag: '--json-schema'
}
const CODEX_DUAL_SCHEMA: SchemaPolicy = {
  kind: 'codex_dual_output_schema',
  flag: '--output-schema'
}
const NATIVE_OUTPUT_SCHEMA: SchemaPolicy = {
  kind: 'native_file_output_schema',
  flag: '--output-schema'
}
const CLAUDE_JSON_SCHEMA: SchemaPolicy = { kind: 'cli_flag_json_schema', flag: '--json-schema' }
const PROMPT_ONLY_SCHEMA: SchemaPolicy = { kind: 'prompt_only' }

const AGY_MODEL_EFFORT: ModelEffortSpec = {
  modelFlag: '--model',
  effortFlag: null,
  effortConfigKey: null,
  skipSentinelValues: ['default']
}
const CODEX_MODEL_EFFORT: ModelEffortSpec = {
  modelFlag: '--model',
  effortFlag: null,
  effortConfigKey: 'model_reasoning_effort',
  skipSentinelValues: []
}
const CLAUDE_MODEL_EFFORT: ModelEffortSpec = {
  modelFlag: '--model',
  effortFlag: '--effort',
  effortConfigKey: null,
  skipSentinelValues: []
}
const GEMINI_MODEL_EFFORT: ModelEffortSpec = {
  modelFlag: '-m',
  effortFlag: null,
  effortConfigKey: null,
  skipSentinelValues: []
}
const MCODE_MODEL_EFFORT: ModelEffortSpec = {
  modelFlag: '--model',
  effortFlag: '--effort',
  effortConfigKey: null,
  skipSentinelValues: []
}
const ZCODE_MODEL_EFFORT: ModelEffortSpec = {
  // zcode CLI 无 --model flag，模型经 ZCODE_PERSONAL_PROVIDER_CONFIG_FILE 环境变量下发（见 zcode-provider-runtime.ts）
  modelFlag: null,
  effortFlag: null,
  effortConfigKey: null,
  skipSentinelValues: []
}

const agySpec: RuntimeInteractionSpec = {
  runtimeId: 'cli_agy',
  binary: 'agy',
  displayName: RUNTIME_PROVIDER_LABELS.cli_agy,
  promptDelivery: AGY_PROMPT_DELIVERY,
  schemaPolicy: NATIVE_JSON_SCHEMA_FLAG,
  modelEffort: AGY_MODEL_EFFORT,
  nativeImageFlag: null,
  usesOutputFile: false,
  sessionCapabilities: sessionCapabilitiesFor('cli_agy', false),
  modelsDiscovery: { kind: 'acp_or_cli_command', cliArgs: ['models'] },
  retryPolicy: RETRY_POLICY,
  errorMatchers: errorMatchersFor('cli_agy'),
  readOnlyPolicy: {
    flag: '--settings',
    settingsJson: AGY_READ_ONLY_SETTINGS_JSON,
    deniesCommandExecution: true
  },
  buildArgs(input) {
    const { addDirs, modelOverride, timeoutSec } = normalizeArgsInput(input)
    const readOnly = agySpec.readOnlyPolicy!
    return [
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      // --print 会吞掉下一个 flag 当 prompt，长提示词必须走 stdin stream-json
      '--json-schema',
      input.schemaFilePath,
      '--mode',
      'plan',
      '--sandbox',
      readOnly.flag,
      readOnly.settingsJson,
      '--print-timeout',
      `${timeoutSec}s`,
      ...addDirs.flatMap((d) => ['--add-dir', d]),
      ...(modelOverride && modelOverride !== 'default' ? ['--model', modelOverride] : [])
    ]
  }
}

const codexSpec: RuntimeInteractionSpec = {
  runtimeId: 'cli_codex',
  binary: 'codex',
  displayName: RUNTIME_PROVIDER_LABELS.cli_codex,
  promptDelivery: STDIN_TEXT_DELIVERY,
  schemaPolicy: CODEX_DUAL_SCHEMA,
  modelEffort: CODEX_MODEL_EFFORT,
  nativeImageFlag: '-i',
  usesOutputFile: true,
  sessionCapabilities: sessionCapabilitiesFor('cli_codex', true),
  modelsDiscovery: { kind: 'codex_app_server', method: 'model/list' },
  retryPolicy: RETRY_POLICY,
  errorMatchers: errorMatchersFor('cli_codex'),
  codexIsolation: {
    disabledFeatures: CODEX_HOST_TOOLS_DISABLED_FEATURES,
    configArgs: CODEX_HOST_TOOL_CONFIG_ARGS,
    hostExecArgs: codexHostExecArgs,
    hostToolExecArgs: CODEX_HOST_TOOL_EXEC_ARGS,
    hostToolProbeArgs: CODEX_HOST_TOOL_PROBE_ARGS
  },
  buildArgs(input) {
    const { imagePaths, modelOverride, effort } = normalizeArgsInput(input)
    const isolationArgs = input.hostToolsOnly
      ? codexHostExecArgs(input.codexOmitRemovedFlag)
      : [...CODEX_ONE_SHOT_EPHEMERAL_ARGS]
    return [
      'exec',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      ...isolationArgs,
      '-C',
      input.workDir,
      ...(input.codexPromptSchema ? [] : ['--output-schema', input.schemaFilePath]),
      '-o',
      input.outputFilePath,
      '--json',
      ...imagePaths.flatMap((p) => ['-i', p]),
      ...(modelOverride ? ['--model', modelOverride] : []),
      ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : []),
      '-'
    ]
  }
}

const claudeSpec: RuntimeInteractionSpec = {
  runtimeId: 'cli_claude',
  binary: 'claude',
  displayName: RUNTIME_PROVIDER_LABELS.cli_claude,
  promptDelivery: STDIN_TEXT_DELIVERY,
  schemaPolicy: CLAUDE_JSON_SCHEMA,
  modelEffort: CLAUDE_MODEL_EFFORT,
  nativeImageFlag: null,
  usesOutputFile: false,
  sessionCapabilities: sessionCapabilitiesFor('cli_claude', true),
  modelsDiscovery: { kind: 'claude_control_request', subtype: 'list_models' },
  retryPolicy: RETRY_POLICY,
  errorMatchers: errorMatchersFor('cli_claude'),
  buildArgs(input) {
    const { addDirs, imagePaths, modelOverride, effort } = normalizeArgsInput(input)
    // 纯推理禁用外部工具；有图片/目录要读时只放行 Read 并加 --add-dir
    const claudeDirs = new Set(addDirs)
    for (const img of imagePaths) {
      claudeDirs.add(imageParentDir(img))
    }
    const needsFileAccess = claudeDirs.size > 0
    return [
      '-p',
      '--output-format',
      'json',
      '--json-schema',
      input.schemaJsonCompact,
      '--no-session-persistence',
      '--permission-mode',
      'plan',
      '--tools',
      needsFileAccess ? 'Read' : '',
      ...[...claudeDirs].flatMap((d) => ['--add-dir', d]),
      ...(modelOverride ? ['--model', modelOverride] : []),
      ...(effort ? ['--effort', effort] : [])
    ]
  }
}

const geminiSpec: RuntimeInteractionSpec = {
  runtimeId: 'cli_gemini',
  binary: 'gemini',
  displayName: RUNTIME_PROVIDER_LABELS.cli_gemini,
  promptDelivery: STDIN_TEXT_DELIVERY,
  schemaPolicy: PROMPT_ONLY_SCHEMA,
  modelEffort: GEMINI_MODEL_EFFORT,
  nativeImageFlag: null,
  usesOutputFile: false,
  sessionCapabilities: sessionCapabilitiesFor('cli_gemini', false),
  modelsDiscovery: { kind: 'static_catalog' },
  retryPolicy: RETRY_POLICY,
  errorMatchers: errorMatchersFor('cli_gemini'),
  buildArgs(input) {
    const { modelOverride } = normalizeArgsInput(input)
    return [
      '-o',
      'json',
      '--approval-mode',
      'default',
      ...(modelOverride ? ['-m', modelOverride] : [])
    ]
  }
}

const mcodeSpec: RuntimeInteractionSpec = {
  runtimeId: 'cli_mcode',
  binary: 'mcode',
  displayName: RUNTIME_PROVIDER_LABELS.cli_mcode,
  promptDelivery: STDIN_TEXT_DELIVERY,
  schemaPolicy: NATIVE_OUTPUT_SCHEMA,
  modelEffort: MCODE_MODEL_EFFORT,
  nativeImageFlag: '--file',
  usesOutputFile: true,
  sessionCapabilities: sessionCapabilitiesFor('cli_mcode', false),
  modelsDiscovery: { kind: 'acp_session_offers' },
  retryPolicy: RETRY_POLICY,
  errorMatchers: errorMatchersFor('cli_mcode'),
  buildArgs(input) {
    const { imagePaths, modelOverride, effort } = normalizeArgsInput(input)
    // --permission smart：常规自动批准 + 危险操作仍询问，不用 off
    return [
      'exec',
      '--input',
      '-',
      '--output-format',
      'json',
      '--output-schema',
      input.schemaFilePath,
      '-o',
      input.outputFilePath,
      '--cwd',
      input.workDir,
      '--permission',
      'smart',
      ...imagePaths.flatMap((p) => ['--file', p]),
      ...(modelOverride ? ['--model', modelOverride] : []),
      ...(effort ? ['--effort', effort] : [])
    ]
  }
}

const zcodeSpec: RuntimeInteractionSpec = {
  runtimeId: 'cli_zcode',
  binary: 'zcode',
  displayName: RUNTIME_PROVIDER_LABELS.cli_zcode,
  promptDelivery: ZCODE_ARGV_DELIVERY,
  schemaPolicy: PROMPT_ONLY_SCHEMA,
  modelEffort: ZCODE_MODEL_EFFORT,
  nativeImageFlag: '--attach',
  usesOutputFile: false,
  // descriptor 的 driverKind/sessionAttachment 对齐归 P4，此处只读引用现状
  sessionCapabilities: sessionCapabilitiesFor('cli_zcode', false),
  modelsDiscovery: { kind: 'manual_provider_config' },
  retryPolicy: RETRY_POLICY,
  errorMatchers: errorMatchersFor('cli_zcode'),
  buildArgs(input) {
    const { imagePaths } = normalizeArgsInput(input)
    const prompt = input.prompt ?? ''
    const promptBytes = utf8ByteLength(prompt)
    // 实测 zcode 0.18.4：-p 只取 argv <text>，zcode.cjs 不读 stdin（也无 -p - 语义），超预算只能拒绝
    if (promptBytes > ZCODE_ARGV_PROMPT_MAX_BYTES) {
      throw new RuntimePromptBudgetExceededError(
        `ZCode CLI 一次性 prompt 为 ${promptBytes} 字节（UTF-8），超过 argv 预算上限 ${ZCODE_ARGV_PROMPT_MAX_BYTES} 字节（80 KiB）。` +
          `zcode -p 只接受命令行参数文本、不支持 stdin 传 prompt，宿主已拒绝启动且未截断任何内容。` +
          `请精简 prompt（如拆分任务或减少内嵌上下文），或关闭 ADE_ZCODE_TRANSPORT=cli 改用默认 ZCode app-server 传输。`,
        'cli_zcode',
        promptBytes,
        ZCODE_ARGV_PROMPT_MAX_BYTES
      )
    }
    return [
      '-p',
      prompt,
      '--json',
      '--mode',
      'plan',
      '--no-color',
      '--cwd',
      input.workDir,
      ...imagePaths.flatMap((p) => ['--attach', p])
    ]
  }
}

export const RUNTIME_INTERACTION_SPECS: Readonly<Record<StructuredCliRuntimeId, RuntimeInteractionSpec>> =
  Object.freeze({
    cli_agy: agySpec,
    cli_codex: codexSpec,
    cli_claude: claudeSpec,
    cli_gemini: geminiSpec,
    cli_mcode: mcodeSpec,
    cli_zcode: zcodeSpec
  })

export function getRuntimeInteractionSpec(runtimeId: StructuredCliRuntimeId): RuntimeInteractionSpec {
  return RUNTIME_INTERACTION_SPECS[runtimeId]
}

/** promptDelivery 驱动的 stdin 帧：agy 用 NDJSON 用户事件行，其余一次性 CLI 用裸文本。 */
export function framePromptPayload(spec: RuntimeInteractionSpec, prompt: string): string {
  if (spec.promptDelivery.kind === 'stdin_ndjson_agy') {
    return `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`
  }
  return prompt
}
