import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AdeStore } from '../db/store'
import {
  confirmOrder,
  createWorkOrderProposal,
  getWorkOrderTaskLink,
  submitWorkOrderProposal
} from '../db/work-orders'
import { listWorkerArtifactShares, listWorkerScopes } from '../db/worker-collaboration'
import { linkWorkOrderTaskAction } from '../db/work-order-actions'
import { createManagerActionTool } from '../bot/manager-executor'
import { resolveManagerPolicy } from '../bot/manager-policy'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { buildManagementContext, renderManagementContextAsText } from '../bot/management-context'
import { evaluateDependency } from '../bot/dependency-gate'
import { updateManagerSettings } from '../db/manager-policy'
import { getLatestPlanConfirmation } from '../db/analytics'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import type { TaskExecution } from '../../shared/contracts'

const tempDirs: string[] = []
const fileStores: AdeStore[] = []

afterEach(() => {
  // SQLite keeps the file open on Windows until the test-owned connection is closed.
  for (const store of fileStores.splice(0)) store.close()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function setupProject() {
  const dir = mkdtempSync(join(tmpdir(), 'tk-wo-link-wiring-'))
  tempDirs.push(dir)
  const store = new AdeStore(join(dir, 'ade.sqlite'), dir)
  fileStores.push(store)
  const project = store.createProject({ name: '工单绑定实测项目', category: '3C配件' })
  store.setRuntimeBinding({
    projectId: project.id,
    agentRole: 'research',
    runtimeId: 'cli_codex',
    modelOverride: null
  })
  store.setRuntimeBinding({
    projectId: project.id,
    agentRole: 'creative',
    runtimeId: 'cli_codex',
    modelOverride: null
  })
  allowFreeManagerRuntime(store, project.id, 'cli_codex')
  updateManagerSettings(store, project.id, { enabled: true })
  return { store, projectId: project.id, dir }
}

function createActiveWorkOrder(store: AdeStore, projectId: string): string {
  const created = createWorkOrderProposal(store, {
    projectId,
    content: {
      title: '冷启动 150 点击验证',
      ownerId: 'manager',
      planId: null,
      originalRef: { quote: '14天内交付调研与文案并获得150次点击' },
      intent: { summary: '验证磁吸支架冷启动', expectedOutcome: '完成调研、文案并达成150次点击' },
      constraints: [],
      criteria: [
        {
          id: 'clicks_150',
          statement: '账号获得至少 150 次点击',
          required: true,
          target: { kind: 'number', operator: 'gte', value: 150, unit: 'clicks' },
          scope: '@SeaMagStand',
          source: 'TikTok',
          method: '指标快照核对',
          window: null,
          verifier: 'growth_analyst'
        }
      ],
      deadline: null,
      timezone: 'Asia/Shanghai',
      pendingAuthorizations: [],
      notes: null
    }
  })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision
  })
  confirmOrder(store, {
    proposalId: created.proposal.id,
    expectedRevision: submitted.order.revision,
    requestId: `confirm-${created.order.id}`
  })
  return created.order.id
}

function singleDocExec(outputKey: string): TaskExecution {
  return {
    mode: 'agent',
    executorId: 'generic_agent',
    runtimeBindingId: null,
    runtimeId: 'cli_codex',
    skillIds: [],
    inputArtifactIds: [],
    expectedOutputs: [
      { key: outputKey, kind: 'document', required: true, acceptanceCriteria: ['内容完整'] }
    ]
  }
}

function completeTaskWithRealRunAndAsset(
  store: AdeStore,
  dir: string,
  taskId: string,
  outputKey: string
) {
  const task = store.getTask(taskId)!
  const run = store.createAgentRun({
    projectId: task.projectId,
    taskId: task.id,
    agentRole: task.agentRole,
    runtimeId: 'cli_codex',
    triggeredBy: 'user',
    status: 'running'
  })
  const filePath = join(dir, `${task.id}-${outputKey}.md`)
  const content = `# ${outputKey}\n已核验的调研与卖点内容，无未证实宣称，参数标 [待实测]。\n`
  writeFileSync(filePath, content, 'utf8')
  const sha256 = createHash('sha256').update(content).digest('hex')
  const asset = store.createAsset({
    projectId: task.projectId,
    taskId: task.id,
    runId: run.id,
    kind: 'document',
    filePath,
    sha256,
    verificationStatus: 'verified',
    metadataJson: JSON.stringify({ outputKey, outputKind: 'document', executorId: 'generic_agent' })
  })
  store.updateAgentRun(run.id, { status: 'succeeded', artifactIds: [asset.id] })
  store.updateTask({ taskId: task.id, targetArtifactId: asset.id, actor: 'bot' })
  store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'bot', reason: '交付完成' })
  store.reviewTask({
    taskId: task.id,
    decision: 'approve',
    actor: 'manager',
    feedback: '通过',
    candidateArtifactId: asset.id,
    candidateVersionNo: asset.versionNo
  })
  return { run, asset }
}

