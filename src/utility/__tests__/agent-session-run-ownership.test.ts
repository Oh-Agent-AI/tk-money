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

    // task_run 会话默认没有交互式人工审批回调（fail-closed：权限请求按取消处理）
    const taskRunDriver = fx.drivers[fx.drivers.length - 1]
    expect(taskRunDriver.driverOptions.onPermission).toBeUndefined()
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
    await fx.service.send(session.id, '业务任务说明')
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
    const sending = fx.service.send(session.id, '长任务')
    await waitFor(() => seenSignal !== undefined)
    expect(fx.service.cancelRun(run.id)).toBe(true)
    expect(seenSignal!.aborted).toBe(true)
    const result = await sending
    expect(result.stopReason).toBe('cancelled')
    expect(fx.store.getAgentSession(session.id)?.status).toBe('active')
    expect(fx.store.getAgentSessionRunLink(run.id)?.sessionId).toBe(session.id)
    expect(fx.service.cancelRun(run.id)).toBe(false)
  })
})
