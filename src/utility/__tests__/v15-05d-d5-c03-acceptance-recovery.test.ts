import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Task } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import { DEFAULT_MANAGER_POLICY, type ManagerActionEnvelope } from '../../shared/manager-contracts'
import type { ManagerPlanItem, PlanPatch } from '../../shared/manager-contracts'
import { buildPlanPreviewFromManagerProposal } from '../coordinator/manager-plan-preview'
import { applyPlanPatch } from '../coordinator/plan-patch'
import { confirmPlan } from '../coordinator/planner'
import { createManagerActionTool } from '../bot/manager-executor'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { createBotRuntime } from '../bot/runtime'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { bindTaskReviewCandidates, reviewCandidateReference, taskQualityAcceptanceBlockers } from '../db/task-quality'
import { updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'

const dirs: string[] = []
beforeEach(() => { dirs.push(mkdtempSync(join(tmpdir(), 'ade-d5-c3-'))) })
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 50 }) })

function project(store: AdeStore) {
  const created = store.createProject({
    name: 'D5-C3', category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: created.id })
  return created.id
}

function item(key: string, overrides: Partial<ManagerPlanItem> = {}): ManagerPlanItem {
  return {
    key, title: key, deliverable: '可核验交付', description: key, taskType: 'general', agentRole: 'coordinator',
    accountTrackId: null, accountName: null, accountStage: null, skuId: null, skuCode: null, skills: [],
    estimatedCostUsd: 0, requiresHumanConfirm: false, humanConfirmNote: null, dependsOnKey: null,
    execution: genericDocumentExecution(), executorSupported: true, ...overrides
  }
}

function createConfirmed(store: AdeStore, projectId: string, withReview = true) {
  const preview = buildPlanPreviewFromManagerProposal({
    store, projectId,
    proposal: {
      summary: '预排质检',
      items: [
        ...(withReview ? [item('review', {
          reviewTarget: { taskKey: 'develop', required: true, independentReviewer: true, checkDefinitionId: 'smoke-v1', checkIds: ['delivery'] }
        })] : []),
        item('develop')
      ]
    }
  })
  expect(preview.items.map((entry) => entry.key)).toEqual(withReview ? ['review', 'develop'] : ['develop'])
  const result = confirmPlan(store, { previewToken: preview.previewToken, projectId })
  const tasks = store.listTasks(projectId)
  const target = tasks.find((task) => task.title === 'develop')!
  const reviewer = tasks.find((task) => task.title === 'review')
  if (withReview) expect(reviewer?.reviewTarget).toMatchObject({ targetTaskId: target.id, required: true })
  expect(result.createdTaskIds).toHaveLength(withReview ? 2 : 1)
  return { planId: preview.previewToken, target, reviewer: reviewer! }
}

function candidate(store: AdeStore, target: Task, dir: string) {
  const run = store.createAgentRun({ taskId: target.id, projectId: target.projectId, status: 'succeeded' })
  const path = join(dir, 'candidate.txt')
  writeFileSync(path, 'candidate')
  const asset = store.createAsset({
    projectId: target.projectId, taskId: target.id, runId: run.id, kind: 'document', filePath: path,
    sha256: 'candidate-sha', verificationStatus: 'verified'
  })
  store.db.prepare("UPDATE tasks SET status = 'review', target_artifact_id = ? WHERE id = ?").run(asset.id, target.id)
  bindTaskReviewCandidates(store, target.id)
  return asset
}

function patchFor(planId: string, target: Task, candidateRef: string): PlanPatch {
  return {
    planId, expectedVersion: 1, reason: '候选需要独立检查',
    changes: [{
      type: 'add_task',
      item: item('late-review', {
        reviewTarget: { taskKey: 'develop', required: true, independentReviewer: true, candidateRef, checkIds: ['delivery'] }
      })
    }]
  }
}

