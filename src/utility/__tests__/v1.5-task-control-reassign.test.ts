/**
 * V1.5 管家任务级运行控制 §3 C 类用例：reassign_task（改派）。
 *
 * 核心断言：改派是「先登记、后停旧运行」（规格 §2.2）——停止函数被调用的那一刻，
 * 库里的归属已经是新成员；停止未确认时归属已改、任务进 needs_you，回执如实说明。
 * 进行中任务的夹具照 native-session-executor.test.ts 第 379 / 490 行写
 * （FakeDriver + AgentSessionService + 真实 runTaskExecutor）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SqlRow } from '../db/store-shared'
import type { AgentStopResult } from '../agent-session/stop-result'
import type { AgentDriverEvent } from '../agent-session/driver-events'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import { AgentSessionService } from '../agent-session/service'
import type {
  AgentPromptOptions,
  AgentPromptResult,
  AgentSessionHandle
} from '../agent-session/session-handle'
import type { ManagerActionEnvelope, ManagerActionReceipt } from '../../shared/manager-contracts'
import type { NativeAgentSessionPort } from '../executor/generic-agent'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { createAbortError } from '../runtime/run-controller'
import { getToolSpec } from '../tools/tool-registry'
import { seedVerifiedSessionObservation } from './helpers/session-adapter-observation-fixtures'
import { createManagerActionTool } from '../bot/manager-executor'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { createMemberWorkTurn, listOpenMemberWorkTurnsForTask } from '../db/member-work-turns'
import { getManagerSettings } from '../db/manager-policy'
import { assignTeamMemberTask } from '../db/team-member-lifecycle'
import { AdeStore } from '../db/store'
import { genericDocumentExecution } from '../../shared/execution'

const tempDirs: string[] = []

/** 与 native-session-executor.test.ts 相同的最小交付：用于改派后新运行的正常完成 */
const NATIVE_DELIVERY = JSON.stringify({
  summary: '原生会话完成',
  body: '这是原生会话执行的正文',
  outputs: []
})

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

function addAgentMember(
  store: AdeStore,
  projectId: string,
  displayName: string,
  overrides: { status?: 'active' | 'inactive'; kind?: 'agent' | 'user' } = {}
): string {
  const id = `tmm_${displayName.replace(/\s+/g, '_')}_${Math.random().toString(36).slice(2, 8)}`
  const now = new Date().toISOString()
  store.db
    .prepare(
      `INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'research', 'cli_codex', ?, ?, ?)`
    )
    .run(id, projectId, overrides.kind ?? 'agent', displayName, overrides.status ?? 'active', now, now)
  return id
}

function grantMemberIds(store: AdeStore, taskId: string): string[] {
  return (
    store.db
      .prepare('SELECT member_id FROM team_member_task_grants WHERE task_id = ? ORDER BY member_id')
      .all(taskId) as Array<{ member_id?: unknown }>
  ).map((row) => String(row.member_id))
}

function handoffCount(store: AdeStore, taskId: string): number {
  const row = store.db.prepare('SELECT COUNT(*) AS n FROM task_handoffs WHERE task_id = ?').get(taskId) as {
    n?: unknown
  }
  return Number(row?.n ?? 0)
}

function auditsOf(store: AdeStore, projectId: string, action: string) {
  return store.listAuditLogs(projectId, 500).filter((row) => row.action === action)
}

function reassignEnvelope(
  projectId: string,
  taskId: string,
  toMemberId: string,
  actionId: string,
  reason = '原成员负载过高，改派给空闲成员'
): ManagerActionEnvelope {
  const task = storeCache.get('store')!.getTask(taskId)!
  return {
    actionId,
    projectId,
    targetRef: taskId,
    expectedVersion: managerTaskStateVersion(task),
    reason,
    action: { kind: 'reassign_task', payload: { taskId, toMemberId, reason } }
  }
}

// reassignEnvelope 需要读 store；用模块级槽位避免每个用例都传长参数
const storeCache = new Map<string, AdeStore>()

function taskSnapshot(store: AdeStore, taskId: string) {
  const task = store.getTask(taskId)!
  return {
    status: task.status,
    assignee: task.assignee,
    assigneeMemberId: task.assigneeMemberId,
    handoffs: handoffCount(store, taskId)
  }
}

