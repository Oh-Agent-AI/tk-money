import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PlanPreviewItem, RuntimeBinding, Task } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import { IPC_CHANNELS } from '../../shared/ipc'
import { DEFAULT_MANAGER_POLICY, type ManagerActionEnvelope, type ManagerPolicy, type PlanPatch } from '../../shared/manager-contracts'
import { assembleContentPackage } from '../acceptance/assemble-content-package'
import { createManagerActionTool } from '../bot/manager-executor'
import { createManagerTurnRunner } from '../bot/manager-runtime'
import { managerTaskStateVersion } from '../bot/manager-versions'
import type { runStructuredCli } from '../runtime/cli-runner'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import { getPlanConfirmation, savePlanConfirmation } from '../db/analytics'
import { getManagerSettings, updateManagerSettings } from '../db/manager-policy'
import { listManagerActionLedger, savePlanTaskKeys } from '../db/manager-state'
import { AdeStore } from '../db/store'
import { createUtilityRuntime } from '../index'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
})

function makeStore(): AdeStore {
  return new AdeStore(':memory:')
}

function attachDocument(store: AdeStore, dir: string, task: Task): string {
  const filePath = join(dir, `${task.id}.txt`)
  writeFileSync(filePath, `交付 ${task.id}`)
  const asset = store.createAsset({
    projectId: task.projectId,
    taskId: task.id,
    kind: 'document',
    filePath,
    sha256: `sha-${task.id}`,
    verificationStatus: 'verified'
  })
  store.updateTask({ taskId: task.id, targetArtifactId: asset.id })
  return asset.id
}

