import { create } from 'zustand'
import type { BotMessage } from '@shared/contracts'
import {
  audienceAtLeast,
  DEFAULT_USER_MESSAGE_AUDIENCE,
  parseMessageAudience,
  type MessageAudience
} from '@shared/orchestrator-audience'
import { beginTeamManagerTurn, endTeamManagerTurn } from './useBotStore'
import type { InputQueueView } from '@shared/chat/input-queue'
import {
  TEAM_MAX_MENTIONS,
  TEAM_PAGE_SIZE,
  type TeamMemberView,
  type TeamMessageView,
  type TeamQueuedInputReceipt,
  type TeamReceipt,
  type TeamSend,
  type TeamSendResponse
} from '@shared/team-contracts'

export const TEAM_SYNC_POLL_MS = 3_000
export const TEAM_INPUT_QUEUE_POLL_MS = 2_000
export const TEAM_CHANGE_PAGE_LIMIT = 200
export const TEAM_MAX_PAGE_ROUNDS = 20

export interface TeamFailedAttempt {
  clientRequestId: string
  fingerprint: string
  payload: TeamSend
}

export interface TeamDraftSession {
  draft: string
  selectedMentionIds: string[]
  requestReply: boolean
  replyToId: string | null
  taskId: string | null
  audience: MessageAudience
  audienceFloor: MessageAudience
  lastFailedAttempt: TeamFailedAttempt | null
  uncertainAttempts: TeamFailedAttempt[]
}

export const PRIVATE_COMPOSER_HINT =
  'Agent 看不到；公开回合不会参考；确认计划后，任务内容会对执行成员可见。'

export function composerAudienceLabel(audience: MessageAudience): string {
  if (audience === 'private') return '私密 · 仅你与管家可见'
  if (audience === 'control') return '管理 · 仅你与管家可见'
  return '团队可见'
}

export function messageAudienceLabel(audience: MessageAudience | null | undefined): string | null {
  if (audience === 'private') return '私密 · 仅你与管家可见'
  if (audience === 'control') return '管理 · 仅你与管家可见'
  return null
}

export function isUserProjectChatMessage(message: TeamMessageView, projectId?: string | null): boolean {
  if (projectId != null && message.projectId !== projectId) return false
  if (message.visibility === 'project' && message.publishedToProjectAt !== null) return true
  const audience = parseMessageAudience(message.audience, 'team')
  return (
    (audience === 'control' || audience === 'private') &&
    message.visibility === 'restricted' &&
    message.taskId == null
  )
}

export type TeamAuthorKind = 'user' | 'manager' | 'agent' | 'system'

export interface TeamAuthorDisplay {
  kind: TeamAuthorKind
  label: string
  badge: string
}

function extractErrorMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  return text.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '') || '操作失败'
}

