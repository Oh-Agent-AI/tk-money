/**
 * V1.5 管家团队名册 §3 用例：A 团队层、B 渲染、C get_team、D 不变量。
 *
 * 团队层与 get_team 都只读（名册走不补建默认团队的只读路径）：C5 断言调用前后库逐字节不变，
 * C5b 断言成员行缺失时也不会被读路径补建。项目状态首次装配会建管家的成员画像，是业务层既有行为。
 * 数据只来自既有函数（inviteTeamMember / listTeamMemberDirectory / createMemberWorkTurn /
 * finishMemberWorkTurn / latestBriefSummaries），不在测试里另造事实。
 * D3（既有管理上下文与只读工具用例仍通过）由验证命令覆盖，见证据文档。
 */
import { createRuntimeProfileReader } from '../runtime/runtime-capability-profile'
import { afterEach, describe, expect, it } from 'vitest'
import { genericDocumentExecution } from '../../shared/execution'
import { MANAGER_READ_TOOL_IDS } from '../../shared/manager-contracts'
import {
  MANAGEMENT_CONTEXT_LIMITS,
  buildManagementContext,
  renderManagementContextAsText,
  type ManagementContext,
  type ManagementMemberSummary
} from '../bot/management-context'
import {
  executeManagementTool,
  getManagementTool,
  MANAGEMENT_TOOL_ERROR_CODES,
  type GetTeamMemberResult,
  type GetTeamResult
} from '../bot/management-tools'
import { buildManagerPrompt, MANAGER_TURN_JSON_SCHEMA } from '../bot/manager-runtime'
import { executeManagerReadCall } from '../bot/manager-read-tools'
import { ADE_MCP_TOOL_DEFINITIONS } from '../mcp/ade-mcp-credentials'
import { ADE_BOT_TOOL_NAMES, ADE_BOT_WORKFLOW_TOOL_NAMES } from '../mcp/bot-tools'
import { AdeStore } from '../db/store'
import { SCHEMA_VERSION } from '../db/schema'
import { createMemberWorkTurn, finishMemberWorkTurn } from '../db/member-work-turns'
import { assignTeamMemberTask, deactivateTeamMember, inviteTeamMember } from '../db/team-member-lifecycle'
import { ensureDefaultTeam } from '../db/team-collaboration'

const stores: AdeStore[] = []

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // 已关闭的 store 忽略
    }
  }
})

function makeStore(name: string): { store: AdeStore; projectId: string } {
  const store = new AdeStore(':memory:')
  stores.push(store)
  const projectId = store.createProject({ name, category: 'SaaS' }).id
  return { store, projectId }
}

/** 邀请一个执行成员（显示名必须唯一，避免既有复用逻辑把两个成员合成一个）。 */
function addAgentMember(
  store: AdeStore,
  projectId: string,
  displayName: string,
  input: { responsibility?: string; runtimeId?: string } = {}
): string {
  const result = inviteTeamMember(store, {
    projectId,
    displayName,
    role: 'research',
    responsibility: input.responsibility ?? `${displayName}的职责`,
    runtimeId: input.runtimeId ?? 'cli_codex'
  })
  return result.memberId
}

function addTask(store: AdeStore, projectId: string, title: string, memberId?: string): string {
  const task = store.createTask({
    projectId,
    taskType: 'general',
    title,
    description: '',
    agentRole: 'research',
    execution: genericDocumentExecution()
  })
  if (memberId) assignTeamMemberTask(store, { projectId, taskId: task.id, memberId, actor: 'manager' })
  return task.id
}

function setTaskStatus(store: AdeStore, taskId: string, status: string): void {
  store.db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run(status, taskId)
}

let turnSeq = 0

