import { TaskRuntimeUnavailable } from '../members/task-runtime'
/**
 * 蜂群调度 V0.2 包 B：有界并发（规格 §5、§7 B 组）。
 *
 * 全部用内存库与假的 runTask，不调真实引擎。
 * B1 是逐字基线：并发上限为 1 时，runTask 调用序列与产生的消息序列必须与改动前完全一致。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentRun, Task, TaskStatus } from '../../shared/contracts'
import { genericDocumentExecution, parseProposedExecution } from '../../shared/execution'
import { resumeAction } from '../bot/messages'
import { DEFAULT_MANAGER_POLICY } from '../../shared/manager-contracts'
import { createBotRuntime } from '../bot/runtime'
import { latestBudgetClassGuardrailBlock } from '../bot/dispatch-stop'
import { runWorkflowLoop, type BotTaskRunner } from '../bot/workflow'
import { setProductionBudget } from '../db/actual-costs'
import { getManagerSettings, updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import type { runStructuredCli } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'

let store: AdeStore
let projectId: string
let tempDir: string

beforeEach(() => {
  store = new AdeStore(':memory:')
  projectId = store.createProject({
    name: '蜂群并发',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  }).id
  tempDir = mkdtempSync(join(tmpdir(), 'ade-swarm-concurrency-'))
  // 本文件的用例默认关闭管家，只看执行循环本身；需要管家事件的用例自己打开
  updateManagerSettings(store, projectId, { enabled: false })
})

afterEach(() => {
  store.close()
  rmSync(tempDir, { recursive: true, force: true })
})

function makeTask(
  title: string,
  options: {
    status?: TaskStatus
    parentTaskId?: string | null
    agentRole?: Task['agentRole']
    accountTrackId?: string | null
    createdAt?: string
    execution?: Task['execution']
  } = {}
): Task {
  const task = store.createTask({
    projectId,
    title,
    taskType: 'general',
    agentRole: options.agentRole ?? 'creative',
    parentTaskId: options.parentTaskId ?? null,
    ...(options.accountTrackId ? { accountTrackId: options.accountTrackId } : {}),
    ...(options.execution ? { execution: options.execution } : {})
  })
  if (options.status && options.status !== 'todo') {
    store.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(options.status, task.id)
  }
  if (options.createdAt) {
    store.db.prepare('UPDATE tasks SET created_at = ? WHERE id = ?').run(options.createdAt, task.id)
  }
  return store.getTask(task.id)!
}

function setStatus(
  taskId: string,
  status: TaskStatus,
  extra?: { outputSummary?: string; errorMessage?: string; blockedReason?: string }
): Task {
  store.db
    .prepare(
      `UPDATE tasks
       SET status = ?,
           output_summary = COALESCE(?, output_summary),
           error_message = COALESCE(?, error_message),
           blocked_reason = COALESCE(?, blocked_reason),
           updated_at = ?
       WHERE id = ?`
    )
    .run(status, extra?.outputSummary ?? null, extra?.errorMessage ?? null, extra?.blockedReason ?? null, new Date().toISOString(), taskId)
  return store.getTask(taskId)!
}

function fakeRun(task: Task, status: AgentRun['status']): AgentRun {
  return store.createAgentRun({
    taskId: task.id,
    projectId: task.projectId,
    agentRole: task.agentRole,
    status
  })
}

/** 立即完成（done）的假执行器；记下调用顺序。 */
function doneRunner(started?: string[]): BotTaskRunner {
  return async ({ store: inner, taskId }) => {
    started?.push(taskId)
    const task = setStatus(taskId, 'done', { outputSummary: '假执行完成' })
    return { task, run: fakeRun(task, 'succeeded') }
  }
}

function setConcurrency(value: number): void {
  updateManagerSettings(store, projectId, { policy: { maxConcurrentTaskRuns: value } })
}

function loop(runTask: BotTaskRunner, extra: Partial<Parameters<typeof runWorkflowLoop>[0]> = {}) {
  return runWorkflowLoop({
    store,
    guardrails: new GuardrailEngine(store, getToolSpec),
    dataDir: tempDir,
    projectId,
    runTask,
    isCancelled: () => false,
    failureCounts: new Map(),
    ...extra
  })
}

interface MessageDigest {
  kind: string
  taskId: string | null
  text: string
}

function messageDigest(): MessageDigest[] {
  return store.listBotMessages(projectId).map((m) => ({ kind: m.kind, taskId: m.taskId, text: m.text }))
}

// ==================== B1 逐字基线（并发上限 1） ====================

