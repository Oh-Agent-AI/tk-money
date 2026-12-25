import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BotMessageKind, PlanPreview } from '../../shared/contracts'
import type { ConversationRef } from '../../shared/chat/contracts'
import type { TeamSend } from '../../shared/team-contracts'
import { createBotRuntime } from '../bot/runtime'
import { recordAudit } from '../db/analytics'
import { getBotState } from '../db/bot-state'
import { updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import {
  ensureDefaultTeam,
  initializeTeamProject,
  projectBotMessagesToTeam,
  sendTeamMessage,
  touchBotMessageTeamProjection
} from '../db/team-collaboration'
import { setAgentSessionMemberBinding } from '../db/team-contexts'
import { recordTaskHandoff } from '../db/task-handoffs'
import { getTaskTimeline } from '../db/task-timeline'
import { taskAuditKind } from '../task-audit-kind'
import {
  createWorkerScope,
  revokeWorkerArtifactShare
} from '../db/worker-collaboration'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { ConversationMessageReader, ConversationReadError } from '../chat/conversation-message-reader'

const stores: AdeStore[] = []
const dirs: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const store of stores.splice(0).reverse()) {
    try {
      store.close()
    } catch {
      // already closed
    }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'chat-b3-reader-'))
  dirs.push(dir)
  const store = new AdeStore(join(dir, 'store.sqlite'))
  stores.push(store)
  const project = store.createProject({ name: '童鞋跨境站', category: '童鞋' })
  // 经典对话路径用例：默认解锁后需显式关闭 Manager（§2.6）
  updateManagerSettings(store, project.id, { enabled: false })
  initializeTeamProject(store, project.id)
  const team = ensureDefaultTeam(store, project.id)
  const reader = new ConversationMessageReader(store)
  return { dir, store, projectId: project.id, userId: team.user.id, managerId: team.manager.id, reader }
}

function addAgentMember(store: AdeStore, projectId: string, name: string, role = 'creative'): string {
  const id = `tmm_${Math.random().toString(36).slice(2, 10)}`
  const now = new Date().toISOString()
  store.db
    .prepare(`
      INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
      VALUES (?, ?, 'agent', ?, ?, NULL, 'active', ?, ?)
    `)
    .run(id, projectId, name, role, now, now)
  return id
}

function groupRef(projectId: string): Extract<ConversationRef, { kind: 'project_group' }> {
  return { kind: 'project_group', projectId, conversationId: `group:${projectId}` }
}

function directRef(projectId: string, memberId: string, explicitSessionId?: string): Extract<ConversationRef, { kind: 'member_direct' }> {
  return {
    kind: 'member_direct',
    projectId,
    conversationId: `direct:${projectId}:${memberId}`,
    memberId,
    ...(explicitSessionId ? { explicitSessionId } : {})
  }
}

function taskRef(projectId: string, taskId: string): Extract<ConversationRef, { kind: 'task_discussion' }> {
  return { kind: 'task_discussion', projectId, conversationId: `task:${projectId}:${taskId}`, taskId }
}

function teamSend(projectId: string, text: string, extra: Partial<TeamSend> = {}): TeamSend {
  return {
    projectId,
    clientRequestId: `cr_${Math.random().toString(36).slice(2, 12)}`,
    operationKind: 'message',
    text,
    mode: 'discuss',
    ...extra
  }
}

function insertQuoteMessage(
  store: AdeStore,
  input: {
    projectId: string
    authorMemberId: string
    body: string
    quotedMessageId: string
    taskId?: string | null
    publishToProject?: boolean
  }
): string {
  const id = `tm_uq_${Math.random().toString(36).slice(2, 10)}`
  const now = new Date().toISOString()
  const publishToProject = input.publishToProject === true
  const visibility = publishToProject ? 'project' : 'task'
  store.db
    .prepare(`
      INSERT INTO team_messages (
        id, project_id, seq, author_member_id, principal_id, origin_surface, source_kind, source_id,
        revision, mode, visibility, body, mention_ids_json, task_id, artifact_refs_json,
        published_to_project_at, operation_kind, created_at, updated_at
      )
      SELECT ?, ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, 'quote', ?,
        COALESCE((SELECT MAX(revision) FROM team_messages WHERE project_id = ? AND source_kind = 'quote' AND source_id = ?), 0) + 1,
        'discuss', ?, ?, '[]', ?, '[]', ?, 'message', ?, ?
      FROM team_messages WHERE project_id = ?
    `)
    .run(
      id, input.projectId, input.authorMemberId, input.authorMemberId,
      input.taskId ? 'task' : 'project', input.quotedMessageId,
      input.projectId, input.quotedMessageId,
      visibility, input.body, input.taskId ?? null, publishToProject ? now : null, now, now,
      input.projectId
    )
  return id
}

function linkRestrictedTask(store: AdeStore, projectId: string, taskId: string, orderSuffix: string): string {
  const now = new Date().toISOString()
  const orderId = `wo_${orderSuffix}_${Math.random().toString(36).slice(2, 7)}`
  store.db
    .prepare(`
      INSERT INTO work_orders (id, project_id, title, owner_id, state, revision, baseline_version, created_at, updated_at)
      VALUES (?, ?, '受限工单', 'manager', 'active', 1, 1, ?, ?)
    `)
    .run(orderId, projectId, now, now)
  store.db
    .prepare(`
      INSERT INTO work_order_baselines (
        order_id, version, project_id, title, owner_id, original_ref_json, intent_json,
        constraints_json, pending_authorizations_json, approved_by, approved_at, created_at
      ) VALUES (?, 1, ?, '受限工单', 'manager', '{}', '{}', '[]', '[]', 'user', ?, ?)
    `)
    .run(orderId, projectId, now, now)
  store.db
    .prepare(`
      INSERT INTO work_order_task_links (id, task_id, order_id, project_id, baseline_version, purpose, criterion_ids_json, supports_json, purpose_note, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, 'direct', '[]', '[]', '受限', ?, ?)
    `)
    .run(`wol_${taskId}`, taskId, orderId, projectId, now, now)
  return orderId
}

function makePlanPreview(projectId: string, token: string): PlanPreview {
  return {
    previewToken: token,
    projectId,
    prompt: '制定童鞋上新计划',
    scope: { taskIds: [], selectedKeys: [] } as unknown as PlanPreview['scope'],
    summary: '上新计划预览',
    items: [],
    totalEstimatedCostUsd: 88,
    accountStageSnapshot: {},
    warnings: [],
    createdAt: new Date().toISOString(),
    okrDraft: null
  }
}

function createSessionForMember(store: AdeStore, projectId: string, memberId: string, contextKey = 'direct'): string {
  const session = store.createAgentSession({
    projectId,
    agentRole: 'creative',
    runtimeId: 'cli_codex',
    surface: 'panel',
    purpose: 'interactive'
  })
  setAgentSessionMemberBinding(store, session.id, memberId, contextKey)
  return session.id
}

