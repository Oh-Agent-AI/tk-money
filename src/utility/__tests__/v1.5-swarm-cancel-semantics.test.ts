/**
 * 蜂群调度 V0.2 包 A：取消语义（规格 §4、§7 A 组）。
 *
 * 上游取消后下游一律留在待办：循环不再级联取消、CEO 卡上的取消只取消点名的任务、
 * 工单补丁不再隐式取消后代；下游由依赖闸挡住并显示「上游已取消」，
 * 宿主记 task_blocked 事件交给管家改依赖、补任务或明确取消，处理不了才给 CEO 发卡。
 * 全部用内存库与假的 runTask，不调真实引擎。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Task, TaskStatus } from '../../shared/contracts'
import type { ManagerActionEnvelope } from '../../shared/manager-contracts'
import type { WorkOrderCriterion, WorkOrderProposalContent } from '../../shared/work-order-contracts'
import { WorkOrderCoverageError, type WorkOrderPatch } from '../../shared/work-order-coverage-contracts'
import { genericDocumentExecution } from '../../shared/execution'
import { evaluateDependency } from '../bot/dependency-gate'
import { buildAction } from '../bot/messages'
import { applyBotAction } from '../bot/actions'
import { createManagerActionTool } from '../bot/manager-executor'
import { renderManagerEventBatch } from '../bot/manager-events'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { createBotRuntime } from '../bot/runtime'
import { runWorkflowLoop } from '../bot/workflow'
import { getManagerEvent, listPendingManagerEvents } from '../db/manager-events'
import { getManagerSettings, updateManagerSettings } from '../db/manager-policy'
import { confirmOrder, createWorkOrderProposal, getWorkOrder, linkTask, submitWorkOrderProposal } from '../db/work-orders'
import { applyWorkOrderPatch, previewWorkOrderPatch } from '../db/work-order-coverage'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import type { runStructuredCli } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'
import { allowFreeManagerRuntime } from './manager-cost-test-support'

let store: AdeStore
let projectId: string
let tempDir: string

beforeEach(() => {
  store = new AdeStore(':memory:')
  projectId = store.createProject({
    name: '取消语义',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  }).id
  tempDir = mkdtempSync(join(tmpdir(), 'ade-swarm-cancel-'))
  // 与夹具一致：默认解锁后显式关闭，需要管家的事件用例再显式打开
  updateManagerSettings(store, projectId, { enabled: false })
})

afterEach(() => {
  store.close()
  rmSync(tempDir, { recursive: true, force: true })
})

function makeTask(title: string, status: TaskStatus = 'todo', parentTaskId: string | null = null): Task {
  const task = store.createTask({
    projectId,
    title,
    taskType: 'general',
    agentRole: 'creative',
    parentTaskId
  })
  if (status !== 'todo') {
    store.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, task.id)
  }
  return store.getTask(task.id)!
}

function relate(task: Task, ...upstreams: Task[]): void {
  store.replaceTaskDependencies({
    projectId,
    taskId: task.id,
    dependencies: upstreams.map((upstream) => ({ upstreamTaskId: upstream.id, sourceMask: 1 }))
  })
}

async function runOneRound(): Promise<Awaited<ReturnType<typeof runWorkflowLoop>>> {
  return runWorkflowLoop({
    store,
    guardrails: new GuardrailEngine(store, getToolSpec),
    dataDir: tempDir,
    projectId,
    runTask: async () => {
      throw new Error('A 组用例不应派工')
    },
    isCancelled: () => false,
    failureCounts: new Map()
  })
}

function needsYouCards(): ReturnType<AdeStore['listBotMessages']> {
  return store.listBotMessages(projectId).filter((m) => m.kind === 'needs_you')
}

function taskBlockedEventCount(): number {
  const row = store.db
    .prepare("SELECT COUNT(*) AS n FROM manager_events WHERE project_id = ? AND type = 'task_blocked'")
    .get(projectId) as { n?: unknown }
  return Number(row.n ?? 0)
}

/** 管家回合的测试装配：绑一个免费运行时，用假的 CLI 返回一句正常回复（不执行任何管理动作）。 */
function managerBot(): ReturnType<typeof createBotRuntime> {
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
  allowFreeManagerRuntime(store, projectId, 'cli_codex')
  updateManagerSettings(store, projectId, { enabled: true })
  const cliRunner = (async () => ({
    data: { reply: '已核对上游取消事件，本轮没有需要执行的动作。' },
    modelUsed: 'stub'
  })) as unknown as typeof runStructuredCli
  return createBotRuntime({
    store,
    guardrails: new GuardrailEngine(store, getToolSpec),
    dataDir: tempDir,
    getSkills: () => [],
    cliRunnerOverride: cliRunner
  })
}

