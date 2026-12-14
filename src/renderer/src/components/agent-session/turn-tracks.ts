import type { AgentSessionStage } from '@shared/contracts'

/**
 * 面板的多会话在途状态，全部按会话（或「新会话」这一屏）记，不设全局单槽：
 * 两条会话的回合可以并行，谁结束只清谁的条目（2026-12-14 复现的串扰：A 的完成回调
 * 把 B 的舞台行清掉）。
 */

/** sessionId → 这条会话在途回合的最新阶段；没有条目 = 没有在途回合 */
export type TurnTracks = Record<string, AgentSessionStage | null>

/** 开始一条会话的回合（阶段先置空，等驱动的状态通知来填） */
export function beginTurn(tracks: TurnTracks, id: string): TurnTracks {
  return { ...tracks, [id]: null }
}

/** 更新一条会话的阶段；值没变就返回原引用，避免多余的渲染 */
export function setTurnStage(tracks: TurnTracks, id: string, stage: AgentSessionStage | null): TurnTracks {
  if (id in tracks && tracks[id] === stage) return tracks
  return { ...tracks, [id]: stage }
}

/** 一条会话的回合结束：只删它自己的条目 */
export function endTurn(tracks: TurnTracks, id: string): TurnTracks {
  if (!(id in tracks)) return tracks
  const next = { ...tracks }
  delete next[id]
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
