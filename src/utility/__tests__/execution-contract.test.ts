/**
 * INT-12 执行契约一致性（TK-Money V1.3 §04）。
 *
 * 执行契约只在 shared/execution-contract.ts 声明一次。这里验证四件事：
 * 1. 模型输出 Schema、Zod、宿主严格解析、提示词说明确实由同一份定义生成；
 * 2. 每个已登记执行器都能原样穿过 Manager 与 Coordinator 的真实解析入口；
 * 3. 未知字段、未知执行器、越界预算按字段路径报错，三个入口错误码一致；
 * 4. V1.3 的四组契约样例从 Manager 的模型输出解析入口进入预览、确认与执行或人工待办。
 * 新增能力时如果只改了一处，这里的断言会失败。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ExecutorId, PlanPreviewItem, RuntimeBinding } from '../../shared/contracts'
import {
  EXECUTION_MODES,
  EXECUTOR_IDS,
  OUTPUT_FORMATS,
  OUTPUT_KINDS,
  PROPOSED_EXECUTION_SHAPE,
  RUNTIME_MODES,
  RUNTIME_PROVIDER_IDS,
  contractJsonSchema,
  contractRequiredFields,
  contractShapeTypeText
} from '../../shared/execution-contract'
import {
  canAutoExecute,
  classifyExecution,
  nonAutomaticReason,
  parseProposedExecution,
  parseTaskExecution,
  videoExecution
} from '../../shared/execution'
import { proposedExecutionZod } from '../contract-zod'
import { parseManagerTurn } from '../bot/manager-actions'
import { createManagerTurnRunner } from '../bot/manager-runtime'
import { updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import { grantBrowserSourceAuthorization } from '../db/browser-source-authorizations'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { confirmPlan, CoordinatorPlanCliSchema, previewPlanWithRuntime } from '../coordinator/planner'
import type { runStructuredCli } from '../runtime/cli-runner'
import { EXECUTOR_ENTRY_TOOLS, getToolSpec } from '../tools/tool-registry'

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-execution-contract-'))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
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

function sha256Of(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function makeClip(color: string): string {
  const filePath = join(tempDir, `${color}-${Math.random().toString(36).slice(2, 8)}.mp4`)
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=96x64:r=30:d=0.5`,
    '-threads', '1', '-c:v', 'mpeg4', filePath])
  return filePath
}

function setup(): { store: AdeStore; projectId: string } {
  const store = new AdeStore(':memory:')
  const project = store.createProject({
    name: '执行契约一致性',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: project.id })
  store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex', projectId: project.id })
  store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex', projectId: project.id })
  updateManagerSettings(store, project.id, { enabled: true })
  allowFreeManagerRuntime(store, project.id, 'cli_codex')
  seedVerifiedCodexObservation(store)
  return { store, projectId: project.id }
}

/** V1.3 §04 的四组契约样例；输入产物 ID 由各用例按实际素材填入。 */
function sampleExecutions(clipIds: string[]): Record<string, Record<string, unknown>> {
  return {
    browserResearch: {
      mode: 'agent', executorId: 'generic_agent', runtimeMode: 'workspace',
      browserResearch: { allowedOrigins: ['https://example.com'] },
      inputArtifactIds: [],
      expectedOutputs: [{ key: 'report', kind: 'document', required: true, acceptanceCriteria: ['引用可追溯的来源'] }]
    },
    videoAssembly: {
      mode: 'builtin', executorId: 'video_assembly', runtimeId: 'local_builtin',
      inputArtifactIds: clipIds,
      expectedOutputs: [{ key: 'video', kind: 'video', required: true, acceptanceCriteria: ['可播放的成片'] }]
    },
    copyPngCsv: {
      mode: 'agent', executorId: 'generic_agent', runtimeMode: 'workspace', runtimeId: 'cli_codex',
      inputArtifactIds: [clipIds[0]],
      expectedOutputs: [
        { key: 'copy', kind: 'document', required: true, acceptanceCriteria: [] },
        { key: 'shot', kind: 'image', required: true, acceptanceCriteria: [] },
        { key: 'data', kind: 'structured_data', format: 'csv', required: true, acceptanceCriteria: [] }
      ]
    },
    human: {
      mode: 'human', executorId: null, runtimeId: null, inputArtifactIds: [], expectedOutputs: []
    }
  }
}

