import { create } from 'zustand'
import type { BotMessage, BotProfile, BotStatus, UpdateBotProfileInput } from '@shared/contracts'
import { useAdeStore } from './useAdeStore'
import { pollIntervalMs, shouldRefresh } from './bot-sync'
import {
  appendPendingUserMessage,
  createPendingUserMessage,
  isPendingMessage,
  reconcilePendingAfterFetch,
  removePendingUserMessages,
  settlePendingUserMessages
} from './pending-message'

const MESSAGE_LIMIT = 200

let pollTimer: ReturnType<typeof setInterval> | null = null
let pollProjectId: string | null = null
// 当前定时器的间隔，用于判断「状态变化后要不要换节奏」，避免无谓地重启定时器
let pollTimerMs: number | null = null
let requestSeq = 0
// 每次 send / act 自增；请求返回时用它判断“在途标记”是否还属于自己
let sendToken = 0
let actToken = 0
// 介绍加载的序号：项目切换时只让最后一次 getProfile 落地
let profileSeq = 0
// 轮询常驻后，一次抖动产生的错误不能一直挂在对话底部：之后的轮询成功就清掉它
let pollError: string | null = null

interface BotStoreState {
  messages: BotMessage[]
  status: BotStatus | null
  /** 项目 Bot 的介绍（名字 / 一句话定位 / 工作方式说明）；未加载或失败时为 null */
  profile: BotProfile | null
  /** 介绍加载或保存失败的提示，显示在 Bot 设置面板里，不进对话的错误行 */
  profileError: string | null
  loading: boolean
  sending: boolean
  acting: boolean
  error: string | null
  actedMessageIds: string[]
  load: (projectId: string) => Promise<void>
  loadProfile: (projectId: string) => Promise<void>
  /** 保存介绍（名字 / 定位 / 工作方式）；成功后更新 profile，失败置 profileError */
  saveProfile: (input: UpdateBotProfileInput) => Promise<BotProfile | null>
  send: (projectId: string, text: string) => Promise<void>
  act: (projectId: string, messageId: string, actionId: string, note?: string) => Promise<void>
  pause: (projectId: string) => Promise<void>
  reset: () => void
}

function extractErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function mergeMessages(existing: BotMessage[], incoming: BotMessage[]): BotMessage[] {
  const byId = new Map<string, BotMessage>()
  for (const message of existing) byId.set(message.id, message)
  for (const message of incoming) byId.set(message.id, message)
  return Array.from(byId.values()).sort((a, b) =>
    a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt.localeCompare(b.createdAt)
  )
}

async function syncOperationalData(projectId: string): Promise<void> {
  const ade = useAdeStore.getState()
  if (ade.selectedProjectId !== projectId) return
  await Promise.all([
    ade.refreshWorkbench().catch(() => undefined),
    ade.loadProjectData(projectId).catch(() => undefined)
  ])
}

