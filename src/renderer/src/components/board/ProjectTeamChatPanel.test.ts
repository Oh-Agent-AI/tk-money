import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotMessage, PlanPreview, Project } from '@shared/contracts'
import type { TeamMemberView, TeamMessageView } from '@shared/team-contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useTeamStore } from '@renderer/store/useTeamStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import {
  ProjectTeamChatPanel,
  TeamMessageRow,
  openTeamTaskOnBoard
} from './ProjectTeamChatPanel'
import { ProjectBoardView } from './ProjectBoardView'

function member(overrides: Partial<TeamMemberView> = {}): TeamMemberView {
  return {
    id: 'm-user',
    projectId: 'p1',
    kind: 'user',
    displayName: '我',
    role: 'CEO',
    runtimeBindingRef: null,
    status: 'active',
    createdAt: '2026-12-22T00:00:00.000Z',
    ...overrides
  }
}

function teamMessage(overrides: Partial<TeamMessageView> = {}): TeamMessageView {
  return {
    id: 'tm-1',
    projectId: 'p1',
    seq: 1,
    authorMemberId: 'm-user',
    authorKind: 'user',
    authorName: '我',
    originSurface: 'project',
    sourceKind: 'message',
    sourceId: null,
    revision: 1,
    mode: 'discuss',
    visibility: 'project',
    body: '群里的普通发言',
    replyToId: null,
    mentionIds: [],
    taskId: null,
    runId: null,
    artifactRefs: [],
    publishedToProjectAt: '2026-12-22T00:00:00.000Z',
    createdAt: '2026-12-22T00:00:00.000Z',
    ...overrides
  }
}

function planBotMessage(): BotMessage {
  const plan: PlanPreview = {
    previewToken: 'tok-team-1',
    projectId: 'p1',
    prompt: '制定本季度跨境电商扩张计划',
    scope: {},
    summary: '先上架 3 个核心 SKU 并测试素材',
    totalEstimatedCostUsd: 12.5,
    accountStageSnapshot: {},
    warnings: [],
    createdAt: '2026-12-22T00:00:00.000Z',
    okrDraft: null,
    items: [
      {
        key: 'k1',
        title: '首批素材制作',
        deliverable: '3 条短视频',
        description: '按选定方向制作素材',
        taskType: 'general',
        agentRole: 'creative',
        accountTrackId: null,
        accountName: null,
        accountStage: null,
        skuId: null,
        skuCode: null,
        skills: [],
        estimatedCostUsd: 12.5,
        requiresHumanConfirm: false,
        humanConfirmNote: null,
        dependsOnKey: null,
        executorSupported: true
      }
    ]
  }
  return {
    id: 'bot-msg-1',
    projectId: 'p1',
    role: 'bot',
    kind: 'plan',
    text: '我给出一份计划草案',
    plan,
    preFlight: [],
    actions: [{ id: 'act-confirm', type: 'confirm_plan', label: '确认并开始执行', style: 'primary' } as never],
    taskId: null,
    runId: null,
    createdAt: '2026-12-22T00:00:00.000Z',
    actedAt: null,
    retrospectiveId: null,
    generatedBy: 'Codex'
  }
}

