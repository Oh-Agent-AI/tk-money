import type { BotMessage } from '@shared/contracts'

export const LEGACY_ARCHIVE_TITLE = '旧私聊归档'

/** 旧私聊：conversation_key 为 NULL 的 bot_messages。项目聊天行一律排除。 */
export function isLegacyPrivateChatMessage(
  message: Pick<BotMessage, 'conversationKey'>
): boolean {
  return message.conversationKey == null
}

export function selectLegacyPrivateChatArchive(
  messages: readonly BotMessage[]
): BotMessage[] {
  return messages.filter(isLegacyPrivateChatMessage)
}

export function hostErrorText(err: unknown, fallback: string): string {
  const text = err instanceof Error ? err.message : String(err)
  return text.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '') || fallback
}
