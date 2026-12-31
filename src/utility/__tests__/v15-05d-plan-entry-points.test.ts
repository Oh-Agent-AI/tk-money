/**
 * 05D D1 · 工作流 Kit 任务在计划入口、确认、调度与执行器上的行为
 *（Manager 与 Workflow 产品集成规格 §10 D1、§11 的 MW01–MW04、MW18 中属于 D1 的部分）。
 *
 * 同一组情形从四个入口提交——Coordinator 预览、Manager 提案、Plan Patch、手工创建——
 * 再加上确认、项目循环与通用执行器。每条都核对实际副作用：任务、计划预览、确认记录、
 * Agent Run、工作流运行、费用预占、提示卡这些表的行数前后对比，不只看异常文本。
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentRole, Asset, SkillMeta, Task, TaskExecution, TaskType } from '../../shared/contracts'
import type { ManagerPlanItem } from '../../shared/manager-contracts'
import { DEFAULT_MANAGER_POLICY } from '../../shared/manager-contracts'
import {
  canAutoExecute,
  executionBadge,
  nonAutomaticReason,
  parseProposedExecution,
  WORKFLOW_START_DISABLED_MARK
} from '../../shared/execution'
import { bindManagerActionProposal, parseManagerTurn } from '../bot/manager-actions'
import { createManagerActionTool } from '../bot/manager-executor'
import { buildManagementContext, renderManagementContextAsText } from '../bot/management-context'
import { automaticRunAllowed, pickReadyTask } from '../bot/task-selection'
import { runWorkflowLoop } from '../bot/workflow'
import { createManualTask } from '../coordinator/manual-task'
import { buildPlanPreviewFromManagerProposal } from '../coordinator/manager-plan-preview'
import { PlanConfirmError, PlanInputError } from '../coordinator/plan-errors'
import { confirmPlan, PlanProposalError, plannerExecutionCapabilities, previewPlanWithRuntime } from '../coordinator/planner'
import { WORKFLOW_KIT_PLANNING_ENV, WORKFLOW_KIT_START_ENV } from '../coordinator/workflow-kit-policy'
import { listPlanPreviews } from '../db/plan-previews'
import { AdeStore } from '../db/store'
import { runTaskExecutor } from '../executor/task-executor'
import {
  checkWorkflowPlanItem,
  workflowKitCatalogListing,
  workflowTaskItemId,
  WORKFLOW_MAX_LITERAL_BYTES,
  WORKFLOW_PLAN_ISSUE_CODES as CODES
} from '../executor/workflow-kit-service'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { digestOf } from '../workflow/canonical'
import { compileKit } from '../workflow/compile'
import { confirmPlan as confirmTrial, planRun, verifyPlanHash } from '../workflow/confirmation'
import { buildKitCatalog, type KitCatalog } from '../workflow/kit-catalog'
import { builtinKitCatalog } from '../kits'
import type { runStructuredCli } from '../runtime/cli-runner'

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-05d-d1-'))
})

afterEach(() => {
  delete process.env[WORKFLOW_KIT_PLANNING_ENV]
  rmSync(tempDir, { recursive: true, force: true })
})

const PROMPT = '用固定的双步骤流程把这份材料整理成简报'

const SKILLS: SkillMeta[] = [{
  id: 'research-basics',
  name: 'research-basics',
  description: '公开资料整理的基础方法',
  scope: 'research',
  filePath: '/skills/research-basics/SKILL.md',
  platforms: [],
  stages: [],
  content: '# 整理\n先列出来源，再整理结论。'
}]

const LITERAL = '材料 A 第 1 页：样本组共 20 人。'

function kitWorkflow(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
    bindings: { source: { from: 'literal', value: LITERAL } },
    selectionReason: '用户明确要求复用已验收的双步骤简报流程',
    ...patch
  }
}

function kitExecution(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mode: 'builtin',
    executorId: 'workflow_kit',
    inputArtifactIds: [],
    expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
    ...patch
  }
}

function genericExecution(): Record<string, unknown> {
  return {
    mode: 'agent',
    executorId: 'generic_agent',
    runtimeId: 'cli_codex',
    inputArtifactIds: [],
    expectedOutputs: [{ key: 'notes', kind: 'document', required: true, acceptanceCriteria: [] }]
  }
}

function baseItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: 'brief',
    title: '材料简报',
    deliverable: '带出处的简报',
    description: '阅读材料并整理成报告',
    taskType: 'research',
    agentRole: 'research',
    accountTrackId: null,
    skuId: null,
    skills: [],
    estimatedCostUsd: 0,
    requiresHumanConfirm: false,
    humanConfirmNote: null,
    dependsOnKey: null,
    execution: genericExecution(),
    ...overrides
  }
}

function kitItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return baseItem({ execution: kitExecution({ workflow: kitWorkflow() }), ...overrides })
}

interface Fixture {
  store: AdeStore
  projectId: string
  otherProjectId: string
  /** 已确认的一份计划（一项普通任务），供 Plan Patch 入口追加任务 */
  planId: string
}

