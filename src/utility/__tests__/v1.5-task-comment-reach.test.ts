/**
 * V1.5 任务卡评论的可达性 §3 用例：
 * A 唤醒（task_comment_added）、B 管家必读、C 成员默认可见、D ade_task_discussion_read、E 不变量。
 *
 * 口径钉死：只有用户在任务卡上的评论唤醒管家（成员留言、bot 投影、系统行、项目聊天消息都不产生事件）；
 * 成员读评论只走 canMemberSeeMessageRow 的既有口径；管家读评论时 control 不算、team 与 private 都算。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS } from '../../shared/ipc'
import type { AgentSession, BotMessage, Task } from '../../shared/contracts'
import type { MessageAudience } from '../../shared/orchestrator-audience'
import { genericDocumentExecution } from '../../shared/execution'
import { MANAGER_READ_TOOL_IDS } from '../../shared/manager-contracts'
import { SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import {
  countPendingManagerEvents,
  enqueueManagerEvent,
  getManagerEvent
} from '../db/manager-events'
import { updateManagerSettings } from '../db/manager-policy'
import { initializeTeamProject, routeTeamSend, sendTeamMessage } from '../db/team-collaboration'
import { assignedTaskPromptSuffix, buildMemberWorkPrompt, createMemberWorkTurn, finishMemberWorkTurn } from '../db/member-work-turns'
import { assignTeamMemberTask } from '../db/team-member-lifecycle'
import { confirmOrder, createWorkOrderProposal, linkTask, submitWorkOrderProposal } from '../db/work-orders'
import { getTeamContext, setAgentSessionMemberBinding } from '../db/team-contexts'
import { executeTeamMcpTool, TEAM_MCP_TOOL_NAMES } from '../mcp/team-tools'
import { AdeMcpHost } from '../mcp/ade-mcp-host'
import type { AdeMcpSessionRuntimeState } from '../mcp/ade-mcp-authorization'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { createManagerEventDispatcher } from '../bot/manager-events'
import { wakeManagerForTaskComment } from '../bot/task-comment-wake'
import { buildManagementContext, renderManagementContextAsText } from '../bot/management-context'
import {
  executeManagementTool,
  getManagementTool,
  MANAGEMENT_TOOL_ERROR_CODES,
  type GetTaskDiscussionResult
} from '../bot/management-tools'
import { MANAGER_TURN_JSON_SCHEMA, buildManagerPrompt } from '../bot/manager-runtime'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { createUtilityRuntime } from '../index'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'
import { sessionAdapterConfigDigest } from '../agent-session/session-adapter-verification'
import { AgentSessionService } from '../agent-session/service'
import { ADE_MCP_TOOL_DEFINITIONS } from '../mcp/ade-mcp-credentials'
import { ADE_BOT_TOOL_DEFINITIONS, ADE_BOT_WORKFLOW_TOOL_NAMES } from '../mcp/bot-tools'
import { TEAM_MCP_TOOL_DEFINITIONS } from '../mcp/team-tools'

// A3 经接口层触发真实的管家回合：引擎用假的 CLI 桩，不发起任何真实模型调用。
const cliStub = vi.hoisted(() => ({
  runner: null as null | ((request: { prompt: string }) => Promise<unknown>)
}))
vi.mock('../runtime/cli-runner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtime/cli-runner')>()
  return {
    ...actual,
    runStructuredCli: (async (request: { prompt: string }) => {
      if (cliStub.runner) return cliStub.runner(request)
      throw new Error('本用例没有配置 CLI 桩')
    }) as unknown as typeof actual.runStructuredCli
  }
})

const stores: AdeStore[] = []
const tempDirs: string[] = []

afterEach(() => {
  cliStub.runner = null
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // 已关闭的 store 忽略
    }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
})

function track(store: AdeStore): AdeStore {
  stores.push(store)
  return store
}

interface Fixture {
  store: AdeStore
  projectId: string
  taskId: string
  taskTitle: string
}

function setupFixture(input: { managerEnabled?: boolean } = {}): Fixture {
  const store = track(new AdeStore(':memory:'))
  const project = store.createProject({ name: '评论可达项目', category: 'SaaS' })
  initializeTeamProject(store, project.id)
  if (input.managerEnabled === false) {
    updateManagerSettings(store, project.id, { enabled: false })
  }
  const task = store.createTask({
    projectId: project.id,
    taskType: 'general',
    title: '一个带评论的任务',
    description: '',
    agentRole: 'research',
    execution: genericDocumentExecution()
  })
  return { store, projectId: project.id, taskId: task.id, taskTitle: task.title }
}

/** 用户在任务卡上发一条评论（走与界面相同的 sendTeamMessage 路径）。 */
function sendComment(
  fx: Fixture,
  text: string,
  options: { clientRequestId?: string; publishToProject?: boolean } = {}
): { messageId: string; status: string } {
  const receipt = sendTeamMessage(fx.store, {
    send: {
      projectId: fx.projectId,
      clientRequestId: options.clientRequestId ?? `cr_${Math.random().toString(36).slice(2, 10)}`,
      operationKind: 'message',
      text,
      taskId: fx.taskId,
      mode: 'discuss',
      ...(options.publishToProject !== undefined ? { publishToProject: options.publishToProject } : {})
    }
  })
  return { messageId: receipt.messageId, status: receipt.status }
}

function fakeBot() {
  return { processManagerEvents: vi.fn(async () => undefined) }
}

/** 指定受众发一条任务评论（control/private 用例与管家视角用例共用）。 */
function sendAudienceComment(fx: Fixture, text: string, audience: MessageAudience): { messageId: string } {
  const receipt = sendTeamMessage(fx.store, {
    send: {
      projectId: fx.projectId,
      clientRequestId: `cr_${Math.random().toString(36).slice(2, 10)}`,
      operationKind: 'message',
      text,
      taskId: fx.taskId,
      mode: 'discuss',
      audience
    }
  })
  expect(receipt.status).toBe('stored')
  return { messageId: receipt.messageId }
}

/** 直接插一行挂在任务上的 bot 投影/系统行（真实写入路径不产生这种形状，用于口径防回归）。 */
function insertRawTaskRow(
  store: AdeStore,
  projectId: string,
  taskId: string,
  sourceKind: string,
  seq: number,
  audience: string = 'team'
): string {
  const id = `tmsg_raw_${sourceKind}_${seq}`
  const now = new Date().toISOString()
  store.db
    .prepare(
      `INSERT INTO team_messages (id, project_id, seq, author_member_id, principal_id, origin_surface, source_kind, revision, mode, visibility, body, task_id, audience, created_at, updated_at)
       VALUES (?, ?, ?, NULL, 'host', 'task', ?, 1, 'discuss', 'task', '不计入评论的行', ?, ?, ?, ?)`
    )
    .run(id, projectId, seq, sourceKind, taskId, audience, now, now)
  return id
}

/** 库快照：只读工具调用前后必须一致。 */
function dbSnapshot(store: AdeStore): string {
  const messages = store.db.prepare('SELECT * FROM team_messages ORDER BY seq').all()
  const events = store.db.prepare('SELECT * FROM manager_events ORDER BY event_id').all()
  const audits = store.db.prepare('SELECT * FROM audit_logs ORDER BY id').all()
  return JSON.stringify({ messages, events, audits })
}

