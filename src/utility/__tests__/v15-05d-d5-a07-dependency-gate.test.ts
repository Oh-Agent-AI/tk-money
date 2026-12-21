import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CreateTaskInput, Task, TaskStatus } from '../../shared/contracts'
import { genericDocumentExecution, parseProposedExecution } from '../../shared/execution'
import { applyBotAction } from '../bot/actions'
import { evaluateDependency } from '../bot/dependency-gate'
import { computeWorkOrderCoverage } from '../work-order-coverage'
import { buildAction } from '../bot/messages'
import { bindUpstreamArtifact, pickReadyTask, pickWorkflowStartTask, skipCancelledBranches } from '../bot/task-selection'
import { AdeStore } from '../db/store'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'

let store: AdeStore
let projectId: string
let tempDir: string

beforeEach(() => {
  store = new AdeStore(':memory:')
  projectId = store.createProject({ name: 'D5 A07', category: 'SaaS' }).id
  tempDir = mkdtempSync(join(tmpdir(), 'ade-d5-a07-'))
  store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex', projectId })
})

afterEach(() => {
  store.close()
  rmSync(tempDir, { recursive: true, force: true })
})

function makeTask(
  title: string,
  status: TaskStatus = 'todo',
  overrides: Partial<CreateTaskInput> = {}
): Task {
  const task = store.createTask({
    projectId,
    title,
    taskType: 'general',
    agentRole: 'creative',
    ...overrides
  })
  if (status !== 'todo') {
    store.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, task.id)
  }
  return store.getTask(task.id)!
}

function setStatus(taskId: string, status: TaskStatus): void {
  store.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, taskId)
}

function attachDocument(task: Task): string {
  const filePath = join(tempDir, `${task.id}.txt`)
  writeFileSync(filePath, task.title)
  const asset = store.createAsset({
    projectId,
    taskId: task.id,
    kind: 'document',
    filePath,
    sha256: `sha-${task.id}`,
    verificationStatus: 'verified'
  })
  store.updateTask({ taskId: task.id, targetArtifactId: asset.id })
  return asset.id
}

function relate(task: Task, ...upstreams: Task[]): void {
  store.replaceTaskDependencies({
    projectId,
    taskId: task.id,
    dependencies: upstreams.map((upstream) => ({ upstreamTaskId: upstream.id, sourceMask: 1 }))
  })
}

function workflowExecution() {
  const parsed = parseProposedExecution({
    mode: 'builtin',
    executorId: 'workflow_kit',
    inputArtifactIds: [],
    expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
    workflow: {
      method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
      bindings: { source: { from: 'literal', value: 'A07 测试材料，长度足以通过契约校验。' } },
      selectionReason: 'A07 验证 Workflow 选卡与依赖门禁一致'
    }
  }, { skillIds: [] })
  if ('error' in parsed) throw new Error(parsed.error)
  return parsed.execution
}

