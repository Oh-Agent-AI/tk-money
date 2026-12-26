import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { BotMessage } from '@shared/contracts'
import { BusinessApprovalCard } from './BotCardShells'

vi.stubGlobal('window', {
  localStorage: { getItem: () => null, setItem: () => {} },
  ade: {}
})

function decisionMessage(overrides: Partial<BotMessage> = {}): BotMessage {
  return {
    id: 'msg-decision',
    projectId: 'p1',
    role: 'bot',
    kind: 'needs_you',
    text: '创意角色执行引擎要不要切换\n新成员「文案策划」按能力档案选用 ZCode CLI，但任务执行按角色绑定走内置本地引擎。\n理由：creative 角色当前绑定不可用',
    plan: null,
    preFlight: [],
    actions: [
      {
        id: 'a-switch',
        label: '切换 creative 到 ZCode CLI',
        recommended: true,
        type: 'choose_decision',
        taskId: null,
        approvalId: 'appr-decision-1',
        decisionKey: 'switch',
        decisionDetail: '把创意角色的执行引擎改到 ZCode CLI，只影响后续任务'
      },
      {
        id: 'a-keep',
        label: '保持现状',
        recommended: false,
        type: 'choose_decision',
        taskId: null,
        approvalId: 'appr-decision-1',
        decisionKey: 'keep',
        decisionDetail: '不改角色绑定，管家改派给已绑定可用引擎的角色'
      }
    ],
    taskId: null,
    runId: null,
    createdAt: '2026-12-26T13:07:33.132Z',
    actedAt: null,
    retrospectiveId: null,
    generatedBy: null,
    audience: 'control',
    ...overrides
  }
}

describe('管家决策卡', () => {
  it('标题/正文/选项说明/推荐态/补充说明输入都渲染；每个选项带 decision key', () => {
    const html = renderToStaticMarkup(
      createElement(BusinessApprovalCard, {
        message: decisionMessage(),
        acted: false,
        acting: false
      })
    )
    expect(html).toContain('需要你决策')
    expect(html).toContain('<h3')
    expect(html).toContain('创意角色执行引擎要不要切换')
    expect(html).toContain('新成员「文案策划」按能力档案选用 ZCode CLI')
    expect(html).toContain('data-testid="decision-options"')
    expect(html).toContain('data-bot-action="choose_decision"')
    expect(html).toContain('data-decision-key="switch"')
    expect(html).toContain('data-decision-key="keep"')
    expect(html).toContain('切换 creative 到 ZCode CLI')
    expect(html).toContain('把创意角色的执行引擎改到 ZCode CLI，只影响后续任务')
    expect(html).toContain('保持现状')
    expect(html).toContain('不改角色绑定，管家改派给已绑定可用引擎的角色')
    expect(html).toContain('推荐')
    expect(html).toContain('补充说明（选填，会随你的选择一起记录）...')
    const switchTag = html.match(/<button[^>]*data-decision-key="switch"[^>]*>/)?.[0] ?? ''
    expect(switchTag).not.toContain('disabled=""')
  })

  it('已裁决后选项禁用并显示已处理', () => {
    const html = renderToStaticMarkup(
      createElement(BusinessApprovalCard, {
        message: decisionMessage({ actedAt: '2026-12-26T13:08:00.000Z' }),
        acted: true,
        acting: false
      })
    )
    expect(html).toContain('已处理')
    expect(html.match(/<button[^>]*data-decision-key="switch"[^>]*>/)?.[0] ?? '').toContain('disabled=""')
    expect(html.match(/<button[^>]*data-decision-key="keep"[^>]*>/)?.[0] ?? '').toContain('disabled=""')
  })
})
