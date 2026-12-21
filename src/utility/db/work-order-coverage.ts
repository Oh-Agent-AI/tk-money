/**
 * TK-Money V1.4 R4 M5-B（PM-06–PM-08）：覆盖与级联引擎的 store 包装。
 *
 * - getWorkOrderCoverage：读取当前 baselineVersion 的条件、TaskLink 与项目任务图，
 *   调用纯函数 computeWorkOrderCoverage。证据由调用方注入（没有验收表/快照）。
 * - previewWorkOrderPatch：在内存里模拟整批补丁，不改数据库与 revision。
 * - applyWorkOrderPatch：同一事务内重算、再次比较 revision、拒绝新增缺口，
 *   成功时按操作顺序写任务级联取消 / 依赖 / 替换 link / 新 link，revision +1，
 *   并落一条 work_order_coverage_patch 审计事件。
 */
import type { WorkOrderCoverageErrorCode } from '../../shared/work-order-coverage-contracts'
import {
  WORK_ORDER_COVERAGE_ERROR_CODES as C,
  WorkOrderCoverageError,
  type ApplyWorkOrderPatchResult,
  type WorkOrderCoverageEvidence,
  type WorkOrderCoverageInput,
  type WorkOrderCoverageOptions,
  type WorkOrderCoverageReport,
  type WorkOrderCoverageStateInput,
  type WorkOrderPatch,
  type WorkOrderPatchSimulation
} from '../../shared/work-order-coverage-contracts'
import type { WorkOrderCriterion } from '../../shared/work-order-contracts'
import { computeWorkOrderCoverage, simulateWorkOrderPatch } from '../work-order-coverage'
import { getWorkOrder, getWorkOrderBaseline, listWorkOrderTaskLinks, linkTask } from './work-orders'
import { nowIso, withTransaction } from './store-shared'
import { listWorkOrderProjectTasks } from './tasks'
import type { AdeStore } from './store'
import { triggerWorkOrderRecheckForOrder, withDeferredWorkOrderRechecks } from './work-order-recheck-wiring'

function buildCoverageStateInput(
  store: AdeStore,
  orderId: string,
  options: WorkOrderCoverageOptions
): WorkOrderCoverageStateInput | null {
  const order = getWorkOrder(store, orderId)
  if (!order) return null
  const baseline = order.baselineVersion > 0 ? getWorkOrderBaseline(store, order.id, order.baselineVersion) : null
  const criteria: WorkOrderCriterion[] = baseline ? baseline.criteria : []
  const taskLinks = order.baselineVersion > 0
    ? listWorkOrderTaskLinks(store, order.id, order.baselineVersion)
    : []
  return {
    orderId: order.id,
    projectId: order.projectId,
    baselineVersion: order.baselineVersion,
    ownerId: order.ownerId,
    deadline: baseline?.deadline ?? null,
    criteria,
    taskLinks,
    tasks: listWorkOrderProjectTasks(store, order.projectId).map((task) => {
      const dependencies = store.listTaskDependencies(task.id)
      return {
        ...task,
        dependencyCount: dependencies.length,
        dependsOnTaskIds: dependencies.map((dependency) => dependency.upstreamTaskId),
        hasInputDependencies: dependencies.some((dependency) => (dependency.sourceMask & 2) !== 0),
        parentTaskId: dependencies.length === 1 ? dependencies[0]!.upstreamTaskId : null
      }
    }),
    evidence: options.evidence ? [...options.evidence] : [],
    now: options.now ?? nowIso(),
    revision: order.revision,
    state: order.state
  }
}

export function getWorkOrderCoverage(
  store: AdeStore,
  orderId: string,
  options: WorkOrderCoverageOptions = {}
): WorkOrderCoverageReport | null {
  const input = buildCoverageStateInput(store, orderId, options)
  if (!input) return null
  return computeWorkOrderCoverage(input)
}

export const evaluateWorkOrderCoverage = getWorkOrderCoverage

export function previewWorkOrderPatch(
  store: AdeStore,
  patch: WorkOrderPatch,
  options: WorkOrderCoverageOptions = {}
): WorkOrderPatchSimulation {
  const input = buildCoverageStateInput(store, patch.orderId, options)
  if (!input) {
    throw new WorkOrderCoverageError(C.NOT_FOUND, '工单不存在: ' + patch.orderId, { details: { orderId: patch.orderId } })
  }
  if (input.baselineVersion < 1) {
    throw new WorkOrderCoverageError(C.NO_BASELINE, '工单还没有已确认基线: ' + patch.orderId, {
      details: { orderId: patch.orderId }
    })
  }
  return simulateWorkOrderPatch(input, patch)
}

export const previewPatch = previewWorkOrderPatch