describe('A1/A2 循环不再自动取消下游', () => {
  it('A1 单上游已取消：跑一轮循环下游仍是待办，没有「跳过该任务」的记录', async () => {
    const a = makeTask('A：已取消的上游', 'cancelled')
    const b = makeTask('B：等待中的下游', 'todo', a.id)

    await runOneRound()

    expect(store.getTask(b.id)?.status).toBe('todo')
    expect(store.getTask(a.id)?.status).toBe('cancelled')
    const skipAudits = store
      .listAuditLogs(projectId, 200)
      .filter((entry) => entry.action === 'task.transition' && entry.reason?.includes('跳过该任务'))
    expect(skipAudits).toEqual([])
  })

  it('A2 递归链 A→B→C：A 取消后跑一轮，B、C 都还是待办', async () => {
    const a = makeTask('A：链头', 'cancelled')
    const b = makeTask('B：链中', 'todo', a.id)
    const c = makeTask('C：链尾', 'todo', b.id)

    await runOneRound()

    expect(store.getTask(a.id)?.status).toBe('cancelled')
    expect(store.getTask(b.id)?.status).toBe('todo')
    expect(store.getTask(c.id)?.status).toBe('todo')
  })
})

describe('A3 依赖闸对已取消上游的文案', () => {
  it('A3 单上游已取消与多上游含已取消都是「上游已取消」，运行中上游仍是「等待上游任务完成」', () => {
    const cancelled = makeTask('A：取消上游', 'cancelled')
    const done = makeTask('B：完成上游', 'done')
    const single = makeTask('C：单上游下游')
    relate(single, cancelled)
    const multi = makeTask('D：多上游汇合')
    relate(multi, cancelled, done)
    const running = makeTask('E：运行中上游', 'running')
    const waiting = makeTask('F：等运行中的下游')
    relate(waiting, running)

    const singleDecision = evaluateDependency(store, single)
    expect(singleDecision.satisfied).toBe(false)
    expect(singleDecision.blockedReason).toBe('上游已取消')
    expect(singleDecision.detail).toContain('不会自动取消')

    const multiDecision = evaluateDependency(store, multi)
    expect(multiDecision.satisfied).toBe(false)
    expect(multiDecision.blockedReason).toBe('上游已取消')
    expect(multiDecision.detail).toContain('不会自动取消')

    const waitingDecision = evaluateDependency(store, waiting)
    expect(waitingDecision.satisfied).toBe(false)
    expect(waitingDecision.blockedReason).toBe('等待上游任务完成')
  })
})

describe('A9 CEO 卡上的取消只取消点名的任务', () => {
  it('A9 取消 A 后链上的 B、C 留在待办，多上游汇合与无关任务不动', async () => {
    const a = makeTask('A：点取消的根卡')
    const other = makeTask('B：另一前置', 'done')
    const b = makeTask('C：单依赖链下游', 'todo', a.id)
    const c = makeTask('D：单依赖链孙卡', 'todo', b.id)
    const multi = makeTask('E：多上游汇合', 'todo', a.id)
    const unrelated = makeTask('F：无关任务')
    relate(multi, a, other)
    const starts: string[] = []
    const message = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'needs_you',
      text: '取消测试',
      taskId: a.id,
      actions: [buildAction({ type: 'cancel_task', label: '取消', taskId: a.id })]
    })

    await applyBotAction({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: tempDir,
      runTask: async () => {
        throw new Error('不应派工')
      },
      startWorkflow: (id) => {
        starts.push(id)
      },
      resetTaskFailures: () => undefined
    }, { projectId, message, action: message.actions[0] })

    expect(store.getTask(a.id)?.status).toBe('cancelled')
    expect(store.getTask(b.id)?.status).toBe('todo')
    expect(store.getTask(c.id)?.status).toBe('todo')
    expect(store.getTask(multi.id)?.status).toBe('todo')
    expect(store.getTask(unrelated.id)?.status).toBe('todo')
    const cancelAudits = store
      .listAuditLogs(projectId, 200)
      .filter((entry) => entry.action === 'task.transition' && entry.reason?.includes('CEO 指示取消'))
    expect(cancelAudits.map((entry) => entry.taskId)).toEqual([a.id])
    expect(starts).toEqual([projectId])
  })
})

