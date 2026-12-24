import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Asset, Task } from '@shared/contracts'
import { buildProgressLine, formatDateTime } from './meta'

afterEach(() => {
  vi.unstubAllEnvs()
})

function progressInput(overrides: Partial<Parameters<typeof buildProgressLine>[0]> = {}) {
  return {
    task: { status: 'review' } as Task,
    isRunning: false,
    latestRun: null,
    hasPendingApproval: false,
    hasApprovedApproval: false,
    publishRecordCount: 0,
    currentArtifact: null,
    ...overrides
  }
}

describe('buildProgressLine review 文案（BUG-05）', () => {
  it('review 且关联 currentArtifact 时显示已产出 vN，等待人工验收', () => {
    const asset = { id: 'asset-1', versionNo: 3 } as Asset
    expect(buildProgressLine(progressInput({ currentArtifact: asset }))).toEqual({
      tone: 'waiting',
      text: '已产出 v3，等待人工验收'
    })
  })

  it('review 但无 currentArtifact 时显示已移至待验收，尚未关联交付产物', () => {
    expect(buildProgressLine(progressInput({ currentArtifact: null }))).toEqual({
      tone: 'waiting',
      text: '已移至待验收，尚未关联交付产物'
    })
  })

  it('done 状态进度文案保持原有已交付逻辑', () => {
    expect(buildProgressLine(progressInput({ task: { status: 'done' } as Task, currentArtifact: null }))).toEqual({
      tone: 'success',
      text: '已交付'
    })
    expect(
      buildProgressLine(progressInput({ task: { status: 'done' } as Task, publishRecordCount: 2 })).text
    ).toBe('已交付，已登记发布 2 条')
  })
})

describe('formatDateTime（UX-08）', () => {
  it('固定 zh-CN 与 24 小时制输出统一日期时间', () => {
    vi.stubEnv('TZ', 'Asia/Shanghai')
    const formatted = formatDateTime('2026-12-22T05:27:24.127Z')
    expect(formatted).toBe('2026/12/22 13:27:24')
    expect(formatted).not.toMatch(/AM|PM|上午|下午/i)

    expect(formatDateTime('2026-12-22T16:05:09.000Z')).toBe('2026/12/23 00:05:09')
  })

  it('空值与非法日期回退保持原样', () => {
    expect(formatDateTime(null)).toBe('—')
    expect(formatDateTime(undefined)).toBe('—')
    expect(formatDateTime('not-a-date')).toBe('not-a-date')
  })
})
