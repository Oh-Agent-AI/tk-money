import type { Task } from '../../shared/contracts'
import { classifyExecution } from '../../shared/execution'
import type { ResolvedMemberRuntime } from '../../shared/member-contracts'
import type { AdeStore } from '../db/store'
import { resolveTaskAgentMember } from '../db/team-member-lifecycle'
import { resolveMemberRuntime, resolveMemberRuntimeForMember } from './runtime-resolver'

export class TaskRuntimeUnavailable extends Error {
  constructor(readonly runtimeId: string, readonly source: string, message: string) {
    super(message)
  }
}

/** 调度预检与实际领取使用同一套解析优先级。 */
export function resolveTaskRuntime(store: AdeStore, task: Task, dispatch = classifyExecution(task)) {
  const roleBinding = store.getRuntimeBinding(task.agentRole, task.projectId)
  const globalRoleBinding = store.getRuntimeBinding(task.agentRole)
  const isVideoAssembly = dispatch.kind === 'run' && dispatch.executorId === 'video_assembly'
  let taskRuntimeResolution: ResolvedMemberRuntime | null = null
  if (!isVideoAssembly && dispatch.kind !== 'human' && dispatch.kind !== 'blocked') {
    // 每次新创建的 AgentRun 在领取时冻结自身 Runtime 快照（Run snapshot）；retryOfRunId 只是关联原 Run，
    // 不把旧失败 Run 的引擎快照强制套到新 Run 上。已存在 Run 的执行中快照由会话/执行分支单独保持。
    const explicitRuntimeId = task.execution?.runtimeId
    const taskExplicit = explicitRuntimeId
      ? {
          runtimeId: explicitRuntimeId,
          modelOverride: explicitRuntimeId === roleBinding.runtimeId ? roleBinding.modelOverride : null,
          effort: explicitRuntimeId === roleBinding.runtimeId ? (roleBinding.effort ?? null) : null
        }
      : null
    const member = resolveTaskAgentMember(store, task)
    if (member) {
      taskRuntimeResolution = resolveMemberRuntimeForMember(store, {
        projectId: task.projectId,
        memberId: member.id,
        snapshot: null,
        taskExplicit
      })
    } else {
      taskRuntimeResolution = resolveMemberRuntime({
        snapshot: null,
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
        }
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
  return {
    roleBinding, isVideoAssembly, taskRuntimeResolution, resolvedHighPriorityRuntime,
    runtimeId: isVideoAssembly ? 'local_builtin' : resolvedHighPriorityRuntime?.runtimeId ?? roleBinding.runtimeId
  }
}
