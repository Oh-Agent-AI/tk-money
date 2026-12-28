import type { ChatMessage, ChatPresentationAnchor } from './contracts'

export interface WorkRoundGroupItem {
  kind: 'work_round'
  id: string
  groupKey: string
  anchor: ChatPresentationAnchor
  messages: ChatMessage[]
}

export type WorkRoundDisplayItem =
  | { kind: 'single'; message: ChatMessage }
  | WorkRoundGroupItem

export function presentationAnchorKey(anchor?: ChatPresentationAnchor | null): string | null {
  if (!anchor || !anchor.id) return null
  return `${anchor.kind}:${anchor.id}`
}

/**
 * 只折叠可合并的活动/委派/里程碑行：
 * 用户请求、成员交付正文、管家结论、正式卡片、失败与审批通知一律保持可见行。
 */
export function isFoldableWorkRoundMessage(message: ChatMessage): boolean {
  const anchor = message.presentationAnchor
  if (!anchor) return false
  if (anchor.role !== 'delegation' && anchor.role !== 'activity') return false
  if (message.author.kind === 'user') return false
  if (message.taskId && anchor.role === 'activity' && message.blocks.some((b) => b.kind === 'plan')) return false
  return message.blocks.every(
    (block) =>
      block.kind === 'activity_group' ||
      block.kind === 'status' ||
      block.kind === 'artifact_refs'
  )
}

export function buildWorkRoundDisplayItems(
  messages: readonly ChatMessage[],
  options: { groupWorkRounds?: boolean } = {}
): WorkRoundDisplayItem[] {
  if (!options.groupWorkRounds) {
    return messages.map((message) => ({ kind: 'single', message }))
  }

  const out: WorkRoundDisplayItem[] = []
  let index = 0
  while (index < messages.length) {
    const first = messages[index]!
    const anchorKey = presentationAnchorKey(first.presentationAnchor)
    if (!anchorKey || !isFoldableWorkRoundMessage(first)) {
      out.push({ kind: 'single', message: first })
      index += 1
      continue
    }

    const run: ChatMessage[] = [first]
    let cursor = index + 1
    while (cursor < messages.length) {
      const next = messages[cursor]!
      if (
        presentationAnchorKey(next.presentationAnchor) !== anchorKey ||
        !isFoldableWorkRoundMessage(next) ||
        (next.audience ?? 'team') !== (first.audience ?? 'team') ||
        next.projectId !== first.projectId ||
        next.conversationId !== first.conversationId
      ) {
        break
      }
      run.push(next)
      cursor += 1
    }

    if (run.length >= 2 && first.presentationAnchor) {
      const groupKey = `${anchorKey}:${first.id}:${run[run.length - 1]!.id}`
      out.push({
        kind: 'work_round',
        id: `work-round:${groupKey}`,
        groupKey,
        anchor: first.presentationAnchor,
        messages: run
      })
    } else {
      for (const item of run) out.push({ kind: 'single', message: item })
    }
    index = cursor
  }
  return out
}
