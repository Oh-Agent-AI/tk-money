import { afterEach, describe, expect, it } from 'vitest'
import type { ScheduleTrigger } from '../../shared/scheduler-contracts'
import { AdeStore } from '../db/store'
import { updateManagerSettings } from '../db/manager-policy'
import {
  createSchedule,
  getSchedule,
  getSchedulerCheck,
  listSchedulerChecks,
  listSchedulerOccurrences,
  updateSchedule
} from '../db/scheduler'
import {
  dispatchSchedulerChecks,
  materializeDueScheduleChecks,
  runScheduleNow,
  runSchedulerTick
} from '../scheduler/service'
import { allowFreeManagerRuntime } from './manager-cost-test-support'

const stores: AdeStore[] = []

afterEach(() => {
  for (const store of stores.splice(0)) {
    try { store.close() } catch { /* already closed */ }
  }
})

function newStore(): AdeStore {
  const store = new AdeStore(':memory:')
  stores.push(store)
  return store
}

function makeReadyProject(store: AdeStore): string {
  const projectId = store.createProject({ name: 'OPT-1A 调度', category: 'SaaS' }).id
  updateManagerSettings(store, projectId, { enabled: true })
  allowFreeManagerRuntime(store, projectId, 'cli_codex')
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
  return projectId
}

const DAILY_09_UTC: ScheduleTrigger = { kind: 'daily', localTime: '09:00' }

