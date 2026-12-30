import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BotMessage } from '../../shared/contracts'
import { MANAGER_ERROR_CODES, type ManagerEvent } from '../../shared/manager-contracts'
import {
  createManagerEventDispatcher,
  ManagerTurnGate,
  renderManagerEventBatch,
  type ManagerEventTurnResult
} from '../bot/manager-events'
import { runWorkflowLoop } from '../bot/workflow'
import { createBotRuntime } from '../bot/runtime'
import { enqueueManagerEvent, getManagerEvent, listPendingManagerEvents } from '../db/manager-events'
import { updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { createOkrRuntime } from '../okr/service'
import { getToolSpec } from '../tools/tool-registry'
import { managerTaskStateVersion } from '../bot/manager-versions'
import type { runStructuredCli } from '../runtime/cli-runner'

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-manager-events-'))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

function event(partial: Partial<ManagerEvent> & Pick<ManagerEvent, 'eventId' | 'type' | 'ref'>): ManagerEvent {
  return {
    occurredAt: new Date().toISOString(),
    stateVersion: 1,
    ...partial
  }
}

/** 一次正常结束的回合结果（如实填满字段：完成判定会读取回执与续接信息）。 */
function turnResult(): ManagerEventTurnResult {
  return {
    result: {
      projectId: '',
      reply: null,
      receipts: [],
      readReceipts: [],
      questions: [],
      claims: [],
      rejectedClaims: [],
      warnings: [],
      continuation: null,
      complete: true,
      stopReason: null,
      budgetState: { modelCalls: 0, toolActions: 0, costUsd: 0, startedAtMs: 0 },
      steps: []
    },
    message: {} as BotMessage
  }
}

function setup(): { store: AdeStore; projectId: string } {
  const store = new AdeStore(':memory:')
  const project = store.createProject({
    name: 'Manager 事件测试',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  allowFreeManagerRuntime(store, project.id, 'cli_codex')
  return { store, projectId: project.id }
}

describe('MGR-08 Manager 事件触发（SPEC V1.1 §10）', () => {
  it('四类事件按 eventId 去重、整批进入同一回合且全部保留', async () => {
    const { store, projectId } = setup()
    try {
      const events = [
        event({ eventId: 'ceo-1', type: 'ceo_request', ref: 'msg-1' }),
        event({ eventId: 'fail-1', type: 'task_failed', ref: 'task-1', stateVersion: 2 }),
        event({ eventId: 'review-1', type: 'task_review_ready', ref: 'task-2', stateVersion: 3 }),
        event({ eventId: 'metric-1', type: 'metric_updated', ref: 'metric-1', stateVersion: 4 })
      ]
      for (const entry of events) {
        expect(enqueueManagerEvent(store, projectId, entry, { note: entry.eventId }).inserted).toBe(true)
      }
      // 重复投递不会覆盖也不会再次唤醒
      const duplicate = enqueueManagerEvent(store, projectId, { ...events[0], stateVersion: 999 }, { note: 'changed' })
      expect(duplicate.inserted).toBe(false)
      expect(duplicate.duplicate).toBe(true)
      expect(getManagerEvent(store, 'ceo-1')?.stateVersion).toBe(1)

      const calls: Array<{ eventIds: string[]; text: string }> = []
      const dispatcher = createManagerEventDispatcher({
        store,
        windowMs: 0,
        runTurn: async ({ text, events: received }) => {
          calls.push({ eventIds: received.map((entry) => entry.eventId), text })
          return turnResult()
        }
      })
      const drained = await dispatcher.drain(projectId)
      expect(drained.status).toBe('processed')
      expect(drained.eventIds).toEqual(['fail-1', 'review-1', 'ceo-1', 'metric-1'])
      expect(calls).toHaveLength(1)
      expect(calls[0].eventIds).toEqual(['fail-1', 'review-1', 'ceo-1', 'metric-1'])
      for (const entry of events) {
        expect(calls[0].text).toContain(entry.eventId)
        expect(calls[0].text).toContain(entry.type)
        expect(calls[0].text).toContain(entry.ref)
        expect(getManagerEvent(store, entry.eventId)?.status).toBe('processed')
      }
      expect(dispatcher.pendingCount(projectId)).toBe(0)
      expect((await dispatcher.drain(projectId)).status).toBe('empty')

      // 已处理事件再次投递仍被去重，不会重新变成 pending
      expect(enqueueManagerEvent(store, projectId, events[0]).duplicate).toBe(true)
      expect(listPendingManagerEvents(store, projectId)).toEqual([])
      expect(renderManagerEventBatch([])).toContain('经营事件唤醒')
    } finally {
      store.close()
    }
  })

  it('ignoreWindowMs 只跳过合并窗口，不忽略退避中的 next_attempt_at，也不改 force 语义', async () => {
    const { store, projectId } = setup()
    try {
      const base = Date.parse('2026-12-15T10:00:00.000Z')
      const windowMs = 10 * 60 * 1000
      let calls = 0
      const dispatcher = createManagerEventDispatcher({
        store,
        windowMs,
        runTurn: async () => {
          calls += 1
          return turnResult()
        }
      })
      enqueueManagerEvent(store, projectId, event({ eventId: 'win-1', type: 'task_failed', ref: 'task-w1' }))
      expect((await dispatcher.drain(projectId, { nowMs: base })).status).toBe('processed')

      enqueueManagerEvent(store, projectId, event({ eventId: 'win-2', type: 'project_idle', ref: 'project-w2' }))
      expect((await dispatcher.drain(projectId, { nowMs: base + 1000 })).status).toBe('rate_limited')
      expect(calls).toBe(1)

      const backedOff = enqueueManagerEvent(store, projectId, event({ eventId: 'win-backoff', type: 'task_failed', ref: 'task-backoff' }))
      void backedOff
      store.db.prepare('UPDATE manager_events SET next_attempt_at = ? WHERE event_id = ?')
        .run(new Date(base + windowMs * 2).toISOString(), 'win-backoff')

      const woken = await dispatcher.drain(projectId, { ignoreWindowMs: true, nowMs: base + 2000 })
      expect(woken.status).toBe('processed')
      expect(woken.eventIds).toEqual(['win-2'])
      expect(calls).toBe(2)
      expect(getManagerEvent(store, 'win-backoff')?.status).toBe('pending')
    } finally {
      store.close()
    }
  })

  it('A4b model_unavailable + 成员模型覆盖时，事件提供核查事实，替补策略由技能决定', () => {
    const { store, projectId } = setup()
    try {
      enqueueManagerEvent(store, projectId, event({
        eventId: 'model-override-failure',
        type: 'member_turn_finished',
        ref: 'turn-model-override'
      }), {
        outcome: 'failed',
        runtimeId: 'cli_kimi',
        memberModelOverride: 'gpt-nonexistent-tk-s9-test-999',
        failure: {
          runtime: 'cli_kimi',
          kind: 'model_unavailable',
          code: null,
          retryable: true,
          message: 'model gpt-nonexistent-tk-s9-test-999 is not listed by session/new'
        },
        failureKind: 'model_unavailable'
      })
      const batch = renderManagerEventBatch([getManagerEvent(store, 'model-override-failure')!])
      expect(batch).toContain('成员模型覆盖：gpt-nonexistent-tk-s9-test-999')
      expect(batch).toContain('failure.kind=model_unavailable')
      expect(batch).toContain('runtime=cli_kimi')
      expect(batch).toContain('retryOfTurnId=失败回合 turnId')
      expect(batch).toContain('原请求义务不会关闭')
      expect(batch).not.toContain('separateIdentity')
    } finally {
      store.close()
    }
  })

  it('A5 member_turn_finished 与 task_failed 的事件提示含「继续解决」职责句；其它事件不带', () => {
    const { store, projectId } = setup()
    try {
      enqueueManagerEvent(store, projectId, event({ eventId: 'turn-a5', type: 'member_turn_finished', ref: 'turn-a5' }))
      enqueueManagerEvent(store, projectId, event({ eventId: 'fail-a5', type: 'task_failed', ref: 'task-a5', stateVersion: 2 }))
      enqueueManagerEvent(store, projectId, event({ eventId: 'review-a5', type: 'task_review_ready', ref: 'task-rv', stateVersion: 3 }))
      const all = listPendingManagerEvents(store, projectId)
      const dutyLine = '成员回合失败或任务失败时，先核对原因与原 CEO 请求；按管理技能继续解决（恢复、改派、换人、新建替补成员并重新委派），只有确实无法通过团队完成时才自己处理，直到交付或确实没有可行方案；只有需要 CEO 授权、经营决策、缺少外部凭据，或可行方案已耗尽时才请求 CEO 介入。'
      const memberBatch = renderManagerEventBatch(all.filter((entry) => entry.type === 'member_turn_finished'))
      expect(memberBatch).toContain('继续解决')
      expect(memberBatch).toContain(dutyLine)
      const failedBatch = renderManagerEventBatch(all.filter((entry) => entry.type === 'task_failed'))
      expect(failedBatch).toContain('继续解决')
      expect(failedBatch).toContain(dutyLine)
      const reviewBatch = renderManagerEventBatch(all.filter((entry) => entry.type === 'task_review_ready'))
      expect(reviewBatch).not.toContain('继续解决')
    } finally {
      store.close()
    }
  })

  it('频控只延后事件：窗口内保持 pending，窗口到或 force 后处理，不丢任何事件', async () => {
    const { store, projectId } = setup()
    try {
      const base = Date.parse('2026-12-15T10:00:00.000Z')
      const windowMs = 10 * 60 * 1000
      let calls = 0
      const dispatcher = createManagerEventDispatcher({
        store,
        windowMs,
        runTurn: async () => {
          calls += 1
          return turnResult()
        }
      })
      enqueueManagerEvent(store, projectId, event({ eventId: 'ev-1', type: 'task_failed', ref: 'task-1' }))
      const first = await dispatcher.drain(projectId, { nowMs: base })
      expect(first.status).toBe('processed')
      expect(calls).toBe(1)

      enqueueManagerEvent(store, projectId, event({ eventId: 'ev-2', type: 'project_idle', ref: 'project-2' }))
      const limited = await dispatcher.drain(projectId, { nowMs: base + 1000 })
      expect(limited.status).toBe('rate_limited')
      expect(limited.nextAllowedAt).toBe(new Date(base + windowMs).toISOString())
      expect(limited.eventIds).toEqual(['ev-2'])
      expect(getManagerEvent(store, 'ev-2')?.status).toBe('pending')
      expect(calls).toBe(1)

      const forced = await dispatcher.drain(projectId, { force: true, nowMs: base + 2000 })
      expect(forced.status).toBe('processed')
      expect(forced.eventIds).toEqual(['ev-2'])
      expect(calls).toBe(2)

      enqueueManagerEvent(store, projectId, event({ eventId: 'ev-3', type: 'task_failed', ref: 'task-3' }))
      const due = await dispatcher.drain(projectId, {
        nowMs: Date.parse(getManagerEvent(store, 'ev-2')!.processedAt!) + windowMs
      })
      expect(due.status).toBe('processed')
      expect(due.eventIds).toEqual(['ev-3'])
      expect(calls).toBe(3)
    } finally {
      store.close()
    }
  })

  it('ceo_request 不压低后台唤醒窗口：处理 CEO 消息后，后台任务事件仍可立即唤醒（Fix 2a 回归）', async () => {
    const { store, projectId } = setup()
    try {
      const base = Date.parse('2026-12-15T10:00:00.000Z')
      const windowMs = 10 * 60 * 1000
      let calls = 0
      const dispatcher = createManagerEventDispatcher({
        store,
        windowMs,
        runTurn: async () => {
          calls += 1
          return turnResult()
        }
      })
      // 处理 CEO 消息（同步回合语义，不占后台频控窗口）
      enqueueManagerEvent(store, projectId, event({ eventId: 'ceo-1', type: 'ceo_request', ref: 'msg-1' }))
      const ceoDrain = await dispatcher.drain(projectId, { nowMs: base })
      expect(ceoDrain.status).toBe('processed')
      expect(calls).toBe(1)

      // 1 秒后到一条后台任务事件：因 ceo_request 被排除出频控参照，应直接处理而非 rate_limited。
      // 修复前 getLastManagerEventProcessedAt 含 ceo_request，这里会被判 rate_limited。
      enqueueManagerEvent(store, projectId, event({ eventId: 'bg-1', type: 'task_failed', ref: 'task-1' }))
      const bgDrain = await dispatcher.drain(projectId, { nowMs: base + 1000 })
      expect(bgDrain.status).toBe('processed')
      expect(bgDrain.eventIds).toEqual(['bg-1'])
      expect(calls).toBe(2)
    } finally {
      store.close()
    }
  })

  it('窗口型 rate_limited 到解锁点精确唤醒：schedulePendingRetry 按 nextAllowedAt 挂定时器，不再等周期 drain 漂移（Fix 2b 回归）', async () => {
    const { store, projectId } = setup()
    try {
      const windowMs = 120 // 小窗口：测试里定时器很快到期
      let calls = 0
      const dispatcher = createManagerEventDispatcher({
        store,
        windowMs,
        runTurn: async () => {
          calls += 1
          return turnResult()
        }
      })
      // 先处理一条事件建立 lastProcessedAt（不传 nowMs → 会走 schedulePendingRetry）
      enqueueManagerEvent(store, projectId, event({ eventId: 'rt-1', type: 'task_failed', ref: 'task-1' }))
      const first = await dispatcher.drain(projectId)
      expect(first.status).toBe('processed')
      expect(calls).toBe(1)

      // 立即再入一条 normal 优先级事件并 drain → 被窗口挡住 rate_limited；schedulePendingRetry 应按解锁点挂定时器
      enqueueManagerEvent(store, projectId, event({ eventId: 'rt-2', type: 'project_idle', ref: projectId }))
      const limited = await dispatcher.drain(projectId)
      expect(limited.status).toBe('rate_limited')
      expect(getManagerEvent(store, 'rt-2')?.status).toBe('pending')
      expect(calls).toBe(1)

      // 等定时器触发（解锁点 = 首条 processedAt + windowMs）：rt-2 应被自动处理，无需人工 force
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline && getManagerEvent(store, 'rt-2')?.status !== 'processed') {
        await new Promise<void>((resolve) => setTimeout(resolve, 20))
      }
      expect(getManagerEvent(store, 'rt-2')?.status).toBe('processed')
      expect(calls).toBe(2)
    } finally {
      store.close()
    }
  })

  it('同项目回合串行排队；处理失败的事件回到 pending 可重试', async () => {
    const { store, projectId } = setup()
    try {
      const dispatcher = createManagerEventDispatcher({
        store,
        windowMs: 0,
        runTurn: async ({ events: received }) => {
          const turn = turnResult()
          return {
            ...turn,
            result: {
              ...turn.result,
              error: { code: MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE, reason: '模型暂时不可用：' + received.map((entry) => entry.eventId).join(',') }
            }
          }
        }
      })
      enqueueManagerEvent(store, projectId, event({ eventId: 'retry-me', type: 'task_failed', ref: 'task-x' }))
      const failed = await dispatcher.drain(projectId)
      expect(failed.status).toBe('failed')
      expect(failed.error).toContain('模型暂时不可用')
      expect(getManagerEvent(store, 'retry-me')?.status).toBe('pending')
      expect(getManagerEvent(store, 'retry-me')?.processedAt).toBeNull()
      expect(dispatcher.pendingCount(projectId)).toBe(1)
      enqueueManagerEvent(store, projectId, event({ eventId: 'retry-me-2', type: 'task_failed', ref: 'task-y' }))

      let active = 0
      let maxActive = 0
      const gate = new ManagerTurnGate()
      const gateDispatcher = createManagerEventDispatcher({
        store,
        gate,
        windowMs: 0,
        runTurn: async ({ events: received }) => {
          active += 1
          maxActive = Math.max(maxActive, active)
          if (received.length > 1) await new Promise<void>((resolve) => setTimeout(resolve, 20))
          active -= 1
          return turnResult()
        }
      })
      const firstDrain = gateDispatcher.drain(projectId, { force: true })
      const secondDrain = gateDispatcher.drain(projectId, { force: true })
      const [one, two] = await Promise.all([firstDrain, secondDrain])
      expect(one.status).toBe('processed')
      expect(one.eventIds).toEqual(['retry-me', 'retry-me-2'])
      expect(two.status).toBe('empty')
      expect(maxActive).toBe(1)
    } finally {
      store.close()
    }
  })

  it('recordMetric 与工作流失败/待验收会产生真实事件记录（按开关）', async () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({
        name: '事件来源测试',
        category: 'SaaS',
        businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
      })
      const account = store.createAccountTrack({
        projectId: project.id,
        name: '主账号',
        platform: 'tiktok',
        accountKind: 'tiktok_official',
        stage: 'warmup'
      })
      const okr = createOkrRuntime({ store })
      // 关闭 Manager 时不产生事件（默认解锁后需显式关闭，§2.6：夹具显式关闭，断言不动）
      updateManagerSettings(store, project.id, { enabled: false })
      const before = okr.recordMetric({ projectId: project.id, accountTrackId: account.id, views: 1 })
      expect(getManagerEvent(store, `metric_updated:${before.id}`)).toBeNull()

      updateManagerSettings(store, project.id, { enabled: true })
      const snapshot = okr.recordMetric({ projectId: project.id, accountTrackId: account.id, views: 2 })
      const metricEvent = getManagerEvent(store, `metric_updated:${snapshot.id}`)
      expect(metricEvent).toMatchObject({
        type: 'metric_updated',
        ref: snapshot.id,
        status: 'pending'
      })

      // 工作流失败 → task_failed 事件
      const failTask = store.createTask({
        projectId: project.id,
        taskType: 'general',
        agentRole: 'creative',
        title: '会失败的任务'
      })
      const failRun = store.createAgentRun({ taskId: failTask.id, status: 'failed' })
      let failedTask = failTask
      await runWorkflowLoop({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        projectId: project.id,
        runTask: async () => {
          failedTask = store.transitionTask({
            taskId: failTask.id,
            toStatus: 'failed',
            actor: 'bot',
            reason: 'CLI 不可用'
          })
          return { task: failedTask, run: failRun }
        },
        isCancelled: () => false,
        failureCounts: new Map()
      })
      expect(getManagerEvent(store, `task_failed:${failTask.id}:${failRun.id}`)).toMatchObject({
        type: 'task_failed',
        status: 'pending',
        stateVersion: managerTaskStateVersion(failedTask)
      })

      // 任务进入 review → task_review_ready 事件
      const reviewTask = store.createTask({
        projectId: project.id,
        taskType: 'general',
        agentRole: 'creative',
        title: '待验收任务'
      })
      const reviewRun = store.createAgentRun({ taskId: reviewTask.id, status: 'succeeded' })
      let inReview = reviewTask
      await runWorkflowLoop({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        projectId: project.id,
        runTask: async () => {
          inReview = store.transitionTask({ taskId: reviewTask.id, toStatus: 'review', actor: 'bot' })
          return { task: inReview, run: reviewRun }
        },
        isCancelled: () => false,
        failureCounts: new Map()
      })
      expect(
        getManagerEvent(store, `task_review_ready:${reviewTask.id}:${inReview.updatedAt}`)
      ).toMatchObject({ type: 'task_review_ready', status: 'pending' })
    } finally {
      store.close()
    }
    // 两次真实 runWorkflowLoop：机器高负载时会超过默认的 5 秒上限（2026-12-25 集成全量实测超时，单独跑 1 秒上下）
  }, 30_000)

  it('BotRuntime.processManagerEvents 用事件批次真正驱动 Manager 回合', async () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({
        name: '事件回合接线',
        category: 'SaaS',
        businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
      })
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: project.id })
      allowFreeManagerRuntime(store, project.id, 'cli_codex')
      updateManagerSettings(store, project.id, { enabled: true })
      let prompts: string[] = []
      const cliRunner = (async (request: { prompt: string }) => {
        prompts.push(request.prompt)
        return { data: { reply: '已逐条评估事件，暂无需要执行的动作。' }, modelUsed: 'stub' }
      }) as unknown as typeof runStructuredCli
      const bot = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        getSkills: () => [],
        cliRunnerOverride: cliRunner
      })
      enqueueManagerEvent(store, project.id, event({
        eventId: 'wake-1',
        type: 'task_failed',
        ref: 'task-42'
      }))
      const drained = await bot.processManagerEvents(project.id, { force: true })
      expect(drained.status).toBe('processed')
      expect(drained.result?.reply).toContain('已逐条评估事件')
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toContain('"eventId":"wake-1"')
      expect(prompts[0]).toContain('task_failed')
      expect(getManagerEvent(store, 'wake-1')?.status).toBe('processed')
      expect(store.listBotMessages(project.id).some((message) => message.text.includes('已逐条评估事件'))).toBe(true)
    } finally {
      store.close()
    }
  })

  it('循环收尾唤醒路径：ignoreWindowMs 跳过合并窗口立即唤醒，状态迁移事件不必等 10 分钟（Fix 2c 回归）', async () => {
    // Fix 2c：工作流循环 .finally() 的唤醒现在带 ignoreWindowMs，让 task_failed / task_review_ready
    // 等状态迁移事件不必等 10 分钟合并窗口。这里验证 bot.processManagerEvents 的 ignoreWindowMs 路径确实绕开窗口。
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({
        name: '事件回合接线',
        category: 'SaaS',
        businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
      })
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: project.id })
      allowFreeManagerRuntime(store, project.id, 'cli_codex')
      updateManagerSettings(store, project.id, { enabled: true })
      const cliRunner = (async () => {
        return { data: { reply: '已逐条评估事件，暂无需要执行的动作。' }, modelUsed: 'stub' }
      }) as unknown as typeof runStructuredCli
      const bot = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        getSkills: () => [],
        cliRunnerOverride: cliRunner
      })
      // 先处理一条事件建立频控参照时间
      enqueueManagerEvent(store, project.id, event({ eventId: 'loop-a', type: 'task_failed', ref: 'task-a' }))
      const first = await bot.processManagerEvents(project.id, { force: true })
      expect(first.status).toBe('processed')

      // 立即再入一条 normal 优先级事件并 drain：默认频控挡住（rate_limited）
      enqueueManagerEvent(store, project.id, event({ eventId: 'loop-b', type: 'task_accepted', ref: 'task-b' }))
      const blocked = await bot.processManagerEvents(project.id)
      expect(blocked.status).toBe('rate_limited')

      // 循环收尾唤醒路径：ignoreWindowMs 绕开窗口立即唤醒（Fix 2c 接上的就是这条）
      const woken = await bot.processManagerEvents(project.id, { ignoreWindowMs: true })
      expect(woken.status).toBe('processed')
      expect(woken.eventIds).toContain('loop-b')
      expect(getManagerEvent(store, 'loop-b')?.status).toBe('processed')
    } finally {
      store.close()
    }
  })
})