// ==================== 原生会话夹具（进行中任务用） ====================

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
    return 'task-control-reassign-session'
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

function setupRunningFixture(
  behavior: FakeBehavior = {},
  options: { taskType?: 'content' | 'general' } = {}
) {
  const dir = mkdtempSync(join(tmpdir(), 'tk-task-control-reassign-'))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
  storeCache.set('store', store)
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
  const projectId = store.createProject({ name: '改派运行中任务项目', category: 'SaaS' }).id
  const memberA = addAgentMember(store, projectId, '成员甲')
  const memberB = addAgentMember(store, projectId, '成员乙')
  const task = store.createTask({
    projectId,
    taskType: options.taskType ?? 'content',
    title: '一份要被改派的报告',
    description: '先跑起来再改派。',
    agentRole: 'creative',
    execution: { ...genericDocumentExecution([]), runtimeMode: 'native_session' }
  })
  assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: memberA, actor: 'manager' })
  const dispose = (): void => {
    service.closeAll()
    store.close()
    storeCache.delete('store')
  }
  return { dir, store, guardrails, service, drivers, projectId, memberA, memberB, task, dispose }
}

function runningRunId(store: AdeStore, taskId: string): string {
  const run = store.listAgentRuns(taskId).find((item) => item.status === 'running')
  expect(run, '夹具应已产生一次进行中的运行').toBeTruthy()
  return run!.id
}

// V1.5 宿主策略默认解锁：选择策略未设置已是产品默认打开，执行前会做真实握手探测。
// 本文件验证的是任务控制（停止 / 改派 / 取消）的机制本身——夹具照 native-session-executor.test.ts 写，
// 假驱动没有实现探测协议；显式 off 恢复改动前路径，验证记录沿用夹具里手工种下的那条。
// 车道选择与自动握手本身由 v1.5-host-policy-defaults 与 rel-06 的用例覆盖。
process.env.ADE_NATIVE_SESSION_HOST_SELECTION = 'off'