describe('D5 A1 审查修复 · 任务完成与验收的依赖门禁', () => {
  it('transitionTask 直接完成单/多前置任务被上游门禁拒绝，留审计且不改状态', () => {
    const store = makeStore()
    try {
      const project = store.createProject({ name: '完成依赖门禁', category: 'SaaS' })
      const pending = store.createTask({ projectId: project.id, title: '未完成上游', agentRole: 'coordinator' })
      const done = store.createTask({ projectId: project.id, title: '已完成上游', agentRole: 'coordinator' })
      store.transitionTask({ taskId: done.id, toStatus: 'done', actor: 'user' })
      const single = store.createTask({
        projectId: project.id,
        title: '单前置完成',
        agentRole: 'coordinator',
        dependsOnTaskIds: [pending.id]
      })
      const multi = store.createTask({
        projectId: project.id,
        title: '多前置完成',
        agentRole: 'coordinator',
        dependsOnTaskIds: [done.id, pending.id]
      })

      for (const task of [single, multi]) {
        expect(() => store.transitionTask({
          taskId: task.id,
          toStatus: 'done',
          actor: 'user',
          reason: '尝试直接完成'
        })).toThrow(/无法完成任务：.*未完成上游/s)
        expect(store.getTask(task.id)?.status).toBe('todo')
        expect(store.getTask(task.id)?.completedAt).toBeNull()
        expect(store.listAuditLogs(project.id, 100, task.id).some(
          (log) => log.action === 'task.transition_blocked' && log.decision === 'blocked'
        )).toBe(true)
      }

      store.transitionTask({ taskId: pending.id, toStatus: 'done', actor: 'user' })
      expect(store.transitionTask({ taskId: single.id, toStatus: 'done', actor: 'user' }).status).toBe('done')
      expect(store.transitionTask({ taskId: multi.id, toStatus: 'done', actor: 'user' }).status).toBe('done')
    } finally {
      store.close()
    }
  })

  it('真实 IPC 的 TASKS_UPDATE_STATUS / TASKS_TRANSITION 完成路径同样被依赖门禁拒绝', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-d5-done-ipc-'))
    dirs.push(dir)
    const runtime = createUtilityRuntime({
      dataDir: join(dir, 'data'),
      dbPath: join(dir, 'ade.sqlite'),
      skillsDir: join(dir, 'no-skills')
    })
    const store = runtime.store
    try {
      const project = store.createProject({ name: '完成 IPC 门禁', category: 'SaaS' })
      const upstream = store.createTask({ projectId: project.id, title: '未完成上游', agentRole: 'coordinator' })
      const downstream = store.createTask({
        projectId: project.id,
        title: '下游任务',
        agentRole: 'coordinator',
        dependsOnTaskIds: [upstream.id]
      })

      const raw = await runtime.handleRequest({
        id: 'raw-done',
        method: IPC_CHANNELS.TASKS_UPDATE_STATUS,
        params: { taskId: downstream.id, status: 'done', summary: '绕过尝试' }
      })
      expect(raw.ok).toBe(false)
      expect(raw.error).toContain('无法完成任务')
      expect(store.getTask(downstream.id)?.status).toBe('todo')
      expect(store.listTaskDependencies(downstream.id)).toHaveLength(1)

      const transition = await runtime.handleRequest({
        id: 'transition-done',
        method: IPC_CHANNELS.TASKS_TRANSITION,
        params: { taskId: downstream.id, toStatus: 'done', actor: 'user', reason: '绕过尝试' }
      })
      expect(transition.ok).toBe(false)
      expect(transition.error).toContain('无法完成任务')
      expect(store.getTask(downstream.id)?.status).toBe('todo')
    } finally {
      store.close()
    }
  })

  it('人工验收批准被未完成上游拒绝；退回仍可正常生效', () => {
    const store = makeStore()
    const dir = mkdtempSync(join(tmpdir(), 'tk-d5-review-dep-'))
    dirs.push(dir)
    try {
      const project = store.createProject({ name: '验收依赖门禁', category: 'SaaS' })
      const upstream = store.createTask({ projectId: project.id, title: '未完成上游', agentRole: 'coordinator' })
      const task = store.createTask({
        projectId: project.id,
        title: '待验收交付',
        agentRole: 'coordinator',
        dependsOnTaskIds: [upstream.id]
      })
      const assetId = attachDocument(store, dir, task)
      store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'user' })

      expect(() => store.reviewTask({
        taskId: task.id,
        decision: 'approve',
        actor: 'user',
        candidateArtifactId: assetId,
        candidateVersionNo: 1,
        feedback: '尝试验收'
      })).toThrow(/无法验收：.*未完成上游/s)
      expect(store.getTask(task.id)?.status).toBe('review')
      expect(store.listAuditLogs(project.id, 100, task.id).some(
        (log) => log.action === 'task.review_approved'
      )).toBe(false)

      store.reviewTask({
        taskId: task.id,
        decision: 'reject',
        actor: 'user',
        candidateArtifactId: assetId,
        candidateVersionNo: 1,
        feedback: '先退回等待上游'
      })
      expect(store.getTask(task.id)?.status).toBe('todo')

      store.transitionTask({ taskId: upstream.id, toStatus: 'done', actor: 'user' })
      store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'user' })
      expect(store.reviewTask({
        taskId: task.id,
        decision: 'approve',
        actor: 'user',
        candidateArtifactId: assetId,
        candidateVersionNo: 1,
        feedback: '上游已完成，验收通过'
      }).status).toBe('done')
    } finally {
      store.close()
    }
  })
})

