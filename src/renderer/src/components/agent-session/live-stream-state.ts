import type { ChatMessage, ChatTurnAnchor } from '@shared/chat/contracts'

/** 记录级回合锚点：来自 AgentSessionEventRecord / AgentSessionStatusRecord 的可选字段 */
export interface LiveStreamRecordIdentity {
  sessionId?: string
  turnId?: string | null
  attemptId?: string | null
  attribution?: 'known' | 'unknown'
}

export interface SessionLiveStreamText {
  text: string
  thought: string
  /** 同一回合内恒定的流身份，不随内容增长或锚点由 unknown 补全为 known 而改变 */
  streamKey: string
  turnId: string | null
  attemptId: string | null
  attribution: 'known' | 'unknown'
  /** 实时正文或思考发生过尾部截断；截断时不做前缀裁剪，避免按旧进度误裁 */
  truncated: boolean
  /** 兼容兜底去重标记：本次裁剪未经锚点核对 */
  reconcile?: 'unverified'
}

export interface ReconcileLiveStreamOptions {
  /** 该会话已经收到 turn-end（迟到 delta 可能重新建立实时流） */
  turnEnded?: boolean
}

const TEXT_LIMIT = 40_000
const THOUGHT_LIMIT = 20_000
const PERSISTED_TEXT_LIMIT = 80_000
const PERSISTED_THOUGHT_LIMIT = 40_000

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

function normalizeAnchor(record: LiveStreamRecordIdentity | null | undefined): ChatTurnAnchor {
  return {
    turnId: nonEmpty(record?.turnId),
    attemptId: nonEmpty(record?.attemptId),
    attribution: record?.attribution === 'known' ? 'known' : 'unknown'
  }
}

function hasKnownAnchor(anchor: ChatTurnAnchor): boolean {
  return anchor.attribution === 'known' && Boolean(anchor.turnId || anchor.attemptId)
}

function knownTurnDiffers(current: ChatTurnAnchor, next: ChatTurnAnchor): boolean {
  if (!hasKnownAnchor(current) || !hasKnownAnchor(next)) return false
  if (current.attemptId && next.attemptId) return current.attemptId !== next.attemptId
  if (current.turnId && next.turnId) return current.turnId !== next.turnId
  return false
}

function streamKeyFor(sessionId: string | undefined, anchor: ChatTurnAnchor): string {
  const scope = sessionId && sessionId !== '' ? sessionId : 'session'
  if (hasKnownAnchor(anchor)) {
    if (anchor.attemptId) return `streaming:${scope}:attempt:${anchor.attemptId}`
    if (anchor.turnId) return `streaming:${scope}:turn:${anchor.turnId}`
  }
  return `streaming:${scope}:turn`
}

function anchorOf(stream: SessionLiveStreamText): ChatTurnAnchor {
  return { turnId: stream.turnId, attemptId: stream.attemptId, attribution: stream.attribution }
}

function streamSnapshot(stream: SessionLiveStreamText): SessionLiveStreamText {
  return {
    text: stream.text,
    thought: stream.thought,
    streamKey: stream.streamKey,
    turnId: stream.turnId,
    attemptId: stream.attemptId,
    attribution: stream.attribution,
    truncated: stream.truncated === true
  }
}

function withAnchor(stream: SessionLiveStreamText, anchor: ChatTurnAnchor): SessionLiveStreamText {
  return {
    ...streamSnapshot(stream),
    turnId: anchor.turnId,
    attemptId: anchor.attemptId,
    attribution: anchor.attribution
  }
}

export function appendLiveStreamDelta(
  current: SessionLiveStreamText | undefined,
  type: 'text' | 'thought',
  delta: string,
  record?: LiveStreamRecordIdentity | null
): SessionLiveStreamText {
  const nextAnchor = normalizeAnchor(record)
  let cur: SessionLiveStreamText
  if (!current) {
    cur = {
      text: '',
      thought: '',
      streamKey: streamKeyFor(record?.sessionId, nextAnchor),
      turnId: nextAnchor.turnId,
      attemptId: nextAnchor.attemptId,
      attribution: nextAnchor.attribution,
      truncated: false
    }
  } else {
    const curAnchor = anchorOf(current)
    if (knownTurnDiffers(curAnchor, nextAnchor)) {
      // 两侧都是 known 且不同：换回合，清空旧内容后按新锚点重新累积
      cur = {
        text: '',
        thought: '',
        streamKey: streamKeyFor(record?.sessionId, nextAnchor),
        turnId: nextAnchor.turnId,
        attemptId: nextAnchor.attemptId,
        attribution: nextAnchor.attribution,
        truncated: false
      }
    } else if (!hasKnownAnchor(curAnchor) && hasKnownAnchor(nextAnchor)) {
      // unknown → known：只采纳锚点，不清空已累积文本，流身份保持不变
      cur = withAnchor(current, nextAnchor)
    } else if (hasKnownAnchor(curAnchor)) {
      // 当前已知且新记录为 unknown 或同一锚点：保留当前锚点，不清空
      cur = streamSnapshot(current)
    } else {
      // 两侧均为 unknown：补全已知字段，仍按兼容恢复处理
      const merged: ChatTurnAnchor = {
        turnId: curAnchor.turnId ?? nextAnchor.turnId,
        attemptId: curAnchor.attemptId ?? nextAnchor.attemptId,
        attribution: 'unknown'
      }
      cur = withAnchor(current, merged)
    }
  }

  const rawText = type === 'text' ? cur.text + delta : cur.text
  const rawThought = type === 'thought' ? cur.thought + delta : cur.thought
  const textTruncated = rawText.length > TEXT_LIMIT
  const thoughtTruncated = rawThought.length > THOUGHT_LIMIT
  return {
    ...cur,
    text: textTruncated ? rawText.slice(-TEXT_LIMIT) : rawText,
    thought: thoughtTruncated ? rawThought.slice(-THOUGHT_LIMIT) : rawThought,
    truncated: cur.truncated === true || textTruncated || thoughtTruncated
  }
}

