import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createBotRuntime } from '../bot/runtime'
import type { ConversationInterpreter } from '../bot/conversation'
import { ConversationMessageReader } from '../chat/conversation-message-reader'
import { updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import {
  ensureDefaultTeam,
  initializeTeamProject,
  sendTeamMessage
} from '../db/team-collaboration'
import { getBotMessageQuotedRef, listBotMessageQuotedRefs } from '../db/bot-message-quotes'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import { recordTeamContinuity } from '../db/team-contexts'
import { createMemberProfileRepository } from '../members/member-profile-repository'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'

const cleanups: Array<() => void> = []
const dirs: string[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { fn() } catch { /* ignore */ }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'd5e-mgr-quote-'))
  dirs.push(dir)
  const store = new AdeStore(join(dir, 'store.sqlite'))
  cleanups.push(() => { try { store.close() } catch { /* ignore */ } })
  const projectId = store.createProject({ name: '管家引用复审', category: '玩具' }).id
  // 经典对话路径用例：默认解锁后需显式关闭 Manager（§2.6）
  updateManagerSettings(store, projectId, { enabled: false })
  initializeTeamProject(store, projectId)
  const team = ensureDefaultTeam(store, projectId)
  store.setRuntimeBinding({
    projectId,
    agentRole: 'coordinator',
    runtimeId: 'cli_codex',
    modelOverride: null,
    effort: null
  })
  return { store, projectId, managerId: team.manager.id, userId: team.user.id }
}

function directRef(projectId: string, memberId: string) {
  return {
    kind: 'member_direct' as const,
    projectId,
    conversationId: `direct:${projectId}:${memberId}` as `direct:${string}:${string}`,
    memberId
  }
}

describe('复审1：BOT_SEND 结构化 quotedMessageRef 双向鉴权、持久化指针、撤权与幂等', () => {
  it('仅持久化指针不存正文；双方授权时模型前注入摘要，任一方无权或撤权后 UI 与模型同步脱敏，重放幂等', async () => {
    const { store, projectId, managerId } = setup()
    const task = store.createTask({ projectId, title: '受限讨论任务XYZ', agentRole: 'research' })
    const secretBody = '秘密群转私聊引用原文-不可复制正文-8848'
    const source = sendTeamMessage(store, {
      send: {
        projectId,
        clientRequestId: 'mgr-quote-src-1',
        operationKind: 'message',
        text: secretBody,
        mode: 'discuss',
        taskId: task.id,
        publishToProject: false
      }
    })
    store.db.prepare("UPDATE team_messages SET visibility = 'task', published_to_project_at = NULL WHERE id = ?").run(source.messageId)
    const source2 = sendTeamMessage(store, {
      send: { projectId, clientRequestId: 'mgr-quote-src-2', operationKind: 'message', text: '第二条公开群消息', mode: 'discuss' }
    })
    const quotedMessageRef = { sourceKind: 'team_message' as const, projectId, messageId: source.messageId }

    const prompts: string[] = []
    const interpret: ConversationInterpreter = async ({ text }) => {
      prompts.push(text)
      return { intent: 'chat', reply: '管家收到', goalText: null, control: null, modelUsed: 'fake-model' }
    }
    const bot = createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: join(store.dbPath ?? tmpdir(), 'bot-data'),
      getSkills: () => [],
      interpretConversation: interpret
    })
    const reader = new ConversationMessageReader(store)

    // 查看者（人类操作者）可见源消息，但目标 Manager 尚无任务授权：不注入摘要，UI 脱敏，指针仍持久化。
    const first = await bot.sendIdempotent(projectId, '先问管家这条怎么看', {
      clientRequestId: 'bot-quote-req-1',
      quotedMessageRef
    })
    expect(first.sendState).toBe('completed')
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('先问管家这条怎么看')
    expect(prompts[0]).not.toContain(secretBody)
    expect(prompts[0]).not.toContain('引用消息摘要')

    const firstUserId = first.sendState === 'completed' ? first.messages[0]!.id : ''
    expect(store.getBotMessage(firstUserId)?.text).toBe('先问管家这条怎么看')
    expect(store.getBotMessage(firstUserId)?.text).not.toContain(secretBody)
    expect(getBotMessageQuotedRef(store, firstUserId)?.quotedMessageRef).toEqual(quotedMessageRef)
    const firstPage = reader.read(directRef(projectId, managerId), { limit: 20 })
    const firstUserItem = firstPage.items.find((i) => i.id === firstUserId)!
    expect(firstUserItem.quotedRef).toMatchObject({ authorized: false, excerpt: null, authorLabel: null, taskId: null })
    expect(firstUserItem.blocks[0]?.kind).toBe('quoted_message')
    expect(JSON.stringify(firstPage)).not.toContain(secretBody)

    // 给目标 Manager 授权后：模型 prompt 注入宿主生成摘要，私聊历史展示鉴权后的引用块。
    store.db
      .prepare('INSERT INTO team_member_task_grants (project_id, member_id, task_id, granted_by, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(projectId, managerId, task.id, 'user', new Date().toISOString())
    const second = await bot.sendIdempotent(projectId, '现在结合引用继续讨论', {
      clientRequestId: 'bot-quote-req-2',
      quotedMessageRef
    })
    expect(second.sendState).toBe('completed')
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('引用消息摘要')
    expect(prompts[1]).toContain(secretBody)
    const secondUserId = second.sendState === 'completed' ? second.messages[0]!.id : ''
    const secondPage = reader.read(directRef(projectId, managerId), { limit: 20 })
    const secondUserItem = secondPage.items.find((i) => i.id === secondUserId)!
    expect(secondUserItem.quotedRef?.authorized).toBe(true)
    expect(secondUserItem.quotedRef?.excerpt).toContain(secretBody)
    expect(secondUserItem.blocks.map((b) => b.kind)).toEqual(['quoted_message', 'text'])
    expect(secondUserItem.blocks[1]).toEqual({ kind: 'text', text: '现在结合引用继续讨论', format: 'markdown' })

    // 已完成账本重放：不重复模型、不重复 user 消息、不重复指针；异 payload 同 ID 冲突。
    const replay = await bot.sendIdempotent(projectId, '现在结合引用继续讨论', {
      clientRequestId: 'bot-quote-req-2',
      quotedMessageRef
    })
    expect(replay).toEqual(second)
    expect(prompts).toHaveLength(2)
    expect(Number((store.db.prepare('SELECT COUNT(*) AS n FROM bot_messages WHERE project_id = ? AND text = ?').get(projectId, '现在结合引用继续讨论') as { n: number }).n)).toBe(1)
    expect(listBotMessageQuotedRefs(store, [secondUserId]).size).toBe(1)
    await expect(bot.sendIdempotent(projectId, '现在结合引用继续讨论', {
      clientRequestId: 'bot-quote-req-2',
      quotedMessageRef: { sourceKind: 'team_message', projectId, messageId: source2.messageId }
    })).rejects.toThrow(/REQUEST_CONFLICT/)
    await expect(bot.sendIdempotent(projectId, '非法引用', {
      clientRequestId: 'bot-quote-bad-1',
      quotedMessageRef: { sourceKind: 'team_message', messageId: 'x' } as never
    })).rejects.toThrow(/QUOTED_MESSAGE_REF_INVALID/)
    await expect(bot.sendIdempotent(projectId, '跨项目引用', {
      clientRequestId: 'bot-quote-cross',
      quotedMessageRef: { sourceKind: 'team_message', projectId: 'other-project', messageId: source.messageId }
    })).rejects.toThrow(/QUOTED_MESSAGE_REF_INVALID/)

    // 查看者侧反向鉴权：另一 Agent 查看者无权时，即便目标 Manager 有权也不返回摘要。
    const agentB = inviteTeamMember(store, { projectId, displayName: '无授权旁观者', role: 'research' }).memberId
    expect(
      reader.resolveQuotedMessageRef(quotedMessageRef, {
        projectId,
        viewer: { memberId: agentB },
        targetMemberId: managerId
      }).authorized
    ).toBe(false)

    // 撤权后：已发送的 user 历史引用立刻脱敏，正文零残留；重试前模型侧也不再注入。
    store.db
      .prepare('DELETE FROM team_member_task_grants WHERE project_id = ? AND member_id = ? AND task_id = ?')
      .run(projectId, managerId, task.id)
    const afterRevoke = reader.read(directRef(projectId, managerId), { limit: 20 })
    expect(JSON.stringify(afterRevoke)).not.toContain(secretBody)
    const redactedItems = afterRevoke.items.filter((i) => i.quotedRef)
    expect(redactedItems.length).toBeGreaterThanOrEqual(2)
    for (const item of redactedItems) {
      expect(item.quotedRef).toEqual({
        messageId: source.messageId,
        authorized: false,
        authorLabel: null,
        excerpt: null,
        taskId: null
      })
    }
  })
})

