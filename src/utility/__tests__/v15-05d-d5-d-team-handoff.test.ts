import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Task } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import type { TeamSend } from '../../shared/team-contracts'
import { getTaskWorkContext, getTasksBoardSummaries } from '../db/task-board-views'
import { buildTaskHandoff, getTaskHandoff, listTaskHandoffRecords, recordTaskHandoff } from '../db/task-handoffs'
import { getTaskTimeline } from '../db/task-timeline'
import { AdeStore } from '../db/store'
import {
  countTaskDiscussions,
  ensureDefaultTeam,
  getDefaultTeamPrincipal,
  getTeamMessageById,
  isTeamSyncEnabled,
  listProjectMessages,
  listTaskMessages,
  listTeamChanges,
  listTeamMembers,
  publishTeamMessageReference,
  recordTeamSystemEvent,
  sendTeamMessage,
  setTeamSyncEnabled
} from '../db/team-collaboration'
import { linkTask } from '../db/work-orders'
import {
  closeWorkerScope,
  createWorkerScope,
  revokeWorkerArtifactShare,
  shareWorkerArtifact
} from '../db/worker-collaboration'

let store: AdeStore
let projectId: string
let dir: string
let tempStores: AdeStore[]

beforeEach(() => {
  store = new AdeStore(':memory:')
  tempStores = [store]
  projectId = store.createProject({
    name: 'D5-D team',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  }).id
  dir = mkdtempSync(join(tmpdir(), 'ade-d5d-team-'))
})

afterEach(() => {
  for (const item of tempStores.splice(0)) {
    try { item.close() } catch { /* already closed */ }
  }
  rmSync(dir, { recursive: true, force: true })
})

function makeTask(title: string): Task {
  return store.createTask({
    projectId,
    title,
    taskType: 'general',
    agentRole: 'coordinator',
    execution: genericDocumentExecution()
  })
}

function send(overrides: Partial<TeamSend> & { clientRequestId?: string } = {}, principalId?: string) {
  const input: TeamSend = {
    projectId,
    clientRequestId: overrides.clientRequestId ?? 'req-1',
    operationKind: 'message',
    text: '评论正文',
    mode: 'discuss',
    ...overrides
  }
  return sendTeamMessage(store, { send: input, ...(principalId ? { principalId } : {}) })
}

