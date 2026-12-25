import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotMessage, PlanPreview, Project } from '@shared/contracts'
import type { ChatMessage } from '@shared/chat/contracts'
import type { QueuedInputItem } from '@shared/chat/input-queue'
import type { TeamMemberView } from '@shared/team-contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useTeamStore } from '@renderer/store/useTeamStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import {
  ProjectTeamChatPanel,
  openTeamTaskOnBoard,
  projectChatMentionCandidates,
  summarizeQueuedInputText
} from './ProjectTeamChatPanel'
import { PRIVATE_COMPOSER_HINT } from '@renderer/store/useTeamStore'
import { ProjectBoardView } from './ProjectBoardView'
import { Transcript } from '../chat/Transcript'
import { filterProjectGroupMessages } from '@shared/chat/group-filter'
import { MessageRow } from '../chat/MessageRow'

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

function chatMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'chat-1',
    projectId: 'p1',
    conversationId: 'group:p1',
    seq: 1,
    orderKey: '2026-12-22T00:00:00.000Z|seq:000000000001',
    revision: 1,
    author: { kind: 'manager', memberId: 'm-mgr', displayName: '经营管家', canInspectProfile: true },
    createdAt: '2026-12-22T00:00:00.000Z',
    replyToId: null,
    quotedRef: null,
    mentionIds: [],
    taskId: null,
    runId: null,
    blocks: [{ kind: 'text', text: '群里的普通发言', format: 'markdown' }],
    source: { kind: 'team_message', id: 'tm-1' },
    ...overrides
  }
}

