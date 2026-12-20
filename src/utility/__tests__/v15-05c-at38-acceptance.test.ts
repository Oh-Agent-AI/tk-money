/**
 * V1.5-05C（C3 / AT38）· 普通任务与 Workflow 的两条签收入口对照。
 *
 * 「普通任务与 Workflow 分别尝试直接完成和人工验收——两条入口都校验范围、版本和必需产物，
 * 普通任务无回归。」用例矩阵：
 *   {普通任务, Workflow 任务} × {直接完成（transitionTask→done）, 人工验收（reviewTask approve）}
 * Workflow 任务按库里的投影构造各种批次状态：只有 succeeded 可以整批签收；
 * partial / paused / running / cancelling / cancelled 各有具体的拒绝理由（§7.1）。
 * 普通任务一列以既有断言为准，另加明确的「无回归」对照。
 */
import { describe, expect, it, vi } from 'vitest'
import type { WorkflowKit } from '../../shared/workflow/kit-contract'
import type { ConfirmedPlan, RunItemSpec } from '../workflow/confirmation'
import { registerWorkflowRun, updateWorkflowItemState } from '../db/workflow-runs'
import { workflowAcceptanceRejectionReason } from '../db/task-lifecycle'
import { AdeStore } from '../db/store'
import {
  createRunFixture,
  disposeRunFixture,
  planAndConfirm,
  researchItems,
  researchKitAt,
  RUN_DEFAULTS,
  type RunFixture
} from './helpers/workflow-run-fixture'

/** 承载运行的任务放在这个项目里；普通任务对照放在同一个库里。 */
function setup(): AdeStore {
  const store = new AdeStore(':memory:')
  store.createProject({ name: 'AT38 签收对照', category: 'SaaS' })
  return store
}

const emptyKit: WorkflowKit = {
  id: 'at38-kit',
  version: '0.1.0',
  inputs: {},
  steps: [],
  outputs: {},
  acceptance: { required: [], mustPass: [] }
} as unknown as WorkflowKit

const confirmedStub = { planHash: 'at38-plan-hash' } as unknown as ConfirmedPlan

interface RegisterOptions {
  readonly requestId: string
  readonly taskId: string
  readonly itemIds?: readonly string[]
  readonly revision?: number
  readonly parentRunId?: string | null
  /** 登记时间；不给就用当前时间。WF-11 用它把几次运行摆进同一毫秒。 */
  readonly createdAt?: string
}

/** 按给定的条目清单登记一行运行（含条目行），返回 runId；状态随后用投影函数摆。 */
function registerRun(
  store: AdeStore,
  projectId: string,
  options: RegisterOptions
): string {
  const items: RunItemSpec[] = (options.itemIds ?? ['only']).map((itemId) => ({ itemId, input: {} }))
  const runId = `${projectId}:at38-kit:${options.requestId}`
  const registered = registerWorkflowRun(store, {
    id: runId,
    now: options.createdAt,
    projectId,
    taskId: options.taskId,
    requestId: options.requestId,
    requestDigest: `digest-${options.requestId}`,
    kitId: emptyKit.id,
    kitVersion: emptyKit.version,
    planHash: confirmedStub.planHash,
    revision: options.revision ?? 1,
    leaseOwner: 'at38-test',
    kit: emptyKit,
    items,
    confirmed: confirmedStub,
    goal: 'AT38 签收对照用运行'
  })
  if (!registered.ok) throw new Error('AT38 夹具：运行登记应当成功')
  return runId
}

/** 把一个运行的条目投影摆成给定状态分布。 */
function shapeItems(store: AdeStore, runId: string, states: readonly string[]): void {
  const itemIds = (store.listWorkflowItems(runId) ?? []).map((item) => item.itemId)
  if (itemIds.length !== states.length) throw new Error('AT38 夹具：状态数与条目数不一致')
  states.forEach((state, index) => {
    updateWorkflowItemState(store, runId, itemIds[index]!, state as never)
  })
}

