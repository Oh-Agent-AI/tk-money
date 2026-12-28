import { assertNever, type ChatBlock, type ChatMessage, type MessageAuthor } from './contracts'

export type BlockPresentation =
  | 'user_bubble'
  | 'document_flow'
  | 'compact_status'
  | 'structured_card'
  | 'artifact_row'
  | 'tool_disclosure'
  | 'summary_divider'

export interface BlockMeta {
  readonly presentation: BlockPresentation
  /** 是否可能进入用户气泡（仅当 author.kind === 'user' 时实际使用 user_bubble）。 */
  readonly isUserBubble: boolean
  /** 是否打断相邻同人连续署名（该块本身不与前后合并署名，前后也不能跨过它续署名）。 */
  readonly breaksSenderGroup: boolean
  /** 是否允许显示消息作者头；卡片与系统紧凑行通常为 false。 */
  readonly showAuthorHeader: boolean
  /** 是否允许在消息上下文菜单中回复。 */
  readonly canReply: boolean
  /** 是否允许作为「转到私聊继续讨论」的来源。 */
  readonly canDiscussInDirect: boolean
}

export const blockMeta: Readonly<Record<ChatBlock['kind'], BlockMeta>> = {
  text: {
    presentation: 'document_flow',
    isUserBubble: true,
    breaksSenderGroup: false,
    showAuthorHeader: true,
    canReply: true,
    canDiscussInDirect: true
  },
  thought: {
    presentation: 'tool_disclosure',
    isUserBubble: false,
    breaksSenderGroup: false,
    showAuthorHeader: false,
    canReply: false,
    canDiscussInDirect: false
  },
  plan: {
    presentation: 'structured_card',
    isUserBubble: false,
    breaksSenderGroup: true,
    showAuthorHeader: false,
    canReply: true,
    canDiscussInDirect: true
  },
  approval: {
    presentation: 'structured_card',
    isUserBubble: false,
    breaksSenderGroup: true,
    showAuthorHeader: false,
    canReply: true,
    canDiscussInDirect: true
  },
  work_order: {
    presentation: 'structured_card',
    isUserBubble: false,
    breaksSenderGroup: true,
    showAuthorHeader: false,
    canReply: true,
    canDiscussInDirect: true
  },
  runtime_permission: {
    presentation: 'structured_card',
    isUserBubble: false,
    breaksSenderGroup: true,
    showAuthorHeader: false,
    canReply: false,
    canDiscussInDirect: false
  },
  progress: {
    presentation: 'structured_card',
    isUserBubble: false,
    breaksSenderGroup: true,
    showAuthorHeader: false,
    canReply: true,
    canDiscussInDirect: true
  },
  report: {
    presentation: 'document_flow',
    isUserBubble: false,
    breaksSenderGroup: false,
    showAuthorHeader: true,
    canReply: true,
    canDiscussInDirect: true
  },
  retrospective: {
    presentation: 'document_flow',
    isUserBubble: false,
    breaksSenderGroup: false,
    showAuthorHeader: true,
    canReply: true,
    canDiscussInDirect: true
  },
  summary: {
    presentation: 'summary_divider',
    isUserBubble: false,
    breaksSenderGroup: true,
    showAuthorHeader: false,
    canReply: false,
    canDiscussInDirect: false
  },
  artifact_refs: {
    presentation: 'artifact_row',
    isUserBubble: false,
    breaksSenderGroup: false,
    showAuthorHeader: false,
    canReply: true,
    canDiscussInDirect: true
  },
  handoff: {
    presentation: 'structured_card',
    isUserBubble: false,
    breaksSenderGroup: true,
    showAuthorHeader: false,
    canReply: true,
    canDiscussInDirect: true
  },
  // V1.5 工作简报卡：事实段与自述段分区展示，自述明确标注是成员的说法；只读，不可回复
  work_brief: {
    presentation: 'structured_card',
    isUserBubble: false,
    breaksSenderGroup: true,
    showAuthorHeader: false,
    canReply: false,
    canDiscussInDirect: false
  },
  tool_activity: {
    presentation: 'tool_disclosure',
    isUserBubble: false,
    breaksSenderGroup: false,
    showAuthorHeader: false,
    canReply: false,
    canDiscussInDirect: false
  },
  timeline_event: {
    presentation: 'compact_status',
    isUserBubble: false,
    breaksSenderGroup: true,
    showAuthorHeader: false,
    canReply: false,
    canDiscussInDirect: false
  },
  quoted_message: {
    presentation: 'artifact_row',
    isUserBubble: false,
    breaksSenderGroup: false,
    showAuthorHeader: false,
    canReply: false,
    canDiscussInDirect: false
  },
  status: {
    presentation: 'compact_status',
    isUserBubble: false,
    breaksSenderGroup: true,
    showAuthorHeader: false,
    canReply: false,
    canDiscussInDirect: false
  },
  activity_group: {
    presentation: 'tool_disclosure',
    isUserBubble: false,
    breaksSenderGroup: false,
    showAuthorHeader: true,
    canReply: false,
    canDiscussInDirect: false
  },
  failure_notice: {
    presentation: 'document_flow',
    isUserBubble: false,
    breaksSenderGroup: true,
    showAuthorHeader: false,
    canReply: true,
    canDiscussInDirect: false
  }
}

export function getBlockPresentation(
  author: MessageAuthor,
  block: ChatBlock
): BlockPresentation {
  switch (block.kind) {
    case 'text':
      if (author.kind === 'user') return 'user_bubble'
      if (author.kind === 'system') return 'compact_status'
      return 'document_flow'
    case 'thought':
    case 'tool_activity':
      return 'tool_disclosure'
    case 'plan':
    case 'approval':
    case 'work_order':
    case 'runtime_permission':
    case 'handoff':
    case 'work_brief':
    case 'progress':
      return 'structured_card'
    case 'report':
    case 'retrospective':
      return 'document_flow'
    case 'summary':
      return 'summary_divider'
    case 'artifact_refs':
    case 'quoted_message':
      return 'artifact_row'
    case 'timeline_event':
    case 'status':
      return 'compact_status'
    case 'activity_group':
      return 'tool_disclosure'
    case 'failure_notice':
      return 'document_flow'
    default:
      return assertNever(block)
  }
}

export function blockBreaksSenderGroup(block: ChatBlock): boolean {
  return blockMeta[block.kind].breaksSenderGroup
}

export function messageBreaksSenderGroup(message: Pick<ChatMessage, 'blocks'>): boolean {
  return message.blocks.length === 0 || message.blocks.some(blockBreaksSenderGroup)
}

export function shouldShowAuthorHeader(
  author: MessageAuthor,
  block: ChatBlock,
  continuedSender = false
): boolean {
  if (continuedSender || author.kind === 'system') return false
  return blockMeta[block.kind].showAuthorHeader
}

export function canReplyToMessage(message: Pick<ChatMessage, 'blocks'>): boolean {
  return message.blocks.some((block) => blockMeta[block.kind].canReply)
}

export function canDiscussMessageInDirect(message: Pick<ChatMessage, 'blocks'>): boolean {
  return message.blocks.some((block) => blockMeta[block.kind].canDiscussInDirect)
}
