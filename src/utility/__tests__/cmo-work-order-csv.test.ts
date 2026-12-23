import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AdeStore } from '../db/store'
import { createWorkOrderAction } from '../db/work-order-actions'
import { createOkrRuntime } from '../okr/service'
import { parseCsvTable, parseMetricCsv } from '../okr/metric-csv'
import type { WorkOrderProposalContent } from '../../shared/work-order-contracts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

function openStore(): AdeStore {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-cmo-loop-'))
  dirs.push(dir)
  return new AdeStore(join(dir, 'store.sqlite'))
}

function content(): WorkOrderProposalContent {
  return {
    title: '指定渠道注册增长',
    ownerId: '',
    planId: null,
    originalRef: { quote: '14 天内获得 100 名可归因注册', sourceKind: 'manual' },
    intent: { summary: '指定渠道注册增长', expectedOutcome: '100 名去重注册' },
    constraints: [],
    criteria: [
      {
        id: 'registered',
        statement: '14 天内获得 100 名可归因注册',
        required: true,
        method: '注册后台去重导出',
        scope: '指定渠道 14 天',
        source: '注册后台',
        target: { kind: 'number', operator: 'gte', value: 100, unit: '人' },
        window: null,
        verifier: 'growth_analyst'
      }
    ],
    deadline: null,
    timezone: 'Asia/Shanghai',
    pendingAuthorizations: [],
    notes: null
  }
}

describe('工单创建入口与 CSV 指标导入', () => {
  it('CSV 解析保留引号和空单元格', () => {
    expect(parseCsvTable('a,b\n"x,y",\n')).toEqual([
      ['a', 'b'],
      ['x,y', '']
    ])
  })

  it('创建工单后停在待确认，不会直接执行', () => {
    const store = openStore()
    try {
      const projectId = store.createProject({ name: 'CMO 工单', category: '推广' }).id
      const created = createWorkOrderAction(store, { projectId, content: content() })
      expect(created.order.state).toBe('pending_confirmation')
      expect(created.detail.summary.state).toBe('pending_confirmation')
      expect(created.order.ownerId).toBeTruthy()
    } finally {
      store.close()
    }
  })

  it('CSV 导入把空指标保持为未知，来源记为 csv，失败行不写入', () => {
    const store = openStore()
    try {
      const projectId = store.createProject({ name: 'CMO 指标', category: '推广' }).id
      const account = store.createAccountTrack({
        projectId,
        name: '主账号',
        platform: 'x',
        accountKind: 'x_profile',
        stage: 'warmup'
      })
      const csv = [
        'accountName,observedDate,timezone,valueType,views,clicks,organicGmvUsd',
        '主账号,2026-12-20,UTC,point_in_time,1200,,',
        '主账号,2026-12-21,UTC,point_in_time,not-a-number,,'
      ].join('\n')
      const parsed = parseMetricCsv(store, projectId, csv)
      expect(parsed.rows).toHaveLength(1)
      expect(parsed.rows[0].input.views).toBe(1200)
      expect(parsed.rows[0].input.clicks).toBeNull()
      expect(parsed.rows[0].input.organicGmvUsd).toBeNull()
      expect(parsed.failed).toEqual([{ row: 3, message: 'views 不是数字' }])

      const okr = createOkrRuntime({ store })
      const result = okr.importMetricsCsv({ projectId, csvText: csv, fileName: 'day.csv' })
      expect(result.imported).toBe(1)
      expect(result.failed).toHaveLength(1)
      const snapshots = store.listMetricSnapshots({ accountTrackId: account.id })
      expect(snapshots).toHaveLength(1)
      expect(snapshots[0]).toMatchObject({
        views: 1200,
        clicks: null,
        organicGmvUsd: null,
        source: 'csv'
      })
    } finally {
      store.close()
    }
  })

  it('CSV 不能自报 source', () => {
    const store = openStore()
    try {
      const projectId = store.createProject({ name: 'CMO 来源', category: '推广' }).id
      expect(() => parseMetricCsv(store, projectId, 'accountName,observedDate,source\n主账号,2026-12-20,manual\n')).toThrow(
        /不能自报 source/
      )
    } finally {
      store.close()
    }
  })
})