export function newTeamClientRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `team-${crypto.randomUUID()}`
  }
  return `team-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export function isTeamQueuedInputReceipt(
  receipt: TeamSendResponse
): receipt is TeamQueuedInputReceipt {
  return receipt.sendState === 'queued'
}

export function isVisibleProjectMessage(
  message: TeamMessageView,
  projectId?: string | null
): boolean {
  return isUserProjectChatMessage(message, projectId)
}

export function mergeTeamMessages(
  existing: readonly TeamMessageView[],
  incoming: readonly TeamMessageView[],
  projectId: string
): TeamMessageView[] {
  const byId = new Map<string, TeamMessageView>()
  for (const item of existing) {
    if (isVisibleProjectMessage(item, projectId)) byId.set(item.id, item)
  }
  for (const item of incoming) {
    if (!isVisibleProjectMessage(item, projectId)) continue
    const prev = byId.get(item.id)
    if (!prev || item.revision >= prev.revision) byId.set(item.id, item)
  }
  return Array.from(byId.values()).sort((a, b) =>
    a.seq === b.seq ? a.id.localeCompare(b.id) : a.seq - b.seq
  )
}

export function resolveExplicitMentionIds(
  selectedMentionIds: readonly string[],
  members: readonly TeamMemberView[]
): string[] {
  const activeIds = new Set(
    members.filter((m) => m.status === 'active' && m.kind === 'agent').map((m) => m.id)
  )
  const unique: string[] = []
  for (const id of selectedMentionIds) {
    if (activeIds.has(id) && !unique.includes(id)) unique.push(id)
    if (unique.length >= TEAM_MAX_MENTIONS) break
  }
  return unique
}

export function buildTeamSendInput(input: {
  projectId: string
  clientRequestId: string
  text: string
  mentionIds?: readonly string[]
  members: readonly TeamMemberView[]
  requestReply?: boolean
  replyToId?: string | null
  taskId?: string | null
  audience?: MessageAudience
  replyAudience?: MessageAudience | null
}): TeamSend {
  const mentionIds = resolveExplicitMentionIds(input.mentionIds ?? [], input.members)
  const replyToId = input.replyToId?.trim() || null
  const taskId = input.taskId?.trim() || null
  const requested = input.audience ?? DEFAULT_USER_MESSAGE_AUDIENCE
  const audience = input.replyAudience
    ? audienceAtLeast(requested, input.replyAudience)
    : requested
  return {
    projectId: input.projectId,
    clientRequestId: input.clientRequestId,
    operationKind: 'message',
    text: input.text.trim(),
    mode: 'discuss',
    audience,
    ...(mentionIds.length > 0 ? { mentionIds } : {}),
    ...(mentionIds.length > 0 && input.requestReply === true ? { requestReply: true } : {}),
    ...(replyToId ? { replyToId } : {}),
    ...(taskId ? { taskId } : {})
  }
}

export function resolveTeamAuthor(
  message: TeamMessageView,
  members: readonly TeamMemberView[],
  botName: string,
  botMessage?: BotMessage | null
): TeamAuthorDisplay {
  const member = message.authorMemberId
    ? members.find((m) => m.id === message.authorMemberId) ?? null
    : null
  const managerName =
    members.find((m) => m.kind === 'manager' && m.status === 'active')?.displayName ??
    members.find((m) => m.kind === 'manager')?.displayName

  if (message.sourceKind === 'bot_message') {
    const isUserUtterance =
      botMessage?.role === 'user' || (!botMessage && message.authorKind === 'user')
    if (isUserUtterance) {
      return {
        kind: 'user',
        label: member?.displayName || (message.authorName !== '系统' ? message.authorName : '') || '用户',
        badge: '用户'
      }
    }
    return {
      kind: 'manager',
      label:
        managerName ||
        botName ||
        (message.authorName !== '系统' ? message.authorName : '') ||
        '管家',
      badge: '管家'
    }
  }

  if (botMessage != null && message.sourceKind !== 'message') {
    return {
      kind: botMessage.role === 'user' ? 'user' : 'manager',
      label: botMessage.role === 'user' ? member?.displayName || '用户' : managerName || botName,
      badge: botMessage.role === 'user' ? '用户' : '管家'
    }
  }

  const kind: TeamAuthorKind =
    member?.kind ??
    (message.authorKind === 'user' ||
    message.authorKind === 'manager' ||
    message.authorKind === 'agent'
      ? message.authorKind
      : 'system')

  if (kind === 'user') {
    return { kind, label: member?.displayName || message.authorName || '用户', badge: '用户' }
  }
  if (kind === 'manager') {
    return {
      kind,
      label: member?.displayName || message.authorName || botName || '管家',
      badge: '管家'
    }
  }
  if (kind === 'agent') {
    const label = member?.displayName || message.authorName || '成员'
    return { kind, label, badge: member?.role || '成员' }
  }
  if (message.sourceKind !== 'message') {
    return {
      kind: 'system',
      label: message.authorName && message.authorName !== '系统' ? message.authorName : '系统',
      badge: message.sourceKind.includes('progress') ? '系统进度' : '系统动态'
    }
  }
  return { kind: 'system', label: message.authorName || '系统', badge: '系统' }
}

const TEAM_UNCERTAIN_SEND_ERROR = '请求已发出但回执未确认，请先核对结果，不要直接重发'
const BOT_UNCERTAIN_MESSAGE_PREFIX = '请求已发出但回执未确认，请先刷新或核对会话结果，不要直接重发'

export function teamUncertainSendError(receipt: TeamReceipt): string {
  const reason = receipt.memberReceipts
    ?.find((item) => item.route === 'manager_bot')
    ?.reason?.trim()
  if (!reason) return TEAM_UNCERTAIN_SEND_ERROR
  const wrappedPrefix = `${BOT_UNCERTAIN_MESSAGE_PREFIX}（`
  const detail = reason.startsWith(wrappedPrefix) && reason.endsWith('）')
    ? reason.slice(wrappedPrefix.length, -1)
    : reason
  return `${TEAM_UNCERTAIN_SEND_ERROR}。原因：${detail}`
}

export function describeTeamReceipt(receipt: TeamReceipt | null): string | null {
  if (!receipt) return null
  switch (receipt.status) {
    case 'stored':
      if (receipt.displaySurface === 'task') {
        return '已保存到关联任务讨论区（当前未公开到项目群，可在该任务卡查看）'
      }
      return '已保存到群消息（仅表示落库，不代表成员已消费或已执行）'
    case 'queued':
      return '已排队等待宿主处理（尚未执行）'
    case 'needs_target':
      return '已保存，待确认处理对象'
    case 'blocked':
      return `发送被阻止：${receipt.reasonCode ?? '宿主拒绝'}（草稿已保留）`
  }
}

function emptyDraftSession(): TeamDraftSession {
  return {
    draft: '',
    selectedMentionIds: [],
    requestReply: false,
    replyToId: null,
    taskId: null,
    audience: DEFAULT_USER_MESSAGE_AUDIENCE,
    audienceFloor: 'team',
    lastFailedAttempt: null,
    uncertainAttempts: []
  }
}

export function resolveBotMessageForRow(
  message: TeamMessageView,
  botMessagesById: Readonly<Record<string, BotMessage>>
): BotMessage | null {
  const botId =
    message.botMessageId ??
    (message.sourceKind === 'bot_message' ? message.sourceId : null)
  const found = botId ? botMessagesById[botId] ?? null : null
  if (found && found.projectId === message.projectId) return found
  if (message.sourceKind !== 'bot_message' || !message.botKind) return null
  const kind = message.botKind
  const role: BotMessage['role'] =
    message.authorKind === 'user' ? 'user' : 'bot'
  return {
    id: botId ?? message.id,
    projectId: message.projectId,
    role,
    kind,
    text: message.body ?? message.plan?.summary ?? '',
    plan: message.plan ?? null,
    preFlight: message.preFlight ?? [],
    actions: message.actions ?? [],
    taskId: message.taskId,
    runId: message.runId,
    createdAt: message.createdAt,
    actedAt: message.actedAt ?? null,
    retrospectiveId: null,
    generatedBy: null
  }
}

function botMessagesMap(messages: readonly BotMessage[]): Record<string, BotMessage> {
  const out: Record<string, BotMessage> = {}
  for (const m of messages) out[m.id] = m
  return out
}

interface TeamStoreState extends TeamDraftSession {
  projectId: string | null
  groupTitle: string | null
  members: TeamMemberView[]
  messages: TeamMessageView[]
  botMessagesById: Record<string, BotMessage>
  cursor: string | null
  hasMore: boolean
  lastChangeSeq: number
  initialized: boolean
  loading: boolean
  loadingMore: boolean
  syncing: boolean
  sending: boolean
  error: string | null
  sendError: string | null
  lastReceipt: TeamReceipt | null
  lastSentTaskId: string | null
  queuedInputs: InputQueueView
  queueError: string | null

  openProject: (projectId: string | null) => Promise<void>
  loadMore: () => Promise<void>
  syncChanges: () => Promise<void>
  refresh: () => Promise<void>
  setDraft: (draft: string) => void
  toggleMention: (memberId: string) => void
  setRequestReply: (requestReply: boolean) => void
  setReplyTo: (replyToId: string | null) => void
  setAudience: (audience: MessageAudience) => void
  setQuoteAudienceFloor: (audience: MessageAudience | null) => void
  setTaskContext: (taskId: string | null) => void
  clearSendFeedback: () => void
  refreshQueuedInputs: () => Promise<void>
  cancelQueuedInput: (queueItemId: string) => Promise<boolean>
  send: (reconcile?: boolean) => Promise<TeamSendResponse | null>
  reset: () => void
}

const initialState = {
  projectId: null as string | null,
  groupTitle: null as string | null,
  members: [] as TeamMemberView[],
  messages: [] as TeamMessageView[],
  botMessagesById: {} as Record<string, BotMessage>,
  cursor: null as string | null,
  hasMore: false,
  lastChangeSeq: 0,
  initialized: false,
  loading: false,
  loadingMore: false,
  syncing: false,
  sending: false,
  error: null as string | null,
  sendError: null as string | null,
  lastReceipt: null as TeamReceipt | null,
  lastSentTaskId: null as string | null,
  queuedInputs: { items: [], lastDispatchError: null } as InputQueueView,
  queueError: null as string | null,
  ...emptyDraftSession()
}

const draftSessions = new Map<string, TeamDraftSession>()
let openGeneration = 0
let sendAttemptSeq = 0
let pendingSyncAgain = false
let queueRefreshSeq = 0

export const useTeamStore = create<TeamStoreState>((set, get) => {
  const isCurrent = (gen: number, projectId: string): boolean =>
    gen === openGeneration && get().projectId === projectId

  const fetchPagesFromStart = async (
    projectId: string,
    gen: number,
    maxPages: number
  ): Promise<{ items: TeamMessageView[]; cursor: string | null; hasMore: boolean } | null> => {
    let merged: TeamMessageView[] = []
    let cursor: string | null = null
    let hasMore = false
    for (let round = 0; round < maxPages; round += 1) {
      const page = await window.ade.team.list({
        projectId,
        cursor,
        limit: TEAM_PAGE_SIZE
      })
      if (!isCurrent(gen, projectId)) return null
      merged = mergeTeamMessages(merged, page.items ?? [], projectId)
      const nextCursor = page.nextCursor ?? null
      hasMore = Boolean(page.hasMore && nextCursor && nextCursor !== cursor)
      cursor = nextCursor
      if (!hasMore) break
    }
    return { items: merged, cursor, hasMore }
  }

  const loadBotMessages = async (
    projectId: string,
    gen: number,
    mergeIntoExisting: boolean
  ): Promise<void> => {
    if (!window.ade?.bot?.listMessages) return
    try {
      const list = await window.ade.bot.listMessages(projectId, 200)
      if (!isCurrent(gen, projectId)) return
      set((s) => ({
        botMessagesById: {
          ...(mergeIntoExisting ? s.botMessagesById : {}),
          ...botMessagesMap(list)
        }
      }))
    } catch {
      // Bot 历史读取失败不影响群消息；计划卡缺少原 BotMessage 时退化为正文展示
    }
  }

  return {
    ...initialState,

    openProject: async (projectId) => {
      if (get().projectId === projectId && get().initialized) return
      const previousId = get().projectId
      if (previousId && previousId !== projectId) {
        const s = get()
        draftSessions.set(previousId, {
          draft: s.draft,
          selectedMentionIds: s.selectedMentionIds,
          requestReply: s.requestReply,
          replyToId: s.replyToId,
          taskId: s.taskId,
          audience: s.audience,
          audienceFloor: s.audienceFloor,
          lastFailedAttempt: s.lastFailedAttempt,
          uncertainAttempts: s.uncertainAttempts
        })
      }
      const gen = ++openGeneration
      if (!projectId) {
        set({ ...initialState, botMessagesById: {} })
        return
      }
      const restored = {
        ...emptyDraftSession(),
        ...(draftSessions.get(projectId) ?? {})
      }
      set({
        ...initialState,
        projectId,
        loading: true,
        ...restored,
        botMessagesById: {}
      })
      if (typeof window === 'undefined' || !window.ade?.team) {
        set({ loading: false, error: '宿主团队接口不可用' })
        return
      }
      // Group metadata is optional for the chat shell. It must not delay message loading.
      void window.ade.team.group?.({ projectId }).then(({ title }) => {
        if (isCurrent(gen, projectId) && get().groupTitle === null) set({ groupTitle: title })
      }).catch(() => {})

      try {
        const membersPromise = window.ade.team.members(projectId).catch(() => [])
        const botPromise = loadBotMessages(projectId, gen, false)
        const latestPagePromise = window.ade.team.list({
          projectId,
          latest: true,
          limit: TEAM_PAGE_SIZE
        })
        const [members, page] = await Promise.all([membersPromise, latestPagePromise, botPromise])
        if (!isCurrent(gen, projectId)) return
        const nextCursor = page?.nextCursor ?? null
        const initialChangeSeq =
          typeof page?.latestChangeSeq === 'number' && Number.isFinite(page.latestChangeSeq)
            ? Math.max(0, Math.floor(page.latestChangeSeq))
            : null
        set({
          members,
          messages: mergeTeamMessages([], page?.items ?? [], projectId),
          cursor: nextCursor,
          hasMore: Boolean(page?.hasMore && nextCursor),
          ...(initialChangeSeq !== null ? { lastChangeSeq: initialChangeSeq } : {}),
          loading: false,
          initialized: true
        })
      } catch (err) {
        if (!isCurrent(gen, projectId)) return
        set({ loading: false, initialized: true, error: extractErrorMessage(err) })
      }
      if (isCurrent(gen, projectId)) await get().syncChanges()
    },

    loadMore: async () => {
      const { projectId, cursor, hasMore, loadingMore } = get()
      if (!projectId || !hasMore || !cursor || loadingMore || !window.ade?.team) return
      const gen = openGeneration
      set({ loadingMore: true })
      try {
        const page = await window.ade.team.list({ projectId, cursor, limit: TEAM_PAGE_SIZE })
        if (!isCurrent(gen, projectId)) return
        const nextCursor = page.nextCursor ?? null
        const stillMore = Boolean(page.hasMore && nextCursor && nextCursor !== cursor)
        set((s) => ({
          messages: mergeTeamMessages(s.messages, page.items ?? [], projectId),
          cursor: nextCursor,
          hasMore: stillMore,
          loadingMore: false
        }))
      } catch (err) {
        if (isCurrent(gen, projectId)) {
          set({ loadingMore: false, error: extractErrorMessage(err) })
        }
      }
    },

    syncChanges: async () => {
      const projectId = get().projectId
      if (!projectId || !window.ade?.team) return
      if (get().syncing) {
        pendingSyncAgain = true
        return
      }
      pendingSyncAgain = false
      const gen = openGeneration
      set({ syncing: true })
      try {
        let afterChangeSeq = get().lastChangeSeq
        let targetChangeSeq = afterChangeSeq

        if (typeof window.ade.team.incremental === 'function') {
          const upserts: TeamMessageView[] = []
          const removedIds = new Set<string>()
          for (let batch = 0; batch < TEAM_MAX_PAGE_ROUNDS; batch += 1) {
            const page = await window.ade.team.incremental(
              projectId,
              afterChangeSeq,
              TEAM_CHANGE_PAGE_LIMIT
            )
            if (!isCurrent(gen, projectId)) return
            for (const removedId of page.removedMessageIds ?? []) {
              removedIds.add(removedId)
            }
            for (const item of page.items ?? []) {
              if (item.changeSeq > targetChangeSeq) targetChangeSeq = item.changeSeq
              if (item.op === 'remove' || !item.message) {
                removedIds.add(item.messageId)
              } else {
                removedIds.delete(item.messageId)
                upserts.push(item.message)
              }
            }
            if (page.nextAfterChangeSeq > targetChangeSeq) {
              targetChangeSeq = page.nextAfterChangeSeq
            }
            if (!page.hasMore || page.nextAfterChangeSeq <= afterChangeSeq) break
            afterChangeSeq = page.nextAfterChangeSeq
          }
          if (upserts.length > 0 || removedIds.size > 0) {
            set((s) => ({
              messages: mergeTeamMessages(s.messages, upserts, projectId).filter(
                (m) => !removedIds.has(m.id)
              )
            }))
          }
        } else {
          let needsFetch = false
          const removedIds = new Set<string>()
          const knownById = new Map(get().messages.map((m) => [m.id, m]))

          for (let batch = 0; batch < TEAM_MAX_PAGE_ROUNDS; batch += 1) {
            const changes = await window.ade.team.changes(
              projectId,
              afterChangeSeq,
              TEAM_CHANGE_PAGE_LIMIT
            )
            if (!isCurrent(gen, projectId)) return
            const valid = (changes ?? []).filter((c) => c.projectId === projectId)
            if (valid.length === 0) break
            for (const change of valid) {
              if (change.changeSeq > targetChangeSeq) targetChangeSeq = change.changeSeq
              if (change.op === 'remove') {
                removedIds.add(change.messageId)
                knownById.delete(change.messageId)
              } else {
                const local = knownById.get(change.messageId)
                if (!local || change.revision > local.revision) needsFetch = true
              }
            }
            afterChangeSeq = targetChangeSeq
            if (valid.length < TEAM_CHANGE_PAGE_LIMIT) break
          }

          if (needsFetch) {
            const pages = await fetchPagesFromStart(projectId, gen, TEAM_MAX_PAGE_ROUNDS)
            if (!isCurrent(gen, projectId) || !pages) return
            set((s) => {
              const merged = mergeTeamMessages(s.messages, pages.items, projectId).filter(
                (m) => !removedIds.has(m.id)
              )
              return { messages: merged }
            })
          } else if (removedIds.size > 0) {
            set((s) => ({
              messages: s.messages.filter((m) => !removedIds.has(m.id))
            }))
          }
        }

        set((s) => ({
          syncing: false,
          lastChangeSeq: Math.max(s.lastChangeSeq, targetChangeSeq),
          error: null
        }))

        const missingBotProjection = get().messages.some(
          (m) =>
            m.sourceKind === 'bot_message' &&
            !m.botKind &&
            (m.botMessageId ?? m.sourceId) != null &&
            !get().botMessagesById[m.botMessageId ?? m.sourceId!]
        )
        if (missingBotProjection) await loadBotMessages(projectId, gen, true)
        if (pendingSyncAgain && isCurrent(gen, projectId) && !get().syncing) {
          pendingSyncAgain = false
          await get().syncChanges()
        } else if (isCurrent(gen, projectId)) {
          await get().refreshQueuedInputs()
        }
      } catch (err) {
        if (isCurrent(gen, projectId)) {
          set({ syncing: false, error: extractErrorMessage(err) })
        }
      }
    },

    refresh: async () => {
      await get().syncChanges()
      const projectId = get().projectId
      if (!projectId || !window.ade?.team) return
      const gen = openGeneration
      try {
        const members = await window.ade.team.members(projectId)
        if (isCurrent(gen, projectId)) set({ members })
      } catch {
        // 成员刷新失败保留已有成员快照
      }
    },

    refreshQueuedInputs: async () => {
      const projectId = get().projectId
      if (!projectId || !window.ade?.team?.listQueuedInputs) return
      const gen = openGeneration
      const seq = ++queueRefreshSeq
      try {
        const view = await window.ade.team.listQueuedInputs(projectId)
        if (seq !== queueRefreshSeq || !isCurrent(gen, projectId)) return
        set({
          queuedInputs: {
            items: view?.items ?? [],
            lastDispatchError: view?.lastDispatchError ?? null
          }
        })
      } catch {
        // 队列读取失败保留已有快照
      }
    },

    cancelQueuedInput: async (queueItemId) => {
      const projectId = get().projectId
      if (!projectId || !queueItemId || !window.ade?.team?.cancelQueuedInput) return false
      const gen = openGeneration
      try {
        const cancelled = await window.ade.team.cancelQueuedInput(projectId, queueItemId)
        if (!isCurrent(gen, projectId)) return cancelled
        if (cancelled) {
          set((state) => ({
            queueError: null,
            queuedInputs: {
              ...state.queuedInputs,
              items: state.queuedInputs.items.filter((item) => item.queueItemId !== queueItemId)
            }
          }))
        } else {
          set({ queueError: '该排队消息已不在队列中' })
        }
        await get().refreshQueuedInputs()
        return cancelled
      } catch (err) {
        if (isCurrent(gen, projectId)) set({ queueError: extractErrorMessage(err) })
        return false
      }
    },

    setDraft: (draft) => {
      const wasUncertain = get().lastReceipt?.sendState === 'uncertain'
      set({
        draft,
        ...(wasUncertain ? { sendError: null, lastReceipt: null, lastSentTaskId: null } : {})
      })
    },

    toggleMention: (memberId) => {
      const member = get().members.find((m) => m.id === memberId)
      const current = get().selectedMentionIds
      const removing = current.includes(memberId)
      if (!removing && (member?.status !== 'active' || member.kind !== 'agent')) return
      if (!removing && get().audience === 'private') return
      const next = removing
        ? current.filter((id) => id !== memberId)
        : resolveExplicitMentionIds([...current, memberId], get().members)
      const nextRequestReply =
        next.length === 0
          ? false
          : !removing && member?.kind === 'agent'
            ? true
            : get().requestReply
      const wasUncertain = get().lastReceipt?.sendState === 'uncertain'
      set({
        selectedMentionIds: next,
        requestReply: nextRequestReply,
        ...(wasUncertain ? { sendError: null, lastReceipt: null, lastSentTaskId: null } : {})
      })
    },

    setRequestReply: (requestReply) => {
      const wasUncertain = get().lastReceipt?.sendState === 'uncertain'
      set({ requestReply, ...(wasUncertain ? { sendError: null, lastReceipt: null, lastSentTaskId: null } : {}) })
    },

    setReplyTo: (replyToId) => {
      const parent = replyToId ? get().messages.find((m) => m.id === replyToId) : null
      const floor = parent ? parseMessageAudience(parent.audience, 'team') : 'team'
      const nextAudience = audienceAtLeast(get().audience, floor)
      set({
        replyToId,
        audienceFloor: floor,
        audience: nextAudience,
        ...(nextAudience === 'private' ? { selectedMentionIds: [], requestReply: false } : {})
      })
    },

    setAudience: (audience) => {
      const next = audienceAtLeast(audience, get().audienceFloor)
      set({
        audience: next,
        ...(next === 'private' ? { selectedMentionIds: [], requestReply: false } : {})
      })
    },

    setQuoteAudienceFloor: (audience) => {
      const floor = audience ?? 'team'
      const nextAudience = audienceAtLeast(get().audience, floor)
      set({
        audienceFloor: get().replyToId ? audienceAtLeast(get().audienceFloor, floor) : floor,
        audience: nextAudience,
        ...(nextAudience === 'private' ? { selectedMentionIds: [], requestReply: false } : {})
      })
    },

    setTaskContext: (taskId) => {
      set({ taskId })
    },

    clearSendFeedback: () => {
      const current = get()
      if (current.lastReceipt?.sendState === 'uncertain' || current.uncertainAttempts.length > 0) return
      set({ sendError: null, lastReceipt: null, lastSentTaskId: null })
    },

    send: async (reconcile = false) => {
      const projectId = get().projectId
      const failed = get().lastFailedAttempt
      const snapshot = reconcile ? failed?.payload ?? null : null
      if ((get().lastReceipt?.sendState === 'uncertain' || get().uncertainAttempts.length > 0) && !reconcile) {
        return get().lastReceipt
      }
      const text = (snapshot?.text ?? get().draft).trim()
      if (!projectId || !text || !window.ade?.team) return null

      const gen = openGeneration
      const normalizedMentionIds = snapshot
        ? [...(snapshot.mentionIds ?? [])]
        : resolveExplicitMentionIds(get().selectedMentionIds, get().members)
      if (!snapshot && normalizedMentionIds.length !== get().selectedMentionIds.length) {
        set({ sendError: '所选成员已不可用，请移除后重新选择' })
        return null
      }
      const draftSnapshot = snapshot
        ? (get().draft.trim() === text ? get().draft : '')
        : get().draft
      const sentTaskId = snapshot ? snapshot.taskId ?? null : get().taskId
      const sentReplyToId = snapshot ? snapshot.replyToId ?? null : get().replyToId
      const sentMentionsKey = JSON.stringify(normalizedMentionIds)
      const requestReply = snapshot ? snapshot.requestReply === true : get().requestReply
      const sentAudience = snapshot
        ? snapshot.audience ?? DEFAULT_USER_MESSAGE_AUDIENCE
        : audienceAtLeast(
            get().audience,
            (() => {
              const parent = sentReplyToId ? get().messages.find((m) => m.id === sentReplyToId) : null
              return parent ? parseMessageAudience(parent.audience, 'team') : get().audienceFloor
            })()
          )
      const replyAudience = snapshot
        ? sentAudience
        : (() => {
            const parent = sentReplyToId ? get().messages.find((m) => m.id === sentReplyToId) : null
            return parent ? parseMessageAudience(parent.audience, 'team') : get().audienceFloor
          })()
      const sentAudienceFloor = snapshot ? sentAudience : get().audienceFloor
      if (sentAudience === 'private' && normalizedMentionIds.length > 0) {
        set({ sendError: '仅 Manager 可见的消息不能同时 @Agent' })
        return null
      }
      const buildPayload = (requestId: string): TeamSend =>
        buildTeamSendInput({
          projectId,
          clientRequestId: requestId,
          text,
          mentionIds: normalizedMentionIds,
          members: get().members,
          requestReply,
          replyToId: sentReplyToId,
          taskId: sentTaskId,
          audience: sentAudience,
          replyAudience
        })
      const { clientRequestId: _omit, ...rest } = buildPayload('fingerprint')
      void _omit
      const builtFingerprint = JSON.stringify(rest)
      if (reconcile && !failed) {
        set({ sendError: '没有可核对的未决请求' })
        return get().lastReceipt
      }
      if (reconcile && !snapshot && failed!.fingerprint !== builtFingerprint) {
        set({ sendError: '当前正文或目标已变化，不能作为原请求核对；请明确作为新消息发送' })
        return get().lastReceipt
      }
      const fingerprint = snapshot ? failed!.fingerprint : builtFingerprint
      const clientRequestId =
        reconcile
          ? failed!.clientRequestId
          : failed && failed.fingerprint === builtFingerprint
            ? failed.clientRequestId
            : newTeamClientRequestId()
      const payload = snapshot ?? buildPayload(clientRequestId)
      const attemptId = ++sendAttemptSeq
      const startedAt = Date.now()
      let acknowledged = false

      const clearSubmittedDraft = (): void => {
        const current = get()
        const draftUnchanged = current.draft === draftSnapshot || current.draft === ''
        const taskUnchanged = current.taskId === sentTaskId
        const replyUnchanged = current.replyToId === sentReplyToId
        const mentionsUnchanged =
          JSON.stringify(resolveExplicitMentionIds(current.selectedMentionIds, current.members)) ===
          sentMentionsKey
        set((state) => ({
          sending: false,
          queueError: null,
          sendError: state.uncertainAttempts.length > 0
            ? `仍有 ${state.uncertainAttempts.length} 条请求回执未确认，请继续核对`
            : null,
          ...(draftUnchanged ? { draft: '' } : {}),
          ...(draftUnchanged && taskUnchanged ? { taskId: null } : {}),
          ...(draftUnchanged && replyUnchanged ? { replyToId: null } : {}),
          ...(draftUnchanged && mentionsUnchanged
            ? { selectedMentionIds: [], requestReply: false }
            : {}),
          ...(draftUnchanged && replyUnchanged
            ? { audience: DEFAULT_USER_MESSAGE_AUDIENCE, audienceFloor: 'team' as const }
            : {})
        }))
      }

      const restoreFailedDraft = (): void => {
        if (snapshot) return
        const current = get()
        if (current.draft !== '') return
        set({
          draft: draftSnapshot,
          taskId: sentTaskId,
          replyToId: sentReplyToId,
          selectedMentionIds: [...normalizedMentionIds],
          requestReply,
          audience: sentAudience,
          audienceFloor: sentAudienceFloor
        })
      }

      const failedAttempt: TeamFailedAttempt = { clientRequestId, fingerprint, payload }
      const recordUncertain = (receipt: TeamReceipt, currentAttempt: boolean): void => {
        set((state) => {
          const uncertainAttempts = [
            ...state.uncertainAttempts.filter((item) => item.clientRequestId !== clientRequestId),
            failedAttempt
          ]
          return {
            uncertainAttempts,
            lastFailedAttempt: uncertainAttempts[0] ?? failedAttempt,
            sendError: teamUncertainSendError(receipt),
            ...(currentAttempt
              ? {
                  sending: false,
                  lastReceipt: receipt,
                  lastSentTaskId: sentTaskId
                }
              : {})
          }
        })
      }
      const settleAttempt = (): void => {
        set((state) => {
          const uncertainAttempts = state.uncertainAttempts.filter(
            (item) => item.clientRequestId !== clientRequestId
          )
          const currentFailed = state.lastFailedAttempt?.clientRequestId === clientRequestId
          const lastFailedAttempt = currentFailed
            ? uncertainAttempts[0] ?? null
            : state.lastFailedAttempt
          return {
            uncertainAttempts,
            lastFailedAttempt,
            ...(uncertainAttempts.length > 0 && attemptId === sendAttemptSeq
              ? { sendError: `仍有 ${uncertainAttempts.length} 条请求回执未确认，请继续核对` }
              : {})
          }
        })
      }

      const confirmPersisted = async (): Promise<void> => {
        if (acknowledged || !isCurrent(gen, projectId) || attemptId !== sendAttemptSeq) return
        await get().syncChanges()
        if (acknowledged || !isCurrent(gen, projectId) || attemptId !== sendAttemptSeq) return
        const persisted = get().messages.some((message) => {
          if (message.authorKind !== 'user') return false
          if (message.clientRequestId) return message.clientRequestId === clientRequestId
          return (message.body ?? '').trim() === text && Date.parse(message.createdAt) >= startedAt - 2_000
        })
        if (!persisted) return
        acknowledged = true
        clearSubmittedDraft()
      }

      set({ sending: true, sendError: null })
      beginTeamManagerTurn()
      const confirmTimers = [
        setTimeout(() => void confirmPersisted(), 150),
        setTimeout(() => void confirmPersisted(), 650)
      ]
      try {
        const receipt = await window.ade.team.send(payload)
        if (!isCurrent(gen, projectId)) {
          // 切项目期间旧发送若已成功，仅当该旧项目缓存草稿仍与发送前快照完全一致时清理，不触碰当前项目状态
          const staleBlocked = !isTeamQueuedInputReceipt(receipt) && receipt.status === 'blocked'
          if (!staleBlocked && receipt.sendState !== 'uncertain') {
            const saved = draftSessions.get(projectId)
            if (saved && saved.draft === draftSnapshot) {
              draftSessions.set(projectId, {
                ...saved,
                draft: '',
                lastFailedAttempt: null,
                ...(saved.taskId === sentTaskId ? { taskId: null } : {}),
                ...(saved.replyToId === sentReplyToId ? { replyToId: null } : {}),
                ...(JSON.stringify(saved.selectedMentionIds) === sentMentionsKey
                  ? { selectedMentionIds: [], requestReply: false }
                  : {})
              })
            }
          }
          return receipt
        }
        if (isTeamQueuedInputReceipt(receipt)) {
          // 宿主已把这条输入放进队列：立即返回，不等回合结束，也不当作失败或未决
          settleAttempt()
          if (attemptId === sendAttemptSeq && !acknowledged) clearSubmittedDraft()
          await get().refreshQueuedInputs()
          return receipt
        }
        if (receipt.sendState === 'uncertain') {
          const currentAttempt = attemptId === sendAttemptSeq
          recordUncertain(receipt, currentAttempt)
          if (currentAttempt && acknowledged) restoreFailedDraft()
          await get().syncChanges()
          return receipt
        }
        if (attemptId !== sendAttemptSeq) {
          if (receipt.status !== 'blocked') settleAttempt()
          await get().syncChanges()
          return receipt
        }
        if (receipt.status === 'blocked') {
          settleAttempt()
          set({
            sending: false,
            lastReceipt: receipt,
            lastSentTaskId: sentTaskId,
            sendError: describeTeamReceipt(receipt) ?? '发送被阻止',
            lastFailedAttempt: failedAttempt
          })
          if (acknowledged) restoreFailedDraft()
          return receipt
        }
        if (!acknowledged) clearSubmittedDraft()
        set((state) => {
          const uncertainAttempts = state.uncertainAttempts.filter(
            (item) => item.clientRequestId !== clientRequestId
          )
          return {
            sending: false,
            lastReceipt: receipt,
            lastSentTaskId: sentTaskId,
            uncertainAttempts,
            lastFailedAttempt: uncertainAttempts[0] ?? null,
            sendError: uncertainAttempts.length > 0
              ? `仍有 ${uncertainAttempts.length} 条请求回执未确认，请继续核对`
              : null
          }
        })
        await get().syncChanges()
        return receipt
      } catch (err) {
        if (isCurrent(gen, projectId) && attemptId === sendAttemptSeq) {
          set({
            sending: false,
            sendError: `${extractErrorMessage(err)}（草稿已保留；重试会先核对原请求）`,
            lastFailedAttempt: failedAttempt
          })
          if (acknowledged) restoreFailedDraft()
        }
        return null
      } finally {
        for (const timer of confirmTimers) clearTimeout(timer)
        endTeamManagerTurn()
      }
    },

    reset: () => {
      ++openGeneration
      draftSessions.clear()
      set({ ...initialState })
    }
  }
})