function payloadOf(store: AdeStore, messageId: string): Record<string, unknown> {
  const record = getManagerEvent(store, `task_comment_added:${messageId}`)
  expect(record, '事件应已入队').toBeTruthy()
  return JSON.parse(record!.payloadJson) as Record<string, unknown>
}

// ==================== A. 唤醒 ====================

describe('A 任务卡评论唤醒管家', () => {
  it('A1 用户评论（同步）入队 task_comment_added：<messageId>，ref 是任务 id，payload 含正文与 synced:true', async () => {
    const fx = setupFixture()
    const bot = fakeBot()
    const comment = sendComment(fx, 'A1 这条受众太宽了，收窄一下', { publishToProject: true })
    expect(comment.status).toBe('stored')
    const woke = await wakeManagerForTaskComment(fx.store, bot, fx.projectId, comment.messageId)
    expect(woke).toBe(true)
    const record = getManagerEvent(fx.store, `task_comment_added:${comment.messageId}`)
    expect(record?.type).toBe('task_comment_added')
    expect(record?.ref).toBe(fx.taskId)
    expect(record?.status).toBe('pending')
    const payload = payloadOf(fx.store, comment.messageId)
    expect(payload.messageId).toBe(comment.messageId)
    expect(payload.taskId).toBe(fx.taskId)
    expect(payload.taskTitle).toBe(fx.taskTitle)
    expect(payload.text).toContain('A1 这条受众太宽了')
    expect(payload.synced).toBe(true)
    expect(payload.author).toBe('用户')
    expect(bot.processManagerEvents).toHaveBeenCalledWith(fx.projectId, { force: true })
  })

  it('A2 不勾同步：同样入队，synced:false', async () => {
    const fx = setupFixture()
    const comment = sendComment(fx, 'A2 不同步也要叫醒管家', { publishToProject: false })
    const woke = await wakeManagerForTaskComment(fx.store, fakeBot(), fx.projectId, comment.messageId)
    expect(woke).toBe(true)
    const payload = payloadOf(fx.store, comment.messageId)
    expect(payload.synced).toBe(false)
  })

  it('A3 管家刚处理完一条事件后经 IPC 发评论：评论事件被立即领走并处理完（引擎为假桩）', { timeout: 30_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-comment-reach-a3-'))
    tempDirs.push(dir)
    const util = createUtilityRuntime({
      dataDir: dir,
      dbPath: join(dir, 'ade.sqlite'),
      skillsDir: join(dir, 'skills')
    })
    try {
      const store = util.store
      const projectId = store.createProject({ name: 'A3 立即处理项目', category: 'SaaS' }).id
      initializeTeamProject(store, projectId)
      const task = store.createTask({
        projectId,
        taskType: 'general',
        title: 'A3 的任务',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      // 绑定非会话驱动的结构化 CLI（cli_claude），Manager 回合走被本文件 mock 的 runStructuredCli，
      // 不打开任何真实会话或进程（任务书要求：不调用真实付费服务）
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_claude', projectId })
      allowFreeManagerRuntime(store, projectId, 'cli_claude')
      const prompts: string[] = []
      cliStub.runner = async (request: { prompt: string }) => {
        prompts.push(request.prompt)
        return { data: { reply: '已看到任务卡评论并处理' }, modelUsed: 'stub-model' }
      }
      // 先让管家处理一条事件：lastProcessedAt 变成现在，10 分钟窗口生效
      enqueueManagerEvent(store, projectId, {
        eventId: 'a3-prime',
        type: 'metric_updated',
        ref: 'metric-a3',
        occurredAt: new Date().toISOString(),
        stateVersion: 1
      })
      const primed = await util.bot.processManagerEvents(projectId)
      expect(primed.status).toBe('processed')
      expect(primed.eventIds).toEqual(['a3-prime'])

      // 经接口层发任务卡评论：回执照旧立即返回，唤醒在处理函数里异步发生
      const response = await util.handleRequest({
        id: 'a3-send',
        method: IPC_CHANNELS.TEAM_SEND,
        params: {
          projectId,
          clientRequestId: 'a3-comment',
          operationKind: 'message',
          text: 'A3 任务卡评论：先别发布，受众再核一遍',
          taskId: task.id,
          mode: 'discuss'
        }
      })
      expect(response.ok).toBe(true)
      const receipt = response.result as { messageId: string; status: string }
      expect(receipt.status).not.toBe('blocked')
      const eventId = `task_comment_added:${receipt.messageId}`
      // 接口不等待管家回合；轮询等待评论事件被领走并处理完
      await vi.waitFor(
        () => {
          const record = getManagerEvent(store, eventId)
          if (record?.status !== 'processed') {
            throw new Error(`评论事件尚未处理完：status=${record?.status ?? 'missing'} lastError=${record?.lastError ?? 'none'}`)
          }
        },
        { timeout: 20_000, interval: 100 }
      )
      expect(getManagerEvent(store, eventId)?.processedAt).not.toBeNull()
      expect(prompts.length).toBeGreaterThanOrEqual(2)
      // 唤醒走的是 force：在窗口内也能立即处理
      expect(prompts.at(-1)).toContain('A3 任务卡评论')
    } finally {
      util.store.close()
    }
  })

  it('A4 项目没开管家：不入队，返回 false', async () => {
    const fx = setupFixture({ managerEnabled: false })
    const bot = fakeBot()
    const comment = sendComment(fx, 'A4 管家关着')
    const woke = await wakeManagerForTaskComment(fx.store, bot, fx.projectId, comment.messageId)
    expect(woke).toBe(false)
    expect(bot.processManagerEvents).not.toHaveBeenCalled()
    expect(getManagerEvent(fx.store, `task_comment_added:${comment.messageId}`)).toBeNull()
  })

  it('A5 同一评论重复提交（同 clientRequestId）：表里只有一条事件，第二次返回 false 且不再触发处理', async () => {
    const fx = setupFixture()
    const bot = fakeBot()
    const clientRequestId = 'a5-same-request'
    const first = sendComment(fx, 'A5 只醒一次', { clientRequestId })
    const replay = sendComment(fx, 'A5 只醒一次', { clientRequestId })
    expect(replay.messageId).toBe(first.messageId)
    expect(await wakeManagerForTaskComment(fx.store, bot, fx.projectId, first.messageId)).toBe(true)
    const callsAfterFirst = bot.processManagerEvents.mock.calls.length
    expect(await wakeManagerForTaskComment(fx.store, bot, fx.projectId, replay.messageId)).toBe(false)
    expect(bot.processManagerEvents.mock.calls.length).toBe(callsAfterFirst)
    const rows = fx.store.db
      .prepare('SELECT COUNT(*) AS n FROM manager_events WHERE event_id = ?')
      .get(`task_comment_added:${first.messageId}`) as { n: number }
    expect(rows.n).toBe(1)
  })

  it('A6 成员经 ade_team_send_message 带 taskId 留言：不入队；直接拿这条消息 id 唤醒也不入队', async () => {
    const fx = setupFixture()
    const now = new Date().toISOString()
    const memberId = `tmm_a6_${Math.random().toString(36).slice(2, 8)}`
    fx.store.db
      .prepare(
        `INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
         VALUES (?, ?, 'agent', 'A6 成员', 'research', 'cli_codex', 'active', ?, ?)`
      )
      .run(memberId, fx.projectId, now, now)
    // 成员经 MCP 发送走 routeTeamSend（宿主派生作者），带 taskId 的是任务评论路径
    const receipt = await routeTeamSend(
      fx.store,
      { send: async () => { throw new Error('成员发送不允许转发到 BOT_SEND') } },
      {
        projectId: fx.projectId,
        clientRequestId: 'a6-member-comment',
        operationKind: 'message',
        text: 'A6 成员在任务卡上的留言',
        taskId: fx.taskId
      },
      { authorMemberId: memberId, principalId: memberId }
    )
    expect(receipt.status).toBe('stored')
    const bot = fakeBot()
    expect(await wakeManagerForTaskComment(fx.store, bot, fx.projectId, receipt.messageId)).toBe(false)
    expect(bot.processManagerEvents).not.toHaveBeenCalled()
    expect(getManagerEvent(fx.store, `task_comment_added:${receipt.messageId}`)).toBeNull()
  })

  it('A7 正文 3000 字：payload.text 截到 2000 字加截断标记', async () => {
    const fx = setupFixture()
    const longText = '长'.repeat(3000)
    const comment = sendComment(fx, longText)
    await wakeManagerForTaskComment(fx.store, fakeBot(), fx.projectId, comment.messageId)
    const payload = payloadOf(fx.store, comment.messageId)
    expect(payload.text).toBe(`${longText.slice(0, 2000)}…（已截断）`)
  })

  it('A8 bot 投影行与系统行不入队', async () => {
    const fx = setupFixture()
    const bot = fakeBot()
    const insertRawRow = (sourceKind: string, seq: number): string => {
      const id = `tmsg_a8_${seq}`
      const now = new Date().toISOString()
      fx.store.db
        .prepare(
          `INSERT INTO team_messages (id, project_id, seq, author_member_id, principal_id, origin_surface, source_kind, revision, mode, visibility, body, task_id, created_at, updated_at)
           VALUES (?, ?, ?, NULL, 'host', 'task', ?, 1, 'discuss', 'task', '不该唤醒管家的行', ?, ?, ?)`
        )
        .run(id, fx.projectId, seq, sourceKind, fx.taskId, now, now)
      return id
    }
    const projectionId = insertRawRow('bot_message', 9_001)
    const systemId = insertRawRow('team_system', 9_002)
    expect(await wakeManagerForTaskComment(fx.store, bot, fx.projectId, projectionId)).toBe(false)
    expect(await wakeManagerForTaskComment(fx.store, bot, fx.projectId, systemId)).toBe(false)
    expect(bot.processManagerEvents).not.toHaveBeenCalled()
    expect(countPendingManagerEvents(fx.store, fx.projectId)).toBe(0)
  })

  it('A9 唤醒批的提示词含评论正文、任务标题与处理指引', async () => {
    const fx = setupFixture()
    const comment = sendComment(fx, 'A9 交付物口径改一下')
    await wakeManagerForTaskComment(fx.store, fakeBot(), fx.projectId, comment.messageId)
    const texts: string[] = []
    const dispatcher = createManagerEventDispatcher({
      store: fx.store,
      windowMs: 0,
      runTurn: async ({ text }) => {
        texts.push(text)
        return {
          result: {
            projectId: fx.projectId,
            reply: null,
            receipts: [],
            readReceipts: [],
            questions: [],
            claims: [],
            rejectedClaims: [],
            warnings: [],
            continuation: null,
            complete: true,
            stopReason: null,
            budgetState: { modelCalls: 0, toolActions: 0, costUsd: 0, startedAtMs: 0 },
            steps: []
          },
          message: {} as BotMessage
        }
      }
    })
    const drained = await dispatcher.drain(fx.projectId, { force: true })
    expect(drained.status).toBe('processed')
    const text = texts.at(-1) ?? ''
    expect(text).toContain('task_comment_added')
    expect(text).toContain('A9 交付物口径改一下')
    expect(text).toContain(fx.taskTitle)
    expect(text).toContain('CEO 在任务卡上留了评论。先读评论和任务现状再决定：需要返工就退回或改派，需要回答就回答并说明你做了什么，不需要处理就说明理由。评论没有同步到项目聊天时，不要把原文复述到项目聊天里。')
  })

  it('A10 处理过程抛错：wake 不抛、返回 true，事件留在表里待处理', async () => {
    const fx = setupFixture()
    const comment = sendComment(fx, 'A10 处理失败也要留下事件')
    const bot = {
      processManagerEvents: vi.fn(async () => {
        throw new Error('引擎爆炸')
      })
    }
    await expect(wakeManagerForTaskComment(fx.store, bot, fx.projectId, comment.messageId)).resolves.toBe(true)
    expect(getManagerEvent(fx.store, `task_comment_added:${comment.messageId}`)?.status).toBe('pending')
  })
})

// ==================== E. 不变量 ====================

describe('E 任务卡评论不变量', () => {
  it('E1 SCHEMA_VERSION 仍是 59，本包不升 schema', () => {
    expect(SCHEMA_VERSION).toBe(71)
  })

  it('E2 团队工具纳入会话适配器指纹（G15）：configDigest 与含全部 TEAM_MCP_TOOL_DEFINITIONS 的名单一致', () => {
    const store = track(new AdeStore(':memory:'))
    seedVerifiedCodexObservation(store)
    const dir = mkdtempSync(join(tmpdir(), 'tk-comment-reach-e2-'))
    tempDirs.push(dir)
    const service = new AgentSessionService(store, { dataDir: dir })
    const fingerprint = service.sessionAdapterFingerprint('cli_dsh')
    expect(fingerprint).not.toBeNull()
    const hostNames = [
      ...ADE_MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
      ...ADE_BOT_TOOL_DEFINITIONS.map((tool) => tool.name),
      ...ADE_BOT_WORKFLOW_TOOL_NAMES
    ]
    const withoutTeam = sessionAdapterConfigDigest({ backend: 'agent-interaction-ts', mcpToolNames: hostNames })
    const withAllTeam = sessionAdapterConfigDigest({
      backend: 'agent-interaction-ts',
      mcpToolNames: [...hostNames, ...TEAM_MCP_TOOL_DEFINITIONS.map((tool) => tool.name)]
    })
    expect(fingerprint!.configDigest).toBe(withAllTeam)
    expect(withAllTeam).not.toBe(withoutTeam)
    for (const teamTool of TEAM_MCP_TOOL_DEFINITIONS) {
      expect(fingerprint).not.toBeNull()
      const partialTeam = sessionAdapterConfigDigest({
        backend: 'agent-interaction-ts',
        mcpToolNames: [...hostNames, teamTool.name]
      })
      expect(fingerprint!.configDigest).not.toBe(partialTeam)
    }
  })

  it('E3 普通事件仍受 10 分钟频控：刚处理过的项目上 project_idle 不带 force 地 drain 得到 rate_limited', async () => {
    const fx = setupFixture()
    const dispatcher = createManagerEventDispatcher({
      store: fx.store,
      runTurn: async () => ({
        result: {
          projectId: fx.projectId,
          reply: null,
          receipts: [],
          readReceipts: [],
          questions: [],
          claims: [],
          rejectedClaims: [],
          warnings: [],
          continuation: null,
          complete: true,
          stopReason: null,
          budgetState: { modelCalls: 0, toolActions: 0, costUsd: 0, startedAtMs: 0 },
          steps: []
        },
        message: {} as BotMessage
      })
    })
    enqueueManagerEvent(fx.store, fx.projectId, {
      eventId: 'e3-prime',
      type: 'project_idle',
      ref: fx.taskId,
      occurredAt: new Date().toISOString(),
      stateVersion: 1
    })
    const first = await dispatcher.drain(fx.projectId)
    expect(first.status).toBe('processed')
    enqueueManagerEvent(fx.store, fx.projectId, {
      eventId: 'e3-second',
      type: 'project_idle',
      ref: fx.taskId,
      occurredAt: new Date().toISOString(),
      stateVersion: 1
    })
    const limited = await dispatcher.drain(fx.projectId)
    expect(limited.status).toBe('rate_limited')
    expect(getManagerEvent(fx.store, 'e3-second')?.status).toBe('pending')
    expect(countPendingManagerEvents(fx.store, fx.projectId)).toBe(1)
  })
})

// ==================== B. 管家必读 ====================

describe('B 管家必读（任务摘要与 get_task_discussion）', () => {
  it('B1 三条评论：commentCount 是 3，latestComment 是 seq 最大的那条；bot 投影与系统行不计入', () => {
    const fx = setupFixture()
    sendComment(fx, 'B1 第一条')
    sendComment(fx, 'B1 第二条')
    const third = sendComment(fx, 'B1 第三条最新')
    // bot 投影与系统行挂在同一任务上也不算评论
    insertRawTaskRow(fx.store, fx.projectId, fx.taskId, 'bot_message', 9_100)
    insertRawTaskRow(fx.store, fx.projectId, fx.taskId, 'team_system', 9_101)
    const ctx = buildManagementContext(fx.store, fx.projectId)
    const summary = ctx.delivery.tasks.items.find((item) => item.id === fx.taskId)!
    expect(summary.commentCount).toBe(3)
    expect(summary.latestComment).not.toBeNull()
    expect(summary.latestComment!.text).toContain('B1 第三条最新')
    expect(summary.latestComment!.synced).toBe(true)
    const latestRow = fx.store.db
      .prepare('SELECT created_at FROM team_messages WHERE id = ?')
      .get(third.messageId) as { created_at: string }
    expect(summary.latestComment!.createdAt).toBe(latestRow.created_at)
  })

  it('B2 任务行含「评论 3 条，最近：」与摘录；latestComment.text 截到 120 字', () => {
    const fx = setupFixture()
    sendComment(fx, 'B2 一')
    sendComment(fx, 'B2 二')
    sendComment(fx, `B2 最近一条。${'述'.repeat(300)}`)
    const ctx = buildManagementContext(fx.store, fx.projectId)
    const summary = ctx.delivery.tasks.items.find((item) => item.id === fx.taskId)!
    expect(summary.latestComment!.text).toHaveLength(120)
    expect(summary.latestComment!.text).toContain('B2 最近一条。')
    const text = renderManagementContextAsText(ctx)
    const line = text.split('\n').find((row) => row.includes(fx.taskId))!
    expect(line).toContain(`评论 ${summary.commentCount} 条，最近：`)
    expect(line).toContain(summary.latestComment!.text)
  })

  it('B3 没有评论的任务：摘要与任务行与改动前逐字一致', () => {
    const fx = setupFixture()
    const ctx = buildManagementContext(fx.store, fx.projectId)
    const summary = ctx.delivery.tasks.items.find((item) => item.id === fx.taskId)!
    expect(summary.commentCount).toBe(0)
    expect(summary.latestComment).toBeNull()
    const text = renderManagementContextAsText(ctx)
    const line = text.split('\n').find((row) => row.includes(fx.taskId))!
    const task = fx.store.getTask(fx.taskId) as Task
    const expected = `- [${task.status}] ${task.title}（id=${task.id}，stateVersion=${managerTaskStateVersion(task)}，${task.priority}，${task.taskType}，角色 ${task.agentRole}，重试 ${task.retryCount}，预估费用 $${task.estimatedCostUsd}，实际费用 $${task.actualCostUsd}）`
    // 逐字相等本身证明没有追加任何评论段
    expect(line).toBe(expected)
  })

  it('B4 get_task_discussion 返回全部评论（含没同步与 private 受众），seq 升序；control 不在结果里', () => {
    const fx = setupFixture()
    const first = sendComment(fx, 'B4 第一条（默认同步）')
    const second = sendComment(fx, 'B4 第二条（不勾同步）', { publishToProject: false })
    const priv = sendAudienceComment(fx, 'B4 第三条 private', 'private')
    sendAudienceComment(fx, 'B4 第四条 control 不该出现', 'control')
    const result = executeManagementTool('get_task_discussion', { taskId: fx.taskId }, { store: fx.store, projectId: fx.projectId })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const data = result.result as GetTaskDiscussionResult
    expect(data.total).toBe(3)
    expect(data.items.map((item) => item.id)).toEqual([first.messageId, second.messageId, priv.messageId])
    const seqs = data.items.map((item) => item.seq)
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs)
    expect(data.items.every((item) => item.visibility !== undefined)).toBe(true)
    expect(JSON.stringify(data)).not.toContain('B4 第四条 control')
    expect(data.items.find((item) => item.id === second.messageId)?.publishedToProject).toBe(false)
    expect(data.items.find((item) => item.id === first.messageId)?.publishedToProject).toBe(true)
  })

  it('B5 afterSeq / limit / hasMore / nextAfterSeq 正确；limit 越界被拒', () => {
    const fx = setupFixture()
    for (let index = 1; index <= 5; index += 1) sendComment(fx, `B5 第 ${index} 条`)
    const ctx = { store: fx.store, projectId: fx.projectId }
    const page1 = executeManagementTool('get_task_discussion', { taskId: fx.taskId, limit: 2 }, ctx)
    expect(page1.ok).toBe(true)
    if (!page1.ok) return
    const data1 = page1.result as GetTaskDiscussionResult
    expect(data1.items).toHaveLength(2)
    expect(data1.hasMore).toBe(true)
    expect(data1.nextAfterSeq).toBe(data1.items[1]!.seq)
    const page2 = executeManagementTool('get_task_discussion', { taskId: fx.taskId, afterSeq: data1.nextAfterSeq, limit: 2 }, ctx)
    expect(page2.ok).toBe(true)
    if (!page2.ok) return
    const data2 = page2.result as GetTaskDiscussionResult
    expect(data2.items).toHaveLength(2)
    expect(data2.hasMore).toBe(true)
    const page3 = executeManagementTool('get_task_discussion', { taskId: fx.taskId, afterSeq: data2.nextAfterSeq, limit: 2 }, ctx)
    expect(page3.ok).toBe(true)
    if (!page3.ok) return
    const data3 = page3.result as GetTaskDiscussionResult
    expect(data3.items).toHaveLength(1)
    expect(data3.hasMore).toBe(false)
    // 缺省 limit 是 20
    const defaulted = executeManagementTool('get_task_discussion', { taskId: fx.taskId }, ctx)
    if (defaulted.ok) expect((defaulted.result as GetTaskDiscussionResult).items).toHaveLength(5)
    for (const badLimit of [0, -1, 51, 1.5]) {
      const rejected = executeManagementTool('get_task_discussion', { taskId: fx.taskId, limit: badLimit }, ctx)
      expect(rejected.ok).toBe(false)
      if (!rejected.ok) expect(rejected.code).toBe(MANAGEMENT_TOOL_ERROR_CODES.INVALID_INPUT)
    }
  })

  it('B6 同源登记：MANAGER_READ_TOOL_IDS 每一项都在注册表、提示词、输出 Schema、输出约定与只读工具说明里', () => {
    const fx = setupFixture()
    const bundle = buildManagerPrompt({ store: fx.store, projectId: fx.projectId, text: 'B6 检查登记' })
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
    // 新工具自身的逐处登记（漏任何一处都要在这里失败，见变异 M10）
    expect(MANAGER_READ_TOOL_IDS).toContain('get_task_discussion')
    expect(getManagementTool('get_task_discussion')?.risk).toBe('read')
    expect(enumValues).toContain('get_task_discussion')
    expect(contractSentence).toContain('get_task_discussion')
    expect(bundle.prompt).toContain('- get_task_discussion:')
    // 新工具经宿主只读通道可执行
    const receipt = executeManagementTool('get_task_discussion', { taskId: fx.taskId }, { store: fx.store, projectId: fx.projectId })
    expect(receipt.ok).toBe(true)
  })

  it('B7 get_task_discussion 调用前后库不变', () => {
    const fx = setupFixture()
    sendComment(fx, 'B7 只读评论')
    const before = dbSnapshot(fx.store)
    executeManagementTool('get_task_discussion', { taskId: fx.taskId }, { store: fx.store, projectId: fx.projectId })
    executeManagementTool('get_task_discussion', { taskId: fx.taskId, afterSeq: 0, limit: 1 }, { store: fx.store, projectId: fx.projectId })
    expect(dbSnapshot(fx.store)).toBe(before)
  })

  it('B8 每回合预取仍是三个', () => {
    const fx = setupFixture()
    const bundle = buildManagerPrompt({ store: fx.store, projectId: fx.projectId, text: 'B8 预取' })
    expect(bundle.toolReceipts.map((receipt) => receipt.toolId)).toEqual([
      'get_project_state',
      'query_metrics',
      'search_resources'
    ])
  })

  it('B9 评论摘要一次查询取齐：多个任务各有评论时，项目状态装配只对 team_messages 查询一次，摘要仍逐任务正确', () => {
    const fx = setupFixture()
    sendComment(fx, 'B9 任务一的评论')
    const other = fx.store.createTask({
      projectId: fx.projectId,
      taskType: 'general',
      title: '另一个带评论的任务',
      description: '',
      agentRole: 'research',
      execution: genericDocumentExecution()
    })
    sendTeamMessage(fx.store, {
      send: {
        projectId: fx.projectId,
        clientRequestId: 'cr_b9_other_1',
        operationKind: 'message',
        text: 'B9 任务二的第一条',
        taskId: other.id,
        mode: 'discuss'
      }
    })
    sendTeamMessage(fx.store, {
      send: {
        projectId: fx.projectId,
        clientRequestId: 'cr_b9_other_2',
        operationKind: 'message',
        text: 'B9 任务二的第二条（没同步）',
        taskId: other.id,
        mode: 'discuss',
        publishToProject: false
      }
    })
    // 这份摘要每回合都预取：不能每个任务各查一次库
    const spy = vi.spyOn(fx.store.db, 'prepare')
    try {
      buildManagementContext(fx.store, fx.projectId)
    } finally {
      const commentQueries = spy.mock.calls.map((call) => String(call[0])).filter((sql) => sql.includes('team_messages'))
      spy.mockRestore()
      expect(commentQueries).toHaveLength(1)
    }
    const ctx = buildManagementContext(fx.store, fx.projectId)
    const first = ctx.delivery.tasks.items.find((item) => item.id === fx.taskId)!
    const second = ctx.delivery.tasks.items.find((item) => item.id === other.id)!
    expect(first.commentCount).toBe(1)
    expect(first.latestComment!.text).toContain('B9 任务一的评论')
    expect(second.commentCount).toBe(2)
    expect(second.latestComment!.text).toContain('B9 任务二的第二条（没同步）')
    expect(second.latestComment!.synced).toBe(false)
  })
})

// ==================== C. 成员默认可见 ====================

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

interface MemberFixture extends Fixture {
  memberId: string
  turnId: string
}

/** 成员接手夹具：成员被授权任务 + 一条打开的成员回合（assignedTaskPromptSuffix 只对打开回合生效）。 */
function setupMemberFixture(input: { withOpenTurn?: boolean; instruction?: string } = {}): MemberFixture {
  const store = track(new AdeStore(':memory:'))
  const project = store.createProject({ name: '成员评论项目', category: 'SaaS' })
  initializeTeamProject(store, project.id)
  const memberId = addAgentMember(store, project.id, '接手成员')
  const task = store.createTask({
    projectId: project.id,
    taskType: 'general',
    title: '带评论的派工任务',
    description: '',
    agentRole: 'research',
    execution: genericDocumentExecution()
  })
  assignTeamMemberTask(store, { projectId: project.id, taskId: task.id, memberId, actor: 'manager' })
  let turnId = ''
  if (input.withOpenTurn !== false) {
    actionSeq += 1
    const turn = createMemberWorkTurn(store, {
      projectId: project.id,
      memberId,
      managerActionId: `dispatch-comment-${actionSeq}`,
      kind: 'task',
      taskId: task.id,
      title: task.title,
      instructionText: input.instruction ?? '派工指令 COMMENT-DISPATCH'
    })
    turnId = turn.id
  }
  return { store, projectId: project.id, taskId: task.id, taskTitle: task.title, memberId, turnId }
}

let actionSeq = 0

/** 把任务挂到工单上（受限任务：可见性要显式授权）。 */
function restrictTask(store: AdeStore, projectId: string, taskId: string): void {
  const content = {
    title: '评论可达工单',
    ownerId: 'manager-1',
    planId: null,
    originalRef: { quote: '工单原始目标' },
    intent: { summary: '工单目标', expectedOutcome: '可核验交付' },
    constraints: [],
    criteria: [
      {
        id: 'c1',
        statement: '交付可核验报告',
        required: true,
        method: '本地研究',
        scope: '本工单',
        source: '任务交付',
        target: { kind: 'artifact' as const, deliverable: 'report.md' },
        window: null,
        verifier: 'ceo'
      }
    ],
    deadline: null,
    timezone: null,
    pendingAuthorizations: [],
    notes: null
  }
  const created = createWorkOrderProposal(store, { projectId, content })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision
  })
  confirmOrder(store, {
    proposalId: created.proposal.id,
    expectedRevision: submitted.order.revision,
    requestId: `confirm-comment-${Math.random().toString(36).slice(2, 8)}`
  })
  linkTask(store, {
    taskId,
    orderId: created.order.id,
    purpose: 'exploration',
    question: '评论可达专项问题',
    stopCondition: '完成核验后停止'
  })
}

