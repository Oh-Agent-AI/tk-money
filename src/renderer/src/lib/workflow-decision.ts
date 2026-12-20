/**
 * 05D D4 复审修正 D4-01：工作流审批确认卡（approvals 里 kind = workflow_decision 的记录）
 * 在渲染层的只读说明。卡上的负载由宿主写入：人选定的动作与最近一次应用到运行的结果。
 */
import type { Approval } from '@shared/contracts'

interface WorkflowDecisionPayload {
  readonly decidedAction?: string
  readonly relay?: { readonly status?: string; readonly reason?: string | null }
}

export interface WorkflowDecisionRelayNote {
  /** 人的决定已经应用（或之前已经应用过）。 */
  readonly applied: boolean
  readonly text: string
}

/**
 * 「人的决定有没有应用到运行」的如实说明。没有应用记录（宿主没装配、或还没有应用）时返回 null：
 * 界面不能把它说成「已放行」。
 */
export function workflowDecisionRelayNote(approval: Approval): WorkflowDecisionRelayNote | null {
  if (approval.kind !== 'workflow_decision') return null
  let payload: WorkflowDecisionPayload | null = null
  try {
    const parsed = JSON.parse(approval.payloadJson) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as WorkflowDecisionPayload
    }
  } catch {
    payload = null
  }
  const relay = payload?.relay
  if (!relay || typeof relay.status !== 'string') return null
  const action = payload?.decidedAction ?? '决定'
  const reason = typeof relay.reason === 'string' && relay.reason ? relay.reason : '原因未知'
  switch (relay.status) {
    case 'accepted':
      return { applied: true, text: `你的决定（${action}）已应用到运行` }
    case 'duplicate':
      return { applied: true, text: `你的这个决定（${action}）之前已经应用过` }
    case 'rejected':
      return { applied: false, text: `决定已记录，但没有应用到运行（${reason}）` }
    default:
      return { applied: false, text: `决定已记录，但没有应用到运行：${reason}` }
  }
}
