/**
 * 05D D1 · D1-01：工作流还没执行，任务不能被签收，也不能向下游放行。
 *
 * 第三方审核（2026-12-20）发现：D1 允许确认 `executorId=workflow_kit` 的任务，但在 D2 把启动接进来之前
 * 不会有任何 Workflow 运行；签收闸门把「零运行」一律当成普通任务放行，`general` 类型的工作流任务
 * 既能直接完成也能人工验收，下游依赖随之被放行——而实际上零运行、零产物。
 *
 * 规则（05D 规格 §4.2「succeeded：先落真实资产并生成候选，再进入 review；成功只证明图完成」、§3.2
 * 「未配置真实 Runtime 时允许静态试算，执行应阻塞」）：任务自己的执行契约声明了工作流，就必须有
 * 一次成功的运行和真实的交付证据，四条能把任务变成 done 的路径（状态流转、人工验收、原始状态写入、
 * 发布登记）与下游依赖都按这一条判定；这与规划开关无关——关掉开关后历史 Kit 任务同样不能空签收。
 * 普通任务保持原行为。
 *
 * 05D D3 复审修正 D3-03 之后，「真实产物已登记」只有一种形态：运行的输出落了库，候选从运行交付表登记
 * （persistWorkflowItemOutputs → registerWorkflowDeliverables）。任务名下按输出键挂一份资产不再算数——
 * 没有运行交付记录的运行不能签收，也不拿同名旧资产顶替。本文件里原先按旧判据摆出来的对照，都改成了新形态。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Asset, Task, TaskType } from '../../shared/contracts'
import { parseProposedExecution } from '../../shared/execution'
import { assembleContentPackage } from '../acceptance/assemble-content-package'
import {
  linkWorkflowItemOutputAsset,
  persistWorkflowItemOutputs,
  registerWorkflowRun,
  updateWorkflowItemState
} from '../db/workflow-runs'
import { workflowAcceptanceRejectionReason } from '../db/task-lifecycle'
import { AdeStore } from '../db/store'
import { registerWorkflowDeliverables } from '../executor/workflow-deliverables'
import { canonicalJson, digestOf } from '../workflow/canonical'
import { evaluateDependency } from '../bot/dependency-gate'
import { WORKFLOW_KIT_PLANNING_ENV } from '../coordinator/workflow-kit-policy'
import { builtinKitCatalog } from '../kits'
import { compileKit } from '../workflow/compile'
import type { ConfirmedPlan, RunItemSpec } from '../workflow/confirmation'

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-05d-d1-01-'))
})

afterEach(() => {
  delete process.env[WORKFLOW_KIT_PLANNING_ENV]
  rmSync(tempDir, { recursive: true, force: true })
})

function workflowExecution() {
  const parsed = parseProposedExecution({
    mode: 'builtin',
    executorId: 'workflow_kit',
    inputArtifactIds: [],
    expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
    workflow: {
      method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
      bindings: { source: { from: 'literal', value: SOURCE } },
      selectionReason: '用户明确要求复用双步骤简报流程'
    }
  }, { skillIds: [] })
  if ('error' in parsed) throw new Error(parsed.error)
  return parsed.execution
}

function setup(): AdeStore {
  const store = new AdeStore(':memory:')
  store.createProject({ name: '05D D1-01', category: 'SaaS' })
  return store
}

function projectIdOf(store: AdeStore): string {
  return store.listProjects()[0]!.id
}

/** 一项已确认的工作流任务：开关打开期间经计划确认建出来的，此时不会有任何运行。 */
function createWorkflowTask(store: AdeStore, taskType: TaskType = 'general', title = '工作流简报'): Task {
  return store.createTask({
    projectId: projectIdOf(store),
    title,
    taskType,
    agentRole: 'research',
    execution: workflowExecution()
  })
}

function createPlainTask(store: AdeStore, overrides: Partial<Parameters<AdeStore['createTask']>[0]> = {}): Task {
  return store.createTask({
    projectId: projectIdOf(store),
    title: '普通任务',
    taskType: 'general',
    agentRole: 'coordinator',
    ...overrides
  })
}

const SOURCE = '材料 A 第 1 页：样本组共 20 人。'
const REPORT = '简报：「样本组共 20 人」，出处见材料 A 第 1 页。'