describe('ConversationMessageReader · 真实 SQLite 投影', () => {
  it('项目群单次返回四类消息与已鉴权 linkedBotMessages，卡片动作/actedAt/plan/generatedBy 完整且批量查询无 N+1', () => {
    const { store, projectId, userId, reader } = setup()
    const agentA = addAgentMember(store, projectId, '研发甲')

    const kinds: Array<{ kind: BotMessageKind; extra?: Partial<Parameters<typeof store.createBotMessage>[0]> }> = [
      { kind: 'plan', extra: { plan: makePlanPreview(projectId, 'ptok_real_001'), actions: [{ id: 'confirm-1', label: '确认计划', recommended: true, type: 'confirm_plan', taskId: null, approvalId: null }] } },
      { kind: 'needs_you', extra: { actions: [{ id: 'approve-1', label: '通过发布', recommended: true, type: 'approve_publish', taskId: null, approvalId: null }] } },
      { kind: 'progress', extra: {} },
      { kind: 'report', extra: { generatedBy: 'Codex · model-report' } },
      { kind: 'retro', extra: { retrospectiveId: 'retro-1', generatedBy: 'Codex · model-retro' } },
      { kind: 'text', extra: {} }
    ]
    const bots = kinds.map(({ kind, extra }) =>
      store.createBotMessage({
        projectId,
        role: kind === 'text' ? 'user' : 'bot',
        kind,
        text: `原卡正文-${kind}`,
        audience: 'team',
        conversationKey: `group:${projectId}`,
        ...extra
      })
    )
    projectBotMessagesToTeam(store, projectId, bots)

    const first = sendTeamMessage(store, { send: teamSend(projectId, '第一条群消息'), authorMemberId: userId })
    const second = sendTeamMessage(store, { send: teamSend(projectId, '连续第二条 @ 成员', { mentionIds: [agentA], replyToId: first.messageId }), authorMemberId: userId })
    sendTeamMessage(
      store,
      { send: teamSend(projectId, 'notice 模式的人发言', { mode: 'notice' }), authorMemberId: agentA }
    )

    const prepareSpy = vi.spyOn(store.db, 'prepare')
    const page = reader.read(groupRef(projectId), { limit: 50 })
    const botSelectQueries = prepareSpy.mock.calls.filter(([sql]) =>
      typeof sql === 'string' && sql.includes('FROM bot_messages') && sql.includes('WHERE project_id')
    ).length

    expect(botSelectQueries).toBe(1)
    expect(Object.keys(page.linkedBotMessages).sort()).toEqual(bots.map((b) => b.id).sort())
    for (const bot of bots) {
      const linked = page.linkedBotMessages[bot.id]!
      expect(linked.actions).toEqual(bot.actions)
      expect(linked.plan?.previewToken).toBe(bot.plan?.previewToken ?? linked.plan?.previewToken)
      expect(linked.generatedBy).toBe(bot.generatedBy)
      expect(linked.retrospectiveId).toBe(bot.retrospectiveId)
    }

    const planRow = page.items.find((item) => item.blocks.some((b) => b.kind === 'plan'))!
    expect(planRow.blocks[0]).toEqual({ kind: 'plan', sourceMessageId: bots[0]!.id })
    expect(planRow.source).toEqual({ kind: 'team_message', id: planRow.id })
    expect(page.items.find((i) => i.id === first.messageId)?.author).toMatchObject({ memberId: userId })
    const noticeItem = page.items.find((i) => i.blocks.some((b) => b.kind === 'text' && b.text.includes('notice 模式的人发言')))!
    expect(noticeItem.author).toMatchObject({ kind: 'agent', memberId: agentA, displayName: '研发甲', canInspectProfile: true })
    expect(page.items.find((i) => i.id === second.messageId)?.replyToId).toBe(first.messageId)
    expect(page.items.map((i) => i.seq)).toEqual([...page.items.map((i) => i.seq)].sort((a, b) => a! - b!))
    expect(page.latestChangeSeq).toBeGreaterThan(0)

    // U20 原卡 actedAt 变化 + 群投影 revision 刷新，再读仍从 linkedBotMessages 同步
    store.markBotMessageActed(bots[1]!.id)
    touchBotMessageTeamProjection(store, bots[1]!.id)
    const afterActed = reader.read(groupRef(projectId), { limit: 50 })
    expect(afterActed.linkedBotMessages[bots[1]!.id]?.actedAt).not.toBeNull()
    const approvalItem = afterActed.items.find((i) => i.blocks.some((b) => b.kind === 'approval'))!
    expect(approvalItem.revision).toBe(2)

    // 分页与增量游标
    const latestThree = reader.read(groupRef(projectId), { limit: 3 })
    expect(latestThree.items).toHaveLength(3)
    expect(latestThree.hasMore).toBe(true)
    expect(latestThree.nextCursor).toMatch(/^before:/)
    const older = reader.read(groupRef(projectId), { cursor: latestThree.nextCursor, limit: 20 })
    expect(older.items.length).toBeGreaterThan(0)
    expect(older.items.some((i) => latestThree.items.some((j) => j.id === i.id))).toBe(false)

    const maxSeq = Math.max(...afterActed.items.map((i) => i.seq ?? 0))
    const extra = sendTeamMessage(store, { send: teamSend(projectId, '增量新消息'), authorMemberId: userId })
    const incremental = reader.read(groupRef(projectId), { sinceSeq: maxSeq })
    expect(incremental.items.map((i) => i.id)).toEqual([extra.messageId])
  })

  it('项目群 project_group 首条合成欢迎消息（team_welcome/seq=0/mode=notice）进入 items 且不落 team_messages 行', () => {
    const { store, projectId, userId, managerId, reader } = setup()
    const welcomeId = `twelcome_${projectId}`

    const emptyGroup = reader.read(groupRef(projectId), { limit: 50 })
    expect(emptyGroup.items).toHaveLength(1)
    expect(emptyGroup.items[0]).toMatchObject({
      id: welcomeId,
      seq: 0,
      revision: 1,
      author: { kind: 'manager', memberId: managerId }
    })
    expect(JSON.stringify(emptyGroup.items[0]!.blocks)).toContain('欢迎来到「童鞋跨境站」')
    expect(emptyGroup.hasMore).toBe(false)
    expect(emptyGroup.nextCursor).toBeUndefined()

    // 与 getTeamWelcome 一致：合成读取不写入 team_messages，重复读取幂等且只有一条
    const countRows = () =>
      (store.db.prepare('SELECT COUNT(*) AS c FROM team_messages WHERE project_id = ?').get(projectId) as { c: number }).c
    expect(countRows()).toBe(0)
    expect(reader.read(groupRef(projectId), { limit: 50 }).items.map((i) => i.id)).toEqual([welcomeId])

    // 普通 mode=notice 消息不被过滤，与欢迎消息同时可见且欢迎排在最前
    const notice = sendTeamMessage(store, {
      send: teamSend(projectId, '普通通知模式消息仍可见', { mode: 'notice' }),
      authorMemberId: userId
    })
    const withNotice = reader.read(groupRef(projectId), { limit: 50 })
    expect(withNotice.items[0]?.id).toBe(welcomeId)
    expect(withNotice.items.some((i) => i.id === notice.messageId)).toBe(true)
    expect(countRows()).toBe(1)

    // 从头正向读取包含欢迎；增量 sinceSeq>=1 与 before:1 语义不泄漏或重复
    expect(reader.read(groupRef(projectId), { latest: false }).items[0]?.id).toBe(welcomeId)
    expect(reader.read(groupRef(projectId), { cursor: 'after:0' }).items[0]?.id).toBe(welcomeId)
    expect(reader.read(groupRef(projectId), { sinceSeq: 0 }).items[0]?.id).toBe(welcomeId)
    expect(reader.read(groupRef(projectId), { sinceSeq: 1 }).items).toEqual([])
    const beforeFirst = reader.read(groupRef(projectId), { cursor: 'before:1' })
    expect(beforeFirst.items.map((i) => i.id)).toEqual([welcomeId])
    expect(beforeFirst.hasMore).toBe(false)
  })

  it('项目群分页：latest/before 翻到末页才带 team_welcome，正向翻页只在起点带欢迎且游标不重复', () => {
    const { store, projectId, userId, reader } = setup()
    const welcomeId = `twelcome_${projectId}`
    for (let i = 1; i <= 25; i += 1) {
      sendTeamMessage(store, {
        send: teamSend(projectId, `消息-${i}`),
        authorMemberId: userId
      })
    }

    const p1 = reader.read(groupRef(projectId), { latest: true, limit: 10 })
    expect(p1.items.map((i) => i.seq)).toEqual([16, 17, 18, 19, 20, 21, 22, 23, 24, 25])
    expect(p1.hasMore).toBe(true)
    expect(p1.nextCursor).toBe('before:16')

    const p2 = reader.read(groupRef(projectId), { cursor: p1.nextCursor, limit: 10 })
    expect(p2.items.map((i) => i.seq)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15])
    expect(p2.hasMore).toBe(true)
    expect(p2.nextCursor).toBe('before:6')

    const p3 = reader.read(groupRef(projectId), { cursor: p2.nextCursor, limit: 10 })
    expect(p3.hasMore).toBe(false)
    expect(p3.nextCursor).toBeUndefined()
    expect(p3.items[0]?.id).toBe(welcomeId)
    expect(p3.items.slice(1).map((i) => i.seq)).toEqual([1, 2, 3, 4, 5])

    const allBackwardIds = [...p1.items, ...p2.items, ...p3.items].map((i) => i.id)
    expect(new Set(allBackwardIds).size).toBe(26)
    expect(allBackwardIds.filter((id) => id === welcomeId)).toHaveLength(1)

    const f1 = reader.read(groupRef(projectId), { latest: false, limit: 10 })
    expect(f1.items[0]?.id).toBe(welcomeId)
    expect(f1.items.slice(1).map((i) => i.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(f1.hasMore).toBe(true)
    expect(f1.nextCursor).toBe('after:10')

    const f2 = reader.read(groupRef(projectId), { cursor: f1.nextCursor, limit: 10 })
    expect(f2.items.map((i) => i.seq)).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20])
    expect(f2.hasMore).toBe(true)
    expect(f2.nextCursor).toBe('after:20')

    const f3 = reader.read(groupRef(projectId), { cursor: f2.nextCursor, limit: 10 })
    expect(f3.items.map((i) => i.seq)).toEqual([21, 22, 23, 24, 25])
    expect(f3.hasMore).toBe(false)
    expect(f3.items.some((i) => i.id === welcomeId)).toBe(false)
  })

  it('U07：任务受限内容与未公开任务评论不进入项目群；历史脏公开标记同样被过滤', () => {
    const { store, projectId, userId, reader } = setup()
    const task = store.createTask({ projectId, title: '普通任务', agentRole: 'creative' })
    const restrictedTask = store.createTask({ projectId, title: '受限工单任务', agentRole: 'creative' })
    linkRestrictedTask(store, projectId, restrictedTask.id, 'u07')

    const blockedPublish = sendTeamMessage(store, {
      send: teamSend(projectId, '受限评论绝不公开', { taskId: restrictedTask.id, publishToProject: true }),
      authorMemberId: userId
    })
    expect(blockedPublish.status).toBe('blocked')

    const privateTaskComment = sendTeamMessage(store, {
      send: teamSend(projectId, '仅任务内可见评论', { taskId: task.id, publishToProject: false }),
      authorMemberId: userId
    })
    sendTeamMessage(store, { send: teamSend(projectId, '项目群正常公开'), authorMemberId: userId })

    // 模拟历史/外部异常：受限任务消息被错误打上 project + published_to_project_at
    const now = new Date().toISOString()
    store.db
      .prepare(`
        INSERT INTO team_messages (
          id, project_id, seq, author_member_id, principal_id, origin_surface, source_kind,
          revision, mode, visibility, body, mention_ids_json, task_id, artifact_refs_json,
          published_to_project_at, operation_kind, created_at, updated_at
        ) VALUES ('tm_dirty_pub', ?, 9999, ?, ?, 'task', 'message', 1, 'discuss', 'project', '脏公开受限正文', '[]', ?, '[]', ?, 'message', ?, ?)
      `)
      .run(projectId, userId, userId, restrictedTask.id, now, now, now)

    const group = reader.read(groupRef(projectId))
    const serialized = JSON.stringify(group)
    expect(serialized).not.toContain('受限评论绝不公开')
    expect(serialized).not.toContain('仅任务内可见评论')
    expect(serialized).not.toContain('脏公开受限正文')
    expect(group.items.some((i) => i.id === privateTaskComment.messageId)).toBe(false)
    expect(serialized).toContain('项目群正常公开')
  })

  it('Manager 私聊直接读 bot_messages（含 summary 卡与 pendingPlanPreviewToken）', () => {
    const { store, projectId, managerId, reader } = setup()
    const summary = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'summary',
      text: '以上对话已整理为摘要',
      generatedBy: '内置摘要器'
    })
    const plan = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'plan',
      text: '计划卡正文',
      plan: makePlanPreview(projectId, 'ptok_manager_9'),
      actions: [{ id: 'ok', label: '确认', recommended: true, type: 'confirm_plan', taskId: null, approvalId: null }]
    })
    store.ensureBotState(projectId)
    store.db.prepare('UPDATE bot_state SET pending_plan_token = ? WHERE project_id = ?').run('ptok_manager_9', projectId)

    const page = reader.read(directRef(projectId, managerId))
    expect(page.items.map((i) => i.blocks[0]!.kind)).toEqual(['summary', 'plan'])
    expect(page.items.every((i) => i.seq === null && i.source.kind === 'bot_message')).toBe(true)
    expect(page.linkedBotMessages[summary.id]).toEqual(store.getBotMessage(summary.id))
    expect(page.linkedBotMessages[plan.id]?.plan?.previewToken).toBe('ptok_manager_9')
    expect(page.pendingPlanPreviewToken).toBe('ptok_manager_9')
  })

  it('Agent 私聊绑定 direct 会话、隔离 task/default 会话、覆盖权限/思考/工具块且 seq<0 永不重拉', () => {
    const { store, projectId, reader } = setup()
    const memberA = addAgentMember(store, projectId, '分析员 A')
    const memberB = addAgentMember(store, projectId, '分析员 B')

    const directSessionId = createSessionForMember(store, projectId, memberA, 'direct')
    const taskSessionId = createSessionForMember(store, projectId, memberA, 'task:t-999')
    store.appendAgentSessionEvent(taskSessionId, 'user', { text: 'TASK_RUN_SESSION_SECRET' })

    store.appendAgentSessionEvent(directSessionId, 'user', { text: '第一条问题' })
    store.appendAgentSessionEvent(directSessionId, 'text', { text: 'Agent 正式回复' })
    store.appendAgentSessionEvent(directSessionId, 'thought', { text: '思考摘要内容' })
    store.appendAgentSessionEvent(directSessionId, 'tool', {
      id: 'tc-1',
      title: '读取凭证 token=supersecret123',
      status: 'completed',
      input: { apiKey: 'sk-1234567890abcdef1234567890' },
      output: 'RAW_SECRET_OUTPUT'
    })
    store.appendAgentSessionEvent(directSessionId, 'plan', { text: '执行计划第一步' })
    store.appendAgentSessionEvent(directSessionId, 'permission', {
      requestId: 'perm-42',
      sessionId: directSessionId,
      title: '允许写入文件？',
      options: [{ optionId: 'allow_once', name: '允许一次' }]
    })
    store.appendAgentSessionEvent(directSessionId, 'permission-answer', { requestId: 'perm-42', optionId: 'allow_once' })
    store.appendAgentSessionEvent(directSessionId, 'notice', { kind: 'native_session_replaced' })
    store.appendAgentSessionEvent(directSessionId, 'permission', {
      requestId: 'perm-43',
      sessionId: directSessionId,
      title: '待处理的权限请求？',
      options: [{ optionId: 'allow_once', name: '允许一次' }]
    })

    const now = new Date().toISOString()
    store.db
      .prepare("INSERT INTO agent_session_events (id, session_id, seq, type, payload_json, created_at) VALUES ('live_neg_1', ?, -1, 'text', '{\"text\":\"LIVE_DELTA_SECRET_1\"}', ?)")
      .run(directSessionId, now)
    store.db
      .prepare("INSERT INTO agent_session_events (id, session_id, seq, type, payload_json, created_at) VALUES ('live_neg_2', ?, -9, 'thought', '{\"text\":\"LIVE_DELTA_SECRET_2\"}', ?)")
      .run(directSessionId, now)

    const page = reader.read(directRef(projectId, memberA))
    const serialized = JSON.stringify(page)
    expect(serialized).not.toContain('LIVE_DELTA_SECRET')
    expect(serialized).not.toContain('TASK_RUN_SESSION_SECRET')
    expect(serialized).not.toContain('supersecret123')
    expect(serialized).not.toContain('sk-1234567890abcdef1234567890')
    expect(serialized).not.toContain('RAW_SECRET_OUTPUT')
    expect(page.items.every((i) => (i.seq ?? 0) >= 1)).toBe(true)

    const permBlocks = page.items.flatMap((i) => i.blocks).filter((b) => b.kind === 'runtime_permission')
    expect(permBlocks).toHaveLength(2)
    expect(permBlocks).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'runtime_permission', sessionId: directSessionId, requestId: 'perm-42', state: 'answered', decision: 'allow_once' }),
      expect.objectContaining({ kind: 'runtime_permission', sessionId: directSessionId, requestId: 'perm-43', state: 'pending', decision: null })
    ]))
    expect(page.items.flatMap((i) => i.blocks).some((b) => b.kind === 'thought' && b.text === '思考摘要内容')).toBe(true)
    expect(page.items.flatMap((i) => i.blocks).some((b) => b.kind === 'tool_activity' && b.toolId === 'tc-1')).toBe(true)
    expect(page.items.flatMap((i) => i.blocks).some((b) => b.kind === 'text' && b.text === '执行计划第一步')).toBe(true)

    const lastSeq = Math.max(...page.items.map((i) => i.seq ?? 0))
    const newEvent = store.appendAgentSessionEvent(directSessionId, 'text', { text: '回合落库后的新增回复' })
    store.db
      .prepare("INSERT INTO agent_session_events (id, session_id, seq, type, payload_json, created_at) VALUES ('live_neg_3', ?, -11, 'text', '{\"text\":\"LIVE_DELTA_3\"}', ?)")
      .run(directSessionId, now)
    const incremental = reader.read(directRef(projectId, memberA), { sinceSeq: lastSeq })
    expect(incremental.items.map((i) => i.source.id)).toEqual([newEvent.id])
    expect(incremental.items.every((i) => (i.seq ?? 0) >= 1)).toBe(true)

    // 显式指定他人会话或跨成员私聊查看均拒绝
    expect(() => reader.read(directRef(projectId, memberB, directSessionId))).toThrowError(ConversationReadError)
    try {
      reader.read(directRef(projectId, memberA), { viewer: { memberId: memberB } })
      throw new Error('should have thrown')
    } catch (error) {
      expect(error).toBeInstanceOf(ConversationReadError)
      expect((error as ConversationReadError).code).toBe('CONVERSATION_FORBIDDEN')
    }
  })

  it('U06：quotedMessageRef 双向实时鉴权——双方任一无权即全字段脱敏且模型摘要不注入，支持收紧任务授权即时失效', () => {
    const { store, projectId, userId, reader } = setup()
    const memberA = addAgentMember(store, projectId, '授权成员甲')
    const memberB = addAgentMember(store, projectId, '无权成员乙')

    const restrictedTask = store.createTask({ projectId, title: '机密任务标题XYZ', agentRole: 'creative' })
    linkRestrictedTask(store, projectId, restrictedTask.id, 'u06')
    store.db.prepare('UPDATE tasks SET assignee = ? WHERE id = ?').run(memberA, restrictedTask.id)

    const source = sendTeamMessage(store, {
      send: teamSend(projectId, '群外机密任务评论正文ABC', { taskId: restrictedTask.id }),
      authorMemberId: userId
    })
    expect(source.status).toBe('stored')

    const sessionA = createSessionForMember(store, projectId, memberA, 'direct')
    const sessionB = createSessionForMember(store, projectId, memberB, 'direct')
    for (const sessionId of [sessionA, sessionB]) {
      store.appendAgentSessionEvent(sessionId, 'user', {
        text: '请结合引用继续分析',
        quotedMessageRef: { sourceKind: 'team_message', projectId, messageId: source.messageId }
      })
    }

    // A 有受限任务授权：A 的私聊中引用可见
    const pageA = reader.read(directRef(projectId, memberA))
    const quotedMsgA = pageA.items.find((i) => i.quotedRef !== null)!
    expect(quotedMsgA.quotedRef).toMatchObject({
      messageId: source.messageId,
      authorized: true,
      taskId: restrictedTask.id
    })
    expect(quotedMsgA.quotedRef!.excerpt).toContain('群外机密任务评论正文ABC')
    expect(quotedMsgA.blocks.map((b) => b.kind)).toEqual(['quoted_message', 'text'])
    expect(
      reader.buildQuotedMessagePromptExcerpt({
        projectId,
        quotedMessageRef: { sourceKind: 'team_message', projectId, messageId: source.messageId },
        targetMemberId: memberA
      })
    ).toContain('群外机密任务评论正文ABC')

    // B 无权：B 私聊 UI 与模型注入上下文双双脱敏，任务 ID/标题/正文零残留
    const pageB = reader.read(directRef(projectId, memberB))
    const quotedMsgB = pageB.items.find((i) => i.quotedRef !== null)!
    expect(quotedMsgB.quotedRef).toEqual({
      messageId: source.messageId,
      authorized: false,
      authorLabel: null,
      excerpt: null,
      taskId: null
    })
    expect(quotedMsgB.blocks[0]).toEqual({ kind: 'quoted_message', quote: quotedMsgB.quotedRef })
    expect(JSON.stringify(pageB)).not.toContain('群外机密任务评论正文ABC')
    expect(JSON.stringify(pageB)).not.toContain('机密任务标题XYZ')
    expect(JSON.stringify(pageB)).not.toContain(restrictedTask.id)
    expect(
      reader.buildQuotedMessagePromptExcerpt({
        projectId,
        quotedMessageRef: { sourceKind: 'team_message', projectId, messageId: source.messageId },
        targetMemberId: memberB
      })
    ).toBeNull()

    // 双向证明：即使 A 有权、A 作为查看者，只要目标会话成员是 B 就拒绝（反之亦然）
    expect(
      reader.resolveQuotedMessageRef(
        { sourceKind: 'team_message', projectId, messageId: source.messageId },
        { projectId, viewer: { memberId: memberA }, targetMemberId: memberB }
      ).authorized
    ).toBe(false)
    expect(
      reader.resolveQuotedMessageRef(
        { sourceKind: 'team_message', projectId, messageId: source.messageId },
        { projectId, viewer: { memberId: memberB }, targetMemberId: memberA }
      ).authorized
    ).toBe(false)

    // 收紧任务授权后（撤销 A 的 assignee），A 的私聊引用也立即撤下
    store.db.prepare("UPDATE tasks SET assignee = '' WHERE id = ?").run(restrictedTask.id)
    const afterRevoke = reader.read(directRef(projectId, memberA))
    const afterQuote = afterRevoke.items.find((i) => i.quotedRef !== null)!
    expect(afterQuote.quotedRef?.authorized).toBe(false)
    expect(JSON.stringify(afterRevoke)).not.toContain('群外机密任务评论正文ABC')
  })

  it('U19：撤销产物 Share 后群消息、私聊引用与模型摘要同步隐藏正文/产物标题/路径，群增量已有 remove 事件', () => {
    const { store, projectId, userId, dir, reader } = setup()
    const memberA = addAgentMember(store, projectId, '下游协作者')

    const hostTask = store.createTask({ projectId, title: '工单承载任务', taskType: 'general', agentRole: 'creative' })
    const orderId = linkRestrictedTask(store, projectId, hostTask.id, 'u19-share')
    const srcTask = store.createTask({ projectId, title: '非受限来源任务', taskType: 'general', agentRole: 'creative' })
    const dstTask = store.createTask({ projectId, title: '接收任务', taskType: 'general', agentRole: 'creative' })
    store.db.prepare('UPDATE tasks SET assignee = ? WHERE id = ?').run(memberA, dstTask.id)

    mkdirSync(join(dir, 'artifacts'), { recursive: true })
    const secretTitle = '机密标题-季度财报原版'
    const secretPath = join(dir, 'artifacts', 'secret-quarterly-report.md')
    writeFileSync(secretPath, 'secret file body', 'utf8')
    const sha = createHash('sha256').update('secret file body').digest('hex')
    const asset = store.createAsset({
      projectId,
      taskId: srcTask.id,
      kind: 'document',
      filePath: secretPath,
      sha256: sha,
      versionNo: 1,
      outputLabel: secretTitle,
      verificationStatus: 'verified'
    })
    store.updateTask({ taskId: srcTask.id, targetArtifactId: asset.id })
    store.updateTaskStatus(srcTask.id, 'done')

    const scopeSrc = createWorkerScope(store, {
      orderId,
      taskId: hostTask.id,
      workerId: 'worker-src-share',
      workspaceDir: join(dir, 'workers', 'ws-src-share')
    })
    const shareId = 'wshare_u19_test'
    const now = new Date().toISOString()
    store.db.prepare(`
      INSERT INTO collab_artifact_shares (
        id, project_id, order_id, source_scope_id, source_task_id, target_task_id,
        artifact_id, artifact_version_no, artifact_sha256, series_key, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
    `).run(shareId, projectId, orderId, scopeSrc.id, srcTask.id, dstTask.id, asset.id, asset.versionNo, asset.sha256, `artifact:${asset.id}`, now)

    const secretBody = '引用这条受限产物消息的正文段落'
    const sent = sendTeamMessage(store, {
      send: teamSend(projectId, secretBody, {
        taskId: dstTask.id,
        publishToProject: true,
        artifactRefs: [{ artifactId: asset.id, versionNo: asset.versionNo, sha256: asset.sha256, shareId }]
      }),
      authorMemberId: userId
    })
    expect(sent.status).toBe('stored')

    const sessionA = createSessionForMember(store, projectId, memberA, 'direct')
    store.appendAgentSessionEvent(sessionA, 'user', {
      text: '参考这条',
      quotedMessageRef: { sourceKind: 'team_message', projectId, messageId: sent.messageId }
    })

    const beforeGroup = reader.read(groupRef(projectId))
    expect(beforeGroup.items.some((i) => i.id === sent.messageId)).toBe(true)
    const beforeDirect = reader.read(directRef(projectId, memberA))
    expect(beforeDirect.items.find((i) => i.quotedRef)?.quotedRef?.authorized).toBe(true)

    revokeWorkerArtifactShare(store, { shareId, actor: 'ceo', reason: '测试撤权' })

    const afterGroup = reader.read(groupRef(projectId))
    expect(afterGroup.items.some((i) => i.id === sent.messageId)).toBe(false)
    expect(JSON.stringify(afterGroup)).not.toContain(secretBody)
    expect(JSON.stringify(afterGroup)).not.toContain(secretTitle)

    const afterDirect = reader.read(directRef(projectId, memberA))
    const qAfter = afterDirect.items.find((i) => i.quotedRef !== null)!.quotedRef!
    expect(qAfter).toEqual({ messageId: sent.messageId, authorized: false, authorLabel: null, excerpt: null, taskId: null })
    expect(JSON.stringify(afterDirect)).not.toContain(secretBody)
    expect(JSON.stringify(afterDirect)).not.toContain(secretTitle)
    expect(JSON.stringify(afterDirect)).not.toContain(secretPath)

    const removeChanges = store.db
      .prepare("SELECT op FROM team_changes WHERE message_id = ? AND op = 'remove'")
      .all(sent.messageId) as Array<{ op: string }>
    expect(removeChanges.length).toBeGreaterThan(0)
  })

  it('UCR-FIX-02（用例1）：项目群引用 task/restricted 消息即使查看者有权也脱敏；任务讨论跨任务受限引用不展开', () => {
    const { store, projectId, userId, reader } = setup()
    const memberA = addAgentMember(store, projectId, '双任务授权成员')
    const taskA = store.createTask({ projectId, title: '普通任务A', agentRole: 'creative' })
    const restrictedTask = store.createTask({ projectId, title: '受限任务B', agentRole: 'creative' })
    linkRestrictedTask(store, projectId, restrictedTask.id, 'ucr-fix-02-1')
    store.db.prepare('UPDATE tasks SET assignee = ? WHERE id = ?').run(memberA, taskA.id)
    store.db.prepare('UPDATE tasks SET assignee = ? WHERE id = ?').run(memberA, restrictedTask.id)

    const taskSecret = 'TASK_ONLY_QUOTE_SECRET_101'
    const restrictedSecret = 'RESTRICTED_QUOTE_SECRET_202'
    const taskSource = sendTeamMessage(store, {
      send: teamSend(projectId, taskSecret, { taskId: taskA.id, publishToProject: false }),
      authorMemberId: userId
    })
    const restrictedSource = sendTeamMessage(store, {
      send: teamSend(projectId, restrictedSecret, { taskId: restrictedTask.id, publishToProject: false }),
      authorMemberId: userId
    })
    const publicSource = sendTeamMessage(store, {
      send: teamSend(projectId, '公开群源消息可供群引用', { publishToProject: true }),
      authorMemberId: userId
    })
    const taskVis = String((store.db.prepare('SELECT visibility FROM team_messages WHERE id = ?').get(taskSource.messageId) as { visibility: string }).visibility)
    const restrictedVis = String((store.db.prepare('SELECT visibility FROM team_messages WHERE id = ?').get(restrictedSource.messageId) as { visibility: string }).visibility)
    expect(taskVis).toBe('task')
    expect(restrictedVis).toBe('restricted')

    const groupQuoteTaskId = insertQuoteMessage(store, {
      projectId, authorMemberId: userId, body: '群引用task卡自身文字', quotedMessageId: taskSource.messageId, publishToProject: true
    })
    const groupQuoteRestrictedId = insertQuoteMessage(store, {
      projectId, authorMemberId: userId, body: '群引用restricted卡自身文字', quotedMessageId: restrictedSource.messageId, publishToProject: true
    })
    const groupQuotePublicId = insertQuoteMessage(store, {
      projectId, authorMemberId: userId, body: '群引用公开卡', quotedMessageId: publicSource.messageId, publishToProject: true
    })

    for (const viewer of [undefined, { memberId: memberA }]) {
      const group = reader.read(groupRef(projectId), viewer ? { viewer } : {})
      for (const [cardId, targetId] of [
        [groupQuoteTaskId, taskSource.messageId],
        [groupQuoteRestrictedId, restrictedSource.messageId]
      ] as const) {
        expect(group.items.find((i) => i.id === cardId)?.quotedRef).toEqual({
          messageId: targetId, authorized: false, authorLabel: null, excerpt: null, taskId: null
        })
      }
      expect(group.items.find((i) => i.id === groupQuotePublicId)?.quotedRef).toMatchObject({
        messageId: publicSource.messageId, authorized: true, excerpt: '公开群源消息可供群引用'
      })
      expect(JSON.stringify(group)).not.toContain(taskSecret)
      expect(JSON.stringify(group)).not.toContain(restrictedSecret)
    }

    // 私聊双向鉴权合法路径不受影响：memberA 对 restricted 源双方有权时仍可见摘要
    const directView = reader.resolveQuotedMessageRef(
      { sourceKind: 'team_message', projectId, messageId: restrictedSource.messageId },
      { projectId, audience: 'member_direct', viewer: { memberId: memberA }, targetMemberId: memberA }
    )
    expect(directView.authorized).toBe(true)
    expect(directView.excerpt).toContain(restrictedSecret)

    // task_discussion：本任务 task 消息可引用（桌面私有查看合法路径），跨任务 restricted 引用脱敏
    const crossQuoteCardId = insertQuoteMessage(store, {
      projectId, authorMemberId: userId, body: '任务A内跨任务引用卡', quotedMessageId: restrictedSource.messageId, taskId: taskA.id
    })
    const sameQuoteCardId = insertQuoteMessage(store, {
      projectId, authorMemberId: userId, body: '任务A内同任务引用卡', quotedMessageId: taskSource.messageId, taskId: taskA.id
    })
    const discussion = reader.read(taskRef(projectId, taskA.id))
    expect(discussion.items.find((i) => i.id === crossQuoteCardId)?.quotedRef).toEqual({
      messageId: restrictedSource.messageId, authorized: false, authorLabel: null, excerpt: null, taskId: null
    })
    expect(discussion.items.find((i) => i.id === sameQuoteCardId)?.quotedRef).toMatchObject({
      messageId: taskSource.messageId, authorized: true
    })
    expect(discussion.items.find((i) => i.id === sameQuoteCardId)?.quotedRef?.excerpt).toContain(taskSecret)
    expect(JSON.stringify(discussion)).toContain(taskSecret)
    expect(JSON.stringify(discussion)).not.toContain(restrictedSecret)
  })

  it('UCR-FIX-02（用例2）：撤销产物 Share 后群列表/群引用/非原产任务讨论无正文，原产任务自身产物仍可见', () => {
    const { store, projectId, userId, dir, reader } = setup()
    const hostTask = store.createTask({ projectId, title: '工单承载任务', taskType: 'general', agentRole: 'creative' })
    const orderId = linkRestrictedTask(store, projectId, hostTask.id, 'ucr-fix-02-2')
    const srcTask = store.createTask({ projectId, title: '原产任务', taskType: 'general', agentRole: 'creative' })
    const dstTask = store.createTask({ projectId, title: 'Share接收任务', taskType: 'general', agentRole: 'creative' })
    const otherTask = store.createTask({ projectId, title: '第三方任务', taskType: 'general', agentRole: 'creative' })

    mkdirSync(join(dir, 'artifacts'), { recursive: true })
    const secretTitle = 'UCR02-机密产物标题'
    const secretPath = join(dir, 'artifacts', 'ucr-fix-02-secret.md')
    writeFileSync(secretPath, 'ucr fix 02 secret body', 'utf8')
    const sha = createHash('sha256').update('ucr fix 02 secret body').digest('hex')
    const asset = store.createAsset({
      projectId,
      taskId: srcTask.id,
      kind: 'document',
      filePath: secretPath,
      sha256: sha,
      versionNo: 1,
      outputLabel: secretTitle,
      verificationStatus: 'verified'
    })
    store.updateTask({ taskId: srcTask.id, targetArtifactId: asset.id })
    store.updateTaskStatus(srcTask.id, 'done')

    const scopeSrc = createWorkerScope(store, {
      orderId,
      taskId: hostTask.id,
      workerId: 'worker-ucr-fix-02',
      workspaceDir: join(dir, 'workers', 'ws-ucr-fix-02')
    })
    const shareId = 'wshare_ucr_fix_02'
    const now = new Date().toISOString()
    store.db.prepare(`
      INSERT INTO collab_artifact_shares (
        id, project_id, order_id, source_scope_id, source_task_id, target_task_id,
        artifact_id, artifact_version_no, artifact_sha256, series_key, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
    `).run(shareId, projectId, orderId, scopeSrc.id, srcTask.id, dstTask.id, asset.id, asset.versionNo, asset.sha256, `artifact:${asset.id}`, now)

    const secretBody = 'UCR02 revoked external share 群公开正文金丝雀'
    const sharedMsg = sendTeamMessage(store, {
      send: teamSend(projectId, secretBody, {
        taskId: dstTask.id,
        publishToProject: true,
        artifactRefs: [{ artifactId: asset.id, versionNo: asset.versionNo, sha256: asset.sha256, shareId }]
      }),
      authorMemberId: userId
    })
    expect(sharedMsg.status).toBe('stored')

    const ownBody = '原产任务自身产物正文-不依赖外部share'
    const ownPubMsg = sendTeamMessage(store, {
      send: teamSend(projectId, ownBody, {
        taskId: srcTask.id,
        publishToProject: true,
        artifactRefs: [{ artifactId: asset.id, versionNo: asset.versionNo, sha256: asset.sha256, shareId: null }]
      }),
      authorMemberId: userId
    })
    const ownTaskBody = '原产任务内部评论（无share引用）'
    const ownTaskMsg = sendTeamMessage(store, {
      send: teamSend(projectId, ownTaskBody, { taskId: srcTask.id, publishToProject: false }),
      authorMemberId: userId
    })
    const dstPlainBody = 'dstTask 普通任务内讨论仍可见'
    const dstPlainMsg = sendTeamMessage(store, {
      send: teamSend(projectId, dstPlainBody, { taskId: dstTask.id, publishToProject: false }),
      authorMemberId: userId
    })

    const groupQuoteId = insertQuoteMessage(store, {
      projectId, authorMemberId: userId, body: '群引用外部产物卡', quotedMessageId: sharedMsg.messageId, publishToProject: true
    })
    const groupOwnQuoteId = insertQuoteMessage(store, {
      projectId, authorMemberId: userId, body: '群引用原产公开产物卡', quotedMessageId: ownPubMsg.messageId, publishToProject: true
    })
    const otherTaskQuoteId = insertQuoteMessage(store, {
      projectId, authorMemberId: userId, body: '第三方任务引用卡', quotedMessageId: sharedMsg.messageId, taskId: otherTask.id
    })

    // 直接命中 isRowVisibleToIdentity 第 504 行兜底：task_id 非空、无 artifact_refs 拦截，但不再满足 project 受众
    const laterRestrictedTask = store.createTask({ projectId, title: '后转受限任务', taskType: 'general', agentRole: 'creative' })
    const laterRestrictedBody = '转受限后原 project 消息不得经 taskId 兜底露出'
    const laterRestrictedMsg = sendTeamMessage(store, {
      send: teamSend(projectId, laterRestrictedBody, { taskId: laterRestrictedTask.id, publishToProject: true }),
      authorMemberId: userId
    })
    expect(laterRestrictedMsg.status).toBe('stored')
    const groupLaterRestrictedQuoteId = insertQuoteMessage(store, {
      projectId, authorMemberId: userId, body: '群引用后转受限消息卡', quotedMessageId: laterRestrictedMsg.messageId, publishToProject: true
    })
    expect(JSON.stringify(reader.read(taskRef(projectId, laterRestrictedTask.id)))).toContain(laterRestrictedBody)
    linkRestrictedTask(store, projectId, laterRestrictedTask.id, 'ucr-fix-02-late-restricted')

    const beforeGroup = reader.read(groupRef(projectId))
    expect(beforeGroup.items.some((i) => i.id === sharedMsg.messageId)).toBe(true)
    expect(beforeGroup.items.find((i) => i.id === groupQuoteId)?.quotedRef).toMatchObject({ authorized: true })
    expect(beforeGroup.items.find((i) => i.id === groupQuoteId)?.quotedRef?.excerpt).toContain(secretBody)
    expect(JSON.stringify(reader.read(taskRef(projectId, dstTask.id)))).toContain(secretBody)

    revokeWorkerArtifactShare(store, { shareId, actor: 'ceo', reason: 'UCR-FIX-02 撤销外部 Share' })

    const afterGroup = reader.read(groupRef(projectId))
    expect(afterGroup.items.some((i) => i.id === sharedMsg.messageId)).toBe(false)
    expect(afterGroup.items.find((i) => i.id === groupQuoteId)?.quotedRef).toEqual({
      messageId: sharedMsg.messageId, authorized: false, authorLabel: null, excerpt: null, taskId: null
    })
    expect(JSON.stringify(afterGroup)).not.toContain(secretBody)
    expect(JSON.stringify(afterGroup)).not.toContain(secretTitle)
    expect(JSON.stringify(afterGroup)).not.toContain(secretPath)

    // 原产任务自身合法产物（无外部 shareId 依赖）在群与原产任务讨论中仍可见
    expect(afterGroup.items.some((i) => i.id === ownPubMsg.messageId)).toBe(true)
    expect(afterGroup.items.find((i) => i.id === groupOwnQuoteId)?.quotedRef).toMatchObject({ authorized: true })
    expect(afterGroup.items.find((i) => i.id === groupOwnQuoteId)?.quotedRef?.excerpt).toContain(ownBody)

    expect(afterGroup.items.some((i) => i.id === laterRestrictedMsg.messageId)).toBe(false)
    expect(afterGroup.items.find((i) => i.id === groupLaterRestrictedQuoteId)?.quotedRef).toEqual({
      messageId: laterRestrictedMsg.messageId, authorized: false, authorLabel: null, excerpt: null, taskId: null
    })
    expect(JSON.stringify(afterGroup)).not.toContain(laterRestrictedBody)
    const laterRestrictedDiscussion = reader.read(taskRef(projectId, laterRestrictedTask.id))
    expect(laterRestrictedDiscussion.items.some((i) => i.id === laterRestrictedMsg.messageId)).toBe(false)
    expect(JSON.stringify(laterRestrictedDiscussion)).not.toContain(laterRestrictedBody)

    const dstDiscussion = reader.read(taskRef(projectId, dstTask.id))
    expect(dstDiscussion.items.some((i) => i.id === sharedMsg.messageId)).toBe(false)
    expect(JSON.stringify(dstDiscussion)).not.toContain(secretBody)
    expect(JSON.stringify(dstDiscussion)).not.toContain(secretTitle)
    expect(JSON.stringify(dstDiscussion)).toContain(dstPlainBody)
    expect(dstDiscussion.items.some((i) => i.id === dstPlainMsg.messageId)).toBe(true)

    const otherDiscussion = reader.read(taskRef(projectId, otherTask.id))
    expect(otherDiscussion.items.find((i) => i.id === otherTaskQuoteId)?.quotedRef).toEqual({
      messageId: sharedMsg.messageId, authorized: false, authorLabel: null, excerpt: null, taskId: null
    })
    expect(JSON.stringify(otherDiscussion)).not.toContain(secretBody)

    const srcDiscussion = reader.read(taskRef(projectId, srcTask.id))
    expect(srcDiscussion.items.some((i) => i.id === ownPubMsg.messageId)).toBe(true)
    expect(srcDiscussion.items.some((i) => i.id === ownTaskMsg.messageId)).toBe(true)
    expect(JSON.stringify(srcDiscussion)).toContain(ownBody)
    expect(JSON.stringify(srcDiscussion)).toContain(ownTaskBody)
  })

  it('跨项目 quotedMessageRef（含伪造 projectId）一律拒绝', () => {
    const { store, projectId, reader } = setup()
    const other = store.createProject({ name: '另一个项目', category: '玩具' })
    const foreign = sendTeamMessage(store, {
      send: teamSend(other.id, '别项目的秘密内容')
    })
    const member = addAgentMember(store, projectId, '成员')

    const spoofed = reader.resolveQuotedMessageRef(
      { sourceKind: 'team_message', projectId, messageId: foreign.messageId },
      { projectId, targetMemberId: member }
    )
    expect(spoofed.authorized).toBe(false)
    expect(JSON.stringify(spoofed)).not.toContain('别项目的秘密内容')
    void other
  })

  it('U20：通过 linkedBotMessages 原卡调用 bot.act 只执行一次，群与管家私聊读取同步 actedAt', async () => {
    const { store, projectId, managerId, dir, reader } = setup()
    const approval = store.createApproval({
      projectId,
      kind: 'publish_confirm',
      title: '发布审批单',
      detail: '发布前确认'
    })
    const card = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'needs_you',
      text: '请审批发布',
      audience: 'team',
      conversationKey: `group:${projectId}`,
      actions: [{ id: 'reject-1', label: '驳回', recommended: false, type: 'reject_publish', taskId: null, approvalId: approval.id }]
    })
    projectBotMessagesToTeam(store, projectId, [card])

    const bot = createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: dir,
      getSkills: () => [],
      runTask: async () => {
        throw new Error('本用例不应触发任务执行')
      },
      interpretConversation: async () => {
        throw new Error('本用例不应触发模型解释')
      }
    })

    const before = reader.read(groupRef(projectId))
    const cardView = before.items.find((i) => i.blocks.some((b) => b.kind === 'approval' && b.sourceMessageId === card.id))!
    const approvalBlock = cardView.blocks.find((b) => b.kind === 'approval')
    expect(approvalBlock).toEqual({ kind: 'approval', sourceMessageId: card.id })
    const originalCard = before.linkedBotMessages[card.id]!
    expect(originalCard.actedAt).toBeNull()

    await bot.act(projectId, originalCard.id, originalCard.actions[0]!.id, '文案需调整')
    await expect(bot.act(projectId, originalCard.id, originalCard.actions[0]!.id)).rejects.toThrow('该消息的操作已执行过')

    expect(store.getApproval(approval.id)?.status).toBe('rejected')
    const afterGroup = reader.read(groupRef(projectId))
    const groupLinked = afterGroup.linkedBotMessages[card.id]!
    expect(groupLinked.actedAt).not.toBeNull()
    expect(groupLinked.actions[0]?.id).toBe('reject-1')
    const groupRowAfter = afterGroup.items.find((i) => i.id === cardView.id)!
    expect(groupRowAfter.revision).toBe(cardView.revision + 1)

    const managerDirect = reader.read(directRef(projectId, managerId))
    expect(managerDirect.linkedBotMessages[card.id]?.actedAt).toBe(groupLinked.actedAt)
  })

  it('任务讨论区合并 team_messages、audit change/quality 与 task_handoffs，批量 linkedHandoffs 按查看者鉴权并支持筛选', () => {
    const { store, projectId, userId, reader } = setup()
    const task = store.createTask({ projectId, title: '主图脚本任务', agentRole: 'creative' })
    const c1 = sendTeamMessage(store, { send: teamSend(projectId, '首条任务评论', { taskId: task.id }), authorMemberId: userId })
    sendTeamMessage(store, { send: teamSend(projectId, '追问一下进度', { taskId: task.id, replyToId: c1.messageId, mode: 'ask' }), authorMemberId: userId })
    recordAudit(store, {
      projectId,
      taskId: task.id,
      actor: 'manager',
      action: 'task.plan_patch',
      decision: 'allowed',
      reason: '调整交付节点'
    })
    recordAudit(store, {
      projectId,
      taskId: task.id,
      actor: 'manager',
      action: 'task.quality_review',
      decision: 'allowed',
      reason: '质检通过'
    })
    const handoff = recordTaskHandoff(store, { projectId, taskId: task.id, eventId: 'handoff-evt-1' })

    const page = reader.read(taskRef(projectId, task.id))
    expect(page.items.some((i) => i.source.kind === 'team_message' && i.blocks.some((b) => b.kind === 'text' && b.text === '首条任务评论'))).toBe(true)
    const eventKinds = page.items.flatMap((i) => i.blocks).flatMap((b) => (b.kind === 'timeline_event' ? [b.eventKind] : []))
    expect(eventKinds).toEqual(expect.arrayContaining(['change', 'quality']))
    expect(page.items.flatMap((i) => i.blocks).some((b) => b.kind === 'handoff' && b.handoffId === handoff.id)).toBe(true)
    expect(page.linkedHandoffs[handoff.id]?.taskId).toBe(task.id)

    const changesOnly = reader.read(taskRef(projectId, task.id), { taskFilter: 'changes' })
    expect(changesOnly.items.length).toBeGreaterThan(0)
    expect(changesOnly.items.every((i) => i.blocks.every((b) => b.kind === 'timeline_event' && b.eventKind === 'change'))).toBe(true)

    const handoffOnly = reader.read(taskRef(projectId, task.id), { taskFilter: 'handoff' })
    expect(handoffOnly.items.every((i) => i.blocks.some((b) => b.kind === 'handoff'))).toBe(true)
    expect(handoffOnly.linkedHandoffs[handoff.id]).toBeDefined()

    // 无该任务授权的 Agent 查看者拿不到 linkedHandoffs 正文（块降级为 status）
    const outsider = addAgentMember(store, projectId, '外部成员')
    const memberView = reader.read(taskRef(projectId, task.id), { viewer: { memberId: outsider }, taskFilter: 'handoff' })
    expect(Object.keys(memberView.linkedHandoffs)).toHaveLength(0)
    expect(memberView.items.flatMap((i) => i.blocks).some((b) => b.kind === 'handoff')).toBe(false)
  })

  it('BUG-02：task.transition 在两条读取路径均归 change，changes 返回而 discuss/quality 不返回', () => {
    const { store, projectId, userId, reader } = setup()
    const task = store.createTask({ projectId, title: '审计分类核对任务', agentRole: 'creative' })
    sendTeamMessage(store, {
      send: teamSend(projectId, '人工讨论评论', { taskId: task.id }),
      authorMemberId: userId
    })

    const writeAudit = (action: string, reason: string) =>
      recordAudit(store, { projectId, taskId: task.id, actor: 'manager', action, decision: 'allowed', reason })

    const transitionAudit = writeAudit('task.transition', '状态流转：running -> review')
    const updatedAudit = writeAudit('task.updated', '修改任务优先级')
    writeAudit('task.plan_patch', '调整计划')
    writeAudit('task.quality_review', '质检通过')
    const reviewBlocked = writeAudit('task.review_blocked', '缺少候选产物，验收被拦截')
    const reviewReopened = writeAudit('task.quality_review_reopened', '新候选产生，质检任务重开')
    const reviewRework = writeAudit('task.review_rework_started', '返工任务已启动')
    const reviewDelivery = writeAudit('manager.action.review_delivery', 'Manager 验收交付动作')

    expect(taskAuditKind('task.transition')).toBe('change')
    expect(taskAuditKind('task.updated')).toBe('change')
    expect(taskAuditKind('manager.plan_patch_applied')).toBe('change')
    expect(taskAuditKind('task.dependencies_updated')).toBe('change')
    expect(taskAuditKind('task.handoff_recorded')).toBe('handoff')
    expect(taskAuditKind('task.quality_review')).toBe('quality')
    expect(taskAuditKind('task.review_approved')).toBe('quality')
    expect(taskAuditKind('task.review_rejected')).toBe('quality')
    expect(taskAuditKind('coordinator.plan')).toBe('system')
    expect(taskAuditKind('plan.proposal_rejected')).toBe('system')
    expect(taskAuditKind(reviewBlocked.action)).toBe('system')
    expect(taskAuditKind(reviewReopened.action)).toBe('system')
    expect(taskAuditKind(reviewRework.action)).toBe('system')
    expect(taskAuditKind(reviewDelivery.action)).toBe('system')

    const ref = taskRef(projectId, task.id)
    const changesViaTimeline = getTaskTimeline(store, projectId, task.id, { filter: 'changes', limit: 50 }).items
    const changesViaReader = reader.read(ref, { taskFilter: 'changes', limit: 50 })
      .items.filter((item) => item.source.kind === 'task_event')
    expect(changesViaTimeline.some((item) => item.sourceKey === `audit:${transitionAudit.id}`)).toBe(true)
    expect(changesViaTimeline.some((item) => item.sourceKey === `audit:${updatedAudit.id}`)).toBe(true)
    expect(changesViaReader.some((item) => item.id === `audit:${transitionAudit.id}`)).toBe(true)
    expect(changesViaReader.some((item) => item.id === `audit:${updatedAudit.id}`)).toBe(true)

    for (const filter of ['discuss', 'quality'] as const) {
      const timelineItems = getTaskTimeline(store, projectId, task.id, { filter, limit: 50 }).items
      const readerItems = reader.read(ref, { taskFilter: filter, limit: 50 }).items
      expect(timelineItems.some((item) => item.sourceKey === `audit:${transitionAudit.id}`)).toBe(false)
      expect(readerItems.some((item) => item.id === `audit:${transitionAudit.id}`)).toBe(false)
      expect(readerItems.every((item) => filter === 'discuss' ? item.source.kind === 'team_message' : true)).toBe(true)
    }

    const qualityViaTimeline = getTaskTimeline(store, projectId, task.id, { filter: 'quality', limit: 50 }).items
    const qualityViaReader = reader.read(ref, { taskFilter: 'quality', limit: 50 }).items
    expect(qualityViaTimeline.length).toBeGreaterThan(0)
    expect(qualityViaTimeline.every((item) => item.kind === 'quality')).toBe(true)
    for (const excluded of [reviewBlocked, reviewReopened, reviewRework, reviewDelivery]) {
      expect(qualityViaTimeline.some((item) => item.sourceId === excluded.id)).toBe(false)
      expect(qualityViaReader.some((item) => item.id === `audit:${excluded.id}`)).toBe(false)
    }

    const discussViaTimeline = getTaskTimeline(store, projectId, task.id, { filter: 'discuss', limit: 50 }).items
    expect(discussViaTimeline.some((item) => item.body === '人工讨论评论')).toBe(true)
  })
})
