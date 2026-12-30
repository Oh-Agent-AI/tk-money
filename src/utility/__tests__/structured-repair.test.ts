import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { StructuredCliJsonError } from '../runtime/cli-runner'
import { CONVERSATION_JSON_SCHEMA, ConversationCliSchema } from '../bot/conversation'
import { MANAGER_TURN_JSON_SCHEMA } from '../bot/manager-runtime'
import {
  ManagerNumberClaimSchema,
  ManagerReadCallSchema,
  ManagerTurnWireSchema
} from '../bot/manager-actions'
import {
  buildRepairPrompt,
  buildSessionRepairPrompt,
  collectRepairIssues,
  firstIssuePath,
  formatFailureText,
  isFormatRepairableError,
  MAX_REPAIR_ISSUES,
  structuredTurnLogLine,
  StructuredFormatError
} from '../bot/structured-repair'

// ==================== 结构化回合的健壮性（spec 5.2 / 5.3 / 5.4 / 5.5） ====================
//
// 覆盖：JSON Schema 与 zod 两边的同源校验（键集合、required 集合、枚举值）、
// 共用修复模块的整理 / 修复提示 / 失败文案 / 日志行。

// ==================== 同源校验（spec 5.2） ====================

/** 沿 _def.innerType 解开 nullable/optional 包装，取出枚举值 */
function zodEnumValues(field: z.ZodTypeAny): string[] {
  let current: z.ZodTypeAny = field
  for (let depth = 0; depth < 10; depth += 1) {
    if (current._def.typeName === 'ZodEnum') return [...(current._def.values as string[])]
    const inner = current._def.innerType as z.ZodTypeAny | undefined
    if (!inner) throw new Error('字段里没有找到 ZodEnum')
    current = inner
  }
  throw new Error('字段里没有找到 ZodEnum')
}

/** 契约 Schema 用 z.ZodType<...> 收窄了静态类型，测试按对象 shape 读取 */
function zodObjectShape(schema: z.ZodTypeAny): z.ZodRawShape {
  return (schema as unknown as z.ZodObject<z.ZodRawShape>).shape
}

function jsonProperties(schema: Record<string, unknown>): Record<string, unknown> {
  return schema.properties as Record<string, unknown>
}

function jsonRequired(schema: Record<string, unknown>): string[] {
  return (schema.required as string[] | undefined) ?? []
}

function jsonEnum(node: unknown): string[] {
  return (((node as Record<string, unknown>) ?? {}).enum ?? []) as string[]
}

/** zod 一侧的 required：不可缺省（isOptional 为 false）的字段 */
function zodRequiredFromShape(shape: z.ZodRawShape): string[] {
  return Object.entries(shape)
    .filter(([, field]) => !(field as z.ZodTypeAny).isOptional())
    .map(([key]) => key)
}

function sorted(list: string[]): string[] {
  return [...list].sort()
}

describe('同源校验：解释回合（spec 5.2）', () => {
  it('JSON Schema 与 zod 的键集合、required 集合、枚举值一致，required 只剩 intent', () => {
    const shape = zodObjectShape(ConversationCliSchema)
    const json = jsonProperties(CONVERSATION_JSON_SCHEMA)
    expect(sorted(Object.keys(json))).toEqual(sorted(Object.keys(shape)))
    expect(sorted(jsonRequired(CONVERSATION_JSON_SCHEMA))).toEqual(
      sorted(zodRequiredFromShape(shape))
    )
    // spec 5.1：必填只含必需字段
    expect(jsonRequired(CONVERSATION_JSON_SCHEMA)).toEqual(['intent'])

    expect(sorted(jsonEnum(json.intent))).toEqual(sorted(zodEnumValues(shape.intent as z.ZodTypeAny)))
    // control 的 JSON 枚举里带 null（显式可空）；zod 一侧的枚举本体不含 null
    expect(sorted(jsonEnum(json.control).filter((value) => value !== null))).toEqual(
      sorted(zodEnumValues(shape.control as z.ZodTypeAny))
    )
  })

  it('回归夹具：两键与四键的回复形状都通过（12-18 的 DSH 形状与齐全形状）', () => {
    // 自拟的同形状内容，不把真实对话原文放进仓库
    const twoKeys = ConversationCliSchema.parse({ intent: 'chat', reply: '我在，目标可以直接说。' })
    expect(twoKeys.reply).toBe('我在，目标可以直接说。')
    expect(twoKeys.goalText).toBeUndefined()

    const fourKeys = ConversationCliSchema.parse({
      intent: 'control',
      reply: null,
      goalText: null,
      control: 'pause'
    })
    expect(fourKeys.control).toBe('pause')

    // 解析层仍然拒绝取值范围之外的内容
    expect(() => ConversationCliSchema.parse({ intent: 'chat', reply: 42 })).toThrow(z.ZodError)
    expect(() => ConversationCliSchema.parse({ intent: 'bogus' })).toThrow(z.ZodError)
  })
})