function managerItem(
  execution: unknown,
  overrides: Partial<PlanPreviewItem> & { taskType?: PlanPreviewItem['taskType'] }
): Record<string, unknown> {
  return {
    key: 'task',
    title: '样例任务',
    deliverable: '交付物',
    description: '验证契约样例',
    taskType: 'general',
    agentRole: 'research',
    accountTrackId: null,
    accountName: null,
    accountStage: null,
    skuId: null,
    skuCode: null,
    skills: [],
    estimatedCostUsd: 0,
    requiresHumanConfirm: false,
    humanConfirmNote: null,
    dependsOnKey: null,
    executorSupported: true,
    execution,
    ...overrides
  }
}

function coordinatorPlan(execution: unknown): Record<string, unknown> {
  return {
    summary: '契约样例',
    items: [managerItem(execution, {})]
  }
}

/** 组装一次含 propose_plan 动作的模型原始回合输出；items 是否合法由被测的解析入口判断。 */
function proposePlanTurn(projectId: string, items: unknown[]): Record<string, unknown> {
  return {
    reply: '计划已拟好，请确认。',
    actions: [{
      actionId: 'plan-1',
      targetRef: projectId,
      expectedVersion: 0,
      reason: '按目标拆解任务',
      action: { kind: 'propose_plan', payload: { summary: '契约样例计划', items } }
    }]
  }
}

function cliSequence(turns: unknown[]): typeof runStructuredCli {
  let index = 0
  return (async () => {
    const turn = turns[Math.min(index, turns.length - 1)]
    index += 1
    return { data: turn, modelUsed: 'test-model' }
  }) as unknown as typeof runStructuredCli
}

