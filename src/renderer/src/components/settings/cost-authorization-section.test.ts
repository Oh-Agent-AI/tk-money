import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { CostAuthorization } from '@shared/cost-authorization'
import { defaultCostAuthorization, unconfirmedCostAuthorization } from '@shared/cost-authorization'
import type { CostAuthorizationDraft, CostRuntimeOption } from '@renderer/lib/manager-settings-helpers'
import { costDraftFromAuthorization } from '@renderer/lib/manager-settings-helpers'
import { CostAuthorizationSection, type CostAuthorizationSectionProps } from './CostAuthorizationSection'

function draft(overrides: Partial<CostAuthorizationDraft> = {}): CostAuthorizationDraft {
  return {
    billingMode: 'free',
    allowedRuntimeIds: ['cli_codex'],
    freeConfirmed: false,
    extraSpendCapUsd: '',
    perCallCapUsd: '',
    perCallCapEvidenceRef: '',
    subscriptionSource: '',
    subscriptionDailyCallLimit: '',
    note: '',
    ...overrides
  }
}

function active(overrides: Partial<CostAuthorization> = {}): CostAuthorization {
  return {
    projectId: 'p1',
    status: 'active',
    billingMode: 'free',
    allowedRuntimeIds: ['cli_codex'],
    extraSpendCapUsd: 0,
    currency: 'USD',
    perCallCap: null,
    subscription: null,
    authorizationId: 'costauth_1',
    origin: 'ceo',
    decidedAt: '2026-12-16T00:00:00.000Z',
    revokedAt: null,
    note: null,
    updatedAt: '2026-12-16T00:00:00.000Z',
    ...overrides
  }
}

const RUNTIME_OPTIONS: CostRuntimeOption[] = [
  {
    id: 'cli_codex',
    label: 'Codex',
    probe: {
      id: 'cli_codex',
      label: 'Codex CLI (codex)',
      category: 'brain',
      available: true,
      version: '1.2.3',
      resolvedPath: 'C:/bin/codex.exe',
      supportsNativeVideo: false,
      supportsStructuredSchema: true,
      supportsMediaGen: false,
      supportsCancel: true,
      authStatus: 'ready',
      note: '可用',
      lastRealRun: null
    },
    boundRoles: ['coordinator'],
    authorized: true
  },
  {
    id: 'cli_gemini',
    label: 'Gemini',
    probe: null,
    boundRoles: [],
    authorized: true
  }
]

function props(overrides: Partial<CostAuthorizationSectionProps> = {}): CostAuthorizationSectionProps {
  return {
    snapshot: unconfirmedCostAuthorization('p1'),
    draft: draft(),
    spend: {
      committedUsd: 1,
      reservedUsd: 2,
      settledUsd: 1,
      expiredCount: 1,
      subscriptionCallsToday: 1
    },
    runtimeOptions: RUNTIME_OPTIONS,
    saving: false,
    error: null,
    notice: null,
    conflict: null,
    onDraftChange: vi.fn(),
    onSave: vi.fn(),
    onForceSave: vi.fn(),
    onDiscardDraft: vi.fn(),
    onRevoke: vi.fn(),
    onGoToCostDetails: vi.fn(),
    onGoToProductionBudget: vi.fn(),
    ...overrides
  }
}

function render(overrides: Partial<CostAuthorizationSectionProps> = {}): string {
  return renderToStaticMarkup(createElement(CostAuthorizationSection, props(overrides)))
}