describe('WorkOrder task-link production wiring for artifactBindings', () => {
  it('propose_plan 与 propose_plan_patch 显式携带 workOrderLink 时同事务写入 work_order_task_links 并在上游签收后打通 artifactBindings 共享', async () => {
    const { store, projectId, dir } = setupProject()
    const orderId = createActiveWorkOrder(store, projectId)
    const policy = resolveManagerPolicy(store, projectId, { autoConfirmPlan: true })
    const tool = createManagerActionTool({ store, projectId, policy, dataDir: dir })

    const planReceipt = await tool.execute({
      projectId,
      actionId: 'act-plan-with-wo-link',
      targetRef: projectId,
      expectedVersion: 0,
      reason: '提交关联已确认工单的正式交接计划',
      action: {
        kind: 'propose_plan',
        payload: {
          summary: '两阶段调研与文案计划',
          items: [
            {
              key: 'research',
              title: '竞品调研',
              deliverable: '调研简报',
              description: '输出竞品简报',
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
              execution: singleDocExec('research_report'),
              workOrderLink: {
                orderId,
                purpose: 'support',
                supportsKeys: ['copy'],
                purposeNote: '为下游文案提供调研依据'
              }
            },
            {
              key: 'copy',
              title: '种草文案',
              deliverable: '种草脚本',
              description: '依据调研输出文案',
              taskType: 'general',
              agentRole: 'creative',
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
              dependsOnKeys: ['research'],
              artifactBindings: {
                research_report: { from: 'task', taskKey: 'research', outputKey: 'research_report' }
              },
              executorSupported: true,
              execution: singleDocExec('copy_doc'),
              workOrderLink: {
                orderId,
                purpose: 'direct',
                criterionIds: ['clicks_150'],
                purposeNote: '直接驱动点击达标'
              }
            }
          ]
        }
      }
    })
    expect(planReceipt.status).toBe('applied')
    const tasks = store.listTasks(projectId)
    const research = tasks.find((t) => t.title === '竞品调研')!
    const copy = tasks.find((t) => t.title === '种草文案')!
    const researchLink = getWorkOrderTaskLink(store, research.id)
    const copyLink = getWorkOrderTaskLink(store, copy.id)
    expect(researchLink?.orderId).toBe(orderId)
    expect(researchLink?.supports).toEqual([copy.id])
    expect(copyLink?.orderId).toBe(orderId)
    expect(copyLink?.criterionIds).toEqual(['clicks_150'])

    // 上游产出并签收后，补建 scope（模拟真实执行器已完成）+ propose_plan_patch 追加 T3 带 workOrderLink
    const { asset } = completeTaskWithRealRunAndAsset(store, dir, research.id, 'research_report')
    const backfill = linkWorkOrderTaskAction(
      store,
      { projectId, orderId, taskId: research.id, purpose: 'support', supports: [copy.id] },
      { dataDir: dir }
    )
    expect(backfill.created).toBe(false)
    expect(backfill.backfilledScopeId).toBeTruthy()
    expect(backfill.sharedIds.length).toBeGreaterThanOrEqual(1)
    expect(evaluateDependency(store, store.getTask(copy.id)!).satisfied).toBe(true)

    const plan = getLatestPlanConfirmation(store, projectId)!
    const patchReceipt = await tool.execute({
      projectId,
      actionId: 'act-patch-add-with-wo-link',
      targetRef: plan.previewToken,
      expectedVersion: plan.version,
      reason: '追加绑定调研产物的扩展任务并关联同一工单',
      action: {
        kind: 'propose_plan_patch',
        payload: {
          planId: plan.previewToken,
          expectedVersion: plan.version,
          reason: '追加扩展文案',
          changes: [
            {
              type: 'add_task',
              item: {
                key: 'copy_extra',
                title: '扩展详情页文案',
                deliverable: '详情页文案',
                description: '复用调研简报',
                taskType: 'general',
                agentRole: 'creative',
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
                dependsOnKeys: ['research'],
                artifactBindings: {
                  research_report: { from: 'task', taskKey: 'research', outputKey: 'research_report' }
                },
                executorSupported: true,
                execution: singleDocExec('extra_doc'),
                workOrderLink: {
                  orderId,
                  purpose: 'direct',
                  criterionIds: ['clicks_150']
                }
              }
            }
          ]
        }
      }
    })
    expect(patchReceipt.status).toBe('applied')
    const extra = store.listTasks(projectId).find((t) => t.title === '扩展详情页文案')!
    expect(getWorkOrderTaskLink(store, extra.id)?.orderId).toBe(orderId)
    expect(
      listWorkerArtifactShares(store, { targetTaskId: extra.id, artifactId: asset.id }).filter(
        (s) => s.state === 'active'
      )
    ).toHaveLength(1)
    expect(evaluateDependency(store, store.getTask(extra.id)!).satisfied).toBe(true)
  })

  it('先开工完成上游、后确认工单的场景下，Manager 调用 link_work_order_task 可回填 WorkerScope、补建共享并唤醒调度', async () => {
    const { store, projectId, dir } = setupProject()
    const policy = resolveManagerPolicy(store, projectId, { autoConfirmPlan: true })
    let woken = 0
    const tool = createManagerActionTool({
      store,
      projectId,
      policy,
      dataDir: dir,
      startWorkflow: () => { woken += 1 }
    })

    // 先提交无工单关联的 artifactBindings 计划（工单此时尚未确认）
    const planReceipt = await tool.execute({
      projectId,
      actionId: 'act-plan-before-wo',
      targetRef: projectId,
      expectedVersion: 0,
      reason: '先开工调研',
      action: {
        kind: 'propose_plan',
        payload: {
          summary: '先建计划后补工单关联',
          items: [
            {
              key: 't1',
              title: '上游调研',
              deliverable: '调研',
              description: '调研',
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
              execution: singleDocExec('research_report')
            },
            {
              key: 't2',
              title: '下游文案',
              deliverable: '文案',
              description: '文案',
              taskType: 'general',
              agentRole: 'creative',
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
              dependsOnKeys: ['t1'],
              artifactBindings: {
                research_report: { from: 'task', taskKey: 't1', outputKey: 'research_report' }
              },
              executorSupported: true,
              execution: singleDocExec('copy_doc')
            }
          ]
        }
      }
    })
    expect(planReceipt.status).toBe('applied')
    const t1 = store.listTasks(projectId).find((t) => t.title === '上游调研')!
    const t2 = store.listTasks(projectId).find((t) => t.title === '下游文案')!

    // T1 先完成（无工单关联所以没有 WorkerScope），T2 被 INPUT_SHARE_DENIED 阻塞
    completeTaskWithRealRunAndAsset(store, dir, t1.id, 'research_report')
    expect(evaluateDependency(store, store.getTask(t2.id)!).satisfied).toBe(false)
    expect(evaluateDependency(store, store.getTask(t2.id)!).blockedReason).toBe('输入共享授权不足')

    // CEO 随后确认工单；上下文应立即向 Manager 暴露工单 ID、状态、基线与条件 ID
    const orderId = createActiveWorkOrder(store, projectId)
    const ctx = buildManagementContext(store, projectId)
    expect(ctx.objective.workOrders).toHaveLength(1)
    expect(ctx.objective.workOrders![0]).toMatchObject({
      id: orderId,
      state: 'active',
      baselineVersion: 1
    })
    expect(ctx.objective.workOrders![0]!.criteria.map((c) => c.id)).toEqual(['clicks_150'])
    const rendered = renderManagementContextAsText(ctx)
    expect(rendered).toContain(orderId)
    expect(rendered).toContain('clicks_150(必需)')

    // Manager 调用 link_work_order_task 关联 T1 与 T2
    const t1Latest = store.getTask(t1.id)!
    const linkT1 = await tool.execute({
      projectId,
      actionId: 'act-link-t1',
      targetRef: t1.id,
      expectedVersion: managerTaskStateVersion(t1Latest),
      reason: '将已完成调研任务关联到已确认工单',
      action: {
        kind: 'link_work_order_task',
        payload: {
          orderId,
          taskId: t1.id,
          purpose: 'support',
          supports: [t2.id],
          purposeNote: '支撑下游文案产出'
        }
      }
    })
    expect(linkT1.status).toBe('applied')
    expect(listWorkerScopes(store, { taskId: t1.id })).toHaveLength(1)

    const t2Latest = store.getTask(t2.id)!
    const linkT2 = await tool.execute({
      projectId,
      actionId: 'act-link-t2',
      targetRef: t2.id,
      expectedVersion: managerTaskStateVersion(t2Latest),
      reason: '将下游文案任务关联到同一工单并解锁正式交接',
      action: {
        kind: 'link_work_order_task',
        payload: {
          orderId,
          taskId: t2.id,
          purpose: 'direct',
          criterionIds: ['clicks_150']
        }
      }
    })
    expect(linkT2.status).toBe('applied')
    expect(woken).toBeGreaterThanOrEqual(2)
    expect(evaluateDependency(store, store.getTask(t2.id)!).satisfied).toBe(true)
    const ctxAfter = buildManagementContext(store, projectId)
    expect(ctxAfter.objective.workOrders![0]!.linkedTaskIds).toHaveLength(2)
    expect(ctxAfter.delivery.tasks.items.find((item) => item.id === t2.id)?.workOrderId).toBe(orderId)
  })
})