describe('C reassign_task 改派（V1.5 任务控制 §3.C）', () => {
  it('C1 待办任务：applied，归属换成新成员，grants 只剩新成员，交接一条，停止函数未被调用，任务仍是 todo', async () => {
    const store = new AdeStore(':memory:')
    storeCache.set('store', store)
    try {
      const projectId = store.createProject({ name: '改派待办项目', category: 'SaaS' }).id
      const memberA = addAgentMember(store, projectId, '甲')
      const memberB = addAgentMember(store, projectId, '乙')
      const task = store.createTask({
        projectId,
        taskType: 'general',
        title: '待办任务',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: memberA, actor: 'user' })

      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({ store, projectId, policy })
      const receipt = await tool.execute(
        reassignEnvelope(projectId, task.id, memberB, 'act-c1', '待办直接换归属')
      )
      expect(receipt.status).toBe('applied')
      const data = receipt.data as { kind?: string; stop?: string; taskStatus?: string; fromMemberId?: string; toMemberId?: string }
      expect(data.kind).toBe('task_reassign')
      expect(data.stop).toBe('no_active_run')
      expect(data.taskStatus).toBe('todo')
      expect(data.fromMemberId).toBe(memberA)
      expect(data.toMemberId).toBe(memberB)

      const updated = store.getTask(task.id)!
      expect(updated.status).toBe('todo')
      expect(updated.assigneeMemberId).toBe(memberB)
      expect(updated.assignee).toBe('乙')
      // 该任务的 grants 只剩新成员（agent 成员范围内）
      expect(grantMemberIds(store, task.id)).toEqual([memberB])
      // 交接记录一条
      expect(handoffCount(store, task.id)).toBe(1)
      // 审计 actor 为 manager
      const audit = auditsOf(store, projectId, 'manager.task_reassigned')
      expect(audit).toHaveLength(1)
      expect(audit[0]!.actor).toBe('manager')
      expect(JSON.parse(audit[0]!.metadataJson ?? '{}')).toMatchObject({
        fromMemberId: memberA,
        toMemberId: memberB,
        statusAtRegistration: 'todo'
      })
      // 停止函数未被调用：没有运行记录、data.stop 为 no_active_run
      expect(store.listAgentRuns(task.id)).toEqual([])
    } finally {
      store.close()
      storeCache.delete('store')
    }
  })

  it('C2 进行中任务（真实执行器 + 假驱动）：登记先于停止，最终运行 cancelled、任务 todo、归属新成员、旧回合 cancelled、交接一条', async () => {
    const fx = setupRunningFixture({ prompt: hangingPrompt() })
    try {
      const { store, service, projectId, task, memberA, memberB, guardrails, dir, drivers } = fx
      // 旧成员的未结束回合
      const oldTurn = createMemberWorkTurn(store, {
        projectId,
        memberId: memberA,
        managerActionId: 'act-c2-original-assign',
        kind: 'task',
        taskId: task.id,
        title: task.title,
        instructionText: '旧回合的专属指令标记 ORIGINAL-TURN-INSTRUCTION'
      })

      const pending = runTaskExecutor({
        store,
        guardrails,
        dataDir: dir,
        taskId: task.id,
        agentSessions: service
      })
      await waitFor(() => drivers.length === 1 && drivers[0].promptCalls.length === 1)
      const runId = runningRunId(store, task.id)

      // 用替身截停：stopRun 被调用的瞬间读库里的归属
      let assigneeAtStop: string | null | undefined
      let stopRunCalls = 0
      const spySessions = new Proxy(service, {
        get(target, prop, receiver) {
          if (prop === 'stopRun') {
            return async (...args: unknown[]) => {
              stopRunCalls += 1
              assigneeAtStop = store.getTask(task.id)?.assigneeMemberId ?? null
              return (target.stopRun as (...inner: unknown[]) => unknown)(...args)
            }
          }
          return Reflect.get(target, prop, receiver)
        }
      }) as NativeAgentSessionPort

      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({
        store,
        projectId,
        policy,
        memberExecutionPorts: { agentSessions: spySessions, stopTimeoutMs: 8_000 }
      })
      const receipt = await tool.execute(reassignEnvelope(projectId, task.id, memberB, 'act-c2'))

      // 登记先于停止：停止函数被调用的那一刻，归属已经是新成员
      expect(stopRunCalls).toBe(1)
      expect(assigneeAtStop).toBe(memberB)

      const data = receipt.data as { kind?: string; stop?: string; taskStatus?: string }
      expect(receipt.status).toBe('applied')
      expect(data).toMatchObject({ kind: 'task_reassign', stop: 'stopped', taskStatus: 'todo' })

      const settled = await pending
      expect(settled.run.id).toBe(runId)
      expect(settled.run.status).toBe('cancelled')
      expect(settled.task.status).toBe('todo')
      expect(store.getTask(task.id)?.assigneeMemberId).toBe(memberB)
      // 旧回合被收口，resultSummary 说明改派去向
      expect(listOpenMemberWorkTurnsForTask(store, task.id)).toEqual([])
      const turnAfter = store.db
        .prepare('SELECT status, result_summary FROM member_work_turns WHERE id = ?')
        .get(oldTurn.id) as SqlRow
      expect(String(turnAfter.status)).toBe('cancelled')
      expect(String(turnAfter.result_summary)).toContain('成员乙')
      expect(handoffCount(store, task.id)).toBe(1)
      const audit = auditsOf(store, projectId, 'manager.task_reassigned')
      expect(audit).toHaveLength(1)
      expect(JSON.parse(audit[0]!.metadataJson ?? '{}')).toMatchObject({
        fromMemberId: memberA,
        toMemberId: memberB,
        statusAtRegistration: 'running'
      })
    } finally {
      fx.dispose()
    }
  }, 20_000)

  it('C3 接手的是新成员：改派后再派发一次，新运行提示词是新成员身份，不含旧成员身份与旧回合指令', async () => {
    // 第一次 prompt 挂在 abort 上（等待被改派停止）；改派后的新运行按正常交付完成
    let promptCount = 0
    const fx = setupRunningFixture({
      prompt: async ({ options }) => {
        promptCount += 1
        if (promptCount > 1) return { stopReason: 'end_turn', text: NATIVE_DELIVERY }
        return await new Promise<AgentPromptResult>((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(createAbortError('cancelled')), {
            once: true
          })
        })
      }
    })
    try {
      const { store, service, projectId, task, memberA, memberB, guardrails, dir, drivers } = fx
      const memberAName = store.db.prepare('SELECT display_name FROM team_members WHERE id = ?').get(memberA) as
        | { display_name?: string }
        | undefined
      const memberBName = store.db.prepare('SELECT display_name FROM team_members WHERE id = ?').get(memberB) as
        | { display_name?: string }
        | undefined
      createMemberWorkTurn(store, {
        projectId,
        memberId: memberA,
        managerActionId: 'act-c3-original-assign',
        kind: 'task',
        taskId: task.id,
        title: task.title,
        instructionText: '旧回合的专属指令标记 ORIGINAL-TURN-INSTRUCTION-C3'
      })
      const firstPending = runTaskExecutor({
        store,
        guardrails,
        dataDir: dir,
        taskId: task.id,
        agentSessions: service
      })
      await waitFor(() => drivers.length === 1 && drivers[0].promptCalls.length === 1)

      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({
        store,
        projectId,
        policy,
        memberExecutionPorts: { agentSessions: service, stopTimeoutMs: 8_000 }
      })
      const receipt = await tool.execute(reassignEnvelope(projectId, task.id, memberB, 'act-c3'))
      expect(receipt.status).toBe('applied')
      expect((receipt.data as { stop?: string }).stop).toBe('stopped')
      await firstPending

      // 改派后再派发：执行者按 assigneeMemberId 现场解析，新运行的提示词应是新成员
      const second = await runTaskExecutor({
        store,
        guardrails,
        dataDir: dir,
        taskId: task.id,
        agentSessions: service
      })
      expect(second.run.status).toBe('succeeded')
      expect(drivers).toHaveLength(2)
      const newPrompt = drivers[1]!.promptCalls[0]!.text
      expect(newPrompt).toContain(memberBName!.display_name!)
      expect(newPrompt).not.toContain(memberAName!.display_name!)
      // 旧回合没有被拼进新成员的提示词（不收口旧回合的话会带上）
      expect(newPrompt).not.toContain('ORIGINAL-TURN-INSTRUCTION-C3')
    } finally {
      fx.dispose()
    }
  }, 30_000)

  it('C4 停止未确认：applied 带告警，归属已改，任务 needs_you，审计 manager.reassign_stop_unconfirmed 一条', async () => {
    const fx = setupRunningFixture({
      closeSession: async () => ({
        outcome: 'timeout',
        scope: 'session',
        confirmed: false,
        mechanism: 'session_close',
        descendants: 'unknown',
        processExited: false,
        detail: 'session/close timed out waiting for peer'
      }),
      prompt: hangingPrompt()
    })
    try {
      const { store, service, projectId, task, memberA, memberB, guardrails, dir, drivers } = fx
      const pending = runTaskExecutor({ store, guardrails, dataDir: dir, taskId: task.id, agentSessions: service })
      await waitFor(() => drivers.length === 1 && drivers[0].promptCalls.length === 1)

      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({
        store,
        projectId,
        policy,
        memberExecutionPorts: { agentSessions: service, stopTimeoutMs: 100 }
      })
      const receipt = await tool.execute(reassignEnvelope(projectId, task.id, memberB, 'act-c4'))
      expect(receipt.status).toBe('applied')
      expect((receipt.data as { stop?: string; taskStatus?: string }).stop).toBe('unconfirmed')
      expect(receipt.reason).toContain('需要你处理')
      expect(receipt.reason).toContain('对账')
      // 归属已经换了（先登记后停的代价，规格 §5.2）
      expect(store.getTask(task.id)?.assigneeMemberId).toBe(memberB)

      const settled = await pending
      expect(settled.task.status).toBe('needs_you')
      expect(settled.run.status).toBe('failed')
      const blocked = auditsOf(store, projectId, 'manager.reassign_stop_unconfirmed')
      expect(blocked).toHaveLength(1)
      expect(blocked[0]!.decision).toBe('blocked')
    } finally {
      fx.dispose()
    }
  }, 20_000)

  it('C5 超时：停止请求发出后任务一直 running 直到超时，stop 为 timeout，归属已改，审计一条', async () => {
    const store = new AdeStore(':memory:')
    storeCache.set('store', store)
    try {
      const projectId = store.createProject({ name: '改派超时项目', category: 'SaaS' }).id
      const memberA = addAgentMember(store, projectId, '甲')
      const memberB = addAgentMember(store, projectId, '乙')
      const task = store.createTask({
        projectId,
        taskType: 'general',
        title: '停不下来的任务',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: memberA, actor: 'user' })
      store.db.prepare(`UPDATE tasks SET status = 'running' WHERE id = ?`).run(task.id)
      // 替身：一次 running 的运行记录，收尾永远不会发生（没有真实执行器在等它）
      store.db
        .prepare(
          `INSERT INTO agent_runs (id, task_id, project_id, agent_role, runtime_id, status, started_at)
           VALUES ('run-c5', ?, ?, 'research', 'cli_codex', 'running', ?)`
        )
        .run(task.id, projectId, new Date().toISOString())

      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({
        store,
        projectId,
        policy,
        memberExecutionPorts: { stopTimeoutMs: 120 }
      })
      const receipt = await tool.execute(reassignEnvelope(projectId, task.id, memberB, 'act-c5'))
      expect(receipt.status).toBe('applied')
      expect((receipt.data as { stop?: string }).stop).toBe('timeout')
      expect(receipt.reason).toContain('尚未确认')
      expect(store.getTask(task.id)?.assigneeMemberId).toBe(memberB)
      // 任务仍在 running：等待窗口内没有任何收尾（收尾只属于执行器）
      expect(store.getTask(task.id)?.status).toBe('running')
      const blocked = auditsOf(store, projectId, 'manager.reassign_stop_unconfirmed')
      expect(blocked).toHaveLength(1)
      expect(blocked[0]!.decision).toBe('blocked')
    } finally {
      store.close()
      storeCache.delete('store')
    }
  })

  it('C6 等待期间世界变了：任务被改成 done，回执按重读的事实，动作本身不再做任何变更', async () => {
    const fx = setupRunningFixture(
      {
        closeSession: async () => {
          // 放慢停止确认：给测试留出在等待窗口内改任务状态的时间
          await new Promise((resolve) => setTimeout(resolve, 400))
          return {
            outcome: 'stopped',
            scope: 'session',
            confirmed: true,
            mechanism: 'local_close',
            descendants: 'not_verified',
            detail: 'closed for test'
          }
        },
        prompt: hangingPrompt()
      },
      { taskType: 'general' }
    )
    try {
      const { store, service, projectId, task, memberB, guardrails, dir, drivers } = fx
      const pending = runTaskExecutor({ store, guardrails, dataDir: dir, taskId: task.id, agentSessions: service })
      await waitFor(() => drivers.length === 1 && drivers[0].promptCalls.length === 1)

      let stopRunCalled = false
      const spySessions = new Proxy(service, {
        get(target, prop, receiver) {
          if (prop === 'stopRun') {
            return async (...args: unknown[]) => {
              stopRunCalled = true
              return (target.stopRun as (...inner: unknown[]) => unknown)(...args)
            }
          }
          return Reflect.get(target, prop, receiver)
        }
      }) as NativeAgentSessionPort
      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({
        store,
        projectId,
        policy,
        memberExecutionPorts: { agentSessions: spySessions, stopTimeoutMs: 8_000 }
      })
      const action = tool.execute(reassignEnvelope(projectId, task.id, memberB, 'act-c6'))
      // 停止请求已发出、收尾未完成时，外部把任务改成 done
      await waitFor(() => stopRunCalled)
      store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'user', reason: '外部直接完成' })

      const receipt = await action
      expect(receipt.status).toBe('applied')
      const data = receipt.data as { stop?: string; taskStatus?: string }
      expect(data.stop).toBe('task_changed')
      expect(data.taskStatus).toBe('done')
      expect(receipt.reason).toContain('done')
      expect(receipt.reason).toContain('未做其它处理')
      // 动作本身没有再改任务状态：此刻仍是外部写入的 done；归属是登记时改的新成员
      expect(store.getTask(task.id)?.status).toBe('done')
      expect(store.getTask(task.id)?.assigneeMemberId).toBe(memberB)
      expect(auditsOf(store, projectId, 'manager.task_cancelled')).toEqual([])
      // 清理：等待期间外部改状态后，执行器自己的收尾可能被停止门禁拦下（既有行为），与本动作无关
      await pending.catch(() => undefined)
    } finally {
      fx.dispose()
    }
  }, 20_000)

  it('C7 拒绝路径各自零变更（成员与状态两类）', async () => {
    const store = new AdeStore(':memory:')
    storeCache.set('store', store)
    try {
      const projectId = store.createProject({ name: '改派拒绝项目', category: 'SaaS' }).id
      const memberA = addAgentMember(store, projectId, '甲')
      const memberB = addAgentMember(store, projectId, '乙')
      const inactive = addAgentMember(store, projectId, '停用成员', { status: 'inactive' })
      // 非 Agent 成员：项目可能已有 kind='user' 的主成员（唯一索引），有就复用
      const existingUser = store.db
        .prepare(`SELECT id FROM team_members WHERE project_id = ? AND kind = 'user' LIMIT 1`)
        .get(projectId) as { id?: string } | undefined
      const human = existingUser?.id ?? addAgentMember(store, projectId, '人类成员', { kind: 'user' })
      const otherProjectId = store.createProject({ name: '另一个项目', category: 'SaaS' }).id
      const foreignMember = addAgentMember(store, otherProjectId, '别组成员')
      const task = store.createTask({
        projectId,
        taskType: 'general',
        title: '状态拒绝母题任务',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: memberA, actor: 'user' })
      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({ store, projectId, policy })

      const memberCases: Array<[string, string, string]> = [
        ['act-c7-inactive', inactive, '停用成员'],
        ['act-c7-human', human, '非 Agent 成员'],
        ['act-c7-same', memberA, '同一成员'],
        ['act-c7-foreign', foreignMember, '别的项目的成员']
      ]
      for (const [actionId, toMemberId, label] of memberCases) {
        const before = taskSnapshot(store, task.id)
        const receipt = await tool.execute(reassignEnvelope(projectId, task.id, toMemberId, actionId))
        expect(receipt.status, label).toBe('rejected')
        expect(taskSnapshot(store, task.id), label).toEqual(before)
      }

      // 状态拒绝：review / done / cancelled / failed / needs_you
      const statusCases: Array<[string, 'review' | 'done' | 'cancelled' | 'failed' | 'needs_you']> = [
        ['act-c7-review', 'review'],
        ['act-c7-done', 'done'],
        ['act-c7-cancelled', 'cancelled'],
        ['act-c7-failed', 'failed'],
        ['act-c7-needs-you', 'needs_you']
      ]
      for (const [actionId, status] of statusCases) {
        const caseTask = store.createTask({
          projectId,
          taskType: 'general',
          title: `状态 ${status} 的任务`,
          description: '',
          agentRole: 'research',
          execution: genericDocumentExecution()
        })
        assignTeamMemberTask(store, { projectId, taskId: caseTask.id, memberId: memberA, actor: 'user' })
        store.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, caseTask.id)
        const version = managerTaskStateVersion(store.getTask(caseTask.id)!)
        const envelope: ManagerActionEnvelope = {
          actionId,
          projectId,
          targetRef: caseTask.id,
          expectedVersion: version,
          reason: '状态不允许时应拒绝',
          action: { kind: 'reassign_task', payload: { taskId: caseTask.id, toMemberId: memberB, reason: 'r' } }
        }
        const receipt = await tool.execute(envelope)
        expect(receipt.status, status).toBe('rejected')
        const after = store.getTask(caseTask.id)!
        expect(after.status).toBe(status)
        expect(after.assigneeMemberId).toBe(memberA)
        expect(handoffCount(store, caseTask.id)).toBe(0)
      }

      // 任务不属于本项目：按目标不存在拒绝
      const foreignTask = store.createTask({
        projectId: otherProjectId,
        taskType: 'general',
        title: '别组任务',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      const foreignReceipt = await tool.execute(
        reassignEnvelope(projectId, foreignTask.id, memberB, 'act-c7-foreign-task')
      )
      expect(foreignReceipt.status).toBe('rejected')

      // 全程没有留下改派痕迹
      expect(auditsOf(store, projectId, 'manager.task_reassigned')).toEqual([])
    } finally {
      store.close()
      storeCache.delete('store')
    }
  })

  it('C8 未核实的停止阻断 → 拒绝（先对账）', async () => {
    const store = new AdeStore(':memory:')
    storeCache.set('store', store)
    try {
      const projectId = store.createProject({ name: '停止阻断项目', category: 'SaaS' }).id
      const memberA = addAgentMember(store, projectId, '甲')
      const memberB = addAgentMember(store, projectId, '乙')
      const task = store.createTask({
        projectId,
        taskType: 'general',
        title: '带停止阻断的待办',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: memberA, actor: 'user' })
      // 夹具直接在运行记录上留一条未核实的停止阻断（门禁读的是持久化事实）
      store.db
        .prepare(
          `INSERT INTO agent_runs (id, task_id, project_id, agent_role, runtime_id, status, stop_blocked_reason, started_at)
           VALUES ('run-blocked', ?, ?, 'research', 'cli_codex', 'failed', '停止未确认（timeout）：保留待核实', ?)`
        )
        .run(task.id, projectId, new Date().toISOString())

      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({ store, projectId, policy })
      const receipt = await tool.execute(reassignEnvelope(projectId, task.id, memberB, 'act-c8'))
      expect(receipt.status).toBe('rejected')
      expect(receipt.reason).toContain('停止')
      expect(receipt.reason).toContain('对账')
      const after = store.getTask(task.id)!
      expect(after.status).toBe('todo')
      expect(after.assigneeMemberId).toBe(memberA)
      expect(handoffCount(store, task.id)).toBe(0)
    } finally {
      store.close()
      storeCache.delete('store')
    }
  })

  it('C9 未结束的 Manager 暂停 → 拒绝', async () => {
    const store = new AdeStore(':memory:')
    storeCache.set('store', store)
    try {
      const projectId = store.createProject({ name: '暂停中项目', category: 'SaaS' }).id
      const memberA = addAgentMember(store, projectId, '甲')
      const memberB = addAgentMember(store, projectId, '乙')
      const task = store.createTask({
        projectId,
        taskType: 'general',
        title: '暂停中的任务',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: memberA, actor: 'user' })
      const now = new Date().toISOString()
      store.db
        .prepare(
          `INSERT INTO member_execution_pauses (
             id, project_id, member_id, target_kind, task_id, turn_id, session_id, run_id,
             action_id, status, stop_confirmed_at, created_at, updated_at
           ) VALUES ('mep-c9', ?, ?, 'task', ?, NULL, NULL, NULL, NULL, 'paused', ?, ?, ?)`
        )
        .run(projectId, memberA, task.id, now, now, now)

      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({ store, projectId, policy })
      const receipt = await tool.execute(reassignEnvelope(projectId, task.id, memberB, 'act-c9'))
      expect(receipt.status).toBe('rejected')
      expect(receipt.reason).toContain('暂停')
      const after = store.getTask(task.id)!
      expect(after.status).toBe('todo')
      expect(after.assigneeMemberId).toBe(memberA)
      expect(handoffCount(store, task.id)).toBe(0)
    } finally {
      store.close()
      storeCache.delete('store')
    }
  })

  it('C10 工作流执行的任务 → 拒绝并引导手动处理', async () => {
    const store = new AdeStore(':memory:')
    storeCache.set('store', store)
    try {
      const projectId = store.createProject({ name: '工作流任务项目', category: 'SaaS' }).id
      const memberA = addAgentMember(store, projectId, '甲')
      const memberB = addAgentMember(store, projectId, '乙')
      const task = store.createTask({
        projectId,
        taskType: 'general',
        title: '工作流任务',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: memberA, actor: 'user' })
      store.db
        .prepare(`UPDATE tasks SET execution_json = ? WHERE id = ?`)
        .run(JSON.stringify({ executorId: 'workflow_kit' }), task.id)

      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({ store, projectId, policy })
      const receipt = await tool.execute(reassignEnvelope(projectId, task.id, memberB, 'act-c10'))
      expect(receipt.status).toBe('rejected')
      expect(receipt.reason).toContain('工作流')
      expect(receipt.reason).toContain('任务卡')
      const after = store.getTask(task.id)!
      expect(after.status).toBe('todo')
      expect(after.assigneeMemberId).toBe(memberA)
    } finally {
      store.close()
      storeCache.delete('store')
    }
  })

  it('C11 开关关着 → approval_required，零变更', async () => {
    const store = new AdeStore(':memory:')
    storeCache.set('store', store)
    try {
      const projectId = store.createProject({ name: '改派开关关闭项目', category: 'SaaS' }).id
      const memberA = addAgentMember(store, projectId, '甲')
      const memberB = addAgentMember(store, projectId, '乙')
      const task = store.createTask({
        projectId,
        taskType: 'general',
        title: '不许改派的任务',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: memberA, actor: 'user' })
      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({
        store,
        projectId,
        policy: { ...policy, autoReassignTasks: false }
      })
      const before = taskSnapshot(store, task.id)
      const receipt = await tool.execute(reassignEnvelope(projectId, task.id, memberB, 'act-c11'))
      expect(receipt.status).toBe('approval_required')
      expect(receipt.reason).toContain('autoReassignTasks 关闭')
      expect(taskSnapshot(store, task.id)).toEqual(before)
      expect(auditsOf(store, projectId, 'manager.task_reassigned')).toEqual([])
    } finally {
      store.close()
      storeCache.delete('store')
    }
  })

  it('C12 版本冲突 → conflict', async () => {
    const store = new AdeStore(':memory:')
    storeCache.set('store', store)
    try {
      const projectId = store.createProject({ name: '改派版本冲突项目', category: 'SaaS' }).id
      const memberA = addAgentMember(store, projectId, '甲')
      const memberB = addAgentMember(store, projectId, '乙')
      const task = store.createTask({
        projectId,
        taskType: 'general',
        title: '版本过期的任务',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: memberA, actor: 'user' })
      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({ store, projectId, policy })
      const receipt = await tool.execute({
        ...reassignEnvelope(projectId, task.id, memberB, 'act-c12'),
        expectedVersion: managerTaskStateVersion(store.getTask(task.id)!) + 1
      })
      expect(receipt.status).toBe('conflict')
      expect(receipt.reason).toContain('版本冲突')
      expect(store.getTask(task.id)?.assigneeMemberId).toBe(memberA)
    } finally {
      store.close()
      storeCache.delete('store')
    }
  })

  it('C13 幂等：同一 actionId 重放返回同一回执，停止函数只被调用一次', async () => {
    const fx = setupRunningFixture({ prompt: hangingPrompt() })
    try {
      const { store, service, projectId, task, memberB, guardrails, dir, drivers } = fx
      const pending = runTaskExecutor({ store, guardrails, dataDir: dir, taskId: task.id, agentSessions: service })
      await waitFor(() => drivers.length === 1 && drivers[0].promptCalls.length === 1)

      let stopRunCalls = 0
      const spySessions = new Proxy(service, {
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
      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({
        store,
        projectId,
        policy,
        memberExecutionPorts: { agentSessions: spySessions, stopTimeoutMs: 8_000 }
      })
      const envelope = reassignEnvelope(projectId, task.id, memberB, 'act-c13')
      const first: ManagerActionReceipt = await tool.execute(envelope)
      expect(first.status).toBe('applied')
      const second = await tool.execute(envelope)
      expect(second).toEqual(first)
      expect(stopRunCalls).toBe(1)
      expect(handoffCount(store, task.id)).toBe(1)
      await pending
    } finally {
      fx.dispose()
    }
  }, 20_000)
})

/** prompt 挂起在 abort 信号上：abort 即拒绝，模拟可被停止的真实 CLI 回合 */
function hangingPrompt(): NonNullable<FakeBehavior['prompt']> {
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