describe('A4 信号：管家事件、卡与兜底升级', () => {
  it('A4a 管家开启：记一条 task_blocked 事件（类型、ref、payload、事件 id），不发卡；再跑一轮不重复记', async () => {
    updateManagerSettings(store, projectId, { enabled: true })
    const a = makeTask('A：已取消的上游', 'cancelled')
    const b = makeTask('B：等待中的下游', 'todo', a.id)

    await runOneRound()
    await runOneRound()

    const expectedId = `task_blocked:${b.id}:${a.id}:${store.getTask(a.id)!.updatedAt}`
    const record = getManagerEvent(store, expectedId)
    expect(record).not.toBeNull()
    expect(record?.type).toBe('task_blocked')
    expect(record?.ref).toBe(b.id)
    expect(record?.status).toBe('pending')
    expect(JSON.parse(record!.payloadJson)).toEqual({
      upstreamTaskId: a.id,
      upstreamTitle: 'A：已取消的上游',
      reason: 'upstream_cancelled'
    })
    // 只记一条：同一个上游同一次取消再跑一轮不重复记；管家开启时不直接给 CEO 发卡
    expect(taskBlockedEventCount()).toBe(1)
    expect(needsYouCards()).toHaveLength(0)
    expect(store.getTask(b.id)?.status).toBe('todo')

    // 唤醒简报里看得到这条事件、下游/上游任务与处理指引
    const wakeText = renderManagerEventBatch([record!], { store })
    expect(wakeText).toContain('task_blocked')
    expect(wakeText).toContain(`"eventId":"${expectedId}"`)
    expect(wakeText).toContain(`"upstreamTaskId":"${a.id}"`)
    expect(wakeText).toContain('宿主不会自动取消它')
  })

  it('A4a 下游有两个已取消的上游：每个（下游，上游）对记一条事件，各自的事件 id 不同', async () => {
    updateManagerSettings(store, projectId, { enabled: true })
    const a1 = makeTask('A1：取消上游', 'cancelled')
    const a2 = makeTask('A2：取消上游', 'cancelled')
    const b = makeTask('B：汇合下游', 'todo')
    relate(b, a1, a2)

    await runOneRound()

    expect(taskBlockedEventCount()).toBe(2)
    expect(getManagerEvent(store, `task_blocked:${b.id}:${a1.id}:${store.getTask(a1.id)!.updatedAt}`)).not.toBeNull()
    expect(getManagerEvent(store, `task_blocked:${b.id}:${a2.id}:${store.getTask(a2.id)!.updatedAt}`)).not.toBeNull()
    expect(needsYouCards()).toHaveLength(0)
  })

  it('A4b 管家关闭：不记事件，直接发一张带标记的卡（文案、按钮、标记），再跑一轮不重复发', async () => {
    const a = makeTask('A：已取消的上游', 'cancelled')
    const b = makeTask('B：等待中的下游', 'todo', a.id)

    const first = await runOneRound()
    expect(first.waitingOnHuman).toBe(true)
    expect(taskBlockedEventCount()).toBe(0)
    const cards = needsYouCards()
    expect(cards).toHaveLength(1)
    expect(cards[0]!.taskId).toBe(b.id)
    expect(cards[0]!.text).toBe(
      '【上游已取消】任务「B：等待中的下游」在等：上游「A：已取消的上游」已取消，本任务不会自动取消。请修改计划补充或替换依赖，或明确取消它。'
    )
    expect(cards[0]!.text).toContain('上游已取消')
    expect(cards[0]!.actions.map((x) => x.type)).toEqual(['open_task', 'cancel_task'])
    expect(cards[0]!.actedAt).toBeNull()

    const second = await runOneRound()
    expect(needsYouCards()).toHaveLength(1)
    expect(second.waitingOnHuman).toBe(true)
  })

  it('A4d 事件还在排队（未处理）时不发卡', async () => {
    managerBot()
    const a = makeTask('A：已取消的上游', 'cancelled')
    const b = makeTask('B：等待中的下游', 'todo', a.id)

    await runOneRound()
    await runOneRound()

    const pending = listPendingManagerEvents(store, projectId, 50, new Date(Date.now() + 60_000).toISOString())
    expect(pending.filter((event) => event.type === 'task_blocked')).toHaveLength(1)
    expect(pending[0]!.status).toBe('pending')
    expect(needsYouCards()).toHaveLength(0)
  })

  it('A4c 兜底升级：事件处理完，下游仍被同一个已取消的上游挡着 → 发卡（文案标明管家处理后仍未解决）', async () => {
    const bot = managerBot()
    const a = makeTask('A：已取消的上游', 'cancelled')
    const b = makeTask('B：等待中的下游', 'todo', a.id)

    await runOneRound()
    expect(needsYouCards()).toHaveLength(0)
    const drained = await bot.processManagerEvents(projectId, { force: true })
    expect(drained.status).toBe('processed')

    const cards = needsYouCards()
    expect(cards).toHaveLength(1)
    expect(cards[0]!.taskId).toBe(b.id)
    expect(cards[0]!.text).toBe(
      '【上游已取消】任务「B：等待中的下游」在等：上游「A：已取消的上游」已取消，管家处理后仍未解决，本任务不会自动取消。请修改计划补充或替换依赖，或明确取消它。'
    )
    expect(cards[0]!.actions.map((x) => x.type)).toEqual(['open_task', 'cancel_task'])

    // 再处理一轮（没有新事件）不会重复发卡
    await bot.processManagerEvents(projectId, { force: true })
    expect(needsYouCards()).toHaveLength(1)
  })

  it('A4c 兜底升级：管家把依赖改掉了 → 不发卡', async () => {
    const bot = managerBot()
    const a = makeTask('A：已取消的上游', 'cancelled')
    const b = makeTask('B：等待中的下游', 'todo', a.id)
    const d = makeTask('D：替代的已完成上游', 'done')

    await runOneRound()
    relate(b, d)
    const drained = await bot.processManagerEvents(projectId, { force: true })
    expect(drained.status).toBe('processed')
    expect(needsYouCards()).toHaveLength(0)
  })

  it('A4c 兜底升级：管家取消了下游 → 不发卡', async () => {
    const bot = managerBot()
    const a = makeTask('A：已取消的上游', 'cancelled')
    const b = makeTask('B：等待中的下游', 'todo', a.id)

    await runOneRound()
    store.transitionTask({ taskId: b.id, toStatus: 'cancelled', actor: 'manager', reason: 'Manager 取消任务' })
    const drained = await bot.processManagerEvents(projectId, { force: true })
    expect(drained.status).toBe('processed')
    expect(needsYouCards()).toHaveLength(0)
  })

  it('A4c 兜底升级：任务上已有未处理的同类卡 → 不重复发', async () => {
    const a = makeTask('A：已取消的上游', 'cancelled')
    const b = makeTask('B：等待中的下游', 'todo', a.id)
    // 先让管家关闭时的扫描发一张卡
    await runOneRound()
    expect(needsYouCards()).toHaveLength(1)
    // 再打开管家、记事件、处理完——已有未处理同类卡，不再发第二张
    const bot = managerBot()
    await runOneRound()
    const drained = await bot.processManagerEvents(projectId, { force: true })
    expect(drained.status).toBe('processed')
    const cards = needsYouCards()
    expect(cards).toHaveLength(1)
    expect(cards[0]!.text).not.toContain('管家处理后仍未解决')
  })

  it('A4c 兜底升级：管家已经升级（任务转 needs_you）→ 不发卡', async () => {
    const bot = managerBot()
    const a = makeTask('A：已取消的上游', 'cancelled')
    const b = makeTask('B：等待中的下游', 'todo', a.id)

    await runOneRound()
    const policy = { ...getManagerSettings(store, projectId).policy, maxRecoveryAttempts: 0 }
    const tool = createManagerActionTool({ store, projectId, policy })
    const receipt = await tool.execute({
      actionId: 'escalate-blocked', projectId, targetRef: b.id,
      expectedVersion: managerTaskStateVersion(store.getTask(b.id)!),
      reason: '上游已取消，需要 CEO 决定',
      action: { kind: 'resolve_blocker', payload: { taskId: b.id, strategy: 'escalate' } }
    })
    expect(receipt.status).toBe('applied')
    expect(store.getTask(b.id)?.status).toBe('needs_you')
    expect(store.listBotMessages(projectId).filter(m => m.taskId === b.id && m.kind === 'needs_you')).toHaveLength(1)
    const drained = await bot.processManagerEvents(projectId, { force: true })
    expect(drained.status).toBe('processed')
    expect(store.listBotMessages(projectId).filter(m => m.taskId === b.id && m.kind === 'needs_you')).toHaveLength(1)
  })
})

