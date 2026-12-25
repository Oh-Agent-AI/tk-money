/**
 * TK-Money Hardcode R2 · HC-09 / HC-11 / HC-12 / HC-15 的确定性验证证据。
 *
 * 这里只使用内存数据库、注入的模型桩与宿主真实代码路径，不调用真实模型、
 * 不启动真实 CLI、不访问网络。验证结论与未完成的真实实验见
 * docs/TK_MONEY_HC_R2_VALIDATION_NOTES.md。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { OutputSpec, RuntimeBinding } from '../../shared/contracts'
import {
  DEFAULT_MAX_ACTIONS_PER_TURN,
  DEFAULT_MAX_TOOL_ACTIONS,
  DEFAULT_MAX_TOOL_TURNS,
  MAX_ACTIONS_PER_TURN,
  MAX_MAX_TOOL_TURNS,
  MAX_TOOL_ACTIONS,
  MIN_MAX_TOOL_TURNS,
  OUTPUT_FORMATS
} from '../../shared/execution-contract'
import {
  classifyExecution,
  executionLimitContractError,
  executionRuntimeGapReason,
  genericDocumentExecution,
  parseProposedExecution,
  parseTaskExecution,
  readExecutionLimits,
  workspaceRuntimeCapability,
  workspaceRuntimeGapReason,
  type ExecutionWithWorkspaceLimits,
  type WorkspaceExecutionLimits
} from '../../shared/execution'
import {
  DEFAULT_MANAGER_TURN_BUDGET,
  type ManagerTurnBudget
} from '../../shared/manager-contracts'
import { runManagerTurn, type ManagerCallModel } from '../bot/manager-turn'
import { createManagerTurnRunner } from '../bot/manager-runtime'
import { createManagerEventDispatcher, managerTurnOutcome } from '../bot/manager-events'
import { listActualCosts } from '../db/actual-costs'
import {
  DEFAULT_MANAGER_EVENT_MAX_ATTEMPTS,
  enqueueManagerEvent,
  getManagerEvent
} from '../db/manager-events'
import { updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import { runTaskExecutor } from '../executor/task-executor'
import { resolveWorkspaceTools } from '../executor/workspace-tools'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import {
  runStructuredCli as runRealStructuredCli,
  type StructuredCliRequest,
  type StructuredCliResult
} from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'

let tempDir = ''

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = ''
})

const BINDING: RuntimeBinding = {
  agentRole: 'coordinator',
  runtimeId: 'cli_codex',
  modelOverride: null,
  mediaRuntimeId: null,
  enableAiMediaGen: false,
  scope: 'project',
  updatedAt: new Date().toISOString()
}

function setup() {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-hc-r2-longrun-'))
  const store = new AdeStore(':memory:')
  const guardrails = new GuardrailEngine(store, getToolSpec)
  const project = store.createProject({ name: 'HC-R2 长任务验证', category: '软件' })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
  seedVerifiedCodexObservation(store)
  return { store, guardrails, project, dataDir: tempDir }
}

function output(key = 'delivery', required = true, kind: OutputSpec['kind'] = 'document'): OutputSpec {
  return { key, kind, required, acceptanceCriteria: [] }
}

function respond<T>(req: StructuredCliRequest<T>, data: unknown): StructuredCliResult<T> {
  return {
    data: req.zodSchema.parse(data),
    rawOutput: '',
    modelUsed: 'fake-hc-r2-model',
    durationMs: 1
  }
}

function writeDelivery(body: string, key = 'delivery') {
  return { action: 'tool', toolId: 'agent_write_delivery', input: { key, body } }
}

describe('HC-09 DSH 工作区隔离门槛', () => {
  it('cli_dsh 声明为 unverified 并 fail-closed，不提供工作区工具', () => {
    expect(workspaceRuntimeCapability('cli_dsh')).toMatchObject({
      supportsWorkspace: false,
      nativeToolIsolation: 'unverified'
    })
    expect(workspaceRuntimeGapReason('cli_dsh')).toContain('没有接入受控工作区模式')

    // 只有 cli_codex 当前声明 allowlist；其他未验证适配器不能被当成已隔离。
    expect(workspaceRuntimeCapability('cli_codex')).toMatchObject({
      supportsWorkspace: true,
      nativeToolIsolation: 'allowlist'
    })
    expect(workspaceRuntimeGapReason('cli_codex')).toBeNull()
    for (const runtimeId of ['cli_agy', 'cli_claude', 'cli_gemini', 'cli_mcode', 'cli_zcode', 'cli_kimi', 'unknown_runtime']) {
      expect(workspaceRuntimeCapability(runtimeId)).toMatchObject({
        supportsWorkspace: false,
        nativeToolIsolation: 'unverified'
      })
      expect(workspaceRuntimeGapReason(runtimeId)).not.toBeNull()
    }
    for (const runtimeId of ['local_builtin', 'cli_mmx']) {
      expect(workspaceRuntimeCapability(runtimeId)).toMatchObject({
        supportsWorkspace: false,
        nativeToolIsolation: 'none'
      })
      expect(workspaceRuntimeGapReason(runtimeId)).not.toBeNull()
    }

    const roleInput = {
      agentRole: 'coordinator' as const,
      outputs: [output()],
      inputs: []
    }
    expect(resolveWorkspaceTools({ ...roleInput, runtimeId: 'cli_dsh' })).toEqual([])
    expect(resolveWorkspaceTools({ ...roleInput, runtimeId: 'cli_codex' }).map(({ id }) => id))
      .toEqual(['agent_read_input', 'agent_write_delivery', 'agent_read_delivery'])
  })

  it('已绑定 cli_dsh 的受控工作区任务在执行前被拒，模型不会被调用', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_dsh' })
      const task = store.createTask({
        projectId: project.id,
        title: 'DSH 工作区门槛',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: { ...genericDocumentExecution([]), runtimeMode: 'workspace' }
      })
      // 契约分类本身只检查执行契约；运行资格由 executionRuntimeGapReason 单独拒绝。
      expect(classifyExecution(task).kind).toBe('run')
      expect(executionRuntimeGapReason(task, 'cli_dsh')).toContain('没有接入受控工作区模式')
      expect(executionRuntimeGapReason(task, 'cli_codex')).toBeNull()

      let calls = 0
      await expect(runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: task.id,
        cliRunnerOverride: async () => {
          calls += 1
          throw new Error('cli_dsh 工作区任务不应到达模型调用')
        }
      })).rejects.toThrow(/没有接入受控工作区模式/)
      expect(calls).toBe(0)
      expect(store.getTask(task.id)?.status).toBe('needs_you')
    } finally {
      store.close()
    }
  })

  it('cli-runner 的 hostToolsOnly 入口只接受 cli_codex，cli_dsh 在启动进程前被拒', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-hc-r2-dsh-gate-'))
    await expect(runRealStructuredCli({
      runtimeId: 'cli_dsh',
      prompt: '不应到达模型',
      jsonSchema: { type: 'object' },
      zodSchema: z.object({}),
      workDir: tempDir,
      logPath: join(tempDir, 'run.log'),
      hostToolsOnly: true
    })).rejects.toThrow('不支持宿主工具专用模式')
  })
})

describe('HC-11 受控工作区没有原生脚本/工作簿出口', () => {
  it('仅暴露宿主读写工具，脚本或 shell 工具调用被拒且模型请求标记 hostToolsOnly', async () => {
    expect(OUTPUT_FORMATS).toEqual(['csv'])

    const before = setup()
    try {
      expect(resolveWorkspaceTools({
        runtimeId: 'cli_codex',
        agentRole: 'coordinator',
        outputs: [output()],
        inputs: []
      }).map(({ id }) => id)).toEqual(['agent_read_input', 'agent_write_delivery', 'agent_read_delivery'])
      const researchBrowser = resolveWorkspaceTools({
        runtimeId: 'cli_codex',
        agentRole: 'research',
        outputs: [output('report')],
        inputs: [],
        browserAvailable: true
      }).map(({ id }) => id)
      expect(researchBrowser).toEqual([
        'agent_read_input', 'agent_write_delivery', 'agent_read_delivery',
        'browser_open', 'browser_navigate', 'browser_snapshot', 'browser_screenshot', 'browser_close',
        'browser_list_tabs', 'browser_attach', 'browser_release'
      ])
      for (const id of researchBrowser) {
        expect(id, id).not.toMatch(/shell|script|exec|python|node|xlsx|excel|workbook/i)
      }

      const task = before.store.createTask({
        projectId: before.project.id,
        title: '脚本出口能力核验',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: { ...genericDocumentExecution([]), runtimeMode: 'workspace' }
      })
      let hostToolsOnly = false
      let prompt = ''
      const result = await runTaskExecutor({
        store: before.store,
        guardrails: before.guardrails,
        dataDir: before.dataDir,
        taskId: task.id,
        cliRunnerOverride: async (req) => {
          hostToolsOnly = req.hostToolsOnly === true
          prompt = req.prompt
          return respond(req, {
            actions: [{ action: 'tool', toolId: 'run_shell', input: { command: 'whoami' } }]
          })
        }
      })
      expect(hostToolsOnly).toBe(true)
      expect(prompt).toContain('任何原生 CLI 工具都未授权')
      expect(prompt).not.toContain('run_shell')
      expect(result.run.status).toBe('failed')
      expect(result.run.errorMessage).toContain('WORKSPACE_TOOL_NOT_REGISTERED')
      expect(result.run.artifactIds).toEqual([])
      expect(before.store.listTaskArtifacts(task.id)).toEqual([])
    } finally {
      before.store.close()
    }
  })
})

describe('HC-12 Manager 默认回合额度与续跑边界', () => {
  function setupManager() {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-hc-r2-manager-'))
    const store = new AdeStore(':memory:')
    const project = store.createProject({
      name: 'HC-R2 Manager 回合额度',
      category: 'SaaS',
      businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
    })
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: project.id })
    updateManagerSettings(store, project.id, { enabled: true })
    allowFreeManagerRuntime(store, project.id, 'cli_codex')
    return { store, projectId: project.id }
  }

  it('默认额度为 8 次模型调用 / 12 个工具动作（V1.5 宿主策略默认解锁）；模型额度耗尽时保留已得结论与只读回执', async () => {
    expect(DEFAULT_MANAGER_TURN_BUDGET).toEqual<ManagerTurnBudget>({
      maxModelCalls: 8,
      maxToolActions: 12,
      maxWallClockMs: 240_000,
      maxCostUsd: 0
    })

    const { store, projectId } = setupManager()
    try {
      let modelCalls = 0
      const callModel: ManagerCallModel = (input) => {
        modelCalls += 1
        return {
          output: {
            reply: `第 ${input.iteration} 次读取后仍缺最后一项`,
            questions: ['交付数据是否齐全？'],
            reads: [{
              callId: `q-${input.iteration}`,
              tool: 'query_metrics',
              input: { granularity: 'all' }
            }]
          },
          costUsd: 0
        }
      }
      const result = await runManagerTurn({
        store,
        projectId,
        text: '读取目标、交付、费用和指标',
        callModel,
        tools: [],
        executeRead: (call) => ({
          callId: call.callId,
          tool: call.tool,
          status: 'ok',
          result: { observed: call.callId }
        })
      })
      expect(modelCalls).toBe(8)
      expect(result.complete).toBe(false)
      expect(result.stopReason).toBe('model_calls')
      expect(result.stopDetail).toContain('模型调用次数达到上限')
      expect(result.budgetState).toMatchObject({ modelCalls: 8, toolActions: 8 })
      expect(result.reply).toBe('第 8 次读取后仍缺最后一项')
      expect(result.readReceipts).toHaveLength(8)
      expect(result.readReceipts.every((receipt) => receipt.status === 'ok')).toBe(true)
      expect(result.continuation).not.toBeNull()
      expect(result.continuation?.reason).toBe('model_calls')
      expect(result.continuation?.conclusions.join('\n')).toContain('第 8 次读取后仍缺最后一项')
      expect(result.continuation?.conclusions.join('\n')).toContain('已完成 8 次只读查询')
      expect(result.continuation?.openQuestions).toContain('交付数据是否齐全？')
      expect(result.continuation?.nextSteps.join('\n')).toContain('maxModelCalls')
      expect(managerTurnOutcome(result).kind).toBe('retryable')
    } finally {
      store.close()
    }
  })

  it('默认 12 个工具动作额度耗尽时停止原因归为 tool_actions，不混淆为模型调用耗尽', async () => {
    const { store, projectId } = setupManager()
    try {
      let modelCalls = 0
      const callModel: ManagerCallModel = (input) => {
        modelCalls += 1
        return {
          output: {
            reply: `第 ${input.iteration} 次批量读取`,
            questions: ['还缺哪些指标？'],
            reads: [1, 2].map((offset) => ({
              callId: `q-${input.iteration}-${offset}`,
              tool: 'query_metrics' as const,
              input: { granularity: 'all' as const }
            }))
          },
          costUsd: 0
        }
      }
      const result = await runManagerTurn({
        store,
        projectId,
        text: '读取目标、交付、费用和指标',
        callModel,
        tools: [],
        executeRead: (call) => ({
          callId: call.callId,
          tool: call.tool,
          status: 'ok',
          result: { observed: call.callId }
        })
      })
      expect(modelCalls).toBe(6)
      expect(result.complete).toBe(false)
      expect(result.stopReason).toBe('tool_actions')
      expect(result.stopDetail).toContain('工具动作次数达到上限')
      expect(result.budgetState).toMatchObject({ modelCalls: 6, toolActions: 12 })
      expect(result.readReceipts).toHaveLength(12)
      expect(result.continuation?.reason).toBe('tool_actions')
      expect(result.continuation?.conclusions.join('\n')).toContain('已完成 12 次只读查询')
      expect(result.continuation?.nextSteps.join('\n')).toContain('maxToolActions')
      expect(managerTurnOutcome(result).kind).toBe('retryable')
    } finally {
      store.close()
    }
  })

  it('事件自动重试是新回合预算但模型调用凭证持续累计，自动尝试次数仍受上限约束', async () => {
    const T0 = Date.parse('2026-12-15T10:00:00.000Z')
    let clock = T0
    const { store, projectId } = setupManager()
    try {
      let modelCalls = 0
      const cliRunner = (async (request: { prompt: string }) => {
        modelCalls += 1
        return {
          data: {
            reply: `第 ${modelCalls} 次模型调用`,
            reads: [{
              callId: `read-${modelCalls}`,
              tool: 'query_metrics',
              input: { granularity: 'all' }
            }]
          },
          rawOutput: '',
          modelUsed: 'stub'
        }
      }) as unknown as typeof runRealStructuredCli
      const runner = createManagerTurnRunner({ store, dataDir: tempDir, cliRunnerOverride: cliRunner, now: () => clock })
      const dispatcher = createManagerEventDispatcher({
        store,
        windowMs: 0,
        now: () => clock,
        maxAttempts: DEFAULT_MANAGER_EVENT_MAX_ATTEMPTS,
        runTurn: (input) => runner.run({
          projectId: input.projectId,
          text: input.text,
          binding: BINDING,
          trigger: 'event',
          turnId: input.turnId
        })
      })
      enqueueManagerEvent(store, projectId, {
        eventId: 'budget-retry',
        type: 'ceo_request',
        ref: 'msg-1',
        occurredAt: new Date(T0).toISOString(),
        stateVersion: 1
      })
      const modelCostRefs = (): string[] => listActualCosts(store, projectId)
        .map((entry) => entry.evidenceRef)
        .filter((ref): ref is string => typeof ref === 'string' && ref.startsWith('manager_model_call:'))

      const first = await dispatcher.drain(projectId, { nowMs: clock })
      expect(first.status).toBe('failed')
      expect(first.failureKind).toBe('retryable')
      expect(first.result?.stopReason).toBe('model_calls')
      expect(first.result?.budgetState).toMatchObject({ modelCalls: 8, toolActions: 8 })
      expect(first.result?.readReceipts).toHaveLength(8)
      expect(modelCalls).toBe(8)
      expect(getManagerEvent(store, 'budget-retry')).toMatchObject({ status: 'pending', attemptCount: 1 })
      expect(modelCostRefs()).toHaveLength(8)

      clock += 60_000
      const second = await dispatcher.drain(projectId, { nowMs: clock })
      expect(second.status).toBe('failed')
      expect(second.result?.stopReason).toBe('model_calls')
      // 每个新回合的 budgetState 从零开始，因此再次最多调用 8 次；费用凭证不清零。
      expect(second.result?.budgetState).toMatchObject({ modelCalls: 8, toolActions: 8 })
      expect(modelCalls).toBe(16)
      expect(getManagerEvent(store, 'budget-retry')).toMatchObject({ status: 'pending', attemptCount: 2 })
      const refsAfterSecond = modelCostRefs()
      expect(refsAfterSecond).toHaveLength(16)
      expect(new Set(refsAfterSecond).size).toBe(16)

      clock += 5 * 60_000
      const third = await dispatcher.drain(projectId, { nowMs: clock })
      expect(third.status).toBe('failed')
      expect(third.needsManualEventIds).toEqual(['budget-retry'])
      expect(getManagerEvent(store, 'budget-retry')).toMatchObject({ status: 'needs_manual', attemptCount: 3 })
      expect(modelCalls).toBe(24)
      expect(modelCostRefs()).toHaveLength(24)
    } finally {
      store.close()
    }
  })
})

describe('HC-15 Worker 执行额度：契约、默认值与三类停因', () => {
  function limits(overrides: Partial<WorkspaceExecutionLimits> = {}): ExecutionWithWorkspaceLimits {
    return { ...genericDocumentExecution([]), ...overrides }
  }

  it('默认 8 轮 / 每轮 8 动作 / 每运行 64 动作，显式调整与上限可核对', () => {
    expect(DEFAULT_MAX_TOOL_TURNS).toBe(8)
    expect(DEFAULT_MAX_ACTIONS_PER_TURN).toBe(8)
    expect(DEFAULT_MAX_TOOL_ACTIONS).toBe(64)
    expect(MIN_MAX_TOOL_TURNS).toBe(1)
    expect(MAX_MAX_TOOL_TURNS).toBe(32)
    expect(MAX_ACTIONS_PER_TURN).toBe(32)
    expect(MAX_TOOL_ACTIONS).toBe(1024)

    expect(readExecutionLimits(genericDocumentExecution([]))).toEqual({
      maxToolTurns: 8,
      maxActionsPerTurn: 8,
      maxActionsPerRun: 64
    })
    // 只调轮数时 per-run 默认跟随 turns × per-turn 计算，而不是固定 64。
    expect(readExecutionLimits(limits({ maxToolTurns: 32 }))).toEqual({
      maxToolTurns: 32,
      maxActionsPerTurn: 8,
      maxActionsPerRun: 256
    })
    expect(readExecutionLimits(limits({
      maxToolTurns: 32,
      maxActionsPerTurn: 32
    }))).toEqual({ maxToolTurns: 32, maxActionsPerTurn: 32, maxActionsPerRun: 1024 })
    expect(readExecutionLimits(limits({
      maxToolTurns: 3,
      maxActionsPerTurn: 2,
      maxActionsPerRun: 5
    }))).toEqual({ maxToolTurns: 3, maxActionsPerTurn: 2, maxActionsPerRun: 5 })

    expect(executionLimitContractError({})).toBeNull()
    expect(executionLimitContractError({ maxToolTurns: 32, maxActionsPerTurn: 32, maxActionsPerRun: 1024 })).toBeNull()
    expect(executionLimitContractError({ maxToolTurns: 3, maxActionsPerTurn: 2, maxActionsPerRun: 6 })).toBeNull()

    const invalid: Array<{ limits: WorkspaceExecutionLimits; field: string }> = [
      { limits: { maxToolTurns: 0 }, field: 'maxToolTurns' },
      { limits: { maxToolTurns: 33 }, field: 'maxToolTurns' },
      { limits: { maxToolTurns: 2.5 }, field: 'maxToolTurns' },
      { limits: { maxToolTurns: 1, maxActionsPerTurn: 0 }, field: 'maxActionsPerTurn' },
      { limits: { maxToolTurns: 1, maxActionsPerTurn: 33 }, field: 'maxActionsPerTurn' },
      { limits: { maxToolTurns: 1, maxActionsPerTurn: 1.5 }, field: 'maxActionsPerTurn' },
      { limits: { maxActionsPerRun: 0 }, field: 'maxActionsPerRun' },
      { limits: { maxActionsPerRun: 1025 }, field: 'maxActionsPerRun' },
      { limits: { maxToolTurns: 1, maxActionsPerTurn: 1, maxActionsPerRun: 2 }, field: 'maxActionsPerRun' },
      { limits: { maxToolTurns: 4, maxActionsPerTurn: 2, maxActionsPerRun: 9 }, field: 'maxActionsPerRun' }
    ]
    for (const entry of invalid) {
      const error = executionLimitContractError(entry.limits)
      expect(error, JSON.stringify(entry.limits)).not.toBeNull()
      expect(error).toContain(entry.field)
      const legacy = parseTaskExecution({ ...genericDocumentExecution([]), ...entry.limits })
      expect('error' in legacy, JSON.stringify(entry.limits)).toBe(true)
    }
  })

  it('提案入口对非法/超上限额度给出字段级拒绝，合法的调额通过', () => {
    const base = {
      mode: 'agent',
      executorId: 'generic_agent',
      inputArtifactIds: [],
      expectedOutputs: [{ key: 'delivery', kind: 'document', required: true, acceptanceCriteria: [] }]
    }
    for (const [field, value] of [
      ['maxToolTurns', 0],
      ['maxToolTurns', 33],
      ['maxToolTurns', 2.5],
      ['maxActionsPerTurn', 0],
      ['maxActionsPerTurn', 33],
      ['maxActionsPerRun', 1025]
    ] as const) {
      const parsed = parseProposedExecution({ ...base, [field]: value }, { skillIds: [] })
      expect('error' in parsed, `${field}=${value}`).toBe(true)
      if ('error' in parsed) {
        expect(parsed.error).toContain(field)
        expect(parsed.issues.map(({ path }) => path)).toContain(field)
      }
    }
    const crossField = parseProposedExecution({
      ...base,
      maxToolTurns: 4,
      maxActionsPerTurn: 2,
      maxActionsPerRun: 9
    }, { skillIds: [] })
    expect('error' in crossField).toBe(true)
    if ('error' in crossField) expect(crossField.error).toContain('不能超过')

    const adjusted = parseProposedExecution({
      ...base,
      maxToolTurns: 4,
      maxActionsPerTurn: 3,
      maxActionsPerRun: 9
    }, { skillIds: [] })
    expect(adjusted).toMatchObject({
      execution: { maxToolTurns: 4, maxActionsPerTurn: 3, maxActionsPerRun: 9 },
      issues: []
    })
  })

  it('默认 8/8/64 真实进入运行时提示与逐轮协议 Schema；finish 不占工具动作', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const task = store.createTask({
        projectId: project.id,
        title: '默认执行额度',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: { ...genericDocumentExecution([]), runtimeMode: 'workspace' }
      })
      const prompts: string[] = []
      const result = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: task.id,
        cliRunnerOverride: async (req) => {
          prompts.push(req.prompt)
          expect(req.zodSchema.safeParse({
            actions: Array.from({ length: 9 }, (_, index) => writeDelivery(`over-${index}`))
          }).success).toBe(false)
          expect(req.zodSchema.safeParse({
            actions: Array.from({ length: 8 }, (_, index) => writeDelivery(`ok-${index}`))
          }).success).toBe(true)
          return respond(req, {
            actions: [writeDelivery('最终正文'), { action: 'finish', summary: '已完成' }]
          })
        }
      })
      expect(prompts).toHaveLength(1)
      expect(prompts[0]).toContain('当前轮次：1/8')
      expect(prompts[0]).toContain('剩余工具动作预算：64/64')
      expect(prompts[0]).toContain('本轮 1..8 个动作')
      expect(result.run.status).toBe('succeeded')
      expect(result.run.artifactIds).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('显式 maxToolTurns / maxActionsPerTurn / maxActionsPerRun 同时生效', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const task = store.createTask({
        projectId: project.id,
        title: '显式调额',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: {
          ...genericDocumentExecution([]),
          runtimeMode: 'workspace',
          maxToolTurns: 3,
          maxActionsPerTurn: 1,
          maxActionsPerRun: 2
        }
      })
      const prompts: string[] = []
      let calls = 0
      const result = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: task.id,
        cliRunnerOverride: async (req) => {
          calls += 1
          prompts.push(req.prompt)
          expect(req.prompt).toContain('本轮 1..1 个动作')
          expect(req.zodSchema.safeParse({
            actions: [writeDelivery('a'), writeDelivery('b')]
          }).success).toBe(false)
          if (calls <= 2) return respond(req, { actions: [writeDelivery(`版本 ${calls}`)] })
          return respond(req, { actions: [{ action: 'finish', summary: '三轮内完成' }] })
        }
      })
      expect(calls).toBe(3)
      expect(prompts[0]).toContain('当前轮次：1/3；剩余工具动作预算：2/2')
      expect(prompts[1]).toContain('当前轮次：2/3；剩余工具动作预算：1/2')
      expect(prompts[2]).toContain('当前轮次：3/3；剩余工具动作预算：0/2')
      expect(result.run.status).toBe('succeeded')
      expect(result.run.artifactIds).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('工具动作预算耗尽与轮数上限、请求超时分别归因', async () => {
    const actionsCase = setup()
    try {
      const task = actionsCase.store.createTask({
        projectId: actionsCase.project.id,
        title: '动作预算耗尽',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: {
          ...genericDocumentExecution([]),
          runtimeMode: 'workspace',
          maxToolTurns: 8,
          maxActionsPerTurn: 2,
          maxActionsPerRun: 2
        }
      })
      let calls = 0
      const result = await runTaskExecutor({
        store: actionsCase.store,
        guardrails: actionsCase.guardrails,
        dataDir: actionsCase.dataDir,
        taskId: task.id,
        cliRunnerOverride: async (req) => {
          calls += 1
          if (calls === 1) return respond(req, { actions: [writeDelivery('一'), writeDelivery('二')] })
          return respond(req, { actions: [writeDelivery('三')] })
        }
      })
      expect(calls).toBe(2)
      expect(result.run.status).toBe('failed')
      expect(result.run.errorMessage).toContain('达到 2 个工具动作预算')
      expect(result.run.errorMessage).not.toContain('轮上限')
    } finally {
      actionsCase.store.close()
    }

    const turnsCase = setup()
    try {
      const task = turnsCase.store.createTask({
        projectId: turnsCase.project.id,
        title: '轮数上限',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: {
          ...genericDocumentExecution([]),
          runtimeMode: 'workspace',
          maxToolTurns: 2,
          maxActionsPerTurn: 1,
          maxActionsPerRun: 2
        }
      })
      let calls = 0
      const result = await runTaskExecutor({
        store: turnsCase.store,
        guardrails: turnsCase.guardrails,
        dataDir: turnsCase.dataDir,
        taskId: task.id,
        cliRunnerOverride: async (req) => {
          calls += 1
          return respond(req, { actions: [writeDelivery(`第 ${calls} 轮`)] })
        }
      })
      expect(calls).toBe(2)
      expect(result.run.status).toBe('failed')
      expect(result.run.errorMessage).toContain('受控工作区达到 2 轮上限')
      expect(result.run.errorMessage).not.toContain('个工具动作预算')
    } finally {
      turnsCase.store.close()
    }

    const timeoutCase = setup()
    try {
      const task = timeoutCase.store.createTask({
        projectId: timeoutCase.project.id,
        title: '请求超时',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: { ...genericDocumentExecution([]), runtimeMode: 'workspace' }
      })
      let calls = 0
      const result = await runTaskExecutor({
        store: timeoutCase.store,
        guardrails: timeoutCase.guardrails,
        dataDir: timeoutCase.dataDir,
        taskId: task.id,
        cliRunnerOverride: async () => {
          calls += 1
          throw new Error('CLI runtime "cli_codex" timed out after 5ms')
        }
      })
      expect(calls).toBe(1)
      expect(result.run.status).toBe('failed')
      expect(result.run.errorMessage).toContain('timed out after 5ms')
      expect(result.run.errorMessage).not.toContain('WORKSPACE_BUDGET_EXHAUSTED')
      expect(result.run.errorMessage).not.toContain('轮上限')
      expect(result.run.errorMessage).not.toContain('个工具动作预算')
    } finally {
      timeoutCase.store.close()
    }
  })
})
