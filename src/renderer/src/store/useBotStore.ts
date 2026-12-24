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
import { reduceLiveTurn, type LiveTurnState } from './live-turn'
import { isQueuedSendReceipt, isUncertainSendReceipt, type SendState } from '@shared/chat/send-contract'
import type { InputQueueView } from '@shared/chat/input-queue'
import { ChatSendAttemptRegistry, newChatClientRequestId } from './chat-send-attempts'
import type { QuotedMessageRef } from '@shared/chat/contracts'

const MESSAGE_LIMIT = 200
// 仍有排队项时的低频队列轮询间隔
const QUEUE_POLL_MS = 2000
// send 的返回状态：宿主返回 queued 回执时按「已排队」立即返回，不进入阻塞路径
type BotSendOutcomeState = SendState | 'queued'
const emptyQueueView = (): InputQueueView => ({ items: [], lastDispatchError: null })
const sendAttempts = new ChatSendAttemptRegistry()
const sendTextsByProject = new Map<string, string>()
const sendQuotesByProject = new Map<string, QuotedMessageRef | null>()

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
// Agent 会话的实时记录订阅只建立一次（首次 load 时）；监听器按当前项目 id 过滤
let agentSessionBound = false
let agentSessionProjectId: string | null = null

interface BotStoreState {
  messages: BotMessage[]
  status: BotStatus | null
  /** 项目 Bot 的介绍（名字 / 一句话定位 / 工作方式说明）；未加载或失败时为 null */
  profile: BotProfile | null
  /** 介绍加载或保存失败的提示，显示在 Bot 设置面板里，不进对话的错误行 */
  profileError: string | null
  loading: boolean
  sending: boolean
  sendState: SendState
  acting: boolean
  error: string | null
  actedMessageIds: string[]
  /** 计划确认/调度回执更新后自增，触发计划卡片重新读取宿主回执 */
  planStateNonce: number
  /** 发送在途时驱动推来的实时回合（阶段 / 思考 / 工具行）；send 收尾即清空 */
  liveTurn: LiveTurnState | null
  /**
   * 已落库的那条 prompt 的 promptStartedAt：命中时不再渲染实时块（落库正文已是权威），
   * 实时回合状态保留；新 prompt 的 submitted 到来后 promptStartedAt 变化，自动恢复显示。
   */
  hiddenLiveTurnPromptAt: number | null
  /** 项目聊天走 team.send 时在途的 Manager 回合数；让同一套实时事件接线保持打开 */
  teamTurnCount: number
  /** 宿主权威的群聊输入队列投影；排队项不写进 messages，也不归属当前回合 */
  queuedInputs: InputQueueView
  load: (projectId: string) => Promise<void>
  loadProfile: (projectId: string) => Promise<void>
  /** 保存介绍（名字 / 定位 / 工作方式）；成功后更新 profile，失败置 profileError */
  saveProfile: (input: UpdateBotProfileInput) => Promise<BotProfile | null>
  send: (
    projectId: string,
    text: string,
    reconcile?: boolean,
    quotedMessageRef?: QuotedMessageRef | null
  ) => Promise<{ state: BotSendOutcomeState; submittedText: string }>
  /** 刷新宿主队列投影（发送后、取消后、轮询与 settle 后调用） */
  refreshQueuedInputs: (projectId: string) => Promise<void>
  /** 取消一项仍在排队的输入；已经派发的项取消不了 */
  cancelQueuedInput: (projectId: string, queueItemId: string) => Promise<boolean>
  noteDraftEdit: () => void
  act: (projectId: string, messageId: string, actionId: string, note?: string) => Promise<void>
  /** 基于卡片里的原需求重新生成预览（不自动确认） */
  regeneratePlan: (projectId: string, prompt: string) => Promise<void>
  /** 确认已成功但调度失败时只重试调度，不重复创建任务 */
  retryPlanDispatch: (projectId: string, previewToken: string) => Promise<void>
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
    closeLiveTurnIfNotPlanning(status)
    return status
  }

  // 实时块跟着两种回合走：用户消息发送在途时的理解回合，以及目标消息之后 Bot 在后台
  // 制定计划的回合（那时 send 已经返回，只剩状态是 planning）。
  // 回合已经开着（liveTurn 非空）时继续收记录：理解回合结束到状态变成 planning 之间有个空档，
  // 计划回合的「已提交」正好落在这里，不能丢。
  const isLiveTurnOpen = (): boolean =>
    get().sending || get().teamTurnCount > 0 || get().liveTurn !== null || get().status?.state === 'planning'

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
        closeLiveTurnIfNotPlanning(status)
        if (shouldRefresh({ messages, previous, next: status })) {
          await fetchMessages(activeProjectId, seq)
          await syncOperationalData(activeProjectId)
          if (seq !== requestSeq) return
        }
        // 每次轮询顺带刷新宿主队列投影；队列非空时由 ensurePolling 维持 2 秒节奏
        await refreshQueuedInputs(activeProjectId)
        if (seq !== requestSeq) return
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
    // 队列里还有等待派发的输入时加快心跳，尽快看到派发后的消息与清空后的队列；队列空时回到常规节奏
    const intervalMs =
      get().queuedInputs.items.length > 0 ? QUEUE_POLL_MS : pollIntervalMs(get().status)
    if (pollProjectId === projectId && pollTimer !== null && pollTimerMs === intervalMs) return
    stopPolling()
    pollProjectId = projectId
    pollTimerMs = intervalMs
    pollTimer = setInterval(() => pollTick(), intervalMs)
  }

  // 刷新宿主权威的输入队列投影。队列项不属于任何回合，也不写进消息流；
  // 刷新失败不盖住对话本体的错误，留给下一次轮询重试。
  const refreshQueuedInputs = async (projectId: string): Promise<void> => {
    const seq = requestSeq
    const bot = window.ade?.bot
    if (!bot || typeof bot.listQueuedInputs !== 'function') return
    try {
      const view = await bot.listQueuedInputs(projectId)
      if (seq !== requestSeq) return
      if (!view || !Array.isArray(view.items)) return
      set({
        queuedInputs: {
          items: view.items,
          lastDispatchError: view.lastDispatchError ?? null
        }
      })
      if (pollProjectId === projectId) ensurePolling(projectId)
    } catch {
      // 队列投影失败不打断对话，也不清空已有的排队展示
    }
  }

  // send / act / pause 返回后按最新状态补齐：流程可能已经推进（发出卡片、报告），
  // 也可能才刚开始，两种情况都以服务端状态为准。
  const settle = async (projectId: string, seq: number): Promise<void> => {
    await fetchMessages(projectId, seq)
    if (seq !== requestSeq) return
    await syncOperationalData(projectId)
    if (seq !== requestSeq) return
    await refreshQueuedInputs(projectId)
    if (seq !== requestSeq) return
    ensurePolling(projectId)
  }

  /** Bot 状态离开 planning 后收起实时块；发送在途时由 send 收尾负责，这里不动 */
  const closeLiveTurnIfNotPlanning = (status: BotStatus | null): void => {
    const current = get()
    if (!current.sending && current.teamTurnCount === 0 && current.liveTurn && status && status.state !== 'planning') {
      set({ liveTurn: null, hiddenLiveTurnPromptAt: null })
    }
  }

  // 首次 load 时订阅 Agent 会话的实时记录，之后常驻（监听器按当前项目过滤）。
  // 测试环境没有 window.ade / agentSession 时安静跳过。
  const bindAgentSession = (): void => {
    if (agentSessionBound) return
    const session = window.ade?.agentSession
    if (!session || typeof session.onStatus !== 'function' || typeof session.onEvent !== 'function') {
      return
    }
    agentSessionBound = true
    session.onStatus((record) => {
      if (!isLiveTurnOpen()) return
      if (record.surface !== 'bot' || record.projectId !== agentSessionProjectId) return
      set({ liveTurn: reduceLiveTurn(get().liveTurn, record) })
    })
    session.onEvent((record) => {
      if (!isLiveTurnOpen()) return
      if (record.surface !== 'bot' || record.projectId !== agentSessionProjectId) return
      const next = reduceLiveTurn(get().liveTurn, record)
      if (next !== get().liveTurn) set({ liveTurn: next })
    })
  }

  return {
    messages: [],
    status: null,
    profile: null,
    profileError: null,
    loading: false,
    sending: false,
    sendState: 'draft',
    acting: false,
    error: null,
    actedMessageIds: [],
    planStateNonce: 0,
    liveTurn: null,
    hiddenLiveTurnPromptAt: null,
    teamTurnCount: 0,
    queuedInputs: emptyQueueView(),

    load: async (projectId) => {
      const seq = ++requestSeq
      bindAgentSession()
      agentSessionProjectId = projectId
      // 上一个项目还在途的发送 / 操作不再属于这里：作废它们的在途标记并清掉临时气泡，
      // 否则新项目最长 45 秒内发不了消息，还会显示别的项目的临时气泡。
      ++sendToken
      ++actToken
      stopPolling()
      set((s) => ({
        loading: true,
        error: null,
        sending: false,
        sendState: 'draft',
        acting: false,
        liveTurn: null,
        hiddenLiveTurnPromptAt: null,
        teamTurnCount: 0,
        queuedInputs: emptyQueueView(),
        messages: removePendingUserMessages(s.messages)
      }))
      try {
        await fetchMessages(projectId, seq)
      } catch (err) {
        if (seq === requestSeq) {
          set({ loading: false, error: extractErrorMessage(err) })
          // 拉取失败也保持心跳，等引擎恢复后靠 lastMessageId 差距自动补齐消息
          await refreshQueuedInputs(projectId)
          if (seq !== requestSeq) return
          ensurePolling(projectId)
        }
        return
      }
      if (seq === requestSeq) {
        await refreshQueuedInputs(projectId)
        if (seq !== requestSeq) return
        ensurePolling(projectId)
      }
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

    send: async (projectId, text, reconcile = false, quotedMessageRef = null) => {
      const existingAttempt = reconcile ? sendAttempts.get(projectId) : null
      if (reconcile && !existingAttempt) {
        // 渲染进程刷新丢失本地 attempt：只安全降级刷新消息并解锁，绝不自动重发
        const seq = requestSeq
        const token = sendToken
        sendAttempts.clear(projectId)
        sendTextsByProject.delete(projectId)
        sendQuotesByProject.delete(projectId)
        set((s) => ({ messages: removePendingUserMessages(s.messages) }))
        try {
          await fetchMessages(projectId, seq)
        } catch {
          // 拉取失败仍复位本地发送态，后续轮询或手动刷新补齐
        }
        if (seq === requestSeq && token === sendToken) {
          set({ sending: false, sendState: 'draft', error: null, liveTurn: null, hiddenLiveTurnPromptAt: null })
        }
        return { state: get().sendState, submittedText: text.trim() }
      }
      const trimmed = existingAttempt
        ? (sendTextsByProject.get(projectId) ?? text.trim())
        : text.trim()
      const activeQuote = existingAttempt
        ? (sendQuotesByProject.get(projectId) ?? null)
        : quotedMessageRef
      if (!trimmed) return { state: get().sendState, submittedText: trimmed }
      if (get().sendState === 'uncertain' && !reconcile) {
        return { state: 'uncertain', submittedText: trimmed }
      }

      // 已有在途回合：这次输入交给宿主队列，拿到排队回执就立即返回，不等前面的回合结束。
      // 不碰在途那次的 sending / sendState / 临时气泡 / 实时回合——排队项不属于当前回合，
      // 也不写进消息流（宿主真正派发时才落库 user 消息）。
      if (get().sending) {
        const requestId = newChatClientRequestId('bot')
        const seq = requestSeq
        set({ error: null })
        try {
          const response = await window.ade.bot.send(projectId, trimmed, requestId, activeQuote)
          if (seq !== requestSeq) return { state: response.sendState, submittedText: trimmed }
          if (isQueuedSendReceipt(response)) {
            await refreshQueuedInputs(projectId)
            return { state: 'queued', submittedText: trimmed }
          }
          if (isUncertainSendReceipt(response)) {
            set({ error: response.message })
            await refreshQueuedInputs(projectId)
            return { state: 'uncertain', submittedText: trimmed }
          }
          // 在途回合恰好收尾、宿主已立即完成这条输入：只合并消息，不覆盖在途那一侧的收尾状态
          set((s) => ({ messages: mergeMessages(s.messages, response.messages) }))
          await refreshQueuedInputs(projectId)
          return { state: 'completed', submittedText: trimmed }
        } catch (err) {
          if (seq === requestSeq) {
            set({ error: extractErrorMessage(err) })
            await refreshQueuedInputs(projectId)
          }
          return { state: 'failed', submittedText: trimmed }
        }
      }

      const fingerprint = activeQuote
        ? JSON.stringify({ text: trimmed, quotedMessageRef: activeQuote })
        : trimmed
      const seq = requestSeq
      const token = ++sendToken
      const attempt = existingAttempt ?? sendAttempts.resolve(projectId, fingerprint, 'bot')
      if (!existingAttempt) {
        sendTextsByProject.set(projectId, trimmed)
        sendQuotesByProject.set(projectId, activeQuote)
      }
      const submittedText = trimmed
      const pending = createPendingUserMessage(projectId, trimmed)
      set((s) => ({
        sending: true,
        sendState: 'sending',
        error: null,
        messages: appendPendingUserMessage(s.messages, pending)
      }))
      try {
        const response = await window.ade.bot.send(projectId, trimmed, attempt.clientRequestId, activeQuote)
        if (seq !== requestSeq) {
          if (token === sendToken) {
            set({ sending: false, liveTurn: null, hiddenLiveTurnPromptAt: null })
          }
          return { state: response.sendState, submittedText }
        }
        if (isUncertainSendReceipt(response)) {
          set((s) => ({
            messages: removePendingUserMessages(s.messages),
            sending: false,
            sendState: 'uncertain',
            error: response.message,
            liveTurn: null,
            hiddenLiveTurnPromptAt: null
          }))
          await settle(projectId, seq)
          return { state: 'uncertain', submittedText }
        }
        if (isQueuedSendReceipt(response)) {
          // 渲染层以为空闲、宿主其实正忙：撤销这次的临时气泡与在途标记，把输入交给队列投影
          sendAttempts.complete(projectId, attempt.clientRequestId)
          sendTextsByProject.delete(projectId)
          sendQuotesByProject.delete(projectId)
          if (token === sendToken) {
            set((s) => ({
              messages: removePendingUserMessages(s.messages),
              sending: false,
              sendState: 'draft',
              error: null
            }))
          }
          await refreshQueuedInputs(projectId)
          return { state: 'queued', submittedText }
        }
        const created = response.messages
        sendAttempts.complete(projectId, attempt.clientRequestId)
        sendTextsByProject.delete(projectId)
        sendQuotesByProject.delete(projectId)
        set((s) => ({
          messages: settlePendingUserMessages(s.messages, created),
          // 落库正文与实时块必须在同一次提交里切换：这条 prompt 的回复已落库时隐藏实时块，
          // 否则会同时出现「落库正文 + 实时预览」两份正文（ZCode 单一权威正文口径）。
          // 没有 bot 消息时保留原标记：清空只会让已隐藏的那份重复正文重新出现；
          // 新 prompt 的 submitted 会改写 promptStartedAt，旧标记自然失效。
          hiddenLiveTurnPromptAt: created.some((m) => m.role === 'bot')
            ? (s.liveTurn?.promptStartedAt ?? null)
            : s.hiddenLiveTurnPromptAt,
          sending: false,
          sendState: 'completed'
        }))
        await settle(projectId, seq)
        if (seq === requestSeq && get().status?.state !== 'planning') {
          set({ liveTurn: null, hiddenLiveTurnPromptAt: null })
        }
        return { state: 'completed', submittedText }
      } catch (err) {
        set((s) => ({ messages: removePendingUserMessages(s.messages) }))
        if (token === sendToken) {
          set({ sending: false, sendState: 'failed', liveTurn: null, hiddenLiveTurnPromptAt: null })
        }
        if (seq === requestSeq) {
          set({ error: extractErrorMessage(err) })
          await refreshQueuedInputs(projectId)
        }
        return { state: 'failed', submittedText }
      }
    },

    refreshQueuedInputs: async (projectId) => {
      await refreshQueuedInputs(projectId)
    },

    cancelQueuedInput: async (projectId, queueItemId) => {
      const bot = window.ade?.bot
      if (!bot || typeof bot.cancelQueuedInput !== 'function') return false
      const seq = requestSeq
      try {
        const cancelled = await bot.cancelQueuedInput(projectId, queueItemId)
        if (seq === requestSeq) await refreshQueuedInputs(projectId)
        return cancelled
      } catch (err) {
        if (seq === requestSeq) set({ error: extractErrorMessage(err) })
        return false
      }
    },

    noteDraftEdit: () => {
      if (get().sendState === 'uncertain' || get().sendState === 'completed') {
        set({ sendState: 'draft', error: null })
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
        set((s) => ({
          messages: mergeMessages(s.messages, created),
          acting: false,
          planStateNonce: s.planStateNonce + 1
        }))
        await settle(projectId, seq)
      } catch (err) {
        if (token === actToken) set({ acting: false })
        if (seq === requestSeq) {
          set((s) => ({
            error: extractErrorMessage(err),
            actedMessageIds: s.actedMessageIds.filter((id) => id !== messageId),
            planStateNonce: s.planStateNonce + 1
          }))
        }
      }
    },

    regeneratePlan: async (projectId, prompt) => {
      if (get().acting || get().sending) return
      const seq = requestSeq
      const token = ++actToken
      set({ acting: true, error: null })
      try {
        const created = await window.ade.bot.regeneratePlan(projectId, prompt)
        if (seq !== requestSeq) {
          if (token === actToken) set({ acting: false })
          return
        }
        set((s) => ({
          messages: mergeMessages(s.messages, created),
          acting: false,
          planStateNonce: s.planStateNonce + 1
        }))
        await settle(projectId, seq)
      } catch (err) {
        if (token === actToken) set({ acting: false })
        if (seq === requestSeq) set({ error: extractErrorMessage(err) })
      }
    },

    retryPlanDispatch: async (projectId, previewToken) => {
      const seq = requestSeq
      try {
        await window.ade.coordinator.retryDispatch(projectId, previewToken)
        if (seq !== requestSeq) return
        set((s) => ({ planStateNonce: s.planStateNonce + 1 }))
        await syncOperationalData(projectId)
      } catch (err) {
        if (seq === requestSeq) set({ error: extractErrorMessage(err) })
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
      // 没有选中项目，实时记录的监听也随之下线（agentSessionProjectId 置空后全部被过滤）
      agentSessionProjectId = null
      set({
        messages: [],
        status: null,
        profile: null,
        profileError: null,
        loading: false,
        sending: false,
        sendState: 'draft',
        acting: false,
        error: null,
        actedMessageIds: [],
        planStateNonce: 0,
        liveTurn: null,
        hiddenLiveTurnPromptAt: null,
        teamTurnCount: 0,
        queuedInputs: emptyQueueView()
      })
    }
  }
})

export function beginTeamManagerTurn(): void {
  useBotStore.setState((state) => ({ teamTurnCount: state.teamTurnCount + 1 }))
}

export function endTeamManagerTurn(): void {
  useBotStore.setState((state) => {
    const teamTurnCount = Math.max(0, state.teamTurnCount - 1)
    return {
      teamTurnCount,
      ...(teamTurnCount === 0 && state.status?.state !== 'planning'
        ? { liveTurn: null, hiddenLiveTurnPromptAt: null }
        : {})
    }
  })
}
