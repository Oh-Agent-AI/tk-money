import type {
  ConversationPageResult,
  ConversationReadOptions,
  ConversationRef
} from '@shared/chat/contracts'

export interface ConversationTranscriptReadApi {
  read(input: {
    conversation: ConversationRef
    options?: ConversationReadOptions
  }): Promise<ConversationPageResult>
}

export interface ConversationTranscriptState {
  targetKey: string | null
  page: ConversationPageResult
  loading: boolean
  loadingMore: boolean
  error: string | null
}

export function emptyConversationPage(): ConversationPageResult {
  return {
    items: [],
    linkedBotMessages: {},
    linkedHandoffs: {},
    pendingPlanPreviewToken: null,
    hasMore: false
  }
}

export function conversationTargetKey(
  conversation: ConversationRef | null | undefined,
  taskFilter?: string,
  sessionId?: string | null
): string | null {
  if (!conversation) return null
  const explicit =
    conversation.kind === 'member_direct' ? (conversation.explicitSessionId ?? '') : ''
  return `${conversation.projectId}|${conversation.conversationId}|${explicit}|${taskFilter ?? ''}|${sessionId ?? ''}`
}

export function mergeConversationItems(
  current: readonly ConversationPageResult['items'][number][],
  incoming: readonly ConversationPageResult['items'][number][]
): ConversationPageResult['items'] {
  const byId = new Map<string, ConversationPageResult['items'][number]>()
  for (const item of current) byId.set(item.id, item)
  for (const item of incoming) byId.set(item.id, item)
  return [...byId.values()].sort((a, b) => a.orderKey.localeCompare(b.orderKey))
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export class ConversationTranscriptController {
  private state: ConversationTranscriptState = {
    targetKey: null,
    page: emptyConversationPage(),
    loading: false,
    loadingMore: false,
    error: null
  }
  private generation = 0
  private requestSeq = 0
  private moreSeq = 0
  private loadedVersion = 0
  private disposed = false
  private conversation: ConversationRef | null = null
  private options: ConversationReadOptions = {}
  private readonly listeners = new Set<() => void>()

  constructor(private readonly deps: ConversationTranscriptReadApi) {}

  getState = (): ConversationTranscriptState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(patch: Partial<ConversationTranscriptState>): void {
    if (this.disposed) return
    this.state = { ...this.state, ...patch }
    for (const listener of [...this.listeners]) listener()
  }

  dispose(): void {
    this.disposed = true
    this.generation += 1
    this.requestSeq += 1
    this.moreSeq += 1
    this.listeners.clear()
  }

  resume(): void {
    this.disposed = false
  }

  clear(): void {
    this.generation += 1
    this.requestSeq += 1
    this.moreSeq += 1
    this.loadedVersion += 1
    this.conversation = null
    this.options = {}
    this.emit({
      targetKey: null,
      page: emptyConversationPage(),
      loading: false,
      loadingMore: false,
      error: null
    })
  }

  async open(conversation: ConversationRef, options: ConversationReadOptions = {}): Promise<void> {
    this.conversation = conversation
    this.options = options
    const targetKey = conversationTargetKey(conversation, options.taskFilter, options.sessionId)!
    const gen = ++this.generation
    const seq = ++this.requestSeq
    this.moreSeq += 1
    this.loadedVersion += 1
    this.emit({
      targetKey,
      page: emptyConversationPage(),
      loading: true,
      loadingMore: false,
      error: null
    })
    await this.fetchInitial(conversation, options, gen, targetKey, seq)
  }

  private isCurrent(gen: number, key: string): boolean {
    return (
      !this.disposed &&
      this.generation === gen &&
      this.state.targetKey === key &&
      this.conversation !== null &&
      conversationTargetKey(this.conversation, this.options.taskFilter, this.options.sessionId) === key
    )
  }

  private async fetchInitial(
    conversation: ConversationRef,
    options: ConversationReadOptions,
    gen: number,
    key: string,
    seq: number
  ): Promise<void> {
    try {
      const { cursor: _cursor, sinceSeq: _since, ...cleanOptions } = options
      const page = await this.deps.read({ conversation, options: cleanOptions })
      if (!this.isCurrent(gen, key) || seq !== this.requestSeq) return
      this.loadedVersion += 1
      this.emit({ page, loading: false, loadingMore: false, error: null })
    } catch (err) {
      if (!this.isCurrent(gen, key) || seq !== this.requestSeq) return
      this.emit({ loading: false, loadingMore: false, error: errorText(err) })
    }
  }

  async reload(): Promise<ConversationPageResult | null> {
    const conversation = this.conversation
    if (!conversation || this.disposed) return null
    const key = conversationTargetKey(conversation, this.options.taskFilter, this.options.sessionId)!
    const gen = this.generation
    const seq = ++this.requestSeq
    this.moreSeq += 1
    const existingItems = this.state.page.items
    const targetCount = existingItems.length
    const oldestOrderKey = targetCount > 0 ? existingItems[0]!.orderKey : null
    const pageLimit = Math.min(
      200,
      Math.max(this.options.limit ?? 50, Math.min(200, targetCount))
    )
    const { cursor: _cursor, sinceSeq: _since, ...base } = this.options

    const collected: ConversationPageResult['items'] = []
    let linkedBotMessages: ConversationPageResult['linkedBotMessages'] = {}
    let linkedHandoffs: ConversationPageResult['linkedHandoffs'] = {}
    let lastPage: ConversationPageResult | null = null
    let cursor: string | undefined
    let lastHasMore = false
    let lastNextCursor: string | undefined

    try {
      for (let round = 0; round < 50; round += 1) {
        const options: ConversationReadOptions = cursor
          ? { ...base, limit: pageLimit, cursor }
          : { ...base, limit: pageLimit }
        const page = await this.deps.read({ conversation, options })
        if (!this.isCurrent(gen, key) || seq !== this.requestSeq) return null
        lastPage = page
        lastHasMore = page.hasMore
        lastNextCursor = page.nextCursor
        for (const item of page.items) collected.push(item)
        linkedBotMessages = { ...linkedBotMessages, ...page.linkedBotMessages }
        linkedHandoffs = { ...linkedHandoffs, ...page.linkedHandoffs }

        const next = page.hasMore && page.nextCursor && page.nextCursor !== cursor
          ? page.nextCursor
          : undefined
        const reachedOldestLoaded =
          oldestOrderKey === null ||
          page.items.some((item) => item.orderKey <= oldestOrderKey) ||
          page.items.some((item) => targetCount > 0 && item.id === existingItems[0]!.id)
        if (!next || targetCount === 0 || reachedOldestLoaded) {
          lastHasMore = Boolean(next)
          lastNextCursor = next
          break
        }
        cursor = next
      }

      if (!this.isCurrent(gen, key) || seq !== this.requestSeq || !lastPage) return null
      this.loadedVersion += 1
      const page: ConversationPageResult = {
        ...lastPage,
        items: mergeConversationItems([], collected),
        linkedBotMessages,
        linkedHandoffs,
        hasMore: lastHasMore,
        ...(lastNextCursor ? { nextCursor: lastNextCursor } : {})
      }
      if (!lastNextCursor) delete (page as { nextCursor?: string }).nextCursor
      this.emit({ page, loading: false, loadingMore: false, error: null })
      return page
    } catch (err) {
      if (!this.isCurrent(gen, key) || seq !== this.requestSeq) return null
      this.emit({ error: errorText(err) })
      return null
    }
  }

  async loadMore(): Promise<void> {
    const conversation = this.conversation
    const cursor = this.state.page.nextCursor
    if (!conversation || !cursor || !this.state.page.hasMore || this.state.loadingMore || this.state.loading || this.disposed) {
      return
    }
    const key = this.state.targetKey!
    const gen = this.generation
    const seq = ++this.moreSeq
    const version = this.loadedVersion
    const mergedOptions: ConversationReadOptions = {
      ...this.options,
      cursor,
      sinceSeq: null,
      limit: this.options.limit ?? 50
    }
    this.emit({ loadingMore: true, error: null })
    try {
      const page = await this.deps.read({ conversation, options: mergedOptions })
      if (!this.isCurrent(gen, key) || seq !== this.moreSeq || version !== this.loadedVersion) return
      const items = mergeConversationItems(this.state.page.items, page.items)
      this.emit({
        page: {
          ...this.state.page,
          ...page,
          items,
          linkedBotMessages: { ...this.state.page.linkedBotMessages, ...page.linkedBotMessages },
          linkedHandoffs: { ...this.state.page.linkedHandoffs, ...page.linkedHandoffs }
        },
        loadingMore: false,
        error: null
      })
    } catch (err) {
      if (!this.isCurrent(gen, key) || seq !== this.moreSeq) return
      this.emit({ loadingMore: false, error: errorText(err) })
    }
  }
}
