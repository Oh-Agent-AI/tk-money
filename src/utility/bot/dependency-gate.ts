import type { Task } from '../../shared/contracts'
import { classifyExecution } from '../../shared/execution'
import { placeholderShotIdsOf } from '../acceptance/content-acceptance'
import type { AdeStore } from '../db/store'
import { declaresWorkflowExecution, workflowAcceptanceRejectionReason } from '../db/task-lifecycle'

const DELIVERY_TASK_TYPES = new Set(['content', 'research', 'compliance'])

export interface DependencyDecision {
  satisfied: boolean
  /** Short reason stored on the task when the dependency blocks execution. */
  blockedReason: string | null
  detail: string | null
}

/**
 * FIX-04.5: “任务自有 targetAsset”豁免只适用于 generic_agent 的
 * 默认上游交接（inputArtifactIds 为空时自动读取父 target）或显式把父 target
 * 列为输入的重新读取路径；且仍由后续检查重新确认上游 target 存在/可用/版本未变。
 * 视频与专用执行器不享受该豁免，必须保持上下游版本一致。
 */
function genericAgentReadsParentTarget(task: Task, parent: Task): boolean {
  if (task.executionContractError) return false
  const dispatch = classifyExecution(task)
  if (dispatch.kind !== 'run' || dispatch.executorId !== 'generic_agent') return false
  const inputs = dispatch.execution.inputArtifactIds
  return inputs.length === 0 ||
    (parent.targetArtifactId !== null && inputs.includes(parent.targetArtifactId))
}

/**
 * Shared by the scheduler, the manual executor entry, and publish readiness.
 * No parent means the task may start. An explicit parent must be accepted (`done`)
 * and, when it has a delivery, that delivery must be the accepted version.
 */
export function evaluateDependency(store: AdeStore, task: Task): DependencyDecision {
  if (!task.parentTaskId) {
    return { satisfied: true, blockedReason: null, detail: null }
  }

  const parent = store.getTask(task.parentTaskId)
  if (!parent) {
    return {
      satisfied: false,
      blockedReason: '上游任务不存在',
      detail: `上游任务不存在（${task.parentTaskId}），不能把缺失依赖当作已满足`
    }
  }
  if (parent.projectId !== task.projectId) {
    return {
      satisfied: false,
      blockedReason: '上游任务不属于当前项目',
      detail: `上游任务「${parent.title}」不属于当前项目，不能启动下游`
    }
  }
  if (parent.status !== 'done') {
    return {
      satisfied: false,
      blockedReason: '等待上游任务完成',
      detail: `等待上游任务验收：「${parent.title}」（当前状态：${parent.status}）`
    }
  }

  // 05D D1-01：上游声明了工作流执行时，done 不足以证明交付——必须有一次成功的运行和登记在它名下的
  // 真实产物。否则零运行、零产物的上游（历史异常状态或其他入口写成的 done）会把下游放行。
  if (declaresWorkflowExecution(store, parent)) {
    const reason = workflowAcceptanceRejectionReason(store, parent)
    if (reason) {
      return {
        satisfied: false,
        blockedReason: '上游交付版本不可用',
        detail: `上游任务「${parent.title}」不能交给下游：${reason}`
      }
    }
  }

  if (task.benchmarkId && parent.benchmarkId && task.benchmarkId !== parent.benchmarkId) {
    return {
      satisfied: false,
      blockedReason: '上游交付版本不一致',
      detail: `任务绑定的蓝图 ${task.benchmarkId} 与上游已验收蓝图 ${parent.benchmarkId} 不一致`
    }
  }
  if (
    parent.targetArtifactId &&
    task.targetArtifactId &&
    task.targetArtifactId !== parent.targetArtifactId &&
    !(store.getAsset(task.targetArtifactId)?.taskId === task.id &&
      genericAgentReadsParentTarget(task, parent))
  ) {
    return {
      satisfied: false,
      blockedReason: '上游交付版本不一致',
      detail: `任务绑定的产物 ${task.targetArtifactId} 不是上游已验收版本 ${parent.targetArtifactId}`
    }
  }

  if (!parent.targetArtifactId) {
    if (DELIVERY_TASK_TYPES.has(parent.taskType)) {
      return {
        satisfied: false,
        blockedReason: '上游交付版本不可用',
        detail: `上游任务「${parent.title}」没有已验收的产物版本`
      }
    }
    return { satisfied: true, blockedReason: null, detail: null }
  }

  const asset = store.getAsset(parent.targetArtifactId)
  if (!asset) {
    return {
      satisfied: false,
      blockedReason: '上游交付版本不可用',
      detail: `上游验收产物不存在：${parent.targetArtifactId}`
    }
  }
  if (asset.projectId !== parent.projectId) {
    return {
      satisfied: false,
      blockedReason: '上游交付版本不可用',
      detail: `上游产物 ${asset.id} 不属于该项目`
    }
  }
  if (asset.verificationStatus === 'unplayable' || asset.verificationStatus === 'missing_source') {
    return {
      satisfied: false,
      blockedReason: '上游交付版本不可用',
      detail: `上游产物 ${asset.id} 不可用（${asset.verificationStatus}）`
    }
  }
  if (placeholderShotIdsOf(asset).length > 0) {
    return {
      satisfied: false,
      blockedReason: '上游交付版本不可用',
      detail: `上游产物 ${asset.id} 含占位镜头，不能交给下游`
    }
  }
  if (asset.kind === 'generated_video' && asset.verificationStatus !== 'verified') {
    return {
      satisfied: false,
      blockedReason: '上游交付版本不可用',
      detail: `上游视频 ${asset.id} 尚未通过技术核验`
    }
  }

  return { satisfied: true, blockedReason: null, detail: null }
}