describe('A5 工单补丁取消不再级联', () => {
  const NOW = '2026-12-17T04:00:00.000Z'

  function workOrderFixture(): { orderId: string; revision: number } {
    const criterion: WorkOrderCriterion = {
      id: 'registered',
      statement: '14 天内获得 100 名可归因的新注册用户',
      required: true,
      method: '注册后台按账号去重导出并核对活动码',
      scope: '指定渠道，14 天',
      source: '注册后台',
      target: { kind: 'number', operator: 'gte', value: 100, unit: '人' },
      window: {
        start: '2026-12-17T00:00:00.000+08:00',
        end: '2026-12-31T00:00:00.000+08:00',
        timezone: 'Asia/Shanghai'
      },
      verifier: 'growth_analyst'
    }
    const content: WorkOrderProposalContent = {
      title: 'WO-COV-001 指定渠道注册增长',
      ownerId: 'manager-1',
      planId: 'plan-cov-1',
      originalRef: {
        quote: '14 天内通过指定渠道获得 100 名可归因的新注册用户，广告支出为零。',
        sourceKind: 'chat',
        sourceId: 'msg-cov-1'
      },
      intent: {
        summary: '14 天内通过指定渠道获得 100 名可归因新注册用户。',
        expectedOutcome: '100 名去重注册用户'
      },
      constraints: [{ id: 'budget-zero', kind: 'budget', statement: '广告支出为零' }],
      criteria: [criterion],
      deadline: '2026-12-31T23:59:59.000Z',
      timezone: 'Asia/Shanghai',
      pendingAuthorizations: [],
      notes: null
    }
    const created = createWorkOrderProposal(store, { projectId, content })
    const submitted = submitWorkOrderProposal(store, {
      proposalId: created.proposal.id,
      expectedRevision: created.order.revision,
      actor: 'manager-1'
    })
    confirmOrder(store, {
      proposalId: submitted.proposal.id,
      expectedRevision: submitted.order.revision,
      requestId: 'cov-confirm-1',
      actor: 'ceo-1'
    })
    const order = getWorkOrder(store, created.order.id)!
    return { orderId: order.id, revision: order.revision }
  }

  it('A5 取消一个任务不再产生 cascaded_cancelled，cascadedTaskIds 为空；apply 之后后代仍是待办；唯一覆盖照报缺口照拒', () => {
    const { orderId, revision } = workOrderFixture()
    const a = makeTask('注册采集')
    const b = makeTask('整理注册数据', 'todo', a.id)
    const c = makeTask('审核注册数据', 'todo', b.id)
    const replacement = makeTask('同批替代采集')
    linkTask(store, { taskId: a.id, orderId, purpose: 'direct', criterionIds: ['registered'] })

    const patch: WorkOrderPatch = {
      orderId,
      expectedRevision: revision,
      reason: '取消唯一覆盖任务',
      operations: [{ type: 'cancel_task', taskId: a.id }]
    }
    const sim = previewWorkOrderPatch(store, patch, { now: NOW })
    expect(sim.allowed).toBe(false)
    expect(sim.rejectionCodes).toContain('COVERAGE_GAP')
    expect(sim.cascadedTaskIds).toEqual([])
    expect(sim.impact.cascadedTaskIds).toEqual([])
    expect(sim.taskChanges.map((item) => item.taskId)).toEqual([a.id])
    expect(sim.taskChanges.some((item) => item.kind === 'cascaded_cancelled')).toBe(false)
    expect(sim.newGapCriterionIds).toEqual(['registered'])
    expect(store.getTask(b.id)?.status).toBe('todo')

    // 缺口照报、补丁照拒；库里的任务一个都没动
    let err: unknown = null
    try {
      applyWorkOrderPatch(store, patch, { now: NOW })
    } catch (caught) {
      err = caught
    }
    expect(err).toBeInstanceOf(WorkOrderCoverageError)
    expect((err as WorkOrderCoverageError).code).toBe('COVERAGE_GAP')
    expect(store.getTask(a.id)?.status).toBe('todo')
    expect(store.getTask(b.id)?.status).toBe('todo')
    expect(store.getTask(c.id)?.status).toBe('todo')

    // 同批 link_task 补救后成功：取消的只有点名的 a，后代仍是待办
    const remediated: WorkOrderPatch = {
      orderId,
      expectedRevision: revision,
      reason: '取消旧采集并用新任务同批补救',
      operations: [
        { type: 'cancel_task', taskId: a.id },
        { type: 'link_task', taskId: replacement.id, criterionIds: ['registered'] }
      ]
    }
    const sim2 = previewWorkOrderPatch(store, remediated, { now: NOW })
    expect(sim2.allowed).toBe(true)
    expect(sim2.cascadedTaskIds).toEqual([])
    applyWorkOrderPatch(store, remediated, { now: NOW })
    expect(store.getTask(a.id)?.status).toBe('cancelled')
    expect(store.getTask(b.id)?.status).toBe('todo')
    expect(store.getTask(c.id)?.status).toBe('todo')
    expect(getWorkOrder(store, orderId)?.revision).toBe(revision + 1)
  })
})

