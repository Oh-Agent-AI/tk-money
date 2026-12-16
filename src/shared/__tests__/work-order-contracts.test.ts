/** M5-A 共享契约的纯校验：状态机、条件目标、TaskLink 约束。无 Node 依赖。 */
import { describe, expect, it } from 'vitest'
import {
  WORK_ORDER_TRANSITIONS,
  isWorkOrderTransitionAllowed,
  validateWorkOrderCriteria,
  validateWorkOrderCriterion,
  validateWorkOrderProposalContent,
  validateWorkOrderTaskLinkShape
} from '../work-order-contracts'

function validCriterion(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'c1',
    statement: '14 天内获得 100 名可归因新注册用户',
    required: true,
    method: '注册后台去重导出并核对活动码',
    scope: '指定渠道，14 天，按注册账号去重',
    source: '注册后台',
    target: { kind: 'number', operator: 'gte', value: 100, unit: '人' },
    window: {
      start: '2026-12-17T00:00:00.000+08:00',
      end: '2026-12-31T00:00:00.000+08:00',
      timezone: 'Asia/Shanghai'
    },
    verifier: 'growth_analyst',
    ...overrides
  }
}

function validContent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: 'WO-001 指定渠道注册增长',
    ownerId: 'manager-1',
    planId: 'plan-v1',
    originalRef: { quote: '14 天内通过指定渠道获得 100 名可归因的新注册用户，广告支出为零。', sourceKind: 'chat' },
    intent: {
      summary: '14 天内通过指定渠道获得 100 名可归因新注册用户，广告支出为零。',
      expectedOutcome: '100 名去重新注册用户'
    },
    constraints: [{ id: 'k1', kind: 'budget', statement: '广告支出为零' }],
    criteria: [validCriterion()],
    deadline: '2026-12-31T23:59:59.000Z',
    timezone: 'Asia/Shanghai',
    pendingAuthorizations: ['对外发布需单独授权'],
    notes: null,
    ...overrides
  }
}

