/**
 * 05D 宿主策略开关（配置位，不改变产品默认值），写法与 host-native-session-policy 相同。
 *
 * - ADE_WORKFLOW_KIT_PLANNING=1 允许计划里出现工作流 Kit 任务（executorId=workflow_kit）：
 *   Manager 预览、Coordinator 预览、确认、Plan Patch 与手工创建都会按目录核对并做静态试算。
 *   其他取值（含未设置）保持默认关闭：这类任务项被拒绝并说明原因，宿主不会把它改写成别的执行方式。
 *   开关只管新提案；已有任务的查询、取消、核账与普通任务的预览、执行、验收都不受影响。
 * - 启动路径没有开关：05D D2 接线之前一律不启动，已确认的工作流任务保持待办。
 */
export const WORKFLOW_KIT_PLANNING_ENV = 'ADE_WORKFLOW_KIT_PLANNING'

export interface WorkflowKitPolicy {
  readonly planning: boolean
}

export function workflowKitPolicy(env: NodeJS.ProcessEnv = process.env): WorkflowKitPolicy {
  return { planning: env[WORKFLOW_KIT_PLANNING_ENV] === '1' }
}
