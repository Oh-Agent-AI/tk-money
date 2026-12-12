import type { BotMessage, BotStatus } from '@shared/contracts'

/** Bot 正忙（制定计划 / 执行 / 等人决策）时的轮询间隔。 */
export const BUSY_POLL_MS = 2000

/**
 * 空闲时的轮询间隔。空闲也必须保持轮询：后端会定时（目前每 10 分钟）做到期检查，
 * 可能在用户没有任何操作时往对话里发周报或周期复盘卡片，
 * 停止轮询的话这类消息要等到用户操作或重开应用才看得到。
 */
export const IDLE_POLL_MS = 30000

/** Bot 正忙（制定计划 / 执行 / 等人决策）时需要快轮询。 */
export function isBotActive(status: BotStatus | null): boolean {
  return (
    status?.state === 'planning' ||
    status?.state === 'running' ||
    status?.state === 'waiting'
  )
}

/** 轮询间隔：忙时 2 秒一次；空闲（含 paused、未知状态）保持 30 秒慢心跳。 */
export function pollIntervalMs(status: BotStatus | null): number {
  return isBotActive(status) ? BUSY_POLL_MS : IDLE_POLL_MS
}

// 状态所指的最后一条消息不在本地列表里，说明 Bot 已经发了新消息而界面还没拿到。
// 这里不能拿“上一次的状态”做比较：act 返回时流程往往已经跑完，拿到的状态一开始
// 就指向新消息，之后再轮询也看不到“变化”，消息会永远差一步。
export function hasCaughtUp(messages: BotMessage[], status: BotStatus | null): boolean {
  const lastId = status?.lastMessageId
  if (!lastId) return true
  return messages.some((message) => message.id === lastId)
}

/** 一次轮询之后要不要重新拉取消息与运营数据：有新消息，或流程刚停下来（任务状态可能已变）。 */
export function shouldRefresh(input: {
  messages: BotMessage[]
  previous: BotStatus | null
  next: BotStatus
}): boolean {
  const active = isBotActive(input.next)
  if (!hasCaughtUp(input.messages, input.next)) return true
  return isBotActive(input.previous) && !active
}

/**
 * 何时停止轮询：只由 store 在切换项目（load）或项目清空（reset）时停止；
 * 轮询本身不再因为「流程结束」而停止 —— 否则空闲期间定时产生的消息永远看不到。
 * 空闲与忙之间靠 pollIntervalMs 切换节奏，见 useBotStore 的 ensurePolling。
 */
