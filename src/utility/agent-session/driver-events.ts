/**
 * 会话驱动发给上层的事件，常驻驱动（ACP、Codex app-server）共用这一组。
 *
 * `status` 是阶段提示（已提交、思考中、输出中），只推给界面、不落库；
 * 其余成员和落库的事件类型一一对应。
 */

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
}

export type DshPermissionDecision =
  | { decision: 'allow'; optionId: string }
  | { decision: 'deny' }
  | null

export type AgentDriverStage = 'submitted' | 'thinking' | 'writing'

export type AgentDriverEvent =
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
