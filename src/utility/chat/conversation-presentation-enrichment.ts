import {
  ENGINE_FAILURE_KINDS,
  classifyEngineFailure,
  toEngineFailureSummary,
  type EngineFailureKind,
  type EngineFailureSummary
} from '../../shared/engine-failure'
import type {
  ChatMessage,
  ConversationBudgetAttention
} from '../../shared/chat/contracts'

export interface TeamRowAnchorHint {
  id: string
  sourceKind: string
  sourceId: string | null
  replyToId: string | null
}

export interface PresentationTurnFact {
  work?: ChatMessage['delegatedWork']
  id: string
  status: string
  obligationId: string | null
  delegationMessageId: string | null
  sourceMessageId: string | null
}

export interface PresentationBatchFacts {
  obligationBySourceMessageId: Map<string, string>
  obligationByDelegationMessageId: Map<string, string>
  obligationByMemberTurnId: Map<string, string>
  turnById: Map<string, PresentationTurnFact>
  turnsByDelegationMessageId: Map<string, PresentationTurnFact[]>
}

const TURN_SOURCE_PREFIX = 'member_work_turn:'

export function memberTurnIdFromSourceId(sourceId: string | null): string | null {
  if (!sourceId || !sourceId.startsWith(TURN_SOURCE_PREFIX)) return null
  let rest = sourceId.slice(TURN_SOURCE_PREFIX.length)
  if (rest.endsWith(':reply')) rest = rest.slice(0, -':reply'.length)
  else if (rest.endsWith(':failed')) rest = rest.slice(0, -':failed'.length)
  return rest.trim() || null
}

function isEngineFailureKind(value: unknown): value is EngineFailureKind {
  return typeof value === 'string' && (ENGINE_FAILURE_KINDS as readonly string[]).includes(value)
}

export function parseStoredFailureSummary(payload: unknown): EngineFailureSummary | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const record = payload as Record<string, unknown>
  const raw = record.failure && typeof record.failure === 'object'
    ? (record.failure as Record<string, unknown>)
    : record
  if (!isEngineFailureKind(raw.kind) || typeof raw.message !== 'string') return null
  const retryable = typeof raw.retryable === 'boolean' ? raw.retryable : false
  return {
    runtime: typeof raw.runtime === 'string' ? raw.runtime : null,
    kind: raw.kind,
    code: typeof raw.code === 'string' ? raw.code : raw.code == null ? null : String(raw.code),
    retryable: raw.kind === 'result_unknown' ? false : retryable,
    message: raw.message,
    ...(typeof raw.retryAfterMs === 'number' ? { retryAfterMs: raw.retryAfterMs } : {})
  }
}

export function buildTurnFailureSummary(turn: {
  status: string
  blockerText: string | null
  resultSummary: string | null
}): EngineFailureSummary {
  const text =
    [turn.blockerText?.trim(), turn.resultSummary?.trim()].filter(Boolean).join('：') || turn.status
  if (turn.status === 'uncertain') {
    return { runtime: null, kind: 'result_unknown', code: null, retryable: false, message: text }
  }
  const classified = classifyEngineFailure({ message: text, source: 'delegation_failed' })
  const kind =
    turn.status === 'cancelled' && classified.kind === 'unknown' ? 'cancelled' : classified.kind
  return toEngineFailureSummary({
    ...classified,
    kind,
    retryable: kind === 'result_unknown' || kind === 'cancelled' ? false : classified.retryable,
    message: text
  })
}

function uniqueTurnIdsFromMessages(messages: readonly PresentationTurnFact[]): string[] {
  return [...new Set(messages.map((turn) => turn.id))]
}

/**
 * 在已完成受众过滤与投影之后，为每条消息写入只读 presentationAnchor。
 * 不可核对时显式写 null，不做跨义务猜测。
 */
export function attachPresentationAnchors(
  items: ChatMessage[],
  hintByItemId: ReadonlyMap<string, TeamRowAnchorHint>,
  facts: PresentationBatchFacts
): void {
  for (const item of items) {
    const hint = hintByItemId.get(item.id)
    if (!hint) {
      item.presentationAnchor = null
      continue
    }

    const anchorRole: 'request' | 'delegation' | 'reply' | 'review' | 'activity' =
      hint.sourceKind === 'member_reply'
        ? 'reply'
        : hint.sourceKind === 'manager_delegation'
          ? 'delegation'
          : hint.sourceKind === 'bot_message'
            ? 'review'
            : hint.sourceKind === 'message' || hint.sourceKind === 'quote'
              ? 'request'
              : 'activity'

    let turnId: string | null = null
    let obligationId: string | null = null

    const sourceTurnId = memberTurnIdFromSourceId(hint.sourceId)
    if (sourceTurnId && facts.turnById.has(sourceTurnId)) {
      turnId = sourceTurnId
    }

    if (facts.obligationBySourceMessageId.get(item.id)) {
      obligationId = facts.obligationBySourceMessageId.get(item.id)!
    } else if (facts.obligationByDelegationMessageId.get(item.id)) {
      obligationId = facts.obligationByDelegationMessageId.get(item.id)!
    }

    const turnsForItem: PresentationTurnFact[] = []
    if (turnId) {
      const direct = facts.turnById.get(turnId)
      if (direct) turnsForItem.push(direct)
    }
    const turnsByDelegation = facts.turnsByDelegationMessageId.get(item.id)
    if (turnsByDelegation) turnsForItem.push(...turnsByDelegation)

    if (!obligationId && turnId) {
      obligationId = facts.obligationByMemberTurnId.get(turnId) ?? facts.turnById.get(turnId)?.obligationId ?? null
    }

    const replyToId = hint.replyToId
    if (!obligationId && replyToId) {
      obligationId =
        facts.obligationBySourceMessageId.get(replyToId) ??
        facts.obligationByDelegationMessageId.get(replyToId) ??
        null
    }
    if (!turnId && replyToId) {
      const candidates = facts.turnsByDelegationMessageId.get(replyToId)
      const ids = candidates ? uniqueTurnIdsFromMessages(candidates) : []
      if (ids.length === 1) turnId = ids[0]!
    }

    if (!obligationId && turnsForItem.length > 0) {
      const obligations = new Set(
        turnsForItem
          .map((turn) => turn.obligationId)
          .filter((value): value is string => Boolean(value))
      )
      if (obligations.size === 1) {
        obligationId = [...obligations][0]!
      } else if (!turnId) {
        const ids = uniqueTurnIdsFromMessages(turnsForItem)
        if (ids.length === 1) turnId = ids[0]!
      }
    }

    if (obligationId) {
      const role =
        anchorRole === 'request' && hint.sourceKind !== 'message' && hint.sourceKind !== 'quote'
          ? 'review'
          : anchorRole
      item.presentationAnchor = { kind: 'obligation', id: obligationId, role }
      continue
    }

    if (turnId) {
      item.presentationAnchor = {
        kind: 'turn',
        id: turnId,
        role: anchorRole === 'request' ? 'activity' : anchorRole
      }
      continue
    }

    item.presentationAnchor = null
  }
}