function counts(): Record<string, number> {
  const tables = [
    'tasks', 'bot_messages', 'approvals', 'agent_runs', 'manager_events',
    'audit_logs', 'team_messages', 'team_changes', 'team_members', 'task_handoffs',
    'cost_entries', 'production_cost_reservations'
  ]
  const result: Record<string, number> = {}
  for (const table of tables) {
    result[table] = Number((store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n)
  }
  return result
}

function createWorkOrderLink(task: Task): string {
  const now = new Date().toISOString()
  store.db.prepare(`
    INSERT INTO work_orders (id, project_id, title, owner_id, state, revision, baseline_version, created_at, updated_at)
    VALUES (?, ?, '受限工单', 'manager', 'active', 1, 1, ?, ?)
  `).run(`wo-${task.id}`, projectId, now, now)
  store.db.prepare(`
    INSERT INTO work_order_baselines (
      order_id, version, project_id, title, owner_id, original_ref_json, intent_json,
      constraints_json, pending_authorizations_json, approved_by, approved_at, created_at
    ) VALUES (?, 1, ?, '受限工单', 'manager', '{}', '{}', '[]', '[]', 'user', ?, ?)
  `).run(`wo-${task.id}`, projectId, now, now)
  store.db.prepare(`
    INSERT INTO work_order_task_links (id, task_id, order_id, project_id, baseline_version, purpose, criterion_ids_json, supports_json, purpose_note, created_at, updated_at)
    VALUES (?, ?, ?, ?, 1, 'direct', '[]', '[]', '受限', ?, ?)
  `).run(`wol-${task.id}`, task.id, `wo-${task.id}`, projectId, now, now)
  return `wo-${task.id}`
}

describe('D5-D DE-Base · BD11 默认成员、消息实体与升级幂等', () => {
  it('新旧项目都只有一套默认成员/消息/变更索引，重复初始化不重复创建或投递', () => {
    // 新项目建群：默认用户 + 管家，默认开启同步
    const newProject = store.createProject({ name: '新项目', category: 'SaaS' }).id
    expect(isTeamSyncEnabled(store, newProject)).toBe(true)
    const members = listTeamMembers(store, newProject)
    expect(members.filter((member) => member.kind === 'user')).toHaveLength(1)
    expect(members.filter((member) => member.kind === 'manager')).toHaveLength(1)
    ensureDefaultTeam(store, newProject)
    ensureDefaultTeam(store, newProject)
    expect(listTeamMembers(store, newProject)).toHaveLength(2)

    // 模拟老项目（无默认成员与设置）：重复查询/初始化仍只补两名成员
    const oldProject = store.createProject({ name: '老项目', category: 'SaaS' }).id
    store.db.prepare('DELETE FROM team_project_settings WHERE project_id = ?').run(oldProject)
    store.db.prepare('DELETE FROM team_members WHERE project_id = ?').run(oldProject)
    expect(listTeamMembers(store, oldProject)).toHaveLength(2)
    ensureDefaultTeam(store, oldProject)
    expect(listTeamMembers(store, oldProject)).toHaveLength(2)
    expect(isTeamSyncEnabled(store, oldProject)).toBe(false)

    const task = store.createTask({ projectId: newProject, title: '任务', taskType: 'general', agentRole: 'coordinator' })
    const input: TeamSend = {
      projectId: newProject,
      clientRequestId: 'bd11-1',
      operationKind: 'message',
      text: '只发一次',
      taskId: task.id,
      mode: 'discuss'
    }
    const first = sendTeamMessage(store, { send: input })
    const second = sendTeamMessage(store, { send: input })
    expect(second).toEqual(first)
    expect(first.deliveryIds).toEqual([])
    expect(first.displaySurface).toBe('task_and_project')
    expect(Number((store.db.prepare('SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ?').get(newProject) as { n: number }).n)).toBe(1)
    expect(Number((store.db.prepare('SELECT COUNT(*) AS n FROM team_changes WHERE project_id = ?').get(newProject) as { n: number }).n)).toBe(1)
    const indexes = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_team_messages_idempotency', 'idx_team_messages_source', 'idx_team_changes_project_seq')").all() as Array<{ name: string }>
    expect(indexes).toHaveLength(3)
  })
})

describe('D5-D DE-Base · BD12 老项目私聊与受限工单不外扩', () => {
  it('受限工单评论不公开、显式公开被拒；老项目默认任务内且启用同步不追溯旧评论', () => {
    const restrictedTask = makeTask('受限任务')
    createWorkOrderLink(restrictedTask)
    const restrictedReceipt = send({ clientRequestId: 'r1', text: '受限讨论', taskId: restrictedTask.id, publishToProject: false })
    expect(restrictedReceipt.status).toBe('stored')
    expect(restrictedReceipt.displaySurface).toBe('task')
    expect(listProjectMessages(store, projectId).items).toHaveLength(0)
    expect(listTaskMessages(store, projectId, restrictedTask.id).items).toHaveLength(1)

    const blocked = send({ clientRequestId: 'r2', text: '要求公开', taskId: restrictedTask.id, publishToProject: true })
    expect(blocked).toMatchObject({ status: 'blocked', reasonCode: 'PUBLISH_RESTRICTED_CONTENT', messageId: '' })
    expect(listTaskMessages(store, projectId, restrictedTask.id).items).toHaveLength(1)
    expect(JSON.stringify(listProjectMessages(store, projectId))).not.toContain('受限任务')
    expect(JSON.stringify(listProjectMessages(store, projectId))).not.toContain('受限讨论')

    // 老项目：默认关闭同步；旧任务评论保持 task，之后启用同步只发布新消息
    const oldProject = store.createProject({ name: '老项目二', category: 'SaaS' }).id
    store.db.prepare('DELETE FROM team_project_settings WHERE project_id = ?').run(oldProject)
    const oldTask = store.createTask({ projectId: oldProject, title: '旧任务', taskType: 'general', agentRole: 'coordinator' })
    sendTeamMessage(store, {
      send: { projectId: oldProject, clientRequestId: 'old-1', operationKind: 'message', text: '旧评论', taskId: oldTask.id }
    })
    expect(listProjectMessages(store, oldProject).items).toHaveLength(0)
    setTeamSyncEnabled(store, oldProject, true)
    sendTeamMessage(store, {
      send: { projectId: oldProject, clientRequestId: 'new-1', operationKind: 'message', text: '新评论', taskId: oldTask.id }
    })
    const group = listProjectMessages(store, oldProject)
    expect(group.items).toHaveLength(1)
    expect(group.items[0]?.body).toBe('新评论')
    expect(JSON.stringify(group)).not.toContain('旧评论')
  })
})

describe('D5-D D-C · BD13 幂等回执与改正文冲突', () => {
  it('双击/断线重试一条评论一个回执；同 ID 改正文报 REQUEST_CONFLICT', () => {
    const task = makeTask('讨论任务')
    const first = send({ clientRequestId: 'c-1', text: '同一段话', taskId: task.id })
    const replay = send({ clientRequestId: 'c-1', text: '同一段话', taskId: task.id })
    expect(replay).toEqual(first)
    expect(() => send({ clientRequestId: 'c-1', text: '改过的正文', taskId: task.id })).toThrow(/REQUEST_CONFLICT/)
    expect(countTaskDiscussions(store, projectId, task.id)).toBe(1)
    expect(listTeamChanges(store, projectId)).toHaveLength(1)
  })
})

describe('D5-D D-C · BD14 文本不触发动作', () => {
  it('@文本、代码块、审批 JSON 只增评论，无 Bot 回合、审批或任务状态变化', () => {
    const task = makeTask('无动作任务')
    const before = counts()
    const taskBefore = store.getTask(task.id)!
    send({
      clientRequestId: 'noop-1',
      taskId: task.id,
      text: '通过 发布 改负责人 {"decision":"approve","status":"approved"}\n```@manager```'
    })
    const after = counts()
    expect(after.team_messages).toBe(before.team_messages + 1)
    expect(after.team_changes).toBe(before.team_changes + 1)
    for (const table of ['tasks', 'bot_messages', 'approvals', 'agent_runs', 'manager_events', 'audit_logs', 'cost_entries']) {
      expect(after[table]).toBe(before[table])
    }
    expect(store.getTask(task.id)).toMatchObject({
      status: taskBefore.status,
      assignee: taskBefore.assignee,
      updatedAt: taskBefore.updatedAt
    })
  })
})

describe('D5-D D-C · BD15 回复、分页、同毫秒与系统事件', () => {
  it('回复继承任务可见范围，分页不重不漏，同毫秒按来源键稳定，系统事件不计讨论数', () => {
    const task = makeTask('分页任务')
    const parent = send({ clientRequestId: 'p-1', taskId: task.id, text: '父评论', publishToProject: false })
    const reply = send({ clientRequestId: 'p-2', taskId: task.id, replyToId: parent.messageId, text: '回复', publishToProject: false })
    expect(reply.displaySurface).toBe('task')
    const blockedExplicitReply = send({
      clientRequestId: 'p-2-explicit', taskId: task.id, replyToId: parent.messageId, text: '显式公开回复', publishToProject: true
    })
    expect(blockedExplicitReply).toMatchObject({ status: 'blocked', reasonCode: 'PUBLISH_RESTRICTED_CONTENT', messageId: '' })
    for (let index = 0; index < 33; index += 1) {
      send({ clientRequestId: `page-${index}`, taskId: task.id, text: `第 ${index} 条` })
    }
    // 同毫秒排序稳定
    store.db.prepare("UPDATE team_messages SET created_at = '2026-12-22T00:00:00.000Z' WHERE task_id = ?").run(task.id)
    const firstPage = listTaskMessages(store, projectId, task.id, { limit: 10 })
    expect(firstPage.items).toHaveLength(10)
    expect(firstPage.hasMore).toBe(true)
    const secondPage = listTaskMessages(store, projectId, task.id, { limit: 10, cursor: firstPage.nextCursor })
    const thirdPage = listTaskMessages(store, projectId, task.id, { limit: 10, cursor: secondPage.nextCursor })
    const fourthPage = listTaskMessages(store, projectId, task.id, { limit: 10, cursor: thirdPage.nextCursor })
    const ids = [...firstPage.items, ...secondPage.items, ...thirdPage.items, ...fourthPage.items].map((item) => item.id)
    expect(ids).toHaveLength(35)
    expect(new Set(ids).size).toBe(35)
    expect(fourthPage.hasMore).toBe(false)
    expect(ids).toEqual([...ids].sort((a, b) => {
      const seqA = Number(store.db.prepare('SELECT seq FROM team_messages WHERE id = ?').get(a)!.seq)
      const seqB = Number(store.db.prepare('SELECT seq FROM team_messages WHERE id = ?').get(b)!.seq)
      return seqA - seqB
    }))

    const system = recordTeamSystemEvent(store, {
      projectId, taskId: task.id, sourceKind: 'task', sourceId: 'event-1', revision: 1, body: '任务状态变化'
    })
    const duplicate = recordTeamSystemEvent(store, {
      projectId, taskId: task.id, sourceKind: 'task', sourceId: 'event-1', revision: 1, body: '任务状态变化'
    })
    expect(duplicate.id).toBe(system.id)
    expect(countTaskDiscussions(store, projectId, task.id)).toBe(35)
    const timeline = getTaskTimeline(store, projectId, task.id, { filter: 'all', limit: 50 })
    expect(timeline.items.filter((item) => item.sourceKey === `team:${system.id}:r1`)).toHaveLength(1)
    expect(new Set(timeline.items.map((item) => item.sourceKey)).size).toBe(timeline.items.length)
    expect(timeline.items.find((item) => item.kind === 'reply')?.replyToId).toBe(parent.messageId)
  })
})

describe('D5-D D-C · BD16 伪造作者、跨项目与外部 Run', () => {
  it('多余字段、跨项目任务/运行/成员/产物被拒绝且不落库', () => {
    const otherProject = store.createProject({ name: '另一个项目', category: 'SaaS' }).id
    const otherTask = store.createTask({ projectId: otherProject, title: '外部任务', taskType: 'general', agentRole: 'coordinator' })
    const otherRun = store.createAgentRun({ taskId: otherTask.id, projectId: otherProject, status: 'succeeded' })
    const otherMembers = listTeamMembers(store, otherProject)
    const task = makeTask('本任务')
    const before = counts()

    expect(() => sendTeamMessage(store, {
      send: {
        ...({ projectId, clientRequestId: 'forged-1', operationKind: 'message', text: '伪造', taskId: task.id,
          authorMemberId: otherMembers[0]!.id, role: 'manager', decision: 'approved' } as unknown as TeamSend)
      }
    })).toThrow(/TEAM_INVALID/)
    expect(() => send({ clientRequestId: 'forged-2', taskId: otherTask.id, text: '跨项目' })).toThrow(/TEAM_TASK_INVALID/)
    expect(() => send({ clientRequestId: 'forged-3', taskId: task.id, runId: otherRun.id, text: '外部运行' })).toThrow(/TEAM_RUN_INVALID/)
    expect(() => send({ clientRequestId: 'forged-4', taskId: task.id, mentionIds: [otherMembers[0]!.id], text: '@外部' })).toThrow(/TEAM_MENTION_INVALID/)
    const foreignAssetPath = join(dir, 'foreign.txt')
    writeFileSync(foreignAssetPath, 'foreign')
    const foreignAsset = store.createAsset({
      projectId: otherProject, taskId: otherTask.id, kind: 'document', filePath: foreignAssetPath,
      sha256: createHash('sha256').update('foreign').digest('hex'), verificationStatus: 'verified'
    })
    expect(() => send({
      clientRequestId: 'forged-5', taskId: task.id, text: '外部产物',
      artifactRefs: [{ artifactId: foreignAsset.id, versionNo: foreignAsset.versionNo, sha256: foreignAsset.sha256, shareId: null }]
    })).toThrow(/TEAM_ARTIFACT_INVALID/)
    expect(counts().team_messages).toBe(before.team_messages)
    expect(counts().team_changes).toBe(before.team_changes)
  })
})

describe('D5-D D-C · BD17 撤权与受限公开', () => {
  it('公开受限评论被拒且不产生重复副本；任务视图仍只显示原消息', () => {
    const task = makeTask('受限内容任务')
    createWorkOrderLink(task)
    const stored = send({ clientRequestId: 'res-1', taskId: task.id, text: '仅原受众可见', publishToProject: false })
    expect(stored.status).toBe('stored')
    const published = publishTeamMessageReference(store, {
      projectId, taskId: task.id, messageId: stored.messageId, clientRequestId: 'pub-1', operationKind: 'publish'
    })
    expect(published).toMatchObject({ status: 'blocked', reasonCode: 'PUBLISH_RESTRICTED_CONTENT' })
    expect(listTaskMessages(store, projectId, task.id).items).toHaveLength(1)
    expect(listProjectMessages(store, projectId).items).toHaveLength(0)
    const context = getTaskWorkContext(store, projectId, task.id)!
    expect(context.discussionCount).toBe(1)
  })
})

describe('D5-D D-C · BD18 断线重启补拉', () => {
  it('推送失败后重启按 afterChangeSeq 补齐且不重复正文/推理', () => {
    const dbPath = join(dir, 'team.sqlite')
    const first = new AdeStore(dbPath)
    tempStores.push(first)
    const pid = first.createProject({ name: '重启补拉', category: 'SaaS' }).id
    const task = first.createTask({ projectId: pid, title: '任务', taskType: 'general', agentRole: 'coordinator' })
    for (let index = 0; index < 4; index += 1) {
      sendTeamMessage(first, {
        send: { projectId: pid, clientRequestId: `boot-${index}`, operationKind: 'message', text: `消息 ${index}`, taskId: task.id }
      })
    }
    const changesBefore = listTeamChanges(first, pid, 0)
    expect(changesBefore).toHaveLength(4)
    const cursor = changesBefore[1]!.changeSeq
    first.close()

    const reopened = new AdeStore(dbPath)
    tempStores.push(reopened)
    const missed = listTeamChanges(reopened, pid, cursor)
    expect(missed.map((change) => change.messageId)).toEqual(changesBefore.slice(2).map((change) => change.messageId))
    const page = listTaskMessages(reopened, pid, task.id, { limit: 50 })
    expect(page.items).toHaveLength(4)
    expect(new Set(page.items.map((item) => item.id)).size).toBe(4)
    expect(Number((reopened.db.prepare('SELECT COUNT(*) AS n FROM agent_runs WHERE project_id = ?').get(pid) as { n: number }).n)).toBe(0)
    expect(Number((reopened.db.prepare('SELECT COUNT(*) AS n FROM bot_messages WHERE project_id = ?').get(pid) as { n: number }).n)).toBe(0)
  })
})

describe('D5-D D-C · BD19 同卡多 Worker 与时间线', () => {
  it('同一任务消息不按 Worker 重复，来源 ID 可追溯', () => {
    const task = makeTask('多 Worker 任务')
    store.createAgentRun({ taskId: task.id, projectId, status: 'succeeded' })
    store.createAgentRun({ taskId: task.id, projectId, status: 'failed' })
    const sent = send({ clientRequestId: 'worker-1', taskId: task.id, text: '统一讨论源' })
    const page = listTaskMessages(store, projectId, task.id)
    expect(page.items.filter((item) => item.id === sent.messageId)).toHaveLength(1)
    const timeline = getTaskTimeline(store, projectId, task.id, { filter: 'discuss' })
    const comment = timeline.items.find((item) => item.messageId === sent.messageId)!
    expect(comment.sourceKey).toBe(`team:${sent.messageId}:r1`)
    expect(comment.sourceId).toBeNull()
    const summary = getTasksBoardSummaries(store, projectId, [task.id])[0]!
    expect(summary.discussionCount).toBe(1)
  })
})

describe('D5-D D-D · BD20 中断且外部结果未知', () => {
  it('交接展示已完成证据与在途未知，禁止派工/接管，只读打开不写业务记录', () => {
    const task = makeTask('中断任务')
    const filePath = join(dir, 'candidate.txt')
    writeFileSync(filePath, 'candidate')
    const asset = store.createAsset({
      projectId, taskId: task.id, kind: 'document', filePath,
      sha256: createHash('sha256').update('candidate').digest('hex'), verificationStatus: 'verified'
    })
    store.db.prepare("UPDATE tasks SET target_artifact_id = ?, blocked_reason = ?, review_feedback = ?, status = 'failed' WHERE id = ?")
      .run(asset.id, '停止未确认（外部请求未回执）', '补充外部请求凭据后重新提交', task.id)
    store.db.prepare(`
      INSERT INTO run_checkpoints (
        id, project_id, task_id, scope, scope_key, seq, attempt_key, status,
        accepted_outputs_json, external_requests_json, pending_actions_json, next_action, created_at, updated_at
      ) VALUES (?, ?, ?, 'worker_workspace', ?, 1, 'attempt-1', 'waiting', '[]', ?, '[]', '等待外部回执后再决定', ?, ?)
    `).run(
      'cp-1', projectId, task.id, `worker:${projectId}:${task.id}`,
      JSON.stringify([{ requestId: 'req-1', provider: 'mmx', status: 'unknown', reservedUsd: 1, amountUsd: null, receiptRef: null }]),
      new Date().toISOString(), new Date().toISOString()
    )
    store.db.prepare(`
      INSERT INTO production_cost_reservations (
        id, project_id, task_id, tool_name, provider, operation_key, max_usd, estimate_usd,
        cap_evidence_ref, created_at, status, expires_at, updated_at
      ) VALUES ('resv-1', ?, ?, 'video', 'mmx', 'op-1', 1, 1, 'cap-1', ?, 'reserved', ?, ?)
    `).run(projectId, task.id, new Date().toISOString(), new Date(Date.now() + 86400000).toISOString(), new Date().toISOString())

    const before = counts()
    const result = getTaskHandoff(store, projectId, task.id)
    expect(counts()).toEqual(before)
    expect(result.current.stopBlocked).toBe(true)
    expect(result.current.zeroLlm).toBe(true)
    expect(result.current.completed.some((item) => item.id === asset.id)).toBe(true)
    expect(result.current.unknownInFlight.map((item) => item.kind)).toEqual(
      expect.arrayContaining(['stop', 'external_request', 'reservation'])
    )
    expect(result.current.nextSteps[0]).toMatchObject({ kind: 'formal' })
    expect(result.current.nextSteps[0]?.label).toContain('核实停止')
    expect(result.current.nextSteps[1]).toMatchObject({
      kind: 'formal',
      label: '停止核实解除阻断后再按退回意见返工',
      sourceRef: `task:${task.id}:reviewFeedback`
    })
    expect(result.current.nextSteps.some((item) => item.sourceRef === `task:${task.id}:status`)).toBe(false)
    expect(result.current.nextSteps.some((item) => item.kind === 'suggestion')).toBe(true)
  })
})

describe('D5-D D-D · BD21 旧交接与换版并发', () => {
  it('换版/新分派后旧交接标历史并给失效原因，当前交接使用最新版本', () => {
    const task = makeTask('换版任务')
    const v1Path = join(dir, 'v1.txt')
    writeFileSync(v1Path, 'v1')
    const v1 = store.createAsset({
      projectId, taskId: task.id, kind: 'document', filePath: v1Path,
      sha256: createHash('sha256').update('v1').digest('hex'), versionNo: 1, verificationStatus: 'verified'
    })
    store.db.prepare('UPDATE tasks SET target_artifact_id = ? WHERE id = ?').run(v1.id, task.id)
    const record = recordTaskHandoff(store, { projectId, taskId: task.id, eventId: 'evt-v1' })
    expect(record.status).toBe('current')

    const v2Path = join(dir, 'v2.txt')
    writeFileSync(v2Path, 'v2')
    const v2 = store.createAsset({
      projectId, taskId: task.id, kind: 'document', filePath: v2Path,
      sha256: createHash('sha256').update('v2').digest('hex'), versionNo: 2, verificationStatus: 'verified'
    })
    const later = new Date(Date.parse(store.getTask(task.id)!.updatedAt) + 10_000).toISOString()
    store.db.prepare('UPDATE tasks SET target_artifact_id = ?, retry_count = 1, updated_at = ? WHERE id = ?').run(v2.id, later, task.id)

    const after = getTaskHandoff(store, projectId, task.id)
    expect(after.current.candidateArtifactId).toBe(v2.id)
    expect(after.current.assignmentVersion).toBe(2)
    expect(after.history[0]).toMatchObject({ id: record.id, status: 'stale' })
    expect(after.history[0]?.invalidReason).toContain('分派版本')
  })
})

describe('D5-D D-D · BD22 无回调重启后读取交接', () => {
  it('从已提交事实重建交接，未知不编造，零 LLM 与零新增业务记录', () => {
    const dbPath = join(dir, 'handoff.sqlite')
    const first = new AdeStore(dbPath)
    tempStores.push(first)
    const pid = first.createProject({ name: '交接重启', category: 'SaaS' }).id
    const task = first.createTask({ projectId: pid, title: '重启任务', taskType: 'general', agentRole: 'coordinator' })
    first.db.prepare("UPDATE tasks SET status = 'todo', review_feedback = '补充引用来源', updated_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 5000).toISOString(), task.id)
    first.close()

    const reopened = new AdeStore(dbPath)
    tempStores.push(reopened)
    const before = {
      runs: Number((reopened.db.prepare('SELECT COUNT(*) AS n FROM agent_runs WHERE project_id = ?').get(pid) as { n: number }).n),
      handoffs: Number((reopened.db.prepare('SELECT COUNT(*) AS n FROM task_handoffs WHERE project_id = ?').get(pid) as { n: number }).n),
      bot: Number((reopened.db.prepare('SELECT COUNT(*) AS n FROM bot_messages WHERE project_id = ?').get(pid) as { n: number }).n)
    }
    const result = getTaskHandoff(reopened, pid, task.id)
    expect(result.current.zeroLlm).toBe(true)
    expect(result.current.remaining.map((item) => item.kind)).toContain('review_feedback')
    expect(result.current.previousRunId).toBeNull()
    expect(result.current.completed).toEqual([])
    expect(result.current.nextSteps.some((item) => item.label.includes('返工'))).toBe(true)
    expect(Number((reopened.db.prepare('SELECT COUNT(*) AS n FROM agent_runs WHERE project_id = ?').get(pid) as { n: number }).n)).toBe(before.runs)
    expect(Number((reopened.db.prepare('SELECT COUNT(*) AS n FROM task_handoffs WHERE project_id = ?').get(pid) as { n: number }).n)).toBe(before.handoffs)
    expect(Number((reopened.db.prepare('SELECT COUNT(*) AS n FROM bot_messages WHERE project_id = ?').get(pid) as { n: number }).n)).toBe(before.bot)
  })
})

describe('D5-D D-D · BD23 交接与退回并发、重放', () => {
  it('同一来源重放不重复交接；退回后新反馈不被旧交接覆盖，旧交接保留为历史', () => {
    const task = makeTask('交接并发任务')
    const first = recordTaskHandoff(store, { projectId, taskId: task.id, eventId: 'evt-1' })
    const replay = recordTaskHandoff(store, { projectId, taskId: task.id, eventId: 'evt-1' })
    expect(replay.id).toBe(first.id)
    expect(listTaskHandoffRecords(store, projectId, task.id)).toHaveLength(1)

    const later = new Date(Date.parse(store.getTask(task.id)!.updatedAt) + 10_000).toISOString()
    store.db.prepare("UPDATE tasks SET review_feedback = '新退回意见：重写结论', status = 'todo', updated_at = ? WHERE id = ?")
      .run(later, task.id)

    const afterFeedback = getTaskHandoff(store, projectId, task.id)
    expect(afterFeedback.current.remaining.some((item) => item.label.includes('新退回意见'))).toBe(true)
    expect(afterFeedback.history[0]).toMatchObject({ id: first.id, status: 'stale' })
    expect(afterFeedback.history[0]?.invalidReason).toContain('旧交接')

    const next = recordTaskHandoff(store, { projectId, taskId: task.id, eventId: 'evt-2' })
    const nextReplay = recordTaskHandoff(store, { projectId, taskId: task.id, eventId: 'evt-2' })
    expect(nextReplay.id).toBe(next.id)
    expect(listTaskHandoffRecords(store, projectId, task.id)).toHaveLength(2)
    const records = listTaskHandoffRecords(store, projectId, task.id)
    expect(records.find((item) => item.id === next.id)).toMatchObject({ storedStatus: 'current' })
    expect(records.find((item) => item.id === first.id)).toMatchObject({ storedStatus: 'superseded' })
    const built = buildTaskHandoff(store, projectId, task.id)
    expect(built.zeroLlm).toBe(true)
    expect(built.remaining.some((item) => item.label.includes('新退回意见'))).toBe(true)
  })
})

function linkTaskToOrder(task: Task, orderId: string): void {
  const now = new Date().toISOString()
  store.db.prepare(`
    INSERT INTO work_order_task_links (id, task_id, order_id, project_id, baseline_version, purpose, criterion_ids_json, supports_json, purpose_note, created_at, updated_at)
    VALUES (?, ?, ?, ?, 1, 'direct', '[]', '[]', '受限', ?, ?)
  `).run(`wol-${task.id}`, task.id, orderId, projectId, now, now)
}

function makeAcceptedAsset(task: Task, label: string, content: string) {
  const filePath = join(dir, `${label.replace(/[^a-zA-Z0-9._-]/g, '_')}-${task.id}.txt`)
  writeFileSync(filePath, content, 'utf8')
  const asset = store.createAsset({
    projectId,
    taskId: task.id,
    kind: 'document',
    filePath,
    sha256: createHash('sha256').update(content).digest('hex'),
    versionNo: 1,
    outputLabel: label,
    verificationStatus: 'verified'
  })
  store.updateTask({ taskId: task.id, targetArtifactId: asset.id })
  if (store.getTask(task.id)?.status !== 'done') store.updateTaskStatus(task.id, 'done')
  return store.getAsset(asset.id)!
}

function refOf(asset: { id: string; versionNo: number; sha256: string }, shareId: string | null = null) {
  return { artifactId: asset.id, versionNo: asset.versionNo, sha256: asset.sha256, shareId }
}

function publish(messageId: string, taskId: string, clientRequestId: string, principalId?: string) {
  return publishTeamMessageReference(store, {
    projectId,
    taskId,
    messageId,
    clientRequestId,
    operationKind: 'publish',
    ...(principalId ? { principalId } : {})
  })
}

describe('D5-D 复审二轮 · D5D-06 产物引用权限与撤权后读取', () => {
  it('shareId null 不得把受限工单产物带进项目群；跨任务引用须有目标任务的有效 Share，受限引用不扩受众', () => {
    const sourceTask = makeTask('受限来源任务')
    const orderId = createWorkOrderLink(sourceTask)
    const sourceScope = createWorkerScope(store, {
      orderId, taskId: sourceTask.id, workerId: 'worker-src', workspaceDir: join(dir, 'workers', 'src')
    })
    const sourceAsset = makeAcceptedAsset(sourceTask, 'restricted-report', '受限工单产物正文')
    const normalTask = makeTask('普通任务')

    const noSharePublic = send({
      clientRequestId: 'd6-null-pub',
      taskId: normalTask.id,
      publishToProject: true,
      text: '引用受限产物要求公开',
      artifactRefs: [refOf(sourceAsset, null)]
    })
    expect(noSharePublic).toMatchObject({
      status: 'blocked', reasonCode: 'PUBLISH_RESTRICTED_CONTENT', messageId: ''
    })
    const noShareTaskOnly = send({
      clientRequestId: 'd6-null-task',
      taskId: normalTask.id,
      publishToProject: false,
      text: '无 share 跨任务引用受限产物',
      artifactRefs: [refOf(sourceAsset, null)]
    })
    expect(noShareTaskOnly).toMatchObject({ status: 'blocked', reasonCode: 'TEAM_ARTIFACT_FORBIDDEN' })
    expect(listProjectMessages(store, projectId).items).toHaveLength(0)
    expect(listTaskMessages(store, projectId, normalTask.id).items).toHaveLength(0)

    // 同任务内引用自己的产物在任务内可见，但仍不能公开到项目群
    const ownRef = send({
      clientRequestId: 'd6-own-ref',
      taskId: sourceTask.id,
      publishToProject: false,
      text: '本任务内引用本任务产物',
      artifactRefs: [refOf(sourceAsset, null)]
    })
    expect(ownRef.status).toBe('stored')
    expect(listTaskMessages(store, projectId, sourceTask.id).items[0]?.artifactRefs).toHaveLength(1)
    expect(publish(ownRef.messageId, sourceTask.id, 'd6-pub-own').status).toBe('blocked')
    expect(listProjectMessages(store, projectId).items).toHaveLength(0)

    // 真实 shareWorkerArtifact：share 授权给目标任务，但来源是受限工单任务，仍不得扩到项目群
    const targetTask = makeTask('同工单目标任务')
    linkTaskToOrder(targetTask, orderId)
    const { share } = shareWorkerArtifact(store, {
      sourceScopeId: sourceScope.id,
      artifactId: sourceAsset.id,
      targetTaskId: targetTask.id
    })
    const sharedTaskOnly = send({
      clientRequestId: 'd6-share-task',
      taskId: targetTask.id,
      publishToProject: true,
      text: '凭 share 在目标任务内引用',
      artifactRefs: [refOf(sourceAsset, share.id)]
    })
    expect(sharedTaskOnly.status).toBe('blocked')

    const sharedAllowedInTask = send({
      clientRequestId: 'd6-share-task-2',
      taskId: targetTask.id,
      publishToProject: false,
      text: '任务内合法 share 引用',
      artifactRefs: [refOf(sourceAsset, share.id)]
    })
    expect(sharedAllowedInTask.status).toBe('stored')
    expect(listTaskMessages(store, projectId, targetTask.id).items.find((m) => m.id === sharedAllowedInTask.messageId)?.artifactRefs).toHaveLength(1)

    // share 不能被套用到未授权的任务（share.targetTaskId 不等于消息任务）
    const unrelatedTask = makeTask('无关任务')
    const wrongTarget = send({
      clientRequestId: 'd6-share-wrong-target',
      taskId: unrelatedTask.id,
      publishToProject: false,
      text: '套用别的任务 share',
      artifactRefs: [refOf(sourceAsset, share.id)]
    })
    expect(wrongTarget.status).toBe('blocked')
    expect(listTaskMessages(store, projectId, unrelatedTask.id).items).toHaveLength(0)

    // 引用者 WorkerScope 必须与 share 授权的目标 scope 匹配
    const otherTask = makeTask('其他工单任务')
    const otherOrderId = createWorkOrderLink(otherTask)
    const wrongReaderScope = createWorkerScope(store, {
      orderId: otherOrderId, taskId: otherTask.id, workerId: 'worker-other', workspaceDir: join(dir, 'workers', 'other')
    })
    const wrongPrincipal = send({
      clientRequestId: 'd6-wrong-principal',
      taskId: targetTask.id,
      publishToProject: false,
      text: '其他任务 scope 引用 share',
      artifactRefs: [refOf(sourceAsset, share.id)]
    }, wrongReaderScope.id)
    expect(wrongPrincipal.status).toBe('blocked')

    // 撤权后：任务内评论正文仍合法可见，但失效 share 引用被剥离；不能据此申请公开
    revokeWorkerArtifactShare(store, { shareId: share.id, actor: 'user', reason: '复审撤权' })
    const afterRevokeTaskPage = listTaskMessages(store, projectId, targetTask.id)
    const afterRevokeMsg = afterRevokeTaskPage.items.find((m) => m.id === sharedAllowedInTask.messageId)
    expect(afterRevokeMsg?.body).toBe('任务内合法 share 引用')
    expect(afterRevokeMsg?.artifactRefs).toEqual([])
    expect(publish(sharedAllowedInTask.messageId, targetTask.id, 'd6-pub-after-revoke')).toMatchObject({
      status: 'blocked', reasonCode: 'PUBLISH_RESTRICTED_CONTENT'
    })
    const sendRevokedShare = send({
      clientRequestId: 'd6-send-after-revoke',
      taskId: targetTask.id,
      publishToProject: false,
      text: '撤权后再引用',
      artifactRefs: [refOf(sourceAsset, share.id)]
    })
    expect(sendRevokedShare.status).toBe('blocked')
    expect(listProjectMessages(store, projectId).items).toHaveLength(0)
  })

  it('来源后来转为受限或授权被撤时，项目群读取投影撤销而任务内可见性保留', () => {
    const sourceTask = makeTask('后续转受限的来源')
    const plainAsset = makeAcceptedAsset(sourceTask, 'public-later-restricted', '先普通后受限')
    const messageTask = makeTask('发布消息的任务')
    const first = send({
      clientRequestId: 'd6-later-1',
      taskId: messageTask.id,
      publishToProject: true,
      text: '原本可公开的引用',
      artifactRefs: [refOf(plainAsset, null)]
    })
    expect(first.displaySurface).toBe('task_and_project')
    expect(listProjectMessages(store, projectId).items).toHaveLength(1)

    createWorkOrderLink(sourceTask)
    expect(listProjectMessages(store, projectId).items).toHaveLength(0)
    expect(listTaskMessages(store, projectId, messageTask.id).items.map((m) => m.id)).toContain(first.messageId)
    expect(publish(first.messageId, messageTask.id, 'd6-later-repub')).toMatchObject({
      status: 'blocked', reasonCode: 'PUBLISH_RESTRICTED_CONTENT'
    })
  })

  it('非受限来源的 share 引用公开后，Share 撤销会使项目群投影失效且分页游标不串页', () => {
    const hostSource = makeTask('工单宿主来源')
    const orderId = createWorkOrderLink(hostSource)
    const hostScope = createWorkerScope(store, {
      orderId, taskId: hostSource.id, workerId: 'worker-host', workspaceDir: join(dir, 'workers', 'host')
    })
    const normalSource = makeTask('非受限产物来源')
    const sourceAsset = makeAcceptedAsset(normalSource, 'shared-normal-asset', '普通来源但凭 share 引用')
    const readerTask = makeTask('share 接收任务')

    const now = new Date().toISOString()
    const shareId = 'wshare-manual-nonrestricted'
    store.db.prepare(`
      INSERT INTO collab_artifact_shares (
        id, project_id, order_id, source_scope_id, source_task_id, target_task_id,
        artifact_id, artifact_version_no, artifact_sha256, series_key, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
    `).run(
      shareId, projectId, orderId, hostScope.id, normalSource.id, readerTask.id,
      sourceAsset.id, sourceAsset.versionNo, sourceAsset.sha256, `artifact:${sourceAsset.id}`, now
    )

    const publishedRef = send({
      clientRequestId: 'd6-share-pub',
      taskId: readerTask.id,
      publishToProject: true,
      text: '带 shareId 的公开评论',
      artifactRefs: [refOf(sourceAsset, shareId)]
    })
    expect(publishedRef.status).toBe('stored')
    expect(publishedRef.displaySurface).toBe('task_and_project')
    expect(listProjectMessages(store, projectId).items.map((m) => m.id)).toContain(publishedRef.messageId)

    for (let i = 0; i < 5; i += 1) {
      send({ clientRequestId: `d6-pub-normal-${i}`, taskId: readerTask.id, text: `普通公开 ${i}`, publishToProject: true })
    }
    revokeWorkerArtifactShare(store, { shareId, actor: 'user', reason: '撤销非受限来源 share' })

    const group = listProjectMessages(store, projectId, { limit: 2 })
    const allGroupIds: string[] = []
    let cursor: string | null | undefined = undefined
    do {
      const page: { items: Array<{ id: string }>; nextCursor?: string } = listProjectMessages(store, projectId, { limit: 2, cursor })
      allGroupIds.push(...page.items.map((item) => item.id))
      cursor = page.nextCursor
    } while (cursor)
    expect(group.items.some((item) => item.id === publishedRef.messageId)).toBe(false)
    expect(allGroupIds).toHaveLength(5)
    expect(new Set(allGroupIds).size).toBe(5)
    expect(allGroupIds).not.toContain(publishedRef.messageId)
    expect(publish(publishedRef.messageId, readerTask.id, 'd6-share-pub-after-revoke').status).toBe('blocked')
  })
})

describe('D5-D 复审二轮 · D5D-07 发送与二次公开统一可见范围', () => {
  it('仅任务内父评论的回复不能单独公开；父公开后仍按来源、同步与当前授权判权', () => {
    const task = makeTask('回复公开任务')
    const parent = send({ clientRequestId: 'd7-parent', taskId: task.id, text: '仅任务内父评论', publishToProject: false })
    const reply = send({
      clientRequestId: 'd7-reply', taskId: task.id, replyToId: parent.messageId, text: '仅任务内回复', publishToProject: false
    })
    const beforeChanges = listTeamChanges(store, projectId).length

    const blockedReply = publish(reply.messageId, task.id, 'd7-pub-reply')
    expect(blockedReply).toMatchObject({ status: 'blocked', reasonCode: 'PUBLISH_RESTRICTED_CONTENT', messageId: '' })
    expect(listProjectMessages(store, projectId).items).toHaveLength(0)
    expect(listTeamChanges(store, projectId)).toHaveLength(beforeChanges)
    const replyRow = store.db.prepare('SELECT visibility, published_to_project_at, revision FROM team_messages WHERE id = ?').get(reply.messageId)
    expect(replyRow).toMatchObject({ visibility: 'task', published_to_project_at: null, revision: 1 })

    // 父评论公开后，回复来源满足时可二次公开
    expect(publish(parent.messageId, task.id, 'd7-pub-parent').status).toBe('stored')
    const publishedReply = publish(reply.messageId, task.id, 'd7-pub-reply-2')
    expect(publishedReply).toMatchObject({ status: 'stored', displaySurface: 'task_and_project', messageId: reply.messageId })
    expect(listProjectMessages(store, projectId).items.map((m) => m.id).sort()).toEqual([parent.messageId, reply.messageId].sort())

    // 另一个仅任务内回复在项目同步关闭时拒绝公开
    const otherTask = makeTask('同步关闭任务')
    const otherParent = send({ clientRequestId: 'd7-op', taskId: otherTask.id, text: '父', publishToProject: true })
    const otherReply = send({
      clientRequestId: 'd7-or', taskId: otherTask.id, replyToId: otherParent.messageId, text: '子', publishToProject: false
    })
    setTeamSyncEnabled(store, projectId, false)
    expect(publish(otherReply.messageId, otherTask.id, 'd7-sync-off')).toMatchObject({
      status: 'blocked', reasonCode: 'TEAM_SYNC_DISABLED'
    })
    setTeamSyncEnabled(store, projectId, true)
    expect(otherParent.status).toBe('stored')
  })

  it('停用成员或已关闭 WorkerScope 的身份不能申请公开', () => {
    const task = makeTask('身份校验任务')
    const msg = send({ clientRequestId: 'd7-auth-msg', taskId: task.id, text: '仅任务内', publishToProject: false })
    const members = listTeamMembers(store, projectId)
    store.db.prepare("UPDATE team_members SET status = 'inactive' WHERE id = ?").run(members[0]!.id)
    expect(publish(msg.messageId, task.id, 'd7-inactive-member', members[0]!.id)).toMatchObject({ status: 'blocked' })
    store.db.prepare("UPDATE team_members SET status = 'active' WHERE id = ?").run(members[0]!.id)
    expect(publish(msg.messageId, task.id, 'd7-active-member', members[0]!.id).status).toBe('stored')

    const secondTask = makeTask('scope 关闭任务')
    const orderId = createWorkOrderLink(secondTask)
    const scope = createWorkerScope(store, {
      orderId, taskId: secondTask.id, workerId: 'worker-closed', workspaceDir: join(dir, 'workers', 'closed-scope')
    })
    closeWorkerScope(store, { scopeId: scope.id, status: 'cancelled' })
    const msg2 = send({ clientRequestId: 'd7-scope-msg', taskId: secondTask.id, text: 'x', publishToProject: false })
    expect(msg2.status).toBe('stored')
    expect(publish(msg2.messageId, secondTask.id, 'd7-closed-scope', scope.id)).toMatchObject({ status: 'blocked' })
  })
})

describe('D5-D 复审二轮 · D5D-08 publish clientRequestId 幂等与回执契约', () => {
  it('同 requestId 冲突检测、原回执重放、同消息不重复变更、断线重开库不重复投影，且不污染原 TaskSend 幂等', () => {
    const dbPath = join(dir, 'publish-idem.sqlite')
    const firstStore = new AdeStore(dbPath)
    tempStores.push(firstStore)
    const pid = firstStore.createProject({ name: 'publish 幂等项目', category: 'SaaS' }).id
    const task = firstStore.createTask({ projectId: pid, title: 'publish 幂等任务', taskType: 'general', agentRole: 'coordinator' })
    const publishOn = (messageId: string, clientRequestId: string, principalId?: string) =>
      publishTeamMessageReference(firstStore, {
        projectId: pid, taskId: task.id, messageId, clientRequestId, operationKind: 'publish',
        ...(principalId ? { principalId } : {})
      })
    const sendOn = (clientRequestId: string, text: string, publishToProject = false) =>
      sendTeamMessage(firstStore, {
        send: { projectId: pid, clientRequestId, operationKind: 'message', text, taskId: task.id, mode: 'discuss', publishToProject }
      })

    const original = sendOn('send-orig', '原始正文')
    const secondMsg = sendOn('send-2', '第二条评论')
    const baseChanges = listTeamChanges(firstStore, pid).length

    const firstPub = publishOn(original.messageId, 'pub-1')
    expect(firstPub).toMatchObject({ messageId: original.messageId, status: 'stored', displaySurface: 'task_and_project' })
    const afterFirstChanges = listTeamChanges(firstStore, pid)
    expect(afterFirstChanges).toHaveLength(baseChanges + 1)

    const rowAfterPub = firstStore.db.prepare('SELECT operation_kind, client_request_id, revision, principal_id FROM team_messages WHERE id = ?')
      .get(original.messageId) as Record<string, unknown>
    expect(rowAfterPub.operation_kind).toBe('message')
    expect(rowAfterPub.client_request_id).toBe('send-orig')
    expect(rowAfterPub.revision).toBe(2)

    // 同 requestId 同消息 -> 原回执；同 requestId 异消息 -> REQUEST_CONFLICT
    expect(publishOn(original.messageId, 'pub-1')).toEqual(firstPub)
    expect(() => publishOn(secondMsg.messageId, 'pub-1')).toThrow(/REQUEST_CONFLICT/)
    expect(listTeamChanges(firstStore, pid)).toHaveLength(baseChanges + 1)

    // 不同 requestId 重复公开同一消息 -> 不重复 revision / 变更事件，但该 requestId 也纳入账本
    const secondReqSameMsg = publishOn(original.messageId, 'pub-2')
    expect(secondReqSameMsg).toMatchObject({ messageId: original.messageId, seq: firstPub.seq, displaySurface: 'task_and_project' })
    expect(listTeamChanges(firstStore, pid)).toHaveLength(baseChanges + 1)
    expect(Number((firstStore.db.prepare('SELECT revision FROM team_messages WHERE id = ?').get(original.messageId) as { revision: number }).revision)).toBe(2)
    expect(() => publishOn(secondMsg.messageId, 'pub-2')).toThrow(/REQUEST_CONFLICT/)

    // 原 TaskSend 正文消息幂等不受 publish 影响：同 clientRequestId 同正文可重放且不冲突
    const replaySend = sendOn('send-orig', '原始正文')
    expect(replaySend.messageId).toBe(original.messageId)
    expect(countTaskDiscussions(firstStore, pid, task.id)).toBe(2)
    expect(() => sendOn('send-orig', '被改写的正文')).toThrow(/REQUEST_CONFLICT/)

    // 不同 principal 的相同 clientRequestId 属于不同命名空间；同 principal 与 message operationKind 隔离
    const crossNamespace = publishOn(secondMsg.messageId, 'send-2')
    expect(crossNamespace.status).toBe('stored')
    const otherPrincipal = sendTeamMessage(firstStore, {
      send: { projectId: pid, clientRequestId: 'pub-other-ns', operationKind: 'message', text: '其他身份消息', taskId: task.id, publishToProject: false },
      principalId: 'principal-other'
    })
    expect(publishOn(otherPrincipal.messageId, 'pub-other-ns').status).toBe('stored')
    expect(() => publishOn(original.messageId, 'pub-other-ns')).toThrow(/REQUEST_CONFLICT/)

    const changesBeforeClose = listTeamChanges(firstStore, pid)
    firstStore.close()

    const reopened = new AdeStore(dbPath)
    tempStores.push(reopened)
    const replayAfterReopen = publishTeamMessageReference(reopened, {
      projectId: pid, taskId: task.id, messageId: original.messageId, clientRequestId: 'pub-1', operationKind: 'publish'
    })
    expect(replayAfterReopen).toEqual(firstPub)
    expect(() => publishTeamMessageReference(reopened, {
      projectId: pid, taskId: task.id, messageId: secondMsg.messageId, clientRequestId: 'pub-1', operationKind: 'publish'
    })).toThrow(/REQUEST_CONFLICT/)
    expect(listTeamChanges(reopened, pid)).toEqual(changesBeforeClose)
    expect(listProjectMessages(reopened, pid).items.map((m) => m.id)).toEqual(
      expect.arrayContaining([original.messageId, secondMsg.messageId])
    )
    expect(listProjectMessages(reopened, pid).items).toHaveLength(3)
  })
})

describe('D5-D 主审修正 · 统一可见范围计算与父链公开约束', () => {
  it('send 显式公开遇到任务内父消息或受限父链一律 blocked 且不落库；非显式回复继承父范围', () => {
    const task = makeTask('父链统一任务')
    const parentTaskOnly = send({
      clientRequestId: 'u-parent-task', taskId: task.id, text: '任务内父消息', publishToProject: false
    })
    const beforeMessages = Number(
      (store.db.prepare('SELECT COUNT(*) AS n FROM team_messages WHERE task_id = ?').get(task.id) as { n: number }).n
    )
    const beforeChanges = listTeamChanges(store, projectId).length

    const explicitBlocked = send({
      clientRequestId: 'u-explicit-1', taskId: task.id, replyToId: parentTaskOnly.messageId,
      text: '显式公开任务内子回复', publishToProject: true
    })
    expect(explicitBlocked).toMatchObject({
      status: 'blocked', reasonCode: 'PUBLISH_RESTRICTED_CONTENT', messageId: ''
    })
    const nonExplicitOmitted = send({
      clientRequestId: 'u-inherit-1', taskId: task.id, replyToId: parentTaskOnly.messageId, text: '默认同步请求回复'
    })
    expect(nonExplicitOmitted).toMatchObject({ status: 'stored', displaySurface: 'task' })
    expect(listTaskMessages(store, projectId, task.id).items.some((m) => m.id === nonExplicitOmitted.messageId)).toBe(true)

    // 受限父链：父消息处于受限工单任务（或父链引用后来受限），非显式回复继承受限，显式公开被拒
    const restrictedTask = makeTask('父链受限工单任务')
    createWorkOrderLink(restrictedTask)
    const restrictedParent = send({
      clientRequestId: 'u-r-parent', taskId: restrictedTask.id, text: '受限父消息', publishToProject: false
    })
    const restrictedInherit = send({
      clientRequestId: 'u-r-inherit', taskId: restrictedTask.id, replyToId: restrictedParent.messageId, text: '继承受限回复'
    })
    expect(restrictedInherit.status).toBe('stored')
    expect(getTeamMessageById(store, projectId, restrictedInherit.messageId)?.visibility).toBe('restricted')
    const restrictedExplicit = send({
      clientRequestId: 'u-r-explicit', taskId: restrictedTask.id, replyToId: restrictedParent.messageId,
      text: '受限链显式公开', publishToProject: true
    })
    expect(restrictedExplicit).toMatchObject({ status: 'blocked', reasonCode: 'PUBLISH_RESTRICTED_CONTENT' })
    expect(Number(
      (store.db.prepare('SELECT COUNT(*) AS n FROM team_messages WHERE task_id = ?').get(restrictedTask.id) as { n: number }).n
    )).toBe(2)
    expect(
      Number((store.db.prepare('SELECT COUNT(*) AS n FROM team_messages WHERE task_id = ?').get(task.id) as { n: number }).n)
    ).toBe(beforeMessages + 1)
    expect(listTeamChanges(store, projectId).length).toBe(beforeChanges + 3)
    expect(listProjectMessages(store, projectId).items).toHaveLength(0)
  })

  it('父公开后 send 显式公开与 publish 二次公开均成功；父来源后来受限后项目群与任务读取路径均不泄露', () => {
    const assetSource = makeTask('父引用来源任务')
    const asset = makeAcceptedAsset(assetSource, 'parent-chain-source', '父链引用来源正文')
    const task = makeTask('父链后继任务')

    const parent = send({
      clientRequestId: 'u2-parent', taskId: task.id,
      text: '带引用的父评论', publishToProject: false, artifactRefs: [refOf(asset, null)]
    })
    const storedChildReply = send({
      clientRequestId: 'u2-child-stored', taskId: task.id, replyToId: parent.messageId,
      text: '父公开前的任务内子回复', publishToProject: false
    })
    expect(publish(storedChildReply.messageId, task.id, 'u2-child-pub-too-early').status).toBe('blocked')
    expect(publish(parent.messageId, task.id, 'u2-pub-parent').status).toBe('stored')

    const pubBySend = send({
      clientRequestId: 'u2-send-pub', taskId: task.id, replyToId: parent.messageId,
      text: '父公开后新显式回复', publishToProject: true
    })
    expect(pubBySend).toMatchObject({ status: 'stored', displaySurface: 'task_and_project' })
    expect(publish(storedChildReply.messageId, task.id, 'u2-pub-draft')).toMatchObject({
      status: 'stored', displaySurface: 'task_and_project'
    })
    expect(listProjectMessages(store, projectId).items).toHaveLength(3)

    // 父引用的产物来源转为受限工单任务：父链当前来源判据失效
    createWorkOrderLink(assetSource)
    expect(listProjectMessages(store, projectId).items).toHaveLength(0)
    expect(publish(storedChildReply.messageId, task.id, 'u2-repub-child-after-source-restrict').status).toBe('blocked')
    expect(publish(parent.messageId, task.id, 'u2-repub-after-source-restrict').status).toBe('blocked')

    const explicitAfterRestrict = send({
      clientRequestId: 'u2-explicit-after-restrict', taskId: task.id, replyToId: parent.messageId,
      text: '父转受限后的显式回复', publishToProject: true
    })
    expect(explicitAfterRestrict).toMatchObject({ status: 'blocked', reasonCode: 'PUBLISH_RESTRICTED_CONTENT' })
    const inheritAfterRestrict = send({
      clientRequestId: 'u2-inherit-after-restrict', taskId: task.id, replyToId: parent.messageId,
      text: '父转受限后的非显式回复'
    })
    expect(inheritAfterRestrict).toMatchObject({ status: 'stored', displaySurface: 'task' })
    expect(listProjectMessages(store, projectId).items).toHaveLength(0)

    const taskPageIds = listTaskMessages(store, projectId, task.id).items.map((m) => m.id)
    expect(taskPageIds).toEqual(expect.arrayContaining([parent.messageId, pubBySend.messageId, storedChildReply.messageId]))
    const timelineItems = getTaskTimeline(store, projectId, task.id, { filter: 'discuss', limit: 50 }).items
    const parentTimeline = timelineItems.find((item) => item.messageId === parent.messageId)
    expect(parentTimeline?.body).toBe('带引用的父评论')
    expect(parentTimeline?.artifactRefs).toEqual([])
    expect(getTeamMessageById(store, projectId, parent.messageId)?.artifactRefs).toEqual([])
  })

  it('父引用 share 被撤销后，已公开的子回复也从项目群读取消失', () => {
    const hostTask = makeTask('share 宿主任务')
    const orderId = createWorkOrderLink(hostTask)
    const hostScope = createWorkerScope(store, {
      orderId, taskId: hostTask.id, workerId: 'worker-host-2', workspaceDir: join(dir, 'workers', 'host-2')
    })
    const sourceTask = makeTask('share 来源普通任务')
    const asset = makeAcceptedAsset(sourceTask, 'revocable-share-asset', 'share 来源内容')
    const task = makeTask('父子消息所在任务')
    const shareId = 'wshare-revocable-parent'
    const now = new Date().toISOString()
    store.db.prepare(`
      INSERT INTO collab_artifact_shares (
        id, project_id, order_id, source_scope_id, source_task_id, target_task_id,
        artifact_id, artifact_version_no, artifact_sha256, series_key, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
    `).run(
      shareId, projectId, orderId, hostScope.id, sourceTask.id, task.id,
      asset.id, asset.versionNo, asset.sha256, `artifact:${asset.id}`, now
    )

    const parent = send({
      clientRequestId: 'u3-parent', taskId: task.id, text: '带 share 的父消息', publishToProject: true,
      artifactRefs: [refOf(asset, shareId)]
    })
    const child = send({
      clientRequestId: 'u3-child', taskId: task.id, replyToId: parent.messageId, text: '父公开时的子回复', publishToProject: true
    })
    expect(child.displaySurface).toBe('task_and_project')
    expect(listProjectMessages(store, projectId).items.map((m) => m.id)).toHaveLength(2)

    revokeWorkerArtifactShare(store, { shareId, actor: 'user', reason: '撤销父引用 share' })
    expect(listProjectMessages(store, projectId).items).toHaveLength(0)
    expect(publish(child.messageId, task.id, 'u3-repub-child-after-revoke').status).toBe('blocked')

    const timelineItems = getTaskTimeline(store, projectId, task.id, { filter: 'discuss', limit: 50 }).items
    expect(timelineItems.find((item) => item.messageId === parent.messageId)?.artifactRefs).toEqual([])
    expect(timelineItems.find((item) => item.messageId === child.messageId)?.body).toBe('父公开时的子回复')
    expect(getTeamMessageById(store, projectId, parent.messageId)?.body).toBe('带 share 的父消息')
  })
})

describe('D5-D 主审修正 · getTeamMessageById 与 task-timeline 撤权视图', () => {
  it('share 撤销后 getTaskTimeline、listTaskMessages、getTeamMessageById 均剥离失效引用且保留任务正文', () => {
    const sourceTask = makeTask('timeline share 来源')
    const orderId = createWorkOrderLink(sourceTask)
    const sourceScope = createWorkerScope(store, {
      orderId, taskId: sourceTask.id, workerId: 'worker-tl', workspaceDir: join(dir, 'workers', 'tl-src')
    })
    const asset = makeAcceptedAsset(sourceTask, 'timeline-share-asset', 'timeline 共享内容')
    const targetTask = makeTask('timeline share 目标')
    linkTaskToOrder(targetTask, orderId)
    const { share } = shareWorkerArtifact(store, {
      sourceScopeId: sourceScope.id, artifactId: asset.id, targetTaskId: targetTask.id
    })
    const msg = send({
      clientRequestId: 'tl-share-1', taskId: targetTask.id, text: '带共享引用的任务评论', publishToProject: false,
      artifactRefs: [refOf(asset, share.id)]
    })
    expect(msg.status).toBe('stored')
    expect(getTaskTimeline(store, projectId, targetTask.id, { filter: 'discuss' }).items[0]?.artifactRefs).toHaveLength(1)
    expect(getTeamMessageById(store, projectId, msg.messageId)?.artifactRefs).toHaveLength(1)

    revokeWorkerArtifactShare(store, { shareId: share.id, actor: 'user', reason: '时间线撤权测试' })
    const listView = listTaskMessages(store, projectId, targetTask.id).items[0]
    const byIdView = getTeamMessageById(store, projectId, msg.messageId)
    const timelineView = getTaskTimeline(store, projectId, targetTask.id, { filter: 'all', limit: 50 })
      .items.find((item) => item.messageId === msg.messageId)
    expect(listView?.body).toBe('带共享引用的任务评论')
    expect(listView?.artifactRefs).toEqual([])
    expect(byIdView?.body).toBe('带共享引用的任务评论')
    expect(byIdView?.artifactRefs).toEqual([])
    expect(timelineView?.body).toBe('带共享引用的任务评论')
    expect(timelineView?.artifactRefs).toEqual([])
  })
})

describe('D5-D 主审修正 · resolveActorContext fail-closed', () => {
  it('不存在的 principal、伪造/失效 runtime_binding_ref 的公开申请被拒，真实默认用户与合法 active scope 不受影响', () => {
    const task = makeTask('actor fail-closed 任务')
    const msg = send({ clientRequestId: 'fc-msg', taskId: task.id, text: '待公开正文', publishToProject: false })
    const beforeCount = listTaskMessages(store, projectId, task.id).items.length

    // 1) principalId 不在 team_members，也无 active WorkerScope
    expect(publish(msg.messageId, task.id, 'fc-pub-missing-principal', 'tmm_does_not_exist')).toMatchObject({
      status: 'blocked', reasonCode: 'PUBLISH_RESTRICTED_CONTENT'
    })
    const sendMissingPrincipal = send({
      clientRequestId: 'fc-send-missing-principal', taskId: task.id, text: '伪造身份公开', publishToProject: true
    }, 'tmm_does_not_exist')
    expect(sendMissingPrincipal).toMatchObject({ status: 'blocked', reasonCode: 'PUBLISH_RESTRICTED_CONTENT' })

    // 2) 成员 runtime_binding_ref 指向不存在的 WorkerScope
    const now = new Date().toISOString()
    const fakeBindingMemberId = 'tmm_fake_binding'
    store.db.prepare(`
      INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
      VALUES (?, ?, 'agent', '伪造绑定成员', 'agent', 'wscope_missing_fake', 'active', ?, ?)
    `).run(fakeBindingMemberId, projectId, now, now)
    expect(publish(msg.messageId, task.id, 'fc-pub-fake-binding', fakeBindingMemberId).status).toBe('blocked')
    const sendFakeBinding = sendTeamMessage(store, {
      send: { projectId, clientRequestId: 'fc-send-fake-binding', operationKind: 'message', text: '失效 binding 公开',
        taskId: task.id, publishToProject: true },
      principalId: fakeBindingMemberId,
      authorMemberId: fakeBindingMemberId
    })
    expect(sendFakeBinding).toMatchObject({ status: 'blocked', reasonCode: 'PUBLISH_RESTRICTED_CONTENT' })

    // 3) binding_ref 指向已关闭（非 active）的真实 scope 同样 fail-closed
    const localOrderTask = makeTask('本地已关闭 scope 任务')
    const localOrderId = createWorkOrderLink(localOrderTask)
    const cancelledScope = createWorkerScope(store, {
      orderId: localOrderId, taskId: localOrderTask.id, workerId: 'worker-cancelled-binding',
      workspaceDir: join(dir, 'workers', 'cancelled-binding')
    })
    closeWorkerScope(store, { scopeId: cancelledScope.id, status: 'cancelled' })
    store.db.prepare('UPDATE team_members SET runtime_binding_ref = ? WHERE id = ?')
      .run(cancelledScope.id, fakeBindingMemberId)
    expect(publish(msg.messageId, task.id, 'fc-pub-closed-binding', fakeBindingMemberId).status).toBe('blocked')

    expect(listTaskMessages(store, projectId, task.id).items).toHaveLength(beforeCount)
    expect(listProjectMessages(store, projectId).items).toHaveLength(0)

    // 默认 user 正常公开成功
    expect(publish(msg.messageId, task.id, 'fc-pub-default-user').status).toBe('stored')

    // 非 team_members 的 principalId 若能解析到本项目 active WorkerScope，仍可证明身份
    const scopeTask = makeTask('合法 scope 独立任务')
    const scopeOrderId = createWorkOrderLink(scopeTask)
    const activeScope = createWorkerScope(store, {
      orderId: scopeOrderId, taskId: scopeTask.id, workerId: 'worker-valid-direct',
      workspaceDir: join(dir, 'workers', 'valid-direct-scope')
    })
    // 移除该任务的工单链接使任务本身不再受限（scope 记录本身保留 active），验证纯 scope 身份判据
    store.db.prepare('DELETE FROM work_order_task_links WHERE task_id = ?').run(scopeTask.id)
    const byValidScope = sendTeamMessage(store, {
      send: { projectId, clientRequestId: 'fc-valid-scope-send', operationKind: 'message', text: '合法 scope 身份公开',
        taskId: scopeTask.id, publishToProject: true },
      principalId: activeScope.id,
      authorMemberId: null
    })
    expect(byValidScope).toMatchObject({ status: 'stored', displaySurface: 'task_and_project' })
  })
})
