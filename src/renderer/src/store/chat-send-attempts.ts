export interface ChatSendAttempt {
  clientRequestId: string
  fingerprint: string
}

export function newChatClientRequestId(channel: 'bot' | 'agent'): string {
  return `${channel}-${crypto.randomUUID()}`
}

export class ChatSendAttemptRegistry {
  private readonly attempts = new Map<string, ChatSendAttempt>()

  resolve(key: string, fingerprint: string, channel: 'bot' | 'agent'): ChatSendAttempt {
    const existing = this.attempts.get(key)
    if (existing?.fingerprint === fingerprint) return existing
    const attempt = {
      clientRequestId: newChatClientRequestId(channel),
      fingerprint
    }
    this.attempts.set(key, attempt)
    return attempt
  }

  get(key: string): ChatSendAttempt | null {
    return this.attempts.get(key) ?? null
  }

  complete(key: string, clientRequestId: string): void {
    if (this.attempts.get(key)?.clientRequestId === clientRequestId) this.attempts.delete(key)
  }

  clear(key: string): void {
    this.attempts.delete(key)
  }
}