describe('A6/A7/A8 其余口径', () => {
  it('A6 改依赖后恢复：把 B 的依赖换成已完成的 D，下一轮循环 B 被执行', async () => {
    const a = makeTask('A：已取消的上游', 'cancelled')
    const b = makeTask('B：等待中的下游', 'todo', a.id)
    const d = makeTask('D：新的已完成上游', 'done')
    relate(b, d)
    const started: string[] = []

    const result = await runWorkflowLoop({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: tempDir,
      projectId,
      runTask: async ({ store: inner, taskId }) => {
        started.push(taskId)
        inner.transitionTask({ taskId, toStatus: 'done', actor: 'creative', reason: '完成' })
        const task = inner.getTask(taskId)!
        const run = inner.createAgentRun({
          taskId,
          projectId,
          agentRole: task.agentRole,
          status: 'succeeded'
        })
        return { task, run }
      },
      isCancelled: () => false,
      failureCounts: new Map()
    })

    expect(started).toEqual([b.id])
    expect(result.completedCount).toBe(1)
    expect(store.getTask(b.id)?.status).toBe('done')
  })

  it('A7 管家 cancel_task 仍可用：只取消 B，别的不动', async () => {
    const a = makeTask('A：上游')
    const b = makeTask('B：要取消的下游', 'todo', a.id)
    const c = makeTask('C：无关任务')
    const policy = getManagerSettings(store, projectId).policy
    const tool = createManagerActionTool({ store, projectId, policy })
    const task = store.getTask(b.id)!
    const envelope: ManagerActionEnvelope = {
      actionId: 'act-cancel-b',
      projectId,
      targetRef: b.id,
      expectedVersion: managerTaskStateVersion(task),
      reason: '方向调整，这个任务不再需要',
      action: { kind: 'cancel_task', payload: { taskId: b.id, reason: '方向调整' } }
    }
    const receipt = await tool.execute(envelope)
    expect(receipt.status).toBe('applied')
    expect(store.getTask(b.id)?.status).toBe('cancelled')
    expect(store.getTask(a.id)?.status).toBe('todo')
    expect(store.getTask(c.id)?.status).toBe('todo')
  })

  it('A8 不误伤：上游只是失败（不是取消）时行为与今天相同，不发「上游已取消」的卡、不记 task_blocked 事件', async () => {
    updateManagerSettings(store, projectId, { enabled: true })
    const a = makeTask('A：失败的上游', 'failed')
    const b = makeTask('B：等待中的下游', 'todo', a.id)

    await runOneRound()

    const decision = evaluateDependency(store, store.getTask(b.id)!)
    expect(decision.satisfied).toBe(false)
    expect(decision.blockedReason).toBe('等待上游任务完成')
    expect(store.getTask(b.id)?.status).toBe('todo')
    expect(needsYouCards()).toHaveLength(0)
    expect(taskBlockedEventCount()).toBe(0)

    // 管家关闭时也不会发「上游已取消」的卡（这是失败，不是取消）
    updateManagerSettings(store, projectId, { enabled: false })
    await runOneRound()
    expect(needsYouCards().filter((m) => m.text.includes('上游已取消'))).toHaveLength(0)
  })
})