describe('B1 并发上限 1 的逐字基线', () => {
  it('两个独立任务 + 一个依赖任务 + 一个待验收任务：runTask 调用序列与消息序列与改动前相同', async () => {
    setConcurrency(1)
    const a = makeTask('A：独立文本', { createdAt: '2026-12-26T00:00:01.000Z' })
    const b = makeTask('B：独立文本', { agentRole: 'research', createdAt: '2026-12-26T00:00:02.000Z' })
    const c = makeTask('C：依赖 A', { parentTaskId: a.id, createdAt: '2026-12-26T00:00:03.000Z' })
    const r = makeTask('R：待验收', { status: 'review', createdAt: '2026-12-26T00:00:04.000Z' })
    const started: string[] = []

    const result = await loop(doneRunner(started))

    expect(started).toEqual([a.id, b.id, c.id])
    expect(result).toEqual({ waitingOnHuman: true, completedCount: 3 })
    const digest = messageDigest()
    expect(digest.map((m) => [m.kind, m.taskId])).toEqual([
      ['needs_you', r.id],
      ['progress', a.id],
      ['progress', b.id],
      ['progress', c.id],
      ['report', null]
    ])
    expect(digest.map((m) => m.text)).toEqual([
      '任务「R：待验收」已生成产物并进入待验收，没有后续依赖任务，等你验收。',
      '「A：独立文本」已完成：假执行完成',
      '「B：独立文本」已完成：假执行完成',
      '「C：依赖 A」已完成：假执行完成',
      '【执行报告】本轮完成 3 项任务\n- 已在项目聊天生成 1 张待处理卡片，请直接处理。\n- 任务共 4 项 · 已完成 3 · 待开始 0 · 进行中 0 · 待验收 1 · 待你处理 0 · 失败 0 · 已取消 0 · 有阻塞 0'
    ])
  })
})

// ==================== 公共夹具：可控的延迟完成 + 运行循环的入口 ====================

interface Gate {
  promise: Promise<void>
  resolve: () => void
}

function gate(): Gate {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

async function flush(times = 12): Promise<void> {
  for (let i = 0; i < times; i += 1) await new Promise((r) => setTimeout(r, 0))
}

async function waitUntil(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil：条件在超时前未满足')
    await new Promise((r) => setTimeout(r, 5))
  }
}

/** 每个任务等到自己的 gate 被放行才完成（done）。 */
function gatedDoneRunner(started: string[], gates: Map<string, Gate>): BotTaskRunner {
  return ({ store: inner, taskId }) => {
    started.push(taskId)
    if (!gates.has(taskId)) gates.set(taskId, gate())
    return gates.get(taskId)!.promise.then(() => {
      const task = setStatus(taskId, 'done', { outputSummary: '延迟完成' })
      return { task, run: fakeRun(task, 'succeeded') }
    })
  }
}

function makeBot(runTask: BotTaskRunner): ReturnType<typeof createBotRuntime> {
  return createBotRuntime({
    store,
    guardrails: new GuardrailEngine(store, getToolSpec),
    dataDir: tempDir,
    getSkills: () => [],
    runTask
  })
}

/** 走真实入口启动 Project Loop：CEO 卡上的「恢复执行」动作会调 startWorkflow。 */
async function startLoop(bot: ReturnType<typeof createBotRuntime>): Promise<void> {
  const message = store.createBotMessage({
    projectId,
    role: 'bot',
    kind: 'text',
    text: '恢复执行',
    actions: [resumeAction()]
  })
  await bot.act(projectId, message.id, message.actions[0]!.id)
}

function progressTaskIds(): Array<string | null> {
  return store
    .listBotMessages(projectId)
    .filter((m) => m.kind === 'progress')
    .map((m) => m.taskId)
}

function reportMessage() {
  return store.listBotMessages(projectId).find((m) => m.kind === 'report')
}

// ==================== B2 并发上限 2 ====================

describe('B2 并发上限 2 的滑动窗口', () => {
  it('两个无依赖任务同时启动（第一个还没结束时第二个已启动）；第三个要等空位', async () => {
    setConcurrency(2)
    const a = makeTask('A：独立任务', { createdAt: '2026-12-26T00:00:01.000Z' })
    const b = makeTask('B：独立任务', { createdAt: '2026-12-26T00:00:02.000Z' })
    const c = makeTask('C：独立任务', { createdAt: '2026-12-26T00:00:03.000Z' })
    const started: string[] = []
    const gates = new Map<string, Gate>()
    const loopPromise = loop(gatedDoneRunner(started, gates))

    await flush()
    expect(started).toEqual([a.id, b.id])

    gates.get(a.id)!.resolve()
    await waitUntil(() => started.length === 3)
    expect(started).toEqual([a.id, b.id, c.id])

    gates.get(b.id)!.resolve()
    gates.get(c.id)!.resolve()
    const result = await loopPromise
    expect(result).toEqual({ waitingOnHuman: false, completedCount: 3 })
    expect(progressTaskIds()).toEqual([a.id, b.id, c.id])
  })
})

// ==================== B3 设置 ====================

