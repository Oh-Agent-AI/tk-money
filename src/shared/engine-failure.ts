/**
 * 跨层引擎失败事实（V0.2 P2，§5 原则 2/4/5）。
 *
 * 纯 TS：不 import utility/main/renderer，也不读库或时钟副作用（仅 rate_limited 的 ISO retry-after 换算用 Date.now）。
 * 错误挂接使用不可枚举的 `failure` 属性，保留原 Error 的 name（AbortError / ZodError / StructuredCliJsonError 等）、
 * message、prototype 与 cause 链。
 */

export const ENGINE_FAILURE_KINDS = [
  'schema_incompatible',
  'rate_limited',
  'engine_not_installed',
  'engine_unavailable',
  'quota_exhausted',
  'auth_required',
  'permission_denied',
  'model_unavailable',
  'agent_execution_failed',
  'result_unknown',
  'timeout',
  'cancelled',
  'unknown'
] as const

export type EngineFailureKind = (typeof ENGINE_FAILURE_KINDS)[number]

export interface EngineFailure {
  runtime: string | null
  kind: EngineFailureKind
  code?: string | null
  retryable: boolean
  retryAfterMs?: number | null
  message: string
  raw?: string | null
  source: string
}

/** 事件 payload / 读工具携带的可序列化摘要（不含长堆栈）。 */
export interface EngineFailureSummary {
  runtime: string | null
  kind: EngineFailureKind
  code?: string | null
  retryable: boolean
  message: string
  retryAfterMs?: number | null
}

export function toEngineFailureSummary(failure: EngineFailure): EngineFailureSummary {
  return {
    runtime: failure.runtime,
    kind: failure.kind,
    code: failure.code ?? null,
    retryable: failure.retryable,
    message: failure.message.length > 600 ? `${failure.message.slice(0, 600)}…` : failure.message,
    ...(failure.retryAfterMs != null ? { retryAfterMs: failure.retryAfterMs } : {})
  }
}

// ==================== 结构化事实读取（原 manager-failure-facts.ts 移入 shared 共享） ====================

export interface ManagerFailureFacts {
  /** 明确的 HTTP 响应状态（100..599）。 */
  httpStatus?: number
  /** 异常类型名（例如 UnauthorizedError、TimeoutError）。 */
  errorName?: string
  /** 异常的业务错误码（例如 ETIMEDOUT、AUTH_EXPIRED）。 */
  errorCode?: string
  /** 异常链上出现过的 message（仅用于无结构化事实时的文案兜底）。 */
  messages: string[]
}

function asHttpStatus(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) return value
  if (typeof value === 'string' && /^[1-5]\d{2}$/.test(value.trim())) return Number(value.trim())
  return undefined
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

/**
 * 从异常对象（含 cause / response 链）读取结构化的状态、类型与错误码。
 * 顶层字段优先；遇到循环引用或过深嵌套停止，避免不可信异常对象拖垮分类。
 */
export function readManagerFailureFacts(error: unknown): ManagerFailureFacts {
  const facts: ManagerFailureFacts = { messages: [] }
  const seen = new Set<unknown>()

  const visit = (value: unknown, depth: number): void => {
    if (depth > 4 || value === null || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    const record = value as Record<string, unknown>
    if (typeof record.message === 'string' && record.message.trim() !== '') {
      facts.messages.push(record.message)
    }

    if (facts.httpStatus === undefined) {
      for (const key of ['httpStatus', 'httpStatusCode', 'statusCode', 'status']) {
        const status = asHttpStatus(record[key])
        if (status !== undefined) {
          facts.httpStatus = status
          break
        }
      }
    }

    if (facts.errorName === undefined) {
      for (const key of ['errorName', 'name', 'type']) {
        const name = typeof record[key] === 'string' ? (record[key] as string).trim() : ''
        if (name !== '' && name !== 'Error') {
          facts.errorName = name
          break
        }
      }
    }

    if (facts.errorCode === undefined) {
      for (const key of ['errorCode', 'code']) {
        const code = asNonEmptyString(record[key])
        if (code !== undefined) {
          facts.errorCode = code
          break
        }
      }
    }

    visit(record.cause, depth + 1)
    visit(record.response, depth + 1)
  }

  visit(error, 0)
  return facts
}

// ==================== 挂接与读取 ====================

const ATTACHED_FAILURE_KEY = 'failure'
const ENGINE_FAILURE_KIND_SET: ReadonlySet<string> = new Set(ENGINE_FAILURE_KINDS)

function isEngineFailureShape(value: unknown): value is EngineFailure {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    typeof record.kind === 'string' &&
    ENGINE_FAILURE_KIND_SET.has(record.kind) &&
    typeof record.message === 'string' &&
    typeof record.retryable === 'boolean'
  )
}

export function attachEngineFailure<T>(error: T, failure: EngineFailure): T {
  if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
    try {
      Object.defineProperty(error, ATTACHED_FAILURE_KEY, {
        value: failure,
        writable: true,
        configurable: true,
        enumerable: false
      })
    } catch {
      // 冻结或只读异常对象不强改；message 仍由分类器兜底识别
    }
  }
  return error
}

/** 沿 cause 链读取已挂接的 failure（带环保护与深度上限）。 */
export function readAttachedEngineFailure(error: unknown): EngineFailure | null {
  const seen = new Set<unknown>()
  let current: unknown = error
  for (let depth = 0; depth < 8 && current !== null && typeof current === 'object'; depth += 1) {
    if (seen.has(current)) break
    seen.add(current)
    const record = current as Record<string, unknown>
    if (isEngineFailureShape(record[ATTACHED_FAILURE_KEY])) return record[ATTACHED_FAILURE_KEY]
    current = record.cause
  }
  return null
}

export class EngineFailureError extends Error {
  readonly failure: EngineFailure
  constructor(failure: EngineFailure) {
    super(failure.message)
    this.name = 'EngineFailureError'
    this.failure = failure
  }
}

/**
 * 若 error 链上还没有 attached failure，则按 input 分类并挂接（保留原 Error 引用/name/message）。
 * 返回最终生效的 EngineFailure。
 */