export const useBotStore = create<BotStoreState>((set, get) => {
  const stopPolling = (): void => {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    pollTimerMs = null
    pollProjectId = null
  }

  const fetchMessages = async (projectId: string, seq: number): Promise<BotStatus> => {
    const [messages, status] = await Promise.all([
      window.ade.bot.listMessages(projectId, MESSAGE_LIMIT),
      window.ade.bot.status(projectId)
    ])
    if (seq !== requestSeq) return status
    // 等待后端回复期间的服务端列表以它为准；发送中的临时用户消息按规则保留或移除。
    // 只认属于本项目的临时消息，防止切换项目时把上一个项目的气泡带过来。
    const pending =
      get().messages.find((m) => isPendingMessage(m) && m.projectId === projectId) ?? null
    set({ messages: reconcilePendingAfterFetch(messages, pending), status, loading: false })
    return status
  }

  const clearPollError = (): void => {
    // 只清轮询自己留下的那条；用户操作产生的错误仍由下一次操作清除
    if (pollError !== null && get().error === pollError) set({ error: null })
    pollError = null
  }

  const pollTick = (): void => {
    const activeProjectId = pollProjectId
    if (!activeProjectId) return
    const seq = requestSeq
    void window.ade.bot
      .status(activeProjectId)
      .then(async (status) => {
        if (seq !== requestSeq) return
        clearPollError()
        const previous = get().status
        const messages = get().messages
        set({ status })
        if (shouldRefresh({ messages, previous, next: status })) {
          await fetchMessages(activeProjectId, seq)
          await syncOperationalData(activeProjectId)
          if (seq !== requestSeq) return
        }
        // 状态在忙 / 空闲之间切换时换轮询节奏；间隔没变时这是空操作
        ensurePolling(activeProjectId)
      })
      .catch((err: unknown) => {
        if (seq === requestSeq) {
          pollError = extractErrorMessage(err)
          set({ error: pollError })
        }
      })
  }

  // 只要选中了项目就一直轮询：忙（制定计划 / 执行 / 等人）时 2 秒一次，
  // 空闲时 30 秒一次 —— 后端的定时到期检查（周报 / 周期复盘）靠慢心跳拿到。
  // 只有 load（切换项目）和 reset（项目清空）会 stopPolling。
  const ensurePolling = (projectId: string): void => {
    const intervalMs = pollIntervalMs(get().status)
    if (pollProjectId === projectId && pollTimer !== null && pollTimerMs === intervalMs) return
    stopPolling()
    pollProjectId = projectId
    pollTimerMs = intervalMs
    pollTimer = setInterval(() => pollTick(), intervalMs)
  }

  // send / act / pause 返回后按最新状态补齐：流程可能已经推进（发出卡片、报告），
  // 也可能才刚开始，两种情况都以服务端状态为准。
  const settle = async (projectId: string, seq: number): Promise<void> => {
    await fetchMessages(projectId, seq)
    if (seq !== requestSeq) return
    await syncOperationalData(projectId)
    if (seq !== requestSeq) return
    ensurePolling(projectId)
  }

  return {
    messages: [],
    status: null,
    profile: null,
    profileError: null,
    loading: false,
    sending: false,
    acting: false,
    error: null,
    actedMessageIds: [],

    load: async (projectId) => {
      const seq = ++requestSeq
      // 上一个项目还在途的发送 / 操作不再属于这里：作废它们的在途标记并清掉临时气泡，
      // 否则新项目最长 45 秒内发不了消息，还会显示别的项目的临时气泡。
      ++sendToken
      ++actToken
      stopPolling()
      set((s) => ({
        loading: true,
        error: null,
        sending: false,
        acting: false,
        messages: removePendingUserMessages(s.messages)
      }))
      try {
        await fetchMessages(projectId, seq)
      } catch (err) {
        if (seq === requestSeq) {
          set({ loading: false, error: extractErrorMessage(err) })
          // 拉取失败也保持心跳，等引擎恢复后靠 lastMessageId 差距自动补齐消息
          ensurePolling(projectId)
        }
        return
      }
      if (seq === requestSeq) ensurePolling(projectId)
    },

    loadProfile: async (projectId) => {
      const seq = ++profileSeq
      // 换项目时先收起上一个项目的介绍：加载期间侧栏显示默认名字、面板显示加载中，
      // 保存也不可能落到旧项目上
      const current = get().profile
      if (current !== null && current.projectId !== projectId) {
        set({ profile: null, profileError: null })
      }
      try {
        const profile = await window.ade.bot.getProfile(projectId)
        // 项目已切换时丢弃过期介绍
        if (seq !== profileSeq) return
        set({ profile, profileError: null })
      } catch (err) {
        if (seq === profileSeq) {
          set({ profileError: extractErrorMessage(err) })
        }
      }
    },

    saveProfile: async (input) => {
      try {
        const profile = await window.ade.bot.updateProfile(input)
        set({ profile, profileError: null })
        return profile
      } catch (err) {
        set({ profileError: extractErrorMessage(err) })
        return null
      }
    },

    send: async (projectId, text) => {
      const trimmed = text.trim()
      if (!trimmed || get().sending) return
      const seq = requestSeq
      const token = ++sendToken
      // 先放一条临时用户消息，让用户立刻看到自己的话（外部 Agent 最长 45 秒才返回）
      const pending = createPendingUserMessage(projectId, trimmed)
      set((s) => ({
        sending: true,
        error: null,
        messages: appendPendingUserMessage(s.messages, pending)
      }))
      try {
        const created = await window.ade.bot.send(projectId, trimmed)
        if (seq !== requestSeq) {
          // 期间切换了项目：结果丢弃，只复位属于自己的在途标记
          if (token === sendToken) set({ sending: false })
          return
        }
        // 成功：移除临时消息，合并后端返回的真实消息（含本轮用户消息与回复）
        set((s) => ({ messages: settlePendingUserMessages(s.messages, created), sending: false }))
        await settle(projectId, seq)
      } catch (err) {
        // 失败：移除临时消息并显示错误
        set((s) => ({ messages: removePendingUserMessages(s.messages) }))
        if (token === sendToken) set({ sending: false })
        if (seq === requestSeq) set({ error: extractErrorMessage(err) })
      }
    },

    act: async (projectId, messageId, actionId, note) => {
      if (get().acting) return
      const seq = requestSeq
      const token = ++actToken
      set((s) => ({
        acting: true,
        error: null,
        actedMessageIds: s.actedMessageIds.includes(messageId)
          ? s.actedMessageIds
          : [...s.actedMessageIds, messageId]
      }))
      try {
        const created = await window.ade.bot.act(projectId, messageId, actionId, note)
        if (seq !== requestSeq) {
          if (token === actToken) set({ acting: false })
          return
        }
        set((s) => ({ messages: mergeMessages(s.messages, created), acting: false }))
        await settle(projectId, seq)
      } catch (err) {
        if (token === actToken) set({ acting: false })
        if (seq === requestSeq) {
          set((s) => ({
            error: extractErrorMessage(err),
            actedMessageIds: s.actedMessageIds.filter((id) => id !== messageId)
          }))
        }
      }
    },

    pause: async (projectId) => {
      const seq = requestSeq
      try {
        await window.ade.bot.pause(projectId)
        await settle(projectId, seq)
      } catch (err) {
        if (seq === requestSeq) set({ error: extractErrorMessage(err) })
      }
    },

    reset: () => {
      ++requestSeq
      ++profileSeq
      stopPolling()
      set({
        messages: [],
        status: null,
        profile: null,
        profileError: null,
        loading: false,
        sending: false,
        acting: false,
        error: null,
        actedMessageIds: []
      })
    }
  }
})
