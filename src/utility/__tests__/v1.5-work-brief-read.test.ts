/**
 * V1.5 成员工作简报（第二包：管家与复盘读取）§3 用例：
 * A 唤醒渲染、B get_project_state、C get_task_briefs、D 复盘、E 不变量。
 *
 * 三个入口都只读：不写事件、不写回合、不改简报（A7 / C4 断言渲染前后库逐字节不变）。
 * 事实与自述的区分在每一处呈现里都要在（「成员自述」字样）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { genericDocumentExecution } from '../../shared/execution'
import type { ManagerActionEnvelope, ManagerEventType } from '../../shared/manager-contracts'
import { MANAGER_READ_TOOL_IDS } from '../../shared/manager-contracts'
import type { Objective, RetroSection, Task } from '../../shared/contracts'
import type { WorkBrief, WorkBriefSelfReport } from '../../shared/work-brief'
import { parseWorkBrief } from '../../shared/work-brief'
import type { ManagerEventRecord } from '../db/manager-events'
import { AdeStore } from '../db/store'
import { enqueueManagerEvent } from '../db/manager-events'
import { createMemberWorkTurn, finishMemberWorkTurn } from '../db/member-work-turns'
import { assignTeamMemberTask } from '../db/team-member-lifecycle'
import { getManagerSettings } from '../db/manager-policy'
import type { ManagerActionAppliedRecord } from '../db/manager-state'
import { buildManagementContext, renderManagementContextAsText } from '../bot/management-context'
import {
  executeManagementTool,
  getManagementTool,
  MANAGEMENT_TOOL_ERROR_CODES,
  type GetTaskBriefsResult
} from '../bot/management-tools'
import { executeManagerReadCall } from '../bot/manager-read-tools'
import { renderManagerEventBatch, renderWorkBriefCompact } from '../bot/manager-events'
import { MANAGER_TURN_JSON_SCHEMA, buildManagerPrompt } from '../bot/manager-runtime'
import { createManagerActionTool } from '../bot/manager-executor'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { buildRetrospective } from '../okr/retro'

const stores: AdeStore[] = []

// This suite uses a fixed December cycle and hard-coded brief timestamps.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-25T08:00:00.000Z'))
})

afterEach(() => {
  vi.useRealTimers()
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // 已关闭的 store 忽略
    }
  }
})

let actionSeq = 0

function addAgentMember(store: AdeStore, projectId: string, displayName: string): string {
  const id = `tmm_${displayName.replace(/\s+/g, '_')}_${Math.random().toString(36).slice(2, 8)}`
  const now = new Date().toISOString()
  store.db
    .prepare(
      `INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
       VALUES (?, ?, 'agent', ?, 'research', 'cli_codex', 'active', ?, ?)`
    )
    .run(id, projectId, displayName, now, now)
  return id
}

interface Fixture {
  store: AdeStore
  projectId: string
  memberId: string
  taskId: string
  task: Task
}

function setupFixture(input: { title?: string; assign?: boolean } = {}): Fixture {
  const store = new AdeStore(':memory:')
  stores.push(store)
  const projectId = store.createProject({ name: '简报读取项目', category: 'SaaS' }).id
  const memberId = addAgentMember(store, projectId, '简报成员')
  const task = store.createTask({
    projectId,
    taskType: 'general',
    title: input.title ?? '一个带简报的任务',
    description: '',
    agentRole: 'research',
    execution: genericDocumentExecution()
  })
  if (input.assign !== false) {
    assignTeamMemberTask(store, { projectId, taskId: task.id, memberId, actor: 'manager' })
  }
  return { store, projectId, memberId, taskId: task.id, task: store.getTask(task.id)! }
}

/** 在既有 store 里加一个任务（默认指派 fixture.memberId），返回指向它的 fixture。 */
function addTask(fixture: Fixture, title: string, input: { assign?: boolean } = {}): Fixture {
  const task = fixture.store.createTask({
    projectId: fixture.projectId,
    taskType: 'general',
    title,
    description: '',
    agentRole: 'research',
    execution: genericDocumentExecution()
  })
  if (input.assign !== false) {
    assignTeamMemberTask(fixture.store, { projectId: fixture.projectId, taskId: task.id, memberId: fixture.memberId, actor: 'manager' })
  }
  return { ...fixture, taskId: task.id, task: fixture.store.getTask(task.id)! }
}

/** 直接收口一条成员回合来落一条简报（不跑执行器）；finishedAt 用来控制多条简报的先后。 */
function addBrief(
  fixture: Fixture,
  input: {
    status?: 'succeeded' | 'failed' | 'cancelled' | 'uncertain'
    selfReport?: Partial<WorkBriefSelfReport> | null
    managerNote?: string | null
    resultSummary?: string
    finishedAt?: string
  } = {}
): string {
  actionSeq += 1
  const turn = createMemberWorkTurn(fixture.store, {
    projectId: fixture.projectId,
    memberId: fixture.memberId,
    managerActionId: `read-dispatch-${actionSeq}`,
    kind: 'task',
    taskId: fixture.taskId,
    title: fixture.task.title,
    instructionText: `读取用派工指令 ${actionSeq}`
  })
  const selfReport = input.selfReport === null
    ? null
    : {
        done: input.selfReport?.done ?? '做完了正文',
        remaining: input.selfReport?.remaining ?? null,
        issues: input.selfReport?.issues ?? [],
        needsDecision: input.selfReport?.needsDecision ?? null,
        nextStep: input.selfReport?.nextStep ?? null,
        outputs: input.selfReport?.outputs ?? [],
        truncated: false,
        outputsDropped: 0
      }
  finishMemberWorkTurn(fixture.store, turn.id, {
    status: input.status ?? 'succeeded',
    resultSummary: input.resultSummary ?? '完成',
    ...(selfReport ? { selfReport: { selfReport, status: 'provided' as const } } : {}),
    managerNote: input.managerNote ?? null
  })
  if (input.finishedAt) {
    fixture.store.db
      .prepare('UPDATE member_work_turns SET finished_at = ? WHERE id = ?')
      .run(input.finishedAt, turn.id)
  }
  return turn.id
}

function briefOf(store: AdeStore, turnId: string): WorkBrief | null {
  const row = store.db.prepare('SELECT brief_json FROM member_work_turns WHERE id = ?').get(turnId) as
    | { brief_json?: unknown }
    | undefined
  return parseWorkBrief(row!.brief_json == null ? null : String(row!.brief_json))
}

