export function computeGroupListScrollRestore(input: {
  savedTop: number | null | undefined
  listItemCount: number
  loading: boolean
  scrollHeight: number
  clientHeight: number
  alreadyRestored: boolean
}): { appliedTop: number | null; done: boolean } {
  if (input.alreadyRestored || input.savedTop == null || input.savedTop <= 0) {
    return { appliedTop: null, done: true }
  }
  if (input.listItemCount === 0) {
    return { appliedTop: null, done: false }
  }
  const maxScrollTop = Math.max(0, input.scrollHeight - input.clientHeight)
  const canReachTarget = input.scrollHeight > input.clientHeight || maxScrollTop >= input.savedTop
  if (!canReachTarget && input.loading) {
    return { appliedTop: null, done: false }
  }
  return {
    appliedTop: Math.min(input.savedTop, maxScrollTop),
    done: true
  }
}