describe('INT-12 执行契约同源生成', () => {
  it('输出 Schema、提示词说明与取值集合一致，宿主补齐的字段不要求模型填写', () => {
    const schema = contractJsonSchema(PROPOSED_EXECUTION_SHAPE)
    const properties = schema.properties as Record<string, Record<string, unknown>>
    expect(schema.additionalProperties).toBe(false)
    expect(schema.required).toEqual(['mode', 'executorId', 'inputArtifactIds', 'expectedOutputs'])
    expect(contractRequiredFields(PROPOSED_EXECUTION_SHAPE)).toEqual(schema.required)
    expect(properties.mode.enum).toEqual([...EXECUTION_MODES])
    expect(properties.executorId.enum).toEqual([...EXECUTOR_IDS, null])
    expect(properties.runtimeId.enum).toEqual([...RUNTIME_PROVIDER_IDS, null])
    expect(properties.runtimeMode.enum).toEqual([...RUNTIME_MODES, null])
    expect(properties.browserResearch.type).toEqual(['object', 'null'])
    // runtimeBindingId 与 skillIds 由宿主补齐，不出现在模型要填的 Schema 里
    expect(Object.keys(properties)).not.toContain('runtimeBindingId')
    expect(Object.keys(properties)).not.toContain('skillIds')
    const output = properties.expectedOutputs.items as Record<string, Record<string, unknown>>
    expect(output.required).toEqual(['key', 'kind', 'required', 'acceptanceCriteria'])
    const outputProperties = output.properties as Record<string, Record<string, unknown>>
    expect(outputProperties.kind.enum).toEqual([...OUTPUT_KINDS])
    expect(outputProperties.format.enum).toEqual([...OUTPUT_FORMATS, null])

    const text = contractShapeTypeText(PROPOSED_EXECUTION_SHAPE)
    for (const value of [...EXECUTOR_IDS, ...OUTPUT_KINDS, ...RUNTIME_PROVIDER_IDS, ...RUNTIME_MODES, 'csv', 'browserResearch']) {
      expect(text).toContain(value)
    }
    expect(text).not.toContain('runtimeBindingId')
    expect(text).not.toContain('skillIds')
    expect(text).toContain('maxToolTurns?: integer(1..32)')
  })

  it('允许受控工作区以可选布尔字段开启有界附件，并拒绝纯推理模式开启', () => {
    const schema = contractJsonSchema(PROPOSED_EXECUTION_SHAPE)
    expect(schema.required).not.toContain('allowOptionalAttachments')
    const properties = schema.properties as Record<string, Record<string, unknown>>
    expect(properties.allowOptionalAttachments).toEqual({ type: 'boolean' })
    expect(contractShapeTypeText(PROPOSED_EXECUTION_SHAPE)).toContain('allowOptionalAttachments?: boolean')

    const proposed = {
      mode: 'agent', executorId: 'generic_agent', runtimeMode: 'workspace', allowOptionalAttachments: true,
      inputArtifactIds: [],
      expectedOutputs: [{ key: 'report', kind: 'document', required: true, acceptanceCriteria: [] }]
    }
    expect(proposedExecutionZod().safeParse(proposed).success).toBe(true)
    expect(proposedExecutionZod().safeParse({ ...proposed, allowOptionalAttachments: 'yes' }).success).toBe(false)
    const parsed = parseProposedExecution(proposed, { skillIds: [] })
    expect('execution' in parsed && parsed.execution.allowOptionalAttachments).toBe(true)
    const stored = parseTaskExecution(proposed)
    expect('execution' in stored && stored.execution.allowOptionalAttachments).toBe(true)

    const inference = parseProposedExecution({ ...proposed, runtimeMode: 'inference' }, { skillIds: [] })
    expect('execution' in inference).toBe(true)
    if ('execution' in inference) {
      const dispatch = classifyExecution({
        execution: inference.execution, executionContractError: null, agentRole: 'coordinator'
      })
      expect(dispatch.kind).toBe('blocked')
      if (dispatch.kind === 'blocked') expect(dispatch.reason).toContain('可选附件仅支持受控工作区')
    }
  })

  it('Coordinator 交给运行时的输出 Schema 里的 execution 就是生成的那一份', async () => {
    const { store, projectId } = setup()
    try {
      let captured: Record<string, unknown> | undefined
      const preview = await previewPlanWithRuntime(store, [], projectId, '写一份介绍', undefined, tempDir,
        async (req) => {
          captured = req.jsonSchema
          return {
            data: req.zodSchema.parse(coordinatorPlan({
              mode: 'agent', executorId: 'generic_agent', inputArtifactIds: [],
              expectedOutputs: [{ key: 'intro', kind: 'document', required: true, acceptanceCriteria: [] }]
            })),
            rawOutput: '', modelUsed: 'fixture-planner', durationMs: 1
          }
        })
      const item = (captured!.properties as Record<string, unknown>).items as Record<string, unknown>
      const execution = ((item.items as Record<string, unknown>).properties as Record<string, unknown>).execution
      expect(execution).toEqual(contractJsonSchema(PROPOSED_EXECUTION_SHAPE, { nullable: true }))
      expect(preview.items[0].execution?.executorId).toBe('generic_agent')
    } finally {
      store.close()
    }
  })

  it('每个已登记执行器都有入口工具，其固定契约能穿过 Manager 与 Coordinator 的 Zod 和严格解析', () => {
    expect(Object.keys(EXECUTOR_ENTRY_TOOLS).sort()).toEqual([...EXECUTOR_IDS].sort())
    for (const executorId of EXECUTOR_IDS) {
      expect(getToolSpec(EXECUTOR_ENTRY_TOOLS[executorId]), executorId).toBeTruthy()
      const videoExecutor: ExecutorId | null =
        executorId === 'video_research' || executorId === 'video_replication' || executorId === 'video_compliance'
          ? executorId
          : null
      const [fixed] = videoExecutor ? videoExecution(videoExecutor).expectedOutputs : []
      const canonical =
        executorId === 'generic_agent'
          ? { mode: 'agent', executorId, inputArtifactIds: [],
              expectedOutputs: [{ key: 'delivery', kind: 'document', required: true, acceptanceCriteria: [] }] }
          : executorId === 'govuk_source_capture'
            ? {mode:'builtin',executorId,inputArtifactIds:[],expectedOutputs:['sourceMaterial','sourceEvidence'].map(key=>({key,kind:'text',required:true,acceptanceCriteria:[]}))}
          : executorId === 'video_assembly'
            ? { mode: 'builtin', executorId, inputArtifactIds: ['clip-1'],
                expectedOutputs: [{ key: 'video', kind: 'video', required: true, acceptanceCriteria: [] }] }
            : executorId === 'workflow_kit'
              // 05D D1：工作流 Kit 执行器的标准契约（集成规格 §3.3 的样例），同样要穿过三个入口
              ? { mode: 'builtin', executorId, inputArtifactIds: [],
                  expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
                  workflow: {
                    method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
                    bindings: { source: { from: 'literal', value: '材料 A 第 1 页：样本组共 20 人。' } },
                    selectionReason: '用户明确要求复用已验收的双步骤简报流程'
                  } }
            : { mode: 'agent', executorId, inputArtifactIds: [], expectedOutputs: [fixed] }
      const zod = proposedExecutionZod().safeParse(canonical)
      expect(zod.success, `${executorId}: ${JSON.stringify(zod.success ? null : zod.error.issues)}`).toBe(true)
      const coordinator = CoordinatorPlanCliSchema.safeParse(coordinatorPlan(canonical))
      expect(coordinator.success, `${executorId}: ${JSON.stringify(coordinator.success ? null : coordinator.error.issues)}`).toBe(true)
      const manager = parseManagerTurn({
        reply: null,
        actions: [{ actionId: 'a1', targetRef: 'p', expectedVersion: 0, reason: 'r',
          action: { kind: 'propose_plan', payload: { summary: 's', items: [managerItem(canonical, {})] } } }]
      })
      expect(manager.ok, `${executorId}: ${manager.ok ? '' : manager.reason}`).toBe(true)
      const skillIds=executorId==='govuk_source_capture'?[]:['s1']
      const parsed = parseProposedExecution(canonical, { skillIds })
      expect('execution' in parsed, executorId).toBe(true)
      if ('execution' in parsed) {
        expect(parsed.execution.executorId).toBe(executorId)
        expect(parsed.execution.skillIds).toEqual(skillIds)
        expect(parsed.execution.runtimeBindingId).toBeNull()
      }
    }
  })
})

