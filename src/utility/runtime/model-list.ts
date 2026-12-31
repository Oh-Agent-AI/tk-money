import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { probeAieAcpModels } from '../agent-interaction/acp-model-discovery'
import { isAieAcpRuntime } from '../agent-interaction/acp-launch'
import { join } from 'node:path'
import {
  getAgentModelChoices,
  getAgentEffortChoices,
  type AgentModelChoice
} from '../../shared/agent-model-catalog'
import type { RuntimeProviderId } from '../../shared/contracts'
import { normalizeDshBaseUrl } from '../../shared/dsh-credentials'
import type {
  RuntimeModelLastGood,
  RuntimeModelListErrorKind,
  RuntimeModelListView,
  RuntimeModelOption
} from '../../shared/runtime-models'
import { resolveCliCommand, resolveCliDshRuntime, type ResolvedCommand } from './cli-detector'
import { externalDshCredentials } from './dsh-engine-routing'
import { dshCapabilityRevision } from './dsh-capability-file'
import { resolveDshProvisionedCredentials } from './dsh-credentials'
import { DshAcpSession, explainDshAcpError, type DshModelOffer } from './dsh-acp-client'
import {
  probeAcpModelList as runAcpModelProbe,
  type AcpProbeRuntimeId
} from './model-probes/acp-model-probe'
import type { AcpModelDiscovery } from './model-probes/acp-model-offers'
import { probeAgyModelsCli } from './model-probes/agy-models-probe'
import { AGENT_INTERACTION_PROTOCOL_SOURCE, type AgentInteractionRuntimeModelsResult } from '../../shared/agent-interaction-contracts'
import { probeClaudeModelList } from './model-probes/claude-model-probe'
import { probeCodexModelList } from './model-probes/codex-model-probe'

/** 实测成功结果缓存 10 分钟：打开模型栏不必每次都拉起一次探测子进程 */
const PROBE_SUCCESS_TTL_MS = 10 * 60_000
/** 失败只短暂缓存 30 秒，用户修好环境/安装后重开模型栏即可重新探测 */
const PROBE_FAILURE_TTL_MS = 30_000
/** 探测总时限：留出清理余量，整体不超过 30 秒 */
export const DSH_MODEL_PROBE_DEFAULT_TIMEOUT_MS = 25_000
export const DSH_MODEL_PROBE_MAX_TIMEOUT_MS = 30_000

export { probeAcpModelList } from './model-probes/acp-model-probe'
export { probeCodexModelList } from './model-probes/codex-model-probe'
export { probeClaudeModelList } from './model-probes/claude-model-probe'
export { probeAgyModelsCli } from './model-probes/agy-models-probe'

/** 静态目录兜底：运行时没有给出可用列表（或探测失败）时，模型栏仍然有可点选项 */
export function listCatalogModels(runtimeId: RuntimeProviderId): RuntimeModelListView {
  return {
    runtimeId,
    source: 'catalog',
    models: getAgentModelChoices(runtimeId).map((choice) => {
      const effortOptions = getAgentEffortChoices(runtimeId, choice.id).map((level) => level.id)
      return {
        id: choice.id,
        label: choice.label,
        ...(choice.description ? { description: choice.description } : {}),
        ...(effortOptions.length > 0 ? { effortOptions } : {}),
        ...(choice.isDefault ? { isDefault: true } : {}),
        ...(choice.doNotPassAsFlag ? { doNotPassAsFlag: true } : {})
      }
    }),
    error: null,
    verifiedAt: null
  }
}

export interface RuntimeModelListOptions {
  /** 跳过缓存，强制重新探测 */
  force?: boolean
  /** 测试注入：跳过 CLI 解析，直接用给定命令启动假进程 */
  commandOverride?: ResolvedCommand
  workDir?: string
  logPath?: string
  dataDir?: string
  timeoutMs?: number
  /** 探测上下文模型（Codex model/list 无需开 thread；ACP 探测不写模型配置） */
  modelOverride?: string | null
  /** 测试注入时钟（毫秒时间戳） */
  now?: () => number
  /** 测试注入：替换底层探测执行体，用于缓存隔离、并发与错误分类测试 */
  probeRunner?: (
    runtimeId: RuntimeProviderId,
    options: RuntimeModelListOptions
  ) => Promise<RuntimeModelOption[]>
}