export function ensureEngineFailureAttached(
  error: unknown,
  input: Omit<ClassifyEngineFailureInput, 'error'> = {}
): EngineFailure {
  const existing = readAttachedEngineFailure(error)
  if (existing) return existing
  const failure = classifyEngineFailure({ ...input, error })
  if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
    attachEngineFailure(error, failure)
  }
  return failure
}

// ==================== Auth 文本/类型判定（与 manager-events 共用同一套精细规则） ====================

export const AUTH_FAILURE_TEXT_PATTERN =
  /登录|log[ -]?in\b|认证|鉴权|\bauth(?:entication|orization|n|z)?\b|\boauth2?\b|credential|unauthori[sz]ed|unauthenticated|forbidden|(?:authentication|authorization)[\s_-]+(?:failed|failure|fails|error|expired|required|denied|invalid)|(?:invalid|expired|missing|bad|rejected|revoked)[\s_-]+(?:api[\s_-]?key|token|credentials?)|(?:api[\s_-]?key|token|credentials?)[\s_-]+(?:expired|invalid|missing|rejected|revoked)|(?:凭证|令牌|密钥)(?:失效|过期|无效|错误)/i

export const HTTP_AUTH_STATUS_PATTERNS: readonly RegExp[] = [
  /(?:\bhttp(?:\/\d(?:\.\d+)?)?(?:\s+(?:error|status))?(?:[\s_-]*code)?|\b(?:status|response)(?:\s+status)?(?:[\s_-]*code)?|\berror(?:[\s_-]*code)?|\bapi\s+error|状态码|状态|错误码|返回码|响应码|响应|返回)[\s"'“”:：=#-]*(?:401|403)\b(?!\s*(?:ms|msec|milliseconds?|毫秒|sec(?:onds?)?|s\b|秒))/i,
  /\b401\b[^\n]{0,24}\b(?:unauthori[sz]ed|unauthenticated)\b/i,
  /\b403\b[^\n]{0,24}\bforbidden\b/i,
  /\b(?:unauthori[sz]ed|unauthenticated)\b[^\n]{0,24}\b401\b/i,
  /\bforbidden\b[^\n]{0,24}\b403\b/i
]

export const AUTH_FAILURE_TYPE_TOKENS: ReadonlySet<string> = new Set([
  'auth',
  'authentication',
  'authorization',
  'authenticationerror',
  'authorizationerror',
  'authenticationfailed',
  'authorizationfailed',
  'authenticationfailure',
  'authorizationfailure',
  'authfailed',
  'authfailure',
  'autherror',
  'authexpired',
  'authenticationexpired',
  'authorizationexpired',
  'unauthorized',
  'unauthorizederror',
  'unauthenticated',
  'unauthenticatederror',
  'forbidden',
  'forbiddenerror',
  'tokenexpired',
  'tokenexpirederror',
  'expiredtoken',
  'invalidtoken',
  'invalidtokenerror',
  'invalidcredentials',
  'invalidcredentialserror',
  'credentialsexpired',
  'invalidapikey',
  'apikeyinvalid',
  'loginfailed',
  'loginrequired',
  'sessionexpired',
  'notauthenticated',
  'missingcredentials',
  '401',
  '403',
  'http401',
  'http403',
  'status401',
  'status403'
])

export const TRANSIENT_FAILURE_TYPE_TOKENS: ReadonlySet<string> = new Set([
  'timeout',
  'timeouterror',
  'requesttimeout',
  'requesttimeouterror',
  'connecttimeout',
  'connecttimeouterror',
  'aborterror',
  'networkerror',
  'fetcherror',
  'connectionerror',
  'etimedout',
  'esockettimedout',
  'econnreset',
  'econnrefused',
  'econnaborted',
  'enotfound',
  'eaiagain',
  'ehostunreach',
  'enetunreach',
  'epipe',
  'underrconnecttimeout',
  'underrheaderstimeout',
  'underrbodytimeout',
  'underrsocket',
  'errsocketconnectiontimeout'
])

export function normalizedFailureToken(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '')
}

/** 裸 forbidden（非 401）在分类器里归 permission_denied；manager-events 回合 manual 决策仍用完整 token 集。 */
const BARE_FORBIDDEN_TOKENS: ReadonlySet<string> = new Set(['forbidden', 'forbiddenerror', '403', 'http403', 'status403'])

const ENGINE_AUTH_TEXT_PATTERN = new RegExp(
  AUTH_FAILURE_TEXT_PATTERN.source.replace('|forbidden', ''),
  'i'
)