describe('复审5：MemberProfileRepository presence / recentArtifactRefs / continuity 真实记录投影与 DTO 键对齐', () => {
  it('从任务、投递/会话、assets 与 team_continuity_records 投影，不硬编码空值', () => {
    const { store, projectId } = setup()
    const memberId = inviteTeamMember(store, {
      projectId,
      displayName: '研究员甲',
      role: 'research'
    }).memberId
    const task = store.createTask({ projectId, title: '进行中任务', agentRole: 'research' })
    store.db
      .prepare("UPDATE tasks SET status = 'running', assignee_member_id = ?, assignee = '研究员甲' WHERE id = ?")
      .run(memberId, task.id)
    store.db
      .prepare(
        `INSERT INTO assets (id, project_id, task_id, kind, file_path, sha256, created_at, version_no)
         VALUES ('asset-review-1', ?, ?, 'markdown', '/tmp/asset-review-1.md', 'hash1', ?, 1)`
      )
      .run(projectId, task.id, new Date().toISOString())
    recordTeamContinuity(store, {
      projectId,
      memberId,
      contextKey: 'direct',
      continuityMode: 'resumed',
      reason: '原生会话续接核实一致'
    })
    const session = store.createAgentSession({
      projectId,
      agentRole: 'research',
      runtimeId: 'cli_codex',
      surface: 'panel'
    })
    store.db.prepare("UPDATE agent_sessions SET member_id = ?, context_key = 'direct' WHERE id = ?").run(memberId, session.id)
    const repo = createMemberProfileRepository(store, {
      sessionPresence: (id) => (id === session.id ? 'busy' : 'online')
    })
    const detail = repo.getDetail(projectId, memberId)!
    expect(detail.work?.currentTaskIds).toContain(task.id)
    expect(detail.work?.recentArtifactRefs).toEqual(['artifact:asset-review-1'])
    expect(detail.work?.continuity).toBe('resumed')
    expect(detail.presence).toBe('busy')

    expect(Object.keys(detail).sort()).toEqual([
      'capabilities', 'displayName', 'effectiveRuntimeSource', 'instructions', 'kind',
      'memberId', 'mentionLabel', 'presence', 'profileRevision', 'projectId',
      'role', 'runtimePreference', 'shortId', 'status', 'tagline', 'work'
    ].sort())
    expect('instructions' in repo.getSummary(projectId, memberId)!).toBe(false)

    store.db.prepare("UPDATE team_members SET status = 'inactive' WHERE id = ?").run(memberId)
    expect(repo.getDetail(projectId, memberId)!.presence).toBe('offline')
  })
})
