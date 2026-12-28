/**
 * V1.5 宿主策略默认解锁（规格 docs/TK_MONEY_V1.5_HOST_POLICY_DEFAULTS_SPEC_V0.1.md §3）。
 *
 * - A 默认值：三个工作流 Kit 开关与原生会话选择策略未设置时为开；显式 0 / off 仍可关；
 *   回合额度 8 / 12 / 240 秒、长跑总额 3 倍、事件租约 10 分钟。
 * - B 指纹与重新握手：工具开关改变会话适配器指纹；旧摘要的已验证记录不算当前；
 *   规划预检、执行前、打开交互会话前三个入口自动按新指纹重新握手（桩驱动，零真实调用）。
 * - C 工作流 Kit：默认开时规划 / 启动 / 工具面可用；显式 0 时回到改动前行为；授权清单门不变。
 * - D 额度与租约：默认数字、12 个动作耗尽的停因、「墙钟 + 单次超时 < 租约」不变量、
 *   旧检查点按新总额续算、maxCostUsd 语义。
 * - E 护栏不变：付费车道门、护照 fail-closed、委派费用门禁、显式契约不改写。
 * - F 工单署名：管家建单的提交转换记在管家名下；CEO 手工建单仍是 CEO。
 *
 * 环境变量相关用例全部自带设置与还原；探测一律走桩驱动，不连真实运行时。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WORKFLOW_KIT_PLANNING_ENV, workflowKitPolicy } from '../coordinator/workflow-kit-policy'
import { hostNativeSessionPolicy } from '../coordinator/host-native-session-policy'
import { DEFAULT_MANAGER_TURN_BUDGET } from '../../shared/manager-contracts'
import type { ManagerTurnBudget } from '../../shared/manager-contracts'
import {
  DEFAULT_MANAGER_LONG_RUN_TOTAL_BUDGET,
  managerAttemptBudgetForRemaining,
  managerBudgetToCheckpointBudget
} from '../bot/manager-longrun'
import { DEFAULT_MANAGER_EVENT_LEASE_MS, DEFAULT_MANAGER_EVENT_MAX_ATTEMPTS } from '../db/manager-events'
import { MANAGER_SESSION_TIMEOUT_MS, MANAGER_TIMEOUT_MS } from '../bot/manager-runtime'
import {
  ensureSessionAdapterVerified,
  freshSessionAdapterVerification,
  SESSION_ADAPTER_VERIFICATION_SOURCE,
  sessionAdapterConfigDigest,
  type SessionAdapterFingerprint
} from '../agent-session/session-adapter-verification'
import { ADE_BOT_TOOL_NAMES, ADE_BOT_WORKFLOW_TOOL_NAMES } from '../mcp/bot-tools'
import { ADE_MCP_TOOL_DEFINITIONS } from '../mcp/ade-mcp-credentials'
import { TEAM_MCP_TOOL_DEFINITIONS } from '../mcp/team-tools'
import { runManagerTurn } from '../bot/manager-turn'
import type { ManagerCallModel } from '../bot/manager-turn'
import {
  saveRunCheckpoint,
  evaluateRunCheckpointResume,
  EMPTY_RUN_CHECKPOINT_USAGE,
  type RunCheckpointBudget,
  type RunCheckpointUsage
} from '../db/run-checkpoints'
import { createManualTask } from '../coordinator/manual-task'
import { PLAN_ISSUE_CODES, validatePlanItem, type PlanItemDraft } from '../coordinator/plan-validation'
import { automaticRunAllowed } from '../bot/task-selection'
import {
  executionRuntimeGapReason,
  genericDocumentExecution,
  parseProposedExecution
} from '../../shared/execution'
import { HOST_SESSION_ADAPTER_VERIFICATION_SOURCE } from '../../shared/runtime-adapter-capability'
import { proposeWorkOrder } from '../bot/operating-tools'
import { createWorkOrderAction } from '../db/work-order-actions'
import { ensureDefaultTeam } from '../db/team-collaboration'
import { getWorkOrder } from '../db/work-orders'
import { setTeamWorkMemoryEnabled } from '../db/team-contexts'
import { recordRuntimeAdapterObservation, listRuntimeAdapterObservations } from '../db/runtime-adapter-observations'
import { AdeStore } from '../db/store'
import { AgentSessionService } from '../agent-session/service'
import type { SessionDriverOptions, SessionDriverRuntime } from '../agent-session/driver-factory'
import { sessionAdapterVersion } from '../agent-session/driver-factory'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import {
  createAgentDriverCapabilitySnapshot,
  type AgentCapabilitySnapshot
} from '../../shared/agent-capabilities'
import type { AgentStopResult } from '../agent-session/stop-result'
import type { TurnHandlerDeps } from '../bot/turns'
import type { WorkflowLoopContext } from '../bot/workflow'

const tempDirs: string[] = []
const stores: AdeStore[] = []
const disposers: Array<() => void> = []

const originalPlanning = process.env[WORKFLOW_KIT_PLANNING_ENV]
const originalStart = process.env.ADE_WORKFLOW_KIT_START
const originalTools = process.env.ADE_WORKFLOW_KIT_TOOLS
const originalSelection = process.env.ADE_NATIVE_SESSION_HOST_SELECTION
const originalPaid = process.env.ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

afterEach(() => {
  restoreEnv(WORKFLOW_KIT_PLANNING_ENV, originalPlanning)
  restoreEnv('ADE_WORKFLOW_KIT_START', originalStart)
  restoreEnv('ADE_WORKFLOW_KIT_TOOLS', originalTools)
  restoreEnv('ADE_NATIVE_SESSION_HOST_SELECTION', originalSelection)
  restoreEnv('ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION', originalPaid)
  for (const dispose of disposers.splice(0)) dispose()
  for (const store of stores.splice(0)) store.close()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeStore(): AdeStore {
  const store = new AdeStore(':memory:')
  stores.push(store)
  return store
}

function newProject(store: AdeStore): string {
  return store.createProject({
    name: 'V1.5 宿主策略默认解锁',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  }).id
}

async function waitFor(condition: () => boolean, timeoutMs = 8_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor：条件在超时前未满足')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

// ==================== A. 默认值 ====================

describe('A · 开关读取规则与默认值', () => {
  it('A1 workflowKitPolicy：未设置与空串为开；0 为关；1 为开；未知取值一律按关闭', () => {
    const read = (value: string | undefined): boolean =>
      workflowKitPolicy({ [WORKFLOW_KIT_PLANNING_ENV]: value } as NodeJS.ProcessEnv).planning
    expect(read(undefined)).toBe(true)
    expect(read('')).toBe(true)
    expect(read('1')).toBe(true)
    expect(read('0')).toBe(false)
    expect(read('true')).toBe(false)
    expect(read('yes')).toBe(false)

    // 三个开关彼此独立、同一套读取规则：START=0 关、TOOLS 未设置开
    const policy = workflowKitPolicy({ ADE_WORKFLOW_KIT_START: '0' } as NodeJS.ProcessEnv)
    expect(policy).toEqual({ planning: true, starting: false, tools: true })

    // 产品默认：进程环境里三个变量都未设置时三项全开
    delete process.env[WORKFLOW_KIT_PLANNING_ENV]
    delete process.env.ADE_WORKFLOW_KIT_START
    delete process.env.ADE_WORKFLOW_KIT_TOOLS
    expect(workflowKitPolicy()).toEqual({ planning: true, starting: true, tools: true })
  })

  it('A2 hostNativeSessionPolicy：选择策略未设置与空串按 when_verified、off 与未知值为 off；付费自动化默认开（D-03 已放开）、0 与未知值为关', () => {
    expect(hostNativeSessionPolicy({} as NodeJS.ProcessEnv).selection).toBe('when_verified')
    expect(hostNativeSessionPolicy({ ADE_NATIVE_SESSION_HOST_SELECTION: '' } as NodeJS.ProcessEnv).selection).toBe('when_verified')
    expect(hostNativeSessionPolicy({ ADE_NATIVE_SESSION_HOST_SELECTION: 'when_verified' } as NodeJS.ProcessEnv).selection).toBe('when_verified')
    expect(hostNativeSessionPolicy({ ADE_NATIVE_SESSION_HOST_SELECTION: 'off' } as NodeJS.ProcessEnv).selection).toBe('off')
    expect(hostNativeSessionPolicy({ ADE_NATIVE_SESSION_HOST_SELECTION: '1' } as NodeJS.ProcessEnv).selection).toBe('off')

    // D-03 已放开（用户 2026-12-25）：付费自动化未设置或空串按打开；显式 0 与未知取值按关闭
    expect(hostNativeSessionPolicy({} as NodeJS.ProcessEnv).allowPaidAutomation).toBe(true)
    expect(hostNativeSessionPolicy({ ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION: '' } as NodeJS.ProcessEnv).allowPaidAutomation).toBe(true)
    expect(hostNativeSessionPolicy({ ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION: '1' } as NodeJS.ProcessEnv).allowPaidAutomation).toBe(true)
    expect(hostNativeSessionPolicy({ ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION: '0' } as NodeJS.ProcessEnv).allowPaidAutomation).toBe(false)
    expect(hostNativeSessionPolicy({ ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION: 'yes' } as NodeJS.ProcessEnv).allowPaidAutomation).toBe(false)

    // 产品默认：进程环境未设置时选择策略打开、付费自动化打开
    delete process.env.ADE_NATIVE_SESSION_HOST_SELECTION
    delete process.env.ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION
    expect(hostNativeSessionPolicy()).toEqual({ selection: 'when_verified', allowPaidAutomation: true })
  })

  it('A3 回合额度 8 / 12 / 240 秒 / 费用不设限；长跑总额为 3 倍；事件租约 10 分钟', () => {
    expect(DEFAULT_MANAGER_TURN_BUDGET).toEqual<ManagerTurnBudget>({
      maxModelCalls: 8,
      maxToolActions: 12,
      maxWallClockMs: 240_000,
      maxCostUsd: 0
    })
    expect(DEFAULT_MANAGER_LONG_RUN_TOTAL_BUDGET).toEqual<ManagerTurnBudget>({
      maxModelCalls: 24,
      maxToolActions: 36,
      maxWallClockMs: 720_000,
      maxCostUsd: 0
    })
    expect(DEFAULT_MANAGER_EVENT_LEASE_MS).toBe(600_000)
    // 事件重试次数（3）与回合串行门不随本次调整变化
    expect(DEFAULT_MANAGER_EVENT_MAX_ATTEMPTS).toBe(3)
  })
})

// ==================== B. 指纹与重新握手 ====================

/** 两个 agent 步骤的输出形状不同：按提示词回话（extract 步骤要 facts，compose 步骤要 report）。 */
function stubReply(text: string): AgentPromptResult {
  const body = text.includes('提取事实')
    ? { facts: '样本组共 20 人（材料 A 第 1 页）' }
    : { report: '简报：「样本组共 20 人」，出处见材料 A 第 1 页。' }
  return { stopReason: 'end_turn', text: JSON.stringify(body) }
}