const PROVIDER_SUFFIX: Record<string, string> = {
  'deepseek-account': '（账号）',
  'deepseek-official': '（API Key）'
}

/** 协议给的模型名转人读写法：deepseek-v4-flash → DeepSeek V4 Flash */
function humanizeDshModelName(name: string): string {
  const tokens = name.split(/[-_\s]+/).filter(Boolean)
  if (tokens.length === 0) return name
  return tokens
    .map((token) => {
      if (/^v\d+$/i.test(token)) return token.toUpperCase()
      if (/^\d/.test(token)) return token
      if (token.toLowerCase() === 'deepseek') return 'DeepSeek'
      return token.charAt(0).toUpperCase() + token.slice(1)
    })
    .join(' ')
}

function providerSuffix(offer: DshModelOffer): string {
  if (offer.provider && PROVIDER_SUFFIX[offer.provider]) return PROVIDER_SUFFIX[offer.provider]
  if (offer.providerName) return `（${offer.providerName}）`
  if (offer.provider) return `（${offer.provider}）`
  return ''
}

function toRuntimeModelOption(
  offer: DshModelOffer,
  catalog: ReadonlyMap<string, AgentModelChoice>
): RuntimeModelOption {
  const known = catalog.get(offer.id)
  if (known) {
    return {
      id: offer.id,
      label: known.label,
      ...(known.description ? { description: known.description } : {})
    }
  }
  const rawName = offer.name && offer.name !== offer.id ? offer.name : offer.id.split('/').pop() ?? offer.id
  return {
    id: offer.id,
    label: `${humanizeDshModelName(rawName)}${providerSuffix(offer)}`
  }
}

/**
 * 真实探测 DSH 当前可用的模型列表：走现有 DshAcpSession（initialize + session/new），
 * 只读取 session/new 宣告的 model 配置项，不下发 set_config_option，也不改 CLI 默认模型。
 * 列表为空视为探测失败（抛错），由调用方带 error 回退静态目录。
 */
export async function probeDshModelList(
  options: RuntimeModelListOptions = {}, runtimeId: 'cli_dsh' | 'cli_dsh_external' = 'cli_dsh'
): Promise<RuntimeModelOption[]> {
  const timeoutMs = Math.min(
    Math.max(1, options.timeoutMs ?? DSH_MODEL_PROBE_DEFAULT_TIMEOUT_MS),
    DSH_MODEL_PROBE_MAX_TIMEOUT_MS
  )
  const workDir = options.workDir ?? tmpdir()
  const logDir = process.env.ADE_DATA_DIR?.trim() || tmpdir()
  const logPath = options.logPath ?? join(logDir, 'dsh-model-probe.log')
  const session = new DshAcpSession({
    runtimeId,
    workDir,
    logPath,
    modelOverride: null,
    // 探测只读取模型列表：不下发兜底模型，避免探测过程触发 set_config_option
    fallbackModel: null,
    effort: null,
    sessionPersistence: 'ephemeral',
    ...(options.commandOverride ? { commandOverride: options.commandOverride } : {}),
    ...(options.dataDir ? { dataDir: options.dataDir } : {})
  })
  let timer: NodeJS.Timeout | null = null
  try {
    const startPromise = session.start()
    // 超时后 close 会让 start 拒绝；先挂空 catch，避免未处理的 Promise 拒绝
    startPromise.catch(() => undefined)
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`DSH 模型列表探测超时（${timeoutMs}ms 内未完成握手）`))
      }, timeoutMs)
      timer.unref()
    })
    await Promise.race([startPromise, timeoutPromise])
    const offers = session.advertisedModelOffers
    if (offers.length === 0) {
      throw new Error('DSH 会话没有宣告任何可选模型（session/new 未返回 model 配置项或选项）')
    }
    const catalog = new Map(getAgentModelChoices(runtimeId).map((choice) => [choice.id, choice]))
    return offers.map((offer) => toRuntimeModelOption(offer, catalog))
  } finally {
    if (timer) clearTimeout(timer)
    // 及时回收探测自己的子进程；跳过同步进程树快照（Windows PowerShell 需数秒）
    try {
      session.close({ captureTree: false })
    } catch {
      // ignore
    }
    try {
      await session.waitForExit(1_500)
    } catch {
      // 退出确认失败不覆盖探测结果；close 已发出 kill
    }
  }
}

