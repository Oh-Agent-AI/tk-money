import type { AgentCapabilityState } from '../../shared/agent-capabilities'

/**
 * Cancel Turn / Close Session / Stop Run 的停止结果分类。
 *
 * 口径：
 * - cancelled：只表示根回合收到/完成取消请求，不代表后代已停止；
 * - stopped：宿主已确认执行停止或可靠隔离（原生 session/close 确认或宿主自有进程退出确认）；
 * - timeout：等待停止确认超时，执行是否停止保持未确认；
 * - failed：停止请求被拒绝/明确失败，执行可能仍在继续；
 * - unknown：无法核对停止结果，必须保留待核实状态，不得自动重派或无防护转交资源。
 */
export type AgentStopOutcome = 'stopped' | 'cancelled' | 'timeout' | 'failed' | 'unknown'

/** 停止操作覆盖的范围（不会把根回合取消冒充成整棵会话/子树停止） */
export type AgentStopScope = 'root_turn' | 'session' | 'process'

/** 实际用来确认/尝试停止的机制 */
export type AgentStopMechanism = 'turn_cancel' | 'session_close' | 'process_tree' | 'local_close' | 'none'

/** 后代执行的处理状态；只有协议确认关闭或宿主自有进程树确认退出才标为 released/isolated，不凭 kill/EOF 自报 */
export type AgentStopDescendantState = 'released' | 'isolated' | 'not_verified' | 'unknown'

export type AgentStopStage = 'idle' | 'stopping' | 'stopped' | 'unknown'

export interface AgentStopResult {
  outcome: AgentStopOutcome
  scope: AgentStopScope
  /** 是否已确认停止/隔离；超时、失败、unknown 以及仅收到取消请求都为 false */
  confirmed: boolean
  mechanism: AgentStopMechanism
  descendants: AgentStopDescendantState
  detail?: string
  /** 仅对宿主持有的子进程有意义：进程是否已确认退出 */
  processExited?: boolean
}

export interface AgentStopCapabilities {
  /** 旧驱动自报机械开关，交互式 Cancel Turn 行为保持不变 */
  legacyTurnCancel: boolean
  /** capabilityPassport 的 cancel.turn 解析结果（驱动自报不能变成 verified） */
  cancelTurn: { state: AgentCapabilityState; verified: boolean; reason: string | null }
  /** capabilityPassport 的 cancel.descendants 解析结果 */
  cancelDescendants: { state: AgentCapabilityState; verified: boolean; reason: string | null }
  rootTurnCancelScope: 'root_turn' | 'none'
  /** 只有宿主验证 cancel.descendants 才为 true */
  descendantsStopAvailable: boolean
}

export interface AgentRunStopResult extends AgentStopResult {
  runId: string
  /** 停止阶段的持久诊断口径（stopping 期间不对外宣称已停止） */
  stage: Exclude<AgentStopStage, 'idle'>
  /** 在途动作的结算状态：pending 表示停止请求已发出但回合尚未结算，不虚报回滚 */
  inFlight: 'none' | 'pending' | 'settled'
  capabilities?: AgentStopCapabilities
}

/**
 * 停止结果在资源收口上的四类处置：
 * - confirmed：已确认停止（宿主持有的执行/会话已确认停止），可安全释放与重新派工；
 * - isolated：已可靠隔离（宿主自有进程树确认退出），按隔离范围释放；
 * - in_flight：停止已发出但仍有在途操作未结算（inFlight=pending），不得释放/转交资源或重派；
 * - unconfirmed：停止未知/未确认（timeout/failed/unknown 或后代/机制不足以证明停止），不得释放/转交资源或重派。
 */
export type AgentRunStopDisposition = 'confirmed' | 'isolated' | 'in_flight' | 'unconfirmed'

export type AgentRunStopClassificationInput = Pick<AgentStopResult, 'outcome' | 'confirmed'> &
  Partial<Pick<AgentStopResult, 'scope' | 'mechanism' | 'descendants' | 'processExited'>> & {
    inFlight?: AgentRunStopResult['inFlight']
  }

export function classifyAgentRunStop(result: AgentRunStopClassificationInput): AgentRunStopDisposition {
  if (!result.confirmed || (result.outcome !== 'stopped' && result.outcome !== 'cancelled')) {
    return 'unconfirmed'
  }
  // 停止请求已发出但回合/在途动作尚未结算：即便进程/会话已确认停止，也不能把资源交给下一个 Worker
  if (result.inFlight === 'pending') return 'in_flight'
  if (result.descendants === 'unknown') return 'unconfirmed'
  // 根回合取消只覆盖根回合：没有确认后代已释放时，不能当成整棵执行已停止
  if (
    result.scope === 'root_turn' &&
    result.mechanism === 'turn_cancel' &&
    result.descendants !== 'released'
  ) {
    return 'unconfirmed'
  }
  if (result.mechanism === 'process_tree') {
    if (result.processExited === false) return 'unconfirmed'
    if (result.descendants === 'isolated' || result.descendants === 'released') return 'isolated'
    if (result.processExited === true) return 'isolated'
    return 'unconfirmed'
  }
  // 会话级确认但后代状态未核实：只有本地 close / 无活动执行（none）的既有确认口径可信
  if (
    result.descendants === 'not_verified' &&
    result.mechanism !== 'local_close' &&
    result.mechanism !== 'none'
  ) {
    return 'unconfirmed'
  }
  return 'confirmed'
}

/** 停止结果是否必须阻止释放/转交资源与重新派工（停止未知或在途未结算）。 */
export function mustHoldResourcesForRunStop(result: AgentRunStopClassificationInput): boolean {
  const disposition = classifyAgentRunStop(result)
  return disposition === 'unconfirmed' || disposition === 'in_flight'
}

/** 任务被停止阻断守卫写入的阻塞原因前缀；人工核实并显式对账后才可清除。 */
export const UNRESOLVED_STOP_BLOCK_PREFIXES = ['停止未确认（', '在途操作未结算（'] as const

export function isUnresolvedStopBlockReason(reason: string | null | undefined): boolean {
  const text = reason ?? ''
  return UNRESOLVED_STOP_BLOCK_PREFIXES.some((prefix) => text.startsWith(prefix))
}

export function isConfirmedStop(result: AgentRunStopClassificationInput): boolean {
  const disposition = classifyAgentRunStop(result)
  return disposition === 'confirmed' || disposition === 'isolated'
}

export function createStopTimeoutError(message: string): Error {
  const error = new Error(message)
  error.name = 'TimeoutError'
  return error
}

export function createStopUnknownError(message: string): Error {
  const error = new Error(message)
  error.name = 'StopUnknownError'
  return error
}

export function createStopFailedError(message: string): Error {
  const error = new Error(message)
  error.name = 'StopFailedError'
  return error
}

export function isTimeoutStopError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === 'TimeoutError') return true
  return /timed out|timeout|超时/i.test(error.message)
}

export function isUnknownStopError(error: unknown): boolean {
  return error instanceof Error && error.name === 'StopUnknownError'
}

export function stopResult(partial: Partial<AgentStopResult> & Pick<AgentStopResult, 'outcome' | 'scope' | 'confirmed' | 'mechanism' | 'descendants'>): AgentStopResult {
  return { ...partial }
}
