import type { AgentRole, Task, TaskExecution } from '../../shared/contracts'
import { classifyExecution, type ExecutionDispatch } from '../../shared/execution'
import type {
  MemberRuntimeAvailabilityCheck,
  ResolvedMemberRuntime,
  RuntimeConfigSnapshot
} from '../../shared/member-contracts'
import type { AdeStore } from '../db/store'
import { getTeamMemberRow, resolveTaskAgentMember } from '../db/team-member-lifecycle'
import { resolveMemberRuntime, resolveMemberRuntimeForMember } from './runtime-resolver'

export class TaskRuntimeUnavailable extends Error {
  constructor(readonly runtimeId: string, readonly source: string, message: string) {
    super(message)
  }
}

export interface TaskLikeRuntimeResolutionInput {
  projectId: string
  agentRole: AgentRole
  execution?: TaskExecution | null
  executionContractError?: string | null
  assigneeMemberId?: string | null
  assignee?: string | null
  /** 传入完整 Task 时保留其 id，供成员归属回退读取 tasks.assignee_member_id。 */
  id?: string
  /** 已创建 Run/Session 的快照（第 1 级）；新 Run 领取或计划预检不传。 */
  runSnapshot?: RuntimeConfigSnapshot | null
  dispatch?: ExecutionDispatch
  isRuntimeAvailable?: (runtimeId: string) => MemberRuntimeAvailabilityCheck
}

function resolveMemberIdForTaskLike(
  store: AdeStore,
  input: TaskLikeRuntimeResolutionInput
): string | null {
  const explicitMemberId = input.assigneeMemberId?.trim()
  if (explicitMemberId) {
    const member = getTeamMemberRow(store, input.projectId, explicitMemberId)
    return member && (member.kind === 'agent' || member.kind === 'manager') ? member.id : null
  }
  const taskLike = {
    id: input.id ?? '',
    projectId: input.projectId,
    agentRole: input.agentRole,
    assigneeMemberId: input.assigneeMemberId !== undefined
      ? input.assigneeMemberId
      : (input.id ? undefined : null),
    assignee: input.assignee ?? ''
  } as Task
  return resolveTaskAgentMember(store, taskLike)?.id ?? null
}

/**
 * G14 统一 Runtime 解析入口：预检、规划、复审与执行共用。
 * 第 4/5 级与成员装配保持 resolveTaskRuntime 原有规则：
 * - 无成员时 projectRoleBinding 取项目覆盖后的角色绑定，globalDefault 取纯全局角色绑定；
 * - 有成员时 resolveMemberRuntimeForMember 的 globalDefault 调 getRuntimeBinding(roleKey, projectId)
 *   （该函数自身已回退到全局表），且其 roleKey 来自成员角色而非任务角色，这里不改动这一既有差异。
 */
export function resolveRuntimeForTaskLike(
  store: AdeStore,
  input: TaskLikeRuntimeResolutionInput
) {
  const dispatch = input.dispatch ?? classifyExecution({
    execution: input.execution ?? null,
    executionContractError: input.executionContractError ?? null,
    agentRole: input.agentRole
  })
  const roleBinding = store.getRuntimeBinding(input.agentRole, input.projectId)
  const globalRoleBinding = store.getRuntimeBinding(input.agentRole)
  const isVideoAssembly = dispatch.kind === 'run' && dispatch.executorId === 'video_assembly'
  const isLocalBuiltin = isVideoAssembly || (dispatch.kind === 'run' && dispatch.executorId === 'govuk_source_capture')
  const snapshot = input.runSnapshot ?? null
  const isRuntimeAvailable = input.isRuntimeAvailable
  let taskRuntimeResolution: ResolvedMemberRuntime | null = null
  if (!isLocalBuiltin && dispatch.kind !== 'human' && dispatch.kind !== 'blocked') {
    const explicitRuntimeId = input.execution?.runtimeId
    const taskExplicit = explicitRuntimeId
      ? {
          runtimeId: explicitRuntimeId,
          modelOverride: explicitRuntimeId === roleBinding.runtimeId ? roleBinding.modelOverride : null,
          effort: explicitRuntimeId === roleBinding.runtimeId ? (roleBinding.effort ?? null) : null
        }
      : null
    const memberId = resolveMemberIdForTaskLike(store, input)
    if (memberId) {
      taskRuntimeResolution = resolveMemberRuntimeForMember(store, {
        projectId: input.projectId,
        memberId,
        snapshot,
        taskExplicit,
        isRuntimeAvailable
      })
    } else {
      taskRuntimeResolution = resolveMemberRuntime({
        snapshot,
        taskExplicit,
        projectRoleBinding: {
          runtimeId: roleBinding.runtimeId,
          modelOverride: roleBinding.modelOverride,
          effort: roleBinding.effort ?? null
        },
        globalDefault: {
          runtimeId: globalRoleBinding.runtimeId,
          modelOverride: globalRoleBinding.modelOverride,
          effort: globalRoleBinding.effort ?? null
        },
        isRuntimeAvailable
      })
    }
  }
  const resolvedHighPriorityRuntime =
    taskRuntimeResolution &&
    taskRuntimeResolution.priority >= 1 &&
    taskRuntimeResolution.priority <= 3 &&
    taskRuntimeResolution.runtimeId
      ? taskRuntimeResolution
      : null
  const runtimeId = isLocalBuiltin
    ? 'local_builtin'
    : (resolvedHighPriorityRuntime?.runtimeId ?? roleBinding.runtimeId)
  const source = taskRuntimeResolution?.source
    ?? (isVideoAssembly ? 'video_assembly_local_builtin' : isLocalBuiltin ? 'govuk_source_capture_local_builtin' : 'role_binding')
  return {
    runtimeId,
    resolvedRuntimeId: runtimeId,
    roleBinding,
    isVideoAssembly,
    taskRuntimeResolution,
    resolvedHighPriorityRuntime,
    source,
    priority: taskRuntimeResolution?.priority ?? 0,
    available: taskRuntimeResolution ? taskRuntimeResolution.available : null,
    reason: taskRuntimeResolution?.reason ?? null,
    reasonCode: taskRuntimeResolution?.reasonCode ?? null
  }
}

/** 调度预检与实际领取使用同一套解析优先级。 */
export function resolveTaskRuntime(store: AdeStore, task: Task, dispatch = classifyExecution(task)) {
  const resolved = resolveRuntimeForTaskLike(store, {
    id: task.id,
    projectId: task.projectId,
    agentRole: task.agentRole,
    execution: task.execution,
    executionContractError: task.executionContractError,
    assigneeMemberId: task.assigneeMemberId,
    assignee: task.assignee,
    runSnapshot: null,
    dispatch
  })
  return {
    roleBinding: resolved.roleBinding,
    isVideoAssembly: resolved.isVideoAssembly,
    taskRuntimeResolution: resolved.taskRuntimeResolution,
    resolvedHighPriorityRuntime: resolved.resolvedHighPriorityRuntime,
    runtimeId: resolved.runtimeId
  }
}
