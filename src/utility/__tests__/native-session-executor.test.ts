import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
import type { AgentStopResult } from '../agent-session/stop-result'
import { AdeStore } from '../db/store'
import { cancelTaskRun, runTaskExecutor, stopTaskRun } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { createAbortError } from '../runtime/run-controller'
import { getToolSpec } from '../tools/tool-registry'
import { seedVerifiedSessionObservation } from './helpers/session-adapter-observation-fixtures'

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

function setup(
  behavior: FakeBehavior = {},
  expectedOutputs?: ReturnType<typeof genericDocumentExecution>['expectedOutputs']
) {
  const dir = mkdtempSync(join(tmpdir(), 'tk-native-session-exec-'))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
  // REL-06：原生会话准入消费宿主验证记录（未验证默认不放行），夹具通过宿主 API 登记核验。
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
  const projectId = store.createProject({ name: '原生会话执行测试', category: 'SaaS' }).id
  const task = store.createTask({
    projectId,
    taskType: 'content',
    title: '写一份原生会话报告',
    description: '用原生 Agent Session 完成一份简短报告。',
    agentRole: 'creative',
    execution: {
      ...genericDocumentExecution([]),
      ...(expectedOutputs ? { expectedOutputs } : {}),
      runtimeMode: 'native_session'
    }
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

// V1.5 宿主策略默认解锁：选择策略未设置已是产品默认打开，执行前会做真实握手探测。
// 本文件验证的是交付 / 停止 / 账本机制本身（桩驱动没有实现探测协议），显式 off 恢复改动前路径，
// 验证记录沿用夹具里手工种下的那条。
process.env.ADE_NATIVE_SESSION_HOST_SELECTION = 'off'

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

  it('reuses a model-prewritten delivery file when its real content matches the turn delivery, keeping review gate and file sha256', async () => {
    const body = '这是模型先写入的正文'
    const behavior: FakeBehavior = {}
    const fx = setup(behavior)
    behavior.prompt = async () => {
      const run = fx.store.listAgentRuns(fx.task.id).find((item) => item.status === 'running')!
      writeFileSync(join(fx.dir, 'runs', run.id, 'delivery.md'), body, 'utf8')
      return { stopReason: 'end_turn', text: JSON.stringify({ summary: '原生会话完成', body, outputs: [] }) }
    }
    try {
      const result = await runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: fx.task.id,
        agentSessions: fx.service
      })
      expect(result.run.status, result.run.errorMessage ?? '').toBe('succeeded')
      expect(result.task.status).toBe('review')
      const assets = fx.store.listTaskArtifacts(fx.task.id)
      expect(assets).toHaveLength(1)
      expect(assets[0].verificationStatus).toBe('pending_verification')
      expect(readFileSync(assets[0].filePath, 'utf8')).toBe(body)
      expect(assets[0].sha256).toBe(createHash('sha256').update(body, 'utf8').digest('hex'))
    } finally {
      fx.dispose()
    }
  })

  it('reuses model-prewritten structured JSON with identical structure and rejects mismatched structure', async () => {
    const structured = { schemaVersion: 1, source: '订单明细', scope: '全部有效订单', rows: [{ orderId: 'A-1', amount: 12.5 }] }
    const body = JSON.stringify(structured)
    const outputs = [{ key: 'orders', kind: 'structured_data' as const, required: true, acceptanceCriteria: [] }]

    const sameBehavior: FakeBehavior = {}
    const same = setup(sameBehavior, outputs)
    sameBehavior.prompt = async () => {
      const run = same.store.listAgentRuns(same.task.id).find((item) => item.status === 'running')!
      const pretty = JSON.stringify(structured, null, 2)
      writeFileSync(join(same.dir, 'runs', run.id, 'orders.json'), pretty, 'utf8')
      return { stopReason: 'end_turn', text: JSON.stringify({ summary: '完成', body }) }
    }
    try {
      const result = await runTaskExecutor({
        store: same.store,
        guardrails: same.guardrails,
        dataDir: same.dir,
        taskId: same.task.id,
        agentSessions: same.service
      })
      expect(result.run.status, result.run.errorMessage ?? '').toBe('succeeded')
      expect(result.task.status).toBe('review')
      const assets = same.store.listTaskArtifacts(same.task.id)
      expect(assets).toHaveLength(1)
      expect(readFileSync(assets[0].filePath, 'utf8')).toBe(JSON.stringify(structured, null, 2))
      expect(assets[0].sha256).toBe(
        createHash('sha256').update(JSON.stringify(structured, null, 2), 'utf8').digest('hex')
      )
    } finally {
      same.dispose()
    }

    const diffBehavior: FakeBehavior = {}
    const diff = setup(diffBehavior, outputs)
    const wrongContent = JSON.stringify({ ...structured, rows: [{ orderId: 'B-2', amount: 99 }] })
    diffBehavior.prompt = async () => {
      const run = diff.store.listAgentRuns(diff.task.id).find((item) => item.status === 'running')!
      writeFileSync(join(diff.dir, 'runs', run.id, 'orders.json'), wrongContent, 'utf8')
      return { stopReason: 'end_turn', text: JSON.stringify({ summary: '完成', body }) }
    }
    try {
      const result = await runTaskExecutor({
        store: diff.store,
        guardrails: diff.guardrails,
        dataDir: diff.dir,
        taskId: diff.task.id,
        agentSessions: diff.service
      })
      expect(result.run.status).toBe('failed')
      expect(result.task.status).not.toBe('review')
      expect(diff.store.listTaskArtifacts(diff.task.id)).toEqual([])
      const runDir = join(diff.dir, 'runs', result.run.id)
      expect(readFileSync(join(runDir, 'orders.json'), 'utf8')).toBe(wrongContent)
    } finally {
      diff.dispose()
    }
  })

  it('rejects pre-written delivery with different content without overwriting it or registering artifacts', async () => {
    const behavior: FakeBehavior = {}
    const fx = setup(behavior)
    const prewritten = '模型预写的其它内容'
    behavior.prompt = async () => {
      const run = fx.store.listAgentRuns(fx.task.id).find((item) => item.status === 'running')!
      writeFileSync(join(fx.dir, 'runs', run.id, 'delivery.md'), prewritten, 'utf8')
      return { stopReason: 'end_turn', text: NATIVE_DELIVERY }
    }
    try {
      const result = await runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: fx.task.id,
        agentSessions: fx.service
      })
      expect(result.run.status).toBe('failed')
      expect(result.run.errorMessage ?? '').toContain('预写交付文件内容与本轮交付不一致')
      expect(result.task.status).not.toBe('review')
      expect(fx.store.listTaskArtifacts(fx.task.id)).toEqual([])
      expect(readFileSync(join(fx.dir, 'runs', result.run.id, 'delivery.md'), 'utf8')).toBe(prewritten)
    } finally {
      fx.dispose()
    }
  })

  it('fails closed on symlink (including broken or in-root) and directory at the pre-written delivery path', async () => {
    for (const mode of ['outside_symlink', 'broken_symlink', 'inside_symlink', 'directory'] as const) {
      const behavior: FakeBehavior = {}
      const fx = setup(behavior)
      const body = '这是原生会话执行的正文'
      const outsideFile = join(fx.dir, `outside-${mode}.txt`)
      writeFileSync(outsideFile, body, 'utf8')
      behavior.prompt = async () => {
        const run = fx.store.listAgentRuns(fx.task.id).find((item) => item.status === 'running')!
        const target = join(fx.dir, 'runs', run.id, 'delivery.md')
        if (mode === 'outside_symlink') symlinkSync(outsideFile, target)
        else if (mode === 'broken_symlink') symlinkSync(join(fx.dir, 'missing-target'), target)
        else if (mode === 'inside_symlink') {
          const other = join(fx.dir, 'runs', run.id, 'other.md')
          writeFileSync(other, body, 'utf8')
          symlinkSync(other, target)
        } else mkdirSync(target)
        return { stopReason: 'end_turn', text: NATIVE_DELIVERY }
      }
      try {
        const result = await runTaskExecutor({
          store: fx.store,
          guardrails: fx.guardrails,
          dataDir: fx.dir,
          taskId: fx.task.id,
          agentSessions: fx.service
        })
        expect(result.run.status, mode).toBe('failed')
        expect(result.task.status, mode).not.toBe('review')
        expect(fx.store.listTaskArtifacts(fx.task.id), mode).toEqual([])
        expect(readFileSync(outsideFile, 'utf8')).toBe(body)
      } finally {
        fx.dispose()
      }
    }
  })

  it('cancelTaskRun aborts the TaskExecutor run, stops the linked root turn through Stop Run, closes the session while keeping history, and allows re-dispatch only after confirmed stop', async () => {
    let seenSignal: AbortSignal | undefined
    let promptCalls = 0
    const fx = setup({
      prompt: async ({ options }) => {
        promptCalls += 1
        if (promptCalls > 1) return { stopReason: 'end_turn', text: NATIVE_DELIVERY }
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
      // Stop Run 确认停止（本地 close 路径）：会话关闭但历史保留
      expect(fx.store.getAgentSession(link!.sessionId)?.status).toBe('closed')
      expect(fx.service.cancelTurn(link!.sessionId)).toBe(false)
      expect(fx.service.listEvents(link!.sessionId).some((event) => event.type === 'user')).toBe(true)
      const stop = fx.service.getRunStopResult(running!.id)
      expect(stop).toMatchObject({
        outcome: 'stopped',
        confirmed: true,
        mechanism: 'local_close',
        stage: 'stopped'
      })
      expect(fx.drivers[0].isClosed).toBe(true)
      // 旧 Run 没有被自动重派：原驱动只收到一次 prompt
      expect(fx.drivers[0].promptCalls).toHaveLength(1)
      expect(fx.store.listAgentRuns(fx.task.id)).toHaveLength(1)
      const audit = fx.store
        .listAuditLogs(fx.projectId)
        .find((entry) => entry.action === 'agent_run.cancelled')
      expect(audit).toBeTruthy()
      expect(JSON.parse(audit!.metadataJson)).toMatchObject({
        runId: running!.id,
        stopOutcome: 'stopped',
        stopMechanism: 'local_close',
        stopStage: 'stopped'
      })

      // 只有确认停止后才允许重新派工：新 Run 使用新会话并成功交付
      const second = await runTaskExecutor({
        store: fx.store,
        guardrails: fx.guardrails,
        dataDir: fx.dir,
        taskId: fx.task.id,
        agentSessions: fx.service
      })
      expect(second.run.id).not.toBe(running!.id)
      expect(second.run.status, second.run.errorMessage ?? '').toBe('succeeded')
      expect(second.task.status).toBe('review')
      expect(fx.drivers).toHaveLength(2)
      expect(fx.service.listEvents(link!.sessionId).filter((event) => event.type === 'user')).toHaveLength(1)
    } finally {
      fx.dispose()
    }
  }, 20_000)

  it('Stop Run without confirmation keeps the task in needs_you (not todo), records failed run + blocked audit, and never auto-retries', async () => {
    let seenSignal: AbortSignal | undefined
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
      prompt: async ({ options }) => {
        seenSignal = options.signal
        return await new Promise<AgentPromptResult>((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(createAbortError('cancelled')), {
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
      const running = fx.store.listAgentRuns(fx.task.id).find((run) => run.status === 'running')!
      const link = fx.store.getAgentSessionRunLink(running.id)!
      const stopResult = await stopTaskRun(fx.store, running.id, {
        agentSessions: fx.service,
        timeoutMs: 100
      })
      expect(stopResult.cancelled).toBe(true)
      expect(stopResult.stop).toMatchObject({
        runId: running.id,
        outcome: 'timeout',
        confirmed: false,
        mechanism: 'session_close',
        stage: 'unknown'
      })

      const result = await pending
      expect(result.run.id).toBe(running.id)
      expect(result.run.status).toBe('failed')
      expect(result.run.errorMessage ?? '').toContain('停止未确认（timeout）')
      expect(result.run.summary ?? '').toContain('保留待核实')
      // 不回退 todo、不自动重试：Task 进入 needs_you 待人工核实
      expect(result.task.status).toBe('needs_you')
      expect(result.task.blockedReason ?? '').toContain('停止未确认')
      expect(fx.store.listAgentRuns(fx.task.id)).toHaveLength(1)
      expect(seenSignal!.aborted).toBe(true)
      // 会话记录与历史保留，但停止未确认阻断新派工
      expect(fx.store.getAgentSession(link.sessionId)?.status).toBe('active')
      expect(fx.service.listEvents(link.sessionId).some((event) => event.type === 'user')).toBe(true)
      const audit = fx.store
        .listAuditLogs(fx.projectId)
        .find((entry) => entry.action === 'agent_run.stop_unconfirmed')
      expect(audit).toBeTruthy()
      expect(audit!.decision).toBe('blocked')
      expect(JSON.parse(audit!.metadataJson)).toMatchObject({
        runId: running.id,
        stopOutcome: 'timeout',
        stopMechanism: 'session_close',
        stopDescendants: 'unknown',
        confirmed: false
      })
    } finally {
      fx.dispose()
    }
  }, 20_000)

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
      // cli_agy 已接常驻 ACP 驱动并进入 NATIVE_SESSION_RUNTIME_IDS；
      // 结构上没有会话驱动的示例改用 cli_claude（attachment=none）
      fx.store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_claude' })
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