describe('D5 A1 审查修复 · 发布审批与登记的依赖门禁', () => {
  it('真实 IPC：发布审批和登记都在依赖未满足时拒绝，上游完成后放行并保留去重幂等', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-d5-publish-dep-'))
    dirs.push(dir)
    const runtime = createUtilityRuntime({
      dataDir: join(dir, 'data'),
      dbPath: join(dir, 'ade.sqlite'),
      skillsDir: join(dir, 'no-skills')
    })
    const store = runtime.store
    try {
      const project = store.createProject({ name: '发布依赖门禁', category: '推广' })
      const account = store.createAccountTrack({
        projectId: project.id,
        name: '运营号',
        platform: 'x',
        accountKind: 'x_profile',
        stage: 'warmup'
      })
      const content = store.createTask({
        projectId: project.id,
        title: '内容',
        taskType: 'general',
        agentRole: 'coordinator',
        accountTrackId: account.id
      })
      const blocker = store.createTask({
        projectId: project.id,
        title: '未签收必需环节',
        agentRole: 'coordinator'
      })
      const publish = store.createTask({
        projectId: project.id,
        title: '发布',
        taskType: 'publish',
        agentRole: 'channel_x',
        accountTrackId: account.id,
        dependsOnTaskIds: [content.id, blocker.id]
      })

      const asset = await assembleContentPackage(store, join(dir, 'data'), {
        taskId: content.id,
        type: 'text',
        body: '这是一条等待前置签收的发布内容。',
        assetIds: [],
        destinationUrl: 'https://example.com/product',
        hashtags: ['#发布']
      })
      store.updateTask({ taskId: publish.id, targetArtifactId: asset.id })
      store.reviewTask({ taskId: content.id, decision: 'approve', actor: 'user', candidateArtifactId: asset.id })

      const beforeApproval = store.listApprovals(project.id)
      const blockedApproval = await runtime.handleRequest({
        id: 'publish-approval-blocked',
        method: IPC_CHANNELS.PUBLISH_REQUEST_APPROVAL,
        params: { taskId: publish.id, actor: 'user' }
      })
      expect(blockedApproval.ok).toBe(false)
      expect(blockedApproval.error).toContain('等待上游任务')
      expect(store.listApprovals(project.id)).toEqual(beforeApproval)
      expect(store.getTask(publish.id)?.status).toBe('todo')

      store.transitionTask({ taskId: blocker.id, toStatus: 'done', actor: 'user' })
      const requested = await runtime.handleRequest({
        id: 'publish-approval-ok',
        method: IPC_CHANNELS.PUBLISH_REQUEST_APPROVAL,
        params: { taskId: publish.id, actor: 'user' }
      })
      expect(requested.ok).toBe(true)
      const approval = requested.result as { id: string }
      const approved = store.resolveApproval(approval.id, 'approved')
      expect(store.getTask(publish.id)?.status).toBe('needs_you')

      // 审批后前置被重新打开：登记必须再次核对依赖，且不留下发布记录
      store.transitionTask({ taskId: blocker.id, toStatus: 'todo', actor: 'user' })
      const registerInput = {
        taskId: publish.id,
        accountTrackId: account.id,
        artifactId: asset.id,
        platformContentId: '900001',
        publishedUrl: 'https://x.com/account/status/900001',
        publishedAt: approved.resolvedAt!,
        evidenceRef: '平台导出记录 #900001'
      }
      const blockedRegister = await runtime.handleRequest({
        id: 'publish-register-blocked',
        method: IPC_CHANNELS.PUBLISH_REGISTER,
        params: registerInput
      })
      expect(blockedRegister.ok).toBe(false)
      expect(blockedRegister.error).toContain('等待上游任务')
      expect(store.listPublishRecords(project.id)).toEqual([])
      expect(store.getTask(publish.id)?.status).toBe('needs_you')

      store.transitionTask({ taskId: blocker.id, toStatus: 'done', actor: 'user' })
      const registered = await runtime.handleRequest({
        id: 'publish-register-ok',
        method: IPC_CHANNELS.PUBLISH_REGISTER,
        params: registerInput
      })
      expect(registered.ok).toBe(true)
      expect(store.getTask(publish.id)?.status).toBe('done')

      // 去重路径保留：上游重开后同一发布记录仍按幂等返回
      store.transitionTask({ taskId: blocker.id, toStatus: 'todo', actor: 'user' })
      const deduplicated = await runtime.handleRequest({
        id: 'publish-register-dedup',
        method: IPC_CHANNELS.PUBLISH_REGISTER,
        params: registerInput
      })
      expect(deduplicated.ok).toBe(true)
      expect((deduplicated.result as { deduplicated: boolean }).deduplicated).toBe(true)
    } finally {
      store.close()
    }
  })
})

interface ManagerFixture {
  store: AdeStore
  projectId: string
  planId: string
  required: Task
  settings: ReturnType<typeof getManagerSettings>
}

function managerFixture(policy?: Partial<ManagerPolicy>): ManagerFixture {
  const store = makeStore()
  const project = store.createProject({
    name: 'Manager 最新授权复核',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: project.id })
  const upstream = store.createTask({
    projectId: project.id,
    title: '上游交付',
    agentRole: 'coordinator',
    execution: genericDocumentExecution()
  })
  const required = store.createTask({
    projectId: project.id,
    title: '必需检查',
    agentRole: 'coordinator',
    dependsOnTaskIds: [upstream.id],
    acceptanceCriteria: ['覆盖全部场景', '证据可追踪'],
    execution: genericDocumentExecution()
  })
  const planId = 'd5-a1-r2-manager'
  savePlanConfirmation(store, planId, project.id, [upstream.id, required.id])
  savePlanTaskKeys(store, planId, [
    { taskKey: 'upstream', taskId: upstream.id },
    { taskKey: 'required', taskId: required.id }
  ])
  const settings = updateManagerSettings(store, project.id, {
    enabled: true,
    policy: {
      autoReprioritizePendingTasks: true,
      maxAdditionalTasks: 2,
      ...policy
    }
  })
  return { store, projectId: project.id, planId, required, settings }
}