describe('work-order-contracts：状态机与校验', () => {
  it('生命周期转换表覆盖 spec §3 的合法路径并拒绝非法跳转', () => {
    expect(WORK_ORDER_TRANSITIONS.draft).toEqual(['clarifying', 'pending_confirmation', 'cancelled'])
    expect(isWorkOrderTransitionAllowed('pending_confirmation', 'active')).toBe(true)
    expect(isWorkOrderTransitionAllowed('active', 'paused')).toBe(true)
    expect(isWorkOrderTransitionAllowed('paused', 'active')).toBe(true)
    expect(isWorkOrderTransitionAllowed('active', 'in_review')).toBe(true)
    expect(isWorkOrderTransitionAllowed('in_review', 'closed')).toBe(true)
    expect(isWorkOrderTransitionAllowed('closed', 'active')).toBe(true)
    expect(isWorkOrderTransitionAllowed('cancelled', 'active')).toBe(true)
    expect(isWorkOrderTransitionAllowed('draft', 'closed')).toBe(false)
    expect(isWorkOrderTransitionAllowed('active', 'closed')).toBe(false)
    expect(isWorkOrderTransitionAllowed('pending_confirmation', 'paused')).toBe(false)
    expect(isWorkOrderTransitionAllowed('closed', 'cancelled')).toBe(false)
  })

  it('必需条件没有核验方法或核验方时被拒绝；非必需条件可以留空', () => {
    const missingMethod = validateWorkOrderCriterion(validCriterion({ method: '   ' }))
    expect(missingMethod.map((issue) => issue.code)).toContain('WORK_ORDER_CRITERION_METHOD_REQUIRED')
    const missingVerifier = validateWorkOrderCriterion(validCriterion({ verifier: '' }))
    expect(missingVerifier.map((issue) => issue.code)).toContain('WORK_ORDER_CRITERION_VERIFIER_REQUIRED')
    const optional = validateWorkOrderCriterion(validCriterion({ required: false, method: '', verifier: '' }))
    expect(optional).toEqual([])
  })

  it('目标值按类型校验：数值、布尔、交付物、人工', () => {
    expect(validateWorkOrderCriterion(validCriterion()).filter((issue) => issue.path.includes('target'))).toEqual([])
    expect(validateWorkOrderCriterion(validCriterion({ target: { kind: 'number', operator: 'gte', value: Number.NaN, unit: '人' } }))
      .map((issue) => issue.code)).toContain('WORK_ORDER_CRITERION_TARGET_INVALID')
    expect(validateWorkOrderCriterion(validCriterion({ target: { kind: 'number', operator: 'between', value: 10, max: 5, unit: '人' } }))
      .map((issue) => issue.code)).toContain('WORK_ORDER_CRITERION_TARGET_INVALID')
    expect(validateWorkOrderCriterion(validCriterion({ target: { kind: 'number', operator: 'gte', value: 10, unit: '' } }))
      .map((issue) => issue.code)).toContain('WORK_ORDER_FIELD_REQUIRED')
    expect(validateWorkOrderCriterion(validCriterion({ target: { kind: 'boolean', expected: 'yes' } }))
      .map((issue) => issue.code)).toContain('WORK_ORDER_CRITERION_TARGET_INVALID')
    expect(validateWorkOrderCriterion(validCriterion({ target: { kind: 'artifact', deliverable: '' } }))
      .map((issue) => issue.code)).toContain('WORK_ORDER_FIELD_REQUIRED')
    expect(validateWorkOrderCriterion(validCriterion({ target: { kind: 'manual', description: 'CEO 确认品牌语气' } })))
      .toEqual([])
    expect(validateWorkOrderCriterion(validCriterion({ target: { kind: 'unsupported' } }))
      .map((issue) => issue.code)).toContain('WORK_ORDER_CRITERION_TARGET_INVALID')
  })

  it('窗口必须是 end 晚于 start 的半开区间且带时区', () => {
    const reversed = validateWorkOrderCriterion(validCriterion({
      window: { start: '2026-12-31T00:00:00.000Z', end: '2026-12-17T00:00:00.000Z', timezone: 'Asia/Shanghai' }
    }))
    expect(reversed.map((issue) => issue.code)).toContain('WORK_ORDER_CRITERION_WINDOW_INVALID')
    const noTimezone = validateWorkOrderCriterion(validCriterion({
      window: { start: '2026-12-17T00:00:00.000Z', end: '2026-12-31T00:00:00.000Z', timezone: '' }
    }))
    expect(noTimezone.map((issue) => issue.code)).toContain('WORK_ORDER_FIELD_REQUIRED')
    expect(validateWorkOrderCriterion(validCriterion({ window: null }))).toEqual([])
  })

  it('条件 id 不能重复，至少一条必需条件，合法提案内容通过', () => {
    const duplicate = validateWorkOrderCriteria([validCriterion(), validCriterion()])
    expect(duplicate.map((issue) => issue.code)).toContain('WORK_ORDER_CRITERION_DUPLICATE_ID')
    const noRequired = validateWorkOrderCriteria([validCriterion({ required: false })])
    expect(noRequired.map((issue) => issue.code)).toContain('WORK_ORDER_REQUIRED_CRITERION_MISSING')
    expect(validateWorkOrderCriteria([]).map((issue) => issue.code)).toContain('WORK_ORDER_CRITERIA_EMPTY')
    expect(validateWorkOrderProposalContent(validContent())).toEqual([])
    expect(validateWorkOrderProposalContent(validContent({ title: '' })).map((issue) => issue.path)).toContain('title')
    expect(validateWorkOrderProposalContent(validContent({ intent: { summary: '', expectedOutcome: '' } })).length).toBeGreaterThan(0)
  })

  it('TaskLink：direct 需要 criterionIds，support 需要下游与用途，exploration 需要问题与停止条件', () => {
    expect(validateWorkOrderTaskLinkShape({ purpose: 'direct', criterionIds: ['c1'] })).toEqual([])
    expect(validateWorkOrderTaskLinkShape({ purpose: 'direct', criterionIds: [] }).map((issue) => issue.code))
      .toContain('WORK_ORDER_TASK_LINK_DIRECT_REQUIRES_CRITERIA')
    expect(validateWorkOrderTaskLinkShape({ purpose: 'support', supports: ['t2'] }).map((issue) => issue.code))
      .toContain('WORK_ORDER_TASK_LINK_SUPPORT_REQUIRES_PURPOSE')
    expect(validateWorkOrderTaskLinkShape({ purpose: 'support', supports: [], purposeNote: '为下游提供输入' }).map((issue) => issue.code))
      .toContain('WORK_ORDER_TASK_LINK_SUPPORT_REQUIRES_DOWNSTREAM')
    expect(validateWorkOrderTaskLinkShape({ purpose: 'support', supports: ['t2'], purposeNote: '为下游提供输入' })).toEqual([])
    expect(validateWorkOrderTaskLinkShape({ purpose: 'exploration', question: '哪个渠道的注册成本最低？' }).map((issue) => issue.code))
      .toContain('WORK_ORDER_TASK_LINK_EXPLORATION_REQUIRES_STOP_CONDITION')
    expect(validateWorkOrderTaskLinkShape({ purpose: 'exploration', stopCondition: '完成 3 个渠道样本' }).map((issue) => issue.code))
      .toContain('WORK_ORDER_TASK_LINK_EXPLORATION_REQUIRES_QUESTION')
    expect(validateWorkOrderTaskLinkShape({
      purpose: 'exploration', question: '哪个渠道的注册成本最低？', stopCondition: '完成 3 个渠道样本'
    })).toEqual([])
    expect(validateWorkOrderTaskLinkShape({ purpose: 'nonsense' }).length).toBeGreaterThan(0)
  })
})