describe('B3 并发上限设置', () => {
  it('默认 2；夹取范围（0 → 1、10 → 8、非有限数 → 默认）；旧记录缺键读默认；最小权限基底为 1', async () => {
    const freshProject = store.createProject({ name: '默认设置项目', category: 'SaaS' }).id
    expect(getManagerSettings(store, freshProject).policy.maxConcurrentTaskRuns).toBe(2)

    setConcurrency(0)
    expect(getManagerSettings(store, projectId).policy.maxConcurrentTaskRuns).toBe(1)
    setConcurrency(10)
    expect(getManagerSettings(store, projectId).policy.maxConcurrentTaskRuns).toBe(8)
    setConcurrency(2.9)
    expect(getManagerSettings(store, projectId).policy.maxConcurrentTaskRuns).toBe(2)
    setConcurrency(Number.NaN)
    expect(getManagerSettings(store, projectId).policy.maxConcurrentTaskRuns).toBe(2)
    setConcurrency(Number.POSITIVE_INFINITY)
    expect(getManagerSettings(store, projectId).policy.maxConcurrentTaskRuns).toBe(2)
    setConcurrency(5)
    expect(getManagerSettings(store, projectId).policy.maxConcurrentTaskRuns).toBe(5)

    // 旧记录缺这个键：读产品默认 2
    const legacyProject = store.createProject({ name: '旧记录项目', category: 'SaaS' }).id
    store.db
      .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
      .run(
        `manager_settings:${legacyProject}`,
        JSON.stringify({ enabled: true, revision: 3, updatedAt: '2026-01-01T00:00:00.000Z', policy: { maxRecoveryAttempts: 3, maxAdditionalTasks: 20 } }),
        '2026-01-01T00:00:00.000Z'
      )
    expect(getManagerSettings(store, legacyProject).policy.maxConcurrentTaskRuns).toBe(2)

    // 损坏记录 / 项目归属无效 → 最小权限基底 1；DEFAULT_MANAGER_POLICY 也是 1
    const brokenProject = store.createProject({ name: '损坏记录项目', category: 'SaaS' }).id
    store.db
      .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
      .run(`manager_settings:${brokenProject}`, '{这不是合法 JSON', '2026-01-01T00:00:00.000Z')
    expect(getManagerSettings(store, brokenProject).policy.maxConcurrentTaskRuns).toBe(1)
    expect(getManagerSettings(store, 'no-such-project').policy.maxConcurrentTaskRuns).toBe(1)
    expect(DEFAULT_MANAGER_POLICY.maxConcurrentTaskRuns).toBe(1)
  })

  it('项目各自读取：两个项目的并发上限互不影响', () => {
    const other = store.createProject({ name: '另一个项目', category: 'SaaS' }).id
    setConcurrency(3)
    updateManagerSettings(store, other, { policy: { maxConcurrentTaskRuns: 6 } })
    expect(getManagerSettings(store, projectId).policy.maxConcurrentTaskRuns).toBe(3)
    expect(getManagerSettings(store, other).policy.maxConcurrentTaskRuns).toBe(6)
  })

  it('循环开始时读一次设置：跑的中途改并发上限，对正在跑的这一轮不生效', async () => {
    setConcurrency(1)
    const a = makeTask('A', { createdAt: '2026-12-26T00:00:01.000Z' })
    const b = makeTask('B', { createdAt: '2026-12-26T00:00:02.000Z' })
    const started: string[] = []
    const gates = new Map<string, Gate>()
    const loopPromise = loop(gatedDoneRunner(started, gates))
    await flush()
    expect(started).toEqual([a.id])

    // 中途把上限改成 2：这一轮仍按开头的 1 跑
    setConcurrency(2)
    await flush()
    expect(started).toEqual([a.id])

    gates.get(a.id)!.resolve()
    await waitUntil(() => started.length === 2)
    gates.get(b.id)!.resolve()
    const result = await loopPromise
    expect(result.completedCount).toBe(2)
  })
})

// ==================== B4 失败只阻断下游 ====================

describe('B4 失败只阻断下游，无关分支继续派发', () => {
  it('任务 A 失败后：无关的 C、D 照常完成，依赖 A 的 B 不启动，在跑的跑完照发进度，waitingOnHuman 为真', async () => {
    setConcurrency(2)
    const a = makeTask('A：会失败', { createdAt: '2026-12-26T00:00:01.000Z' })
    const c = makeTask('C：无关任务一', { createdAt: '2026-12-26T00:00:02.000Z' })
    const b = makeTask('B：依赖 A', { parentTaskId: a.id, createdAt: '2026-12-26T00:00:03.000Z' })
    const d = makeTask('D：无关任务二', { createdAt: '2026-12-26T00:00:04.000Z' })
    const started: string[] = []
    const gates = new Map<string, Gate>()
    const runner: BotTaskRunner = ({ taskId }) => {
      started.push(taskId)
      if (taskId === a.id) {
        const task = setStatus(a.id, 'failed', { errorMessage: '一次普通失败' })
        return Promise.resolve({ task, run: fakeRun(task, 'failed') })
      }
      if (!gates.has(taskId)) gates.set(taskId, gate())
      return gates.get(taskId)!.promise.then(() => {
        const task = setStatus(taskId, 'done', { outputSummary: '完成' })
        return { task, run: fakeRun(task, 'succeeded') }
      })
    }

    const loopPromise = loop(runner)
    // A 失败：发卡；C 还在跑，B 没被启动；窗口空出的位置照常填：D 被派出
    await waitUntil(() => started.includes(d.id))
    expect(started).toEqual([a.id, c.id, d.id])
    expect(started).not.toContain(b.id)
    expect(store.listBotMessages(projectId).some((m) => m.kind === 'needs_you' && m.taskId === a.id)).toBe(true)

    gates.get(c.id)!.resolve()
    gates.get(d.id)!.resolve()
    const result = await loopPromise
    expect(result).toEqual({ waitingOnHuman: true, completedCount: 2 })
    expect(started).toEqual([a.id, c.id, d.id])
    expect(store.getTask(b.id)?.status).toBe('todo')
    expect(progressTaskIds()).toEqual([c.id, d.id])
    expect(reportMessage()?.text).not.toContain('提前停止')
  })
})

// ==================== B5 暂停 ====================

