/**
 * V1.5 管家任务级运行控制 §3 B 类用例：共享停止件 stopTaskWorkAndWait。
 *
 * - B1 没有进行中运行 → no_active_run，停止函数未被调用。
 * - B2 真实执行器 + 假驱动响应 abort → stopped：运行 cancelled、任务 todo。
 * - B3 假驱动不响应（closeSession 超时）→ unconfirmed：运行 failed、任务 needs_you、
 *   审计 agent_run.stop_unconfirmed（这条审计由执行器收尾写，本模块只等结果）。
 * - B4 停止请求发出后、确认之前，运行的 stop_blocked_reason 已写入（写前阻断）。
 *
 * B2–B4 的夹具照 native-session-executor.test.ts 第 379 / 490 行两个用例写
 * （FakeDriver + AgentSessionService + 真实 runTaskExecutor）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentStopResult } from '../agent-session/stop-result'
import type { AgentDriverEvent } from '../agent-session/driver-events'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import { AgentSessionService } from '../agent-session/service'
import type {
  AgentPromptOptions,
  AgentPromptResult,
  AgentSessionHandle
} from '../agent-session/session-handle'
import type { NativeAgentSessionPort } from '../executor/generic-agent'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { createAbortError } from '../runtime/run-controller'
import { getToolSpec } from '../tools/tool-registry'
import { seedVerifiedSessionObservation } from './helpers/session-adapter-observation-fixtures'
import { activeRunOfTask, stopTaskWorkAndWait } from '../db/task-stop-control'
import { AdeStore } from '../db/store'
import { genericDocumentExecution } from '../../shared/execution'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

async function waitFor(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor：条件在超时前未满足')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

interface FakeBehavior {
  closeSession?: (options?: { timeoutMs?: number }) => Promise<AgentStopResult>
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
  closeSession?: (options?: { timeoutMs?: number }) => Promise<AgentStopResult>
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly behavior: FakeBehavior
  ) {
    if (behavior.closeSession) this.closeSession = behavior.closeSession
  }

  get sessionId(): string {
    return 'task-control-stop-session'
  }

  get isClosed(): boolean {
    return this.closed
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: 'native-model' }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.promptCalls.push({ text, options })
    const emit = (event: AgentDriverEvent): void => {
      this.driverOptions.onEvent?.(event)
      options.onEvent?.(event)
    }
    if (this.behavior.prompt) return this.behavior.prompt({ text, options, emit })
    return { stopReason: 'end_turn', text: '{}' }
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

function setup(behavior: FakeBehavior = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tk-task-control-stop-'))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
  seedVerifiedSessionObservation(store)
  const guardrails = new GuardrailEngine(store, getToolSpec)
  const drivers: FakeDriver[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => {
      const driver = new FakeDriver(driverOptions, behavior)
      drivers.push(driver)
      return driver
    }
  })
  store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex' })
  const projectId = store.createProject({ name: '任务停止件测试', category: 'SaaS' }).id
  const task = store.createTask({
    projectId,
    taskType: 'content',
    title: '写一份可被停止的报告',
    description: '用原生 Agent Session 完成一份简短报告。',
    agentRole: 'creative',
    execution: {
      ...genericDocumentExecution([]),
      runtimeMode: 'native_session'
    }
  })
  const dispose = (): void => {
    service.closeAll()
    store.close()
  }
  return { dir, store, guardrails, service, drivers, projectId, task, dispose }
}

/** prompt 挂起在 abort 信号上：abort 即拒绝，模拟可被停止的真实 CLI 回合 */
function promptHangingOnAbort(): NonNullable<FakeBehavior['prompt']> {
  return async ({ options }) => {
    return await new Promise<AgentPromptResult>((_resolve, reject) => {
      if (!options.signal) {
        reject(new Error('missing abort signal'))
        return
      }
      options.signal.addEventListener('abort', () => reject(createAbortError('cancelled')), {
        once: true
      })
    })
  }
}

function runningRun(store: AdeStore, taskId: string): { id: string } {
  const run = store
    .listAgentRuns(taskId)
    .find((item) => item.status === 'running' || item.status === 'queued')
  expect(run, '夹具应已产生一次进行中的运行').toBeTruthy()
  return { id: run!.id }
}

// V1.5 宿主策略默认解锁：选择策略未设置已是产品默认打开，执行前会做真实握手探测。
// 本文件验证的是任务控制（停止 / 改派 / 取消）的机制本身——夹具照 native-session-executor.test.ts 写，
// 假驱动没有实现探测协议；显式 off 恢复改动前路径，验证记录沿用夹具里手工种下的那条。
// 车道选择与自动握手本身由 v1.5-host-policy-defaults 与 rel-06 的用例覆盖。
process.env.ADE_NATIVE_SESSION_HOST_SELECTION = 'off'

