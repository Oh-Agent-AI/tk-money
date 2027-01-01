import { externalDshCredentials } from './dsh-engine-routing'
import { redactRuntimeLog } from '../runtime/engine-failure-observer'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import {
  buildCliSpawnEnv,
  resolveCliCommand,
  resolveCliDshRuntime,
  toSpawnableCommand,
  type ResolvedCommand
} from './cli-detector'
import {
  markBundledDshWarmed,
  mergeProvisionedDshCredentials,
  resolveDshStartTimeoutPolicy
} from './dsh-runtime'
import { resolveDshProvisionedCredentials } from './dsh-credentials'
import { createSessionProcessSupervisor, supervisorVerdictToAgentStopResult, type SessionProcessSupervisor } from './process-supervisor'
import type { AgentTurnUsage, RuntimeProviderId } from '../../shared/contracts'
import { defaultAgentModelId } from '../../shared/agent-model-catalog'
import { normalizeAgentTurnUsage } from '../../shared/usage-ledger'
import {
  createAgentDriverCapabilitySnapshot,
  type AgentCapabilitySnapshot,
  type AgentDriverCapabilityClaim
} from '../../shared/agent-capabilities'
import type {
  AgentDriverEvent,
  AgentDriverStage,
  DshPermissionDecision,
  DshPermissionOption,
  DshPermissionRequest
} from '../agent-session/driver-events'
import type { AgentPromptOptions, AgentPromptResult, HostMcpAttachState, SessionPersistenceMode } from '../agent-session/session-handle'
import {
  attachLocalProcessStopEvidence,
  createStopTimeoutError,
  createStopUnknownError,
  type AgentStopResult
} from '../agent-session/stop-result'
import { driverPermissionBindingFromAcpToolCall } from '../agent-session/permission-binding'
import {
  captureProcessTree,
  captureProcessTreeAsync,
  createAbortError,
  killProcessTree,
  waitForProcessTreeExit,
  type CaptureProcessTreeAsyncOptions,
  type ProcessTreeSnapshot
} from './run-controller'

/**
 * ACP（Agent Client Protocol）会话驱动，按 runtimeId 覆盖多个运行时：
 * DSH（`--profile acp`）、MiniMax Code（`mcode acp`）和 Antigravity（`agy acp`），
 * 启动方式见 ACP_LAUNCH_PROFILES。
 *
 * 为什么要常驻：DSH 没有「一次 prompt 出结构化结果」的 headless 入口，
 * 而聊天的语义是多轮。Orca 的做法是 `dsh --profile acp` + JSON-RPC over stdio，
 * 一个 session 反复 `session/prompt`，事件通过 `session/update` 流式返回。
 * 握手和事件形状是通用 ACP，MiniMax Code 实测一致（2026-12-13）；
 * Antigravity 的握手实测跑通过一个回合（2026-12-13），宿主工具挂载未测。
 *
 * 本文件同时提供：
 * - `DshAcpSession`：长连接、多轮、事件回调、权限回调；
 * - `runDshAcp`：一次性包装，保留给现有执行器（planner / task-executor）。
 *
 * 客户端能力按 Orca 的聊天主路径设置：fs=false、terminal=false，
 * 只桥接权限请求，不代理文件系统/终端。未知请求回 -32601。
 * 运行时差异收敛在三处：启动参数、模型取值（DSH 的 provider/model vs 原样下发）、强度选项 id。
 * DSH 专属的还有凭据供给、内置运行时冷启动与预热标记；mcode 专属只有 session/list 的原生标题；
 * Antigravity 一律走通用规则（不注入凭据、不试默认模型、不做原生标题）。
 */

const ACP_PROTOCOL_VERSION = 1
const DEFAULT_PROMPT_TIMEOUT_MS = 180_000
const DEFAULT_START_TIMEOUT_MS = 30_000
/** 远端未结算回合等待上限：超时后保持 unknown，不把会话当作空闲 */
const REMOTE_TURN_SETTLE_WAIT_MS = 10_000
/** 显式关闭原生会话的等待上限 */
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000
/**
 * start() 失败清理拍进程树快照的等待上限：POSIX 的 ps 很快（1s 足够）；Windows 的
 * PowerShell + CIM 枚举冷启动实测 2.6~3.4s（见 run-controller 的超时说明），1s 会让
 * 快照停在 complete=false，之后 waitForExitConfirmed 即使进程已回收也永远 fail-closed。
 */
const FAILED_START_TREE_SNAPSHOT_TIMEOUT_MS = process.platform === 'win32' ? 10_000 : 1_000

/** 本驱动泛化支持的 ACP 运行时；文件名里的 DSH 只是历史原因 */
export type DshAcpRuntimeId = 'cli_dsh' | 'cli_dsh_external' | 'cli_mcode' | 'cli_agy' | 'cli_kimi'

/** 宿主适配器契约版本（不是 Agent CLI 的 semver），供能力护照指纹/验证记录对齐。 */
export const DSH_ACP_SESSION_ADAPTER_VERSION = 'dsh-acp-session/v3'

/** 宿主 MCP 服务侧可观测的客户端握手证据（由宿主经回调注入，驱动不直连宿主模块） */
export interface AcpHostMcpHandshakeEvidence {
  initializeSeen: boolean
  toolsListSeen: boolean
  lastToolNames?: readonly string[] | null
  toolNamesCount?: number | null
}

/** 实测 agy 1.6.4 与内置 DSH 都在 session/new 返回前完成 initialize + tools/list；留 4s 有界宽限 */
export const DEFAULT_HOST_MCP_HANDSHAKE_TIMEOUT_MS = 4_000

const DSH_02_ACCEPTANCE_REF = 'docs/TK_MONEY_EMBEDDED_DSH_DSH_02_ACP_SUBAGENT_ACCEPTANCE.md'

/**
 * ACP 驱动（DSH / MiniMax Code / Antigravity 共用）的能力快照。
 *
 * 这里只是**驱动声明**：所有 `unverified` 都表示代码实现了路径但还没有
 * 针对当前指纹的宿主验证记录；`unsupported` 表示驱动/协议明确不做。
 * 唯一有真实验收依据的是 DSH 0.3.0-rc.3 的 DSH-02：它把
 * `cancel.descendants` 判为失败、把 ACP `usage_update` 限定为根上下文占用，
 * 所以这两项只能是 `unsupported`，不能因为共享代码而改成 verified。
 * MiniMax Code 与 Antigravity 没有对应的验收依据，各项不带 evidenceRef，
 * 全部按「代码实现了路径但没有宿主验证记录」保持 unverified/unsupported。
 * DSH-02 中成功的取消根回合/流式事件等同样需要宿主验证记录才能升为
 * `verified`，本分支不凭一次验收文档直接晋升。
 */
export function dshAcpSessionCapabilitySnapshot(
  runtimeId: DshAcpRuntimeId
): AgentCapabilitySnapshot {
  const dshEvidence = (claim: AgentDriverCapabilityClaim): AgentDriverCapabilityClaim =>
    runtimeId === 'cli_dsh' ? { ...claim, evidenceRef: DSH_02_ACCEPTANCE_REF } : claim
  return createAgentDriverCapabilitySnapshot({
    runtimeId,
    adapterVersion: DSH_ACP_SESSION_ADAPTER_VERSION,
    claims: [
      // ACP prompt 只收 text，驱动不消费原生 outputSchema（会话服务会把 JSON Schema 契约拼进 prompt）。
      { key: 'structured_output', state: 'unsupported' },
      { key: 'native_session', state: 'unverified' },
      { key: 'session.resume', state: 'unverified' },
      { key: 'events.stream', state: 'unverified' },
      // session/cancel 只停根 turn；DSH-02 证明后代不会随 cancel 停止。
      { key: 'cancel.turn', state: 'unverified', scope: 'root_turn' },
      dshEvidence({ key: 'cancel.descendants', state: 'unsupported' }),
      // ACP 的 usage_update 只是根上下文占用，不是完整的回合 token 用量。
      { key: 'usage.turn', state: 'unverified' },
      dshEvidence({ key: 'usage.tree', state: 'unsupported' }),
      { key: 'usage.cost', state: 'unsupported' },
      // mcpServers 透传在代码里存在，但真实 MCP 注入/权限尚未验收。
      { key: 'mcp.stdio', state: 'unverified' },
      { key: 'mcp.http', state: 'unverified' },
      // HC-09/HC-16：DSH 工作区隔离未验证；mcode 也没有 HC-16 记录。
      { key: 'tools.workspace', state: 'unverified' },
      { key: 'attachments.image', state: 'unsupported' }
    ]
  })
}

interface AcpLaunchProfile {
  /** 启动解析用哪个运行时 id（resolveCliCommand 的入参） */
  resolveId: RuntimeProviderId
  /** spawn 时附加在解析结果后面的 Agent 入口参数 */
  extraArgs: string[]
  /** 报错文案里的显示名 */
  label: string
  /** 解析不到命令时的报错文案，按运行时写 */
  missingMessage: string
  /** 从拉起进程到拿到 sessionId 的总时限（握手 + 开会话 + 下发配置） */
  startTimeoutMs: number
}

/**
 * ACP 启动描述表：每种运行时给出「解析哪个 CLI、附加什么参数」。
 * 两条路径都必须经过 toSpawnableCommand（G9），npm 安装的脚本型 CLI 才不会弹命令行窗口。
 */
