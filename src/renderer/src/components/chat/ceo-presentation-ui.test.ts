import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ENGINE_FAILURE_KINDS } from '@shared/engine-failure'
import { presentEngineFailure } from '@shared/chat/engine-failure-copy'
import type { ChatBlock, ChatMessage } from '@shared/chat/contracts'
import { I18nProvider } from '../../i18n/I18nProvider'
import { translate } from '../../i18n/translate'
import type { AppLocale } from '../../i18n/catalog'
import { clearMissingCopyIds, getMissingCopyIds } from '../../i18n/translate'
import { clearDisclosureStateForTests } from './disclosure-state'
import { ActivityGroupDisclosure } from './ActivityGroupDisclosure'
import { FailureNotice } from './FailureNotice'
import { MessageBlockRenderer } from './MessageBlockRenderer'
import { MessageRow } from './MessageRow'
import { WorkRoundGroupRow } from './WorkRoundGroupRow'

afterEach(() => {
  clearDisclosureStateForTests()
  clearMissingCopyIds()
  vi.restoreAllMocks()
})

function renderInLocale(node: ReactElement, locale: AppLocale): string {
  return renderToStaticMarkup(createElement(I18nProvider, { initialLocale: locale }, node))
}

const ITEMS = [
  {
    key: 'item-1',
    label: { id: 'chat.activity.memberInvite.label' as const },
    status: 'succeeded' as const,
    summary: { id: 'chat.activity.memberInvite.applied' as const },
    detail: 'team_member_invite → tmm_sub_991（已创建成员）',
    source: { kind: 'manager_action' as const, id: 'act_1' }
  },
  {
    key: 'item-2',
    label: { id: 'chat.activity.delegateWork.label' as const },
    status: 'pending' as const,
    summary: { id: 'chat.activity.waitingCeo' as const },
    detail: 'delegate_member_work → mwt_turn_888',
    source: { kind: 'manager_action' as const, id: 'act_2' }
  }
]