function toAcpRuntimeModelOptions(
  runtimeId: AcpProbeRuntimeId,
  discovery: AcpModelDiscovery
): RuntimeModelOption[] {
  const catalog = new Map(getAgentModelChoices(runtimeId).map((choice) => [choice.id, choice]))
  // ACP thought_level/effort 是会话级 configOption（非逐模型字段）；Kimi 明确无 effort 下发，不附到模型项
  const sessionEffortOptions = runtimeId === 'cli_kimi' ? [] : discovery.effortOptions
  return discovery.models.map((offer) => {
    const known = catalog.get(offer.id)
    const label = known?.label ?? (offer.name || offer.id)
    const description = offer.description ?? known?.description
    return {
      id: offer.id,
      label,
      ...(description ? { description } : {}),
      ...(sessionEffortOptions.length > 0 ? { effortOptions: [...sessionEffortOptions] } : {}),
      ...(offer.id === 'default' || known?.doNotPassAsFlag ? { doNotPassAsFlag: true } : {})
    }
  })
}

async function probeKimiOrMcodeModelList(
  runtimeId: 'cli_kimi' | 'cli_mcode',
  options: RuntimeModelListOptions
): Promise<RuntimeModelOption[]> {
  const discovery = await runAcpModelProbe(runtimeId, options)
  return toAcpRuntimeModelOptions(runtimeId, discovery)
}

/**
 * Antigravity 同时尝试 ACP 会话宣告与 `agy models` CLI：任一先成功即返回，
 * 另一方通过共享 AbortSignal 立即取消并回收其子进程；两者都失败才抛错。
 */
async function probeAgyModelList(
  options: RuntimeModelListOptions
): Promise<RuntimeModelOption[]> {
  const controller = new AbortController()
  const externalSignals = options as RuntimeModelListOptions & { signal?: AbortSignal }
  const relayAbort = (): void => controller.abort(new Error('模型列表探测已取消'))
  if (externalSignals.signal) {
    if (externalSignals.signal.aborted) relayAbort()
    else externalSignals.signal.addEventListener('abort', relayAbort, { once: true })
  }

  const acpTask = runAcpModelProbe('cli_agy', { ...options, signal: controller.signal }).then(
    (discovery) => toAcpRuntimeModelOptions('cli_agy', discovery)
  )
  const cliTask = probeAgyModelsCli({
    ...options,
    timeoutMs: Math.min(options.timeoutMs ?? 15_000, 15_000),
    signal: controller.signal
  }).then((models): RuntimeModelOption[] => models.map((m) => ({ id: m.id, label: m.label })))

  // Promise.any 只结算一次；给两个分支预挂空 catch 防晚到的拒绝成为未处理拒绝
  acpTask.catch(() => undefined)
  cliTask.catch(() => undefined)

  try {
    return await Promise.any([acpTask, cliTask])
  } catch (error) {
    const reasons =
      error && typeof error === 'object' && Array.isArray((error as AggregateError).errors)
        ? (error as AggregateError).errors
        : [error]
    const detail = reasons
      .map((item) => (item instanceof Error ? item.message : String(item)))
      .join('；')
    throw new Error(detail || 'agy 模型探测失败')
  } finally {
    controller.abort(new Error('模型列表探测已结束'))
    if (externalSignals.signal) {
      externalSignals.signal.removeEventListener('abort', relayAbort)
    }
  }
}

