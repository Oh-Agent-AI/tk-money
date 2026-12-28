import { probeAieAcpModels } from '../agent-interaction/acp-model-discovery'
import { isAieAcpRuntime } from '../agent-interaction/acp-launch'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getAgentModelChoices,
  getAgentEffortChoices,
  type AgentModelChoice
} from '../../shared/agent-model-catalog'
import type { RuntimeProviderId } from '../../shared/contracts'
import type { RuntimeModelListView, RuntimeModelOption } from '../../shared/runtime-models'
import type { ResolvedCommand } from './cli-detector'
import { DshAcpSession, explainDshAcpError, type DshModelOffer } from './dsh-acp-client'
import {
  probeAcpModelList as runAcpModelProbe,
  type AcpProbeRuntimeId
} from './model-probes/acp-model-probe'
import type { AcpModelDiscovery } from './model-probes/acp-model-offers'
import { probeAgyModelsCli } from './model-probes/agy-models-probe'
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
  options: RuntimeModelListOptions = {}
): Promise<RuntimeModelOption[]> {
  const timeoutMs = Math.min(
    Math.max(1, options.timeoutMs ?? DSH_MODEL_PROBE_DEFAULT_TIMEOUT_MS),
    DSH_MODEL_PROBE_MAX_TIMEOUT_MS
  )
  const workDir = options.workDir ?? tmpdir()
  const logDir = process.env.ADE_DATA_DIR?.trim() || tmpdir()
  const logPath = options.logPath ?? join(logDir, 'dsh-model-probe.log')
  const session = new DshAcpSession({
    runtimeId: 'cli_dsh',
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
    const catalog = new Map(getAgentModelChoices('cli_dsh').map((choice) => [choice.id, choice]))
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

const modelListCache = new Map<RuntimeProviderId, ModelListCacheEntry>()
const inflightProbes = new Map<RuntimeProviderId, Promise<RuntimeModelListView>>()

function cloneView(view: RuntimeModelListView): RuntimeModelListView {
  return {
    ...view,
    models: view.models.map((model) => ({
      ...model,
      ...(model.effortOptions ? { effortOptions: [...model.effortOptions] } : {})
    }))
  }
}

/** 清空探测缓存与进行中的探测记录（测试用） */
export function resetRuntimeModelListCacheForTest(): void {
  modelListCache.clear()
  inflightProbes.clear()
}

const PROBEABLE_RUNTIMES: ReadonlySet<RuntimeProviderId> = new Set([
  'cli_dsh',
  'cli_codex',
  'cli_claude',
  'cli_kimi',
  'cli_mcode',
  'cli_agy'
])

const PROBE_ERROR_LABELS: Record<string, string> = {
  cli_dsh: 'DSH',
  cli_codex: 'Codex',
  cli_claude: 'Claude',
  cli_kimi: 'Kimi',
  cli_mcode: 'MiniMax Code',
  cli_agy: 'Antigravity'
}

async function runRuntimeModelProbe(
  runtimeId: RuntimeProviderId,
  options: RuntimeModelListOptions
): Promise<RuntimeModelOption[]> {
  if (isAieAcpRuntime(runtimeId)) {
    const result = await probeAieAcpModels(runtimeId, options).catch(async (error: unknown) => {
      if (runtimeId !== 'cli_agy') throw error
      const models = await probeAgyModelsCli(options)
      return { runtimeId, models: models.map(model => ({ id: model.id, label: model.label, isDefault: undefined, provider: undefined })), effortOptions: [] }
    })
    if (result) {
      if (!result.models.length) {
        if (runtimeId === 'cli_agy') {
          return (await probeAgyModelsCli(options)).map(model => ({ id: model.id, label: model.label }))
        }
        throw new Error('AIE 未收到 ACP 模型声明')
      }
      const catalog = new Map(getAgentModelChoices(runtimeId).map(choice => [choice.id, choice]))
      return result.models.map(model => {
        const known = catalog.get(model.id)
        const label = runtimeId === 'cli_dsh'
          ? toRuntimeModelOption({
              id: model.id, name: model.label, wireValue: model.id,
              provider: model.provider ?? null, providerName: null
            }, catalog).label
          : known?.label ?? model.label
        return {
          id: model.id, label,
          ...(known?.description ? { description: known.description } : {}),
          ...(result.effortOptions.length ? { effortOptions: result.effortOptions } : {}),
          ...(model.isDefault ? { isDefault: true } : {}),
          ...(model.id === 'default' || known?.doNotPassAsFlag ? { doNotPassAsFlag: true } : {})
        }
      })
    }
  }
  switch (runtimeId) {
    case 'cli_dsh':
      return probeDshModelList(options)
    case 'cli_codex':
      return probeCodexModelList(options)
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
      return probeKimiOrMcodeModelList(runtimeId, options)
    case 'cli_agy':
      return probeAgyModelList(options)
    default:
      return listCatalogModels(runtimeId).models
  }
}

/**
 * 某个运行时当前可选的模型（覆盖全部 10 个 runtime）：
 * - cli_codex：独立 codex app-server `model/list` 分页探测，逐模型带 effort；
 * - cli_claude：control_request `list_models` 探测（本机未装，实现+夹具口径）；
 * - cli_kimi / cli_mcode：通用 ACP `session/new` 宣告探测；
 * - cli_agy：ACP 宣告与 `agy models` CLI 并行，任一先成功即可；
 * - cli_dsh：现有 DshAcpSession ACP 探测；
 * - cli_gemini / cli_zcode / cli_mmx / local_builtin：不探测，直接返回静态目录（catalog, error: null）。
 * 探测失败不静默兜底：返回 source='catalog' 并在 error 里说明原因（缓存 30 秒，成功缓存 10 分钟）。
 */
export async function listRuntimeModels(
  runtimeId: RuntimeProviderId,
  options: RuntimeModelListOptions = {}
): Promise<RuntimeModelListView> {
  if (!PROBEABLE_RUNTIMES.has(runtimeId)) return listCatalogModels(runtimeId)

  const now = options.now ?? Date.now
  const cached = modelListCache.get(runtimeId)
  if (!options.force && cached && cached.expiresAt > now()) {
    return cloneView(cached.view)
  }
  const inflight = inflightProbes.get(runtimeId)
  if (!options.force && inflight) {
    return cloneView(await inflight)
  }

  const probe = (async (): Promise<RuntimeModelListView> => {
    try {
      const models = await runRuntimeModelProbe(runtimeId, options)
      return {
        runtimeId,
        source: 'probed',
        models,
        error: null,
        verifiedAt: new Date(now()).toISOString()
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      const label = PROBE_ERROR_LABELS[runtimeId] ?? runtimeId
      const message =
        runtimeId === 'cli_dsh'
          ? `DSH 模型列表探测失败：${explainDshAcpError(detail)}`
          : `${label} 模型列表探测失败：${detail}`
      return {
        ...listCatalogModels(runtimeId),
        error: message
      }
    }
  })()

  inflightProbes.set(runtimeId, probe)
  try {
    const view = await probe
    const ttl = view.source === 'probed' ? PROBE_SUCCESS_TTL_MS : PROBE_FAILURE_TTL_MS
    modelListCache.set(runtimeId, { view: cloneView(view), expiresAt: now() + ttl })
    return cloneView(view)
  } finally {
    if (inflightProbes.get(runtimeId) === probe) inflightProbes.delete(runtimeId)
  }
}