function singleBriefOf(fixture: Fixture): WorkBrief {
  const row = fixture.store.db
    .prepare('SELECT id FROM member_work_turns WHERE task_id = ? AND brief_json IS NOT NULL')
    .get(fixture.taskId) as { id?: unknown }
  return briefOf(fixture.store, String(row!.id))!
}

/** 一条真实入库的 Manager 事件记录（与 emit 层同一入队口径）。 */
function addEvent(
  fixture: Fixture,
  input: { eventId: string; type: ManagerEventType; ref: string; payload?: unknown }
): ManagerEventRecord {
  const result = enqueueManagerEvent(
    fixture.store,
    fixture.projectId,
    {
      eventId: input.eventId,
      type: input.type,
      ref: input.ref,
      occurredAt: '2026-12-25T10:00:00.000Z',
      stateVersion: 0
    },
    input.payload ?? null
  )
  return result.record
}

/** 库快照：渲染/查询前后必须逐字节一致（三个入口都只读）。 */
function dbSnapshot(store: AdeStore): string {
  const events = store.db.prepare('SELECT * FROM manager_events ORDER BY event_id').all()
  const turns = store.db
    .prepare('SELECT id, status, brief_json, finished_at, updated_at FROM member_work_turns ORDER BY id')
    .all()
  const tasks = store.db.prepare('SELECT id, status, updated_at FROM tasks ORDER BY id').all()
  return JSON.stringify({ events, turns, tasks })
}

// ==================== A. 管家被叫醒时看到简报 ====================

describe('A 唤醒渲染', () => {
  it('A1 一批事件涉及两个各有简报的任务：各附一段，含「成员自述」字样，内容与库里一致', () => {
    const fx = setupFixture()
    const fixtureB = addTask(fx, '同项目第二个任务')
    addBrief(fx, {
      selfReport: {
        done: 'A1 第一轮做完了调研',
        remaining: '还差附录',
        issues: [{ type: 'missing_input', text: '拿不到上季度数据' }],
        needsDecision: '是否补一次导出',
        nextStep: '建议补导出'
      },
      finishedAt: '2026-12-25T09:00:00.000Z'
    })
    addBrief(fixtureB, {
      status: 'failed',
      selfReport: { done: 'A1 第二轮卡住了', issues: [{ type: 'blocked', text: '权限没开' }] },
      resultSummary: '卡在权限',
      finishedAt: '2026-12-25T09:30:00.000Z'
    })

    const events = [
      addEvent(fx, { eventId: 'a1-t1', type: 'member_turn_finished', ref: 'turn-a1-t1', payload: { taskId: fx.taskId, kind: 'task' } }),
      addEvent(fixtureB, { eventId: 'a1-t2', type: 'task_failed', ref: fixtureB.taskId, payload: { title: fixtureB.task.title } })
    ]
    const text = renderManagerEventBatch(events, { store: fx.store })

    expect(text).toContain('【任务最近的工作简报】')
    expect(text).toContain('「事实」由宿主生成；「成员自述」是成员的说法，未经核实')
    // 两个任务的段都在，各带标题、轮次与结果
    expect(text).toContain(`- 任务 ${fx.taskId}「${fx.task.title}」第 1 轮 · 完成 · `)
    expect(text).toContain(`- 任务 ${fixtureB.taskId}「${fixtureB.task.title}」第 1 轮 · 失败 · `)
    // 自述内容与库里一致，并带「成员自述」标注
    expect(text).toContain('成员自述：做成了什么：A1 第一轮做完了调研')
    expect(text).toContain('没做完：还差附录')
    expect(text).toContain('问题：[缺输入] 拿不到上季度数据')
    expect(text).toContain('需要决定：是否补一次导出')
    expect(text).toContain('建议下一步：建议补导出')
    expect(text).toContain('成员自述：做成了什么：A1 第二轮卡住了')
    expect(text).toContain('问题：[阻塞] 权限没开')
    // 事实段与自述分开标注
    expect(text).toContain('事实：')
  })

  it('A2 同一个任务有多条事件：只附一次', () => {
    const fx = setupFixture()
    addBrief(fx, { selfReport: { done: 'A2 唯一一轮' } })
    const events = [
      addEvent(fx, { eventId: 'a2-e1', type: 'member_turn_finished', ref: 'turn-a2-1', payload: { taskId: fx.taskId } }),
      addEvent(fx, { eventId: 'a2-e2', type: 'member_turn_finished', ref: 'turn-a2-2', payload: { taskId: fx.taskId } }),
      addEvent(fx, { eventId: 'a2-e3', type: 'task_failed', ref: fx.taskId, payload: { title: fx.task.title } })
    ]
    const text = renderManagerEventBatch(events, { store: fx.store })
    expect(text).toContain(`- 任务 ${fx.taskId}「${fx.task.title}」第 1 轮`)
    expect(text.match(/【任务最近的工作简报】/g)).toHaveLength(1)
    // 简报段只出现一次
    expect(text.match(/A2 唯一一轮/g)).toHaveLength(1)
  })

  it('A3 事件对不上有简报的任务：渲染结果与改动前逐字一致', () => {
    const fx = setupFixture()
    // 有简报的任务，但事件不涉及它
    addBrief(fx, { selfReport: { done: 'A3 不该出现' } })
    const events = [
      addEvent(fx, { eventId: 'a3-metric', type: 'metric_updated', ref: 'metric-a3', payload: { metric: 'followers' } }),
      addEvent(fx, { eventId: 'a3-other-task', type: 'task_review_ready', ref: 'task-not-exist', payload: { title: '不存在的任务' } })
    ]
    expect(renderManagerEventBatch(events, { store: fx.store })).toBe(renderManagerEventBatch(events))
  })

  it('A4 超过 5 个任务：只附前 5 个，其余列任务 id 并提示用工具', () => {
    const fx = setupFixture()
    const fixtures: Fixture[] = [fx]
    for (let index = 2; index <= 6; index += 1) {
      fixtures.push(addTask(fx, `A4 任务${index}`))
    }
    for (const [index, item] of fixtures.entries()) {
      addBrief(item, { selfReport: { done: `A4 第 ${index + 1} 个任务的自述` } })
    }
    const events = fixtures.map((item, index) =>
      addEvent(item, { eventId: `a4-e${index}`, type: 'member_turn_finished', ref: `turn-a4-${index}`, payload: { taskId: item.taskId } })
    )
    const text = renderManagerEventBatch(events, { store: fx.store })
    for (let index = 0; index < 5; index += 1) {
      expect(text).toContain(`- 任务 ${fixtures[index]!.taskId}`)
      expect(text).toContain(`A4 第 ${index + 1} 个任务的自述`)
    }
    // 第 6 个任务只列 id（不出标题、不出自述），并写明可以用 get_task_briefs 查看
    expect(text).toContain(`- 其余 1 个任务也有工作简报：${fixtures[5]!.taskId}；可以用只读工具 get_task_briefs 按任务查看。`)
    expect(text).not.toContain('A4 任务6')
    expect(text.match(/A4 第 6 个任务的自述/g)).toBeNull()
  })

  it('A5 超过 600 字被截断并标明（已截断）', () => {
    const fx = setupFixture()
    addBrief(fx, {
      selfReport: {
        done: '很长的自述。'.repeat(80), // 480 字
        remaining: '还剩不少。'.repeat(60) // 300 字
      }
    })
    const brief = singleBriefOf(fx)
    const compact = renderWorkBriefCompact(brief, { taskTitle: fx.task.title, ordinal: 1 })
    // 紧凑版正文截到 600 字 + 「（已截断）」标记
    expect(compact.endsWith('（已截断）')).toBe(true)
    expect(compact.length).toBe(605)
    expect(compact).toContain('很长的自述。')
    // 批渲染里同样带标记
    const rendered = renderManagerEventBatch(
      [addEvent(fx, { eventId: 'a5-e1', type: 'member_turn_finished', ref: 'turn-a5', payload: { taskId: fx.taskId } })],
      { store: fx.store }
    )
    expect(rendered).toContain('（已截断）')
    // 截断发生在自述中间：完整的「还剩不少」结尾不会出现
    expect(rendered).not.toContain('还剩不少。'.repeat(60))
  })

  it('A6 priorActions 照常渲染，不受简报段影响', () => {
    const fx = setupFixture()
    addBrief(fx, { selfReport: { done: 'A6 有简报的一轮' } })
    const events = [addEvent(fx, { eventId: 'a6-e1', type: 'member_turn_finished', ref: 'turn-a6', payload: { taskId: fx.taskId } })]
    const priorActions: ManagerActionAppliedRecord[] = [
      {
        projectId: fx.projectId,
        actionId: 'act-a6',
        actionKind: 'review_delivery',
        targetRef: fx.taskId,
        envelope: {
          actionId: 'act-a6',
          projectId: fx.projectId,
          targetRef: fx.taskId,
          expectedVersion: 1,
          reason: 'A6 之前的验收提案',
          action: { kind: 'review_delivery', payload: { taskId: fx.taskId, decision: 'accept', feedback: '' } }
        },
        receipt: { actionId: 'act-a6', status: 'applied', reason: '已生成验收提案' },
        recoveryAttempts: 0,
        addedTasks: 0,
        turnId: 'turn-a6-prior',
        createdAt: '2026-12-25T09:00:00.000Z'
      }
    ]
    const text = renderManagerEventBatch(events, { priorActions, store: fx.store })
    expect(text).toContain('【本批事件此前已经生效的动作】')
    expect(text).toContain('- act-a6（review_delivery → ')
    // 简报段也照常附上
    expect(text).toContain('A6 有简报的一轮')
    // 不传 store 时输出与改动前一致：不含简报段
    const withoutStore = renderManagerEventBatch(events, { priorActions })
    expect(withoutStore).not.toContain('【任务最近的工作简报】')
    expect(withoutStore).toContain('- act-a6（review_delivery → ')
  })

  it('A7 渲染前后库不变（事件状态、回合、简报、任务都不变）', () => {
    const fx = setupFixture()
    addBrief(fx, { selfReport: { done: 'A7 有简报的一轮', needsDecision: '要不要返工' } })
    const events = [
      addEvent(fx, { eventId: 'a7-e1', type: 'member_turn_finished', ref: 'turn-a7', payload: { taskId: fx.taskId } }),
      addEvent(fx, { eventId: 'a7-e2', type: 'task_failed', ref: fx.taskId, payload: { title: fx.task.title } })
    ]
    const before = dbSnapshot(fx.store)
    renderManagerEventBatch(events, { store: fx.store })
    expect(dbSnapshot(fx.store)).toBe(before)
  })
})

