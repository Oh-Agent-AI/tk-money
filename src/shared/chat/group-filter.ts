import type { ChatMessage } from './contracts'

export type ProjectGroupMessageFilter = 'all' | 'discuss' | 'cards' | 'updates'

const CARD_KINDS = new Set([
  'plan', 'approval', 'runtime_permission', 'handoff', 'artifact_refs',
  'progress', 'report', 'retrospective', 'summary'
])
const UPDATE_KINDS = new Set(['timeline_event', 'status'])

export function filterProjectGroupMessages(
  messages: readonly ChatMessage[],
  filter: ProjectGroupMessageFilter
): ChatMessage[] {
  if (filter === 'all') return [...messages]
  return messages.filter(message => {
    if (filter === 'cards') return message.blocks.some(block => CARD_KINDS.has(block.kind))
    if (filter === 'updates') {
      return message.author.kind === 'system' || message.blocks.some(block => UPDATE_KINDS.has(block.kind))
    }
    return message.blocks.some(block => block.kind === 'text' || block.kind === 'quoted_message') &&
      !message.blocks.some(block => CARD_KINDS.has(block.kind) || UPDATE_KINDS.has(block.kind))
  })
}
