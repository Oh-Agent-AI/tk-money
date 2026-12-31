/**
 * ADE 执行端口（V1.5-04 增补：委派外部 Agent 执行是一等能力；V1.5-05A 接通真实执行）。
 *
 * 图内的 agent 步骤一律通过这一个端口委派，不直接调用任何具体 Runtime、CLI 或驱动；
 * 具体的适配、Runtime 选择、备用切换与授权核对统一归 ADE。05A 起由
 * src/utility/executor/workflow-agent-delegation.ts 提供真实实现：按已验证的会话适配器
 * 与项目费用授权选定 Runtime，在归属 Task 名下建一次 agent_runs 子运行并经统一的
 * Agent 会话服务执行；04 的模拟实现继续只实现 executeAgent，新增成员全部可选。
 * 端口请求是 Task 执行契约的精简版：字段与 kit 的 agent 步骤及 shared/execution-contract.ts 的
 * TaskExecution 一一对应（skills ↔ skillIds、budget ↔ 费用上限、acceptance ↔ acceptanceCriteria）。
 */
import type { RuntimeBinding } from '../../shared/contracts'
import type { bindPackModelFormat, loadPackSkill } from './pack-execution'
import type { AuthorSession } from './reviewer-policy'
import type { KitAgentRuntime, SchemaRef } from '../../shared/workflow/kit-contract'

/**
 * 返工上下文（05D D3 复审修正 D3-02）：上一版交付被验收退回之后重新执行时，由宿主附在每一次 agent 委派上。
 * 首次执行不带；带上时它是请求内容的一部分——进请求摘要，端口把它写进发给 Agent 的请求。
 */
export interface AgentReworkContext {
  /** 第几次返工，从 1 起。 */
  readonly attempt: number
  /** 退回意见原文。 */
  readonly feedback: string
  /** 被退回的那次运行的标识；认不出来时为 null。 */
  readonly previousRunId: string | null
  /** 上一版交付：按输出键列出登记过的候选与落库的内容（过长时已截断并注明）。 */
  readonly previous: readonly ReworkPreviousDelivery[]
}

export interface ReworkPreviousDelivery {
  readonly outputKey: string
  readonly artifactId: string
  readonly versionNo: number
  readonly content: string
}

export interface PackAgentRequest {
  readonly skills: readonly ReturnType<typeof loadPackSkill>[]
  readonly format: ReturnType<typeof bindPackModelFormat>
  readonly reviewer?: {
    readonly binding: RuntimeBinding
    readonly author: AuthorSession
    readonly candidateHash: string
    readonly authorReceipt: string
  }
}

export interface AgentDelegationRequest {
  readonly packAgent?: PackAgentRequest
  readonly projectId: string
  /** 承载本次运行的 Task 引用；必须是调用方项目下真实存在、处于可执行状态的已审批 Task。 */
  readonly taskId: string
  readonly workflowRunId: string
  readonly itemId: string
  /** 图节点（Kit 步骤）标识。 */
  readonly nodeId: string
  readonly goal: string
  /** 必需能力；按能力自动选择时以此为准。 */
  readonly requires: readonly string[]
  /**
   * Kit 里的 runtime 选择，原样透传：单个 Runtime ID 表示指定；
   * { preferred, fallback } 表示优先与备用；省略表示按 requires 自动选择。选择与切换不在图内发生。
   */
  readonly runtime?: KitAgentRuntime
  readonly reviewerRole?: 'compliance'
  readonly skills: readonly string[]
  readonly acceptance: readonly string[]
  /** 端口引用解析后的输入值。 */
  readonly inputs: Readonly<Record<string, unknown>>
  /** 期望输出的 Schema 声明。 */
  readonly outputs: Readonly<Record<string, SchemaRef>>
  readonly budget?: number
  readonly timeoutMs?: number
  /** 运行修订号；重试沿用原授权与累计用量，修订号由宿主维护。 */
  readonly revision: number
  /**
   * 协调器的取消信号（05A 增补）：运行被取消时触发，端口据此停止在途调用。
   * 04 的模拟实现与未升级的协调器不传；省略时取消只能经 cancelAgent(executionRef)。
   */
  readonly signal?: AbortSignal
  /**
   * 协调器生成的操作键（05A 增补）：同一逻辑重试复用同一个键。端口用它做费用预留与对账，
   * 保证重试不会重复预占；未提供时端口按同一规则自行推导（见真实实现）。
   */
  readonly operationKey?: string
  /**
   * 提示词发出之前的最后一次前置核对，由调用方提供（复审修正 WF-10）：端口在会话打开之后、
   * 真正发出之前调用它，抛错即视为调用发出之前被拒（释放预占、关闭会话、不发出提示词）。
   * 打开会话要等外部握手，调用方在进入端口之前做过的核对（运行是否已取消、这一步的能力授权
   * 是否还有效）到这时可能已经过期。不认这个字段的端口照旧执行。
   */
  readonly beforeSend?: () => void
  /**
   * 返工上下文（05D D3 复审修正 D3-02）：上一版被退回后重新执行时由协调器附上，首次执行省略。
   * 不认这个字段的端口照旧执行。
   */
  readonly rework?: AgentReworkContext
}

