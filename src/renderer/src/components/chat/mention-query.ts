export interface ActiveMentionQuery {
  start: number
  query: string
}

export function readActiveMentionQuery(
  text: string,
  cursor = text.length
): ActiveMentionQuery | null {
  const safeCursor = Math.max(0, Math.min(cursor, text.length))
  const before = text.slice(0, safeCursor)
  const match = /(^|[\s\n])@([^\s@]*)$/.exec(before)
  if (!match) return null
  return {
    start: before.lastIndexOf('@'),
    query: match[2] ?? ''
  }
}

export function filterMentionCandidates<T extends { displayName: string; shortId?: string | null }>(
  candidates: readonly T[],
  query: string
): T[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...candidates]
  return candidates.filter((candidate) => {
    const name = candidate.displayName.toLowerCase()
    const shortId = (candidate.shortId ?? '').toLowerCase()
    return name.includes(needle) || shortId.includes(needle)
  })
}

export function insertMentionToken(
  text: string,
  start: number,
  cursor: number,
  displayName: string
): { text: string; cursor: number } {
  const token = `@${displayName} `
  const safeStart = Math.max(0, Math.min(start, text.length))
  const safeCursor = Math.max(safeStart, Math.min(cursor, text.length))
  return {
    text: `${text.slice(0, safeStart)}${token}${text.slice(safeCursor)}`,
    cursor: safeStart + token.length
  }
}