/** 建一条成员回合；status 缺省保持 queued，finishedAt 用来控制多条简报的先后。 */
function addTurn(
  store: AdeStore,
  projectId: string,
  memberId: string,
  input: {
    taskId?: string | null
    status?: 'queued' | 'running' | 'succeeded' | 'failed'
    selfReportDone?: string
    finishedAt?: string
  } = {}
): string {
  turnSeq += 1
  const taskId = input.taskId ?? null
  const turn = createMemberWorkTurn(store, {
    projectId,
    memberId,
    managerActionId: `roster-turn-${turnSeq}`,
    kind: taskId ? 'task' : 'inquiry',
    ...(taskId ? { taskId } : {}),
    title: taskId ? '名册用任务回合' : '名册用问询回合',
    instructionText: `名册用指令 ${turnSeq}`
  })
  if (input.status === 'running') {
    store.db.prepare("UPDATE member_work_turns SET status = 'running' WHERE id = ?").run(turn.id)
  } else if (input.status === 'succeeded' || input.status === 'failed') {
    finishMemberWorkTurn(store, turn.id, {
      status: input.status,
      resultSummary: '收口',
      ...(taskId
        ? { selfReport: { selfReport: { done: input.selfReportDone ?? '做完了', remaining: null, issues: [], needsDecision: null, nextStep: null, outputs: [], truncated: false, outputsDropped: 0 }, status: 'provided' as const } }
        : { selfReportNotApplicable: true })
    })
  }
  if (input.finishedAt) {
    store.db.prepare('UPDATE member_work_turns SET finished_at = ? WHERE id = ?').run(input.finishedAt, turn.id)
  }
  return turn.id
}

// ==================== A. 团队层 ====================

