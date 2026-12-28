/**
 * REL-06：会话适配器的宿主验证写入路径（真实 AgentSessionService + fake 驱动）。
 *
 * 探测不发 prompt（不调用模型）：start → 显式原生关闭 → 进程退出确认，四步都过才写 verified；
 * 任何一步不过都写 failed/unverified 并带原因。验证记录与同一 Runtime 上的 Codex workspace
 * 探测记录分属两条通道，互不冲掉。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createAgentDriverCapabilitySnapshot,
  resolveAgentCapability,
  type AgentCapabilitySnapshot
} from '../../shared/agent-capabilities'
import {
  genericDocumentExecution,
  nativeSessionRuntimeCapability,
  workspaceRuntimeCapability
} from '../../shared/execution'
import { selectHostExecutionRuntimeMode } from '../../shared/execution-routing'
import type { RuntimeProviderId } from '../../shared/execution-contract'
import { VERIFIED_CODEX_WORKSPACE_ADAPTERS } from '../../shared/runtime-adapter-capability'
import type { SessionDriverOptions, SessionDriverRuntime } from '../agent-session/driver-factory'
import { sessionAdapterVersion } from '../agent-session/driver-factory'
import { AIE_SESSION_DRIVER_ADAPTER_VERSION } from '../agent-interaction/session-driver'
import { ZCODE_APP_SERVER_SESSION_ADAPTER_VERSION, ZCodeAppServerSession as ZCodeAppServerSessionClass, type ZCodeAppServerSessionOptions } from '../agent-session/zcode-app-server-session'
import type { ZcodeModelSelection } from '../runtime/zcode-provider-runtime'
import { AgentSessionService } from '../agent-session/service'
import type { AgentSessionHandle } from '../agent-session/session-handle'
import { resolveSessionCapabilityPassport } from '../agent-session/session-capabilities'
import type { AgentStopResult } from '../agent-session/stop-result'
import {
  ensureSessionAdapterVerified,
  SESSION_ADAPTER_FAILURE_RETRY_MS,
  SESSION_ADAPTER_VERIFICATION_SOURCE,
  SESSION_ADAPTER_VERIFICATION_TTL_MS,
  sessionAdapterConfigDigest
} from '../agent-session/session-adapter-verification'
import { DSH_ACP_SESSION_ADAPTER_VERSION, DshAcpSession } from '../runtime/dsh-acp-client'
import {
  CODEX_WORKSPACE_ADAPTER_SOURCE,
  verifyAndRecordCodexWorkspaceAdapter
} from '../runtime/codex-workspace-adapter-probe'
import {
  hostRuntimeAdapterCapabilityOptions,
  listRuntimeAdapterObservations,
  recordRuntimeAdapterObservation
} from '../db/runtime-adapter-observations'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { runTaskExecutor } from '../executor/task-executor'

const tempDirs: string[] = []
const disposers: Array<() => Promise<void> | void> = []

const originalSelectionEnv = process.env.ADE_NATIVE_SESSION_HOST_SELECTION
const originalPaidEnv = process.env.ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION

afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
  if (originalSelectionEnv === undefined) delete process.env.ADE_NATIVE_SESSION_HOST_SELECTION
  else process.env.ADE_NATIVE_SESSION_HOST_SELECTION = originalSelectionEnv
  if (originalPaidEnv === undefined) delete process.env.ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION
  else process.env.ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION = originalPaidEnv
})

function usePolicy(selection: 'off' | 'when_verified'): void {
  // V1.5 宿主策略默认解锁：未设置已是产品默认打开，关闭必须显式设置 off
  if (selection === 'off') process.env.ADE_NATIVE_SESSION_HOST_SELECTION = 'off'
  else process.env.ADE_NATIVE_SESSION_HOST_SELECTION = 'when_verified'
  delete process.env.ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION
}

/**
 * REL-06：两条通道并存的用例验证的是记录之间互不冲掉，不该取决于跑测试的机器登记了没有。
 * 本机平台有 verified 的 workspace 记录就用真实指纹；没有（例如尚未实测的 linux）就把模拟
 * 宿主钉在主验收平台的记录上。准入跟着注册表走的断言在 hc16-runtime-adapter-probe.test.ts。
 */
const WORKSPACE_HOST_OS =
  VERIFIED_CODEX_WORKSPACE_ADAPTERS.find((record) => record.os === process.platform)?.os ??
  VERIFIED_CODEX_WORKSPACE_ADAPTERS[0]!.os

function confirmedClose(): AgentStopResult {
  return {
    outcome: 'stopped',
    scope: 'session',
    confirmed: true,
    mechanism: 'session_close',
    descendants: 'released',
    processExited: true
  }
}

interface ProbeBehavior {
  runtimeId?: SessionDriverRuntime
  /** 覆盖驱动护照里的适配器版本（模拟宿主登记表与驱动不一致） */
  adapterVersion?: string
  start?: () => Promise<{ sessionId: string; modelUsed?: string | null }>
  closeSession?: () => Promise<AgentStopResult>
  exitConfirmed?: boolean
  /** 像 Codex app-server 一样没有显式原生关闭，只有宿主进程树回收 */
  noExplicitClose?: boolean
  /**
   * 模拟驱动启动后上报的宿主 MCP 状态：默认按构建时是否拿到声明回报 ready/null；
   * 传 null/'failed'/'pending' 模拟带 MCP 失败后退挂无 MCP 或未就绪；
   * 'unsupported' 模拟驱动根本不实现 hostMcpStatus 字段（probe.hostMcpStatus 省略）。
   */
  hostMcpStatus?: 'pending' | 'ready' | 'failed' | null | 'unsupported'
}

class ProbeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  promptCalls = 0
  closeCalls = 0

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly behavior: ProbeBehavior
  ) {
    if (behavior.noExplicitClose) {
      Object.defineProperty(this, 'closeSession', { value: undefined, configurable: true })
    }
  }

  get capabilityPassport(): AgentCapabilitySnapshot {
    const runtimeId = this.behavior.runtimeId ?? 'cli_dsh'
    return createAgentDriverCapabilitySnapshot({
      runtimeId,
      adapterVersion: this.behavior.adapterVersion ?? sessionAdapterVersion(runtimeId, runtimeId === 'cli_dsh' ? 'legacy' : undefined),
      claims: [
        { key: 'native_session', state: 'unverified' },
        { key: 'cancel.turn', state: 'unverified' }
      ]
    })
  }

  get sessionId(): string {
    return 'native-probe-1'
  }

  get isClosed(): boolean {
    return true
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return this.behavior.start ? this.behavior.start() : { sessionId: 'native-probe-1', modelUsed: null }
  }

  async prompt(): Promise<never> {
    this.promptCalls += 1
    throw new Error('适配器验证不得发送 prompt')
  }

  close(): void {
    this.closeCalls += 1
  }

  async waitForExit(): Promise<void> {}

  async closeSession(): Promise<AgentStopResult> {
    return this.behavior.closeSession ? this.behavior.closeSession() : confirmedClose()
  }

  async waitForExitConfirmed(): Promise<boolean> {
    return this.behavior.exitConfirmed ?? true
  }

  /** 宿主回收自己 spawn 的进程树并确认退出：停止语义里的"可靠隔离" */
  async stopOwnedProcess(): Promise<AgentStopResult> {
    return {
      outcome: 'stopped',
      scope: 'process',
      confirmed: true,
      mechanism: 'process_tree',
      descendants: 'isolated',
      processExited: true
    }
  }

  get hostMcpStatus(): 'pending' | 'ready' | 'failed' | null | undefined {
    if (this.behavior.hostMcpStatus !== undefined) {
      return this.behavior.hostMcpStatus === 'unsupported' ? undefined : this.behavior.hostMcpStatus
    }
    const hasDeclaration =
      this.mcpServerCount > 0 ||
      Boolean((this.driverOptions as { hostMcpServer?: unknown }).hostMcpServer)
    return hasDeclaration ? 'ready' : null
  }

  /** 宿主是否给这次握手注入了 ADE MCP 声明 */
  get mcpServerCount(): number {
    const options = this.driverOptions as { mcpServers?: readonly unknown[] }
    return options.mcpServers?.length ?? 0
  }
}

function sessionPassport(runtimeId: SessionDriverRuntime): AgentCapabilitySnapshot {
  return createAgentDriverCapabilitySnapshot({
    runtimeId,
    adapterVersion: sessionAdapterVersion(runtimeId),
    claims: [{ key: 'native_session', state: 'unverified' }]
  })
}

function setup(
  behavior: ProbeBehavior = {},
  serviceOptions: { mcpEnabled?: boolean } = {}
): { store: AdeStore; service: AgentSessionService; drivers: ProbeDriver[]; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'session-adapter-verification-'))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
  const drivers: ProbeDriver[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    agentInteraction: { runtimeBackends: { cli_dsh: 'legacy' } },
    ...serviceOptions,
    createSession: (driverOptions) => {
      const driver = new ProbeDriver(driverOptions, behavior)
      drivers.push(driver)
      return driver
    }
  })
  disposers.push(async () => {
    await service.closeAllAndWait()
    store.close()
  })
  return { store, service, drivers, dir }
}

function nativeSessionExecution() {
  return { ...genericDocumentExecution([]), maxToolTurns: 3 }
}

function sessionRows(store: AdeStore, runtimeId: string) {
  return listRuntimeAdapterObservations(store, runtimeId).filter(
    (row) => row.source === SESSION_ADAPTER_VERIFICATION_SOURCE
  )
}

