import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { BotMessage } from '@shared/contracts'
import type { ChatBlock, MessageAuthor } from '@shared/chat/contracts'
import type { WorkBrief } from '@shared/work-brief'
import type { TaskHandoffRecordView } from '@shared/d5d-handoff-contracts'
import { blockMeta } from '@shared/chat/presentation'
import {
  ConversationComposer,
  resolveComposerEnterAction
} from './ConversationComposer'
import { ConversationSurface } from './ConversationSurface'
import { MentionPicker } from './MentionPicker'
import { RuntimePermissionCard } from './RuntimePermissionCard'
import { MessageBlockRenderer } from './MessageBlockRenderer'
import { SummaryDividerRow } from './SummaryDividerRow'
import { MessageAuthorRow } from './MessageAuthorRow'

vi.stubGlobal('window', {
  localStorage: { getItem: () => null, setItem: () => {} },
  ade: {
    coordinator: { previewState: async () => null },
    workOrders: {
      detail: async () => null,
      confirm: async () => null
    }
  }
})

function workBriefSample(): WorkBrief {
  return {
    schemaVersion: 1,
    turnId: 'mwt-1',
    taskId: 't1',
    projectId: 'p1',
    memberId: 'mem-1',
    outcome: 'succeeded',
    facts: {
      startedAt: '2026-12-23T08:00:00.000Z',
      finishedAt: '2026-12-23T08:05:00.000Z',
      durationMs: 300_000,
      runIds: ['run-1'],
      stopReason: null,
      artifacts: [{ artifactId: 'ast-1', versionNo: 1, sha256: 'sha' }],
      outputSummary: null,
      costUsd: null,
      modelCalls: null,
      toolActions: null,
      hostNote: null
    },
    selfReport: {
      done: '写完报告',
      remaining: null,
      issues: [],
      needsDecision: null,
      nextStep: null,
      outputs: [],
      truncated: false,
      outputsDropped: 0
    },
    selfReportStatus: 'provided',
    managerNote: null,
    createdAt: '2026-12-23T08:05:00.000Z'
  }
}

function bot(kind: BotMessage['kind'], overrides: Partial<BotMessage> = {}): BotMessage {
  return {
    id: `bot-${kind}`,
    projectId: 'p1',
    role: 'bot',
    kind,
    text: `正文-${kind}`,
    plan:
      kind === 'plan'
        ? {
            previewToken: 'tok-b4b',
            projectId: 'p1',
            prompt: '计划需求原文',
            scope: {},
            summary: '计划摘要',
            totalEstimatedCostUsd: 1,
            accountStageSnapshot: {},
            warnings: [],
            createdAt: '2026-12-23T00:00:00.000Z',
            okrDraft: null,
            items: []
          }
        : null,
    preFlight: [],
    actions: kind === 'needs_you' ? [{ id: 'a1', type: 'approve_publish', label: '批准', style: 'primary' }] as never : [],
    taskId: null,
    runId: null,
    createdAt: '2026-12-23T00:00:00.000Z',
    actedAt: null,
    retrospectiveId: null,
    generatedBy: 'Codex',
    ...overrides
  } as BotMessage
}

