import { assignTeamMemberTask, inviteTeamMember, readProjectGroup } from '../db/team-member-lifecycle'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentRun, Task } from '../../shared/contracts'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentDriverEvent } from '../agent-session/driver-events'
import { AgentSessionService } from '../agent-session/service'
import type {
  AgentPromptOptions,
  AgentPromptResult,
  AgentSessionHandle
} from '../agent-session/session-handle'
import { AdeStore } from '../db/store'
import { createAbortError } from '../runtime/run-controller'

const tempDirs: string[] = []
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor：条件在超时前未满足')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function deferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function waitForAbortSignal(signal: AbortSignal | undefined): Promise<AgentPromptResult> {
  return new Promise<AgentPromptResult>((_resolve, reject) => {
    if (!signal) {
      reject(new Error('服务必须把 AbortSignal 传给 prompt'))
      return
    }
    if (signal.aborted) {
      reject(createAbortError('cancelled'))
      return
    }
    signal.addEventListener('abort', () => reject(createAbortError('cancelled')), { once: true })
  })
}

interface FakeBehavior {
  nativeSessionId?: string
  prompt?: (context: {
    text: string
    options: AgentPromptOptions
    emit: (event: AgentDriverEvent) => void
  }) => Promise<AgentPromptResult>
}

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel = true
  readonly promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly behavior: FakeBehavior
  ) {}

  get sessionId(): string {
    return this.behavior.nativeSessionId ?? ''
  }

  get isClosed(): boolean {
    return this.closed
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: null }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.promptCalls.push({ text, options })
    const emit = (event: AgentDriverEvent): void => {
      this.driverOptions.onEvent?.(event)
      options.onEvent?.(event)
    }
    if (this.behavior.prompt) {
      return this.behavior.prompt({ text, options, emit })
    }
    emit({ type: 'text', text: `回复:${text}` })
    emit({ type: 'turn-end', stopReason: 'end_turn' })
    return { stopReason: 'end_turn', text: `回复:${text}` }
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

interface Fixture {
  store: AdeStore
  service: AgentSessionService
  projectId: string
  task: Task
  drivers: FakeDriver[]
  /** 实际存在的工作目录：openForRun 的快照用它，避免触发目录不存在的失败 */
  workDir: string
}

function setup(behavior: FakeBehavior = {}): Fixture {
  const dir = makeTempDir('agent-session-run-ownership-')
  const workDir = join(dir, 'work')
  mkdirSync(workDir, { recursive: true })
  const store = new AdeStore(':memory:')
  store.updateAppSettings({ agentAutoName: false })
  const drivers: FakeDriver[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => {
      const driver = new FakeDriver(driverOptions, behavior)
      drivers.push(driver)
      return driver
    }
  })
  let disposed = false
  cleanups.push(() => {
    if (disposed) return
    disposed = true
    service.closeAll()
    store.close()
  })
  const projectId = store.createProject({
    name: 'Run-Session 归属测试',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  }).id
  const task = store.createTask({
    projectId,
    title: '一条业务任务',
    description: '为归属测试准备的任务',
    agentRole: 'coordinator'
  })
  return { store, service, projectId, task, drivers, workDir }
}

function createRun(
  fx: Fixture,
  overrides: Partial<{
    taskId: string
    projectId: string
    agentRole: 'coordinator' | 'research'
    runtimeId: 'cli_codex' | 'cli_dsh'
    status: AgentRun['status']
    inputVersion: string | null
  }> = {}
): AgentRun {
  return fx.store.createAgentRun({
    taskId: overrides.taskId ?? fx.task.id,
    projectId: overrides.projectId ?? fx.projectId,
    agentRole: overrides.agentRole ?? 'coordinator',
    runtimeId: overrides.runtimeId ?? 'cli_codex',
    modelUsed: null,
    triggeredBy: 'test',
    status: overrides.status ?? 'running',
    inputVersion: overrides.inputVersion === undefined ? 'input-1' : overrides.inputVersion
  })
}

function snapshotOf(fx: Fixture): { configurationFingerprint: string; workDir: string } {
  return { configurationFingerprint: 'config-fp-1', workDir: fx.workDir }
}

