import type { RuntimeProviderId } from '../../shared/contracts'
import { engineFailureKindLabel, type EngineFailureSummary } from '../../shared/engine-failure'
import { redactEngineFailureText } from './engine-failure-observer'

export interface RuntimeRealRunRecord {
  ok: boolean
  at: string
  error: string | null
}

const realRunRecords = new Map<RuntimeProviderId, RuntimeRealRunRecord>()

/** 只读快照：runtimeId → 最近一次真实调用结果；从没跑过的不在 Map 里 */
export function getRuntimeRealRuns(): ReadonlyMap<RuntimeProviderId, RuntimeRealRunRecord> {
  return new Map(realRunRecords)
}

/** 测试用：清空真实调用登记，避免用例之间互相污染 */
export function resetRuntimeRealRunsForTests(): void {
  realRunRecords.clear()
}

export function recordRuntimeRealRunSuccess(runtimeId: RuntimeProviderId): void {
  realRunRecords.set(runtimeId, {
    ok: true,
    at: new Date().toISOString(),
    error: null
  })
}

/** 登记失败原因（人话分类 + 脱敏单行摘要）；用户主动取消不覆盖上一次记录 */
export function recordRuntimeRealRunFailure(
  runtimeId: RuntimeProviderId,
  failure: Pick<EngineFailureSummary, 'kind' | 'message'>
): void {
  if (failure.kind === 'cancelled') return
  const detail = redactEngineFailureText(failure.message ?? '', 240)
  realRunRecords.set(runtimeId, {
    ok: false,
    at: new Date().toISOString(),
    error: `${engineFailureKindLabel(failure.kind)}：${detail || '原因未知'}`
  })
}