interface ModelListCacheEntry {
  view: RuntimeModelListView
  expiresAt: number
}

const MODEL_LIST_CACHE_VERSION = 'model-list-cache/v2'
const modelListCache = new Map<string, ModelListCacheEntry>()
const lastGoodByCacheKey = new Map<string, RuntimeModelLastGood>()
const inflightProbes = new Map<string, Promise<RuntimeModelListView>>()
const latestSeqByCacheKey = new Map<string, number>()
let globalProbeSeq = 0
let cacheEpoch = 0

function cloneModels(models: readonly RuntimeModelOption[]): RuntimeModelOption[] {
  return models.map((model) => ({
    ...model,
    ...(model.effortOptions ? { effortOptions: [...model.effortOptions] } : {}),
    ...(model.serviceTiers ? { serviceTiers: [...model.serviceTiers] } : {})
  }))
}

function cloneLastGood(lastGood: RuntimeModelLastGood | null | undefined): RuntimeModelLastGood | null {
  if (!lastGood) return null
  return { models: cloneModels(lastGood.models), verifiedAt: lastGood.verifiedAt }
}

function cloneView(view: RuntimeModelListView): RuntimeModelListView {
  return {
    ...view,
    models: cloneModels(view.models),
    ...(view.lastGood !== undefined ? { lastGood: cloneLastGood(view.lastGood) } : {})
  }
}

/** 清空探测缓存、last-good 历史与进行中的探测记录；递增 epoch 阻止在途旧探测回写（测试用） */
export function resetRuntimeModelListCacheForTest(): void {
  cacheEpoch += 1
  modelListCache.clear()
  lastGoodByCacheKey.clear()
  inflightProbes.clear()
  latestSeqByCacheKey.clear()
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
}

function statIdentity(target: string | undefined): { mtimeMs: number; size: number } | null {
  if (!target) return null
  try {
    const st = statSync(target)
    return { mtimeMs: st.mtimeMs, size: st.size }
  } catch {
    return null
  }
}

const SENSITIVE_ENV_NAME_RE = /(?:API_KEY|_KEY$|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|OAUTH)/i

function sanitizedEnvSubset(
  env: NodeJS.ProcessEnv,
  keys: readonly string[]
): Record<string, string | { sha256: string } | null> {
  const out: Record<string, string | { sha256: string } | null> = {}
  for (const key of keys) {
    const raw = env[key]
    if (raw === undefined || raw === '') {
      out[key] = null
      continue
    }
    out[key] = SENSITIVE_ENV_NAME_RE.test(key) ? { sha256: sha256Hex(raw.trim()) } : raw
  }
  return out
}

function sanitizedCommandEnv(env: Record<string, string> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(env ?? {}).sort()) {
    const value = env?.[key] ?? ''
    if (SENSITIVE_ENV_NAME_RE.test(key)) {
      out[key] = value.trim() ? { sha256: sha256Hex(value.trim()) } : ''
    } else {
      out[key] = value
    }
  }
  return out
}

const CONTEXT_ENV_KEYS: Partial<Record<RuntimeProviderId, string[]>> = {
  cli_codex: ['CODEX_HOME', 'OPENAI_BASE_URL', 'OPENAI_API_BASE', 'OPENAI_API_KEY'],
  cli_claude: ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'HOME'],
  cli_kimi: [
    'KIMI_CODE_HOME',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'KIMI_BASE_URL',
    'MOONSHOT_BASE_URL',
    'KIMI_API_KEY',
    'MOONSHOT_API_KEY',
    'HOME'
  ],
  cli_mcode: ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'MINIMAX_BASE_URL', 'MINIMAX_API_HOST', 'MINIMAX_API_KEY', 'HOME'],
  cli_agy: ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'HOME']
}

export interface RuntimeModelListCacheContext {
  cacheKey: string
  configFingerprint: string
}