describe('同源校验：管理回合（spec 5.2）', () => {
  it('JSON Schema 与 zod 的键集合、required 集合一致；reply 可缺省；只读工具与数字声明的枚举值一致', () => {
    const shape = zodObjectShape(ManagerTurnWireSchema)
    const json = jsonProperties(MANAGER_TURN_JSON_SCHEMA)
    expect(sorted(Object.keys(json))).toEqual(sorted(Object.keys(shape)))
    // spec 5.1：reply 改为可缺省，required 为空
    expect(sorted(jsonRequired(MANAGER_TURN_JSON_SCHEMA))).toEqual(
      sorted(zodRequiredFromShape(shape))
    )
    expect(jsonRequired(MANAGER_TURN_JSON_SCHEMA)).toEqual([])

    // 只读工具取值：宿主校验与提示词是同一份（MANAGER_READ_TOOL_IDS）
    const readsItems = ((json.reads as Record<string, unknown>).items as Record<string, unknown>)
      .properties as Record<string, unknown>
    expect(sorted(jsonEnum(readsItems.tool))).toEqual(
      sorted(zodEnumValues(zodObjectShape(ManagerReadCallSchema).tool))
    )
    // 数字声明的 kind 取值：信封层先按 unknown[] 接收，逐条归一时的权威定义在这里比对
    const claimsItems = ((json.claims as Record<string, unknown>).items as Record<string, unknown>)
      .properties as Record<string, unknown>
    expect(sorted(jsonEnum(claimsItems.kind))).toEqual(
      sorted(zodEnumValues(zodObjectShape(ManagerNumberClaimSchema).kind))
    )
  })
})

// ==================== 修复模块（spec 5.3 / 5.4 / 5.5） ====================

describe('collectRepairIssues（spec 5.3）', () => {
  it('整理 zod issues 的字段路径与原因，最多五条', () => {
    const schema = z.object({ a: z.string(), b: z.string(), c: z.string() }).strict()
    const error = schema.safeParse({ a: 1, b: 2, c: 3, extra: true }).error
    expect(error).toBeInstanceOf(z.ZodError)
    const issues = collectRepairIssues(error)
    expect(issues.length).toBeLessThanOrEqual(MAX_REPAIR_ISSUES)
    expect(issues[0]).toMatchObject({ path: 'a', message: expect.any(String) })
    expect(firstIssuePath(issues)).toBe('a')
  })

  it('整理 cli-runner 挂在 error.issues 上的清单（invalid_json 无字段路径）', () => {
    const error = new StructuredCliJsonError('Failed to extract valid JSON')
    Object.assign(error, {
      issues: [{ code: 'invalid_json', path: [], message: 'bad payload' }]
    })
    const issues = collectRepairIssues(error)
    expect(issues).toEqual([{ path: '', message: 'bad payload', code: 'invalid_json' }])
    expect(firstIssuePath(issues)).toBeNull()
  })

  it('没有 issues 的普通错误整理为空列表', () => {
    expect(collectRepairIssues(new Error('CLI runtime timed out'))).toEqual([])
    expect(collectRepairIssues('文本错误')).toEqual([])
  })

  it('可修复的只有取不出 JSON 与 zod 校验不过；超时与普通报错不算', () => {
    expect(isFormatRepairableError(new z.ZodError([]))).toBe(true)
    expect(isFormatRepairableError(new StructuredCliJsonError('not json'))).toBe(true)
    expect(isFormatRepairableError(new Error('CLI runtime "cli_codex" timed out'))).toBe(false)
  })
})

describe('buildRepairPrompt（spec 5.3）', () => {
  const original = '【输出约定】只返回一个 JSON 对象'

  it('带上原提示词、不合格的字段和原因、只返回修正后 JSON 的要求', () => {
    const prompt = buildRepairPrompt(original, [
      { path: 'goalText', message: 'Required' },
      { path: 'actions.0.actionId', message: 'Expected string' }
    ])
    expect(prompt).toContain(original)
    expect(prompt).toContain('你上一次的回复程序读不了')
    expect(prompt).toContain('- goalText：Required')
    expect(prompt).toContain('- actions.0.actionId：Expected string')
    expect(prompt.slice(prompt.indexOf('【格式修复】'))).toMatch(/只返回[^。\n]*JSON 对象/)
  })

  it('最多列五条；附上一次回复时截到 12000 字符以内', () => {
    const many = Array.from({ length: 8 }, (_, index) => ({
      path: `field${index}`,
      message: `原因${index}`
    }))
    const prompt = buildRepairPrompt(original, many)
    expect(prompt).toContain('field4：原因4')
    expect(prompt).not.toContain('field5：原因5')

    const long = 'x'.repeat(15_000)
    const withOutput = buildRepairPrompt(original, many, long)
    expect(withOutput).toContain('已截断至 12000 字符')
    expect(withOutput.length).toBeLessThan(original.length + 14_000)
  })
})

