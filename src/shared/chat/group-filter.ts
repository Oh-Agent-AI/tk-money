import type { ChatMessage } from './contracts'

export type ProjectGroupMessageFilter = 'all' | 'discuss' | 'cards' | 'updates'

const CARD_KINDS = new Set([
  'plan', 'approval', 'work_order', 'runtime_permission', 'handoff', 'artifact_refs',
  'retrospective', 'summary'
])
// 进展汇报与执行报告属于任务动态；复盘/总结卡保留在正式卡片。
const UPDATE_KINDS = new Set(['progress', 'report', 'timeline_event', 'status'])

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