describe('ProjectTeamChatPanel 统一聊天骨架与共享组件', () => {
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
    Object.assign(useTeamStore.getInitialState(), {
      projectId: null,
      members: [],
      messages: [],
      botMessagesById: {},
      draft: '',
      sending: false,
      selectedMentionIds: [],
      requestReply: false,
      replyToId: null,
      taskId: null,
      audience: 'team',
      audienceFloor: 'team',
      lastReceipt: null,
      lastSentTaskId: null,
      queuedInputs: { items: [], lastDispatchError: null },
      queueError: null
    })
    useUiShellStore.getState().resetForTests()
    Object.assign(useAdeStore.getInitialState(), adeSeed)
    useAdeStore.setState(adeSeed)
    vi.stubGlobal('window', {
      ade: {
        coordinator: { previewState: vi.fn(async () => null) },
        conversation: { read: vi.fn(async () => ({ items: [], linkedBotMessages: {}, linkedHandoffs: {}, hasMore: false })) },
        team: {
          members: vi.fn(async () => []),
          list: vi.fn(async () => ({ items: [], hasMore: false })),
          changes: vi.fn(async () => []),
          listQueuedInputs: vi.fn(async () => ({ items: [], lastDispatchError: null })),
          cancelQueuedInput: vi.fn(async () => true)
        },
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

  it('计划块从 linkedBotMessages 复用 PlanMessageCard，外层不再套通用群卡片或重复身份头', () => {
    const botMsg = planBotMessage()
    const msg = chatMessage({
      id: 'tm-plan',
      source: { kind: 'team_message', id: 'tm-plan' },
      blocks: [{ kind: 'plan', sourceMessageId: botMsg.id }]
    })
    const html = renderToStaticMarkup(
      createElement(MessageRow, {
        message: msg,
        linkedBotMessages: { [botMsg.id]: botMsg }
      })
    )
    expect(html).toContain('id="plan-card-tok-team-1"')
    expect(html).toContain('执行计划')
    expect(html).toContain('制定本季度跨境电商扩张计划')
    expect(html).not.toContain('data-testid="message-author-row"')
    expect(html).not.toContain('rounded-xl border px-3.5 py-2.5')
  })

  it('缺少关联原卡时降级为不可操作的紧凑状态行', () => {
    const msg = chatMessage({
      blocks: [{ kind: 'approval', sourceMessageId: 'missing-bot' }]
    })
    const html = renderToStaticMarkup(createElement(MessageRow, { message: msg }))
    expect(html).toContain('审批卡片原记录不存在或当前不可见')
    expect(html).not.toContain('data-testid="bot-card-actions"')
  })

  it('Transcript 统一渲染用户气泡、普通正文与系统状态行，用户气泡全列表唯一实现', () => {
    const items: ChatMessage[] = [
      chatMessage({
        id: 'u1-msg',
        author: { kind: 'user', memberId: 'u1', displayName: '林老板', canInspectProfile: false },
        blocks: [{ kind: 'text', text: '用户发言', format: 'plain' }]
      }),
      chatMessage({
        id: 'a1-msg',
        author: { kind: 'agent', memberId: 'a1', displayName: '投放阿杰', canInspectProfile: true },
        blocks: [{ kind: 'text', text: '今日消耗已复盘', format: 'markdown' }]
      }),
      chatMessage({
        id: 's1-msg',
        author: { kind: 'system', displayName: '系统' },
        blocks: [{ kind: 'status', text: '系统状态已更新' }]
      })
    ]
    const html = renderToStaticMarkup(
      createElement(Transcript, { projectId: 'p1', messages: items })
    )
    expect(html).toContain('林老板')
    expect(html).toContain('用户')
    expect(html).toContain('投放阿杰')
    expect(html).toContain('今日消耗已复盘')
    expect(html).toContain('系统状态已更新')
    expect(html.split('bg-user-bubble').length - 1).toBe(1)
  })

  it('群 transcript 首条为 team_welcome 时“全部”筛选渲染欢迎而非“还没有群消息”空态', () => {
    const welcome = chatMessage({
      id: 'twelcome_p1',
      seq: 0,
      orderKey: '2026-12-22T00:00:00.000Z|seq:000000000000|twelcome_p1',
      author: { kind: 'manager', memberId: 'm-mgr', displayName: '经营管家', canInspectProfile: true },
      blocks: [{ kind: 'status', text: '欢迎来到「北美饰品项目」项目工作群。在这里直接告诉我目标、预算或范围。' }]
    })
    const visible = filterProjectGroupMessages([welcome], 'all')
    expect(visible).toHaveLength(1)
    const html = renderToStaticMarkup(
      createElement(Transcript, {
        projectId: 'p1',
        messages: visible,
        emptyState: createElement('p', null, '还没有群消息。可直接在下方输入目标或问题，默认发给管家。')
      })
    )
    expect(html).toContain('欢迎来到「北美饰品项目」')
    expect(html).not.toContain('还没有群消息')

    const emptyHtml = renderToStaticMarkup(
      createElement(Transcript, {
        projectId: 'p1',
        messages: [],
        emptyState: createElement('p', null, '还没有群消息')
      })
    )
    expect(emptyHtml).toContain('还没有群消息')
  })

  it('回复原文不可见时不输出原文 ID 或标题，也不把普通回复误标为通知；引用预览条已整体移除', () => {
    const row = chatMessage({
      id: 'tm-reply',
      replyToId: 'secret-parent-id-999',
      blocks: [{ kind: 'text', text: '回复内容本身', format: 'markdown' }]
    })
    const html = renderToStaticMarkup(createElement(MessageRow, { message: row }))
    // 引用预览条已整体移除：既不输出「回复 xxx」标签，也不输出兜底文案
    expect(html).not.toContain('原文不在当前可见范围')
    expect(html).not.toContain('回复 用户')
    expect(html).not.toContain('reply-preview-')
    expect(html).not.toContain('reply-unavailable')
    expect(html).not.toContain('secret-parent-id-999')
    expect(html).not.toContain('>通知<')
    expect(html).toContain('回复内容本身')
  })

  it('control 与 private 消息带文字标记，排队状态显示在消息旁', () => {
    const items: ChatMessage[] = [
      chatMessage({ id: 'tm-control', blocks: [{ kind: 'text', text: '待审批卡片说明', format: 'plain' }] }),
      chatMessage({ id: 'tm-private', blocks: [{ kind: 'text', text: '仅自己可见的提问', format: 'plain' }] })
    ]
    const html = renderToStaticMarkup(
      createElement(Transcript, {
        projectId: 'p1',
        messages: items,
        messageMetaById: {
          'tm-control': { audienceLabel: '管理可见', queueLabel: '已排队' },
          'tm-private': { audienceLabel: '私密 · 仅你与管家可见' }
        }
      })
    )
    expect(html).toContain('管理可见')
    expect(html).toContain('私密 · 仅你与管家可见')
    expect(html).toContain('已排队')
    expect(html).toContain('data-testid="message-audience-tm-control"')
    expect(html).toContain('data-testid="message-queue-tm-control"')
  })

  it('群消息支持转到私聊操作与任务定位入口', () => {
    const row = chatMessage({ taskId: 'task-9' })
    const html = renderToStaticMarkup(
      createElement(MessageRow, {
        message: row,
        onDiscussInDirect: () => undefined,
        onOpenTask: () => undefined,
        onReply: () => undefined
      })
    )
    expect(html).toContain('打开跟进继续讨论')
    expect(html).toContain('定位任务')
    expect(html).toContain('回复')
  })

  it('默认展示待配置 Runtime 提示与顶部入口，唯一聊天 textarea 在共享 Composer 内', () => {
    const teamSeed = {
      projectId: 'p1',
      initialized: true,
      loading: false,
      members: [member(), member({ id: 'm-mgr', kind: 'manager', displayName: '项目管家' })]
    }
    Object.assign(useTeamStore.getInitialState(), teamSeed)
    useTeamStore.setState(teamSeed)
    const html = renderToStaticMarkup(createElement(ProjectTeamChatPanel, { projectId: 'p1' }))
    expect(html).toContain('北美饰品项目')
    expect(html).toContain('工作群')
    expect(html).not.toContain('team-runs-entry')
    expect(html).not.toContain('team-board-entry')
    expect(html).not.toContain('team-legacy-chat-entry')
    expect(html).not.toContain('默认收件人：')
    expect(html).toContain('team-message-filters')
    expect(html).toContain('讨论')
    expect(html).toContain('正式卡片')
    expect(html).toContain('任务动态')
    expect(html).toContain('team-runtime-unconfigured')
    expect(html).toContain('Manager 还不能回复')
    expect(html).toContain('team-composer-extras')
    expect(html).not.toContain('team-default-target')
    expect(html).not.toContain('team-mention-trigger')
    expect(html).not.toContain('发给：')
    expect(html).not.toContain('data-testid="team-audience-label"')
    expect(html).not.toContain('data-testid="team-audience-control"')
    expect(html).not.toContain('团队可见')
    // 审查修正：项目聊天恢复管家引擎切换（此前被 agentSwitcher:null 压掉）
    expect(html).toContain('data-testid="team-manager-engine-switcher"')
    expect(html).toContain('管家引擎')
    // 审查修正：关联任务统一经 @ 选择器，独立「+ 关联任务」入口移除
    expect(html).not.toContain('+ 关联任务')
    expect(html).not.toContain('team-task-picker-open')
    expect(html).toContain('发给项目管家…')
    expect(html).toContain('项目管家')
    expect(html).not.toContain('data-testid="team-manager-config"')
    expect(html).not.toContain('待配置')
    expect(html).toContain('data-testid="team-more-menu"')
    expect(html).toContain('aria-label="更多"')
    expect(html.split('<textarea').length - 1).toBe(1)
    expect(html).not.toContain('bg-user-bubble')
    expect(html).not.toContain('project-board-tab-board')
  })

  it('支持返回看板并定位同 taskId，同时保留旧看板/管家对话深链接', () => {
    openTeamTaskOnBoard('task-77')
    expect(useUiShellStore.getState().mainView).toBe('project-board')
    expect(useUiShellStore.getState().projectBoardTab).toBe('board')
    expect(useAdeStore.getState().selectedTaskId).toBe('task-77')

    useUiShellStore.getState().openProjectBoard('okr')
    expect(useUiShellStore.getState().projectBoardTab).toBe('okr')
    useUiShellStore.getState().setMainView('chat')
    expect(useUiShellStore.getState().mainView).toBe('project-team')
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
    expect(html).toContain('已保存到关联任务讨论区')
    expect(html).not.toContain('已保存到群消息，目标成员均已回复')
  })

  it('成员已完成回复后不再显示过时的排队静态回执', () => {
    const teamSeed = {
      projectId: 'p1',
      initialized: true,
      loading: false,
      members: [member()],
      lastReceipt: {
        messageId: 'tm-done',
        seq: 13,
        status: 'queued' as const,
        deliveryIds: [],
        memberReceipts: [{
          memberId: 'm-agent-1',
          kind: 'agent' as const,
          displayName: '研究员小李',
          route: 'team_delivery' as const,
          status: 'completed' as const,
          deliveryId: 'del-1',
          reasonCode: null,
          reason: null,
          replyMessageId: 'tmsg-2'
        }]
      },
      lastSentTaskId: null
    }
    Object.assign(useTeamStore.getInitialState(), teamSeed)
    useTeamStore.setState(teamSeed)
    const html = renderToStaticMarkup(createElement(ProjectTeamChatPanel, { projectId: 'p1' }))
    expect(html).not.toContain('已保存到群消息，目标成员均已回复')
    expect(html).not.toContain('已排队等待宿主处理')
  })

  it('受众为私密（宿主/楼层设定）时展示私密说明，且 @ 候选含管家与成员、不含用户', () => {
    const manager = member({ id: 'm-mgr', kind: 'manager', displayName: '项目管家' })
    const agent = member({ id: 'm-agent-1', kind: 'agent', displayName: '研究员小李', role: '调研' })
    const user = member()
    expect(projectChatMentionCandidates([user, manager, agent]).map((item) => item.id)).toEqual(['m-mgr', 'm-agent-1'])
    const teamSeed = {
      projectId: 'p1',
      initialized: true,
      loading: false,
      members: [user, manager, agent],
      audience: 'private' as const,
      audienceFloor: 'team' as const
    }
    Object.assign(useTeamStore.getInitialState(), teamSeed)
    useTeamStore.setState(teamSeed)
    const html = renderToStaticMarkup(createElement(ProjectTeamChatPanel, { projectId: 'p1' }))
    expect(html).toContain(PRIVATE_COMPOSER_HINT)
    expect(html).toContain('data-testid="team-private-hint"')
    // 审查修正：受众手动切换已移除（主Agent+subAgent 下成员不读聊天），提示仍随私密状态出现；
    // 管家引擎切换在输入舱常驻
    expect(html).not.toContain('data-testid="team-audience-control"')
    expect(html).not.toContain('team-audience-team')
    expect(html).toContain('data-testid="team-manager-engine-switcher"')
    expect(html).not.toContain('data-testid="quote-target-m-mgr"')
  })

  it('回复仅 Manager 可见消息时锁定输入框受众', () => {
    const privateMsg = {
      id: 'msg-private',
      projectId: 'p1',
      seq: 2,
      authorMemberId: 'm-user',
      authorKind: 'user' as const,
      authorName: '我',
      originSurface: 'project' as const,
      sourceKind: 'message',
      sourceId: null,
      revision: 1,
      mode: 'discuss' as const,
      visibility: 'restricted' as const,
      audience: 'private' as const,
      body: '私下问预算',
      replyToId: null,
      mentionIds: [],
      taskId: null,
      runId: null,
      artifactRefs: [],
      publishedToProjectAt: null,
      createdAt: '2026-12-22T00:00:00.000Z'
    }
    const teamSeed = {
      projectId: 'p1',
      initialized: true,
      loading: false,
      members: [member()],
      messages: [privateMsg],
      audience: 'private' as const,
      audienceFloor: 'private' as const,
      replyToId: 'msg-private'
    }
    Object.assign(useTeamStore.getInitialState(), teamSeed)
    useTeamStore.setState(teamSeed)
    const html = renderToStaticMarkup(createElement(ProjectTeamChatPanel, { projectId: 'p1' }))
    expect(html).toContain('data-testid="team-audience-lock"')
    expect(html).toContain('输入框已锁定为私密 · 仅你与管家可见')
    expect(html).toContain('私密 · 仅你与管家可见')
  })

  it('在输入框上方渲染排队列表：显示条数、位置、原话摘要与取消按钮，且不写进消息流', () => {
    const queuedItems: QueuedInputItem[] = [
      { queueItemId: 'qin-1', position: 1, text: '先复盘昨天的投放数据', clientRequestId: null, queuedAt: 1 },
      { queueItemId: 'qin-2', position: 2, text: '再补一版素材脚本\n带分镜说明', clientRequestId: null, queuedAt: 2 }
    ]
    const teamSeed = {
      projectId: 'p1',
      initialized: true,
      loading: false,
      members: [member()],
      queuedInputs: { items: queuedItems, lastDispatchError: null }
    }
    Object.assign(useTeamStore.getInitialState(), teamSeed)
    useTeamStore.setState(teamSeed)
    const html = renderToStaticMarkup(createElement(ProjectTeamChatPanel, { projectId: 'p1' }))
    expect(html).toContain('data-testid="team-queued-inputs"')
    expect(html).toContain('已排队 2 条')
    expect(html).toContain('>1.<')
    expect(html).toContain('>2.<')
    expect(html).toContain('先复盘昨天的投放数据')
    expect(html).toContain('再补一版素材脚本 带分镜说明')
    expect(html).toContain('data-testid="team-queued-input-cancel-qin-1"')
    expect(html).toContain('data-testid="team-queued-input-cancel-qin-2"')
    expect(html).toContain('aria-label="取消排队消息 1"')
    expect(html).toContain('取消')
    expect(html).not.toContain('bg-user-bubble')
  })

  it('排队派发失败与取消失败给出可读提示', () => {
    const teamSeed = {
      projectId: 'p1',
      initialized: true,
      loading: false,
      members: [member()],
      queuedInputs: {
        items: [],
        lastDispatchError: { queueItemId: 'qin-9', message: '管家派发失败：运行时不可用', at: 1 }
      },
      queueError: '取消失败：宿主不可用'
    }
    Object.assign(useTeamStore.getInitialState(), teamSeed)
    useTeamStore.setState(teamSeed)
    const html = renderToStaticMarkup(createElement(ProjectTeamChatPanel, { projectId: 'p1' }))
    expect(html).toContain('data-testid="team-queued-input-dispatch-error"')
    expect(html).toContain('管家派发失败：运行时不可用')
    expect(html).toContain('data-testid="team-queued-input-action-error"')
    expect(html).toContain('取消失败：宿主不可用')
    expect(html).not.toContain('team-queued-inputs-title')
  })

  it('有在途发送时输入框仍可发送（交给宿主排队），不进入禁用态', () => {
    const teamSeed = {
      projectId: 'p1',
      initialized: true,
      loading: false,
      members: [member()],
      draft: '在途补充说明',
      sending: true
    }
    Object.assign(useTeamStore.getInitialState(), teamSeed)
    useTeamStore.setState(teamSeed)
    const html = renderToStaticMarkup(createElement(ProjectTeamChatPanel, { projectId: 'p1' }))
    const sendTagStart = html.indexOf('data-testid="team-send-button"')
    expect(sendTagStart).toBeGreaterThan(-1)
    const sendOpenTag = html.slice(sendTagStart, html.indexOf('>', sendTagStart))
    expect(sendOpenTag).not.toContain('disabled=""')
    expect(sendOpenTag).toContain('disabled:cursor-not-allowed')
    expect(html).toContain('发送（将排队等待当前回合结束）')
  })

  it('既有 stored 回执路径不回归，且不渲染排队列表', () => {
    const teamSeed = {
      projectId: 'p1',
      initialized: true,
      loading: false,
      members: [member()],
      lastReceipt: {
        messageId: 'tm-task-only',
        seq: 12,
        status: 'stored' as const,
        displaySurface: 'task' as const,
        deliveryIds: []
      },
      lastSentTaskId: 'task-9'
    }
    Object.assign(useTeamStore.getInitialState(), teamSeed)
    useTeamStore.setState(teamSeed)
    const html = renderToStaticMarkup(createElement(ProjectTeamChatPanel, { projectId: 'p1' }))
    expect(html).toContain('data-testid="team-receipt"')
    expect(html).toContain('已保存到关联任务讨论区')
    expect(html).not.toContain('data-testid="team-queued-inputs"')
  })

  it('排队原话摘要折叠空白并截断过长文本', () => {
    expect(summarizeQueuedInputText('  先查\n投放   数据  ')).toBe('先查 投放 数据')
    expect(summarizeQueuedInputText('一二三四五六', 4)).toBe('一二三四…')
    expect(summarizeQueuedInputText('   ')).toBe('（空消息）')
  })
})
