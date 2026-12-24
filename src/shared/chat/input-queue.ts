import type { QuotedMessageRef } from './contracts'

/**
 * 用户输入排队（宿主权威队列的投影）。
 *
 * 口径对齐 ZCode：队列只有一份事实源，在宿主（主进程）里；渲染层不维护 accepted queue，
 * 只消费这里投影出来的项。排队项在真正派发之前不写进任何回合：既不落库 user 消息，
 * 也不归属到正在跑的那一回合（turnId 是权威身份，不能靠「最近一条」推断归属）。
 *
 * 队列不持久化：宿主进程退出即丢，客户端对账后由用户决定是否重发。
 */

/** 排队中的一项用户输入 */
export interface QueuedInputItem {
  /** 队列项 id：面板 = turnId；群聊 / 项目群 = queueItemId */
  queueItemId: string
  /** 1 起的排队位置 */
  position: number
  /** 用户原话（只存原话，不含宿主拼装的指路行 / 摘录） */
  text: string
  /** 幂等键；宿主没有独立幂等键的排队项为 null */
  clientRequestId: string | null
  /** 引用消息（群聊 / 项目群） */
  quotedMessageRef?: QuotedMessageRef | null
  /** 入队时间（epoch ms） */
  queuedAt: number
}

/** 最近一次排队项派发失败的说明 */
export interface QueuedInputDispatchError {
  queueItemId: string
  message: string
  at: number
}

/** 某个范围（会话 / 项目）当前的输入队列 */
export interface InputQueueView {
  items: QueuedInputItem[]
  /** 最近一次排队项派发失败的说明；同一范围下一次提交新输入时清空 */
  lastDispatchError: QueuedInputDispatchError | null
}

/** 一次「已入队」的回执：这条输入没有被执行，等前面的回合结束后按 FIFO 派发 */
export interface QueuedInputReceipt {
  queueItemId: string
  position: number
}

export type InputQueueSurface = 'agent_session' | 'bot' | 'team'

