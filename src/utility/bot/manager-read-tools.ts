/**
 * Manager 只读查询动作的分类执行（SPEC V1.1 §3.3 / §7.6）。
 *
 * 与有副作用的管理动作分开：输入用 management-tools 既有 schema 校验，
 * 执行走同一个 executeManagementTool，返回结果由 manager-turn 回喂下一轮模型。
 */
import {
  MANAGER_READ_TOOL_IDS,
  type ManagerReadCall,
  type ManagerReadReceipt,
  type ManagerReadToolId
} from '../../shared/manager-contracts'
import type { AdeStore } from '../db/store'
import { executeManagementTool, getManagementTool } from './management-tools'

export function isManagerReadToolId(tool: unknown): tool is ManagerReadToolId {
  return typeof tool === 'string' && (MANAGER_READ_TOOL_IDS as readonly string[]).includes(tool)
}

export function executeManagerReadCall(
  store: AdeStore,
  projectId: string,
  call: ManagerReadCall,
  options: { skillsDir?: string } = {}
): ManagerReadReceipt {
  const base = { callId: call.callId, tool: call.tool }
  if (!isManagerReadToolId(call.tool)) {
    return {
      ...base,
      status: 'rejected',
      code: 'MANAGER_READ_TOOL_UNKNOWN',
      reason: `未知的只读查询工具：${String(call.tool)}`
    }
  }
  const definition = getManagementTool(call.tool)
  if (!definition || definition.risk !== 'read') {
    return {
      ...base,
      status: 'rejected',
      code: 'MANAGER_READ_TOOL_UNKNOWN',
      reason: `工具 ${call.tool} 不是可用的只读工具`
    }
  }
  try {
    const outcome = executeManagementTool(call.tool, call.input, {
      store,
      projectId,
      ...(options.skillsDir ? { skillsDir: options.skillsDir } : {})
    })
    if (outcome.ok) {
      return { ...base, status: 'ok', result: outcome.result }
    }
    return {
      ...base,
      status: 'rejected',
      ...(outcome.code ? { code: outcome.code } : {}),
      reason: outcome.error
    }
  } catch (err) {
    return {
      ...base,
      status: 'rejected',
      code: 'MANAGER_READ_TOOL_EXECUTION_FAILED',
      reason: err instanceof Error ? err.message : String(err)
    }
  }
}
