/**
 * 会话驱动发给上层的事件，常驻驱动（ACP、Codex app-server）共用这一组。
 *
 * `status` 是阶段提示（已提交、思考中、输出中），只推给界面、不落库；
 * 其余成员和落库的事件类型一一对应。
 */

import type { DriverPermissionActionBinding } from '../../shared/execution-authorization'

export interface DshPermissionOption {
  optionId: string
  name: string
  kind?: string
}

export interface DshPermissionRequest {
  requestId: number | string
  sessionId: string
  title: string
  toolCallId?: string
  options: DshPermissionOption[]
  /** REL-03: 结构化动作/资源绑定（由协议字段映射；标题不参与授权） */
  binding?: DriverPermissionActionBinding
}

export type DshPermissionDecision =
  | { decision: 'allow'; optionId: string }
  | { decision: 'deny' }
  | null

export type AgentDriverStage = 'submitted' | 'thinking' | 'writing'

/** 驱动事件的回合归属元数据；协议不提供或旧驱动不填时缺省（宿主按 unknown 容错） */
export interface AgentDriverEventMeta {
  /** 宿主通过 AgentPromptOptions.attemptId 下发的本次派发标识，驱动 echoed 回来用于过滤迟到事件 */
  attemptId?: string
  /** 协议原生 turnId（例如 Codex turn/started）；ACP 协议不提供时缺省 */
  turnId?: string
}

export type AgentDriverEvent = (
  | { type: 'text'; text: string }
  | { type: 'thought'; text: string }
  | {
      type: 'tool'
      id: string
      title?: string
      status?: string
      kind?: string
      input?: unknown
      output?: unknown
    }
  | { type: 'plan'; text: string }
  | { type: 'usage'; usage: Record<string, unknown> }
  | { type: 'permission'; request: DshPermissionRequest }
  | { type: 'turn-end'; stopReason: string }
  | { type: 'closed'; error?: string }
  | { type: 'status'; stage: AgentDriverStage }
) &
  AgentDriverEventMeta
