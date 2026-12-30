import { needsCodexLogin, CODEX_AUTH_REQUIRED } from './codex-auth'
/**
 * V1.5 运行时能力档案（规格 §2.1）：把宿主已经分别掌握的安装/登录、协议握手、
 * 能力护照、真实实测与最近运行成败汇成每个引擎一份只读档案，并按固定规则给出
 * 「能不能当管家、能不能当成员」的结论。
 *
 * 档案是信息，不是授权：结论不进任何授权判定、不改缺省引擎、不改规划校验。
 * 建档案绝对被动：只读探测缓存（绝不触发探测）、只读设置键与观测表、只读
 * agent_runs，不写任何库。拿不到的信息如实写 unknown / not_run。
 */
import type { RuntimeInfo } from '../../shared/contracts'
import type {
  AgentCapabilityKey,
  AgentCapabilityState
} from '../../shared/agent-capabilities'
import { isAgentCapabilityVerified } from '../../shared/agent-capabilities'
import { nativeSessionRuntimeCapability, workspaceRuntimeCapability } from '../../shared/execution'
import { getRuntimeCliDescriptor, type RuntimeCliId } from '../../shared/runtime-cli-descriptors'
import {
  RUNTIME_DESCRIPTORS,
  RUNTIME_PROVIDER_IDS,
  runtimeToolChannel,
  type RuntimeProviderId,
  type RuntimeToolChannel
} from '../../shared/runtime-descriptors'
import type { AdeStore } from '../db/store'
import {
  listRuntimeLiveTestObservations,
  listRuntimeProtocolObservations
} from '../db/runtime-setup'
import { hostRuntimeAdapterCapabilityOptions } from '../db/runtime-adapter-observations'
import { buildLocalBuiltinRuntimeInfo, getCachedRuntimeDetection } from './cli-detector'
import { computeEngineIdentityKey } from './runtime-engine-identity'
import {
  protocolRequired,
  resolveRuntimeProtocolState,
  runtimeEngineIdentityChanged
} from './runtime-protocol-state'
import { MEMBER_DELIVERY_CONTRACT_VERSION } from '../../shared/execution-contract'
import { runtimeQuota } from './runtime-quota'
import type { RuntimeQuotaSnapshot } from '../../shared/aie-host-observation'

export type RuntimeCapabilityVerdict = 'ready' | 'stale' | 'degraded' | 'unavailable'

export interface RuntimeCapabilityProfile {
  runtimeId: string
  displayName: string
  install: { status: 'installed' | 'missing' | 'unknown'; version: string | null; path: string | null }
  auth: { status: 'ready' | 'missing_auth' | 'unknown'; detail: string | null }
  protocol: {
    status: 'verified' | 'unverified' | 'failed' | 'not_applicable' | 'unknown'
    verifiedAt: string | null
    detail: string | null
  }
  liveTest: { status: 'passed' | 'failed' | 'not_run'; at: string | null; detail: string | null }
  /** 宿主验证记录里已验证的能力键；取不到验证记录时是空对象 */
  passport: Partial<Record<AgentCapabilityKey, AgentCapabilityState>>
  memberModes: { oneShot: boolean; nativeSession: boolean; workspace: boolean }
  toolChannel: RuntimeToolChannel
  recent: { lastSuccessAt: string | null; consecutiveFailures: number; lastError: string | null }
  /** Read-only quota snapshot. Missing evidence stays unknown; never inferred as available. */
  quota: RuntimeQuotaSnapshot
  verdict: {
    manager: RuntimeCapabilityVerdict
    member: RuntimeCapabilityVerdict
    /** 不是「可用」时，给人和模型看的原因，按命中顺序 */
    reasons: string[]
  }
}

/** 管家与成员结论都按这份规则表算：V1–V7，不可用优先于降级，原因按命中顺序列全。 */
export interface RuntimeCapabilityVerdictRuleInput {
  /** 在 RUNTIME_PROVIDER_IDS 里且不是 local_builtin / cli_mmx（这两个不是推理引擎） */
  listedReasoningRuntime: boolean
  /** 探测缓存里有这个引擎的一项 */
  cacheEntryPresent: boolean
  installStatus: 'installed' | 'missing' | 'unknown'
  /** 缓存里的 note（V2/V3 的原因要带上） */
  cacheNote: string | null
  authStatus: 'ready' | 'missing_auth' | 'unknown'
  driverNeedsProtocol: boolean
  protocolStatus: RuntimeCapabilityProfile['protocol']['status']
  liveTestStatus: RuntimeCapabilityProfile['liveTest']['status']
  consecutiveFailures: number
  /** 曾有有效协议握手记录，只是引擎身份变化而失效（不等于故障） */
  protocolRecordExpired: boolean
  /** 曾有通过的交付实测记录，只是引擎身份或交付契约版本变化而失效（不等于故障） */
  liveTestRecordExpired: boolean
}

