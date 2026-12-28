export type ChatCopyValue = string | number
export type ChatCopyId = `chat.${string}`

export interface ChatCopy {
  id: ChatCopyId
  values?: Readonly<Record<string, ChatCopyValue>>
}

export function chatCopy(
  id: ChatCopyId,
  values?: Readonly<Record<string, ChatCopyValue>>
): ChatCopy {
  return values === undefined ? { id } : { id, values }
}