describe('D5 A1 / A07 多上游依赖放行与取消', () => {
  it('一个上游失败时只阻塞汇合卡，平行普通卡可运行；重试会重查全部上游输入', async () => {
    const failed = makeTask('A：失败上游', 'failed')
    const done = makeTask('B：已完成上游', 'done')
    const doneAssetId = attachDocument(done)
    const downstream = makeTask('C：等待 A 和 B')
    const unrelated = makeTask('U：平行无关卡', 'todo', { agentRole: 'research' })
    relate(downstream, failed, done)

    const blocked = evaluateDependency(store, downstream)
    expect(blocked.satisfied).toBe(false)
    expect(blocked.blockedReason).toBe('等待上游任务完成')
    expect(blocked.detail).toContain('A：失败上游')
    expect(blocked.blockers.map((blocker) => blocker.upstreamTaskId)).toEqual([failed.id])
    const attempted = await runTaskExecutor({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: tempDir,
      taskId: downstream.id
    })
    if (!('run' in attempted)) throw new Error('普通任务应返回 AgentRun')
    expect(attempted.task.status).toBe('needs_you')
    expect(attempted.run.status).toBe('failed')
    expect(attempted.run.errorMessage).toContain('A：失败上游')
    expect(store.listAgentRuns(downstream.id).some((run) => run.status === 'running')).toBe(false)
    setStatus(downstream.id, 'todo')
    expect(pickReadyTask(store, projectId)?.id).toBe(unrelated.id)
    expect(skipCancelledBranches(store, projectId)).toEqual([])
    expect(store.getTask(downstream.id)?.status).toBe('todo')

    setStatus(unrelated.id, 'done')
    expect(pickReadyTask(store, projectId)).toBeNull()
    setStatus(failed.id, 'done')
    expect(evaluateDependency(store, store.getTask(downstream.id)!).satisfied).toBe(true)
    expect(pickReadyTask(store, projectId)?.id).toBe(downstream.id)

    store.db.prepare("UPDATE assets SET verification_status = 'unplayable' WHERE id = ?").run(doneAssetId)
    const rechecked = evaluateDependency(store, store.getTask(downstream.id)!)
    expect(rechecked.satisfied).toBe(false)
    expect(rechecked.detail).toContain(doneAssetId)
    expect(rechecked.blockers.map((blocker) => blocker.upstreamTaskId)).toEqual([done.id])
    expect(pickReadyTask(store, projectId)).toBeNull()
  })

  it('一个上游取消、另一个完成时提示改计划，不把缺一项变成整卡或无关分支取消', () => {
    const cancelled = makeTask('A：取消上游', 'cancelled')
    const done = makeTask('B：完成上游', 'done')
    const downstream = makeTask('C：多前置汇合', 'todo', { parentTaskId: cancelled.id })
    const unrelated = makeTask('U：无关分支', 'todo', { agentRole: 'research' })
    relate(downstream, cancelled, done)

    const decision = evaluateDependency(store, downstream)
    expect(decision.satisfied).toBe(false)
    expect(decision.detail).toContain('修改计划')
    expect(decision.detail).toContain('不会自动取消')
    expect(skipCancelledBranches(store, projectId)).toEqual([])
    expect(store.getTask(downstream.id)?.status).toBe('todo')
    expect(store.getTask(unrelated.id)?.status).toBe('todo')
    expect(pickReadyTask(store, projectId)?.id).toBe(unrelated.id)
  })

  it('cancel_task 与递归跳过分清单关系旧链和多前置汇合，且不取消无关分支', async () => {
    const root = makeTask('A：人工取消根卡')
    const other = makeTask('B：另一前置', 'done')
    const multi = makeTask('C：多前置下游', 'todo', { parentTaskId: root.id })
    const legacySingle = makeTask('D：迁移后的单前置旧链', 'todo', { parentTaskId: root.id })
    const unrelated = makeTask('U：无关分支', 'todo', { agentRole: 'research' })
    relate(multi, root, other)
    relate(legacySingle, root)
    const starts: string[] = []
    const message = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'needs_you',
      text: '取消测试',
      taskId: root.id,
      actions: [buildAction({ type: 'cancel_task', label: '取消', taskId: root.id })]
    })

    await applyBotAction({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: tempDir,
      runTask: async () => { throw new Error('不应派工') },
      startWorkflow: (id) => { starts.push(id) },
      resetTaskFailures: () => undefined
    }, { projectId, message, action: message.actions[0] })

    expect(store.getTask(root.id)?.status).toBe('cancelled')
    expect(store.getTask(legacySingle.id)?.status).toBe('cancelled')
    expect(store.getTask(multi.id)?.status).toBe('todo')
    expect(store.getTask(unrelated.id)?.status).toBe('todo')
    expect(skipCancelledBranches(store, projectId).map((task) => task.id)).toEqual([])
    expect(store.getTask(multi.id)?.status).toBe('todo')
    expect(starts).toEqual([projectId])
  })

  it('关系新增或替换后，同一任务的空 parentTaskId 哨兵不能放行新上游', () => {
    const done = makeTask('A：原上游', 'done')
    const failed = makeTask('B：补丁新增上游', 'failed')
    const downstream = makeTask('C：运行中改边')
    relate(downstream, done)
    store.db.prepare('UPDATE tasks SET parent_task_id = NULL WHERE id = ?').run(downstream.id)
    expect(evaluateDependency(store, store.getTask(downstream.id)!).satisfied).toBe(true)

    relate(downstream, done, failed)
    store.db.prepare('UPDATE tasks SET parent_task_id = NULL WHERE id = ?').run(downstream.id)
    const added = evaluateDependency(store, store.getTask(downstream.id)!)
    expect(added.satisfied).toBe(false)
    expect(added.blockers.map((blocker) => blocker.upstreamTaskId)).toEqual([failed.id])

    relate(downstream, failed)
    store.db.prepare('UPDATE tasks SET parent_task_id = NULL WHERE id = ?').run(downstream.id)
    const replaced = evaluateDependency(store, store.getTask(downstream.id)!)
    expect(replaced.satisfied).toBe(false)
    expect(replaced.detail).toContain('B：补丁新增上游')
  })

  it('聚合全部资产阻塞项并保留首条原因，多前置不使用旧单父 targetArtifactId 判等', () => {
    const first = makeTask('A：第一资产', 'done')
    const second = makeTask('B：第二资产', 'done')
    const firstAssetId = attachDocument(first)
    const secondAssetId = attachDocument(second)
    const downstream = makeTask('C：携带自己的输出目标', 'todo', {
      execution: genericDocumentExecution([])
    })
    const ownAssetId = attachDocument(downstream)
    expect(ownAssetId).not.toBe(firstAssetId)
    expect(ownAssetId).not.toBe(secondAssetId)
    relate(downstream, first, second)

    expect(evaluateDependency(store, downstream).satisfied).toBe(true)

    store.db.prepare("UPDATE assets SET verification_status = 'missing_source' WHERE id = ?").run(firstAssetId)
    store.db.prepare("UPDATE assets SET verification_status = 'unplayable' WHERE id = ?").run(secondAssetId)
    const decision = evaluateDependency(store, store.getTask(downstream.id)!)
    expect(decision.satisfied).toBe(false)
    expect(decision.blockers.map((blocker) => blocker.upstreamTaskId)).toEqual([first.id, second.id])
    expect(decision.blockedReason).toBe(decision.blockers[0].blockedReason)
    expect(decision.detail).toBe(decision.blockers[0].detail)
    expect(decision.blockers[0].detail).toContain(firstAssetId)
    expect(decision.blockers[1].detail).toContain(secondAssetId)
  })

  it('Workflow 选卡使用同一多上游结果，缺一项时不选汇合卡', () => {
    const failed = makeTask('A：失败上游', 'failed')
    const done = makeTask('B：完成上游', 'done')
    const downstream = makeTask('C：Workflow 汇合', 'todo', { execution: workflowExecution() })
    const unrelated = makeTask('U：无关 Workflow', 'todo', {
      agentRole: 'research',
      execution: workflowExecution()
    })
    relate(downstream, failed, done)

    expect(pickWorkflowStartTask(store, projectId)?.id).toBe(unrelated.id)
    setStatus(unrelated.id, 'done')
    expect(pickWorkflowStartTask(store, projectId)).toBeNull()
    setStatus(failed.id, 'done')
    expect(pickWorkflowStartTask(store, projectId)?.id).toBe(downstream.id)
  })

  it('多上游中的 Workflow 仍必须有真实成功交付，不能因另一普通上游完成而放行', () => {
    const workflow = makeTask('A：异常写成 done 的 Workflow', 'done', {
      agentRole: 'research',
      execution: workflowExecution()
    })
    const done = makeTask('B：普通完成上游', 'done')
    const downstream = makeTask('C：依赖工作流与普通卡')
    relate(downstream, workflow, done)

    const decision = evaluateDependency(store, downstream)
    expect(decision.satisfied).toBe(false)
    expect(decision.blockers.map((blocker) => blocker.upstreamTaskId)).toEqual([workflow.id])
    expect(decision.detail).toContain('Workflow 尚未执行')
  })
})