describe('Run ↔ Session explicit ownership', () => {
  it('creates a task_run session owned by the run and its link; it stays separate from open() chat sessions and summaries', async () => {
    const fx = setup({ nativeSessionId: 'native-run' })
    const panel = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex'
    })
    const run = createRun(fx)
    const session = await fx.service.openForRun({ runId: run.id, ...snapshotOf(fx) })

    expect(session.id).not.toBe(panel.id)
    expect(session.purpose).toBe('task_run')
    expect(session.surface).toBe('panel')
    expect(session.projectId).toBe(fx.projectId)
    expect(session.agentRole).toBe('coordinator')
    expect(session.runtimeId).toBe('cli_codex')
    expect(session.status).toBe('active')
    expect(session.nativeSessionId).toBe('native-run')
    expect(session.workDir).toBe(fx.workDir)
    expect(fx.store.getAgentSessionRunLink(run.id)).toMatchObject({
      runId: run.id,
      sessionId: session.id,
      taskId: fx.task.id,
      projectId: fx.projectId,
      inputVersion: 'input-1',
      configurationFingerprint: 'config-fp-1',
      workDir: fx.workDir
    })
    expect(fx.store.listAgentSessionRunLinks(session.id)).toHaveLength(1)
    expect(fx.service.getRunSession(run.id)?.id).toBe(session.id)
    expect(fx.service.getRunSession('run_missing')).toBeNull()

    // REL-03: task_run 会话与 panel 会话共用同一权限裁决入口；是否放行由
    // 宿主绑定的 Run/Task 授权与 Grant 决定，不再按 purpose 直接缺省取消
    const taskRunDriver = fx.drivers[fx.drivers.length - 1]
    expect(taskRunDriver.driverOptions.onPermission).toBeTypeOf('function')
    expect(fx.drivers[0].driverOptions.onPermission).toBeTypeOf('function')

    // 面板 open() 仍然复用自己那条 interactive 会话，不会复用 task_run 会话
    const panelAgain = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex'
    })
    expect(panelAgain.id).toBe(panel.id)
    expect(panelAgain.purpose).toBe('interactive')

    await fx.service.send(panel.id, '面板聊天')
    await fx.service.send(session.id, '业务任务说明', { runId: run.id })
    // 聊天列表只显示交互式 panel 会话
    expect(fx.service.listSessionSummaries(fx.projectId).map((item) => item.id)).toEqual([panel.id])
  })

  it('gives different runs their own root sessions instead of colliding on project/role/runtime/surface', async () => {
    const fx = setup({ nativeSessionId: 'native-run' })
    const runA = createRun(fx)
    const runB = createRun(fx, { status: 'running' })
    const sessionA = await fx.service.openForRun({ runId: runA.id, ...snapshotOf(fx) })
    const sessionB = await fx.service.openForRun({ runId: runB.id, ...snapshotOf(fx) })

    expect(sessionA.id).not.toBe(sessionB.id)
    expect(fx.store.getAgentSessionRunLink(runA.id)?.sessionId).toBe(sessionA.id)
    expect(fx.store.getAgentSessionRunLink(runB.id)?.sessionId).toBe(sessionB.id)
    expect(fx.drivers).toHaveLength(2)
    expect(sessionA.purpose).toBe('task_run')
    expect(sessionB.purpose).toBe('task_run')
  })

  it('is idempotent for the same run and rejects snapshot or session changes on an existing link', async () => {
    const fx = setup({ nativeSessionId: 'native-run' })
    const run = createRun(fx)
    const first = await fx.service.openForRun({ runId: run.id, ...snapshotOf(fx) })
    const second = await fx.service.openForRun({ runId: run.id })
    expect(second.id).toBe(first.id)
    expect(fx.drivers).toHaveLength(1)
    expect(fx.store.listAgentSessionRunLinks(first.id)).toHaveLength(1)

    // 显式给了不同的快照：拒绝复用，不静默换成新会话
    await expect(
      fx.service.openForRun({ runId: run.id, inputVersion: 'input-OTHER' })
    ).rejects.toThrow(/快照不一致/)
    await expect(
      fx.service.openForRun({ runId: run.id, configurationFingerprint: 'fp-OTHER' })
    ).rejects.toThrow(/快照不一致/)
    await expect(fx.service.openForRun({ runId: run.id, workDir: '/tmp/other' })).rejects.toThrow(
      /快照不一致/
    )
    // 已链接的 Run 不能被改绑到别的会话
    const other = await fx.service.openForRun({ runId: createRun(fx).id, ...snapshotOf(fx) })
    await expect(fx.service.openForRun({ runId: run.id, sessionId: other.id })).rejects.toThrow(
      /不能改绑/
    )
  })

  it('allows a new run to explicitly resume an old task_run session only with an identical complete snapshot and no active owner', async () => {
    const fx = setup({ nativeSessionId: 'native-run' })
    const runA = createRun(fx)
    const session = await fx.service.openForRun({ runId: runA.id, ...snapshotOf(fx) })
    const runB = createRun(fx)

    // runA 还在 running：会话被占用，不能并发共用同一根会话
    await expect(
      fx.service.openForRun({
        runId: runB.id,
        sessionId: session.id,
        inputVersion: 'input-1',
        ...snapshotOf(fx)
      })
    ).rejects.toThrow(/占用/)

    // 快照必须完整
    await expect(
      fx.service.openForRun({ runId: runB.id, sessionId: session.id, inputVersion: 'input-1' })
    ).rejects.toThrow(/必须提供完整/)

    // 交互式会话不能改归属给 Run
    const panel = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex'
    })
    await expect(
      fx.service.openForRun({
        runId: runB.id,
        sessionId: panel.id,
        inputVersion: 'input-1',
        ...snapshotOf(fx)
      })
    ).rejects.toThrow(/只有 purpose=task_run/)

    // runA 已结束，可以显式续接；快照不一致仍拒绝
    fx.store.updateAgentRun(runA.id, { status: 'succeeded', finishedAt: new Date().toISOString() })
    const runC = createRun(fx)
    await expect(
      fx.service.openForRun({
        runId: runC.id,
        sessionId: session.id,
        inputVersion: 'input-2',
        ...snapshotOf(fx)
      })
    ).rejects.toThrow(/快照与新 Run 不一致/)

    const resumed = await fx.service.openForRun({
      runId: runB.id,
      sessionId: session.id,
      inputVersion: 'input-1',
      ...snapshotOf(fx)
    })
    expect(resumed.id).toBe(session.id)
    expect(fx.store.getAgentSessionRunLink(runB.id)?.sessionId).toBe(session.id)
    expect(fx.store.listAgentSessionRunLinks(session.id)).toHaveLength(2)

    // 另一项目的 Run 不能借用这条会话（即便 sessionId 对得上）
    const otherProject = fx.store.createProject({
      name: '另一个项目',
      category: 'SaaS',
      budgetDailyUsd: 1,
      budgetMonthlyUsd: 10
    }).id
    const otherTask = fx.store.createTask({
      projectId: otherProject,
      title: '别的项目任务',
      agentRole: 'coordinator'
    })
    const otherRun = createRun(fx, {
      projectId: otherProject,
      taskId: otherTask.id,
      status: 'running'
    })
    await expect(
      fx.service.openForRun({
        runId: otherRun.id,
        sessionId: session.id,
        inputVersion: 'input-1',
        ...snapshotOf(fx)
      })
    ).rejects.toThrow(/项目、角色或运行时不一致/)
  })

  it('routes cancelRun through the run link to the root turn and leaves the session active', async () => {
    let seenSignal: AbortSignal | undefined
    const fx = setup({
      nativeSessionId: 'native-run-cancel',
      prompt: async ({ options }) => {
        seenSignal = options.signal
        return await new Promise<AgentPromptResult>((_resolve, reject) => {
          if (!options.signal) {
            reject(new Error('missing abort signal'))
            return
          }
          if (options.signal.aborted) {
            reject(createAbortError('cancelled'))
            return
          }
          options.signal.addEventListener('abort', () => reject(createAbortError('cancelled')), {
            once: true
          })
        })
      }
    })
    const run = createRun(fx)
    const session = await fx.service.openForRun({ runId: run.id, ...snapshotOf(fx) })

    expect(fx.service.cancelRun(run.id)).toBe(false)
    expect(fx.service.cancelRun('run_missing')).toBe(false)
    const sending = fx.service.send(session.id, '长任务', { runId: run.id })
    await waitFor(() => seenSignal !== undefined)
    expect(fx.service.cancelRun(run.id)).toBe(true)
    expect(seenSignal!.aborted).toBe(true)
    const result = await sending
    expect(result.stopReason).toBe('cancelled')
    expect(fx.store.getAgentSession(session.id)?.status).toBe('active')
    expect(fx.store.getAgentSessionRunLink(run.id)?.sessionId).toBe(session.id)
    expect(fx.service.cancelRun(run.id)).toBe(false)
  })

  it('binds the active turn to the host run id, records sessionId/turnId/attemptId, and rejects unowned or ended runs', async () => {
    const started = deferred<void>()
    const fx = setup({
      nativeSessionId: 'native-run-record',
      prompt: async ({ options }) => {
        started.resolve()
        return await waitForAbortSignal(options.signal)
      }
    })
    const run = createRun(fx)
    const session = await fx.service.openForRun({ runId: run.id, ...snapshotOf(fx) })
    const otherRun = createRun(fx)

    // 未提供 runId 的 task_run 发送必须被拒绝（宿主必须绑定 Run 上下文）
    await expect(fx.service.send(session.id, '缺少上下文')).rejects.toThrow(/必须由宿主提供 runId/)
    // Run 未关联该会话：不能借用别人的 Run 上下文
    await expect(
      fx.service.send(session.id, '错绑', { runId: otherRun.id })
    ).rejects.toThrow(/未关联当前会话/)
    // 伪造/不存在的 Run 同样拒绝
    await expect(
      fx.service.send(session.id, '伪造', { runId: 'run_missing' })
    ).rejects.toThrow(/未关联当前会话/)

    // 活动回合记录：可信 runId、sessionId、turnId/attemptId 齐全
    const sending = fx.service.send(session.id, '长任务', { runId: run.id })
    await started.promise
    await waitFor(() => fx.service.getActiveTurn(session.id) !== null)
    const activeSnapshot = fx.service.getActiveTurn(session.id)
    expect(activeSnapshot).toMatchObject({
      sessionId: session.id,
      runId: run.id,
      state: 'running',
      cancellable: true
    })
    expect(activeSnapshot!.turnId).toMatch(/^turn_/)
    expect(activeSnapshot!.attemptId).toMatch(/^attempt_/)
    expect(fx.service.getTurnRecord(activeSnapshot!.turnId)?.attemptId).toBe(
      activeSnapshot!.attemptId
    )
    // 通过 turnId 读取到的记录与活动回合一致；取消后记录清理
    expect(fx.service.cancelRun(run.id)).toBe(true)
    const cancelled = await sending
    expect(cancelled.stopReason).toBe('cancelled')
    expect(fx.service.getActiveTurn(session.id)).toBeNull()
    expect(fx.service.getTurnRecord(activeSnapshot!.turnId)).toBeNull()

    // Run 已结束后不能再凭历史关联发送新回合
    fx.store.updateAgentRun(run.id, { status: 'succeeded', finishedAt: new Date().toISOString() })
    await expect(fx.service.send(session.id, '结束后再发', { runId: run.id })).rejects.toThrow(
      /已结束/
    )
    // 已结束 Run 的 cancelRun 也不再命中
    expect(fx.service.cancelRun(run.id)).toBe(false)
  })

  it('Run A ended and B reuses the same session: late cancel(A) does not affect B; cancel(B) affects only B and unrelated sessions/queues keep running', async () => {
    const promptCalls: Array<{ text: string; signal?: AbortSignal }> = []
    const releaseOther = deferred<void>()
    let other1Started = deferred<void>()
    const fx = setup({
      nativeSessionId: 'native-run-reuse',
      prompt: async ({ text, options, emit }) => {
        promptCalls.push({ text, signal: options.signal })
        if (text === 'B-turn') {
          emit({ type: 'text', text: 'B 已开始', attemptId: options.attemptId })
          return await waitForAbortSignal(options.signal)
        }
        if (text === 'other-1') {
          other1Started.resolve()
          emit({ type: 'text', text: 'other-1 开始', attemptId: options.attemptId })
          await releaseOther.promise
          emit({ type: 'text', text: 'other-1 完成', attemptId: options.attemptId })
          emit({ type: 'turn-end', stopReason: 'end_turn', attemptId: options.attemptId })
          return { stopReason: 'end_turn', text: 'other-1 完成' }
        }
        emit({ type: 'text', text: `done:${text}`, attemptId: options.attemptId })
        emit({ type: 'turn-end', stopReason: 'end_turn', attemptId: options.attemptId })
        return { stopReason: 'end_turn', text: `done:${text}` }
      }
    })
    const runA = createRun(fx)
    const session = await fx.service.openForRun({ runId: runA.id, ...snapshotOf(fx) })
    fx.store.updateAgentRun(runA.id, { status: 'succeeded', finishedAt: new Date().toISOString() })
    const runB = createRun(fx)
    const reused = await fx.service.openForRun({
      runId: runB.id,
      sessionId: session.id,
      inputVersion: 'input-1',
      ...snapshotOf(fx)
    })
    expect(reused.id).toBe(session.id)

    // 另一条无关会话（自己的 Run + 一个排队回合）
    const otherRun = createRun(fx)
    const otherSession = await fx.service.openForRun({ runId: otherRun.id, ...snapshotOf(fx) })
    const sendingOther1 = fx.service.send(otherSession.id, 'other-1', { runId: otherRun.id })
    await other1Started.promise
    const sendingOther2 = fx.service.send(otherSession.id, 'other-2', { runId: otherRun.id })
    await waitFor(() => fx.service.listQueuedTurns(otherSession.id).length === 1)

    // B 复用同一 Session 开始新回合
    const sendingB = fx.service.send(session.id, 'B-turn', { runId: runB.id })
    await waitFor(() => promptCalls.some((call) => call.text === 'B-turn'))
    const signalB = promptCalls.find((call) => call.text === 'B-turn')!.signal!
    const activeB = fx.service.getActiveTurn(session.id)
    expect(activeB?.runId).toBe(runB.id)
    expect(activeB?.sessionId).toBe(session.id)
    const signalOther1 = promptCalls.find((call) => call.text === 'other-1')!.signal!
    expect(signalB.aborted).toBe(false)
    expect(signalOther1.aborted).toBe(false)

    // 迟到的 cancel(A)：Run A 已结束且活动回合属于 B，不得命中 B 或任何别的队列
    expect(fx.service.cancelRun(runA.id)).toBe(false)
    expect(signalB.aborted).toBe(false)
    expect(signalOther1.aborted).toBe(false)
    expect(fx.service.getActiveTurn(session.id)?.runId).toBe(runB.id)
    expect(fx.service.listQueuedTurns(otherSession.id)).toHaveLength(1)

    // 已结束的 Run A 也不能借历史链接发送新回合
    await expect(
      fx.service.send(session.id, 'A 迟到发送', { runId: runA.id })
    ).rejects.toThrow(/已结束/)

    // cancel(B) 只影响 B：B 取消收尾，其他会话活动回合与排队回合照常完成
    expect(fx.service.cancelRun(runB.id)).toBe(true)
    expect(signalB.aborted).toBe(true)
    expect(signalOther1.aborted).toBe(false)
    const resultB = await sendingB
    expect(resultB.stopReason).toBe('cancelled')
    expect(fx.service.getActiveTurn(otherSession.id)?.runId).toBe(otherRun.id)
    expect(fx.service.listQueuedTurns(otherSession.id)).toHaveLength(1)

    releaseOther.resolve()
    const [resultOther1, resultOther2] = await Promise.all([sendingOther1, sendingOther2])
    expect(resultOther1.stopReason).toBe('end_turn')
    expect(resultOther2.stopReason).toBe('end_turn')
    expect(resultOther2.text).toBe('done:other-2')
    // B 已结束后再次 cancel(B) 返回 false，且不影响其他会话
    expect(fx.service.cancelRun(runB.id)).toBe(false)
    expect(fx.service.getActiveTurn(session.id)).toBeNull()
  })

  it('checks the cancellation signal before dispatching a queued run turn', async () => {
    const promptCalls: Array<{ text: string; signal?: AbortSignal }> = []
    const fx = setup({
      nativeSessionId: 'native-run-queued',
      prompt: async ({ text, options }) => {
        promptCalls.push({ text, signal: options.signal })
        if (text === '第一回合') {
          return await waitForAbortSignal(options.signal)
        }
        return { stopReason: 'end_turn', text: `不应执行:${text}` }
      }
    })
    const run = createRun(fx)
    const session = await fx.service.openForRun({ runId: run.id, ...snapshotOf(fx) })
    const first = fx.service.send(session.id, '第一回合', { runId: run.id })
    await waitFor(() => promptCalls.length === 1)
    const second = fx.service.send(session.id, '排队回合', { runId: run.id })
    await waitFor(() => fx.service.listQueuedTurns(session.id).length === 1)
    const queued = fx.service.listQueuedTurns(session.id)[0]
    expect(queued.runId).toBe(run.id)
    expect(queued.turnId).not.toBe(fx.service.getActiveTurn(session.id)?.turnId)

    // 取消同时命中活动回合与该 Run 仍在排队的回合
    expect(fx.service.cancelRun(run.id)).toBe(true)
    const firstResult = await first
    const secondResult = await second
    expect(firstResult.stopReason).toBe('cancelled')
    expect(secondResult.stopReason).toBe('cancelled')
    // 排队回合在 dispatch 前已看到取消信号，没有调用驱动
    expect(promptCalls).toHaveLength(1)
    expect(promptCalls[0].text).toBe('第一回合')
    expect(fx.service.getActiveTurn(session.id)).toBeNull()
    expect(fx.service.listQueuedTurns(session.id)).toHaveLength(0)
  })

  it('concurrent openForRun for the same run creates only one root session and one link', async () => {
    const fx = setup({ nativeSessionId: 'native-run-concurrent' })
    const run = createRun(fx)
    const [first, second] = await Promise.all([
      fx.service.openForRun({ runId: run.id, ...snapshotOf(fx) }),
      fx.service.openForRun({ runId: run.id, ...snapshotOf(fx) })
    ])
    expect(second.id).toBe(first.id)
    const taskRunSessions = fx.store
      .listAgentSessions(fx.projectId)
      .filter((session) => session.purpose === 'task_run')
    expect(taskRunSessions).toHaveLength(1)
    expect(taskRunSessions[0].id).toBe(first.id)
    expect(fx.store.listAgentSessionRunLinks(first.id)).toHaveLength(1)
    expect(fx.drivers).toHaveLength(1)

    // 并发时若第二个调用的快照与先到者冲突：拒绝而非静默新建/改绑
    const run2 = createRun(fx)
    const results = await Promise.allSettled([
      fx.service.openForRun({ runId: run2.id, ...snapshotOf(fx) }),
      fx.service.openForRun({
        runId: run2.id,
        inputVersion: 'input-OTHER',
        ...snapshotOf(fx)
      })
    ])
    expect(results[0].status).toBe('fulfilled')
    expect(results[1].status).toBe('rejected')
    const run2Sessions = fx.store
      .listAgentSessions(fx.projectId)
      .filter((session) => session.purpose === 'task_run' && session.id !== first.id)
    expect(run2Sessions).toHaveLength(1)
  })
})

