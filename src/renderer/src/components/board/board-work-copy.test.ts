import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Task } from '@shared/contracts'
import type { TaskBoardSummaryView } from '@shared/d5d-board-contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { BoardCard } from './BoardCard'
import { PortfolioTaskCard } from './GlobalPortfolioBoard'
import {
  boardTaskStatusText,
  boardWorkCountText,
  boardWorkReasonDetailText,
  boardWorkReasonText
} from './board-work-copy'

const initialBoardReadFailed = useAdeStore.getState().boardReadFailed

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    projectId: 'project-1',
    accountTrackId: null,
    skuId: null,
    benchmarkId: null,
    parentTaskId: null,
    sprintId: null,
    addedInSprint: false,
    taskType: 'general',
    title: '集成任务',
    deliverable: '',
    description: '',
    assignee: 'Codex',
    priority: 'P1',
    blockedReason: null,
    acceptanceCriteria: [],
    reviewFeedback: null,
    publishCopy: null,
    targetArtifactId: null,
    reviewTarget: null,
    agentRole: 'coordinator',
    skills: [],
    execution: null,
    executionContractError: null,
    status: 'todo',
    stepCursor: null,
    estimatedCostUsd: 0,
    actualCostUsd: 0,
    actualCostRecorded: true,
    retryCount: 0,
    outputSummary: null,
    errorMessage: null,
    isDemo: false,
    startedAt: null,
    completedAt: null,
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    ...overrides
  }
}

function summary(overrides: Partial<TaskBoardSummaryView> = {}): TaskBoardSummaryView {
  return {
    taskId: 'task-1',
    projectId: 'project-1',
    status: 'todo',
    ready: true,
    dependency: { satisfied: 2, total: 3, upstreams: [] },
    inputPorts: [],
    quality: null,
    primaryReason: { kind: 'ready', label: '可推进', detail: '不应显示' },
    discussionCount: 0,
    handoffAvailable: false,
    briefCount: 0,
    hasOpenIssues: false,
    checkedAt: '2026-12-22T00:00:00.000Z',
    ...overrides
  }
}

function renderCard(view: 'project' | 'portfolio', workSummary: TaskBoardSummaryView, stageNote: string): string {
  const props = {
    task: task(),
    accountName: null,
    skuCode: null,
    stageNote,
    attention: false,
    collaboration: null,
    workSummary
  }
  return renderToStaticMarkup(view === 'project'
    ? createElement(BoardCard, props)
    : createElement(PortfolioTaskCard, {
        ...props,
        projectName: '项目一',
        onOpenTask: vi.fn()
      }))
}

afterEach(() => {
  useAdeStore.setState({ boardReadFailed: initialBoardReadFailed })
})

describe('D5-D 卡片原因与计数', () => {
  it.each(['todo', 'done', 'cancelled'] as const)('%s 的 ready 原因不显示', (status) => {
    const view = summary({
      status,
      ready: status === 'todo',
      primaryReason: { kind: 'ready', label: status === 'todo' ? '可推进' : '已结束', detail: '误导详情' }
    })
    expect(boardWorkReasonText(view)).toBeNull()
  })

  it.each(['project', 'portfolio'] as const)('%s 卡片保留原阶段说明，但不重复关键原因', (view) => {
    const readyHtml = renderCard(view, summary(), '已接受指派，尚未启动')
    expect(readyHtml).toContain('已接受指派，尚未启动')
    expect(readyHtml).not.toContain('可推进')
    expect(readyHtml).not.toContain('不应显示')

    const waitingHtml = renderCard(view, summary({
      ready: false,
      primaryReason: {
        kind: 'waiting_upstream',
        label: '等待上游签收 2/3',
        detail: '等待上游任务验收：「上游 C」（当前状态：review）'
      },
      discussionCount: 3,
      handoffAvailable: true
    }), '等待上游签收 2/3；重复阶段说明')
    expect(waitingHtml).toContain('等待上游签收 2/3')
    expect(waitingHtml).toContain('讨论 3 · 交接 1')
    expect(waitingHtml).not.toContain('重复阶段说明')
    expect(waitingHtml).not.toContain('当前状态：review')
  })

  it('计数行只保留讨论与交接，不混入依赖、输入和检查状态', () => {
    const view = summary({
      inputPorts: [{
        port: 'script',
        upstreamTaskId: 'upstream-1',
        upstreamTitle: '上游',
        outputKey: 'delivery',
        planned: null,
        actual: null,
        current: null,
        state: 'waiting',
        reason: null
      }],
      quality: { requiredTotal: 2, requiredPassed: 1, checks: [], blockers: [] },
      discussionCount: 4,
      handoffAvailable: true
    })
    expect(boardWorkCountText(view)).toBe('讨论 4 · 交接 1')
  })
})

describe('D5-D 工作上下文状态文案', () => {
  it('统一上下游状态标签，并翻译详情与悬停理由中的当前状态', () => {
    expect(boardTaskStatusText('review')).toBe('待验收')
    expect(boardTaskStatusText('needs_you')).toBe('进行中 · 等待人工')
    expect(boardTaskStatusText(null)).toBe('不存在')
    expect(boardWorkReasonDetailText('等待上游任务验收：「上游 C」（当前状态：review）'))
      .toBe('等待上游任务验收：「上游 C」（当前状态：待验收）')
    expect(boardWorkReasonDetailText('等待上游「上游 C」签收（当前 needs_you）'))
      .toBe('等待上游「上游 C」签收（当前 进行中 · 等待人工）')
    expect(boardWorkReasonDetailText('标题中的 review 保持原样'))
      .toBe('标题中的 review 保持原样')
  })
})
