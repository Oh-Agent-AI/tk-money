/**
 * 05D 宿主策略开关（V1.5 宿主策略默认解锁，规格 docs/TK_MONEY_V1.5_HOST_POLICY_DEFAULTS_SPEC_V0.1.md §2.1）。
 *
 * 产品默认（测试阶段「能力解锁版本」，用户 2026-12-25 拍板）：三个开关未设置或空串时一律按打开处理；
 * 显式设为 `0`（或任何未知取值，未知取值一律按关闭处理）即回到改动前的保守行为，行为逐字一致。
 *
 * - ADE_WORKFLOW_KIT_PLANNING 允许计划里出现工作流 Kit 任务（executorId=workflow_kit）：
 *   Manager 预览、Coordinator 预览、确认、Plan Patch 与手工创建都会按目录核对并做静态试算。
 *   显式关闭时这类任务项被拒绝并说明原因，宿主不会把它改写成别的执行方式。
 *   开关只管新提案；已有任务的查询、取消、核账与普通任务的预览、执行、验收都不受影响。
 * - ADE_WORKFLOW_KIT_START 允许 Project Loop 启动已确认的工作流任务（05D D2）：认领、落启动记录、
 *   经宿主协调器登记运行，然后让出调度槽。显式关闭时已确认的工作流任务
 *   保持待办，Loop 只发一张说明卡。开关只管新启动；已有运行的查询、取消、核账与状态回写不受影响。
 *   两个开关彼此独立：可以只开规划（能确认、不能启动），也可以只开启动（启动此前确认过的任务）。
 * - ADE_WORKFLOW_KIT_TOOLS 把四个 Workflow 管家工具（状态 / 取消 / 决定 / 重试）登记进管家对话
 *   的 MCP 工具面（05D D4）。显式关闭时这四个工具不出现在工具面，
 *   调用即拒绝；已有运行的只读查询、任务级取消与核账走原有路径，不受本开关影响。
 *   它只管管家对话的可见性，与规划 / 启动两个开关互不联动；也不改变旧工具的含义。
 *   工具面变化会改变会话适配器指纹：升级后已验证的 Runtime 记录按新指纹自动重新握手
 * （规划预检、执行前、打开交互会话前，见 session-adapter-verification 的 ensureSessionAdapterVerified）。
 */
import { WORKFLOW_KIT_START_ENV } from '../../shared/execution'

export const WORKFLOW_KIT_PLANNING_ENV = 'ADE_WORKFLOW_KIT_PLANNING'
export { WORKFLOW_KIT_START_ENV }
export const WORKFLOW_KIT_TOOLS_ENV = 'ADE_WORKFLOW_KIT_TOOLS'

export interface WorkflowKitPolicy {
  readonly planning: boolean
  readonly starting: boolean
  readonly tools: boolean
}

/**
 * 读取规则（规格 §2.1）：未设置或空串按打开（产品默认）；`'1'` 打开；其余取值一律按关闭
 * ——显式 `'0'` 与未知取值都回到改动前的保守行为，不做宽松解析。
 */
export function workflowKitPolicy(env: NodeJS.ProcessEnv = process.env): WorkflowKitPolicy {
  return {
    planning: enabledByDefault(env[WORKFLOW_KIT_PLANNING_ENV]),
    starting: enabledByDefault(env[WORKFLOW_KIT_START_ENV]),
    tools: enabledByDefault(env[WORKFLOW_KIT_TOOLS_ENV])
  }
}

/** 未设置或空串 = 产品默认打开；`'1'` 显式打开；其余取值（含 `'0'` 与未知值）一律关闭。 */
export function enabledByDefault(value: string | undefined): boolean {
  if (value === undefined || value === '') return true
  return value === '1'
}