function resolveEffectiveCommand(
  runtimeId: RuntimeProviderId,
  override?: ResolvedCommand
): ResolvedCommand | null {
  if (override) return override
  try {
    if (runtimeId === 'cli_dsh') return resolveCliDshRuntime({ preference: 'bundled' }).command
    return resolveCliCommand(runtimeId)
  } catch {
    return null
  }
}

/**
 * 计算模型列表的隔离缓存上下文（AC18 / SPEC 05.4）：
 * 以 canonical JSON + SHA-256 汇总运行时、CLI 命令与二进制 stat、账号/凭据引用哈希、
 * Base URL 及非敏感环境配置；任何维度变化都会得到新 key，立即使旧缓存不可见。
 * 凭据明文绝不进入 canonical 字符串，也绝不写日志，只存 SHA-256 哈希与存在性。
 */
export async function computeModelListCacheContext(
  runtimeId: RuntimeProviderId,
  options: RuntimeModelListOptions = {}
): Promise<RuntimeModelListCacheContext> {
  const command = resolveEffectiveCommand(runtimeId, options.commandOverride)
  const env: NodeJS.ProcessEnv = {
    ...(command?.envPolicy === 'isolated' ? {} : process.env),
    ...(command?.env ?? {})
  }

  const statPaths = Array.from(
    new Set(
      [command?.resolvedPath, command?.executable, command?.prefixArgs[0]].filter(
        (p): p is string => typeof p === 'string' && p.length > 0 && !p.startsWith('-')
      )
    )
  )
  const fileStats = statPaths.map((p) => ({ path: p, stat: statIdentity(p) }))

  let accountContext: Record<string, unknown>
  if (runtimeId === 'cli_dsh') {
    const provisioned = await resolveDshProvisionedCredentials()
    const rawBaseUrl = provisioned.DEEPSEEK_BASE_URL?.trim() || env.DEEPSEEK_BASE_URL?.trim() || ''
    let baseUrlValue: string | null = null
    let baseUrlOrigin: string | null = null
    let invalidBaseUrlHash: string | null = null
    if (rawBaseUrl) {
      const normalized = normalizeDshBaseUrl(rawBaseUrl)
      if (normalized.ok && normalized.value) {
        baseUrlValue = normalized.value
        baseUrlOrigin = new URL(normalized.value).origin
      } else {
        invalidBaseUrlHash = sha256Hex(rawBaseUrl)
      }
    }
    const rawApiKey = provisioned.DEEPSEEK_API_KEY?.trim() || env.DEEPSEEK_API_KEY?.trim() || ''
    const patchIndex = command?.dshSource === 'bundled' ? command.prefixArgs.indexOf('--patch') : -1
    const patchPath = patchIndex >= 0 ? command?.prefixArgs[patchIndex + 1] : undefined
    accountContext = {
      capabilityRevision: patchPath ? dshCapabilityRevision(patchPath) : null,
      baseUrl: baseUrlValue,
      baseUrlOrigin,
      invalidBaseUrlHash,
      apiKeyPresent: Boolean(rawApiKey),
      apiKeyHash: rawApiKey ? sha256Hex(rawApiKey) : null,
      dshHome: env.DSH_HOME ?? null,
      dshAgentsHome: env.DSH_AGENTS_HOME ?? null,
      adeDataDir: env.ADE_DATA_DIR ?? null,
      dataDir: options.dataDir ?? null,
      dshSourcePref: env.TK_MONEY_DSH_SOURCE ?? null,
      dshBundledDir: env.ADE_DSH_RUNTIME_DIR ?? null
    }
  } else if (runtimeId === 'cli_dsh_external') {
    const credentials = externalDshCredentials(env)
    const home = env.DSH_HOME || join(homedir(), '.dsh')
    accountContext = { home, agentsHome: env.DSH_AGENTS_HOME ?? null,
      credentialHash: sha256Hex(canonicalJson(credentials)),
      homePatchHash: dshCapabilityRevision(join(home, 'cordis.patch.yml')),
      profilePatchHash: dshCapabilityRevision(join(home, 'profiles', 'acp', 'cordis.patch.yml')) }
  } else {
    accountContext = {
      env: sanitizedEnvSubset(env, CONTEXT_ENV_KEYS[runtimeId] ?? []),
      dataDir: options.dataDir ?? null
    }
    if (runtimeId === 'cli_codex') {
      const codexHome = env.CODEX_HOME?.trim() || join(homedir(), '.codex')
      accountContext.codexAuthStat = statIdentity(join(codexHome, 'auth.json'))
    }
  }

  const payload = {
    version: MODEL_LIST_CACHE_VERSION,
    runtimeId,
    command: command
      ? {
          executable: command.executable,
          prefixArgs: command.prefixArgs,
          resolvedPath: command.resolvedPath,
          dshSource: command.dshSource ?? null,
          dshVersion: command.dshVersion ?? null,
          envPolicy: command.envPolicy ?? null,
          fileStats,
          env: sanitizedCommandEnv(command.env)
        }
      : null,
    accountContext,
    ...(isAieAcpRuntime(runtimeId)
      ? {
          agentInteractionCoreVersion: AGENT_INTERACTION_PROTOCOL_SOURCE.coreVersion,
          agentInteractionAdapterVersion: AGENT_INTERACTION_PROTOCOL_SOURCE.adapterVersion
        }
      : {})
  }
  const configFingerprint = sha256Hex(canonicalJson(payload))
  return { configFingerprint, cacheKey: `${runtimeId}:${configFingerprint}` }
}

