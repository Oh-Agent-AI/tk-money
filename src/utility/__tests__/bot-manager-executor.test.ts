import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RuntimeBinding } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import {
  DEFAULT_MANAGER_POLICY,
  type ManagerActionEnvelope,
  type ManagerPolicy,
  type ManagerTurn
} from '../../shared/manager-contracts'
import { createManagerActionTool } from '../bot/manager-executor'
import { createManagerTurnRunner } from '../bot/manager-runtime'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { getManagerSettings, updateManagerSettings } from '../db/manager-policy'
import { isManagerActionRecorded, listManagerActionLedger, readManagerActionUsage } from '../db/manager-state'
import { getPlanConfirmation } from '../db/analytics'
import { confirmPlan } from '../coordinator/planner'
import { AdeStore } from '../db/store'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import { runStructuredCli } from '../runtime/cli-runner'

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-manager-executor-'))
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

function setup(): { store: AdeStore; projectId: string } {
  const store = new AdeStore(':memory:')
  const project = store.createProject({
    name: 'Manager 执行器测试',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  allowFreeManagerRuntime(store, project.id, 'cli_codex')
  return { store, projectId: project.id }
}

function policy(overrides: Partial<ManagerPolicy> = {}): ManagerPolicy {
  return { ...DEFAULT_MANAGER_POLICY, ...overrides }
}

function envelope(
  projectId: string,
  action: ManagerActionEnvelope['action'],
  overrides: Partial<ManagerActionEnvelope> = {}
): ManagerActionEnvelope {
  return {
    actionId: 'act-1',
    projectId,
    targetRef: 'target',
    expectedVersion: 0,
    reason: '测试动作',
    action,
    ...overrides
  }
}

function cliSequence(turns: ManagerTurn[]): typeof runStructuredCli {
  let index = 0
  return (async () => {
    const turn = turns[Math.min(index, turns.length - 1)]
    index += 1
    return { data: turn, modelUsed: 'test-model' }
  }) as unknown as typeof runStructuredCli
}

describe('Manager 管理动作真实执行器', () => {
  it('propose_plan 生成可确认的计划卡片；确认后创建目标、KR 与任务', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, {
      enabled: true,
      policy: { autoDispatchApprovedTasks: true }
    })
    store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex', projectId })
    const proposal = {
      summary: '先做用户调研，再产出一篇发布内容',
      objectiveProposal: { title: '完成首轮获客验证', cycleDays: 14 },
      keyResultProposals: [
        {
          key: 'publish',
          title: '发布内容数',
          metric: { kind: 'publish_count' as const },
          direction: 'higher' as const,
          baseline: 0,
          target: 3,
          unit: '篇',
          dataSource: '发布登记记录',
          weight: 1
        }
      ],
      strategy: '先调研再产出',
      items: [
        {
          key: 'research',
          title: '用户调研',
          deliverable: '调研报告',
          description: '访谈目标用户并整理痛点',
          taskType: 'research' as const,
          agentRole: 'research' as const,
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
          execution: genericDocumentExecution(),
          priority: 'P0' as const,
          objective: '验证首轮获客假设',
          contributesTo: [{ kind: 'proposed_kr' as const, key: 'publish' }],
          inputRefs: []
        }
      ]
    }
    const planTurn: ManagerTurn = {
      reply: '计划已拟好，请确认。',
      actions: [
        {
          actionId: 'plan-1',
          targetRef: projectId,
          expectedVersion: 0,
          reason: '按目标拆解首轮任务',
          action: { kind: 'propose_plan', payload: proposal }
        }
      ]
    }
    const runner = createManagerTurnRunner({
      store,
      dataDir: tempDir,
      cliRunnerOverride: cliSequence([planTurn, { reply: '计划卡片已发出，等你确认。' }])
    })
    const { result } = await runner.run({ projectId, text: '帮我制定首轮获客计划', binding: BINDING })
    expect(result.receipts).toHaveLength(1)
    expect(result.receipts[0].status).toBe('applied')
    expect(result.receipts[0].reason).toContain('计划预览')

    const planMessage = store.listBotMessages(projectId).find((message) => message.kind === 'plan')
    expect(planMessage).toBeTruthy()
    expect(planMessage!.plan?.objectiveProposal?.title).toBe('完成首轮获客验证')
    expect(planMessage!.plan?.items[0].priority).toBe('P0')
    expect(planMessage!.actions[0].type).toBe('confirm_plan')

    const confirmed = confirmPlan(store, {
      previewToken: planMessage!.plan!.previewToken,
      projectId
    })
    expect(confirmed.createdTasks).toHaveLength(1)
    expect(confirmed.createdObjective?.title).toBe('完成首轮获客验证')
    expect(confirmed.createdTasks[0].objectiveId).toBe(confirmed.createdObjective?.id)
    expect(confirmed.createdTasks[0].priority).toBe('P0')
    expect(confirmed.createdTasks[0].contributesTo?.[0].kind).toBe('existing_kr')
    expect(getPlanConfirmation(store, planMessage!.plan!.previewToken)?.version).toBe(1)
  })

  it('dispatch_task 在授权后真实触发执行循环；跨回合同 actionId 幂等，过期版本冲突', async () => {
    const { store, projectId } = setup()
    const task = store.createTask({
      projectId,
      taskType: 'general',
      agentRole: 'research',
      title: '调研任务'
    })
    store.savePlanConfirmation('plan_dispatch', projectId, [task.id])
    let starts = 0
    const tool = createManagerActionTool({
      store,
      projectId,
      policy: policy({ autoDispatchApprovedTasks: true }),
      startWorkflow: () => {
        starts += 1
      }
    })
    const action = envelope(
      projectId,
      { kind: 'dispatch_task', payload: { taskId: task.id } },
      { actionId: 'dispatch-1', targetRef: task.id, expectedVersion: managerTaskStateVersion(task) }
    )
    const applied = await tool.execute(action)
    expect(applied.status).toBe('applied')
    expect(starts).toBe(1)
    expect(isManagerActionRecorded(store, projectId, 'dispatch-1')).toBe(true)
    expect(listManagerActionLedger(store, projectId)).toHaveLength(1)

    const duplicate = await tool.execute(action)
    expect(duplicate).toEqual(applied)
    expect(listManagerActionLedger(store, projectId)).toHaveLength(1)
    expect(starts).toBe(1)

    const stale = envelope(
      projectId,
      { kind: 'dispatch_task', payload: { taskId: task.id } },
      { actionId: 'dispatch-stale', targetRef: task.id, expectedVersion: 123456789 }
    )
    const conflict = await tool.execute(stale)
    expect(conflict.status).toBe('conflict')
    expect(conflict.reason).toContain('ACTION_STALE_VERSION')
    expect(isManagerActionRecorded(store, projectId, 'dispatch-stale')).toBe(false)

    const deniedTool = createManagerActionTool({ store, projectId, policy: policy() })
    const denied = await deniedTool.execute({
      ...action,
      actionId: 'dispatch-denied'
    })
    expect(denied.status).toBe('rejected')
    expect(denied.reason).toContain('autoDispatchApprovedTasks')
  })

  it('review_delivery 真实验收或退回返工；发布任务受保护门禁拒绝自动验收', async () => {
    const { store, projectId } = setup()
    const doneTask = store.createTask({
      projectId,
      taskType: 'general',
      agentRole: 'coordinator',
      title: '待验收交付'
    })
    const acceptedTask = store.transitionTask({ taskId: doneTask.id, toStatus: 'review', actor: 'bot' })
    const tool = createManagerActionTool({
      store,
      projectId,
      policy: policy({ autoReviewInternalDeliveries: true }),
      startWorkflow: () => undefined
    })
    const accept = await tool.execute(
      envelope(
        projectId,
        { kind: 'review_delivery', payload: { taskId: doneTask.id, decision: 'accept', feedback: '符合要求' } },
        { actionId: 'review-accept', targetRef: doneTask.id, expectedVersion: managerTaskStateVersion(acceptedTask) }
      )
    )
    expect(accept).toMatchObject({
      status: 'applied',
      data: { kind: 'delivery_accepted', taskId: doneTask.id, taskStatus: 'done' }
    })
    expect(store.getTask(doneTask.id)?.status).toBe('done')

    let restarts = 0
    const reworkTask = store.createTask({
      projectId,
      taskType: 'general',
      agentRole: 'coordinator',
      title: '需要返工'
    })
    const candidatePath = join(tempDir, 'manager-rework-candidate.md')
    writeFileSync(candidatePath, '# 已有候选\n', 'utf8')
    const candidate = store.createAsset({
      projectId,
      taskId: reworkTask.id,
      runId: null,
      kind: 'document',
      filePath: candidatePath,
      sha256: 'manager-rework-candidate',
      versionNo: 1,
      verificationStatus: 'pending_verification',
      metadataJson: '{}'
    })
    store.updateTask({ taskId: reworkTask.id, targetArtifactId: candidate.id })
    const inReview = store.transitionTask({ taskId: reworkTask.id, toStatus: 'review', actor: 'bot' })
    const reworkTool = createManagerActionTool({
      store,
      projectId,
      policy: policy({ autoReviewInternalDeliveries: true }),
      startWorkflow: () => {
        restarts += 1
      }
    })
    const rework = await reworkTool.execute(
      envelope(
        projectId,
        { kind: 'review_delivery', payload: { taskId: reworkTask.id, decision: 'rework', feedback: '缺少引用来源' } },
        { actionId: 'review-rework', targetRef: reworkTask.id, expectedVersion: managerTaskStateVersion(inReview) }
      )
    )
    expect(rework.status).toBe('applied')
    expect(store.getTask(reworkTask.id)?.status).toBe('todo')
    expect(store.getTask(reworkTask.id)?.reviewFeedback).toContain('缺少引用来源')
    expect(restarts).toBe(1)
    const reworkAudit = store.listAuditLogs(projectId, 50, reworkTask.id)
      .find((log) => log.action === 'task.review_rejected')
    expect(JSON.parse(String(reworkAudit?.afterJson ?? '{}'))).toMatchObject({
      rejectedArtifactId: candidate.id,
      rejectedArtifactVersionNo: 1
    })

    const publishTask = store.createTask({
      projectId,
      taskType: 'publish',
      agentRole: 'channel_tiktok',
      title: '对外发布'
    })
    const publishReview = store.transitionTask({ taskId: publishTask.id, toStatus: 'review', actor: 'bot' })
    const publishTool = createManagerActionTool({
      store,
      projectId,
      policy: policy({ autoReviewInternalDeliveries: true })
    })
    const blocked = await publishTool.execute(
      envelope(
        projectId,
        { kind: 'review_delivery', payload: { taskId: publishTask.id, decision: 'accept', feedback: '通过' } },
        { actionId: 'review-publish', targetRef: publishTask.id, expectedVersion: managerTaskStateVersion(publishReview) }
      )
    )
    expect(blocked.status).toBe('rejected')
    expect(blocked.reason).toContain('受保护操作')
    expect(store.getTask(publishTask.id)?.status).toBe('review')
  })

  it('resolve_blocker 有界恢复失败任务；跨回合恢复次数累计受 maxRecoveryAttempts 限制', async () => {
    const { store, projectId } = setup()
    const first = store.createTask({ projectId, taskType: 'general', agentRole: 'coordinator', title: '失败任务一' })
    const failedFirst = store.transitionTask({ taskId: first.id, toStatus: 'failed', actor: 'bot', reason: '超时' })
    let restarts = 0
    let resets = 0
    const tool = createManagerActionTool({
      store,
      projectId,
      policy: policy({ autoRecoverFailedTasks: true, maxRecoveryAttempts: 1 }),
      startWorkflow: () => {
        restarts += 1
      },
      resetTaskFailures: () => {
        resets += 1
      }
    })
    const retry = await tool.execute(
      envelope(
        projectId,
        { kind: 'resolve_blocker', payload: { taskId: first.id, strategy: 'retry' } },
        { actionId: 'recover-1', targetRef: first.id, expectedVersion: managerTaskStateVersion(failedFirst) }
      )
    )
    expect(retry.status).toBe('applied')
    expect(store.getTask(first.id)?.status).toBe('todo')
    expect(restarts).toBe(1)
    expect(resets).toBe(1)
    expect(readManagerActionUsage(store, projectId).recoveryAttemptsUsed).toBe(1)

    const second = store.createTask({ projectId, taskType: 'general', agentRole: 'coordinator', title: '失败任务二' })
    const failedSecond = store.transitionTask({ taskId: second.id, toStatus: 'failed', actor: 'bot', reason: '超时' })
    const secondAttempt = await tool.execute(
      envelope(
        projectId,
        { kind: 'resolve_blocker', payload: { taskId: second.id, strategy: 'retry' } },
        { actionId: 'recover-2', targetRef: second.id, expectedVersion: managerTaskStateVersion(failedSecond) }
      )
    )
    expect(secondAttempt.status).toBe('rejected')
    expect(secondAttempt.reason).toContain('自动恢复次数已达上限')
    expect(store.getTask(second.id)?.status).toBe('failed')
    expect(restarts).toBe(1)
  })

  it('request_approval 与 propose_memory 只给 CEO 发待办消息，不绕过门禁或直接写入记忆', async () => {
    const { store, projectId } = setup()
    // 这两个动作不依赖 Manager 是否启用：显式关闭的对照下断言不变（§2.6）。
    // V1.5 管家写记忆：propose_memory 的直接写入改为随 autoWriteMemory 开关，这里显式关闭作为对照（断言不动）；
    // 默认（开关开启）写入的用例见 v1.5-manager-memory-write.test.ts A1。
    updateManagerSettings(store, projectId, { enabled: false, policy: { autoWriteMemory: false } })
    const tool = createManagerActionTool({ store, projectId, policy: policy() })
    const approval = await tool.execute(
      envelope(
        projectId,
        { kind: 'request_approval', payload: { subject: '追加预算', detail: '希望本月预算增加 $100' } },
        { actionId: 'approval-1', targetRef: projectId, expectedVersion: 0, reason: '当前转化良好' }
      )
    )
    expect(approval.status).toBe('applied')
    const messages = store.listBotMessages(projectId)
    expect(messages.some((message) => message.kind === 'needs_you' && message.text.includes('追加预算'))).toBe(true)

    const memory = await tool.execute(
      envelope(
        projectId,
        { kind: 'propose_memory', payload: { content: '周五发布完播率更高', rationale: '连续两周观察' } },
        { actionId: 'memory-1', targetRef: projectId, expectedVersion: 0 }
      )
    )
    expect(memory.status).toBe('applied')
    expect(store.listBotMessages(projectId).some((message) => message.text.includes('周五发布完播率更高'))).toBe(true)
    // 记忆提案只是待办，不是 CEO 已确认记忆
    expect(store.listProjectMemory(projectId)).toHaveLength(0)
    expect(getManagerSettings(store, projectId).enabled).toBe(false)
  })
})
