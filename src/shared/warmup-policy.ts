import type { AgentRole, TaskExecution, TaskType } from './contracts'
import { CHANNEL_ROLES } from './execution'

/**
 * HC-03 / V1.4 R2 §11：养号账号可以读取商品资料、做内部研究或离线草稿，
 * 但不能对外推广或在内容中挂车。这里只看结构化的任务与执行契约，
 * 不从标题、描述或行业词表猜测意图。
 *
 * 对外推广的判定：
 * - publish 任务、渠道角色或 content 任务：对外发布/对外内容；
 * - 任何必需输出是 video / content_package 的任务：会形成可对外发布的成片或内容包；
 * - 内部研究、只读复核或 general 的离线草稿（document/text/structured_data）允许引用 SKU。
 */
export function isWarmupSkuExternalPromotion(input: {
  taskType: TaskType
  agentRole: AgentRole
  execution?: Pick<TaskExecution, 'mode' | 'expectedOutputs'> | null
}): boolean {
  if (input.taskType === 'publish' || input.taskType === 'content' || CHANNEL_ROLES.has(input.agentRole)) {
    return true
  }
  const requiredOutputs = input.execution?.expectedOutputs.filter((output) => output.required) ?? []
  if (requiredOutputs.some((output) => output.kind === 'video' || output.kind === 'content_package')) {
    return true
  }
  return false
}
