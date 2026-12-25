import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ManagerTurn } from '../../shared/manager-contracts'
import type { ManagerPolicy } from '../../shared/manager-contracts'
import { IPC_CHANNELS } from '../../shared/ipc'
import { createBotRuntime } from '../bot/runtime'
import { managerTaskStateVersion } from '../bot/manager-versions'
import {
  ManagerSettingsRevisionConflictError,
  readManagerSettingsView,
  updateManagerSettingsChecked
} from '../bot/manager-settings-service'
import {
  claimManagerEvents,
  enqueueManagerEvent,
  failManagerEvents,
  getManagerEvent
} from '../db/manager-events'
import {
  defaultManagerPolicy,
  getManagerSettings,
  managerSettingsKey,
  updateManagerSettings
} from '../db/manager-policy'
import { isManagerActionRecorded } from '../db/manager-state'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { createUtilityRuntime } from '../index'
import type { runStructuredCli } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'
import { allowFreeManagerRuntime } from './manager-cost-test-support'

const AUTO_KEYS = [
  'autoDispatchApprovedTasks',
  'autoReprioritizePendingTasks',
  'autoReviewInternalDeliveries',
  'autoRecoverFailedTasks'
] as const

let tempDir: string
const stores: AdeStore[] = []

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-manager-settings-'))
})

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // already closed
    }
  }
  rmSync(tempDir, { recursive: true, force: true })
})

function setup(policy: Partial<ManagerPolicy> = {}, enabled = true): { store: AdeStore; projectId: string } {
  const store = new AdeStore(':memory:')
  stores.push(store)
  const project = store.createProject({
    name: 'INT-11 设置测试项目',
    category: 'SaaS',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  })
  allowFreeManagerRuntime(store, project.id, 'cli_codex')
  if (enabled) {
    updateManagerSettings(store, project.id, { enabled: true, policy })
  }
  return { store, projectId: project.id }
}

function auditRows(store: AdeStore, projectId: string) {
  return store.listAuditLogs(projectId, 500).filter((row) => row.action === 'manager.settings_updated')
}

function recoverAction(taskId: string, expectedVersion: number, actionId: string): NonNullable<ManagerTurn['actions']>[number] {
  return {
    actionId,
    targetRef: taskId,
    expectedVersion,
    reason: '失败任务按原契约重试',
    action: { kind: 'resolve_blocker', payload: { taskId, strategy: 'retry' } }
  }
}

function scriptedCli(turns: readonly ManagerTurn[]): { runner: typeof runStructuredCli; calls: string[] } {
  let index = 0
  const calls: string[] = []
  const runner = (async (request: { prompt: string }) => {
    calls.push(request.prompt)
    const turn = turns[Math.min(index, turns.length - 1)]!
    index += 1
    return { data: turn, modelUsed: 'test-model' }
  }) as unknown as typeof runStructuredCli
  return { runner, calls }
}

function createBot(store: AdeStore, runner: typeof runStructuredCli) {
  return createBotRuntime({
    store,
    guardrails: new GuardrailEngine(store, getToolSpec),
    dataDir: tempDir,
    getSkills: () => [],
    cliRunnerOverride: runner
  })
}

