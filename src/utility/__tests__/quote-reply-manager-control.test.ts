import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createBotRuntime } from '../bot/runtime'
import { createManagerActionTool } from '../bot/manager-executor'
import { pickReadyTask } from '../bot/task-selection'
import { DEFAULT_MANAGER_POLICY } from '../../shared/manager-contracts'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, routeTeamSend, sendTeamMessage } from '../db/team-collaboration'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import { updateManagerSettings } from '../db/manager-policy'
import { createMemberWorkTurn, setMemberWorkDriver } from '../db/member-work-turns'
import {
  continueMemberExecution,
  pauseMemberExecution,
  startMemberExecution
} from '../db/member-execution-control'
import { clearAgentRunStopBlock } from '../db/agent-runs'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import type { runStructuredCli } from '../runtime/cli-runner'
import { ChatMessageProjector } from '../chat/chat-message-projector'
import { teamMemberVersion, getTeamMemberById } from '../db/team-member-lifecycle'
import { setAgentSessionMemberBinding } from '../db/team-contexts'
import { isMemberExecutionPaused } from '../db/member-execution-pause-query'
import { AgentSessionService } from '../agent-session/service'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'

const dirs: string[] = []
afterEach(() => {
  setMemberWorkDriver(null)
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-quote-control-'))
  dirs.push(dir)
  const store = new AdeStore(join(dir, 'store.sqlite'))
  const project = store.createProject({ name: '引用与执行控制', category: '玩具' })
  ensureDefaultTeam(store, project.id)
  const invited = inviteTeamMember(store, {
    projectId: project.id,
    displayName: '研究员',
    role: 'research',
    runtimeId: 'cli_codex'
  })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: project.id })
  store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex', projectId: project.id })
  return { dir, store, project, memberId: invited.memberId }
}