/** 结论规则（规格 §2.1 的表 + 自主运营 §5.2 四档），写成纯函数单独测；宿主确定性计算，不交给模型推断。 */
export function evaluateRuntimeCapabilityVerdict(
  input: RuntimeCapabilityVerdictRuleInput
): Pick<RuntimeCapabilityProfile, 'verdict'>['verdict'] {
  const reasons: string[] = []
  let unavailable = false
  let degraded = false
  let stale = false
  const noteSuffix = input.cacheNote ? `（${input.cacheNote}）` : ''
  const pushExpiredOnce = (): void => {
    if (!reasons.includes('记录过期')) reasons.push('记录过期')
    stale = true
  }

  // V1 不在名单里，或是 local_builtin、cli_mmx：不是推理引擎
  if (!input.listedReasoningRuntime) {
    reasons.push('不是可用的推理引擎')
    unavailable = true
  }
  // V2 缓存里这一项 available 为假
  if (input.installStatus === 'missing') {
    reasons.push(`未检测到可执行程序${noteSuffix}`)
    unavailable = true
  }
  // V3 缓存里这一项 authStatus 是 missing_auth
  if (input.authStatus === 'missing_auth') {
    reasons.push(`缺少登录授权${noteSuffix}`)
    unavailable = true
  }
  // V4 缓存为空或没有这一项（降级不判不可用：管家可能正跑在这个引擎上）
  if (!input.cacheEntryPresent) {
    reasons.push('本进程尚未探测这个引擎')
    degraded = true
  }
  // V5 驱动需要握手，而协议状态不是 verified：曾有有效记录只是身份变化 → 记录过期（stale）
  if (input.driverNeedsProtocol && input.protocolStatus !== 'verified') {
    if (input.protocolRecordExpired) {
      pushExpiredOnce()
    } else {
      reasons.push('协议握手未验证或已失效')
      degraded = true
    }
  }
  // V6 交付实测（真实实测）：失败或未通过是降级；曾有通过记录只是身份 / 契约版本变化 → 记录过期。
  // 「未跑过实测」只在引擎本身可用（已探测、已安装、已登录）时才作为降级原因，避免给不可用引擎加噪声。
  const liveTestRequiredForVerdict =
    input.listedReasoningRuntime &&
    input.cacheEntryPresent &&
    input.installStatus !== 'missing' &&
    input.authStatus !== 'missing_auth'
  if (input.liveTestStatus === 'failed') {
    reasons.push('最近一次真实实测失败')
    degraded = true
  } else if (input.liveTestStatus === 'not_run') {
    if (input.liveTestRecordExpired) {
      pushExpiredOnce()
    } else if (liveTestRequiredForVerdict) {
      reasons.push('交付实测未通过或尚未完成')
      degraded = true
    }
  }
  // V7 最近连续 3 次运行失败
  if (input.consecutiveFailures >= 3) {
    reasons.push('最近连续 3 次运行失败')
    degraded = true
  }

  const verdict: RuntimeCapabilityVerdict = unavailable
    ? 'unavailable'
    : degraded
      ? 'degraded'
      : stale
        ? 'stale'
        : 'ready'
  return { manager: verdict, member: verdict, reasons }
}

/** 不是推理引擎的两个宿主内置 id（V1）：内置规则引擎与媒体 CLI。 */
const NON_REASONING_RUNTIME_IDS: readonly string[] = ['local_builtin', 'cli_mmx']

function isListedReasoningRuntime(runtimeId: string): boolean {
  return (
    (RUNTIME_PROVIDER_IDS as readonly string[]).includes(runtimeId) &&
    !NON_REASONING_RUNTIME_IDS.includes(runtimeId)
  )
}

function resolveDisplayName(runtimeId: string, cacheInfo: RuntimeInfo | undefined): string {
  if ((RUNTIME_PROVIDER_IDS as readonly string[]).includes(runtimeId)) {
    if (runtimeId === 'local_builtin') return buildLocalBuiltinRuntimeInfo().label
    return getRuntimeCliDescriptor(runtimeId as RuntimeCliId).label
  }
  return cacheInfo?.label ?? runtimeId
}

