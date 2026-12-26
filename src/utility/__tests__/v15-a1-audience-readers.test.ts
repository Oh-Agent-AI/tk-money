import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { projectConversationKey } from '../../shared/orchestrator-audience'
import { appendBotMessage } from '../bot/messages'
import {
  buildConversationContext,
  collectRecentWindow,
  renderContextAsText
} from '../bot/context'
import { createBotRuntime } from '../bot/runtime'
import { confirmCostAuthorization } from '../db/cost-authorization'
import { updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, routeTeamSend, sendTeamMessage } from '../db/team-collaboration'
import { ensureTeamContext } from '../db/team-contexts'
import {
  canMemberSeeMessageRow,
  getMemberGrantedRestrictedTaskIds,
  TeamDeliveryEngine
} from '../db/team-deliveries'
import { getTeamBrief, inspectTeamSourceRefs } from '../db/team-memory'
import { runTeamMemoryExtraction } from '../db/team-memory-jobs'
import { setTeamMemorySettings } from '../db/team-memory-settings'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { executeTeamMcpTool, resolveMcpTeamPrincipal } from '../mcp/team-tools'
import { getToolSpec } from '../tools/tool-registry'
import type { TeamMemoryModelRequest } from '../../shared/team-memory-contracts'
import { seedPassedMemberDeliveryTest } from './helpers/member-delivery-fixtures'

const dirs: string[] = []
const stores: AdeStore[] = []

