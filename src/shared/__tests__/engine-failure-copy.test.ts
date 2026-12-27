import { describe, expect, it } from 'vitest'
import { ENGINE_FAILURE_KINDS } from '../engine-failure'
import { presentEngineFailure, redactFailureDetail } from '../chat/engine-failure-copy'

describe('presentEngineFailure (CP-0/CP-1)', () => {
  it('13 类 EngineFailureKind 全部产出 title/summary/nextAction ChatCopy，不另建平行枚举', () => {
    expect(ENGINE_FAILURE_KINDS).toHaveLength(13)
    for (const kind of ENGINE_FAILURE_KINDS) {
      const result = presentEngineFailure({
        kind,
        message: `raw failure message for ${kind}`,
        code: 'E_TEST',
        retryable: true
      })
      expect(result.failureKind).toBe(kind)
      expect(result.title.id).toBe(`chat.failure.${kind}.title`)
      expect(result.summary.id).toBe(`chat.failure.${kind}.summary`)
      expect(result.nextAction?.id).toBe(`chat.failure.${kind}.nextAction`)
      expect(result.detail).toContain('raw failure message')
    }
  })

  it('result_unknown 的下一步先核对而非重试，且 retryable 不改变 nextAction 文案键', () => {
    const a = presentEngineFailure({ kind: 'result_unknown', message: 'timeout after send', retryable: false })
    const b = presentEngineFailure({ kind: 'result_unknown', message: 'timeout after send', retryable: true })
    expect(a.nextAction?.id).toBe('chat.failure.result_unknown.nextAction')
    expect(a.nextAction).toEqual(b.nextAction)
  })

  it('rate_limited 有退避时间时提供秒数参数', () => {
    const withBackoff = presentEngineFailure({
      kind: 'rate_limited',
      message: '429',
      retryable: true,
      retryAfterMs: 6500
    })
    expect(withBackoff.summary).toEqual({
      id: 'chat.failure.rate_limited.summaryRetryAfter',
      values: { seconds: 7 }
    })
    const withoutBackoff = presentEngineFailure({ kind: 'rate_limited', message: '429', retryable: true })
    expect(withoutBackoff.summary.id).toBe('chat.failure.rate_limited.summary')
  })

  it('detail 对 API Key、Bearer、Cookie、sk- 密钥和 auth.json 令牌字段脱敏', () => {
    const raw = [
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      'Cookie: session=secret-cookie-value; other=1',
      'api_key = sk-abcdefghijklmnopqrstuvwxyz123456',
      '{"access_token":"tok-secret-123456789","refresh_token":"ref-secret-987654321"}',
      'password: hunter2-secret'
    ].join('\n')
    const redacted = redactFailureDetail(raw)
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9')
    expect(redacted).not.toContain('secret-cookie-value')
    expect(redacted).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456')
    expect(redacted).not.toContain('tok-secret-123456789')
    expect(redacted).not.toContain('ref-secret-987654321')
    expect(redacted).not.toContain('hunter2-secret')
    expect(redacted).toContain('[redacted]')

    const presented = presentEngineFailure({ kind: 'auth_required', message: raw, retryable: false })
    expect(presented.detail).not.toContain('tok-secret-123456789')
    expect(presented.detail).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456')
  })

  it('超长 detail 截断且非字符串异常不会抛错', () => {
    const long = presentEngineFailure({ kind: 'unknown', message: 'x'.repeat(3000), retryable: false })
    expect(long.detail && long.detail.length).toBeLessThan(1000)
    const empty = presentEngineFailure({ kind: 'unknown', message: '', code: null, retryable: false })
    expect(empty.detail).toContain('retryable=false')
  })
})