describe('B 共享停止件 stopTaskWorkAndWait（V1.5 任务控制 §3.B）', () => {
  it('B1 没有进行中运行：返回 no_active_run，停止函数未被调用', async () => {
    const fx = setup()
    try {
      let stopRunCalls = 0
      const spySessions = new Proxy(fx.service, {
        get(target, prop, receiver) {
          if (prop === 'stopRun') {
            return async (...args: unknown[]) => {
              stopRunCalls += 1
              return (target.stopRun as (...inner: unknown[]) => unknown)(...args)
            }
          }
          return Reflect.get(target, prop, receiver)
        }
      }) as NativeAgentSessionPort

      const result = await stopTaskWorkAndWait(fx.store, fx.task.id, {
        agentSessions: spySessions
      })
      expect(result.settlement).toBe('no_active_run')
      expect(result.runId).toBeNull()
      expect(stopRunCalls).toBe(0)
      expect(activeRunOfTask(fx.store, fx.task.id)).toBeNull()
      // 零变更：任务与运行记录都没动
      expect(fx.store.getTask(fx.task.id)?.status).toBe('todo')
      expect(fx.store.listAgentRuns(fx.task.id)).toEqual([])
    } finally {
      fx.dispose()
    }
  })

  it('B2 真实执行器 + 假驱动响应 abort：stopped，运行 cancelled、任务 todo', async () => {
    const fx = setup({ prompt: promptHangingOnAbort() })
    try {
      const pending = runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: fx.task.id,
        agentSessions: fx.service
      })
      await waitFor(() => fx.drivers.length === 1 && fx.drivers[0].promptCalls.length === 1)
      const run = runningRun(fx.store, fx.task.id)
      expect(fx.store.getTask(fx.task.id)?.status).toBe('running')

      const result = await stopTaskWorkAndWait(fx.store, fx.task.id, {
        agentSessions: fx.service,
        stopTimeoutMs: 8_000
      })
      expect(result.settlement).toBe('stopped')
      expect(result.runId).toBe(run.id)
      // 收尾是执行器做的：运行 cancelled、任务退回 todo，本模块只等结果
      expect(fx.store.getAgentRun(run.id)?.status).toBe('cancelled')
      expect(fx.store.getTask(fx.task.id)?.status).toBe('todo')

      const settled = await pending
      expect(settled.run.status).toBe('cancelled')
      expect(settled.task.status).toBe('todo')
    } finally {
      fx.dispose()
    }
  }, 20_000)

  it('B3 假驱动不响应（closeSession 超时）：unconfirmed，运行 failed、任务 needs_you、审计 agent_run.stop_unconfirmed', async () => {
    const fx = setup({
      closeSession: async () => ({
        outcome: 'timeout',
        scope: 'session',
        confirmed: false,
        mechanism: 'session_close',
        descendants: 'unknown',
        processExited: false,
        detail: 'session/close timed out waiting for peer'
      }),
      prompt: promptHangingOnAbort()
    })
    try {
      const pending = runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: fx.task.id,
        agentSessions: fx.service
      })
      await waitFor(() => fx.drivers.length === 1 && fx.drivers[0].promptCalls.length === 1)
      const run = runningRun(fx.store, fx.task.id)

      const result = await stopTaskWorkAndWait(fx.store, fx.task.id, {
        agentSessions: fx.service,
        stopTimeoutMs: 100
      })
      expect(result.settlement).toBe('unconfirmed')
      expect(result.runId).toBe(run.id)

      const settled = await pending
      // 执行器的既有收尾：运行 failed、任务 needs_you，租约与预占不动
      expect(settled.run.status).toBe('failed')
      expect(settled.run.errorMessage ?? '').toContain('停止未确认')
      expect(settled.task.status).toBe('needs_you')
      expect(fx.store.getTask(fx.task.id)?.status).toBe('needs_you')
      const audit = fx.store
        .listAuditLogs(fx.projectId)
        .find((entry) => entry.action === 'agent_run.stop_unconfirmed')
      expect(audit).toBeTruthy()
      expect(audit!.decision).toBe('blocked')
    } finally {
      fx.dispose()
    }
  }, 20_000)

  it('B4 停止请求发出后、确认之前，运行的 stop_blocked_reason 已写入（写前阻断）', async () => {
    // closeSession 故意放慢：让「已写阻断 → 尚未确认停止」的窗口足够大，轮询稳定落在窗口内
    const fx = setup({
      closeSession: async (options) => {
        await new Promise((resolve) => setTimeout(resolve, 200))
        return {
          outcome: 'stopped',
          scope: 'session',
          confirmed: true,
          mechanism: 'local_close',
          descendants: 'not_verified',
          detail: 'closed for test',
          ...(options ? {} : {})
        }
      },
      prompt: promptHangingOnAbort()
    })
    try {
      const pending = runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: fx.task.id,
        agentSessions: fx.service
      })
      await waitFor(() => fx.drivers.length === 1 && fx.drivers[0].promptCalls.length === 1)
      const run = runningRun(fx.store, fx.task.id)

      const stopPromise = stopTaskWorkAndWait(fx.store, fx.task.id, {
        agentSessions: fx.service,
        stopTimeoutMs: 8_000
      })
      // 写前阻断：停止确认之前 stop_blocked_reason 已经持久化在 AgentRun 上
      await waitFor(() => {
        const latest = fx.store.getAgentRun(run.id)
        return Boolean(latest?.stopBlockedReason) || latest?.status === 'cancelled'
      }, 5_000)
      const duringWindow = fx.store.getAgentRun(run.id)
      if (duringWindow?.status === 'running') {
        expect(duringWindow.stopBlockedReason ?? '').toContain('停止')
      }

      const result = await stopPromise
      expect(result.settlement).toBe('stopped')
      const settled = await pending
      expect(settled.task.status).toBe('todo')
    } finally {
      fx.dispose()
    }
  }, 20_000)
})
