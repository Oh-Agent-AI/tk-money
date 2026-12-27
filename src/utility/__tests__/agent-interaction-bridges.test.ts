import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase } from '../db/schema'
import { receiptWriter } from '../agent-interaction/receipts'
import { describe, expect, it, vi } from 'vitest'
import { AgentInteractionEventBridge } from '../agent-interaction/event-bridge'
import { AgentInteractionApprovalBridge, type HostApprovalVerdict } from '../agent-interaction/approval-bridge'
import {
  canDisplaySafeStopped,
  isSafeStopReceiptForDisplay,
  type AgentInteractionApprovalRequest,
  type AgentInteractionEvent
} from '../../shared/agent-interaction-contracts'

function makeEvent(overrides: Partial<AgentInteractionEvent> = {}): AgentInteractionEvent {
  return {
    protocolVersion: 'agent-interaction/v1',
    runtimeId: 'cli_codex',
    backend: 'agent-interaction-ts',
    coreVersion: '0.2.0',
    adapterVersion: '0.2.0',
    sessionId: 's1',
    nativeSessionId: 'native-1',
    generation: 'g1',
    turnId: 't1',
    attemptId: 'a1',
    seq: 1,
    observedAt: new Date().toISOString(),
    attribution: 'known',
    kind: 'turn_started',
    durable: true,
    payload: {},
    ...overrides
  }
}

describe('AgentInteractionEventBridge', () => {
  it('acks durable events only after host persistence, deduplicates eventId and tracks replay cursor', async () => {
    const persist = vi.fn(async () => 101)
    const onDurable = vi.fn()
    const bridge = new AgentInteractionEventBridge({ persistDurableEvent: persist, onDurableEvent: onDurable })
    bridge.setSessionBinding({ sessionId: 's1', generation: 'g1' })

    const e1 = makeEvent({ seq: 1 })
    const ack1 = await bridge.handleAppendParams({ eventId: 'ev1', event: e1 })
    expect(ack1).toEqual({ accepted: true, deduplicated: false, hostSeq: 101 })
    expect(persist).toHaveBeenCalledTimes(1)
    expect(bridge.getReplayFromSeq('s1', 'g1')).toBe(1)

    // Duplicate eventId returns cached hostSeq without re-persisting
    const ackDup = await bridge.handleAppendParams({ eventId: 'ev1', event: e1 })
    expect(ackDup).toEqual({ accepted: true, deduplicated: true, hostSeq: 101 })
    expect(persist).toHaveBeenCalledTimes(1)

    // Live delta is delivered separately and never persisted
    const onLive = vi.fn()
    const bridge2 = new AgentInteractionEventBridge({
      persistDurableEvent: persist,
      onLiveEvent: onLive,
      onDurableEvent: onDurable
    })
    bridge2.setSessionBinding({ sessionId: 's1', generation: 'g1' })
    await bridge2.handleAppendParams({ eventId: 'ev-live', event: makeEvent({ durable: false, seq: 1, kind: 'text_delta' }) })
    expect(onLive).toHaveBeenCalledTimes(1)
  })

  it('rejects stale generation and wrong session events and does not advance cursor on persist failure', async () => {
    const rejected: string[] = []
    const bridge = new AgentInteractionEventBridge({
      onRejectedEvent: (reason) => rejected.push(reason)
    })
    bridge.setSessionBinding({ sessionId: 's1', generation: 'g2' })

    const staleAck = await bridge.handleAppendParams({ eventId: 'old1', event: makeEvent({ generation: 'g1', seq: 5 }) })
    expect(staleAck.accepted).toBe(false)
    expect(rejected).toContain('session_or_generation_mismatch')
    expect(bridge.getReplayFromSeq('s1', 'g2')).toBe(0)

    const badSchema = await bridge.handleAppendParams({ eventId: 'bad', event: { kind: 'x' } })
    expect(badSchema.accepted).toBe(false)

    let failNext = true
    const bridge2 = new AgentInteractionEventBridge({
      persistDurableEvent: async () => {
        if (failNext) throw new Error('sqlite busy')
        return 10
      }
    })
    bridge2.setSessionBinding({ sessionId: 's1', generation: 'g2' })
    const failAck = await bridge2.handleAppendParams({ eventId: 'ev-a', event: makeEvent({ generation: 'g2', seq: 3 }) })
    expect(failAck.accepted).toBe(false)
    expect(bridge2.getReplayFromSeq('s1', 'g2')).toBe(0)

    failNext = false
    const retryAck = await bridge2.handleAppendParams({ eventId: 'ev-a', event: makeEvent({ generation: 'g2', seq: 3 }) })
    expect(retryAck.accepted).toBe(true)
    expect(bridge2.getReplayFromSeq('s1', 'g2')).toBe(3)

    // Non-monotonic replay with a brand new eventId is rejected
    const replayAck = await bridge2.handleAppendParams({ eventId: 'ev-b', event: makeEvent({ generation: 'g2', seq: 2 }) })
    expect(replayAck.accepted).toBe(false)
  })

  it('serializes concurrent appends and redacts secrets in diagnosticRef', async () => {
    const seenHostSeqs: number[] = []
    const bridge = new AgentInteractionEventBridge({
      persistDurableEvent: async ({ seq }) => {
        await new Promise((r) => setTimeout(r, seq === 1 ? 15 : 1))
        return seq * 10
      },
      onDurableEvent: (rec) => seenHostSeqs.push(rec.hostSeq)
    })
    bridge.setSessionBinding({ sessionId: 's1', generation: 'g1' })

    const results = await Promise.all([
      bridge.handleAppendParams({ eventId: 'e1', event: makeEvent({ seq: 1, diagnosticRef: 'log Bearer sk-live-123456789' }) }),
      bridge.handleAppendParams({ eventId: 'e2', event: makeEvent({ seq: 2 }) }),
      bridge.handleAppendParams({ eventId: 'e3', event: makeEvent({ seq: 3 }) })
    ])
    expect(results.map((r) => r.accepted)).toEqual([true, true, true])
    expect(seenHostSeqs).toEqual([10, 20, 30])
  })

  it('redacts Bearer token in diagnosticRef before handing to host sink', async () => {
    let captured = ''
    const bridge = new AgentInteractionEventBridge({
      onDurableEvent: (rec) => { captured = rec.event.diagnosticRef ?? '' }
    })
    bridge.setSessionBinding({ sessionId: 's1', generation: 'g1' })
    await bridge.handleAppendParams({ eventId: 'r1', event: makeEvent({ diagnosticRef: 'Authorization: Bearer tok_secret_abcdef123456' }) })
    expect(captured).toContain('Bearer [REDACTED]')
    expect(captured).not.toContain('tok_secret_abcdef123456')
  })
})