describe('V1.5-05C AT38 · 普通任务（无 Workflow 运行）无回归', () => {
  it('直接完成：普通任务从待开始直接完成，行为与改动前一致', () => {
    const store = setup()
    try {
      const task = store.createTask({
        projectId: store.listProjects()[0]!.id,
        title: '普通任务：直接完成',
        agentRole: 'coordinator'
      })
      expect(workflowAcceptanceRejectionReason(store, task)).toBeNull()
      const done = store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'user' })
      expect(done.status).toBe('done')
    } finally {
      store.close()
    }
  })

  it('人工验收：普通任务提交待验收后由人批准，行为与改动前一致', () => {
    const store = setup()
    try {
      const projectId = store.listProjects()[0]!.id
      const task = store.createTask({ projectId, title: '普通任务：人工验收', agentRole: 'coordinator' })
      store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'user' })
      const done = store.reviewTask({ taskId: task.id, decision: 'approve', feedback: '看过，没问题' })
      expect(done.status).toBe('done')
      // 拒绝路径不受影响：退回待开始
      const other = store.createTask({ projectId, title: '普通任务：验收退回', agentRole: 'coordinator' })
      store.transitionTask({ taskId: other.id, toStatus: 'review', actor: 'user' })
      const back = store.reviewTask({
        taskId: other.id,
        decision: 'reject',
        feedback: '重做',
        candidateArtifactId: store.getTask(other.id)!.targetArtifactId
      })
      expect(back.status).toBe('todo')
    } finally {
      store.close()
    }
  })
})