describe('INT-12 字段级错误在三个入口一致', () => {
  it('未知执行器：Zod 放行结构，严格解析按 executorId 路径拒绝并点名取值', () => {
    const proposed = {
      mode: 'agent', executorId: 'invented_tool', inputArtifactIds: [],
      expectedOutputs: [{ key: 'out', kind: 'text', required: true, acceptanceCriteria: [] }]
    }
    expect(proposedExecutionZod().safeParse(proposed).success).toBe(true)
    const parsed = parseProposedExecution(proposed, { skillIds: [] })
    expect('error' in parsed).toBe(true)
    if ('error' in parsed) {
      expect(parsed.issues[0].path).toBe('executorId')
      expect(parsed.issues[0].reason).toContain('invented_tool')
      expect(parsed.issues[0].reason).toContain('generic_agent')
    }
  })

  it('契约外的字段：Manager 只拒绝含多余字段的那个动作（spec 5.1），Coordinator 的 Zod 整份拒绝，严格解析报出字段路径', () => {
    const proposed = { mode: 'human', executorId: null, inputArtifactIds: [], expectedOutputs: [], brain: 'x' }
    // 动作逐个解析后，含多余字段的提案进 rejectedActions，拒绝原因仍点名字段路径
    const managerTurn = parseManagerTurn({
      reply: null,
      actions: [{ actionId: 'a1', targetRef: 'p', expectedVersion: 0, reason: 'r',
        action: { kind: 'propose_plan', payload: { summary: 's', items: [managerItem(proposed, {})] } } }]
    })
    expect(managerTurn.ok).toBe(true)
    if (managerTurn.ok) {
      expect(managerTurn.value.actions).toBeUndefined()
      expect(managerTurn.rejectedActions).toHaveLength(1)
      expect(managerTurn.rejectedActions[0].actionId).toBe('a1')
      // Zod 层指到出问题的对象并点名多余字段；宿主严格解析再给出精确到字段的路径
      expect(managerTurn.rejectedActions[0].reason).toContain('items.0.execution')
      expect(managerTurn.rejectedActions[0].reason).toContain("'brain'")
    }
    expect(CoordinatorPlanCliSchema.safeParse(coordinatorPlan(proposed)).success).toBe(false)
    const parsed = parseProposedExecution(proposed, { skillIds: [] })
    expect('error' in parsed).toBe(true)
    if ('error' in parsed) expect(parsed.issues.map(({ path }) => path)).toEqual(['brain'])
  })

  it('越界预算与不支持的输出格式按嵌套路径报错', () => {
    const parsed = parseProposedExecution({
      mode: 'agent', executorId: 'generic_agent', maxToolTurns: 99, inputArtifactIds: [],
      expectedOutputs: [
        { key: 'a', kind: 'text', required: true, acceptanceCriteria: [] },
        { key: 'b', kind: 'structured_data', format: 'xlsx', required: true, acceptanceCriteria: [] }
      ]
    }, { skillIds: [] })
    expect('error' in parsed).toBe(true)
    if ('error' in parsed) {
      expect(parsed.issues.map(({ path }) => path)).toEqual(['maxToolTurns', 'expectedOutputs.1.format'])
    }
  })
})

