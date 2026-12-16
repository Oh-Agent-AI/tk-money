/**
 * R4 M6-C：CEO 收件箱纯聚合测试（排序 / 去重 / 过滤 / 已读不影响 unresolved）。
 * 不访问数据库；构造 CeoInboxCandidate 直接验证 aggregateCeoInbox。
 */
import { describe, expect, it } from 'vitest'
import {
  CEO_INBOX_KINDS,
  type CeoInboxSource
} from '../../shared/work-order-inbox-contracts'
import {
  aggregateCeoInbox,
  buildCeoInboxView,
  ceoInboxItemId,
  filterCeoInboxItems,
  sortCeoInboxItems,
  summarizeCeoInbox,
  type CeoInboxCandidate
} from '../work-order-inbox'

const NOW = '2026-12-17T06:00:00.000Z'

function coverageSource(id: string, overrides: Partial<CeoInboxSource> = {}): CeoInboxSource {
  return {
    kind: 'coverage_gap',
    id,
    label: '必需条件覆盖缺口',
    sourceVersion: 'b1',
    sourceEventIds: [],
    occurredAt: '2026-12-16T00:00:00.000Z',
    detail: '条件 ' + id,
    ...overrides
  }
}

function makeCandidate(overrides: Partial<CeoInboxCandidate> = {}): CeoInboxCandidate {
  const orderId = overrides.orderId ?? 'o1'
  return {
    kind: 'risk',
    projectId: 'p1',
    orderId,
    title: '工单 A',
    reason: '必需条件覆盖缺口：注册数',
    reasonCode: 'coverage_gap',
    owner: 'manager-1',
    dueAt: null,
    dueBasis: 'none',
    sourceVersion: 'coverage:r1:b1',
    actionTarget: {
      view: 'work_order_detail',
      orderId,
      focusKind: 'criterion',
      focusId: 'c1',
      directAction: null
    },
    source: coverageSource('c1'),
    ...overrides
  }
}