export function applyWorkOrderPatch(
  store: AdeStore,
  patch: WorkOrderPatch,
  options: WorkOrderCoverageOptions = {}
): ApplyWorkOrderPatchResult {
  return withTransaction(store, () =>
    withDeferredWorkOrderRechecks(store, () => {
    const input = buildCoverageStateInput(store, patch.orderId, options)
    if (!input) {
      throw new WorkOrderCoverageError(C.NOT_FOUND, '工单不存在: ' + patch.orderId, { details: { orderId: patch.orderId } })
    }
    if (input.baselineVersion < 1) {
      throw new WorkOrderCoverageError(C.NO_BASELINE, '工单还没有已确认基线: ' + patch.orderId, {
        details: { orderId: patch.orderId }
      })
    }
    const simulation = simulateWorkOrderPatch(input, patch)
    const blocker = simulation.blockers[0]
    if (blocker) {
      throw new WorkOrderCoverageError(blocker.code as WorkOrderCoverageErrorCode, blocker.message, {
        details: blocker.details
      })
    }

    const actor = patch.actor ?? 'manager'
    const at = input.now ?? nowIso()

    for (let operationIndex = 0; operationIndex < patch.operations.length; operationIndex += 1) {
      const operation = patch.operations[operationIndex]
      for (const change of simulation.taskChanges) {
        if (change.operationIndex !== operationIndex) continue
        if (change.toStatus !== 'cancelled' || change.fromStatus === 'cancelled') continue
        store.transitionTask({
          taskId: change.taskId,
          toStatus: 'cancelled',
          actor,
          reason: change.reason
        })
      }
      switch (operation.type) {
        case 'cancel_task':
        case 'skip_task':
          break
        case 'set_dependency': {
          store.replaceTaskDependencies({
            projectId: input.projectId,
            taskId: operation.taskId,
            dependencies: operation.parentTaskId ? [{ upstreamTaskId: operation.parentTaskId }] : []
          })
          break
        }
        case 'replace_task': {
          const transfer = simulation.linkChanges.find(
            (change) => change.operationIndex === operationIndex && change.kind === 'transferred'
          )
          if (!transfer) break
          const links = listWorkOrderTaskLinks(store, input.orderId, input.baselineVersion)
          for (const link of links) {
            if (link.id === transfer.linkId) continue
            if (!link.supports.includes(operation.taskId)) continue
            const nextSupports = [...new Set(
              link.supports.map((id) => (id === operation.taskId ? operation.replacementTaskId : id))
            )]
            store.db
              .prepare('UPDATE work_order_task_links SET supports_json = ?, updated_at = ? WHERE id = ?')
              .run(JSON.stringify(nextSupports), at, link.id)
          }
          const moved = store.db
            .prepare('UPDATE work_order_task_links SET task_id = ?, updated_at = ? WHERE id = ?')
            .run(operation.replacementTaskId, at, transfer.linkId)
          if (Number(moved.changes) !== 1) {
            throw new WorkOrderCoverageError(C.VERSION_CONFLICT, 'TaskLink 在应用补丁时已变化: ' + transfer.linkId, {
              details: { linkId: transfer.linkId }
            })
          }
          break
        }
        case 'link_task': {
          linkTask(store, {
            taskId: operation.taskId,
            orderId: input.orderId,
            baselineVersion: input.baselineVersion,
            purpose: 'direct',
            criterionIds: operation.criterionIds,
            purposeNote: operation.purposeNote?.trim() || '同批覆盖补救：直接关联必需条件',
            reviewAt: operation.reviewAt ?? null,
            resourceLimit: operation.resourceLimit ?? null
          })
          break
        }
        default: {
          const unexpected: never = operation
          throw new WorkOrderCoverageError(C.PATCH_INVALID, '未知的补丁操作: ' + JSON.stringify(unexpected))
        }
      }
    }

    const revision = input.revision + 1
    const changed = store.db
      .prepare('UPDATE work_orders SET revision = ?, updated_at = ? WHERE id = ? AND revision = ?')
      .run(revision, at, input.orderId, input.revision)
    if (Number(changed.changes) !== 1) {
      throw new WorkOrderCoverageError(C.VERSION_CONFLICT, '版本已变化，请刷新后重试', {
        details: { expectedRevision: patch.expectedRevision, currentRevision: input.revision }
      })
    }

    const audit = store.recordAudit({
      projectId: input.projectId,
      actor,
      action: 'work_order.coverage_patch_applied',
      eventType: 'work_order_coverage_patch',
      decision: 'allowed',
      reason: patch.reason,
      beforeJson: JSON.stringify({
        revision: input.revision,
        gapCriterionIds: simulation.before.gapCriterionIds,
        criteria: simulation.before.criteria.map((item) => ({ criterionId: item.criterionId, status: item.status }))
      }),
      afterJson: JSON.stringify({
        revision,
        gapCriterionIds: simulation.after.gapCriterionIds,
        criteria: simulation.after.criteria.map((item) => ({ criterionId: item.criterionId, status: item.status }))
      }),
      metadataJson: JSON.stringify({
        orderId: input.orderId,
        baselineVersion: input.baselineVersion,
        expectedRevision: patch.expectedRevision,
        operations: patch.operations,
        taskChanges: simulation.taskChanges,
        linkChanges: simulation.linkChanges,
        cascadedTaskIds: simulation.cascadedTaskIds,
        affectedTaskIds: simulation.affectedTaskIds,
        newGapCriterionIds: simulation.newGapCriterionIds,
        closedGapCriterionIds: simulation.closedGapCriterionIds
      })
    })

    // M5-E：补丁成功（revision 已 +1）后按写入后的同一状态做一次确定性复查。
    // 批处理 deferral 让同批 transitionTask 的取消不按中间态单独触发。
    triggerWorkOrderRecheckForOrder(store, input.orderId, { now: at })

    return {
      orderId: input.orderId,
      projectId: input.projectId,
      previousRevision: input.revision,
      revision,
      baselineVersion: input.baselineVersion,
      simulation,
      auditLogId: audit.id
    }
    })
  )
}

export const applyPatch = applyWorkOrderPatch

export type { WorkOrderCoverageEvidence }
