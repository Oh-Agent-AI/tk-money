import type { ChatActivityItem } from '@shared/chat/contracts'
import type { ChatCopy } from '@shared/chat/copy'

export const GROUP_SUMMARY_COPY_ID = 'chat.activity.groupSummary' as const

export function buildGroupSummaryCopy(
  items: readonly ChatActivityItem[],
  translateLabel: (copy: ChatCopy) => string,
  fallbackTopic: string,
  fallbackCount?: number
): ChatCopy {
  const topics: string[] = []
  for (const item of items) {
    const label = translateLabel(items.length === 1 ? item.summary : item.label).trim()
    if (label && !topics.includes(label)) topics.push(label)
    if (topics.length >= 2) break
  }
  const count = items.length > 0 ? items.length : (fallbackCount ?? 0)
  return {
    id: GROUP_SUMMARY_COPY_ID,
    values: {
      topics: topics.length > 0 ? topics.join(' · ') : fallbackTopic,
      count
    }
  }
}

export function activityStatusCopyId(status: ChatActivityItem['status']): ChatCopy['id'] {
  switch (status) {
    case 'succeeded':
      return 'chat.activity.status.succeeded'
    case 'pending':
      return 'chat.activity.status.pending'
    case 'failed':
      return 'chat.activity.status.failed'
    case 'unknown':
      return 'chat.activity.status.unknown'
  }
}
