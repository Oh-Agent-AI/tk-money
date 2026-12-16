import { describe, expect, it } from 'vitest'
import type { BrowserSourceAuthorization } from '@shared/browser-source-authorization'
import {
  browserSourceEvidenceSummary,
  browserSourceScopeLabel,
  browserSourceSourceLabel,
  browserSourceStateLabel,
  defaultBrowserSourceCandidateExpiry,
  groupBrowserSourceAuthorizations,
  parseCandidateOriginsInput,
  toLocalDateTimeInput
} from '../browser-source-authorization-view'

function authorization(overrides: Partial<BrowserSourceAuthorization> = {}): BrowserSourceAuthorization {
  return {
    id: 'bsa_test',
    projectId: 'project-1',
    taskId: null,
    origins: ['https://example.com'],
    purpose: '竞品公开资料研究',
    status: 'pending',
    basis: 'ceo_approval',
    requestedBy: 'model:manager',
    requestedAt: '2026-01-01T00:00:00.000Z',
    decidedBy: null,
    decidedAt: null,
    expiresAt: '2026-01-08T00:00:00.000Z',
    revokedAt: null,
    revokedBy: null,
    decisionNote: null,
    evidenceRef: null,
    evidenceHash: null,
    revision: 1,
    source: 'candidate_discovery',
    requestReason: '搜索发现官网',
    revocationReason: null,
    ...overrides
  }
}

describe('浏览器来源授权 UI 辅助函数', () => {
  it('按当前时间分成待审批、有效与已结束，过期待审批不会留在候选区', () => {
    const now = new Date('2026-01-02T00:00:00.000Z')
    const pending = authorization({ id: 'pending', expiresAt: '2026-01-03T00:00:00.000Z' })
    const pendingExpired = authorization({ id: 'pending-expired', expiresAt: '2026-01-01T00:00:00.000Z' })
    const active = authorization({ id: 'active', status: 'active', expiresAt: '2026-01-04T00:00:00.000Z' })
    const activeLater = authorization({ id: 'active-later', status: 'active', expiresAt: '2026-01-05T00:00:00.000Z' })
    const expired = authorization({ id: 'expired', status: 'active', expiresAt: '2026-01-01T00:00:00.000Z' })
    const rejected = authorization({ id: 'rejected', status: 'rejected' })
    const revoked = authorization({ id: 'revoked', status: 'revoked' })
    const groups = groupBrowserSourceAuthorizations(
      [pending, pendingExpired, active, activeLater, expired, rejected, revoked],
      now
    )
    expect(groups.pending.map((entry) => entry.id)).toEqual(['pending'])
    expect(groups.active.map((entry) => entry.id)).toEqual(['active', 'active-later'])
    expect(groups.ended.map((entry) => entry.id).sort()).toEqual(
      ['expired', 'pending-expired', 'rejected', 'revoked']
    )
  })

  it('到期时刻等于 now 就显示为已过期，状态标签来自宿主状态', () => {
    const now = new Date('2026-01-08T00:00:00.000Z')
    const atBoundary = authorization({ expiresAt: now.toISOString(), status: 'active' })
    expect(browserSourceStateLabel(atBoundary, now)).toBe('已过期')
    expect(browserSourceStateLabel(authorization({ expiresAt: '2026-01-09T00:00:00.000Z' }), now))
      .toBe('待 CEO 审批')
    expect(browserSourceStateLabel(authorization({ status: 'active' }), new Date('2026-01-01T00:00:00.000Z')))
      .toBe('有效')
    expect(browserSourceStateLabel(authorization({ status: 'rejected' }), now)).toBe('已拒绝')
    expect(browserSourceStateLabel(authorization({ status: 'revoked' }), now)).toBe('已撤销')
  })

  it('展示来源、范围与证据摘要，不把原文片段当授权', () => {
    expect(browserSourceSourceLabel(authorization({ source: 'candidate_discovery' }))).toContain('候选发现')
    expect(browserSourceSourceLabel(authorization({ source: 'ceo_grant' }))).toContain('CEO')
    expect(browserSourceScopeLabel(authorization())).toBe('整个项目')
    expect(browserSourceScopeLabel(authorization({ taskId: 'task-1' }))).toContain('task-1')
    expect(browserSourceEvidenceSummary(authorization())).toBe('未提供')
    expect(browserSourceEvidenceSummary(authorization({
      evidenceRef: 'search:1', evidenceHash: 'abcdef0123456789'.repeat(4)
    }))).toBe('search:1 · sha256 abcdef012345…')
  })

  it('候选来源输入按空白/逗号切分去重，并生成默认期限与 datetime-local 值', () => {
    expect(parseCandidateOriginsInput(' https://a.example.com\nhttps://b.example.com, https://a.example.com\n'))
      .toEqual(['https://a.example.com', 'https://b.example.com'])
    expect(parseCandidateOriginsInput('   ')).toEqual([])
    const now = new Date(2026, 0, 2, 3, 4)
    const expiry = defaultBrowserSourceCandidateExpiry(now)
    expect(expiry.getTime() - now.getTime()).toBe(7 * 24 * 60 * 60 * 1000)
    expect(toLocalDateTimeInput(now)).toBe('2026-01-02T03:04')
  })
})
