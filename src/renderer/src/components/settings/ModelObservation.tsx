import { useEffect, useState } from 'react'
import type { ModelReadiness } from '@shared/model-readiness'

export function ModelObservation({ sample }: { sample?: ModelReadiness }) {
  const [, tick] = useState(0)
  const expires = Date.parse(sample?.expiresAt ?? '')
  useEffect(() => {
    if (!(expires > Date.now())) return
    const timer = setTimeout(() => tick(n => n + 1), expires - Date.now() + 1)
    return () => clearTimeout(timer)
  }, [expires])
  if (!sample || !sample.checkedAt || !(expires > Date.now())) return <span className="text-fg-muted">近期未验证</span>
  const reason = sample.failureHint === 'invalid_api_key' ? 'API Key 无效，请更新密钥'
    : sample.failureHint === 'handshake_timeout' ? '启动握手超时，可用性未知'
    : sample.failureHint === 'session_open_timeout' ? '打开会话超时，可用性未知'
    : sample.failureHint === 'response_timeout' ? '模型响应超时，可用性未知'
    : sample.failureKind === 'auth_required' ? '认证失败，请检查登录或 API Key'
    : sample.failureKind === 'model_unavailable' ? '模型不可用'
    : sample.failureKind === 'quota_exhausted' ? '额度耗尽'
    : sample.availabilityKind === 'temporary_rate_limit'
      ? `临时限流${sample.rateLimit?.retryAfterSec != null ? `，约 ${sample.rateLimit.retryAfterSec} 秒后可再试` : sample.rateLimit?.resetsAt ? `，重置时间 ${sample.rateLimit.resetsAt}` : ''}`
    : sample.failureKind === 'timeout' ? '请求超时，可用性未知' : '可用性未知'
  return <span className={sample.status === 'available' ? 'text-success-fg' : 'text-warning-fg'}>
    {sample.status === 'available' ? (sample.evidence === 'delivery' ? '交付实测通过' : '会话已响应') : reason}
    {' · '}{new Date(sample.checkedAt).toLocaleTimeString()}
  </span>
}
