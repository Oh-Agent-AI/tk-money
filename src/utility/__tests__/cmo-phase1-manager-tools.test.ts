import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_MANAGER_POLICY } from '../../shared/manager-contracts'
import type { WorkOrderProposalContent } from '../../shared/work-order-contracts'
import { createManagerActionTool } from '../bot/manager-executor'
import { confirmProposedWorkOrder, proposeWorkOrder, recordMetrics } from '../bot/operating-tools'
import { runWithTurnAudience } from '../bot/turn-audience'
import { createWorkOrderAction } from '../db/work-order-actions'
import { getWorkOrder } from '../db/work-orders'
import { AdeStore } from '../db/store'
import { callAdeBotTool, type AdeBotToolHandlers } from '../mcp/bot-tools'
import { parseMetricCsv } from '../okr/metric-csv'
import { createOkrRuntime } from '../okr/service'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

function openStore(): AdeStore {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-cmo-phase1-'))
  dirs.push(dir)
  return new AdeStore(join(dir, 'store.sqlite'))
}

function content(): WorkOrderProposalContent {
  return {
    title: '指定渠道注册增长',
    ownerId: '',
    planId: null,
    originalRef: { quote: '14 天内获得 100 名可归因注册', sourceKind: 'chat' },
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

function stubHandlers(store: AdeStore): AdeBotToolHandlers {
  const unused = async () => {
    throw new Error('unused')
  }
  return {
    goalPropose: unused,
    statusReport: unused,
    executionPause: unused,
    executionResume: unused,
    projectRead: unused,
    workOrderPropose: (projectId, args) => {
      const result = proposeWorkOrder(store, projectId, { content: args.content ?? args })
      return {
        status: 'pending_confirmation',
        orderId: result.orderId,
        proposalId: result.proposalId,
        state: result.state,
        title: result.title,
        quote: result.quote,
        messageId: result.messageId
      }
    },
    metricsRecord: (projectId, args) => {
      const result = recordMetrics(store, projectId, args)
      return {
        status: 'recorded',
        imported: result.imported,
        failed: result.failed,
        snapshots: result.snapshots
      }
    },
    workflowStatus: unused,
    workflowCancel: unused,
    workflowDecision: unused,
    workflowRetry: unused,
    contextSearch: unused,
    contextRead: unused
  }
}

describe('阶段 1：管家建单与记数', () => {
  it('宿主创建工单后停在待确认，不会直接执行', () => {
    const store = openStore()
    try {
      const projectId = store.createProject({ name: 'CMO 工单', category: '推广' }).id
      const created = createWorkOrderAction(store, { projectId, content: content() })
      expect(created.order.state).toBe('pending_confirmation')
      expect(getWorkOrder(store, created.order.id)?.state).toBe('pending_confirmation')
      expect(store.listTasks(projectId)).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('默认 Bot 路径可以起草工单并停在待确认', async () => {
    const store = openStore()
    try {
      const projectId = store.createProject({ name: 'CMO Bot 建单', category: '推广' }).id
      const outcome = await callAdeBotTool(stubHandlers(store), projectId, 'ade_work_order_propose', {
        content: content()
      })
      expect(outcome).toMatchObject({ status: 'pending_confirmation', state: 'pending_confirmation' })
      const orderId = (outcome as { orderId: string }).orderId
      expect(getWorkOrder(store, orderId)?.state).toBe('pending_confirmation')
      const card = store.listBotMessages(projectId).find((message) => message.kind === 'work_order')
      expect(card?.actions[0]?.type).toBe('confirm_work_order')
      expect(card?.audience).toBe('team')
      const first = confirmProposedWorkOrder(store, projectId, orderId, 'confirm-1')
      expect(first.state).toBe('active')
      expect(first.alreadyConfirmed).toBe(false)
      const second = confirmProposedWorkOrder(store, projectId, orderId, 'confirm-1')
      expect(second.alreadyConfirmed).toBe(true)
      expect(getWorkOrder(store, orderId)?.state).toBe('active')
    } finally {
      store.close()
    }
  })

  it('Manager 开启路径起草工单后仍待确认，模型不能自确认', async () => {
    const store = openStore()
    try {
      const projectId = store.createProject({ name: 'CMO Manager 建单', category: '推广' }).id
      const tool = createManagerActionTool({
        store,
        projectId,
        policy: DEFAULT_MANAGER_POLICY
      })
      const receipt = await tool.execute({
        actionId: 'wo-1',
        projectId,
        targetRef: projectId,
        expectedVersion: 0,
        reason: '按 CEO 承诺起草工单',
        action: { kind: 'propose_work_order', payload: { content: content() as unknown as Record<string, unknown> } }
      })
      expect(receipt.status).toBe('applied')
      const orderId = (receipt.data as { orderId: string }).orderId
      expect(getWorkOrder(store, orderId)?.state).toBe('pending_confirmation')
      expect(() =>
        proposeWorkOrder(store, projectId, { content: content(), confirm: true } as never)
      ).toThrow(/不能确认/)
    } finally {
      store.close()
    }
  })

  it('CSV 空指标保持未知，来源记为 csv；调用方不能自报 source', async () => {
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
        '主账号,2026-12-20,UTC,point_in_time,1200,,'
      ].join('\n')
      const parsed = parseMetricCsv(store, projectId, csv)
      expect(parsed.rows[0]?.input.views).toBe(1200)
      expect(parsed.rows[0]?.input.clicks).toBeNull()
      expect(() => parseMetricCsv(store, projectId, 'accountName,observedDate,source\n主账号,2026-12-20,manual\n')).toThrow(
        /不能自报 source/
      )

      const botOutcome = await callAdeBotTool(stubHandlers(store), projectId, 'ade_metrics_record', { csvText: csv })
      expect(botOutcome).toMatchObject({ status: 'recorded', imported: 1 })
      const snapshots = store.listMetricSnapshots({ accountTrackId: account.id })
      expect(snapshots).toHaveLength(1)
      expect(snapshots[0]).toMatchObject({ views: 1200, clicks: null, organicGmvUsd: null, source: 'csv' })

      const tool = createManagerActionTool({ store, projectId, policy: DEFAULT_MANAGER_POLICY })
      const receipt = await tool.execute({
        actionId: 'metric-1',
        projectId,
        targetRef: projectId,
        expectedVersion: 0,
        reason: '记录口述观测',
        action: {
          kind: 'record_metrics',
          payload: {
            observation: {
              accountName: '主账号',
              observedDate: '2026-12-21',
              timezone: 'UTC',
              views: 1300
            }
          }
        }
      })
      expect(receipt.status).toBe('applied')
      const spoken = store.listMetricSnapshots({ accountTrackId: account.id }).find((item) => item.views === 1300)
      expect(spoken?.source).toBe('manual')
      expect(spoken?.clicks).toBeNull()
    } finally {
      store.close()
    }
  })

  it('内容级指标在没有发布记录时拒绝；公开回合结果不含花费明细', () => {
    const store = openStore()
    try {
      const projectId = store.createProject({ name: 'CMO 花费', category: '推广' }).id
      const account = store.createAccountTrack({
        projectId,
        name: '主账号',
        platform: 'x',
        accountKind: 'x_profile',
        stage: 'warmup'
      })
      expect(() =>
        recordMetrics(store, projectId, {
          observation: {
            accountTrackId: account.id,
            observedDate: '2026-12-20',
            timezone: 'UTC',
            platformVideoId: 'missing-video',
            views: 10
          }
        })
      ).toThrow(/已登记的发布内容/)

      const recorded = runWithTurnAudience(projectId, 'team', () =>
        recordMetrics(store, projectId, {
          observation: {
            accountTrackId: account.id,
            observedDate: '2026-12-20',
            timezone: 'UTC',
            views: 88,
            adSpendUsd: 12.5
          }
        })
      )
      expect(recorded.spendRecorded).toBe(true)
      expect(recorded.audience).toBe('control')
      expect(recorded.snapshots[0]?.adSpendUsd).toBeNull()
      expect(recorded.snapshots[0]?.views).toBe(88)
      const stored = store.listMetricSnapshots({ accountTrackId: account.id })[0]
      expect(stored?.adSpendUsd).toBe(12.5)
      const okr = createOkrRuntime({ store })
      expect(okr.getOverview(projectId).objective).toBeNull()
    } finally {
      store.close()
    }
  })
})
