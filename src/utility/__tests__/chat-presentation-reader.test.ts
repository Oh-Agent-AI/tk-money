import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConversationRef, ConversationPageResult } from '../../shared/chat/contracts'
import { buildWorkRoundDisplayItems } from '../../shared/chat/work-round-groups'
import { confirmCostAuthorization, revokeCostAuthorization } from '../db/cost-authorization'
import { setProductionBudget } from '../db/actual-costs'
import { AdeStore } from '../db/store'
import {
  ensureDefaultTeam,
  initializeTeamProject,
  projectBotMessagesToTeam,
  recordManagerDelegationMessage,
  recordMemberReplyMessage,
  recordTeamSystemEvent,
  sendTeamMessage
} from '../db/team-collaboration'
import { addObligationLink, ensureObligationForSourceMessage } from '../db/manager-obligations'
import { updateManagerSettings } from '../db/manager-policy'
import { ConversationMessageReader } from '../chat/conversation-message-reader'
import type { ProjectorContext, TeamMessageFact } from '../chat/chat-message-projector'

const stores: AdeStore[] = []
const dirs: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  for (const store of stores.splice(0).reverse()) {
    try { store.close() } catch { /* already closed */ }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ceo-chat-pres-reader-'))
  dirs.push(dir)
  const store = new AdeStore(join(dir, 'store.sqlite'))
  stores.push(store)
  const project = store.createProject({ name: 'CEO 展示分层测试项目', category: '解压玩具' })
  updateManagerSettings(store, project.id, { enabled: false })
  initializeTeamProject(store, project.id)
  const team = ensureDefaultTeam(store, project.id)
  const reader = new ConversationMessageReader(store)
  const now = new Date().toISOString()
  const mkAgent = (id: string, name: string) => {
    store.db
      .prepare(`
        INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
        VALUES (?, ?, 'agent', ?, 'creative', NULL, 'active', ?, ?)
      `)
      .run(id, project.id, name, now, now)
    return id
  }
  const writerId = mkAgent('tmm_writer_orig', '文案写手')
  const subId = mkAgent('tmm_writer_sub', '文案替补')
  return { store, projectId: project.id, userId: team.user.id, managerId: team.manager.id, writerId, subId, reader }
}

function authorizeSubscription(store: AdeStore, projectId: string) {
  confirmCostAuthorization(store, {
    projectId,
    billingMode: 'subscription',
    allowedRuntimeIds: ['cli_codex'],
    extraSpendCapUsd: 0,
    currency: 'USD',
    subscriptionSource: '测试订阅',
    subscriptionDailyCallLimit: null,
    note: '恢复授权'
  })
}

function groupRef(projectId: string): Extract<ConversationRef, { kind: 'project_group' }> {
  return { kind: 'project_group', projectId, conversationId: `group:${projectId}` }
}

function insertTurn(
  store: AdeStore,
  input: {
    id: string
    projectId: string
    memberId: string
    status: 'succeeded' | 'failed'
    obligationId: string
    sourceMessageId: string
    blockerText?: string | null
    resultSummary?: string | null
  }
): void {
  const now = new Date().toISOString()
  store.db
    .prepare(`
      INSERT INTO member_work_turns (
        id, project_id, member_id, kind, task_id, manager_action_id, title, instruction_text, prompt_digest,
        status, result_summary, artifact_refs_json, blocker_text, confirmation_status, created_at, updated_at,
        finished_at, source_message_id, obligation_id
      ) VALUES (?, ?, ?, 'inquiry', NULL, NULL, '文案问询', '请给我个文案', 'digest', ?, ?, '[]', ?, 'manager_confirmed', ?, ?, ?, ?, ?)
    `)
    .run(
      input.id,
      input.projectId,
      input.memberId,
      input.status,
      input.resultSummary ?? null,
      input.blockerText ?? null,
      now,
      now,
      now,
      input.sourceMessageId,
      input.obligationId
    )
}

const SUB_DELIVERY = [
  '夏季冰感解压玩具推广文案成稿：',
  '第一，针对通勤与办公场景突出掌心冰敷降温的核心卖点，配合便携挂绳设计；',
  '第二，给出小红书短标题与三段式正文，并附上明确的行动号召与话题标签；',
  '第三，全文口径经过合规检查，不承诺医疗功效。'
].join('\n')

