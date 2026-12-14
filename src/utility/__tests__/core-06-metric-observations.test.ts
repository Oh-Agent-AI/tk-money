import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AdeStore } from '../db/store'
import { platformObservation } from '../okr/platform-observations'

function fixture() {
  const store = new AdeStore(':memory:')
  const projectId = store.createProject({ name: '经营指标', category: '推广' }).id
  const accountTrackId = store.createAccountTrack({
    projectId, name: '主账号', platform: 'x', accountKind: 'x_profile', stage: 'warmup'
  }).id
  return { store, projectId, accountTrackId }
}

const at = (day: number) => `2026-12-${String(day).padStart(2, '0')}T12:00:00.000Z`
const window = { start: '2026-12-02', end: '2026-12-04' }
const day = (value: number) => at(value).slice(0, 10)

describe('CORE-06 经营指标', () => {
  it('补录同一观测保留已知字段，清除须审计，真实零可复算', () => {
    const { store, projectId, accountTrackId } = fixture()
    try {
      const key = { accountTrackId, capturedAt: at(2), observedDate: day(2), timezone: 'Asia/Shanghai' }
      const first = store.insertMetricSnapshot({ ...key, views: 1200 })
      const merged = store.insertMetricSnapshot({ ...key, views: null, clicks: 0 })
      expect(merged).toMatchObject({ id: first.id, views: 1200, clicks: 0, completionRate: null, organicGmvUsd: null })
      expect(store.listMetricSnapshots({ accountTrackId })).toHaveLength(1)
      expect(platformObservation(store, projectId, { field: 'clicks' }, { window }).actual).toBe(0)
      expect(platformObservation(store, projectId, { field: 'organic_gmv_usd' }, { window }).actual).toBeNull()
      expect(() => store.insertMetricSnapshot({ ...key, clearFields: ['views'] })).toThrow(/原因/)
      expect(store.insertMetricSnapshot({ ...key, clearFields: ['views'], clearReason: '平台修正' }).views).toBeNull()
    } finally {
      store.close()
    }
  })

  it('账号累计量只减同源基线，不叠加内容明细，缺基线保持未知', () => {
    const { store, projectId, accountTrackId } = fixture()
    try {
      const observation = (date: number, views: number, contentId?: string) => store.insertMetricSnapshot({
        accountTrackId, capturedAt: at(date), valueType: 'cumulative', views, platformVideoId: contentId
      })
      observation(1, 1000)
      observation(1, 100, 'content-1')
      observation(3, 200, 'content-1')
      observation(4, 1400)
      expect(platformObservation(store, projectId, { field: 'views' }, { window }).actual).toBe(400)
      expect(platformObservation(store, projectId, { field: 'views' },
        { window: { start: day(1), end: day(4) } }).actual).toBeNull()
    } finally {
      store.close()
    }
  })

  it('只合计窗口内不重叠的周期观测，支持迟到数据并拒绝把 CNY 填入 USD 列', () => {
    const { store, projectId, accountTrackId } = fixture()
    try {
      const put = (start: number, end: number, views: number) => store.insertMetricSnapshot({
        accountTrackId, valueType: 'period_total', periodStart: day(start), periodEnd: day(end),
        capturedAt: at(6), views
      })
      put(2, 2, 10)
      put(3, 4, 20)
      expect(platformObservation(store, projectId, { field: 'views' }, { window }).actual).toBe(30)
      put(2, 3, 100)
      expect(platformObservation(store, projectId, { field: 'views' }, { window }).actual).toBeNull()
      expect(() => store.insertMetricSnapshot({
        accountTrackId, organicGmvUsd: 200, currency: 'CNY' as 'USD'
      })).toThrow(/USD/)
    } finally {
      store.close()
    }
  })

  it('rejects scope/口径 combinations that would be silently ignored, and exposes SKU grains when no account total exists', () => {
    const { store, projectId, accountTrackId } = fixture()
    try {
      const sku = store.createSku({ projectId, code: 'SKU-1', name: '组合' })
      expect(() => store.insertMetricSnapshot({
        accountTrackId, followers: 100, valueType: 'cumulative'
      })).toThrow(/时点值/)
      expect(() => store.insertMetricSnapshot({
        accountTrackId, skuId: sku.id, followers: 100
      })).toThrow(/账号级/)
      expect(() => store.insertMetricSnapshot({
        accountTrackId, completionRate: 0.3, valueType: 'cumulative'
      })).toThrow(/完播率/)
      expect(() => store.insertMetricSnapshot({
        accountTrackId, completedViews: 10, valueType: 'period_total',
        periodStart: day(2), periodEnd: day(2)
      })).toThrow(/同时填写/)

      store.insertMetricSnapshot({
        accountTrackId, skuId: sku.id, capturedAt: at(2), observedDate: day(2), views: 120
      })
      expect(platformObservation(store, projectId, { field: 'views' }, { window }).actual).toBe(120)
    } finally {
      store.close()
    }
  })

  it('keeps ROAS unknown when a row has paid GMV but no ad spend instead of silently dropping it', () => {
    const { store, projectId, accountTrackId } = fixture()
    try {
      store.insertMetricSnapshot({
        accountTrackId, capturedAt: at(2), observedDate: day(2), paidGmvUsd: 100
      })
      const result = platformObservation(store, projectId, { field: 'paid_gmv_usd', aggregate: 'roas' }, { window })
      expect(result.actual).toBeNull()
      expect(result.note).toContain('缺少分子或分母')
    } finally {
      store.close()
    }
  })

  it('does not mix account totals and content rows across accounts', () => {
    const { store, projectId, accountTrackId } = fixture()
    try {
      const second = store.createAccountTrack({
        projectId, name: '第二账号', platform: 'x', accountKind: 'x_profile', stage: 'warmup'
      })
      store.insertMetricSnapshot({
        accountTrackId, capturedAt: at(2), observedDate: day(2), views: 100
      })
      store.insertMetricSnapshot({
        accountTrackId: second.id, capturedAt: at(2), observedDate: day(2), platformVideoId: 'v-1', views: 50
      })
      const result = platformObservation(store, projectId, { field: 'views' }, { window })
      expect(result.actual).toBeNull()
      expect(result.note).toContain('粒度不一致')
    } finally {
      store.close()
    }
  })

  it('升级历史库时保留非零观测、将历史默认零标为未知并保存备份', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ade-metric-v18-'))
    const dbPath = join(dir, 'ade.sqlite')
    try {
      // Start with valid referenced rows, then restore the v17 metric storage shape.
      const store = new AdeStore(dbPath)
      const project = store.createProject({ name: '历史', category: '推广' })
      const account = store.createAccountTrack({
        projectId: project.id, name: '历史账号', platform: 'x', accountKind: 'x_profile', stage: 'warmup'
      })
      store.db.exec(`
        DROP TABLE metric_snapshots;
        CREATE TABLE metric_snapshots (
          id TEXT PRIMARY KEY, account_track_id TEXT NOT NULL, sku_id TEXT, platform_video_id TEXT,
          followers INTEGER NOT NULL DEFAULT 0, views INTEGER NOT NULL DEFAULT 0,
          clicks INTEGER NOT NULL DEFAULT 0, completion_rate REAL NOT NULL DEFAULT 0,
          organic_gmv_usd REAL NOT NULL DEFAULT 0, paid_gmv_usd REAL NOT NULL DEFAULT 0,
          ad_spend_usd REAL NOT NULL DEFAULT 0, captured_at TEXT NOT NULL
        );
        DELETE FROM schema_migrations WHERE version = 18;
      `)
      store.db.prepare('INSERT INTO metric_snapshots (id, account_track_id, views, captured_at) VALUES (?, ?, ?, ?)')
        .run('legacy', account.id, 20, at(2))
      store.db.prepare(
        'INSERT INTO metric_snapshots (id, account_track_id, platform_video_id, followers, views, captured_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run('legacy-video', account.id, 'vid-1', 30, 5, at(2))
      store.close()
      const reopened = new AdeStore(dbPath)
      try {
        expect(existsSync(dbPath + '.before-metrics-v18.sqlite')).toBe(true)
        const rows = reopened.listMetricSnapshots({ accountTrackId: account.id })
        expect(rows.find((row) => row.id === 'legacy')).toMatchObject({
          id: 'legacy', source: 'legacy_unknown', views: 20, clicks: null, completionRate: null
        })
        expect(rows.find((row) => row.id === 'legacy-followers-legacy-video')).toMatchObject({
          scope: 'account', followers: 30, views: null, platformVideoId: null, currency: null
        })
      } finally {
        reopened.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
