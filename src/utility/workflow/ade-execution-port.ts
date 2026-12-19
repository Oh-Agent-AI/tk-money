/**
 * ADE 执行端口（V1.5-04 增补：委派外部 Agent 执行是一等能力）。
 *
 * 图内的 agent 步骤一律通过这一个端口委派，不直接调用任何具体 Runtime、CLI 或驱动；
 * 具体的适配、Runtime 选择、备用切换与授权核对统一归 ADE（本迭代只定义接口并用模拟实现验证编排语义）。
 * 端口请求是 Task 执行契约的精简版：字段与 kit 的 agent 步骤及 shared/execution-contract.ts 的
 * TaskExecution 一一对应（skills ↔ skillIds、budget ↔ 费用上限、acceptance ↔ acceptanceCriteria），
 * 05 接通 ADE 时按此映射成真实 Task 契约。
 */
import type { KitAgentRuntime, SchemaRef } from '../../shared/workflow/kit-contract'

export interface AgentDelegationRequest {
  readonly projectId: string
  /** 承载本次运行的 Task 引用；04 的独立实验里由运行入口生成稳定占位标识。 */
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
}

export interface AgentDelegationResult {
  /** 执行引用（ADE 侧的执行标识），图内保存引用即可追溯。 */
  readonly executionRef: string
  /** 按步骤输出端口组织的返回值；单端口步骤允许直接返回值本身。 */
  readonly output: unknown
  /** 产物引用；04 的模拟实现允许为空。 */
  readonly artifacts?: ReadonlyArray<Record<string, unknown>>
}

/** ADE 执行端口：唯一的 agent 委派出口。实现方负责记录请求、核对授权与注入故障（测试模拟）。 */
export interface AdeExecutionPort {
  executeAgent(request: AgentDelegationRequest): Promise<AgentDelegationResult> | AgentDelegationResult
}
