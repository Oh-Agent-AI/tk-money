/**
 * Kit 输出的可执行检查（TK-Money V1.5 · 05D D1，Manager 与 Workflow 产品集成规格 §3.2）。
 *
 * Kit 契约里的 Schema 只是一个类型名；宿主要有能真正跑的校验，才算「可执行的结构校验」：
 * 标量端口按类型名核对，必需的文本输出再核对非空、可读与长度，目录登记的具名检查
 * （例如引用必须能在输入材料里找到）也在同一条路径上执行。内容是否可信不在这里判断，由人工验收。
 * 只有纯函数：不做 I/O、不含领域判断、不出现任何 Runtime 的名字。
 */
import { isScalarSchema } from '../../shared/workflow/kit-contract'

export const MAX_TEXT_OUTPUT_BYTES = 64 * 1024

/** 引用片段的最短长度：更短的片段几乎能在任何材料里碰巧找到，不能证明来源留存。 */
const MIN_QUOTE_LENGTH = 8
/** 最长长度：一个落单的左引号不能把整份文档吞成一段「引用」。 */
const MAX_QUOTE_LENGTH = 400

export interface OutputCheckContext {
  /** 本次运行的 Kit 输入（端口名 → 值），供跨输出的检查使用。 */
  readonly inputs: Readonly<Record<string, unknown>>
}

/** 返回 null 表示通过，否则返回不通过的原因。 */
export type OutputCheckRun = (value: unknown, context: OutputCheckContext) => string | null

export interface OutputCheckSpec {
  readonly label: string
  readonly run: OutputCheckRun
}

const encoder = new TextEncoder()

function byteLength(text: string): number {
  return encoder.encode(text).length
}

function describe(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return '列表'
  return typeof value === 'object' ? '对象' : `${typeof value}「${String(value).slice(0, 40)}」`
}

function matchesScalar(schema: string, value: unknown): boolean {
  switch (schema) {
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'positiveInteger':
      return typeof value === 'number' && Number.isInteger(value) && value > 0
    case 'boolean':
      return typeof value === 'boolean'
    default:
      return false
  }
}

function asText(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

/** 去掉全部空白后比较：报告重排了换行与缩进，或材料本身带换行，都不应让逐字引用失败。 */
function normalize(text: string): string {
  return text.replace(/\s+/g, '')
}

/**
 * 成对引号里足够长的片段；没有成对引号的行内标记不算引用。
 * 弯引号与直角引号可以跨行（材料本身带换行）；直双引号不跨行，免得把英寸号或代码引号当成引用。
 */
const QUOTE_PATTERN = new RegExp(
  `[「『“]([^「」『』“”]{${MIN_QUOTE_LENGTH},${MAX_QUOTE_LENGTH}})[」』”]|"([^"\n]{${MIN_QUOTE_LENGTH},${MAX_QUOTE_LENGTH}})"`,
  'g'
)

function quotedSpans(text: string): string[] {
  const spans: string[] = []
  for (const match of text.matchAll(QUOTE_PATTERN)) {
    const span = match[1] ?? match[2]
    if (span) spans.push(span)
  }
  return spans
}

function unreadableReason(text: string): string | null {
  if (text.includes('\u0000')) return '正文含有 NUL 字节，不是可读文档'
  let control = 0
  let replacement = 0
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) control += 1
    else if (code === 0xfffd) replacement += 1
  }
  const share = (count: number): string => (text.length === 0 ? '0' : ((count / text.length) * 100).toFixed(1))
  if (text.length > 0 && control / text.length > 0.05) {
    return `控制字符占 ${share(control)}%，不是可读文档`
  }
  if (text.length > 0 && replacement / text.length > 0.1) {
    return `乱码替换字符占 ${share(replacement)}%，不是可读文档`
  }
  return null
}

/** 已登记的具名检查。标量类型检查按 `scalar.<Schema>` 动态生成，不在这张表里。 */
const NAMED_CHECKS: Readonly<Record<string, OutputCheckSpec>> = {
  'text.non_empty': {
    label: '非空',
    run: (value) => {
      const text = asText(value)
      if (text === null) return `不是文本：${describe(value)}`
      return text.trim().length > 0 ? null : '正文为空或只有空白'
    }
  },
  'text.readable': {
    label: '可读文本',
    run: (value) => {
      const text = asText(value)
      if (text === null) return `不是文本：${describe(value)}`
      return unreadableReason(text)
    }
  },
  'text.bounded': {
    label: `长度不超过 ${MAX_TEXT_OUTPUT_BYTES / 1024} KiB`,
    run: (value) => {
      const text = asText(value)
      if (text === null) return `不是文本：${describe(value)}`
      const size = byteLength(text)
      return size > MAX_TEXT_OUTPUT_BYTES ? `正文 ${size} 字节，超过上限 ${MAX_TEXT_OUTPUT_BYTES} 字节` : null
    }
  },
  'quotes.in_inputs': {
    label: '引用能在输入材料中找到',
    run: (value, context) => {
      const text = asText(value)
      if (text === null) return `不是文本：${describe(value)}`
      const spans = quotedSpans(text)
      if (spans.length === 0) return '没有用成对引号保留出处的引用片段'
      const materials = Object.values(context.inputs)
        .filter((input): input is string => typeof input === 'string')
        .map(normalize)
      if (materials.length === 0) return '本次运行没有文本输入，无法核对引用'
      const found = spans.filter((span) =>
        materials.some((material) => material.includes(normalize(span)))
      )
      return found.length > 0
        ? null
        : `${spans.length} 处引用在输入材料里都找不到原文，来源没有留存`
    }
  }
}

function scalarCheck(schema: string): OutputCheckSpec {
  return {
    label: `类型为 ${schema}`,
    run: (value) => (matchesScalar(schema, value) ? null : `端口声明为 ${schema}，收到${describe(value)}`)
  }
}

/** 标量端口的类型检查 ID；非标量端口没有可执行的结构校验。 */
export function scalarCheckId(schema: string): string | null {
  return isScalarSchema(schema) ? `scalar.${schema}` : null
}

export function outputCheckSpec(id: string): OutputCheckSpec | null {
  if (id.startsWith('scalar.')) {
    const schema = id.slice('scalar.'.length)
    return isScalarSchema(schema) ? scalarCheck(schema) : null
  }
  return NAMED_CHECKS[id] ?? null
}

/** 检查的展示名；没有实现的检查返回 null，目录据此把模板标为不可用。 */
export function outputCheckLabel(id: string): string | null {
  return outputCheckSpec(id)?.label ?? null
}

export interface OutputCheckResult {
  readonly passed: boolean
  readonly failures: ReadonlyArray<{ readonly check: string; readonly reason: string }>
}

/**
 * 按登记顺序执行检查。没有实现的检查按不通过处理，不能因为登记写错就跳过核对。
 * 清单为空视为通过（调用方负责只为需要检查的输出登记检查）。
 */
export function runOutputChecks(
  checkIds: readonly string[],
  value: unknown,
  context: OutputCheckContext
): OutputCheckResult {
  const failures: Array<{ check: string; reason: string }> = []
  for (const check of checkIds) {
    const spec = outputCheckSpec(check)
    if (!spec) {
      failures.push({ check, reason: `检查「${check}」没有实现，宿主不能放行未核对的输出` })
      continue
    }
    const reason = spec.run(value, context)
    if (reason !== null) failures.push({ check, reason })
  }
  return { passed: failures.length === 0, failures }
}