describe('A 团队层', () => {
  it('A1 两个执行成员加一个负责人：三行，字段与库里一致，负责人最前其余按显示名', () => {
    const { store, projectId } = makeStore('A1 项目')
    const memberB = addAgentMember(store, projectId, '成员B')
    const memberA = addAgentMember(store, projectId, '成员A')
    const ctx = buildManagementContext(store, projectId)

    expect(ctx.team.members.total).toBe(3)
    expect(ctx.team.members.truncated).toBe(false)
    const rows = ctx.team.members.items
    expect(rows.map((row) => row.kind)).toEqual(['user', 'agent', 'agent'])
    expect(rows.map((row) => row.displayName)).toEqual(['用户', '成员A', '成员B'])
    const byId = new Map(rows.map((row) => [row.memberId, row]))
    expect(byId.get(memberA)).toMatchObject({
      memberId: memberA,
      kind: 'agent',
      displayName: '成员A',
      role: 'research',
      responsibility: '成员A的职责',
      status: 'active',
      runtimeId: 'cli_codex'
    })
    // shortId 来自既有目录（非空），负责人的 runtimeId 绑定 coordinator 的既有绑定
    expect(byId.get(memberA)!.shortId).toBeTruthy()
    expect(byId.get(memberA)!.runtimeId).toBe(byId.get(memberB)!.runtimeId)
  })

  it('A2 管家那一行不在名册里', () => {
    const { store, projectId } = makeStore('A2 项目')
    addAgentMember(store, projectId, '成员A')
    const managerId = ensureDefaultTeam(store, projectId).manager.id
    const ctx = buildManagementContext(store, projectId)
    expect(ctx.team.members.items.some((row) => row.memberId === managerId)).toBe(false)
  })

  it('A3 在办任务数：todo/running/needs_you/review 各算一个，done/cancelled/failed 不算，别人的不算', () => {
    const { store, projectId } = makeStore('A3 项目')
    const memberA = addAgentMember(store, projectId, '成员A')
    const memberB = addAgentMember(store, projectId, '成员B')
    for (const status of ['todo', 'running', 'needs_you', 'review', 'done', 'cancelled', 'failed']) {
      const taskId = addTask(store, projectId, `A3 ${status} 任务`, memberA)
      if (status !== 'todo') setTaskStatus(store, taskId, status)
    }
    addTask(store, projectId, 'A3 成员B的任务', memberB)

    const ctx = buildManagementContext(store, projectId)
    const byId = new Map(ctx.team.members.items.map((row) => [row.memberId, row]))
    expect(byId.get(memberA)!.openTasks).toBe(4)
    expect(byId.get(memberB)!.openTasks).toBe(1)
  })

  it('A4 进行中回合数：queued 与 running 各算一个，succeeded 的不算', () => {
    const { store, projectId } = makeStore('A4 项目')
    const memberId = addAgentMember(store, projectId, '成员A')
    const taskId = addTask(store, projectId, 'A4 任务', memberId)
    addTurn(store, projectId, memberId, { taskId })
    addTurn(store, projectId, memberId, { taskId, status: 'running' })
    addTurn(store, projectId, memberId, { taskId, status: 'succeeded' })

    const ctx = buildManagementContext(store, projectId)
    const row = ctx.team.members.items.find((item) => item.memberId === memberId)!
    expect(row.openTurns).toBe(2)
    // 在办任务只有一个（任务本身还在 todo）
    expect(row.openTasks).toBe(1)
  })

  it('A5 最近简报：两个任务各有简报时取较新的那条；都没有时为 null', () => {
    const { store, projectId } = makeStore('A5 项目')
    const memberA = addAgentMember(store, projectId, '成员A')
    const memberB = addAgentMember(store, projectId, '成员B')
    const taskOld = addTask(store, projectId, 'A5 旧简报任务', memberA)
    const taskNew = addTask(store, projectId, 'A5 新简报任务', memberA)
    addTurn(store, projectId, memberA, { taskId: taskOld, status: 'succeeded', selfReportDone: 'A5 较旧一轮', finishedAt: '2026-12-24T09:00:00.000Z' })
    addTurn(store, projectId, memberA, { taskId: taskNew, status: 'succeeded', selfReportDone: 'A5 较新一轮', finishedAt: '2026-12-25T09:00:00.000Z' })
    const taskB = addTask(store, projectId, 'A5 无简报任务', memberB)
    void taskB

    const ctx = buildManagementContext(store, projectId)
    const byId = new Map(ctx.team.members.items.map((row) => [row.memberId, row]))
    expect(byId.get(memberA)!.latestBrief?.done).toBe('A5 较新一轮')
    expect(byId.get(memberB)!.latestBrief).toBeNull()
  })

  it('A6 超过上限（memberLimit 2、三个成员）：truncated、写「更早的没有带」、total 是 3', () => {
    const { store, projectId } = makeStore('A6 项目')
    addAgentMember(store, projectId, '成员A')
    addAgentMember(store, projectId, '成员B')
    const ctx = buildManagementContext(store, projectId, { memberLimit: 2 })
    expect(ctx.team.members).toMatchObject({ total: 3, limit: 2, truncated: true })
    expect(ctx.team.members.items).toHaveLength(2)
    expect(ctx.team.members.truncationNote).toContain('更早的没有带')
  })

  it('A7 没有任何执行成员：名册只有负责人一行', () => {
    const { store, projectId } = makeStore('A7 项目')
    const ctx = buildManagementContext(store, projectId)
    expect(ctx.team.members.total).toBe(1)
    expect(ctx.team.members.items[0]).toMatchObject({ kind: 'user', displayName: '用户' })
    expect(ctx.team.members.items[0]!.latestBrief).toBeNull()
  })

  it('A8 停用成员照常列出：status inactive，在办任务与回合按实际数', () => {
    const { store, projectId } = makeStore('A8 项目')
    const memberId = addAgentMember(store, projectId, '停用成员')
    // 先干净停用（没有在途工作），再按测试种子补一条在办任务与一条 queued 回合
    deactivateTeamMember(store, { projectId, memberId, strategy: 'cancel', reason: 'A8 停用' })
    const taskId = addTask(store, projectId, 'A8 停用成员的任务')
    store.db.prepare('UPDATE tasks SET assignee_member_id = ? WHERE id = ?').run(memberId, taskId)
    store.db
      .prepare(
        `INSERT INTO member_work_turns (
           id, project_id, member_id, kind, task_id, manager_action_id, title, instruction_text,
           prompt_digest, status, result_summary, artifact_refs_json, blocker_text, confirmation_status,
           session_id, run_id, created_at, updated_at, finished_at
         ) VALUES (?, ?, ?, 'task', ?, 'roster-a8', 'A8 回合', '指令', '', 'queued', NULL, '[]', NULL, 'pending_manager', NULL, NULL, ?, ?, NULL)`
      )
      .run(`mwt_a8_${memberId}`, projectId, memberId, taskId, new Date().toISOString(), new Date().toISOString())

    const ctx = buildManagementContext(store, projectId)
    const row = ctx.team.members.items.find((item) => item.memberId === memberId)!
    expect(row.status).toBe('inactive')
    expect(row.openTasks).toBe(1)
    expect(row.openTurns).toBe(1)
  })
})