/**
 * 将探测异常归类为 SPEC 05.4 要求的可诊断错误类型（纯函数，不读取凭据明文写日志）。
 */
export function classifyRuntimeModelListError(error: unknown): RuntimeModelListErrorKind {
  const err = error as (Error & { code?: string }) | null
  const message = (err?.message ?? String(error ?? '')).trim()
  const name = err?.name ?? ''
  if (
    err?.code === 'ENOENT' ||
    /\bENOENT\b|\bis not installed\b|\bnot installed\b|\bcould not be resolved\b|\bcommand not found\b|未安装|未找到[^\n]{0,30}可执行文件/i.test(
      message
    )
  ) {
    return 'not_installed'
  }
  if (name === 'TimeoutError' || /timeout|timed out|超时/i.test(message)) return 'timeout'
  if (/capability_unsupported/i.test(message)) return 'unsupported'
  if (
    /no api key|api key for provider route|auth[_ ]required|unauthorized|unauthenticated|not logged in|not authenticated|login (?:required|first)|缺少[^\n]{0,12}(?:API\s*Key|密钥|凭据)|需要已登录|鉴权失败|认证失败|未登录|\b401\b|请先登录/i.test(
      message
    )
  ) {
    return 'auth_required'
  }
  if (
    /没有宣告[^\n]{0,12}模型|未返回任何可用模型|未返回可用模型|未返回可用的[^\n]{0,30}models|模型列表(?:为空|是空的)|均为空|no models (?:available|found|returned)|empty model list|model list is empty|模型为空列表/i.test(
      message
    )
  ) {
    return 'empty'
  }
  if (
    /invalid config|config(?:uration)? (?:parse|format|file)?\s*(?:error|invalid|malformed)|failed to parse[^\n]{0,20}config|配置格式|配置文件[^\n]{0,12}(?:错误|损坏|格式)|Base URL (?:必须|只支持|不能)/i.test(
      message
    )
  ) {
    return 'invalid_config'
  }
  return 'engine_error'
}

const PROBEABLE_RUNTIMES: ReadonlySet<RuntimeProviderId> = new Set([
  'cli_dsh',
  'cli_dsh_external',
  'cli_codex',
  'cli_zcode',
  'cli_claude',
  'cli_kimi',
  'cli_mcode',
  'cli_agy'
])

const PROBE_ERROR_LABELS: Record<string, string> = {
  cli_dsh: 'DSH · 内置',
  cli_dsh_external: 'DSH · 外置',
  cli_codex: 'Codex',
  cli_zcode: 'ZCode',
  cli_claude: 'Claude',
  cli_kimi: 'Kimi',
  cli_mcode: 'MiniMax Code',
  cli_agy: 'Antigravity'
}