describe('ConversationComposer slots、键盘透传与字数提示', () => {
  it('渲染 context/toolbar/footer slots，超限显示计数与明确提示而非静默置灰', () => {
    const html = renderToStaticMarkup(
      createElement(ConversationComposer, {
        draft: '123456',
        onDraftChange: () => undefined,
        onSend: () => undefined,
        canSend: true,
        sending: false,
        isRunning: false,
        maxLength: 5,
        contextSlot: createElement('div', { 'data-testid': 'ctx' }, '引用预览'),
        toolbarSlot: createElement('div', { 'data-testid': 'tb' }, '工具栏'),
        footerSlot: createElement('div', { 'data-testid': 'ft' }, '底栏')
      })
    )
    expect(html).toContain('data-testid="ctx"')
    expect(html).toContain('data-testid="tb"')
    expect(html).toContain('data-testid="ft"')
    expect(html).toContain('data-testid="composer-char-count"')
    expect(html).toContain('6/5')
    expect(html).toContain('已超出字数上限')
    expect(html.split('<textarea').length - 1).toBe(1)
  })

  it('外部 onKeyDown 先消费 defaultPrevented 后不再发送；IME/Shift+Enter/在途均安全处理', () => {
    expect(resolveComposerEnterAction({ key: 'Enter', shiftKey: false, defaultPrevented: true }, true, false)).toEqual({
      preventDefault: false,
      send: false
    })
    expect(resolveComposerEnterAction({ key: 'Enter', shiftKey: false, isComposing: true }, true, false).send).toBe(false)
    expect(resolveComposerEnterAction({ key: 'Enter', shiftKey: true }, true, false).send).toBe(false)
    expect(resolveComposerEnterAction({ key: 'Enter', shiftKey: false }, true, true).send).toBe(false)
    expect(resolveComposerEnterAction({ key: 'Enter', shiftKey: false }, true, false)).toEqual({
      preventDefault: true,
      send: true
    })
  })
  it('allowSendWhileSending 时在途仍可发送；默认行为保持在途禁用不变', () => {
    expect(resolveComposerEnterAction({ key: 'Enter', shiftKey: false }, true, true, true)).toEqual({
      preventDefault: true,
      send: true
    })
    const props = {
      draft: '排队这条',
      onDraftChange: () => undefined,
      onSend: () => undefined,
      canSend: true,
      sending: true,
      isRunning: false,
      showAssetButton: false,
      sendTestId: 'queue-send'
    }
    const queueHtml = renderToStaticMarkup(
      createElement(ConversationComposer, { ...props, allowSendWhileSending: true })
    )
    const queueButton = queueHtml.match(/<button[^>]*data-testid="queue-send"[^>]*>/)?.[0] ?? ''
    expect(queueButton).not.toBe('')
    expect(queueButton).not.toMatch(/\sdisabled(?:=|\s|>)/)

    const legacyHtml = renderToStaticMarkup(createElement(ConversationComposer, props))
    const legacyButton = legacyHtml.match(/<button[^>]*data-testid="queue-send"[^>]*>/)?.[0] ?? ''
    expect(legacyButton).not.toBe('')
    expect(legacyButton).toMatch(/\sdisabled(?:=|\s|>)/)
  })
})

