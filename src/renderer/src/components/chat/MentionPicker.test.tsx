/**
 * 审查修正：关联任务统一经 @ 选择器（独立「+ 关联任务」入口已移除）。
 * MentionPicker 在成员候选之外渲染任务候选；选中即回调（面板据此设置任务上下文）。
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { TeamMemberView } from '@shared/team-contracts'
import { MentionPicker, type MentionTaskCandidate } from './MentionPicker'

function member(id: string, displayName: string): TeamMemberView {
  return {
    id,
    projectId: 'p1',
    displayName,
    kind: 'agent',
    role: '调研',
    runtimeBindingRef: null,
    status: 'active',
    createdAt: '2026-12-25T00:00:00.000Z'
  }
}

const tasks: MentionTaskCandidate[] = [
  { id: 'task-1', title: 'YT Shorts 养号短片' },
  { id: 'task-2', title: 'TOY-SQ-001 快复刻' }
]

describe('MentionPicker 任务候选（审查修正）', () => {
  it('渲染「关联任务」分组与任务选项，成员在前', () => {
    const html = renderToStaticMarkup(
      createElement(MentionPicker, {
        candidates: [member('m1', '项目管家')],
        query: '',
        selectedIds: [],
        onPick: () => undefined,
        taskCandidates: tasks,
        activeTaskId: null,
        onPickTask: () => undefined
      })
    )
    expect(html).toContain('关联任务')
    expect(html).toContain('data-testid="team-mention-option-m1"')
    expect(html).toContain('data-testid="team-mention-option-task-task-1"')
    expect(html).toContain('data-testid="team-mention-option-task-task-2"')
    expect(html).toContain('YT Shorts 养号短片')
    expect(html).not.toContain('不关联任务')
  })

  it('query 同时过滤成员与任务标题', () => {
    const html = renderToStaticMarkup(
      createElement(MentionPicker, {
        candidates: [member('m1', '项目管家')],
        query: 'TOY',
        selectedIds: [],
        onPick: () => undefined,
        taskCandidates: tasks,
        activeTaskId: null,
        onPickTask: () => undefined
      })
    )
    expect(html).not.toContain('data-testid="team-mention-option-m1"')
    expect(html).toContain('data-testid="team-mention-option-task-task-2"')
    expect(html).not.toContain('data-testid="team-mention-option-task-task-1"')
  })

  it('已关联任务时出现「不关联任务」清空项，当前任务呈选中态', () => {
    const html = renderToStaticMarkup(
      createElement(MentionPicker, {
        candidates: [member('m1', '项目管家')],
        query: '',
        selectedIds: [],
        onPick: () => undefined,
        taskCandidates: tasks,
        activeTaskId: 'task-1',
        onPickTask: () => undefined
      })
    )
    expect(html).toContain('data-testid="team-mention-option-task-none"')
    expect(html).toContain('不关联任务')
    const selected = html.match(/data-testid="team-mention-option-task-task-1"[^>]*aria-selected="(true|false)"/)
    expect(selected?.[1]).toBe('true')
  })

  it('未传 onPickTask 时不渲染任务分组（向后兼容）', () => {
    const html = renderToStaticMarkup(
      createElement(MentionPicker, {
        candidates: [member('m1', '项目管家')],
        query: '',
        selectedIds: [],
        onPick: () => undefined
      })
    )
    expect(html).not.toContain('关联任务')
    expect(html).toContain('data-testid="team-mention-option-m1"')
  })
})