export const ACP_LAUNCH_PROFILES: Record<DshAcpRuntimeId, AcpLaunchProfile> = {
  cli_dsh: {
    resolveId: 'cli_dsh',
    extraArgs: ['--profile', 'acp'],
    label: 'DSH',
    missingMessage: 'DeepSeek Harness CLI (dsh) is not installed or could not be resolved',
    startTimeoutMs: DEFAULT_START_TIMEOUT_MS
  },
  cli_dsh_external: {
    resolveId: 'cli_dsh_external', extraArgs: ['--profile','acp'], label: 'DSH · 外置',
    missingMessage: '未检测到本机安装的外置 DSH', startTimeoutMs: DEFAULT_START_TIMEOUT_MS
  },
  cli_mcode: {
    resolveId: 'cli_mcode',
    extraArgs: ['acp'],
    label: 'MiniMax Code',
    missingMessage: 'MiniMax Code CLI (mcode) is not installed or could not be resolved',
    // 冷启动慢：2026-12-13 实测握手 10.3 秒 + 开会话 18.1 秒（机器满载），默认的 30 秒贴着边
    startTimeoutMs: 90_000
  },
  cli_agy: {
    resolveId: 'cli_agy',
    extraArgs: ['acp'],
    label: 'Antigravity',
    // 与 cli-detector.ts 里 agy 的 missingNote 同一出处：PATH 或 %LOCALAPPDATA%\agy\bin
    missingMessage:
      'Antigravity CLI (agy) is not installed or could not be resolved; looked on PATH and %LOCALAPPDATA%\\agy\\bin',
    // 90 秒按冷启动体量给的、未实测：agy.exe 接近 300 MB，与 mcode 同一档；
    // 2026-12-13 真机握手 1.3–2.5 秒只是单次记录，未在冷启动/满载下复测
    startTimeoutMs: 90_000
  },
  cli_kimi: {
    resolveId: 'cli_kimi',
    extraArgs: ['acp'],
    label: 'Kimi Code',
    missingMessage: 'Kimi Code CLI (kimi) is not installed or could not be resolved',
    startTimeoutMs: 90_000
  }
}

/**
 * 通用（非 DSH）运行时的强度选项 id，按顺序取第一个被会话宣告的。
 * thought_level：Antigravity 1.5.30 实测（2026-12-19，不发提示词的握手）把它宣告为
 * id=thought_level、取值 low / medium / high / xhigh；不在名单里时强度会静默不下发。
 */
const GENERIC_EFFORT_OPTION_IDS = [
  'reasoning_effort',
  'reasoningEffort',
  'effort',
  'thinkingEffort',
  'thought_level'
] as const