describe('Manager 结果引用用户请求', () => {
  it('Manager 回合回复在项目群里引用对应的用户消息', async () => {
    const { dir, store, project } = setup()
    allowFreeManagerRuntime(store, project.id, 'cli_codex')
    updateManagerSettings(store, project.id, { enabled: true })
    const bot = createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: dir,
      getSkills: () => [],
      cliRunnerOverride: (async () => ({
        data: { reply: '已按你的要求核对标题。', questions: [], actions: [], warnings: [] },
        modelUsed: 'test-model'
      })) as unknown as typeof runStructuredCli
    })
    const receipt = await routeTeamSend(store, bot, {
      projectId: project.id,
      clientRequestId: 'quote-manager-reply',
      operationKind: 'message',
      text: '请核对商品标题'
    })
    const reply = store.db
      .prepare(
        `SELECT id, reply_to_id, source_kind FROM team_messages
          WHERE project_id = ? AND source_kind = 'bot_message' AND id != ?
          ORDER BY seq DESC LIMIT 1`
      )
      .get(project.id, receipt.messageId) as { id: string; reply_to_id: string | null; source_kind: string }
    expect(reply.reply_to_id).toBe(receipt.messageId)
    store.close()
  })

  it('管家关闭时的项目聊天结果同样引用用户消息，用户自己的回复关系保持不变', async () => {
    const { dir, store, project } = setup()
    // 默认解锁后「管家关闭」是显式存值才有的行为（§2.6：夹具显式关闭，断言不动）
    updateManagerSettings(store, project.id, { enabled: false })
    const first = sendTeamMessage(store, {
      send: { projectId: project.id, clientRequestId: 'user-parent', operationKind: 'message', text: '先说目标', mode: 'discuss' }
    })
    const bot = createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: dir,
      getSkills: () => [],
      interpretConversation: async () => ({
        intent: 'chat',
        reply: '收到，我来跟进。',
        goalText: null,
        control: null,
        modelUsed: 'mock-model'
      })
    })
    const receipt = await routeTeamSend(store, bot, {
      projectId: project.id,
      clientRequestId: 'quote-bot-reply',
      operationKind: 'message',
      text: '接着做标题',
      replyToId: first.messageId
    })
    const userRow = store.db
      .prepare('SELECT reply_to_id FROM team_messages WHERE id = ?')
      .get(receipt.messageId) as { reply_to_id: string | null }
    expect(userRow.reply_to_id).toBe(first.messageId)
    const reply = store.db
      .prepare(
        `SELECT reply_to_id FROM team_messages
          WHERE project_id = ? AND source_kind = 'bot_message'
          ORDER BY seq DESC LIMIT 1`
      )
      .get(project.id) as { reply_to_id: string | null }
    expect(reply.reply_to_id).toBe(receipt.messageId)
    store.close()
  })

  it('跟进会话投影保留线程内 replyToId', () => {
    const projector = new ChatMessageProjector()
    const message = projector.projectAgentSessionEvent(
      {
        id: 'evt_user_2',
        sessionId: 'sess-follow',
        seq: 2,
        type: 'user',
        payload: { text: '按刚才那条继续', replyToId: 'evt_user_1' },
        createdAt: '2026-12-24T00:00:00.000Z'
      },
      { projectId: 'p1', conversationId: 'c1', linkedBotMessages: {}, linkedHandoffs: {} }
    )
    expect(message?.replyToId).toBe('evt_user_1')
  })

  it('跟进会话发送可引用同一线程消息，且不写入项目群', async () => {
    const { dir, store, project, memberId } = setup()
    class FakeSession implements AgentSessionHandle {
      readonly capabilities = { streams: true, structuredOutput: true } as const
      constructor(private readonly driverOptions: SessionDriverOptions) {}
      get sessionId(): string {
        return 'native-follow'
      }
      get isClosed(): boolean {
        return false
      }
      async start(): Promise<{ sessionId: string }> {
        return { sessionId: 'native-follow' }
      }
      async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
        this.driverOptions.onEvent?.({ type: 'text', text: `回复:${text}` } as never)
        options.onEvent?.({ type: 'text', text: `回复:${text}` } as never)
        return { stopReason: 'end_turn', text: `回复:${text}` }
      }
      close(): void {}
      async waitForExit(): Promise<void> {}
    }
    const service = new AgentSessionService(store, {
      dataDir: dir,
      mcpEnabled: false,
      createSession: (driverOptions) => new FakeSession(driverOptions)
    })
    const opened = await service.open({
      projectId: project.id,
      agentRole: 'research',
      runtimeId: 'cli_codex',
      memberId,
      contextKey: 'direct'
    })
    const first = await service.send(opened.id, '先看标题', { clientRequestId: 'follow-1', expectedMemberId: memberId, direct: true })
    if ('sendState' in first && first.sendState !== 'completed') throw new Error('first send failed')
    const parent = store.listAgentSessionEvents(opened.id).find((event) => event.type === 'user')
    expect(parent).toBeTruthy()
    const firstMemberReply = store.listAgentSessionEvents(opened.id).find((event) => event.type === 'text')
    expect((firstMemberReply?.payload as { replyToId?: string }).replyToId).toBe(parent!.id)
    const beforeTeam = store.db.prepare('SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ?').get(project.id) as { n: number }
    const second = await service.send(opened.id, '按上一条继续', {
      clientRequestId: 'follow-2',
      expectedMemberId: memberId,
      direct: true,
      replyToId: parent!.id
    })
    if ('sendState' in second && second.sendState !== 'completed') throw new Error('second send failed')
    const replyUser = store.listAgentSessionEvents(opened.id).filter((event) => event.type === 'user').at(-1)
    expect((replyUser?.payload as { replyToId?: string }).replyToId).toBe(parent!.id)
    const memberReply = store.listAgentSessionEvents(opened.id).filter((event) => event.type === 'text').at(-1)
    expect((memberReply?.payload as { replyToId?: string }).replyToId).toBe(replyUser!.id)
    const afterTeam = store.db.prepare('SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ?').get(project.id) as { n: number }
    expect(afterTeam.n).toBe(beforeTeam.n)
    await service.closeAll()
    store.close()
  })
})