describe('ProjectTeamChatPanel 界面与计划卡', () => {
  beforeEach(() => {
    const adeSeed = {
      selectedProjectId: 'p1',
      selectedTaskId: null,
      projects: [
        {
          id: 'p1',
          name: '北美饰品项目',
          budgetDailyUsd: 80,
          budgetMonthlyUsd: 2000,
          productionBudgetConfirmed: true
        } as Project
      ],
      runtimeBindings: [],
      tasks: [],
      taskRunsByTaskId: {}
    }
    useTeamStore.getState().reset()
    Object.assign(useTeamStore.getInitialState(), { projectId: null, members: [], messages: [], botMessagesById: {} })
    useUiShellStore.getState().resetForTests()
    Object.assign(useAdeStore.getInitialState(), adeSeed)
    useAdeStore.setState(adeSeed)
    vi.stubGlobal('window', {
      ade: {
        coordinator: { previewState: vi.fn(async () => null) },
        team: { members: vi.fn(async () => []), list: vi.fn(async () => ({ items: [], hasMore: false })), changes: vi.fn(async () => []) },
        bot: { listMessages: vi.fn(async () => []), status: vi.fn() }
      }
    })
  })

  afterEach(() => {
    useTeamStore.getState().reset()
    useUiShellStore.getState().resetForTests()
    useAdeStore.setState({ selectedProjectId: null, selectedTaskId: null, projects: [], runtimeBindings: [], tasks: [] })
    vi.unstubAllGlobals()
  })

  it('复用 PlanMessageCard 与原确认入口，管家投影即使被宿主标成 system 也署名管家', () => {
    const botMsg = planBotMessage()
    const projected = teamMessage({
      id: 'tm-plan',
      seq: 2,
      sourceKind: 'bot_message',
      sourceId: botMsg.id,
      authorKind: 'system',
      authorName: '系统',
      body: botMsg.text
    })
    const html = renderToStaticMarkup(
      createElement(TeamMessageRow, {
        message: projected,
        projectId: 'p1',
        members: [member(), member({ id: 'm-mgr', kind: 'manager', displayName: '经营管家' })],
        botName: '经营管家',
        botMessage: botMsg,
        tasks: [],
        acted: false,
        acting: false,
        pendingToken: null
      })
    )
    expect(html).toContain('id="plan-card-tok-team-1"')
    expect(html).toContain('执行计划')
    expect(html).toContain('制定本季度跨境电商扩张计划')
    expect(html).toContain('正在向宿主读取计划确认记录与预览状态')
    expect(html).toContain('经营管家')
    expect(html).not.toContain('>系统<')
  })

  it('TeamMessageView 自带 plan 投影时无需 BotMessage 缓存也能渲染 PlanMessageCard', () => {
    const botMsg = planBotMessage()
    const projected = teamMessage({
      id: 'tm-plan-inline',
      seq: 3,
      sourceKind: 'bot_message',
      sourceId: botMsg.id,
      botMessageId: botMsg.id,
      botKind: 'plan',
      plan: botMsg.plan,
      actions: botMsg.actions,
      authorKind: 'manager',
      body: botMsg.text
    })
    const html = renderToStaticMarkup(
      createElement(TeamMessageRow, {
        message: projected,
        projectId: 'p1',
        members: [member({ id: 'm-mgr', kind: 'manager', displayName: '经营管家' })],
        botName: '经营管家',
        tasks: [],
        acted: false,
        acting: false,
        pendingToken: null
      })
    )
    expect(html).toContain('id="plan-card-tok-team-1"')
    expect(html).toContain('team-plan-card-tm-plan-inline')
    expect(html).toContain('经营管家')
  })

  it('署名覆盖用户/成员/系统；受限与任务内消息直接不渲染正文', () => {
    const members = [
      member({ id: 'u1', kind: 'user', displayName: '林老板' }),
      member({ id: 'a1', kind: 'agent', displayName: '投放阿杰', role: '广告优化' })
    ]
    const userHtml = renderToStaticMarkup(
      createElement(TeamMessageRow, {
        message: teamMessage({ authorMemberId: 'u1', authorKind: 'user' }),
        projectId: 'p1',
        members,
        botName: '管家',
        tasks: [],
        acted: false,
        acting: false,
        pendingToken: null
      })
    )
    expect(userHtml).toContain('林老板')
    expect(userHtml).toContain('用户')

    const agentHtml = renderToStaticMarkup(
      createElement(TeamMessageRow, {
        message: teamMessage({ id: 'tm-agent', authorMemberId: 'a1', authorKind: 'agent', body: '今日消耗已复盘' }),
        projectId: 'p1',
        members,
        botName: '管家',
        tasks: [],
        acted: false,
        acting: false,
        pendingToken: null
      })
    )
    expect(agentHtml).toContain('投放阿杰')
    expect(agentHtml).toContain('广告优化')

    const restricted = teamMessage({
      id: 'tm-secret',
      visibility: 'restricted',
      publishedToProjectAt: null,
      body: '绝密工单报价原文'
    })
    expect(
      renderToStaticMarkup(
        createElement(TeamMessageRow, {
          message: restricted,
          projectId: 'p1',
          members,
          botName: '管家',
          tasks: [],
          acted: false,
          acting: false,
          pendingToken: null
        })
      )
    ).toBe('')

    const noCrossProject = teamMessage({ projectId: 'p-other', body: '其他项目内容' })
    expect(
      renderToStaticMarkup(
        createElement(TeamMessageRow, {
          message: noCrossProject,
          projectId: 'p1',
          members,
          botName: '管家',
          tasks: [],
          acted: false,
          acting: false,
          pendingToken: null
        })
      )
    ).toBe('')
  })

  it('回复原文不可见时不输出标题、正文片段或原文路径', () => {
    const row = teamMessage({
      id: 'tm-reply',
      replyToId: 'secret-parent-id-999',
      body: '回复内容本身'
    })
    const html = renderToStaticMarkup(
      createElement(TeamMessageRow, {
        message: row,
        projectId: 'p1',
        members: [member()],
        botName: '管家',
        replyParent: null,
        tasks: [],
        acted: false,
        acting: false,
        pendingToken: null,
        onJumpToMessage: () => undefined
      })
    )
    expect(html).toContain('原文不在当前可见范围')
    expect(html).not.toContain('secret-parent-id-999')
  })

  it('默认展示待配置 Runtime 提示与顶部入口，无假在线/已读状态，无 E4 请求回复按钮', () => {
    const teamSeed = {
      projectId: 'p1',
      initialized: true,
      loading: false,
      members: [member(), member({ id: 'm-mgr', kind: 'manager', displayName: '项目管家' })],
      messages: [
        teamMessage({ id: 'tm-visible', body: '公开群消息正文' }),
        teamMessage({
          id: 'tm-hidden',
          seq: 2,
          visibility: 'task',
          publishedToProjectAt: null,
          body: '任务内不应公开的正文'
        })
      ]
    }
    Object.assign(useTeamStore.getInitialState(), teamSeed)
    useTeamStore.setState(teamSeed)
    const html = renderToStaticMarkup(createElement(ProjectTeamChatPanel, { projectId: 'p1' }))
    expect(html).toContain('北美饰品项目')
    expect(html).toContain('工作群')
    expect(html).toContain('team-runs-entry')
    expect(html).toContain('team-budget-entry')
    expect(html).toContain('team-board-entry')
    expect(html).toContain('team-legacy-chat-entry')
    expect(html).toContain('team-runtime-unconfigured')
    expect(html).toContain('管家 Runtime 待配置')
    expect(html).toContain('公开群消息正文')
    expect(html).not.toContain('任务内不应公开的正文')
    expect(html).not.toContain('在线')
    expect(html).not.toContain('已读')
    expect(html).not.toContain('已处理')
    expect(html).not.toContain('请求 Agent 回复')
    expect(html).toContain('默认发给管家')
  })

  it('支持返回看板并定位同 taskId，同时保留旧看板/管家对话深链接', () => {
    openTeamTaskOnBoard('task-77')
    expect(useUiShellStore.getState().mainView).toBe('project-board')
    expect(useUiShellStore.getState().projectBoardTab).toBe('board')
    expect(useAdeStore.getState().selectedTaskId).toBe('task-77')

    useUiShellStore.getState().openProjectBoard('okr')
    expect(useUiShellStore.getState().projectBoardTab).toBe('okr')
    useUiShellStore.getState().setMainView('chat')
    expect(useUiShellStore.getState().mainView).toBe('chat')
  })

  it('项目看板保留任务页签，群聊单独渲染', () => {
    Object.assign(useUiShellStore.getInitialState(), {
      mainView: 'project-board',
      projectBoardTab: 'board'
    })
    useUiShellStore.setState({ mainView: 'project-board', projectBoardTab: 'board' })
    const html = renderToStaticMarkup(createElement(ProjectBoardView))
    expect(html).not.toContain('data-testid="project-board-tab-team"')
    expect(html).toContain('data-testid="project-board-tab-board"')
    expect(html).not.toContain('data-testid="project-team-chat"')
    const chat = renderToStaticMarkup(createElement(ProjectTeamChatPanel))
    expect(chat).toContain('data-testid="project-team-chat"')
    expect(chat).not.toContain('data-testid="project-board-tab-board"')
  })

  it('#2 / #9：选中 @成员后显示请求回复开关，仅任务内回执展示打开任务卡入口', () => {
    const agent = member({ id: 'm-agent-1', kind: 'agent', displayName: '研究员小李', role: '调研' })
    const teamSeed = {
      projectId: 'p1',
      initialized: true,
      loading: false,
      members: [member(), agent],
      selectedMentionIds: [agent.id],
      requestReply: true,
      lastReceipt: {
        messageId: 'tm-task-only',
        seq: 12,
        status: 'stored' as const,
        displaySurface: 'task' as const,
        deliveryIds: []
      },
      lastSentTaskId: 'task-secret-9'
    }
    Object.assign(useTeamStore.getInitialState(), teamSeed)
    useTeamStore.setState(teamSeed)
    const html = renderToStaticMarkup(createElement(ProjectTeamChatPanel, { projectId: 'p1' }))
    expect(html).toContain('data-testid="team-request-reply-toggle"')
    expect(html).toContain('请求回复')
    expect(html).toContain('data-testid="team-receipt-open-task"')
    expect(html).toContain('打开该任务卡')
    expect(html).toContain('关联任务讨论区')
  })
})