interface JsonRpcMessage {
  jsonrpc?: string
  id?: number | string | null
  method?: string
  params?: unknown
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

interface AcpOptionNode {
  value?: unknown
  name?: unknown
  group?: unknown
  options?: unknown
}

interface AcpConfigOption {
  id?: unknown
  category?: unknown
  currentValue?: unknown
  options?: unknown
}

interface FlatAcpOption {
  value: string
  label: string
  group: string | null
}

// 事件与权限请求的类型已移到 agent-session/driver-events.ts，供 app-server 驱动共用；
// 这里的旧名字保留为别名，现有调用方不用改。
export type {
  DshPermissionDecision,
  DshPermissionOption,
  DshPermissionRequest
} from '../agent-session/driver-events'

export type DshSessionEvent = AgentDriverEvent

/** ACP `mcpServers[].env` / `headers` 的条目：协议用有序的 `{ name, value }[]`，不是对象映射 */
export interface AcpMcpEntry {
  name: string
  value: string
}

/**
 * ACP 的 stdio MCP 服务器声明（本地最小结构，对齐 `@agentclientprotocol/sdk` 的 `McpServerStdio`，
 * 不引入新依赖）。`command` 必须是绝对路径；字段原样透传，不在此层校验或补默认值。
 *
 * 锁定的 `@deepseek-ai/dsh-acp@0.3.0-rc.3` 随附 ACP SDK 1.4.0：其 zod schema 把 `args` / `env`
 * 设为必填，缺失的条目会被 `vecSkipError` 静默丢弃（不会报错）。因此这里也声明为必填；
 * 即使没有内容也要显式传 `args: []` / `env: []`（显式传 [] 最安全），不要省略字段。
 */
export interface AcpMcpStdioServer {
  name: string
  command: string
  args: string[]
  env: AcpMcpEntry[]
}

/**
 * ACP 的 Streamable HTTP MCP 服务器声明（本地最小结构，对齐 `McpServerHttp`）。
 * 只支持 `type: 'http'`（不支持 SSE / ACP transport）；`headers` 原样透传。
 * 同 stdio：锁定 SDK 1.4.0 的 zod schema 要求 `headers` 必填，缺失会被 `vecSkipError`
 * 静默丢弃，因此这里也声明为必填；没有 header 时显式传 `headers: []` 最安全。
 */
export interface AcpMcpHttpServer {
  type: 'http'
  name: string
  url: string
  headers: AcpMcpEntry[]
}

/** 调用方构造的 ACP MCP 服务器声明；session/new 与 session/resume 传同一份 */
export type AcpMcpServer = AcpMcpStdioServer | AcpMcpHttpServer

export interface DshAcpSessionOptions {
  /** 哪个 ACP 运行时（决定启动参数与模型/强度下发方式）；默认 cli_dsh */
  runtimeId?: DshAcpRuntimeId
  workDir: string
  modelOverride?: string | null
  /**
   * 没有指定 modelOverride 时先试的模型，只在会话列出它时才下发。不传 = cli_dsh 用宿主目录的默认模型
   * （DSH 自己的默认路由要另配 API Key），其它运行时没有兜底；传 null 表示明确不要兜底。
   */
  fallbackModel?: string | null
  effort?: string | null
  /** 已落库的原生 sessionId；persistent 模式先 session/resume，失败再新开；ephemeral 忽略 */
  resumeSessionId?: string | null
  /**
   * 通用宿主持久化策略（由 AgentSessionService.resolveSessionPersistence 统一裁决）；默认 ephemeral。
   * ACP 协议没有 ephemeral 参数：临时模式总是新建，并在 close 时发出 session/close 请求；
   * 对端未确认时不声称原生删除完成。persistent 模式保留原生续接。
   */
  sessionPersistence?: SessionPersistenceMode
  logPath: string
  /**
   * 调用方构造的 ACP MCP 服务器声明；不传等价于 []。
   * 同一份列表原样发给 session/new 与 session/resume（resume 不会沿用上次声明）；本层不读取、
   * 不构造业务配置，也不修改该数组。声明里的 args/env/headers 为必填（锁定 SDK 缺字段会静默
   * 丢弃条目），空值请显式传 []。构造与授权、stdio 绝对路径等校验由调用方负责。
   */
  mcpServers?: readonly AcpMcpServer[]
  /**
   * 读取宿主 MCP 服务观测到的真实客户端握手证据（如 AdeMcpHost.readClientHandshake）。
   * 传入 mcpServers 时，只有观测到该会话凭据完成 initialize 且已服务 tools/list 才把
   * hostMcpStatus 置 'ready'；未提供回调或超时未观测到保持 'pending'，start 仍正常结算。
   */
  readHostMcpHandshake?: () => AcpHostMcpHandshakeEvidence | null
  /** 宿主 MCP 握手证据的有界等待上限（默认 4000ms；0 = 只立即检查一次） */
  hostMcpHandshakeTimeoutMs?: number
  /** 测试可注入的轮询间隔（默认 25ms） */
  hostMcpHandshakePollMs?: number
  onEvent?: (event: DshSessionEvent) => void
  /** 权限请求的决策；不传 = 一律 cancelled（保持现有执行器的行为） */
  onPermission?: (
    request: DshPermissionRequest
  ) => Promise<DshPermissionDecision> | DshPermissionDecision
  /** 测试注入：跳过 resolveCliCommand */
  commandOverride?: ResolvedCommand
  /** 覆盖 ADE_DATA_DIR（预热标记/数据目录）；默认读取进程环境，测试可显式传入临时目录 */
  dataDir?: string
}

export interface DshAcpSessionStart {
  sessionId: string
  modelUsed: string | null
}

/** 一回合的选项；outputSchema 对 ACP 不支持，原样忽略 */
export type DshAcpPromptOptions = AgentPromptOptions

export type DshAcpPromptResult = AgentPromptResult

export interface DshAcpRunOptions {
  prompt: string
  workDir: string
  runtimeId?: DshAcpRuntimeId
  modelOverride?: string | null
  effort?: string | null
  timeoutMs?: number
  logPath: string
  signal?: AbortSignal
  commandOverride?: ResolvedCommand
  /** 透传给内部 DshAcpSession.start() 的 ACP MCP 服务器声明；不传等价于 [] */
  mcpServers?: readonly AcpMcpServer[]
}

export interface DshAcpRunResult {
  text: string
  modelUsed: string | null
  durationMs: number
  rawOutput: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function flattenOptions(nodes: unknown, group: string | null = null): FlatAcpOption[] {
  if (!Array.isArray(nodes)) return []
  const out: FlatAcpOption[] = []
  for (const raw of nodes) {
    const node = asRecord(raw) as AcpOptionNode | null
    if (!node) continue
    const nextGroup =
      typeof node.group === 'string'
        ? node.group
        : typeof node.name === 'string' && Array.isArray(node.options)
          ? node.name
          : group
    if (Array.isArray(node.options)) {
      out.push(...flattenOptions(node.options, nextGroup))
      continue
    }
    if (typeof node.value === 'string') {
      out.push({
        value: node.value,
        label: typeof node.name === 'string' ? node.name : node.value,
        group: nextGroup
      })
    }
  }
  return out
}

function tupleSecond(value: string): string | null {
  try {
    const parsed: unknown = JSON.parse(value)
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[1] === 'string') {
      return parsed[1]
    }
  } catch {
    // not a tuple
  }
  return null
}

/**
 * 把 ACP 协议返回的原始 internal error 翻成用户可操作的中文提示，同时保留原始错误事实。
 * 典型场景：DSH 默认落在 API Key 路由，未配置 DEEPSEEK_API_KEY 时回合失败：
 * `Internal error: turn failed: llm-deepseek: no API key for provider route "deepseek-official"; ...`。
 * 只改写能识别的错误；其余错误原样返回。已带「原始错误」的文案不重复改写。
 */
export function explainDshAcpError(rawMessage: string): string {
  const message = rawMessage.trim()
  if (!message || message.includes('（原始错误：')) return rawMessage
  const routeMatch = /no API key for provider route\s+["\']?([A-Za-z0-9._-]+)["\']?/i.exec(message)
  if (routeMatch) {
    const route = routeMatch[1]
    const isAccountRoute = route === 'deepseek-account' || route.startsWith('deepseek-account.')
    const hint = isAccountRoute
      ? `模型路由 "${route}" 需要已登录的 DeepSeek 账号；请先在 DSH 登录账号，或在模型栏改选 API Key 路由的模型，并在「设置 → 密钥」配置 DeepSeek API Key（DEEPSEEK_API_KEY）。`
      : `模型路由 "${route}" 缺少 API Key；请到「设置 → 密钥」配置 DeepSeek API Key（DEEPSEEK_API_KEY），或在模型栏改选已登录账号路由的模型（deepseek-account/…）。`
    return `${hint}（原始错误：${message}）`
  }
  if (/no api key/i.test(message)) {
    return `DSH 模型路由缺少 API Key；请到「设置 → 密钥」配置 DeepSeek API Key（DEEPSEEK_API_KEY），或在模型栏改选已登录账号路由的模型（deepseek-account/…）。（原始错误：${message}）`
  }
  return rawMessage
}

/** session/new 宣告的一条可用模型；id 与静态目录一致用 provider/model，resolveDshModelValue 可直接解析 */
export interface DshModelOffer {
  /** 模型栏保存的 id：`provider/model` */
  id: string
  /** 协议选项的 name（模型名，如 deepseek-v4-flash） */
  name: string
  /** session/set_config_option 下发用的 wire 值（通常是 ["provider","model"]） */
  wireValue: string
  provider: string | null
  /** 选项分组节点的显示名（若协议提供） */
  providerName: string | null
}

function parseModelTupleParts(value: string): [string, string] | null {
  try {
    const parsed: unknown = JSON.parse(value)
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string' &&
      parsed[0].trim() &&
      parsed[1].trim()
    ) {
      return [parsed[0], parsed[1]]
    }
  } catch {
    // not a tuple
  }
  return null
}

/**
 * 从 session/new（或 resume）返回的 configOptions 里解析运行时实际列出的模型。
 * 遍历规则与 flattenOptions 一致；额外保留分组显示名与 tuple 分段，供模型栏生成 id 与标签。
 */
export function dshModelOffersFromConfig(configOptions: unknown): DshModelOffer[] {
  if (!Array.isArray(configOptions)) return []
  const modelOption = modelOptionOf(configOptions as AcpConfigOption[])
  if (!modelOption) return []
  const offers: DshModelOffer[] = []
  const seen = new Set<string>()
  const walk = (nodes: unknown, group: string | null, groupName: string | null): void => {
    if (!Array.isArray(nodes)) return
    for (const raw of nodes) {
      const node = asRecord(raw) as AcpOptionNode | null
      if (!node) continue
      const isGrouping = Array.isArray(node.options)
      const nextGroup =
        typeof node.group === 'string'
          ? node.group
          : typeof node.name === 'string' && isGrouping
            ? node.name
            : group
      const nextGroupName =
        typeof node.name === 'string' && (typeof node.group === 'string' || isGrouping)
          ? node.name
          : groupName
      if (isGrouping) {
        walk(node.options, nextGroup, nextGroupName)
        continue
      }
      if (typeof node.value !== 'string') continue
      const tuple = parseModelTupleParts(node.value)
      const provider = tuple?.[0] ?? nextGroup
      const model = tuple?.[1] ?? (typeof node.name === 'string' ? node.name : node.value)
      if (!model) continue
      const id = provider ? `${provider}/${model}` : model
      if (seen.has(id)) continue
      seen.add(id)
      offers.push({
        id,
        name: typeof node.name === 'string' ? node.name : model,
        wireValue: node.value,
        provider,
        providerName: groupName
      })
    }
  }
  walk(modelOption.options, null, null)
  return offers
}

/**
 * 把用户输入的模型解析成 DSH 的 wire 值：
 * - 已是 `["provider","model"]`：原样使用；
 * - `provider/model`：转成 tuple；
 * - 裸 model 名：在会话列出的模型里按 name / tuple[1] 唯一匹配。
 */
export function resolveDshModelValue(
  input: string,
  modelOption: AcpConfigOption | null
): { value: string; label: string } {
  const trimmed = input.trim()
  if (!trimmed) throw new Error('DSH 模型不能为空')
  if (trimmed.startsWith('[')) {
    return { value: trimmed, label: trimmed }
  }

  const listed = modelOption ? flattenOptions(modelOption.options) : []

  if (trimmed.includes('/')) {
    const slash = trimmed.indexOf('/')
    const provider = trimmed.slice(0, slash).trim()
    const model = trimmed.slice(slash + 1).trim()
    if (!provider || !model) throw new Error(`DSH 模型格式应为 provider/model：${trimmed}`)
    const tuple = JSON.stringify([provider, model])
    if (listed.length > 0 && !listed.some((option) => option.value === tuple)) {
      throw new Error(
        `DSH 没有列出模型 ${trimmed}。已列出 ${listed.length} 个，例如：${listed
          .slice(0, 3)
          .map((option) => `${option.group ?? '?'}/${option.label}`)
          .join('、')}`
      )
    }
    return { value: tuple, label: `${provider}/${model}` }
  }

  const matches = listed.filter(
    (option) => option.label === trimmed || tupleSecond(option.value) === trimmed
  )
  if (matches.length === 1) {
    return { value: matches[0].value, label: matches[0].label }
  }
  if (matches.length > 1) {
    throw new Error(
      `DSH 有多个同名模型 ${trimmed}，请写成 provider/model：${matches
        .map((option) => `${option.group ?? '?'}/${option.label}`)
        .join('、')}`
    )
  }
  if (listed.length > 0) {
    throw new Error(
      `DSH 没有列出模型 ${trimmed}。可用：${listed
        .slice(0, 5)
        .map((option) => option.label)
        .join('、')}`
    )
  }
  return { value: trimmed, label: trimmed }
}

/** 没指定模型时的兜底：调用方给了 fallbackModel 就用它（null = 明确不要兜底），没给就用宿主目录的默认模型 */
function resolveDshFallbackModel(fallbackModel: string | null | undefined): string {
  if (fallbackModel !== undefined) return fallbackModel?.trim() ?? ''
  return defaultAgentModelId('cli_dsh') ?? ''
}

/** 只认会话已列出的模型：会话没宣告模型选项、或没列出这个模型时返回 null，不抛错 */
function resolveListedDshModelValue(
  input: string,
  modelOption: AcpConfigOption | null
): { value: string; label: string } | null {
  if (!modelOption) return null
  try {
    const resolved = resolveDshModelValue(input, modelOption)
    return flattenOptions(modelOption.options).some((option) => option.value === resolved.value)
      ? resolved
      : null
  } catch {
    return null
  }
}

function modelOptionOf(configOptions: AcpConfigOption[]): AcpConfigOption | null {
  return configOptions.find((option) => option.category === 'model' || option.id === 'model') ?? null
}

function effortOptionOf(configOptions: AcpConfigOption[]): AcpConfigOption | null {
  return (
    configOptions.find(
      (option) => option.id === 'reasoning_effort' || option.category === 'thought_level'
    ) ?? null
  )
}

/** 通用运行时的模型选项：configOptions 里 id 为 'model' 的那个（mcode 的宣告方式） */
function genericModelOptionOf(configOptions: AcpConfigOption[]): AcpConfigOption | null {
  return configOptions.find((option) => option.id === 'model') ?? null
}

/** 通用运行时的强度选项：按 GENERIC_EFFORT_OPTION_IDS 的顺序取第一个被宣告的 */
function genericEffortOptionOf(configOptions: AcpConfigOption[]): AcpConfigOption | null {
  for (const id of GENERIC_EFFORT_OPTION_IDS) {
    const found = configOptions.find((option) => option.id === id)
    if (found) return found
  }
  return null
}

/**
 * session/prompt 结果里的 usage → AgentTurnUsage；mcode 用 cachedReadTokens 表示缓存命中。
 * REL-07：来源固定为 root_turn，并带覆盖范围/成本可知性（成本未知保持 null）。
 * DSH 0.3.0-rc.3 的 session/prompt 响应没有 usage，此处返回 null 而非 0。
 */
function turnUsageOf(raw: unknown): AgentTurnUsage | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const usage = normalizeAgentTurnUsage(rec, { source: 'root_turn' })
  const hasTokens =
    usage.inputTokens !== undefined ||
    usage.cachedInputTokens !== undefined ||
    usage.outputTokens !== undefined ||
    usage.reasoningOutputTokens !== undefined ||
    usage.totalTokens !== undefined
  return hasTokens || usage.contextOccupancy ? usage : null
}

function readPermissionRequest(
  params: unknown,
  requestId: number | string
): DshPermissionRequest | null {
  const rec = asRecord(params)
  if (!rec) return null
  const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : ''
  if (!sessionId) return null
  const toolCall = asRecord(rec.toolCall)
  const title =
    (toolCall && typeof toolCall.title === 'string' && toolCall.title.trim()) ||
    (toolCall && typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : '') ||
    '工具调用'
  const options: DshPermissionOption[] = []
  if (Array.isArray(rec.options)) {
    for (const raw of rec.options) {
      const option = asRecord(raw)
      if (!option || typeof option.optionId !== 'string') continue
      options.push({
        optionId: option.optionId,
        name: typeof option.name === 'string' ? option.name : option.optionId,
        ...(typeof option.kind === 'string' ? { kind: option.kind } : {})
      })
    }
  }
  const toolCallId =
    toolCall && typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : undefined
  const binding = driverPermissionBindingFromAcpToolCall(toolCall)
  return {
    requestId,
    sessionId,
    title,
    ...(toolCallId ? { toolCallId } : {}),
    ...(binding ? { binding } : {}),
    options
  }
}

