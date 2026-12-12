import { describe, expect, it } from 'vitest'
import type { BotMessage, BotPreFlightIssue } from '@shared/contracts'
import { BOT_FALLBACK_NOTICE_PREFIX } from '@shared/bot-profile'
import {
  METRIC_AGGREGATE_LABEL,
  METRIC_FIELD_LABEL,
  METRIC_KIND_LABEL,
  buildExamplePrompts,
  formatUsd,
  getPlanConfirmBlockReason,
  isFallbackNoticeMessage,
  isFallbackNoticeText,
  metricScopeLabel,
  parseBotText,
  parseInlineSegments,
  sortPreFlightIssues
} from './chat-helpers'

describe('parseInlineSegments', () => {
  it('splits bold and code segments out of plain text', () => {
    const segments = parseInlineSegments('按 **计划** 执行 `cli_mmx` 完毕')
    expect(segments).toEqual([
      { kind: 'text', text: '按 ' },
      { kind: 'bold', text: '计划' },
      { kind: 'text', text: ' 执行 ' },
      { kind: 'code', text: 'cli_mmx' },
      { kind: 'text', text: ' 完毕' }
    ])
  })

  it('keeps unmatched markers as plain text', () => {
    expect(parseInlineSegments('a ** b ` c')).toEqual([{ kind: 'text', text: 'a ** b ` c' }])
  })

  it('returns a single text segment when no markup exists', () => {
    expect(parseInlineSegments('纯文本')).toEqual([{ kind: 'text', text: '纯文本' }])
  })
})

describe('parseBotText', () => {
  it('splits lines into paragraphs and bullets, dropping empty lines', () => {
    const blocks = parseBotText('第一行\n\n- 项目一\n- 项目二\n**收尾**')
    expect(blocks.map((b) => b.kind)).toEqual(['line', 'bullet', 'bullet', 'line'])
    expect(blocks[3].segments).toEqual([{ kind: 'bold', text: '收尾' }])
  })

  it('returns no blocks for whitespace-only text', () => {
    expect(parseBotText('  \n \n')).toEqual([])
  })

  it('preserves inline markup inside bullets', () => {
    const blocks = parseBotText('- 使用 `ffmpeg` 合成，**已通过**')
    expect(blocks[0].kind).toBe('bullet')
    expect(blocks[0].segments).toContainEqual({ kind: 'code', text: 'ffmpeg' })
    expect(blocks[0].segments).toContainEqual({ kind: 'bold', text: '已通过' })
  })
})

describe('sortPreFlightIssues', () => {
  it('puts blocking issues first and keeps order inside each half', () => {
    const issues: BotPreFlightIssue[] = [
      { kind: 'budget', message: '预算提示', blocking: false },
      { kind: 'material', message: '缺实拍素材', blocking: true },
      { kind: 'account', message: '账号未登录', blocking: true },
      { kind: 'runtime', message: '运行时未配置', blocking: false }
    ]
    const sorted = sortPreFlightIssues(issues)
    expect(sorted.map((i) => i.blocking)).toEqual([true, true, false, false])
    expect(sorted[0].message).toBe('缺实拍素材')
    expect(sorted[2].message).toBe('预算提示')
    expect(issues[0].blocking).toBe(false)
  })
})

describe('getPlanConfirmBlockReason', () => {
  it('returns null when the confirm button is usable', () => {
    expect(getPlanConfirmBlockReason({ acted: false, acting: false, tokenMatches: true })).toBeNull()
  })

  it('explains acted, stale token and in-flight states', () => {
    expect(getPlanConfirmBlockReason({ acted: true, acting: false, tokenMatches: true })).toContain('已确认')
    expect(getPlanConfirmBlockReason({ acted: false, acting: false, tokenMatches: false })).toContain('过期')
    expect(getPlanConfirmBlockReason({ acted: false, acting: true, tokenMatches: true })).toContain('正在处理')
  })
})

describe('buildExamplePrompts', () => {
  it('uses the account and SKU names when available', () => {
    const prompts = buildExamplePrompts({ accountName: '账号 A', skuName: '童鞋 X1' })
    expect(prompts[0].text).toContain('童鞋 X1')
    expect(prompts[1].text).toContain('账号 A')
  })

  it('falls back to generic labels', () => {
    const prompts = buildExamplePrompts({ accountName: null, skuName: null })
    expect(prompts[0].text).toContain('主推 SKU')
    expect(prompts[1].text).toContain('主力账号')
    expect(prompts).toHaveLength(3)
  })
})

describe('formatUsd', () => {
  it('formats amounts with two decimals', () => {
    expect(formatUsd(6)).toBe('$6.00')
    expect(formatUsd(12.345)).toBe('$12.35')
  })
})