describe('INT-11A 设置版本、逐项授权与前后差异审计', () => {
  it('新项目默认启用、版本 0、策略全开（能力解锁）；逐项关闭/打开读回一致且版本递增', () => {
    const store = new AdeStore(':memory:')
    stores.push(store)
    const project = store.createProject({ name: '默认项目', category: 'SaaS' })
    const initial = readManagerSettingsView(store, project.id)
    // V1.5 能力默认解锁 §2.1：没有设置记录的项目 enabled=true、六个开关全开、上限 3/20
    expect(initial.settings.enabled).toBe(true)
    expect(initial.settings.policy).toEqual(defaultManagerPolicy())
    expect(initial.revision).toBe(0)
    expect(initial.updatedAt).toBe('')
    expect(initial.lastModifiedBy).toBeNull()
    // V1.5 费用默认放开：没做过决定的项目读取为默认授权（已生效、订阅语义、通配运行时），库里没有行
    expect(initial.costAuthorization).toMatchObject({
      status: 'active',
      billingMode: 'subscription',
      origin: 'default',
      authorizationId: `default:${project.id}`
    })
    expect(Array.isArray(initial.runtimeBindings)).toBe(true)
    expect(initial.runtimes).toEqual([])
    expect(initial.runtimesProbedAt).toBe('')
    expect(initial.needsManualEvents).toEqual([])

    // 对照：显式关闭后按存值读回，不随默认值翻转
    let view = updateManagerSettingsChecked(store, project.id, { enabled: false }, { expectedRevision: 0, actor: 'ceo' })
    expect(view.revision).toBe(1)
    expect(view.updatedAt).not.toBe('')
    expect(view.lastModifiedBy).toBe('ceo')
    expect(view.settings.enabled).toBe(false)
    expect(view.updatedAt).toBe(view.settings.updatedAt)
    expect(getManagerSettings(store, project.id)).toMatchObject({ enabled: false, revision: 1 })
    view = updateManagerSettingsChecked(store, project.id, { enabled: true }, { expectedRevision: 1, actor: 'ceo' })
    expect(view.settings.enabled).toBe(true)
    expect(view.revision).toBe(2)

    for (const key of AUTO_KEYS) {
      const off = updateManagerSettingsChecked(
        store,
        project.id,
        { policy: { [key]: false } },
        { expectedRevision: view.revision, actor: 'ceo' }
      )
      expect(off.revision).toBe(view.revision + 1)
      expect(off.settings.policy[key]).toBe(false)
      for (const other of AUTO_KEYS) {
        if (other !== key) expect(off.settings.policy[other]).toBe(true)
      }
      view = off
      const on = updateManagerSettingsChecked(
        store,
        project.id,
        { policy: { [key]: true } },
        { expectedRevision: view.revision, actor: 'ceo' }
      )
      expect(on.settings.policy[key]).toBe(true)
      expect(on.revision).toBe(view.revision + 1)
      view = on
    }

    const zero = updateManagerSettingsChecked(
      store,
      project.id,
      { policy: { maxRecoveryAttempts: 0, maxAdditionalTasks: 0 } },
      { expectedRevision: view.revision, actor: 'ceo' }
    )
    expect(zero.settings.policy.maxRecoveryAttempts).toBe(0)
    expect(zero.settings.policy.maxAdditionalTasks).toBe(0)
    view = zero

    const positive = updateManagerSettingsChecked(
      store,
      project.id,
      { policy: { maxRecoveryAttempts: 3, maxAdditionalTasks: 7 } },
      { expectedRevision: view.revision, actor: 'ceo' }
    )
    expect(positive.settings.policy.maxRecoveryAttempts).toBe(3)
    expect(positive.settings.policy.maxAdditionalTasks).toBe(7)
    expect(getManagerSettings(store, project.id).policy).toMatchObject({
      maxRecoveryAttempts: 3,
      maxAdditionalTasks: 7
    })
    view = positive

    const backToZero = updateManagerSettingsChecked(
      store,
      project.id,
      { policy: { maxRecoveryAttempts: 0 } },
      { expectedRevision: view.revision, actor: 'ceo' }
    )
    expect(backToZero.settings.policy.maxRecoveryAttempts).toBe(0)
    expect(backToZero.settings.policy.maxAdditionalTasks).toBe(7)
  })

  it('每次写入只有一条带 before/after 与字段差异的审计', () => {
    const store = new AdeStore(':memory:')
    stores.push(store)
    const project = store.createProject({ name: '审计项目', category: 'SaaS' })

    // 默认项目 enabled 已是 true：写 false 产生真实的字段差异（V1.5 默认解锁后的对照）
    updateManagerSettingsChecked(store, project.id, { enabled: false }, { expectedRevision: 0, actor: 'ceo' })
    let rows = auditRows(store, project.id)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.actor).toBe('ceo')
    expect(rows[0]!.eventType).toBe('manager_settings')
    expect(JSON.parse(rows[0]!.beforeJson!)).toMatchObject({ enabled: true, revision: 0 })
    expect(JSON.parse(rows[0]!.afterJson!)).toMatchObject({ enabled: false, revision: 1 })
    expect(JSON.parse(rows[0]!.metadataJson).changes).toEqual([
      { field: 'enabled', before: true, after: false }
    ])

    updateManagerSettingsChecked(
      store,
      project.id,
      { policy: { autoRecoverFailedTasks: false, maxRecoveryAttempts: 2 } },
      { expectedRevision: 1, actor: 'operator-a' }
    )
    rows = auditRows(store, project.id)
    expect(rows).toHaveLength(2)
    const latest = rows[0]!
    expect(latest.actor).toBe('operator-a')
    // before 是上一次写入后的存值（enabled 已关，策略仍是默认解锁值）
    expect(JSON.parse(latest.beforeJson!)).toMatchObject({
      revision: 1,
      policy: { autoRecoverFailedTasks: true, maxRecoveryAttempts: 3 }
    })
    expect(JSON.parse(latest.afterJson!)).toMatchObject({
      revision: 2,
      policy: { autoRecoverFailedTasks: false, maxRecoveryAttempts: 2 }
    })
    expect(JSON.parse(latest.metadataJson).changes).toEqual([
      { field: 'policy.autoRecoverFailedTasks', before: true, after: false },
      { field: 'policy.maxRecoveryAttempts', before: 3, after: 2 }
    ])
    expect(rows[1]!.afterJson).not.toBeNull()
  })

  it('旧 revision 提交被拒绝且没有写入、没有新审计', () => {
    const { store, projectId } = setup({ autoDispatchApprovedTasks: true }, true)
    const before = getManagerSettings(store, projectId)
    expect(before.revision).toBe(1)
    const auditBefore = auditRows(store, projectId).length

    let thrown: unknown
    try {
      updateManagerSettingsChecked(
        store,
        projectId,
        { enabled: false, policy: { autoDispatchApprovedTasks: false } },
        { expectedRevision: 0, actor: 'stale-window' }
      )
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(ManagerSettingsRevisionConflictError)
    expect((thrown as Error).message).toContain('设置已被其他窗口修改，请刷新后重试')
    expect((thrown as ManagerSettingsRevisionConflictError).currentRevision).toBe(1)
    expect(getManagerSettings(store, projectId)).toEqual(before)
    expect(auditRows(store, projectId)).toHaveLength(auditBefore)
  })

  it('撤销授权（关闭对应自动动作开关）也会让 revision 递增，旧窗口随后被拒绝', () => {
    const { store, projectId } = setup({ autoDispatchApprovedTasks: true, autoRecoverFailedTasks: true }, true)
    const before = readManagerSettingsView(store, projectId)
    const revoked = updateManagerSettingsChecked(
      store,
      projectId,
      { policy: { autoDispatchApprovedTasks: false, autoRecoverFailedTasks: false } },
      { expectedRevision: before.revision, actor: 'ceo' }
    )
    expect(revoked.revision).toBe(before.revision + 1)
    // 只关被撤销的两个开关；其余键按存值保留（默认解锁后不是全关形状，见 §2.6 处置）
    expect(revoked.settings.policy.autoDispatchApprovedTasks).toBe(false)
    expect(revoked.settings.policy.autoRecoverFailedTasks).toBe(false)
    expect(() =>
      updateManagerSettingsChecked(store, projectId, { enabled: true }, { expectedRevision: before.revision, actor: 'old-window' })
    ).toThrow(/设置已被其他窗口修改/)
    expect(getManagerSettings(store, projectId).revision).toBe(revoked.revision)
  })

  it('旧 JSON 没有 revision/updatedAt 时按 0 / 空串读取且不回退到默认值', () => {
    const store = new AdeStore(':memory:')
    stores.push(store)
    const project = store.createProject({ name: '升级项目', category: 'SaaS' })
    store.db
      .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
      .run(
        managerSettingsKey(project.id),
        JSON.stringify({
          enabled: true,
          policy: {
            autoDispatchApprovedTasks: true,
            autoReviewInternalDeliveries: true,
            maxRecoveryAttempts: 4,
            maxAdditionalTasks: 9
          }
        }),
        '2026-12-01T00:00:00.000Z'
      )
    const legacy = getManagerSettings(store, project.id)
    expect(legacy).toMatchObject({
      enabled: true,
      revision: 0,
      updatedAt: '',
      policy: { autoDispatchApprovedTasks: true, autoReviewInternalDeliveries: true, maxRecoveryAttempts: 4, maxAdditionalTasks: 9 }
    })
    const updated = updateManagerSettings(store, project.id, { policy: { maxAdditionalTasks: 2 } })
    expect(updated.revision).toBe(1)
    expect(updated.policy.autoDispatchApprovedTasks).toBe(true)
    expect(updated.policy.maxRecoveryAttempts).toBe(4)
    expect(getManagerSettings(store, project.id).policy.maxAdditionalTasks).toBe(2)
  })

  it('跨项目隔离：A 的设置不影响 B；不存在的项目被拒绝；非法入参被 zod 拒绝', () => {
    const store = new AdeStore(':memory:')
    stores.push(store)
    const a = store.createProject({ name: '项目 A', category: 'SaaS' })
    const b = store.createProject({ name: '项目 B', category: 'SaaS' })
    updateManagerSettingsChecked(
      store,
      a.id,
      { enabled: true, policy: { autoDispatchApprovedTasks: true, maxAdditionalTasks: 5 } },
      { expectedRevision: 0, actor: 'ceo' }
    )
    const bView = readManagerSettingsView(store, b.id)
    // B 项目从未保存过设置：读到的就是产品默认（能力解锁）
    expect(bView.settings.enabled).toBe(true)
    expect(bView.settings.policy).toEqual(defaultManagerPolicy())
    expect(bView.revision).toBe(0)
    expect(readManagerSettingsView(store, a.id).settings.policy.autoDispatchApprovedTasks).toBe(true)

    expect(() => readManagerSettingsView(store, 'no-such-project')).toThrow(/项目不存在/)
    expect(() =>
      updateManagerSettingsChecked(store, 'no-such-project', { enabled: true }, { expectedRevision: 0, actor: 'ceo' })
    ).toThrow(/项目不存在/)

    const before = getManagerSettings(store, b.id)
    expect(() =>
      updateManagerSettingsChecked(
        store,
        b.id,
        { policy: { autoDispatchApprovedTasks: 'yes' } } as unknown as { policy: Partial<ManagerPolicy> },
        { expectedRevision: 0, actor: 'ceo' }
      )
    ).toThrow()
    expect(() =>
      updateManagerSettingsChecked(
        store,
        b.id,
        { policy: { maxRecoveryAttempts: -1 } },
        { expectedRevision: 0, actor: 'ceo' }
      )
    ).toThrow()
    expect(() =>
      updateManagerSettingsChecked(
        store,
        b.id,
        { policy: { maxAdditionalTasks: 1.5 } },
        { expectedRevision: 0, actor: 'ceo' }
      )
    ).toThrow()
    expect(() =>
      updateManagerSettingsChecked(
        store,
        b.id,
        { policy: { unknownField: true } } as unknown as { policy: Partial<ManagerPolicy> },
        { expectedRevision: 0, actor: 'ceo' }
      )
    ).toThrow()
    expect(() =>
      updateManagerSettingsChecked(store, b.id, { enabled: true }, { expectedRevision: -1, actor: 'ceo' })
    ).toThrow()
    expect(getManagerSettings(store, b.id)).toEqual(before)
  })
})