export class DshAcpSession {
  private readonly log: (line: string) => void
  private readonly runtimeId: DshAcpRuntimeId
  private child: ChildProcessWithoutNullStreams | null = null
  private supervisor: SessionProcessSupervisor | null = null
  private supervisedStopRequested = false
  private stopTreeSnapshot: ProcessTreeSnapshot | null = null
  private rl: ReturnType<typeof createInterface> | null = null
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()
  private nextId = 1
  resumedNativeSession = false
  private started = false
  private closed = false
  private failure: Error | null = null
  private stderrTail = ''
  private sessionIdValue = ''
  private modelUsedValue: string | null = null
  private advertisedModelOffersValue: DshModelOffer[] = []
  private runningPrompt: Promise<DshAcpPromptResult> | null = null
  private cancelPrompt: (() => void) | null = null
  /** 本地 Promise.race 已结束后，远端 session/prompt 仍未结算：不能把会话当作空闲 */
  private remoteTurnUnsettled = false
  private remoteTurnWaiters: Array<() => void> = []
  private lastStopDiagnostic: AgentStopResult | null = null
  /** 是否已有一次被对端确认的原生 session/close（重试/兜底时不得把进程 kill 冒充成它） */
  private nativeCloseConfirmed = false
  /** 本次 prompt 派发的宿主 attemptId；事件回填用于服务端过滤迟到事件 */
  private activeAttemptId: string | null = null
  private lastAttemptId: string | null = null
  /** 本回合传入的 onEvent；回合结束恢复为 null */
  private turnListener: ((event: DshSessionEvent) => void) | null = null
  /** 阶段提示每回合各只发一次，回合开始时复位 */
  private emittedThinking = false
  private emittedWriting = false
  readonly capabilities = { streams: true, structuredOutput: false } as const
  /** SPEC V0.1 capability passport: driver declaration only (no verified claims). */
  readonly capabilityPassport: AgentCapabilitySnapshot
  /** prompt 的 signal 会发 session/cancel 并中止当前根回合（不停止后代） */
  readonly supportsTurnCancel = true
  /**
   * 宿主 MCP（ADE）挂载状态（session-handle.ts 的 HostMcpAttachState）：带宿主声明的
   * session/new|resume 被接受后先记 'pending'，核验到宿主观测的真实 MCP initialize +
   * tools/list 证据后才转 'ready'；超时未观测到保持 'pending'；没带声明或按 §8.4 退挂后是 null。
   */
  private hostMcpStatusValue: HostMcpAttachState | null = null

  constructor(private readonly opts: DshAcpSessionOptions) {
    this.runtimeId = opts.runtimeId ?? 'cli_dsh'
    this.capabilityPassport = dshAcpSessionCapabilitySnapshot(this.runtimeId)
    mkdirSync(dirname(opts.logPath), { recursive: true })
    this.log = (line: string): void => {
      try {
        appendFileSync(opts.logPath, redactRuntimeLog(line), 'utf-8')
      } catch {
        // 日志失败不影响主流程
      }
    }
  }

  get sessionId(): string {
    return this.sessionIdValue
  }

  get modelUsed(): string | null {
    return this.modelUsedValue
  }

  /** session/new 或 resume 宣告的可用模型；探测模型列表时读取 */
  get advertisedModelOffers(): DshModelOffer[] {
    return this.advertisedModelOffersValue
  }

  /** 宿主 MCP（ADE）挂载状态的只读快照；观测到真实 MCP 握手与工具列表证据才是 'ready' */
  get hostMcpStatus(): HostMcpAttachState | null {
    return this.hostMcpStatusValue
  }

  get isClosed(): boolean {
    return this.closed
  }

  private emit(event: DshSessionEvent): void {
    // ACP 协议没有 turnId：只能携带宿主下发的 attemptId。回合已结算后的迟到通知
    // 仍带最后一个 attemptId（旧尝试），由服务层按当前活动 attempt 丢弃/标 unknown。
    const attemptId = this.activeAttemptId ?? this.lastAttemptId
    const stamped: DshSessionEvent =
      attemptId && event.attemptId === undefined ? { ...event, attemptId } : event
    // 构造时的 onEvent 与本回合传入的 onEvent 并存；消费者抛错不能打断会话
    for (const listener of [this.opts.onEvent, this.turnListener]) {
      try {
        listener?.(stamped)
      } catch {
        // 事件消费者失败不能打断会话
      }
    }
  }

  /** 回合阶段提示：首个思考 → thinking，首个正文/工具 → writing；每回合各自重新判断 */
  private markStage(stage: AgentDriverStage): void {
    if (stage === 'thinking') {
      if (this.emittedThinking) return
      this.emittedThinking = true
    } else {
      if (this.emittedWriting) return
      this.emittedWriting = true
    }
    this.emit({ type: 'status', stage })
  }

  private fail(error: Error): void {
    if (this.failure) return
    this.failure = error
    this.closed = true
    for (const entry of this.pending.values()) {
      entry.reject(error)
    }
    this.pending.clear()
    this.emit({ type: 'closed', error: error.message })
  }