describe('D5-C3 · 签收联动、竞态与恢复', () => {
  it('C01/C08：预排关系经真实计划确认持久化，重启后不重复建实例', () => {
    const dir = dirs[0]!
    const dbPath = join(dir, 'ade.sqlite')
    const store = new AdeStore(dbPath)
    const projectId = project(store)
    const { target } = createConfirmed(store, projectId)
    candidate(store, target, dir)
    const before = store.db.prepare('SELECT COUNT(*) AS n FROM task_review_instances').get() as { n: number }
    expect(before.n).toBe(1)
    store.close()

    const reopened = new AdeStore(dbPath)
    try {
      const restored = reopened.getTask(target.id)!
      expect(restored.reviewTarget).toBeNull()
      expect(reopened.listTasks(projectId).find((task) => task.title === 'review')?.reviewTarget)
        .toMatchObject({ targetTaskId: target.id, required: true })
      bindTaskReviewCandidates(reopened, target.id)
      const after = reopened.db.prepare('SELECT COUNT(*) AS n FROM task_review_instances').get() as { n: number }
      expect(after.n).toBe(1)
    } finally {
      reopened.close()
    }
  })

  it('C03：两连接交换提交顺序，先加卡则验收阻止，先签收则补丁冲突', () => {
    const firstPath = join(dirs[0]!, 'c03-patch-first.sqlite')
    const store = new AdeStore(firstPath)
    const projectId = project(store)
    const { target, planId } = createConfirmed(store, projectId, false)
    const currentTarget = store.getTask(target.id)!
    const asset = candidate(store, currentTarget, dirs[0]!)
    const ref = reviewCandidateReference(store, target.id)!
    applyPlanPatch(store, projectId, patchFor(planId, currentTarget, ref))
    const approver = new AdeStore(firstPath)
    expect(() => approver.reviewTask({ taskId: target.id, decision: 'approve', candidateArtifactId: asset.id }))
      .toThrow(/REVIEW_REQUIRED/)
    expect(approver.getTask(target.id)!.status).toBe('review')
    approver.close()
    store.close()

    const secondPath = join(dirs[0]!, 'c03-approve-first.sqlite')
    const second = new AdeStore(secondPath)
    const secondProject = project(second)
    const confirmed = createConfirmed(second, secondProject, false)
    const secondAsset = candidate(second, confirmed.target, dirs[0]!)
    const secondRef = reviewCandidateReference(second, confirmed.target.id)!
    const competingApprover = new AdeStore(secondPath)
    expect(() => applyPlanPatch(second, secondProject, patchFor(confirmed.planId, confirmed.target, secondRef), {
      afterGraphValidation: () => {
        competingApprover.reviewTask({ taskId: confirmed.target.id, decision: 'approve', candidateArtifactId: secondAsset.id })
      }
    })).toThrow(/PLAN_PATCH_TASK_SNAPSHOT_CONFLICT|REVIEW_TARGET_ALREADY_ACCEPTED/)
    expect(competingApprover.getTask(confirmed.target.id)!.status).toBe('done')
    expect(competingApprover.listTasks(secondProject).some((task) => task.title === 'late-review')).toBe(false)
    competingApprover.close()
    second.close()
  })

  it('C04/C07：取消必需质检与直接 done 均不能绕过，合法退回不被质检锁死', () => {
    const store = new AdeStore(':memory:')
    const projectId = project(store)
    const { target, reviewer } = createConfirmed(store, projectId)
    const asset = candidate(store, target, dirs[0]!)
    store.transitionTask({ taskId: reviewer.id, toStatus: 'cancelled', actor: 'user', reason: '测试取消门禁' })
    expect(taskQualityAcceptanceBlockers(store, target.id)[0]?.reason).toContain('取消不能绕过')
    expect(() => store.transitionTask({ taskId: target.id, toStatus: 'done', actor: 'user' })).toThrow(/REVIEW_REQUIRED/)
    const rejected = store.reviewTask({ taskId: target.id, decision: 'reject', candidateArtifactId: asset.id, feedback: '按检查缺口返工' })
    expect(rejected.status).toBe('todo')
    store.close()
  })

  it('C15：没有质检定义的旧式普通任务保持原有完成行为', () => {
    const store = new AdeStore(':memory:')
    const projectId = project(store)
    const task = store.createTask({ projectId, taskType: 'general', agentRole: 'coordinator', title: '普通任务', execution: genericDocumentExecution() })
    store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'user', bypassReason: '旧项目直接完成兼容' })
    expect(store.getTask(task.id)!.status).toBe('done')
    store.close()
  })
})