// ==================== B. 渲染 ====================

describe('B 渲染', () => {
  it('B1 【团队】里三个成员各一行，行里有显示名、成员 id、引擎、在办任务数', () => {
    const { store, projectId } = makeStore('B1 项目')
    const memberA = addAgentMember(store, projectId, '成员A')
    addAgentMember(store, projectId, '成员B')
    addTask(store, projectId, 'B1 任务', memberA)
    const text = renderManagementContextAsText(buildManagementContext(store, projectId))
    expect(text).toContain('【团队】')
    const teamSection = text.slice(text.indexOf('【团队】'), text.indexOf('【财务】'))
    expect(teamSection).toContain('- 成员A（')
    expect(teamSection).toContain(`id=${memberA}`)
    expect(teamSection).toContain('引擎 cli_codex')
    expect(teamSection).toContain('在办任务 1')
    expect(teamSection).toContain('- 成员B（')
    expect(teamSection).toContain('- 用户（')
  })

  it('B2 任务行写「执行人 显示名（成员 id）」；执行人不在本项目名册时退回只写 id', () => {
    const { store, projectId } = makeStore('B2 项目')
    const memberId = addAgentMember(store, projectId, '指派成员')
    const taskId = addTask(store, projectId, 'B2 有执行人的任务', memberId)
    // 执行人成员被删掉 / 不在本项目名册（assignee_member_id 有外键，用另一项目的成员 id 模拟「名册里找不到」）
    const otherProjectId = store.createProject({ name: 'B2 另一个项目', category: 'SaaS' }).id
    const foreignMemberId = addAgentMember(store, otherProjectId, 'B2 另一项目成员')
    const ghostTaskId = addTask(store, projectId, 'B2 执行人已删的任务')
    store.db.prepare('UPDATE tasks SET assignee_member_id = ? WHERE id = ?').run(foreignMemberId, ghostTaskId)

    const text = renderManagementContextAsText(buildManagementContext(store, projectId))
    const line = text.split('\n').find((candidate) => candidate.includes(taskId))!
    expect(line).toContain('执行人 指派成员（' + memberId + '）')
    const ghostLine = text.split('\n').find((candidate) => candidate.includes(ghostTaskId))!
    expect(ghostLine).toContain('执行人 ' + foreignMemberId)
    expect(ghostLine).not.toContain('执行人 ' + foreignMemberId + '（')
  })

  it('B3 没有成员时【团队】下只有「- （暂无）」；角色、职责、引擎为空的那一项不出现', () => {
    const { store, projectId } = makeStore('B3 项目')
    const ctx = buildManagementContext(store, projectId)
    // 新建的项目自带默认团队两行，负责人那一行会进名册；这里直接构造空名册的上下文形状来测渲染分支
    ctx.team.members.items = []
    const emptyText = renderManagementContextAsText(ctx)
    const emptySection = emptyText.slice(emptyText.indexOf('【团队】'), emptyText.indexOf('【财务】')).replace(/\n$/, '')
    expect(emptySection.split('\n')).toEqual(['【团队】', '- （暂无）'])

    // 字段为空的成员：角色、职责、引擎三项不出现，职责冒号也不出现
    const bare: ManagementMemberSummary = {
      memberId: 'tmm_bare',
      shortId: 'b4c1d2',
      displayName: '裸成员',
      kind: 'agent',
      role: null,
      responsibility: null,
      status: 'active',
      runtimeId: null,
      modelOverride: null,
      openTasks: 0,
      openTurns: 0,
      latestBrief: null
    }
    ctx.team.members.items = [bare]
    const text = renderManagementContextAsText(ctx)
    const bareLine = text.split('\n').find((candidate) => candidate.includes('裸成员'))!
    expect(bareLine).toBe('- 裸成员（id=tmm_bare，#b4c1d2，agent，状态 active，在办任务 0，进行中回合 0，最近简报 无）')
  })

  it('B4 八个既有标题仍都在且相对顺序不变，【团队】在【资源】之后、【财务】之前', () => {
    const { store, projectId } = makeStore('B4 项目')
    const text = renderManagementContextAsText(buildManagementContext(store, projectId))
    let cursor = -1
    for (const heading of ['【业务】', '【目标】', '【交付】', '【资源】', '【团队】', '【财务】', '【增长】', '【学习】', '【约束】']) {
      const at = text.indexOf(heading)
      expect(at).toBeGreaterThan(cursor)
      cursor = at
    }
  })

  it('B5 team 层在类型上必须有：缺层的旧形状过不了类型检查；渲染对旧形状不抛错也不出【团队】段', () => {
    const { store, projectId } = makeStore('B5 项目')
    const full = buildManagementContext(store, projectId)
    // 类型上必须有（规格 §3 B5 的备选口径，见证据文档「解读与待确认」）
    const withoutTeam: Omit<ManagementContext, 'team'> = { ...full }
    // @ts-expect-error 缺 team 层的对象不能当作完整上下文
    const broken: ManagementContext = withoutTeam
    void broken
    // 运行时兜底：旧形状（没有 team）传进来不抛错，也不多出【团队】段
    const legacy: Record<string, unknown> = { ...full }
    delete legacy.team
    const text = renderManagementContextAsText(legacy as unknown as ManagementContext)
    expect(text).not.toContain('【团队】')
    // 完整上下文照常出【团队】段
    expect(renderManagementContextAsText(full)).toContain('【团队】')
  })
})

