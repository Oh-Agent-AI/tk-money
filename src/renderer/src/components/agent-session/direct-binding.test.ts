import { beforeEach, describe, expect, it } from 'vitest'
import type { AgentSession, AgentSessionEvent } from '@shared/contracts'
import type { OpenMemberContextSessionInput, TeamContinuityMode, TeamContinuityRecord } from '@shared/team-context-contracts'
import type { MemberContextSessionView } from '@shared/chat/contracts'
import type { AgentSessionSendResponse } from '@shared/chat/send-contract'
import type { QueuedInputReceipt } from '@shared/chat/input-queue'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { groupMemberChatAction } from '../board/ProjectGroupInfo'
import {
  DIRECT_CONTEXT_KEY,
  DirectChatSessionController,
  buildOpenMemberContextInput,
  directTargetKey,
  interpretDirectOpenResult,
  resolveDirectTarget,
  type DirectChatControllerDeps,
  type DirectMemberTarget,
  type DirectSendContext
} from './direct-binding'

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function target(memberId: string, overrides: Partial<DirectMemberTarget> = {}): DirectMemberTarget {
  return {
    projectId: 'p1',
    memberId,
    displayName: `成员${memberId}`,
    role: 'research',
    runtimeId: 'cli_codex',
    ...overrides
  }
}

function session(id: string, overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id,
    projectId: 'p1',
    agentRole: 'research',
    runtimeId: 'cli_codex',
    nativeSessionId: `native-${id}`,
    modelOverride: null,
    effort: null,
    status: 'active',
    title: null,
    titleSource: null,
    workDir: null,
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    lastActiveAt: '2026-12-22T00:00:00.000Z',
    surface: 'panel',
    purpose: 'interactive',
    ...overrides
  }
}

function continuity(mode: TeamContinuityMode, overrides: Partial<TeamContinuityRecord> = {}): TeamContinuityRecord {
  return {
    id: `cont-${mode}`,
    projectId: 'p1',
    memberId: 'm1',
    contextKey: DIRECT_CONTEXT_KEY,
    continuityMode: mode,
    reason: mode === 'resumed' ? 'native_resume_id_verified' : mode === 'rebuilt' ? 'driver_returned_new_native_id' : 'resident_thread_reused',
    adeSessionId: null,
    beforeNativeFingerprint: null,
    afterNativeFingerprint: null,
    lastAppliedChangeSeq: 0,
    evidenceRefs: [],
    summaryRef: null,
    summaryIncluded: mode === 'rebuilt',
    nextAction: null,
    createdAt: '2026-12-22T00:00:00.000Z',
    ...overrides
  }
}

function viewFor(input: OpenMemberContextSessionInput, sessionOverrides: Partial<AgentSession> = {}): MemberContextSessionView {
  const s = session(`sess-${input.memberId}`, { projectId: input.projectId, ...sessionOverrides })
  return {
    session: s,
    continuity: continuity('live', { memberId: input.memberId, adeSessionId: s.id }),
    summaryRef: null,
    summaryText: null
  }
}

function makeHarness(
  behavior: {
    openImpl?: (input: OpenMemberContextSessionInput) => Promise<MemberContextSessionView>
    eventsImpl?: (sessionId: string) => Promise<AgentSessionEvent[]>
    sendImpl?: (sessionId: string, text: string) => Promise<AgentSessionSendResponse>
    enqueueImpl?: (sessionId: string, text: string) => Promise<QueuedInputReceipt>
  } = {}
) {
  const openCalls: OpenMemberContextSessionInput[] = []
  const sendCalls: Array<{ sessionId: string; text: string; context: DirectSendContext }> = []
  const enqueueCalls: Array<{ sessionId: string; text: string; context: DirectSendContext }> = []
  const historyCalls: string[] = []
  let resetCount = 0
  const controller = new DirectChatSessionController({
    openMemberContext: (input) => {
      openCalls.push(input)
      return behavior.openImpl ? behavior.openImpl(input) : Promise.resolve(viewFor(input))
    },
    events: (sessionId) => (behavior.eventsImpl ? behavior.eventsImpl(sessionId) : Promise.resolve([])),
    send: (sessionId, text, context) => {
      sendCalls.push({ sessionId, text, context })
      return behavior.sendImpl
        ? behavior.sendImpl(sessionId, text)
        : Promise.resolve({ sendState: 'completed', stopReason: 'end_turn', text: 'ok' })
    },
    enqueue: (sessionId, text, context) => {
      enqueueCalls.push({ sessionId, text, context })
      return behavior.enqueueImpl
        ? behavior.enqueueImpl(sessionId, text)
        : Promise.resolve({ queueItemId: 'turn-q1', position: 1 })
    },
    onHistory: (sessionId) => {
      historyCalls.push(sessionId)
    },
    onTranscriptReset: () => {
      resetCount += 1
    }
  } satisfies DirectChatControllerDeps)
  return {
    controller,
    openCalls,
    sendCalls,
    enqueueCalls,
    historyCalls,
    getResetCount: () => resetCount
  }
}