describe('B5 暂停', () => {
  it('两个在跑时取消请求到来：循环等在跑的都结束再返回，不处理结果、不发卡', async () => {
    setConcurrency(2)
    const a = makeTask('A：在跑', { createdAt: '2026-12-26T00:00:01.000Z' })
    const b = makeTask('B：在跑', { createdAt: '2026-12-26T00:00:02.000Z' })
    const started: string[] = []
    const finished: string[] = []
    const gates = new Map<string, Gate>()
    let cancelled = false

    const runner: BotTaskRunner = ({ taskId }) => {
      started.push(taskId)
      if (!gates.has(taskId)) gates.set(taskId, gate())
      return gates.get(taskId)!.promise.then(() => {
        const task = setStatus(taskId, 'todo')
        return { task, run: fakeRun(task, 'cancelled') }
      })
    }
    const loopPromise = loop(runner, {
      isCancelled: () => cancelled,
      onTaskStarted: () => undefined,
      onTaskFinished: (taskId) => {
        finished.push(taskId)
      }
    })
    await flush()
    expect(started).toEqual([a.id, b.id])

    cancelled = true
    gates.get(a.id)!.resolve()
    gates.get(b.id)!.resolve()
    const result = await loopPromise
    expect(result).toEqual({ waitingOnHuman: true, completedCount: 0 })
    expect(finished.sort()).toEqual([a.id, b.id].sort())
    expect(store.listBotMessages(projectId).filter((m) => m.kind === 'progress' || m.kind === 'needs_you')).toHaveLength(0)
  })

  it('运行时暂停：两个在跑任务各自的 Run 都收到取消请求（停止阻断事实落库），循环在它们结束后返回', async () => {
    setConcurrency(2)
    const a = makeTask('A：在跑', { createdAt: '2026-12-26T00:00:01.000Z' })
    const b = makeTask('B：在跑', { createdAt: '2026-12-26T00:00:02.000Z' })
    const started: string[] = []
    const gates = new Map<string, Gate>()
    const runs = new Map<string, string>()
    const runner: BotTaskRunner = ({ store: inner, taskId }) => {
      started.push(taskId)
      const run = inner.createAgentRun({ taskId, projectId, agentRole: 'creative', status: 'running' })
      runs.set(taskId, run.id)
      if (!gates.has(taskId)) gates.set(taskId, gate())
      return gates.get(taskId)!.promise.then(() => {
        const latest = inner.updateAgentRun(run.id, { status: 'cancelled', finishedAt: new Date().toISOString() })
        return { task: inner.getTask(taskId)!, run: latest }
      })
    }
    const bot = makeBot(runner)

    await startLoop(bot)
    await waitUntil(() => started.length === 2)
    expect(bot.status(projectId).activeTaskIds).toEqual([a.id, b.id])

    const paused = await bot.pause(projectId)
    expect(paused.state).toBe('paused')
    // 两个在跑任务各自的 Run 都收到了取消请求
    for (const taskId of [a.id, b.id]) {
      expect(store.getAgentRun(runs.get(taskId)!)?.stopBlockedReason).toBeTruthy()
    }

    gates.get(a.id)!.resolve()
    gates.get(b.id)!.resolve()
    await flush(20)
    // 暂停路径上不处理结果、不发进度消息/卡
    expect(progressTaskIds()).toEqual([])
    expect(store.listBotMessages(projectId).filter((m) => m.kind === 'needs_you')).toHaveLength(0)
  })
})

// ==================== B6 取消单个任务 ====================

describe('B6 取消单个任务', () => {
  it('只停那一个，另一个继续到结束，循环继续派发', async () => {
    setConcurrency(2)
    const a = makeTask('A：单个取消', { createdAt: '2026-12-26T00:00:01.000Z' })
    const b = makeTask('B：继续到结束', { createdAt: '2026-12-26T00:00:02.000Z' })
    const c = makeTask('C：之后派发', { createdAt: '2026-12-26T00:00:03.000Z' })
    const started: string[] = []
    const gates = new Map<string, Gate>()
    const runner: BotTaskRunner = ({ taskId }) => {
      started.push(taskId)
      if (!gates.has(taskId)) gates.set(taskId, gate())
      return gates.get(taskId)!.promise.then(() => {
        if (taskId === a.id) {
          const task = setStatus(taskId, 'cancelled')
          return { task, run: fakeRun(task, 'cancelled') }
        }
        const task = setStatus(taskId, 'done', { outputSummary: '完成' })
        return { task, run: fakeRun(task, 'succeeded') }
      })
    }

    const loopPromise = loop(runner)
    await flush()
    expect(started).toEqual([a.id, b.id])

    gates.get(a.id)!.resolve()
    await waitUntil(() => started.includes(c.id))
    expect(started).toEqual([a.id, b.id, c.id])

    gates.get(b.id)!.resolve()
    gates.get(c.id)!.resolve()
    const result = await loopPromise
    expect(result.completedCount).toBe(2)
    expect(store.getTask(a.id)?.status).toBe('cancelled')
    expect(store.listBotMessages(projectId).some((m) => m.kind === 'needs_you' && m.taskId === a.id)).toBe(false)
    expect(progressTaskIds()).toEqual([b.id, c.id])
  })
})

// ==================== B7 项目级停止·引擎不可用 ====================