describe('metric labels', () => {
  it('maps metric kinds to short Chinese labels', () => {
    expect(METRIC_KIND_LABEL.cost_per_output).toBe('单条产出成本')
    expect(METRIC_KIND_LABEL.publish_count).toBe('发布条数')
    expect(METRIC_KIND_LABEL.task_completion_rate).toBe('任务完成率')
    expect(METRIC_KIND_LABEL.guardrail_blocks).toBe('护栏拦截')
    expect(METRIC_KIND_LABEL.platform_metric).toBe('平台指标')
  })

  it('maps platform fields to short Chinese labels', () => {
    expect(METRIC_FIELD_LABEL.completion_rate).toBe('完播率')
    expect(METRIC_FIELD_LABEL.followers).toBe('粉丝数')
    expect(METRIC_FIELD_LABEL.views).toBe('播放量')
    expect(METRIC_FIELD_LABEL.clicks).toBe('点击')
    expect(METRIC_FIELD_LABEL.organic_gmv_usd).toBe('自然流 GMV')
    expect(METRIC_FIELD_LABEL.paid_gmv_usd).toBe('付费 GMV')
    expect(METRIC_FIELD_LABEL.ad_spend_usd).toBe('广告花费')
  })

  it('maps platform aggregates to short Chinese labels', () => {
    expect(METRIC_AGGREGATE_LABEL.latest).toBe('最新值求和')
    expect(METRIC_AGGREGATE_LABEL.avg).toBe('最新值平均')
    expect(METRIC_AGGREGATE_LABEL.daily_avg).toBe('日均')
    expect(METRIC_AGGREGATE_LABEL.roas).toBe('ROAS')
  })
})

describe('metricScopeLabel', () => {
  it('uses the kind label for non-platform metrics', () => {
    expect(metricScopeLabel({ kind: 'cost_per_output' })).toBe('单条产出成本')
    expect(metricScopeLabel({ kind: 'publish_count' })).toBe('发布条数')
    expect(metricScopeLabel({ kind: 'task_completion_rate' })).toBe('任务完成率')
    expect(metricScopeLabel({ kind: 'guardrail_blocks' })).toBe('护栏拦截')
  })

  it('combines field and aggregate for platform metrics', () => {
    expect(
      metricScopeLabel({ kind: 'platform_metric', field: 'completion_rate', aggregate: 'avg' })
    ).toBe('完播率 · 最新值平均')
    expect(
      metricScopeLabel({ kind: 'platform_metric', field: 'followers', aggregate: 'latest' })
    ).toBe('粉丝数 · 最新值求和')
    expect(
      metricScopeLabel({ kind: 'platform_metric', field: 'organic_gmv_usd', aggregate: 'daily_avg' })
    ).toBe('自然流 GMV · 日均')
  })

  it('shows ROAS standalone and falls back to a single part when the other is missing', () => {
    expect(metricScopeLabel({ kind: 'platform_metric', aggregate: 'roas' })).toBe('付费 ROAS')
    expect(metricScopeLabel({ kind: 'platform_metric', field: 'views' })).toBe('播放量')
    expect(metricScopeLabel({ kind: 'platform_metric' })).toBe('平台指标')
  })
})

describe('fallback notice messages', () => {
  function botMessage(text: string, overrides: Partial<BotMessage> = {}): BotMessage {
    return {
      id: 'm1',
      projectId: 'p1',
      role: 'bot',
      kind: 'text',
      text,
      plan: null,
      preFlight: [],
      actions: [],
      taskId: null,
      runId: null,
      createdAt: '2026-12-12T00:00:00.000Z',
      actedAt: null,
      retrospectiveId: null,
      generatedBy: null,
      ...overrides
    }
  }

  it('recognizes messages that start with the fallback notice prefix', () => {
    const notice = `${BOT_FALLBACK_NOTICE_PREFIX}Codex 调用超时（45s），这一条已按内置规则处理。`
    expect(isFallbackNoticeText(notice)).toBe(true)
    expect(isFallbackNoticeMessage(botMessage(notice))).toBe(true)
  })

  it('tolerates leading whitespace before the prefix', () => {
    expect(isFallbackNoticeText(`  ${BOT_FALLBACK_NOTICE_PREFIX}原因`)).toBe(true)
  })

  it('does not treat normal bot text or user messages as fallback notices', () => {
    expect(isFallbackNoticeMessage(botMessage('本周计划如下：…'))).toBe(false)
    expect(isFallbackNoticeText('外部 Agent 未响应：')).toBe(true)
    expect(isFallbackNoticeText('外部 Agent 一般很可靠')).toBe(false)
    expect(
      isFallbackNoticeMessage(
        botMessage(`${BOT_FALLBACK_NOTICE_PREFIX}…`, { role: 'user' })
      )
    ).toBe(false)
    expect(
      isFallbackNoticeMessage(
        botMessage(`${BOT_FALLBACK_NOTICE_PREFIX}…`, { kind: 'plan' })
      )
    ).toBe(false)
  })
})