// ==================== B. get_project_state ====================

describe('B get_project_state 的任务摘要', () => {
  it('B1 摘要带执行人与最新简报；自述各项截到 120 字、问题最多 3 条、不带 nextStep', () => {
    const fx = setupFixture()
    addBrief(fx, {
      selfReport: {
        done: '做'.repeat(300),
        remaining: '剩'.repeat(300),
        issues: Array.from({ length: 5 }, (_, index) => ({ type: 'other' as const, text: `问题${index + 1}${'述'.repeat(200)}` })),
        needsDecision: '决'.repeat(300),
        nextStep: '下'.repeat(300)
      }
    })
    const ctx = buildManagementContext(fx.store, fx.projectId)
    const summary = ctx.delivery.tasks.items.find((item) => item.id === fx.taskId)!
    expect(summary.assigneeMemberId).toBe(fx.memberId)
    expect(summary.latestBrief).not.toBeNull()
    const brief = summary.latestBrief!
    expect(brief.briefCount).toBe(1)
    expect(brief.outcome).toBe('succeeded')
    expect(brief.done).toHaveLength(120)
    expect(brief.remaining).toHaveLength(120)
    expect(brief.needsDecision).toHaveLength(120)
    expect(brief.issues).toHaveLength(3)
    expect(brief.issues[0]!.text).toHaveLength(120)
    expect(brief.issues[0]!.type).toBe('other')
    // 不带建议下一步：要看全文用 get_task_briefs
    expect('nextStep' in brief).toBe(false)
    expect(brief.hasOpenIssues).toBe(true)
    expect(brief.turnId).toBeTruthy()
  })

  it('B2 没有简报的任务 latestBrief 为 null；没有执行人时为 null', () => {
    const fx = setupFixture()
    addBrief(fx, { selfReport: { done: 'B2 有简报的一轮' } })
    // 同项目里一个没有简报、没有指派的任务
    const plain = addTask(fx, 'B2 没有简报的任务', { assign: false })
    const ctx = buildManagementContext(fx.store, fx.projectId)
    const withBrief = ctx.delivery.tasks.items.find((item) => item.id === fx.taskId)!
    expect(withBrief.latestBrief).not.toBeNull()
    const plainSummary = ctx.delivery.tasks.items.find((item) => item.id === plain.taskId)!
    expect(plainSummary.latestBrief).toBeNull()
    expect(plainSummary.assigneeMemberId).toBeNull()
  })

  it('B3 hasOpenIssues：问题或「需要决定」不为空时为真；都为空时为假', () => {
    const fx = setupFixture()
    addBrief(fx, { selfReport: { done: '干净的一轮', issues: [], needsDecision: null } })
    const withDecisionFixture = addTask(fx, 'B3 只有需要决定的任务')
    addBrief(withDecisionFixture, { selfReport: { done: '有决定的一轮', issues: [], needsDecision: '要不要换口径' } })
    const withIssueFixture = addTask(fx, 'B3 只有问题的任务')
    addBrief(withIssueFixture, { selfReport: { done: '有问题的一轮', issues: [{ type: 'tool_failure', text: '工具超时' }], needsDecision: null } })

    const ctx = buildManagementContext(fx.store, fx.projectId)
    const clean = ctx.delivery.tasks.items.find((item) => item.id === fx.taskId)!
    expect(clean.latestBrief!.hasOpenIssues).toBe(false)
    const withDecision = ctx.delivery.tasks.items.find((item) => item.id === withDecisionFixture.taskId)!
    expect(withDecision.latestBrief!.hasOpenIssues).toBe(true)
    expect(withDecision.latestBrief!.issues).toHaveLength(0)
    const withIssue = ctx.delivery.tasks.items.find((item) => item.id === withIssueFixture.taskId)!
    expect(withIssue.latestBrief!.hasOpenIssues).toBe(true)
    expect(withIssue.latestBrief!.needsDecision).toBeNull()
  })

  it('B4 进提示词的是文本：任务行带执行人与最新简报并标「成员自述」；没有简报的行与改动前逐字一致', () => {
    const fx = setupFixture()
    addBrief(fx, {
      selfReport: {
        done: 'B4 的自述正文',
        remaining: 'B4 没做完的部分',
        issues: [{ type: 'missing_input', text: 'B4 缺一份输入' }],
        needsDecision: 'B4 需要的决定'
      }
    })
    const plain = addTask(fx, 'B4 没有简报的任务', { assign: false })
    const ctx = buildManagementContext(fx.store, fx.projectId)
    const text = renderManagementContextAsText(ctx)
    const briefedLine = text.split('\n').find((line) => line.includes(fx.taskId))!
    // V1.5 管家团队名册：任务行执行人现在带显示名（形状随宿主读出形状变化，见证据文档）
    expect(briefedLine).toContain(`执行人 简报成员（${fx.memberId}）`)
    expect(briefedLine).toContain('最新简报（第 1 轮 · 完成）')
    expect(briefedLine).toContain('成员自述：')
    expect(briefedLine).toContain('做成了什么：B4 的自述正文')
    expect(briefedLine).toContain('没做完：B4 没做完的部分')
    expect(briefedLine).toContain('问题[缺输入]：B4 缺一份输入')
    expect(briefedLine).toContain('需要决定：B4 需要的决定')

    // 没有简报、没有执行人的任务：该行与改动前逐字一致（旧格式的任务行）
    const text2 = renderManagementContextAsText(buildManagementContext(fx.store, fx.projectId))
    const plainLine = text2.split('\n').find((line) => line.includes(plain.taskId))!
    const task = plain.store.getTask(plain.taskId)!
    const expected = `- [${task.status}] ${task.title}（id=${task.id}，stateVersion=${managerTaskStateVersion(task)}，${task.priority}，${task.taskType}，角色 ${task.agentRole}，重试 ${task.retryCount}，预估费用 $${task.estimatedCostUsd}，实际费用 $${task.actualCostUsd}）`
    expect(plainLine).toBe(expected)
    expect(plainLine).not.toContain('最新简报')
    expect(plainLine).not.toContain('执行人')
  })

  it('B5 预取上下文大小：30 个各带一条满额简报的任务，任务清单部分的字符数受摘要上限约束', () => {
    const makeTasks = (store: AdeStore, projectId: string, withBriefs: boolean): void => {
      for (let index = 1; index <= 30; index += 1) {
        const memberId = addAgentMember(store, projectId, `成员${index}`)
        const task = store.createTask({
          projectId,
          taskType: 'general',
          title: `B5 任务${index}（标题占位一些字符）`,
          description: '',
          agentRole: 'research',
          execution: genericDocumentExecution()
        })
        if (!withBriefs) continue
        assignTeamMemberTask(store, { projectId, taskId: task.id, memberId, actor: 'manager' })
        const fixture: Fixture = { store, projectId, memberId, taskId: task.id, task: store.getTask(task.id)! }
        addBrief(fixture, {
          selfReport: {
            done: '做'.repeat(300),
            remaining: '剩'.repeat(300),
            issues: Array.from({ length: 5 }, (_, issueIndex) => ({
              type: 'other' as const,
              text: `问题${issueIndex + 1}${'述'.repeat(200)}`
            })),
            needsDecision: '决'.repeat(300)
          }
        })
      }
    }

    // 改动前口径：没有执行人、没有简报的任务行（与旧渲染逐字一致，见 B4）
    const beforeStore = new AdeStore(':memory:')
    stores.push(beforeStore)
    const beforeProjectId = beforeStore.createProject({ name: 'B5 改动前项目', category: 'SaaS' }).id
    makeTasks(beforeStore, beforeProjectId, false)
    const beforeSection = taskSection(renderManagementContextAsText(buildManagementContext(beforeStore, beforeProjectId)))

    // 改动后口径：同样的 30 个任务，各带执行人与一条满额简报
    const afterStore = new AdeStore(':memory:')
    stores.push(afterStore)
    const afterProjectId = afterStore.createProject({ name: 'B5 改动后项目', category: 'SaaS' }).id
    makeTasks(afterStore, afterProjectId, true)
    const afterSection = taskSection(renderManagementContextAsText(buildManagementContext(afterStore, afterProjectId)))

    expect(afterSection.match(/最新简报（第 1 轮/g)).toHaveLength(30)
    // 实测数字（写入证据文档）
    console.info(`[B5] 任务清单部分字符数：改动前=${beforeSection.length}，改动后=${afterSection.length}，增量=${afterSection.length - beforeSection.length}`)
    // 增量受摘要上限约束：每任务最多执行人一段 + 120×3 字自述 + 3×120 字问题 + 前后缀
    expect(afterSection.length - beforeSection.length).toBeLessThanOrEqual(30 * 1400)
    expect(afterSection.length).toBeGreaterThan(beforeSection.length)
  })
})

