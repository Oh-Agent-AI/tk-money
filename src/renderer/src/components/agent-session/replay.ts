import type { AgentSessionEvent, AgentSessionEventRecord } from '@shared/contracts'

/**
 * 历史回放与实时事件的合并（2026-12-14 审查的「历史回放与实时事件竞争」）：
 * 打开会话时先取历史，取回期间订阅里可能已经推来了同一会话的事件——
 * 直接 `setItems(历史)` 会把这段时间里到达的事件丢掉（尤其是未落库的流式增量）。
 * 规则：
 * - 已持久化的事件按 seq 去重：只补 seq 大于历史最后一条的；
 * - 未持久化的流式片段（seq 为负）按「同类历史最后一行的落库时间」裁剪——
 *   服务每 300ms/2KB 把片段冲成一行落库（只落库不推送），片段被冲进历史后
 *   缓冲里还留着原片，无条件补回会整段重复；落库时间晚于最后一行历史才说明
 *   它确实不在历史里。
 */
export function replayWithLive(
  history: AgentSessionEvent[],
  live: AgentSessionEventRecord[]
): AgentSessionEvent[] {
  if (live.length === 0) return history
  const maxSeq = history.length > 0 ? history[history.length - 1].seq : 0
  const lastPersistedAt = new Map<string, string>()
  for (const event of history) {
    if (event.type === 'text' || event.type === 'thought') {
      lastPersistedAt.set(event.type, event.createdAt)
    }
  }
  const extra = live
    .map((record) => record.event)
    .filter((event) => {
      if (event.seq >= 0) return event.seq > maxSeq
      const lastAt = lastPersistedAt.get(event.type)
      return !lastAt || event.createdAt > lastAt
    })
  return extra.length > 0 ? [...history, ...extra] : history
}

/**
 * 每个会话留一份最近的实时事件，供打开会话时补回取历史期间到达的部分。
 * 超过上限就裁到一半：回放只需要最近这一段，不是全量。
 */
const LIVE_BUFFER_KEEP = 200

export function pushLiveBuffer(
  buffer: Map<string, AgentSessionEventRecord[]>,
  record: AgentSessionEventRecord
): void {
  const existing = buffer.get(record.sessionId)
  if (!existing) {
    buffer.set(record.sessionId, [record])
    return
  }
  existing.push(record)
  if (existing.length > LIVE_BUFFER_KEEP) {
    buffer.set(record.sessionId, existing.slice(-LIVE_BUFFER_KEEP))
  }
}

/** 取走某条会话的实时缓冲；没有就给空数组，调用方不必判空 */
export function takeLiveBuffer(
  buffer: Map<string, AgentSessionEventRecord[]>,
  sessionId: string
): AgentSessionEventRecord[] {
  return buffer.get(sessionId) ?? []
}