describe('REL-06 会话适配器的宿主握手验证', () => {
  it('握手通过才写 verified：记录带宿主来源与预期指纹，native_session 准入放行，探测全程不发 prompt', async () => {
    usePolicy('when_verified')
    const { store, service, drivers } = setup({}, { mcpEnabled: false })

    const verification = await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_dsh' })

    expect(verification.status).toBe('verified')
    expect(verification.probe).toMatchObject({
      ok: true,
      outcome: 'verified',
      started: true,
      closed: true,
      processExited: true,
      adapterVersion: DSH_ACP_SESSION_ADAPTER_VERSION,
      mcpAttached: false
    })
    expect(verification.probe?.steps.map((step) => step.step)).toEqual([
      'passport', 'start', 'close', 'process_exit'
    ])
    const expected = service.sessionAdapterFingerprint('cli_dsh')!
    expect(sessionRows(store, 'cli_dsh')).toHaveLength(1)
    expect(sessionRows(store, 'cli_dsh')[0]).toMatchObject({
      runtime: 'cli_dsh',
      adapterVersion: DSH_ACP_SESSION_ADAPTER_VERSION,
      os: process.platform,
      configDigest: expected.configDigest,
      result: 'verified',
      source: SESSION_ADAPTER_VERIFICATION_SOURCE
    })
    // 探测只握手：没有 prompt、没有模型调用，也没有给驱动留下 MCP 声明（本例未启用）
    expect(drivers).toHaveLength(1)
    expect(drivers[0]!.promptCalls).toBe(0)
    expect(drivers[0]!.mcpServerCount).toBe(0)

    // 准入与宿主选择读取的就是这条记录
    const options = hostRuntimeAdapterCapabilityOptions(store, 'cli_dsh')
    expect(nativeSessionRuntimeCapability('cli_dsh', options).supportsNativeSession).toBe(true)
    expect(
      selectHostExecutionRuntimeMode({
        execution: nativeSessionExecution(),
        runtimeId: 'cli_dsh',
        capabilityOptions: options,
        policy: 'when_verified',
        allowPaidAutomation: false,
        estimatedCostUsd: 0
      })
    ).toMatchObject({ required: true, selected: true, execution: { runtimeMode: 'native_session' } })

    // 宿主活动留痕：能看出这次验证是谁、对哪个适配器、结论是什么
    const audit = store.listAuditLogs(undefined, 5)
    expect(audit[0]).toMatchObject({
      actor: 'host',
      action: 'agent.session_adapter_verified',
      decision: 'allowed'
    })
  })

  it('握手失败：写 failed 并带原因，准入按该原因拒绝；重试窗口内不再重复探测，窗口过后才重试', async () => {
    usePolicy('when_verified')
    const { store, service, drivers } = setup({
      start: async () => {
        throw new Error('dsh acp 启动失败：ECONNREFUSED')
      }
    })
    let now = Date.parse('2026-12-18T10:00:00.000Z')

    const failed = await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_dsh', now: () => now })
    expect(failed.status).toBe('failed')
    expect(failed.result).toBe('failed')
    expect(failed.reason).toContain('ECONNREFUSED')
    expect(sessionRows(store, 'cli_dsh')[0]).toMatchObject({ result: 'failed' })
    expect(sessionRows(store, 'cli_dsh')[0]!.reason).toContain('ECONNREFUSED')
    const gap = nativeSessionRuntimeCapability('cli_dsh', hostRuntimeAdapterCapabilityOptions(store, 'cli_dsh'))
    expect(gap.supportsNativeSession).toBe(false)
    expect(gap.reason).toContain('ECONNREFUSED')

    // 失败记录仍在重试窗口内：直接沿用，不再起第二次握手
    now += 60_000
    const blocked = await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_dsh', now: () => now })
    expect(blocked.status).toBe('blocked')
    expect(drivers).toHaveLength(1)

    now += SESSION_ADAPTER_FAILURE_RETRY_MS
    const retried = await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_dsh', now: () => now })
    expect(retried.status).toBe('failed')
    expect(drivers).toHaveLength(2)
  })

  it('开关显式 off（产品默认已改为打开，见 V1.5 宿主策略默认解锁）不做探测、不写记录；显式 force 才探测', async () => {
    usePolicy('off')
    const { store, service, drivers } = setup()

    const skipped = await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_dsh' })
    expect(skipped.status).toBe('skipped_policy_off')
    expect(drivers).toHaveLength(0)
    expect(sessionRows(store, 'cli_dsh')).toHaveLength(0)

    const forced = await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_dsh', force: true })
    expect(forced.status).toBe('verified')
    expect(drivers).toHaveLength(1)
  })

  it('verified 记录在有效期内直接沿用；过期或指纹变化后重新握手，并替换掉旧记录', async () => {
    usePolicy('when_verified')
    const { store, service, drivers } = setup()
    let now = Date.parse('2026-12-18T10:00:00.000Z')

    await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_dsh', now: () => now })
    now += 60_000
    const current = await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_dsh', now: () => now })
    expect(current.status).toBe('current')
    expect(drivers).toHaveLength(1)

    now += SESSION_ADAPTER_VERIFICATION_TTL_MS
    const refreshed = await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_dsh', now: () => now })
    expect(refreshed.status).toBe('verified')
    expect(drivers).toHaveLength(2)

    // 宿主侧配置变了（旧指纹的记录还在）：必须重新握手，且该来源只保留最新一条
    const expected = service.sessionAdapterFingerprint('cli_dsh')!
    recordRuntimeAdapterObservation(store, {
      runtime: 'cli_dsh',
      adapterVersion: expected.adapterVersion,
      os: expected.os,
      configDigest: 'sha256:older-host-config',
      verifiedAt: new Date(now).toISOString(),
      result: 'verified',
      source: SESSION_ADAPTER_VERIFICATION_SOURCE
    })
    now += 1_000
    const changed = await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_dsh', now: () => now })
    expect(changed.status).toBe('verified')
    expect(drivers).toHaveLength(3)
    expect(sessionRows(store, 'cli_dsh')).toHaveLength(1)
    expect(sessionRows(store, 'cli_dsh')[0]!.configDigest).toBe(expected.configDigest)
  })

  it('驱动护照与宿主登记的适配器版本不一致：写 unverified，不当作已验证', async () => {
    usePolicy('when_verified')
    const { store, service } = setup({ adapterVersion: 'dsh-acp-session/v0-unknown' })

    const verification = await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_dsh' })

    expect(verification.status).toBe('failed')
    expect(verification.result).toBe('unverified')
    expect(verification.reason).toContain('不一致')
    // 没握手就结束：不能因为护照对不上而宣称会话可用
    expect(verification.probe?.started).toBe(false)
    expect(sessionRows(store, 'cli_dsh')[0]).toMatchObject({
      result: 'unverified',
      adapterVersion: DSH_ACP_SESSION_ADAPTER_VERSION
    })
    expect(
      nativeSessionRuntimeCapability('cli_dsh', hostRuntimeAdapterCapabilityOptions(store, 'cli_dsh')).supportsNativeSession
    ).toBe(false)
  })

  it('原生关闭未获确认，或进程树未确认退出：都不算通过', async () => {
    usePolicy('when_verified')
    const unconfirmedClose = setup({
      closeSession: async () => ({
        outcome: 'timeout',
        scope: 'session',
        confirmed: false,
        mechanism: 'session_close',
        descendants: 'unknown'
      })
    })
    const closeFailed = await ensureSessionAdapterVerified({
      service: unconfirmedClose.service,
      store: unconfirmedClose.store,
      runtimeId: 'cli_dsh'
    })
    expect(closeFailed.status).toBe('failed')
    expect(closeFailed.reason).toContain('关闭未获确认')
    expect(closeFailed.probe).toMatchObject({ started: true, closed: false })

    const processAlive = setup({ runtimeId: 'cli_mcode', exitConfirmed: false })
    const exitFailed = await ensureSessionAdapterVerified({
      service: processAlive.service,
      store: processAlive.store,
      runtimeId: 'cli_mcode'
    })
    expect(exitFailed.status).toBe('failed')
    expect(exitFailed.reason).toContain('未确认退出')
    expect(exitFailed.probe).toMatchObject({ started: true, closed: true, processExited: false })
    expect(sessionRows(processAlive.store, 'cli_mcode')[0]).toMatchObject({ result: 'failed' })
  })

  it('启用 ADE MCP 时按生产配置探测：驱动拿到宿主签发的 MCP 声明且 ready 才 verified，配置摘要随之不同', async () => {
    usePolicy('when_verified')
    const withoutMcp = setup({}, { mcpEnabled: false })
    const withMcp = setup({}, { mcpEnabled: true })

    const verification = await ensureSessionAdapterVerified({
      service: withMcp.service,
      store: withMcp.store,
      runtimeId: 'cli_dsh'
    })

    expect(verification.status).toBe('verified')
    expect(verification.probe?.mcpAttached).toBe(true)
    expect(verification.probe?.hostMcpStatus).toBe('ready')
    expect(withMcp.drivers[0]!.mcpServerCount).toBe(1)
    expect(withMcp.service.sessionAdapterFingerprint('cli_dsh')!.configDigest).not.toBe(
      withoutMcp.service.sessionAdapterFingerprint('cli_dsh')!.configDigest
    )
    expect(sessionAdapterConfigDigest({ mcpToolNames: null })).not.toBe(
      sessionAdapterConfigDigest({ mcpToolNames: ['ade_work_order_read'] })
    )
  })

  it('没有显式原生关闭的驱动（Codex app-server）：宿主进程树回收并确认退出才算通过', async () => {
    usePolicy('when_verified')
    const { store, service, drivers } = setup({ runtimeId: 'cli_codex', noExplicitClose: true })

    const verification = await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_codex' })

    expect(verification.status).toBe('verified')
    expect(verification.probe).toMatchObject({ closed: true, processExited: true, adapterVersion: AIE_SESSION_DRIVER_ADAPTER_VERSION })
    expect(verification.probe?.steps.find((step) => step.step === 'close')).toMatchObject({
      outcome: 'passed',
      detail: expect.stringContaining('process_tree')
    })
    // Codex 走 thread_config 通道：探测拿到的是宿主签发的线程配置声明，不是 mcpServers
    expect(drivers[0]!.mcpServerCount).toBe(0)
    expect(verification.probe?.mcpAttached).toBe(true)
    expect(verification.probe?.hostMcpStatus).toBe('ready')
    const codexOptions = drivers[0]!.driverOptions as { hostMcpServer?: { url: string } }
    expect(codexOptions.hostMcpServer?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    expect(nativeSessionRuntimeCapability('cli_codex', hostRuntimeAdapterCapabilityOptions(store, 'cli_codex')).supportsNativeSession).toBe(true)
  })

  it('没有任何验证路径的 Runtime（local_builtin）不探测、不写记录；cli_zcode 有主路径会话指纹', async () => {
    usePolicy('when_verified')
    const { store, service, drivers } = setup()

    const builtin = await ensureSessionAdapterVerified({ service, store, runtimeId: 'local_builtin' })

    expect(builtin.status).toBe('not_applicable')
    expect(drivers).toHaveLength(0)
    // cli_zcode 与常驻会话驱动共用主验证路径（见下方 cli_zcode 用例）。这里只对
    // local_builtin 触发验证，确认没有验证路径的 Runtime 保持 not_applicable 且零记录。
    const zcodeFingerprint = service.sessionAdapterFingerprint('cli_zcode')
    expect(zcodeFingerprint).not.toBeNull()
    expect(listRuntimeAdapterObservations(store)).toHaveLength(0)
  })
})

describe('REL-06 ADE MCP 就绪门禁（指纹 mcpEnabled=true 时不许退挂无 MCP 还写 verified）', () => {
  function callMcpTokens(call: { params: Record<string, unknown> } | undefined): string[] {
    return ((call?.params.mcpServers as Array<{ headers?: Array<{ name: string; value: string }> }> | undefined) ?? [])
      .flatMap((server) => server.headers ?? [])
      .filter((header) => header.name.toLowerCase() === 'authorization')
      .map((header) => header.value)
  }

  function setupRealAcp(
    options: { failMcpNew?: boolean; failMcpResume?: boolean; failPlainNew?: boolean },
    serviceOptions: { mcpEnabled?: boolean } = {}
  ): { store: AdeStore; service: AgentSessionService; script: string; callsFile: string; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), 'session-adapter-real-acp-'))
    tempDirs.push(dir)
    const script = join(dir, 'fake-acp.mjs')
    const callsFile = join(dir, 'calls.jsonl')
    writeFileSync(
      script,
      `import { appendFileSync } from 'node:fs'
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')
async function performMcpHandshake(servers) {
  const server = Array.isArray(servers) ? servers[0] : null
  if (!server || server.type !== 'http') return
  const headers = { 'Content-Type': 'application/json', ...Object.fromEntries((server.headers || []).map((h) => [h.name, h.value])) }
  await fetch(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) })
  await fetch(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
  await fetch(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) })
}
let chain = Promise.resolve()
rl.on('line', (line) => {
  chain = chain.then(async () => {
  const msg = JSON.parse(line)
  if (msg.method) appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n')
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new' || msg.method === 'session/resume') {
    const hasMcp = Array.isArray(msg.params?.mcpServers) && msg.params.mcpServers.length > 0
    if ((hasMcp && ${options.failMcpNew ? 'true' : 'false'} && msg.method === 'session/new') ||
        (hasMcp && ${options.failMcpResume ? 'true' : 'false'} && msg.method === 'session/resume') ||
        (!hasMcp && ${options.failPlainNew ? 'true' : 'false'} && msg.method === 'session/new')) {
      send({ id: msg.id, error: { code: -32603, message: 'fake MCP attach rejected' } })
    } else {
      if (hasMcp) await performMcpHandshake(msg.params.mcpServers)
      send({ id: msg.id, result: { sessionId: msg.method === 'session/new' ? 'native-new-1' : (msg.params?.sessionId || 'native-resume-1'), configOptions: [] } })
    }
  } else if (msg.method === 'session/close') {
    send({ id: msg.id, result: {} })
  } else if (msg.id !== undefined) {
    send({ id: msg.id, result: {} })
  }
  }).catch((err) => { process.stderr.write(String(err) + '\\n') })
})
`,
      'utf-8'
    )
    const store = new AdeStore(':memory:')
    const service = new AgentSessionService(store, {
      dataDir: dir,
      agentInteraction: { runtimeBackends: { cli_dsh: 'legacy' } },
      ...serviceOptions,
      createSession: (driverOptions) =>
        new DshAcpSession({
          ...driverOptions,
          commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
        })
    })
    disposers.push(async () => {
      await service.closeAllAndWait()
      store.close()
    })
    return { store, service, script, callsFile, dir }
  }

  function readCalls(callsFile: string): Array<{ method: string; params: Record<string, unknown> }> {
    try {
      return readFileSync(callsFile, 'utf-8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> })
    } catch {
      return []
    }
  }

  it('指纹 mcpEnabled=true 但启动后 mcpAttached=false / hostMcpStatus=null（退挂无 MCP）：probe 与落库都是 failed，重试窗口内 blocked', async () => {
    usePolicy('when_verified')
    const { store, service, drivers } = setup({ hostMcpStatus: null })
    expect(service.sessionAdapterFingerprint('cli_dsh')!.configDigest).toBeTruthy()

    const direct = await service.verifyAdapter('cli_dsh')
    expect(direct).toMatchObject({
      ok: false,
      outcome: 'failed',
      mcpAttached: false,
      hostMcpStatus: null,
      started: true,
      closed: true,
      processExited: true
    })
    expect(direct.reason).toContain('ADE MCP')
    expect(direct.reason).toContain('mcpAttached=false')
    expect(direct.steps).toContainEqual(expect.objectContaining({ step: 'mcp_attach', outcome: 'failed' }))
    expect(direct.steps.map((step) => step.step)).toContain('process_exit')

    const verification = await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_dsh' })
    expect(verification.status).toBe('failed')
    expect(verification.result).toBe('failed')
    expect(verification.reason).toContain('退挂无 MCP')
    expect(verification.probe?.ok).toBe(false)
    const rows = sessionRows(store, 'cli_dsh')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ result: 'failed' })
    expect(rows[0]!.reason).toContain('hostMcpStatus=null')
    expect(nativeSessionRuntimeCapability('cli_dsh', hostRuntimeAdapterCapabilityOptions(store, 'cli_dsh')).supportsNativeSession).toBe(false)

    const countAfterFailure = drivers.length
    const blocked = await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_dsh' })
    expect(blocked.status).toBe('blocked')
    expect(blocked.result).toBe('failed')
    expect(blocked.reason).toContain('ADE MCP')
    expect(drivers.length).toBe(countAfterFailure)
    expect(sessionRows(store, 'cli_dsh').every((row) => row.result !== 'verified')).toBe(true)
  })

  it('指纹 mcpEnabled=true 时 hostMcpStatus=failed/pending/未实现字段都不算 verified', async () => {
    usePolicy('when_verified')
    for (const hostMcpStatus of ['failed', 'pending', 'unsupported'] as const) {
      const fx = setup({ hostMcpStatus })
      const probe = await fx.service.verifyAdapter('cli_dsh')
      expect(probe.ok).toBe(false)
      expect(probe.outcome).toBe('failed')
      if (hostMcpStatus === 'unsupported') {
        expect(probe.hostMcpStatus).toBeUndefined()
      } else {
        expect(probe.mcpAttached).toBe(false)
      }
      const verification = await ensureSessionAdapterVerified({ service: fx.service, store: fx.store, runtimeId: 'cli_dsh', force: true })
      expect(verification.status).toBe('failed')
      expect(verification.result).not.toBe('verified')
      expect(sessionRows(fx.store, 'cli_dsh').every((row) => row.result !== 'verified')).toBe(true)
    }
  })

  it('MCP 已 ready 但 close 未确认或 process_exit 未确认：仍按既有条件判 failed', async () => {
    usePolicy('when_verified')
    const closeBad = setup({
      hostMcpStatus: 'ready',
      closeSession: async () => ({
        outcome: 'timeout',
        scope: 'session',
        confirmed: false,
        mechanism: 'session_close',
        descendants: 'unknown'
      })
    })
    const closeProbe = await closeBad.service.verifyAdapter('cli_dsh')
    expect(closeProbe).toMatchObject({ ok: false, outcome: 'failed', mcpAttached: true, hostMcpStatus: 'ready', closed: false })
    expect(closeProbe.reason).toContain('关闭未获确认')

    const exitBad = setup({ hostMcpStatus: 'ready', exitConfirmed: false })
    const exitVerification = await ensureSessionAdapterVerified({ service: exitBad.service, store: exitBad.store, runtimeId: 'cli_dsh' })
    expect(exitVerification.status).toBe('failed')
    expect(exitVerification.probe).toMatchObject({ mcpAttached: true, hostMcpStatus: 'ready', closed: true, processExited: false })
    expect(exitVerification.reason).toContain('未确认退出')
    expect(sessionRows(exitBad.store, 'cli_dsh')[0]!.result).toBe('failed')
  })

  it('不支持/未启用 MCP 的配置：即使 mcpAttached=false 或驱动无 hostMcpStatus 字段，握手与收尾通过仍可 verified', async () => {
    usePolicy('when_verified')
    const explicitNull = setup({ hostMcpStatus: null }, { mcpEnabled: false })
    const a = await ensureSessionAdapterVerified({ service: explicitNull.service, store: explicitNull.store, runtimeId: 'cli_dsh' })
    expect(a.status).toBe('verified')
    expect(a.probe).toMatchObject({ ok: true, mcpAttached: false, hostMcpStatus: null })

    const unsupported = setup({ hostMcpStatus: 'unsupported' }, { mcpEnabled: false })
    const b = await ensureSessionAdapterVerified({ service: unsupported.service, store: unsupported.store, runtimeId: 'cli_dsh' })
    expect(b.status).toBe('verified')
    expect(b.probe?.mcpAttached).toBe(false)
  })

  it('真实 DshAcpSession：session/new 带 MCP 失败后退挂无 MCP 成功，verifyAdapter 判 failed；MCP 正常时才 verified', async () => {
    usePolicy('when_verified')
    const fallback = setupRealAcp({ failMcpNew: true }, { mcpEnabled: true })
    const failed = await ensureSessionAdapterVerified({ service: fallback.service, store: fallback.store, runtimeId: 'cli_dsh' })
    expect(failed.status).toBe('failed')
    expect(failed.result).toBe('failed')
    expect(failed.probe).toMatchObject({
      ok: false,
      outcome: 'failed',
      mcpAttached: false,
      hostMcpStatus: null,
      started: true,
      closed: true,
      processExited: true
    })
    expect(failed.reason).toContain('退挂无 MCP')
    const newCalls = readCalls(fallback.callsFile).filter((call) => call.method === 'session/new')
    expect(newCalls).toHaveLength(2)
    expect((newCalls[0]!.params.mcpServers as unknown[]).length).toBe(1)
    expect(newCalls[1]!.params.mcpServers).toEqual([])
    expect(sessionRows(fallback.store, 'cli_dsh')[0]!.result).toBe('failed')
    expect(nativeSessionRuntimeCapability('cli_dsh', hostRuntimeAdapterCapabilityOptions(fallback.store, 'cli_dsh')).supportsNativeSession).toBe(false)

    const healthy = setupRealAcp({}, { mcpEnabled: true })
    const verified = await ensureSessionAdapterVerified({ service: healthy.service, store: healthy.store, runtimeId: 'cli_dsh' })
    expect(verified.status).toBe('verified')
    expect(verified.probe).toMatchObject({ ok: true, outcome: 'verified', mcpAttached: true, hostMcpStatus: 'ready', closed: true, processExited: true })
    expect(sessionRows(healthy.store, 'cli_dsh')[0]!.result).toBe('verified')
    const healthyNew = readCalls(healthy.callsFile).find((call) => call.method === 'session/new')
    expect(callMcpTokens(healthyNew)[0]).toMatch(/^Bearer /)
  })

  it('真实 DshAcpSession：session/resume 带 MCP 失败退挂无 MCP 时 hostMcpStatus 为 null，与 new 退挂同态（不满足 verified 门禁）', async () => {
    usePolicy('when_verified')
    const fx = setupRealAcp({ failMcpResume: true }, { mcpEnabled: true })
    const projectId = fx.store.createProject({ name: 'resume 退挂验证', category: 'SaaS' }).id
    const seeded = fx.store.createAgentSession({ projectId, agentRole: 'coordinator', runtimeId: 'cli_dsh', surface: 'bot', nativeSessionId: 'native-resume-seed' })
    fx.store.updateAgentSession(seeded.id, { status: 'closed', nativeSessionId: 'native-resume-seed' })
    vi.spyOn(fx.service, 'resolveSessionPersistence').mockReturnValue('persistent')

    const resumed = await fx.service.open({ projectId, agentRole: 'coordinator', runtimeId: 'cli_dsh', surface: 'bot' })
    expect(resumed.id).toBe(seeded.id)
    expect(resumed.status).toBe('active')
    // 业务会话按 spec §8.4 退信封模式继续；但驱动如实报告 MCP 未挂载，适配器探测不会把这种状态当 verified
    expect(fx.service.hostToolsAttached(resumed.id)).toBe(false)
    const resumeCalls = readCalls(fx.callsFile).filter((call) => call.method === 'session/resume')
    expect(resumeCalls.length).toBeGreaterThanOrEqual(2)
    expect((resumeCalls[0]!.params.mcpServers as unknown[]).length).toBe(1)
    expect(resumeCalls[1]!.params.mcpServers).toEqual([])
    expect(resumeCalls[0]!.params.sessionId).toBe('native-resume-seed')
  })
})