describe('B7 项目级停止：引擎不可用', () => {
  it('隔离故障引擎，同引擎待办保留，其他引擎继续执行', async () => {
    setConcurrency(1)
    store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex', projectId })
    // 同角色的显式任务契约可指向不同引擎，调度与执行必须使用相同解析。
    const execution = { ...genericDocumentExecution(), runtimeId: 'cli_codex' as const }
    const first = makeTask('故障', { execution, createdAt: '2026-12-26T00:00:01.000Z' })
    const queued = makeTask('同引擎', { execution, createdAt: '2026-12-26T00:00:02.000Z' })
    const other = makeTask('其他引擎', {
      execution: { ...execution, runtimeId: 'cli_dsh' }, createdAt: '2026-12-26T00:00:03.000Z'
    })
    const started: string[] = []
    await loop(async input => {
      started.push(input.taskId)
      if (input.taskId === first.id) throw new TaskRuntimeUnavailable('cli_codex', 'task_explicit', 'RUNTIME_UNAVAILABLE')
      return doneRunner()(input)
    })
    expect(started).toEqual([first.id, other.id])
    expect(store.getTask(queued.id)?.status).toBe('todo')
    expect(store.getTask(other.id)?.status).toBe('done')
  })

  it('RUNTIME_UNAVAILABLE 抛错后不再起新任务；在跑的跑完；报告写明原因', async () => {
    setConcurrency(2)
    const a = makeTask('A：引擎不可用', { createdAt: '2026-12-26T00:00:01.000Z' })
    const b = makeTask('B：在跑的', { createdAt: '2026-12-26T00:00:02.000Z' })
    const c = makeTask('C：之后不该启动', { createdAt: '2026-12-26T00:00:03.000Z' })
    const started: string[] = []
    const gates = new Map<string, Gate>()
    const runner: BotTaskRunner = ({ taskId }) => {
      started.push(taskId)
      if (taskId === a.id) {
        return Promise.reject(
          new Error('RUNTIME_UNAVAILABLE：所选 Runtime 当前不可用（来源 task_explicit，拒绝静默降级到其他引擎）')
        )
      }
      if (!gates.has(taskId)) gates.set(taskId, gate())
      return gates.get(taskId)!.promise.then(() => {
        const task = setStatus(taskId, 'done', { outputSummary: '完成' })
        return { task, run: fakeRun(task, 'succeeded') }
      })
    }

    const loopPromise = loop(runner)
    await flush()
    expect(started).toEqual([a.id, b.id])

    gates.get(b.id)!.resolve()
    const result = await loopPromise
    expect(result).toEqual({ waitingOnHuman: true, completedCount: 1 })
    expect(started).toEqual([a.id, b.id])
    expect(store.getTask(c.id)?.status).toBe('todo')
    expect(progressTaskIds()).toEqual([b.id])
    const report = reportMessage()
    expect(report?.text).toContain('提前停止')
    expect(report?.text).toContain('Runtime 不可用')
    expect(report?.text).toContain('RUNTIME_UNAVAILABLE')
  })
})

// ==================== B8 状态 ====================

describe('B8 状态反映全部在跑任务', () => {
  it('activeTaskIds 列出全部在跑任务（保持启动顺序），activeTaskId 是最早开始的；任务结束后从集合移除', async () => {
    setConcurrency(2)
    const a = makeTask('A：先开始', { createdAt: '2026-12-26T00:00:01.000Z' })
    const b = makeTask('B：后开始', { createdAt: '2026-12-26T00:00:02.000Z' })
    const started: string[] = []
    const gates = new Map<string, Gate>()
    const bot = makeBot(gatedDoneRunner(started, gates))

    await startLoop(bot)
    await waitUntil(() => started.length === 2)

    let st = bot.status(projectId)
    expect(st.state).toBe('running')
    expect(st.activeTaskIds).toEqual([a.id, b.id])
    expect(st.activeTaskId).toBe(a.id)

    gates.get(a.id)!.resolve()
    await waitUntil(() => bot.status(projectId).activeTaskIds.length === 1)
    st = bot.status(projectId)
    expect(st.activeTaskIds).toEqual([b.id])
    expect(st.activeTaskId).toBe(b.id)

    gates.get(b.id)!.resolve()
    await waitUntil(() => bot.status(projectId).state !== 'running')
    st = bot.status(projectId)
    expect(st.activeTaskIds).toEqual([])
    expect(st.activeTaskId).toBeNull()
    expect(st.state).toBe('idle')
  })
})

// ==================== B9 不重复挑 ====================

