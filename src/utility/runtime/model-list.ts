import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getAgentModelChoices, type AgentModelChoice } from '../../shared/agent-model-catalog'
import type { RuntimeProviderId } from '../../shared/contracts'
import type { RuntimeModelListView, RuntimeModelOption } from '../../shared/runtime-models'
import type { ResolvedCommand } from './cli-detector'
import { DshAcpSession, explainDshAcpError, type DshModelOffer } from './dsh-acp-client'

/** 实测成功结果缓存 10 分钟：打开模型栏不必每次都拉起一次 DSH */
const PROBE_SUCCESS_TTL_MS = 10 * 60_000
/** 失败只短暂缓存，用户修好环境/安装后重开模型栏即可重新探测 */
const PROBE_FAILURE_TTL_MS = 30_000
/** 探测总时限：留出清理余量，整体不超过 30 秒 */
export const DSH_MODEL_PROBE_DEFAULT_TIMEOUT_MS = 25_000
export const DSH_MODEL_PROBE_MAX_TIMEOUT_MS = 30_000

/** 静态目录兜底：运行时没有给出可用列表（或探测失败）时，模型栏仍然有可点选项 */
export function listCatalogModels(runtimeId: RuntimeProviderId): RuntimeModelListView {
  return {
    runtimeId,
    source: 'catalog',
    models: getAgentModelChoices(runtimeId).map((choice) => ({
      id: choice.id,
      label: choice.label,
      ...(choice.description ? { description: choice.description } : {})
    })),
    error: null
  }
}

export interface RuntimeModelListOptions {
  /** 跳过缓存，强制重新探测 */
  force?: boolean
  /** 测试注入：跳过 CLI 解析，直接用给定命令启动假 ACP 进程 */
  commandOverride?: ResolvedCommand
  workDir?: string
  logPath?: string
  dataDir?: string
  timeoutMs?: number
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

interface ModelListCacheEntry {
  view: RuntimeModelListView
  expiresAt: number
}

const modelListCache = new Map<RuntimeProviderId, ModelListCacheEntry>()
const inflightProbes = new Map<RuntimeProviderId, Promise<RuntimeModelListView>>()

function cloneView(view: RuntimeModelListView): RuntimeModelListView {
  return {
    ...view,
    models: view.models.map((model) => ({ ...model }))
  }
}

/** 清空探测缓存与进行中的探测记录（测试用） */
export function resetRuntimeModelListCacheForTest(): void {
  modelListCache.clear()
  inflightProbes.clear()
}

/**
 * 某个运行时当前可选的模型。
 *
 * 非 DSH 运行时维持静态目录；DSH 走真实探测（session/new 宣告的列表）：静态目录里的模型可能
 * 已经不在运行时列表里，继续按目录下发只会得到一个必然失败的回合。探测失败不静默兜底：
 * 返回 source='catalog' 并在 error 里说明原因。
 */
export async function listRuntimeModels(
  runtimeId: RuntimeProviderId,
  options: RuntimeModelListOptions = {}
): Promise<RuntimeModelListView> {
  if (runtimeId !== 'cli_dsh') return listCatalogModels(runtimeId)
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
      const models = await probeDshModelList(options)
      return {
        runtimeId,
        source: 'probed',
        models,
        error: null
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return {
        ...listCatalogModels(runtimeId),
        error: `DSH 模型列表探测失败：${explainDshAcpError(detail)}`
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