beforeEach(() => {
  useUiShellStore.getState().resetForTests()
})

describe('direct 私聊入口与 memberChat 路由契约', () => {
  it('memberChat 响应式目标不被挂载消费，重复点击/切换生成新引用，离开或切换主视图才清理', () => {
    const shell = useUiShellStore.getState()
    shell.openMemberChat(target('mA'))
    const first = useUiShellStore.getState().memberChat
    expect(first?.memberId).toBe('mA')
    expect(useUiShellStore.getState().mainView).toBe('project-team')
    // 多次读取（模拟组件挂载读取）不清空
    expect(useUiShellStore.getState().memberChat).toBe(first)

    // 再次点击同一成员也产生新对象引用，触发已挂载面板的 effect 重新恢复
    useUiShellStore.getState().openMemberChat(target('mA'))
    const second = useUiShellStore.getState().memberChat
    expect(second).not.toBe(first)
    expect(second).toEqual(first)

    useUiShellStore.getState().openMemberChat(target('mB'))
    expect(useUiShellStore.getState().memberChat?.memberId).toBe('mB')

    useUiShellStore.getState().clearMemberChat()
    expect(useUiShellStore.getState().memberChat).toBeNull()
    expect(useUiShellStore.getState().mainView).toBe('project-team')

    useUiShellStore.getState().openMemberChat(target('mA'))
    useUiShellStore.getState().setMainView('chat')
    expect(useUiShellStore.getState().memberChat).toBeNull()
    expect(useUiShellStore.getState().mainView).toBe('project-team')

    useUiShellStore.getState().openMemberChat(target('mA'))
    useUiShellStore.getState().resetForTests()
    expect(useUiShellStore.getState().memberChat).toBeNull()

    useUiShellStore.getState().openMemberChat(target('mA'))
    expect(useUiShellStore.getState().mainView).toBe('project-team')
    useUiShellStore.getState().closeMemberFollowUp()
    expect(useUiShellStore.getState().memberChat).toBeNull()
    expect(useUiShellStore.getState().mainView).toBe('project-team')
  })

  it('groupMemberChatAction：Agent 进入 direct 目标，Manager 回到项目聊天，user 不发起', () => {
    const base = { memberId: 'm1', displayName: '小研', role: 'research', runtimeId: 'cli_codex' }
    const agentAction = groupMemberChatAction('p1', { ...base, kind: 'agent' })
    expect(agentAction).toEqual({ kind: 'agent_direct', target: target('m1', { displayName: '小研' }) })
    expect(groupMemberChatAction('p1', { ...base, kind: 'manager' })).toEqual({ kind: 'bot_chat' })
    expect(groupMemberChatAction('p1', { ...base, kind: 'user' })).toBeNull()

    // Manager 动作落到 store：旧 setMainView('chat') 落到项目聊天且不残留 memberChat
    useUiShellStore.getState().openMemberChat(target('mA'))
    useUiShellStore.getState().closeRightPanel()
    useUiShellStore.getState().setMainView('chat')
    expect(useUiShellStore.getState().mainView).toBe('project-team')
    expect(useUiShellStore.getState().memberChat).toBeNull()

    expect(resolveDirectTarget(target('mA'), 'p2')).toBeNull()
    expect(directTargetKey(target('mA'))).toBe('direct:p1:mA')
    expect(directTargetKey(null)).toBeNull()
  })
})

