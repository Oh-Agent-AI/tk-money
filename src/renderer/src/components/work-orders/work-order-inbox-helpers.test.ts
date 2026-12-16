/** R4 M6-C：CEO 收件箱展示 helper 纯函数测试。 */
import { describe, expect, it } from 'vitest'
import { CEO_INBOX_KINDS, type CeoInboxItem } from '@shared/work-order-inbox-contracts'
import {
  CEO_INBOX_DUE_BASIS_LABEL,
  CEO_INBOX_KIND_LABEL,
  countCeoInboxByKind,
  describeCeoInboxWaiting,
  filterCeoInboxByKind,
  formatCeoInboxDue,
  isCeoInboxDueOverdue
} from './work-order-inbox-helpers'

const NOW = Date.parse('2026-12-17T06:00:00.000Z')

function makeItem(overrides: Partial<CeoInboxItem> = {}): CeoInboxItem {
  return {
    id: 'ceo-inbox|o1|risk|coverage_gap|v1',
    kind: 'risk',
    projectId: 'p1',
    orderId: 'o1',
    title: '工单 A',
    reason: '必需条件覆盖缺口：注册数',
    reasonCode: 'coverage_gap',
    owner: 'manager-1',
    dueAt: null,
    dueBasis: 'none',
    sourceVersion: 'v1',
    status: 'unresolved',
    actionTarget: {
      view: 'work_order_detail',
      orderId: 'o1',
      focusKind: 'criterion',
      focusId: 'c1',
      directAction: null
    },
    sources: [],
    overdue: false,
    read: false,
    readAt: null,
    nextCheckAt: null,
    waitingSince: null,
    ...overrides
  }
}

describe('R4 M6-C：CEO 收件箱 helper', () => {
  it('五种类型都有中文标签；筛选按 kind，全部时保留宿主已排好的顺序', () => {
    expect(CEO_INBOX_KINDS).toEqual(['decision', 'blocker', 'clarification', 'acceptance', 'risk'])
    for (const kind of CEO_INBOX_KINDS) expect(CEO_INBOX_KIND_LABEL[kind].length).toBeGreaterThan(0)
    const items = [
      makeItem({ id: 'a', kind: 'risk' }),
      makeItem({ id: 'b', kind: 'decision' }),
      makeItem({ id: 'c', kind: 'risk' }),
      makeItem({ id: 'd', kind: 'blocker' })
    ]
    expect(filterCeoInboxByKind(items, 'risk').map((item) => item.id)).toEqual(['a', 'c'])
    expect(filterCeoInboxByKind(items, 'acceptance')).toEqual([])
    expect(filterCeoInboxByKind(items, 'all').map((item) => item.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(filterCeoInboxByKind(items, 'all')).not.toBe(items)
    expect(items.map((item) => item.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(countCeoInboxByKind(items)).toEqual({
      decision: 1,
      blocker: 1,
      clarification: 0,
      acceptance: 0,
      risk: 2
    })
  })

  it('到期展示：已逾期前缀 + 来源标签；缺失 / 非法时间显示未设时限', () => {
    expect(CEO_INBOX_DUE_BASIS_LABEL.blocker_decide_by).toBe('最晚决策')
    expect(CEO_INBOX_DUE_BASIS_LABEL.blocker_next_check).toBe('下次复查')
    const overdue = formatCeoInboxDue(
      makeItem({ dueAt: '2026-12-16T00:00:00.000Z', dueBasis: 'blocker_decide_by' }),
      NOW
    )
    expect(overdue).toContain('已逾期')
    expect(overdue).toContain('最晚决策')
    const future = formatCeoInboxDue(
      makeItem({ dueAt: '2026-12-18T00:00:00.000Z', dueBasis: 'blocker_next_check' }),
      NOW
    )
    expect(future).not.toContain('已逾期')
    expect(future).toContain('下次复查')
    expect(formatCeoInboxDue(makeItem({ dueAt: null }), NOW)).toBe('未设时限')
    expect(formatCeoInboxDue(makeItem({ dueAt: 'not-a-date' }), NOW)).toBe('未设时限')
    expect(isCeoInboxDueOverdue('2026-12-17T06:00:00.000Z', NOW)).toBe(true)
    expect(isCeoInboxDueOverdue('2026-12-17T06:00:01.000Z', NOW)).toBe(false)
    expect(isCeoInboxDueOverdue(null, NOW)).toBe(false)
  })

  it('等待时长按最早来源起算：分钟 / 小时 / 天；缺失或未来时间返回 null', () => {
    expect(
      describeCeoInboxWaiting(makeItem({ waitingSince: '2026-12-17T05:59:30.000Z' }), NOW)
    ).toBe('等待不足 1 分钟')
    expect(
      describeCeoInboxWaiting(makeItem({ waitingSince: '2026-12-17T05:30:00.000Z' }), NOW)
    ).toBe('已等待 30 分钟')
    expect(
      describeCeoInboxWaiting(makeItem({ waitingSince: '2026-12-17T03:00:00.000Z' }), NOW)
    ).toBe('已等待 3 小时')
    expect(
      describeCeoInboxWaiting(makeItem({ waitingSince: '2026-12-15T06:00:00.000Z' }), NOW)
    ).toBe('已等待 2 天')
    expect(describeCeoInboxWaiting(makeItem({ waitingSince: null }), NOW)).toBeNull()
    expect(describeCeoInboxWaiting(makeItem({ waitingSince: '2026-12-18T00:00:00.000Z' }), NOW)).toBeNull()
    expect(describeCeoInboxWaiting(makeItem({ waitingSince: 'bad' }), NOW)).toBeNull()
  })

  it('已读不是未解决：read 只影响徽标，status 仍 unresolved', () => {
    const read = makeItem({ read: true, readAt: '2026-12-17T05:00:00.000Z' })
    expect(read.status).toBe('unresolved')
    expect(filterCeoInboxByKind([read], 'risk')).toHaveLength(1)
    expect(countCeoInboxByKind([read]).risk).toBe(1)
  })
})