/** agent_runs 里这个引擎最近 20 条运行：最新一条 succeeded 的 finished_at、连续 failed 条数与最新失败原因。 */
function recentRunSummary(
  store: AdeStore,
  runtimeId: string
): RuntimeCapabilityProfile['recent'] {
  const rows = store.db
    .prepare(
      'SELECT status, finished_at, error_message FROM agent_runs WHERE runtime_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 20'
    )
    .all(runtimeId) as Array<{ status: string; finished_at: string | null; error_message: string | null }>

  let lastSuccessAt: string | null = null
  let lastError: string | null = null
  let consecutiveFailures = 0
  let countingFailures = true
  for (const row of rows) {
    if (lastSuccessAt === null && row.status === 'succeeded') {
      lastSuccessAt = row.finished_at ?? null
    }
    if (lastError === null && row.status === 'failed') {
      const message = row.error_message ?? ''
      lastError = message.length > 200 ? message.slice(0, 200) : message || null
    }
    if (countingFailures) {
      if (row.status === 'failed') consecutiveFailures += 1
      else countingFailures = false
    }
  }
  return { lastSuccessAt, consecutiveFailures, lastError }
}

function verifiedPassportClaims(
  snapshot: { claims: ReadonlyArray<{ key: AgentCapabilityKey; state: AgentCapabilityState }> } | null | undefined
): Partial<Record<AgentCapabilityKey, AgentCapabilityState>> {
  const passport: Partial<Record<AgentCapabilityKey, AgentCapabilityState>> = {}
  for (const claim of snapshot?.claims ?? []) {
    if (claim.state === 'verified') passport[claim.key] = claim.state
  }
  return passport
}

// One synchronous read only. Never reuse observations across decisions or authorization checks.
export function createRuntimeProfileReader(store: AdeStore): (runtimeId: string) => RuntimeCapabilityProfile {
  const profiles = new Map<string, RuntimeCapabilityProfile>()
  const observations = {
    protocol: listRuntimeProtocolObservations(store),
    live: listRuntimeLiveTestObservations(store)
  }
  return (id) => {
    const cached = profiles.get(id)
    if (cached) return cached
    const profile = readProfile(store, id, observations)
    profiles.set(id, profile)
    return profile
  }
}

export function buildRuntimeCapabilityProfile(store: AdeStore, runtimeId: string): RuntimeCapabilityProfile {
  return readProfile(store, runtimeId)
}