function isFormalOrFailureBlock(message: ChatMessage): boolean {
  return message.blocks.some((block) =>
    block.kind === 'failure_notice' ||
    block.kind === 'plan' ||
    block.kind === 'approval' ||
    block.kind === 'work_order' ||
    block.kind === 'runtime_permission' ||
    block.kind === 'handoff' ||
    block.kind === 'work_brief' ||
    block.kind === 'report' ||
    block.kind === 'progress' ||
    block.kind === 'artifact_refs'
  )
}

/**
 * 同义务、同受众、成员完整正文已先出现且 >=80 字、管家后续正文逐字包含时，
 * 仅将重复片段替换为指向成员回复的 ChatCopy 链接提示；管家自己的结论与其余块全部保留。
 */
export function applyDeliveryDeduplication(items: ChatMessage[]): void {
  const repliesByObligation = new Map<string, Array<{
    messageId: string
    text: string
    audience: string
  }>>()

  for (const item of items) {
    const anchor = item.presentationAnchor
    if (!anchor || anchor.kind !== 'obligation') continue
    const obligationId = anchor.id
    const audience = item.audience ?? 'team'

    const isMemberReply =
      item.author.kind === 'agent' &&
      item.blocks.some((block) => block.kind === 'text') &&
      !isFormalOrFailureBlock(item)
    if (anchor.role === 'reply' && isMemberReply) {
      const fullText = item.blocks
        .flatMap((block) => (block.kind === 'text' ? [block.text] : []))
        .join('\n')
      if (Array.from(fullText).length >= 80) {
        const list = repliesByObligation.get(obligationId) ?? []
        list.push({ messageId: item.id, text: fullText, audience })
        repliesByObligation.set(obligationId, list)
      }
      continue
    }

    if (anchor.role !== 'review' || item.author.kind !== 'manager' || isFormalOrFailureBlock(item)) {
      continue
    }
    const priorReplies = repliesByObligation.get(obligationId)
    if (!priorReplies || priorReplies.length === 0) continue

    for (let ri = priorReplies.length - 1; ri >= 0; ri -= 1) {
      const candidate = priorReplies[ri]!
      if (candidate.audience !== audience) continue
      const textBlockIndex = item.blocks.findIndex(
        (block) => block.kind === 'text' && block.text.includes(candidate.text)
      )
      if (textBlockIndex < 0) continue
      const block = item.blocks[textBlockIndex]!
      if (block.kind !== 'text') continue
      const at = block.text.indexOf(candidate.text)
      const before = block.text.slice(0, at).trim()
      const after = block.text.slice(at + candidate.text.length).trim()
      const remaining = [before, after].filter(Boolean).join('\n\n').trim()
      if (!remaining) break

      const nextBlocks = [...item.blocks]
      nextBlocks[textBlockIndex] = { kind: 'text', text: remaining, format: block.format }
      item.blocks = nextBlocks
      item.deliveryDeduplicated = {
        copy: { id: 'chat.delivery.fullTextAbove', values: { messageId: candidate.messageId } },
        targetMessageId: candidate.messageId
      }
      break
    }
  }
}

export function isCostGateBlockText(text: string): boolean {
  return (
    text.includes('MANAGER_COST_NOT_AUTHORIZED') ||
    text.includes('COST_AUTHORIZATION_REVOKED') ||
    text.includes('SCHEDULER_COST_NOT_AUTHORIZED')
  )
}

export function resolveBudgetAttention(input: {
  budgetConfirmed: boolean
  pendingCostApprovalId?: string | null
  latestCostBlockedAt?: string | null
  lastAuthorizedAt?: string | null
}): ConversationBudgetAttention {
  if (input.pendingCostApprovalId) {
    return {
      state: 'action_required',
      copy: { id: 'chat.budget.actionRequired' },
      approvalId: input.pendingCostApprovalId
    }
  }
  if (
    input.latestCostBlockedAt &&
    (!input.lastAuthorizedAt || input.latestCostBlockedAt > input.lastAuthorizedAt)
  ) {
    return {
      state: 'action_required',
      copy: { id: 'chat.budget.actionRequired' }
    }
  }
  if (!input.budgetConfirmed) {
    return {
      state: 'informational',
      copy: { id: 'chat.budget.unconfirmedInfo' }
    }
  }
  return { state: 'none' }
}