describe('buildSessionRepairPrompt（会话上下文注入规格 §5.4）', () => {
  const issues = [
    { path: 'reply', message: 'Expected string, received number' },
    { path: '', message: '顶层不合格' }
  ]

  it('只给修复说明本身：不带原提示词，含不合格项并限制为单个 JSON 对象', () => {
    const prompt = buildSessionRepairPrompt(issues)
    expect(prompt.startsWith('【格式修复】你上一次的回复程序读不了：')).toBe(true)
    expect(prompt).toContain('- reply：Expected string, received number')
    expect(prompt).toContain('- (整体)：顶层不合格')
    expect(prompt).toMatch(/只返回[^。\n]*JSON 对象/)
    expect(prompt).toContain('不要 Markdown')
    expect(prompt).toContain('不要 JSON 之外')
    expect(prompt).not.toContain('【输出约定】')
  })

  it('与既有 buildRepairPrompt 的修复说明部分逐字一致；附上一次原文时截到 12000 字符以内', () => {
    const many = Array.from({ length: 8 }, (_, index) => ({
      path: `field${index}`,
      message: `原因${index}`
    }))
    const original = '【输出约定】只返回一个 JSON 对象'
    const long = 'x'.repeat(15_000)
    expect(buildSessionRepairPrompt(many, long)).toBe(buildRepairPrompt(original, many, long).slice(original.length + 2))
    expect(buildSessionRepairPrompt(many)).toBe(buildRepairPrompt(original, many).slice(original.length + 2))
    const bounded = buildSessionRepairPrompt(many, long)
    expect(bounded).toContain('已截断至 12000 字符')
    expect(bounded.length).toBeLessThan(14_000)
  })
})

describe('invalid JSON repair diagnostics', () => {
  it('pinpoints malformed nested action JSON without changing the proposal', () => {
    const raw = '{"reply":"待宿主确认","actions":[{"actionId":"a","action":{"kind":"propose_plan","payload":{"items":[]}}]}'
    const prompt = buildSessionRepairPrompt([{ path: '', code: 'invalid_json', message: 'JSON invalid' }], raw)
    expect(prompt).toContain('本机 JSON.parse 语法诊断')
    expect(prompt).toContain('原回复最后 80 字符')
    expect(prompt).toContain('不要增加、删减或重新规划动作')
    expect(prompt).toContain(raw)
  })
})
describe('失败文案与修复标记（spec 5.4）', () => {
  it('没修复过说出第一处不合格的字段；取不出 JSON 说不是 JSON', () => {
    expect(formatFailureText([{ path: 'goalText', message: 'Required' }], false)).toBe(
      '返回的内容里 goalText 一项不合格'
    )
    expect(
      formatFailureText([{ path: '', message: 'bad payload', code: 'invalid_json' }], false)
    ).toBe('返回的内容不是 JSON')
    expect(formatFailureText([], false)).toBe('返回的内容不符合约定格式')
  })

  it('修复过仍不对带上「让它改了一次仍不对」', () => {
    expect(formatFailureText([{ path: 'goalText', message: 'Required' }], true)).toBe(
      '返回的内容里 goalText 一项不合格，让它改了一次仍不对'
    )
    expect(
      formatFailureText([{ path: '', message: 'still bad', code: 'invalid_json' }], true)
    ).toBe('返回的内容不是 JSON，让它改了一次仍不对')
  })

  it('StructuredFormatError 带两轮 issues、最后一次的原始输出与修复标记', () => {
    const error = new StructuredFormatError({
      latestIssues: [{ path: 'reply', message: 'Expected string' }],
      earlierIssues: [{ path: 'goalText', message: 'Required' }],
      rawOutput: 'x'.repeat(15_000)
    })
    expect(error.repairedOnce).toBe(true)
    expect(error.userText).toBe('返回的内容里 reply 一项不合格，让它改了一次仍不对')
    expect(error.issues.map((issue) => issue.path)).toEqual(['goalText', 'reply'])
    expect(error.rawOutput).toHaveLength(12_000)
    expect(error.rawOutputTruncated).toBe(true)
  })

  it('最后一次没有字段级问题时退回第一轮的第一处不合格', () => {
    const error = new StructuredFormatError({
      latestIssues: [],
      earlierIssues: [{ path: 'control', message: 'Required' }],
      rawOutput: '{}'
    })
    expect(error.userText).toBe('返回的内容里 control 一项不合格，让它改了一次仍不对')
  })
})

describe('结构化回合的日志行（spec 5.5）', () => {
  it('一行记录模式、提取、字段路径、修复与结果；只记路径不记内容', () => {
    const line = structuredTurnLogLine({
      phase: 'interpret',
      extracted: false,
      issuePaths: ['goalText', 'reply'],
      repaired: true,
      result: 'ok'
    })
    expect(line).toContain('[structured-turn]')
    expect(line).toContain('phase=interpret')
    expect(line).toContain('extracted=false')
    expect(line).toContain('issues=goalText,reply')
    expect(line).toContain('repaired=true')
    expect(line).toContain('result=ok')

    const okLine = structuredTurnLogLine({
      phase: 'manager_turn',
      extracted: true,
      issuePaths: [],
      repaired: false,
      result: 'ok'
    })
    expect(okLine).toContain('issues=(none)')
    expect(okLine).toContain('repaired=false')
  })
})