describe('D5-C12/C14 · 返工额度与暂停恢复', () => {
  it('C12：含必需质检的目标达到返工上限后，Manager 升级人工而不自动退回', async () => {
    const store = new AdeStore(':memory:')
    const projectId = project(store)
    const { target } = createConfirmed(store, projectId)
    candidate(store, target, dirs[0]!)
    store.db.prepare('UPDATE tasks SET retry_count = 2 WHERE id = ?').run(target.id)
    const current = store.getTask(target.id)!
    const action: ManagerActionEnvelope['action'] = {
      kind: 'review_delivery',
      payload: { taskId: target.id, decision: 'rework', feedback: '相同缺陷仍需修复' }
    }
    let wake = 0
    const tool = createManagerActionTool({
      store,
      projectId,
      policy: { ...DEFAULT_MANAGER_POLICY, autoReviewInternalDeliveries: true, maxRecoveryAttempts: 2 },
      startWorkflow: () => { wake += 1 }
    })
    const receipt = await tool.execute({
      actionId: 'c12-limit', projectId, targetRef: target.id,
      expectedVersion: managerTaskStateVersion(current), reason: '达到上限验证', action
    })
    expect(receipt.status).toBe('applied')
    expect(receipt.reason).toContain('停止')
    expect(store.getTask(target.id)!.status).toBe('needs_you')
    expect(store.getTask(target.id)!.blockedReason).toContain('自动返工上限 2')
    expect(wake).toBe(0)
    store.close()
  })

  it('C14：候选就绪的质检卡在暂停期间零派工，恢复后只执行一次', async () => {
    const store = new AdeStore(':memory:')
    const projectId = project(store)
    // Manager 默认启用，循环收尾会唤醒后台 Manager 事件回合；本用例只测暂停/恢复的派工门禁，
    // 必须显式关掉，否则回合会走真实 CLI（以 dataDir/runs/<callId> 为工作目录拉起进程），
    // 既让临时目录删不掉，也让回归真的去调模型。
    updateManagerSettings(store, projectId, { enabled: false })
    const { target, reviewer } = createConfirmed(store, projectId)
    candidate(store, target, dirs[0]!)
    let calls = 0
    const bot = createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: dirs[0]!,
      getSkills: () => [],
      runTask: async ({ store: current, taskId }) => {
        calls += 1
        const task = current.transitionTask({ taskId, toStatus: 'running', actor: 'coordinator', reason: '质检执行中' })
        const run = current.createAgentRun({ taskId, projectId, status: 'running' })
        return { task, run }
      }
    })
    store.setBotPaused(projectId, true)
    expect(bot.requestWorkflowScheduling(projectId)).toMatchObject({ accepted: false })
    expect(calls).toBe(0)
    store.setBotPaused(projectId, false)
    bot.requestWorkflowScheduling(projectId)
    for (let index = 0; index < 100 && calls === 0; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(calls).toBe(1)
    expect(store.getTask(reviewer.id)!.status).toBe('running')
    bot.requestWorkflowScheduling(projectId)
    expect(calls).toBe(1)
    for (let index = 0; index < 100 && bot.status(projectId).state === 'running'; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(bot.status(projectId).state).not.toBe('running')
    store.close()
  })
})
