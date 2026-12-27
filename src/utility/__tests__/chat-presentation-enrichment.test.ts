import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '../../shared/chat/contracts'
import {
  attachPresentationAnchors,
  applyDeliveryDeduplication,
  resolveBudgetAttention,
  type PresentationBatchFacts
} from '../chat/conversation-presentation-enrichment'
import {
  buildWorkRoundDisplayItems,
  isFoldableWorkRoundMessage
} from '../../shared/chat/work-round-groups'

function msg(
  id: string,
  overrides: Partial<ChatMessage> = {}
): ChatMessage {
  return {
    id,
    projectId: 'p1',
    conversationId: 'group:p1',
    seq: Number(id.replace(/\D/g, '')) || 1,
    orderKey: `2026-12-27T08:00:00Z|${id}`,
    revision: 1,
    author: { kind: 'agent', memberId: 'm1', displayName: '成员', canInspectProfile: true },
    createdAt: '2026-12-27T08:00:00.000Z',
    replyToId: null,
    audience: 'team',
    quotedRef: null,
    mentionIds: [],
    taskId: null,
    runId: null,
    blocks: [{ kind: 'text', text: `正文-${id}`, format: 'markdown' }],
    source: { kind: 'team_message', id },
    ...overrides
  }
}

function anchor(
  id: string,
  role: 'request' | 'delegation' | 'reply' | 'review' | 'activity',
  kind: 'obligation' | 'turn' = 'obligation'
): ChatMessage['presentationAnchor'] {
  return { kind, id, role } as ChatMessage['presentationAnchor']
}

const LONG_DELIVERY = '这是一条完整的夏季解压玩具推广文案正文，包含痛点场景、产品卖点与行动号召，长度超过八十字符，用于逐字完整去重验证。'.repeat(2)