/**
 * 桩驱动：既可作握手探测（护照 + 可靠关闭），也可作真实会话（prompt 回结构化输出）。
 * 探测判据与 rel-06 相同：护照一致 → 关闭确认 → 进程退出确认；mcpEnabled 关闭时不要求 MCP。
 */
class StubDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel = true
  readonly promptCalls: string[] = []
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly behavior: { adapterVersion?: string; passport?: 'cli_dsh' | null } = {}
  ) {}

  get capabilityPassport(): AgentCapabilitySnapshot | undefined {
    // createSession 只拿到 options（ACP 的选项里没有 runtimeId），护照运行时由行为参数给定；
    // 与 rel-06 的 ProbeDriver 同一写法。传 null 表示不声明护照（缺失不算 mismatch，
    // 生产 Codex 驱动在 thread_config 选项里也没有可声明的运行时）。
    const runtimeId = this.behavior.passport === null ? null : (this.behavior.passport ?? 'cli_dsh')
    if (!runtimeId) return undefined
    return createAgentDriverCapabilitySnapshot({
      runtimeId,
      adapterVersion: this.behavior.adapterVersion ?? sessionAdapterVersion(runtimeId),
      claims: [{ key: 'native_session', state: 'unverified' }]
    })
  }

  get sessionId(): string {
    return `stub-${StubDriver.sequence++}`
  }

  get isClosed(): boolean {
    return this.closed
  }

  static sequence = 0

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: 'stub-model' }
  }

  async prompt(text: string, _options?: AgentPromptOptions): Promise<AgentPromptResult> {
    this.promptCalls.push(text)
    return stubReply(text)
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}

  async closeSession(): Promise<AgentStopResult> {
    this.closed = true
    return {
      outcome: 'stopped',
      scope: 'session',
      confirmed: true,
      mechanism: 'session_close',
      descendants: 'released',
      processExited: true
    }
  }

  async waitForExitConfirmed(): Promise<boolean> {
    return true
  }

  async stopOwnedProcess(): Promise<AgentStopResult> {
    this.closed = true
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
    const declared = Boolean((this.driverOptions as { hostMcpServer?: unknown }).hostMcpServer)
      || ((this.driverOptions as { mcpServers?: readonly unknown[] }).mcpServers?.length ?? 0) > 0
    return declared ? 'ready' : null
  }
}

interface SessionFixture {
  readonly store: AdeStore
  readonly projectId: string
  readonly service: AgentSessionService
  readonly drivers: StubDriver[]
  readonly dir: string
  readonly dispose: () => void
}

/**
 * 会话服务夹具：不注入 workflowTools（生产默认按环境变量读）。默认 mcpEnabled 关闭，
 * 让握手探测能被桩驱动判为 verified（探测标准与 rel-06 相同：护照一致 → 关闭确认 →
 * 进程退出确认）；需要核对默认工具面指纹的用例（B1）显式传 mcpEnabled: true。
 */
function sessionFixture(
  behavior: { adapterVersion?: string; passport?: 'cli_dsh' | null } = {},
  options: { mcpEnabled?: boolean } = {}
): SessionFixture {
  const dir = mkdtempSync(join(tmpdir(), 'tk-v15-host-policy-'))
  tempDirs.push(dir)
  const store = makeStore()
  const drivers: StubDriver[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    mcpEnabled: options.mcpEnabled ?? false,
    createSession: (driverOptions) => {
      const driver = new StubDriver(driverOptions, behavior)
      drivers.push(driver)
      return driver
    }
  })
  const projectId = newProject(store)
  disposers.push(() => {
    service.closeAll()
  })
  return { store, projectId, service, drivers, dir, dispose: () => {} }
}

function fingerprintOf(service: AgentSessionService, runtimeId = 'cli_dsh'): SessionAdapterFingerprint {
  const fingerprint = service.sessionAdapterFingerprint(runtimeId)
  if (!fingerprint) throw new Error(`${runtimeId} 不是会话驱动`)
  return fingerprint
}

/** 探测驱动与业务会话驱动都经 createSession 建，用探测专属的日志目录区分。 */
function probeDrivers(fx: SessionFixture): StubDriver[] {
  return fx.drivers.filter((driver) => String(driver.driverOptions.logPath).includes('adapter-verification'))
}

function seedVerification(
  store: AdeStore,
  fingerprint: SessionAdapterFingerprint,
  result: 'verified' | 'failed' = 'verified',
  overrides: { verifiedAt?: Date; configDigest?: string } = {}
): void {
  recordRuntimeAdapterObservation(store, {
    runtime: fingerprint.runtime,
    adapterVersion: fingerprint.adapterVersion,
    os: fingerprint.os,
    configDigest: overrides.configDigest ?? fingerprint.configDigest,
    verifiedAt: (overrides.verifiedAt ?? new Date()).toISOString(),
    result,
    ...(result === 'failed' ? { reason: '测试：握手失败' } : {}),
    source: SESSION_ADAPTER_VERIFICATION_SOURCE
  })
}

