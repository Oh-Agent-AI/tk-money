import type { AdeStore } from '../db/store'
import { getPublishTarget } from './publish-targets'
import { executeControlledPublish, listExternalEffectOperations, reconcilePublishOperation, type ExternalEffectDeps } from './external-effect-service'

/** Host-only. The approval and exact target snapshot are independently revalidated by the effect service. */
export class ApprovedPublishDispatcher {
  private readonly active = new Set<string>()
  constructor(private readonly store: AdeStore, private readonly deps: ExternalEffectDeps,
    private readonly onCompleted?: (taskId: string) => void) {}

  async wake(projectId?: string): Promise<void> {
    const approvals = this.store.listApprovals(projectId).filter(a => a.kind === 'publish_confirm' && a.status === 'approved' && a.taskId)
    for (const taskId of new Set(approvals.map(a => a.taskId!))) {
      if (this.active.has(taskId)) continue
      const task = this.store.getTask(taskId)
      if (!task || task.status !== 'needs_you' || task.taskType !== 'publish' || !task.accountTrackId ||
          (projectId && task.projectId !== projectId)) continue
      const target = getPublishTarget(this.store, task.accountTrackId)
      if (!target?.dispatchAfterApproval || target.projectId !== task.projectId ||
          target.mode !== 'review_then_publish' || target.autoPublishEnabled) continue
      this.active.add(taskId)
      try {
        const ops = listExternalEffectOperations(this.store, taskId)
        if (!ops.length) {
          // Only this path may make a new write. The effect service rechecks current approval,
          // exact artifact/version and dependencies, then atomically claims a durable operation.
          const result = await executeControlledPublish(this.store, this.deps, { taskId, actor: 'host' })
          if (result.record) this.onCompleted?.(taskId)
        } else {
          // A prior operation may have reached the platform. No automatic re-POST on any status.
          // Unknown/expired publishing operations may be queried; submitted/private receipts remain
          // explicitly unsettled until the user requests another reconciliation.
          const op = ops[0]
          const now = this.deps.now?.() ?? new Date()
          if (ops.length === 1 && (op.status === 'unknown' ||
              (op.status === 'publishing' && (!op.leaseExpiresAt || Date.parse(op.leaseExpiresAt) <= now.getTime())))) {
            const result = await reconcilePublishOperation(this.store, this.deps, { operationKey: op.operationKey, actor: 'host' })
            if (result.record) this.onCompleted?.(taskId)
          }
        }
      } catch {
        // Current approval/policy/revocation, missing credentials and failed dependencies fail closed;
        // the ordinary task and existing operation ledger remain available to a human.
      } finally {
        this.active.delete(taskId)
      }
    }
  }
}