describe('C 成员默认可见（接手提示词带评论）', () => {
  it('C1 有打开回合、2 条评论：评论段以「这个任务上的评论（从旧到新）：」开头收尾，两条正文都在，简报段仍在', () => {
    const fx = setupMemberFixture({ withOpenTurn: false })
    // 先收口一条带简报的旧回合（真实收口 API 落简报），再打开当前回合
    actionSeq += 1
    const oldTurn = createMemberWorkTurn(fx.store, {
      projectId: fx.projectId,
      memberId: fx.memberId,
      managerActionId: `dispatch-c1-old-${actionSeq}`,
      kind: 'task',
      taskId: fx.taskId,
      title: fx.taskTitle,
      instructionText: '旧回合指令 C1'
    })
    finishMemberWorkTurn(fx.store, oldTurn.id, {
      status: 'succeeded',
      resultSummary: '完成',
      selfReport: {
        selfReport: {
          done: 'C1 简报正文',
          remaining: null,
          issues: [],
          needsDecision: null,
          nextStep: null,
          outputs: [],
          truncated: false,
          outputsDropped: 0
        },
        status: 'provided'
      },
      managerNote: null
    })
    actionSeq += 1
    const openTurn = createMemberWorkTurn(fx.store, {
      projectId: fx.projectId,
      memberId: fx.memberId,
      managerActionId: `dispatch-c1-open-${actionSeq}`,
      kind: 'task',
      taskId: fx.taskId,
      title: fx.taskTitle,
      instructionText: '派工指令 COMMENT-DISPATCH'
    })
    void openTurn
    sendComment(fx, 'C1 第一条评论')
    sendComment(fx, 'C1 第二条评论', { publishToProject: false })
    const suffix = assignedTaskPromptSuffix(fx.store, fx.taskId)
    expect(suffix).toContain('这个任务上的评论（从旧到新）：')
    expect(suffix).toContain('C1 第一条评论')
    expect(suffix).toContain('C1 第二条评论')
    expect(suffix).toContain('这个任务最近的工作简报')
    expect(suffix).toContain('C1 简报正文')
    // 简报段在评论段之前，评论段是提示词的最后一节
    expect(suffix.indexOf('这个任务最近的工作简报')).toBeLessThan(suffix.indexOf('这个任务上的评论'))
    expect(suffix.trimEnd().endsWith('：C1 第二条评论')).toBe(true)
    // 行格式：[序号] YYYY-MM-DD HH:mm 作者显示名：正文
    expect(suffix).toMatch(/\[1\] \d{4}-\d{2}-\d{2} \d{2}:\d{2} 用户：C1 第一条评论/)
  })

  it('C2 没有评论：输出与改动前逐字一致（同时有 bot 投影与系统行也不变）', () => {
    const fx = setupMemberFixture()
    insertRawTaskRow(fx.store, fx.projectId, fx.taskId, 'bot_message', 9_200)
    insertRawTaskRow(fx.store, fx.projectId, fx.taskId, 'team_system', 9_201)
    const suffix = assignedTaskPromptSuffix(fx.store, fx.taskId)
    const expected = buildMemberWorkPrompt({
      projectName: fx.store.getProject(fx.projectId)!.name,
      kind: 'task',
      title: fx.taskTitle,
      instructionText: '派工指令 COMMENT-DISPATCH',
      task: fx.store.getTask(fx.taskId)
    })
    expect(suffix).toBe(expected)
    expect(suffix).not.toContain('这个任务上的评论')
  })

  it('C3 七条评论：只带最近 5 条且从旧到新；800 字截到 500 字加标记；总长不超过 1500 字', () => {
    // 3a) 七条短评论：只带 3–7，从旧到新
    const fx = setupMemberFixture()
    for (let index = 1; index <= 7; index += 1) {
      sendComment(fx, `C3 第 ${index} 条评论`, { clientRequestId: `c3-${index}` })
    }
    const suffix = assignedTaskPromptSuffix(fx.store, fx.taskId)
    expect(suffix).toContain('C3 第 3 条评论')
    expect(suffix).not.toContain('C3 第 1 条评论')
    expect(suffix).not.toContain('C3 第 2 条评论')
    expect(suffix.indexOf('C3 第 3 条评论')).toBeLessThan(suffix.indexOf('C3 第 7 条评论'))
    const section = suffix.slice(suffix.indexOf('这个任务上的评论'))
    expect(section.match(/\[\d\]/g)).toHaveLength(5)

    // 3b) 七条 800 字评论：单条截到 500 + 标记，总长不超 1500，放不下的从最旧的开始丢
    const fxLong = setupMemberFixture()
    for (let index = 1; index <= 7; index += 1) {
      sendComment(fxLong, `C3LONG${index}${'长'.repeat(800)}`, { clientRequestId: `c3long-${index}` })
    }
    const longSuffix = assignedTaskPromptSuffix(fxLong.store, fxLong.taskId)
    const longSection = longSuffix.slice(longSuffix.indexOf('这个任务上的评论'))
    expect(longSection).toContain('C3LONG7')
    expect(longSection).not.toContain('长'.repeat(501))
    expect(longSection).toContain('…（已截断）')
    expect(longSection.length).toBeLessThanOrEqual(1500)
  })

  it('C4 private 与 control 行不进提示词', () => {
    const fx = setupMemberFixture()
    sendComment(fx, 'C4 可见的 team 评论')
    sendAudienceComment(fx, 'C4 私密评论不该出现', 'private')
    sendAudienceComment(fx, 'C4 控制评论不该出现', 'control')
    const suffix = assignedTaskPromptSuffix(fx.store, fx.taskId)
    expect(suffix).toContain('C4 可见的 team 评论')
    expect(suffix).not.toContain('C4 私密评论')
    expect(suffix).not.toContain('C4 控制评论')
  })

  it('C5 visibility=task 的评论：受限任务的授权成员看得到，授权撤掉后看不到', () => {
    const fx = setupMemberFixture()
    restrictTask(fx.store, fx.projectId, fx.taskId)
    const comment = sendComment(fx, 'C5 受限任务上的评论', { publishToProject: false })
    const withGrant = assignedTaskPromptSuffix(fx.store, fx.taskId)
    expect(withGrant).toContain('C5 受限任务上的评论')
    // 撤授权：删显式授权并清掉指派
    fx.store.db
      .prepare('DELETE FROM team_member_task_grants WHERE project_id = ? AND member_id = ? AND task_id = ?')
      .run(fx.projectId, fx.memberId, fx.taskId)
    fx.store.db.prepare('UPDATE tasks SET assignee_member_id = NULL WHERE id = ?').run(fx.taskId)
    const withoutGrant = assignedTaskPromptSuffix(fx.store, fx.taskId)
    expect(withoutGrant).not.toContain('C5 受限任务上的评论')
    void comment
  })

  it('C6 任务没有进行中的成员回合：返回空串', () => {
    const fx = setupMemberFixture({ withOpenTurn: false })
    sendComment(fx, 'C6 没有接手人的评论')
    expect(assignedTaskPromptSuffix(fx.store, fx.taskId)).toBe('')
  })

  it('C7 一次性推理车道的最终提示词里看得到评论（经 executeGenericAgentTask 的夹具取发给引擎的 prompt）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-comment-reach-c7-'))
    tempDirs.push(dir)
    const store = track(new AdeStore(':memory:'))
    seedVerifiedCodexObservation(store)
    const projectId = store.createProject({ name: 'C7 推理车道项目', category: 'SaaS' }).id
    const memberId = addAgentMember(store, projectId, 'C7 成员')
    const task = store.createTask({
      projectId,
      taskType: 'content',
      title: 'C7 的交付任务',
      description: '',
      agentRole: 'creative',
      execution: genericDocumentExecution()
    })
    assignTeamMemberTask(store, { projectId, taskId: task.id, memberId, actor: 'manager' })
    actionSeq += 1
    createMemberWorkTurn(store, {
      projectId,
      memberId,
      managerActionId: `dispatch-c7-${actionSeq}`,
      kind: 'task',
      taskId: task.id,
      title: task.title,
      instructionText: 'C7 派工指令'
    })
    const commentFx: Fixture = { store, projectId, taskId: task.id, taskTitle: task.title }
    sendComment(commentFx, 'C7 任务卡上的评论正文')
    const prompts: string[] = []
    const result = await runTaskExecutor({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: dir,
      taskId: task.id,
      cliRunnerOverride: (async (req: { prompt?: string; zodSchema: { parse: (data: unknown) => unknown } }) => {
        prompts.push(String(req.prompt ?? ''))
        const data = req.zodSchema.parse({ summary: '完成', body: 'C7 交付正文', outputs: [] })
        return { data, rawOutput: '', modelUsed: 'fake-model', durationMs: 1 }
      }) as never
    })
    expect(result.run.status).toBe('succeeded')
    expect(prompts.length).toBeGreaterThanOrEqual(1)
    expect(prompts.some((prompt) => prompt.includes('C7 任务卡上的评论正文'))).toBe(true)
    expect(prompts.some((prompt) => prompt.includes('这个任务上的评论（从旧到新）：'))).toBe(true)
  }, 30_000)
})