describe('U01/U02/U03 私聊会话绑定与代际竞态', () => {
  it('U01：面板已打开 A 时切到 B，B 打开期间 send 拒绝且零误投；B 就绪后只发进 B 的 direct 会话', async () => {
    const bOpen = deferred<MemberContextSessionView>()
    const h = makeHarness({
      openImpl: (input) =>
        input.memberId === 'mB' ? bOpen.promise : Promise.resolve(viewFor(input))
    })
    const { controller } = h

    await controller.open(target('mA'))
    expect(controller.getState().session?.id).toBe('sess-mA')
    controller.setDraft('给 A 的草稿')

    const pB = controller.open(target('mB'))
    // 同步切到 B 后立即清空旧会话句柄：不再保留 sess-mA 供发送
    expect(controller.getState().session).toBeNull()
    expect(controller.getState().status).toBe('opening')
    expect(controller.getState().draft).toBe('')

    controller.setDraft('只发给 B 的话')
    const early = await controller.send()
    expect(early).toEqual({ sent: false, reason: 'not_ready' })
    expect(h.sendCalls).toHaveLength(0)

    bOpen.resolve(viewFor({ projectId: 'p1', memberId: 'mB', contextKey: 'direct' }))
    await pB
    expect(controller.getState().session?.id).toBe('sess-mB')
    expect(controller.getState().draft).toBe('只发给 B 的话')

    const sent = await controller.send()
    expect(sent).toEqual({ sent: true })
    expect(h.sendCalls).toHaveLength(1)
    expect(h.sendCalls[0]!.sessionId).toBe('sess-mB')
    expect(h.sendCalls[0]!.text).toBe('只发给 B 的话')
    expect(h.sendCalls[0]!.context).toMatchObject({ memberId: 'mB', sessionId: 'sess-mB', generation: controller.getState().generation })
    expect(h.sendCalls.some((call) => call.sessionId === 'sess-mA')).toBe(false)
    expect(h.openCalls).toEqual([
      { projectId: 'p1', memberId: 'mA', contextKey: 'direct' },
      { projectId: 'p1', memberId: 'mB', contextKey: 'direct' }
    ])
  })

  it('U02：A 的 openMemberContext 晚于切到 B 才返回时按 generation 丢弃，不覆盖 B 的会话', async () => {
    const aOpen = deferred<MemberContextSessionView>()
    const h = makeHarness({
      openImpl: (input) => (input.memberId === 'mA' ? aOpen.promise : Promise.resolve(viewFor(input)))
    })
    const { controller } = h

    const pA = controller.open(target('mA'))
    const resetsBeforeSwitch = h.getResetCount()
    const pB = controller.open(target('mB'))
    await pB
    expect(controller.getState().session?.id).toBe('sess-mB')

    aOpen.resolve(viewFor({ projectId: 'p1', memberId: 'mA', contextKey: 'direct' }))
    await pA

    expect(controller.getState().target?.memberId).toBe('mB')
    expect(controller.getState().session?.id).toBe('sess-mB')
    expect(controller.getState().status).toBe('ready')
    expect(controller.getState().error).toBeNull()
    expect(h.historyCalls).toEqual(['sess-mB'])
    expect(h.getResetCount()).toBe(resetsBeforeSwitch + 1)
  })

  it('U02：A 的 events 历史晚于切到 B 才返回时被丢弃，不触发覆盖 B 时间线的回调', async () => {
    const aEvents = deferred<AgentSessionEvent[]>()
    const h = makeHarness({
      eventsImpl: (sessionId) => (sessionId === 'sess-mA' ? aEvents.promise : Promise.resolve([]))
    })
    const { controller } = h

    const pA = controller.open(target('mA'))
    // 等 A 的 openMemberContext 完成、进入 events 等待
    await Promise.resolve()
    await Promise.resolve()
    expect(controller.getState().session?.id).toBe('sess-mA')

    await controller.open(target('mB'))
    expect(controller.getState().session?.id).toBe('sess-mB')
    expect(h.historyCalls).toEqual(['sess-mB'])

    aEvents.resolve([
      { id: 'ev-a', sessionId: 'sess-mA', seq: 1, type: 'user', payload: { text: 'A 的旧历史' }, createdAt: '2026-12-22T00:00:00.000Z' }
    ])
    await pA
    expect(h.historyCalls).toEqual(['sess-mB'])
    expect(controller.getState().session?.id).toBe('sess-mB')
  })

  it('U02：A 的 send 迟到失败不覆盖 B 的输入框草稿与错误横幅，A 草稿隔离保存在自己的桶里', async () => {
    const aSend = deferred<AgentSessionSendResponse>()
    let sendCount = 0
    const h = makeHarness({
      sendImpl: () => {
        sendCount += 1
        return sendCount === 1
          ? aSend.promise
          : Promise.resolve({ sendState: 'completed', stopReason: 'end_turn', text: 'ok' })
      }
    })
    const { controller } = h

    await controller.open(target('mA'))
    controller.setDraft('A 草稿一')
    const pSendA = controller.send()
    expect(controller.getState().draft).toBe('')

    await controller.open(target('mB'))
    controller.setDraft('B 正在写的草稿')

    aSend.reject(new Error('A 网络超时'))
    const aResult = await pSendA
    expect(aResult.sent).toBe(false)
    // B 的草稿与错误横幅完全不受 A 迟到失败影响
    expect(controller.getState().draft).toBe('B 正在写的草稿')
    expect(controller.getState().error).toBeNull()
    expect(controller.getState().session?.id).toBe('sess-mB')

    // 切回 A：A 未发出的草稿已安全归还 A 的隔离桶
    await controller.open(target('mA'))
    expect(controller.getState().draft).toBe('A 草稿一')
  })

  it('U03：默认恢复绝不传 fresh，显式新建才传 fresh:true；openMemberContext 输入固定 direct', async () => {
    const h = makeHarness()
    const { controller } = h
    const t = target('mA')

    expect(buildOpenMemberContextInput(t)).toEqual({ projectId: 'p1', memberId: 'mA', contextKey: 'direct' })
    expect(buildOpenMemberContextInput(t, { fresh: false })).toEqual({ projectId: 'p1', memberId: 'mA', contextKey: 'direct' })
    expect(buildOpenMemberContextInput(t, { fresh: true })).toMatchObject({ fresh: true })

    await controller.open(t)
    expect(h.openCalls[0]).toEqual({ projectId: 'p1', memberId: 'mA', contextKey: 'direct' })
    expect('fresh' in h.openCalls[0]!).toBe(false)

    await controller.open(t, { fresh: true })
    expect(h.openCalls[1]).toEqual({ projectId: 'p1', memberId: 'mA', contextKey: 'direct', fresh: true })
  })

  it('U03/U18：task_run 会话与 blocked 结果绝不接入会话，rebuilt 与 blocked 均有可见提示', async () => {
    const taskRunView: MemberContextSessionView = {
      session: session('sess-task-run', { purpose: 'task_run' }),
      continuity: continuity('live', { adeSessionId: 'sess-task-run' }),
      summaryRef: null,
      summaryText: null
    }
    expect(interpretDirectOpenResult(taskRunView, target('mA')).ok).toBe(false)

    const h1 = makeHarness({ openImpl: async () => taskRunView })
    await h1.controller.open(target('mA'))
    expect(h1.controller.getState().status).toBe('blocked')
    expect(h1.controller.getState().session).toBeNull()
    expect(h1.controller.getState().error).toContain('已拒绝接入任务 Run 会话')
    expect((await h1.controller.send()).sent).toBe(false)

    const blockedView: MemberContextSessionView = {
      session: null,
      continuity: continuity('blocked', { reason: 'PROJECT_PAUSED', nextAction: '恢复项目后再打开会话' }),
      summaryRef: null,
      summaryText: null
    }
    const h2 = makeHarness({ openImpl: async () => blockedView })
    await h2.controller.open(target('mA'))
    expect(h2.controller.getState().status).toBe('blocked')
    expect(h2.controller.getState().session).toBeNull()
    expect(h2.controller.getState().error).toContain('项目已暂停')
    expect(h2.controller.getState().error).not.toContain('PROJECT_PAUSED')
    expect(h2.controller.getState().error).toContain('恢复项目后可继续对话')
    expect(h2.sendCalls).toHaveLength(0)

    const rebuiltView: MemberContextSessionView = {
      session: session('sess-mA'),
      continuity: continuity('rebuilt', { adeSessionId: 'sess-mA', summaryIncluded: true }),
      summaryRef: 'digest-1',
      summaryText: '来源摘要文本'
    }
    const h3 = makeHarness({ openImpl: async () => rebuiltView })
    await h3.controller.open(target('mA'))
    expect(h3.controller.getState().status).toBe('ready')
    expect(h3.controller.getState().continuity).toBe('rebuilt')
    expect(h3.controller.getState().notice).toContain('rebuilt')
    expect(h3.controller.getState().notice).toContain('工作摘要')
    expect(h3.controller.getState().error).toBeNull()
  })
})


