import { describe, expect, it } from 'vitest'
import type { BoardDelegationGroupView } from '@shared/team-contracts'
import { isUnlinkedInquiryGroup, resolveDelegationGroupBadges } from './DelegationsBoardPanel'

function makeGroup(
  overrides: Partial<BoardDelegationGroupView> = {}
): BoardDelegationGroupView {
  return {
    obligationId: 'obl-1',
    sourceMessageId: 'msg-1',
    sourceExcerpt: '@文案写手 请给我个文案',
    audience: 'team',
    state: 'satisfied',
    linkedTasks: [],
    attemptChains: [],
    hasUnlinkedInquiry: true,
    followupObligationId: null,
    followupState: null,
    progressionLabel: null,
    createdAt: '2026-12-29T00:00:00.000Z',
    updatedAt: '2026-12-29T00:00:00.000Z',
    ...overrides
  }
}

describe('DelegationsBoardPanel 徽标与筛选语义', () => {
  it('未转任务的已回复问询显示「已回复」且保留「问询 · 未转任务」标签', () => {
    const group = makeGroup()
    expect(resolveDelegationGroupBadges(group)).toEqual({
      primaryLabel: '已回复',
      primaryState: 'satisfied',
      showUnlinkedInquiryTag: true
    })
    expect(isUnlinkedInquiryGroup(group)).toBe(true)
  })

  it('S9 已回复问询升级为 todo 任务后不再误标「已完成」或「未转任务」', () => {
    const group = makeGroup({
      linkedTasks: [
        {
          taskId: 'task-1',
          title: '推广文案正式稿',
          status: 'todo',
          assignee: '替补文案写手'
        }
      ],
      followupObligationId: 'obl-followup',
      followupState: 'in_progress',
      progressionLabel: '已回复 → 正式任务待交付',
      // 即使来自旧缓存或后端仍传 true，UI 也必须按已关联任务排除
      hasUnlinkedInquiry: true
    })
    expect(resolveDelegationGroupBadges(group)).toEqual({
      primaryLabel: '进行中',
      primaryState: 'in_progress',
      showUnlinkedInquiryTag: false
    })
    expect(isUnlinkedInquiryGroup(group)).toBe(false)
  })

  it('升级后等待确认与待跟进状态如实映射为「待确认」与「待跟进」', () => {
    const waiting = makeGroup({
      linkedTasks: [{ taskId: 't1', title: '文案', status: 'todo', assignee: 'A' }],
      followupState: 'waiting_ceo',
      hasUnlinkedInquiry: false
    })
    expect(resolveDelegationGroupBadges(waiting)).toEqual({
      primaryLabel: '待确认',
      primaryState: 'waiting_ceo',
      showUnlinkedInquiryTag: false
    })

    const followup = makeGroup({
      linkedTasks: [{ taskId: 't1', title: '文案', status: 'failed', assignee: 'A' }],
      followupState: 'needs_followup',
      hasUnlinkedInquiry: false
    })
    expect(resolveDelegationGroupBadges(followup)).toEqual({
      primaryLabel: '待跟进',
      primaryState: 'needs_followup',
      showUnlinkedInquiryTag: false
    })
  })

  it('后续交付义务 satisfied 或无 followupState 且全部任务 done 时才显示「已完成」', () => {
    const done = makeGroup({
      linkedTasks: [{ taskId: 't1', title: '文案', status: 'done', assignee: 'A' }],
      followupState: 'satisfied',
      progressionLabel: '已回复 → 正式任务已交付',
      hasUnlinkedInquiry: false
    })
    expect(resolveDelegationGroupBadges(done)).toEqual({
      primaryLabel: '已完成',
      primaryState: 'satisfied',
      showUnlinkedInquiryTag: false
    })

    const legacyTodo = makeGroup({
      linkedTasks: [{ taskId: 't1', title: '文案', status: 'todo', assignee: 'A' }],
      followupState: null,
      hasUnlinkedInquiry: false
    })
    expect(resolveDelegationGroupBadges(legacyTodo)).toEqual({
      primaryLabel: '进行中',
      primaryState: 'in_progress',
      showUnlinkedInquiryTag: false
    })

    const legacyDone = makeGroup({
      linkedTasks: [{ taskId: 't1', title: '文案', status: 'done', assignee: 'A' }],
      followupState: null,
      hasUnlinkedInquiry: false
    })
    expect(resolveDelegationGroupBadges(legacyDone)).toEqual({
      primaryLabel: '已完成',
      primaryState: 'satisfied',
      showUnlinkedInquiryTag: false
    })
  })
})