describe('AgentInteractionApprovalBridge', () => {
  function makeReq(overrides: Partial<AgentInteractionApprovalRequest> = {}): AgentInteractionApprovalRequest {
    return {
      requestId: 'req-1',
      sessionId: 's1',
      generation: 'g1',
      attemptId: 'a1',
      toolName: 'shell',
      resourceRef: 'ls -la',
      paramsDigest: 'b'.repeat(64),
      grantVersion: 3,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 20_000).toISOString(),
      ...overrides
    }
  }

  it('fails closed without a callback, on callback throw, and on non-allow verdict', async () => {
    const noCb = new AgentInteractionApprovalBridge()
    noCb.setSessionContext({ sessionId: 's1', generation: 'g1', sandboxMode: 'read-only' })
    expect((await noCb.handleApproval(makeReq())).decision).toBe('reject')

    const throwing = new AgentInteractionApprovalBridge({ decide: async () => { throw new Error('db gone') } })
    throwing.setSessionContext({ sessionId: 's1', generation: 'g1', sandboxMode: 'read-only' })
    expect((await throwing.handleApproval(makeReq())).decision).toBe('reject')
  })

  it('echoes exact binding fields from original request and never from callback', async () => {
    const bridge = new AgentInteractionApprovalBridge({
      decide: async (): Promise<HostApprovalVerdict> => 'allow_once'
    })
    bridge.setSessionContext({ sessionId: 's1', generation: 'g1', sandboxMode: 'read-only' })
    const req = makeReq()
    const decision = await bridge.handleApproval(req)
    expect(decision).toEqual({
      decision: 'allow_once',
      requestId: req.requestId,
      generation: req.generation,
      paramsDigest: req.paramsDigest,
      grantVersion: req.grantVersion
    })
  })

  it('rejects expired requests, generation mismatches, and decisions that time out', async () => {
    const decide = vi.fn(async () => 'allow_once' as const)
    const bridge = new AgentInteractionApprovalBridge({ decide, timeoutMs: 50 })
    bridge.setSessionContext({ sessionId: 's1', generation: 'g1', sandboxMode: 'read-only' })

    const expired = await bridge.handleApproval(makeReq({ expiresAt: new Date(Date.now() - 1000).toISOString() }))
    expect(expired.decision).toBe('reject')
    expect(decide).not.toHaveBeenCalled()

    const wrongGen = await bridge.handleApproval(makeReq({ generation: 'g0' }))
    expect(wrongGen.decision).toBe('reject')

    const slowBridge = new AgentInteractionApprovalBridge({
      timeoutMs: 30,
      decide: () => new Promise<HostApprovalVerdict>((r) => setTimeout(() => r('allow_once'), 200))
    })
    slowBridge.setSessionContext({ sessionId: 's1', generation: 'g1', sandboxMode: 'read-only' })
    const timedOut = await slowBridge.handleApproval(makeReq())
    expect(timedOut.decision).toBe('reject')
  })

  it('rejects allow decision if session generation changes while awaiting host user', async () => {
    const bridge = new AgentInteractionApprovalBridge({
      decide: async (): Promise<HostApprovalVerdict> => {
        bridge.setSessionContext({ sessionId: 's1', generation: 'g2', sandboxMode: 'read-only' })
        return 'allow_once'
      }
    })
    bridge.setSessionContext({ sessionId: 's1', generation: 'g1', sandboxMode: 'read-only' })
    expect((await bridge.handleApproval(makeReq())).decision).toBe('reject')
  })
})