function managerItem(partial: Partial<PlanPreviewItem> & Pick<PlanPreviewItem, 'key' | 'title'>): PlanPreviewItem {
  return {
    deliverable: '检查报告',
    description: '补充独立检查',
    taskType: 'general',
    agentRole: 'coordinator',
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
    ...partial
  }
}

function managerAction(fx: ManagerFixture, actionId: string, changes: PlanPatch['changes']): ManagerActionEnvelope {
  const payload: PlanPatch = {
    planId: fx.planId,
    expectedVersion: 1,
    reason: 'Manager 最新授权复核',
    changes
  }
  return {
    actionId,
    projectId: fx.projectId,
    targetRef: fx.planId,
    expectedVersion: 1,
    reason: payload.reason,
    action: { kind: 'propose_plan_patch', payload }
  }
}

function managerState(fx: ManagerFixture): unknown {
  return {
    plan: getPlanConfirmation(fx.store, fx.planId),
    tasks: fx.store.listTasks(fx.projectId),
    dependencies: fx.store.listTasks(fx.projectId).map((task) => ({
      taskId: task.id,
      dependencies: fx.store.listTaskDependencies(task.id)
    })),
    ledger: listManagerActionLedger(fx.store, fx.projectId),
    audit: fx.store.listAuditLogs(fx.projectId).filter((row) => row.action !== 'manager.settings_updated')
  }
}

function liveAuthTool(
  fx: ManagerFixture,
  afterAuthorization: () => void,
  startWorkflow: () => void,
  afterGraphValidation?: () => void
) {
  return createManagerActionTool({
    store: fx.store,
    projectId: fx.projectId,
    policy: fx.settings.policy,
    authorizationRevision: fx.settings.revision,
    liveAuthorization: () => {
      const live = getManagerSettings(fx.store, fx.projectId)
      return {
        policy: live.policy,
        enabled: live.enabled,
        paused: Boolean(fx.store.getBotState(fx.projectId)?.paused),
        revision: live.revision
      }
    },
    afterPlanPatchAuthorization: afterAuthorization,
    ...(afterGraphValidation ? { afterPlanPatchGraphValidation: afterGraphValidation } : {}),
    startWorkflow
  })
}

