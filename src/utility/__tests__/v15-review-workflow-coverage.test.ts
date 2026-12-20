/**
 * 审查 FIX-04 与 FIX-06（索引与共享审批失效）回归：
 * - 分母为冻结清单 run.items；缺行、同数量替换 ID、缺行导致落库 batchStatus=succeeded 时，
 *   详情投影绝不报「全部完成」，显示已完成 X/Y、缺少项与 ID，签收门禁同样拒绝；
 * - 重启只读投影（不传 deps / 非本地运行）同样如实显示缺失；
 * - 候选区标题随待验收 / 已签收 / 已退回状态变化；
 * - 审批确认卡按一次快照建索引，O(1) 查询不多扫 approvals；取消与停靠点变化共用失效与审计函数。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseProposedExecution } from '../../shared/execution'
import type { Approval, TaskExecution } from '../../shared/contracts'
import type { WorkflowKit } from '../../shared/workflow/kit-contract'
import {
  createWorkflowDecisionConfirmationLookup,
  invalidateMatchingWorkflowDecisionApprovals,
  workflowDecisionApprovalOfDock
} from '../bot/workflow-decision-approval'
import { AdeStore } from '../db/store'
import { workflowAcceptanceRejectionReason } from '../db/task-lifecycle'
import {
  registerWorkflowRun,
  updateWorkflowItemState
} from '../db/workflow-runs'
import { buildWorkflowTaskStatusView } from '../executor/workflow-task-view'
import { resolveApproval } from '../db/approvals'

const stores: AdeStore[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // already closed
    }
  }
})

const FIXTURE_KIT = {
  id: 'research-report',
  version: '1.0.0',
  inputs: { source: 'string' },
  steps: [],
  outputs: { report: 'compose.report' },
  acceptance: { required: ['report'], mustPass: [] }
} as unknown as WorkflowKit

function workflowExecution(): TaskExecution {
  const parsed = parseProposedExecution(
    {
      mode: 'builtin',
      executorId: 'workflow_kit',
      inputArtifactIds: [],
      expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
      workflow: {
        method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
        bindings: { source: { from: 'literal', value: '材料' } },
        selectionReason: 'FIX-04 回归'
      }
    },
    { skillIds: [] }
  )
  if ('error' in parsed) throw new Error(parsed.error)
  return parsed.execution
}

function setupBatch(taskItems = ['item-a', 'item-b']) {
  const store = new AdeStore(':memory:')
  stores.push(store)
  const project = store.createProject({ name: '批次覆盖', category: '软件推广' })
  const task = store.createTask({
    projectId: project.id,
    title: '两清单批次',
    taskType: 'general',
    agentRole: 'research',
    execution: workflowExecution()
  })
  const runId = 'wf-run-fix04'
  const registered = registerWorkflowRun(store, {
    id: runId,
    projectId: project.id,
    taskId: task.id,
    requestId: `${runId}:req`,
    requestDigest: `digest-${runId}`,
    kitId: 'research-report',
    kitVersion: '1.0.0',
    planHash: 'plan-fix04',
    revision: 1,
    leaseOwner: 'test',
    kit: FIXTURE_KIT,
    items: taskItems.map((itemId) => ({ itemId, input: { source: itemId } })),
    modelConfig: null,
    budget: null,
    confirmed: { planHash: 'plan-fix04' } as never,
    goal: task.title
  })
  if (!registered.ok) throw new Error('运行登记失败')
  for (const itemId of taskItems) updateWorkflowItemState(store, runId, itemId, 'completed')
  store.db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(task.id)
  return { store, projectId: project.id, taskId: task.id, runId }
}

describe('审查 FIX-04：冻结清单分母与批次完整性展示', () => {
  it('完整 2/2 时正常显示全部完成；缺一行时显示已完成 1/2 与缺失 ID，不报全部完成，签收门禁同步拒绝', () => {
    const fx = setupBatch()
    const full = buildWorkflowTaskStatusView(fx.store, fx.taskId)! // 重启/无 deps 只读投影路径
    expect(full.source).toBe('stored')
    expect(full.coverageOk).toBe(true)
    expect(full.declaredCount).toBe(2)
    expect(full.batchStatus).toBe('succeeded')

    // 故障注入：删掉冻结清单第二条落库行（剩下的第一条 completed 会让落库 batchStatus 误算成 succeeded）
    fx.store.db.prepare('DELETE FROM workflow_items WHERE run_id = ? AND item_id = ?').run(fx.runId, 'item-b')
    const view = buildWorkflowTaskStatusView(fx.store, fx.taskId)!
    expect(view.batchStatus).toBe('succeeded') // 落库行自身的状态（如实保留，但覆盖标记为 false）
    expect(view.declaredCount).toBe(2)
    expect(view.storedCount).toBe(1)
    expect(view.coverageOk).toBe(false)
    expect(view.missingItemIds).toEqual(['item-b'])
    expect(view.items).toHaveLength(2)
    expect(view.items.find((i) => i.itemId === 'item-b')?.state).toBe('missing')
    expect(view.completedCount).toBe(1)

    // 面板层 summaryLine / itemLines / 轮询判定由 renderer 侧 workflow-run-view-fix.test.ts 断言
    expect(view.failedCount).toBe(0)
    expect(view.blockedCount).toBe(0)
    // 底层签收防线同样拒绝（展示与签收都按冻结清单）
    expect(workflowAcceptanceRejectionReason(fx.store, fx.store.getTask(fx.taskId)!)).toBeTruthy()
  })

  it('同数量替换 ID（数量相等但换了 itemId）也识别为覆盖不一致，只统计冻结清单内的完成项', () => {
    const fx = setupBatch()
    fx.store.db
      .prepare('UPDATE workflow_items SET item_id = ? WHERE run_id = ? AND item_id = ?')
      .run('item-x', fx.runId, 'item-b')
    const view = buildWorkflowTaskStatusView(fx.store, fx.taskId)!
    expect(view.storedCount).toBe(2)
    expect(view.declaredCount).toBe(2)
    expect(view.coverageOk).toBe(false)
    expect(view.missingItemIds).toEqual(['item-b'])
    expect(view.extraItemIds).toEqual(['item-x'])
    // 替换进来的 item-x 不在冻结清单里，不能顶替 item-b 计入完成数：只有 item-a 计 1
    expect(view.completedCount).toBe(1)
    expect(view.items.filter((item) => item.state === 'completed').map((item) => item.itemId)).toEqual(['item-a'])
  })

  it('候选区标题按任务状态更新：待验收 → 已退回（历史版本）→ 已签收', () => {
    const fx = setupBatch(['item-a'])
    const before = buildWorkflowTaskStatusView(fx.store, fx.taskId)!
    expect(before.candidateStage).toBe('pending_review')
    expect(before.taskStatus).toBe('review')

    fx.store.reviewTask({
      taskId: fx.taskId,
      decision: 'reject',
      feedback: '退回改一版',
      actor: 'user',
      candidateArtifactId: null
    })
    const rejected = buildWorkflowTaskStatusView(fx.store, fx.taskId)!
    expect(rejected.taskStatus).toBe('todo')
    expect(rejected.candidateStage).toBe('returned')
    expect(rejected.coverageOk).toBe(true)

    fx.store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(fx.taskId)
    const done = buildWorkflowTaskStatusView(fx.store, fx.taskId)!
    expect(done.candidateStage).toBe('accepted')
  })
})

function makeDockCard(store: AdeStore, projectId: string, taskId: string, runId: string, itemId: string, interruptId: string) {
  return store.createApproval({
    projectId,
    taskId,
    kind: 'workflow_decision',
    title: `停靠 ${itemId}`,
    payloadJson: JSON.stringify({
      v: 1,
      runId,
      itemId,
      stepId: 'gate',
      interruptId,
      revision: 1,
      candidateDigest: `digest-${interruptId}`,
      actions: ['approve', 'reject']
    })
  })
}

describe('审查 FIX-06：审批确认卡索引与共享失效函数', () => {
  it('一次审批快照索引支撑多个停靠点查询，命中各自正确的卡，不逐停靠扫描项目 approvals', () => {
    const store = new AdeStore(':memory:')
    stores.push(store)
    const project = store.createProject({ name: '审批索引', category: '软件' })
    const task = store.createTask({ projectId: project.id, title: '任务', taskType: 'general', agentRole: 'research' })
    const c1 = makeDockCard(store, project.id, task.id, 'run-1', 'i1', 'int-1')
    const c2 = makeDockCard(store, project.id, task.id, 'run-1', 'i2', 'int-2')

    const originalPrepare = store.db.prepare.bind(store.db)
    const spy = vi.spyOn(store.db, 'prepare').mockImplementation((sql: string) => {
      return originalPrepare(sql)
    })
    const lookup = createWorkflowDecisionConfirmationLookup(store, project.id)
    const pendingStub = (interruptId: string) => ({ interruptId }) as never
    expect(lookup('run-1', 'i1', pendingStub('int-1'))).toEqual({
      approvalId: c1.id,
      approvalStatus: 'pending'
    })
    expect(lookup('run-1', 'i2', pendingStub('int-2'))).toEqual({
      approvalId: c2.id,
      approvalStatus: 'pending'
    })
    expect(lookup('run-1', 'i3', pendingStub('int-3'))).toEqual({
      approvalId: null,
      approvalStatus: null
    })
    const approvalListReads = spy.mock.calls.filter(([sql]) =>
      String(sql).includes('FROM approvals') || String(sql).includes('from approvals')
    )
    expect(approvalListReads).toHaveLength(1)
  })

  it('共享失效函数保留调用方选择范围与状态门禁，统一写失效审计元数据', () => {
    const store = new AdeStore(':memory:')
    stores.push(store)
    const project = store.createProject({ name: '审批失效', category: '软件' })
    const t1 = store.createTask({ projectId: project.id, title: '任务1', taskType: 'general', agentRole: 'research' })
    const t2 = store.createTask({ projectId: project.id, title: '任务2', taskType: 'general', agentRole: 'research' })
    const a1 = makeDockCard(store, project.id, t1.id, 'run-1', 'i1', 'int-1')
    const a2 = makeDockCard(store, project.id, t1.id, 'run-1', 'i2', 'int-2')
    const otherTask = makeDockCard(store, project.id, t2.id, 'run-9', 'i9', 'int-9')
    const decided = makeDockCard(store, project.id, t1.id, 'run-1', 'i3', 'int-3')
    resolveApproval(store, decided.id, 'approved', '人已批准')

    const count = invalidateMatchingWorkflowDecisionApprovals(store, {
      projectId: project.id,
      reason: '统一测试失效',
      actor: 'system',
      shouldInvalidate: (approval) => approval.taskId === t1.id
    })
    expect(count).toBe(2)
    expect(store.getApproval(a1.id)!.status).toBe('invalidated')
    expect(store.getApproval(a2.id)!.status).toBe('invalidated')
    expect(store.getApproval(otherTask.id)!.status).toBe('pending')
    expect(store.getApproval(decided.id)!.status).toBe('approved')

    const logs = store
      .listAuditLogs(project.id, 50)
      .filter((log) => log.eventType === 'workflow_decision_approval_invalidated')
    expect(logs).toHaveLength(2)
    for (const log of logs) {
      const meta = JSON.parse(String(log.metadataJson ?? '{}')) as Record<string, unknown>
      expect(typeof meta.approvalId).toBe('string')
      expect(meta.runId).toBe('run-1')
      expect(typeof meta.itemId).toBe('string')
    }
    // 单次卡查询函数仍兼容（走共享确认卡解析）
    const found = workflowDecisionApprovalOfDock(store, project.id, 'run-9', 'i9', { interruptId: 'int-9' } as never)
    expect((found as Approval).id).toBe(otherTask.id)
  })
})

describe('审查配套：main 进程转发列表包含新增停止摘要通道', () => {
  it('src/main/index.ts 的 forwardedChannels 包含 TASKS_STOP_SUMMARIES', () => {
    const mainPath = fileURLToPath(new URL('../../main/index.ts', import.meta.url))
    const source = readFileSync(mainPath, 'utf8')
    expect(source).toContain('IPC_CHANNELS.TASKS_STOP_SUMMARIES')
  })
})
