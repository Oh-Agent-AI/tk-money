/**
 * REL-06: host-side execution lane selection (pure, fail-closed).
 *
 * The model-facing execution schema can only pick inference/workspace; the host
 * decides whether a task's explicit contract actually needs a resident native
 * session (bounded tool loop / controlled browser research) and may stamp
 * runtimeMode=native_session only when:
 * - the host policy switch is explicitly enabled (default off, conservative);
 * - the task is not a paid automation while D-03 is undecided;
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
  /** D-03 pending: explicit host opt-in is required before selecting native_session for paid tasks. */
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
      reason: '宿主原生会话选择开关未启用（默认保守关闭；需显式设置 ADE_NATIVE_SESSION_HOST_SELECTION=when_verified）'
    }
  }
  const estimatedCostUsd = input.estimatedCostUsd ?? 0
  if (estimatedCostUsd > 0 && input.allowPaidAutomation !== true) {
    return {
      execution,
      required,
      selected: false,
      reason: '付费任务不自动选择 native_session：D-03 预算范围未拍板，付费自动任务保持阻断（需宿主显式放开并重新评审）'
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