/** 本次委派的用量与费用可知性（REL-07）：未知保持未知，costUsd 为 null，不得填 0。 */
export interface AgentDelegationUsage {
  readonly costStatus: 'known' | 'unknown'
  readonly costUsd: number | null
  readonly model?: string
}

export interface AgentDelegationResult {
  readonly evidence?: Readonly<Record<string, unknown>>
  /** 执行引用（ADE 侧的执行标识），图内保存引用即可追溯。 */
  readonly executionRef: string
  /** 按步骤输出端口组织的返回值；单端口步骤允许直接返回值本身。 */
  readonly output: unknown
  /** 产物引用；04 的模拟实现允许为空。 */
  readonly artifacts?: ReadonlyArray<Record<string, unknown>>
  /** 用量与费用可知性（05A 增补）；实现拿不到用量时省略，视为未知。 */
  readonly usage?: AgentDelegationUsage
}

/** REL-10 的停止处置分类，与 utility/agent-session/stop-result.ts 的口径一致。 */
export type AgentDelegationStopDisposition = 'confirmed' | 'isolated' | 'in_flight' | 'unconfirmed'

/** cancelAgent 的停止报告：处置必须如实；unconfirmed / in_flight 不得报告为已停止。 */
export interface AgentDelegationStopReport {
  readonly executionRef: string
  readonly disposition: AgentDelegationStopDisposition
  readonly detail?: string
}

/** inspectAgent 的执行状态；state 与 agent_runs 的状态口径一致。 */
export interface AgentDelegationInspection {
  readonly executionRef: string
  readonly state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
  /** 执行记录上是否挂着停止结果未核实/在途未结算的阻断（REL-10）。 */
  readonly stopBlocked?: boolean
}

/**
 * 调用发出之前的结构化拒绝：dispatched 恒为 false，code 是稳定的拒绝原因码
 * （费用闸门的拒绝码用 shared/cost-authorization.ts 的 COST_GATE_CODES 原值）。
 * 协调器据此区分「什么都没发生」（可以安全重试/另做决定）与调用发出后的「结果未知」——
 * 调用发出之后的失败必须抛普通错误或 dispatched = true 的错误，不得伪装成拒绝。这是硬约定。
 */
export class DelegationRefusedError extends Error {
  readonly dispatched = false as const
  constructor(
    readonly code: string,
    message: string
  ) {
    // 稳定拒绝码随消息一起暴露（与 manager-cost-gate 的 [CODE] 前缀同口径），便于宿主与对账检索
    super(`[${code}] ${message}`)
    this.name = 'DelegationRefusedError'
  }
}

/** ADE 执行端口：唯一的 agent 委派出口。实现方负责记录请求、核对授权与注入故障（测试模拟）。
 *  cancelAgent / inspectAgent 是 05A 增补的生命周期入口；模拟实现可以不提供。 */
export interface AdeExecutionPort {
  executeAgent(request: AgentDelegationRequest): Promise<AgentDelegationResult> | AgentDelegationResult
  /** 请求停止 executionRef 指向的委派并返回 REL-10 处置；引用不属于本端口时返回 null。 */
  cancelAgent?(executionRef: string, options?: { timeoutMs?: number }): Promise<AgentDelegationStopReport | null>
  /** 查询 executionRef 的执行状态；引用不属于本端口时返回 null。 */
  inspectAgent?(executionRef: string): Promise<AgentDelegationInspection | null>
}