/** 一份落库的输出行（与 D3 交付登记用例同一份数据）。 */
function reportRow(outputKey = 'report', content = REPORT) {
  return {
    outputKey,
    portSchema: 'string',
    sha256: digestOf(content),
    byteLength: canonicalJson(content).length,
    valueJson: canonicalJson(content)
  }
}

/**
 * 让一次成功的运行真正登记交付（D3 的形态）：输出落库，再从落库输出登记文件与资产。
 * 返回登记出来的候选；只落库不登记时传 register: false。
 */
function deliverReport(
  store: AdeStore,
  task: Task,
  runId: string,
  options: { register?: boolean; itemId?: string; outputKey?: string } = {}
): void {
  const itemId = options.itemId ?? 'item-1'
  persistWorkflowItemOutputs(store, runId, 1, itemId, [reportRow(options.outputKey)])
  if (options.register === false) return
  const outcome = registerWorkflowDeliverables(store, store.getTask(task.id)!, store.getWorkflowRun(runId)!, {
    dataDir: tempDir
  })
  if (!outcome.ok) throw new Error(outcome.reason ?? '登记失败')
}

/** 给一项任务挂一份可读的文本产物。05D D3 复审修正 D3-03 之后这不再算真实交付：没有运行交付行的资产不参与签收。 */
function attachText(store: AdeStore, task: Task, content: string, outputKey = 'report'): Asset {
  const path = join(tempDir, `${task.id}-${Math.random().toString(36).slice(2)}.txt`)
  writeFileSync(path, content, 'utf-8')
  return store.createAsset({
    projectId: task.projectId,
    kind: 'text',
    taskId: task.id,
    filePath: path,
    sha256: createHash('sha256').update(content).digest('hex'),
    metadataJson: JSON.stringify({ outputKey })
  })
}

/** 业务表的行数：证明被拒绝的签收没有留下任何写入。 */
function footprint(store: AdeStore): Record<string, number> {
  const count = (table: string): number =>
    (store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
  return {
    assets: count('assets'),
    agentRuns: count('agent_runs'),
    workflowRuns: count('workflow_runs'),
    workflowItems: count('workflow_items'),
    reservations: count('production_cost_reservations'),
    shares: count('collab_artifact_shares')
  }
}

/** 登记一次 succeeded 的运行并给任务挂上它的产物——D2 / D3 接入后的真实形态。 */
function registerSucceededRun(store: AdeStore, task: Task, itemIds: readonly string[] = ['item-1']): string {
  const lookup = builtinKitCatalog().lookup('research-report', '1.0.0')
  if (lookup.status !== 'ok') throw new Error(lookup.reason)
  const compiled = compileKit(lookup.kit)
  if (!compiled.ok) throw new Error('内置 Kit 应能编译')
  const kit = compiled.plan.kit
  const runId = `${task.projectId}:research-report:${task.id}:start-1`
  const items: RunItemSpec[] = itemIds.map((itemId) => ({ itemId, input: { source: SOURCE } }))
  const registered = registerWorkflowRun(store, {
    id: runId,
    projectId: task.projectId,
    taskId: task.id,
    requestId: `${task.id}:start-1`,
    requestDigest: `digest-${task.id}`,
    kitId: kit.id,
    kitVersion: kit.version,
    planHash: 'd1-01-plan-hash',
    revision: 1,
    leaseOwner: 'd1-01-test',
    kit,
    items,
    confirmed: { planHash: 'd1-01-plan-hash' } as unknown as ConfirmedPlan,
    goal: 'D1-01 用例'
  })
  if (!registered.ok) throw new Error('运行登记应当成功')
  for (const item of store.listWorkflowItems(runId)) {
    updateWorkflowItemState(store, runId, item.itemId, 'completed' as never)
  }
  return runId
}

type AcceptPath = 'direct' | 'review' | 'raw'

/**
 * 试着把任务签收掉；返回第一条被拒的原因，签收成功时返回 null。
 * 「人工验收」先提交待验收再批准：提交这一步就被拦下时原因来自提交。
 */
function attemptAccept(store: AdeStore, task: Task, path: AcceptPath): string | null {
  try {
    if (path === 'direct') {
      store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'user' })
    } else if (path === 'review') {
      store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'user' })
      store.reviewTask({ taskId: task.id, decision: 'approve', actor: 'user', feedback: '看过' })
    } else {
      store.updateTaskStatus(task.id, 'done', '直接写成完成')
    }
    return null
  } catch (error) {
    return (error as Error).message
  }
}

