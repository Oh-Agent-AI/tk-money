import { describe, expect, it } from 'vitest'
import type { BotMessage, BotStatus } from '@shared/contracts'
import {
  BUSY_POLL_MS,
  IDLE_POLL_MS,
  hasCaughtUp,
  isBotActive,
  pollIntervalMs,
  shouldRefresh
} from './bot-sync'

function status(state: BotStatus['state'], lastMessageId: string | null = null): BotStatus {
  return { projectId: 'p1', state, activeTaskId: null, activeTaskIds: [], pendingPlanPreviewToken: null, lastMessageId }
}

function message(id: string): BotMessage {
  return {
    id,
    projectId: 'p1',
    role: 'bot',
    kind: 'text',
    text: id,
    plan: null,
    preFlight: [],
    actions: [],
    taskId: null,
    runId: null,
    createdAt: '2026-12-12T00:00:00.000Z',
    actedAt: null,
    retrospectiveId: null,
    generatedBy: null
  }
}

describe('isBotActive', () => {
  it('keeps polling while planning, running or waiting for the human', () => {
    expect(isBotActive(status('planning'))).toBe(true)
    expect(isBotActive(status('running'))).toBe(true)
    expect(isBotActive(status('waiting'))).toBe(true)
  })

  it('does not poll an idle, paused or unknown bot', () => {
    expect(isBotActive(status('idle'))).toBe(false)
    expect(isBotActive(status('paused'))).toBe(false)
    expect(isBotActive(null)).toBe(false)
  })
})

describe('pollIntervalMs', () => {
  it('polls fast while the bot is planning, running or waiting', () => {
    expect(pollIntervalMs(status('planning'))).toBe(BUSY_POLL_MS)
    expect(pollIntervalMs(status('running'))).toBe(BUSY_POLL_MS)
    expect(pollIntervalMs(status('waiting'))).toBe(BUSY_POLL_MS)
    expect(BUSY_POLL_MS).toBe(2000)
  })

  it('keeps a slow heartbeat when idle so scheduled messages still arrive', () => {
    expect(pollIntervalMs(status('idle'))).toBe(IDLE_POLL_MS)
    expect(pollIntervalMs(status('paused'))).toBe(IDLE_POLL_MS)
    expect(pollIntervalMs(null)).toBe(IDLE_POLL_MS)
    expect(IDLE_POLL_MS).toBe(30000)
  })
})

describe('hasCaughtUp', () => {
  it('is behind when the status points at a message the list does not have', () => {
    expect(hasCaughtUp([message('m1')], status('waiting', 'm2'))).toBe(false)
  })

  it('is up to date when the last message is loaded or there is none yet', () => {
    expect(hasCaughtUp([message('m1'), message('m2')], status('waiting', 'm2'))).toBe(true)
    expect(hasCaughtUp([], status('idle', null))).toBe(true)
  })
})

describe('shouldRefresh', () => {
  it('refetches when the workflow finished before the action returned', () => {
    // act() 拿到的状态已经指向未加载的消息；之后的轮询状态不再变化
    const waiting = status('waiting', 'report')
    expect(
      shouldRefresh({ messages: [message('goal'), message('ack')], previous: waiting, next: waiting })
    ).toBe(true)
  })

  it('does not refetch when nothing new was posted', () => {
    const waiting = status('waiting', 'ack')
    expect(
      shouldRefresh({ messages: [message('goal'), message('ack')], previous: waiting, next: waiting })
    ).toBe(false)
  })

  it('refetches when the flow just stopped even without a new message', () => {
    expect(
      shouldRefresh({
        messages: [message('ack')],
        previous: status('running', 'ack'),
        next: status('idle', 'ack')
      })
    ).toBe(true)
  })

  it('refetches on the idle heartbeat when a scheduled message lands', () => {
    // 空闲期间的定时到期检查（周报 / 周期复盘）会推进 lastMessageId
    expect(
      shouldRefresh({
        messages: [message('ack')],
        previous: status('idle', 'ack'),
        next: status('idle', 'weekly_report')
      })
    ).toBe(true)
  })

  it('stays quiet on the idle heartbeat when nothing new was posted', () => {
    expect(
      shouldRefresh({
        messages: [message('ack')],
        previous: status('idle', 'ack'),
        next: status('idle', 'ack')
      })
    ).toBe(false)
  })
})