function sessionRows(store: AdeStore, runtimeId = 'cli_dsh') {
  return listRuntimeAdapterObservations(store, runtimeId)
    .filter((row) => row.source === SESSION_ADAPTER_VERIFICATION_SOURCE)
}

/** 不含四个 Workflow 工具、但含 G15 团队工具的指纹摘要。 */
function legacyDigest(): string {
  return sessionAdapterConfigDigest({ backend: 'agent-interaction-ts',
    mcpToolNames: [
      ...ADE_MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
      ...ADE_BOT_TOOL_NAMES,
      ...TEAM_MCP_TOOL_DEFINITIONS.map((tool) => tool.name)
    ]
  })
}

describe('B · 指纹与自动重新握手', () => {
  it('B1 默认（工具开关打开）指纹含四个工作流工具与团队工具；显式 0 时与无 Workflow 口径逐字相同', () => {
    delete process.env.ADE_WORKFLOW_KIT_TOOLS
    const on = sessionFixture({}, { mcpEnabled: true })
    const onFingerprint = fingerprintOf(on.service)
    expect(onFingerprint.configDigest).toBe(sessionAdapterConfigDigest({ backend: 'agent-interaction-ts',
      mcpToolNames: [
        ...ADE_MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
        ...ADE_BOT_TOOL_NAMES,
        ...TEAM_MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
        ...ADE_BOT_WORKFLOW_TOOL_NAMES
      ]
    }))

    process.env.ADE_WORKFLOW_KIT_TOOLS = '0'
    const off = sessionFixture({}, { mcpEnabled: true })
    const offFingerprint = fingerprintOf(off.service)
    // 显式关闭：Runtime、适配器版本、OS 与摘要全部与改动前逐字一致（指纹不变）
    expect(offFingerprint.configDigest).toBe(legacyDigest())
    expect(offFingerprint.runtime).toBe(onFingerprint.runtime)
    expect(offFingerprint.adapterVersion).toBe(onFingerprint.adapterVersion)
    expect(offFingerprint.os).toBe(onFingerprint.os)
    expect(offFingerprint.configDigest).not.toBe(onFingerprint.configDigest)
  })

  it('B2 旧摘要的已验证记录在新指纹（默认工具面）下不算当前', () => {
    delete process.env.ADE_WORKFLOW_KIT_TOOLS
    const fx = sessionFixture()
    const fingerprint = fingerprintOf(fx.service)
    seedVerification(fx.store, fingerprint, 'verified', { configDigest: legacyDigest() })

    expect(freshSessionAdapterVerification(fx.store, fingerprint)).toBeNull()
    // 记录本身保留：按旧摘要查仍能查到，只是不再算当前
    expect(sessionRows(fx.store)).toHaveLength(1)
    expect(sessionRows(fx.store)[0]!.configDigest).toBe(legacyDigest())
  })

  it('B3 规划预检：旧摘要记录 + 新指纹 → 自动握手、记录被替换、委派候选不再报 SESSION_ADAPTER_NOT_VERIFIED', async () => {
    const { previewPlanWithRuntime } = await import('../coordinator/planner')
    const { WorkflowAgentDelegationPort } = await import('../executor/workflow-agent-delegation')
    const { DelegationRefusedError } = await import('../workflow/ade-execution-port')
    const { AGENT_SESSION_EXECUTION_CAPABILITY } = await import('../executor/workflow-agent-delegation')
    const { confirmCostAuthorization } = await import('../db/cost-authorization')

    const fx = sessionFixture()
    const fingerprint = fingerprintOf(fx.service)
    seedVerification(fx.store, fingerprint, 'verified', { configDigest: legacyDigest() })
    // 计划由主 Agent 制定：coordinator 绑一个普通 brain CLI；需要原生会话的是 research 的 cli_dsh
    fx.store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_zcode', projectId: fx.projectId })
    fx.store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_dsh', projectId: fx.projectId })
    const task = fx.store.createTask({
      projectId: fx.projectId,
      taskType: 'research',
      title: '委派承载任务',
      description: '重新握手后委派恢复。',
      agentRole: 'research'
    })
    confirmCostAuthorization(fx.store, {
      projectId: fx.projectId,
      billingMode: 'free',
      allowedRuntimeIds: ['cli_dsh'],
      extraSpendCapUsd: 0
    })
    const delegationRequest = (operationKey: string) => ({
      projectId: fx.projectId,
      taskId: task.id,
      workflowRunId: 'wf-run-b3',
      itemId: 'item-b3',
      nodeId: 'step-b3',
      goal: '读输入并返回只读摘要',
      requires: [AGENT_SESSION_EXECUTION_CAPABILITY],
      runtime: 'cli_dsh' as const,
      skills: [],
      acceptance: ['摘要可读'],
      inputs: { topic: 'demo' },
      outputs: { report: 'string' },
      revision: 1,
      operationKey
    })

    // 委派候选此刻按旧摘要判：握手前先如实拒绝
    const port = new WorkflowAgentDelegationPort(fx.store, fx.service, fx.dir)
    let caught: unknown
    try {
      await port.executeAgent(delegationRequest('b3-op:1'))
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DelegationRefusedError)
    expect((caught as { code: string }).code).toBe('SESSION_ADAPTER_NOT_VERIFIED')

    // 规划预检（真实入口 previewPlanWithRuntime）：需要原生会话的任务自动触发握手
    const fakeRunner = (async (req: { zodSchema: { parse: (value: unknown) => unknown } }) => ({
      data: req.zodSchema.parse({
        summary: 'B3 计划',
        items: [{
          key: 'research_1',
          title: '竞品拆解',
          deliverable: '拆解报告',
          description: '拆一条竞品',
          taskType: 'research',
          agentRole: 'research',
          accountTrackId: null,
          skuId: null,
          skills: [],
          estimatedCostUsd: 0,
          requiresHumanConfirm: false,
          humanConfirmNote: null,
          dependsOnKey: null,
          execution: { ...genericDocumentExecution([]), maxToolTurns: 4 }
        }]
      }),
      rawOutput: '',
      modelUsed: 'stub',
      durationMs: 1
    })) as unknown as Parameters<typeof previewPlanWithRuntime>[6]
    const preview = await previewPlanWithRuntime(fx.store, [], fx.projectId, '把这份材料整理成简报', undefined, fx.dir, fakeRunner, fx.service)
    expect(preview.items).toHaveLength(1)

    // 握手真的发生了（探测驱动 +1），记录被替换成新指纹的 verified
    expect(probeDrivers(fx)).toHaveLength(1)
    const rows = sessionRows(fx.store)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ result: 'verified', configDigest: fingerprint.configDigest })
    expect(freshSessionAdapterVerification(fx.store, fingerprint)?.result).toBe('verified')

    // 委派候选恢复：不再报 SESSION_ADAPTER_NOT_VERIFIED，走完端口拿到交付
    const result = await port.executeAgent(delegationRequest('b3-op:2'))
    expect(String((result.output as { report?: string })?.report)).toContain('样本组共 20 人')
    expect(fx.store.listAgentRuns(task.id).length).toBeGreaterThan(0)
  })

  it('B4 执行前复核：旧摘要记录 + 新指纹 → 自动握手并替换记录，任务不再因缺验证被拒', async () => {
    const { runTaskExecutor } = await import('../executor/task-executor')
    const { GuardrailEngine } = await import('../guardrails/guardrail-engine')
    const { getToolSpec } = await import('../tools/tool-registry')

    const fx = sessionFixture()
    const fingerprint = fingerprintOf(fx.service)
    seedVerification(fx.store, fingerprint, 'verified', { configDigest: legacyDigest() })
    fx.store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_dsh', projectId: fx.projectId })
    const task = fx.store.createTask({
      projectId: fx.projectId,
      title: '需要原生会话的任务',
      taskType: 'general',
      agentRole: 'coordinator',
      execution: { ...genericDocumentExecution([]), runtimeMode: 'native_session' }
    })

    const result = await runTaskExecutor({
      store: fx.store,
      guardrails: new GuardrailEngine(fx.store, getToolSpec),
      dataDir: fx.dir,
      taskId: task.id,
      triggeredBy: 'test',
      agentSessions: fx.service
    })
    // 执行前的握手把记录换成新指纹的 verified；执行继续走到桩驱动的 prompt（不再因验证被拒）
    expect(probeDrivers(fx)).toHaveLength(1)
    expect(sessionRows(fx.store)[0]).toMatchObject({ result: 'verified', configDigest: fingerprint.configDigest })
    expect(fx.store.getTask(task.id)!.blockedReason ?? '').not.toContain('native_session')
    expect(result.run.errorMessage ?? '').not.toContain('SESSION_ADAPTER_NOT_VERIFIED')
    expect(fx.drivers.some((driver) => driver.promptCalls.length > 0)).toBe(true)
  })

  it('B5 打开交互会话前：验证不是当前有效 → 握手被触发一次；通过后会话是常驻的', async () => {
    const fx = sessionFixture()
    const fingerprint = fingerprintOf(fx.service)
    seedVerification(fx.store, fingerprint, 'verified', { configDigest: legacyDigest() })
    setTeamWorkMemoryEnabled(fx.store, fx.projectId, true)

    const opened = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'research',
      runtimeId: 'cli_dsh',
      surface: 'panel',
      contextKey: 'b5-ctx'
    })
    // 探测发生且只发生一次；之后是业务会话自己的驱动
    expect(probeDrivers(fx)).toHaveLength(1)
    const rows = sessionRows(fx.store)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ result: 'verified', configDigest: fingerprint.configDigest })
    // 会话驱动收到 persistent：常驻会话恢复，不需要用户去运行时设置里手动点「验证」
    const sessionDriver = fx.drivers[fx.drivers.length - 1]!
    expect((sessionDriver.driverOptions as { sessionPersistence?: string }).sessionPersistence).toBe('persistent')
    expect(fx.service.resolveSessionPersistence(opened)).toBe('persistent')
  })

  it('B6 握手失败 → 临时会话、验证记录里有失败原因；5 分钟内再开会话不重复探测', async () => {
    // 驱动护照声明的适配器版本与宿主登记不一致：握手在护照一步判 failed
    const fx = sessionFixture({ adapterVersion: 'mismatched-adapter/v0' })
    const fingerprint = fingerprintOf(fx.service)
    setTeamWorkMemoryEnabled(fx.store, fx.projectId, true)

    const first = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'research',
      runtimeId: 'cli_dsh',
      surface: 'panel',
      contextKey: 'b6-ctx-1'
    })
    expect(probeDrivers(fx)).toHaveLength(1)
    const rows = sessionRows(fx.store)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.result).not.toBe('verified')
    expect(rows[0]!.reason).toContain('适配器版本')
    // 会话照常打开但退临时：不静默降级也不挡开会话，原因留在验证记录里
    expect(first.status).toBe('active')
    const firstDriver = fx.drivers[fx.drivers.length - 1]!
    expect((firstDriver.driverOptions as { sessionPersistence?: string }).sessionPersistence).toBe('ephemeral')

    // 失败重试窗内再开一个会话：blocked，不再探测
    const second = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'research',
      runtimeId: 'cli_dsh',
      surface: 'panel',
      contextKey: 'b6-ctx-2'
    })
    expect(probeDrivers(fx)).toHaveLength(1)
    const secondDriver = fx.drivers[fx.drivers.length - 1]!
    expect((secondDriver.driverOptions as { sessionPersistence?: string }).sessionPersistence).toBe('ephemeral')
    expect(freshSessionAdapterVerification(fx.store, fingerprint)?.result).not.toBe('verified')
    expect(second.id).not.toBe(first.id)
  })

  it('B7 同指纹并发打开两个会话只握手一次', async () => {
    const fx = sessionFixture()
    setTeamWorkMemoryEnabled(fx.store, fx.projectId, true)
    // 不预置任何记录：两个会话同时发现没有当前验证，只允许一次真实握手
    const [first, second] = await Promise.all([
      fx.service.open({ projectId: fx.projectId, agentRole: 'research', runtimeId: 'cli_dsh', surface: 'panel', contextKey: 'b7-a' }),
      fx.service.open({ projectId: fx.projectId, agentRole: 'research', runtimeId: 'cli_dsh', surface: 'panel', contextKey: 'b7-b' })
    ])
    expect(probeDrivers(fx)).toHaveLength(1)
    expect(sessionRows(fx.store)).toHaveLength(1)
    expect(first.id).not.toBe(second.id)
  })

  it('B8 选择策略显式 off：三个入口都不探测（skipped_policy_off），交互会话按改动前的方式决定模式', async () => {
    process.env.ADE_NATIVE_SESSION_HOST_SELECTION = 'off'
    const fx = sessionFixture({ adapterVersion: 'mismatched-adapter/v0' })
    const fingerprint = fingerprintOf(fx.service)
    seedVerification(fx.store, fingerprint, 'verified', { configDigest: legacyDigest() })
    setTeamWorkMemoryEnabled(fx.store, fx.projectId, true)

    // 入口一：验证模块本身直接 skipped_policy_off，不写任何记录
    const direct = await ensureSessionAdapterVerified({ service: fx.service, store: fx.store, runtimeId: 'cli_dsh' })
    expect(direct.status).toBe('skipped_policy_off')
    expect(probeDrivers(fx)).toHaveLength(0)
    expect(sessionRows(fx.store)).toHaveLength(1)

    // 入口二：执行前复核同样跳过；显式契约的原生会话任务在没有宿主验证记录时按改动前口径被拒
    const noRecord = sessionFixture()
    const { runTaskExecutor } = await import('../executor/task-executor')
    const { GuardrailEngine } = await import('../guardrails/guardrail-engine')
    const { getToolSpec } = await import('../tools/tool-registry')
    noRecord.store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_dsh', projectId: noRecord.projectId })
    const task = noRecord.store.createTask({
      projectId: noRecord.projectId,
      title: '显式契约的原生会话任务',
      taskType: 'general',
      agentRole: 'coordinator',
      execution: { ...genericDocumentExecution([]), runtimeMode: 'native_session' }
    })
    await expect(runTaskExecutor({
      store: noRecord.store,
      guardrails: new GuardrailEngine(noRecord.store, getToolSpec),
      dataDir: noRecord.dir,
      taskId: task.id,
      triggeredBy: 'test',
      agentSessions: noRecord.service
    })).rejects.toThrow('native_session')
    expect(probeDrivers(noRecord)).toHaveLength(0)
    expect(sessionRows(noRecord.store)).toHaveLength(0)
    expect(noRecord.store.getTask(task.id)!.status).toBe('needs_you')

    // 入口三：打开交互会话不探测，持久化按改动前规则判（旧摘要记录不算当前 → ephemeral）
    const opened = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'research',
      runtimeId: 'cli_dsh',
      surface: 'panel',
      contextKey: 'b8-ctx'
    })
    expect(probeDrivers(fx)).toHaveLength(0)
    expect(sessionRows(fx.store)).toHaveLength(1)
    expect(fx.service.resolveSessionPersistence(opened)).toBe('ephemeral')
    const openedDriver = fx.drivers[fx.drivers.length - 1]!
    expect((openedDriver.driverOptions as { sessionPersistence?: string }).sessionPersistence).toBe('ephemeral')
  })
})