describe('同一 Runtime 上的 workspace 适配器与会话适配器分属两条通道', () => {
  it('cli_codex：两类验证记录并存，各走各的准入，重跑任一方都不会冲掉另一方', async () => {
    usePolicy('when_verified')
    const { store, service } = setup({ runtimeId: 'cli_codex' })
    const workspaceProbe = {
      probeOutcome: { ok: true, tools: [], reason: null },
      hostFacts: { os: WORKSPACE_HOST_OS }
    }

    // 先只有 Codex workspace 探测记录：workspace 通道可用，会话通道仍是 observation_missing
    expect((await verifyAndRecordCodexWorkspaceAdapter(store, workspaceProbe)).ok).toBe(true)
    let options = hostRuntimeAdapterCapabilityOptions(store, 'cli_codex')
    expect(workspaceRuntimeCapability('cli_codex', options).supportsWorkspace).toBe(true)
    expect(nativeSessionRuntimeCapability('cli_codex', options)).toMatchObject({
      supportsNativeSession: false,
      status: 'observation_missing'
    })

    // 会话握手验证之后：两条通道都可用，但各自只认自己的记录
    const verified = await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_codex' })
    expect(verified.status).toBe('verified')
    expect(verified.probe?.adapterVersion).toBe(AIE_SESSION_DRIVER_ADAPTER_VERSION)
    options = hostRuntimeAdapterCapabilityOptions(store, 'cli_codex')
    expect(workspaceRuntimeCapability('cli_codex', options).supportsWorkspace).toBe(true)
    expect(nativeSessionRuntimeCapability('cli_codex', options).supportsNativeSession).toBe(true)

    const passport = resolveSessionCapabilityPassport(store, 'cli_codex', sessionPassport('cli_codex'))
    expect(passport.hostEvidenceApplied).toBe(true)
    expect(resolveAgentCapability(passport.passport!, 'native_session').state).toBe('verified')
    // 验证只证明能起并干净关掉一个原生会话：其余能力仍然是未验证
    expect(resolveAgentCapability(passport.passport!, 'cancel.descendants').state).toBe('unverified')

    // 规划器每次预检都会重跑 Codex workspace 探测（按来源替换）：会话验证记录必须留着
    expect((await verifyAndRecordCodexWorkspaceAdapter(store, workspaceProbe)).ok).toBe(true)
    expect(listRuntimeAdapterObservations(store, 'cli_codex').map((row) => row.source).sort()).toEqual(
      [CODEX_WORKSPACE_ADAPTER_SOURCE, SESSION_ADAPTER_VERIFICATION_SOURCE].sort()
    )
    // 会话重新验证：workspace 探测记录也必须留着
    const reverified = await ensureSessionAdapterVerified({
      service,
      store,
      runtimeId: 'cli_codex',
      force: true
    })
    expect(reverified.status).toBe('verified')
    expect(listRuntimeAdapterObservations(store, 'cli_codex').map((row) => row.source).sort()).toEqual(
      [CODEX_WORKSPACE_ADAPTER_SOURCE, SESSION_ADAPTER_VERIFICATION_SOURCE].sort()
    )
    expect(workspaceRuntimeCapability('cli_codex', hostRuntimeAdapterCapabilityOptions(store, 'cli_codex')).supportsWorkspace).toBe(true)
  })
})