/** 被拦下的签收留下的审计条数（原始状态写入这条路原本就不记审计）。 */
function blockedAudits(store: AdeStore, task: Task): number {
  const row = store.db
    .prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE task_id = ? AND decision = 'blocked'")
    .get(task.id) as { n: number }
  return Number(row.n)
}

const PATHS: readonly AcceptPath[] = ['direct', 'review', 'raw']
const PATH_LABEL: Record<AcceptPath, string> = {
  direct: '直接完成',
  review: '人工验收',
  raw: '原始状态写入'
}
/** 三条路径各跑一次之后累计的审计条数：两条状态流转各记一条，原始写入不记。 */
const AUDITS_AFTER_ALL_PATHS = 2

describe('D1-01 · 工作流尚未执行的 Task 不能被签收', () => {
  for (const taskType of ['general', 'research'] as const) {
    for (const path of PATHS) {
      it(`D1-T01/T02 ${taskType} 工作流任务零运行：${PATH_LABEL[path]}被拒，留下审计，任务与业务表不变`, () => {
        const store = setup()
        try {
          const task = createWorkflowTask(store, taskType)
          const before = footprint(store)
          const reason = attemptAccept(store, task, path)
          expect(reason, path).toContain('Workflow 尚未执行')
          // 判定入口给出的是同一条原因
          expect(workflowAcceptanceRejectionReason(store, store.getTask(task.id)!)).toContain('尚未执行')
          expect(store.getTask(task.id)!.status).toBe('todo')
          expect(store.getTask(task.id)!.completedAt).toBeNull()
          expect(footprint(store)).toEqual(before)
          expect(blockedAudits(store, task)).toBe(path === 'raw' ? 0 : 1)
        } finally {
          store.close()
        }
      })
    }
  }

  it('D1-T03 零运行、零产物：下游依赖不满足，原因指出上游还没有工作流运行', () => {
    const store = setup()
    try {
      const upstream = createWorkflowTask(store, 'general', 'A：工作流生成简报')
      const downstream = createPlainTask(store, {
        title: 'B：根据简报制定策略',
        parentTaskId: upstream.id,
        dependsOnKey: null
      } as never)
      // 把上游硬写成 done（模拟历史异常状态或其他入口）：依赖仍然不满足
      store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(upstream.id)
      const decision = evaluateDependency(store, store.getTask(downstream.id)!)
      expect(decision.satisfied).toBe(false)
      expect(decision.blockedReason).toContain('上游')
      expect(decision.detail).toContain('工作流')
      expect(decision.detail).toContain('尚未执行')
      // 没有产物、没有运行：下游拿不到任何可读的交付
      expect(store.listTaskArtifacts(upstream.id)).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('D1-T04 关掉规划开关后，历史 Kit 任务同样不能空签收；打开时也一样', () => {
    for (const planning of ['1', undefined]) {
      if (planning) process.env[WORKFLOW_KIT_PLANNING_ENV] = planning
      else delete process.env[WORKFLOW_KIT_PLANNING_ENV]
      const store = setup()
      try {
        const task = createWorkflowTask(store, 'general')
        const before = footprint(store)
        for (const path of PATHS) {
          expect(attemptAccept(store, task, path), `${planning ?? 'off'} / ${path}`).toContain('Workflow 尚未执行')
        }
        expect(store.getTask(task.id)!.status).toBe('todo')
        expect(footprint(store)).toEqual(before)
        expect(blockedAudits(store, task)).toBe(AUDITS_AFTER_ALL_PATHS)
      } finally {
        store.close()
      }
    }
  })

  it('契约读不出来的工作流任务行同样拦住：直接看存下来的原文里写的执行器', () => {
    const store = setup()
    try {
      const task = createWorkflowTask(store, 'general')
      // 把存下来的契约改坏（只可能来自直接改库）：解析不出 execution，但原文仍声明 workflow_kit
      store.db
        .prepare("UPDATE tasks SET execution_json = '{\"mode\":\"builtin\",\"executorId\":\"workflow_kit\"}' WHERE id = ?")
        .run(task.id)
      const broken = store.getTask(task.id)!
      expect(broken.execution).toBeNull()
      expect(broken.executionContractError).not.toBeNull()
      for (const path of PATHS) {
        expect(attemptAccept(store, task, path), path).toContain('Workflow 尚未执行')
      }
      // 即使后来有了一次成功的运行和一份产物：契约读不出来就核对不了必需输出，照样不能签收
      registerSucceededRun(store, task)
      attachText(store, task, '简报正文', 'report')
      for (const path of PATHS) {
        expect(attemptAccept(store, task, path), path).toContain('执行契约读不出来')
      }
      expect(store.getTask(task.id)!.status).toBe('todo')
    } finally {
      store.close()
    }
  })

  it('D1-T05 普通 general 任务保持既有行为：三条路径都能完成，不要求工作流运行', () => {
    const store = setup()
    try {
      for (const path of PATHS) {
        const task = createPlainTask(store, { title: `普通任务：${path}` })
        expect(workflowAcceptanceRejectionReason(store, task)).toBeNull()
        expect(attemptAccept(store, task, path), path).toBeNull()
        expect(store.getTask(task.id)!.status, path).toBe('done')
      }
      // 声明了必需输出但没有声明工作流的普通任务也照旧（不能把所有 general 任务都改成必须交付文件）
      const declared = createPlainTask(store, {
        title: '普通任务：声明了输出',
        execution: {
          mode: 'human', executorId: null, runtimeBindingId: null, skillIds: [], inputArtifactIds: [],
          expectedOutputs: [{ key: 'notes', kind: 'text', required: true, acceptanceCriteria: [] }]
        }
      } as never)
      expect(() => store.transitionTask({ taskId: declared.id, toStatus: 'done', actor: 'user' })).not.toThrow()
      // 只是承载了运行、没有声明工作流的 05 实验任务：签收只看运行（AT38 原行为）
      const hosted = createPlainTask(store, { title: '05 实验任务：承载运行' })
      registerSucceededRun(store, hosted)
      expect(workflowAcceptanceRejectionReason(store, hosted)).toBeNull()
      expect(attemptAccept(store, hosted, 'direct')).toBeNull()
    } finally {
      store.close()
    }
  })

  it('D1-T06 工作流成功但还没有真实产物：仍然不能签收（成功只证明图完成）', () => {
    const store = setup()
    try {
      const task = createWorkflowTask(store, 'general')
      const runId = registerSucceededRun(store, task)
      const before = footprint(store)
      for (const path of PATHS) {
        // 运行成功了，但没有任何运行交付记录（05D D3 复审修正 D3-03）
        expect(attemptAccept(store, task, path), path).toContain('没有任何运行交付记录')
        expect(attemptAccept(store, task, path), path).toContain(runId)
      }
      // 任务名下按输出键挂一份资产也不再算数：没有运行交付行的资产不参与签收
      attachText(store, task, '简报正文', 'report')
      const withLooseAsset = footprint(store)
      for (const path of PATHS) {
        expect(attemptAccept(store, task, path), path).toContain('没有任何运行交付记录')
      }
      expect(store.getTask(task.id)!.status).toBe('todo')
      // 被拒的签收没有留下任何写入（挂上去的那份资产原样留着，没有被签收成已核验）
      expect(footprint(store)).toEqual(withLooseAsset)
      expect(store.listTaskArtifacts(task.id)[0]!.verificationStatus).not.toBe('verified')
    } finally {
      store.close()
    }
  })

  it('契约里没有必需输出的工作流任务行（只会来自直接改库）：一份真实交付都没有，同样不能签收', () => {
    const store = setup()
    try {
      const task = createWorkflowTask(store, 'general')
      registerSucceededRun(store, task)
      store.db
        .prepare('UPDATE tasks SET execution_json = ? WHERE id = ?')
        .run(JSON.stringify({
          ...workflowExecution(),
          expectedOutputs: [{ key: 'report', kind: 'text', required: false, acceptanceCriteria: [] }]
        }), task.id)
      const edited = store.getTask(task.id)!
      expect(edited.execution?.executorId).toBe('workflow_kit')
      expect(edited.executionContractError).toBeNull()
      for (const path of PATHS) {
        expect(attemptAccept(store, task, path), path).toContain('没有任何运行交付记录')
      }
      expect(store.getTask(task.id)!.status).toBe('todo')
    } finally {
      store.close()
    }
  })

  it('对照：运行成功且真实产物已登记后，按声明的必需输出走人工验收', () => {
    const store = setup()
    try {
      const task = createWorkflowTask(store, 'general')
      deliverReport(store, task, registerSucceededRun(store, task))
      expect(workflowAcceptanceRejectionReason(store, store.getTask(task.id)!)).toBeNull()
      // 工作流任务按声明的必需输出验收：必须经人工验收，不能直接完成，Manager 也不能代为验收
      expect(attemptAccept(store, task, 'direct')).toContain('人工验收')
      expect(attemptAccept(store, task, 'raw')).toContain('人工验收')
      store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'user' })
      expect(() => store.reviewTask({ taskId: task.id, decision: 'approve', actor: 'manager' }))
        .toThrow('交付产物只允许用户确认验收')
      const done = store.reviewTask({ taskId: task.id, decision: 'approve', actor: 'user', feedback: '看过' })
      expect(done.status).toBe('done')
    } finally {
      store.close()
    }
  })

  it('对照：运行成功但缺了声明的必需输出（只有别的 key 或类型不符），进不了待验收', () => {
    const store = setup()
    try {
      // 落库的只有别的输出键：声明的 report 没有结算出来
      const otherKey = createWorkflowTask(store, 'general', '缺必需输出：只有别的 key')
      deliverReport(store, otherKey, registerSucceededRun(store, otherKey), { register: false, outputKey: 'other' })
      expect(() => store.transitionTask({ taskId: otherKey.id, toStatus: 'review', actor: 'user' }))
        .toThrow(/缺少必需输出 report/)

      // 回填到 report 这一行的是类型不符的资产（只可能来自改库）：候选在，但不能用
      const wrongKind = createWorkflowTask(store, 'general', '缺必需输出：类型不符')
      const wrongRunId = registerSucceededRun(store, wrongKind)
      const path = join(tempDir, `${wrongKind.id}.md`)
      writeFileSync(path, '文档而不是文本', 'utf-8')
      const wrongAsset = store.createAsset({
        projectId: wrongKind.projectId, kind: 'document', taskId: wrongKind.id, filePath: path,
        sha256: createHash('sha256').update('文档而不是文本').digest('hex'),
        metadataJson: JSON.stringify({ outputKey: 'report' })
      })
      persistWorkflowItemOutputs(store, wrongRunId, 1, 'item-1', [reportRow()])
      linkWorkflowItemOutputAsset(store, wrongRunId, 'item-1', 'report', wrongAsset.id, wrongAsset.versionNo)
      expect(() => store.transitionTask({ taskId: wrongKind.id, toStatus: 'review', actor: 'user' }))
        .toThrow(/输出「report」的候选种类是 document/)
    } finally {
      store.close()
    }
  })

  it('只认任务自己登记的交付：把别的任务的产物绑成目标产物不算数；可选输出不强制', () => {
    const store = setup()
    try {
      // 别的任务的产物：即使绑成这个任务的目标产物，也不是它自己的交付
      const stranger = createPlainTask(store, { title: '别的任务' })
      const foreign = attachText(store, stranger, '别人家的简报', 'report')
      const task = createWorkflowTask(store, 'general', '绑了别人的产物')
      registerSucceededRun(store, task)
      store.updateTask({ taskId: task.id, targetArtifactId: foreign.id, actor: 'user' })
      // 运行没有任何运行交付记录；绑成目标产物的别人的资产不参与签收
      expect(attemptAccept(store, task, 'review')).toContain('没有任何运行交付记录')

      // 声明了必需输出 report 与可选输出 appendix：只有 report 时可以验收，可选的不强制
      const optional = createWorkflowTask(store, 'general', '带可选输出')
      const optionalRunId = registerSucceededRun(store, optional)
      store.db.prepare('UPDATE tasks SET execution_json = ? WHERE id = ?').run(JSON.stringify({
        ...workflowExecution(),
        expectedOutputs: [
          { key: 'report', kind: 'text', required: true, acceptanceCriteria: [] },
          { key: 'appendix', kind: 'text', required: false, acceptanceCriteria: [] }
        ]
      }), optional.id)
      deliverReport(store, optional, optionalRunId)
      expect(workflowAcceptanceRejectionReason(store, store.getTask(optional.id)!)).toBeNull()
      store.transitionTask({ taskId: optional.id, toStatus: 'review', actor: 'user' })
      expect(store.reviewTask({ taskId: optional.id, decision: 'approve', actor: 'user' }).status).toBe('done')
    } finally {
      store.close()
    }
  })

  it('对照：下游在运行成功且真实交付之前仍然拦住，工作流上游真正签收后才放行', () => {
    const store = setup()
    try {
      const upstream = createWorkflowTask(store, 'general', 'A：工作流生成简报')
      const downstream = createPlainTask(store, {
        title: 'B：根据简报制定策略',
        parentTaskId: upstream.id,
        dependsOnKey: null
      } as never)
      // 上游被硬写成 done 且运行成功，但还没有真实产物：下游照拦
      const runId = registerSucceededRun(store, upstream)
      store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(upstream.id)
      const blocked = evaluateDependency(store, store.getTask(downstream.id)!)
      expect(blocked.satisfied).toBe(false)
      expect(blocked.detail).toContain('没有任何运行交付记录')

      // 登记真实产物并经人工签收：下游放行
      store.db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(upstream.id)
      deliverReport(store, upstream, runId)
      store.reviewTask({ taskId: upstream.id, decision: 'approve', actor: 'user', feedback: '看过' })
      const decision = evaluateDependency(store, store.getTask(downstream.id)!)
      expect(decision.satisfied).toBe(true)
    } finally {
      store.close()
    }
  })

  it('普通 general 上游没有声明工作流时，下游依赖的判定不变', () => {
    const store = setup()
    try {
      const upstream = createPlainTask(store, { title: '普通上游' })
      const downstream = createPlainTask(store, {
        title: '普通下游', parentTaskId: upstream.id, dependsOnKey: null
      } as never)
      store.transitionTask({ taskId: upstream.id, toStatus: 'done', actor: 'user' })
      expect(evaluateDependency(store, store.getTask(downstream.id)!).satisfied).toBe(true)
    } finally {
      store.close()
    }
  })

  it('D1-T07 登记发布这条路径同样拦住：声明了工作流的发布任务零运行时不能登记发布', async () => {
    const store = setup()
    try {
      const projectId = projectIdOf(store)
      const account = store.createAccountTrack({
        projectId, name: '运营号', platform: 'x', accountKind: 'x_profile', stage: 'warmup'
      })
      const content = createPlainTask(store, { title: '待发布的文案', accountTrackId: account.id })
      const asset = await assembleContentPackage(store, tempDir, {
        taskId: content.id, type: 'text', body: '这是一条待发布的介绍。', assetIds: [],
        destinationUrl: 'https://example.com/product', hashtags: ['#发布']
      })
      store.reviewTask({ taskId: content.id, decision: 'approve' })
      const publishRecords = (): number =>
        (store.db.prepare('SELECT COUNT(*) AS n FROM publish_records').get() as { n: number }).n
      /** 走到「等待发布」：绑定的内容包已验收，发布审批已通过。返回审批通过时间。 */
      const awaitingPublish = (publish: Task): string => {
        store.updateTask({ taskId: publish.id, targetArtifactId: asset.id })
        return store.resolveApproval(store.requestPublishApproval(publish.id).id, 'approved').resolvedAt!
      }
      const registration = (publish: Task, platformContentId: string, publishedAt: string) => ({
        taskId: publish.id, accountTrackId: account.id, artifactId: asset.id,
        platformContentId, publishedUrl: `https://x.com/account/status/${platformContentId}`,
        publishedAt, evidenceRef: `平台导出记录 #${platformContentId}`, registeredBy: '运营员'
      })

      // 声明了工作流执行的发布任务（只有绕过计划校验直接建卡才会出现）：审批通过后停在「等待发布」
      const declared = store.createTask({
        projectId, title: '发布工作流产物', taskType: 'publish', agentRole: 'channel_x',
        parentTaskId: content.id, accountTrackId: account.id, execution: workflowExecution()
      })
      const declaredPublishedAt = awaitingPublish(declared)
      expect(store.getTask(declared.id)!.status).toBe('needs_you')

      expect(() => store.registerPublish(registration(declared, 'p-1', declaredPublishedAt)))
        .toThrow(/登记发布失败：.*Workflow 尚未执行/)
      expect(store.getTask(declared.id)!.status).toBe('needs_you')
      expect(publishRecords()).toBe(0)

      // 对照：没有声明工作流的普通发布任务，同样的流程照常登记并完成
      const plain = store.createTask({
        projectId, title: '发布', taskType: 'publish', agentRole: 'channel_x',
        parentTaskId: content.id, accountTrackId: account.id
      })
      const publishedAt = awaitingPublish(plain)
      expect(store.registerPublish(registration(plain, 'p-2', publishedAt)).deduplicated).toBe(false)
      expect(store.getTask(plain.id)!.status).toBe('done')
      expect(publishRecords()).toBe(1)
    } finally {
      store.close()
    }
  })
})