// ==================== C. 工作流 Kit ====================

const LITERAL = '材料 A 第 1 页：样本组共 20 人。'

function parsedWorkflowExecution() {
  const parsed = parseProposedExecution({
    mode: 'builtin',
    executorId: 'workflow_kit',
    inputArtifactIds: [],
    expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
    workflow: {
      method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
      bindings: { source: { from: 'literal', value: LITERAL } },
      selectionReason: '用户明确要求复用已验收的双步骤简报流程'
    }
  }, { skillIds: [] })
  if ('error' in parsed) throw new Error(parsed.error)
  return parsed.execution
}

describe('C · 工作流 Kit 三个开关', () => {
  it('C1 规划默认开：含工作流任务项的手工提案通过校验；显式 0 时被拒且文案正确', () => {
    const store = makeStore()
    const projectId = newProject(store)

    // 默认（未设置）：手工创建入口通过校验，任务真的被创建
    delete process.env[WORKFLOW_KIT_PLANNING_ENV]
    const created = createManualTask(store, {
      projectId,
      title: '材料简报',
      agentRole: 'research',
      taskType: 'research',
      accountTrackId: null,
      skuId: null,
      skills: [],
      execution: parsedWorkflowExecution()
    }, { skills: [] })
    expect(created.execution?.executorId).toBe('workflow_kit')
    expect(store.getTask(created.id)?.status).toBe('todo')

    // 显式 0：同一份提案被拒，拒因带开关名与改写禁令
    process.env[WORKFLOW_KIT_PLANNING_ENV] = '0'
    let issues: Array<{ code: string; reason: string }> = []
    try {
      createManualTask(store, {
        projectId,
        title: '材料简报 2',
        agentRole: 'research',
        taskType: 'research',
        accountTrackId: null,
        skuId: null,
        skills: [],
        execution: parsedWorkflowExecution()
      }, { skills: [] })
      throw new Error('显式 0 时应当被拒')
    } catch (error) {
      issues = ((error as { issues?: Array<{ code: string; reason: string }> }).issues ?? [])
    }
    expect(issues.map(({ code }) => code)).toEqual([PLAN_ISSUE_CODES.WORKFLOW_KIT_DISABLED])
    expect(issues[0]!.reason).toContain(WORKFLOW_KIT_PLANNING_ENV)
    expect(issues[0]!.reason).toContain('不会把工作流任务改写成其他执行方式')
    // 拒绝的提案零副作用：库里只有默认开时创建的那一项
    expect(store.listTasks(projectId).filter((task) => task.execution?.executorId === 'workflow_kit')).toHaveLength(1)
  })

  it('C2 启动默认开：已确认的工作流任务可以启动并登记运行；显式 0 时不启动、只发说明卡', async () => {
    const { startWorkflowTask, workflowAuthorityFor } = await import('../executor/workflow-start')
    const { runWorkflowLoop } = await import('../bot/workflow')
    const { listWorkflowRuns, workflowRunBatchStatus } = await import('../db/workflow-runs')
    const { confirmCostAuthorization } = await import('../db/cost-authorization')
    const { ExecutorRegistry } = await import('../../shared/workflow/executor-registry')
    const { disposeProjectWorkflowHost } = await import('../executor/workflow-host')
    const { GuardrailEngine } = await import('../guardrails/guardrail-engine')
    const { getToolSpec } = await import('../tools/tool-registry')

    const build = (): SessionFixture & { deps: Parameters<typeof startWorkflowTask>[2] } => {
      // cli_codex 走 Codex thread_config 选项（没有 runtimeId），桩不声明护照，与生产驱动一致
      const fx = sessionFixture({ passport: null })
      const fingerprint = fingerprintOf(fx.service, 'cli_codex')
      seedVerification(fx.store, fingerprint)
      confirmCostAuthorization(fx.store, {
        projectId: fx.projectId,
        billingMode: 'free',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 0
      })
      const deps = {
        registry: new ExecutorRegistry(),
        sessions: fx.service,
        dataDir: fx.dir,
        authorityFor: (projectId: string) => workflowAuthorityFor(fx.store, projectId)
      }
      return { ...fx, deps }
    }
    const workflowTask = (fx: SessionFixture, title: string) =>
      fx.store.createTask({
        projectId: fx.projectId,
        title,
        taskType: 'general',
        agentRole: 'research',
        execution: parsedWorkflowExecution()
      })
    const needsYouCards = (fx: SessionFixture, taskId: string) =>
      fx.store.listBotMessages(fx.projectId)
        .filter(({ kind, taskId: owner }) => kind === 'needs_you' && owner === taskId)
    const allPrompts = (fx: SessionFixture) => fx.drivers.flatMap((driver) => driver.promptCalls)

    // 默认（未设置）：启动真的发生——认领任务、登记运行、后台跑完并交付
    delete process.env.ADE_WORKFLOW_KIT_START
    const on = build()
    try {
      const task = workflowTask(on, '默认启动')
      const outcome = startWorkflowTask(on.store, task.id, on.deps)
      expect(outcome).toMatchObject({ kind: 'workflow_accepted', taskId: task.id, deduplicated: false })
      const accepted = outcome as { kind: 'workflow_accepted'; runId: string }
      expect(on.store.getTask(task.id)?.status).toBe('running')
      const runs = listWorkflowRuns(on.store)
      expect(runs).toHaveLength(1)
      expect(runs[0]).toMatchObject({ taskId: task.id, kitId: 'research-report', kitVersion: '1.0.0' })
      await waitFor(() => workflowRunBatchStatus(on.store, accepted.runId) === 'succeeded')
      // 运行真的调用了模型（双 agent 步骤两段提示词），交付真实落库
      expect(allPrompts(on).length).toBeGreaterThanOrEqual(2)
    } finally {
      disposeProjectWorkflowHost(on.store)
    }

    // 显式 0：不启动、零运行，循环只发一张说明卡且不重复
    process.env.ADE_WORKFLOW_KIT_START = '0'
    const off = build()
    try {
      const task = workflowTask(off, '显式关闭')
      const outcome = startWorkflowTask(off.store, task.id, off.deps)
      expect(outcome).toMatchObject({ kind: 'rejected', code: 'WORKFLOW_START_DISABLED' })
      if (outcome.kind === 'rejected') {
        expect(outcome.reason).toContain('工作流启动未启用')
        expect(outcome.reason).toContain('ADE_WORKFLOW_KIT_START=1')
      }
      expect(off.store.getTask(task.id)?.status).toBe('todo')
      expect(listWorkflowRuns(off.store)).toHaveLength(0)
      expect(allPrompts(off)).toHaveLength(0)
      expect(needsYouCards(off, task.id)).toHaveLength(0)

      // 项目循环：宿主装配了依赖但开关没开，同一张说明卡只发一次，不重复刷屏
      const ctx: WorkflowLoopContext = {
        store: off.store,
        guardrails: new GuardrailEngine(off.store, getToolSpec),
        dataDir: off.dir,
        projectId: off.projectId,
        runTask: async () => {
          throw new Error('测试里没有需要通用执行器认领的任务')
        },
        isCancelled: () => false,
        failureCounts: new Map(),
        startWorkflow: (taskId) => startWorkflowTask(off.store, taskId, off.deps)
      }
      await runWorkflowLoop(ctx)
      await runWorkflowLoop(ctx)
      expect(needsYouCards(off, task.id)).toHaveLength(1)
      expect(needsYouCards(off, task.id)[0]!.text).toContain('工作流启动未启用')
    } finally {
      disposeProjectWorkflowHost(off.store)
    }
  }, 20_000)

  /** 管家动作化的回合依赖桩：与 05D D4 的注册用例同一套写法。 */
  function unusedTurnDeps(store: AdeStore): TurnHandlerDeps {
    return {
      store,
      isPaused: () => false,
      busyReason: () => null,
      postPlanCard: () => {
        throw new Error('不应触达 postPlanCard')
      },
      pauseProject: () => {
        throw new Error('不应触达 pauseProject')
      },
      resumeProject: () => {
        throw new Error('不应触达 resumeProject')
      },
      startGoalPlan: () => {
        throw new Error('不应触达 startGoalPlan')
      }
    }
  }

  it('C3 工具默认开：四个工具在管家对话的工具面且调用可用；显式 0 时不在工具面、调用被拒并写审计', async () => {
    const { AdeMcpHost } = await import('../mcp/ade-mcp-host')
    const { createBotToolHandlers } = await import('../bot/tool-handlers')
    const { createFixtureRegistry } = await import('./helpers/workflow-kit-fixture')

    const build = () => {
      const dir = mkdtempSync(join(tmpdir(), 'tk-v15-host-c3-'))
      tempDirs.push(dir)
      const store = makeStore()
      const service = new AgentSessionService(store, { dataDir: dir, mcpEnabled: false })
      disposers.push(() => service.closeAll())
      const project = store.createProject({ name: 'C3 工具面', category: 'SaaS' })
      const deps = {
        registry: createFixtureRegistry({}).registry,
        sessions: service,
        dataDir: dir,
        authorityFor: () => ({ executors: ['shot.plan@1.0.0'], capabilities: ['agent_session_execution'] })
      }
      const handlers = createBotToolHandlers({ store, turnDeps: unusedTurnDeps(store), workflowHostDeps: deps })
      // 生产装配：工具开关按环境变量现读（AgentSessionService 默认注入的那条路径）
      const mcp = new AdeMcpHost({
        store,
        botTools: () => handlers,
        workflowBotTools: () => workflowKitPolicy().tools,
        getSessionState: (sessionId) => {
          const session = store.getAgentSession(sessionId)
          if (!session) return null
          return {
            session,
            activeTurn: { runId: null, aborted: false, turnId: `turn-c3-${Math.random().toString(36).slice(2)}` },
            capabilityPassport: null,
            workspaceRoot: null,
            stopBlocked: false
          }
        }
      })
      disposers.push(() => mcp.close())
      return { store, mcp, projectId: project.id }
    }
    const setupSession = async (fx: ReturnType<typeof build>) => {
      const session = fx.store.createAgentSession({
        projectId: fx.projectId,
        agentRole: 'coordinator',
        runtimeId: 'cli_dsh',
        status: 'active',
        surface: 'bot',
        purpose: 'interactive'
      })
      const config = await fx.mcp.issueSessionConfig(session.id)
      const token = config.headers.find(({ name }) => name.toLowerCase() === 'authorization')!
        .value.replace(/^Bearer\s+/i, '')
      const port = Number(config.url.match(/:(\d+)\/mcp/)![1])
      const rpc = async (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Host: `127.0.0.1:${port}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
        })
        expect(response.status).toBe(200)
        return await response.json() as Record<string, unknown>
      }
      return { rpc }
    }
    const listTools = async (rpc: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>) => {
      const reply = await rpc('tools/list', {})
      const result = reply.result as { tools: Array<{ name: string }> }
      return result.tools.map((tool) => tool.name)
    }
    const callTool = async (rpc: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>) => {
      const reply = await rpc('tools/call', { name: 'ade_workflow_status', arguments: { requestId: 'no-such-run' } })
      const result = reply.result as { content: Array<{ text: string }>; isError?: boolean }
      return { payload: JSON.parse(result.content[0]!.text) as Record<string, unknown>, isError: result.isError === true }
    }

    // 默认（未设置）：四个工具在管家对话的工具面；调用得到真实的工具输出
    delete process.env.ADE_WORKFLOW_KIT_TOOLS
    const on = build()
    const onSession = await setupSession(on)
    const onTools = await listTools(onSession.rpc)
    for (const name of ADE_BOT_WORKFLOW_TOOL_NAMES) {
      expect(onTools, name).toContain(name)
    }
    const called = await callTool(onSession.rpc)
    expect(called.isError).toBe(false)
    // 调用真的路由到了执行器：查无运行按作用域如实回答（不是 authorization_denied）
    expect(called.payload.status).toBe('error')
    expect(String(called.payload.reason)).toContain('没有请求标识为 no-such-run 的运行')

    // 显式 0：四个工具不列出；调用即拒绝并写 blocked 审计
    process.env.ADE_WORKFLOW_KIT_TOOLS = '0'
    const off = build()
    const offSession = await setupSession(off)
    const offTools = await listTools(offSession.rpc)
    for (const name of ADE_BOT_WORKFLOW_TOOL_NAMES) {
      expect(offTools, name).not.toContain(name)
    }
    const denied = await callTool(offSession.rpc)
    expect(denied.isError).toBe(true)
    expect(denied.payload.error).toBe('authorization_denied')
    expect(String(denied.payload.reason)).toContain('ADE_WORKFLOW_KIT_TOOLS')
    const audits = off.store.listAuditLogs(off.projectId, 300)
      .filter((log) => log.eventType === 'execution_authorization' && log.decision === 'blocked')
    expect(audits.some((log) => (log.reason ?? '').includes('ADE_WORKFLOW_KIT_TOOLS'))).toBe(true)
  })

  it('C4 默认开时没有项目授权清单仍不启动：运行在第一个 agent 步骤就被拒，零提示词', async () => {
    const { startWorkflowTask } = await import('../executor/workflow-start')
    const { confirmCostAuthorization } = await import('../db/cost-authorization')
    const { ExecutorRegistry } = await import('../../shared/workflow/executor-registry')
    const { disposeProjectWorkflowHost } = await import('../executor/workflow-host')
    const { workflowRunBatchStatus } = await import('../db/workflow-runs')

    delete process.env.ADE_WORKFLOW_KIT_START
    const fx = sessionFixture({ passport: null })
    const fingerprint = fingerprintOf(fx.service, 'cli_codex')
    seedVerification(fx.store, fingerprint)
    confirmCostAuthorization(fx.store, {
      projectId: fx.projectId,
      billingMode: 'free',
      allowedRuntimeIds: ['cli_codex'],
      extraSpendCapUsd: 0
    })
    const deps = {
      registry: new ExecutorRegistry(),
      sessions: fx.service,
      dataDir: fx.dir,
      // 宿主装配点没有给这个项目任何工作流授权清单
      authorityFor: () => ({ executors: [], capabilities: [] })
    }
    try {
      const task = fx.store.createTask({
        projectId: fx.projectId,
        title: '无授权清单的启动',
        taskType: 'general',
        agentRole: 'research',
        execution: parsedWorkflowExecution()
      })
      const outcome = startWorkflowTask(fx.store, task.id, deps)
      expect(outcome).toMatchObject({ kind: 'workflow_accepted' })
      const accepted = outcome as { kind: 'workflow_accepted'; runId: string }
      await waitFor(() => workflowRunBatchStatus(fx.store, accepted.runId) === 'failed')
      // 授权清单不在能力内的第一个 agent 步骤被拒：没有提示词发出；回写后失败卡写明原因
      expect(fx.drivers.some((driver) => driver.promptCalls.length > 0)).toBe(false)
      const { syncWorkflowRuns } = await import('../bot/workflow-run-sync')
      syncWorkflowRuns({ store: fx.store, projectId: fx.projectId, workflowHostDeps: deps })
      const cards = fx.store.listBotMessages(fx.projectId).filter(({ kind }) => kind === 'needs_you')
      expect(cards.some(({ text }) => text.includes('CAPABILITY_MISSING'))).toBe(true)
    } finally {
      disposeProjectWorkflowHost(fx.store)
    }
  }, 20_000)
})

// ==================== D. 额度与租约 ====================

describe('D · 回合额度与事件租约', () => {
  function setupManager(): { store: AdeStore; projectId: string } {
    const store = makeStore()
    const projectId = newProject(store)
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    return { store, projectId }
  }

  it('D1 默认 12 个工具动作额度耗尽时停止原因归为 tool_actions', async () => {
    const { store, projectId } = setupManager()
    let modelCalls = 0
    const callModel: ManagerCallModel = (input) => {
      modelCalls += 1
      return {
        output: {
          reply: `第 ${input.iteration} 次批量读取`,
          questions: ['还缺哪些指标？'],
          reads: [1, 2].map((offset) => ({
            callId: `q-${input.iteration}-${offset}`,
            tool: 'query_metrics' as const,
            input: { granularity: 'all' as const }
          }))
        },
        costUsd: 0
      }
    }
    const result = await runManagerTurn({
      store,
      projectId,
      text: '读取目标、交付、费用和指标',
      callModel,
      tools: [],
      executeRead: (call) => ({
        callId: call.callId,
        tool: call.tool,
        status: 'ok' as const,
        result: { observed: call.callId }
      })
    })
    expect(modelCalls).toBe(6)
    expect(result.complete).toBe(false)
    expect(result.stopReason).toBe('tool_actions')
    expect(result.stopDetail).toContain('工具动作次数达到上限')
    expect(result.budgetState).toMatchObject({ modelCalls: 6, toolActions: 12 })
    expect(result.readReceipts).toHaveLength(12)
    expect(result.continuation?.reason).toBe('tool_actions')
    expect(result.continuation?.conclusions.join('\n')).toContain('已完成 12 次只读查询')
    expect(result.continuation?.nextSteps.join('\n')).toContain('maxToolActions')
  })

  it('D2 不变量：单回合墙钟上限 + 单次调用超时 < 事件租约', () => {
    // 墙钟上限在两步之间检查，最后一次调用可以在第 239 秒开始再跑满一个超时：
    // 一个回合实际最长约 240 + 60 = 300 秒，租约必须留出余量（改动前 180 秒对 300 秒已经贴死）。
    expect(DEFAULT_MANAGER_TURN_BUDGET.maxWallClockMs + MANAGER_TIMEOUT_MS).toBeLessThan(DEFAULT_MANAGER_EVENT_LEASE_MS)
    expect(DEFAULT_MANAGER_EVENT_LEASE_MS - (DEFAULT_MANAGER_TURN_BUDGET.maxWallClockMs + MANAGER_TIMEOUT_MS))
      .toBeGreaterThanOrEqual(5 * 60_000)
    // 常驻会话车道的单次调用超时放宽后仍须小于事件租约
    expect(MANAGER_SESSION_TIMEOUT_MS).toBeGreaterThan(MANAGER_TIMEOUT_MS)
    expect(DEFAULT_MANAGER_TURN_BUDGET.maxWallClockMs + MANAGER_SESSION_TIMEOUT_MS).toBeLessThan(DEFAULT_MANAGER_EVENT_LEASE_MS)
  })

  it('D3 旧检查点在额度变化后仍可续跑，按新总额计算剩余', () => {
    const store = makeStore()
    const projectId = newProject(store)
    // 旧总额下的检查点：用量按旧单回合上限（4 / 6 / 120 秒）记满一次尝试
    const oldTotal: RunCheckpointBudget = { maxModelCalls: 12, maxToolActions: 18, maxWallClockMs: 360_000, maxCostUsd: 0 }
    const usage: Partial<RunCheckpointUsage> = { ...EMPTY_RUN_CHECKPOINT_USAGE, modelCalls: 4, toolActions: 4, wallClockMs: 120_000 }
    const saved = saveRunCheckpoint(store, {
      projectId,
      scope: 'manager_event',
      scopeKey: 'event-old-budget',
      attemptKey: 'attempt-1',
      usage,
      budget: oldTotal,
      progressEvidence: ['read:q-1'],
      nextAction: '继续读取指标'
    })
    expect(saved.created).toBe(true)
    expect(saved.checkpoint.status).toBe('active')

    // 升级后按新总额评估：旧检查点不被拒绝，剩余按 24 / 36 / 720 秒扣
    const decision = evaluateRunCheckpointResume(saved.checkpoint, {
      nowMs: Date.now(),
      budget: managerBudgetToCheckpointBudget(DEFAULT_MANAGER_LONG_RUN_TOTAL_BUDGET)
    })
    expect(decision.allowed).toBe(true)
    if (decision.allowed) {
      expect(decision.remaining).toEqual({
        modelCalls: 20,
        toolActions: 32,
        wallClockMs: 600_000,
        costUsd: null,
        toolTurns: null,
        actionsPerRun: null
      })
      // 本次尝试的可用额度 = min(新单回合上限, 原授权剩余)
      const attempt = managerAttemptBudgetForRemaining(DEFAULT_MANAGER_TURN_BUDGET, decision.remaining)
      expect(attempt).toEqual<ManagerTurnBudget>({
        maxModelCalls: 8,
        maxToolActions: 12,
        maxWallClockMs: 240_000,
        maxCostUsd: 0
      })
    }
  })

  it('D4 maxCostUsd 为 0 不按费用限制、正数是上限', async () => {
    const { store, projectId } = setupManager()
    let calls = 0
    const callModel = async () => {
      calls += 1
      return {
        output: {
          reply: '继续',
          actions: [{
            actionId: `a-${calls}`,
            targetRef: projectId,
            expectedVersion: 0,
            reason: '推进',
            action: { kind: 'propose_memory' as const, payload: { content: '记忆', rationale: '测试' } }
          }]
        },
        reservedCostUsd: 3
      }
    }
    const run = (maxCostUsd: number) =>
      runManagerTurn({
        store,
        projectId,
        text: '继续推进',
        callModel,
        tools: [{
          kinds: ['propose_memory'],
          execute: (envelope) => ({ actionId: envelope.actionId, status: 'applied' as const })
        }],
        budget: { ...DEFAULT_MANAGER_TURN_BUDGET, maxCostUsd }
      })
    const capped = await run(3)
    expect(capped.budgetState).toMatchObject({ modelCalls: 1, reservedCostUsd: 3, costUsd: null })
    expect(capped.stopReason).toBe('cost')
    expect(capped.continuation?.reason).toBe('cost')

    const unlimited = await run(0)
    expect(unlimited.budgetState.modelCalls).toBeGreaterThan(1)
    expect(unlimited.stopReason).not.toBe('cost')
  })
})

// ==================== E. 护栏不变 ====================

describe('E · 护栏不变（只加用例，不改门禁）', () => {
  function nativeDraft(overrides: Partial<PlanItemDraft> = {}): PlanItemDraft {
    return {
      key: 'native-task',
      title: '需要多轮工具的原生任务',
      taskType: 'general',
      agentRole: 'coordinator',
      accountTrackId: null,
      skuId: null,
      skills: [],
      estimatedCostUsd: 0,
      requiresHumanConfirm: false,
      execution: { ...genericDocumentExecution([]), maxToolTurns: 3 },
      ...overrides
    }
  }

  function planStore(): { store: AdeStore; projectId: string } {
    const store = makeStore()
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_dsh' })
    const projectId = newProject(store)
    return { store, projectId }
  }

  function seedSessionRecord(store: AdeStore, result: 'verified' | 'failed', digest: string): void {
    recordRuntimeAdapterObservation(store, {
      runtime: 'cli_dsh',
      adapterVersion: sessionAdapterVersion('cli_dsh'),
      os: process.platform,
      configDigest: digest,
      verifiedAt: new Date().toISOString(),
      result,
      ...(result === 'failed' ? { reason: '测试：握手失败' } : {}),
      source: HOST_SESSION_ADAPTER_VERIFICATION_SOURCE
    })
  }

  it('E1 付费任务默认可以自动选原生会话车道（D-03 已放开）；显式 0 时仍被拦，护照 fail-closed 不变', () => {
    delete process.env.ADE_NATIVE_SESSION_HOST_SELECTION
    delete process.env.ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION
    try {
      // 护照已验证 + 产品默认：预估费用大于 0 的任务被选上原生会话车道，契约字段原样保留
      const allowed = planStore()
      seedSessionRecord(allowed.store, 'verified', 'sha256:e1-verified-digest')
      const selected = validatePlanItem(
        { store: allowed.store, projectId: allowed.projectId, stage: 'proposal', scope: { accountIds: null, skuIds: null } },
        nativeDraft({ estimatedCostUsd: 2.5 })
      )
      expect(selected.issues).toEqual([])
      expect(selected.item?.execution?.runtimeMode).toBe('native_session')

      // 护照没验证：付费任务照样被拒——放开的是车道选择，不是能力护照
      const unverified = planStore()
      const blocked = validatePlanItem(
        { store: unverified.store, projectId: unverified.projectId, stage: 'proposal', scope: { accountIds: null, skuIds: null } },
        nativeDraft({ estimatedCostUsd: 2.5 })
      )
      expect(blocked.item).toBeNull()
      expect(blocked.issues.map(({ code }) => code)).toContain(PLAN_ISSUE_CODES.RUNTIME_UNAVAILABLE)
      expect(blocked.issues.some(({ reason }) => reason.includes('native_session'))).toBe(true)

      // 显式关闭：即便能力护照已验证，预估费用大于 0 的任务仍被拦下，运行方式不被盖章
      process.env.ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION = '0'
      const off = planStore()
      seedSessionRecord(off.store, 'verified', 'sha256:e1-off-digest')
      const validated = validatePlanItem(
        { store: off.store, projectId: off.projectId, stage: 'proposal', scope: { accountIds: null, skuIds: null } },
        nativeDraft({ estimatedCostUsd: 2.5 })
      )
      expect(validated.issues.map(({ code }) => code)).toContain(PLAN_ISSUE_CODES.RUNTIME_UNAVAILABLE)
      expect(validated.issues.some(({ reason }) => reason.includes('付费任务不自动选择 native_session'))).toBe(true)
      expect(validated.item?.execution?.runtimeMode).toBeUndefined()
    } finally {
      delete process.env.ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION
    }
  })

  it('E2 没有验证记录或护照未验证时原生会话任务被拒，拒因上浮', () => {
    delete process.env.ADE_NATIVE_SESSION_HOST_SELECTION
    const { store, projectId } = planStore()
    // 没有任何宿主验证记录
    const missing = validatePlanItem(
      { store, projectId, stage: 'proposal', scope: { accountIds: null, skuIds: null } },
      nativeDraft()
    )
    expect(missing.item).toBeNull()
    expect(missing.issues.map(({ code }) => code)).toContain(PLAN_ISSUE_CODES.RUNTIME_UNAVAILABLE)
    expect(missing.issues.some(({ reason }) => reason.includes('native_session'))).toBe(true)

    // 有记录但护照没验证 native_session（result=failed）：同样拒绝且原因上浮
    seedSessionRecord(store, 'failed', 'sha256:e2-failed-digest')
    const failed = validatePlanItem(
      { store, projectId, stage: 'proposal', scope: { accountIds: null, skuIds: null } },
      nativeDraft()
    )
    expect(failed.item).toBeNull()
    expect(failed.issues.map(({ code }) => code)).toContain(PLAN_ISSUE_CODES.RUNTIME_UNAVAILABLE)
  })

  it('E3 费用授权已撤销时工作流委派被拒', async () => {
    const { WorkflowAgentDelegationPort } = await import('../executor/workflow-agent-delegation')
    const { DelegationRefusedError } = await import('../workflow/ade-execution-port')
    const { AGENT_SESSION_EXECUTION_CAPABILITY } = await import('../executor/workflow-agent-delegation')
    const { confirmCostAuthorization, revokeCostAuthorization } = await import('../db/cost-authorization')

    const fx = sessionFixture()
    const fingerprint = fingerprintOf(fx.service)
    seedVerification(fx.store, fingerprint)
    const task = fx.store.createTask({
      projectId: fx.projectId,
      taskType: 'research',
      title: '撤权后的委派',
      description: '费用授权撤销后委派必须被拒。',
      agentRole: 'research'
    })
    const port = new WorkflowAgentDelegationPort(fx.store, fx.service, fx.dir)
    confirmCostAuthorization(fx.store, {
      projectId: fx.projectId,
      billingMode: 'free',
      allowedRuntimeIds: ['cli_dsh'],
      extraSpendCapUsd: 0
    })
    revokeCostAuthorization(fx.store, fx.projectId, 'E3：撤销授权')

    let caught: unknown
    try {
      await port.executeAgent({
        projectId: fx.projectId,
        taskId: task.id,
        workflowRunId: 'wf-run-e3',
        itemId: 'item-e3',
        nodeId: 'step-e3',
        goal: '读输入并返回只读摘要',
        requires: [AGENT_SESSION_EXECUTION_CAPABILITY],
        runtime: 'cli_dsh' as const,
        skills: [],
        acceptance: ['摘要可读'],
        inputs: { topic: 'demo' },
        outputs: { report: 'string' },
        revision: 1,
        operationKey: 'e3-op:1'
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(DelegationRefusedError)
    expect((caught as { code: string }).code).toBe('COST_AUTHORIZATION_REVOKED')
    expect(fx.drivers).toHaveLength(0)
    expect(fx.store.listAgentRuns(task.id)).toHaveLength(0)
  })

  it('E4 显式契约要求原生会话而不可用时，不改写成别的执行方式', () => {
    delete process.env.ADE_NATIVE_SESSION_HOST_SELECTION
    const { store, projectId } = planStore()
    const execution = { ...genericDocumentExecution([]), runtimeMode: 'native_session' as const }
    const task = store.createTask({
      projectId,
      title: '显式原生会话契约',
      taskType: 'general',
      agentRole: 'coordinator',
      execution
    })
    const options = { hostObservations: [] }
    const gap = executionRuntimeGapReason(task, 'cli_dsh', options)
    expect(gap).not.toBeNull()
    expect(gap).toContain('native_session')
    // 不能自动改跑别的执行方式：自动运行被拦，执行契约保持显式声明的 runtimeMode
    expect(automaticRunAllowed(store, task)).toBe(false)
    expect(store.getTask(task.id)!.execution?.runtimeMode).toBe('native_session')
  })
})

// ==================== F. 工单署名 ====================

describe('F · 工单提交的署名', () => {
  function workOrderContent(): Record<string, unknown> {
    return {
      title: '指定渠道注册增长',
      planId: null,
      originalRef: { quote: 'CEO：14 天内获得 100 名可归因注册', sourceKind: 'chat' },
      intent: { summary: '指定渠道注册增长', expectedOutcome: '100 名去重注册' },
      constraints: [],
      criteria: [{
        id: 'registered',
        statement: '14 天内获得 100 名可归因注册',
        required: true,
        method: '注册后台去重导出',
        scope: '指定渠道 14 天',
        source: '注册后台',
        target: { kind: 'number', operator: 'gte', value: 100, unit: '人' },
        window: null,
        verifier: 'growth_analyst'
      }],
      deadline: null,
      timezone: 'Asia/Shanghai',
      pendingAuthorizations: [],
      notes: null
    }
  }

  function submitActor(store: AdeStore, orderId: string): string {
    const row = store.db
      .prepare("SELECT actor FROM work_order_transitions WHERE order_id = ? AND action = 'submit' ORDER BY seq DESC LIMIT 1")
      .get(orderId) as { actor: string }
    return row.actor
  }

  it('F1 管家建单的提交转换记录 actor 为 manager；CEO 手工建单仍是 CEO', () => {
    const store = makeStore()
    const projectId = newProject(store)
    const team = ensureDefaultTeam(store, projectId)

    // 管家路径：提交这一步如实记在管家名下（此前缺省落到 CEO）
    const proposed = proposeWorkOrder(store, projectId, { content: workOrderContent() })
    expect(proposed.state).toBe('pending_confirmation')
    expect(submitActor(store, proposed.orderId)).toBe('manager')
    // 确认权仍在 CEO：工单停在待确认，等待人工确认
    expect(getWorkOrder(store, proposed.orderId)?.state).toBe('pending_confirmation')

    // CEO 手工建单（不经过管家工具）：署名不变
    const manual = createWorkOrderAction(store, { projectId, content: workOrderContent() })
    expect(submitActor(store, manual.order.id)).toBe(team.user.id)
  })
})
