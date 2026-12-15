import type { AdeStore } from '../db/store'
import { confirmCostAuthorization } from '../db/cost-authorization'

/**
 * 测试里让 Manager 能调用外部运行时：CEO 确认这些运行时不产生外部扣费（免费路径）。
 *
 * 费用门禁默认拒绝一切未授权的调用（TK-Money V1.3 INT-16），
 * 所以每个驱动真实 Manager 回合的测试都要明确写出自己的费用前提，而不是让门禁在测试里失效。
 */
export function allowFreeManagerRuntime(store: AdeStore, projectId: string, ...runtimeIds: string[]): void {
  confirmCostAuthorization(store, {
    projectId,
    billingMode: 'free',
    allowedRuntimeIds: runtimeIds,
    extraSpendCapUsd: 0
  })
}