afterEach(() => {
  for (const store of stores.splice(0).reverse()) {
    try {
      store.close()
    } catch {
      // ignore
    }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

function openStore(): { store: AdeStore; projectId: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tk-v15-a1-aud-'))
  dirs.push(dir)
  const store = new AdeStore(join(dir, 'ade.sqlite'))
  stores.push(store)
  const project = store.createProject({ name: '受众读取项目', category: 'SaaS', projectDir: dir })
  seedPassedMemberDeliveryTest(store, 'cli_codex')
  // 经典对话路径用例：默认解锁后需显式关闭 Manager（§2.6）
  updateManagerSettings(store, project.id, { enabled: false })
  return { store, projectId: project.id, dir }
}

function seedBot(
  store: AdeStore,
  projectId: string,
  text: string,
  options: {
    conversationKey?: string | null
    audience?: 'team' | 'control' | 'private'
    kind?: 'text' | 'summary'
    generatedBy?: string | null
    createdAt?: string
  } = {}
): string {
  return store.createBotMessage({
    projectId,
    role: 'bot',
    kind: options.kind ?? 'text',
    text,
    generatedBy: options.generatedBy ?? null,
    conversationKey: options.conversationKey === undefined ? projectConversationKey(projectId) : options.conversationKey,
    audience: options.audience ?? 'team',
    createdAt: options.createdAt
  }).id
}

describe('V1.5 A1 提示词窗口与受众过滤', () => {
  it('默认 team 窗口排除旧私聊归档、control 和 private', () => {
    const { store, projectId } = openStore()
    seedBot(store, projectId, 'TEAM_WINDOW_OK', { audience: 'team', createdAt: '2026-12-01T00:00:01.000Z' })
    seedBot(store, projectId, 'LEGACY_DM_MARKER', { conversationKey: null, audience: 'private', createdAt: '2026-12-01T00:00:02.000Z' })
    seedBot(store, projectId, 'CONTROL_WINDOW_MARKER', { audience: 'control', createdAt: '2026-12-01T00:00:03.000Z' })
    seedBot(store, projectId, 'PRIVATE_WINDOW_MARKER', { audience: 'private', createdAt: '2026-12-01T00:00:04.000Z' })
    seedBot(store, projectId, '旧摘要不得进入', {
      kind: 'summary',
      generatedBy: 'Codex · gpt',
      conversationKey: null,
      audience: 'private',
      createdAt: '2026-12-01T00:00:05.000Z'
    })
    seedBot(store, projectId, '当前会话摘要', {
      kind: 'summary',
      generatedBy: 'Codex · gpt',
      audience: 'team',
      createdAt: '2026-12-01T00:00:06.000Z'
    })

    const window = collectRecentWindow(store, projectId)
    const texts = window.map((item) => item.text).join('\n')
    expect(texts).toContain('TEAM_WINDOW_OK')
    expect(texts).not.toContain('LEGACY_DM_MARKER')
    expect(texts).not.toContain('CONTROL_WINDOW_MARKER')
    expect(texts).not.toContain('PRIVATE_WINDOW_MARKER')

    const excerpt = buildConversationContext(store, projectId, { recent: 'excerpt' })
    expect(excerpt.recentMessages.map((item) => item.text).join('\n')).not.toContain('LEGACY_DM_MARKER')
    // 旧摘要行不再注入（会话上下文注入规格 §6.7 → L9）：首回合带开场简报，摘要行仍不进摘录
    expect(excerpt.recentMessages.some((item) => item.text.includes('当前会话摘要'))).toBe(false)
    expect(excerpt.openingBrief).toContain('【开场简报】')
    expect(excerpt.openingBrief).not.toContain('当前会话摘要')
    expect(excerpt.openingBrief).not.toContain('旧摘要不得进入')

    const controlWindow = collectRecentWindow(store, projectId, 'control').map((item) => item.text).join('\n')
    expect(controlWindow).toContain('CONTROL_WINDOW_MARKER')
    expect(controlWindow).not.toContain('PRIVATE_WINDOW_MARKER')
    expect(controlWindow).not.toContain('LEGACY_DM_MARKER')

    const privateWindow = collectRecentWindow(store, projectId, 'private').map((item) => item.text).join('\n')
    expect(privateWindow).toContain('PRIVATE_WINDOW_MARKER')
    expect(privateWindow).toContain('CONTROL_WINDOW_MARKER')
  })

  it('公开回合不带待审批明细，管理回合可以带', () => {
    const { store, projectId } = openStore()
    store.createApproval({
      projectId,
      kind: 'publish_confirm',
      title: 'APPROVAL_DETAIL_MARKER',
      detail: '逐笔费用不得出现在公开回合'
    })
    const teamText = renderContextAsText(buildConversationContext(store, projectId))
    expect(teamText).not.toContain('APPROVAL_DETAIL_MARKER')
    expect(teamText).not.toContain('【待审批】')

    const controlText = renderContextAsText(buildConversationContext(store, projectId, { turnAudience: 'control' }))
    expect(controlText).toContain('APPROVAL_DETAIL_MARKER')
  })

  it('群提示词还原指针正文、按受众过滤，并与最近窗口按 bot 消息 id 去重', async () => {
    const { store, projectId, dir } = openStore()
    ensureDefaultTeam(store, projectId)
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })

    const managerReply = appendBotMessage(store, {
      projectId,
      kind: 'text',
      text: 'MANAGER_POINTER_BODY_MARKER',
      audience: 'team'
    })
    appendBotMessage(store, {
      projectId,
      kind: 'needs_you',
      text: 'CONTROL_CARD_BODY_MARKER',
      audience: 'control'
    })
    seedBot(store, projectId, 'LEGACY_PROMPT_MARKER', { conversationKey: null, audience: 'private' })
    for (let i = 0; i < 21; i += 1) {
      seedBot(store, projectId, `填充窗口-${i}`, {
        audience: 'team',
        createdAt: `2099-01-01T00:00:${String(i).padStart(2, '0')}.000Z`
      })
    }

    const captured: string[] = []
    const bot = createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: dir,
      getSkills: () => [],
      interpretConversation: async ({ text }) => {
        captured.push(text)
        return { intent: 'chat', reply: '收到', goalText: null, control: null, modelUsed: 'mock' }
      }
    })

    await routeTeamSend(store, bot, {
      projectId,
      clientRequestId: 'a1-manager-prompt',
      operationKind: 'message',
      text: '请根据刚才的回复继续'
    })

    expect(captured).toHaveLength(1)
    const prompt = captured[0]!
    expect(prompt).toContain('MANAGER_POINTER_BODY_MARKER')
    expect(prompt.split('MANAGER_POINTER_BODY_MARKER').length - 1).toBe(1)
    expect(prompt).not.toContain('CONTROL_CARD_BODY_MARKER')
    expect(prompt).not.toContain('LEGACY_PROMPT_MARKER')
    expect(managerReply.id).toBeTruthy()

    const windowAndGroup = `${collectRecentWindow(store, projectId).map((item) => item.text).join('\n')}\n${prompt}`
    expect(windowAndGroup.split('MANAGER_POINTER_BODY_MARKER').length - 1).toBe(1)
  })
})