it('uses the assigned identity for native tasks and never substitutes another same-name Agent', async () => {
  const fx = setup()
  const invite = { projectId: fx.projectId, displayName: '同名', role: 'research', separateIdentity: true }
  const first = inviteTeamMember(fx.store, { ...invite, systemPrompt: 'first-member-instructions' })
  const second = inviteTeamMember(fx.store, { ...invite, systemPrompt: 'second-member-instructions' })
  assignTeamMemberTask(fx.store, { projectId: fx.projectId, taskId: fx.task.id, memberId: first.memberId })
  assignTeamMemberTask(fx.store, { projectId: fx.projectId, taskId: fx.task.id, memberId: second.memberId })
  const run = createRun(fx)
  const session = await fx.service.openForRun({ runId: run.id, ...snapshotOf(fx) })
  await fx.service.send(session.id, '任务请求', { runId: run.id })
  expect(fx.drivers[0].promptCalls[0].text).toContain('second-member-instructions')
  expect(fx.drivers[0].promptCalls[0].text).not.toContain('first-member-instructions')
  const readPresence = () => readProjectGroup(fx.store, fx.projectId, id => fx.service.sessionPresence(id))
    .members.find(m => m.memberId === second.memberId)?.presence
  expect(readPresence()).toBe('online')
  fx.service.close(session.id)
  expect(readPresence()).toBe('offline')
  fx.store.transitionTask({ taskId: fx.task.id, toStatus: 'running', actor: 'user' })
  expect(readPresence()).toBe('busy')
  fx.store.transitionTask({ taskId: fx.task.id, toStatus: 'needs_you', actor: 'user' })
  expect(readPresence()).toBe('blocked')
})
