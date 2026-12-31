import { readDshCapabilityFile } from '../runtime/dsh-capability-file'
import { resolveBundledDshDataDirs } from '../runtime/dsh-runtime'
import { aieWireRuntimeId, externalDshCredentials } from '../runtime/dsh-engine-routing'
import { resolveDshProvisionedCredentials } from '../runtime/dsh-credentials'
import { randomUUID } from 'node:crypto'
import { codexQuotaExceededError } from '../runtime/codex-errors'
import type { AgentSessionHandle, AgentPromptOptions, AgentPromptResult, AgentSessionCapabilities, HostMcpAttachState } from '../agent-session/session-handle'
import type { AgentDriverEvent, DshPermissionDecision, DshPermissionOption, DshPermissionRequest } from '../agent-session/driver-events'
import { driverPermissionBindingFromAcpToolCall } from '../agent-session/permission-binding'
import { stopResult, createStopTimeoutError, type AgentStopResult } from '../agent-session/stop-result'
import type { AcpMcpHttpServer } from '../runtime/dsh-acp-client'
import { attachEngineFailure, classifyEngineFailure, type EngineFailureKind, ENGINE_FAILURE_KINDS } from '../../shared/engine-failure'
import {
  AGENT_INTERACTION_PROTOCOL_SOURCE,
  agentInteractionTokenUsageSchema,
  type AgentInteractionEvent,
  type AgentInteractionJournalAck,
  type AgentInteractionMcpHandshakeParams,
  type AgentInteractionStopReceipt,
  type AgentInteractionStopState,
  type AgentInteractionWireTokenUsage
} from '../../shared/agent-interaction-contracts'
import {
  createAgentDriverCapabilitySnapshot,
  type AgentCapabilitySnapshot,
  type AgentDriverCapabilityClaim
} from '../../shared/agent-capabilities'
import { AgentInteractionClient, AgentInteractionRpcError } from './client'
import { AgentInteractionEventBridge, type EventBridgeOptions } from './event-bridge'
import { AgentInteractionApprovalBridge } from './approval-bridge'
import {
  parseLaunchReceipt,
  parseRateLimitObservation,
  runtimeSteerSupportedFromInitialize,
  type LaunchReceipt,
  type RateLimitObservation
} from '../../shared/aie-host-observation'

export const AIE_SESSION_DRIVER_ADAPTER_VERSION = 'aie-ts-session/' + AGENT_INTERACTION_PROTOCOL_SOURCE.adapterVersion

export interface AgentInteractionSessionDriverOptions {
  client: AgentInteractionClient
  hostSessionId: string
  generation: string
  workDir: string
  runtimeId?: string
  adapterVersion?: string
  modelOverride?: string | null
  effort?: string | null
  resumeSessionId?: string | null
  sessionPersistence?: 'ephemeral' | 'persistent'
  hostMcpServer?: AcpMcpHttpServer | null
  mcpServers?: Array<{ name: string; url: string; token?: string }>
  mcpSessionId?: string
  hostMcpSettleTimeoutMs?: number
  expectedTools?: string[]
  /** 锁定引擎 >= 0.6.6 时 ACP turn.completed 携带 usage（由宿主按 lock 版本传入） */
  acpUsageReportingSupported?: boolean
  /** cli_dsh 专用：每次启动/恢复前向宿主安全配置读取白名单 DSH 凭据，经协议 dshCredentials 下发（不进全局 env） */
  resolveDshCredentials?: () => Promise<{ DEEPSEEK_API_KEY?: string; DEEPSEEK_BASE_URL?: string }>
  requireHostMcpReady?: boolean
  structuredOutput?: boolean
  sandboxMode?: 'read-only' | 'workspace-write'
  onPermission?: (request: DshPermissionRequest) => Promise<DshPermissionDecision> | DshPermissionDecision
  onEvent?: (event: AgentDriverEvent) => void
}

export interface AgentInteractionSessionHubHooks {
  persistDurableEvent?: EventBridgeOptions['persistDurableEvent']
  onDisconnect?: () => void
  onRelease?: (sessionId: string) => void
  onLiveEvent?: (event: AgentInteractionEvent) => void
  onDurableEvent?: (event: AgentInteractionEvent) => void
  onMcpHandshake?: (params: AgentInteractionMcpHandshakeParams) => Promise<unknown> | unknown
}

interface ActivePrompt {
  attemptId: string
  nativeTurnId: string | null
  chunks: string[]
  usage?: AgentInteractionWireTokenUsage
  settled: boolean
  onEvent?: (event: AgentDriverEvent) => void
  resolve: (result: AgentPromptResult) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  signal?: AbortSignal
  onAbort?: () => void
}

function redact(text: string): string {
  return text
    .replace(/(authorization\s*:\s*)bearer\s+[A-Za-z0-9._~+/=-]+/gi, '$1Bearer [redacted]')
    .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .slice(0, 600)
}

function toHostMcpServers(server: AcpMcpHttpServer | null | undefined): Array<{ name: string; url: string; token?: string }> | undefined {
  if (!server) return undefined
  const authHeader = server.headers?.find((h) => h.name.toLowerCase() === 'authorization')
  const rawValue = authHeader?.value ?? ''
  const token = rawValue.replace(/^Bearer\s+/i, '').trim()
  return [{ name: server.name, url: server.url, ...(token ? { token } : {}) }]
}

const defaultHubByClient = new WeakMap<AgentInteractionClient, AgentInteractionSessionHub>()