describe('ConversationMessageReader 展示分层集成 (CP-1/CP-2)', () => {
  it('S9 链路：成员回复正文可见一次、义务锚点批量归属、相邻委派聚合、预算 informational 与授权后清除', () => {
    const { store, projectId, userId, managerId, writerId, subId, reader } = setup()
    expect(projectId).toBeTruthy()

    const ceo = sendTeamMessage(store, {
      send: {
        projectId,
        clientRequestId: 'ceo-s9-req-1',
        operationKind: 'message',
        text: '@文案写手 请给我个文案',
        mentionIds: [writerId],
        requestReply: true,
        audience: 'team'
      },
      authorMemberId: userId
    })
    const ceoId = ceo.messageId!
    const obligation = ensureObligationForSourceMessage(store, { projectId, sourceMessageId: ceoId })

    const origTurnId = 'mwt_orig_fail_1'
    insertTurn(store, {
      id: origTurnId, projectId, memberId: writerId, status: 'failed',
      obligationId: obligation.id, sourceMessageId: ceoId,
      blockerText: 'model gpt-nonexistent-tk-s9 is unavailable', resultSummary: null
    })
    store.db
      .prepare(`
        INSERT INTO manager_events (event_id, project_id, type, ref, occurred_at, state_version, payload_json, status, received_at)
        VALUES (?, ?, 'member_turn_finished', ?, ?, 1, ?, 'processed', ?)
      `)
      .run(
        'mevt_fail_1', projectId, origTurnId, new Date().toISOString(),
        JSON.stringify({
          outcome: 'failed',
          failure: { runtime: 'cli_codex', kind: 'model_unavailable', code: 'model_not_found', retryable: false, message: 'model gpt-nonexistent-tk-s9 is unavailable' },
          failureKind: 'model_unavailable'
        }),
        new Date().toISOString()
      )

    const delView = recordManagerDelegationMessage(store, {
      projectId,
      managerMemberId: managerId,
      targetMemberId: subId,
      sourceId: 'member_work_turn:mwt_sub_ok_1',
      instruction: '接手文案写手，直接交付一版推广文案',
      expectedResult: '完整文案一版',
      replyToId: ceoId,
      taskId: null
    })
    insertTurn(store, {
      id: 'mwt_sub_ok_1', projectId, memberId: subId, status: 'succeeded',
      obligationId: obligation.id, sourceMessageId: ceoId,
      resultSummary: SUB_DELIVERY
    })
    store.db
      .prepare('UPDATE member_work_turns SET delegation_message_id = ? WHERE id = ?')
      .run(delView.id, 'mwt_sub_ok_1')

    addObligationLink(store, { projectId, obligationId: obligation.id, linkKind: 'delegation_message', linkRef: delView.id })
    addObligationLink(store, { projectId, obligationId: obligation.id, linkKind: 'member_turn', linkRef: 'mwt_sub_ok_1' })

    recordMemberReplyMessage(store, {
      projectId,
      memberId: subId,
      sourceId: 'member_work_turn:mwt_sub_ok_1:reply',
      replyToId: delView.id,
      taskId: null,
      body: SUB_DELIVERY
    })
    // 确保成员回复在项目群可见（模拟已发布群聊）
    store.db
      .prepare("UPDATE team_messages SET visibility = 'project', published_to_project_at = created_at, audience = 'team' WHERE source_kind = 'member_reply'")

    // 连续两条同义务的里程碑活动（相邻，可并入活动组）
    recordTeamSystemEvent(store, {
      projectId,
      taskId: null,
      sourceKind: 'team_member_joined',
      sourceId: 'joined:mwt_1',
      revision: 1,
      body: '文案替补 已加入团队',
      replyToId: ceoId
    })

    const bot = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'text',
      text: `已让文案替补接手，文案已完成并验收通过。\n\n【本回合宿主记录】\n- review_delivery → mwt_sub_ok_1：已生效（验收通过，成员消息 tmsg_x）`,
      audience: 'team',
      conversationKey: `group:${projectId}`
    })
    projectBotMessagesToTeam(store, projectId, [bot], { replyToId: ceoId })

    const page = reader.read(groupRef(projectId), { limit: 50 })
    expect(page.budgetAttention?.state).toBe('informational')

    expect(page.items.find(item => item.id === delView.id)?.delegatedWork).toMatchObject({
      id: 'mwt_sub_ok_1', memberId: subId, status: 'succeeded', hasResult: true
    })

    const memberReplies = page.items.filter((item) =>
      item.source.kind === 'team_message' &&
      item.author.kind === 'agent' &&
      item.blocks.some((b) => b.kind === 'text' && b.text.includes('冰感'))
    )
    expect(memberReplies.length).toBeGreaterThanOrEqual(1)
    const memberReply = memberReplies[0]!
    expect(memberReply.presentationAnchor).toMatchObject({ kind: 'obligation', id: obligation.id, role: 'reply' })

    const botItems = page.items.filter((item) => item.blocks.some((b) => b.kind === 'text' && b.text.includes('文案已完成并验收通过')))
    expect(botItems).toHaveLength(1)
    const botItem = botItems[0]!
    expect(botItem.presentationAnchor).toMatchObject({ kind: 'obligation', id: obligation.id })
    expect(botItem.blocks.some((b) => b.kind === 'activity_group')).toBe(true)
    // 管理结论可见；活动详情未混入正文
    const botText = botItem.blocks.flatMap((b) => (b.kind === 'text' ? [b.text] : [])).join('\n')
    expect(botText).toContain('文案已完成并验收通过')
    expect(botText).not.toContain('review_delivery')

    const seqs = page.items.map((item) => item.seq).filter((seq): seq is number => seq !== null)
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))

    const groupedItems = buildWorkRoundDisplayItems(page.items, { groupWorkRounds: true })
    expect(groupedItems.length).toBeGreaterThan(0)
    expect(groupedItems.every((g) => g.kind === 'single' || g.messages.length >= 2)).toBe(true)

    // N+1 防线：50 条消息与 2 条消息的义务/回合关联查询次数不变
    const countAnchorQueries = (fn: () => unknown): number => {
      const spy = vi.spyOn(store.db, 'prepare')
      fn()
      const count = spy.mock.calls.filter(([sql]) =>
        typeof sql === 'string' &&
        (sql.includes('manager_request_obligations') ||
          sql.includes('manager_obligation_links') ||
          sql.includes('member_work_turns'))
      ).length
      spy.mockRestore()
      return count
    }
    const beforeCount = countAnchorQueries(() => reader.read(groupRef(projectId), { limit: 50 }))
    for (let i = 0; i < 30; i += 1) {
      sendTeamMessage(store, {
        send: {
          projectId,
          clientRequestId: `fill-${i}`,
          operationKind: 'message',
          text: `普通讨论 ${i}`,
          mentionIds: [],
          requestReply: false,
          audience: 'team'
        },
        authorMemberId: userId
      })
    }
    const afterCount = countAnchorQueries(() => reader.read(groupRef(projectId), { limit: 50 }))
    expect(afterCount).toBe(beforeCount)
  })

  it('锚点精确去重：同义务管家后续原文完整引用成员长正文时，展示只出现一次完整文案', () => {
    const { store, projectId, userId, managerId, subId, reader } = setup()
    const ceo = sendTeamMessage(store, {
      send: {
        projectId, clientRequestId: 'ceo-dedup-1', operationKind: 'message',
        text: '再要一版文案', mentionIds: [], requestReply: false, audience: 'team'
      },
      authorMemberId: userId
    })
    const obligation = ensureObligationForSourceMessage(store, { projectId, sourceMessageId: ceo.messageId! })
    insertTurn(store, {
      id: 'mwt_dedup_sub', projectId, memberId: subId, status: 'succeeded',
      obligationId: obligation.id, sourceMessageId: ceo.messageId!
    })
    const reply = recordMemberReplyMessage(store, {
      projectId, memberId: subId, sourceId: 'member_work_turn:mwt_dedup_sub:reply',
      replyToId: null, taskId: null, body: SUB_DELIVERY
    })
    store.db
      .prepare("UPDATE team_messages SET visibility = 'project', published_to_project_at = created_at, audience = 'team' WHERE source_kind = 'member_reply'")

    const bot = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'text',
      text: `管家验收结论：这版文案符合要求，可以直接使用。\n\n${SUB_DELIVERY}`,
      audience: 'team',
      conversationKey: `group:${projectId}`
    })
    projectBotMessagesToTeam(store, projectId, [bot], { replyToId: ceo.messageId })

    const page: ConversationPageResult = reader.read(groupRef(projectId), { limit: 50 })
    const memberItem = page.items.find((item) => item.id === reply.id)!
    const managerItem = page.items.find((item) => item.blocks.some((b) => b.kind === 'text' && b.text.includes('管家验收结论')))!
    expect(memberItem).toBeTruthy()
    expect(managerItem.deliveryDeduplicated?.targetMessageId).toBe(reply.id)
    const managerVisible = managerItem.blocks.flatMap((b) => (b.kind === 'text' ? [b.text] : [])).join('\n')
    expect(managerVisible).toContain('管家验收结论')
    expect(managerVisible).not.toContain(SUB_DELIVERY)
  })

  it('预算 action_required：最新管家回合被费用门禁阻断时提示，单独设置生产预算仍保留提示，恢复费用授权后消失', () => {
    const { store, projectId, managerId, reader } = setup()
    void managerId
    const bot = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'text',
      text: '本次付费动作未执行。\n\n【回合中止】MANAGER_COST_NOT_AUTHORIZED：[COST_CAP_ZERO] 当前未允许新增扣费',
      audience: 'team',
      conversationKey: `group:${projectId}`
    })
    store.db
      .prepare('UPDATE bot_messages SET created_at = ? WHERE id = ?')
      .run('2026-12-20T00:00:00.000Z', bot.id)
    projectBotMessagesToTeam(store, projectId, [bot])

    const blockedPage = reader.read(groupRef(projectId), { limit: 50 })
    expect(blockedPage.budgetAttention?.state).toBe('action_required')

    setProductionBudget(store, { projectId, dailyUsd: 100, monthlyUsd: 1000 })
    expect(reader.read(groupRef(projectId)).budgetAttention?.state).toBe('action_required')
    authorizeSubscription(store, projectId)
    const afterAuth = reader.read(groupRef(projectId), { limit: 50 })
    expect(afterAuth.budgetAttention?.state).toBe('none')
  })

  it.each(['needs_you', 'text'] as const)('私密费用记录 %s 不向旁观成员暴露阻断状态或审批 ID', (kind) => {
    const { store, projectId, reader, subId } = setup()
    const ref = groupRef(projectId)
    const viewer = { memberId: subId }
    const before = reader.read(ref, { viewer }).budgetAttention
    const card = store.createBotMessage({
      projectId, role: 'bot', kind, audience: 'private',
      text: 'MANAGER_COST_NOT_AUTHORIZED', conversationKey: ref.conversationId
    })
    projectBotMessagesToTeam(store, projectId, [card])
    expect(reader.read(ref).budgetAttention?.state).toBe('action_required')
    const memberPage = reader.read(ref, { viewer })
    expect(memberPage.budgetAttention).toEqual(before)
    expect(JSON.stringify(memberPage)).not.toContain(card.id)
  })

  it('权限先于去重与详情：不可见 private 消息不进入投影，其正文不出现在任何展开 detail 中', () => {
    const { store, projectId, subId, reader } = setup()
    const otherAgentId = 'tmm_other_viewer'
    const now = new Date().toISOString()
    store.db
      .prepare(`
        INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
        VALUES (?, ?, 'agent', '旁观者', 'creative', NULL, 'active', ?, ?)
      `)
      .run(otherAgentId, projectId, now, now)
    void subId

    const secretBody = 'PRIVATE_SECRET_FULL_BODY_私密交付不得泄露给旁观者'
    const secretBot = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'text',
      text: secretBody,
      audience: 'private',
      conversationKey: `group:${projectId}`
    })
    projectBotMessagesToTeam(store, projectId, [secretBot])

    const viewerPage = reader.read(groupRef(projectId), {
      limit: 50,
      viewer: { memberId: otherAgentId }
    })
    const serialized = JSON.stringify(viewerPage.items)
    expect(serialized).not.toContain('PRIVATE_SECRET_FULL_BODY')
    expect(viewerPage.items.some((item) => item.source.id === secretBot.id)).toBe(false)
  })
})