describe('V1.5-05C AT38 · Workflow 任务的批次状态门禁', () => {
  it('succeeded 才可签收：直接完成与人工验收两条入口都放行', () => {
    const store = setup()
    try {
      const projectId = store.listProjects()[0]!.id
      const task = store.createTask({ projectId, title: 'Workflow 任务：批次成功', agentRole: 'coordinator' })
      const runId = registerRun(store, projectId, { requestId: 'at38-ok', taskId: task.id })
      shapeItems(store, runId, ['completed'])

      const done = store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'user' })
      expect(done.status).toBe('done')

      const task2 = store.createTask({ projectId, title: 'Workflow 任务：批次成功走人工验收', agentRole: 'coordinator' })
      const runId2 = registerRun(store, projectId, { requestId: 'at38-ok-2', taskId: task2.id })
      shapeItems(store, runId2, ['completed'])
      store.transitionTask({ taskId: task2.id, toStatus: 'review', actor: 'user' })
      const accepted = store.reviewTask({ taskId: task2.id, decision: 'approve', feedback: '批次成功，签收' })
      expect(accepted.status).toBe('done')
    } finally {
      store.close()
    }
  })

  it('partial 不可整批签收（专项）：两条入口各自拒绝，理由具体到修订号与状态', () => {
    const store = setup()
    try {
      const projectId = store.listProjects()[0]!.id
      const task = store.createTask({ projectId, title: 'Workflow 任务：部分成功', agentRole: 'coordinator' })
      const runId = registerRun(store, projectId, { requestId: 'at38-partial', taskId: task.id, itemIds: ['a', 'b'] })
      shapeItems(store, runId, ['completed', 'failed'])

      expect(() => store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'user' })).toThrow(
        new RegExp(`Workflow 运行 ${runId}（修订 r1）的批次状态是 partial（部分成功`)
      )
      store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'user' })
      expect(() => store.reviewTask({ taskId: task.id, decision: 'approve', feedback: '想签收一部分' })).toThrow(
        /部分成功.*重新明确范围和余项/
      )
      // 两条入口的拒绝都进审计
      const blocked = store.listAuditLogs(projectId, 300).filter((log) => log.eventType === 'review_blocked')
      expect(blocked.some((log) => log.reason?.includes('部分成功'))).toBe(true)
      const transitionBlocked = store
        .listAuditLogs(projectId, 300)
        .filter((log) => log.eventType === 'task_transition_blocked')
      expect(transitionBlocked.some((log) => log.reason?.includes('部分成功'))).toBe(true)
    } finally {
      store.close()
    }
  })

  it('running / paused / cancelling / cancelled 各自拒绝：每个状态都有具体理由（直接完成入口核对）', () => {
    const store = setup()
    try {
      const projectId = store.listProjects()[0]!.id
      const cases: readonly { requestId: string; states: readonly string[]; cancelled?: boolean; keyword: RegExp }[] = [
        { requestId: 'at38-running', states: ['running'], keyword: /还有条目在推进/ },
        { requestId: 'at38-paused', states: ['waiting_review'], keyword: /停在审批等待决定/ },
        { requestId: 'at38-cancelling', states: ['running'], cancelled: true, keyword: /还有在途调用，尚未停止/ },
        { requestId: 'at38-cancelled', states: ['cancelled'], cancelled: true, keyword: /运行已取消/ },
        { requestId: 'at38-needs-review', states: ['needs_review'], keyword: /缺必需产物/ },
        { requestId: 'at38-failed', states: ['failed'], keyword: /全部失败/ }
      ]
      for (const entry of cases) {
        const task = store.createTask({
          projectId,
          title: `Workflow 任务：${entry.requestId}`,
          agentRole: 'coordinator'
        })
        const runId = registerRun(store, projectId, { requestId: entry.requestId, taskId: task.id })
        shapeItems(store, runId, entry.states)
        if (entry.cancelled) {
          // 取消意图落库（推进中的条目不被投影改掉，保持 running 以构造 cancelling）
          store.recordWorkflowCancelIntent(runId)
        }
        let message: string | null = null
        try {
          store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'user' })
        } catch (error) {
          message = error instanceof Error ? error.message : String(error)
        }
        expect(message, entry.requestId).toBeTruthy()
        expect(message!, entry.requestId).toMatch(entry.keyword)
        expect(message!, entry.requestId).toContain(runId)
        expect(message!, entry.requestId).toMatch(/只有批次状态 succeeded/)
      }
    } finally {
      store.close()
    }
  })

  it('人工验收入口同样逐状态拒绝，拒绝记 task.review_blocked 审计', () => {
    const store = setup()
    try {
      const projectId = store.listProjects()[0]!.id
      const states: readonly { requestId: string; item: string; cancelled?: boolean; keyword: RegExp }[] = [
        { requestId: 'at38-rv-partial', item: 'partial', keyword: /部分成功/ },
        { requestId: 'at38-rv-paused', item: 'waiting_review', keyword: /停在审批等待决定/ },
        { requestId: 'at38-rv-cancelled', item: 'cancelled', cancelled: true, keyword: /运行已取消/ }
      ]
      for (const entry of states) {
        const task = store.createTask({
          projectId,
          title: `Workflow 人工验收：${entry.requestId}`,
          agentRole: 'coordinator'
        })
        const runId = registerRun(store, projectId, {
          requestId: entry.requestId,
          taskId: task.id,
          itemIds: entry.item === 'partial' ? ['a', 'b'] : ['only']
        })
        if (entry.item === 'partial') {
          shapeItems(store, runId, ['completed', 'failed'])
        } else {
          shapeItems(store, runId, [entry.item])
        }
        if (entry.cancelled) store.recordWorkflowCancelIntent(runId)
        store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'user' })
        expect(() =>
          store.reviewTask({ taskId: task.id, decision: 'approve', feedback: '试试签收' })
        ).toThrow(entry.keyword)
      }
      const blocked = store.listAuditLogs(projectId, 300).filter((log) => log.eventType === 'review_blocked')
      expect(blocked.length).toBeGreaterThanOrEqual(states.length)
    } finally {
      store.close()
    }
  })

  it('批次覆盖对不上也拒绝：冻结清单、落库条目与已完成数必须一致', () => {
    const store = setup()
    try {
      const projectId = store.listProjects()[0]!.id
      const task = store.createTask({ projectId, title: 'Workflow 任务：覆盖对不上', agentRole: 'coordinator' })
      const runId = registerRun(store, projectId, { requestId: 'at38-coverage', taskId: task.id, itemIds: ['a', 'b'] })
      shapeItems(store, runId, ['completed', 'completed'])
      // 模拟条目行被无声丢掉：清单声明两条，库里只剩一条
      store.db.prepare('DELETE FROM workflow_items WHERE run_id = ? AND item_id = ?').run(runId, 'b')
      expect(() => store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'user' })).toThrow(
        /批次覆盖对不上：冻结清单 2 条，落库 1 条，已完成 1 条/
      )
    } finally {
      store.close()
    }
  })

  it('真实推进到完成的运行（宿主库投影）可以签收：协调器写穿的投影就是签收核对的数据', async () => {
    const fixture: RunFixture = createRunFixture()
    try {
      const store = fixture.store
      // general 任务：交付物检查不要求关联 asset（Workflow 运行的必需输出这一轮登记在
      // ProjectArtifactStore，还不落宿主 assets——候选交付的生成属 Loop 启动入口那一轮）
      const task = store.createTask({
        projectId: fixture.projectId,
        taskType: 'general',
        title: '真实运行的承载 Task',
        agentRole: 'coordinator'
      })
      const kit = researchKitAt()
      const items = researchItems
      const { confirmed } = planAndConfirm(fixture.registry, kit, items)
      const assoc = fixture.coordinator.startRun({
        projectId: fixture.projectId,
        requestId: 'at38-real-run',
        taskId: task.id,
        kit,
        confirmed,
        items,
        modelConfig: RUN_DEFAULTS.modelConfig,
        budget: RUN_DEFAULTS.budget,
        goal: RUN_DEFAULTS.goal
      })
      await fixture.coordinator.waitUntilQuiescent(assoc.runId)
      const status = fixture.coordinator.status(assoc.runId)
      expect(status.batchStatus).toBe('succeeded')
      // 条目投影写穿在宿主库：签收核对用的正是这份投影
      expect(workflowAcceptanceRejectionReason(store, store.getTask(task.id)!)).toBeNull()
      const done = store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'user' })
      expect(done.status).toBe('done')

      // 同一个 Task 再挂一个未完成批次的运行：再签收（重开→done）被拒
      store.transitionTask({ taskId: task.id, toStatus: 'todo', actor: 'user' })
      const parkedRun = registerRun(store, fixture.projectId, { requestId: 'at38-real-parked', taskId: task.id })
      shapeItems(store, parkedRun, ['waiting_review'])
      expect(() => store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'user' })).toThrow(
        /停在审批等待决定/
      )
    } finally {
      disposeRunFixture(fixture)
    }
  })

  // 下面三条的运行在同一毫秒内先后登记，「最近的一次」按登记顺序取（时间相同再按标识），
  // 所以请求标识的字典序与登记顺序一致
  it('旧修订取消或失败、新修订成功：以最近的一次运行为准，两条入口都放行', () => {
    const store = setup()
    try {
      const projectId = store.listProjects()[0]!.id
      // 直接完成：旧修订取消，派生的修订成功
      const task = store.createTask({ projectId, title: '修订替换：直接完成', agentRole: 'coordinator' })
      const oldRun = registerRun(store, projectId, { requestId: 'at38-superseded-r1', taskId: task.id })
      shapeItems(store, oldRun, ['cancelled'])
      store.recordWorkflowCancelIntent(oldRun)
      const newRun = registerRun(store, projectId, {
        requestId: 'at38-superseded-r2', taskId: task.id, revision: 2, parentRunId: oldRun
      })
      shapeItems(store, newRun, ['completed'])
      expect(store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'user' }).status).toBe('done')

      // 人工验收：旧修订失败，派生的修订成功
      const task2 = store.createTask({ projectId, title: '修订替换：人工验收', agentRole: 'coordinator' })
      const oldRun2 = registerRun(store, projectId, { requestId: 'at38-superseded-2-r1', taskId: task2.id })
      shapeItems(store, oldRun2, ['failed'])
      const newRun2 = registerRun(store, projectId, {
        requestId: 'at38-superseded-2-r2', taskId: task2.id, revision: 2, parentRunId: oldRun2
      })
      shapeItems(store, newRun2, ['completed'])
      store.transitionTask({ taskId: task2.id, toStatus: 'review', actor: 'user' })
      expect(store.reviewTask({ taskId: task2.id, decision: 'approve', feedback: '新修订已核对' }).status).toBe('done')
    } finally {
      store.close()
    }
  })

  it('更早的运行还没落定：即使之后登记过一次成功的运行，也先不签收', () => {
    const store = setup()
    try {
      const projectId = store.listProjects()[0]!.id
      const task = store.createTask({ projectId, title: '旧的在途', agentRole: 'coordinator' })
      const stalled = registerRun(store, projectId, { requestId: 'at38-older-running', taskId: task.id })
      shapeItems(store, stalled, ['running'])
      const later = registerRun(store, projectId, { requestId: 'at38-older-running-2', taskId: task.id })
      shapeItems(store, later, ['completed'])
      // 拒绝理由指向还在推进的那一次，而不是成功的那一次
      expect(() => store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'user' })).toThrow(
        new RegExp(`运行 ${stalled}（修订 r1）的批次状态是 running（还有条目在推进）`)
      )
      expect(store.getTask(task.id)!.status).toBe('todo')
    } finally {
      store.close()
    }
  })

  it('第一次成功、第二次执行中：不能拿第一次的结果提前签收（两条入口）', () => {
    const store = setup()
    try {
      const projectId = store.listProjects()[0]!.id
      // 直接完成：第二次还在推进
      const task = store.createTask({ projectId, title: '第二次执行中：直接完成', agentRole: 'coordinator' })
      const first = registerRun(store, projectId, { requestId: 'at38-second-running-r1', taskId: task.id })
      shapeItems(store, first, ['completed'])
      const second = registerRun(store, projectId, {
        requestId: 'at38-second-running-r2', taskId: task.id, revision: 2, parentRunId: first
      })
      shapeItems(store, second, ['running'])
      // 拒绝理由指向还在推进的第二次，而不是成功的第一次
      expect(() => store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'user' })).toThrow(
        new RegExp(`运行 ${second}（修订 r2）的批次状态是 running（还有条目在推进）`)
      )
      expect(store.getTask(task.id)!.status).toBe('todo')

      // 人工验收：第二次停在审批
      const task2 = store.createTask({ projectId, title: '第二次执行中：人工验收', agentRole: 'coordinator' })
      const first2 = registerRun(store, projectId, { requestId: 'at38-second-running-2-r1', taskId: task2.id })
      shapeItems(store, first2, ['completed'])
      const second2 = registerRun(store, projectId, {
        requestId: 'at38-second-running-2-r2', taskId: task2.id, revision: 2, parentRunId: first2
      })
      shapeItems(store, second2, ['waiting_review'])
      store.transitionTask({ taskId: task2.id, toStatus: 'review', actor: 'user' })
      expect(() => store.reviewTask({ taskId: task2.id, decision: 'approve', feedback: '用第一次的结果签收' })).toThrow(
        new RegExp(`运行 ${second2}（修订 r2）的批次状态是 paused（有条目停在审批等待决定）`)
      )
      expect(store.getTask(task2.id)!.status).toBe('review')
    } finally {
      store.close()
    }
  })

  it('最近的一次运行失败：更早的运行成功过也不能签收', () => {
    const store = setup()
    try {
      const projectId = store.listProjects()[0]!.id
      const task = store.createTask({ projectId, title: '最新修订失败', agentRole: 'coordinator' })
      const first = registerRun(store, projectId, { requestId: 'at38-latest-failed-r1', taskId: task.id })
      shapeItems(store, first, ['completed'])
      const second = registerRun(store, projectId, {
        requestId: 'at38-latest-failed-r2', taskId: task.id, revision: 2, parentRunId: first
      })
      shapeItems(store, second, ['failed'])
      expect(() => store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'user' })).toThrow(
        new RegExp(`运行 ${second}（修订 r2）的批次状态是 failed（全部失败）`)
      )
    } finally {
      store.close()
    }
  })
})