describe('INT-11A 暂停语义：事件不领取、对话可用、恢复后处理', () => {
  it('暂停时不领取事件；CEO 消息仍有回复但自动动作 approval_required；恢复后事件被处理', async () => {
    const { store, projectId } = setup({ autoRecoverFailedTasks: true, maxRecoveryAttempts: 2 })
    const task = store.createTask({ projectId, taskType: 'general', agentRole: 'coordinator', title: '失败待恢复任务' })
    const failed = store.transitionTask({ taskId: task.id, toStatus: 'failed', actor: 'bot', reason: '超时' })
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    const version = managerTaskStateVersion(failed)
    const script = scriptedCli([
      { reply: '已收到，暂停期间只回复。', actions: [recoverAction(task.id, version, 'paused-recover')] },
      { reply: '暂停中，动作未执行，等待恢复。' },
      { reply: '现在恢复处理。', actions: [recoverAction(task.id, version, 'resumed-recover')] },
      { reply: '已重新排队。' }
    ])
    const bot = createBot(store, script.runner)
    enqueueManagerEvent(store, projectId, {
      eventId: 'ev-paused',
      type: 'task_failed',
      ref: task.id,
      occurredAt: new Date().toISOString(),
      stateVersion: version
    })
    store.setBotPaused(projectId, true)

    const paused = await bot.processManagerEvents(projectId)
    expect(paused).toEqual({
      status: 'empty',
      eventIds: [],
      remainingPending: 1,
      error: '项目已暂停，Manager 的自动处理已暂停'
    })
    expect(getManagerEvent(store, 'ev-paused')).toMatchObject({ status: 'pending', attemptCount: 0 })
    expect(script.calls).toHaveLength(0)

    const all = await bot.processManagerEventsForAllProjects()
    expect(all.find((row) => row.projectId === projectId)?.result.error).toBe('项目已暂停，Manager 的自动处理已暂停')
    expect(script.calls).toHaveLength(0)
    expect(getManagerEvent(store, 'ev-paused')?.status).toBe('pending')

    const created = await bot.send(projectId, '现在项目怎么样？')
    const reply = created.at(-1)!
    expect(reply.role).toBe('bot')
    expect(reply.text).toContain('暂停中，动作未执行，等待恢复。')
    expect(reply.text).not.toContain('【管理动作回执】')
    expect(reply.text).not.toContain('approval_required')
    expect(reply.text).not.toContain('paused-recover')
    expect(store.getTask(task.id)?.status).toBe('failed')
    expect(isManagerActionRecorded(store, projectId, 'paused-recover')).toBe(false)
    expect(getManagerEvent(store, 'ev-paused')?.status).toBe('pending')

    store.setBotPaused(projectId, false)
    const resumed = await bot.processManagerEvents(projectId, { force: true })
    expect(resumed.status).toBe('processed')
    expect(resumed.eventIds).toContain('ev-paused')
    expect(store.getTask(task.id)?.status).toBe('todo')
    expect(isManagerActionRecorded(store, projectId, 'resumed-recover')).toBe(true)
    expect(getManagerEvent(store, 'ev-paused')?.status).toBe('processed')
  })

  it('排队的回合按修改后的策略重新核验：撤权后拒绝，重新授权后生效', async () => {
    const { store, projectId } = setup({ autoRecoverFailedTasks: true, maxRecoveryAttempts: 3 })
    const task = store.createTask({ projectId, taskType: 'general', agentRole: 'coordinator', title: '排队中的恢复任务' })
    const failed = store.transitionTask({ taskId: task.id, toStatus: 'failed', actor: 'bot', reason: '超时' })
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    const version = managerTaskStateVersion(failed)

    enqueueManagerEvent(store, projectId, {
      eventId: 'ev-queued',
      type: 'task_failed',
      ref: task.id,
      occurredAt: new Date().toISOString(),
      stateVersion: version
    })
    let view = readManagerSettingsView(store, projectId)
    view = updateManagerSettingsChecked(
      store,
      projectId,
      { policy: { autoRecoverFailedTasks: false } },
      { expectedRevision: view.revision, actor: 'ceo' }
    )

    const deniedScript = scriptedCli([
      { reply: '尝试恢复。', actions: [recoverAction(task.id, version, 'queued-rejected')] },
      { reply: '动作未获授权，等待处理。' }
    ])
    const deniedBot = createBot(store, deniedScript.runner)
    const denied = await deniedBot.processManagerEvents(projectId, { force: true })
    expect(denied.status).toBe('processed')
    expect(denied.result?.receipts[0]).toMatchObject({ actionId: 'queued-rejected', status: 'rejected' })
    expect(denied.result?.receipts[0]?.reason).toContain('未授权自动恢复失败任务')
    expect(store.getTask(task.id)?.status).toBe('failed')
    expect(isManagerActionRecorded(store, projectId, 'queued-rejected')).toBe(false)

    view = updateManagerSettingsChecked(
      store,
      projectId,
      { policy: { autoRecoverFailedTasks: true } },
      { expectedRevision: view.revision, actor: 'ceo' }
    )
    enqueueManagerEvent(store, projectId, {
      eventId: 'ev-queued-2',
      type: 'task_failed',
      ref: task.id,
      occurredAt: new Date().toISOString(),
      stateVersion: version
    })
    const allowedScript = scriptedCli([
      { reply: '现在恢复。', actions: [recoverAction(task.id, version, 'queued-applied')] },
      { reply: '已重新排队。' }
    ])
    const allowedBot = createBot(store, allowedScript.runner)
    const allowed = await allowedBot.processManagerEvents(projectId, { force: true })
    expect(allowed.status).toBe('processed')
    expect(allowed.result?.receipts[0]).toMatchObject({ actionId: 'queued-applied', status: 'applied' })
    expect(store.getTask(task.id)?.status).toBe('todo')
    expect(isManagerActionRecorded(store, projectId, 'queued-applied')).toBe(true)
  })

  it('重试的回合同样按新策略重新核验：失败退避期间撤权，重试被拒；补回授权后处理', async () => {
    const { store, projectId } = setup({ autoRecoverFailedTasks: true, maxRecoveryAttempts: 3 })
    const task = store.createTask({ projectId, taskType: 'general', agentRole: 'coordinator', title: '重试中的恢复任务' })
    const failed = store.transitionTask({ taskId: task.id, toStatus: 'failed', actor: 'bot', reason: '超时' })
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    const version = managerTaskStateVersion(failed)
    enqueueManagerEvent(store, projectId, {
      eventId: 'ev-retry',
      type: 'task_failed',
      ref: task.id,
      occurredAt: new Date().toISOString(),
      stateVersion: version
    })

    // 第一次处理：模型调用失败，事件排定退避重试
    const failingRunner = (async () => {
      throw new Error('临时错误 503')
    }) as unknown as typeof runStructuredCli
    const first = await createBot(store, failingRunner).processManagerEvents(projectId, { force: true })
    expect(first.status).toBe('failed')
    expect(first.failureKind).toBe('retryable')
    expect(getManagerEvent(store, 'ev-retry')).toMatchObject({ status: 'pending', attemptCount: 1 })

    let view = readManagerSettingsView(store, projectId)
    view = updateManagerSettingsChecked(
      store,
      projectId,
      { policy: { autoRecoverFailedTasks: false } },
      { expectedRevision: view.revision, actor: 'ceo' }
    )
    const deniedScript = scriptedCli([
      { reply: '重试时尝试恢复。', actions: [recoverAction(task.id, version, 'retry-rejected')] },
      { reply: '重试被拒，等待授权。' }
    ])
    const denied = await createBot(store, deniedScript.runner).processManagerEvents(projectId, { force: true })
    expect(denied.status).toBe('processed')
    expect(denied.result?.receipts[0]).toMatchObject({ actionId: 'retry-rejected', status: 'rejected' })
    expect(store.getTask(task.id)?.status).toBe('failed')

    view = updateManagerSettingsChecked(
      store,
      projectId,
      { policy: { autoRecoverFailedTasks: true } },
      { expectedRevision: view.revision, actor: 'ceo' }
    )
    enqueueManagerEvent(store, projectId, {
      eventId: 'ev-retry-2',
      type: 'task_failed',
      ref: task.id,
      occurredAt: new Date().toISOString(),
      stateVersion: version
    })
    const allowedScript = scriptedCli([
      { reply: '重新授权后恢复。', actions: [recoverAction(task.id, version, 'retry-applied')] },
      { reply: '已重新排队。' }
    ])
    const allowed = await createBot(store, allowedScript.runner).processManagerEvents(projectId, { force: true })
    expect(allowed.status).toBe('processed')
    expect(allowed.result?.receipts[0]).toMatchObject({ actionId: 'retry-applied', status: 'applied' })
    expect(store.getTask(task.id)?.status).toBe('todo')
  })
})