describe('精确去重 / 相邻分组 / 预算状态 (CP-2)', () => {
  it('同义务逐字完整且 >=80 字成员正文已出现时，替换为链接 ChatCopy 并保留管家结论', () => {
    const memberReply = msg('m1', {
      presentationAnchor: anchor('ob1', 'reply'),
      blocks: [{ kind: 'text', text: LONG_DELIVERY, format: 'markdown' }]
    })
    const managerReview = msg('m2', {
      seq: 2,
      author: { kind: 'manager', memberId: 'mgr', displayName: '管家', canInspectProfile: true },
      presentationAnchor: anchor('ob1', 'review'),
      blocks: [{ kind: 'text', text: `文案已验收通过。\n\n${LONG_DELIVERY}\n\n请 CEO 查收。`, format: 'markdown' }]
    })
    applyDeliveryDeduplication([memberReply, managerReview])

    expect(managerReview.deliveryDeduplicated).toEqual({
      copy: { id: 'chat.delivery.fullTextAbove', values: { messageId: 'm1' } },
      targetMessageId: 'm1'
    })
    const text = managerReview.blocks.map((b) => (b.kind === 'text' ? b.text : '')).join('\n')
    expect(text).toContain('文案已验收通过')
    expect(text).toContain('请 CEO 查收')
    expect(text).not.toContain(LONG_DELIVERY)
    expect(memberReply.blocks[0]).toEqual({ kind: 'text', text: LONG_DELIVERY, format: 'markdown' })
  })

  it('不满足短文本、跨义务、跨受众、非逐字或只有重复原文的条件时绝不去重', () => {
    // <80 字
    const shortText = '短文交付内容（少于八十字）'
    const r1 = msg('r1', { presentationAnchor: anchor('ob1', 'reply'), blocks: [{ kind: 'text', text: shortText, format: 'markdown' }] })
    const m1 = msg('m1', {
      author: { kind: 'manager', memberId: 'mgr', displayName: '管家', canInspectProfile: true },
      presentationAnchor: anchor('ob1', 'review'),
      blocks: [{ kind: 'text', text: `已验收：${shortText}`, format: 'markdown' }]
    })
    applyDeliveryDeduplication([r1, m1])
    expect(m1.deliveryDeduplicated).toBeUndefined()

    // 跨义务
    const longOther = msg('r2', { presentationAnchor: anchor('ob2', 'reply'), blocks: [{ kind: 'text', text: LONG_DELIVERY, format: 'markdown' }] })
    const m2 = msg('m2', {
      author: { kind: 'manager', memberId: 'mgr', displayName: '管家', canInspectProfile: true },
      presentationAnchor: anchor('ob1', 'review'),
      blocks: [{ kind: 'text', text: `结论 ${LONG_DELIVERY}`, format: 'markdown' }]
    })
    applyDeliveryDeduplication([longOther, m2])
    expect(m2.deliveryDeduplicated).toBeUndefined()

    // 跨受众
    const privateReply = msg('r3', { audience: 'private', presentationAnchor: anchor('ob1', 'reply'), blocks: [{ kind: 'text', text: LONG_DELIVERY, format: 'markdown' }] })
    const m3 = msg('m3', {
      author: { kind: 'manager', memberId: 'mgr', displayName: '管家', canInspectProfile: true },
      presentationAnchor: anchor('ob1', 'review'),
      blocks: [{ kind: 'text', text: `结论 ${LONG_DELIVERY}`, format: 'markdown' }]
    })
    applyDeliveryDeduplication([privateReply, m3])
    expect(m3.deliveryDeduplicated).toBeUndefined()

    // 管家正文只有重复原文、无自己结论
    const m4 = msg('m4', {
      author: { kind: 'manager', memberId: 'mgr', displayName: '管家', canInspectProfile: true },
      presentationAnchor: anchor('ob1', 'review'),
      blocks: [{ kind: 'text', text: LONG_DELIVERY, format: 'markdown' }]
    })
    applyDeliveryDeduplication([longOther, m4])
    expect(m4.deliveryDeduplicated).toBeUndefined()
  })

  it('相邻同锚点同受众活动/委派/里程碑才分组；正文/成员回复/请求/失败/跨受众不合并', () => {
    const d1 = msg('a1', {
      presentationAnchor: anchor('ob1', 'delegation'),
      blocks: [{
        kind: 'activity_group',
        title: { id: 'chat.activity.groupTitle' },
        items: [{
          key: 'i1', label: { id: 'chat.activity.delegateWork.label' }, status: 'succeeded',
          summary: { id: 'chat.activity.delegateWork.applied' }, detail: 'tmm_1',
          source: { kind: 'team_message', id: 'a1' }
        }],
        collapsedByDefault: true
      }]
    })
    const milestone = msg('a2', {
      presentationAnchor: anchor('ob1', 'activity'),
      author: { kind: 'system', displayName: '系统' },
      blocks: [{ kind: 'status', text: '文案替补 已加入团队' }]
    })
    const otherAudience = msg('a3', {
      audience: 'private',
      presentationAnchor: anchor('ob1', 'activity'),
      author: { kind: 'system', displayName: '系统' },
      blocks: [{ kind: 'status', text: '私密里程碑' }]
    })
    const reply = msg('a4', { presentationAnchor: anchor('ob1', 'reply') })
    const d2 = msg('a5', {
      presentationAnchor: anchor('ob1', 'delegation'),
      blocks: [{ kind: 'status', text: '另一段委派活动' }]
    })

    const input = [d1, milestone, otherAudience, reply, d2]
    const seqBefore = input.map((m) => m.seq)
    const items = buildWorkRoundDisplayItems(input, { groupWorkRounds: true })

    expect(items[0]?.kind).toBe('work_round')
    if (items[0]?.kind === 'work_round') {
      expect(items[0].messages.map((m) => m.id)).toEqual(['a1', 'a2'])
    }
    expect(items[1]).toMatchObject({ kind: 'single', message: { id: 'a3' } })
    expect(items[2]).toMatchObject({ kind: 'single', message: { id: 'a4' } })
    expect(items[3]).toMatchObject({ kind: 'single', message: { id: 'a5' } })
    expect(input.map((m) => m.seq)).toEqual(seqBefore)

    expect(isFoldableWorkRoundMessage(reply)).toBe(false)
    expect(isFoldableWorkRoundMessage(msg('req', { author: { kind: 'user', memberId: 'u1', displayName: 'CEO', canInspectProfile: true }, presentationAnchor: anchor('ob1', 'request') }))).toBe(false)
    expect(isFoldableWorkRoundMessage(msg('fail', {
      presentationAnchor: anchor('ob1', 'activity'),
      blocks: [{
        kind: 'failure_notice',
        failure: { failureKind: 'result_unknown', title: { id: 'chat.failure.result_unknown.title' }, summary: { id: 'chat.failure.result_unknown.summary' }, nextAction: null, detail: null },
        diagnosticCollapsedByDefault: true
      }]
    }))).toBe(false)
  })

  it('attachPresentationAnchors 按 obligation → member_work_turns 优先级解析，不可核对给 null', () => {
    const items = [
      msg('ceo1', { author: { kind: 'user', memberId: 'u', displayName: 'CEO', canInspectProfile: true } }),
      msg('del1'),
      msg('rep1'),
      msg('unlinked1')
    ]
    const hints = new Map([
      ['ceo1', { id: 'ceo1', sourceKind: 'message', sourceId: null, replyToId: null }],
      ['del1', { id: 'del1', sourceKind: 'manager_delegation', sourceId: 'member_work_turn:mwt_1', replyToId: 'ceo1' }],
      ['rep1', { id: 'rep1', sourceKind: 'member_reply', sourceId: 'member_work_turn:mwt_1:reply', replyToId: 'del1' }],
      ['unlinked1', { id: 'unlinked1', sourceKind: 'task_progress', sourceId: null, replyToId: null }]
    ])
    const facts: PresentationBatchFacts = {
      obligationBySourceMessageId: new Map([['ceo1', 'ob9']]),
      obligationByDelegationMessageId: new Map([['del1', 'ob9']]),
      obligationByMemberTurnId: new Map([['mwt_1', 'ob9']]),
      turnById: new Map([['mwt_1', { id: 'mwt_1', status: 'succeeded', obligationId: 'ob9', delegationMessageId: 'del1', sourceMessageId: 'ceo1' }]]),
      turnsByDelegationMessageId: new Map([['del1', [{ id: 'mwt_1', status: 'succeeded', obligationId: 'ob9', delegationMessageId: 'del1', sourceMessageId: 'ceo1' }]]])
    }
    attachPresentationAnchors(items, hints, facts)
    expect(items[0]!.presentationAnchor).toEqual({ kind: 'obligation', id: 'ob9', role: 'request' })
    expect(items[1]!.presentationAnchor).toEqual({ kind: 'obligation', id: 'ob9', role: 'delegation' })
    expect(items[2]!.presentationAnchor).toEqual({ kind: 'obligation', id: 'ob9', role: 'reply' })
    expect(items[3]!.presentationAnchor).toBeNull()

    const turnOnlyItems = [msg('rep2')]
    attachPresentationAnchors(turnOnlyItems, new Map([
      ['rep2', { id: 'rep2', sourceKind: 'member_reply', sourceId: 'member_work_turn:mwt_2:reply', replyToId: null }]
    ]), {
      ...facts,
      turnById: new Map([['mwt_2', { id: 'mwt_2', status: 'succeeded', obligationId: null, delegationMessageId: null, sourceMessageId: null }]])
    })
    expect(turnOnlyItems[0]!.presentationAnchor).toEqual({ kind: 'turn', id: 'mwt_2', role: 'reply' })
  })

  it('预算状态：无花费信息态 vs 费用门禁阻断行动态 vs 授权后消失', () => {
    expect(resolveBudgetAttention({ budgetConfirmed: false })).toEqual({
      state: 'informational',
      copy: { id: 'chat.budget.unconfirmedInfo' }
    })
    expect(
      resolveBudgetAttention({ budgetConfirmed: false, latestCostBlockedAt: '2026-12-27T08:05:00Z', lastAuthorizedAt: '2026-12-27T08:00:00Z' })
    ).toEqual({ state: 'action_required', copy: { id: 'chat.budget.actionRequired' } })
    expect(
      resolveBudgetAttention({ budgetConfirmed: true, pendingCostApprovalId: 'bm_approve_1' })
    ).toEqual({ state: 'action_required', copy: { id: 'chat.budget.actionRequired' }, approvalId: 'bm_approve_1' })
    expect(
      resolveBudgetAttention({ budgetConfirmed: true, latestCostBlockedAt: '2026-12-27T08:00:00Z', lastAuthorizedAt: '2026-12-27T09:00:00Z' })
    ).toEqual({ state: 'none' })
  })
})

