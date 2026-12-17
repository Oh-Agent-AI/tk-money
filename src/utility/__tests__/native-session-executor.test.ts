import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  classifyExecution,
  genericDocumentExecution,
  parseProposedExecution,
  parseTaskExecution
} from '../../shared/execution'
import type { AgentDriverEvent } from '../agent-session/driver-events'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import { AgentSessionService } from '../agent-session/service'
import type {
  AgentPromptOptions,
  AgentPromptResult,
  AgentSessionHandle
} from '../agent-session/session-handle'
import { AdeStore } from '../db/store'
import { cancelTaskRun, runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { createAbortError } from '../runtime/run-controller'
import { getToolSpec } from '../tools/tool-registry'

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
    return 'native-exec-session'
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
  const dir = mkdtempSync(join(tmpdir(), 'tk-native-session-exec-'))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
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
  const projectId = store.createProject({ name: '原生会话执行测试', category: 'SaaS' }).id
  const task = store.createTask({
    projectId,
    taskType: 'content',
    title: '写一份原生会话报告',
    description: '用原生 Agent Session 完成一份简短报告。',
    agentRole: 'creative',
    execution: { ...genericDocumentExecution([]), runtimeMode: 'native_session' }
  })
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    service.closeAll()
    store.close()
  }
  return { dir, store, guardrails, service, drivers, projectId, task, dispose }
}

const NATIVE_DELIVERY = JSON.stringify({
  summary: '原生会话完成',
  body: '这是原生会话执行的正文',
  outputs: []
})

describe('TaskExecutor runtimeMode=native_session 最小原生委派', () => {
  it('keeps native_session host-only: stored task contracts accept it but the model-facing proposed-execution parser rejects it', () => {
    const base = genericDocumentExecution([])
    const parsed = parseTaskExecution({ ...base, runtimeMode: 'native_session' })
    expect('execution' in parsed).toBe(true)
    if ('execution' in parsed) {
      const dispatch = classifyExecution({
        execution: parsed.execution,
        executionContractError: null,
        agentRole: 'creative'
      })
      expect(dispatch.kind).toBe('run')
    }
    const proposed = parseProposedExecution(
      {
        mode: 'agent',
        executorId: 'generic_agent',
        runtimeMode: 'native_session',
        inputArtifactIds: [],
        expectedOutputs: base.expectedOutputs
      },
      { skillIds: [] }
    )
    expect('execution' in proposed).toBe(false)
    expect((proposed as { error?: string }).error).toContain('runtimeMode')
  })

  it('routes a generic task through AgentSessionService.openForRun/send, links the run to a task_run session, and registers verified delivery through the existing path', async () => {
    const fx = setup({
      prompt: async () => ({ stopReason: 'end_turn', text: NATIVE_DELIVERY })
    })
    try {
      let cliRunnerCalls = 0
      const fxDriver = fx.drivers
      const result = await runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: fx.task.id,
        agentSessions: fx.service,
        cliRunnerOverride: (async () => {
          cliRunnerCalls += 1
          throw new Error('native_session must not call the one-shot cliRunner')
        }) as never
      })

      expect(cliRunnerCalls).toBe(0)
      expect(result.run.status, result.run.errorMessage ?? '').toBe('succeeded')
      expect(result.task.status).toBe('review')
      expect(result.run.modelUsed).toBe('native-model')
      expect(fxDriver).toHaveLength(1)
      expect(fx.drivers[0].promptCalls).toHaveLength(1)
      expect(fx.drivers[0].promptCalls[0].text).toContain('写一份原生会话报告')

      const assets = fx.store.listTaskArtifacts(fx.task.id)
      expect(assets).toHaveLength(1)
      expect(readFileSync(assets[0].filePath, 'utf-8')).toContain('这是原生会话执行的正文')
      expect(assets[0].runId).toBe(result.run.id)

      const link = fx.store.getAgentSessionRunLink(result.run.id)
      expect(link).not.toBeNull()
      expect(link!.taskId).toBe(fx.task.id)
      expect(link!.projectId).toBe(fx.projectId)
      expect(link!.inputVersion).toBe(result.run.inputVersion)
      expect(link!.configurationFingerprint).toBeTruthy()
      expect(link!.workDir).toBe(join(fx.dir, 'runs', result.run.id))
      const session = fx.store.getAgentSession(link!.sessionId)!
      expect(session.purpose).toBe('task_run')
      expect(session.status).toBe('active')
      expect(session.nativeSessionId).toBe('native-exec-session')
      expect(fx.service.getRunSession(result.run.id)?.id).toBe(session.id)
      // 原生会话任务不进交互式 panel 列表
      expect(fx.service.listSessionSummaries(fx.projectId)).toEqual([])
      // 日志里有原生委派与 turn-end 痕迹
      const log = fx.store.getAgentRun(result.run.id)?.logPath
      expect(log).toBeTruthy()
      expect(readFileSync(log!, 'utf-8')).toContain('[native-session] session=')
    } finally {
      fx.dispose()
    }
  })

  it('cancelTaskRun aborts the TaskExecutor run, cancels the linked root turn through AgentSessionService, and keeps the session alive for history', async () => {
    let seenSignal: AbortSignal | undefined
    const fx = setup({
      prompt: async ({ options }) => {
        seenSignal = options.signal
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
    })
    try {
      const pending = runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: fx.task.id,
        agentSessions: fx.service
      })
      await waitFor(
        () => fx.drivers.length === 1 && fx.drivers[0].promptCalls.length === 1 && seenSignal !== undefined
      )
      const running = fx.store.listAgentRuns(fx.task.id).find((run) => run.status === 'running')
      expect(running).toBeTruthy()
      const link = fx.store.getAgentSessionRunLink(running!.id)
      expect(link).not.toBeNull()
      expect(fx.store.getAgentSession(link!.sessionId)?.purpose).toBe('task_run')

      const cancel = cancelTaskRun(fx.store, running!.id)
      expect(cancel.cancelled).toBe(true)
      const result = await pending
      expect(result.run.status).toBe('cancelled')
      expect(result.task.status).toBe('todo')
      expect(seenSignal!.aborted).toBe(true)
      expect(fx.store.getAgentSession(link!.sessionId)?.status).toBe('active')
      expect(fx.service.cancelTurn(link!.sessionId)).toBe(false)
      expect(fx.service.listEvents(link!.sessionId).some((event) => event.type === 'user')).toBe(true)
    } finally {
      fx.dispose()
    }
  })

  it('fails closed when the execution entry has no AgentSessionService and creates no run or CLI fallback', async () => {
    const fx = setup()
    try {
      await expect(
        runTaskExecutor({
          store: fx.store,
          guardrails: fx.guardrails,
          dataDir: fx.dir,
          taskId: fx.task.id
        })
      ).rejects.toThrow(/需要 AgentSessionService/)
      expect(fx.store.listAgentRuns(fx.task.id)).toEqual([])
      expect(fx.store.getTask(fx.task.id)?.status).toBe('needs_you')
      expect(fx.drivers).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })

  it('rejects native_session for a runtime without a resident session driver before creating a run', async () => {
    const fx = setup()
    try {
      fx.store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_agy' })
      await expect(
        runTaskExecutor({
          store: fx.store,
          guardrails: fx.guardrails,
          dataDir: fx.dir,
          taskId: fx.task.id,
          agentSessions: fx.service
        })
      ).rejects.toThrow(/不支持常驻 Agent Session/)
      expect(fx.store.listAgentRuns(fx.task.id)).toEqual([])
      expect(fx.drivers).toHaveLength(0)
    } finally {
      fx.dispose()
    }
  })
})