describe('Manager 成员执行控制宿主门禁', () => {
  it('暂停问询后调度不会继续该成员任务，停止确认前不能继续，确认后可继续', async () => {
    const { store, project, memberId } = setup()
    updateManagerSettings(store, project.id, {
      enabled: true,
      policy: { autoDispatchApprovedTasks: true }
    })
    const turn = createMemberWorkTurn(store, {
      projectId: project.id,
      memberId,
      managerActionId: 'assign-inquiry-1',
      kind: 'inquiry',
      title: '核对标题',
      instructionText: '只回答标题是否清楚'
    })
    store.db.prepare(`UPDATE member_work_turns SET status = 'running' WHERE id = ?`).run(turn.id)
    const paused = await pauseMemberExecution(store, { projectId: project.id, memberId, turnId: turn.id })
    expect(paused.pause.status).toBe('paused')
    expect(paused.pause.stopConfirmedAt).toBeTruthy()
    const notices = store.listBotMessages(project.id).map((item) => item.text)
    expect(notices.some((text) => text.includes('Manager 已暂停'))).toBe(true)

    const task = store.createTask({
      projectId: project.id,
      taskType: 'general',
      agentRole: 'research',
      title: '调研任务'
    })
    store.updateTask({ taskId: task.id, assigneeMemberId: memberId })
    store.savePlanConfirmation('plan_pause', project.id, [task.id])
    expect(pickReadyTask(store, project.id)).toBeNull()

    await expect(startMemberExecution(store, { projectId: project.id, memberId, taskId: task.id })).rejects.toThrow(
      /暂停/
    )
    const continued = await continueMemberExecution(store, { projectId: project.id, memberId, turnId: turn.id })
    expect(continued.notice).toContain('已继续')
    store.close()
  })

  it('运行中的任务在停止未确认前保持 pausing，确认停止后才能继续', async () => {
    const { store, project, memberId } = setup()
    updateManagerSettings(store, project.id, {
      enabled: true,
      policy: { autoDispatchApprovedTasks: true }
    })
    const task = store.createTask({
      projectId: project.id,
      taskType: 'general',
      agentRole: 'research',
      title: '正在跑的调研'
    })
    store.updateTask({ taskId: task.id, assigneeMemberId: memberId })
    store.updateTaskStatus(task.id, 'running')
    const run = store.createAgentRun({ taskId: task.id, status: 'running' })

    const pausePromise = pauseMemberExecution(
      store,
      { projectId: project.id, memberId, taskId: task.id },
      { stopTimeoutMs: 400 }
    )
    await new Promise((resolve) => setTimeout(resolve, 60))
    const pausing = store.db
      .prepare(`SELECT status FROM member_execution_pauses WHERE project_id = ? AND member_id = ?`)
      .get(project.id, memberId) as { status: string }
    expect(pausing.status).toBe('pausing')
    await expect(continueMemberExecution(store, { projectId: project.id, memberId })).rejects.toThrow(/停止/)

    store.updateAgentRun(run.id, { status: 'cancelled' })
    clearAgentRunStopBlock(store, run.id)
    store.updateTaskStatus(task.id, 'todo')
    const paused = await pausePromise
    expect(paused.pause.status).toBe('paused')
    expect(store.getAgentRun(run.id)?.status).toBe('cancelled')
    store.close()
  })

  it('项目暂停时 Manager 不能暂停成员；启动仍受自动派发开关约束', async () => {
    const { store, project, memberId } = setup()
    const turn = createMemberWorkTurn(store, {
      projectId: project.id,
      memberId,
      managerActionId: 'assign-inquiry-2',
      kind: 'inquiry',
      title: '问一句',
      instructionText: '只回答'
    })
    store.setBotPaused(project.id, true)
    await expect(pauseMemberExecution(store, { projectId: project.id, memberId, turnId: turn.id })).rejects.toThrow(
      /项目已暂停/
    )
    store.setBotPaused(project.id, false)

    const task = store.createTask({
      projectId: project.id,
      taskType: 'general',
      agentRole: 'research',
      title: '待启动任务'
    })
    store.updateTask({ taskId: task.id, assigneeMemberId: memberId })
    store.savePlanConfirmation('plan_start', project.id, [task.id])
    // 默认解锁后开关默认开启：关闭行为只在 CEO 显式关闭时成立（§2.6：夹具显式关闭，断言不动）
    updateManagerSettings(store, project.id, { policy: { autoDispatchApprovedTasks: false } })
    await expect(startMemberExecution(store, { projectId: project.id, memberId, taskId: task.id })).rejects.toThrow(
      /autoDispatchApprovedTasks/
    )

    updateManagerSettings(store, project.id, { enabled: true, policy: { autoDispatchApprovedTasks: true } })
    const member = getTeamMemberById(store, memberId)!
    const tool = createManagerActionTool({
      store,
      projectId: project.id,
      policy: { ...DEFAULT_MANAGER_POLICY, autoDispatchApprovedTasks: true },
      startWorkflow: () => undefined
    })
    const started = await tool.execute({
      actionId: 'start-1',
      projectId: project.id,
      targetRef: memberId,
      expectedVersion: teamMemberVersion(member),
      reason: '启动已安排任务',
      action: { kind: 'start_member_work', payload: { memberId, taskId: task.id } }
    })
    expect(started.status).toBe('applied')
    expect(started.reason).toContain('已启动')
    store.close()
  })

  it('用户 @ 成员仍只进入管家，不创建成员投递', async () => {
    const { store, project, memberId } = setup()
    let calls = 0
    const receipt = await routeTeamSend(
      store,
      {
        send: async () => {
          calls += 1
          return []
        },
        sendIdempotent: async () => {
          calls += 1
          return { sendState: 'completed', messages: [] }
        }
      },
      {
        projectId: project.id,
        clientRequestId: 'mention-still-hint',
        operationKind: 'message',
        text: '请研究员看一下',
        mentionIds: [memberId],
        requestReply: true
      }
    )
    expect(calls).toBe(1)
    expect(receipt.deliveryIds).toEqual([])
    store.close()
  })

  it('排队问询和空闲会话不能暂停；只有正在运行的工作可以暂停', async () => {
    const { dir, store, project, memberId } = setup()
    const queued = createMemberWorkTurn(store, {
      projectId: project.id,
      memberId,
      managerActionId: 'assign-queued',
      kind: 'inquiry',
      title: '排队问询',
      instructionText: '只回答'
    })
    await expect(pauseMemberExecution(store, { projectId: project.id, memberId, turnId: queued.id })).rejects.toThrow(
      /正在运行/
    )

    const session = store.createAgentSession({
      projectId: project.id,
      agentRole: 'research',
      runtimeId: 'cli_codex'
    })
    setAgentSessionMemberBinding(store, session.id, memberId, 'direct')
    await expect(
      pauseMemberExecution(
        store,
        { projectId: project.id, memberId },
        { agentSessions: { hasActiveTurn: () => false, cancelTurn: () => false } as never }
      )
    ).rejects.toThrow(/正在运行/)
    expect(isMemberExecutionPaused(store, project.id, memberId)).toBe(false)

    let sessionTurnActive = true
    const paused = await pauseMemberExecution(
      store,
      { projectId: project.id, memberId, actionId: 'pause-session-1' },
      {
        agentSessions: {
          hasActiveTurn: (sessionId: string) => sessionTurnActive && sessionId === session.id,
          cancelTurn: () => {
            sessionTurnActive = false
            return true
          }
        } as never
      }
    )
    expect(paused.pause.status).toBe('paused')
    expect(paused.pause.targetKind).toBe('session')
    expect(dir).toBeTruthy()
    store.close()
  })

  it('停止确认超时会撤回 pausing 记录并留下失败审计', async () => {
    const { store, project, memberId } = setup()
    const task = store.createTask({
      projectId: project.id,
      taskType: 'general',
      agentRole: 'research',
      title: '停不下来的调研'
    })
    store.updateTask({ taskId: task.id, assigneeMemberId: memberId })
    store.updateTaskStatus(task.id, 'running')
    store.createAgentRun({ taskId: task.id, status: 'running' })

    await expect(
      pauseMemberExecution(store, { projectId: project.id, memberId, taskId: task.id, actionId: 'pause-timeout' }, { stopTimeoutMs: 80 })
    ).rejects.toThrow(/撤回/)
    expect(isMemberExecutionPaused(store, project.id, memberId)).toBe(false)
    expect(
      store.db.prepare(`SELECT status FROM member_execution_pauses WHERE project_id = ? AND member_id = ?`).all(project.id, memberId)
    ).toEqual([])
    expect(store.listAuditLogs(project.id, 20).some((entry) => entry.action === 'manager.member_pause_unconfirmed')).toBe(true)
    store.close()
  })

  it('同一 pause actionId 在账本缺失时重放返回原回执，不因已暂停而拒绝', async () => {
    const { store, project, memberId } = setup()
    updateManagerSettings(store, project.id, { enabled: true })
    const turn = createMemberWorkTurn(store, {
      projectId: project.id,
      memberId,
      managerActionId: 'assign-inquiry-replay',
      kind: 'inquiry',
      title: '核对标题',
      instructionText: '只回答标题是否清楚'
    })
    store.db.prepare(`UPDATE member_work_turns SET status = 'running' WHERE id = ?`).run(turn.id)
    const member = getTeamMemberById(store, memberId)!
    const tool = createManagerActionTool({
      store,
      projectId: project.id,
      policy: { ...DEFAULT_MANAGER_POLICY, autoDispatchApprovedTasks: true }
    })
    const envelope = {
      actionId: 'pause-replay-1',
      projectId: project.id,
      targetRef: memberId,
      expectedVersion: teamMemberVersion(member),
      reason: '暂停正在运行的问询',
      action: { kind: 'pause_member_work' as const, payload: { memberId, turnId: turn.id } }
    }
    const first = await tool.execute(envelope)
    expect(first.status).toBe('applied')
    store.db.prepare(`DELETE FROM manager_action_ledger WHERE project_id = ? AND action_id = ?`).run(project.id, envelope.actionId)
    const replay = await tool.execute(envelope)
    expect(replay).toEqual(first)
    expect(replay.reason).toContain('已暂停')
    const notices = store.listBotMessages(project.id).filter((item) => item.text.includes('Manager 已暂停'))
    expect(notices).toHaveLength(1)
    store.close()
  })
})