describe('500 条混合消息夹具性能基线 (§19)', () => {
  it('500 条混合消息锚点+去重+分组总耗时远低于阈值且无跨组乱序', () => {
    const messages: ChatMessage[] = []
    for (let i = 0; i < 500; i += 1) {
      const ob = `ob_${Math.floor(i / 5)}`
      const mod = i % 5
      messages.push(msg(`perf_${i}`, {
        seq: i + 1,
        presentationAnchor: anchor(ob, mod === 0 ? 'request' : mod === 1 ? 'delegation' : mod === 2 ? 'activity' : mod === 3 ? 'reply' : 'review'),
        blocks: mod === 1
          ? [{
              kind: 'activity_group',
              title: { id: 'chat.activity.groupTitle' },
              items: [{
                key: `k_${i}`, label: { id: 'chat.activity.delegateWork.label' }, status: 'succeeded',
                summary: { id: 'chat.activity.delegateWork.applied' }, detail: `turn=${i}`,
                source: { kind: 'manager_action', id: `a_${i}` }
              }],
              collapsedByDefault: true
            }]
          : [{ kind: 'text', text: mod === 3 ? LONG_DELIVERY : `消息正文 ${i}`, format: 'markdown' }]
      }))
    }
    const beforeHeap = process.memoryUsage().heapUsed
    const t0 = performance.now()
    const copy = structuredClone(messages)
    applyDeliveryDeduplication(copy)
    const items = buildWorkRoundDisplayItems(copy, { groupWorkRounds: true })
    const elapsedMs = performance.now() - t0
    const heapDeltaMb = (process.memoryUsage().heapUsed - beforeHeap) / (1024 * 1024)
    console.log(`[perf-baseline] 500 mixed messages: enrich+group=${elapsedMs.toFixed(2)}ms heapDelta=${heapDeltaMb.toFixed(2)}MB rows=${items.length}`)
    expect(elapsedMs).toBeLessThan(1000)
    expect(items.flatMap((it) => (it.kind === 'single' ? [it.message.id] : it.messages.map((m) => m.id)))).toEqual(
      messages.map((m) => m.id)
    )
  })
})