/**
 * 复审修正 WF-11：「最近的一次运行」靠登记时间排序，同一毫秒登记的两次运行只差一个时间戳的精度。
 * 运行标识由请求标识拼出来，字典序与登记顺序没有关系——先登记的以 z 开头、后登记的以 a 开头时，
 * 按标识排序会把早的那次当成最近的。用例把两次运行摆进同一毫秒，两条签收入口都必须以登记在后的那次为准。
 */
describe('V1.5-05C AT38 · 复审修正 WF-11（同一毫秒登记的运行按登记顺序取最近的一次）', () => {
  const SAME_INSTANT = '2026-12-19T12:00:00.000Z'

  it('直接完成：先成功、后失败不能签收；先失败、后成功可以签收——都看登记在后的那次', () => {
    const store = setup()
    try {
      const projectId = store.listProjects()[0]!.id

      const earlierWins = store.createTask({ projectId, title: '同毫秒：先成功、后失败', agentRole: 'coordinator' })
      const succeededFirst = registerRun(store, projectId, {
        requestId: 'z-early-succeeded', taskId: earlierWins.id, createdAt: SAME_INSTANT
      })
      shapeItems(store, succeededFirst, ['completed'])
      const failedLater = registerRun(store, projectId, {
        requestId: 'a-late-failed', taskId: earlierWins.id, revision: 2, parentRunId: succeededFirst, createdAt: SAME_INSTANT
      })
      shapeItems(store, failedLater, ['failed'])
      expect(() => store.transitionTask({ taskId: earlierWins.id, toStatus: 'done', actor: 'user' })).toThrow(
        new RegExp(`运行 ${failedLater}（修订 r2）的批次状态是 failed（全部失败）`)
      )
      expect(store.getTask(earlierWins.id)!.status).toBe('todo')
      // 签收看的是库里的列表：同一毫秒的两次运行按登记先后返回
      expect(store.listWorkflowRuns({ taskId: earlierWins.id }).map((run) => run.id)).toEqual([succeededFirst, failedLater])

      const laterWins = store.createTask({ projectId, title: '同毫秒：先失败、后成功', agentRole: 'coordinator' })
      const failedFirst = registerRun(store, projectId, {
        requestId: 'z-early-failed', taskId: laterWins.id, createdAt: SAME_INSTANT
      })
      shapeItems(store, failedFirst, ['failed'])
      const succeededLater = registerRun(store, projectId, {
        requestId: 'a-late-succeeded', taskId: laterWins.id, revision: 2, parentRunId: failedFirst, createdAt: SAME_INSTANT
      })
      shapeItems(store, succeededLater, ['completed'])
      expect(store.transitionTask({ taskId: laterWins.id, toStatus: 'done', actor: 'user' }).status).toBe('done')
    } finally {
      store.close()
    }
  })

  it('人工验收：同一毫秒的两次运行同样以登记在后的那次为准，拒绝理由指向后登记的那次', () => {
    const store = setup()
    try {
      const projectId = store.listProjects()[0]!.id

      const blocked = store.createTask({ projectId, title: '同毫秒：人工验收被拒', agentRole: 'coordinator' })
      const succeededFirst = registerRun(store, projectId, {
        requestId: 'z-early-ok', taskId: blocked.id, createdAt: SAME_INSTANT
      })
      shapeItems(store, succeededFirst, ['completed'])
      const failedLater = registerRun(store, projectId, {
        requestId: 'a-late-partial', taskId: blocked.id, revision: 2, parentRunId: succeededFirst,
        itemIds: ['a', 'b'], createdAt: SAME_INSTANT
      })
      shapeItems(store, failedLater, ['completed', 'failed'])
      store.transitionTask({ taskId: blocked.id, toStatus: 'review', actor: 'user' })
      expect(() => store.reviewTask({ taskId: blocked.id, decision: 'approve', feedback: '想按第一次的结果签收' })).toThrow(
        new RegExp(`运行 ${failedLater}（修订 r2）的批次状态是 partial（部分成功`)
      )
      expect(store.getTask(blocked.id)!.status).toBe('review')

      // 没有父运行的独立重跑：两次都是 r1，修订号分不出先后，只能靠登记顺序
      const accepted = store.createTask({ projectId, title: '同毫秒：独立重跑成功', agentRole: 'coordinator' })
      const failedFirst = registerRun(store, projectId, {
        requestId: 'z-early-rerun-failed', taskId: accepted.id, createdAt: SAME_INSTANT
      })
      shapeItems(store, failedFirst, ['failed'])
      const rerunSucceeded = registerRun(store, projectId, {
        requestId: 'a-late-rerun-ok', taskId: accepted.id, createdAt: SAME_INSTANT
      })
      shapeItems(store, rerunSucceeded, ['completed'])
      expect(store.listWorkflowRuns({ taskId: accepted.id }).map((run) => [run.id, run.revision])).toEqual([
        [failedFirst, 1],
        [rerunSucceeded, 1]
      ])
      store.transitionTask({ taskId: accepted.id, toStatus: 'review', actor: 'user' })
      expect(store.reviewTask({ taskId: accepted.id, decision: 'approve', feedback: '重跑成功，签收' }).status).toBe('done')
    } finally {
      store.close()
    }
  })
})


