import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  ENGINE_FAILURE_KINDS,
  attachEngineFailure,
  classifyEngineFailure,
  engineRecoveryHint,
  engineRecoveryPolicy,
  readAttachedEngineFailure,
  readManagerFailureFacts,
  detectEngineFailureInReply,
  recoveryPolicyForFailure,
  toEngineFailureSummary,
  type EngineFailure,
  type EngineFailureKind
} from '../../shared/engine-failure'
import { StructuredCliJsonError } from '../runtime/cli-runner'
import { codexQuotaExceededError } from '../runtime/codex-errors'
import { CODEX_AUTH_REQUIRED } from '../runtime/codex-auth'

interface Sample {
  name: string
  kind: EngineFailureKind
  retryable: boolean
  input: Parameters<typeof classifyEngineFailure>[0]
}

const SAMPLES: Sample[] = [
  // schema_incompatible
  {
    name: 'Zod invalid_type error',
    kind: 'schema_incompatible',
    retryable: true,
    input: {
      error: (() => {
        try {
          z.object({ title: z.string() }).parse({ title: 42 })
          return new Error('unreachable')
        } catch (e) {
          return e
        }
      })()
    }
  },
  {
    name: 'StructuredCliJsonError',
    kind: 'schema_incompatible',
    retryable: true,
    input: { runtime: 'cli_codex', error: new StructuredCliJsonError('Failed to extract valid JSON from CLI output: xxx') }
  },
  {
    name: 'Codex Invalid schema response_format',
    kind: 'schema_incompatible',
    retryable: true,
    input: { runtime: 'cli_codex', message: "Invalid schema for response_format 'codex_output_schema': additionalProperties required" }
  },
  {
    name: '缺少必填字段文案',
    kind: 'schema_incompatible',
    retryable: true,
    input: { runtime: 'cli_dsh', message: '输出缺少必填字段 summary 和 body' }
  },

  // rate_limited
  {
    name: 'HTTP 429 with retry after 30s',
    kind: 'rate_limited',
    retryable: true,
    input: { runtime: 'cli_agy', message: 'HTTP 429 Too Many Requests, retry after 30s' }
  },
  {
    name: 'Claude rate_limit_error with Retry-After header seconds',
    kind: 'rate_limited',
    retryable: true,
    input: { runtime: 'cli_claude', message: 'Anthropic rate_limit_error: rate limit reached. Retry-After: 12' }
  },
  {
    name: '中文限流',
    kind: 'rate_limited',
    retryable: true,
    input: { runtime: 'cli_kimi', message: '触发平台限流：请求过于频繁，请稍后再试' }
  },

  // engine_not_installed
  {
    name: 'spawn codex ENOENT',
    kind: 'engine_not_installed',
    retryable: false,
    input: { runtime: 'cli_codex', message: 'spawn codex ENOENT' }
  },
  {
    name: 'CLI is not installed or could not be resolved',
    kind: 'engine_not_installed',
    retryable: false,
    input: { runtime: 'cli_claude', error: new Error('Claude CLI (claude) is not installed or could not be resolved') }
  },
  {
    name: 'errorCode ENOENT 优先于普通文案',
    kind: 'engine_not_installed',
    retryable: false,
    input: { runtime: 'cli_mcode', error: Object.assign(new Error('spawn mcode failed'), { code: 'ENOENT' }) }
  },

  // engine_unavailable
  {
    name: 'RUNTIME_UNAVAILABLE 前缀',
    kind: 'engine_unavailable',
    retryable: false,
    input: { runtime: 'cli_zcode', message: 'RUNTIME_UNAVAILABLE：成员偏好引擎不可用（来源 member_preference，目标 Runtime cli_zcode，拒绝静默降级到其他引擎）' }
  },
  {
    name: '尚未配置 Manager 引擎 / 没有可用的主 Agent',
    kind: 'engine_unavailable',
    retryable: false,
    input: { message: '尚未配置 Manager 引擎，没有可用的主 Agent' }
  },
  {
    name: '不是外部推理',
    kind: 'engine_unavailable',
    retryable: false,
    input: { runtime: 'local_builtin', message: '该绑定不是外部推理引擎' }
  },
  {
    name: 'Codex app-server session closed',
    kind: 'engine_unavailable',
    retryable: false,
    input: { runtime: 'cli_codex', message: 'Codex app-server session closed' }
  },
  {
    name: 'DSH base_url 配置错误',
    kind: 'engine_unavailable',
    retryable: false,
    input: { runtime: 'cli_dsh', message: 'DEEPSEEK_BASE_URL invalid: Invalid URL' }
  },

  // quota_exhausted
  {
    name: "Codex You've hit your usage limit 直引号",
    kind: 'quota_exhausted',
    retryable: false,
    input: { runtime: 'cli_codex', message: "You've hit your usage limit. Upgrade to Plus or try again later." }
  },
  {
    name: 'Codex You’ve hit your usage limit 弯引号',
    kind: 'quota_exhausted',
    retryable: false,
    input: { runtime: 'cli_codex', message: 'You’ve hit your usage limit for GPT-5.' }
  },
  {
    name: 'Individual quota reached 不解析数小时 reset 为 retryAfterMs',
    kind: 'quota_exhausted',
    retryable: false,
    input: { runtime: 'cli_agy', message: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 123h45m16s.' }
  },
  {
    name: 'insufficient_quota 英文码',
    kind: 'quota_exhausted',
    retryable: false,
    input: { runtime: 'cli_codex', error: Object.assign(new Error('You exceeded your current quota'), { code: 'insufficient_quota', status: 429 }) }
  },
  {
    name: '余额不足 / billing hard limit',
    kind: 'quota_exhausted',
    retryable: false,
    input: { runtime: 'cli_mcode', message: 'Billing hard limit reached：账户余额不足' }
  },
  {
    name: 'codexQuotaExceededError 挂接后直接识别',
    kind: 'quota_exhausted',
    retryable: false,
    input: { runtime: 'cli_codex', error: codexQuotaExceededError("You've hit your usage limit") }
  },
  {
    name: 'HTTP 402 Payment Required',
    kind: 'quota_exhausted',
    retryable: false,
    input: { httpStatus: 402, message: 'Payment Required' }
  },

  // auth_required
  {
    name: 'DSH 缺 DEEPSEEK_API_KEY',
    kind: 'auth_required',
    retryable: false,
    input: { runtime: 'cli_dsh', message: 'DEEPSEEK_API_KEY is not set in environment' }
  },
  {
    name: 'HTTP 401 Unauthorized 结构化状态',
    kind: 'auth_required',
    retryable: false,
    input: { runtime: 'cli_codex', error: Object.assign(new Error('Request failed'), { status: 401 }) }
  },
  {
    name: 'Codex 登录凭据失效提示',
    kind: 'auth_required',
    retryable: false,
    input: { runtime: 'cli_codex', message: CODEX_AUTH_REQUIRED }
  },
  {
    name: 'UnauthorizedError 类型名',
    kind: 'auth_required',
    retryable: false,
    input: { error: Object.assign(new Error('token expired'), { name: 'UnauthorizedError' }) }
  },

  // permission_denied
  {
    name: 'HTTP 403 Forbidden 非 auth 文案',
    kind: 'permission_denied',
    retryable: false,
    input: { httpStatus: 403, message: '403 Forbidden: insufficient scope for this resource' }
  },
  {
    name: '权限不足 / EACCES',
    kind: 'permission_denied',
    retryable: false,
    input: { runtime: 'cli_codex', message: 'EACCES: permission denied, open /etc/passwd' }
  },
  {
    name: 'ACTION_NOT_AUTHORIZED 宿主授权拒绝',
    kind: 'permission_denied',
    retryable: false,
    input: { message: 'ACTION_NOT_AUTHORIZED: 该操作未获授权' }
  },
  {
    name: '沙箱拒绝写入',
    kind: 'permission_denied',
    retryable: false,
    input: { runtime: 'cli_agy', message: 'sandbox denied write outside workspace' }
  },

  // model_unavailable
  { name: 'agy Unknown model ID', input: { runtime: 'cli_agy', message: 'Unknown model ID: gpt-nonexistent-tk-s9-test-999' }, kind: 'model_unavailable', retryable: false },
  {
    name: 'AIE ACP 模型发现拒绝：model 未列入 session/new',
    kind: 'model_unavailable',
    retryable: false,
    input: {
      runtime: 'cli_agy',
      message:
        'DELIVERY_SESSION_BLOCKED：成员会话打开被阻断：NATIVE_REBUILD_FAILED: model gpt-nonexistent-tk-s9-test-999 is not listed by session/new'
    }
  },
  { name: '通用引擎不可用短语', input: { message: '引擎不可用' }, kind: 'engine_unavailable', retryable: false },
  {
    name: 'ZCode LLM not set',
    kind: 'model_unavailable',
    retryable: false,
    input: { runtime: 'cli_zcode', message: 'Error: LLM not set, choose a model first' }
  },
  {
    name: 'ZCode Provider Registry 模型不存在',
    kind: 'model_unavailable',
    retryable: false,
    input: { runtime: 'cli_zcode', message: 'Provider Registry: model "foo/bar" does not exist in provider registry' }
  },
  {
    name: 'model_not_found HTTP 404',
    kind: 'model_unavailable',
    retryable: false,
    input: { runtime: 'cli_codex', message: 'HTTP 404 Not Found: model_not_found for gpt-9-nonexistent' }
  },
  {
    name: 'Kimi 裸模型名报 LLM not set / is not a valid model',
    kind: 'model_unavailable',
    retryable: false,
    input: { runtime: 'cli_kimi', message: 'selected model is not a valid model for provider' }
  },

  // agent_execution_failed
  {
    name: 'CLI 非零退出码',
    kind: 'agent_execution_failed',
    retryable: true,
    input: { runtime: 'cli_agy', message: 'CLI runtime "cli_agy" exited with code 1: unexpected runtime failure' }
  },
  {
    name: 'agent execution failed 标记',
    kind: 'agent_execution_failed',
    retryable: true,
    input: { runtime: 'cli_claude', message: 'agent execution failed after tool loop aborted by worker' }
  },

  // result_unknown
  {
    name: '请求已发出但回执未确认',
    kind: 'result_unknown',
    retryable: false,
    input: { runtime: 'cli_zcode', message: '请求已发出但回执未确认，请先核对结果，不要直接重发' }
  },
  {
    name: '停止未确认 / StopUnknownError',
    kind: 'result_unknown',
    retryable: false,
    input: { error: (() => { const e = new Error('停止未确认（unknown）：保留待核实，不自动重试'); e.name = 'StopUnknownError'; return e })() }
  },
  {
    name: 'BROWSER_ACTION_OUTCOME_UNKNOWN',
    kind: 'result_unknown',
    retryable: false,
    input: { code: 'BROWSER_ACTION_OUTCOME_UNKNOWN', message: 'browser action result pending reconciliation' }
  },

  // timeout
  {
    name: 'DSH ACP prompt timed out',
    kind: 'timeout',
    retryable: true,
    input: { runtime: 'cli_dsh', message: 'DSH ACP prompt timed out after 90000ms' }
  },
  {
    name: 'request timed out after 401 ms 不判 auth',
    kind: 'timeout',
    retryable: true,
    input: { message: 'request timed out after 401 ms' }
  },
  {
    name: 'TimeoutError name',
    kind: 'timeout',
    retryable: true,
    input: { error: (() => { const e = new Error('CLI runtime "cli_codex" timed out after 300000ms'); e.name = 'TimeoutError'; return e })() }
  },

  // cancelled
  {
    name: 'AbortError 普通取消',
    kind: 'cancelled',
    retryable: false,
    input: { error: Object.assign(new Error('CLI run for cli_codex cancelled'), { name: 'AbortError' }) }
  },
  {
    name: '用户取消中文文案',
    kind: 'cancelled',
    retryable: false,
    input: { message: '执行已被用户取消（cancelled by user）' }
  },

  // unknown
  {
    name: '未识别的普通 Error',
    kind: 'unknown',
    retryable: false,
    input: { message: 'unexpected token stream formatting glitch 42' }
  },
  {
    name: '含 author 的普通报错不判 auth',
    kind: 'unknown',
    retryable: false,
    input: { message: 'failed to render markdown author biography block' }
  }
]

describe('classifyEngineFailure 表驱动分类', () => {
  for (const kind of ENGINE_FAILURE_KINDS) {
    it(`${kind} 至少有 2 个样本且全部归到 ${kind}`, () => {
      const group = SAMPLES.filter((sample) => sample.kind === kind)
      expect(group.length).toBeGreaterThanOrEqual(2)
      for (const sample of group) {
        const result = classifyEngineFailure(sample.input)
        expect(result.kind, sample.name).toBe(kind)
        expect(result.retryable, sample.name).toBe(sample.retryable)
      }
    })
  }

  it('每个样本都完整覆盖 13 种 kind', () => {
    for (const kind of ENGINE_FAILURE_KINDS) {
      expect(SAMPLES.some((s) => s.kind === kind)).toBe(true)
    }
  })

  it('quota_exhausted 不产出数小时级 retryAfterMs；rate_limited 解析秒数与毫秒', () => {
    const quota = classifyEngineFailure({
      runtime: 'cli_agy',
      message: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 123h45m16s.'
    })
    expect(quota.kind).toBe('quota_exhausted')
    expect(quota.retryAfterMs ?? null).toBeNull()

    const rateSec = classifyEngineFailure({ message: 'HTTP 429 Too Many Requests, retry after 30s' })
    expect(rateSec.kind).toBe('rate_limited')
    expect(rateSec.retryAfterMs).toBe(30_000)

    const rateHeader = classifyEngineFailure({ message: 'Too Many Requests\nRetry-After: 45' })
    expect(rateHeader.kind).toBe('rate_limited')
    expect(rateHeader.retryAfterMs).toBe(45_000)
  })

  it('401/402/403/429 结构化 httpStatus 语义与 403 文案区分', () => {
    expect(classifyEngineFailure({ httpStatus: 401, message: 'nope' }).kind).toBe('auth_required')
    expect(classifyEngineFailure({ httpStatus: 402, message: 'nope' }).kind).toBe('quota_exhausted')
    expect(classifyEngineFailure({ httpStatus: 429, message: 'nope' }).kind).toBe('rate_limited')
    expect(classifyEngineFailure({ httpStatus: 403, message: 'token expired or invalid' }).kind).toBe('auth_required')
    expect(classifyEngineFailure({ httpStatus: 403, message: 'forbidden resource' }).kind).toBe('permission_denied')
  })

  it('AbortError 带超时消息归为 timeout，纯 AbortError 为 cancelled', () => {
    const timeoutAbort = Object.assign(new Error('turn aborted after prompt timed out'), { name: 'AbortError' })
    expect(classifyEngineFailure({ error: timeoutAbort }).kind).toBe('timeout')
    const cancelAbort = Object.assign(new Error('prompt cancelled'), { name: 'AbortError' })
    expect(classifyEngineFailure({ error: cancelAbort }).kind).toBe('cancelled')
  })

  it('attached failure 默认被尊重（仅补 runtime/message），沿 cause 链读取且防环', () => {
    const inner = new Error('inner original text')
    const attachedFailure: EngineFailure = {
      runtime: 'cli_dsh',
      kind: 'quota_exhausted',
      retryable: false,
      message: 'inner original text',
      source: 'unit_test'
    }
    attachEngineFailure(inner, attachedFailure)
    const outer = new Error('wrapper text', { cause: inner })
    // wrapper 文本即使含别的关键词，只要 cause 链带 attached failure 就尊重原分类
    expect(classifyEngineFailure({ error: outer, runtime: 'cli_agy' }).kind).toBe('quota_exhausted')
    expect(classifyEngineFailure({ error: outer, message: 'out of memory or something weird', runtime: 'cli_agy' })).toMatchObject({
      kind: 'quota_exhausted',
      runtime: 'cli_agy',
      source: 'unit_test'
    })
    expect(classifyEngineFailure({ error: outer }).message).toBe('inner original text')
    expect(readAttachedEngineFailure(outer)).toBe(attachedFailure)

    // 显式更高优先级 httpStatus 覆盖 attached kind
    expect(classifyEngineFailure({ error: outer, httpStatus: 429 }).kind).toBe('rate_limited')

    // 环保护
    const a: Record<string, unknown> = { message: 'a' }
    const b: Record<string, unknown> = { message: 'b', cause: a }
    a.cause = b
    expect(readAttachedEngineFailure(a)).toBeNull()
  })

  it('attachEngineFailure 保留原 name / message / prototype 且不改变可枚举性', () => {
    const err = new z.ZodError([])
    const beforeName = err.name
    const beforeMessage = err.message
    attachEngineFailure(err, {
      runtime: 'cli_codex',
      kind: 'schema_incompatible',
      retryable: true,
      message: err.message,
      source: 'test'
    })
    expect(err).toBeInstanceOf(z.ZodError)
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe(beforeName)
    expect(err.message).toBe(beforeMessage)
    expect(Object.keys(err)).not.toContain('failure')
    expect(classifyEngineFailure({ error: err }).kind).toBe('schema_incompatible')
  })

  it('readManagerFailureFacts 与原行为一致（httpStatus / errorName / errorCode / messages）', () => {
    const cause = Object.assign(new Error('inner'), { name: 'TimeoutError', code: 'ETIMEDOUT' })
    const outer = Object.assign(new Error('outer'), { status: 504, cause })
    const facts = readManagerFailureFacts(outer)
    expect(facts.httpStatus).toBe(504)
    expect(facts.errorName).toBe('TimeoutError')
    expect(facts.errorCode).toBe('ETIMEDOUT')
    expect(facts.messages).toEqual(['outer', 'inner'])
  })
})

describe('engineRecoveryPolicy 策略映射（V0.2 §5 表）', () => {
  it('13 种 kind 全覆盖且边界符合表', () => {
    const expectations: Record<
      EngineFailureKind,
      { strategy: string; maxAttempts: number; requiresAuthorization: boolean; backoffMs?: number[] }
    > = {
      schema_incompatible: { strategy: 'switch_compatible_output_and_repair_once', maxAttempts: 1, requiresAuthorization: false },
      rate_limited: { strategy: 'bounded_backoff_retry', maxAttempts: 3, requiresAuthorization: false, backoffMs: [60_000, 300_000, 900_000] },
      engine_not_installed: { strategy: 'find_alternative_engine', maxAttempts: 0, requiresAuthorization: false },
      engine_unavailable: { strategy: 'find_alternative_engine', maxAttempts: 0, requiresAuthorization: false },
      agent_execution_failed: { strategy: 'diagnose_then_redispatch_or_substitute', maxAttempts: 1, requiresAuthorization: false },
      quota_exhausted: { strategy: 'find_alternative_engine_keep_request', maxAttempts: 0, requiresAuthorization: false },
      auth_required: { strategy: 'reauth', maxAttempts: 0, requiresAuthorization: true },
      permission_denied: { strategy: 'request_authorization', maxAttempts: 0, requiresAuthorization: true },
      model_unavailable: { strategy: 'fallback_model_once', maxAttempts: 1, requiresAuthorization: false },
      result_unknown: { strategy: 'reconcile_receipt_first', maxAttempts: 0, requiresAuthorization: false },
      timeout: { strategy: 'bounded_backoff_retry', maxAttempts: 1, requiresAuthorization: false, backoffMs: [60_000] },
      cancelled: { strategy: 'stop_chain', maxAttempts: 0, requiresAuthorization: false },
      unknown: { strategy: 'manager_diagnose', maxAttempts: 0, requiresAuthorization: false }
    }
    for (const kind of ENGINE_FAILURE_KINDS) {
      const policy = engineRecoveryPolicy(kind)
      const exp = expectations[kind]
      expect(policy.strategy, kind).toBe(exp.strategy)
      expect(policy.maxAttempts, kind).toBe(exp.maxAttempts)
      expect(policy.requiresAuthorization, kind).toBe(exp.requiresAuthorization)
      if (exp.backoffMs) expect(policy.backoffMs, kind).toEqual(exp.backoffMs)
      else expect(policy.backoffMs, kind).toBeUndefined()
      expect(policy.notes.length).toBeGreaterThan(5)
      expect(engineRecoveryHint(kind).length).toBeGreaterThan(5)
      expect(recoveryPolicyForFailure({ kind }).strategy).toBe(policy.strategy)
    }
  })

  it('auth_required / permission_denied / result_unknown 绝不返回自动重跑；找不到静默改引擎策略', () => {
    for (const kind of ['auth_required', 'permission_denied', 'result_unknown'] as const) {
      expect(engineRecoveryPolicy(kind).maxAttempts).toBe(0)
    }
    for (const kind of ENGINE_FAILURE_KINDS) {
      const policy = engineRecoveryPolicy(kind)
      expect(policy.strategy).not.toContain('switch_engine_silently')
      expect(policy.notes).not.toContain('自动修改 execution.runtimeId')
      if (kind === 'permission_denied' || kind === 'auth_required') {
        expect(policy.requiresAuthorization).toBe(true)
      }
    }
    expect(engineRecoveryPolicy('engine_unavailable').notes).toContain('role_binding')
  })

  it('toEngineFailureSummary 可序列化且只带约定字段', () => {
    const failure = classifyEngineFailure({ runtime: 'cli_codex', message: "You've hit your usage limit" })
    const summary = toEngineFailureSummary(failure)
    expect(JSON.parse(JSON.stringify(summary))).toEqual(summary)
    expect(summary).toMatchObject({ runtime: 'cli_codex', kind: 'quota_exhausted', retryable: false })
    expect(Object.keys(summary).sort()).toEqual(['code', 'kind', 'message', 'retryable', 'runtime'].sort())
  })

  it('detectEngineFailureInReply 识别 agy 错误告警文本且不误伤正常回复', () => {
    expect(detectEngineFailureInReply(
      'cli_agy',
      '\n⚠ failed to construct executor: plan model not specified; you must specify a valid model\n'
    )).toMatchObject({ kind: 'model_unavailable', runtime: 'cli_agy' })
    expect(detectEngineFailureInReply('cli_agy', '这款解压玩具手感很好，适合通勤解压。')).toBeNull()
    expect(detectEngineFailureInReply('cli_agy', 'Error: something happened')).toBeNull()
  })
})