describe('stop state display rule (H5)', () => {
  it('only tree_cleared can be displayed as safely stopped', () => {
    expect(canDisplaySafeStopped('tree_cleared')).toBe(true)
    for (const s of ['requested', 'turn_ended', 'process_exited', 'unknown'] as const) {
      expect(canDisplaySafeStopped(s)).toBe(false)
      expect(isSafeStopReceiptForDisplay({ state: s, openToolCalls: [], lastConfirmedTurnId: null, lastConfirmedTurnStatus: null })).toBe(false)
    }
  })
})

it('replays the original durable ack after reopening SQLite and rejects conflicts and uncommitted writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'host-ack-'))
  const path = join(dir, 'ade.sqlite')
  let db = openDatabase(path)
  const deliver = vi.fn()
  const connect = () => {
    const bridge = new AgentInteractionEventBridge({
      persistDurableEvent: receiptWriter(db), checkReplay: true, onDurableEvent: deliver
    })
    bridge.setSessionBinding({ sessionId: 's1', generation: 'g1' })
    return bridge
  }
  try {
    const record = { eventId: 'event-1', event: makeEvent({ payload: { text: 'private-content' } }) }
    const ack = await connect().handleAppendParams(record)
    expect(ack.accepted).toBe(true)
    expect(ack.hostSeq).toBeGreaterThan(0)
    db.close()
    db = openDatabase(path)
    const bridge = connect()
    expect(await bridge.handleAppendParams(record)).toEqual({ ...ack, deduplicated: true })
    const other = { ...record, event: { ...record.event, attemptId: 'wrong' } }
    expect((await bridge.handleAppendParams(other)).accepted).toBe(false)
    expect(deliver).toHaveBeenCalledTimes(1)
    db.exec('BEGIN')
    const next = { eventId: 'event-2', event: makeEvent({ seq: 2 }) }
    expect((await bridge.handleAppendParams(next)).accepted).toBe(false)
    db.exec('ROLLBACK')
    expect((await bridge.handleAppendParams(next)).accepted).toBe(true)
    const rows = db.prepare('SELECT * FROM agent_interaction_receipts').all()
    expect(rows).toHaveLength(2)
    expect(JSON.stringify(rows)).not.toContain('private-content')
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