describe('RuntimePermissionCard 与卡片组件', () => {
  it('pending 渲染绑定 sessionId+requestId 的选项与拒绝按钮；answered/expired 不再可点击', () => {
    const base = {
      kind: 'runtime_permission' as const,
      sessionId: 'sess-42',
      requestId: 'req-42',
      title: '允许执行命令？',
      summary: null,
      options: [{ optionId: 'allow', name: '允许' }]
    }
    const pendingHtml = renderToStaticMarkup(
      createElement(RuntimePermissionCard, { block: { ...base, state: 'pending' }, onAnswer: async () => undefined })
    )
    expect(pendingHtml).toContain('data-session-id="sess-42"')
    expect(pendingHtml).toContain('data-state="pending"')
    expect(pendingHtml).toContain('允许')
    expect(pendingHtml).toContain('拒绝')

    for (const state of ['answered', 'expired', 'cancelled'] as const) {
      const html = renderToStaticMarkup(
        createElement(RuntimePermissionCard, { block: { ...base, state }, onAnswer: async () => undefined })
      )
      expect(html).not.toContain('<button')
    }
  })

  it('MessageBlockRenderer 对全部 ChatBlock 穷尽分发且不抛错', () => {
    const bots: Record<string, BotMessage> = {
      plan: bot('plan'),
      approval: bot('needs_you'),
      'bot-work-order': bot('work_order', {
        id: 'bot-work-order',
        actions: [
          {
            id: 'confirm-wo',
            type: 'confirm_work_order',
            label: '确认工单基线',
            recommended: true,
            taskId: null,
            approvalId: null,
            orderId: 'wo-1'
          }
        ]
      }),
      progress: bot('progress'),
      report: bot('report'),
      retrospective: bot('retro'),
      summary: bot('summary')
    }
    const handoff: TaskHandoffRecordView = {
      id: 'h1',
      eventId: 'ev1',
      taskId: 't1',
      projectId: 'p1',
      assignmentVersion: 1,
      planVersion: 1,
      previousAssignee: '旧成员',
      previousRunId: null,
      candidateArtifactId: null,
      candidateVersionNo: null,
      status: 'current',
      invalidReason: null,
      stopBlocked: false,
      generatedAt: '2026-12-23T00:00:00.000Z',
      dedupKey: 'k',
      completed: [],
      unknownInFlight: [],
      remaining: [],
      nextSteps: [],
      sourceRefs: [],
      zeroLlm: true,
      storedStatus: 'current',
      storedInvalidReason: null,
      createdAt: '2026-12-23T00:00:00.000Z'
    }
    const samples: Record<ChatBlock['kind'], ChatBlock> = {
      text: { kind: 'text', text: '文本正文', format: 'markdown' },
      thought: { kind: 'thought', text: '思考内容', collapsedByDefault: true },
      plan: { kind: 'plan', sourceMessageId: 'bot-plan' },
      approval: { kind: 'approval', sourceMessageId: 'bot-approval' },
      work_order: { kind: 'work_order', sourceMessageId: 'bot-work-order' },
      runtime_permission: {
        kind: 'runtime_permission',
        sessionId: 's1',
        requestId: 'r1',
        title: '权限',
        summary: null,
        state: 'pending'
      },
      progress: { kind: 'progress', sourceMessageId: 'bot-progress' },
      report: { kind: 'report', sourceMessageId: 'bot-report' },
      retrospective: { kind: 'retrospective', sourceMessageId: 'bot-retrospective' },
      summary: { kind: 'summary', sourceMessageId: 'bot-summary' },
      artifact_refs: {
        kind: 'artifact_refs',
        refs: [{ artifactId: 'art1', versionNo: 1, sha256: 'abc', shareId: null }]
      },
      handoff: { kind: 'handoff', handoffId: 'h1' },
      work_brief: { kind: 'work_brief', brief: workBriefSample() },
      tool_activity: {
        kind: 'tool_activity',
        sourceKind: 'agent_session',
        sourceId: 'e1',
        toolId: 'tc1',
        label: '读取文件',
        status: 'ok'
      },
      timeline_event: { kind: 'timeline_event', eventKind: 'change', sourceKey: 'k1', summary: '计划变更' },
      quoted_message: {
        kind: 'quoted_message',
        quote: { messageId: 'm1', authorized: true, authorLabel: '作者', excerpt: '摘要', taskId: null }
      },
      status: { kind: 'status', text: '普通状态' },
      activity_group: {
        kind: 'activity_group',
        title: { id: 'chat.activity.groupTitle' },
        items: [{
          key: 'a1',
          label: { id: 'chat.activity.memberInvite.label' },
          status: 'succeeded',
          summary: { id: 'chat.activity.memberInvite.applied' },
          detail: null,
          source: { kind: 'manager_action', id: 'act-1' }
        }],
        collapsedByDefault: true
      },
      failure_notice: {
        kind: 'failure_notice',
        failure: {
          failureKind: 'unknown',
          title: { id: 'chat.failure.unknown.title' },
          summary: { id: 'chat.failure.unknown.summary' },
          nextAction: { id: 'chat.failure.unknown.nextAction' },
          detail: null
        },
        diagnosticCollapsedByDefault: true
      }
    }
    expect(Object.keys(samples).sort()).toEqual(Object.keys(blockMeta).sort())
    const assistant: MessageAuthor = { kind: 'agent', memberId: 'a1', displayName: '成员', canInspectProfile: false }
    for (const kind of Object.keys(samples) as Array<ChatBlock['kind']>) {
      const block = samples[kind]
      const html = renderToStaticMarkup(
        createElement(MessageBlockRenderer, {
          author: kind === 'text' ? assistant : assistant,
          block,
          projectId: 'p1',
          linkedBotMessages: bots,
          linkedHandoffs: { h1: handoff },
          onAnswerPermission: async () => undefined
        })
      )
      expect(html.length, kind).toBeGreaterThan(0)
    }
  })

  it('SummaryDividerRow 保留 generatedBy 展开与未生成原因两种形态', () => {
    expect(renderToStaticMarkup(createElement(SummaryDividerRow, { message: bot('summary') }))).toContain('data-ok="true"')
    expect(
      renderToStaticMarkup(createElement(SummaryDividerRow, { message: bot('summary', { generatedBy: null }) }))
    ).toContain('data-ok="false"')
  })
})