  private write(message: JsonRpcMessage): void {
    if (this.closed || !this.child) return
    if (message.method) {
      const params = asRecord(message.params)
      const detail =
        message.method === 'session/set_config_option'
          ? ` configId=${String(params?.configId ?? '')} value=${JSON.stringify(params?.value ?? '')}`
          : ''
      this.log(`[${new Date().toISOString()}] [sent] ${message.method}${detail}\n`)
    }
    try {
      this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`, 'utf-8')
    } catch (err) {
      this.fail(err instanceof Error ? err : new Error(String(err)))
    }
  }

  private request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(this.failure ?? new Error('DSH ACP session closed'))
    }
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.write({ id, method, params })
    })
  }

  private reply(id: number | string, result: unknown): void {
    this.write({ id, result })
  }

  private replyError(id: number | string, code: number, message: string): void {
    this.write({ id, error: { code, message } })
  }

  private async handlePermission(message: JsonRpcMessage): Promise<void> {
    const request = readPermissionRequest(message.params, message.id as number | string)
    if (!request) {
      this.reply(message.id as number | string, { outcome: { outcome: 'cancelled' } })
      return
    }
    this.emit({ type: 'permission', request })
    let decision: DshPermissionDecision = null
    if (this.opts.onPermission) {
      try {
        decision = await this.opts.onPermission(request)
      } catch {
        decision = null
      }
    }
    // 只接受 Agent 真的提供过的 optionId
    if (
      decision?.decision === 'allow' &&
      request.options.some((option) => option.optionId === decision.optionId)
    ) {
      this.log(
        `[${new Date().toISOString()}] [permission] allow ${decision.optionId} for ${request.title}\n`
      )
      this.reply(request.requestId, {
        outcome: { outcome: 'selected', optionId: decision.optionId }
      })
      return
    }
    // ACP 的 outcome='cancelled' 表示取消整个 prompt 回合，不是「拒绝本次权限」。拒绝权限应在 Agent
    // 提供的 options 里选中 reject 选项（agy 收到 cancelled 会挂住不结算回合）。仅在没有 reject 选项时兜底 cancelled。
    const rejectOption =
      request.options.find((option) => option.kind === 'reject_once') ??
      request.options.find((option) => option.kind === 'reject_always') ??
      request.options.find((option) => /reject|deny|拒绝/i.test(`${option.optionId} ${option.name}`))
    if (rejectOption) {
      this.log(`[${new Date().toISOString()}] [permission] reject ${rejectOption.optionId} for ${request.title}\n`)
      this.reply(request.requestId, {
        outcome: { outcome: 'selected', optionId: rejectOption.optionId }
      })
      return
    }
    this.log(`[${new Date().toISOString()}] [permission] cancelled (no reject option) for ${request.title}\n`)
    this.reply(request.requestId, { outcome: { outcome: 'cancelled' } })
  }

  private handleNotification(message: JsonRpcMessage): void {
    if (message.method !== 'session/update') return
    const params = asRecord(message.params)
    const update = asRecord(params?.update)
    if (!update) return
    const kind = update.sessionUpdate
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      const content = asRecord(update.content)
      if (content?.type === 'text' && typeof content.text === 'string') {
        this.markStage(kind === 'agent_thought_chunk' ? 'thinking' : 'writing')
        this.emit({
          type: kind === 'agent_thought_chunk' ? 'thought' : 'text',
          text: content.text
        })
      }
      return
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const id = typeof update.toolCallId === 'string' ? update.toolCallId : ''
      if (!id) return
      // tool_call_update 是同一调用的状态刷新，不推进阶段
      if (kind === 'tool_call') this.markStage('writing')
      this.emit({
        type: 'tool',
        id,
        ...(typeof update.title === 'string' ? { title: update.title } : {}),
        ...(typeof update.status === 'string' ? { status: update.status } : {}),
        ...(typeof update.kind === 'string' ? { kind: update.kind } : {}),
        ...(update.rawInput !== undefined ? { input: update.rawInput } : {}),
        ...(update.rawOutput !== undefined ? { output: update.rawOutput } : {})
      })
      return
    }
    if (kind === 'plan' && Array.isArray(update.entries)) {
      const text = update.entries
        .map((entry) => {
          const item = asRecord(entry)
          if (!item) return ''
          const mark =
            item.status === 'completed' ? '[x]' : item.status === 'in_progress' ? '[~]' : '[ ]'
          return `${mark} ${String(item.content ?? '')}`
        })
        .filter(Boolean)
        .join('\n')
      if (text) this.emit({ type: 'plan', text })
      return
    }
    if (kind === 'usage_update') {
      // REL-07：ACP usage_update 只有根会话上下文占用 {used,size}，不是 token 消耗；
      // 原样交给服务层归一化为 contextOccupancy（不映射到 token 字段）。
      this.emit({ type: 'usage', usage: update })
    }
  }

  private handleLine(line: string): void {
    if (!line.trim()) return
    this.log(`${line}\n`)
    let message: JsonRpcMessage
    try {
      message = JSON.parse(line) as JsonRpcMessage
    } catch {
      return
    }

    // Agent 发来的反向请求
    if (message.method && message.id !== undefined && message.id !== null) {
      if (message.method === 'session/request_permission') {
        void this.handlePermission(message)
        return
      }
      this.replyError(
        message.id,
        -32601,
        `Method not supported by tk-money client: ${message.method}`
      )
      return
    }

    if (message.id !== undefined && message.id !== null) {
      const entry = this.pending.get(Number(message.id))
      if (!entry) return
      this.pending.delete(Number(message.id))
      if (message.error) {
        const detail =
          typeof message.error.message === 'string' ? message.error.message : 'DSH ACP error'
        const data =
          message.error.data === undefined ? '' : ` (${JSON.stringify(message.error.data)})`
        entry.reject(new Error(explainDshAcpError(`${detail}${data}`)))
      } else {
        entry.resolve(message.result)
      }
      return
    }

    this.handleNotification(message)
  }

  async start(): Promise<DshAcpSessionStart> {
    if (this.started) {
      return { sessionId: this.sessionIdValue, modelUsed: this.modelUsedValue }
    }
    const profile = ACP_LAUNCH_PROFILES[this.runtimeId]
    // G9：启动解析统一经过防弹窗包装；测试注入的 commandOverride 直接使用。
    // cli_dsh 用带来源的解析：内置候选校验失败时把原因带回错误信息（不回退外部版本）。
    let unavailableReason: string | null = null
    let resolved: ResolvedCommand | null
    if (this.opts.commandOverride) {
      resolved = this.opts.commandOverride
    } else if (profile.resolveId === 'cli_dsh') {
      const resolution = resolveCliDshRuntime({ preference: 'bundled' })
      unavailableReason = resolution.error
      resolved = await toSpawnableCommand(resolution.command)
    } else {
      resolved = await toSpawnableCommand(resolveCliCommand(profile.resolveId))
    }
    if (!resolved) {
      throw new Error(unavailableReason ?? profile.missingMessage)
    }

    const startedAt = Date.now()
    const startupPolicy = resolveDshStartTimeoutPolicy({
      runtimeId: this.runtimeId,
      source: resolved.dshSource,
      defaultTimeoutMs: profile.startTimeoutMs,
      dataDir: this.opts.dataDir
    })
    // 凭据只来自主进程安全配置（按白名单）；内置与外置 DSH 共用同一供给规则，值不进日志。
    const provisionedCredentials =
      this.runtimeId === 'cli_dsh' ? await resolveDshProvisionedCredentials() : this.runtimeId === 'cli_dsh_external' ? externalDshCredentials() : {}
    const spawnEnv = mergeProvisionedDshCredentials(
      buildCliSpawnEnv(resolved),
      provisionedCredentials
    )
    const credentialKeys = Object.keys(provisionedCredentials).join(',') || 'none'

    const provenance = resolved.dshSource ? ` source=${resolved.dshSource}` : ''
    const pinnedVersion = resolved.dshVersion ? ` version=${resolved.dshVersion}` : ''
    this.log(
      `[${new Date().toISOString()}] [start] runtime=${this.runtimeId}${provenance}${pinnedVersion} transport=acp exec=${resolved.executable} model=${this.opts.modelOverride ?? 'default'} effort=${this.opts.effort ?? 'default'} coldStart=${startupPolicy.coldStart} timeoutMs=${startupPolicy.timeoutMs} credentialKeys=${credentialKeys} dataDir=${this.opts.dataDir ?? 'env'}\n`
    )

    let timer: NodeJS.Timeout | null = null
    try {
      this.child = spawn(resolved.executable, [...resolved.prefixArgs, ...profile.extraArgs], {
        cwd: this.opts.workDir,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        // 内置 DSH 只带白名单宿主环境 + 受控 DSH_HOME/DSH_AGENTS_HOME；外部 DSH 仍继承旧环境。
        // 用户在主进程安全配置里保存的 DSH 凭据（白名单）在两种来源上同等显式覆盖。
        env: spawnEnv
      })
      this.supervisor = createSessionProcessSupervisor(this.child, {
        label: this.runtimeId,
        gracefulMs: 1500,
        endStdin: () => this.close({ captureTree: false, stopProcess: false })
      })
      this.log(
        `[${new Date().toISOString()}] [start-phase] spawned pid=${this.child.pid ?? 'unknown'} elapsedMs=${Date.now() - startedAt}\n`
      )

      this.child.on('error', (err) => {
        this.log(`\n[${new Date().toISOString()}] [spawn-error] ${err.message}\n`)
        this.fail(err)
      })

      // 子进程退出中途若仍有旁路写入（如关闭时刚发出起名请求），吞掉管道 EPIPE 避免未捕获异常
      this.child.stdin?.on('error', () => {
        // close 事件会接管状态收尾
      })

      this.child.stderr?.on('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
        this.stderrTail = (this.stderrTail + text).slice(-4000)
        // Keep stderr in memory only.
      })

      this.rl = createInterface({ input: this.child.stdout })
      this.rl.on('line', (line) => this.handleLine(line))

      this.child.on('close', (code, signal) => {
        if (this.closed) return
        const detail = this.stderrTail.trim().split(/\r?\n/).slice(-3).join(' / ')
        this.fail(
          new Error(
            `${profile.label} ACP closed early (code=${code ?? 'null'} signal=${signal ?? 'null'})${detail ? `: ${detail}` : ''}`
          )
        )
      })

      const timeoutMs = startupPolicy.timeoutMs
      timer = setTimeout(() => {
        const elapsedMs = Date.now() - startedAt
        const lastStderr = this.stderrTail
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .slice(-1)[0]
          ?.slice(0, 300)
        this.fail(
          new Error(
            `${profile.label} ACP start timed out after ${timeoutMs}ms (elapsed=${elapsedMs}ms coldStart=${startupPolicy.coldStart} source=${resolved.dshSource ?? 'unknown'})${lastStderr ? `: ${lastStderr}` : ''}`
          )
        )
        this.killChild()
      }, timeoutMs)
      timer.unref()

      await this.request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false
        },
        clientInfo: { name: 'tk-money', version: '1' }
      })
      this.log(
        `[${new Date().toISOString()}] [start-phase] initialize ok elapsedMs=${Date.now() - startedAt}\n`
      )

      const persistence = this.opts.sessionPersistence ?? 'ephemeral'
      const storedResumeSessionId = this.opts.resumeSessionId?.trim() ?? ''
      const resumeSessionId = persistence === 'persistent' ? storedResumeSessionId : ''
      if (storedResumeSessionId && !resumeSessionId) {
        this.log(`[${new Date().toISOString()}] [session] ephemeral mode ignores stored native resume id\n`)
      }
      // 续接成功过：应答里没有 sessionId 时（实测 DSH 的 session/resume 只回 configOptions）沿用请求里的 id
      let resumed = false
      // 调用方给的声明在新建、续接、续接失败回退新建三条路径上是同一份；未传保持 []。
      // session/resume 只挂载本次请求的声明（DSH 是 params.mcpServers ?? []），不会沿用上次声明。
      const mcpServers = this.opts.mcpServers ?? []
      /**
       * 一次开会话/续接请求（spec 管家动作化 §8.4）：带宿主 mcpServers 而失败时，
       * 去掉声明重试一次——挂不上就退到信封模式（hostMcpStatus 为 null），不换通道；
       * 去掉声明后仍失败才照旧抛错。日志只写原因，不带令牌与地址。
       */
      const openSessionCall = async (
        method: 'session/new' | 'session/resume',
        params: Record<string, unknown>
      ): Promise<unknown> => {
        const short = method === 'session/new' ? 'new' : 'resume'
        const describe = (error: unknown): string =>
          error instanceof Error ? error.message : String(error)
        if (mcpServers.length === 0) {
          try {
            const result = await this.request(method, { ...params, mcpServers })
            this.hostMcpStatusValue = null
            return result
          } catch (error) {
            this.log(`[${new Date().toISOString()}] [${short}] failed: ${describe(error)}\n`)
            throw error
          }
        }
        this.hostMcpStatusValue = 'pending'
        try {
          const result = await this.request(method, { ...params, mcpServers })
          return result
        } catch (error) {
          this.log(
            `[${new Date().toISOString()}] [${short}] failed with host mcpServers (${describe(
              error
            )}); retrying without them (spec 8.4)\n`
          )
          try {
            const result = await this.request(method, { ...params, mcpServers: [] })
            this.hostMcpStatusValue = null
            return result
          } catch (retryError) {
            this.log(
              `[${new Date().toISOString()}] [${short}] failed without host mcpServers (${describe(
                retryError
              )}); giving up\n`
            )
            throw retryError
          }
        }
      }
      const openNewSession = (): Promise<unknown> =>
        openSessionCall('session/new', { cwd: this.opts.workDir })
      const session = asRecord(
        await (resumeSessionId
          ? openSessionCall('session/resume', {
              sessionId: resumeSessionId,
              cwd: this.opts.workDir
            })
              .then((result) => {
                resumed = true
                return result
              })
              .catch((error: unknown) => {
                // 会话已失效/cwd 变了：退回新会话，不阻塞聊天
                this.log(
                  `[${new Date().toISOString()}] [resume] failed: ${
                    error instanceof Error ? error.message : String(error)
                  }; opening a new session\n`
                )
                return openNewSession()
              })
          : openNewSession())
      )
      const sessionId =
        typeof session?.sessionId === 'string' && session.sessionId
          ? session.sessionId
          : resumed
            ? resumeSessionId
            : ''
      if (!sessionId) {
        throw new Error('DSH ACP session/new did not return a sessionId')
      }
      this.sessionIdValue = sessionId
      await this.awaitHostMcpHandshakeEvidence()
      this.log(
        `[${new Date().toISOString()}] [session] runtime=${this.runtimeId} id=${sessionId} resumed=${resumed} persistence=${this.opts.sessionPersistence ?? 'ephemeral'} hostMcp=${this.hostMcpStatusValue ?? 'none'}\n`
      )

      const configOptions = Array.isArray(session?.configOptions)
        ? (session.configOptions as AcpConfigOption[])
        : []
      this.advertisedModelOffersValue = dshModelOffersFromConfig(configOptions)

      const requestedModel = this.opts.modelOverride?.trim() || ''
      // DSH 不带模型会落到它自己的 API Key 路由（用账号登录的机器上回合直接失败）：没指定模型就先试兜底模型，
      // 会话没列出再沿用 CLI 默认值，不报错。
      const fallbackModel =
        !requestedModel && this.runtimeId === 'cli_dsh'
          ? resolveDshFallbackModel(this.opts.fallbackModel)
          : ''
      if (fallbackModel) {
        this.log(
          `[${new Date().toISOString()}] [model] no model requested; trying the fallback ${fallbackModel}\n`
        )
      }
      // modelUsed 只记真正下发给 Agent 的模型：会话没宣告模型选项、Agent 沿用自身默认值时，
      // 实际模型对宿主未知（保持 null），不能把请求值冒充成已生效的模型。
      if (requestedModel || fallbackModel) {
        if (this.runtimeId === 'cli_dsh' || this.runtimeId === 'cli_dsh_external') {
          // DSH 专属：把用户填的模型解析成 provider/model tuple
          const modelOption = modelOptionOf(configOptions)
          // 用户指定的模型没列出照旧报错；兜底模型只在会话列出它时才下发
          const resolvedModel = requestedModel
            ? resolveDshModelValue(requestedModel, modelOption)
            : resolveListedDshModelValue(fallbackModel, modelOption)
          if (!resolvedModel) {
            this.log(
              `[${new Date().toISOString()}] [model] session does not list the fallback model ${fallbackModel}; keeping CLI default; modelUsed stays unknown\n`
            )
          } else if (modelOption) {
            await this.request('session/set_config_option', {
              sessionId,
              configId: typeof modelOption.id === 'string' ? modelOption.id : 'model',
              value: resolvedModel.value
            })
            this.modelUsedValue = resolvedModel.label
          } else {
            const models = asRecord(session?.models)
            if (Array.isArray(models?.availableModels)) {
              await this.request('session/set_model', { sessionId, modelId: resolvedModel.value })
              this.modelUsedValue = resolvedModel.label
            } else {
              this.log(
                `[${new Date().toISOString()}] [model] session did not advertise models; keeping CLI default (requested ${requestedModel}); modelUsed stays unknown\n`
              )
            }
          }
        } else {
          // 通用规则：模型值原样下发，不走 DSH 的 provider/model 解析
          const modelOption = genericModelOptionOf(configOptions)
          if (modelOption) {
            await this.request('session/set_config_option', {
              sessionId,
              configId: typeof modelOption.id === 'string' ? modelOption.id : 'model',
              value: requestedModel
            })
            this.modelUsedValue = requestedModel
          } else {
            // Agent 常常在会话打开或跑过一次之后才宣告选项：没宣告就跳过，不失败
            this.log(
              `[${new Date().toISOString()}] [model] session did not advertise a model option; keeping CLI default (requested ${requestedModel}); modelUsed stays unknown\n`
            )
          }
        }
      }

      const requestedEffort = this.opts.effort?.trim()
      if (requestedEffort) {
        if (this.runtimeId === 'cli_dsh' || this.runtimeId === 'cli_dsh_external') {
          const effortOption = effortOptionOf(configOptions)
          const offered = effortOption ? flattenOptions(effortOption.options) : []
          if (effortOption && offered.some((option) => option.value === requestedEffort)) {
            await this.request('session/set_config_option', {
              sessionId,
              configId: typeof effortOption.id === 'string' ? effortOption.id : 'reasoning_effort',
              value: requestedEffort
            })
          } else {
            this.log(
              `[${new Date().toISOString()}] [effort] ${requestedEffort} not offered${offered.length > 0 ? ` (offered: ${offered.map((option) => option.value).join(', ')})` : ''}; using default\n`
            )
          }
        } else {
          // 通用规则：按顺序找第一个被宣告的强度选项；列出了取值就只在取值里下发
          const effortOption = genericEffortOptionOf(configOptions)
          if (!effortOption) {
            this.log(
              `[${new Date().toISOString()}] [effort] session did not advertise an effort option; keeping CLI default (requested ${requestedEffort})\n`
            )
          } else {
            const offered = flattenOptions(effortOption.options)
            if (
              offered.length === 0 ||
              offered.some((option) => option.value === requestedEffort)
            ) {
              await this.request('session/set_config_option', {
                sessionId,
                configId:
                  typeof effortOption.id === 'string' ? effortOption.id : 'reasoning_effort',
                value: requestedEffort
              })
            } else {
              this.log(
                `[${new Date().toISOString()}] [effort] ${requestedEffort} not offered (offered: ${offered.map((option) => option.value).join(', ')}); using default\n`
              )
            }
          }
        }
      }

      this.started = true
      this.log(
        `[${new Date().toISOString()}] [start-phase] session ready elapsedMs=${Date.now() - startedAt}\n`
      )
      if (this.runtimeId === 'cli_dsh' && resolved.dshSource === 'bundled') {
        try {
          const markerPath = markBundledDshWarmed({ dataDir: this.opts.dataDir })
          this.log(`[${new Date().toISOString()}] [warm] bundled runtime marked warm: ${markerPath}\n`)
        } catch (error) {
          this.log(
            `[${new Date().toISOString()}] [warm] failed to write warm marker: ${error instanceof Error ? error.message : String(error)}\n`
          )
        }
      }
      this.resumedNativeSession = resumed
      return { sessionId, modelUsed: this.modelUsedValue }
    } catch (error) {
      if (timer) clearTimeout(timer)
      await this.cleanupAfterFailedStart()
      throw error
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /**
   * start() 在 spawn 之后任意失败：常驻管理器尚未登记句柄，必须在这里有界回收自有进程树并关闭本地句柄。
   * 清理异常只写日志，绝不抛给调用方覆盖原始启动错误。
   */
  private async cleanupAfterFailedStart(): Promise<void> {
    const child = this.child
    if (!child) {
      this.close()
      for (const entry of this.pending.values()) {
        entry.reject(new Error('DSH ACP session closed after failed start'))
      }
      this.pending.clear()
      return
    }
    try {
      await this.prepareStopTreeSnapshot({ timeoutMs: FAILED_START_TREE_SNAPSHOT_TIMEOUT_MS })
    } catch (error) {
      this.log(
        `[${new Date().toISOString()}] [start-cleanup] snapshot failed: ${error instanceof Error ? error.message : String(error)}\n`
      )
    }
    try {
      this.close()
    } catch (error) {
      this.log(
        `[${new Date().toISOString()}] [start-cleanup] close failed: ${error instanceof Error ? error.message : String(error)}\n`
      )
    }
    try {
      // fail() 已提前置 closed=true 时 close() 会直接返回，这里补齐管道与进程树收尾
      this.closed = true
      try {
        child.stdin?.end()
      } catch {
        // ignore
      }
      try {
        this.rl?.close()
      } catch {
        // ignore
      }
      if (child.exitCode === null && child.signalCode === null) {
        for (const pid of this.stopTreeSnapshot?.pids ?? []) {
          if (pid > 0) {
            try {
              process.kill(pid, 'SIGTERM')
            } catch {
              // 进程可能已退出
            }
          }
        }
        if (child.pid) {
          try {
            killProcessTree(child.pid)
          } catch (error) {
            this.log(
              `[${new Date().toISOString()}] [start-cleanup] killProcessTree failed: ${error instanceof Error ? error.message : String(error)}\n`
            )
          }
        }
      }
      for (const entry of this.pending.values()) {
        entry.reject(new Error('DSH ACP session closed after failed start'))
      }
      this.pending.clear()
      this.releaseRemoteTurnWaiters()
      if (await this.waitForExitConfirmed(3_000)) return
      for (const pid of this.stopTreeSnapshot?.pids ?? [child.pid ?? 0]) {
        if (pid > 0) {
          try {
            process.kill(pid, 'SIGKILL')
          } catch {
            // 进程可能已退出
          }
        }
      }
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      const exited = await this.waitForExitConfirmed(2_000)
      if (!exited) {
        this.log(
          `[${new Date().toISOString()}] [start-cleanup] process tree exit still unconfirmed after SIGKILL\n`
        )
      }
    } catch (error) {
      this.log(
        `[${new Date().toISOString()}] [start-cleanup] cleanup failed: ${error instanceof Error ? error.message : String(error)}\n`
      )
    }
  }

  /** 一回合；options.onEvent 与构造时的 onEvent 并存，原生 outputSchema 参数忽略（契约已由会话服务拼进 text） */
  async prompt(text: string, options: DshAcpPromptOptions = {}): Promise<DshAcpPromptResult> {
    if (!this.started) {
      throw new Error('DSH ACP session has not started')
    }
    if (this.runningPrompt) {
      throw new Error('DSH ACP session is busy with another prompt')
    }
    if (this.remoteTurnUnsettled) {
      // 本地取消/超时只让等待方 reject；远端回合未结算前发送新 prompt 会撞上远端 busy，
      // 这里等待远端结算（有界），超时则如实保持 unknown，不把它当作空闲。
      const waitMs = Math.min(options.timeoutMs ?? REMOTE_TURN_SETTLE_WAIT_MS, REMOTE_TURN_SETTLE_WAIT_MS)
      const settled = await this.waitForRemoteTurnSettlement(waitMs)
      if (!settled) {
        throw createStopUnknownError(
          'DSH ACP 上一回合远端尚未结算（unknown），不能当作会话空闲'
        )
      }
      if (this.runningPrompt) {
        throw new Error('DSH ACP session is busy with another prompt')
      }
    }
    const run = this.runPrompt(text, options)
    this.runningPrompt = run
    try {
      return await run
    } finally {
      this.runningPrompt = null
      this.cancelPrompt = null
    }
  }

  private async runPrompt(
    text: string,
    options: DshAcpPromptOptions
  ): Promise<DshAcpPromptResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS
    const chunks: string[] = []
    // 阶段提示每个回合各自重新判断
    this.emittedThinking = false
    this.emittedWriting = false
    const attemptId = options.attemptId ?? null
    this.activeAttemptId = attemptId
    if (attemptId) this.lastAttemptId = attemptId
    // prompt 的返回文本：本回合监听器一边攒正文，一边转发给按回合传入的 onEvent
    this.turnListener = (event: DshSessionEvent): void => {
      if (event.type === 'text') chunks.push(event.text)
      options.onEvent?.(event)
    }

    const controller = new AbortController()
    this.cancelPrompt = () => controller.abort(createAbortError('DSH ACP prompt cancelled'))
    // 外部 signal 取消要连 session/cancel 一起发（2026-12-14 审查 P1）：只本地中止的话，
    // Agent 那边的回合还在跑，下一条真实消息会撞上驱动的 busy
    const onAbort = (): void => {
      void this.cancel()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      // 超时与取消分开：超时只发远端 session/cancel，不让 cancelPrompt 先把
      // controller 以 AbortError 中止（否则超时会被误报成 cancelled）。
      this.requestSessionCancel()
      this.lastStopDiagnostic = {
        outcome: 'timeout',
        scope: 'root_turn',
        confirmed: false,
        mechanism: 'turn_cancel',
        descendants: 'not_verified',
        detail: `session/cancel sent after timeout ${timeoutMs}ms; timeout is not reported as cancelled`
      }
      controller.abort(createStopTimeoutError(`DSH ACP prompt timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref()

    try {
      const promptRequest = this.request('session/prompt', {
        sessionId: this.sessionIdValue,
        prompt: [{ type: 'text', text }]
      })
      this.remoteTurnUnsettled = true
      promptRequest.then(
        () => this.markRemoteTurnSettled(),
        () => this.markRemoteTurnSettled()
      )
      // 请求已发出：先报「已提交」，首个思考/正文块再推进阶段
      this.emit({ type: 'status', stage: 'submitted' })
      const promptResult = asRecord(
        await Promise.race([
          promptRequest,
          new Promise<never>((_, reject) => {
            controller.signal.addEventListener(
              'abort',
              () => reject(controller.signal.reason),
              { once: true }
            )
          })
        ])
      )
      const stopReason =
        typeof promptResult?.stopReason === 'string' ? promptResult.stopReason : ''
      if (stopReason === 'cancelled') {
        this.lastStopDiagnostic = {
          outcome: 'cancelled',
          scope: 'root_turn',
          confirmed: true,
          mechanism: 'turn_cancel',
          descendants: 'not_verified',
          detail: 'root turn settled cancelled; descendants are not covered by session/cancel'
        }
        throw createAbortError('DSH ACP turn cancelled')
      }
      const result: DshAcpPromptResult = {
        stopReason,
        text: chunks.join(''),
        usage: turnUsageOf(promptResult?.usage)
      }
      this.log(
        `\n[${new Date().toISOString()}] [turn-end] stop=${stopReason || 'unknown'} chars=${result.text.length}\n`
      )
      this.emit({ type: 'turn-end', stopReason })
      return result
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      this.turnListener = null
      if (this.activeAttemptId === attemptId) this.activeAttemptId = null
    }
  }

  async cancel(): Promise<void> {
    if (!this.started || this.closed) return
    this.requestSessionCancel()
    if (!this.lastStopDiagnostic || this.lastStopDiagnostic.outcome === 'cancelled') {
      this.lastStopDiagnostic = {
        outcome: 'cancelled',
        scope: 'root_turn',
        confirmed: false,
        mechanism: 'turn_cancel',
        descendants: 'not_verified',
        detail: 'session/cancel sent; root turn not yet confirmed and descendants are not covered'
      }
    }
    this.cancelPrompt?.()
  }

  /** 只向远端发 session/cancel（不改本地等待状态）；超时路径与取消路径共用 */
  private requestSessionCancel(): void {
    if (!this.started || this.closed) return
    this.log(`[${new Date().toISOString()}] [cancel] session/cancel\n`)
    try {
      this.write({ method: 'session/cancel', params: { sessionId: this.sessionIdValue } })
    } catch {
      // ignore
    }
  }

  private releaseRemoteTurnWaiters(): void {
    this.remoteTurnUnsettled = false
    for (const resolve of this.remoteTurnWaiters.splice(0)) resolve()
  }

  /** 远端 session/prompt 真正结算：清未结算标记并唤醒等待方 */
  private markRemoteTurnSettled(): void {
    const hadPendingCancel =
      this.lastStopDiagnostic?.outcome === 'cancelled' && !this.lastStopDiagnostic.confirmed
    this.releaseRemoteTurnWaiters()
    if (hadPendingCancel && this.lastStopDiagnostic) {
      this.lastStopDiagnostic = {
        ...this.lastStopDiagnostic,
        confirmed: true,
        detail: 'root turn settled after session/cancel; descendants are not covered'
      }
    }
  }

  private waitForRemoteTurnSettlement(timeoutMs: number): Promise<boolean> {
    if (!this.remoteTurnUnsettled) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      let done = false
      const finish = (value: boolean): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(value)
      }
      const timer = setTimeout(() => finish(false), timeoutMs)
      timer.unref()
      this.remoteTurnWaiters.push(() => finish(true))
    })
  }

  getStopDiagnostic(): AgentStopResult | null {
    return this.lastStopDiagnostic
  }

  /**
   * 只读读取引擎自带的原生会话标题：仅 MiniMax Code 的 session/list 返回 title，
   * DSH 的接口不提供标题，直接返回 null 且不发请求。失败或超时一律返回 null。
   */
  async readNativeTitle(timeoutMs = 10_000): Promise<string | null> {
    if (this.runtimeId !== 'cli_mcode' || !this.started || this.closed || !this.sessionIdValue) {
      return null
    }
    let timer: NodeJS.Timeout | null = null
    try {
      const listRequest = this.request('session/list', {})
      listRequest.catch(() => undefined)
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('ACP session/list timed out')), timeoutMs)
        timer.unref()
      })
      const raw = await Promise.race([listRequest, timeoutPromise])
      const rec = asRecord(raw)
      const sessions = Array.isArray(rec?.sessions)
        ? rec.sessions
        : Array.isArray(raw)
          ? raw
          : []
      for (const item of sessions) {
        const entry = asRecord(item)
        if (!entry || entry.sessionId !== this.sessionIdValue) continue
        if (typeof entry.title === 'string') {
          const title = entry.title.trim()
          return title || null
        }
        return null
      }
      return null
    } catch {
      return null
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private killChild(captureTree = true): void {
    if (this.child?.pid) {
      if (captureTree && !this.stopTreeSnapshot) this.stopTreeSnapshot = captureProcessTree(this.child.pid)
      killProcessTree(this.child.pid)
    }
  }

  /**
   * 异步的停止/关闭路径在回收进程前调用：趁进程树还在，用非阻塞枚举拍下退出确认要用的快照。
   * 有了它，close()/killChild() 就不必再同步枚举（同步 PowerShell 会卡事件循环，繁忙时 5s 超时即 fail-closed）。
   */
  async prepareStopTreeSnapshot(options: CaptureProcessTreeAsyncOptions = {}): Promise<void> {
    const pid = this.child?.pid
    if (!pid || this.stopTreeSnapshot) return
    this.stopTreeSnapshot = await captureProcessTreeAsync(pid, options)
  }

  /** 等待子进程真正退出（Windows 上 close() 的 taskkill 是异步的） */
  async waitForExit(timeoutMs = 3_000): Promise<void> {
    await this.waitForExitConfirmed(timeoutMs)
  }

  /** 等待本句柄子进程退出并确认结果；超时返回 false，不把未退出当成已退出 */
  async waitForExitConfirmed(timeoutMs = 3_000): Promise<boolean> {
    // 根退出不能把 supervisor 的 unknown/timeout 变成已确认整树退出。
    if (this.supervisedStopRequested && this.supervisor) {
      const verdict = this.supervisor.verdict()
      return verdict.outcome === 'cancelled' && verdict.rootExited && verdict.treeCleared === true
    }
    const child = this.child
    if (!child) return true
    const startedAt = Date.now()
    if (child.exitCode === null && child.signalCode === null) {
      // exitCode 在 'exit' 事件之后同步写入；先查一次避免错过已完成退出
      const rootExited = await new Promise<boolean>((resolve) => {
        let done = false
        const finish = (value: boolean): void => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve(value)
        }
        const timer = setTimeout(() => {
          finish(child.exitCode !== null || child.signalCode !== null)
        }, timeoutMs)
        timer.unref()
        child.once('exit', () => finish(true))
      })
      if (!rootExited) return false
    }
    if (!this.stopTreeSnapshot) return true
    return await waitForProcessTreeExit(this.stopTreeSnapshot, Math.max(0, timeoutMs - (Date.now() - startedAt)))
  }

  /**
   * 显式关闭原生会话：发送 ACP session/close 并等待对端确认，随后才回收本地进程。
   * 只有协议确认与本地进程树实际退出同时满足才返回 confirmed/released；
   * 协议未确认或进程未退出时如实返回 timeout/failed/unknown 且 confirmed=false。
   */
  async closeSession(options: { timeoutMs?: number } = {}): Promise<AgentStopResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS
    if (this.closed || !this.started || !this.sessionIdValue) {
      const openedNativeSession = Boolean(this.started && this.sessionIdValue)
      if (!this.closed) this.close()
      const processExited = await this.waitForExitConfirmed(2_000)
      if (this.nativeCloseConfirmed) {
        const result: AgentStopResult = processExited
          ? {
              outcome: 'stopped',
              scope: 'session',
              confirmed: true,
              mechanism: 'session_close',
              descendants: 'released',
              processExited: true
            }
          : {
              outcome: 'timeout',
              scope: 'session',
              confirmed: false,
              mechanism: 'session_close',
              descendants: 'unknown',
              processExited: false,
              detail:
                'session/close previously confirmed by peer, but local OS process exit is still unconfirmed'
            }
        this.lastStopDiagnostic = result
        return result
      }
      if (processExited) {
        const result: AgentStopResult = openedNativeSession
          ? {
              outcome: 'stopped',
              scope: 'process',
              confirmed: true,
              mechanism: 'process_tree',
              descendants: 'isolated',
              processExited: true,
              detail: '原生关闭未确认，但本句柄自有进程已退出并隔离'
            }
          : {
              outcome: 'stopped',
              scope: 'session',
              confirmed: true,
              mechanism: 'local_close',
              descendants: 'not_verified',
              processExited: true,
              detail: 'no native ACP session was opened'
            }
        this.lastStopDiagnostic = result
        return result
      }
      const result: AgentStopResult = {
        outcome: 'timeout',
        scope: 'process',
        confirmed: false,
        mechanism: 'process_tree',
        descendants: 'unknown',
        processExited: false,
        detail: '已关闭的 ACP 会话仍未能确认宿主自有进程退出'
      }
      this.lastStopDiagnostic = result
      return result
    }
    let nativeConfirmed = false
    let failure: { outcome: 'timeout' | 'failed'; detail: string } | null = null
    try {
      await this.requestWithTimeout(
        this.request('session/close', { sessionId: this.sessionIdValue }),
        timeoutMs,
        'session/close'
      )
      nativeConfirmed = true
      this.nativeCloseConfirmed = true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const timedOut = error instanceof Error && error.name === 'TimeoutError'
      failure = {
        outcome: timedOut ? 'timeout' : 'failed',
        detail: timedOut
          ? `session/close timed out after ${timeoutMs}ms`
          : `session/close failed: ${message}`
      }
      this.log(`[${new Date().toISOString()}] [close] ${failure.detail}\n`)
    }
    // 无论对端是否确认，都回收本地传输与本句柄拥有的进程，避免泄漏（先在后台拍好进程树快照）
    await this.prepareStopTreeSnapshot()
    this.close()
    const processExited = await this.waitForExitConfirmed(2_000)
    if (nativeConfirmed) {
      this.nativeCloseConfirmed = true
      const result: AgentStopResult = processExited
        ? {
            outcome: 'stopped',
            scope: 'session',
            confirmed: true,
            mechanism: 'session_close',
            descendants: 'released',
            processExited: true
          }
        : {
            outcome: 'timeout',
            scope: 'session',
            confirmed: false,
            mechanism: 'session_close',
            descendants: 'unknown',
            processExited: false,
            detail:
              'session/close confirmed by peer, but local OS process tree exit is not confirmed'
          }
      this.lastStopDiagnostic = result
      return result
    }
    const result: AgentStopResult = {
      outcome: failure?.outcome ?? 'unknown',
      scope: 'session',
      confirmed: false,
      mechanism: 'session_close',
      descendants: 'unknown',
      processExited,
      detail: failure?.detail ?? 'session/close was not confirmed'
    }
    this.lastStopDiagnostic = result
    return result
  }

  /**
   * 只回收本句柄自己 spawn 的宿主自有进程树并等待退出确认；不触碰用户外部 DSH。
   * 仅作为显式 session/close 失败后的隔离兜底或 Stop Run 的可靠隔离路径。
   */
  async stopOwnedProcess(options: { timeoutMs?: number } = {}): Promise<AgentStopResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS
    const child = this.child
    if (!child) {
      this.close()
      return {
        outcome: 'stopped',
        scope: 'process',
        confirmed: true,
        mechanism: 'process_tree',
        descendants: 'not_verified',
        processExited: true,
        detail: 'no host-owned ACP process to stop'
      }
    }
    // supervisor 自己在回收前拍摄有界快照；不先走默认 20s 的 prepareStopTreeSnapshot，
    // 也不先 kill 根进程而丢掉后代。整个停止使用调用者的 timeoutMs。
    const prior = this.closed ? { priorSnapshot: this.stopTreeSnapshot } : {}
    this.supervisor ??= createSessionProcessSupervisor(child, {
      label: this.runtimeId,
      gracefulMs: 1500,
      endStdin: () => this.close({ captureTree: false, stopProcess: false })
    })
    this.supervisedStopRequested = true
    const result = supervisorVerdictToAgentStopResult(
      await this.supervisor.stop('stopOwnedProcess', { timeoutMs, ...prior })
    )
    if (!this.closed) this.close({ captureTree: false, stopProcess: false })
    this.lastStopDiagnostic = result
    return result
  }

  /**
   * 有界等待宿主 MCP 服务观测到本会话凭据的 initialize + tools/list 证据。
   * 超时/无观测回调/宿主尚未连接一律保持 'pending'（不抛错、不把会话 start 打挂），
   * 由 service 的 hostToolsAttachedNow 按 'ready' 门槛退信封模式。
   */
  private async awaitHostMcpHandshakeEvidence(): Promise<void> {
    if (this.hostMcpStatusValue !== 'pending') return
    const read = this.opts.readHostMcpHandshake
    const hasEvidence = (evidence: AcpHostMcpHandshakeEvidence | null): boolean =>
      Boolean(evidence?.initializeSeen && evidence.toolsListSeen && Array.isArray(evidence.lastToolNames))
    const probe = (): AcpHostMcpHandshakeEvidence | null => {
      try {
        return read ? read() : null
      } catch {
        return null
      }
    }
    if (!read) {
      this.log(`[${new Date().toISOString()}] [mcp] no host handshake observer; hostMcpStatus=pending\n`)
      return
    }
    const timeoutMs = Math.max(0, this.opts.hostMcpHandshakeTimeoutMs ?? DEFAULT_HOST_MCP_HANDSHAKE_TIMEOUT_MS)
    const pollMs = Math.max(5, this.opts.hostMcpHandshakePollMs ?? 25)
    const startedAt = Date.now()
    for (;;) {
      if (this.closed || this.hostMcpStatusValue !== 'pending') return
      if (hasEvidence(probe())) {
        this.hostMcpStatusValue = 'ready'
        this.log(`[${new Date().toISOString()}] [mcp] host MCP initialize + tools/list observed; hostMcpStatus=ready\n`)
        return
      }
      if (Date.now() - startedAt >= timeoutMs) break
      const remaining = timeoutMs - (Date.now() - startedAt)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(pollMs, Math.max(1, remaining)))
      })
    }
    this.log(
      `[${new Date().toISOString()}] [mcp] host MCP handshake evidence not observed within ${timeoutMs}ms; hostMcpStatus=pending\n`
    )
  }

  private requestWithTimeout<T>(request: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let done = false
      const finish = (fn: () => void): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        fn()
      }
      const timer = setTimeout(() => {
        finish(() => reject(createStopTimeoutError(`${label} timed out after ${timeoutMs}ms`)))
      }, timeoutMs)
      timer.unref()
      request.then(
        (value) => finish(() => resolve(value)),
        (error) => finish(() => reject(error))
      )
    })
  }

  close(options: { captureTree?: boolean; stopProcess?: boolean } = {}): void {
    if (this.closed) return
    try {
      this.write({ method: 'session/cancel', params: { sessionId: this.sessionIdValue } })
    } catch {
      // ignore
    }
    if (
      (this.opts.sessionPersistence ?? 'ephemeral') === 'ephemeral' &&
      this.started &&
      this.sessionIdValue &&
      !this.nativeCloseConfirmed
    ) {
      this.write({
        id: this.nextId++,
        method: 'session/close',
        params: { sessionId: this.sessionIdValue }
      })
    }
    this.closed = true
    try {
      this.child?.stdin?.end()
    } catch {
      // ignore
    }
    this.rl?.close()
    if (options.captureTree !== false && this.child?.pid && !this.stopTreeSnapshot) {
      this.stopTreeSnapshot = captureProcessTree(this.child.pid)
    }
    if (options.stopProcess !== false) {
      try {
        // 先直接结束直属子进程，taskkill 作为兜底；Windows 上能让 cwd 更快释放
        this.child?.kill()
      } catch {
        // ignore
      }
      this.killChild(options.captureTree !== false)
    }
    for (const entry of this.pending.values()) {
      entry.reject(new Error('DSH ACP session closed'))
    }
    this.pending.clear()
    this.releaseRemoteTurnWaiters()
    this.log(`\n[${new Date().toISOString()}] [closed] runtime=${this.runtimeId}\n`)
  }
}