const HTTP_401_TEXT_PATTERNS: readonly RegExp[] = [
  /(?:\bhttp(?:\/\d(?:\.\d+)?)?(?:\s+(?:error|status))?(?:[\s_-]*code)?|\b(?:status|response)(?:\s+status)?(?:[\s_-]*code)?|\berror(?:[\s_-]*code)?|状态码|错误码|返回码)[\s"'“”:：=#-]*401\b(?!\s*(?:ms|msec|milliseconds?|毫秒|sec(?:onds?)?|s\b|秒))/i,
  /\b401\b[^\n]{0,24}\b(?:unauthori[sz]ed|unauthenticated)\b/i,
  /\b(?:unauthori[sz]ed|unauthenticated)\b[^\n]{0,24}\b401\b/i
]

function isEngineAuthText(text: string): boolean {
  return ENGINE_AUTH_TEXT_PATTERN.test(text) || HTTP_401_TEXT_PATTERNS.some((pattern) => pattern.test(text))
}

function isAuthSpecificFor403(text: string): boolean {
  return (
    isEngineAuthText(text) ||
    /unauthori[sz]ed|unauthenticated|invalid[\s_-]+(?:api[\s_-]?key|token|credential)|token[\s_-]+expired|登录|未登录|认证|鉴权|凭据|密钥/i.test(
      text
    )
  )
}

// ==================== Per-runtime 特异 matcher 表（供 P1 RuntimeInteractionSpec.errorMatchers 复用） ====================

export interface RuntimeErrorMatcher {
  kind: EngineFailureKind
  pattern: RegExp
}

/**
 * 各引擎特有报错文案的结构化 matcher 表；classifyEngineFailure 在各 kind 的通用规则前合并本表匹配。
 * 注意只写引擎/提供商特异文案，通用规则放下方 GENERIC_PATTERNS，避免重复与顺序漂移。
 */
export const RUNTIME_ERROR_MATCHERS: Readonly<Record<string, readonly RuntimeErrorMatcher[]>> = {
  cli_codex: [
    { kind: 'quota_exhausted', pattern: /Codex 账号额度已用完/i },
    { kind: 'auth_required', pattern: /codex login|登录凭据已失效|your access token could not be refreshed|could not parse your authentication token|refresh_token_reused/i },
    { kind: 'schema_incompatible', pattern: /Invalid schema(?:\s+for\s+response_format)?|response_format[^\n]{0,120}(?:schema|strict)|(?:schema|strict)[^\n]{0,80}response_format/i }
  ],
  cli_dsh: [
    { kind: 'auth_required', pattern: /DEEPSEEK_API_KEY|DeepSeek API key|deepseek[^\n]{0,30}(?:missing key|未配置密钥|缺少密钥)/i },
    { kind: 'engine_unavailable', pattern: /DEEPSEEK_BASE_URL|DeepSeek[^\n]{0,30}base[\s_-]?url|DSH[^\n]{0,30}(?:路由失败|路由未配置|route[^\n]{0,20}(?:failed|not configured))/i }
  ],
  cli_zcode: [
    { kind: 'model_unavailable', pattern: /LLM not set|Provider Registry[^\n]{0,60}(?:model|模型)|Select a model before sending a message/i },
    { kind: 'engine_unavailable', pattern: /无法定位 CLI ZCode Built-in Provider Config|ZCode Built-in 与 Personal Provider Config 路径必须同时提供/i }
  ],
  cli_agy: [
    { kind: 'quota_exhausted', pattern: /Individual quota reached|upgrade your subscription to increase your limits/i }
  ],
  cli_claude: [
    { kind: 'rate_limited', pattern: /\brate_limit_error\b|\b529\b[^\n]{0,20}\boverloaded_error\b/i },
    { kind: 'auth_required', pattern: /\bauthentication_error\b|invalid x-api-key|Please run \/login/i },
    { kind: 'model_unavailable', pattern: /model_not_found_error|could not find the model/i }
  ],
  cli_kimi: [
    { kind: 'model_unavailable', pattern: /LLM not set/i },
    { kind: 'auth_required', pattern: /Moonshot API key|kimi login/i }
  ]
}

function matchesRuntimeRule(
  runtime: string | null | undefined,
  kind: EngineFailureKind,
  text: string
): boolean {
  if (!runtime) return false
  const rules = RUNTIME_ERROR_MATCHERS[runtime]
  if (!rules) return false
  return rules.some((rule) => rule.kind === kind && rule.pattern.test(text))
}

// ==================== 通用模式与优先级分类 ====================

const GENERIC_PATTERNS = {
  resultUnknown: [
    /请求已发出但回执未确认|回执未确认，请先|结果待核对|结果不明|结果未知|结果未确认|结果尚未确认/i,
    /停止未确认|停止结果未确认|停止结果未核实|停止未核实|在途操作未结算/i,
    /\b(?:EXTERNAL_RESULT_UNKNOWN|BROWSER_ACTION_OUTCOME_UNKNOWN|DISPATCH_RECEIPT_UNKNOWN|STOP_UNVERIFIED|WORKER_STOP_RECONCILIATION_REQUIRED|RECEIPT_UNKNOWN)\b/i,
    /\boutcome\s+(?:is\s+)?unknown\b|\bunknown\s+outcome\b/i
  ],
  cancel: [
    /\b(?:cancelled|canceled)\b|\bcancelled\s+by\s+user\b|\boperation\s+aborted\b|\baborted\s+before\s+start\b/i,
    /已取消|用户取消|手动取消|已中止/
  ],
  timeout: [
    /\btimed\s*out\b|\btimeout\b|ETIMEDOUT|ESOCKETTIMEDOUT|\bUND_ERR_\w*TIMEOUT\w*\b/i,
    /超时/
  ],
  schema: [
    /\binvalid_json_schema\b/i,
    /\bZodError\b|\binvalid_type\b|\bStructuredCliJsonError\b/i,
    /Failed to extract valid JSON|expected JSON payload|not valid JSON|Unexpected token[^\n]{0,40}\bJSON\b|JSON\.parse/i,
    /\bInvalid schema\b|\bjson schema\b|\bJSON Schema\b|\bresponse_format\b[^\n]{0,80}\bschema\b|\bschema\b[^\n]{0,60}\bresponse_format\b/i,
    /缺少必填字段|missing\s+required\s+(?:field|property|parameter)s?|invalid_schema\b/i
  ],
  quota: [
    /You['’]ve hit your usage limit\b/i,
    /Individual quota reached|upgrade your subscription to increase your limits/i,
    /\binsufficient_quota\b|\binsufficient\s+quota\b|exceeded\s+your\s+current\s+quota|\bquota_exceeded\b|\bquota\s+exceeded\b/i,
    /\busage\s+limit\b|\bbilling\s+hard\s+limit\b|hard\s+limit\s+reached|\bbilling_hard_limit\b/i,
    /额度已用完|额度耗尽|额度不足|配额已用尽|配额耗尽|配额不足|超出配额|用量已达上限/i,
    /余额不足|insufficient\s+balance|out\s+of\s+credits|no\s+credits\s+remaining|credit\s+balance\s+(?:is\s+)?(?:too\s+low|insufficient|exhausted)/i
  ],
  rateLimited: [
    /\brate[\s_-]?limit(?:ed|ing)?\b|\brate_limit_error\b/i,
    /\btoo\s+many\s+requests\b|\btoo\s+many\s+concurrent\s+requests\b/i,
    /限流|请求过于频繁|请求太频繁/
  ],
  model: [
    /\bmodel[\s_-]?not[\s_-]?found\b|\bmodel\s+is\s+not\s+found\b|\bmodel_not_found_error\b/i,
    /\bLLM\s+not\s+set\b|\bis\s+not\s+a\s+valid\s+model\b|\bnot\s+a\s+valid\s+model\b/i,
    /\bmodel\b[^\n]{0,60}\bdoes\s+not\s+exist\b|\bdoes\s+not\s+exist\b[^\n]{0,40}\bmodel\b/i,
    /\bmodel\b[^\n]{0,40}(?:not\s+supported|unsupported|is\s+disabled|unavailable)|\bunsupported\s+model\b|\bunknown\s+model\s+id\b|\bunknown\s+model\b/i,
    /\bmodel\b[^\n]{0,120}\bis\s+not\s+listed\s+by\s+session\/(?:new|resume|load)\b/i,
    /\bmodel\b[^\n]{0,60}(?:not\s+specified|not\s+configured)|\bmust\s+specify\s+a\s+valid\s+model\b/i,
    /模型[^\n]{0,20}(?:不存在|未找到|不可用|未开通)|找不到模型/i
  ],
  engineNotInstalled: [
    /\bis\s+not\s+installed\b|\bnot\s+installed\s+or\s+could\s+not\s+be\s+resolved\b/i,
    /\bspawn\s+\S+\s+ENOENT\b|\bENOENT\b[^\n]{0,40}\bspawn\b/i,
    /未安装|未检测到已安装可执行程序|未检测到可执行程序|找不到可执行程序/
  ],
  engineUnavailable: [
    /RUNTIME_UNAVAILABLE|RUNTIME_NOT_CONFIGURED/,
    /不是外部推理|不是可用的推理引擎|引擎不可用|没有可用的主 Agent|没有可用的\s*Agent|尚未配置 Manager 引擎|当前为内置占位或未知运行时/i,
    /所选\s+Runtime[^\n]{0,40}当前不可用/i,
    /Codex app-server session closed|Codex app-server session has not started|app-server session closed/i,
    /\bECONNREFUSED\b|\bECONNRESET\b|\bEPIPE\b|\bUND_ERR_SOCKET\b|\bconnection\s+refused\b|\bconnection\s+closed\b|\bconnection\s+lost\b/i,
    /连接断开|连接已关闭|连接被拒绝|CLI\s*无法启动|无法启动\s*CLI|failed\s+to\s+start[^\n]{0,20}(?:cli|server|session)/i,
    /base[\s_-]?url[^\n]{0,30}(?:invalid|未配置|错误|missing)|Invalid\s+base[\s_-]?url/i
  ],
  permissionDenied: [
    /权限不足|权限被拒绝|没有权限|permission[\s_-]+denied|\bforbidden\b|\bforbiddenerror\b/i,
    /沙箱拒绝|沙箱拦截|sandbox\s+(?:denied|refused|blocked)|operation\s+not\s+permitted|access\s+denied/i,
    /ACTION_NOT_AUTHORIZED|WORKSPACE_NATIVE_TOOL_BLOCKED|未授权的操作/i
  ],
  agentExecutionFailed: [
    /\bexited\s+with\s+code\s+(?!0\b)\d+\b|\bnon[- ]zero\s+exit(?:\s+code)?\b|\bexit\s+code\s+[1-9]\d*\b/i,
    /退出码\s*[:：]?\s*[1-9]\d*/,
    /\bagent\s+execution\s+failed\b|\bCodex\s+turn\s+failed\b|\bturn\.failed\b/i
  ]
} as const

function matchesAnyPattern(patterns: readonly RegExp[], text: string): boolean {
  return patterns.some((pattern) => pattern.test(text))
}

function isTimeoutText(text: string): boolean {
  return matchesAnyPattern(GENERIC_PATTERNS.timeout, text)
}

/** 从自由文案里保守提取 HTTP 状态（避免 `request timed out after 401 ms` 这类耗时被当成 401）。 */
export function extractHttpStatusFromText(text: string): number | undefined {
  const explicit = text.match(
    /(?:\bhttp(?:\/\d(?:\.\d+)?)?(?:\s+(?:error|status))?(?:[\s_-]*code)?|\b(?:status|response)(?:\s+status)?(?:[\s_-]*code)?|\berror(?:[\s_-]*code)?|\bapi\s+error|状态码|状态|错误码|返回码|响应码|响应|返回)\s*[:=#"'“”-]?\s*(401|402|403|404|429)\b(?!\s*(?:ms|msec|milliseconds?|毫秒|sec(?:onds?)?|s\b|秒))/i
  )
  if (explicit) return Number(explicit[1])
  const phrase = text.match(/\b(401|402|403|404|429)\s+(?:Unauthorized|Payment Required|Forbidden|Not Found|Too Many Requests)\b/i)
  if (phrase) return Number(phrase[1])
  return undefined
}

const KIND_RETRYABLE: Record<EngineFailureKind, boolean> = {
  schema_incompatible: true,
  rate_limited: true,
  engine_not_installed: false,
  engine_unavailable: false,
  quota_exhausted: false,
  auth_required: false,
  permission_denied: false,
  // Same configuration cannot fix a rejected model. Authorized substitution is a separate strategy.
  model_unavailable: false,
  agent_execution_failed: true,
  result_unknown: false,
  timeout: true,
  cancelled: false,
  unknown: false
}

/** 超过有界退避上限（15 分钟）的等待值不作为自动 retryAfterMs 返回，交给有界退避或人工判断。 */
export const MAX_RATE_LIMIT_RETRY_AFTER_MS = 15 * 60_000

function extractRetryAfterMs(error: unknown, text: string): number | null {
  if (error !== null && typeof error === 'object') {
    const raw = (error as Record<string, unknown>).retryAfterMs
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= MAX_RATE_LIMIT_RETRY_AFTER_MS) {
      return raw
    }
  }
  const isoMatch = text.match(
    /retry[_\s-]?(?:at|after)\s*[:=]?\s*["']?(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2}))/i
  )
  if (isoMatch) {
    const ts = Date.parse(isoMatch[1])
    if (Number.isFinite(ts)) {
      const delta = ts - Date.now()
      if (delta >= 0 && delta <= MAX_RATE_LIMIT_RETRY_AFTER_MS) return delta
    }
  }
  const durationMatch = text.match(
    /retry[_\s-]?after\s*[:=]?\s*["']?(\d+(?:\.\d+)?)\s*(ms|msec|milliseconds?|s|sec(?:onds?)?|m|min(?:utes?)?)?/i
  )
  if (durationMatch) {
    const value = Number(durationMatch[1])
    const unit = (durationMatch[2] ?? 's').toLowerCase()
    const ms =
      unit === 'ms' || unit.startsWith('msec') || unit.startsWith('milli')
        ? value
        : unit === 'm' || unit.startsWith('min')
          ? value * 60_000
          : value * 1000
    if (Number.isFinite(ms) && ms >= 0 && ms <= MAX_RATE_LIMIT_RETRY_AFTER_MS) return Math.round(ms)
  }
  return null
}

function kindForExplicitHttpStatus(
  status: number,
  text: string,
  runtime: string | null | undefined,
  errorCode: string | null
): EngineFailureKind | null {
  switch (status) {
    case 401:
      return 'auth_required'
    case 402:
      return 'quota_exhausted'
    case 429:
      // OpenAI 系对 insufficient_quota 也返回 HTTP 429：有明确额度证据时归 quota_exhausted 而非临时限流
      return errorCode === 'insufficient_quota' ||
        matchesRuntimeOrGeneric(runtime, 'quota_exhausted', text, GENERIC_PATTERNS.quota)
        ? 'quota_exhausted'
        : 'rate_limited'
    case 403:
      return isAuthSpecificFor403(text) ? 'auth_required' : 'permission_denied'
    default:
      return null
  }
}

export interface ClassifyEngineFailureInput {
  runtime?: string | null
  message?: string | null
  code?: string | null
  /** 调用方显式提供的 HTTP 状态；优先级高于 error 链上的 facts 与 attached failure。 */
  httpStatus?: number | null
  source?: string
  error?: unknown
}

/**
 * 纯分类函数。规则：
 * - `error` 链上已有 attached failure 时默认尊重其 kind，仅补 runtime/message（code/retryAfterMs 缺失才补）；
 *   唯一覆盖例外：调用方显式传了 `input.httpStatus` 且该状态映射出确定 kind（401/402/403/429）。
 * - 新分类优先级：cancelled（非超时）→ result_unknown → 显式结构化 httpStatus → schema_incompatible →
 *   quota_exhausted → rate_limited → model_unavailable → engine_not_installed → engine_unavailable →
 *   auth_required → permission_denied → timeout → agent_execution_failed → unknown。
 * - quota_exhausted 永不产出 retryAfterMs（不把数小时后的 reset 时间当自动重试间隔）；只有 rate_limited 解析 retryAfterMs。
 */
export function classifyEngineFailure(input: ClassifyEngineFailureInput): EngineFailure {
  const facts = readManagerFailureFacts(input.error)
  const inputMessage = input.message?.trim() || null
  const primaryMessage =
    inputMessage ??
    facts.messages[0] ??
    (input.error instanceof Error
      ? input.error.message
      : input.error !== null && input.error !== undefined
        ? String(input.error)
        : '未知引擎错误')
  const text = Array.from(new Set([primaryMessage, ...facts.messages].filter(Boolean))).join('\n')
  const runtime = input.runtime ?? null
  const source = input.source?.trim() || 'classifier'
  const errorCode = input.code?.trim() || facts.errorCode || null
  const ctorName =
    input.error !== null && typeof input.error === 'object' && input.error.constructor
      ? input.error.constructor.name
      : ''
  // 部分自定义 Error 子类（如 StructuredCliJsonError）未覆写 name（仍是 'Error'），用构造器名补判但不改动共享 facts 结构
  const errorName =
    facts.errorName ?? (ctorName && ctorName !== 'Error' && ctorName !== 'Object' ? ctorName : null)
  const nameToken = normalizedFailureToken(errorName ?? undefined)
  const codeToken = normalizedFailureToken(errorCode ?? undefined)
  const tokens = [nameToken, codeToken].filter(Boolean)
  const structuredHttpStatus = input.httpStatus ?? facts.httpStatus
  const extractedTextHttpStatus = extractHttpStatusFromText(text)
  // 结构化 HTTP 状态存在时不允许另一个自由文本状态码覆盖（如 statusCode=500 但文案带 HTTP 401）
  const textHttpStatus =
    structuredHttpStatus !== undefined && extractedTextHttpStatus !== structuredHttpStatus
      ? undefined
      : extractedTextHttpStatus
  const transientTypeFact =
    structuredHttpStatus === undefined &&
    tokens.some((token) => TRANSIENT_FAILURE_TYPE_TOKENS.has(token) && token !== 'aborterror')
  const nonAuthStructuredHttp =
    structuredHttpStatus !== undefined && structuredHttpStatus !== 401 && structuredHttpStatus !== 403

  const build = (
    kind: EngineFailureKind,
    overrides: { retryable?: boolean; retryAfterMs?: number | null; code?: string | null } = {}
  ): EngineFailure => ({
    runtime,
    kind,
    code: overrides.code !== undefined ? overrides.code : errorCode,
    retryable: overrides.retryable ?? KIND_RETRYABLE[kind],
    ...(kind === 'rate_limited'
      ? { retryAfterMs: overrides.retryAfterMs !== undefined ? overrides.retryAfterMs : extractRetryAfterMs(input.error, text) }
      : kind === 'quota_exhausted'
        ? { retryAfterMs: null }
        : {}),
    message: primaryMessage,
    raw: primaryMessage,
    source
  })

  const attached = readAttachedEngineFailure(input.error)
  if (attached) {
    const explicitHttpKind =
      input.httpStatus !== undefined && input.httpStatus !== null
        ? kindForExplicitHttpStatus(input.httpStatus, text, runtime, errorCode)
        : null
    if (!explicitHttpKind || explicitHttpKind === attached.kind) {
      return {
        ...attached,
        runtime: runtime ?? attached.runtime,
        message: inputMessage ?? attached.message,
        code: input.code !== undefined ? input.code : (attached.code ?? errorCode),
        ...(attached.kind === 'rate_limited' && attached.retryAfterMs == null
          ? { retryAfterMs: extractRetryAfterMs(input.error, text) }
          : {})
      }
    }
  }

  // 1. cancelled：明确 Abort / 取消标记且非超时、非停止未确认（超时的 AbortError 落 timeout）
  const hasUnknownResultMarker = matchesAnyPattern(GENERIC_PATTERNS.resultUnknown, text)
  if (nameToken === 'aborterror' || nameToken === 'cancelederror' || nameToken === 'cancellederror') {
    if (!isTimeoutText(text) && !hasUnknownResultMarker) {
      return build('cancelled', { code: errorCode ?? errorName })
    }
  }
  if (
    structuredHttpStatus === undefined &&
    matchesRuntimeOrGeneric(input.runtime, 'cancelled', text, GENERIC_PATTERNS.cancel) &&
    !isTimeoutText(text) &&
    !hasUnknownResultMarker
  ) {
    return build('cancelled')
  }

  // 2. result_unknown：回执未确认 / 停止未确认 / 对账未完成（含 StopUnknownError）
  if (
    nameToken === 'stopunknownerror' ||
    matchesAnyPattern(GENERIC_PATTERNS.resultUnknown, text) ||
    (errorCode !== null && /RESULT_UNKNOWN|OUTCOME_UNKNOWN|RECEIPT_UNKNOWN|STOP_UNVERIFIED/i.test(errorCode))
  ) {
    return build('result_unknown', { code: errorCode ?? (nameToken === 'stopunknownerror' ? errorName : null) })
  }

  // 3. 显式结构化 httpStatus 优先（401/402/403/429）
  if (structuredHttpStatus !== undefined) {
    const kind = kindForExplicitHttpStatus(structuredHttpStatus, text, runtime, errorCode)
    if (kind) return build(kind, { code: errorCode ?? String(structuredHttpStatus) })
  }

  // 4. schema_incompatible（与 structured-repair 兜底范围一致：ZodError / StructuredCliJsonError / JSON Schema 拒绝）
  if (
    errorName === 'ZodError' ||
    errorName === 'StructuredCliJsonError' ||
    codeToken === 'invalid_type' ||
    codeToken === 'invalid_schema' ||
    codeToken === 'invalid_json' ||
    matchesRuntimeOrGeneric(input.runtime, 'schema_incompatible', text, GENERIC_PATTERNS.schema) ||
    (errorName === 'SyntaxError' && /\bJSON\b/i.test(text))
  ) {
    return build('schema_incompatible', {
      code: errorCode ?? (errorName === 'ZodError' || errorName === 'StructuredCliJsonError' ? errorName : null)
    })
  }

  // 5. quota_exhausted（402 或额度/配额/账单硬上限文案；不含 rate limit / 429）
  if (
    textHttpStatus === 402 ||
    matchesRuntimeOrGeneric(input.runtime, 'quota_exhausted', text, GENERIC_PATTERNS.quota)
  ) {
    return build('quota_exhausted', { code: errorCode ?? (textHttpStatus === 402 ? '402' : null) })
  }

  // 6. rate_limited（429 / 限流文案，带 retryAfterMs）
  if (
    textHttpStatus === 429 ||
    matchesRuntimeOrGeneric(input.runtime, 'rate_limited', text, GENERIC_PATTERNS.rateLimited)
  ) {
    return build('rate_limited', { code: errorCode ?? (textHttpStatus === 429 ? '429' : null) })
  }

  // 7. model_unavailable（404 带 model 或模型不存在/未选模型文案）
  if (
    matchesRuntimeOrGeneric(input.runtime, 'model_unavailable', text, GENERIC_PATTERNS.model) ||
    (textHttpStatus === 404 && /\bmodel\b|模型/i.test(text))
  ) {
    return build('model_unavailable', { code: errorCode ?? (textHttpStatus === 404 ? '404' : null) })
  }

  // 8. engine_not_installed（ENOENT / 未安装 / 无法解析可执行文件）
  if (
    codeToken === 'enoent' ||
    matchesRuntimeOrGeneric(input.runtime, 'engine_not_installed', text, GENERIC_PATTERNS.engineNotInstalled)
  ) {
    return build('engine_not_installed', { code: errorCode ?? 'ENOENT' })
  }

  // 9. engine_unavailable（RUNTIME_UNAVAILABLE 前缀 / 引擎未绑定 / 非 ENOENT 启动失败 / 连接断开 / 路由配置）
  if (matchesRuntimeOrGeneric(input.runtime, 'engine_unavailable', text, GENERIC_PATTERNS.engineUnavailable)) {
    return build('engine_unavailable', { code: errorCode ?? (text.includes('RUNTIME_UNAVAILABLE') ? 'RUNTIME_UNAVAILABLE' : null) })
  }

  // 10. auth_required（401 / 精细 auth 正则与 token 集 / DSH 等缺 key 文案；裸 forbidden 留给 permission_denied）
  const missingApiKeyText =
    /\b[A-Z][A-Z0-9_]*API[_ ]?KEY\b[^\n]{0,40}(?:not\s+set|missing|required|not\s+found|invalid|expired|未设置|未配置|缺失|缺少|无效|过期)|\b(?:missing|no)\s+(?:[A-Z0-9_]+\s+)?api[\s_-]?key\b|\bapi[\s_-]?key\s+(?:is\s+)?(?:missing|required|invalid|not\s+set|expired)\b/i.test(
      text
    )
  if (
    !nonAuthStructuredHttp &&
    !transientTypeFact &&
    (textHttpStatus === 401 ||
      (structuredHttpStatus === undefined && HTTP_401_TEXT_PATTERNS.some((pattern) => pattern.test(text))) ||
      (errorName !== 'AbortError' &&
        tokens.some((token) => AUTH_FAILURE_TYPE_TOKENS.has(token) && !BARE_FORBIDDEN_TOKENS.has(token))) ||
      (missingApiKeyText || isEngineAuthText(text) || matchesRuntimeRule(input.runtime, 'auth_required', text)))
  ) {
    return build('auth_required', { code: errorCode ?? (textHttpStatus === 401 ? '401' : null) })
  }

  // 11. permission_denied（403 非 auth 文案 / EACCES / EPERM / 权限拒绝 / 沙箱拒绝 / ACTION_NOT_AUTHORIZED）
  if (
    (textHttpStatus === 403 && !nonAuthStructuredHttp) ||
    codeToken === 'eacces' ||
    codeToken === 'eperm' ||
    tokens.some((token) => BARE_FORBIDDEN_TOKENS.has(token)) ||
    (!nonAuthStructuredHttp && matchesRuntimeOrGeneric(input.runtime, 'permission_denied', text, GENERIC_PATTERNS.permissionDenied))
  ) {
    return build('permission_denied', { code: errorCode ?? (textHttpStatus === 403 ? '403' : null) })
  }

  // 12. timeout（TimeoutError / ETIMEDOUT / timed out / 超时；含超时触发的 AbortError）
  if (
    nameToken === 'timeouterror' ||
    nameToken === 'requesttimeouterror' ||
    codeToken === 'etimedout' ||
    codeToken === 'esockettimedout' ||
    matchesAnyPattern(GENERIC_PATTERNS.timeout, text)
  ) {
    return build('timeout', { code: errorCode ?? (nameToken ? errorName : null) })
  }

  // 13. agent_execution_failed（明确非零退出码或 agent 执行失败标记）
  if (
    matchesRuntimeOrGeneric(input.runtime, 'agent_execution_failed', text, GENERIC_PATTERNS.agentExecutionFailed)
  ) {
    return build('agent_execution_failed', { code: errorCode ?? (text.match(/\bexited\s+with\s+code\s+(\d+)/i)?.[1] ?? null) })
  }

  return build('unknown', { retryable: false })
}

const ENGINE_FAILURE_REPLY_MARKERS: readonly RegExp[] = [
  /^\s*(?:⚠\ufe0f?\s*)?failed\s+to\s+construct\s+executor\b/im,
  /^\s*(?:⚠\ufe0f?\s*)?(?:error|fatal(?:\s+error)?)\s*[:：]\s*\S/im,
  /^\s*(?:⚠\ufe0f?\s*)?(?:plan\s+)?model\s+not\s+specified\b/im,
  /^\s*(?:⚠\ufe0f?\s*)?you\s+must\s+specify\s+a\s+valid\s+model\b/im
]

/**
 * 引擎把自身错误告警当作普通助手文本返回时（如 agy plan 模式构造失败），
 * 识别为结构化失败，避免宿主把错误提示当作真实交付签收。
 * 仅在短回复命中明确错误标记且能归入已知失败类型时返回，普通业务文本不受影响。
 */
export function detectEngineFailureInReply(
  runtime: string | null | undefined,
  text: string | null | undefined
): EngineFailure | null {
  const trimmed = text?.trim() ?? ''
  if (!trimmed || trimmed.length > 2000) return null
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  if (lines.length === 0 || lines.length > 4) return null
  if (!ENGINE_FAILURE_REPLY_MARKERS.some((pattern) => pattern.test(trimmed))) return null
  const classified = classifyEngineFailure({ runtime: runtime ?? null, message: trimmed, source: 'engine_reply_text' })
  return classified.kind === 'unknown' ? null : classified
}

function matchesRuntimeOrGeneric(
  runtime: string | null | undefined,
  kind: EngineFailureKind,
  text: string,
  generic: readonly RegExp[]
): boolean {
  return matchesRuntimeRule(runtime, kind, text) || matchesAnyPattern(generic, text)
}

// ==================== 恢复策略纯函数映射（§5 第一阶段恢复策略表） ====================

export type EngineRecoveryStrategy =
  | 'switch_compatible_output_and_repair_once'
  | 'bounded_backoff_retry'
  | 'find_alternative_engine'
  | 'diagnose_then_redispatch_or_substitute'
  | 'find_alternative_engine_keep_request'
  | 'reauth'
  | 'request_authorization'
  | 'fallback_model_once'
  | 'reconcile_receipt_first'
  | 'stop_chain'
  | 'manager_diagnose'

export interface EngineRecoveryPolicy {
  strategy: EngineRecoveryStrategy
  /** 自动策略执行的最大次数（0 = 不自动重跑本请求）。 */
  maxAttempts: number
  backoffMs?: number[]
  /**
   * 对应恢复动作是否需要 CEO 亲手授权/审批（权限变更、重新登录、审批卡）。
   * 授权范围内的改派/邀请成员/选替代引擎为 false；改角色绑定另需 role_binding 决策卡（见 notes）。
   */
  requiresAuthorization: boolean
  /** 给 Manager / 提示词看的一句边界说明。 */
  notes: string
}

const ENGINE_RECOVERY_POLICIES: Record<EngineFailureKind, EngineRecoveryPolicy> = {
  schema_incompatible: {
    strategy: 'switch_compatible_output_and_repair_once',
    maxAttempts: 1,
    requiresAuthorization: false,
    notes: '切换兼容输出方式（Prompt 契约）并做一次结构化修复；宿主 Zod 校验保留，不删契约。'
  },
  rate_limited: {
    strategy: 'bounded_backoff_retry',
    maxAttempts: 3,
    backoffMs: [60_000, 300_000, 900_000],
    requiresAuthorization: false,
    notes: '有界退避重试（1/5/15 分钟，最多 3 次）；有 retryAfterMs 时优先遵守，不无限重发。'
  },
  engine_not_installed: {
    strategy: 'find_alternative_engine',
    maxAttempts: 0,
    requiresAuthorization: false,
    notes: '不重试原缺失引擎；查 get_team/get_runtime_capabilities 在授权内改派或邀请替代成员。改角色绑定须走 role_binding CEO 决策卡，不静默改契约钉死的引擎。'
  },
  engine_unavailable: {
    strategy: 'find_alternative_engine',
    maxAttempts: 0,
    requiresAuthorization: false,
    notes: '查找其他可用引擎/成员并在授权内改派或邀请；不静默改契约钉死的 execution.runtimeId，改角色绑定须走 role_binding 决策卡。'
  },
  agent_execution_failed: {
    strategy: 'diagnose_then_redispatch_or_substitute',
    maxAttempts: 1,
    requiresAuthorization: false,
    notes: '先诊断错误种类、简报与交付事实，再重新派工一次或创建替代成员；结果不明的动作不重复执行。'
  },
  quota_exhausted: {
    strategy: 'find_alternative_engine_keep_request',
    maxAttempts: 0,
    requiresAuthorization: false,
    notes: '不在原额度耗尽引擎上自动重试；保留原请求未完成/待恢复，在授权范围内找替代引擎，无替代明确提示 CEO，不谎报完成。'
  },
  auth_required: {
    strategy: 'reauth',
    maxAttempts: 0,
    requiresAuthorization: true,
    notes: '暂停该引擎自动重试，引导 CEO 亲手重新登录（如 codex login）或配置密钥；认证只能由人完成。'
  },
  permission_denied: {
    strategy: 'request_authorization',
    maxAttempts: 0,
    requiresAuthorization: true,
    notes: '通过 request_approval / request_decision 请求必要授权，不绕过权限；发布/扣费/改预算/改目标四类受保护操作永不自动授权。'
  },
  model_unavailable: {
    strategy: 'fallback_model_once',
    maxAttempts: 1,
    requiresAuthorization: false,
    notes: '按模型目录校验并回退默认/契约允许模型后单次策略重试；不静默换成契约外模型。'
  },
  result_unknown: {
    strategy: 'reconcile_receipt_first',
    maxAttempts: 0,
    requiresAuthorization: false,
    notes: '先核对回执/外部动作对账（复用幂等记录与对账入口），确认未执行前不自动重跑。'
  },
  timeout: {
    strategy: 'bounded_backoff_retry',
    maxAttempts: 1,
    backoffMs: [60_000],
    requiresAuthorization: false,
    notes: '有界重试最多 1 次；重试前先确认原执行已停止或已隔离，停止未确认保持 unknown 不重派。'
  },
  cancelled: {
    strategy: 'stop_chain',
    maxAttempts: 0,
    requiresAuthorization: false,
    notes: '取消走既有停止链确认；停止未确认或结果未核实时保持 unknown，不改成 failed 也不自动重跑。'
  },
  unknown: {
    strategy: 'manager_diagnose',
    maxAttempts: 0,
    requiresAuthorization: false,
    notes: '不伪装成可重试；展示技术细节交给 Manager 诊断，必要时请求 CEO 决策。'
  }
}

export function engineRecoveryPolicy(kind: EngineFailureKind): EngineRecoveryPolicy {
  const policy = ENGINE_RECOVERY_POLICIES[kind]
  return {
    ...policy,
    ...(policy.backoffMs ? { backoffMs: [...policy.backoffMs] } : {})
  }
}

export function recoveryPolicyForFailure(failure: Pick<EngineFailure, 'kind'>): EngineRecoveryPolicy {
  return engineRecoveryPolicy(failure.kind)
}

const RECOVERY_HINTS: Record<EngineFailureKind, string> = {
  schema_incompatible: '切兼容输出方式并做一次结构化修复，保留宿主 Zod 校验。',
  rate_limited: '按 retryAfterMs 或 1/5/15 分钟有界退避重试，最多 3 次。',
  engine_not_installed: '查 get_team/get_runtime_capabilities 选其他已安装可用引擎替代；改角色绑定走 role_binding 决策卡。',
  engine_unavailable: '查 get_team/get_runtime_capabilities 在授权内改派或邀请替代成员，不静默改契约钉死的引擎。',
  agent_execution_failed: '先诊断简报与交付事实，再重新派工一次或创建替代成员。',
  quota_exhausted: '保留原请求待恢复，在授权范围内用替代引擎/成员继续，无替代时如实告知 CEO。',
  auth_required: '暂停该引擎重试，引导 CEO 亲手重新登录或配置 API Key。',
  permission_denied: '用 request_approval/request_decision 请求授权，不绕过权限边界。',
  model_unavailable: '模型覆盖不可用时不要对同一成员反复重试：按模型目录选可用模型，或用同一 runtimeId 新建替补成员（新成员不继承坏成员的模型覆盖，带 separateIdentity+parallelReason）后重新委派；不静默换成契约外模型。',
  result_unknown: '先核对回执与外部动作对账，确认未执行前不重发。',
  timeout: '确认原执行已停止或隔离后有界重试最多一次；停止未确认保持 unknown。',
  cancelled: '走停止链确认取消结果，停止未确认保持 unknown。',
  unknown: '不自动重试，把技术细节交 Manager 诊断。'
}

export function engineRecoveryHint(kind: EngineFailureKind): string {
  return RECOVERY_HINTS[kind]
}

export const ENGINE_FAILURE_KIND_LABELS: Record<EngineFailureKind, string> = {
  schema_incompatible: '输出结构不兼容',
  rate_limited: '引擎限流',
  engine_not_installed: '引擎未安装',
  engine_unavailable: '引擎不可用',
  quota_exhausted: '账号额度耗尽',
  auth_required: '需要登录认证',
  permission_denied: '权限不足',
  model_unavailable: '模型不可用',
  agent_execution_failed: 'Agent 执行失败',
  result_unknown: '执行结果待核对',
  timeout: '调用超时',
  cancelled: '已取消',
  unknown: '未知错误'
}

export function engineFailureKindLabel(kind: EngineFailureKind): string {
  return ENGINE_FAILURE_KIND_LABELS[kind] ?? kind
}
