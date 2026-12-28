import type { ChatMessage } from './contracts'

export type Attempt = NonNullable<ChatMessage['delegatedWork']> & { messageId: string; createdAt: string }

// Only combine visible delegations connected by a recorded retry. Parallel work
// on the same request and attempts outside the current audience stay separate.
export function requestProgress(messages: readonly ChatMessage[]) {
  const byTurn = new Map<string, ChatMessage>()
  const chains = new Map<string, Attempt[]>()
  const roots = new Map<string, string>()
  const recovered = new Set<string>()
  const sameRequest = (a: ChatMessage, b: ChatMessage) =>
    a.projectId === b.projectId && a.conversationId === b.conversationId &&
    a.audience === b.audience && a.presentationAnchor?.kind === 'obligation' &&
    b.presentationAnchor?.kind === 'obligation' && a.presentationAnchor.id === b.presentationAnchor.id

  for (const message of messages) {
    const work = message.delegatedWork
    if (!work) continue
    const prev = work.retryOfTurnId && byTurn.get(work.retryOfTurnId)
    const parent = prev && sameRequest(prev, message) && prev.delegatedWork?.status === 'failed' &&
      !prev.delegatedWork.taskId && !work.taskId ? prev : null
    const root = parent ? roots.get(parent.id) ?? message.id : message.id
    const chain = chains.get(root) ?? []
    // An ambiguous branch must not inherit a sibling's success.
    const extend = parent && chain.at(-1)?.id === work.retryOfTurnId
    const key = extend ? root : message.id
    const steps = extend ? chain : []
    roots.set(message.id, key)
    steps.push({ ...work, messageId: message.id, createdAt: message.createdAt })
    chains.set(key, steps)
    byTurn.set(work.id, message)
    if (work.status === 'succeeded' && work.hasResult) {
      for (const step of steps) if (step.status === 'failed') recovered.add(step.id)
    }
  }
  const items = messages.map(message => {
    const id = message.failedTurnId
    const original = id && byTurn.get(id)
    if (!id || !original || !sameRequest(message, original) || !recovered.has(id)) return message
    return { ...message, blocks: message.blocks.map(block =>
      block.kind === 'failure_notice' ? { ...block, recovered: true } : block) }
  })
  return { items, chains }
}