/** AIE >= 0.6.6 在 turn.completed.payload.usage 上报 ACP 回合用量；0.6.5 不上报（按锁定版本如实区分）。 */
export function supportsAieAcpUsageReporting(version: string | null | undefined): boolean {
  if (!version) return false
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  if (!m) return false
  const major = Number(m[1])
  const minor = Number(m[2])
  const patch = Number(m[3])
  if (major !== 0) return true
  return minor > 6 || (minor === 6 && patch >= 6)
}

export function aieSessionDriverCapabilitySnapshot(input: {
  runtimeId: string
  adapterVersion?: string
  structuredOutput: boolean
  supportsTurnCancel?: boolean
  hostMcpConfigured?: boolean
  acpUsageReportingSupported?: boolean
}): AgentCapabilitySnapshot {
  const isCodex = input.runtimeId === 'cli_codex'
  const isZcode = input.runtimeId === 'cli_zcode'
  const supportsTurnCancel = input.supportsTurnCancel !== false
  const claims: AgentDriverCapabilityClaim[] = [
    { key: 'structured_output', state: input.structuredOutput ? 'unverified' : 'unsupported' },
    { key: 'native_session', state: 'unverified' },
    { key: 'session.resume', state: 'unverified' },
    { key: 'events.stream', state: 'unverified' },
    { key: 'cancel.turn', state: supportsTurnCancel ? 'unverified' : 'unsupported', scope: isCodex ? 'turn' : 'root_turn' },
    { key: 'cancel.descendants', state: isCodex ? 'unverified' : 'unsupported' },
    // AIE < 0.6.6 不上报 ACP 回合 usage 事件，标 unsupported（费用保持未知）；>= 0.6.6 上报后标 unverified 由宿主验证晋升
    { key: 'usage.turn', state: !isZcode && (isCodex || input.acpUsageReportingSupported) ? 'unverified' : 'unsupported' },
    { key: 'usage.tree', state: 'unsupported' },
    { key: 'usage.cost', state: 'unsupported' },
    { key: 'mcp.stdio', state: 'unsupported' },
    // mcp.http 是 ACP session 通道协议能力；未配置仅表示本次会话未挂，运行态由 hostMcpStatus=null 表达
    { key: 'mcp.http', state: isZcode ? 'unsupported' : (!isCodex || input.hostMcpConfigured ? 'unverified' : 'unsupported') },
    { key: 'tools.workspace', state: 'unverified' },
    { key: 'attachments.image', state: 'unsupported' }
  ]
  return createAgentDriverCapabilitySnapshot({
    runtimeId: input.runtimeId,
    adapterVersion: input.adapterVersion ?? AIE_SESSION_DRIVER_ADAPTER_VERSION,
    claims
  })
}

function mapReceiptToStopResult(receipt: AgentInteractionStopReceipt, scope: 'session' | 'process'): AgentStopResult {
  if (receipt.state === 'tree_cleared') {
    return stopResult({ outcome: 'stopped', scope, confirmed: true, mechanism: 'process_tree', descendants: 'released', processExited: true, detail: 'tree_cleared verified by sidecar' })
  }
  if (receipt.state === 'process_exited') {
    // SPEC 4.3 / H5：process_exited 只证明根进程退出，后代未核实；不得据此确认整树停止或释放资源
    return stopResult({ outcome: 'stopped', scope, confirmed: false, mechanism: 'process_tree', descendants: 'not_verified', processExited: true, detail: 'process_exited reported; descendants not verified (resource hold)' })
  }
  if (receipt.state === 'turn_ended') {
    return stopResult({ outcome: 'cancelled', scope: 'root_turn', confirmed: false, mechanism: 'turn_cancel', descendants: 'not_verified', processExited: false, detail: 'turn_ended only; process tree not verified' })
  }
  if (receipt.state === 'requested') {
    return stopResult({ outcome: 'unknown', scope: 'root_turn', confirmed: false, mechanism: 'turn_cancel', descendants: 'unknown', detail: 'stop only requested' })
  }
  return stopResult({ outcome: 'unknown', scope, confirmed: false, mechanism: 'none', descendants: 'unknown', detail: 'stop state unknown' })
}

// Sidecars up to 0.7.6 report DeepSeek's invalid-key rejection as a generic execution failure.
const DSH_INVALID_KEY_PATTERN = /authentication[\s_-]+(?:fails?|failed|failure|error)|invalid[\s_-]+api[\s_-]?key|api[\s_-]?key(?::\s*\S+)?\s+(?:is\s+)?invalid/i

function failureError(runtime: string, message: string, kind: EngineFailureKind | null, retryable = false, code?: string | null): Error {
  const safeMessage = redact(message)
  if ((runtime === 'cli_dsh' || runtime === 'cli_dsh_external') && (kind === 'agent_execution_failed' || kind === 'unknown') && DSH_INVALID_KEY_PATTERN.test(message)) {
    kind = 'auth_required'
    retryable = false
  }
  if (runtime === 'cli_codex' && kind === 'quota_exhausted') {
    return codexQuotaExceededError(safeMessage, { runtime, source: 'agent_interaction_sidecar' })
  }
  const base = new Error(safeMessage)
  if (kind === 'timeout') base.name = 'TimeoutError'
  if (kind === 'cancelled') base.name = 'AbortError'
  if (kind) {
    return attachEngineFailure(base, {
      runtime,
      kind,
      code: code ?? null,
      retryable,
      message: safeMessage,
      source: 'agent_interaction_sidecar'
    })
  }
  return attachEngineFailure(base, classifyEngineFailure({ runtime, error: base, source: 'agent_interaction_sidecar' }))
}

/**
 * 一个共享 sidecar 客户端上的会话路由中枢：将 host/event/append 与 host/approval 按 sessionId 分发给对应驱动，
 * 并用 EventBridge / ApprovalBridge 执行 generation 隔离、去重、journalAck 与审批 fail-closed。
 */