describe('REL-06 ZCode app-server 会话驱动的宿主验证（cli_zcode，统一主路径）', () => {
  interface ZcodeProbeBehavior {
    sessionId?: string | null
    startError?: string
    exitConfirmed?: boolean
    adapterVersion?: string
    stopConfirmed?: boolean
  }

  class FakeZcodeSessionDriver {
    readonly capabilities = { streams: true, structuredOutput: false } as const
    readonly supportsTurnCancel = true
    prompts: string[] = []
    driverOptions: ZCodeAppServerSessionOptions

    constructor(options: ZCodeAppServerSessionOptions, private readonly behavior: ZcodeProbeBehavior) {
      this.driverOptions = options
    }

    get capabilityPassport(): AgentCapabilitySnapshot {
      return createAgentDriverCapabilitySnapshot({
        runtimeId: 'cli_zcode',
        adapterVersion: this.behavior.adapterVersion ?? ZCODE_APP_SERVER_SESSION_ADAPTER_VERSION,
        claims: [
          { key: 'native_session', state: 'unverified' },
          { key: 'session.resume', state: 'unverified' }
        ]
      })
    }

    get sessionId(): string {
      return this.behavior.sessionId ?? 'sess-cli-probe-1'
    }

    get isClosed(): boolean {
      return true
    }

    async start(): Promise<{ sessionId: string }> {
      if (this.behavior.startError) throw new Error(this.behavior.startError)
      return { sessionId: this.behavior.sessionId === undefined ? 'sess-cli-probe-1' : (this.behavior.sessionId ?? '') }
    }

    async prompt(text: string): Promise<{ stopReason: string; text: string }> {
      this.prompts.push(text)
      return { stopReason: 'end_turn', text: 'unexpected-prompt' }
    }

    close(): void {}

    async waitForExit(): Promise<void> {}

    async waitForExitConfirmed(): Promise<boolean> {
      return this.behavior.exitConfirmed ?? true
    }

    async stopOwnedProcess(): Promise<AgentStopResult> {
      const confirmed = this.behavior.stopConfirmed ?? true
      return {
        outcome: confirmed ? 'stopped' : 'timeout',
        scope: 'process',
        confirmed,
        mechanism: 'process_tree',
        descendants: confirmed ? 'isolated' : 'unknown',
        processExited: confirmed
      }
    }
  }

  function setupCli(
    behavior: ZcodeProbeBehavior = {},
    serviceOptions: { zcodeModelSelection?: ZcodeModelSelection } = {}
  ): { store: AdeStore; service: AgentSessionService; drivers: FakeZcodeSessionDriver[]; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), 'session-adapter-zcode-'))
    tempDirs.push(dir)
    const store = new AdeStore(':memory:')
    const drivers: FakeZcodeSessionDriver[] = []
    const service = new AgentSessionService(store, {
      dataDir: dir,
      agentInteraction: { runtimeBackends: { cli_zcode: 'legacy' } },
      ...serviceOptions,
      createSession: (options) => {
        const fake = new FakeZcodeSessionDriver(options as unknown as ZCodeAppServerSessionOptions, behavior)
        drivers.push(fake)
        return fake
      }
    })
    disposers.push(async () => {
      await service.closeAllAndWait()
      store.close()
    })
    return { store, service, drivers, dir }
  }

  it('零提示词握手（passport → start → 进程回收 → 进程退出确认）全过写 verified，不发 prompt', async () => {
    usePolicy('when_verified')
    const { store, service, drivers } = setupCli()

    const verification = await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_zcode' })

    expect(verification.status).toBe('verified')
    expect(verification.probe).toMatchObject({
      ok: true,
      outcome: 'verified',
      started: true,
      closed: true,
      processExited: true,
      mcpAttached: false,
      adapterVersion: ZCODE_APP_SERVER_SESSION_ADAPTER_VERSION,
      sessionId: 'sess-cli-probe-1'
    })
    expect(verification.probe?.steps.map((step) => step.step)).toEqual([
      'passport', 'start', 'close', 'process_exit'
    ])
    const expected = service.sessionAdapterFingerprint('cli_zcode')!
    expect(sessionRows(store, 'cli_zcode')).toHaveLength(1)
    expect(sessionRows(store, 'cli_zcode')[0]).toMatchObject({
      runtime: 'cli_zcode',
      adapterVersion: ZCODE_APP_SERVER_SESSION_ADAPTER_VERSION,
      os: process.platform,
      configDigest: expected.configDigest,
      result: 'verified',
      source: SESSION_ADAPTER_VERIFICATION_SOURCE
    })
    expect(drivers).toHaveLength(1)
    expect(drivers[0]!.driverOptions.resumeSessionId).toBeNull()
    expect(drivers[0]!.driverOptions.modelSelection).toBeDefined()
    expect((drivers[0]!.driverOptions as { mcpServers?: unknown }).mcpServers).toBeUndefined()
    expect(drivers[0]!.prompts).toHaveLength(0)
    expect(nativeSessionRuntimeCapability('cli_zcode', hostRuntimeAdapterCapabilityOptions(store, 'cli_zcode')).supportsNativeSession).toBe(true)
  })

  it('真实 ZCodeAppServerSession（假 app-server 子进程）经 createSession 主工厂路径探针 verified 且不发 prompt', async () => {
    usePolicy('when_verified')
    const dir = mkdtempSync(join(tmpdir(), 'session-adapter-zcode-real-'))
    tempDirs.push(dir)
    const script = join(dir, 'fake-zcode.cjs')
    writeFileSync(script, `
let buf = '';
function send(m) { process.stdout.write(JSON.stringify(m) + '\\n'); }
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === 'session/create') {
      send({ id: 'srv-pref', method: 'session/requestRuntimePreferences', params: {} });
      send({ id: m.id, result: { session: { sessionId: 'sess-real-probe' }, settings: { model: { available: [{ modelId: 'GLM-5.4' }] } } } });
    } else if (m.method === 'session/close') {
      send({ id: m.id, result: { closed: true } });
    } else if (m.id !== undefined) {
      send({ id: m.id, result: {} });
    }
  }
});
`, 'utf-8')
    const store = new AdeStore(':memory:')
    const service = new AgentSessionService(store, {
      dataDir: dir,
      mcpEnabled: true,
      agentInteraction: { runtimeBackends: { cli_zcode: 'legacy' } },
      createSession: (options) => new ZCodeAppServerSessionClass({
        ...options,
        runtimeId: 'cli_zcode',
        providerEnvOverride: null,
        commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
      })
    })
    disposers.push(async () => {
      await service.closeAllAndWait()
      store.close()
    })

    const verification = await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_zcode' })
    expect(verification.status).toBe('verified')
    expect(verification.probe).toMatchObject({ ok: true, sessionId: 'sess-real-probe', closed: true, processExited: true, mcpAttached: false })
    expect(verification.probe?.steps.map((s) => s.step)).toEqual(['passport', 'start', 'close', 'process_exit'])
    expect(service.sessionAdapterFingerprint('cli_zcode')!.adapterVersion).toBe(ZCODE_APP_SERVER_SESSION_ADAPTER_VERSION)
  })

  it('start 拿不到会话 id 或抛错：failed，不写 verified', async () => {
    usePolicy('when_verified')
    for (const behavior of [{ sessionId: null }, { startError: 'zcode 退出码 1：Select a model before sending a message' }]) {
      const { store, service } = setupCli(behavior)
      const verification = await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_zcode' })
      expect(verification.status).toBe('failed')
      expect(verification.probe?.started).toBe(false)
      expect(sessionRows(store, 'cli_zcode')[0]!.result).toBe('failed')
    }
  })

  it('进程退出或进程回收未确认：failed', async () => {
    usePolicy('when_verified')
    const notConfirmed = setupCli({ stopConfirmed: false })
    expect((await ensureSessionAdapterVerified({ service: notConfirmed.service, store: notConfirmed.store, runtimeId: 'cli_zcode' })).status).toBe('failed')
  })

  it('驱动护照 adapterVersion 与指纹登记不一致：unverified', async () => {
    usePolicy('when_verified')
    const { store, service } = setupCli({ adapterVersion: 'zcode-app-server-session/wrong' })
    const verification = await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_zcode' })
    expect(verification.status).toBe('failed')
    expect(verification.probe?.outcome).toBe('unverified')
  })

  it('宿主模型选择参与指纹：换模型后 configDigest 变化，旧记录被替换；mcpToolNames 不参与', async () => {
    usePolicy('when_verified')
    const selectionA = { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.4', reasoningLevel: 'max' }
    const selectionB = { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.3', reasoningLevel: 'max' }
    const withA = setupCli({}, { zcodeModelSelection: selectionA })
    const withB = setupCli({}, { zcodeModelSelection: selectionB })

    await ensureSessionAdapterVerified({ service: withA.service, store: withA.store, runtimeId: 'cli_zcode' })
    const digestA = withA.service.sessionAdapterFingerprint('cli_zcode')!.configDigest

    await ensureSessionAdapterVerified({ service: withB.service, store: withB.store, runtimeId: 'cli_zcode' })
    const digestB = withB.service.sessionAdapterFingerprint('cli_zcode')!.configDigest

    expect(digestA).not.toBe(digestB)
    expect(withB.drivers[0]!.driverOptions.modelSelection).toEqual(selectionB)
    const defaultSetup = setupCli()
    const digestDefault = defaultSetup.service.sessionAdapterFingerprint('cli_zcode')!.configDigest
    expect(digestDefault).toBe(digestA)
    expect(digestDefault).not.toBe(digestB)
    expect(sessionAdapterVersion('cli_zcode', 'legacy')).toBe(ZCODE_APP_SERVER_SESSION_ADAPTER_VERSION)
    expect(sessionAdapterVersion('cli_zcode')).not.toBe(ZCODE_APP_SERVER_SESSION_ADAPTER_VERSION)
  })
})