/** 业务表的行数：用来证明被拒绝的提案没有留下任何副作用。 */
function footprint(store: AdeStore): Record<string, number> {
  const count = (table: string): number =>
    (store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
  return {
    tasks: count('tasks'),
    planPreviews: count('plan_previews'),
    planConfirmations: count('plan_confirmations'),
    agentRuns: count('agent_runs'),
    workflowRuns: count('workflow_runs'),
    workflowItems: count('workflow_items'),
    reservations: count('production_cost_reservations'),
    costEntries: count('cost_entries'),
    botMessages: count('bot_messages'),
    objectives: count('objectives'),
    keyResults: count('key_results')
  }
}

function setup(): Fixture {
  const store = new AdeStore(':memory:')
  const profile = { domain: 'saas_growth' as const, goal: null, purpose: 'promotion' as const }
  const project = store.createProject({ name: '05D D1', category: 'SaaS', businessProfile: profile })
  const other = store.createProject({ name: '另一个项目', category: 'SaaS', businessProfile: profile })
  for (const agentRole of ['coordinator', 'research', 'creative'] as const) {
    store.setRuntimeBinding({ agentRole, runtimeId: 'cli_codex', projectId: project.id })
  }
  const preview = buildPlanPreviewFromManagerProposal({
    store,
    projectId: project.id,
    proposal: {
      summary: '种子计划',
      items: [baseItem({ key: 'seed', title: '已确认的普通任务' })] as unknown as ManagerPlanItem[]
    },
    prompt: PROMPT,
    skills: SKILLS
  })
  confirmPlan(store, { previewToken: preview.previewToken, projectId: project.id })
  return { store, projectId: project.id, otherProjectId: other.id, planId: preview.previewToken }
}

function createTextAsset(store: AdeStore, projectId: string, content: string): Asset {
  const path = join(tempDir, `asset-${Math.random().toString(36).slice(2)}.md`)
  writeFileSync(path, content, 'utf-8')
  return store.createAsset({
    projectId,
    kind: 'document',
    filePath: path,
    sha256: createHash('sha256').update(content).digest('hex')
  })
}

type EntryName = 'coordinator' | 'manager' | 'patch' | 'manual'
const ALL_ENTRIES: readonly EntryName[] = ['coordinator', 'manager', 'patch', 'manual']

/** 四个入口都走真实路径（模型原始输出 → 各自的 Zod → 统一规则），返回入口给出的错误码。 */
async function submitThrough(entry: EntryName, fixture: Fixture, items: Record<string, unknown>[], seq = 0): Promise<string[]> {
  const { store, projectId, planId } = fixture
  if (entry === 'coordinator') {
    let attempts = 0
    const runner = (async (req: { zodSchema: { parse: (value: unknown) => unknown } }) => {
      attempts += 1
      return { data: req.zodSchema.parse({ summary: 'D1 计划', items }), rawOutput: '', modelUsed: 'stub', durationMs: 1 }
    }) as unknown as typeof runStructuredCli
    try {
      await previewPlanWithRuntime(store, SKILLS, projectId, PROMPT, undefined, tempDir, runner)
      return []
    } catch (error) {
      if (error instanceof PlanProposalError) return error.issues.map(({ code }) => code)
      throw error
    }
  }
  if (entry === 'manual') {
    const item = items[items.length - 1]!
    try {
      createManualTask(store, {
        projectId,
        title: String(item.title),
        agentRole: item.agentRole as AgentRole,
        taskType: item.taskType as TaskType,
        accountTrackId: null,
        skuId: null,
        skills: item.skills as string[],
        execution: item.execution as TaskExecution | undefined
      }, { skills: SKILLS })
      return []
    } catch (error) {
      if (error instanceof PlanInputError) return error.issues.map(({ code }) => code)
      throw error
    }
  }
  const tool = createManagerActionTool({
    store,
    projectId,
    policy: { ...DEFAULT_MANAGER_POLICY, autoReprioritizePendingTasks: true, maxAdditionalTasks: 100 },
    text: PROMPT,
    skills: SKILLS
  })
  const added = items[items.length - 1]!
  const rawTurn = entry === 'manager'
    ? {
        reply: null,
        actions: [{
          actionId: `act-${seq}`, targetRef: projectId, expectedVersion: 0, reason: '提交计划',
          action: { kind: 'propose_plan', payload: { summary: 'D1 计划', items } }
        }]
      }
    : {
        reply: null,
        actions: [{
          actionId: `patch-${seq}`, targetRef: planId, expectedVersion: 1, reason: '追加任务',
          action: {
            kind: 'propose_plan_patch',
            payload: { planId, expectedVersion: 1, reason: '追加任务', changes: [{ type: 'add_task', item: added }] }
          }
        }]
      }
  const parsed = parseManagerTurn(rawTurn)
  if (!parsed.ok) throw new Error(`模型原始输出没有通过 Zod：${parsed.reason}`)
  const receipt = await tool.execute(bindManagerActionProposal(projectId, parsed.value.actions![0]))
  if (receipt.status === 'applied') return []
  return (receipt.issues ?? []).map(({ code }) => code)
}

function enablePlanning(): void {
  process.env[WORKFLOW_KIT_PLANNING_ENV] = '1'
}

function previewOf(fixture: Fixture, items: Record<string, unknown>[]) {
  return buildPlanPreviewFromManagerProposal({
    store: fixture.store,
    projectId: fixture.projectId,
    proposal: { summary: 'D1 计划', items: items as unknown as ManagerPlanItem[] },
    prompt: PROMPT,
    skills: SKILLS
  })
}

/** 直接在库里放一项工作流任务，模拟「开关打开期间确认、随后开关关闭」。 */
function seedWorkflowTask(fixture: Fixture, execution: Record<string, unknown> = kitExecution({ workflow: kitWorkflow() })): Task {
  const parsed = parseProposedExecution(execution, { skillIds: [] })
  if ('error' in parsed) throw new Error(parsed.error)
  return fixture.store.createTask({
    projectId: fixture.projectId,
    title: '工作流简报',
    taskType: 'research',
    agentRole: 'research',
    execution: parsed.execution
  })
}

describe('MW01 · 功能关闭（默认）：普通计划不受影响，工作流任务项被拒绝且零副作用', () => {
  it('默认关闭：工作流任务项在四个入口都得到 WORKFLOW_KIT_DISABLED，业务表的行数一行不变', async () => {
    const fixture = setup()
    const { store, projectId } = fixture
    try {
      process.env[WORKFLOW_KIT_PLANNING_ENV] = '0'
      const before = footprint(store)
      let seq = 0
      for (const entry of ALL_ENTRIES) {
        seq += 1
        const codes = await submitThrough(entry, fixture, [kitItem()], seq)
        expect(codes, entry).toEqual([CODES.WORKFLOW_KIT_DISABLED])
        expect(footprint(store), entry).toEqual(before)
      }
      expect(store.listTasks(projectId).map(({ execution }) => execution?.executorId)).toEqual(['generic_agent'])
      expect(listPlanPreviews(store, projectId)).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('对照：同一项目里普通计划照常预览、确认并创建任务；开关开或关都一样', () => {
    for (const enabled of [false, true]) {
      if (enabled) enablePlanning()
      else process.env[WORKFLOW_KIT_PLANNING_ENV] = '0'
      const fixture = setup()
      const { store, projectId } = fixture
      try {
        const tasksBefore = store.listTasks(projectId).length
        const preview = previewOf(fixture, [baseItem({ key: 'plain', title: '普通整理任务' })])
        expect(preview.items[0]!.execution?.executorId).toBe('generic_agent')
        expect(preview.items[0]!.workflowTrial).toBeUndefined()
        confirmPlan(store, { previewToken: preview.previewToken, projectId })
        const tasks = store.listTasks(projectId)
        expect(tasks).toHaveLength(tasksBefore + 1)
        expect(automaticRunAllowed(store, tasks[tasks.length - 1]!)).toBe(true)
        expect(canAutoExecute(tasks[tasks.length - 1]!)).toBe(true)
      } finally {
        store.close()
      }
    }
  })

  it('历史任务重开：没有 workflow 的旧任务与开关打开期间确认的工作流任务都原样读出，不需要重写', () => {
    const fixture = setup()
    const { store, projectId } = fixture
    try {
      enablePlanning()
      const preview = previewOf(fixture, [kitItem()])
      confirmPlan(store, { previewToken: preview.previewToken, projectId })
      process.env[WORKFLOW_KIT_PLANNING_ENV] = '0'

      const tasks = store.listTasks(projectId)
      const plain = tasks.find(({ execution }) => execution?.executorId === 'generic_agent')!
      const workflow = tasks.find(({ execution }) => execution?.executorId === 'workflow_kit')!
      expect(plain.executionContractError).toBeNull()
      expect(plain.execution?.workflow).toBeUndefined()
      expect(plain.execution?.expectedOutputs[0]?.key).toBe('notes')
      expect(workflow.executionContractError).toBeNull()
      expect(workflow.execution?.workflow).toEqual(kitWorkflow())
      expect(workflow.status).toBe('todo')
      expect(executionBadge(workflow.execution)).toBe('内置 · 工作流 Kit research-report@1.0.0')
      // 读出来还是同一份契约，不被开关影响
      expect(parseProposedExecution(JSON.parse(JSON.stringify(workflow.execution)), { skillIds: [] })).toMatchObject({
        execution: { executorId: 'workflow_kit', workflow: { method: { version: '1.0.0' } } }
      })
    } finally {
      store.close()
    }
  })

  it('Manager 上下文与规划能力表如实告知：目录显式关闭（0）时不列任何 Kit', () => {
    process.env[WORKFLOW_KIT_PLANNING_ENV] = '0'
    const fixture = setup()
    try {
      const text = renderManagementContextAsText(buildManagementContext(fixture.store, fixture.projectId))
      expect(text).toContain('工作流 Kit 目录：')
      expect(text).toContain('未启用（宿主开关关闭）：不要提交 executorId=workflow_kit 的任务')
      expect(text).not.toContain('research-report')
      const capability = plannerExecutionCapabilities().find(({ executorId }) => executorId === 'workflow_kit')!
      expect(capability.entryToolStatus).toBe('planned')
      expect(capability.workflowKits).toEqual({ enabled: false, kits: [] })
    } finally {
      fixture.store.close()
    }
  })
})

describe('MW02 · 目录核对在四个入口一致，错误版本被拒，零副作用', () => {
  const CASES: ReadonlyArray<[string, Record<string, unknown>, string[]]> = [
    ['错误版本', { workflow: kitWorkflow({ method: { source: 'kit', kitId: 'research-report', version: '1.0.1' } }) },
      [CODES.WORKFLOW_KIT_VERSION_UNKNOWN]],
    ['未知 Kit', { workflow: kitWorkflow({ method: { source: 'kit', kitId: 'ghost-report', version: '1.0.0' } }) },
      [CODES.WORKFLOW_KIT_UNKNOWN]],
    ['空输入（契约层就拒绝）', { workflow: kitWorkflow({ bindings: {} }) }, ['EXECUTION_CONTRACT_INVALID']],
    ['输出种类不对', { expectedOutputs: [{ key: 'report', kind: 'document', required: true, acceptanceCriteria: [] }] },
      [CODES.WORKFLOW_OUTPUT_MISMATCH]],
    ['少声明必需输出', { expectedOutputs: [{ key: 'summary', kind: 'text', required: true, acceptanceCriteria: [] }] },
      [CODES.WORKFLOW_OUTPUT_MISMATCH]]
  ]

  it.each(CASES)('%s：四个入口同一个错误码，任务、预览、运行、预占都不新增', async (name, patch, expected) => {
    enablePlanning()
    const fixture = setup()
    const { store } = fixture
    try {
      const before = footprint(store)
      let seq = 0
      for (const entry of ALL_ENTRIES) {
        seq += 1
        const codes = await submitThrough(entry, fixture, [kitItem({ execution: kitExecution({ workflow: kitWorkflow(), ...patch }) })], seq)
        // 同一处可能报出两条同码问题（例如既缺必需输出又多声明了别的输出），四个入口的错误码集合必须一致
        expect([...new Set(codes)], `${name} / ${entry}`).toEqual(expected)
        expect(codes.every((code) => expected.includes(code)), `${name} / ${entry}: ${codes.join(',')}`).toBe(true)
        expect(footprint(store), `${name} / ${entry}`).toEqual(before)
      }
    } finally {
      store.close()
    }
  })

  it('冲突与不可用的 Kit：原因随问题返回，不给试算；正常的 Kit 在同一目录里仍可用', () => {
    enablePlanning()
    const fixture = setup()
    const { store, projectId } = fixture
    try {
      const parsed = parseProposedExecution(kitExecution({ workflow: kitWorkflow() }), { skillIds: [] })
      if ('error' in parsed) throw new Error(parsed.error)
      const lookup = builtinKitCatalog().lookup('research-report', '1.0.0')
      if (lookup.status !== 'ok') throw new Error(lookup.reason)
      const catalog: KitCatalog = buildKitCatalog([
        { kit: lookup.kit, source: 'builtin' },
        { kit: { ...lookup.kit, description: '内容不同的另一份' }, source: 'edited' },
        {
          // 声明了一个子 Kit 步骤的模板：运行端不展开子图，整份不可用
          kit: {
            ...lookup.kit,
            id: 'unusable',
            steps: [
              { id: 'child', type: 'workflow', use: 'other@1.0.0', in: { source: '$input.source' }, out: { report: 'string' } }
            ],
            outputs: { report: 'child.report' }
          },
          source: 'subkit'
        }
      ])

      const conflict = checkWorkflowPlanItem({ store, projectId, execution: parsed.execution, catalog })
      expect(conflict.issues.map(({ code, reason }) => [code, reason])).toEqual([
        [CODES.WORKFLOW_KIT_CONFLICT, expect.stringContaining('2 份内容不同的定义')]
      ])
      expect(conflict.trial).toBeNull()

      const unusable = checkWorkflowPlanItem({
        store, projectId, catalog,
        execution: {
          ...parsed.execution,
          workflow: { ...parsed.execution.workflow!, method: { source: 'kit', kitId: 'unusable', version: '1.0.0' } }
        }
      })
      expect(unusable.issues[0]?.code).toBe(CODES.WORKFLOW_KIT_UNAVAILABLE)
      expect(unusable.issues[0]?.reason).toContain('steps.0.use')
      expect(unusable.issues[0]?.reason).toContain('子 Kit')
      expect(unusable.trial).toBeNull()

      // 正常模板不受影响：单列目录里它仍然给出试算
      const clean = checkWorkflowPlanItem({ store, projectId, execution: parsed.execution, catalog: builtinKitCatalog() })
      expect(clean.issues).toEqual([])
      expect(clean.trial?.kitId).toBe('research-report')
    } finally {
      store.close()
    }
  })
})

describe('精确 Kit 可试算：静态预览', () => {
  it('Manager 预览给工作流任务项盖上宿主试算；启动开关显式 0 时未就绪，任务不自动认领', () => {
    enablePlanning()
    // V1.5 宿主策略默认解锁后启动开关未设置即为开：这条用例要验证的就是「未就绪」的排布
    process.env[WORKFLOW_KIT_START_ENV] = '0'
    const fixture = setup()
    const { store, projectId } = fixture
    try {
      const lookup = builtinKitCatalog().lookup('research-report', '1.0.0')
      if (lookup.status !== 'ok') throw new Error(lookup.reason)
      const before = footprint(store)
      const preview = previewOf(fixture, [kitItem()])
      // 试算本身只多出一份计划预览：没有运行、没有预占、没有 Agent Run
      expect(footprint(store)).toEqual({ ...before, planPreviews: before.planPreviews + 1 })

      const item = preview.items[0]!
      expect(item.execution?.executorId).toBe('workflow_kit')
      expect(item.executorSupported).toBe(false)
      expect(item.workflowTrial).toMatchObject({
        kitId: 'research-report',
        version: '1.0.0',
        contentHash: digestOf(lookup.kit),
        maxExpansion: 1,
        items: [{ itemId: expect.stringMatching(/^item-[0-9a-f]{24}$/), inputs: [{ port: 'source', from: 'literal' }] }],
        requiredCapabilities: ['agent_session_execution'],
        meteredOps: ['extract', 'compose'],
        humanDocks: [],
        unknowns: expect.arrayContaining([expect.stringContaining('extract'), expect.stringContaining('compose')]),
        outputChecks: [{ output: 'report', checks: expect.arrayContaining(['text.non_empty', 'quotes.in_inputs']) }],
        execution: { ready: false, reasons: expect.any(Array) }
      })
      expect(item.workflowTrial!.planHash).toMatch(/^[0-9a-f]{64}$/)
      expect(item.workflowTrial!.execution.reasons[0]).toContain(WORKFLOW_START_DISABLED_MARK)
      expect(item.workflowTrial!.execution.reasons.join('\n')).toContain('agent_session_execution')
    } finally {
      store.close()
    }
  })

  it('模型提交的 workflowTrial 一律丢弃：工作流任务项用宿主的试算，普通任务项不带试算', () => {
    enablePlanning()
    const fixture = setup()
    try {
      const forged = { kitId: 'forged', version: '9.9.9', planHash: '0'.repeat(64), maxExpansion: 99 }
      const preview = previewOf(fixture, [
        kitItem({ key: 'kit', workflowTrial: forged }),
        baseItem({ key: 'plain', title: '普通任务', workflowTrial: forged })
      ])
      const [kitTask, plainTask] = preview.items
      expect(kitTask!.workflowTrial?.kitId).toBe('research-report')
      expect(kitTask!.workflowTrial?.maxExpansion).toBe(1)
      expect(plainTask!.workflowTrial).toBeUndefined()
    } finally {
      fixture.store.close()
    }
  })

  it('产物绑定：已验收的文本产物可用，输入产物由宿主派生；跨项目、版本不对、字面量超长都被拒', () => {
    enablePlanning()
    const fixture = setup()
    const { store, projectId, otherProjectId } = fixture
    try {
      const own = createTextAsset(store, projectId, '项目内的材料：样本组共 20 人。')
      const foreign = createTextAsset(store, otherProjectId, '别的项目的材料')

      const accepted = previewOf(fixture, [kitItem({
        execution: kitExecution({ workflow: kitWorkflow({ bindings: { source: { from: 'asset', artifactId: own.id, version: own.versionNo } } }) })
      })])
      const item = accepted.items[0]!
      expect(item.execution?.inputArtifactIds).toEqual([own.id])
      expect(item.workflowTrial?.items[0]?.inputs).toEqual([{ port: 'source', from: 'asset' }])
      // 输入换了就是另一个条目：与字面量绑定的条目标识不同
      expect(item.workflowTrial?.items[0]?.itemId).not.toBe(workflowTaskItemId(
        { id: 'research-report', version: '1.0.0' },
        { source: { from: 'literal', value: LITERAL } }
      ))

      const parsed = parseProposedExecution(kitExecution({ workflow: kitWorkflow() }), { skillIds: [] })
      if ('error' in parsed) throw new Error(parsed.error)
      const bound = (artifactId: string, version: number) => ({
        ...parsed.execution,
        workflow: { ...parsed.execution.workflow!, bindings: { source: { from: 'asset' as const, artifactId, version } } },
        inputArtifactIds: [artifactId]
      })
      const crossProject = checkWorkflowPlanItem({ store, projectId, execution: bound(foreign.id, 1) })
      expect(crossProject.issues.map(({ code }) => code)).toContain('INPUT_NOT_ACCEPTED')
      expect(crossProject.trial).toBeNull()
      const wrongVersion = checkWorkflowPlanItem({ store, projectId, execution: bound(own.id, own.versionNo + 1) })
      expect(wrongVersion.issues.map(({ code, field }) => [code, field])).toContainEqual([CODES.WORKFLOW_BINDING_INVALID, 'execution.workflow.bindings.source.version'])

      const oversized = checkWorkflowPlanItem({
        store, projectId,
        execution: {
          ...parsed.execution,
          workflow: { ...parsed.execution.workflow!, bindings: { source: { from: 'literal', value: 'x'.repeat(WORKFLOW_MAX_LITERAL_BYTES + 1) } } }
        }
      })
      expect(oversized.issues[0]?.code).toBe(CODES.WORKFLOW_BINDING_INVALID)
      expect(oversized.issues[0]?.reason).toContain('超过')
    } finally {
      store.close()
    }
  })

  it('四个入口对合法的工作流任务项都放行；确认后任务带着方法进库并保持待办，零运行、零预占', async () => {
    enablePlanning()
    const fixture = setup()
    const { store, projectId } = fixture
    const workflowTasks = () => store.listTasks(projectId).filter(({ execution }) => execution?.executorId === 'workflow_kit')
    const previewsOf = (source: string) => listPlanPreviews(store, projectId).filter((record) => record.source === source)
    try {
      // Coordinator：生成带宿主试算的预览
      expect(await submitThrough('coordinator', fixture, [kitItem()])).toEqual([])
      const coordinatorPreview = previewsOf('coordinator')[0]
      expect(coordinatorPreview?.preview.items[0]?.workflowTrial?.kitId).toBe('research-report')
      confirmPlan(store, { previewToken: coordinatorPreview!.previewToken, projectId })
      expect(workflowTasks()).toHaveLength(1)

      // Manager：提案成卡后由 CEO 确认
      expect(await submitThrough('manager', fixture, [kitItem()], 1)).toEqual([])
      const managerPreview = previewsOf('manager').find((record) =>
        record.preview.items.some(({ execution }) => execution?.executorId === 'workflow_kit'))
      expect(managerPreview?.preview.items[0]?.workflowTrial?.maxExpansion).toBe(1)
      confirmPlan(store, { previewToken: managerPreview!.previewToken, projectId })
      expect(workflowTasks()).toHaveLength(2)

      // Plan Patch：直接追加任务
      expect(await submitThrough('patch', fixture, [kitItem()], 2)).toEqual([])
      expect(workflowTasks()).toHaveLength(3)

      // 手工创建：直接建任务
      expect(await submitThrough('manual', fixture, [kitItem()], 3)).toEqual([])
      expect(workflowTasks()).toHaveLength(4)

      for (const task of workflowTasks()) {
        expect(task.status).toBe('todo')
        expect(task.execution?.workflow).toEqual(kitWorkflow())
        expect(task.execution?.expectedOutputs[0]?.kind).toBe('text')
        expect(automaticRunAllowed(store, task)).toBe(false)
        expect(nonAutomaticReason(task)).toContain('工作流启动路径')
      }
      const counts = footprint(store)
      expect(counts.agentRuns).toBe(0)
      expect(counts.workflowRuns).toBe(0)
      expect(counts.reservations).toBe(0)
      expect(counts.costEntries).toBe(0)
    } finally {
      store.close()
    }
  })
})

describe('多输入 / 多输出的 Kit：绑定要覆盖全部输入，必需输出要全部声明', () => {
  /** 两个输入（文本与整数）、两个必需输出（都是文本）。内置 Kit 只有一个输入一个输出，盖不住这两条规则。 */
  function twoPortKit(): Record<string, unknown> {
    return {
      id: 'two-port',
      version: '1.0.0',
      description: '两个输入、两个必需输出',
      inputs: { source: 'string', limit: 'integer' },
      steps: [
        { id: 'extract', type: 'agent', goal: '提取', requires: ['agent_session_execution'],
          in: { material: '$input.source', limit: '$input.limit' }, out: { facts: 'string' } },
        { id: 'compose', type: 'agent', goal: '成文', requires: ['agent_session_execution'],
          in: { facts: 'extract.facts' }, out: { report: 'string' } }
      ],
      outputs: { report: 'compose.report', facts: 'extract.facts' },
      acceptance: { required: ['report', 'facts'], mustPass: [] }
    }
  }
  const text = (key: string, required = true) => ({ key, kind: 'text', required, acceptanceCriteria: [] })

  function check(bindings: Record<string, unknown>, expectedOutputs: unknown[], inputArtifactIds: string[] = []) {
    const fixture = setup()
    try {
      const parsed = parseProposedExecution({
        mode: 'builtin', executorId: 'workflow_kit', inputArtifactIds, expectedOutputs: expectedOutputs as TaskExecution['expectedOutputs'],
        workflow: {
          method: { source: 'kit', kitId: 'two-port', version: '1.0.0' }, bindings,
          selectionReason: '测试：两个输入两个输出的 Kit'
        }
      }, { skillIds: [] })
      if ('error' in parsed) throw new Error(parsed.error)
      return checkWorkflowPlanItem({
        store: fixture.store, projectId: fixture.projectId, execution: parsed.execution,
        catalog: buildKitCatalog([{ kit: twoPortKit(), source: 'test' }])
      })
    } finally {
      fixture.store.close()
    }
  }

  it('少绑一个输入：指出是哪个端口；绑齐了才给试算', () => {
    const partial = check({ source: { from: 'literal', value: LITERAL } }, [text('report'), text('facts')])
    expect(partial.issues).toEqual([{
      code: CODES.WORKFLOW_BINDING_INVALID,
      field: 'execution.workflow.bindings.limit',
      reason: 'Kit「two-port@1.0.0」的输入「limit」没有绑定',
      resolution: expect.stringContaining('literal 或 asset')
    }])
    expect(partial.trial).toBeNull()

    const complete = check(
      { source: { from: 'literal', value: LITERAL }, limit: { from: 'literal', value: 7 } },
      [text('report'), text('facts')]
    )
    expect(complete.issues).toEqual([])
    expect(complete.trial?.maxExpansion).toBe(1)
    expect(complete.trial?.outputChecks.map(({ output }) => output)).toEqual(['report', 'facts'])
  })

  it('绑定的类型要对上端口：整数端口不能给文本，非文本端口不能用项目产物', () => {
    const wrongType = check(
      { source: { from: 'literal', value: LITERAL }, limit: { from: 'literal', value: '七' } },
      [text('report'), text('facts')]
    )
    expect(wrongType.issues.map(({ field, reason }) => [field, reason])).toEqual([
      ['execution.workflow.bindings.limit.value', expect.stringContaining('端口 integer 需要整数')]
    ])
    const assetFixture = setup()
    try {
      const asset = createTextAsset(assetFixture.store, assetFixture.projectId, '项目内的材料')
      const parsed = parseProposedExecution(kitExecution({ workflow: kitWorkflow() }), { skillIds: [] })
      if ('error' in parsed) throw new Error(parsed.error)
      const assetOnNumber = checkWorkflowPlanItem({
        store: assetFixture.store, projectId: assetFixture.projectId,
        catalog: buildKitCatalog([{ kit: twoPortKit(), source: 'test' }]),
        execution: {
          ...parsed.execution,
          inputArtifactIds: [asset.id],
          workflow: {
            method: { source: 'kit', kitId: 'two-port', version: '1.0.0' },
            bindings: { source: { from: 'literal', value: LITERAL }, limit: { from: 'asset', artifactId: asset.id, version: asset.versionNo } },
            selectionReason: '测试'
          }
        }
      })
      expect(assetOnNumber.issues.map(({ code, reason }) => [code, reason])).toContainEqual([
        CODES.WORKFLOW_BINDING_INVALID, expect.stringContaining('项目产物只能作为文本（string）绑定')
      ])
      expect(assetOnNumber.trial).toBeNull()
    } finally {
      assetFixture.store.close()
    }
  })

  it('必需输出要全部声明为必需：少一个、或把它声明成可选，都指出是哪一项', () => {
    const omitted = check(
      { source: { from: 'literal', value: LITERAL }, limit: { from: 'literal', value: 7 } },
      [text('report')]
    )
    expect(omitted.issues).toEqual([{
      code: CODES.WORKFLOW_OUTPUT_MISMATCH,
      field: 'execution.expectedOutputs',
      reason: 'Kit「two-port@1.0.0」要求必需输出「facts」，任务没有声明它',
      resolution: expect.stringContaining('facts')
    }])
    expect(omitted.trial).toBeNull()

    const optional = check(
      { source: { from: 'literal', value: LITERAL }, limit: { from: 'literal', value: 7 } },
      [text('report'), text('facts', false)]
    )
    expect(optional.issues).toEqual([{
      code: CODES.WORKFLOW_OUTPUT_MISMATCH,
      field: 'execution.expectedOutputs',
      reason: 'Kit「two-port@1.0.0」要求必需输出「facts」，任务把它声明成了可选',
      resolution: expect.stringContaining('声明为必需')
    }])
    expect(optional.trial).toBeNull()

    // 反过来：Kit 不保证的输出不能被任务声明成必需
    const optionalKitOutput = buildKitCatalog([{
      kit: { ...twoPortKit(), acceptance: { required: ['report'], mustPass: [] } },
      source: 'test'
    }])
    const fixture = setup()
    try {
      const parsed = parseProposedExecution({
        mode: 'builtin', executorId: 'workflow_kit', inputArtifactIds: [],
        expectedOutputs: [text('report'), text('facts')],
        workflow: {
          method: { source: 'kit', kitId: 'two-port', version: '1.0.0' },
          bindings: { source: { from: 'literal', value: LITERAL }, limit: { from: 'literal', value: 7 } },
          selectionReason: '测试'
        }
      }, { skillIds: [] })
      if ('error' in parsed) throw new Error(parsed.error)
      const overclaimed = checkWorkflowPlanItem({ store: fixture.store, projectId: fixture.projectId, execution: parsed.execution, catalog: optionalKitOutput })
      expect(overclaimed.issues.map(({ reason }) => reason)).toEqual([
        expect.stringContaining('「facts」不是 Kit「two-port@1.0.0」保证的必需输出')
      ])
      expect(overclaimed.trial).toBeNull()
    } finally {
      fixture.store.close()
    }

    const wrongKind = check(
      { source: { from: 'literal', value: LITERAL }, limit: { from: 'literal', value: 7 } },
      [text('report'), { key: 'facts', kind: 'structured_data', required: true, acceptanceCriteria: [] }]
    )
    expect(wrongKind.issues.map(({ reason }) => reason)).toEqual([
      expect.stringContaining('是 Kit 的 string 端口，任务声明的种类是 structured_data，应为 text')
    ])

    // 必需输出都声明了，但多声明了一个 Kit 没有的输出：同样拒绝，并指出是哪一项
    const extra = check(
      { source: { from: 'literal', value: LITERAL }, limit: { from: 'literal', value: 7 } },
      [text('report'), text('facts'), text('appendix')]
    )
    expect(extra.issues.map(({ code, reason }) => [code, reason])).toEqual([
      [CODES.WORKFLOW_OUTPUT_MISMATCH, '输出「appendix」不是 Kit「two-port@1.0.0」的输出']
    ])
    expect(extra.trial).toBeNull()
  })

  it('绑定了 Kit 没有的输入端口：拒绝并指出端口名，不留任务', () => {
    enablePlanning()
    const fixture = setup()
    try {
      const before = footprint(fixture.store)
      let caught: unknown
      try {
        previewOf(fixture, [kitItem({
          execution: kitExecution({ workflow: kitWorkflow({
            bindings: { source: { from: 'literal', value: LITERAL }, headline: { from: 'literal', value: '多余的端口' } }
          }) })
        })])
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(PlanInputError)
      expect((caught as PlanInputError).issues.map(({ code, field, reason }) => [code, field, reason])).toEqual([[
        CODES.WORKFLOW_BINDING_INVALID,
        'execution.workflow.bindings.headline',
        'Kit「research-report@1.0.0」没有输入端口「headline」'
      ]])
      expect(footprint(fixture.store)).toEqual(before)
    } finally {
      fixture.store.close()
    }
  })
})

describe('MW03 · 用户明确指定 Kit 或普通任务：各走各的，不无声切换', () => {
  it('同一份提案里工作流任务保持工作流、普通任务保持普通；宿主不做任何转换', () => {
    enablePlanning()
    const fixture = setup()
    try {
      const preview = previewOf(fixture, [
        kitItem({ key: 'kit' }),
        baseItem({ key: 'plain', title: '普通整理任务' })
      ])
      expect(preview.items.map(({ execution }) => execution?.executorId)).toEqual(['workflow_kit', 'generic_agent'])
      expect(preview.items[0]!.workflowTrial?.kitId).toBe('research-report')
      expect(preview.items[1]!.workflowTrial).toBeUndefined()
      expect(preview.items[1]!.execution?.executorId).not.toBe('workflow_kit')
    } finally {
      fixture.store.close()
    }
  })

  it('Kit 不可用时整项被拒并说明原因，不会被换成普通任务', async () => {
    enablePlanning()
    const fixture = setup()
    const { store, projectId } = fixture
    try {
      const before = footprint(store)
      const codes = await submitThrough('manager', fixture, [kitItem({
        execution: kitExecution({ workflow: kitWorkflow({ method: { source: 'kit', kitId: 'ghost', version: '1.0.0' } }) })
      })])
      expect(codes).toEqual([CODES.WORKFLOW_KIT_UNKNOWN])
      expect(footprint(store)).toEqual(before)
      expect(store.listTasks(projectId).some(({ execution }) => execution?.executorId === 'generic_agent')).toBe(true)
    } finally {
      store.close()
    }
  })

  it('规划能力表写明规则：未启用时不要选、明确要普通任务时不要选、Kit 不可用时如实说明', () => {
    enablePlanning()
    const capability = plannerExecutionCapabilities().find(({ executorId }) => executorId === 'workflow_kit')!
    expect(capability.runtimeConstraints.join('\n')).toContain('用户明确要求普通任务时不要选 Kit')
    expect(capability.runtimeConstraints.join('\n')).toContain('不要自行换成普通任务')
    expect(capability.workflowKits).toMatchObject({
      enabled: true,
      kits: [
        ...['1.0.0', '2.0.0', '2.1.0', '2.2.0'].map((version) => ({
          id: 'article-production', version, inputs: { sourceMaterial: 'string', sourceEvidence: 'string' },
          requiredOutputs: ['articleCandidate', 'sourceReview', 'reviewPassed'], available: true
        })),
        { id: 'research-report', version: '1.0.0', inputs: { source: 'string' }, requiredOutputs: ['report'], available: true }
      ]
    })

    process.env[WORKFLOW_KIT_PLANNING_ENV] = '0'
    expect(workflowKitCatalogListing()).toEqual({ enabled: false, kits: [] })
  })

  it('目录摘要只含 Kit 自身的描述：开关打开时 Manager 上下文列出它，但不带项目数据或凭据', () => {
    enablePlanning()
    const fixture = setup()
    try {
      // 一串只出现在项目材料里的假标记：目录摘要只描述 Kit，不应带出任何项目内容
      const privateMarker = 'PROJECT-ONLY-MARKER-7f3a9c'
      createTextAsset(fixture.store, fixture.projectId, `材料里有一串不该外泄的字符：${privateMarker}`)
      const text = renderManagementContextAsText(buildManagementContext(fixture.store, fixture.projectId))
      expect(text).toContain('research-report@1.0.0')
      expect(text).toContain('输入 source:string')
      expect(text).not.toContain(privateMarker)
    } finally {
      fixture.store.close()
    }
  })
})

describe('MW04 · 改了输入、版本或 Kit 内容后旧试算不再成立；原样重试结果不变', () => {
  function trialOf(fixture: Fixture, execution: TaskExecution) {
    const checked = checkWorkflowPlanItem({ store: fixture.store, projectId: fixture.projectId, execution })
    if (!checked.trial) throw new Error(checked.issues.map(({ reason }) => reason).join('；'))
    return checked.trial
  }

  function executionWith(fixture: Fixture, value: string): TaskExecution {
    const parsed = parseProposedExecution(kitExecution({ workflow: kitWorkflow({ bindings: { source: { from: 'literal', value } } }) }), { skillIds: [] })
    if ('error' in parsed) throw new Error(parsed.error)
    return parsed.execution
  }

  it('同一输入两次试算得到同一个 planHash 与条目标识；输入变了两者都变', () => {
    enablePlanning()
    const fixture = setup()
    try {
      const first = trialOf(fixture, executionWith(fixture, LITERAL))
      const again = trialOf(fixture, executionWith(fixture, LITERAL))
      expect(again).toEqual(first)

      const changed = trialOf(fixture, executionWith(fixture, '材料 B：另一个样本，结论不同。'))
      expect(changed.planHash).not.toBe(first.planHash)
      expect(changed.items[0]?.itemId).not.toBe(first.items[0]?.itemId)
      // Kit 没变：模板段相同，变的只是输入段
      expect(changed.contentHash).toBe(first.contentHash)
    } finally {
      fixture.store.close()
    }
  })

  it('确认摘要与启动前重算用的是同源的原语：旧确认遇到新输入、新模板都判失配并指出变化的是哪一段', () => {
    enablePlanning()
    const fixture = setup()
    try {
      const lookup = builtinKitCatalog().lookup('research-report', '1.0.0')
      if (lookup.status !== 'ok') throw new Error(lookup.reason)
      const compiled = compileKit(lookup.kit)
      if (!compiled.ok) throw new Error('内置 Kit 应能编译')

      const execution = executionWith(fixture, LITERAL)
      const itemId = workflowTaskItemId(lookup.kit, execution.workflow!.bindings)
      const approved = confirmTrial(planRun({ plan: compiled.plan, items: [{ itemId, input: { source: LITERAL } }] }))

      // 原样重试：输入、模板都没变 → 旧确认仍然成立
      const sameAgain = planRun({ plan: compiled.plan, items: [{ itemId, input: { source: LITERAL } }] })
      expect(verifyPlanHash(approved, sameAgain)).toEqual({ ok: true, planHash: approved.planHash })

      // 输入变了
      const otherItemId = workflowTaskItemId(lookup.kit, { source: { from: 'literal', value: '改过的材料' } })
      const reinput = planRun({ plan: compiled.plan, items: [{ itemId: otherItemId, input: { source: '改过的材料' } }] })
      const inputDrift = verifyPlanHash(approved, reinput)
      expect(inputDrift).toMatchObject({ ok: false, section: 'inputs' })

      // 模板内容变了（哪怕版本号没变）
      const edited = compileKit({ ...lookup.kit, description: '改过的模板' })
      if (!edited.ok) throw new Error('改过的模板应能编译')
      const retemplated = planRun({ plan: edited.plan, items: [{ itemId, input: { source: LITERAL } }] })
      expect(verifyPlanHash(approved, retemplated)).toMatchObject({ ok: false, section: 'template' })
    } finally {
      fixture.store.close()
    }
  })

  it('预览之后开关关闭：确认整单被拒，一个任务都不建；同一份预览原样确认两次只建一次', () => {
    enablePlanning()
    const fixture = setup()
    const { store, projectId } = fixture
    try {
      const preview = previewOf(fixture, [kitItem()])
      const before = footprint(store)
      process.env[WORKFLOW_KIT_PLANNING_ENV] = '0'
      let caught: unknown
      try {
        confirmPlan(store, { previewToken: preview.previewToken, projectId })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(PlanConfirmError)
      expect((caught as PlanConfirmError).issues.map(({ code }) => code)).toEqual([CODES.WORKFLOW_KIT_DISABLED])
      expect(footprint(store)).toEqual(before)

      enablePlanning()
      confirmPlan(store, { previewToken: preview.previewToken, projectId })
      const afterFirst = footprint(store)
      confirmPlan(store, { previewToken: preview.previewToken, projectId })
      expect(footprint(store)).toEqual(afterFirst)
      expect(store.listTasks(projectId).filter(({ execution }) => execution?.executorId === 'workflow_kit')).toHaveLength(1)
    } finally {
      store.close()
    }
  })
})

describe('MW18 · 关闭开关后：禁止新图启动，已有任务仍可读可处理', () => {
  it('通用执行器在创建任何 Run 之前拒绝工作流任务：零 Agent Run、任务仍是 todo、不改交通用 Agent', async () => {
    const fixture = setup()
    const { store } = fixture
    try {
      const task = seedWorkflowTask(fixture)
      const before = footprint(store)
      process.env[WORKFLOW_KIT_PLANNING_ENV] = '0'
      let message = ''
      try {
        await runTaskExecutor({ store, guardrails: new GuardrailEngine(store, getToolSpec), dataDir: tempDir, taskId: task.id })
      } catch (error) {
        message = (error as Error).message
      }
      expect(message).toContain('只能由 Project Loop 的工作流启动路径启动')
      expect(message).toContain('research-report@1.0.0')
      expect(footprint(store)).toEqual(before)
      expect(store.getTask(task.id)?.status).toBe('todo')
      expect(store.listAgentRuns(task.id)).toHaveLength(0)

      // 启动开关打开时也一样：通用执行器永远不接手工作流任务，启动只走 Project Loop 的工作流启动路径
      enablePlanning()
      await expect(runTaskExecutor({
        store, guardrails: new GuardrailEngine(store, getToolSpec), dataDir: tempDir, taskId: task.id
      })).rejects.toThrow('只能由 Project Loop 的工作流启动路径启动')
      expect(footprint(store)).toEqual(before)
    } finally {
      store.close()
    }
  })

  it('项目循环：宿主没有装配 Workflow 依赖时不启动工作流任务，只发一张说明卡且不重复；普通任务照常认领；Run 仍为零', async () => {
    const fixture = setup()
    const { store, projectId } = fixture
    try {
      const workflowTask = seedWorkflowTask(fixture)
      const plainExecution = parseProposedExecution(genericExecution(), { skillIds: [] })
      if ('error' in plainExecution) throw new Error(plainExecution.error)
      const plain = store.createTask({
        projectId, title: '普通待办', taskType: 'research', agentRole: 'research', execution: plainExecution.execution
      })
      expect(automaticRunAllowed(store, plain)).toBe(true)

      // 调度器只在可自动执行的普通任务里挑（这里还有种子计划的一项待办），永远不会把工作流任务交出去
      const picked = pickReadyTask(store, projectId)
      expect(picked).not.toBeNull()
      expect(picked?.id).not.toBe(workflowTask.id)
      expect(canAutoExecute(picked!)).toBe(true)
      for (const task of store.listTasks(projectId)) {
        if (task.id === workflowTask.id || task.status !== 'todo') continue
        store.transitionTask({ taskId: task.id, toStatus: 'cancelled', actor: 'bot', reason: '测试：普通任务已处理' })
      }
      // 普通任务都不再待办后只剩工作流任务：调度器宁可空手，也不认领它
      expect(pickReadyTask(store, projectId)).toBeNull()
      expect(automaticRunAllowed(store, workflowTask)).toBe(false)

      let runnerCalls = 0
      const ctx = {
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        projectId,
        runTask: async () => {
          runnerCalls += 1
          throw new Error('工作流任务不应被通用执行器认领')
        },
        isCancelled: () => false,
        failureCounts: new Map<string, number>()
      }
      const first = await runWorkflowLoop(ctx)
      expect(first).toMatchObject({ waitingOnHuman: true, completedCount: 0 })
      const cards = store.listBotMessages(projectId).filter(({ kind, taskId }) => kind === 'needs_you' && taskId === workflowTask.id)
      expect(cards).toHaveLength(1)
      expect(cards[0]!.text).toContain('工作流没有启动')
      expect(cards[0]!.text).toContain('宿主没有装配')
      // 第二轮：同一张提示卡不再重复发
      await runWorkflowLoop(ctx)
      expect(store.listBotMessages(projectId).filter(({ kind, taskId }) => kind === 'needs_you' && taskId === workflowTask.id))
        .toHaveLength(1)
      expect(runnerCalls).toBe(0)
      expect(store.getTask(workflowTask.id)?.status).toBe('todo')
      const counts = footprint(store)
      expect(counts.agentRuns).toBe(0)
      expect(counts.workflowRuns).toBe(0)
      expect(counts.reservations).toBe(0)
    } finally {
      store.close()
    }
  })
})
