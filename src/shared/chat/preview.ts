import type { BotMessage } from '../contracts'
import { assertNever, type ChatBlock, type ChatMessage } from './contracts'
import type { ChatCopy } from './copy'

const DEFAULT_PREVIEW_CHARS = 80

export interface MessagePreviewOptions {
  linkedBotMessages?: Readonly<Record<string, BotMessage>>
  maxChars?: number
  translateCopy?: (copy: ChatCopy) => string
}

function normalizeInline(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

export function summarizeChatBlock(
  block: ChatBlock,
  linkedBotMessages: Readonly<Record<string, BotMessage>> = {},
  translateCopy?: (copy: ChatCopy) => string
): string {
  switch (block.kind) {
    case 'text':
      return normalizeInline(block.text)
    case 'thought':
      return ''
    case 'plan':
      return linkedBotMessages[block.sourceMessageId]?.text
        ? normalizeInline(linkedBotMessages[block.sourceMessageId]!.text)
        : '计划预览'
    case 'approval':
      return linkedBotMessages[block.sourceMessageId]?.text
        ? normalizeInline(linkedBotMessages[block.sourceMessageId]!.text)
        : '待确认事项'
    case 'work_order':
      return linkedBotMessages[block.sourceMessageId]?.text
        ? normalizeInline(linkedBotMessages[block.sourceMessageId]!.text)
        : '工单待确认'
    case 'runtime_permission':
      return `权限请求：${normalizeInline(block.title)}`
    case 'progress':
      return linkedBotMessages[block.sourceMessageId]?.text
        ? normalizeInline(linkedBotMessages[block.sourceMessageId]!.text)
        : '任务进展'
    case 'report':
      return linkedBotMessages[block.sourceMessageId]?.text
        ? normalizeInline(linkedBotMessages[block.sourceMessageId]!.text)
        : '报告'
    case 'retrospective':
      return linkedBotMessages[block.sourceMessageId]?.text
        ? normalizeInline(linkedBotMessages[block.sourceMessageId]!.text)
        : '复盘'
    case 'summary':
      return '对话摘要'
    case 'artifact_refs':
      return `产物引用（${block.refs.length}）`
    case 'handoff':
      return '交接工作包'
    case 'work_brief':
      return '工作简报'
    case 'tool_activity':
      return `工具：${normalizeInline(block.label)}`
    case 'timeline_event':
      return normalizeInline(block.summary)
    case 'quoted_message':
      return block.quote.authorized && block.quote.excerpt
        ? `引用：${normalizeInline(block.quote.excerpt)}`
        : '引用内容不可用'
    case 'status':
      return normalizeInline(block.text)
    case 'activity_group':
      return translateCopy ? normalizeInline(translateCopy(block.title)) : ''
    case 'failure_notice':
      return translateCopy ? normalizeInline(translateCopy(block.failure.title)) : ''
    default:
      return assertNever(block)
  }
}

/**
 * 列表/会话列表安全摘要：跳过 thought（推理过程不进列表预览），
 * 未授权引用只输出固定脱敏文案，绝不回退到原文、标题、路径或任务名。
 */
export function messagePreviewText(
  message: Pick<ChatMessage, 'blocks' | 'quotedRef'>,
  options: MessagePreviewOptions = {}
): string {
  const maxChars = Math.max(1, Math.floor(options.maxChars ?? DEFAULT_PREVIEW_CHARS))
  const parts: string[] = []
  for (const block of message.blocks) {
    const text = summarizeChatBlock(block, options.linkedBotMessages ?? {}, options.translateCopy)
    if (text) parts.push(text)
    if (parts.join(' ').length >= maxChars) break
  }
  if (parts.length === 0 && message.quotedRef) {
    parts.push(
      message.quotedRef.authorized && message.quotedRef.excerpt
        ? `引用：${normalizeInline(message.quotedRef.excerpt)}`
        : '引用内容不可用'
    )
  }
  const joined = normalizeInline(parts.join(' · ')) || '[暂无可预览内容]'
  const chars = Array.from(joined)
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : joined
}