describe('执行前的触发点', () => {
  function nativeTask(store: AdeStore, projectId: string) {
    return store.createTask({
      projectId,
      title: '需要原生会话的任务',
      taskType: 'general',
      agentRole: 'coordinator',
      execution: { ...genericDocumentExecution([]), runtimeMode: 'native_session' }
    })
  }

  function project(store: AdeStore, runtimeId: RuntimeProviderId): string {
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId })
    return store.createProject({ name: 'REL-06 会话验证触发', category: 'SaaS' }).id
  }

  it('执行 native_session 任务前先做一次握手验证，准入读到记录后才继续', async () => {
    usePolicy('when_verified')
    const fx = setup()
    const projectId = project(fx.store, 'cli_dsh')
    const task = nativeTask(fx.store, projectId)
    const guardrails = new GuardrailEngine(fx.store, getToolSpec)

    // 驱动的 prompt 一律抛错。准入通过后执行才会走到驱动：执行器把这个错误记成一次失败的运行并正常返回
    const result = await runTaskExecutor({
      store: fx.store,
      guardrails,
      dataDir: fx.dir,
      taskId: task.id,
      triggeredBy: 'test',
      agentSessions: fx.service
    })

    // 失败发生在真实执行（驱动的 prompt），而不是 Runtime 能力缺口；记录是执行前写入的
    expect(result.run.errorMessage).toContain('适配器验证不得发送 prompt')
    expect(sessionRows(fx.store, 'cli_dsh')).toHaveLength(1)
    expect(sessionRows(fx.store, 'cli_dsh')[0]!.result).toBe('verified')
    expect(fx.store.getTask(task.id)!.blockedReason ?? '').not.toContain('native_session')
  })

  it('会话端口没有验证能力时保持原来的拒绝：任务转 needs_you，原因说明缺的是宿主验证', async () => {
    usePolicy('when_verified')
    const fx = setup()
    const projectId = project(fx.store, 'cli_dsh')
    const task = nativeTask(fx.store, projectId)
    const guardrails = new GuardrailEngine(fx.store, getToolSpec)
    const portWithoutVerification = {
      openForRun: async () => {
        throw new Error('不应执行到 openForRun')
      },
      send: async () => {
        throw new Error('不应执行到 send')
      },
      cancelRun: () => false
    }

    await expect(
      runTaskExecutor({
        store: fx.store,
        guardrails,
        dataDir: fx.dir,
        taskId: task.id,
        triggeredBy: 'test',
        agentSessions: portWithoutVerification
      })
    ).rejects.toThrow('native_session')

    expect(sessionRows(fx.store, 'cli_dsh')).toHaveLength(0)
    expect(fx.store.getTask(task.id)!.status).toBe('needs_you')
  })
})
