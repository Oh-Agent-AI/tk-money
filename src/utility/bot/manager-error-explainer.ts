/**
 * 管家事件错误解释器（V1.5「CEO 看得懂的错误」）。
 *
 * 暂停卡以前把引擎报错原文直接给 CEO 看（例如 DEEPSEEK_API_KEY、「缺少必填字段 summary 和 body」），
 * 第一眼看不出「出了什么事、该做什么」。这里按错误文本特征归到少数几类，给一句人话与可操作建议；
 * 原文一个字不改、不脱敏（脱敏另有机制），只是降级为「技术细节（排查用）」。
 *
 * 纯函数：不读库、不读时钟；同样的输入逐字相同。
 */

/** 宿主自己写的中文说明本来就是给人看的（「费用授权已撤销」「CLI 超时」），不要再套一层翻译。 */
const MIN_CHINESE_CHARS_FOR_VERBATIM = 2

/** 技术原文超过这个长度就截断；CEO 卡片与排查场景都不需要整段堆栈。 */
const DETAIL_MAX_CHARS = 300

export interface ExplainedManagerError {
  /** 给 CEO 看的一句话 */
  summary: string
  /** 可操作的建议；没有为 null */
  hint: string | null
  /** 需要保留给排查的原文；不需要为 null */
  detail: string | null
}

const SUMMARY_EMPTY = '自动处理失败'
const SUMMARY_UNRECOGNIZED = '自动处理失败（引擎返回了无法识别的错误）'
const SUMMARY_AUTH = '管家引擎缺少登录授权或密钥'
const HINT_AUTH = '到设置里给这个引擎重新登录，或给管家换一个引擎'
const SUMMARY_QUOTA = '管家引擎的额度用完了'
const HINT_QUOTA = '等额度恢复，或给管家换一个引擎'
const SUMMARY_TIMEOUT = '管家引擎响应超时'
const HINT_TIMEOUT = '可以在项目设置里重试'
const SUMMARY_RUNTIME = '管家引擎当前不可用'
const HINT_RUNTIME = '到设置里检查这个引擎的安装与验证状态'
const SUMMARY_FORMAT = '管家引擎返回的内容不符合宿主约定的格式'
const HINT_FORMAT = '这是引擎输出与宿主约定不匹配，不是你的操作问题。可以在项目设置里重试；仍失败就给管家换一个引擎'

/** 「缺少必填字段」单独提到最前：真机上见到的引擎格式错误就是它。 */
const MISSING_FIELD_MARK = '缺少必填字段'

/**
 * 关键词命中时对原文与关键词做同样的归一：小写、下划线与连字符当空格。
 * 引擎报错的写法不统一（DEEPSEEK_API_KEY、missing_auth、rate-limit），只按字面匹配会漏掉大部分真机原文。
 */
function normalizeForMatch(text: string): string {
  return text.toLowerCase().replace(/[_-]+/g, ' ')
}

function matchesAny(normalized: string, keywords: readonly string[]): boolean {
  return keywords.some((keyword) => {
    const needle = normalizeForMatch(keyword)
    // 状态码只在作为独立数字出现时才算：「HTTP 401」是登录问题，「14290 tokens」「request 14031」不是
    if (/^\d+$/.test(needle)) return new RegExp(`(^|[^0-9])${needle}([^0-9]|$)`).test(normalized)
    return normalized.includes(needle)
  })
}

const AUTH_KEYWORDS = [
  'api key',
  'no api key',
  'unauthorized',
  '401',
  '403',
  'not logged in',
  'login required',
  'missing_auth',
  'token expired'
] as const

const QUOTA_KEYWORDS = ['quota', 'rate limit', '429', 'usage limit', 'billing', 'credit'] as const

const TIMEOUT_KEYWORDS = ['timeout', 'timed out', 'ETIMEDOUT'] as const

const RUNTIME_KEYWORDS = ['RUNTIME_', 'ENOENT', 'not found', 'no such file', 'executable', 'runtime'] as const

const FORMAT_KEYWORDS = ['schema', 'json', 'parse', 'unexpected token', 'invalid_type', 'required field', 'validation'] as const

function countChineseChars(text: string): number {
  const matches = text.match(/[\u4e00-\u9fff]/g)
  return matches ? matches.length : 0
}

/** 按字符（而不是 UTF-16 码元）截断，避免把代理对字符截成半截；截断时补省略号标记。 */
function truncate(text: string, maxChars: number): string {
  const chars = [...text]
  if (chars.length <= maxChars) return text
  return `${chars.slice(0, maxChars).join('')}…`
}

export function explainManagerError(raw: string | null | undefined): ExplainedManagerError {
  if (raw == null || raw.trim() === '') {
    // 数据库里 lastError 为空说明失败原因没有记录下来；与卡片旧文案的兜底一致
    return { summary: SUMMARY_EMPTY, hint: null, detail: null }
  }
  if (raw.includes(MISSING_FIELD_MARK)) {
    return { summary: SUMMARY_FORMAT, hint: HINT_FORMAT, detail: truncate(raw, DETAIL_MAX_CHARS) }
  }
  if (countChineseChars(raw) >= MIN_CHINESE_CHARS_FOR_VERBATIM) {
    return { summary: truncate(raw, DETAIL_MAX_CHARS), hint: null, detail: null }
  }
  const normalized = normalizeForMatch(raw)
  // 命中顺序即给人看的优先级：先告诉 CEO 是授权/额度这类能自己解决的问题，再谈引擎与格式
  if (matchesAny(normalized, AUTH_KEYWORDS)) {
    return { summary: SUMMARY_AUTH, hint: HINT_AUTH, detail: truncate(raw, DETAIL_MAX_CHARS) }
  }
  if (matchesAny(normalized, QUOTA_KEYWORDS)) {
    return { summary: SUMMARY_QUOTA, hint: HINT_QUOTA, detail: truncate(raw, DETAIL_MAX_CHARS) }
  }
  if (matchesAny(normalized, TIMEOUT_KEYWORDS)) {
    return { summary: SUMMARY_TIMEOUT, hint: HINT_TIMEOUT, detail: truncate(raw, DETAIL_MAX_CHARS) }
  }
  if (matchesAny(normalized, RUNTIME_KEYWORDS)) {
    return { summary: SUMMARY_RUNTIME, hint: HINT_RUNTIME, detail: truncate(raw, DETAIL_MAX_CHARS) }
  }
  if (matchesAny(normalized, FORMAT_KEYWORDS)) {
    return { summary: SUMMARY_FORMAT, hint: HINT_FORMAT, detail: truncate(raw, DETAIL_MAX_CHARS) }
  }
  return { summary: SUMMARY_UNRECOGNIZED, hint: null, detail: truncate(raw, DETAIL_MAX_CHARS) }
}