describe('D5 A1 · 工单多前置投影', () => {
  it('完整上游集合进入可用性计算：缺一个待办上游就等待，不因兼容 parent 为空而 ready', () => {
    const report = computeWorkOrderCoverage({
      orderId: 'order-multi',
      projectId: 'project-multi',
      baselineVersion: 1,
      criteria: [],
      taskLinks: [],
      evidence: [],
      now: '2026-12-21T00:00:00.000Z',
      tasks: [
        { id: 'done-a', projectId: 'project-multi', title: '已完成 A', status: 'done', parentTaskId: null },
        { id: 'pending-x', projectId: 'project-multi', title: '未完成 X', status: 'todo', parentTaskId: null },
        {
          id: 'join-c',
          projectId: 'project-multi',
          title: '汇合 C',
          status: 'todo',
          parentTaskId: null,
          dependsOnTaskIds: ['done-a', 'pending-x'],
          dependencyCount: 2
        }
      ]
    })
    expect(report.readyTaskIds).not.toContain('join-c')
    expect(report.waitingTaskIds).toContain('join-c')
    expect(report.taskAvailability.find((entry) => entry.taskId === 'join-c')).toMatchObject({
      dependsOnTaskIds: ['done-a', 'pending-x'],
      waitingOnTaskIds: ['pending-x']
    })
  })
})


describe('D5 A1 · 多前置发布产物绑定', () => {
  it('不遍历 self 或任选首条上游；未显式绑定组合产物时保持未绑定', () => {
    const first = makeTask('有产物的上游', 'todo')
    attachDocument(first)
    store.transitionTask({ taskId: first.id, toStatus: 'done', actor: 'user' })
    const second = makeTask('第二上游', 'done')
    const gate = makeTask('多前置发布卡', 'todo', {
      taskType: 'publish',
      agentRole: 'channel_tiktok',
      dependsOnTaskIds: [first.id, second.id]
    })
    expect(gate.parentTaskId).toBe(gate.id)

    bindUpstreamArtifact(store, gate)
    expect(store.getTask(gate.id)?.targetArtifactId).toBeNull()
  })
})