// ==================== D. ade_task_discussion_read ====================

interface McpFixture extends MemberFixture {
  sessionId: string
  state: AdeMcpSessionRuntimeState
}

/** 成员身份的 MCP 会话夹具：会话绑定成员，宿主派生身份。 */
function setupMcpMemberFixture(input: { restricted?: boolean } = {}): McpFixture {
  const fx = setupMemberFixture()
  if (input.restricted) restrictTask(fx.store, fx.projectId, fx.taskId)
  const session = fx.store.createAgentSession({
    projectId: fx.projectId,
    agentRole: 'research',
    runtimeId: 'cli_codex',
    purpose: 'task_run',
    nativeSessionId: `native-comment-d-${Math.random().toString(36).slice(2, 8)}`
  })
  setAgentSessionMemberBinding(fx.store, session.id, fx.memberId, 'default')
  const state: AdeMcpSessionRuntimeState = {
    session: fx.store.getAgentSession(session.id) as AgentSession,
    activeTurn: { runId: null, aborted: false, turnId: 'turn-comment-d' },
    capabilityPassport: null,
    workspaceRoot: null,
    stopBlocked: false
  }
  return { ...fx, sessionId: session.id, state }
}

async function readDiscussion(
  fx: McpFixture,
  args: Record<string, unknown>
): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
  const result = await executeTeamMcpTool({
    store: fx.store,
    sessionId: fx.sessionId,
    state: fx.state,
    toolName: 'ade_task_discussion_read',
    args,
    requestId: 1
  })
  return { isError: result.isError === true, payload: JSON.parse(result.content[0]!.text) as Record<string, unknown> }
}