describe('R4 M6-C：CEO 收件箱纯聚合', () => {
  it('同 kind + 对象 + 原因 + 版本才合并；保留来源列表、来源事件并集与最早时限', () => {
    const first = makeCandidate({
      reason: '必需条件覆盖缺口：注册数',
      dueAt: '2026-12-18T00:00:00.000Z',
      dueBasis: 'order_deadline'
    })
    const second = makeCandidate({
      reason: '必需条件覆盖缺口：上线核对',
      dueAt: '2026-12-16T00:00:00.000Z',
      dueBasis: 'order_deadline',
      source: coverageSource('c2', { detail: '条件 c2' })
    })
    const newerVersion = makeCandidate({
      sourceVersion: 'coverage:r1:b2',
      source: coverageSource('c1', { sourceVersion: 'b2' }),
      reason: '新基线覆盖缺口'
    })
    const otherReason = makeCandidate({
      reasonCode: 'deadline_overdue',
      reason: '已超过工单截止时间'
    })

    const items = aggregateCeoInbox([first, second, newerVersion, otherReason], { now: NOW })
    expect(items).toHaveLength(3)
    const merged = items.find((item) => item.sourceVersion === 'coverage:r1:b1')!
    expect(merged.id).toBe(
      ceoInboxItemId({ kind: 'risk', orderId: 'o1', reasonCode: 'coverage_gap', sourceVersion: 'coverage:r1:b1' })
    )
    expect(merged.sources.map((source) => source.id)).toEqual(['c1', 'c2'])
    expect(merged.reason).toBe('必需条件覆盖缺口：注册数；必需条件覆盖缺口：上线核对')
    expect(merged.dueAt).toBe('2026-12-16T00:00:00.000Z')
    expect(merged.overdue).toBe(true)
    expect(merged.status).toBe('unresolved')
    expect(merged.sourceVersion).toBe('coverage:r1:b1')
    expect(merged.sources.every((source) => source.sourceEventIds.length === 0)).toBe(true)

    // 同来源再次出现时 sourceEventIds 取并集，不重复来源。
    const blockerA = makeCandidate({
      kind: 'blocker',
      orderId: 'o2',
      reasonCode: 'blocker:b1',
      sourceVersion: 'blocker:b1:t1',
      source: {
        kind: 'open_blocker',
        id: 'b1',
        label: '阻塞 · 覆盖缺口',
        sourceVersion: 't1',
        sourceEventIds: ['event-1'],
        occurredAt: '2026-12-15T00:00:00.000Z',
        detail: null
      }
    })
    const blockerB = makeCandidate({
      ...blockerA,
      source: { ...blockerA.source, sourceEventIds: ['event-2'] }
    })
    const blockerItems = aggregateCeoInbox([blockerA, blockerB], { now: NOW })
    expect(blockerItems).toHaveLength(1)
    expect(blockerItems[0].sources).toHaveLength(1)
    expect(blockerItems[0].sources[0].sourceEventIds).toEqual(['event-1', 'event-2'])
  })

  it('排序：已逾期最早在前，其次未到期最早在前，缺失时限最后', () => {
    function timed(dueAt: string | null, reasonCode: string, kind: CeoInboxCandidate['kind'] = 'risk') {
      return makeCandidate({
        kind,
        reasonCode,
        sourceVersion: 'v-' + reasonCode,
        source: coverageSource(reasonCode),
        dueAt,
        dueBasis: dueAt ? 'order_deadline' : 'none'
      })
    }
    const items = aggregateCeoInbox(
      [
        timed(null, 'none'),
        timed('2026-12-20T00:00:00.000Z', 'future-late'),
        timed('2026-12-16T00:00:00.000Z', 'overdue-late'),
        timed('2026-12-18T00:00:00.000Z', 'future-soon'),
        timed('2026-12-15T00:00:00.000Z', 'overdue-early')
      ],
      { now: NOW }
    )
    expect(items.map((item) => item.reasonCode)).toEqual([
      'overdue-early',
      'overdue-late',
      'future-soon',
      'future-late',
      'none'
    ])
    expect(items.map((item) => item.overdue)).toEqual([true, true, false, false, false])
    // 排序 helper 不修改输入数组。
    const copy = [...items]
    expect(sortCeoInboxItems(items)).toEqual(items)
    expect(items).toEqual(copy)
  })

  it('过滤：kind / unreadOnly；已读只改 read / readAt，不改 unresolved 也不删条目', () => {
    const candidates = [
      makeCandidate({ kind: 'risk', sourceVersion: 'a', source: coverageSource('c1') }),
      makeCandidate({
        kind: 'decision',
        reasonCode: 'pending_proposal',
        sourceVersion: 'b',
        source: coverageSource('p1', { kind: 'pending_proposal' })
      }),
      makeCandidate({ kind: 'blocker', reasonCode: 'blocker:b1', sourceVersion: 'c' })
    ]
    const before = aggregateCeoInbox(candidates, { now: NOW })
    const target = before.find((item) => item.kind === 'risk')!
    expect(target.read).toBe(false)
    expect(target.readAt).toBeNull()

    const readState = { [target.id]: '2026-12-17T05:00:00.000Z' }
    const after = aggregateCeoInbox(candidates, { now: NOW, readState })
    expect(after).toHaveLength(before.length)
    const readItem = after.find((item) => item.id === target.id)!
    expect(readItem).toMatchObject({
      read: true,
      readAt: '2026-12-17T05:00:00.000Z',
      status: 'unresolved',
      kind: 'risk'
    })

    expect(filterCeoInboxItems(after, { kind: 'risk' }).map((item) => item.kind)).toEqual(['risk'])
    expect(filterCeoInboxItems(after, { kind: ['decision', 'blocker'] })).toHaveLength(2)
    expect(filterCeoInboxItems(after, { unreadOnly: true }).some((item) => item.id === target.id)).toBe(false)
    expect(filterCeoInboxItems(after, { unreadOnly: true })).toHaveLength(before.length - 1)
    expect(filterCeoInboxItems(after)).toHaveLength(before.length)
    expect(() => filterCeoInboxItems(after, { kind: 'nope' as never })).toThrow('kind 必须是')
  })

  it('计数、view 汇总、非法 now 与非法 dueAt 不编造时间', () => {
    const candidates = [
      makeCandidate({ sourceVersion: 'a' }),
      makeCandidate({ sourceVersion: 'b', dueAt: 'not-a-date', dueBasis: 'order_deadline' }),
      makeCandidate({ kind: 'decision', reasonCode: 'pending_proposal', sourceVersion: 'c' })
    ]
    const items = aggregateCeoInbox(candidates, { now: NOW })
    const invalid = items.find((item) => item.sourceVersion === 'b')!
    expect(invalid.dueAt).toBeNull()
    expect(invalid.dueBasis).toBe('none')
    expect(invalid.overdue).toBe(false)

    const counts = summarizeCeoInbox(items)
    expect(counts.total).toBe(3)
    expect(counts.unread).toBe(3)
    expect(counts.overdue).toBe(0)
    expect(counts.byKind).toEqual({ decision: 1, blocker: 0, clarification: 0, acceptance: 0, risk: 2 })
    expect(Object.keys(counts.byKind)).toEqual([...CEO_INBOX_KINDS])

    const view = buildCeoInboxView('p1', items, NOW)
    expect(view.projectId).toBe('p1')
    expect(view.generatedAt).toBe(NOW)
    expect(view.counts.total).toBe(3)
    expect(() => aggregateCeoInbox(candidates, { now: 'not-a-date' })).toThrow('now 必须是可解析的时间')
    expect(() => aggregateCeoInbox(candidates, { kind: 'nope' as never, now: NOW })).toThrow('kind 必须是')
  })

  it('焦点不一致时 actionTarget 焦点置空，directAction 取首个可用提示', () => {
    const first = makeCandidate({
      kind: 'acceptance',
      reasonCode: 'acceptance_needs_review',
      sourceVersion: 'same',
      reason: '签收结论待复核：证据已撤销',
      actionTarget: {
        view: 'work_order_detail',
        orderId: 'o1',
        focusKind: 'acceptance',
        focusId: 'review-1',
        directAction: null
      },
      source: coverageSource('review-1', { kind: 'acceptance_needs_review' })
    })
    const second = makeCandidate({
      ...first,
      reason: '签收结论待复核：人工复核',
      actionTarget: { ...first.actionTarget, focusId: 'review-2' },
      source: coverageSource('review-2', { kind: 'acceptance_needs_review' })
    })
    const [item] = aggregateCeoInbox([first, second], { now: NOW })
    expect(item.sources).toHaveLength(2)
    expect(item.actionTarget.focusKind).toBeNull()
    expect(item.actionTarget.focusId).toBeNull()
    expect(item.actionTarget.directAction).toBeNull()
  })
})