describe('direct 私聊发送请求幂等', () => {
  it('失败重试复用请求 ID，编辑草稿后轮换 ID', async () => {
    let attempts = 0
    const h = makeHarness({
      sendImpl: () => {
        attempts += 1
        return attempts === 1
          ? Promise.reject(new Error('before send'))
          : Promise.resolve({ sendState: 'completed', stopReason: 'end_turn', text: 'ok' })
      }
    })
    await h.controller.open(target('m1'))
    h.controller.setDraft('first')
    await h.controller.send()
    await h.controller.send()
    expect(h.sendCalls[1].context.clientRequestId).toBe(h.sendCalls[0].context.clientRequestId)

    h.controller.setDraft('edited')
    await h.controller.send()
    expect(h.sendCalls[2].context.clientRequestId).not.toBe(h.sendCalls[0].context.clientRequestId)
  })

  it('uncertain 禁止普通重发，核对沿用原请求且完成后清空草稿', async () => {
    let attempts = 0
    const h = makeHarness({
      sendImpl: () => {
        attempts += 1
        return attempts === 1
          ? Promise.resolve({
              sendState: 'uncertain',
              clientRequestId: h.sendCalls[0]?.context.clientRequestId ?? 'pending',
              reasonCode: 'DISPATCH_RECEIPT_UNKNOWN',
              message: '请核对'
            })
          : Promise.resolve({ sendState: 'completed', stopReason: 'end_turn', text: 'ok' })
      }
    })
    await h.controller.open(target('m1'))
    h.controller.setDraft('needs receipt')
    const first = await h.controller.send()
    expect(first).toMatchObject({ sent: false, reason: 'uncertain' })
    expect(h.controller.getState()).toMatchObject({ draft: 'needs receipt', sendState: 'uncertain' })

    await h.controller.send()
    expect(h.sendCalls).toHaveLength(1)
    await h.controller.send(true)
    expect(h.sendCalls).toHaveLength(2)
    expect(h.sendCalls[1].context.clientRequestId).toBe(h.sendCalls[0].context.clientRequestId)
    expect(h.controller.getState()).toMatchObject({ draft: '', sendState: 'completed' })
  })
})