describe('INT-12 四组契约样例从 Manager 模型输出解析入口到确认', () => {
  it('只读浏览器研究、本地视频拼接、文案+PNG+CSV、人工任务都能成卡并确认，契约原样落库', async () => {
    const { store, projectId } = setup()
    try {
      const clipIds = ['red', 'blue'].map((color) => {
        const filePath = makeClip(color)
        return store.createAsset({ projectId, kind: 'raw_footage', filePath, sha256: sha256Of(filePath) }).id
      })
      const samples = sampleExecutions(clipIds)
      const items = [
        managerItem(samples.browserResearch, { key: 'research', title: '浏览器研究', taskType: 'research', agentRole: 'research' }),
        managerItem(samples.videoAssembly, { key: 'assembly', title: '本地拼接', taskType: 'content', agentRole: 'creative' }),
        managerItem(samples.copyPngCsv, { key: 'bundle', title: '图文数据', taskType: 'content', agentRole: 'creative' }),
        managerItem(samples.human, { key: 'manual', title: '人工处理', taskType: 'general', agentRole: 'coordinator' })
      ]
      // HC-08：来源授权必须由宿主显式登记；CEO 文本里的 URL 不再自动成为授权。
      grantBrowserSourceAuthorization(store, {
        projectId,
        origins: ['https://example.com'],
        purpose: '只读浏览器研究：公开资料'
      })
      const runner = createManagerTurnRunner({
        store,
        dataDir: tempDir,
        cliRunnerOverride: cliSequence([
          proposePlanTurn(projectId, items),
          { reply: '计划卡片已发出，等你确认。' }
        ])
      })
      // 真实解析入口：parseManagerTurn → ManagerActionProposalSchema → propose_plan
      const { result } = await runner.run({
        projectId,
        text: '参考 https://example.com 的公开资料，剪一支演示视频并整理数据',
        binding: BINDING
      })
      expect(result.error).toBeUndefined()
      expect(result.receipts).toHaveLength(1)
      expect(result.receipts[0].status).toBe('applied')

      const planMessage = store.listBotMessages(projectId).find((message) => message.kind === 'plan')
      expect(planMessage?.plan?.items.map(({ key }) => key)).toEqual(['research', 'assembly', 'bundle', 'manual'])
      const confirmed = confirmPlan(store, { previewToken: planMessage!.plan!.previewToken, projectId })
      const taskByTitle = new Map(confirmed.createdTasks.map((task) => [task.title, task]))

      const researchTask = taskByTitle.get('浏览器研究')!
      expect(researchTask.execution).toMatchObject({
        mode: 'agent', executorId: 'generic_agent', runtimeMode: 'workspace',
        browserResearch: { allowedOrigins: ['https://example.com'] }
      })
      expect(canAutoExecute(researchTask)).toBe(true)

      const bundleTask = taskByTitle.get('图文数据')!
      expect(bundleTask.execution?.expectedOutputs.map(({ kind, format }) => [kind, format ?? null])).toEqual([
        ['document', null], ['image', null], ['structured_data', 'csv']
      ])
      expect(canAutoExecute(bundleTask)).toBe(true)

      const manualTask = taskByTitle.get('人工处理')!
      expect(manualTask.execution?.mode).toBe('human')
      expect(canAutoExecute(manualTask)).toBe(false)
      expect(nonAutomaticReason(manualTask)).toContain('human')

      // 本地拼接不需要模型：确认后的任务真实执行到待验收
      const assemblyTask = taskByTitle.get('本地拼接')!
      expect(assemblyTask.execution).toMatchObject({ mode: 'builtin', executorId: 'video_assembly' })
      const completed = await runTaskExecutor({
        store, guardrails: new GuardrailEngine(store, getToolSpec), dataDir: tempDir, taskId: assemblyTask.id,
        cliRunnerOverride: async () => { throw new Error('本地拼接不应调用模型') }
      })
      expect(completed.task.status, completed.run.errorMessage ?? undefined).toBe('review')
    } finally {
      store.close()
    }
  }, 60_000)

  it('提案里缺少 execution 时 Manager 收到字段级拒绝回执，回合不中止', async () => {
    const { store, projectId } = setup()
    try {
      const runner = createManagerTurnRunner({
        store,
        dataDir: tempDir,
        cliRunnerOverride: cliSequence([
          proposePlanTurn(projectId, [managerItem(undefined, { key: 'missing' })]),
          { reply: '收到回执后我会补上 execution。' }
        ])
      })
      const { result } = await runner.run({ projectId, text: '安排一件事', binding: BINDING })
      expect(result.error).toBeUndefined()
      expect(result.complete).toBe(true)
      expect(result.receipts[0].status).toBe('rejected')
      expect(result.receipts[0].reason).toContain('EXECUTION_REQUIRED')
      expect(store.listBotMessages(projectId).some((message) => message.kind === 'plan')).toBe(false)
    } finally {
      store.close()
    }
  })

  it('四组样例同样能穿过 Coordinator 的解析入口', () => {
    for (const execution of Object.values(sampleExecutions(['clip-1', 'clip-2']))) {
      const zod = proposedExecutionZod().safeParse(execution)
      expect(zod.success, JSON.stringify(zod.success ? null : zod.error.issues)).toBe(true)
      const parsed = parseProposedExecution(execution, { skillIds: [] })
      expect('execution' in parsed).toBe(true)
      const plan = CoordinatorPlanCliSchema.safeParse(coordinatorPlan(execution))
      expect(plan.success, JSON.stringify(plan.success ? null : plan.error.issues)).toBe(true)
    }
  })
})