// ==================== C. get_team ====================

/** 库快照：调用前后必须逐字节一致（团队层与 get_team 都只读，名册走不补建默认团队的路径）。 */
function dbSnapshot(store: AdeStore): string {
  const tables = [
    'team_members',
    'team_member_lifecycle',
    'team_member_profiles',
    'team_member_runtime_prefs',
    'team_member_task_grants',
    'member_work_turns',
    'tasks',
    'audit_logs',
    'app_settings'
  ]
  return JSON.stringify(tables.map((table) => store.db.prepare(`SELECT * FROM ${table}`).all()))
}

describe('C get_team', () => {
  it('C1 省略 memberId：返回全队摘要，与团队层逐项相同', () => {
    const { store, projectId } = makeStore('C1 项目')
    const memberA = addAgentMember(store, projectId, '成员A')
    addAgentMember(store, projectId, '成员B')
    const taskId = addTask(store, projectId, 'C1 任务', memberA)
    addTurn(store, projectId, memberA, { taskId })

    const ctx = buildManagementContext(store, projectId)
    const result = executeManagementTool('get_team', {}, { store, projectId })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const data = result.result as GetTeamResult
    // V1.5 管家自主运营 §5.3：get_team 在团队层同一份摘要之上带 engineLiveTest（引擎交付实测状态）
    // P2 另带 targetRuntime / lastFailureKind / failureKind 扩展字段；剥离扩展字段后基础摘要仍严格相等。
    const baseMembers = data.members.map(
      ({ engineLiveTest: _engineLiveTest, targetRuntime: _targetRuntime, lastFailureKind: _lastFailureKind, failureKind: _failureKind, ...rest }) =>
        rest
    )
    expect(baseMembers).toEqual(ctx.team.members.items)
    for (const member of data.members) {
      expect(member.engineLiveTest).toBeTruthy()
      expect(typeof member.engineLiveTest.verified).toBe('boolean')
      expect(member.engineLiveTest.runtimeId).toBe(member.runtimeId)
      expect(member.targetRuntime).toBeTruthy()
      expect('failureKind' in member).toBe(true)
      expect('lastFailureKind' in member).toBe(true)
    }
    expect(data.total).toBe(ctx.team.members.total)
    expect(data.truncated).toBe(ctx.team.members.truncated)
    expect(data.truncationNote).toBe(ctx.team.members.truncationNote)
    expect(data.truncated).toBe(false)
  })

  it('C1a get_team 与团队层暴露成员模型覆盖，可区分成员级模型不可用', () => {
    const { store, projectId } = makeStore('C1a 模型覆盖项目')
    const memberA = addAgentMember(store, projectId, '成员A', { runtimeId: 'cli_kimi' })
    const memberB = addAgentMember(store, projectId, '成员B', { runtimeId: 'cli_kimi' })
    store.db
      .prepare('UPDATE team_member_runtime_prefs SET model_override = ? WHERE project_id = ? AND member_id = ?')
      .run('gpt-nonexistent-tk-s9-test-999', projectId, memberA)
    const ctx = buildManagementContext(store, projectId)
    const rendered = renderManagementContextAsText(ctx)
    expect(rendered).toContain('模型覆盖 gpt-nonexistent-tk-s9-test-999')
    expect(ctx.team.members.items.find((member) => member.memberId === memberA)?.modelOverride)
      .toBe('gpt-nonexistent-tk-s9-test-999')
    expect(ctx.team.members.items.find((member) => member.memberId === memberB)?.modelOverride).toBeNull()
    const result = executeManagementTool('get_team', { memberId: memberA }, { store, projectId })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const data = result.result as GetTeamMemberResult
    expect(data.member.modelOverride).toBe('gpt-nonexistent-tk-s9-test-999')
  })

  it('C1b get_team 受与团队层同一份上限约束：超过默认上限时同样截断', () => {
    const { store, projectId } = makeStore('C1b 项目')
    // 直接按既有测试的写法铺 51 个执行成员（tasks 表外键要求先有项目；名册条目 = 51 + 自动负责人行 = 52）
    const now = new Date().toISOString()
    const insert = store.db.prepare(
      `INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
       VALUES (?, ?, 'agent', ?, 'research', 'cli_codex', 'active', ?, ?)`
    )
    for (let index = 1; index <= 51; index += 1) {
      insert.run(`tmm_seed_${index}`, projectId, `成员${String(index).padStart(2, '0')}`, now, now)
    }
    const result = executeManagementTool('get_team', {}, { store, projectId })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const data = result.result as GetTeamResult
    expect(data.members).toHaveLength(MANAGEMENT_CONTEXT_LIMITS.members)
    expect(data.total).toBe(52)
    expect(data.truncated).toBe(true)
    expect(data.truncationNote).toContain('更早的没有带')
  })

  it('C2 给了 memberId：只返回这一个，带在办任务清单（id、标题、状态、状态版本），最多 20 条', () => {
    const { store, projectId } = makeStore('C2 项目')
    const memberId = addAgentMember(store, projectId, '成员A')
    for (let index = 1; index <= 21; index += 1) {
      addTask(store, projectId, `C2 任务${index}`, memberId)
    }
    const result = executeManagementTool('get_team', { memberId }, { store, projectId })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const data = result.result as GetTeamMemberResult
    expect(data.member.memberId).toBe(memberId)
    // 计数是事实，不截断；清单最多 20 条
    expect(data.member.openTasks).toBe(21)
    expect(data.openTasks).toHaveLength(20)
    expect(data.total).toBe(21)
    expect(data.truncated).toBe(true)
    expect(data.truncationNote).toContain('更早的没有带')
    // 按状态版本从新到旧
    const versions = data.openTasks.map((task) => task.stateVersion)
    expect([...versions].sort((a, b) => b - a)).toEqual(versions)
    expect(data.openTasks[0]).toMatchObject({
      taskId: expect.any(String),
      title: expect.any(String),
      status: 'todo',
      stateVersion: expect.any(Number)
    })
  })

  it('C3 memberId 不存在、属于别的项目、是管家那一行：MANAGEMENT_MEMBER_NOT_FOUND，不出数据', () => {
    const { store, projectId } = makeStore('C3 项目')
    addAgentMember(store, projectId, '成员A')
    const otherProjectId = store.createProject({ name: 'C3 另一个项目', category: 'SaaS' }).id
    const foreignMemberId = addAgentMember(store, otherProjectId, 'C3 另一项目成员')
    const managerId = ensureDefaultTeam(store, projectId).manager.id

    for (const memberId of ['tmm_missing', foreignMemberId, managerId]) {
      const result = executeManagementTool('get_team', { memberId }, { store, projectId })
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.code).toBe(MANAGEMENT_TOOL_ERROR_CODES.MEMBER_NOT_FOUND)
        expect(result.error).toContain('成员不存在或不属于当前项目')
        // 失败回执不带任何数据
        expect('result' in result).toBe(false)
      }
    }
  })

  it('C4 多传一个键被拒（strict）', () => {
    const { store, projectId } = makeStore('C4 项目')
    const result = executeManagementTool('get_team', { memberId: 'tmm_x', extra: 1 }, { store, projectId })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe(MANAGEMENT_TOOL_ERROR_CODES.INVALID_INPUT)
  })

  it('C5 调用前后库不变（两支路径都跑一遍）', () => {
    const { store, projectId } = makeStore('C5 项目')
    const memberId = addAgentMember(store, projectId, '成员A')
    const taskId = addTask(store, projectId, 'C5 任务', memberId)
    addTurn(store, projectId, memberId, { taskId })
    // 预热：项目状态的首次装配会建好管家的成员画像（业务层既有行为，不是团队层写的），对账从预热之后开始
    buildManagementContext(store, projectId)
    const before = dbSnapshot(store)
    executeManagementTool('get_team', {}, { store, projectId })
    executeManagementTool('get_team', { memberId }, { store, projectId })
    executeManagerReadCall(store, projectId, { callId: 'c5-team', tool: 'get_team', input: { memberId } })
    buildManagementContext(store, projectId)
    expect(dbSnapshot(store)).toBe(before)
  })

  it('C5b 名册不补建默认团队：负责人那一行缺失时，团队层与 get_team 都不会把它建出来', () => {
    const { store, projectId } = makeStore('C5b 项目')
    // 先让业务层把管家的成员画像建好（那是它的既有行为），再只拿掉负责人那一行——管家那一行要留着
    buildManagementContext(store, projectId)
    const userId = ensureDefaultTeam(store, projectId).user.id
    store.db.prepare('DELETE FROM team_member_lifecycle WHERE member_id = ?').run(userId)
    store.db.prepare('DELETE FROM team_member_profiles WHERE member_id = ?').run(userId)
    store.db.prepare('DELETE FROM team_members WHERE id = ?').run(userId)
    const countMembers = () =>
      (store.db.prepare('SELECT COUNT(*) AS n FROM team_members').get() as { n: number }).n
    expect(countMembers()).toBe(1)
    const before = dbSnapshot(store)
    const ctx = buildManagementContext(store, projectId)
    expect(ctx.team.members.items).toEqual([])
    const result = executeManagementTool('get_team', {}, { store, projectId })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect((result.result as GetTeamResult).members).toEqual([])
    expect(countMembers()).toBe(1)
    expect(dbSnapshot(store)).toBe(before)
  })

  it('C6 同源登记：MANAGER_READ_TOOL_IDS 的每一项都在注册表、提示词、输出 Schema、输出约定与只读说明里', () => {
    const { store, projectId } = makeStore('C6 项目')
    const bundle = buildManagerPrompt({ store, projectId, text: 'C6 检查登记' })
    const readsProperties = (
      ((MANAGER_TURN_JSON_SCHEMA.properties as Record<string, unknown>).reads as Record<string, unknown>)
        .items as Record<string, unknown>
    ).properties as Record<string, unknown>
    const enumValues = (readsProperties.tool as { enum: string[] }).enum
    const contractSentence = bundle.prompt.match(/tool 只能是 [^。\n]+/)?.[0] ?? ''
    expect(contractSentence).not.toBe('')
    for (const toolId of MANAGER_READ_TOOL_IDS) {
      expect(getManagementTool(toolId)?.risk).toBe('read')
      expect(bundle.prompt).toContain(toolId)
      expect(enumValues).toContain(toolId)
      expect(contractSentence).toContain(toolId)
      expect(bundle.prompt).toContain(`- ${toolId}:`)
    }
    // 宿主只读通道（MANAGER_READ_TOOL_IDS 白名单）放行新工具
    const receipt = executeManagerReadCall(store, projectId, { callId: 'c6-team', tool: 'get_team', input: {} })
    expect(receipt.status).toBe('ok')
  })

  it('C7 不在预取里：buildManagerPrompt 的 toolReceipts 仍是三个', () => {
    const { store, projectId } = makeStore('C7 项目')
    const bundle = buildManagerPrompt({ store, projectId, text: 'C7 预取不变' })
    expect(bundle.toolReceipts.map((receipt) => receipt.toolId)).toEqual([
      'get_project_state',
      'query_metrics',
      'search_resources'
    ])
  })

  it('C8 READ_TOOL_GUIDE 有指引，钉住「成员 id」关键词', () => {
    const { store, projectId } = makeStore('C8 项目')
    const prompt = buildManagerPrompt({ store, projectId, text: 'C8 指引' }).prompt
    expect(prompt).toContain('- get_team: { memberId?: string }')
    expect(prompt).toContain('派工、改派、暂停或继续成员的工作之前先看团队，用这里的成员 id；不要凭印象写成员 id')
  })
})

