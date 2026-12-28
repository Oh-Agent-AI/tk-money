import {
  agentInteractionEventSchema,
  type AgentInteractionEvent,
  type AgentInteractionJournalAck
} from '../../shared/agent-interaction-contracts'

export interface SessionEventBinding {
  sessionId: string
  generation: string
}

export interface DurableEventRecord {
  hostSeq: number
  eventId: string
  sessionId: string
  generation: string
  seq: number
  event: AgentInteractionEvent
}

type Receipt = number | { hostSeq: number; deduplicated: boolean }

export interface EventBridgeOptions {
  maxRememberedEventIds?: number
  checkReplay?: boolean
  persistDurableEvent?: (record: Omit<DurableEventRecord, 'hostSeq'>, replayOnly?: boolean) => Promise<Receipt> | Receipt
  onLiveEvent?: (event: AgentInteractionEvent, eventId: string) => void
  onDurableEvent?: (record: DurableEventRecord) => void
  onRejectedEvent?: (reason: string, sessionId: string | null) => void
}

function redactDiagnosticRef(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-[REDACTED]')
}

/**
 * Sidecar → 宿主技术事件桥（单队列串行处理，保证 seq 与 journalAck 顺序一致）：
 * - 核对 sessionId + generation（旧 generation / 跨会话事件一律拒收）；
 * - eventId 去重（重复 durable 请求幂等返回原 hostSeq 的 journalAck）；
 * - durable 事件只有宿主技术接收器成功登记后才返回 accepted:true 的 journalAck；
 * - journalAck 与模型正文都只是技术事实，绝不触发任务完成或产物签收。
 */
export class AgentInteractionEventBridge {
  private readonly seenEventIds = new Map<string, number>()
  private readonly maxSeen: number
  private readonly lastSeqByStream = new Map<string, number>()
  private nextHostSeq = 0
  private readonly bindings = new Map<string, SessionEventBinding>()
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly options: EventBridgeOptions = {}) {
    this.maxSeen = options.maxRememberedEventIds ?? 50_000
  }

  setSessionBinding(binding: SessionEventBinding): void {
    this.bindings.set(binding.sessionId, { ...binding })
  }

  clearSessionBinding(sessionId: string): void {
    this.bindings.delete(sessionId)
    const prefix = `${sessionId}\u0000`
    for (const key of Array.from(this.lastSeqByStream.keys())) {
      if (key.startsWith(prefix)) this.lastSeqByStream.delete(key)
    }
  }

  getReplayFromSeq(sessionId: string, generation: string): number {
    return this.lastSeqByStream.get(`${sessionId}\u0000${generation}`) ?? 0
  }

  handleAppendParams(params: unknown): Promise<AgentInteractionJournalAck> {
    const run = this.queue.then(() => this.processOne(params))
    this.queue = run.catch(() => undefined)
    return run
  }

  private async processOne(params: unknown): Promise<AgentInteractionJournalAck> {
    const record = params && typeof params === 'object' && !Array.isArray(params)
      ? params as Record<string, unknown>
      : {}
    const eventId = typeof record.eventId === 'string' && record.eventId ? record.eventId : null
    const parsed = agentInteractionEventSchema.safeParse(record.event)
    if (!eventId || !parsed.success) {
      this.options.onRejectedEvent?.('invalid_event_envelope', null)
      return { accepted: false, deduplicated: false, hostSeq: 0 }
    }
    const rawEvent = parsed.data
    const event: AgentInteractionEvent = rawEvent.diagnosticRef
      ? { ...rawEvent, diagnosticRef: redactDiagnosticRef(rawEvent.diagnosticRef) }
      : rawEvent

    const binding = this.bindings.get(event.sessionId)
    if (!binding || binding.generation !== event.generation) {
      this.options.onRejectedEvent?.('session_or_generation_mismatch', event.sessionId)
      return { accepted: false, deduplicated: false, hostSeq: 0 }
    }

    const streamKey = `${event.sessionId}\u0000${event.generation}`
    const previousSeq = this.lastSeqByStream.get(streamKey) ?? 0
    const key = JSON.stringify([event.sessionId, event.generation, eventId])
    const knownSeq = event.durable && this.options.checkReplay ? undefined : this.seenEventIds.get(key)
    if (knownSeq !== undefined) {
      return { accepted: true, deduplicated: true, hostSeq: event.durable ? knownSeq : 0 }
    }
    if (event.seq <= previousSeq && !(event.durable && this.options.persistDurableEvent && this.options.checkReplay)) {
      this.options.onRejectedEvent?.('non_monotonic_seq', event.sessionId)
      return { accepted: false, deduplicated: false, hostSeq: 0 }
    }

    if (!event.durable) {
      this.rememberEventId(key, 0)
      this.lastSeqByStream.set(streamKey, event.seq)
      this.options.onLiveEvent?.(event, eventId)
      return { accepted: true, deduplicated: false, hostSeq: 0 }
    }

    if (!this.options.persistDurableEvent) {
      this.nextHostSeq += 1
      const hostSeq = this.nextHostSeq
      this.rememberEventId(key, hostSeq)
      this.lastSeqByStream.set(streamKey, event.seq)
      this.options.onDurableEvent?.({ hostSeq, eventId, sessionId: event.sessionId, generation: event.generation, seq: event.seq, event })
      return { accepted: true, deduplicated: false, hostSeq }
    }

    try {
      const receipt = await this.options.persistDurableEvent({
        eventId,
        sessionId: event.sessionId,
        generation: event.generation,
        seq: event.seq,
        event
      }, event.seq <= previousSeq)
      const hostSeq = typeof receipt === 'number' ? receipt : receipt.hostSeq
      if (!Number.isSafeInteger(hostSeq) || hostSeq < 1) throw new Error('invalid event receipt')
      if (typeof receipt !== 'number' && receipt.deduplicated) {
        this.lastSeqByStream.set(streamKey, Math.max(previousSeq, event.seq))
        return { accepted: true, deduplicated: true, hostSeq }
      }
      this.rememberEventId(key, hostSeq)
      this.lastSeqByStream.set(streamKey, event.seq)
      this.options.onDurableEvent?.({ hostSeq, eventId, sessionId: event.sessionId, generation: event.generation, seq: event.seq, event })
      return { accepted: true, deduplicated: false, hostSeq }
    } catch {
      this.options.onRejectedEvent?.('persist_failed', event.sessionId)
      return { accepted: false, deduplicated: false, hostSeq: 0 }
    }
  }

  private rememberEventId(eventId: string, hostSeq: number): void {
    if (this.seenEventIds.size >= this.maxSeen) {
      const oldest = this.seenEventIds.keys().next().value as string | undefined
      if (oldest !== undefined) this.seenEventIds.delete(oldest)
    }
    this.seenEventIds.set(eventId, hostSeq)
  }
}