describe('OPT-1A 调度 precheck 与错过宽限', () => {
  it('默认 missedRunGraceMinutes 为 null，离线错过仍按原策略补跑', () => {
    const store = newStore()
    const projectId = makeReadyProject(store)
    const schedule = createSchedule(store, {
      projectId,
      name: '每日检查',
      purpose: 'verification',
      trigger: DAILY_09_UTC,
      timezone: 'UTC',
      now: '2026-03-01T00:00:00.000Z'
    })
    expect(schedule.missedRunGraceMinutes).toBeNull()
    expect(schedule.precheck).toBeNull()
    const materialized = materializeDueScheduleChecks(store, '2026-03-05T10:00:00.000Z')
    expect(materialized.checks).toHaveLength(1)
    expect(materialized.checks[0]!.status).toBe('candidate')
    expect(materialized.checks[0]!.missedCount).toBe(5)
  })

  it('超出 missedRunGraceMinutes 的未跑槽位截断为 skipped_missed_grace，宽限内槽位仍物化', () => {
    const store = newStore()
    const projectId = makeReadyProject(store)
    const schedule = createSchedule(store, {
      projectId,
      name: '带宽限的每日检查',
      purpose: 'verification',
      trigger: DAILY_09_UTC,
      timezone: 'UTC',
      missedRunGraceMinutes: 30,
      now: '2026-03-01T00:00:00.000Z'
    })
    const materialized = materializeDueScheduleChecks(store, '2026-03-03T09:20:00.000Z')
    const skipped = listSchedulerChecks(store, { projectId, status: 'skipped_missed_grace' })
    const candidates = listSchedulerChecks(store, { projectId, status: 'candidate' })
    expect(skipped).toHaveLength(1)
    expect(candidates).toHaveLength(1)
    expect(candidates[0]!.sources.map((source) => source.slotKey)).toEqual(['2026-03-03T09:00'])
    const occurrences = listSchedulerOccurrences(store, { scheduleId: schedule.id })
    expect(occurrences.filter((item) => item.skipStatus === 'skipped_missed_grace').map((item) => item.slotKey)).toEqual([
      '2026-03-01T09:00',
      '2026-03-02T09:00'
    ])
    expect(occurrences.find((item) => item.slotKey === '2026-03-03T09:00')?.skipStatus).toBe('materialized')
    expect(getSchedule(store, schedule.id)!.nextRunAt).toBe('2026-03-04T09:00:00.000Z')
    expect(materialized.occurrenceCount).toBe(3)
  })

  it('precheck 非 0 时记 skipped_precheck，不入队 Manager 事件', () => {
    const store = newStore()
    const projectId = makeReadyProject(store)
    createSchedule(store, {
      projectId,
      name: '前置失败',
      purpose: 'verification',
      trigger: DAILY_09_UTC,
      timezone: 'UTC',
      actor: 'ceo',
      precheck: { command: 'exit 7', timeoutMs: 5_000 },
      now: '2026-03-01T00:00:00.000Z'
    })
    const tick = runSchedulerTick(store, '2026-03-01T09:01:00.000Z')
    expect(tick.dispatch.enqueued).toHaveLength(0)
    const checks = listSchedulerChecks(store, { projectId })
    expect(checks).toHaveLength(1)
    expect(checks[0]!.status).toBe('skipped_precheck')
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM manager_events WHERE type = 'scheduled_check'").get()).toMatchObject({ n: 0 })
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM production_cost_reservations WHERE project_id = ?").get(projectId)).toMatchObject({ n: 0 })
  })

  it('precheck 超时会终止子进程并记 skipped_precheck', () => {
    const store = newStore()
    const projectId = makeReadyProject(store)
    createSchedule(store, {
      projectId,
      name: '前置超时',
      purpose: 'verification',
      trigger: DAILY_09_UTC,
      timezone: 'UTC',
      actor: 'reviewed_project_config',
      precheck: { command: `"${process.execPath}" -e "setTimeout(() => {}, 5000)"`, timeoutMs: 200 },
      now: '2026-03-01T00:00:00.000Z'
    })
    const started = Date.now()
    const tick = runSchedulerTick(store, '2026-03-01T09:01:00.000Z')
    expect(Date.now() - started).toBeLessThan(4_000)
    expect(tick.dispatch.enqueued).toHaveLength(0)
    expect(listSchedulerChecks(store, { projectId })[0]!.status).toBe('skipped_precheck')
    expect(listSchedulerChecks(store, { projectId })[0]!.lastGateCode).toBe('SCHEDULER_PRECHECK_TIMEOUT')
  })

  it('precheck 返回 0 时照常入队', () => {
    const store = newStore()
    const projectId = makeReadyProject(store)
    createSchedule(store, {
      projectId,
      name: '前置通过',
      purpose: 'verification',
      trigger: DAILY_09_UTC,
      timezone: 'UTC',
      actor: 'ceo',
      precheck: { command: 'exit 0', timeoutMs: 5_000 },
      now: '2026-03-01T00:00:00.000Z'
    })
    const tick = runSchedulerTick(store, '2026-03-01T09:01:00.000Z')
    expect(tick.dispatch.enqueued).toHaveLength(1)
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM manager_events WHERE type = 'scheduled_check'").get()).toMatchObject({ n: 1 })
    const event = store.db.prepare("SELECT payload_json FROM manager_events WHERE type = 'scheduled_check'").get() as { payload_json: string }
    const payload = JSON.parse(event.payload_json) as { scheduledFor: string; timezone: string }
    expect(payload.scheduledFor).toBe('2026-03-01T09:00:00.000Z')
    expect(payload.timezone).toBe('UTC')
  })

  it('手动立即运行跳过 precheck，失败命令也不会挡住入队', () => {
    const store = newStore()
    const projectId = makeReadyProject(store)
    const schedule = createSchedule(store, {
      projectId,
      name: '立即运行',
      purpose: 'verification',
      trigger: DAILY_09_UTC,
      timezone: 'UTC',
      actor: 'ceo',
      precheck: { command: 'exit 9', timeoutMs: 5_000 },
      now: '2026-03-01T00:00:00.000Z'
    })
    const result = runScheduleNow(store, schedule.id, '2026-03-01T08:00:00.000Z')
    expect(result.dispatch.enqueued).toHaveLength(1)
    expect(getSchedulerCheck(store, result.check.checkKey)?.status).toBe('queued')
    const event = store.db.prepare("SELECT payload_json FROM manager_events WHERE type = 'scheduled_check'").get() as { payload_json: string }
    const payload = JSON.parse(event.payload_json) as { scheduledFor: string; timezone: string }
    expect(payload.timezone).toBe('UTC')
    expect(payload.scheduledFor).toBe('2026-03-01T08:00:00.000Z')
  })

  it('普通成员或非受控输入不能写入或改写 precheck.command', () => {
    const store = newStore()
    const projectId = makeReadyProject(store)
    expect(() => createSchedule(store, {
      projectId,
      name: '成员写入',
      purpose: 'verification',
      trigger: DAILY_09_UTC,
      timezone: 'UTC',
      actor: 'member',
      precheck: { command: 'exit 0' },
      now: '2026-03-01T00:00:00.000Z'
    })).toThrow(/仅允许 CEO 或受审项目配置/)

    const schedule = createSchedule(store, {
      projectId,
      name: 'CEO 写入',
      purpose: 'verification',
      trigger: DAILY_09_UTC,
      timezone: 'UTC',
      actor: 'ceo',
      precheck: { command: 'exit 0' },
      now: '2026-03-01T00:00:00.000Z'
    })
    expect(() => updateSchedule(store, schedule.id, { precheck: { command: 'rm -rf /' } }, { actor: 'untrusted' }))
      .toThrow(/仅允许 CEO 或受审项目配置/)
    expect(getSchedule(store, schedule.id)!.precheck?.command).toBe('exit 0')
    const updated = updateSchedule(
      store,
      schedule.id,
      { precheck: { command: 'exit 0', timeoutMs: 10_000 } },
      { actor: 'reviewed_project_config' }
    )
    expect(updated.precheck?.timeoutMs).toBe(10_000)
  })

  it('dispatch 可注入 precheck runner，失败时不预占费用', () => {
    const store = newStore()
    const projectId = makeReadyProject(store)
    createSchedule(store, {
      projectId,
      name: '注入失败',
      purpose: 'verification',
      trigger: DAILY_09_UTC,
      timezone: 'UTC',
      actor: 'ceo',
      precheck: { command: 'exit 0' },
      now: '2026-03-01T00:00:00.000Z'
    })
    materializeDueScheduleChecks(store, '2026-03-01T09:01:00.000Z')
    const dispatch = dispatchSchedulerChecks(store, {
      nowMs: Date.parse('2026-03-01T09:01:00.000Z'),
      precheckRunner: () => ({
        ok: false,
        timedOut: false,
        exitCode: 2,
        signal: null,
        reason: 'injected fail'
      })
    })
    expect(dispatch.enqueued).toHaveLength(0)
    expect(listSchedulerChecks(store, { projectId })[0]!.status).toBe('skipped_precheck')
  })
})