export class AgentInteractionSessionHub {
  private readonly drivers = new Map<string, AgentInteractionSessionDriver>()
  readonly eventBridge: AgentInteractionEventBridge
  private readonly onRelease?: (sessionId: string) => void

  constructor(
    private readonly client: AgentInteractionClient,
    hooks?: AgentInteractionSessionHubHooks
  ) {
    this.onRelease = hooks?.onRelease
    defaultHubByClient.set(client, this)
    this.eventBridge = new AgentInteractionEventBridge({
      persistDurableEvent: hooks?.persistDurableEvent,
      checkReplay: Boolean(hooks?.persistDurableEvent),
      onLiveEvent: (event) => {
        this.drivers.get(event.sessionId)?.handleLiveEvent(event)
        hooks?.onLiveEvent?.(event)
      },
      onDurableEvent: (record) => {
        this.drivers.get(record.sessionId)?.handleDurableEvent(record.event)
        hooks?.onDurableEvent?.(record.event)
      }
    })
    client.setHandlers({
      onTransportClosed: () => {
        for (const driver of Array.from(this.drivers.values())) driver.transportLost()
        hooks?.onDisconnect?.()
      },
      onEventAppend: (params) => this.eventBridge.handleAppendParams(params),
      onApproval: async (params) => {
        const raw = params && typeof params === 'object' ? params as Record<string, unknown> : {}
        const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : ''
        const driver = this.drivers.get(sessionId)
        if (!driver) {
          return {
            decision: 'reject',
            requestId: typeof raw.requestId === 'string' ? raw.requestId : 'unknown',
            generation: typeof raw.generation === 'string' ? raw.generation : 'unknown',
            paramsDigest: typeof raw.paramsDigest === 'string' && /^[0-9a-f]{64}$/.test(raw.paramsDigest) ? raw.paramsDigest : '0'.repeat(64)
          }
        }
        return driver.handleApprovalRequest(params)
      },
      onMcpHandshake: async (params) => {
        if (!hooks?.onMcpHandshake) return null
        return hooks.onMcpHandshake(params)
      }
    })
  }

  register(driver: AgentInteractionSessionDriver): void {
    this.drivers.set(driver.protocolSessionId, driver)
    this.eventBridge.setSessionBinding({ sessionId: driver.protocolSessionId, generation: driver.generation })
  }

  unregister(driver: AgentInteractionSessionDriver): void {
    if (this.drivers.get(driver.protocolSessionId) === driver) {
      this.drivers.delete(driver.protocolSessionId)
      this.eventBridge.clearSessionBinding(driver.protocolSessionId)
    }
    if (!this.drivers.has(driver.protocolSessionId)) this.onRelease?.(driver.protocolSessionId)
  }
}

export class AgentInteractionSessionDriver implements AgentSessionHandle {
  readonly protocolSessionId: string
  readonly generation: string
  readonly capabilityPassport: AgentCapabilitySnapshot
  readonly supportsTurnCancel = true
  resumedNativeSession = false

  private startedFlag = false
  private closedFlag = false
  private nativeSessionIdValue = ''
  private modelUsedValue: string | null = null
  private launchReceiptValue: LaunchReceipt | null = null
  lastRateLimit: RateLimitObservation | null = null
  private hostMcpStatusValue: HostMcpAttachState | null = null
  private lastStopDiagnosticValue: AgentStopResult | null = null
  lastStopReceiptState: AgentInteractionStopState | null = null
  private activePrompt: ActivePrompt | null = null
  private engineExited = false
  private closePromise: Promise<AgentStopResult> | null = null
  private readonly exitWaiters: Array<() => void> = []
  private readonly approvalBridge: AgentInteractionApprovalBridge
  private readonly hub: AgentInteractionSessionHub