describe('direct 对账草稿时序', () => {
  it('在途新输入不参与原请求核对，完成后保留新输入', async () => {
    const first = deferred<AgentSessionSendResponse>()
    const sentTexts: string[] = []
    let calls = 0
    const h = makeHarness({
      sendImpl: (_sessionId, text) => {
        sentTexts.push(text)
        calls += 1
        if (calls === 1) return first.promise
        return Promise.resolve({ sendState: 'completed', stopReason: 'end_turn', text: 'ok' })
      }
    })
    await h.controller.open(target('m1'))
    h.controller.setDraft('original')
    const sending = h.controller.send()
    h.controller.setDraft('new draft')
    first.resolve({
      sendState: 'uncertain',
      clientRequestId: h.sendCalls[0]!.context.clientRequestId,
      reasonCode: 'DISPATCH_RECEIPT_UNKNOWN',
      message: '请核对'
    })
    await sending
    expect(h.controller.getState().draft).toBe('original\nnew draft')

    await h.controller.send(true)
    expect(sentTexts).toEqual(['original', 'original'])
    expect(h.sendCalls[1]!.context.clientRequestId).toBe(h.sendCalls[0]!.context.clientRequestId)
    expect(h.controller.getState().draft).toBe('new draft')
  })
})

describe('StrictMode 重新挂载', () => {
  it('dispose 后 revive 能重新打开跟进，不再停在 opening', async () => {
    const h = makeHarness()
    const first = h.controller.open(target('m1'))
    h.controller.dispose()
    await first
    expect(h.controller.getState().status).toBe('opening')

    h.controller.revive()
    await h.controller.open(target('m1'))
    expect(h.controller.getState().status).toBe('ready')
    expect(h.controller.getState().session?.id).toBe('sess-m1')
  })
})