function toAieRuntimeModelOptions(
  runtimeId: AcpProbeRuntimeId,
  result: AgentInteractionRuntimeModelsResult
): RuntimeModelOption[] {
  const catalog = new Map(getAgentModelChoices(runtimeId).map((choice) => [choice.id, choice]))
  const sessionEffortOptions = runtimeId === 'cli_kimi' ? [] : result.effortOptions
  return result.models.map((model) => {
    const known = catalog.get(model.id)
    const label = runtimeId === 'cli_dsh' || runtimeId === 'cli_dsh_external'
      ? toRuntimeModelOption({
          id: model.id, name: model.label, wireValue: model.id,
          provider: model.provider ?? null, providerName: null
        }, catalog).label
      : known?.label ?? (model.label || model.id)
    return {
      id: model.id,
      label,
      ...(known?.description ? { description: known.description } : {}),
      ...(sessionEffortOptions.length > 0 ? { effortOptions: [...sessionEffortOptions] } : {}),
      ...(model.id === 'default' || known?.doNotPassAsFlag ? { doNotPassAsFlag: true } : {}),
      ...(model.isDefault ? { isDefault: true } : {})
    }
  })
}

async function probeAcpWithAieFallback(
  runtimeId: AcpProbeRuntimeId,
  options: RuntimeModelListOptions,
  legacyProbe: () => Promise<RuntimeModelOption[]>
): Promise<RuntimeModelOption[]> {
  if (!options.probeRunner && !options.commandOverride) {
    try {
      const result = await probeAieAcpModels(runtimeId, options)
      if (result && result.models.length > 0) {
        return toAieRuntimeModelOptions(runtimeId, result)
      }
    } catch {
      // AIE 不可用或尚未支持 runtime/models 时回退到既有探测路径
    }
  }
  return legacyProbe()
}

async function runRuntimeModelProbe(
  runtimeId: RuntimeProviderId,
  options: RuntimeModelListOptions
): Promise<RuntimeModelOption[]> {
  switch (runtimeId) {
    case 'cli_dsh':
    case 'cli_dsh_external':
      return probeAcpWithAieFallback(runtimeId, options, () => probeDshModelList(options, runtimeId))
    case 'cli_zcode':
    case 'cli_codex': {
      if (!options.probeRunner && !options.commandOverride &&
          !(runtimeId === 'cli_codex' && AGENT_INTERACTION_PROTOCOL_SOURCE.coreVersion === '0.7.6')) {
        const discovery = await probeAieAcpModels(runtimeId, options)
        if (discovery) return discovery.models
      }
      if (runtimeId === 'cli_codex') return probeCodexModelList(options)
      throw new Error('ZCode 模型发现需要 AIE 0.7.7 及以上')
    }
    case 'cli_claude': {
      const models = await probeClaudeModelList(options)
      return models.map((model) => ({
        id: model.id,
        label: model.label,
        ...(model.description ? { description: model.description } : {}),
        ...(model.effortOptions.length > 0 ? { effortOptions: model.effortOptions } : {}),
        ...(model.isDefault ? { isDefault: true } : {})
      }))
    }
    case 'cli_kimi':
    case 'cli_mcode':
      return probeAcpWithAieFallback(runtimeId, options, () => probeKimiOrMcodeModelList(runtimeId, options))
    case 'cli_agy':
      return probeAcpWithAieFallback('cli_agy', options, () => probeAgyModelList(options))
    default:
      return listCatalogModels(runtimeId).models
  }
}