describe('INT-11A 类型化 IPC：读、改、旧版本、不存在或跨项目 ID、人工恢复事件', () => {
  it('经 utility RPC 的 GET/UPDATE 与事件人工恢复通道', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ade-manager-settings-rpc-'))
    const runtime = createUtilityRuntime({
      dataDir: dir,
      dbPath: join(dir, 'ade.sqlite'),
      skillsDir: join(dir, 'skills')
    })
    try {
      const store = runtime.store
      const project = store.createProject({ name: 'RPC 项目 A', category: 'SaaS' })
      const other = store.createProject({ name: 'RPC 项目 B', category: 'SaaS' })

      const got = await runtime.handleRequest({
        id: 'get-1',
        method: IPC_CHANNELS.MANAGER_SETTINGS_GET,
        params: { projectId: project.id }
      })
      expect(got.ok).toBe(true)
      expect(got.result).toMatchObject({
        projectId: project.id,
        revision: 0,
        updatedAt: '',
        // 从未保存过设置的项目：IPC 读到的就是产品默认（能力解锁）
        settings: { enabled: true, revision: 0, policy: defaultManagerPolicy() },
        // V1.5 费用默认放开：IPC 读到的费用授权是读取时计算的默认授权
        costAuthorization: { status: 'active', origin: 'default', authorizationId: `default:${project.id}`, projectId: project.id }
      })
      expect(Array.isArray((got.result as { runtimeBindings: unknown[] }).runtimeBindings)).toBe(true)

      const updated = await runtime.handleRequest({
        id: 'update-1',
        method: IPC_CHANNELS.MANAGER_SETTINGS_UPDATE,
        params: {
          projectId: project.id,
          expectedRevision: 0,
          patch: { enabled: true, policy: { autoDispatchApprovedTasks: true, maxRecoveryAttempts: 3 } }
        }
      })
      expect(updated.ok).toBe(true)
      expect(updated.result).toMatchObject({
        revision: 1,
        lastModifiedBy: 'ceo',
        settings: {
          enabled: true,
          revision: 1,
          // 写回整行：未提到的键按默认值原样落库（maxAdditionalTasks 仍是默认 20）
          policy: { autoDispatchApprovedTasks: true, maxRecoveryAttempts: 3, maxAdditionalTasks: 20 }
        }
      })
      expect(getManagerSettings(store, project.id)).toMatchObject({ enabled: true, revision: 1 })

      const stale = await runtime.handleRequest({
        id: 'stale',
        method: IPC_CHANNELS.MANAGER_SETTINGS_UPDATE,
        params: { projectId: project.id, expectedRevision: 0, patch: { enabled: false } }
      })
      expect(stale.ok).toBe(false)
      expect(stale.error).toContain('设置已被其他窗口修改，请刷新后重试')
      expect(getManagerSettings(store, project.id)).toMatchObject({ enabled: true, revision: 1 })

      const invalidType = await runtime.handleRequest({
        id: 'invalid-type',
        method: IPC_CHANNELS.MANAGER_SETTINGS_UPDATE,
        params: { projectId: project.id, expectedRevision: 1, patch: { policy: { autoDispatchApprovedTasks: 'yes' } } }
      })
      expect(invalidType.ok).toBe(false)
      const extraField = await runtime.handleRequest({
        id: 'extra-field',
        method: IPC_CHANNELS.MANAGER_SETTINGS_UPDATE,
        params: { projectId: project.id, expectedRevision: 1, patch: { policy: { nope: true } } }
      })
      expect(extraField.ok).toBe(false)
      expect(getManagerSettings(store, project.id).revision).toBe(1)

      const missing = await runtime.handleRequest({
        id: 'missing',
        method: IPC_CHANNELS.MANAGER_SETTINGS_GET,
        params: { projectId: 'no-such-project' }
      })
      expect(missing.ok).toBe(false)
      expect(missing.error).toContain('项目不存在')
      const missingUpdate = await runtime.handleRequest({
        id: 'missing-update',
        method: IPC_CHANNELS.MANAGER_SETTINGS_UPDATE,
        params: { projectId: 'no-such-project', expectedRevision: 0, patch: { enabled: true } }
      })
      expect(missingUpdate.ok).toBe(false)

      // 项目 B 不继承 A 的设置
      const otherView = await runtime.handleRequest({
        id: 'get-b',
        method: IPC_CHANNELS.MANAGER_SETTINGS_GET,
        params: { projectId: other.id }
      })
      expect(otherView.ok).toBe(true)
      expect(otherView.result).toMatchObject({
        revision: 0,
        settings: { enabled: true, revision: 0, policy: defaultManagerPolicy() }
      })

      // 构造一条 needs_manual 事件
      enqueueManagerEvent(store, project.id, {
        eventId: 'rpc-manual',
        type: 'metric_updated',
        ref: 'metric-1',
        occurredAt: new Date().toISOString(),
        stateVersion: 0
      })
      const claims = claimManagerEvents(store, project.id, ['rpc-manual'], 'turn-rpc')
      expect(claims).toHaveLength(1)
      failManagerEvents(store, project.id, claims, { error: '额度用完，需要人工处理', manual: true })

      const manualList = await runtime.handleRequest({
        id: 'manual-list',
        method: IPC_CHANNELS.MANAGER_EVENTS_LIST_MANUAL,
        params: { projectId: project.id }
      })
      expect(manualList.ok).toBe(true)
      expect(manualList.result).toMatchObject([
        {
          eventId: 'rpc-manual',
          type: 'metric_updated',
          ref: 'metric-1',
          attemptCount: 1,
          maxAttempts: 3,
          lastError: '额度用完，需要人工处理'
        }
      ])
      const viewWithManual = readManagerSettingsView(store, project.id)
      expect(viewWithManual.needsManualEvents.map((row) => row.eventId)).toEqual(['rpc-manual'])

      // 跨项目 eventId：B 项目下恢复 A 的事件被拒绝
      const cross = await runtime.handleRequest({
        id: 'cross-retry',
        method: IPC_CHANNELS.MANAGER_EVENT_RETRY,
        params: { projectId: other.id, eventId: 'rpc-manual' }
      })
      expect(cross.ok).toBe(true)
      expect(cross.result).toMatchObject({ retried: false, eventId: 'rpc-manual', drainStatus: null })
      expect(getManagerEvent(store, 'rpc-manual')?.status).toBe('needs_manual')

      // 正确项目：恢复为 pending； paused 时立即处理得到暂停回执
      store.setBotPaused(project.id, true)
      const retried = await runtime.handleRequest({
        id: 'retry',
        method: IPC_CHANNELS.MANAGER_EVENT_RETRY,
        params: { projectId: project.id, eventId: 'rpc-manual' }
      })
      expect(retried.ok).toBe(true)
      expect(retried.result).toMatchObject({
        retried: true,
        eventId: 'rpc-manual',
        drainStatus: 'empty',
        error: '项目已暂停，Manager 的自动处理已暂停',
        remainingPending: 1
      })
      expect(getManagerEvent(store, 'rpc-manual')?.status).toBe('pending')

      const missingEvent = await runtime.handleRequest({
        id: 'retry-missing',
        method: IPC_CHANNELS.MANAGER_EVENT_RETRY,
        params: { projectId: project.id, eventId: 'no-such-event' }
      })
      expect(missingEvent.ok).toBe(true)
      expect(missingEvent.result).toMatchObject({ retried: false, drainStatus: null })
    } finally {
      runtime.store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