describe('R3 · Workflow 最终验收事务复核', () => {
  it('R2-02：SAVEPOINT 前批次由 succeeded 变为 failed 时，事务内拒绝签收且 Task 保持 review', () => {
    const store = setup()
    try {
      const projectId = store.listProjects()[0]!.id
      const task = store.createTask({
        projectId,
        title: 'Workflow 事务边界状态变化',
        taskType: 'general',
        agentRole: 'coordinator'
      })
      const runId = registerRun(store, projectId, { requestId: 'r3-workflow-race', taskId: task.id })
      shapeItems(store, runId, ['completed'])
      store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'user' })
      expect(workflowAcceptanceRejectionReason(store, store.getTask(task.id)!)).toBeNull()

      let injected = false
      const originalExec = store.db.exec.bind(store.db)
      const execSpy = vi.spyOn(store.db, 'exec').mockImplementation((sql: string) => {
        if (!injected && sql.startsWith('SAVEPOINT')) {
          injected = true
          store.db.prepare("UPDATE workflow_items SET state = 'failed' WHERE run_id = ? AND item_id = 'only'").run(runId)
        }
        originalExec(sql)
      })
      try {
        expect(() => store.reviewTask({
          taskId: task.id,
          decision: 'approve',
          actor: 'user',
          feedback: '尝试签收'
        })).toThrow('全部失败')
      } finally {
        execSpy.mockRestore()
      }

      expect(injected).toBe(true)
      expect(store.getTask(task.id)!.status).toBe('review')
      expect(store.getWorkflowItem(runId, 'only')?.state).toBe('failed')
      expect(workflowAcceptanceRejectionReason(store, store.getTask(task.id)!)).toContain('全部失败')
      expect(store.listAuditLogs(projectId, 100, task.id).some((log) => log.action === 'task.review_approved')).toBe(false)
    } finally {
      store.close()
    }
  })
})