/**
 * 某个运行时当前可选的模型（覆盖全部 10 个 runtime）：
 * - cli_codex：优先 AIE，旧版本兼容 codex app-server `model/list` 分页探测，逐模型带 effort；
 * - cli_claude：control_request `list_models` 探测（本机未装，实现+夹具口径）；
 * - cli_kimi / cli_mcode：通用 ACP `session/new` 宣告探测；
 * - cli_agy：ACP 宣告与 `agy models` CLI 并行，任一先成功即可；
 * - cli_dsh：现有 DshAcpSession ACP 探测；
 * - cli_gemini / cli_mmx / local_builtin：不探测，直接返回静态目录（catalog, error: null）。
 * 探测失败不静默兜底：返回 source='catalog' 并在 error 里说明原因（缓存 30 秒，成功缓存 10 分钟）。
 * 缓存与 lastGood 均按 configFingerprint 隔离（AC18），同指纹失败才附 lastGood，缓存命中不代表在线验证。
 */
export async function listRuntimeModels(
  runtimeId: RuntimeProviderId,
  options: RuntimeModelListOptions = {}
): Promise<RuntimeModelListView> {
  if (!PROBEABLE_RUNTIMES.has(runtimeId)) return listCatalogModels(runtimeId)

  const now = options.now ?? Date.now
  const context = await computeModelListCacheContext(runtimeId, options)
  const { cacheKey, configFingerprint } = context

  const materialize = (view: RuntimeModelListView): RuntimeModelListView => {
    const cloned = cloneView(view)
    return {
      ...cloned,
      configFingerprint,
      ...(cloned.source === 'catalog'
        ? { lastGood: cloneLastGood(lastGoodByCacheKey.get(cacheKey)) }
        : {})
    }
  }

  if (!options.force) {
    const cached = modelListCache.get(cacheKey)
    if (cached && cached.expiresAt > now()) {
      return materialize(cached.view)
    }
    const inflight = inflightProbes.get(cacheKey)
    if (inflight) {
      return materialize(await inflight)
    }
  }

  const seq = ++globalProbeSeq
  const epochAtStart = cacheEpoch
  latestSeqByCacheKey.set(cacheKey, seq)
  const canCommit = (): boolean =>
    epochAtStart === cacheEpoch && latestSeqByCacheKey.get(cacheKey) === seq

  const probe = (async (): Promise<RuntimeModelListView> => {
    try {
      const models = options.probeRunner
        ? await options.probeRunner(runtimeId, options)
        : await runRuntimeModelProbe(runtimeId, options)
      if (models.length === 0) {
        throw new Error(`${PROBE_ERROR_LABELS[runtimeId] ?? runtimeId} 模型列表为空，未返回任何可用模型`)
      }
      const verifiedAt = new Date(now()).toISOString()
      const view: RuntimeModelListView = {
        runtimeId,
        source: 'probed',
        models,
        error: null,
        verifiedAt,
        errorKind: null,
        configFingerprint
      }
      if (canCommit()) {
        modelListCache.set(cacheKey, {
          view: cloneView(view),
          expiresAt: now() + PROBE_SUCCESS_TTL_MS
        })
        lastGoodByCacheKey.set(cacheKey, { models: cloneModels(models), verifiedAt })
      }
      return view
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      const label = PROBE_ERROR_LABELS[runtimeId] ?? runtimeId
      const message =
        runtimeId === 'cli_dsh' || runtimeId === 'cli_dsh_external'
          ? `DSH 模型列表探测失败：${explainDshAcpError(detail)}`
          : `${label} 模型列表探测失败：${detail}`
      const view: RuntimeModelListView = {
        ...listCatalogModels(runtimeId),
        error: message,
        errorKind: classifyRuntimeModelListError(error),
        configFingerprint,
        lastGood: cloneLastGood(lastGoodByCacheKey.get(cacheKey))
      }
      if (canCommit()) {
        modelListCache.set(cacheKey, {
          view: cloneView(view),
          expiresAt: now() + PROBE_FAILURE_TTL_MS
        })
      }
      return view
    }
  })()

  inflightProbes.set(cacheKey, probe)
  try {
    const view = await probe
    return materialize(view)
  } finally {
    if (inflightProbes.get(cacheKey) === probe) inflightProbes.delete(cacheKey)
  }
}
