import type { ChatMessage } from '@shared/chat/contracts'

export interface SessionLiveStreamText {
  text: string
  thought: string
}

function overlapLength(persistedTail: string, livePrefix: string): number {
  const max = Math.min(persistedTail.length, livePrefix.length)
  for (let len = max; len > 0; len -= 1) {
    if (persistedTail.endsWith(livePrefix.slice(0, len))) return len
  }
  return 0
}

export function appendLiveStreamDelta(
  current: SessionLiveStreamText | undefined,
  type: 'text' | 'thought',
  delta: string
): SessionLiveStreamText {
  const cur = current ?? { text: '', thought: '' }
  return {
    text: type === 'text' ? (cur.text + delta).slice(-40_000) : cur.text,
    thought: type === 'thought' ? (cur.thought + delta).slice(-20_000) : cur.thought
  }
}

export function reconcileLiveStreamWithTranscript(
  stream: SessionLiveStreamText | null | undefined,
  items: readonly ChatMessage[]
): SessionLiveStreamText | null {
  if (!stream) return null
  let persistedText = ''
  let persistedThought = ''
  for (const item of items) {
    if (item.source.kind !== 'agent_session' || item.author.kind === 'user') continue
    for (const block of item.blocks) {
      if (block.kind === 'text') persistedText = (persistedText + block.text).slice(-80_000)
      else if (block.kind === 'thought') persistedThought = (persistedThought + block.text).slice(-40_000)
    }
  }
  const text = stream.text.slice(overlapLength(persistedText, stream.text))
  const thought = stream.thought.slice(overlapLength(persistedThought, stream.thought))
  return text || thought ? { text, thought } : null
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