/**
 * 一次性包装：保持执行器现有语义（一个 prompt 一个结果），
 * 内部仍走 `DshAcpSession`，避免两套协议实现。
 */
export async function runDshAcp(opts: DshAcpRunOptions): Promise<DshAcpRunResult> {
  const startedAt = Date.now()
  if (opts.signal?.aborted) {
    attachLocalProcessStopEvidence(opts.signal, {
      started: false,
      processExited: true,
      detail: 'DSH ACP 在启动子进程前已收到取消请求'
    })
    throw createAbortError('DSH ACP run aborted before start')
  }

  const session = new DshAcpSession({
    workDir: opts.workDir,
    runtimeId: opts.runtimeId,
    modelOverride: opts.modelOverride,
    effort: opts.effort,
    logPath: opts.logPath,
    commandOverride: opts.commandOverride,
    mcpServers: opts.mcpServers
  })
  let abortedFailure = false

  try {
    attachLocalProcessStopEvidence(opts.signal, {
      started: false,
      processExited: true,
      detail: 'DSH ACP 尚未启动子进程'
    })
    await session.start()
    attachLocalProcessStopEvidence(opts.signal, {
      started: true,
      processExited: false,
      detail: 'DSH ACP 自有子进程已启动，尚未确认退出'
    })
    const result = await session.prompt(opts.prompt, {
      timeoutMs: opts.timeoutMs,
      signal: opts.signal
    })
    if (!result.text.trim()) {
      throw new Error('DSH ACP returned no agent_message_chunk text')
    }
    const durationMs = Date.now() - startedAt
    return {
      text: result.text,
      modelUsed: session.modelUsed,
      durationMs,
      rawOutput: result.text
    }
  } catch (err) {
    if (opts.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      abortedFailure = true
    }
    throw err
  } finally {
    await session.prepareStopTreeSnapshot()
    session.close()
    if (abortedFailure) {
      const processExited = await session.waitForExitConfirmed(2_000)
      attachLocalProcessStopEvidence(opts.signal, {
        started: true,
        processExited,
        ...(processExited ? {} : { timedOut: true }),
        detail: processExited
          ? 'DSH ACP 自有子进程在取消后已确认退出'
          : 'DSH ACP 自有子进程在取消后 2s 内未确认退出'
      })
    }
  }
}