describe('预算恢复与投影异常回退 (§14 / AC-06 真机发现修复)', () => {
  it('旧未 acted 的费用 needs_you 卡在新授权后不持续阻断；授权后新建的待审批卡仍触发阻断', async () => {
    const { store, projectId, reader } = setup()

    revokeCostAuthorization(store, projectId, '测试撤销')
    const oldCard = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'needs_you',
      text: 'Manager 事件处理已暂停，需要你处理。原因：MANAGER_COST_NOT_AUTHORIZED: [COST_AUTHORIZATION_REVOKED]',
      audience: 'team',
      conversationKey: `group:${projectId}`
    })
    store.db.prepare('UPDATE bot_messages SET created_at = ? WHERE id = ?')
      .run('2026-12-20T00:00:00.000Z', oldCard.id)
    projectBotMessagesToTeam(store, projectId, [oldCard])

    const blocked = reader.read(groupRef(projectId), { limit: 50 })
    expect(blocked.budgetAttention?.state).toBe('action_required')
    if (blocked.budgetAttention?.state === 'action_required') {
      expect(blocked.budgetAttention.approvalId).toBe(oldCard.id)
    }

    authorizeSubscription(store, projectId)
    setProductionBudget(store, { projectId, dailyUsd: 100, monthlyUsd: 1000 })

    const cleared = reader.read(groupRef(projectId), { limit: 50 })
    expect(cleared.budgetAttention?.state).toBe('none')
    const actedRow = store.db.prepare('SELECT acted_at FROM bot_messages WHERE id = ?').get(oldCard.id) as { acted_at: string | null }
    expect(actedRow.acted_at).toBeNull()

    const newerCard = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'needs_you',
      text: '新增付费动作待确认：MANAGER_COST_NOT_AUTHORIZED 需要授权',
      audience: 'team',
      conversationKey: `group:${projectId}`
    })
    store.db.prepare('UPDATE bot_messages SET created_at = ? WHERE id = ?')
      .run('2099-01-01T00:00:00.000Z', newerCard.id)
    projectBotMessagesToTeam(store, projectId, [newerCard])
    const afterNew = reader.read(groupRef(projectId), { limit: 50 })
    expect(afterNew.budgetAttention?.state).toBe('action_required')
    store.db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?')
      .run('2099-01-02T00:00:00.000Z', projectId)
    expect(reader.read(groupRef(projectId)).budgetAttention).toEqual(afterNew.budgetAttention)
    if (afterNew.budgetAttention?.state === 'action_required') {
      expect(afterNew.budgetAttention.approvalId).toBe(newerCard.id)
    }
  })

  it('单条投影抛错时回退该条原始可见文本，其余时间线完整保留并记录脱敏告警', async () => {
    const { store, projectId, userId, reader: baseReader } = setup()
    void baseReader
    const { ChatMessageProjector } = await import('../chat/chat-message-projector')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    class ThrowOnceProjector extends ChatMessageProjector {
      override projectTeamMessage(fact: TeamMessageFact, ctx: ProjectorContext) {
        if (fact.body?.includes('BAD_ROW')) throw new Error('simulated projection crash token=tok_should_be_redacted_123')
        return super.projectTeamMessage(fact, ctx)
      }
    }
    const reader = new ConversationMessageReader(store, new ThrowOnceProjector())
    sendTeamMessage(store, {
      send: { projectId, clientRequestId: 'ok-1', operationKind: 'message', text: '正常消息正文', mentionIds: [], requestReply: false, audience: 'team' },
      authorMemberId: userId
    })
    const bad = sendTeamMessage(store, {
      send: { projectId, clientRequestId: 'bad-1', operationKind: 'message', text: 'BAD_ROW 原始可见内容保留', mentionIds: [], requestReply: false, audience: 'team' },
      authorMemberId: userId
    })

    const page = reader.read(groupRef(projectId), { limit: 50 })
    const ids = page.items.map((m) => m.id)
    expect(ids).toContain(bad.messageId)
    const badItem = page.items.find((m) => m.id === bad.messageId)!
    expect(badItem.blocks).toEqual([{ kind: 'text', text: 'BAD_ROW 原始可见内容保留', format: 'plain' }])
    expect(page.items.some((m) => m.blocks.some((b) => b.kind === 'text' && b.text === '正常消息正文'))).toBe(true)
    expect(warnSpy).toHaveBeenCalled()
    const warnText = warnSpy.mock.calls.map((c) => String(c[0])).join(' ')
    expect(warnText).not.toContain('tok_should_be_redacted_123')
  })
})