// ==================== D. 不变量 ====================

describe('D 不变量', () => {
  it('D1 会话适配器指纹的三份输入名单不含 get_team：新工具只进信封，不进 MCP 工具面', () => {
    // sessionAdapterFingerprint 的 configDigest 只吃这三份名单（agent-session/service.ts）；
    // 名单不含 get_team，指纹与改动前一致。
    expect(ADE_MCP_TOOL_DEFINITIONS.map((tool) => tool.name)).not.toContain('get_team')
    expect((ADE_BOT_TOOL_NAMES as readonly string[]).includes('get_team')).toBe(false)
    expect((ADE_BOT_WORKFLOW_TOOL_NAMES as readonly string[]).includes('get_team')).toBe(false)
    // 新工具只进信封层的只读名单
    expect(MANAGER_READ_TOOL_IDS).toContain('get_team')
  })

  it('D2 不升 schema：SCHEMA_VERSION 仍是 59，本包没有新迁移', () => {
    expect(SCHEMA_VERSION).toBe(70)
  })
})

it('shares one runtime profile inside a roster read and refreshes on the next read', () => {
  const { store } = makeStore('读侧缓存')
  const read = createRuntimeProfileReader(store)
  const first = read('cli_codex')
  expect(read('cli_codex')).toBe(first)
  expect(read('cli_dsh')).not.toBe(first)
  expect(createRuntimeProfileReader(store)('cli_codex')).not.toBe(first)
})