describe('CEO 展示新组件 SSR 与可访问性 (CP-0～CP-2 / AC-04/09/10)', () => {
  it('AC-01/AC-09：活动组默认折叠为一行摘要，不朗读也不挂载内部 ID/详情；展开后可见脱敏详情', () => {
    const node = createElement(ActivityGroupDisclosure, {
      title: { id: 'chat.activity.groupTitle' },
      items: ITEMS,
      groupKey: 'g-test-1'
    })
    const collapsed = renderInLocale(node, 'zh-CN')
    expect(collapsed).toContain('aria-expanded="false"')
    expect(collapsed).toContain('data-testid="activity-group"')
    expect(collapsed).toContain('执行过程')
    expect(collapsed).toContain('2 项')
    expect(collapsed).not.toContain('tmm_sub_991')
    expect(collapsed).not.toContain('mwt_turn_888')

    const collapsedEn = renderInLocale(node, 'en-US')
    expect(collapsedEn).toContain('Activity')
    expect(collapsedEn).toContain('2 items')
    expect(collapsedEn).not.toContain('tmm_sub_991')

    const expanded = renderInLocale(
      createElement(ActivityGroupDisclosure, {
        title: { id: 'chat.activity.groupTitle' },
        items: ITEMS,
        groupKey: 'g-test-2',
        defaultOpen: true
      }),
      'zh-CN'
    )
    expect(expanded).toContain('aria-expanded="true"')
    expect(expanded).toContain('tmm_sub_991')
    expect(expanded).toContain('mwt_turn_888')
    expect(getMissingCopyIds()).toHaveLength(0)
  })

  it('MessageBlockRenderer 显式分发 activity_group / failure_notice', () => {
    const groupBlock: ChatBlock = {
      kind: 'activity_group',
      title: { id: 'chat.activity.groupTitle' },
      items: ITEMS,
      collapsedByDefault: true
    }
    const html = renderInLocale(
      createElement(MessageBlockRenderer, {
        author: { kind: 'manager', memberId: 'm1', displayName: '管家', canInspectProfile: true },
        block: groupBlock,
        projectId: 'p1'
      }),
      'en-US'
    )
    expect(html).toContain('data-testid="activity-group"')
  })

  it('AC-04：13 类失败在双语下渲染标题/下一步，诊断默认折叠且原文不进默认 DOM，无直接重试按钮', () => {
    for (const locale of ['zh-CN', 'en-US'] as const) {
      for (const kind of ENGINE_FAILURE_KINDS) {
        const failure = presentEngineFailure({
          kind,
          message: `RAW_PROVIDER_ERROR_${kind}_Bearer abcdef1234567890`,
          code: 'E_RAW',
          retryable: true
        })
        const html = renderInLocale(createElement(FailureNotice, { failure }), locale)
        expect(html).toContain(`data-failure-kind="${kind}"`)
        expect(html).toContain(translate(failure.title, locale))
        expect(html).toContain(translate(failure.summary, locale))
        expect(html).not.toContain(`RAW_PROVIDER_ERROR_${kind}`)
        expect(html).toContain('aria-expanded="false"')
        expect(html).not.toContain('team-retry-send')
        expect(html).not.toContain('立即重试')
      }
    }
  })

  it('AC-04：result_unknown 强调先核对；cancelled 中性样式；permission/auth 提供真实入口按钮；英文模式新组件无中文硬编码', () => {
    const unknownHtml = renderInLocale(
      createElement(FailureNotice, {
        failure: presentEngineFailure({ kind: 'result_unknown', message: 'socket closed', retryable: false })
      }),
      'en-US'
    )
    expect(unknownHtml).toContain('data-tone="caution"')
    expect(unknownHtml).toContain('do not resend')

    const cancelledHtml = renderInLocale(
      createElement(FailureNotice, {
        failure: presentEngineFailure({ kind: 'cancelled', message: 'cancelled by user', retryable: false })
      }),
      'zh-CN'
    )
    expect(cancelledHtml).toContain('data-tone="neutral"')
    expect(cancelledHtml).toContain('role="status"')

    const permissionEn = renderInLocale(
      createElement(FailureNotice, {
        failure: presentEngineFailure({ kind: 'permission_denied', message: 'denied', retryable: false })
      }),
      'en-US'
    )
    expect(permissionEn).toContain('data-testid="failure-open-approvals"')
    expect(permissionEn).toContain('Review approvals')
    expect(permissionEn).not.toMatch(/[\u4e00-\u9fff]/)

    const authEn = renderInLocale(
      createElement(FailureNotice, {
        failure: presentEngineFailure({ kind: 'auth_required', message: '401', retryable: false })
      }),
      'en-US'
    )
    expect(authEn).toContain('data-testid="failure-open-settings"')
    expect(authEn).toContain('Open engine settings')
    expect(authEn).not.toMatch(/[\u4e00-\u9fff]/)

    const activityEn = renderInLocale(
      createElement(ActivityGroupDisclosure, {
        title: { id: 'chat.activity.groupTitle' },
        items: [{ ...ITEMS[0]!, detail: 'turn-1 ok' }],
        groupKey: 'g-en-clean'
      }),
      'en-US'
    )
    expect(activityEn).not.toMatch(/[\u4e00-\u9fff]/)
  })

  it('诊断展开时只渲染已脱敏 detail', () => {
    const failure = presentEngineFailure({
      kind: 'auth_required',
      message: 'auth failed token=tok_top_secret_999999 api_key=sk-9876543210abcdef',
      code: '401',
      retryable: false
    })
    const html = renderInLocale(
      createElement(FailureNotice, { failure, defaultDiagnosticOpen: true }),
      'zh-CN'
    )
    expect(html).toContain('aria-expanded="true"')
    expect(html).not.toContain('tok_top_secret_999999')
    expect(html).not.toContain('sk-9876543210abcdef')
  })

  it('AC-03 / AC-10：manager_delegation 消息不显示任务动态标签，英文下文案本地化而成员名保持原文', () => {
    const managerMsg: ChatMessage = {
      id: 'tmsg_del_ui',
      projectId: 'p1',
      conversationId: 'group:p1',
      seq: 4,
      orderKey: '4',
      revision: 1,
      author: { kind: 'manager', memberId: 'mgr1', displayName: '项目管家', canInspectProfile: true },
      createdAt: '2026-12-27T08:00:00.000Z',
      replyToId: 'tmsg_ceo',
      quotedRef: null,
      mentionIds: ['tmm_target'],
      taskId: null,
      runId: null,
      blocks: [{
        kind: 'activity_group',
        title: { id: 'chat.activity.groupTitle' },
        items: [{
          key: 'd1',
          label: { id: 'chat.activity.delegateWork.label' },
          status: 'succeeded',
          summary: { id: 'chat.delegation.summary', values: { target: '文案替补' } },
          detail: '完整 instruction 原文保持中文',
          source: { kind: 'member_turn', id: 'mwt_1' }
        }],
        collapsedByDefault: true
      }],
      source: { kind: 'team_message', id: 'tmsg_del_ui' }
    }
    const html = renderInLocale(createElement(MessageRow, { message: managerMsg }), 'en-US')
    expect(html).not.toContain('任务动态')
    expect(html).toContain('Delegated to @文案替补')
    expect(html).not.toContain('完整 instruction 原文保持中文')
  })

  it('CP-2：深链指向折叠工作回合内部消息时自动展开分组、子详情并保留源消息 DOM id', () => {
    const child = (id: string): ChatMessage => ({
      id,
      projectId: 'p1',
      conversationId: 'group:p1',
      seq: id === 'm_a' ? 1 : 2,
      orderKey: id,
      revision: 1,
      author: { kind: 'system', displayName: '系统' },
      createdAt: '2026-12-27T08:00:00.000Z',
      replyToId: null,
      quotedRef: null,
      mentionIds: [],
      taskId: null,
      runId: null,
      blocks: [{ kind: 'status', text: `里程碑 ${id}` }],
      source: { kind: 'team_message', id }
    })
    const messages = [child('m_a'), child('m_b')]
    const collapsed = renderInLocale(
      createElement(WorkRoundGroupRow, { groupKey: 'wr-deep-1', messages }),
      'zh-CN'
    )
    expect(collapsed).toContain('data-open="false"')
    expect(collapsed).not.toContain('id="chat-msg-m_a"')

    const expanded = renderInLocale(
      createElement(WorkRoundGroupRow, {
        groupKey: 'wr-deep-1',
        messages,
        expandedByDeepLink: true,
        highlightedId: 'm_b'
      }),
      'zh-CN'
    )
    expect(expanded).toContain('data-open="true"')
    expect(expanded).toContain('id="chat-msg-m_b"')
  })
})