describe('direct 私聊在途入队', () => {
  it('在途 send 未返回时 enqueueInput 非阻塞入队，保留原发送不死锁，拿到回执后清空草稿', async () => {
    const first = deferred<AgentSessionSendResponse>()
    const h = makeHarness({
      sendImpl: () => first.promise,
      enqueueImpl: async () => ({ queueItemId: 'turn-q1', position: 2 })
    })
    await h.controller.open(target('m1'))
    h.controller.setDraft('第一条')
    const sending = h.controller.send()
    expect(h.controller.getState().sending).toBe(true)

    h.controller.setDraft('第二条（排队）')
    const result = await h.controller.enqueueInput()
    expect(result).toEqual({ enqueued: true, receipt: { queueItemId: 'turn-q1', position: 2 } })
    expect(h.enqueueCalls).toHaveLength(1)
    expect(h.enqueueCalls[0]!.sessionId).toBe('sess-m1')
    expect(h.enqueueCalls[0]!.text).toBe('第二条（排队）')
    expect(h.enqueueCalls[0]!.context.clientRequestId).toMatch(/^agent-/)
    expect(h.enqueueCalls[0]!.context).toMatchObject({ memberId: 'm1', sessionId: 'sess-m1' })
    expect(h.sendCalls).toHaveLength(1)
    expect(h.controller.getState().sending).toBe(true)
    expect(h.controller.getState().draft).toBe('')

    first.resolve({ sendState: 'completed', stopReason: 'end_turn', text: 'ok' })
    await sending
    expect(h.controller.getState().sending).toBe(false)
    expect(h.controller.getState().draft).toBe('')
  })

  it('入队带引用与回复上下文；失败保留草稿并复用幂等键，成功后轮换幂等键', async () => {
    let attempts = 0
    const h = makeHarness({
      enqueueImpl: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('宿主队列暂时不可用')
        return { queueItemId: 'turn-q' + attempts, position: 1 }
      }
    })
    await h.controller.open(target('m1'))
    h.controller.setDraft('带引用的排队输入')
    const quote = { messageId: 'msg-9', excerpt: '原消息摘要' } as never
    const first = await h.controller.enqueueInput(quote, 'msg-9')
    expect(first).toMatchObject({ enqueued: false, reason: 'failed', error: '宿主队列暂时不可用' })
    expect(h.controller.getState().draft).toBe('带引用的排队输入')
    expect(h.controller.getState().error).toBe('宿主队列暂时不可用')
    expect(h.enqueueCalls[0]!.context.quotedMessageRef).toBe(quote)
    expect(h.enqueueCalls[0]!.context.replyToId).toBe('msg-9')

    const second = await h.controller.enqueueInput(quote, 'msg-9')
    expect(second.enqueued).toBe(true)
    expect(h.controller.getState().draft).toBe('')
    expect(h.controller.getState().error).toBeNull()
    expect(h.enqueueCalls[1]!.context.clientRequestId).toBe(h.enqueueCalls[0]!.context.clientRequestId)

    h.controller.setDraft('新的输入')
    await h.controller.enqueueInput()
    expect(h.enqueueCalls[2]!.context.clientRequestId).not.toBe(h.enqueueCalls[0]!.context.clientRequestId)
  })

  it('会话未就绪 / 空草稿时不入队，也不误清草稿', async () => {
    const h = makeHarness()
    await h.controller.open(target('mA'))
    expect(await h.controller.enqueueInput()).toEqual({ enqueued: false, reason: 'empty' })
    expect(h.enqueueCalls).toHaveLength(0)

    const blocked = deferred<MemberContextSessionView>()
    const h2 = makeHarness({ openImpl: () => blocked.promise })
    const opening = h2.controller.open(target('mA'))
    expect(await h2.controller.enqueueInput()).toEqual({ enqueued: false, reason: 'not_ready' })
    h2.controller.setDraft('打开期间仍保留在草稿')
    blocked.resolve(viewFor({ projectId: 'p1', memberId: 'mA', contextKey: 'direct' }))
    await opening
    expect(h2.controller.getState().draft).toBe('打开期间仍保留在草稿')
    h2.controller.dispose()
    h.controller.dispose()
  })
})


it('查看工作历史不连接引擎，首次发送才恢复成员线程', async () => {
  const { controller, openCalls, sendCalls } = makeHarness({})
  await controller.open(target('writer'), { historyOnly: true })
  expect(openCalls).toHaveLength(0)
  controller.setDraft('请修改第二条')
  await controller.send()
  expect(openCalls).toHaveLength(1)
  expect(sendCalls[0]).toMatchObject({ sessionId: 'sess-writer', text: '请修改第二条' })
})