describe('Manager 可见回复不含机器回执', () => {
  it('项目群 Manager 回复只保留用户可读结论，不写出动作回执', async () => {
    const { dir, store, project, memberId } = setup()
    allowFreeManagerRuntime(store, project.id, 'cli_codex')
    updateManagerSettings(store, project.id, { enabled: true })
    const turn = createMemberWorkTurn(store, {
      projectId: project.id,
      memberId,
      managerActionId: 'assign-inquiry-visible',
      kind: 'inquiry',
      title: '核对标题',
      instructionText: '只回答'
    })
    store.db.prepare(`UPDATE member_work_turns SET status = 'running' WHERE id = ?`).run(turn.id)
    let calls = 0
    const bot = createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: dir,
      getSkills: () => [],
      cliRunnerOverride: (async () => {
        calls += 1
        if (calls === 1) {
          return {
            data: {
              reply: '已按你的要求暂停研究员。\n【管理动作回执】\n- pause-visible：applied',
              questions: [],
              actions: [
                {
                  actionId: 'pause-visible',
                  targetRef: memberId,
                  expectedVersion: 0,
                  reason: '暂停问询',
                  action: { kind: 'pause_member_work', payload: { memberId, turnId: turn.id } }
                }
              ],
              warnings: []
            },
            modelUsed: 'test-model'
          }
        }
        return { data: { reply: '已暂停研究员的问询。', questions: [], actions: [], warnings: [] }, modelUsed: 'test-model' }
      }) as unknown as typeof runStructuredCli
    })
    await routeTeamSend(store, bot, {
      projectId: project.id,
      clientRequestId: 'visible-manager-reply',
      operationKind: 'message',
      text: '先暂停研究员'
    })
    const replies = store.listBotMessages(project.id).map((item) => item.text)
    const managerReply = replies.at(-1) ?? ''
    // 回执事实栏（V1.5 回执事实栏 §5）：叙述后面多出宿主生成的【本回合宿主记录】一段，
    // 停用生效行带宿主写的 targetRef 与原因；模型叙述部分仍不得泄漏机器回执与 id
    expect(managerReply.startsWith('已暂停研究员的问询。\n\n【本回合宿主记录】\n- pause_member_work → ')).toBe(true)
    expect(managerReply.endsWith('：已生效（Manager 已暂停「研究员」的问询。）')).toBe(true)
    const narrative = managerReply.split('\n\n【本回合宿主记录】')[0] ?? ''
    expect(narrative).toBe('已暂停研究员的问询。')
    expect(replies.join('\n')).not.toContain('【管理动作回执】')
    expect(replies.join('\n')).not.toContain('pause-visible')
    expect(narrative).not.toMatch(/memberId|task_|tmm_/)
    store.close()
  })
})