describe('V1.5 A1 Agent 读取失败关闭', () => {
  it('canMemberSeeMessageRow 拒绝 control/private，即使持有受限任务授权', () => {
    const { store, projectId } = openStore()
    const team = ensureDefaultTeam(store, projectId)
    const invited = inviteTeamMember(
      store,
      {
        projectId,
        displayName: '执行Agent',
        role: 'research',
        runtimeId: 'cli_codex',
        mode: 'work',
        requestId: 'invite-a1-agent'
      },
      { actor: 'user', origin: 'manual' }
    )
    const now = new Date().toISOString()
    store.db.prepare(`
      INSERT INTO team_messages (
        id, project_id, seq, author_member_id, principal_id, origin_surface, source_kind, source_id,
        revision, mode, visibility, audience, body, reply_to_id, mention_ids_json, task_id, run_id,
        artifact_refs_json, published_to_project_at, client_request_id, operation_kind, created_at, updated_at
      ) VALUES (?, ?, 1, ?, ?, 'project', 'message', NULL, 1, 'discuss', 'restricted', 'control',
        'CONTROL_AGENT_LEAK', NULL, '[]', NULL, NULL, '[]', NULL, 'ctl-1', 'message', ?, ?)
    `).run('tmsg_control_a1', projectId, team.user.id, team.user.id, now, now)

    const row = store.db.prepare('SELECT * FROM team_messages WHERE id = ?').get('tmsg_control_a1') as Record<string, unknown>
    expect(
      canMemberSeeMessageRow(store, row, invited.memberId, ['task-granted'], ['task-granted'], null)
    ).toBe(false)
    expect(getMemberGrantedRestrictedTaskIds(store, projectId, invited.memberId)).toEqual([])
  })

  it('记忆、MCP 与未绑定 bot 会话读不到 control/private，且不回落到 manager', async () => {
    const { store, projectId, dir } = openStore()
    const team = ensureDefaultTeam(store, projectId)
    const invited = inviteTeamMember(
      store,
      {
        projectId,
        displayName: 'MCP Agent',
        role: 'research',
        runtimeId: 'cli_codex',
        mode: 'work',
        requestId: 'invite-a1-mcp'
      },
      { actor: 'user', origin: 'manual' }
    )
    sendTeamMessage(store, {
      send: {
        projectId,
        clientRequestId: 'team-visible-1',
        operationKind: 'message',
        text: 'TEAM_MEMORY_OK'
      }
    })
    const now = new Date().toISOString()
    store.db.prepare(`
      INSERT INTO team_messages (
        id, project_id, seq, author_member_id, principal_id, origin_surface, source_kind, source_id,
        revision, mode, visibility, audience, body, reply_to_id, mention_ids_json, task_id, run_id,
        artifact_refs_json, published_to_project_at, client_request_id, operation_kind, created_at, updated_at
      ) VALUES (?, ?, 99, ?, ?, 'project', 'message', NULL, 1, 'ask', 'restricted', 'private',
        'PRIVATE_MEMORY_LEAK', NULL, '[]', NULL, NULL, '[]', NULL, 'prv-1', 'message', ?, ?)
    `).run('tmsg_private_a1', projectId, team.user.id, team.user.id, now, now)

    const inspected = inspectTeamSourceRefs(store, projectId, [
      { kind: 'message', id: 'tmsg_private_a1', version: 1 }
    ])
    expect(inspected.ok).toBe(false)

    const brief = getTeamBrief(store, {
      projectId,
      viewer: { principalId: invited.memberId, authorizationVersion: 'auth-a1' }
    })
    expect(JSON.stringify(brief)).not.toContain('PRIVATE_MEMORY_LEAK')

    setTeamMemorySettings(store, projectId, {
      backgroundConsolidation: true,
      allowExternalExtraction: true,
      chatThresholdCount: 1
    })
    confirmCostAuthorization(store, {
      projectId,
      billingMode: 'pay_as_you_go',
      allowedRuntimeIds: ['cli_codex'],
      extraSpendCapUsd: 10,
      perCallCapUsd: 0.5,
      perCallCapEvidenceRef: 'a1-cap'
    })
    const prompts: string[] = []
    await runTeamMemoryExtraction(
      store,
      {
        projectId,
        trigger: 'chat_threshold',
        stream: { type: 'chat' },
        purpose: 'consolidation'
      },
      {
        external: true,
        runtimeId: 'cli_codex',
        extract: async (req: TeamMemoryModelRequest) => {
          prompts.push(req.prompt)
          return {
            payload: { facts: [{ text: 'ok', refs: [0] }], suggestions: [], openQuestions: [], nextActions: [] },
            costUsd: 0.1
          }
        }
      }
    )
    expect(prompts.join('\n')).not.toContain('PRIVATE_MEMORY_LEAK')

    const botSession = store.createAgentSession({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      purpose: 'interactive',
      surface: 'bot',
      nativeSessionId: 'native-bot-unbound'
    })
    const unbound = resolveMcpTeamPrincipal(store, botSession.id, {
      session: botSession,
      activeTurn: null,
      capabilityPassport: null,
      workspaceRoot: dir,
      stopBlocked: false
    })
    expect(unbound.ok).toBe(false)
    if (!unbound.ok) expect(unbound.code).toBe('TEAM_MEMBER_UNBOUND')

    const denied = await executeTeamMcpTool({
      store,
      sessionId: botSession.id,
      state: {
        session: botSession,
        activeTurn: { runId: null, aborted: false, turnId: 't-unbound' },
        capabilityPassport: null,
        workspaceRoot: dir,
        stopBlocked: false
      },
      toolName: 'ade_team_read_messages',
      args: {},
      requestId: 1
    })
    expect(denied.isError).toBe(true)
    expect(denied.content[0]?.text ?? '').toContain('TEAM_MEMBER_UNBOUND')
    expect(denied.content[0]?.text ?? '').not.toContain(team.manager.id)
  })

  it('没有 default 上下文时群提及投递到 default，不进入任务会话', () => {
    const { store, projectId } = openStore()
    ensureDefaultTeam(store, projectId)
    const invited = inviteTeamMember(
      store,
      {
        projectId,
        displayName: '投递Agent',
        role: 'research',
        runtimeId: 'cli_codex',
        mode: 'work',
        requestId: 'invite-a1-delivery'
      },
      { actor: 'user', origin: 'manual' }
    )
    const task = store.createTask({ projectId, title: '已有任务会话', agentRole: 'research' })
    ensureTeamContext(store, {
      projectId,
      memberId: invited.memberId,
      contextKey: `task:${task.id}`,
      taskId: task.id
    })

    sendTeamMessage(store, {
      send: {
        projectId,
        clientRequestId: 'mention-default-1',
        operationKind: 'message',
        text: '请在项目聊天里回答',
        mentionIds: [invited.memberId],
        requestReply: true
      }
    })

    const delivery = store.db
      .prepare('SELECT context_key FROM team_deliveries WHERE project_id = ? AND recipient_member_id = ?')
      .get(projectId, invited.memberId) as { context_key?: string } | undefined
    expect(delivery?.context_key).toBe('default')
  })

  it('Agent 投递提示词只含本条定向消息，不含群聊指针正文和 control 卡', async () => {
    const { store, projectId } = openStore()
    ensureDefaultTeam(store, projectId)
    const invited = inviteTeamMember(
      store,
      {
        projectId,
        displayName: '阅读Agent',
        role: 'research',
        runtimeId: 'cli_codex',
        mode: 'work',
        requestId: 'invite-a1-read'
      },
      { actor: 'user', origin: 'manual' }
    )
    appendBotMessage(store, {
      projectId,
      kind: 'text',
      text: 'TEAM_POINTER_FOR_AGENT',
      audience: 'team'
    })
    appendBotMessage(store, {
      projectId,
      kind: 'needs_you',
      text: 'CONTROL_POINTER_FOR_AGENT',
      audience: 'control'
    })
    sendTeamMessage(store, {
      send: {
        projectId,
        clientRequestId: 'ask-agent-pointer',
        operationKind: 'message',
        text: '请看管家刚才说了什么',
        mentionIds: [invited.memberId],
        requestReply: true
      }
    })
    const prompts: string[] = []
    const engine = new TeamDeliveryEngine(store, {
      driver: {
        dispatch: async (input) => {
          prompts.push(input.prompt)
          return { turnRef: 'turn-a1', replyText: '已看过' }
        }
      }
    })
    await engine.pump(projectId)
    expect(prompts.join('\n')).toContain('请看管家刚才说了什么')
    expect(prompts.join('\n')).not.toContain('<team-context')
    expect(prompts.join('\n')).not.toContain('TEAM_POINTER_FOR_AGENT')
    expect(prompts.join('\n')).not.toContain('CONTROL_POINTER_FOR_AGENT')
  })
})