describe('B9 不重复挑', () => {
  it('同一轮里在跑的任务不会被再次挑中（任务状态还没流转也不重挑）', async () => {
    setConcurrency(2)
    const a = makeTask('A：只有一个任务', { createdAt: '2026-12-26T00:00:01.000Z' })
    const started: string[] = []
    const gates = new Map<string, Gate>()
    // 这个 runner 在放行前不改任务状态：任务仍是 todo，只有「在跑集合」的排除项挡住重挑
    const loopPromise = loop(gatedDoneRunner(started, gates))
    await flush(20)
    expect(started).toEqual([a.id])
    await flush(20)
    expect(started).toEqual([a.id])

    gates.get(a.id)!.resolve()
    const result = await loopPromise
    expect(result.completedCount).toBe(1)
    expect(started).toEqual([a.id])
  })

  it('抛错收场、仍是待办的任务本轮不再挑；下一轮可以再挑', async () => {
    setConcurrency(2)
    const a = makeTask('A：会抛错', { createdAt: '2026-12-26T00:00:01.000Z' })
    const b = makeTask('B：在跑', { createdAt: '2026-12-26T00:00:02.000Z' })
    const started: string[] = []
    const gates = new Map<string, Gate>()
    let failA = true
    const runner: BotTaskRunner = ({ taskId }) => {
      started.push(taskId)
      if (taskId === a.id && failA) {
        return Promise.reject(new Error('一次普通异常'))
      }
      if (!gates.has(taskId)) gates.set(taskId, gate())
      return gates.get(taskId)!.promise.then(() => {
        const task = setStatus(taskId, 'done', { outputSummary: '完成' })
        return { task, run: fakeRun(task, 'succeeded') }
      })
    }
    const loopPromise = loop(runner)
    await flush()
    expect(started).toEqual([a.id, b.id])
    // a 抛错收场后仍是 todo：本轮不再挑它（started 里不会出现第二次 a）
    await flush(20)
    expect(started).toEqual([a.id, b.id])
    expect(store.getTask(a.id)?.status).toBe('todo')

    // 放行 b 让它完成，本轮结束
    gates.get(b.id)!.resolve()
    const result = await loopPromise
    expect(result.completedCount).toBe(1)
    expect(started).toEqual([a.id, b.id])

    // 下一轮：a 还在待办，会再被挑（本轮排除只是本轮的）
    failA = false
    const started2: string[] = []
    const runner2: BotTaskRunner = ({ taskId }) => {
      started2.push(taskId)
      const task = setStatus(taskId, 'done', { outputSummary: '第二轮完成' })
      return Promise.resolve({ task, run: fakeRun(task, 'succeeded') })
    }
    const result2 = await loop(runner2)
    expect(started2).toEqual([a.id])
    expect(result2.completedCount).toBe(1)
  })

  it('两个运行同时认领同一个任务只成功一次（真实领取围栏）', async () => {
    const parsed = parseProposedExecution(
      { mode: 'agent', executorId: 'generic_agent', runtimeId: 'cli_codex', inputArtifactIds: [], expectedOutputs: [{ key: 'delivery', kind: 'document', required: true, acceptanceCriteria: [] }] },
      { skillIds: [] }
    )
    if ('error' in parsed) throw new Error(parsed.error)
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    seedVerifiedCodexObservation(store)
    const task = makeTask('A：竞争认领', { agentRole: 'coordinator', execution: parsed.execution })
    const guardrails = new GuardrailEngine(store, getToolSpec)
    let calls = 0
    const cliRunner = (async <T,>(req: { zodSchema: { parse: (value: unknown) => T } }) => {
      calls += 1
      await new Promise((r) => setTimeout(r, 20))
      return {
        data: req.zodSchema.parse({ summary: '竞争认领交付摘要', body: '竞争认领交付正文' }),
        rawOutput: '竞争认领交付正文',
        modelUsed: 'stub',
        durationMs: 1
      }
    }) as unknown as typeof runStructuredCli
    const runOnce = () =>
      runTaskExecutor({ store, guardrails, dataDir: tempDir, taskId: task.id, cliRunnerOverride: cliRunner })

    const settled = await Promise.allSettled([runOnce(), runOnce()])
    const fulfilled = settled.filter((r) => r.status === 'fulfilled')
    const rejected = settled.filter((r) => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(calls).toBe(1)
    expect(store.listAgentRuns(task.id).filter((r) => r.status === 'running')).toHaveLength(0)
    expect(store.listAgentRuns(task.id).length).toBeGreaterThanOrEqual(1)
  })
})


// ==================== B10 工作流启动照旧 ====================

describe('B10 工作流启动与并发的普通任务并存', () => {
  it('后台工作流启动不占窗口：同一轮里普通任务照常并发派出', async () => {
    setConcurrency(2)
    const parsed = parseProposedExecution(
      {
        mode: 'builtin',
        executorId: 'workflow_kit',
        inputArtifactIds: [],
        expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
        workflow: {
          method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
          bindings: { source: { from: 'literal', value: '双步骤简报流程的输入' } },
          selectionReason: '测试工作流任务'
        }
      },
      { skillIds: [] }
    )
    if ('error' in parsed) throw new Error(parsed.error)
    const workflow = makeTask('W：工作流任务', { agentRole: 'research', execution: parsed.execution, createdAt: '2026-12-26T00:00:01.000Z' })
    const a = makeTask('A：普通任务', { createdAt: '2026-12-26T00:00:02.000Z' })
    const b = makeTask('B：普通任务', { createdAt: '2026-12-26T00:00:03.000Z' })
    const started: string[] = []
    const gates = new Map<string, Gate>()
    const startedWorkflows: string[] = []

    const loopPromise = loop(gatedDoneRunner(started, gates), {
      startWorkflow: (taskId) => {
        startedWorkflows.push(taskId)
        return { kind: 'workflow_accepted', taskId, runId: 'wfr-1', revision: 1, deduplicated: false }
      }
    })
    await flush()
    expect(startedWorkflows).toEqual([workflow.id])
    expect(started).toEqual([a.id, b.id])
    expect(store.listBotMessages(projectId).some((m) => m.text.includes('工作流已启动，在后台推进'))).toBe(true)

    gates.get(a.id)!.resolve()
    gates.get(b.id)!.resolve()
    const result = await loopPromise
    expect(result.completedCount).toBe(2)
  })
})

// ==================== B11 互斥键 ====================

describe('B11 互斥键：同账号轨道的任务不同时跑', () => {
  it('同账号的两个任务不同时跑，一个结束后另一个才启动；没有账号轨道的任务不受影响', async () => {
    setConcurrency(2)
    const account = store.createAccountTrack({
      projectId,
      name: 'TK-Selling-01',
      platform: 'tiktok',
      accountKind: 'tiktok_marketing',
      stage: 'selling'
    })
    const x = makeTask('X：账号任务一', { accountTrackId: account.id, createdAt: '2026-12-26T00:00:01.000Z' })
    const y = makeTask('Y：账号任务二', { accountTrackId: account.id, createdAt: '2026-12-26T00:00:02.000Z' })
    const z = makeTask('Z：无账号任务', { createdAt: '2026-12-26T00:00:03.000Z' })
    const started: string[] = []
    const gates = new Map<string, Gate>()
    const loopPromise = loop(gatedDoneRunner(started, gates))
    await flush()
    // X 占了账号互斥键：Y 不启动；无账号键的 Z 照常启动
    expect(started).toEqual([x.id, z.id])

    gates.get(z.id)!.resolve()
    await flush()
    expect(started).toEqual([x.id, z.id])
    gates.get(x.id)!.resolve()
    await waitUntil(() => started.includes(y.id))
    expect(started).toEqual([x.id, z.id, y.id])

    gates.get(y.id)!.resolve()
    const result = await loopPromise
    expect(result.completedCount).toBe(3)
  })
})

// ==================== B12 连败熔断 ====================

describe('B12 连败熔断', () => {
  it('三个不同的任务连续失败 → 停止派发；第四个任务不启动，报告写明原因', async () => {
    setConcurrency(1)
    const tasks = ['A', 'B', 'C', 'D'].map((name, i) =>
      makeTask(name, { createdAt: `2026-12-26T00:00:0${i + 1}.000Z` })
    )
    const started: string[] = []
    const runner: BotTaskRunner = ({ taskId }) => {
      started.push(taskId)
      if (taskId === tasks[3]!.id) {
        const task = setStatus(taskId, 'done', { outputSummary: '完成' })
        return Promise.resolve({ task, run: fakeRun(task, 'succeeded') })
      }
      const task = setStatus(taskId, 'failed', { errorMessage: '普通失败' })
      return Promise.resolve({ task, run: fakeRun(task, 'failed') })
    }
    const result = await loop(runner)
    expect(started).toEqual(tasks.slice(0, 3).map((t) => t.id))
    expect(result.waitingOnHuman).toBe(true)
    expect(store.getTask(tasks[3]!.id)?.status).toBe('todo')
    const report = reportMessage()
    expect(report?.text).toContain('提前停止')
    expect(report?.text).toContain('连续 3 个任务失败')
  })

  it('中间有一个成功 → 计数清零、继续派发；只有连续三个不同的失败才熔断', async () => {
    setConcurrency(1)
    const a = makeTask('A：失败', { createdAt: '2026-12-26T00:00:01.000Z' })
    const b = makeTask('B：成功', { createdAt: '2026-12-26T00:00:02.000Z' })
    const c = makeTask('C：失败', { createdAt: '2026-12-26T00:00:03.000Z' })
    const d = makeTask('D：失败', { createdAt: '2026-12-26T00:00:04.000Z' })
    const e = makeTask('E：之后照常派发', { createdAt: '2026-12-26T00:00:05.000Z' })
    const started: string[] = []
    const runner: BotTaskRunner = ({ taskId }) => {
      started.push(taskId)
      if (taskId === b.id || taskId === e.id) {
        const task = setStatus(taskId, 'done', { outputSummary: '完成' })
        return Promise.resolve({ task, run: fakeRun(task, 'succeeded') })
      }
      const task = setStatus(taskId, 'failed', { errorMessage: '普通失败' })
      return Promise.resolve({ task, run: fakeRun(task, 'failed') })
    }
    const result = await loop(runner)
    expect(started).toEqual([a.id, b.id, c.id, d.id, e.id])
    expect(result.completedCount).toBe(2)
    expect(result.waitingOnHuman).toBe(true)
    expect(reportMessage()?.text).not.toContain('提前停止')
  })

  it('同一个任务失败只计一次；两个不同任务失败还不到阈值，第三个不同任务失败才熔断', async () => {
    setConcurrency(1)
    const a = makeTask('A', { createdAt: '2026-12-26T00:00:01.000Z' })
    const b = makeTask('B', { createdAt: '2026-12-26T00:00:02.000Z' })
    const c = makeTask('C', { createdAt: '2026-12-26T00:00:03.000Z' })
    const d = makeTask('D', { createdAt: '2026-12-26T00:00:04.000Z' })
    const started: string[] = []
    const runner: BotTaskRunner = ({ taskId }) => {
      started.push(taskId)
      const task = setStatus(taskId, 'failed', { errorMessage: '普通失败' })
      return Promise.resolve({ task, run: fakeRun(task, 'failed') })
    }
    const result = await loop(runner)
    // A、B 两个不同任务失败后没有熔断：C 照常启动；C 失败后到达 3 个不同任务 → 熔断，D 不启动
    expect(started).toEqual([a.id, b.id, c.id])
    expect(store.getTask(d.id)?.status).toBe('todo')
    expect(result.waitingOnHuman).toBe(true)
  })
})

// ==================== B13 卡额度 ====================

describe('B13 卡额度用完不再停整轮', () => {
  it('三项之后不再发卡：事件照记、派发照常；报告不再写「暂停自动推进」', async () => {
    setConcurrency(1)
    updateManagerSettings(store, projectId, { enabled: true })
    // 失败与成功交替：让卡额度被三张失败卡占满，又不触发连败熔断
    const order = ['F1', 'S1', 'F2', 'S2', 'F3', 'S3', 'F4', 'S4'] as const
    const tasks = order.map((name, i) =>
      makeTask(`任务 ${name}`, { createdAt: `2026-12-26T00:00:${String(i + 1).padStart(2, '0')}.000Z` })
    )
    const failing = [tasks[0]!, tasks[2]!, tasks[4]!, tasks[6]!]
    const succeeding = [tasks[1]!, tasks[3]!, tasks[5]!, tasks[7]!]
    const started: string[] = []
    const runner: BotTaskRunner = ({ taskId }) => {
      started.push(taskId)
      if (succeeding.some((t) => t.id === taskId)) {
        const task = setStatus(taskId, 'done', { outputSummary: '完成' })
        return Promise.resolve({ task, run: fakeRun(task, 'succeeded') })
      }
      const task = setStatus(taskId, 'failed', { errorMessage: '普通失败' })
      return Promise.resolve({ task, run: fakeRun(task, 'failed') })
    }
    const result = await loop(runner)
    expect(started).toEqual(tasks.map((t) => t.id))
    expect(result.completedCount).toBe(4)
    expect(result.waitingOnHuman).toBe(true)
    const cards = store.listBotMessages(projectId).filter((m) => m.kind === 'needs_you')
    expect(cards).toHaveLength(3)
    // 第 4 个失败任务没卡，但 task_failed 事件照记
    const events = store.db
      .prepare("SELECT ref FROM manager_events WHERE project_id = ? AND type = 'task_failed'")
      .all(projectId) as Array<{ ref: string }>
    const eventRefs = events.map((e) => e.ref)
    expect(eventRefs).toEqual(expect.arrayContaining(failing.map((t) => t.id)))
    const report = reportMessage()
    expect(report?.text).not.toContain('暂停自动推进')
    expect(report?.text).not.toContain('提前停止')
  })
})

// ==================== B14 预算类拦截 ====================

describe('B14 预算类拦截 → 项目级停止', () => {
  it('走真实费用闸产生一条预算类拒绝的审计：停止派发新任务，报告写明原因', async () => {
    setConcurrency(1)
    const a = makeTask('A：预算类拦截', { createdAt: '2026-12-26T00:00:01.000Z' })
    const b = makeTask('B：之后不该启动', { createdAt: '2026-12-26T00:00:02.000Z' })
    setProductionBudget(store, { projectId, dailyUsd: 0, monthlyUsd: 0 })
    const guardrails = new GuardrailEngine(store, getToolSpec)
    const started: string[] = []
    const runner: BotTaskRunner = ({ taskId }) => {
      started.push(taskId)
      const decision = guardrails.check({
        projectId,
        taskId,
        agentRole: 'creative',
        toolName: 'generic_text_delivery',
        productionCharge: { maxUsd: 1 },
        estimatedCostUsd: 1
      })
      expect(decision.allowed).toBe(false)
      const task = setStatus(taskId, 'needs_you', { blockedReason: decision.reason })
      return Promise.resolve({ task, run: fakeRun(task, 'failed') })
    }
    const result = await loop(runner)
    expect(started).toEqual([a.id])
    expect(result.waitingOnHuman).toBe(true)
    expect(store.getTask(b.id)?.status).toBe('todo')
    // 真实审计：这个任务最新一条 guardrail_check 是预算类拒绝
    expect(latestBudgetClassGuardrailBlock(store, projectId, a.id)).toBe('生产预算为 0，禁止新付费操作')
    const report = reportMessage()
    expect(report?.text).toContain('提前停止')
    expect(report?.text).toContain('预算类拦截')
    expect(report?.text).toContain('生产预算为 0')
  })
})

// ==================== B15 并发隔离 ====================

describe('B15 并发隔离', () => {
  it('两个并发任务各自在自己的运行目录里执行（真实执行器 + 假 CLI）', async () => {
    setConcurrency(2)
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
    seedVerifiedCodexObservation(store)
    const a = makeTask('A：并发任务一', { agentRole: 'coordinator', execution: genericDocumentExecution(), createdAt: '2026-12-26T00:00:01.000Z' })
    const b = makeTask('B：并发任务二', { agentRole: 'coordinator', execution: genericDocumentExecution(), createdAt: '2026-12-26T00:00:02.000Z' })
    let inFlight = 0
    let maxInFlight = 0
    const cliRunner = (async <T,>(req: { zodSchema: { parse: (value: unknown) => T } }) => {
      await new Promise((r) => setTimeout(r, 20))
      return {
        data: req.zodSchema.parse({ summary: '并发隔离交付摘要', body: '并发隔离交付正文' }),
        rawOutput: '并发隔离交付正文',
        modelUsed: 'stub',
        durationMs: 1
      }
    }) as unknown as typeof runStructuredCli
    const runner: BotTaskRunner = async (options) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        return await runTaskExecutor({ ...options, cliRunnerOverride: cliRunner })
      } finally {
        inFlight -= 1
      }
    }
    const result = await loop(runner)
    expect(maxInFlight).toBe(2)
    expect(result.waitingOnHuman).toBe(true)
    const runA = store.listAgentRuns(a.id)[0]!
    const runB = store.listAgentRuns(b.id)[0]!
    expect(runA.id).not.toBe(runB.id)
    expect(existsSync(join(tempDir, 'runs', runA.id))).toBe(true)
    expect(existsSync(join(tempDir, 'runs', runB.id))).toBe(true)
    expect(store.getTask(a.id)?.status).toBe('review')
    expect(store.getTask(b.id)?.status).toBe('review')
  })
})

