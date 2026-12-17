import type { AgentSessionStage } from '@shared/contracts'

/**
 * 面板的多会话在途状态，全部按会话（或「新会话」这一屏）记，不设全局单槽：
 * 两条会话的回合可以并行，谁结束只清谁的条目（2026-12-14 复现的串扰：A 的完成回调
 * 把 B 的舞台行清掉）。
 */

/** sessionId → 这条会话在途回合的最新阶段；没有条目 = 没有在途回合 */
export type TurnTracks = Record<string, AgentSessionStage | null>

/**
 * 每个 TurnTracks 对象关联的「会话 → 当前回合标识」。
 * 不在 TurnTracks 值上改结构：现有调用方/测试把值当阶段字符串使用。
 * 直接用对象展开复制 TurnTracks 会丢失归属（视为未绑定，带 turnId 的事件会被忽略，宁可不显示也不串回合）。
 */
const trackTurnIds = new WeakMap<TurnTracks, Record<string, string | null>>()

function readTurnIds(tracks: TurnTracks): Record<string, string | null> {
  return trackTurnIds.get(tracks) ?? {}
}

/** 开始一条会话的回合（阶段先置空，等驱动的状态通知来填） */
export function beginTurn(
  tracks: TurnTracks,
  id: string,
  turnId?: string | null
): TurnTracks {
  const next = { ...tracks, [id]: null }
  trackTurnIds.set(next, { ...readTurnIds(tracks), [id]: turnId ?? null })
  return next
}

/**
 * 把在途条目绑定到服务端宿主回合标识（来自该回合的 user 事件或等价可信信号）。
 * 已绑定到另一个回合时不覆盖：新回合开始后，旧回合的迟到事件不能抢绑或污染新回合。
 */
export function bindTurn(
  tracks: TurnTracks,
  id: string,
  turnId: string | null | undefined
): TurnTracks {
  if (!(id in tracks) || typeof turnId !== 'string' || turnId.length === 0) return tracks
  const current = readTurnIds(tracks)[id] ?? null
  if (current === turnId) return tracks
  if (current !== null) return tracks
  const next = { ...tracks }
  trackTurnIds.set(next, { ...readTurnIds(tracks), [id]: turnId })
  return next
}

/**
 * 更新一条已在途的会话的阶段；值没变就返回原引用，避免多余的渲染。
 * 先要求 `id in tracks`：回合已经 endTurn 后，驱动迟到的 status（取消后的残余
 * 思考/输出通知等）不能把在途条目重新建出来，否则发送按钮/输入舱会被永久占住。
 *
 * 跨回合归属：
 * - 传入 turnId 时，只有与条目已绑定的 turnId 一致才更新；未绑定或旧回合 turnId 忽略；
 * - turnId=null 表示服务端标记 unknown（协议无法区分），不归属到当前新回合；
 * - 不传 turnId 保持旧行为（兼容旧调用方/既有回归）。
 */
export function setTurnStage(
  tracks: TurnTracks,
  id: string,
  stage: AgentSessionStage | null,
  turnId?: string | null
): TurnTracks {
  if (!(id in tracks)) return tracks
  if (turnId !== undefined) {
    if (turnId === null) return tracks
    const current = readTurnIds(tracks)[id] ?? null
    if (current !== turnId) return tracks
  }
  if (tracks[id] === stage) return tracks
  const next = { ...tracks, [id]: stage }
  trackTurnIds.set(next, { ...readTurnIds(tracks) })
  return next
}

/**
 * 一条会话的回合结束：只删它自己的条目。
 * 传入 turnId 时，旧回合的迟到 end 不能清掉已经绑定的新回合。
 */
export function endTurn(tracks: TurnTracks, id: string, turnId?: string | null): TurnTracks {
  if (!(id in tracks)) return tracks
  if (turnId !== undefined) {
    if (turnId === null) return tracks
    const current = readTurnIds(tracks)[id] ?? null
    if (current !== null && current !== turnId) return tracks
  }
  const next = { ...tracks }
  delete next[id]
  const turnIds = { ...readTurnIds(tracks) }
  delete turnIds[id]
  trackTurnIds.set(next, turnIds)
  return next
}

export function hasTurn(tracks: TurnTracks, id: string): boolean {
  return id in tracks
}

/** 「正在建立会话」的在途计数，按发起的那一屏记（会话 id，或 'new' = 新会话屏） */
export type PendingStarts = Record<string, number>

export function beginPending(pendings: PendingStarts, key: string): PendingStarts {
  return { ...pendings, [key]: (pendings[key] ?? 0) + 1 }
}

/** 这一次建立结束；计数归零就删掉条目 */
export function endPending(pendings: PendingStarts, key: string): PendingStarts {
  const left = (pendings[key] ?? 0) - 1
  if (left > 0) return { ...pendings, [key]: left }
  if (!(key in pendings)) return pendings
  const next = { ...pendings }
  delete next[key]
  return next
}

export function pendingCount(pendings: PendingStarts, key: string): number {
  return pendings[key] ?? 0
}
