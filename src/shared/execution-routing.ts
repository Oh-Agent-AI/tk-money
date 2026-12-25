/**
 * REL-06: host-side execution lane selection (pure, fail-closed).
 *
 * The model-facing execution schema can only pick inference/workspace; the host
 * decides whether a task's explicit contract actually needs a resident native
 * session (bounded tool loop / controlled browser research) and may stamp
 * runtimeMode=native_session only when:
 * - the host policy switch allows it (product default `when_verified` since the
 *   V1.5 host policy defaults; an explicit `off` restores the conservative block);
 * - the task is not a paid automation while paid automation is explicitly disabled
 *   (product default allows it since D-03 was closed on 2026-12-25);
 * - the Runtime's host-verified capability passport verifies native_session.
 * When the requirement is present but the capability is unverified the host
 * does not silently fall back to another executor/lane: callers surface the
 * block/reason to the user.
 */
import type { TaskExecution } from './execution-contract'
import {
  nativeSessionRuntimeCapability,
  type NativeSessionRuntimeCapability
} from './execution'
import type { RuntimeAdapterCapabilityOptions } from './runtime-adapter-capability'

export type HostNativeSessionSelectionPolicy = 'off' | 'when_verified'

export interface HostExecutionSelectionInput {
  execution: TaskExecution | null | undefined
  runtimeId: string
  capabilityOptions?: RuntimeAdapterCapabilityOptions
  policy?: HostNativeSessionSelectionPolicy
  /** Paid automation on the native session lane: product default is on (D-03 closed); an explicit host opt-out blocks paid tasks. */
  allowPaidAutomation?: boolean
  estimatedCostUsd?: number
}

export interface HostExecutionSelectionResult {
  execution: TaskExecution | null | undefined
  /** True when the explicit task contract needs a native session lane. */
  required: boolean
  selected: boolean
  reason: string | null
  capability?: NativeSessionRuntimeCapability
}

/**
 * Whether the explicit contract needs a native session: bounded tool budget
 * fields or controlled browser research on the generic agent. Plain text
 * inference tasks stay on the existing one-shot structured CLI path.
 */
export function executionRequiresNativeSession(
  execution: TaskExecution | null | undefined
): boolean {
  if (!execution || execution.mode !== 'agent' || execution.executorId !== 'generic_agent') return false
  if (execution.runtimeMode === 'workspace' || execution.runtimeMode === 'native_session') return false
  if (execution.browserResearch) return true
  const limits = execution as TaskExecution & {
    maxToolTurns?: number
    maxActionsPerTurn?: number
    maxActionsPerRun?: number
  }
  return (
    limits.maxToolTurns !== undefined ||
    limits.maxActionsPerTurn !== undefined ||
    limits.maxActionsPerRun !== undefined
  )
}

export function selectHostExecutionRuntimeMode(
  input: HostExecutionSelectionInput
): HostExecutionSelectionResult {
  const execution = input.execution
  if (!execution) return { execution, required: false, selected: false, reason: null }
  if (execution.runtimeMode === 'native_session') {
    return { execution, required: true, selected: true, reason: null }
  }
  const required = executionRequiresNativeSession(execution)
  if (!required) return { execution, required: false, selected: false, reason: null }
  if (input.policy !== 'when_verified') {
    return {
      execution,
      required,
      selected: false,
      reason: '宿主原生会话选择已被显式关闭（ADE_NATIVE_SESSION_HOST_SELECTION=off）；需要时删除该变量或设为 when_verified'
    }
  }
  const estimatedCostUsd = input.estimatedCostUsd ?? 0
  if (estimatedCostUsd > 0 && input.allowPaidAutomation !== true) {
    return {
      execution,
      required,
      selected: false,
      reason: '付费任务不自动选择 native_session：宿主已显式关闭付费自动化走原生会话车道（ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION=0）；费用门禁与预算授权照常生效'
    }
  }
  const capability = nativeSessionRuntimeCapability(input.runtimeId, input.capabilityOptions ?? {})
  if (!capability.supportsNativeSession) {
    return {
      execution,
      required,
      selected: false,
      reason: capability.reason ?? '能力护照未验证 native_session',
      capability
    }
  }
  return {
    execution: { ...execution, runtimeMode: 'native_session' },
    required: true,
    selected: true,
    reason: null,
    capability
  }
}