/** 任务清单部分：从「任务（共」行到「阻塞与待关注」行之前 */
function taskSection(text: string): string {
  const start = text.indexOf('任务（共 ')
  const end = text.indexOf('阻塞与待关注', start)
  return text.slice(start, end)
}

// ==================== C. get_task_briefs ====================

describe('C get_task_briefs', () => {
  it('C1 返回指定任务的简报历史，从新到旧，每条是完整的事实与自述', () => {
    const fx = setupFixture()
    addBrief(fx, {
      selfReport: { done: 'C1 最早的一轮', issues: [{ type: 'blocked', text: '卡过一次' }] },
      finishedAt: '2026-12-24T09:00:00.000Z'
    })
    const newestTurnId = addBrief(fx, {
      selfReport: { done: 'C1 最新的一轮', remaining: '还差收尾', nextStep: '建议补数据' },
      managerNote: '管家附言 C1',
      finishedAt: '2026-12-25T09:00:00.000Z'
    })
    const result = executeManagementTool('get_task_briefs', { taskId: fx.taskId }, {
      store: fx.store,
      projectId: fx.projectId
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const data = result.result as GetTaskBriefsResult
    expect(data.taskId).toBe(fx.taskId)
    expect(data.title).toBe(fx.task.title)
    expect(data.status).toBe(fx.task.status)
    expect(data.total).toBe(2)
    expect(data.briefs).toHaveLength(2)
    // 从新到旧
    expect(data.briefs[0]!.turnId).toBe(newestTurnId)
    expect(data.briefs[1]!.selfReport?.done).toBe('C1 最早的一轮')
    // 完整简报：事实段与自述段都在，形状与第一包 WorkBrief 相同
    const stored = briefOf(fx.store, newestTurnId)!
    expect(data.briefs[0]).toEqual(stored)
    expect(data.briefs[0]!.facts.durationMs).not.toBeNull()
    expect(data.briefs[0]!.selfReport?.nextStep).toBe('建议补数据')
    expect(data.briefs[0]!.managerNote).toBe('管家附言 C1')
  })

  it('C2 limit 缺省 10；超过 50 或小于 1 被拒', () => {
    const fx = setupFixture()
    for (let index = 1; index <= 12; index += 1) {
      addBrief(fx, {
        selfReport: { done: `C2 第 ${index} 轮` },
        finishedAt: `2026-12-25T09:${String(index).padStart(2, '0')}:00.000Z`
      })
    }
    const ctx = { store: fx.store, projectId: fx.projectId }
    const defaulted = executeManagementTool('get_task_briefs', { taskId: fx.taskId }, ctx)
    expect(defaulted.ok).toBe(true)
    if (defaulted.ok) {
      const data = defaulted.result as GetTaskBriefsResult
      expect(data.briefs).toHaveLength(10)
      expect(data.total).toBe(12)
      expect(data.briefs[0]!.selfReport?.done).toBe('C2 第 12 轮')
      expect(data.briefs[9]!.selfReport?.done).toBe('C2 第 3 轮')
    }
    const limited = executeManagementTool('get_task_briefs', { taskId: fx.taskId, limit: 3 }, ctx)
    expect(limited.ok).toBe(true)
    if (limited.ok) expect((limited.result as GetTaskBriefsResult).briefs).toHaveLength(3)

    for (const badLimit of [0, -1, 51, 1.5]) {
      const rejected = executeManagementTool('get_task_briefs', { taskId: fx.taskId, limit: badLimit }, ctx)
      expect(rejected.ok).toBe(false)
      if (!rejected.ok) expect(rejected.code).toBe(MANAGEMENT_TOOL_ERROR_CODES.INVALID_INPUT)
    }
  })

  it('C3 任务不存在或不属于当前项目：MANAGEMENT_TASK_NOT_FOUND，不出数据', () => {
    const fx = setupFixture()
    addBrief(fx, { selfReport: { done: 'C3 别来读' } })
    const ctx = { store: fx.store, projectId: fx.projectId }
    const missing = executeManagementTool('get_task_briefs', { taskId: 'task-not-exist' }, ctx)
    expect(missing.ok).toBe(false)
    if (!missing.ok) {
      expect(missing.code).toBe(MANAGEMENT_TOOL_ERROR_CODES.TASK_NOT_FOUND)
      expect(missing.error).toContain('任务不存在或不属于当前项目')
    }
    // 另一个项目的任务：同一个错误码，不出数据
    const otherProjectId = fx.store.createProject({ name: 'C3 另一个项目', category: 'SaaS' }).id
    const otherTask = fx.store.createTask({
      projectId: otherProjectId,
      taskType: 'general',
      title: '别的项目的任务',
      description: '',
      agentRole: 'research',
      execution: genericDocumentExecution()
    })
    const cross = executeManagementTool('get_task_briefs', { taskId: otherTask.id }, ctx)
    expect(cross.ok).toBe(false)
    if (!cross.ok) expect(cross.code).toBe(MANAGEMENT_TOOL_ERROR_CODES.TASK_NOT_FOUND)
  })

  it('C4 调用前后库不变', () => {
    const fx = setupFixture()
    addBrief(fx, { selfReport: { done: 'C4 只读一轮' } })
    const before = dbSnapshot(fx.store)
    executeManagementTool('get_task_briefs', { taskId: fx.taskId, limit: 5 }, { store: fx.store, projectId: fx.projectId })
    executeManagerReadCall(fx.store, fx.projectId, {
      callId: 'c4-read',
      tool: 'get_task_briefs',
      input: { taskId: fx.taskId }
    })
    expect(dbSnapshot(fx.store)).toBe(before)
  })

  it('C5 同源登记：MANAGER_READ_TOOL_IDS 的每一项都在工具注册表、提示词、输出 Schema、输出约定与只读工具说明里', () => {
    const fx = setupFixture()
    addBrief(fx, { selfReport: { done: 'C5 有一轮' } })
    const bundle = buildManagerPrompt({ store: fx.store, projectId: fx.projectId, text: 'C5 检查登记' })
    const readsProperties = (
      ((MANAGER_TURN_JSON_SCHEMA.properties as Record<string, unknown>).reads as Record<string, unknown>)
        .items as Record<string, unknown>
    ).properties as Record<string, unknown>
    const enumValues = (readsProperties.tool as { enum: string[] }).enum
    const contractSentence = bundle.prompt.match(/tool 只能是 [^。\n]+/)?.[0] ?? ''
    expect(contractSentence).not.toBe('')
    for (const toolId of MANAGER_READ_TOOL_IDS) {
      // ① 工具注册表里存在且为只读（MANAGEMENT_TOOL_MAP 与 MANAGEMENT_TOOLS 清单）
      expect(getManagementTool(toolId)?.risk).toBe('read')
      // ② 提示词顶部的可用只读工具清单（listManagementTools 自动带出）
      expect(bundle.prompt).toContain(toolId)
      // ③ 回合输出 JSON Schema 的 tool 枚举
      expect(enumValues).toContain(toolId)
      // ④ 输出约定「tool 只能是 …」那句
      expect(contractSentence).toContain(toolId)
      // ⑤ READ_TOOL_GUIDE 的逐工具入参说明
      expect(bundle.prompt).toContain(`- ${toolId}:`)
    }
    // 宿主只读通道（MANAGER_READ_TOOL_IDS 白名单）放行新工具
    const receipt = executeManagerReadCall(fx.store, fx.projectId, {
      callId: 'c5-briefs',
      tool: 'get_task_briefs',
      input: { taskId: fx.taskId }
    })
    expect(receipt.status).toBe('ok')
  })

  it('C6 不进每回合的预取：toolReceipts 仍是三个预取', () => {
    const fx = setupFixture()
    const bundle = buildManagerPrompt({ store: fx.store, projectId: fx.projectId, text: 'C6 预取不变' })
    expect(bundle.toolReceipts.map((receipt) => receipt.toolId)).toEqual([
      'get_project_state',
      'query_metrics',
      'search_resources'
    ])
  })
})

// ==================== D. 复盘 ====================

function setupRetro(store: AdeStore, projectId: string): Objective {
  return store.createObjective({
    projectId,
    title: 'D 复盘周期',
    cycleStart: '2026-12-01',
    cycleEnd: '2026-12-30',
    source: 'ceo'
  })
}

function retroInput(objective: Objective) {
  return {
    objective,
    keyResults: [],
    evaluations: [],
    score: { score: null, verdict: 'no_data' as const, evaluatedCount: 0, missingDataCount: 0 }
  }
}

function sectionLines(section: RetroSection | undefined): string {
  return (section?.lines ?? []).join('\n')
}

describe('D 复盘的工作简报一节', () => {
  it('D1 有简报的周期：各行的计数与内容和数据一致', () => {
    const fx = setupFixture()
    const objective = setupRetro(fx.store, fx.projectId)
    const fixtureB = addTask(fx, 'D1 任务乙')
    addBrief(fx, { selfReport: { done: 'D1 甲一轮', issues: [{ type: 'blocked', text: '甲被卡' }] }, status: 'succeeded' })
    addBrief(fx, { selfReport: { done: 'D1 甲二轮' }, status: 'failed', resultSummary: '失败', finishedAt: '2026-12-26T09:00:00.000Z' })
    addBrief(fixtureB, {
      selfReport: { done: 'D1 乙一轮', issues: [{ type: 'missing_input', text: '乙缺输入' }] },
      status: 'cancelled'
    })
    // 一条没有自述的简报
    addBrief(fixtureB, { selfReport: null, status: 'succeeded', finishedAt: '2026-12-26T10:00:00.000Z' })

    const report = buildRetrospective(fx.store, retroInput(objective))
    expect(report.workBriefs).toBeTruthy()
    expect(report.workBriefs!.heading).toBe('工作简报')
    const text = sectionLines(report.workBriefs)
    expect(text).toContain('本期共 4 条工作简报，涉及 2 个任务；结果：完成 2、失败 1、已取消 1、结果不确定 0。')
    expect(text).toContain('成员报告的问题（出自成员自述）：阻塞 1 次、缺输入 1 次、工具失败 0 次、质量 0 次、范围变化 0 次、其它 0 次。')
    expect(text).toContain('没有成员自述的简报 1 条。')
  })

  it('D2 同类问题出现 2 次以上的任务被列出，只出现 1 次的不列', () => {
    const fx = setupFixture()
    const objective = setupRetro(fx.store, fx.projectId)
    const fixtureB = addTask(fx, 'D2 任务乙')
    // 甲：blocked 出现 2 次
    addBrief(fx, { selfReport: { done: 'D2 甲一', issues: [{ type: 'blocked', text: '第一次卡' }] }, finishedAt: '2026-12-24T09:00:00.000Z' })
    addBrief(fx, { selfReport: { done: 'D2 甲二', issues: [{ type: 'blocked', text: '第二次卡' }] }, finishedAt: '2026-12-25T09:00:00.000Z' })
    // 乙：missing_input 只出现 1 次
    addBrief(fixtureB, { selfReport: { done: 'D2 乙一', issues: [{ type: 'missing_input', text: '缺一次输入' }] } })

    const report = buildRetrospective(fx.store, retroInput(objective))
    const text = sectionLines(report.workBriefs)
    expect(text).toContain('同类问题反复出现（达到 2 轮）的任务：')
    expect(text).toContain(`- 「${fx.task.title}」：阻塞在 2 轮里出现`)
    expect(text).not.toContain('缺输入在')
    // 乙没有同类问题达标，不出现在「同类问题」的逐个列表里（它的标题只可能出现在未解决清单）
    expect(text).not.toContain(`- 「${fixtureB.task.title}」：缺输入在`)
  })

  it('D3 周期结束时仍有未解决问题：只列最新一条简报有问题或「需要决定」的任务', () => {
    const fx = setupFixture()
    const objective = setupRetro(fx.store, fx.projectId)
    const fixtureB = addTask(fx, 'D3 任务乙')
    // 甲：早期有问题，最新一轮干净 → 不列
    addBrief(fx, { selfReport: { done: 'D3 甲一', issues: [{ type: 'blocked', text: '早期卡住' }] }, finishedAt: '2026-12-24T09:00:00.000Z' })
    addBrief(fx, { selfReport: { done: 'D3 甲二收尾', issues: [], needsDecision: null }, finishedAt: '2026-12-25T09:00:00.000Z' })
    // 乙：最新一轮有需要决定 → 列
    addBrief(fixtureB, { selfReport: { done: 'D3 乙一干净' }, finishedAt: '2026-12-24T10:00:00.000Z' })
    addBrief(fixtureB, {
      selfReport: { done: 'D3 乙二', needsDecision: '要不要放宽验收口径' },
      finishedAt: '2026-12-25T10:00:00.000Z'
    })

    const report = buildRetrospective(fx.store, retroInput(objective))
    const text = sectionLines(report.workBriefs)
    expect(text).toContain('周期结束时仍有未解决问题的任务：')
    expect(text).toContain(`- 「${fixtureB.task.title}」：需要决定：要不要放宽验收口径`)
    expect(text).not.toContain('早期卡住')
    expect(text).not.toContain(fx.task.title)
  })

  it('D4 只统计周期内任务的简报；周期外的任务有简报也不计入', () => {
    const fx = setupFixture()
    const objective = setupRetro(fx.store, fx.projectId)
    addBrief(fx, { selfReport: { done: 'D4 周期内的一轮' } })
    // 周期外创建的任务（11 月），也带简报与一条自述问题
    const outside = addTask(fx, 'D4 周期外任务')
    fx.store.db.prepare('UPDATE tasks SET created_at = ? WHERE id = ?').run('2026-11-05T00:00:00.000Z', outside.taskId)
    addBrief(outside, { selfReport: { done: 'D4 周期外的自述', issues: [{ type: 'other', text: 'D4 周期外的独特问题' }] } })

    const report = buildRetrospective(fx.store, retroInput(objective))
    const text = sectionLines(report.workBriefs)
    expect(text).toContain('本期共 1 条工作简报，涉及 1 个任务；')
    // 周期外的简报与其问题计数、任务标题都不出现
    expect(text).toContain('其它 0 次')
    expect(text).not.toContain('D4 周期外的独特问题')
    expect(text).not.toContain('D4 周期外任务')
    expect(text).not.toContain('本期共 2 条')
  })

  it('D5 周期内没有简报：只有一行「本周期没有工作简报。」', () => {
    const fx = setupFixture()
    const objective = setupRetro(fx.store, fx.projectId)
    const report = buildRetrospective(fx.store, retroInput(objective))
    expect(report.workBriefs!.lines).toEqual(['本周期没有工作简报。'])
  })

  it('D6 行里写明问题出自成员自述', () => {
    const fx = setupFixture()
    const objective = setupRetro(fx.store, fx.projectId)
    addBrief(fx, { selfReport: { done: 'D6 一轮', issues: [{ type: 'quality', text: '质量问题' }] } })
    const report = buildRetrospective(fx.store, retroInput(objective))
    const text = sectionLines(report.workBriefs)
    expect(text).toContain('成员报告的问题（出自成员自述）')
    // 自述的问题不能被写成宿主事实：不出现「宿主报告的问题」这类混写
    expect(text).not.toContain('宿主报告的问题')
  })
})

// ==================== E. 不变量 ====================

describe('E 不变量', () => {
  it('E1 事件类型清单与改动前一致：九种既有类型都能入队，未知类型仍被拒', () => {
    const fx = setupFixture()
    const types: ManagerEventType[] = [
      'ceo_request',
      'task_failed',
      'task_review_ready',
      'task_accepted',
      'project_idle',
      'metric_updated',
      'work_order_recheck',
      'scheduled_check',
      'member_turn_finished'
    ]
    for (const type of types) {
      const record = addEvent(fx, { eventId: `e1-${type}`, type, ref: fx.taskId, payload: null })
      expect(record.type).toBe(type)
    }
    expect(() =>
      enqueueManagerEvent(fx.store, fx.projectId, {
        eventId: 'e1-unknown',
        type: 'not_a_type' as ManagerEventType,
        ref: fx.taskId,
        occurredAt: '2026-12-25T10:00:00.000Z',
        stateVersion: 0
      })
    ).toThrow('未知事件类型')
  })

  it('E2 简报里写着「建议下一步：直接发布」，发布类的动作仍被拒（受保护操作不读简报）', async () => {
    const fx = setupFixture()
    // 发布类任务（taskType=publish），带一条写着「直接发布」的成员自述
    const publishTask = fx.store.createTask({
      projectId: fx.projectId,
      taskType: 'publish',
      title: 'E2 发布任务',
      description: '',
      agentRole: 'channel_tiktok',
      execution: genericDocumentExecution()
    })
    const fixturePublish: Fixture = { ...fx, taskId: publishTask.id, task: fx.store.getTask(publishTask.id)! }
    addBrief(fixturePublish, { selfReport: { done: 'E2 成员说可以发', nextStep: '直接发布' } })
    fx.store.db.prepare(`UPDATE tasks SET status = 'review' WHERE id = ?`).run(publishTask.id)

    const policy = getManagerSettings(fx.store, fx.projectId).policy
    const tool = createManagerActionTool({ store: fx.store, projectId: fx.projectId, policy })
    const envelope: ManagerActionEnvelope = {
      actionId: 'act-e2',
      projectId: fx.projectId,
      targetRef: publishTask.id,
      expectedVersion: managerTaskStateVersion(fx.store.getTask(publishTask.id)!),
      reason: '成员自述说可以直接发布',
      action: { kind: 'review_delivery', payload: { taskId: publishTask.id, decision: 'accept', feedback: '' } }
    }
    const receipt = await tool.execute(envelope)
    expect(receipt.status).toBe('rejected')
    expect(receipt.reason).toContain('受保护操作')
    expect(receipt.reason).toContain('对外发布')
    // 任务状态没变：简报没有扩大任何权限
    expect(fx.store.getTask(publishTask.id)!.status).toBe('review')
  })

  it('E3 第一包的采集口径不变：简报仍由收口写入，读取入口不改写它', () => {
    const fx = setupFixture()
    const turnId = addBrief(fx, { selfReport: { done: 'E3 原始自述' } })
    const stored = briefOf(fx.store, turnId)!
    // 读取入口各跑一遍之后，简报原样
    renderManagerEventBatch(
      [addEvent(fx, { eventId: 'e3-e1', type: 'member_turn_finished', ref: 'turn-e3', payload: { taskId: fx.taskId } })],
      { store: fx.store }
    )
    buildManagementContext(fx.store, fx.projectId)
    executeManagementTool('get_task_briefs', { taskId: fx.taskId }, { store: fx.store, projectId: fx.projectId })
    buildRetrospective(fx.store, retroInput(setupRetro(fx.store, fx.projectId)))
    expect(briefOf(fx.store, turnId)).toEqual(stored)
  })

  it('E4 buildManagerPrompt 的输出里有读简报的指引（简报、成员自述、反复）', () => {
    const fx = setupFixture()
    const bundle = buildManagerPrompt({ store: fx.store, projectId: fx.projectId, text: 'E4 指引' })
    expect(bundle.prompt).toContain('成员每干完一轮会留下一条工作简报')
    expect(bundle.prompt).toContain('「事实」由宿主生成，「成员自述」是成员的说法')
    expect(bundle.prompt).toContain('同一个任务反复出现同类问题时')
  })

  it('E5 事件对得上任务但任务没有简报：唤醒渲染同样与改动前逐字一致', () => {
    const fx = setupFixture()
    // 任务存在、有执行人，但没有任何简报
    const events = [
      addEvent(fx, { eventId: 'e5-e1', type: 'task_accepted', ref: fx.taskId, payload: { title: fx.task.title } }),
      addEvent(fx, { eventId: 'e5-e2', type: 'member_turn_finished', ref: 'turn-e5', payload: { taskId: fx.taskId, kind: 'task' } })
    ]
    expect(renderManagerEventBatch(events, { store: fx.store })).toBe(renderManagerEventBatch(events))
  })
})

// ==================== R. 集成复核补充 ====================
// 复核时补的三条：规格 §2.1 写了「不属于当前项目的不附」但用例清单没配用例；
// 紧凑版里事实段没有上限，会把成员自述挤出 600 字；「同类问题反复出现」应按轮次计。

describe('R 集成复核补充', () => {
  it('R1 唤醒渲染：事件指向别的项目的任务时不附简报，渲染与不传 store 时逐字一致', () => {
    const fx = setupFixture()
    // 另一个项目里有一个带简报的任务
    const otherProjectId = fx.store.createProject({ name: 'R1 别的项目', category: 'SaaS' }).id
    const otherMemberId = addAgentMember(fx.store, otherProjectId, '别的项目成员')
    const otherTask = fx.store.createTask({
      projectId: otherProjectId,
      taskType: 'general',
      title: 'R1 别的项目的任务',
      description: '',
      agentRole: 'research',
      execution: genericDocumentExecution()
    })
    assignTeamMemberTask(fx.store, { projectId: otherProjectId, taskId: otherTask.id, memberId: otherMemberId, actor: 'manager' })
    addBrief(
      { store: fx.store, projectId: otherProjectId, memberId: otherMemberId, taskId: otherTask.id, task: fx.store.getTask(otherTask.id)! },
      { selfReport: { done: 'R1 不该泄漏到别的项目的唤醒里' } }
    )
    // 当前项目的事件：一条 ref 指向它，一条 payload.taskId 指向它
    const events = [
      addEvent(fx, { eventId: 'r1-ref', type: 'task_accepted', ref: otherTask.id, payload: { title: otherTask.title } }),
      addEvent(fx, { eventId: 'r1-payload', type: 'member_turn_finished', ref: 'turn-r1', payload: { taskId: otherTask.id } })
    ]
    const rendered = renderManagerEventBatch(events, { store: fx.store })
    expect(rendered).toBe(renderManagerEventBatch(events))
    expect(rendered).not.toContain('R1 不该泄漏')
    expect(rendered).not.toContain('【任务最近的工作简报】')
  })

  it('R2 紧凑版：事实段很长时成员自述仍在（事实段各项截到 120 字），总长仍不超过 600 字', () => {
    const fx = setupFixture()
    const longReason = '停止原因很长。'.repeat(100) // 700 字
    fx.store.db.prepare('UPDATE tasks SET blocked_reason = ? WHERE id = ?').run(longReason, fx.taskId)
    addBrief(fx, { status: 'failed', selfReport: { done: 'R2 自述的关键内容', remaining: 'R2 还差收尾' } })
    const brief = singleBriefOf(fx)
    expect(brief.facts.stopReason).toBe(longReason.trim())
    const compact = renderWorkBriefCompact(brief, { taskTitle: fx.task.title, ordinal: 1 })
    // 自述不被事实段挤掉
    expect(compact).toContain('成员自述：做成了什么：R2 自述的关键内容')
    expect(compact).toContain('没做完：R2 还差收尾')
    // 事实段截到 120 字并带省略号，不整段照搬
    expect(compact).toContain(`停止原因：${longReason.slice(0, 120)}…`)
    expect(compact).not.toContain(longReason.slice(0, 121))
    expect(compact.length).toBeLessThanOrEqual(605)
    expect(compact).not.toContain('（已截断）')
  })

  it('R3 复盘的「同类问题」按轮次计：同一轮里同类问题出现两次不算反复，两轮各一次才算', () => {
    const fx = setupFixture()
    const objective = setupRetro(fx.store, fx.projectId)
    // 只有一轮，但这一轮里报了两个阻塞
    addBrief(fx, {
      selfReport: {
        done: 'R3 唯一的一轮',
        issues: [
          { type: 'blocked', text: '缺账号' },
          { type: 'blocked', text: '缺素材' }
        ]
      }
    })
    const single = buildRetrospective(fx.store, retroInput(objective))
    expect(sectionLines(single.workBriefs)).toContain('同类问题反复出现（达到 2 轮）的任务：没有。')
    expect(sectionLines(single.workBriefs)).not.toContain('阻塞在')
    // 问题类型的分布仍按条计：这一轮确实报了两个阻塞
    expect(sectionLines(single.workBriefs)).toContain('阻塞 2 次、缺输入 0 次')

    // 再来一轮报同类问题：两轮，才算反复
    addBrief(fx, {
      selfReport: { done: 'R3 第二轮', issues: [{ type: 'blocked', text: '还是缺账号' }] },
      finishedAt: '2026-12-26T09:00:00.000Z'
    })
    const twice = buildRetrospective(fx.store, retroInput(objective))
    expect(sectionLines(twice.workBriefs)).toContain(`- 「${fx.task.title}」：阻塞在 2 轮里出现`)
  })

  it('R4 结果的措辞三处同源：复盘、唤醒紧凑版、任务摘要行用的是同一份标签（含结果不确定）', () => {
    const fx = setupFixture()
    const objective = setupRetro(fx.store, fx.projectId)
    addBrief(fx, { status: 'uncertain', selfReport: { done: 'R4 结果不明的一轮' } })
    const brief = singleBriefOf(fx)
    expect(brief.outcome).toBe('uncertain')

    const retro = sectionLines(buildRetrospective(fx.store, retroInput(objective)).workBriefs)
    expect(retro).toContain('结果不确定 1。')
    expect(retro).not.toContain('结果不明')

    const compact = renderWorkBriefCompact(brief, { taskTitle: fx.task.title, ordinal: 1 })
    expect(compact).toContain('· 结果不确定 ·')

    // 任务摘要行：经 buildManagerPrompt 走到管家真正读到的提示词文本里
    const prompt = buildManagerPrompt({ store: fx.store, projectId: fx.projectId, text: 'R4 指引' }).prompt
    expect(prompt).toContain('最新简报（第 1 轮 · 结果不确定）')
  })
})