function readProfile(store: AdeStore, runtimeId: string, observations?: {
  protocol: ReturnType<typeof listRuntimeProtocolObservations>
  live: ReturnType<typeof listRuntimeLiveTestObservations>
}): RuntimeCapabilityProfile {
  // 数据来源只有三处，全部只读：探测缓存、设置键里的观测、能力验证记录。绝不触发探测。
  const cacheInfo = getCachedRuntimeDetection()?.runtimes.find((item) => item.id === runtimeId)

  const install = cacheInfo
    ? {
        status: cacheInfo.available ? ('installed' as const) : ('missing' as const),
        version: cacheInfo.version ?? null,
        path: cacheInfo.resolvedPath ?? null
      }
    : { status: 'unknown' as const, version: null, path: null }

  const auth = cacheInfo
    ? {
        status: cacheInfo.authStatus,
        detail: cacheInfo.note.length > 0 ? cacheInfo.note : null
      }
    : { status: 'unknown' as const, detail: null }

  const knownProviderId = (RUNTIME_PROVIDER_IDS as readonly string[]).includes(runtimeId)
    ? (runtimeId as RuntimeProviderId)
    : null
  const storedProtocol =
    knownProviderId && knownProviderId !== 'local_builtin'
      ? (observations?.protocol ?? listRuntimeProtocolObservations(store))[knownProviderId as RuntimeCliId]
      : undefined
  // 与当前引擎身份（探测缓存里的来源 / 路径 / 版本 / 内置内容哈希）比对；档案不重新解析文件系统
  const currentBinary = { resolvedPath: install.path, version: install.version }
  const currentIdentityKey = computeEngineIdentityKey({
    runtimeId,
    source: cacheInfo?.source ?? null,
    resolvedPath: install.path,
    version: install.version,
    contentHash: cacheInfo?.engineContentHash ?? null
  })
  const protocol = knownProviderId
    ? resolveRuntimeProtocolState({
        driverKind: RUNTIME_DESCRIPTORS[knownProviderId].driverKind,
        binary: { ...currentBinary, engineIdentityKey: currentIdentityKey },
        stored: storedProtocol
      })
    : { status: 'unknown' as const, verifiedAt: null, detail: null }

  const storedLiveTest =
    knownProviderId && knownProviderId !== 'local_builtin'
      ? (observations?.live ?? listRuntimeLiveTestObservations(store))[knownProviderId as RuntimeCliId]
      : undefined
  const liveTestRecordExpired =
    storedLiveTest !== undefined &&
    (runtimeEngineIdentityChanged(storedLiveTest, currentIdentityKey) ||
      storedLiveTest.contractVersion !== MEMBER_DELIVERY_CONTRACT_VERSION)
  const liveTest =
    storedLiveTest && !liveTestRecordExpired
      ? { status: storedLiveTest.status, at: storedLiveTest.at, detail: storedLiveTest.detail }
      : ({ status: 'not_run' as const, at: null, detail: null } as const)
  if (runtimeId === 'cli_codex' && needsCodexLogin(cacheInfo?.lastRealRun, liveTest)) {
    auth.status = 'missing_auth'
    auth.detail = CODEX_AUTH_REQUIRED
  }
  const protocolRecordExpired =
    storedProtocol !== undefined &&
    storedProtocol.status === 'verified' &&
    runtimeEngineIdentityChanged(storedProtocol, currentIdentityKey)
  const liveTestPassedRecordExpired =
    storedLiveTest !== undefined && storedLiveTest.status === 'passed' && liveTestRecordExpired

  const capabilityOptions = hostRuntimeAdapterCapabilityOptions(store, runtimeId)
  const nativeSessionCapability = nativeSessionRuntimeCapability(runtimeId, capabilityOptions)
  const passport = verifiedPassportClaims(nativeSessionCapability.capabilityPassport)
  const workspaceCapability = workspaceRuntimeCapability(runtimeId, capabilityOptions)
  const memberModes = {
    oneShot: true,
    nativeSession: passport.native_session === 'verified',
    // 工作区护照来自工作区适配器验证记录（与会话护照不同指纹）
    workspace: isAgentCapabilityVerified(workspaceCapability.capabilityPassport ?? null, 'tools.workspace')
  }

  const recent = recentRunSummary(store, runtimeId)

  const verdict = evaluateRuntimeCapabilityVerdict({
    listedReasoningRuntime: isListedReasoningRuntime(runtimeId),
    cacheEntryPresent: cacheInfo !== undefined,
    installStatus: install.status,
    cacheNote: cacheInfo?.note.length ? cacheInfo.note : null,
    authStatus: auth.status,
    driverNeedsProtocol:
      knownProviderId !== null && protocolRequired(RUNTIME_DESCRIPTORS[knownProviderId].driverKind),
    protocolStatus: protocol.status,
    liveTestStatus: liveTest.status,
    consecutiveFailures: recent.consecutiveFailures,
    protocolRecordExpired,
    liveTestRecordExpired: liveTestPassedRecordExpired
  })

  return {
    runtimeId,
    displayName: resolveDisplayName(runtimeId, cacheInfo),
    install,
    auth,
    protocol,
    liveTest,
    passport,
    memberModes,
    toolChannel: runtimeToolChannel(runtimeId),
    recent,
    quota: runtimeQuota(store, runtimeId),
    verdict
  }
}

export function listRuntimeCapabilityProfiles(store: AdeStore): RuntimeCapabilityProfile[] {
  return RUNTIME_PROVIDER_IDS.map(createRuntimeProfileReader(store))
}

/** 绑定行（规格 §2.2）与工具 note 之外的固定结论后缀：结论不是「可用」时原因每条截到 80 字。 */
export function formatRuntimeCapabilityVerdictSuffix(
  verdict: Pick<RuntimeCapabilityProfile, 'verdict'>['verdict']
): string {
  const label: Record<RuntimeCapabilityVerdict, string> = {
    ready: '可用',
    stale: '记录过期',
    degraded: '降级',
    unavailable: '不可用'
  }
  const base = `；结论：管家${label[verdict.manager]}、成员${label[verdict.member]}`
  if (verdict.reasons.length === 0) return base
  const reasons = verdict.reasons.map((reason) => (reason.length > 80 ? reason.slice(0, 80) : reason))
  return `${base}（${reasons.join('；')}）`
}