describe('ConversationSurface 共享聊天主体', () => {
  it('标题、转录、状态带和输入舱走同一条组装，且只有一个 textarea', () => {
    const html = renderToStaticMarkup(
      createElement(ConversationSurface, {
        header: createElement('header', { 'data-testid': 'surface-header' }, '标题'),
        banner: createElement('div', { 'data-testid': 'surface-banner' }, '横幅'),
        transcript: {
          projectId: 'p1',
          messages: [],
          emptyState: createElement('p', null, '还没有消息')
        },
        status: {
          tone: 'warning',
          text: 'Manager 还不能回复',
          testId: 'surface-status'
        },
        composer: {
          draft: '',
          onDraftChange: () => undefined,
          onSend: () => undefined,
          canSend: false,
          sending: false,
          isRunning: false,
          showAssetButton: false,
          placeholder: '发给项目管家…'
        }
      })
    )
    expect(html).toContain('data-testid="conversation-surface"')
    expect(html).toContain('data-testid="surface-header"')
    expect(html).toContain('data-testid="surface-banner"')
    expect(html).toContain('data-testid="surface-status"')
    expect(html).toContain('Manager 还不能回复')
    expect(html).toContain('发给项目管家…')
    expect(html.split('<textarea').length - 1).toBe(1)
    expect(html).not.toContain('bg-user-bubble')
    const headerAt = html.indexOf('data-testid="surface-header"')
    const bannerAt = html.indexOf('data-testid="surface-banner"')
    const statusAt = html.indexOf('data-testid="surface-status"')
    const composerAt = html.indexOf('<textarea')
    expect(headerAt).toBeGreaterThan(-1)
    expect(bannerAt).toBeGreaterThan(headerAt)
    expect(statusAt).toBeGreaterThan(bannerAt)
    expect(composerAt).toBeGreaterThan(statusAt)
  })
})

describe('MentionPicker 浮层名单', () => {
  it('按查询过滤，名字在左、种类在右，不含插件或连接器', () => {
    const html = renderToStaticMarkup(
      createElement(MentionPicker, {
        query: '研',
        selectedIds: [],
        onPick: () => undefined,
        candidates: [
          {
            id: 'm-mgr',
            projectId: 'p1',
            kind: 'manager',
            displayName: '项目管家',
            role: 'manager',
            runtimeBindingRef: null,
            status: 'active',
            createdAt: '2026-12-22T00:00:00.000Z'
          },
          {
            id: 'm-agent-1',
            projectId: 'p1',
            kind: 'agent',
            displayName: '研究员小李',
            role: 'research',
            runtimeBindingRef: null,
            status: 'active',
            createdAt: '2026-12-22T00:00:00.000Z'
          }
        ]
      })
    )
    expect(html).toContain('data-testid="team-mention-menu"')
    expect(html).toContain('研究员小李')
    expect(html).not.toContain('项目管家')
    expect(html).toContain('研究')
    expect(html).not.toContain('插件')
    expect(html).not.toContain('连接器')
  })
})

describe('U09 MessageAuthorRow 孤儿作者', () => {
  it('孤儿作者保留署名与 agent 身份但禁用打开资料按钮', () => {
    const html = renderToStaticMarkup(
      createElement(MessageAuthorRow, {
        author: { kind: 'agent', memberId: null, displayName: '已删除成员快照名', canInspectProfile: false },
        onOpenMember: vi.fn()
      })
    )
    expect(html).not.toContain('<button')
    expect(html).toContain('已删除成员快照名')
  })
})