interface PersistedChannels {
  text: string
  thought: string
}

function collectPersisted(items: readonly ChatMessage[]): PersistedChannels {
  let persistedText = ''
  let persistedThought = ''
  for (const item of items) {
    for (const block of item.blocks) {
      if (block.kind === 'text') persistedText = (persistedText + block.text).slice(-PERSISTED_TEXT_LIMIT)
      else if (block.kind === 'thought') persistedThought = (persistedThought + block.text).slice(-PERSISTED_THOUGHT_LIMIT)
    }
  }
  return { text: persistedText, thought: persistedThought }
}

function isKnownItemAnchor(anchor: ChatTurnAnchor | null | undefined): anchor is ChatTurnAnchor {
  return Boolean(anchor) && hasKnownAnchor(anchor as ChatTurnAnchor)
}

function itemMatchesAnchor(item: ChatMessage, streamAnchor: ChatTurnAnchor): boolean {
  const anchor = item.turnAnchor
  if (!anchor || !hasKnownAnchor(anchor)) return false
  if (streamAnchor.attemptId) return anchor.attemptId === streamAnchor.attemptId
  if (streamAnchor.turnId) return anchor.turnId === streamAnchor.turnId
  return false
}

/**
 * 严格前缀守卫：
 * - 已落库文本是实时文本前缀 → 裁掉该前缀；
 * - 实时文本是已落库文本的后缀（非空）→ 视为已全部到达，该通道隐藏；
 * - 其它情况一律不裁剪。
 * 实时文本发生过尾部截断时，不做任何基于字符串的裁剪（交给锚点命中收口）。
 */
function trimWithStrictGuard(persisted: string, live: string, truncated: boolean): string {
  if (!live) return ''
  if (truncated) return live
  if (!persisted) return live
  if (live.startsWith(persisted)) return live.slice(persisted.length)
  if (persisted.endsWith(live)) return ''
  return live
}

function reconcileChannels(
  stream: SessionLiveStreamText,
  persisted: PersistedChannels
): SessionLiveStreamText | null {
  const truncated = stream.truncated === true
  const text = trimWithStrictGuard(persisted.text, stream.text, truncated)
  const thought = trimWithStrictGuard(persisted.thought, stream.thought, truncated)
  if (!text && !thought) return null
  return {
    ...streamSnapshot(stream),
    text,
    thought,
    truncated
  }
}

export function reconcileLiveStreamWithTranscript(
  stream: SessionLiveStreamText | null | undefined,
  items: readonly ChatMessage[],
  options?: ReconcileLiveStreamOptions
): SessionLiveStreamText | null {
  if (!stream) return null
  const relevant = items.filter(
    (item) => item.source.kind === 'agent_session' && item.author.kind !== 'user'
  )
  const streamAnchor = anchorOf(stream)

  if (hasKnownAnchor(streamAnchor)) {
    const sameAnchorItems = relevant.filter((item) => itemMatchesAnchor(item, streamAnchor))
    if (sameAnchorItems.length > 0) {
      // 锚点命中且回合已结束：直接隐藏，不做任何字符串比较
      if (options?.turnEnded === true) return null
      // 在途：只用同锚点条目的文本做严格前缀裁剪；非前缀不裁剪，保留完整预览
      return reconcileChannels(stream, collectPersisted(sameAnchorItems))
    }
    // 落库侧全是其它已知锚点（或还没有落库条目）：不做字符串裁剪，保留预览
    const hasUnknownTranscriptAnchor = relevant.some((item) => !isKnownItemAnchor(item.turnAnchor))
    if (!hasUnknownTranscriptAnchor) {
      return stream.text || stream.thought ? streamSnapshot(stream) : null
    }
    // 实时侧已知但落库侧锚点缺失/unknown → 落入兼容兜底
  }

  // 锚点未知（任一侧 unknown / 缺失）：整页文本拼接 + 严格前缀守卫，标记为未经锚点核对
  const reconciled = reconcileChannels(stream, collectPersisted(relevant))
  if (!reconciled) return null
  return { ...reconciled, reconcile: 'unverified' }
}

export function clearSessionLiveStream(
  streams: Readonly<Record<string, SessionLiveStreamText>>,
  sessionId: string
): Record<string, SessionLiveStreamText> {
  if (!(sessionId in streams)) return streams as Record<string, SessionLiveStreamText>
  const next = { ...streams }
  delete next[sessionId]
  return next
}