describe('费用授权区组件（SSR 分支渲染）', () => {
  it('F1/F3 默认授权：显示「默认授权」徽标与规格 §2.5 状态详情原文，保存按钮是替换默认授权，不出现「待确认」「已生效」', () => {
    const html = render({
      snapshot: defaultCostAuthorization('p1'),
      draft: costDraftFromAuthorization(defaultCostAuthorization('p1'))
    })
    expect(html).toContain('data-testid="cost-status"')
    expect(html).toContain('默认授权')
    expect(html).toContain(
      '当前使用默认授权：所有已绑定的运行时都可以发起调用，按订阅方式记账（实际费用保持未知，不按次数限制，不设金额上限）。' +
      '要改成按量付费并设上限，在下方确认；要停用，点撤销。'
    )
    expect(html).toContain('data-testid="cost-subscription-branch"')
    expect(html).toContain('确认计费方式并替换默认授权')
    expect(html).toContain('default:p1')
    expect(html).toContain('默认授权，费用保持未知')
    expect(html).not.toContain('待确认')
    expect(html).not.toContain('已生效')
    expect(html).not.toContain('data-testid="cost-free-branch"')
    expect(html).not.toContain('data-testid="cost-payg-branch"')
    // 撤销入口在默认授权下可用（规格 §2.5：要停用，点撤销）
    expect(html).toContain('data-testid="cost-revoke"')
  })

  it('F5 已撤销与已明确确认的文案与改动前一致（对照）', () => {
    const revokedHtml = render({
      snapshot: active({
        status: 'revoked',
        revokedAt: '2026-12-16T02:00:00.000Z',
        updatedAt: '2026-12-16T02:00:00.000Z'
      }),
      draft: draft()
    })
    expect(revokedHtml).toContain('已撤销')
    expect(revokedHtml).toContain('重新确认并恢复授权')
    expect(revokedHtml).toContain('费用授权已撤销：此后不再发起新的自动化调用')
    const confirmedHtml = render({ snapshot: active(), draft: draft() })
    expect(confirmedHtml).toContain('已生效')
    expect(confirmedHtml).toContain('保存修改并重新确认')
    expect(confirmedHtml).toContain('费用授权已生效：Manager 每次模型调用前仍会逐次核验授权、运行时、上限与对账状态。')
  })

  it('显式构造的待确认对象（防御态，正常读取不再出现）：免费分支渲染保持不变', () => {
    const html = render()
    expect(html).toContain('data-testid="cost-status"')
    expect(html).toContain('待确认')
    expect(html).toContain('data-testid="cost-free-branch"')
    expect(html).toContain('data-testid="cost-free-confirm"')
    expect(html).toContain('我明确确认')
    expect(html).toContain('确认计费方式并启用')
    expect(html).not.toContain('data-testid="cost-subscription-branch"')
    expect(html).not.toContain('data-testid="cost-payg-branch"')
    // 已授权但当前未探测到的运行时仍列出
    expect(html).toContain('已授权，当前未探测到')
    expect(html).toContain('已安装')
    expect(html).toContain('鉴权就绪')
  })

  it('订阅分支：显示额度来源与每日调用上限，不渲染免费/按量字段', () => {
    const html = render({
      snapshot: active({
        billingMode: 'subscription',
        subscription: { source: 'ChatGPT Plus 订阅', dailyCallLimit: null }
      }),
      draft: draft({
        billingMode: 'subscription',
        subscriptionSource: 'ChatGPT Plus 订阅',
        subscriptionDailyCallLimit: ''
      })
    })
    expect(html).toContain('已生效')
    expect(html).toContain('data-testid="cost-subscription-branch"')
    expect(html).toContain('订阅额度来源')
    expect(html).toContain('每日调用上限')
    expect(html).toContain('留空 = 不按次数限制')
    expect(html).toContain('UTC 自然日')
    expect(html).toContain('不按次数限制（留空）')
    expect(html).toContain('ChatGPT Plus 订阅')
    expect(html).not.toContain('data-testid="cost-free-branch"')
    expect(html).not.toContain('data-testid="cost-payg-branch"')
    expect(html).not.toContain('data-testid="cost-free-confirm"')
  })

  it('按量付费分支：显示额外支出上限、单次上限及依据；保存后摘要更新为已生效与占用数字', () => {
    const before = render()
    expect(before).toContain('待确认')

    const after = render({
      snapshot: active({
        billingMode: 'pay_as_you_go',
        extraSpendCapUsd: 5,
        perCallCap: { amountUsd: 3, evidenceRef: '外部强制额度' }
      }),
      draft: draft({
        billingMode: 'pay_as_you_go',
        extraSpendCapUsd: '5',
        perCallCapUsd: '3',
        perCallCapEvidenceRef: '外部强制额度'
      }),
      spend: {
        committedUsd: 1,
        reservedUsd: 2,
        settledUsd: 1,
        expiredCount: 1,
        subscriptionCallsToday: 0
      },
      notice: '已保存费用授权：已生效 · 按量付费 · 授权 ID costauth_2'
    })
    expect(after).toContain('已生效')
    expect(after).toContain('data-testid="cost-payg-branch"')
    expect(after).toContain('额外支出上限')
    expect(after).toContain('单次调用上限')
    expect(after).toContain('单次上限依据')
    expect(after).toContain('$5.00')
    expect(after).toContain('$3.00')
    expect(after).toContain('外部强制额度')
    expect(after).toContain('已结算')
    expect(after).toContain('预占')
    expect(after).toContain('剩余')
    expect(after).toContain('待对账')
    expect(after).toContain('costauth_2')
    expect(after).not.toContain('data-testid="cost-free-branch"')
    expect(after).not.toContain('data-testid="cost-subscription-branch"')
  })

  it('宿主校验错误原文显示在错误区并保留表单输入；保存中禁用按钮', () => {
    const hostMessage = '按量付费需要可信的单次调用上限及其依据（外部强制额度，或单次用量 × 单价）'
    const html = render({
      draft: draft({ billingMode: 'pay_as_you_go', extraSpendCapUsd: '5', perCallCapUsd: '' }),
      error: hostMessage
    })
    expect(html).toContain('data-testid="cost-error"')
    expect(html).toContain('role="alert"')
    expect(html).toContain(hostMessage)
    expect(html).toContain('value="5"')
    expect(html).not.toContain('disabled="" data-testid="cost-save"')
    const saving = render({ saving: true, draft: draft({ billingMode: 'pay_as_you_go' }) })
    expect(saving).toContain('保存中…')
    expect(saving).toContain('disabled=""')
  })

  it('冲突面板并排展示最新服务器授权与草稿，提供显式覆盖或采用最新', () => {
    const html = render({
      snapshot: active({
        status: 'revoked',
        revokedAt: '2026-12-16T02:00:00.000Z',
        updatedAt: '2026-12-16T02:00:00.000Z'
      }),
      draft: draft({ billingMode: 'subscription', subscriptionSource: 'Pro 订阅' }),
      conflict: {
        latest: active({
          status: 'revoked',
          revokedAt: '2026-12-16T02:00:00.000Z',
          updatedAt: '2026-12-16T02:00:00.000Z'
        }),
        message: '费用授权已被另一窗口撤销，未覆盖。'
      }
    })
    expect(html).toContain('data-testid="cost-conflict"')
    expect(html).toContain('最新服务器授权（已撤销）')
    expect(html).toContain('你的草稿（尚未写入）')
    expect(html).toContain('Pro 订阅')
    expect(html).toContain('data-testid="cost-force-save"')
    expect(html).toContain('data-testid="cost-adopt-latest"')
    expect(html).toContain('重新确认并恢复授权')
    expect(html).toContain('撤销费用授权')
  })
})