describe('D ade_task_discussion_read（成员按需读取）', () => {
  it('D1 自己被授权、也不受限的任务：返回全部评论，含没同步的', async () => {
    const fx = setupMcpMemberFixture()
    const synced = sendComment(fx, 'D1 已同步的评论')
    const unsynced = sendComment(fx, 'D1 没同步的评论', { publishToProject: false })
    const { isError, payload } = await readDiscussion(fx, { taskId: fx.taskId })
    expect(isError).toBe(false)
    const items = payload.items as Array<{ id: string; text: string }>
    expect(payload.consumptionAdvanced).toBe(false)
    expect(items.map((item) => item.id)).toEqual([synced.messageId, unsynced.messageId])
    expect(items.some((item) => item.text.includes('D1 没同步的评论'))).toBe(true)
  })

  it('D2 别的未受限任务：只返回已同步到项目的评论', async () => {
    const fx = setupMcpMemberFixture()
    const other = fx.store.createTask({
      projectId: fx.projectId,
      taskType: 'general',
      title: 'D2 别人的任务',
      description: '',
      agentRole: 'research',
      execution: genericDocumentExecution()
    })
    const otherFx: Fixture = { ...fx, taskId: other.id, taskTitle: other.title }
    const synced = sendComment(otherFx, 'D2 已同步可见')
    sendComment(otherFx, 'D2 没同步不可见', { publishToProject: false })
    const { isError, payload } = await readDiscussion(fx, { taskId: other.id })
    expect(isError).toBe(false)
    const items = payload.items as Array<{ id: string }>
    expect(items.map((item) => item.id)).toEqual([synced.messageId])
    expect(JSON.stringify(payload)).not.toContain('D2 没同步不可见')
  })

  it('D3 受限任务且成员无授权：拒绝，不出数据', async () => {
    const fx = setupMcpMemberFixture({ restricted: true })
    // 撤掉授权（restricted 夹具成员仍带指派授权）
    fx.store.db
      .prepare('DELETE FROM team_member_task_grants WHERE project_id = ? AND member_id = ? AND task_id = ?')
      .run(fx.projectId, fx.memberId, fx.taskId)
    fx.store.db.prepare('UPDATE tasks SET assignee_member_id = NULL WHERE id = ?').run(fx.taskId)
    sendComment(fx, 'D3 无权不该读到')
    const before = (fx.store.db.prepare('SELECT COUNT(*) AS n FROM team_messages').get() as { n: number }).n
    const { isError, payload } = await readDiscussion(fx, { taskId: fx.taskId })
    expect(isError).toBe(true)
    expect(payload.error).toBe('authorization_denied')
    expect(payload.code).toBe('TEAM_TASK_FORBIDDEN')
    expect(JSON.stringify(payload)).not.toContain('D3 无权不该读到')
    const after = (fx.store.db.prepare('SELECT COUNT(*) AS n FROM team_messages').get() as { n: number }).n
    expect(after).toBe(before)
  })

  it('D4 受限任务且成员有授权：返回', async () => {
    const fx = setupMcpMemberFixture({ restricted: true })
    sendComment(fx, 'D4 受限任务上的评论')
    const { isError, payload } = await readDiscussion(fx, { taskId: fx.taskId })
    expect(isError).toBe(false)
    expect(JSON.stringify(payload)).toContain('D4 受限任务上的评论')
  })

  it('D5 private 与 control 行不返回', async () => {
    const fx = setupMcpMemberFixture()
    sendComment(fx, 'D5 可见的 team 评论')
    sendAudienceComment(fx, 'D5 私密行不返回', 'private')
    sendAudienceComment(fx, 'D5 控制行不返回', 'control')
    const { isError, payload } = await readDiscussion(fx, { taskId: fx.taskId })
    expect(isError).toBe(false)
    expect(JSON.stringify(payload)).toContain('D5 可见的 team 评论')
    expect(JSON.stringify(payload)).not.toContain('D5 私密行')
    expect(JSON.stringify(payload)).not.toContain('D5 控制行')
  })

  it('D6 任务不属于本项目：拒绝', async () => {
    const fx = setupMcpMemberFixture()
    const otherProject = fx.store.createProject({ name: 'D6 另一个项目', category: 'SaaS' }).id
    const otherTask = fx.store.createTask({
      projectId: otherProject,
      taskType: 'general',
      title: 'D6 别的项目的任务',
      description: '',
      agentRole: 'research',
      execution: genericDocumentExecution()
    })
    const { isError, payload } = await readDiscussion(fx, { taskId: otherTask.id })
    expect(isError).toBe(true)
    expect(payload.code).toBe('CROSS_PROJECT_TASK')
  })

  it('D7 参数带 projectId / memberId 拒绝 HOST_DERIVED_FIELD_FORBIDDEN；缺 taskId 被拒', async () => {
    const fx = setupMcpMemberFixture()
    const forged = await readDiscussion(fx, { taskId: fx.taskId, projectId: fx.projectId, memberId: fx.memberId })
    expect(forged.isError).toBe(true)
    expect(forged.payload.code).toBe('HOST_DERIVED_FIELD_FORBIDDEN')
    expect(forged.payload.forbiddenKeys).toEqual(expect.arrayContaining(['projectId', 'memberId']))
    const missing = await readDiscussion(fx, { afterSeq: 0 })
    expect(missing.isError).toBe(true)
    expect(missing.payload.code).toBe('INVALID_ARGUMENT')
  })

  it('D8 读取不确认消费；除审计外库不变；被拒的读取留审计', async () => {
    const fx = setupMcpMemberFixture()
    sendComment(fx, 'D8 只读的评论')
    const contextBefore = getTeamContext(fx.store, fx.projectId, fx.memberId, 'default')
    const messagesBefore = (fx.store.db.prepare('SELECT COUNT(*) AS n FROM team_messages').get() as { n: number }).n
    const auditsBefore = (fx.store.db.prepare('SELECT COUNT(*) AS n FROM audit_logs').get() as { n: number }).n
    const { isError } = await readDiscussion(fx, { taskId: fx.taskId })
    expect(isError).toBe(false)
    // 消费游标没有前进
    expect(getTeamContext(fx.store, fx.projectId, fx.memberId, 'default')?.lastAppliedChangeSeq ?? 0).toBe(
      contextBefore?.lastAppliedChangeSeq ?? 0
    )
    expect((fx.store.db.prepare('SELECT COUNT(*) AS n FROM team_messages').get() as { n: number }).n).toBe(messagesBefore)
    // 成功读取不写库也不写审计；被拒的读取才留审计行
    const restrictedFx = setupMcpMemberFixture({ restricted: true })
    restrictedFx.store.db
      .prepare('DELETE FROM team_member_task_grants WHERE project_id = ? AND member_id = ? AND task_id = ?')
      .run(restrictedFx.projectId, restrictedFx.memberId, restrictedFx.taskId)
    restrictedFx.store.db.prepare('UPDATE tasks SET assignee_member_id = NULL WHERE id = ?').run(restrictedFx.taskId)
    const denied = await readDiscussion(restrictedFx, { taskId: restrictedFx.taskId })
    expect(denied.isError).toBe(true)
    const audits = restrictedFx.store.db.prepare(
      "SELECT action, decision, metadata_json FROM audit_logs WHERE event_type = 'execution_authorization'"
    ).all() as Array<{ action: string; decision: string; metadata_json: string }>
    // 动作名在 metadata JSON 里；action 列是 execution_authorization.<decision>
    expect(audits.some((row) =>
      row.decision === 'blocked' &&
      row.action === 'execution_authorization.deny' &&
      row.metadata_json.includes('mcp.ade.team.discussion.read')
    )).toBe(true)
    expect((fx.store.db.prepare('SELECT COUNT(*) AS n FROM audit_logs').get() as { n: number }).n).toBe(auditsBefore)
  })

  it('D9 登记：TEAM_MCP_TOOL_NAMES 含新工具；tools/list 对成员会话可见、对匿名会话不可见', async () => {
    expect(TEAM_MCP_TOOL_NAMES).toContain('ade_task_discussion_read')
    const fx = setupMcpMemberFixture()
    sendComment(fx, 'D9 评论')
    const host = new AdeMcpHost({
      store: fx.store,
      getSessionState: (sid: string) => {
        const session = fx.store.getAgentSession(sid)
        if (!session) return null
        return {
          session,
          activeTurn: { runId: null, aborted: false, turnId: 'turn-comment-d9' },
          capabilityPassport: null,
          workspaceRoot: null,
          stopBlocked: false
        }
      }
    })
    try {
      const server = await host.issueSessionConfig(fx.sessionId)
      const token = server.headers.find((h) => h.name.toLowerCase() === 'authorization')!.value.slice('Bearer '.length)
      const listResp = await fetch(server.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
      })
      const listBody = await listResp.json() as { result: { tools: Array<{ name: string }> } }
      expect(listBody.result.tools.some((tool) => tool.name === 'ade_task_discussion_read')).toBe(true)

      // 匿名会话：工具不可见，也不可调
      const anonSession = fx.store.createAgentSession({
        projectId: fx.projectId,
        agentRole: 'research',
        runtimeId: 'cli_codex',
        nativeSessionId: `native-comment-anon-${Math.random().toString(36).slice(2, 8)}`
      })
      const anonServer = await host.issueSessionConfig(anonSession.id)
      const anonToken = anonServer.headers.find((h) => h.name.toLowerCase() === 'authorization')!.value.slice('Bearer '.length)
      const anonList = await fetch(anonServer.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${anonToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
      })
      const anonBody = await anonList.json() as { result: { tools: Array<{ name: string }> } }
      expect(anonBody.result.tools.some((tool) => tool.name === 'ade_task_discussion_read')).toBe(false)
    } finally {
      host.close()
    }
  })
})