describe('D5 A1 审查修复 · Manager 最终写入事务复核最新授权', () => {
  let fx: ManagerFixture

  beforeEach(() => {
    fx = managerFixture()
  })

  afterEach(() => {
    fx.store.close()
  })

  it('推理期间关闭自动调整权限：事务内按最新设置拒绝且零副作用', async () => {
    let starts = 0
    let changed = 0
    const tool = liveAuthTool(fx, () => {
      changed += 1
      updateManagerSettings(fx.store, fx.projectId, { policy: { autoReprioritizePendingTasks: false } })
    }, () => {
      starts += 1
    })
    const action = managerAction(fx, 'revoke-switch', [{
      type: 'update_pending_task',
      taskKey: 'required',
      patch: { priority: 'P0' }
    }])
    const before = managerState(fx)

    const receipt = await tool.execute(action)

    expect(changed).toBe(1)
    expect(receipt.status, receipt.reason).toBe('rejected')
    expect(receipt.reason).toContain('未授权自动调整待处理计划')
    expect(managerState(fx)).toEqual(before)
    expect(starts).toBe(0)
  })

  it('推理期间降低 maxAdditionalTasks：事务内复核剩余额度并拒绝新增任务', async () => {
    let starts = 0
    const tool = liveAuthTool(fx, () => {
      updateManagerSettings(fx.store, fx.projectId, { policy: { maxAdditionalTasks: 0 } })
    }, () => {
      starts += 1
    })
    const action = managerAction(fx, 'quota-lowered', [{
      type: 'add_task',
      item: managerItem({ key: 'extra', title: '补充检查' })
    }])
    const before = managerState(fx)

    const receipt = await tool.execute(action)

    expect(receipt.status, receipt.reason).toBe('rejected')
    expect(receipt.reason).toContain('新增任务数超过上限')
    expect(managerState(fx)).toEqual(before)
    expect(starts).toBe(0)
  })

  it('推理期间关闭 Manager：事务内返回 approval_required 且不落任何变更', async () => {
    let starts = 0
    const tool = liveAuthTool(fx, () => {
      updateManagerSettings(fx.store, fx.projectId, { enabled: false })
    }, () => {
      starts += 1
    })
    const action = managerAction(fx, 'disable-during-turn', [{
      type: 'update_pending_task',
      taskKey: 'required',
      patch: { priority: 'P0' }
    }])
    const before = managerState(fx)

    const receipt = await tool.execute(action)

    expect(receipt.status, receipt.reason).toBe('approval_required')
    expect(receipt.reason).toContain('Manager 已关闭')
    expect(managerState(fx)).toEqual(before)
    expect(starts).toBe(0)
  })

  it('非 PlanPatch 动作同样在最终事务内按最新设置复核授权', async () => {
    const failed = fx.store.createTask({
      projectId: fx.projectId,
      title: '待恢复任务',
      agentRole: 'coordinator',
      execution: genericDocumentExecution()
    })
    const failedTask = fx.store.transitionTask({
      taskId: failed.id,
      toStatus: 'failed',
      actor: 'bot',
      reason: '测试失败'
    })
    updateManagerSettings(fx.store, fx.projectId, {
      policy: { autoRecoverFailedTasks: false }
    })
    let starts = 0
    const stalePolicy: ManagerPolicy = {
      ...fx.settings.policy,
      autoRecoverFailedTasks: true,
      maxRecoveryAttempts: 2
    }
    const tool = createManagerActionTool({
      store: fx.store,
      projectId: fx.projectId,
      policy: stalePolicy,
      authorizationRevision: fx.settings.revision,
      liveAuthorization: () => {
        const live = getManagerSettings(fx.store, fx.projectId)
        return {
          policy: live.policy,
          enabled: live.enabled,
          paused: Boolean(fx.store.getBotState(fx.projectId)?.paused),
          revision: live.revision
        }
      },
      startWorkflow: () => {
        starts += 1
      }
    })
    const action: ManagerActionEnvelope = {
      actionId: 'non-plan-live-revoke',
      projectId: fx.projectId,
      targetRef: failedTask.id,
      expectedVersion: managerTaskStateVersion(failedTask),
      reason: '恢复失败任务',
      action: { kind: 'resolve_blocker', payload: { taskId: failedTask.id, strategy: 'retry' } }
    }

    const receipt = await tool.execute(action)

    expect(receipt.status, receipt.reason).toBe('rejected')
    expect(receipt.reason).toContain('未授权自动恢复失败任务')
    expect(fx.store.getTask(failedTask.id)?.status).toBe('failed')
    expect(listManagerActionLedger(fx.store, fx.projectId)).toHaveLength(0)
    expect(starts).toBe(0)
  })

  it('推理期间暂停项目：事务内返回 approval_required 且不落任何变更', async () => {
    let starts = 0
    const tool = liveAuthTool(fx, () => {
      fx.store.setBotPaused(fx.projectId, true)
    }, () => {
      starts += 1
    })
    const action = managerAction(fx, 'pause-during-turn', [{
      type: 'update_pending_task',
      taskKey: 'required',
      patch: { priority: 'P0' }
    }])
    const before = managerState(fx)

    const receipt = await tool.execute(action)

    expect(receipt.status).toBe('approval_required')
    expect(receipt.reason).toContain('项目已暂停')
    expect(managerState(fx)).toEqual(before)
    expect(starts).toBe(0)
  })

  it('授权版本变化但权限未变：拒绝旧授权下的提交，需按最新版本重提', async () => {
    let starts = 0
    const tool = liveAuthTool(fx, () => {
      updateManagerSettings(fx.store, fx.projectId, {})
    }, () => {
      starts += 1
    })
    const action = managerAction(fx, 'revision-changed', [{
      type: 'update_pending_task',
      taskKey: 'required',
      patch: { priority: 'P0' }
    }])
    const before = managerState(fx)

    const receipt = await tool.execute(action)

    expect(receipt.status, receipt.reason).toBe('rejected')
    expect(receipt.reason).toContain('授权已更新')
    expect(managerState(fx)).toEqual(before)
    expect(starts).toBe(0)
  })

  it('最终图校验后撤权：beforeWrite 按最新设置再次授权并拒绝，不落计划版本与账本', async () => {
    let starts = 0
    let graphHooks = 0
    const tool = liveAuthTool(fx, () => undefined, () => {
      starts += 1
    }, () => {
      graphHooks += 1
      updateManagerSettings(fx.store, fx.projectId, { policy: { autoReprioritizePendingTasks: false } })
    })
    const action = managerAction(fx, 'revoke-after-graph', [{
      type: 'update_pending_task',
      taskKey: 'required',
      patch: { priority: 'P0' }
    }])
    const before = managerState(fx)

    const receipt = await tool.execute(action)

    expect(graphHooks).toBe(1)
    expect(receipt.status, receipt.reason).toBe('rejected')
    expect(receipt.reason).toContain('未授权自动调整待处理计划')
    expect(managerState(fx)).toEqual(before)
    expect(starts).toBe(0)
  })

  it('未发生授权变化时安全补丁仍按最新设置自动生效', async () => {
    let starts = 0
    const tool = liveAuthTool(fx, () => undefined, () => {
      starts += 1
    })
    const action = managerAction(fx, 'still-authorized', [{
      type: 'update_pending_task',
      taskKey: 'required',
      patch: { priority: 'P0' }
    }])

    const receipt = await tool.execute(action)

    expect(receipt.status, receipt.reason).toBe('applied')
    expect(getPlanConfirmation(fx.store, fx.planId)?.version).toBe(2)
    expect(fx.store.getTask(fx.required.id)?.priority).toBe('P0')
    expect(starts).toBe(1)
  })

  it('生产 Manager 回合接线：模型推理期间撤权，最终写入按持久设置拒绝', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-d5-manager-live-auth-'))
    dirs.push(dir)
    allowFreeManagerRuntime(fx.store, fx.projectId, 'cli_codex')
    const initialPriority = fx.store.getTask(fx.required.id)?.priority
    let calls = 0
    const runner = (async () => {
      calls += 1
      if (calls === 1) {
        updateManagerSettings(fx.store, fx.projectId, {
          policy: { autoReprioritizePendingTasks: false }
        })
        return {
          data: {
            reply: '申请调整计划。',
            actions: [{
              actionId: 'runtime-live-revoke',
              targetRef: fx.planId,
              expectedVersion: 1,
              reason: '模型推理期间撤权',
              action: {
                kind: 'propose_plan_patch',
                payload: {
                  planId: fx.planId,
                  expectedVersion: 1,
                  reason: '模型推理期间撤权',
                  changes: [{
                    type: 'update_pending_task',
                    taskKey: 'required',
                    patch: { priority: 'P0' }
                  }]
                }
              }
            }]
          },
          modelUsed: 'test-model'
        }
      }
      return { data: { reply: '动作未获授权，等待处理。' }, modelUsed: 'test-model' }
    }) as unknown as typeof runStructuredCli
    const runnerInstance = createManagerTurnRunner({
      store: fx.store,
      dataDir: dir,
      cliRunnerOverride: runner,
      getSkills: () => []
    })
    const binding: RuntimeBinding = {
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      modelOverride: null,
      effort: null,
      mediaRuntimeId: null,
      enableAiMediaGen: false,
      scope: 'project',
      updatedAt: new Date().toISOString()
    }

    const result = await runnerInstance.run({
      projectId: fx.projectId,
      text: '请调整计划优先级',
      binding
    })

    expect(calls).toBeGreaterThanOrEqual(1)
    expect(result.result.receipts[0]).toMatchObject({
      actionId: 'runtime-live-revoke',
      status: 'rejected'
    })
    expect(result.result.receipts[0]?.reason).toContain('未授权自动调整待处理计划')
    expect(getPlanConfirmation(fx.store, fx.planId)?.version).toBe(1)
    expect(fx.store.getTask(fx.required.id)?.priority).toBe(initialPriority)
    expect(listManagerActionLedger(fx.store, fx.projectId)).toHaveLength(0)
  })
})