  constructor(private readonly opts: AgentInteractionSessionDriverOptions, hub?: AgentInteractionSessionHub) {
    this.protocolSessionId = opts.hostSessionId
    this.generation = opts.generation
    this.hub = hub ?? defaultHubByClient.get(opts.client) ?? new AgentInteractionSessionHub(opts.client)
    const mcpServers = this.resolveHostMcpServers()
    this.hostMcpStatusValue = mcpServers && mcpServers.length > 0 ? 'pending' : null
    this.capabilityPassport = aieSessionDriverCapabilitySnapshot({
      runtimeId: opts.runtimeId ?? 'cli_codex',
      adapterVersion: opts.adapterVersion,
      structuredOutput: this.capabilities.structuredOutput,
      supportsTurnCancel: this.supportsTurnCancel,
      hostMcpConfigured: Boolean(mcpServers && mcpServers.length > 0),
      acpUsageReportingSupported: this.opts.acpUsageReportingSupported
    })
    this.approvalBridge = new AgentInteractionApprovalBridge({
      decide: async (req) => {
        if (!this.opts.onPermission) return 'reject'
        const options: DshPermissionOption[] = Array.isArray(req.options) && req.options.length > 0
          ? req.options.map((o) => ({
              optionId: o.optionId,
              name: o.name,
              ...(o.kind ? { kind: o.kind } : {})
            }))
          : [
              { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject', name: 'Reject', kind: 'reject' }
            ]
        // ACP 优先用脱敏 toolCall 的结构化 kind/rawInput 生成 binding（缺资源事实时不伪造路径）；
        // toolCall 缺省时回退到 Codex 结构化 toolName 映射。不解析 reasonSummary 文本；
        // 只读沙箱下 shell/file.write 仍因 tools.workspace 未验证而不能自动放行。
        let binding: DshPermissionRequest['binding']
        if (req.toolCall || req.toolKind !== undefined) {
          binding = driverPermissionBindingFromAcpToolCall({
            kind: req.toolCall?.kind ?? req.toolKind,
            title: req.toolCall?.title,
            rawInput: req.toolCall?.rawInput
          })
        } else if (req.toolName === 'shell') {
          binding = { action: 'shell.command' }
        } else if (req.toolName === 'apply_patch') {
          binding = { action: 'file.write' }
        } else if (req.toolName === 'permissions') {
          binding = { action: 'permission.request' }
        } else if (req.toolName === 'mcp_elicitation') {
          binding = { action: 'mcp.elicitation' }
        }
        const permissionRequest: DshPermissionRequest = {
          requestId: req.requestId,
          sessionId: req.sessionId,
          title: req.reasonSummary ? redact(req.reasonSummary) : req.toolName,
          options,
          ...(binding ? { binding } : {})
        }
        const decision = await this.opts.onPermission(permissionRequest)
        if (decision?.decision === 'allow') {
          if (typeof decision.optionId === 'string' && decision.optionId.trim()) {
            const matched = permissionRequest.options.find((o) => o.optionId === decision.optionId)
            const isSessionScope = matched?.kind === 'allow_always' || matched?.kind === 'allow_session'
            if (isSessionScope) {
              // 会话/长期授权由宿主记住有效期；原生只执行 allow_once（AIE >=0.6.7 只选原生 allow_once，
              // 传原生 allow_once 选项 ID 在 0.6.6 与 0.6.7+ 均成立且不扩大单次原生授权）。
              const nativeOnce = permissionRequest.options.find((o) => o.kind === 'allow_once')
              return {
                decision: 'allow_session',
                ...(nativeOnce ? { optionId: nativeOnce.optionId } : { optionId: decision.optionId })
              }
            }
            // 原生 allow_once 或未列入选项：原样透传 optionId 由 sidecar 按真实原生 options 复核（未知项 fail-closed）
            return { decision: 'allow_once', optionId: decision.optionId }
          }
          return { decision: 'allow_once' }
        }
        return 'reject'
      }
    })
  }

  get sessionId(): string {
    return this.nativeSessionIdValue
  }

  get modelUsed(): string | null {
    return this.modelUsedValue
  }

  get isClosed(): boolean {
    return this.closedFlag || this.closePromise !== null || Boolean(this.opts.client.isClosed)
  }

  get capabilities(): AgentSessionCapabilities {
    return {
      streams: true,
      structuredOutput: this.opts.structuredOutput ?? (this.opts.runtimeId === undefined || this.opts.runtimeId === 'cli_codex')
    }
  }

  get hostMcpStatus(): HostMcpAttachState | null {
    return this.hostMcpStatusValue
  }

  private resolveHostMcpServers(): Array<{ name: string; url: string; token?: string }> | undefined {
    if (this.opts.mcpServers !== undefined) return this.opts.mcpServers
    return toHostMcpServers(this.opts.hostMcpServer)
  }

  get client(): AgentInteractionClient {
    return this.opts.client
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null; launch?: LaunchReceipt | null }> {
    if (this.isClosed) throw new Error('agent-interaction session driver closed')
    if (this.startedFlag) {
      return { sessionId: this.nativeSessionIdValue, modelUsed: this.modelUsedValue, launch: this.launchReceiptValue }
    }

    const mcpServers = this.resolveHostMcpServers()
    const runtimeId = this.opts.runtimeId ?? 'cli_codex'
    const acp = runtimeId !== 'cli_codex'
    // ACP startup can consume the bundled DSH cold-start budget plus the MCP readiness window.
    const openTimeoutMs = acp ? 145_000 : undefined
    const engineParams = this.opts.effort ? { effort: this.opts.effort } : {}
    this.approvalBridge.setSessionContext({
      sessionId: this.protocolSessionId,
      generation: this.generation,
      sandboxMode: this.opts.sandboxMode ?? 'read-only'
    })
    this.hub.register(this)

    try {
      const dshCredentials = runtimeId === 'cli_dsh'
        ? await (this.opts.resolveDshCredentials ?? resolveDshProvisionedCredentials)()
        : runtimeId === 'cli_dsh_external' ? externalDshCredentials() : undefined
      if (this.isClosed) throw new Error('agent-interaction closed during startup')
      const credentialParams = dshCredentials ? { dshCredentials } : {}
      let effectiveModel = this.opts.modelOverride?.trim() || null
      if (!effectiveModel && runtimeId === 'cli_dsh') {
        const configured = readDshCapabilityFile(resolveBundledDshDataDirs().dataDir)?.capability.defaultModel
        if (configured) effectiveModel = 'deepseek-official/' + configured
      }
      // AIE 0.7.9's DSH adapter has its own built-in fallback. Read the actual external
      // ACP default and pass it explicitly; otherwise the fallback could replace the user's choice.
      if (!effectiveModel && runtimeId === 'cli_dsh_external') {
        const catalog = await this.opts.client.runtimeModels({ runtimeId: 'cli_dsh', cwd: this.opts.workDir, ...credentialParams }, openTimeoutMs ?? 120_000)
        const defaults = catalog.models.filter(model => model.isDefault)
        if (defaults.length !== 1) throw new Error('外置 DSH 未宣告唯一默认模型，请选择实际模型后重试')
        effectiveModel = defaults[0].id
      }
      if (this.isClosed) throw new Error('agent-interaction closed during model discovery')
      // 显式 ephemeral 会话不续接旧原生线程（与 legacy DshAcpSession 一致；Codex 维持原行为）
      const allowNativeResume = this.opts.resumeSessionId && (this.opts.runtimeId === 'cli_codex' || this.opts.sessionPersistence !== 'ephemeral')
      if (allowNativeResume) {
        const recover = await this.opts.client.recoverSession({
          ...credentialParams,
          sessionId: this.protocolSessionId,
          generation: this.generation,
          runtimeId: aieWireRuntimeId(runtimeId),
          attemptId: `open_${randomUUID().slice(0, 8)}`,
          nativeSessionId: this.opts.resumeSessionId,
          resumeToken: this.opts.resumeSessionId,
          ...engineParams,
          ...(mcpServers ? { hostMcpServers: mcpServers } : {}),
          cwd: this.opts.workDir,
          model: effectiveModel,
          allowRecreate: true,
          ...(this.opts.hostMcpSettleTimeoutMs !== undefined ? { hostMcpSettleTimeoutMs: this.opts.hostMcpSettleTimeoutMs } : {}),
          ...(this.opts.expectedTools ? { expectedTools: this.opts.expectedTools } : {})
        }, openTimeoutMs)
        if (recover.outcome === 'unrecoverable' || !recover.nativeSessionId) {
          throw new Error(`session recover unrecoverable for ${this.protocolSessionId}`)
        }
        this.nativeSessionIdValue = recover.nativeSessionId
        this.resumedNativeSession = recover.outcome === 'resumed' && recover.resumeProof.method !== 'none'
        // recover 响应不含 hostMcp 详情；用同 generation 幂等 open 读取真实挂载状态
        const openInfo = await this.opts.client.openSession({
          ...credentialParams,
          sessionId: this.protocolSessionId,
          runtimeId: aieWireRuntimeId(runtimeId),
          generation: this.generation,
          cwd: this.opts.workDir,
          sandbox: { mode: this.opts.sandboxMode ?? 'read-only', approvalPolicy: 'never' },
          ...(mcpServers ? { hostMcpServers: mcpServers } : {}),
          model: effectiveModel,
          ephemeral: this.opts.sessionPersistence !== 'persistent',
          ...engineParams
        }, openTimeoutMs)
        this.modelUsedValue = openInfo.modelUsed ?? null
        this.launchReceiptValue = parseLaunchReceipt(openInfo.launch)
        this.hostMcpStatusValue = toHostMcpAttachState(openInfo.hostMcp.status)
      } else {
        const open = await this.opts.client.openSession({
          ...credentialParams,
          sessionId: this.protocolSessionId,
          runtimeId: aieWireRuntimeId(runtimeId),
          generation: this.generation,
          cwd: this.opts.workDir,
          sandbox: { mode: this.opts.sandboxMode ?? 'read-only', approvalPolicy: 'never' },
          ...(mcpServers ? { hostMcpServers: mcpServers } : {}),
          model: effectiveModel,
          ephemeral: this.opts.sessionPersistence !== 'persistent',
          ...(this.opts.hostMcpSettleTimeoutMs !== undefined ? { hostMcpSettleTimeoutMs: this.opts.hostMcpSettleTimeoutMs } : {}),
          ...(this.opts.expectedTools ? { expectedTools: this.opts.expectedTools } : {}),
          ...engineParams
        }, openTimeoutMs)
        this.nativeSessionIdValue = open.nativeSessionId ?? ''
        if (!this.nativeSessionIdValue) throw new Error('agent-interaction session/open returned no nativeSessionId')
        this.resumedNativeSession = false
        this.modelUsedValue = open.modelUsed ?? null
        this.launchReceiptValue = parseLaunchReceipt(open.launch)
        this.hostMcpStatusValue = toHostMcpAttachState(open.hostMcp.status)
      }
      if (this.isClosed) throw new Error('agent-interaction closed during open')
      this.startedFlag = true
      return { sessionId: this.nativeSessionIdValue, modelUsed: this.modelUsedValue, launch: this.launchReceiptValue }
    } catch (err) {
      this.approvalBridge.clearSessionContext(this.protocolSessionId)
      this.hub.unregister(this)
      if (err instanceof AgentInteractionRpcError && err.failureKind) throw toPromptRpcError(runtimeId, err)
      throw err
    }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    if (options.signal?.aborted) {
      throw failureError(this.opts.runtimeId ?? 'cli_codex', 'prompt cancelled before dispatch', 'cancelled')
    }
    if (!this.startedFlag) throw new Error('agent-interaction session has not started')
    if (this.isClosed) throw new Error('agent-interaction session closed')
    if (this.activePrompt) throw new Error('agent-interaction session is busy with another prompt')

    const attemptId = options.attemptId ?? `att_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const timeoutMs = options.timeoutMs ?? 120_000
    const self = this

    const done = new Promise<AgentPromptResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        const active = self.activePrompt
        if (!active || active.settled) return
        active.settled = true
        self.lastStopDiagnosticValue = stopResult({
          outcome: 'timeout',
          scope: 'root_turn',
          confirmed: false,
          mechanism: 'turn_cancel',
          descendants: 'not_verified',
          detail: `timeout after ${timeoutMs}ms; interrupt requested, root turn not confirmed`
        })
        self.cancelActiveTurn()
        cleanup()
        self.activePrompt = null
        reject(failureError(this.opts.runtimeId ?? 'cli_codex', `prompt timed out after ${timeoutMs}ms`, 'timeout', true))
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()

      const onAbort = (): void => {
        const active = self.activePrompt
        if (!active || active.settled) return
        active.settled = true
        self.lastStopDiagnosticValue = stopResult({
          outcome: 'cancelled',
          scope: 'root_turn',
          confirmed: false,
          mechanism: 'turn_cancel',
          descendants: 'not_verified',
          detail: 'cancel requested; turn_ended or process confirmation pending'
        })
        self.cancelActiveTurn()
        cleanup()
        self.activePrompt = null
        reject(failureError(this.opts.runtimeId ?? 'cli_codex', 'prompt cancelled by signal', 'cancelled'))
      }

      const cleanup = (): void => {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
      }

      self.activePrompt = {
        attemptId,
        nativeTurnId: null,
        chunks: [],
        settled: false,
        ...(options.onEvent ? { onEvent: options.onEvent } : {}),
        resolve: (result) => {
          cleanup()
          resolve(result)
        },
        reject: (error) => {
          cleanup()
          reject(error)
        },
        timer,
        ...(options.signal ? { signal: options.signal, onAbort } : {})
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
    })

    // The prompt deadline and session closure also apply while sendSession is awaiting its ACK.
    const pending = this.currentPrompt()
    const emit = (ev: AgentDriverEvent): void => {
      this.opts.onEvent?.(ev)
      this.activePrompt?.onEvent?.(ev)
    }
    void (async () => {
      try {
        emit({ type: 'status', stage: 'submitted', attemptId })
        if (!pending || pending.settled || this.isClosed) return
        const receipt = await this.opts.client.sendSession({
          sessionId: this.protocolSessionId,
          generation: this.generation,
          attemptId,
          idempotencyKey: attemptId,
          text,
          ...(this.opts.effort ? { effort: this.opts.effort } : {}),
          ...(this.capabilities.structuredOutput && options.outputSchema ? { outputSchema: options.outputSchema } : {}),
          requireHostMcpReady: this.opts.requireHostMcpReady ?? false
        })
        const active = this.currentPrompt()
        if (active && active === pending && !active.settled) {
          active.nativeTurnId = receipt.nativeTurnId
          if (!receipt.accepted || receipt.cancelledBeforeDispatch) {
            active.settled = true
            this.activePrompt = null
            active.reject(failureError(this.opts.runtimeId ?? 'cli_codex', 'prompt cancelled before dispatch by sidecar', 'cancelled'))
          }
        }
      } catch (err) {
        const active = this.currentPrompt()
        if (active && active === pending && !active.settled) {
          active.settled = true
          this.activePrompt = null
          active.reject(toPromptRpcError(this.opts.runtimeId ?? 'cli_codex', err))
        }
      }
    })()

    return done
  }

  private currentPrompt(): ActivePrompt | null {
    return this.activePrompt
  }

  private cancelActiveTurn(): void {
    const active = this.activePrompt
    void this.opts.client.cancelSession({
      sessionId: this.protocolSessionId,
      generation: this.generation,
      turnId: active?.nativeTurnId ?? null
    }).then((receipt) => {
      this.lastStopReceiptState = receipt.state
      if (receipt.state === 'turn_ended' && this.lastStopDiagnosticValue) {
        this.lastStopDiagnosticValue = { ...this.lastStopDiagnosticValue, confirmed: true }
      }
    }).catch(() => undefined)
  }

  handleLiveEvent(event: AgentInteractionEvent): void {
    // AIE 0.6.5 对空闲崩溃发送 durable=false 的 engine.exited，live 分支同样必须结算退出事实
    if (event.kind === 'engine.exited') {
      this.handleEngineExited(event)
      return
    }
    if (event.kind === 'mcp.status') {
      const payload = event.payload && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {}
      const st = payload.status
      if (st === 'ready' || st === 'pending' || st === 'failed') this.hostMcpStatusValue = st
      return
    }
    if (event.kind === 'tool.call') {
      const activeTool = this.activePrompt
      if (!activeTool || activeTool.settled) return
      if (event.attemptId && event.attemptId !== activeTool.attemptId) return
      if (activeTool.nativeTurnId && event.turnId && event.turnId !== activeTool.nativeTurnId) return
      const payload = event.payload && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {}
      const ev: AgentDriverEvent = {
        type: 'tool',
        id: typeof payload.toolCallId === 'string' ? payload.toolCallId : `tool_${randomUUID().slice(0, 8)}`,
        ...(typeof payload.title === 'string' ? { title: payload.title } : {}),
        ...(typeof payload.status === 'string' ? { status: payload.status } : {}),
        ...(typeof payload.toolKind === 'string' ? { kind: payload.toolKind } : {}),
        attemptId: activeTool.attemptId,
        ...(event.turnId ? { turnId: event.turnId } : {})
      }
      this.opts.onEvent?.(ev)
      activeTool.onEvent?.(ev)
      return
    }
    const active = this.activePrompt
    if (!active || active.settled) return
    if (event.attemptId !== active.attemptId) return
    if (active.nativeTurnId && event.turnId && event.turnId !== active.nativeTurnId) return

    if (event.kind === 'message.delta') {
      const payload = event.payload && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {}
      const delta = typeof payload.text === 'string' ? payload.text : ''
      if (!delta) return
      active.chunks.push(delta)
      const ev: AgentDriverEvent = { type: 'text', text: delta, attemptId: active.attemptId, ...(event.turnId ? { turnId: event.turnId } : {}) }
      this.opts.onEvent?.(ev)
      active.onEvent?.(ev)
    } else if (event.kind === 'thought.delta') {
      const payload = event.payload && typeof event.payload === 'object' ? event.payload as Record<string, unknown> : {}
      const delta = typeof payload.text === 'string' ? payload.text : ''
      if (!delta) return
      const ev: AgentDriverEvent = { type: 'thought', text: delta, attemptId: active.attemptId, ...(event.turnId ? { turnId: event.turnId } : {}) }
      this.opts.onEvent?.(ev)
      active.onEvent?.(ev)
    }
  }

  transportLost(): void {
    this.closedFlag = true
    this.approvalBridge.clearSessionContext(this.protocolSessionId)
    this.hub.unregister(this)
    this.rejectPendingTurn('sidecar disconnected before confirmed completion')
    // Transport loss is not evidence that the process tree exited.
  }

  private rejectPendingTurn(reason: string): void {
    const active = this.activePrompt
    this.activePrompt = null
    if (active && !active.settled) {
      active.settled = true
      active.reject(failureError(this.opts.runtimeId ?? 'cli_codex', reason, 'result_unknown', false))
    }
  }

  private handleEngineExited(event: AgentInteractionEvent): void {
    this.engineExited = true
    this.closedFlag = true
    this.approvalBridge.clearSessionContext(this.protocolSessionId)
    this.hub.unregister(this)
    this.notifyExitWaiters()
    const active = this.currentPrompt()
    if (active && !active.settled) {
      active.settled = true
      this.activePrompt = null
      const payload = (event.payload && typeof event.payload === 'object' ? event.payload : {}) as Record<string, unknown>
      const kind = asFailureKind(payload.failureKind) ?? 'result_unknown'
      active.reject(failureError(this.opts.runtimeId ?? 'cli_codex', 'engine exited with unconfirmed turn outcome', kind, false))
    }
  }

  handleDurableEvent(event: AgentInteractionEvent): void {
    if (event.kind === 'engine.exited') {
      this.handleEngineExited(event)
      return
    }

    if (event.kind === 'turn.error') {
      const active = this.activePrompt
      if (!active || active.settled) return
      if (event.attemptId && event.attemptId !== active.attemptId) return
      const payload = (event.payload && typeof event.payload === 'object' ? event.payload : {}) as Record<string, unknown>
      this.lastRateLimit = parseRateLimitObservation(payload.rateLimit)
      const failure = (payload.failure && typeof payload.failure === 'object' ? payload.failure : {}) as Record<string, unknown>
      const kind = asFailureKind(failure.failureKind) ?? 'agent_execution_failed'
      active.settled = true
      this.activePrompt = null
      active.reject(failureError(this.opts.runtimeId ?? 'cli_codex', String(failure.message ?? 'turn failed'), kind, Boolean(failure.retryable)))
      return
    }

    if (event.kind === 'usage') {
      const active = this.activePrompt
      if (!active || active.settled) return
      if (event.attemptId && event.attemptId !== active.attemptId) return
      const payload = (event.payload && typeof event.payload === 'object' ? event.payload : {}) as Record<string, unknown>
      const parsed = agentInteractionTokenUsageSchema.safeParse(payload.usage ?? payload)
      if (parsed.success) {
        active.usage = parsed.data
        const ev: AgentDriverEvent = {
          type: 'usage',
          usage: parsed.data,
          attemptId: active.attemptId,
          ...(event.turnId ? { turnId: event.turnId } : {})
        }
        this.opts.onEvent?.(ev)
        active.onEvent?.(ev)
      }
      return
    }

    if (event.kind !== 'turn.completed') return
    const payload = (event.payload && typeof event.payload === 'object' ? event.payload : {}) as Record<string, unknown>
    this.lastRateLimit = parseRateLimitObservation(payload.rateLimit)
    const status = typeof payload.status === 'string' ? payload.status : ''
    const failureKind = asFailureKind(payload.failureKind)
    const turnId = event.turnId ?? null

    const active = this.activePrompt
    if (!active || active.settled) return
    if (event.attemptId && event.attemptId !== active.attemptId) return
    if (turnId && active.nativeTurnId && turnId !== active.nativeTurnId) return

    if (this.lastStopDiagnosticValue && this.lastStopDiagnosticValue.outcome === 'cancelled') {
      this.lastStopDiagnosticValue = { ...this.lastStopDiagnosticValue, confirmed: status === 'interrupted' || status === 'completed' }
    }

    active.settled = true
    this.activePrompt = null
    const text = typeof payload.text === 'string' && payload.text.length > 0 ? payload.text : active.chunks.join('')
    const parsedUsage = agentInteractionTokenUsageSchema.safeParse(payload.usage)
    const usage = parsedUsage.success ? parsedUsage.data : active.usage

    const usageEv: AgentDriverEvent | null = usage
      ? { type: 'usage', usage, attemptId: active.attemptId, ...(turnId ? { turnId } : {}) }
      : null

    if (status === 'interrupted' || status === 'cancelled' || failureKind === 'cancelled') {
      if (usageEv) { this.opts.onEvent?.(usageEv); active.onEvent?.(usageEv) }
      const ev: AgentDriverEvent = { type: 'turn-end', stopReason: 'cancelled', attemptId: active.attemptId }
      this.opts.onEvent?.(ev)
      active.onEvent?.(ev)
      active.resolve({ stopReason: 'cancelled', text, ...(usage ? { usage } : {}) })
      return
    }

    if (status === 'completed' && !failureKind) {
      if (usageEv) { this.opts.onEvent?.(usageEv); active.onEvent?.(usageEv) }
      const ev: AgentDriverEvent = { type: 'turn-end', stopReason: 'end_turn', attemptId: active.attemptId }
      this.opts.onEvent?.(ev)
      active.onEvent?.(ev)
      active.resolve({
        stopReason: 'end_turn',
        text,
        ...(usage ? { usage } : {}),
        ...(this.lastRateLimit ? { rateLimit: this.lastRateLimit } : {})
      })
      return
    }

    const failureObj = (payload.failure && typeof payload.failure === 'object' ? payload.failure : {}) as Record<string, unknown>
    const detailMsg = typeof failureObj.message === 'string' ? failureObj.message : `turn completed with status ${status} (${failureKind ?? 'error'})`
    active.reject(failureError(this.opts.runtimeId ?? 'cli_codex', detailMsg, failureKind ?? 'agent_execution_failed', Boolean(failureObj.retryable), typeof failureObj.code === 'string' ? failureObj.code : null))
  }

  async handleApprovalRequest(params: unknown) {
    return this.approvalBridge.handleApproval(params)
  }

  async steer(text: string): Promise<{ delivered: boolean; reason?: string }> {
    const runtimeId = this.opts.runtimeId ?? 'cli_codex'
    if (!runtimeSteerSupportedFromInitialize(this.opts.client.lastInitialize, runtimeId)) {
      return { delivered: false, reason: 'capability_unsupported' }
    }
    if (!this.startedFlag || this.isClosed) {
      return { delivered: false, reason: 'session_not_live' }
    }
    try {
      await this.opts.client.steerSession({
        sessionId: this.protocolSessionId,
        generation: this.generation,
        text,
        turnId: this.activePrompt?.nativeTurnId ?? null,
        attemptId: this.activePrompt?.attemptId
      })
      return { delivered: true }
    } catch (error) {
      const reason = error instanceof AgentInteractionRpcError && error.protocolError
        ? String(error.protocolError)
        : 'steer_failed'
      return { delivered: false, reason }
    }
  }

  getStopDiagnostic(): AgentStopResult | null {
    return this.lastStopDiagnosticValue
  }

  close(): void {
    void this.closeSession().catch(() => undefined)
  }

  closeSession(options?: { timeoutMs?: number }): Promise<AgentStopResult> {
    if (this.closePromise) return this.closePromise
    this.closePromise = this.doCloseSession(options?.timeoutMs ?? 15_000)
    return this.closePromise
  }

  private async doCloseSession(timeoutMs: number): Promise<AgentStopResult> {
    this.closedFlag = true
    this.approvalBridge.clearSessionContext(this.protocolSessionId)
    try {
      const receipt = await this.opts.client.closeSession({ sessionId: this.protocolSessionId, generation: this.generation }, timeoutMs)
      this.lastStopReceiptState = receipt.state
      const result = mapReceiptToStopResult(receipt, 'session')
      if (receipt.state === 'tree_cleared' || receipt.state === 'process_exited') this.engineExited = true
      this.notifyExitWaiters()
      return result
    } catch (err) {
      if (err instanceof AgentInteractionRpcError && err.protocolError === 'session_not_found') {
        this.notifyExitWaiters()
        return stopResult({ outcome: 'unknown', scope: 'session', confirmed: false, mechanism: 'session_close', descendants: 'unknown', detail: 'session already absent on sidecar; exit not proven by receipt' })
      }
      return stopResult({ outcome: 'unknown', scope: 'session', confirmed: false, mechanism: 'session_close', descendants: 'unknown', detail: redact(err instanceof Error ? err.message : String(err)) })
    } finally {
      this.rejectPendingTurn('session closed before confirmed completion')
      this.hub.unregister(this)
    }
  }

  async stopOwnedProcess(options?: { timeoutMs?: number }): Promise<AgentStopResult> {
    this.closedFlag = true
    this.approvalBridge.clearSessionContext(this.protocolSessionId)
    try {
      const receipt = await this.opts.client.processStop({ sessionId: this.protocolSessionId }, options?.timeoutMs ?? 15_000)
      const result = mapReceiptToStopResult(receipt, 'process')
      if (receipt.state === 'tree_cleared' || receipt.state === 'process_exited') this.engineExited = true
      this.notifyExitWaiters()
      return result
    } catch (err) {
      return stopResult({ outcome: 'unknown', scope: 'process', confirmed: false, mechanism: 'process_tree', descendants: 'unknown', detail: redact(err instanceof Error ? err.message : String(err)) })
    } finally {
      this.rejectPendingTurn('session closed before confirmed completion')
      this.hub.unregister(this)
    }
  }

  async waitForExit(timeoutMs = 5_000): Promise<void> {
    await this.waitForExitConfirmed(timeoutMs)
  }

  async waitForExitConfirmed(timeoutMs = 5_000): Promise<boolean> {
    if (this.engineExited) return true
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        const idx = this.exitWaiters.indexOf(wake)
        if (idx >= 0) this.exitWaiters.splice(idx, 1)
        resolve(this.engineExited)
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      const wake = (): void => {
        clearTimeout(timer)
        resolve(this.engineExited)
      }
      this.exitWaiters.push(wake)
    })
  }

  private notifyExitWaiters(): void {
    const list = this.exitWaiters.splice(0)
    for (const wake of list) wake()
  }
}

function toHostMcpAttachState(status: 'not_configured' | 'ready' | 'pending' | 'failed'): HostMcpAttachState | null {
  if (status === 'not_configured') return null
  return status
}

function asFailureKind(value: unknown): EngineFailureKind | null {
  return typeof value === 'string' && (ENGINE_FAILURE_KINDS as readonly string[]).includes(value) ? value as EngineFailureKind : null
}

function toPromptRpcError(runtime: string, err: unknown): Error {
  if (err instanceof AgentInteractionRpcError) {
    const kind = err.failureKind ?? (err.protocolError === 'backpressure' ? 'engine_unavailable' : null)
    return failureError(runtime, err.message, kind, err.retryable ?? false, String(err.rpcCode))
  }
  const msg = redact(err instanceof Error ? err.message : String(err))
  if (err && typeof err === 'object' && (err as { outcomeUnknown?: boolean }).outcomeUnknown) {
    return failureError(runtime, msg, 'result_unknown')
  }
  return failureError(runtime, msg, null)
}
