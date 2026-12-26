import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentRun, BotMessage, PlanPreview, Task } from '../../shared/contracts'
import type { TeamGroupPage, TeamSend } from '../../shared/team-contracts'
import { IPC_CHANNELS } from '../../shared/ipc'
import { buildConversationContext } from '../bot/context'
import type { ConversationInterpreter } from '../bot/conversation'
import { ConversationMessageReader } from '../chat/conversation-message-reader'
import { appendBotMessage, confirmPlanAction } from '../bot/messages'
import { createBotRuntime } from '../bot/runtime'
import type { GoalPlanOptions } from '../bot/turns'
import type { BotTaskRunner } from '../bot/workflow'
import { previewPlan } from '../coordinator/planner'
import { getPlanPreviewState } from '../db/plan-previews'
import { getChatSendRequest } from '../db/chat-send-requests'
import { updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import {
  ensureDefaultTeam,
  getTeamMessageById,
  getTeamWelcome,
  isTeamSyncEnabled,
  listProjectMessages,
  listTaskMessages,
  listTeamChanges,
  listTeamMembers,
  projectBotMessagesToTeam,
  publishTeamMessageReference,
  routeTeamSend,
  sendTeamMessage,
  setTeamSyncEnabled,
  unpublishTeamMessageReference
} from '../db/team-collaboration'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { createUtilityRuntime } from '../index'

const MOCK_SKILLS = ['platform-tiktok', 'category-toy'].map((id) => ({
  id,
  name: id,
  description: `Mock skill ${id}`,
  scope: 'custom' as const,
  filePath: `/skills/${id}/SKILL.md`,
  platforms: ['tiktok' as const],
  stages: ['selling' as const],
  content: `# ${id}`
}))

const dirs: string[] = []
const openStores: Array<{ close: () => void }> = []

afterEach(() => {
  for (const item of openStores.splice(0)) {
    try { item.close() } catch { /* already closed */ }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function openTracked(dbPath: string): AdeStore {
  const store = new AdeStore(dbPath)
  openStores.push(store)
  return store
}

function makeDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createTask(store: AdeStore, projectId: string, title = '任务'): Task {
  return store.createTask({ projectId, title, taskType: 'general', agentRole: 'coordinator' })
}

function setupCatalog(store: AdeStore, projectId: string): void {
  store.createAccountTrack({
    projectId,
    name: 'TK-Selling-01',
    platform: 'tiktok',
    accountKind: 'tiktok_marketing',
    stage: 'selling'
  })
  store.createSku({ projectId, code: 'SKU-A', name: '解压玩具', tier: 'S' })
}

function bindCli(store: AdeStore, projectId: string): void {
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_agy', projectId })
}

function createFakeRunner(store: AdeStore) {
  const taskIds: string[] = []
  const runner: BotTaskRunner = async ({ taskId }) => {
    taskIds.push(taskId)
    store.db.prepare("UPDATE tasks SET status = 'done', updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), taskId)
    const task = store.getTask(taskId)!
    const run: AgentRun = store.createAgentRun({
      taskId: task.id,
      projectId: task.projectId,
      agentRole: task.agentRole,
      status: 'succeeded'
    })
    return { task, run }
  }
  return { runner, taskIds }
}

function makeCountingBot(
  store: AdeStore,
  dir: string,
  options: {
    interpret?: ConversationInterpreter
    planAsync?: (projectId: string, text: string, options?: GoalPlanOptions) => Promise<PlanPreview>
  } = {}
) {
  // 经典理解路径用例：默认解锁后需显式关闭 Manager（§2.6）
  for (const project of store.listProjects()) updateManagerSettings(store, project.id, { enabled: false })
  const fake = createFakeRunner(store)
  let interpretCalls = 0
  let planCalls = 0
  const interpretConversation: ConversationInterpreter =
    options.interpret ?? (async ({ text }) => ({ intent: 'chat', reply: `管家回复：${text}`, goalText: null, control: null, modelUsed: null }))
  const bot = createBotRuntime({
    store,
    guardrails: new GuardrailEngine(store, getToolSpec),
    dataDir: dir,
    getSkills: () => MOCK_SKILLS,
    runTask: fake.runner,
    interpretConversation: async (args) => {
      interpretCalls += 1
      return interpretConversation(args)
    },
    planAsync: options.planAsync
      ? async (pid, text, planOptions) => {
          planCalls += 1
          return options.planAsync!(pid, text, planOptions)
        }
      : async (pid, text) => {
          planCalls += 1
          return previewPlan(store, MOCK_SKILLS, pid, text)
        }
  })
  return {
    bot,
    taskIds: fake.taskIds,
    counts: () => ({ interpret: interpretCalls, plan: planCalls, taskRuns: fake.taskIds.length })
  }
}

function groupSend(projectId: string, clientRequestId: string, text: string, extra: Partial<TeamSend> = {}): TeamSend {
  return {
    projectId,
    clientRequestId,
    operationKind: 'message',
    text,
    mode: 'discuss',
    ...extra
  }
}

function storeCountConfirmation(store: AdeStore, previewToken: string): number {
  return Number((store.db.prepare('SELECT COUNT(*) AS n FROM plan_confirmations WHERE preview_token = ?')
    .get(previewToken) as { n: number }).n)
}

function tableCount(store: AdeStore, table: string, projectId?: string): number {
  const sql = projectId
    ? `SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`
    : `SELECT COUNT(*) AS n FROM ${table}`
  const row = (projectId ? store.db.prepare(sql).get(projectId) : store.db.prepare(sql).get()) as { n: number }
  return Number(row.n)
}

function linkRestrictedWorkOrder(store: AdeStore, projectId: string, taskId: string): string {
  const now = new Date().toISOString()
  const orderId = `wo-${taskId}`
  store.db.prepare(`
    INSERT INTO work_orders (id, project_id, title, owner_id, state, revision, baseline_version, created_at, updated_at)
    VALUES (?, ?, '受限工单', 'manager', 'active', 1, 1, ?, ?)
  `).run(orderId, projectId, now, now)
  store.db.prepare(`
    INSERT INTO work_order_baselines (
      order_id, version, project_id, title, owner_id, original_ref_json, intent_json,
      constraints_json, pending_authorizations_json, approved_by, approved_at, created_at
    ) VALUES (?, 1, ?, '受限工单', 'manager', '{}', '{}', '[]', '[]', 'user', ?, ?)
  `).run(orderId, projectId, now, now)
  store.db.prepare(`
    INSERT INTO work_order_task_links (id, task_id, order_id, project_id, baseline_version, purpose, criterion_ids_json, supports_json, purpose_note, created_at, updated_at)
    VALUES (?, ?, ?, ?, 1, 'direct', '[]', '[]', '受限', ?, ?)
  `).run(`wol-${taskId}`, taskId, orderId, projectId, now, now)
  return orderId
}

describe('D5-E E1 · T01 默认群两成员、唯一可恢复欢迎与并发/重开幂等', () => {
  it('新项目建群两成员一欢迎；两连接并发/重复初始化与重开后不重复，零外部调用、零投递表', async () => {
    const dir = tempDir('e1-t01-')
    const dbPath = join(dir, 't01.sqlite')
    const store = openTracked(dbPath)
    const external = makeCountingBot(store, dir)
    const pid = store.createProject({ name: '互动故事站', category: '解压玩具' }).id

    expect(isTeamSyncEnabled(store, pid)).toBe(true)
    const members = listTeamMembers(store, pid)
    expect(members).toHaveLength(2)
    expect(members.map((m) => m.kind).sort()).toEqual(['manager', 'user'])
    const welcome1 = getTeamWelcome(store, pid)
    expect(welcome1).toMatchObject({ projectId: pid, sourceKind: 'team_welcome', sourceId: pid, revision: 1, visibility: 'project' })
    expect(welcome1.id).toBe(getTeamWelcome(store, pid).id)

    // 第二连接同时存活，交替/并发初始化
    const otherConn = openTracked(dbPath)
    await Promise.all([
      Promise.resolve(ensureDefaultTeam(store, pid)),
      Promise.resolve(ensureDefaultTeam(otherConn, pid)),
      Promise.resolve(listTeamMembers(otherConn, pid))
    ])
    for (let i = 0; i < 5; i += 1) {
      ensureDefaultTeam(store, pid)
      ensureDefaultTeam(otherConn, pid)
    }
    expect(tableCount(store, 'team_members', pid)).toBe(2)
    expect(listTeamMembers(otherConn, pid).map((m) => m.id).sort()).toEqual(members.map((m) => m.id).sort())
    expect(getTeamWelcome(otherConn, pid)).toEqual(welcome1)

    // 欢迎不注入 Bot 私聊，也不产生重复消息/投递
    expect(tableCount(store, 'bot_messages', pid)).toBe(0)
    expect(tableCount(store, 'agent_runs', pid)).toBe(0)
    expect(tableCount(store, 'manager_events', pid)).toBe(0)
    expect(store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'team_deliveries'").get()).toEqual({ name: 'team_deliveries' })
    expect(tableCount(store, 'team_deliveries', pid)).toBe(0)
    expect(external.counts()).toEqual({ interpret: 0, plan: 0, taskRuns: 0 })

    store.close()
    otherConn.close()
    openStores.splice(0, openStores.length)

    const reopened = openTracked(dbPath)
    expect(listTeamMembers(reopened, pid)).toHaveLength(2)
    expect(getTeamWelcome(reopened, pid)).toEqual(welcome1)
    expect(getTeamWelcome(reopened, pid).body).toContain('互动故事站')

    // 真实 IPC TEAM_MEMBERS / TEAM_LIST：群视图含一条可恢复欢迎，欢迎只在第一页出现
    const util = createUtilityRuntime({ dbPath, dataDir: dir, skillsDir: join(process.cwd(), 'skills') })
    openStores.push({ close: () => { try { util.store.close() } catch { /* ignore */ } } })
    const membersRes = await util.handleRequest({ id: '1', method: IPC_CHANNELS.TEAM_MEMBERS, params: { projectId: pid } })
    expect(membersRes.ok).toBe(true)
    expect(membersRes.result as unknown[]).toHaveLength(2)
    const listRes = await util.handleRequest({ id: '2', method: IPC_CHANNELS.TEAM_LIST, params: { projectId: pid, limit: 50 } })
    expect(listRes.ok).toBe(true)
    const page = listRes.result as TeamGroupPage
    expect(page.welcome.id).toBe(welcome1.id)
    expect(page.items.filter((item) => item.sourceKind === 'team_welcome')).toHaveLength(1)
    expect(page.items[0]?.id).toBe(welcome1.id)
    expect(external.counts()).toEqual({ interpret: 0, plan: 0, taskRuns: 0 })
  })

  it('T01 补充：老项目无设置行时幂等补两名默认成员且 sync 默认关闭', () => {
    const store = new AdeStore(':memory:')
    openStores.push(store)
    const pid = store.createProject({ name: '模拟老项目', category: '解压玩具' }).id
    store.db.prepare('DELETE FROM team_project_settings WHERE project_id = ?').run(pid)
    store.db.prepare('DELETE FROM team_members WHERE project_id = ?').run(pid)
    expect(isTeamSyncEnabled(store, pid)).toBe(false)
    ensureDefaultTeam(store, pid)
    ensureDefaultTeam(store, pid)
    expect(listTeamMembers(store, pid).filter((m) => m.kind === 'user')).toHaveLength(1)
    expect(listTeamMembers(store, pid).filter((m) => m.kind === 'manager')).toHaveLength(1)
    expect(isTeamSyncEnabled(store, pid)).toBe(false)
  })
})

describe('D5-E E1 · T02 旧库对话/待确认/已裁决升级两次', () => {
  it('v47 前旧库升级与二次打开：顺序/action ID/已处理状态不变，按钮有效或失效，零重放、私聊不公开', async () => {
    const dir = tempDir('e1-t02-')
    const dbPath = join(dir, 't02.sqlite')
    const legacy = new AdeStore(dbPath)
    const pid = legacy.createProject({ name: '旧库项目', category: '解压玩具' }).id
    updateManagerSettings(legacy, pid, { enabled: false }) // 旧库私聊走经典路径（§2.6）
    setupCatalog(legacy, pid)
    bindCli(legacy, pid)
    const fake = createFakeRunner(legacy)
    const legacyBot = createBotRuntime({
      store: legacy,
      guardrails: new GuardrailEngine(legacy, getToolSpec),
      dataDir: dir,
      getSkills: () => MOCK_SKILLS,
      runTask: fake.runner,
      interpretConversation: async () => ({ intent: 'chat', reply: '旧私聊回复', goalText: null, control: null, modelUsed: null })
    })
    const sentPrivate = await legacyBot.send(pid, '私聊：预算先按五万')
    const actedPreview = previewPlan(legacy, MOCK_SKILLS, pid, '旧私聊已裁决目标')
    const actedCard = appendBotMessage(legacy, {
      projectId: pid,
      kind: 'plan',
      text: actedPreview.summary,
      plan: actedPreview,
      actions: [confirmPlanAction()]
    })
    legacy.setBotPendingPlanToken(pid, actedPreview.previewToken)
    await legacyBot.act(pid, actedCard.id, actedCard.actions[0]!.id)

    const pendingPreview = previewPlan(legacy, MOCK_SKILLS, pid, '旧私聊待确认目标')
    const pendingCard = appendBotMessage(legacy, {
      projectId: pid,
      kind: 'plan',
      text: pendingPreview.summary,
      plan: pendingPreview,
      actions: [confirmPlanAction()]
    })
    legacy.setBotPendingPlanToken(pid, pendingPreview.previewToken)

    const snapshotBot = legacy.listBotMessages(pid)
    const snapshotRunsCount = tableCount(legacy, 'agent_runs', pid)
    const actedBefore = legacy.getBotMessage(actedCard.id)!
    expect(actedBefore.actedAt).not.toBeNull()
    expect(pendingCard.actedAt).toBeNull()
    expect(getPlanPreviewState(legacy, pendingPreview.previewToken).status).toBe('pending')
    const orderIds = [sentPrivate[0]!.id, sentPrivate[1]!.id, actedCard.id, pendingCard.id]
    const positions = orderIds.map((id) => snapshotBot.findIndex((m) => m.id === id))
    expect(positions.every((pos) => pos >= 0)).toBe(true)
    expect(positions).toEqual([...positions].sort((a, b) => a - b))
    legacy.close()
    openStores.splice(openStores.indexOf(legacy), 1)

    // 回退为 v47 前库形态（无团队四表、无 v47 迁移记录）
    const raw = new DatabaseSync(dbPath)
    raw.exec('PRAGMA foreign_keys = OFF;')
    raw.exec('DROP TABLE IF EXISTS task_handoffs;')
    raw.exec('DROP TABLE IF EXISTS team_changes;')
    raw.exec('DROP TABLE IF EXISTS team_messages;')
    raw.exec('DROP TABLE IF EXISTS team_project_settings;')
    raw.exec('DROP TABLE IF EXISTS team_members;')
    raw.exec('DROP TABLE IF EXISTS team_memory_digests; DROP TABLE IF EXISTS team_contexts; DROP TABLE IF EXISTS team_continuity_records; DROP TABLE IF EXISTS team_context_consumptions; DELETE FROM schema_migrations WHERE version >= 47;')
    // 夹具从当前库回退：旧私聊行恢复为未归属会话，供 v54 按归档规则重判。
    const botCols = (raw.prepare('PRAGMA table_info(bot_messages)').all() as Array<{ name: string }>).map((col) => col.name)
    if (botCols.includes('conversation_key')) {
      raw.exec(`UPDATE bot_messages SET conversation_key = NULL, audience = 'private'`)
    }
    raw.exec('PRAGMA foreign_keys = ON;')
    raw.close()

    let afterRoundOne: BotMessage[] | null = null
    for (const round of [1, 2]) {
      const upgraded = openTracked(dbPath)
      const bot = createBotRuntime({
        store: upgraded,
        guardrails: new GuardrailEngine(upgraded, getToolSpec),
        dataDir: dir,
        getSkills: () => MOCK_SKILLS,
        runTask: createFakeRunner(upgraded).runner,
        interpretConversation: async () => { throw new Error('升级/补建不得调用模型') },
        planAsync: async () => { throw new Error('升级/补建不得触发规划') }
      })
      ensureDefaultTeam(upgraded, pid)
      ensureDefaultTeam(upgraded, pid)
      expect(listTeamMembers(upgraded, pid)).toHaveLength(2)
      expect(isTeamSyncEnabled(upgraded, pid)).toBe(false)
      const stableBot = (message: BotMessage) => ({
        id: message.id,
        role: message.role,
        kind: message.kind,
        text: message.text,
        actions: message.actions,
        actedAt: message.actedAt,
        planToken: message.plan?.previewToken ?? null,
        createdAt: message.createdAt
      })
      if (round === 1) {
        expect(upgraded.listBotMessages(pid).map(stableBot)).toEqual(snapshotBot.map(stableBot))
        expect(tableCount(upgraded, 'bot_messages', pid)).toBe(snapshotBot.length)
        expect(tableCount(upgraded, 'agent_runs', pid)).toBe(snapshotRunsCount)
        expect(upgraded.getBotMessage(pendingCard.id)).toMatchObject({
          conversationKey: `group:${pid}`,
          audience: 'private'
        })
        expect(upgraded.getBotMessage(actedCard.id)?.conversationKey ?? null).toBeNull()
        expect(upgraded.getBotMessage(sentPrivate[0]!.id)?.conversationKey ?? null).toBeNull()
      } else {
        expect(upgraded.listBotMessages(pid)).toEqual(afterRoundOne)
      }

      const group = listProjectMessages(upgraded, pid)
      expect(JSON.stringify(group)).not.toContain('私聊：预算先按五万')
      expect(JSON.stringify(group)).not.toContain(actedPreview.previewToken)
      if (round === 1) {
        const pendingRow = upgraded.db.prepare(`
          SELECT audience, visibility, published_to_project_at, task_id
            FROM team_messages
           WHERE project_id = ? AND source_kind = 'bot_message' AND source_id = ?
        `).get(pid, pendingCard.id) as {
          audience?: string
          visibility?: string
          published_to_project_at?: string | null
          task_id?: string | null
        } | undefined
        expect(pendingRow).toMatchObject({
          audience: 'private',
          visibility: 'restricted',
          published_to_project_at: null,
          task_id: null
        })
        expect(JSON.stringify(group)).toContain(pendingPreview.previewToken)
        const agentId = `tmm_e1_agent_${round}`
        const now = new Date().toISOString()
        upgraded.db.prepare(`
          INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
          VALUES (?, ?, 'agent', '研发', 'creative', NULL, 'active', ?, ?)
        `).run(agentId, pid, now, now)
        const agentPage = new ConversationMessageReader(upgraded).read(
          { kind: 'project_group', projectId: pid, conversationId: `group:${pid}` },
          { viewer: { memberId: agentId } }
        )
        expect(JSON.stringify(agentPage)).not.toContain(pendingPreview.previewToken)
        expect(JSON.stringify(agentPage)).not.toContain('私聊：预算先按五万')
        upgraded.db.prepare('DELETE FROM team_members WHERE id = ?').run(agentId)
      }

      if (round === 1) {
        // 待确认按钮有效：经原 bot.act 确认一次并落确认记录；已裁决与再次点击均失效且不重复执行
        expect(storeCountConfirmation(upgraded, pendingPreview.previewToken)).toBe(0)
        const afterAct = await bot.act(pid, pendingCard.id, pendingCard.actions[0]!.id)
        expect(afterAct.length).toBeGreaterThan(0)
        expect(getPlanPreviewState(upgraded, pendingPreview.previewToken).status).toBe('confirmed')
        expect(storeCountConfirmation(upgraded, pendingPreview.previewToken)).toBe(1)
        const actedAtAfterConfirm = upgraded.getBotMessage(pendingCard.id)!.actedAt
        expect(actedAtAfterConfirm).not.toBeNull()
        // 蜂群调度 V0.2：确认后的执行循环在后台收尾比上一版多几个微任务；先等它结束再记消息数
        await vi.waitFor(() => {
          expect(bot.status(pid).state).not.toBe('running')
        })
        const botMessagesAfterConfirm = tableCount(upgraded, 'bot_messages', pid)
        await expect(bot.act(pid, pendingCard.id, pendingCard.actions[0]!.id)).rejects.toThrow(/已执行过/)
        await expect(bot.act(pid, actedCard.id, actedCard.actions[0]!.id)).rejects.toThrow(/已执行过/)
        expect(upgraded.getBotMessage(pendingCard.id)!.actedAt).toBe(actedAtAfterConfirm)
        expect(storeCountConfirmation(upgraded, pendingPreview.previewToken)).toBe(1)
        expect(tableCount(upgraded, 'bot_messages', pid)).toBe(botMessagesAfterConfirm)
        afterRoundOne = upgraded.listBotMessages(pid)
      } else {
        expect(upgraded.getBotMessage(pendingCard.id)!.actedAt).not.toBeNull()
        expect(upgraded.getBotMessage(actedCard.id)!.actedAt).not.toBeNull()
        expect(snapshotBot.every((m) => upgraded.getBotMessage(m.id) != null)).toBe(true)
        expect(JSON.stringify(listProjectMessages(upgraded, pid))).not.toContain('私聊：预算先按五万')
      }
      upgraded.close()
      openStores.splice(openStores.indexOf(upgraded), 1)
    }
  })
})

describe('D5-E E1 · T03 幂等、并发与同请求改正文冲突', () => {
  it('同 clientRequestId 顺序/并发重试只一消息一管家回合；不同正文 REQUEST_CONFLICT；未派发占位同 ID 安全续跑', async () => {
    const dir = tempDir('e1-t03-')
    const store = openTracked(join(dir, 't03.sqlite'))
    const pid = store.createProject({ name: '幂等项目', category: '解压玩具' }).id
    bindCli(store, pid)
    const gate = makeDeferred()
    const { bot, counts } = makeCountingBot(store, dir, {
      interpret: async ({ text }) => {
        if (text === '第一轮目标讨论') await gate.promise
        return { intent: 'chat', reply: `收到：${text}`, goalText: null, control: null, modelUsed: null }
      }
    })

    const input = groupSend(pid, 't03-1', '第一轮目标讨论')
    const p1 = routeTeamSend(store, bot, input)
    const pJoin = routeTeamSend(store, bot, input)
    await expect(routeTeamSend(store, bot, { ...input, text: '并发改正文' })).rejects.toThrow(/REQUEST_CONFLICT/)
    expect(counts().interpret).toBe(1)
    gate.resolve()
    const [r1, rJoin] = await Promise.all([p1, pJoin])
    expect(rJoin).toEqual(r1)
    expect(r1.status).toBe('stored')
    expect(r1.deliveryIds).toEqual([])
    expect(counts().interpret).toBe(1)

    // 已完成重试与冲突重放
    expect(await routeTeamSend(store, bot, input)).toEqual(r1)
    await expect(routeTeamSend(store, bot, { ...input, text: '改正文' })).rejects.toThrow(/REQUEST_CONFLICT/)
    expect(counts().interpret).toBe(1)
    const userBotRows = store.listBotMessages(pid).filter((m) => m.role === 'user')
    expect(userBotRows).toHaveLength(1)
    const group = listProjectMessages(store, pid).items
    expect(group.filter((m) => m.sourceKind === 'message' && m.taskId === null)).toHaveLength(1)
    expect(group.filter((m) => m.body === input.text)).toHaveLength(1)
    // 用户输入与 Bot 历史通过稳定 sourceId/revision 关联，不靠文本或秒级时间
    const nativeUser = group.find((m) => m.sourceKind === 'message')!
    expect(nativeUser.sourceId).toBe(userBotRows[0]!.id)
    expect(nativeUser.botMessageId).toBe(userBotRows[0]!.id)
    expect(nativeUser.revision).toBe(1)
    expect(nativeUser.authorKind).toBe('user')

    // 未进入 bot.send 就中断留下的占位行：同 ID 重试安全续跑一次管家，而不是直接返回 source_id=null 的 stored 占位
    const crashBot = {
      send: async () => { throw new Error('进程崩溃中断') }
    }
    await expect(routeTeamSend(store, crashBot, groupSend(pid, 't03-crash', '会中断的一句'))).rejects.toThrow('进程崩溃中断')
    const placeholderBefore = store.db.prepare(
      'SELECT id, source_id FROM team_messages WHERE project_id = ? AND client_request_id = ?'
    ).get(pid, 't03-crash') as { id: string; source_id: string | null }
    expect(placeholderBefore.source_id).toBeNull()

    const recoveryCount = counts().interpret
    const recovered = await routeTeamSend(store, bot, groupSend(pid, 't03-crash', '会中断的一句'))
    expect(recovered.status).toBe('stored')
    expect(recovered.sendState).toBeUndefined()
    expect(recovered.messageId).toBe(placeholderBefore.id)
    expect(counts().interpret).toBe(recoveryCount + 1)
    expect(await routeTeamSend(store, bot, groupSend(pid, 't03-crash', '会中断的一句'))).toEqual(recovered)
    expect(counts().interpret).toBe(recoveryCount + 1)

    const placeholderAfter = store.db.prepare(
      'SELECT source_id FROM team_messages WHERE id = ?'
    ).get(placeholderBefore.id) as { source_id: string | null }
    const crashBotUsers = store.listBotMessages(pid).filter((m) => m.role === 'user' && m.text === '会中断的一句')
    expect(crashBotUsers).toHaveLength(1)
    expect(placeholderAfter.source_id).toBe(crashBotUsers[0]!.id)
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ? AND client_request_id = ?')
      .get(pid, 't03-crash')).toMatchObject({ n: 1 })
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM team_changes WHERE message_id = ?')
      .get(placeholderBefore.id)).toMatchObject({ n: 1 })

    // Bot 最近上下文窗口也没有因群链接重复拼入同源用户消息
    const ctx = buildConversationContext(store, pid)
    expect(ctx.recentMessages.filter((m) => m.role === 'user' && m.text === input.text)).toHaveLength(1)
  })

  it('真实 TEAM_SEND IPC 只经 bot.sendIdempotent 一次，不二次转 BOT_SEND；原 BOT_SEND 私聊仍独立可用', async () => {
    const dir = tempDir('e1-t03-rpc-')
    const dbPath = join(dir, 'rpc.sqlite')
    const seed = new AdeStore(dbPath)
    const pid = seed.createProject({ name: 'IPC项目', category: '解压玩具' }).id
    seed.close()

    const util = createUtilityRuntime({ dbPath, dataDir: dir, skillsDir: join(process.cwd(), 'skills') })
    openStores.push({ close: () => { try { util.store.close() } catch { /* ignore */ } } })
    let botSendCalls = 0
    const originalSendIdempotent = util.bot.sendIdempotent
    util.bot.sendIdempotent = async (...args) => {
      botSendCalls += 1
      return originalSendIdempotent(...args)
    }

    const payload = groupSend(pid, 'rpc-req-1', '群里默认管家发言，无 Runtime')
    const first = await util.handleRequest({ id: '1', method: IPC_CHANNELS.TEAM_SEND, params: payload })
    expect(first.ok).toBe(true)
    expect(botSendCalls).toBe(1)
    const second = await util.handleRequest({ id: '2', method: IPC_CHANNELS.TEAM_SEND, params: payload })
    expect(second.result).toEqual(first.result)
    expect(botSendCalls).toBe(1)

    const conflict = await util.handleRequest({
      id: '3',
      method: IPC_CHANNELS.TEAM_SEND,
      params: { ...payload, text: '同 ID 改字' }
    })
    expect(conflict.ok).toBe(false)
    expect(conflict.error).toContain('REQUEST_CONFLICT')
    expect(botSendCalls).toBe(1)

    const groupList = await util.handleRequest({ id: '4', method: IPC_CHANNELS.TEAM_LIST, params: { projectId: pid } })
    const groupItems = (groupList.result as TeamGroupPage).items
    expect(groupItems.filter((m) => m.sourceKind === 'message' && m.body === payload.text)).toHaveLength(1)
    // 无 Runtime 沿用现有待配置文案，经投影进入群（bot_message 关联，不复制正文行）
    const noAgentRows = util.store.db.prepare(
      "SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ? AND source_kind = 'bot_message' AND body IS NOT NULL"
    ).get(pid) as { n: number }
    expect(Number(noAgentRows.n)).toBe(0)
    expect(JSON.stringify(groupItems)).toContain('尚未配置 Manager 引擎')
    expect(tableCount(util.store, 'agent_runs', pid)).toBe(0)

    // A1：旧 BOT_SEND 仍可用，新消息按 private 写入。用户在项目聊天看得到，团队公开行里没有这份正文。
    const privateRes = await util.handleRequest({
      id: '5',
      method: IPC_CHANNELS.BOT_SEND,
      params: { projectId: pid, text: '私聊面板单独说的事', clientRequestId: 'rpc-private-req-1' }
    })
    expect(privateRes.ok).toBe(true)
    expect(botSendCalls).toBe(2)
    const botHistory = await util.handleRequest({ id: '6', method: IPC_CHANNELS.BOT_MESSAGES_LIST, params: { projectId: pid } })
    expect((botHistory.result as BotMessage[]).filter((m) => m.role === 'user')).toHaveLength(2)
    const afterPrivate = (await util.handleRequest({ id: '7', method: IPC_CHANNELS.TEAM_LIST, params: { projectId: pid } })).result as TeamGroupPage
    const privateItem = afterPrivate.items.find((item) => item.body === '私聊面板单独说的事')
    expect(privateItem).toMatchObject({ audience: 'private', visibility: 'restricted', publishedToProjectAt: null })
    const publicBodies = afterPrivate.items.filter((item) => item.visibility === 'project').map((item) => item.body)
    expect(publicBodies.join('\n')).not.toContain('私聊面板单独说的事')
  })
})

describe('D5-E E1 · T04 群发送、Bot 原文/计划卡只读投影与原卡回写', () => {
  it('计划卡只以 bot_message 引用关联、team_messages 不存第二份正文；投影回写与重复推送不重复不二次规划；分页无缺失', async () => {
    const dir = tempDir('e1-t04-')
    const store = openTracked(join(dir, 't04.sqlite'))
    const pid = store.createProject({ name: '群规划纵向', category: '解压玩具' }).id
    setupCatalog(store, pid)
    bindCli(store, pid)
    const { bot, counts } = makeCountingBot(store, dir, {
      interpret: async ({ text }) => text.startsWith('目标:')
        ? { intent: 'goal', reply: null, goalText: text.slice(3), control: null, modelUsed: null }
        : { intent: 'chat', reply: `答复:${text}`, goalText: null, control: null, modelUsed: null }
    })

    const rGoal = await routeTeamSend(store, bot, groupSend(pid, 'g-1', '目标:帮我规划冷启动'))
    expect(rGoal.status).toBe('stored')
    await vi.waitFor(() => {
      expect(listProjectMessages(store, pid).items.some((m) => m.botKind === 'plan')).toBe(true)
    })
    const afterPlanCounts = counts()
    const planBot = store.listBotMessages(pid).find((m) => m.kind === 'plan')!
    const groupItems = listProjectMessages(store, pid).items
    const planItem = groupItems.find((m) => m.sourceId === planBot.id)!
    expect(planItem).toMatchObject({
      projectId: pid,
      sourceKind: 'bot_message',
      sourceId: planBot.id,
      botMessageId: planBot.id,
      botKind: 'plan',
      actedAt: null
    })
    expect(planItem.actions?.[0]?.id).toBe(planBot.actions[0]?.id)
    expect(planItem.plan?.previewToken).toBe(planBot.plan?.previewToken)
    expect(getTeamMessageById(store, pid, planItem.id)).toEqual(planItem)

    // 数据库层面：bot_message 投影行 body 为 NULL，不复制业务正文
    const nonNullProjectionBodies = store.db.prepare(
      "SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ? AND source_kind = 'bot_message' AND body IS NOT NULL"
    ).get(pid) as { n: number }
    expect(Number(nonNullProjectionBodies.n)).toBe(0)

    // 旧 Bot 投影回写/重复推送：同一批 Bot 消息重复投影，行数与 ID 不变，零新增规划与管家回合
    const botMessagesForGroup = store.listBotMessages(pid).filter((m) => m.role === 'bot')
    const linkedFirst = projectBotMessagesToTeam(store, pid, botMessagesForGroup)
    const countAfterFirstLink = listProjectMessages(store, pid).items.length
    const linkedSecond = projectBotMessagesToTeam(store, pid, botMessagesForGroup)
    expect(linkedSecond.map((m) => m.id).sort()).toEqual(linkedFirst.map((m) => m.id).sort())
    expect(listProjectMessages(store, pid).items).toHaveLength(countAfterFirstLink)
    expect(counts()).toEqual(afterPlanCounts)

    // 用户用投影关联的原 botMessageId 走原 BOT_ACT 确认计划；按钮状态在群投影实时生效
    await expect(bot.act(pid, planItem.id, planItem.actions![0]!.id)).rejects.toThrow(/消息不存在/)
    const beforeConfirmTasks = tableCount(store, 'tasks', pid)
    await bot.act(pid, planItem.botMessageId!, planItem.actions![0]!.id)
    expect(tableCount(store, 'tasks', pid)).toBeGreaterThan(beforeConfirmTasks)
    expect(tableCount(store, 'tasks', pid)).toBeGreaterThan(beforeConfirmTasks)
    await expect(bot.act(pid, planItem.botMessageId!, planItem.actions![0]!.id)).rejects.toThrow(/已执行过/)
    const actedPlanView = listProjectMessages(store, pid).items.find((m) => m.id === planItem.id)!
    expect(actedPlanView.actedAt).not.toBeNull()
    expect(actedPlanView.revision).toBe(planItem.revision + 1)

    // 继续发送普通群消息，构造超过一页的数据验证分页无缺失、无重复
    const extraCount = 55
    for (let i = 0; i < extraCount; i += 1) {
      await routeTeamSend(store, bot, groupSend(pid, `page-${i}`, `普通讨论 ${i}`))
    }
    const expectedRows = Number((store.db.prepare(
      "SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ? AND visibility = 'project' AND published_to_project_at IS NOT NULL"
    ).get(pid) as { n: number }).n)
    const collected: string[] = []
    const seqs: number[] = []
    let cursor: string | null = null
    do {
      const page: ReturnType<typeof listProjectMessages> = listProjectMessages(store, pid, { limit: 13, cursor })
      expect(page.items.every((item) => item.projectId === pid)).toBe(true)
      collected.push(...page.items.map((item) => item.id))
      seqs.push(...page.items.map((item) => item.seq))
      cursor = page.nextCursor ?? null
      if (!page.hasMore) break
      expect(cursor).not.toBeNull()
    } while (cursor)
    expect(collected).toHaveLength(expectedRows)
    expect(new Set(collected).size).toBe(expectedRows)
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
    expect(seqs).toEqual(Array.from({ length: expectedRows }, (_, i) => i + 1))
    // 计划卡只被生成一次，投影不会二次规划
    expect(counts().plan).toBe(1)
  })
})

describe('D5-E E1 · T21 跨项目隔离、晚到响应与按钮归属', () => {
  it('同 clientRequestId 跨项目独立；A 慢响应晚到不串 B；重复投影不重复；按钮仅作用于所属项目原卡', async () => {
    const dir = tempDir('e1-t21-')
    const store = openTracked(join(dir, 't21.sqlite'))
    const projectA = store.createProject({ name: '项目A', category: '解压玩具' }).id
    const projectB = store.createProject({ name: '项目B', category: '解压玩具' }).id
    setupCatalog(store, projectA)
    setupCatalog(store, projectB)
    bindCli(store, projectA)
    bindCli(store, projectB)

    const gateAPlan = makeDeferred()
    const { bot } = makeCountingBot(store, dir, {
      interpret: async ({ text }) => {
        if (text.startsWith('A-')) return { intent: 'goal', reply: null, goalText: text, control: null, modelUsed: null }
        return { intent: 'goal', reply: null, goalText: text, control: null, modelUsed: null }
      },
      planAsync: async (pid, text) => {
        if (pid === projectA) await gateAPlan.promise
        return previewPlan(store, MOCK_SKILLS, pid, text)
      }
    })

    const pa = routeTeamSend(store, bot, groupSend(projectA, 'same-req', 'A-晚到目标'))
    const rb = await routeTeamSend(store, bot, groupSend(projectB, 'same-req', 'B-先到目标'))
    await vi.waitFor(() => {
      expect(listProjectMessages(store, projectB).items.some((m) => m.botKind === 'plan')).toBe(true)
    })
    gateAPlan.resolve()
    await pa
    await vi.waitFor(() => {
      expect(listProjectMessages(store, projectA).items.some((m) => m.botKind === 'plan')).toBe(true)
    })

    const itemsA = listProjectMessages(store, projectA).items
    const itemsB = listProjectMessages(store, projectB).items
    expect(itemsA.every((m) => m.projectId === projectA)).toBe(true)
    expect(itemsB.every((m) => m.projectId === projectB)).toBe(true)
    expect(JSON.stringify(itemsA)).not.toContain('B-先到目标')
    expect(JSON.stringify(itemsB)).not.toContain('A-晚到目标')
    expect(itemsA.find((m) => m.sourceKind === 'message')!.id).not.toBe(itemsB.find((m) => m.sourceKind === 'message')!.id)

    // 变更序列全部携带本 projectId（旧响应晚到可由调用方按 projectId 丢弃）
    expect(listTeamChanges(store, projectA, 0).every((c) => c.projectId === projectA)).toBe(true)
    expect(listTeamChanges(store, projectB, 0).every((c) => c.projectId === projectB)).toBe(true)

    // 重复推送投影不增加行
    const countA = itemsA.length
    projectBotMessagesToTeam(store, projectA, store.listBotMessages(projectA).filter((m) => m.role === 'bot'))
    expect(listProjectMessages(store, projectA).items).toHaveLength(countA)

    // 计划卡按钮归属：B 不能执行 A 的卡；A 执行后只改 A 的原 Bot 卡
    const cardA = itemsA.find((m) => m.botKind === 'plan')!
    const tasksA = tableCount(store, 'tasks', projectA)
    const tasksB = tableCount(store, 'tasks', projectB)
    await expect(bot.act(projectB, cardA.sourceId!, cardA.actions![0]!.id)).rejects.toThrow(/消息不存在/)
    expect(tableCount(store, 'tasks', projectA)).toBe(tasksA)
    expect(tableCount(store, 'tasks', projectB)).toBe(tasksB)
    await bot.act(projectA, cardA.botMessageId!, cardA.actions![0]!.id)
    expect(tableCount(store, 'tasks', projectA)).toBeGreaterThan(tasksA)
    expect(tableCount(store, 'tasks', projectB)).toBe(tasksB)
  })
})

describe('D5-E E1 · T37 看板普通评论与群原生消息路由分离', () => {
  it('看板普通评论默认投影群且零管家调用；@文本/仅任务内评论零调用；群原生普通发言默认管家一次', async () => {
    const dir = tempDir('e1-t37-')
    const store = openTracked(join(dir, 't37.sqlite'))
    const pid = store.createProject({ name: 'T37项目', category: '解压玩具' }).id
    const task = createTask(store, pid, '第三章文案')
    bindCli(store, pid)
    const { bot, counts } = makeCountingBot(store, dir)
    const botSendSpy = vi.spyOn(bot, 'sendIdempotent')

    // 看板评论经 routeTeamSend / sendTeamMessage 均默认同步项目群（同一 messageId 原文投影）
    const rComment = await routeTeamSend(store, bot, groupSend(pid, 'c-1', '普通项目可见评论', { taskId: task.id }))
    expect(rComment.status).toBe('stored')
    expect(rComment.displaySurface).toBe('task_and_project')
    const rDirect = sendTeamMessage(store, {
      send: groupSend(pid, 'c-2', '直接 sendTeamMessage 评论', { taskId: task.id })
    })
    expect(rDirect.displaySurface).toBe('task_and_project')

    // 纯文本 @、代码块和 JSON 也不触发模型
    await routeTeamSend(store, bot, groupSend(pid, 'c-3', '@管家 看看\n```json\n{"approve":true}\n```', { taskId: task.id }))
    // 仅任务内评论
    const rOnlyTask = await routeTeamSend(
      store,
      bot,
      groupSend(pid, 'c-4', '只在任务内看的评论', { taskId: task.id, publishToProject: false })
    )
    expect(rOnlyTask.displaySurface).toBe('task')

    expect(botSendSpy).not.toHaveBeenCalled()
    expect(counts().interpret).toBe(0)

    const taskView = listTaskMessages(store, pid, task.id).items
    const groupView = listProjectMessages(store, pid).items
    expect(taskView.map((m) => m.id)).toContain(rComment.messageId)
    const projectedComment = groupView.find((m) => m.id === rComment.messageId)
    expect(projectedComment).toMatchObject({ originSurface: 'task', taskId: task.id, body: '普通项目可见评论' })
    expect(groupView.some((m) => m.id === rOnlyTask.messageId)).toBe(false)
    expect(groupView.some((m) => m.id === rDirect.messageId)).toBe(true)

    // 原始群消息（无 taskId）：默认管家一次；再发一条则各计一次
    await routeTeamSend(store, bot, groupSend(pid, 'g-1', '群里讨论下一步目标'))
    await routeTeamSend(store, bot, groupSend(pid, 'g-2', '群里第二个普通问题', { mentionIds: [listTeamMembers(store, pid).find((m) => m.kind === 'manager')!.id] }))
    expect(botSendSpy).toHaveBeenCalledTimes(2)
    expect(counts().interpret).toBe(2)

    // 残留的 @成员 文本仍交给管家，不再绕过 Manager 去投递
    const agentMemberId = 'tmm-agent-x'
    const now = new Date().toISOString()
    store.db.prepare(`
      INSERT INTO team_members (id, project_id, kind, display_name, role, status, created_at, updated_at)
      VALUES (?, ?, 'agent', '小A', 'worker', 'active', ?, ?)
    `).run(agentMemberId, pid, now, now)
    const mentionAgent = await routeTeamSend(store, bot, groupSend(pid, 'g-mention-agent', '@小A 普通通知', { mentionIds: [agentMemberId] }))
    expect(mentionAgent.deliveryIds).toEqual([])
    expect(botSendSpy).toHaveBeenCalledTimes(3)
    expect(counts().interpret).toBe(3)
  })
})

describe('D5-E E1 · T38 撤权、仅任务内与旧项目启用同步', () => {
  it('权限收紧/切仅任务内撤下群投影并写无正文 remove 失效提示；受限不外扩；旧项目启用不追溯', async () => {
    const dir = tempDir('e1-t38-')
    const store = openTracked(join(dir, 't38.sqlite'))
    const pid = store.createProject({ name: '新群权限项目', category: '解压玩具' }).id
    const task = createTask(store, pid, '普通任务')

    // 仅任务内：默认不进群；回复继承父限制
    const onlyTask = sendTeamMessage(store, {
      send: groupSend(pid, 'p-false', '仅任务内秘密草稿', { taskId: task.id, publishToProject: false })
    })
    const replyToTaskOnly = sendTeamMessage(store, {
      send: groupSend(pid, 'p-reply', '回复继承仅任务内', { taskId: task.id, replyToId: onlyTask.messageId, publishToProject: true })
    })
    expect(replyToTaskOnly.displaySurface).toBe('task')
    expect(listProjectMessages(store, pid).items).toHaveLength(0)

    // 后续显式公开再撤回到仅任务内：remove 变更供缓存失效，正文不进入变更记录
    publishTeamMessageReference(store, {
      projectId: pid,
      taskId: task.id,
      messageId: onlyTask.messageId,
      clientRequestId: 'pub-1',
      operationKind: 'publish'
    })
    expect(listProjectMessages(store, pid).items.map((m) => m.id)).toContain(onlyTask.messageId)
    const cursorBeforeRevoke = Math.max(0, ...listTeamChanges(store, pid, 0).map((c) => c.changeSeq))
    unpublishTeamMessageReference(store, { projectId: pid, messageId: onlyTask.messageId })
    expect(listProjectMessages(store, pid).items).toHaveLength(0)
    expect(listTaskMessages(store, pid, task.id).items.map((m) => m.id)).toContain(onlyTask.messageId)
    const changesAfterRevoke = listTeamChanges(store, pid, cursorBeforeRevoke)
    expect(changesAfterRevoke.some((c) => c.messageId === onlyTask.messageId && c.op === 'remove')).toBe(true)
    expect(JSON.stringify(changesAfterRevoke)).not.toContain('仅任务内秘密草稿')
    expect(JSON.stringify(changesAfterRevoke)).not.toContain('回复继承仅任务内')

    // 项目级关闭同步：已同步的任务评论撤回任务内，重开同步不追溯旧评论
    sendTeamMessage(store, { send: groupSend(pid, 'synced-1', '同步开启时的评论', { taskId: task.id }) })
    expect(listProjectMessages(store, pid).items).toHaveLength(1)
    setTeamSyncEnabled(store, pid, false)
    expect(listProjectMessages(store, pid).items).toHaveLength(0)
    expect(listTaskMessages(store, pid, task.id).items.map((m) => m.body)).toContain('同步开启时的评论')
    setTeamSyncEnabled(store, pid, true)
    expect(listProjectMessages(store, pid).items).toHaveLength(0)
    sendTeamMessage(store, { send: groupSend(pid, 'synced-2', '重新开启后的新评论', { taskId: task.id }) })
    expect(listProjectMessages(store, pid).items.map((m) => m.body)).toEqual(['重新开启后的新评论'])

    // 已公开任务随后被纳入受限工单：群读取立即不再返回（权限收紧撤销后续读取）
    linkRestrictedWorkOrder(store, pid, task.id)
    expect(listProjectMessages(store, pid).items).toHaveLength(0)
    expect(JSON.stringify(listProjectMessages(store, pid))).not.toContain('重新开启后的新评论')
    const blockedPub = publishTeamMessageReference(store, {
      projectId: pid,
      taskId: task.id,
      messageId: onlyTask.messageId,
      clientRequestId: 'pub-restricted',
      operationKind: 'publish'
    })
    expect(blockedPub).toMatchObject({ status: 'blocked', reasonCode: 'PUBLISH_RESTRICTED_CONTENT' })

    // 成员停用后不能冒充其身份发言（撤权）
    const userMember = listTeamMembers(store, pid).find((m) => m.kind === 'user')!
    store.db.prepare("UPDATE team_members SET status = 'inactive' WHERE id = ?").run(userMember.id)
    expect(() => sendTeamMessage(store, {
      send: groupSend(pid, 'inactive-1', '停用后发言'),
      authorMemberId: userMember.id
    })).toThrow(/TEAM_AUTHOR_INVALID/)

    // 旧项目启用同步：存量任务评论与旧私聊均不回放，只同步此后新增消息
    const oldPid = store.createProject({ name: '旧项目同步', category: '解压玩具' }).id
    store.db.prepare('DELETE FROM team_project_settings WHERE project_id = ?').run(oldPid)
    const oldPrivate = store.createBotMessage({ projectId: oldPid, role: 'user', kind: 'text', text: '旧私聊内容绝不能公开' })
    store.createBotMessage({ projectId: oldPid, role: 'bot', kind: 'text', text: '旧私聊管家答复' })
    const oldTask = createTask(store, oldPid, '旧项目任务')
    sendTeamMessage(store, {
      send: groupSend(oldPid, 'old-before-sync', '启用同步前的旧评论', { taskId: oldTask.id })
    })
    expect(listProjectMessages(store, oldPid).items).toHaveLength(0)
    setTeamSyncEnabled(store, oldPid, true)
    const groupOld = listProjectMessages(store, oldPid).items
    expect(groupOld).toHaveLength(0)
    expect(JSON.stringify(groupOld)).not.toContain(oldPrivate.text)
    sendTeamMessage(store, {
      send: groupSend(oldPid, 'old-after-sync', '启用同步后的新评论', { taskId: oldTask.id })
    })
    expect(listProjectMessages(store, oldPid).items.map((m) => m.body)).toEqual(['启用同步后的新评论'])
    // 旧项目群的群原生发言仍正常进默认群并只路由一次
    bindCli(store, oldPid)
    const { bot, counts } = makeCountingBot(store, dir)
    await routeTeamSend(store, bot, groupSend(oldPid, 'old-group-native', '旧项目群里直接说话'))
    expect(counts().interpret).toBe(1)
    expect(listProjectMessages(store, oldPid).items.some((m) => m.body === '旧项目群里直接说话')).toBe(true)
  })

  it('T38 补充：任务受限成员变更后 TEAMS_LIST 群列表不含受限正文', async () => {
    const dir = tempDir('e1-t38-list-')
    const dbPath = join(dir, 'list.sqlite')
    const seed = new AdeStore(dbPath)
    const pid = seed.createProject({ name: '群列表过滤', category: '解压玩具' }).id
    const task = createTask(seed, pid, '敏感任务')
    const published = sendTeamMessage(seed, { send: groupSend(pid, 'before-res', '后来变成受限的正文', { taskId: task.id }) })
    expect(published.displaySurface).toBe('task_and_project')
    expect(listProjectMessages(seed, pid).items).toHaveLength(1)
    linkRestrictedWorkOrder(seed, pid, task.id)
    seed.close()

    const util = createUtilityRuntime({ dbPath, dataDir: dir, skillsDir: join(process.cwd(), 'skills') })
    openStores.push({ close: () => { try { util.store.close() } catch { /* ignore */ } } })
    const res = await util.handleRequest({ id: '1', method: IPC_CHANNELS.TEAM_LIST, params: { projectId: pid } })
    expect(res.ok).toBe(true)
    expect(JSON.stringify(res.result)).not.toContain('后来变成受限的正文')
  })
})

describe('D5-E E1 · 不实现 E4 投递与已读伪造', () => {
  it('普通群消息与看板评论的 receipt.deliveryIds 恒为空，相关计数只反映真实业务表', async () => {
    const dir = tempDir('e1-no-delivery-')
    const store = openTracked(join(dir, 'no-deliv.sqlite'))
    const pid = store.createProject({ name: '无投递伪造', category: '解压玩具' }).id
    bindCli(store, pid)
    const { bot } = makeCountingBot(store, dir)
    const r = await routeTeamSend(store, bot, groupSend(pid, 'nd-1', '普通群消息'))
    expect(r.deliveryIds).toEqual([])
    expect(r.status).toBe('stored')
    // 没有点名成员时，请求回复仍交给管家，不创建成员投递
    const asked = await routeTeamSend(store, bot, groupSend(pid, 'nd-ask', '请求成员回复', { requestReply: true }))
    expect(asked).toMatchObject({ status: 'stored', deliveryIds: [] })
    expect(tableCount(store, 'agent_runs', pid)).toBe(0)
    expect(existsSync(join(dir, 'no-deliv.sqlite'))).toBe(true)
  })
})

describe('TEAM_SEND 群默认管家路径幂等续跑与 uncertain（Batch 1 U04）', () => {
  it('生产 sendIdempotent 未派发失败可用同 ID 安全续跑：team_message、bot user 消息与 team_changes 均不重复', async () => {
    const dir = tempDir('e1-u04-before-send-')
    const store = openTracked(join(dir, 'before-send.sqlite'))
    const pid = store.createProject({ name: '群续跑项目', category: '解压玩具' }).id
    bindCli(store, pid)
    const { bot, counts } = makeCountingBot(store, dir)

    const originalEnsure = store.ensureBotState.bind(store)
    let failAfterUserBotOnce = true
    store.ensureBotState = (projectId: string) => {
      const state = originalEnsure(projectId)
      if (failAfterUserBotOnce) {
        failAfterUserBotOnce = false
        throw new Error('BOT_STATE_TEMPORARY_BUSY')
      }
      return state
    }

    const input = groupSend(pid, 'u04-team-before-1', '派发前本地故障的一句')
    await expect(routeTeamSend(store, bot, input)).rejects.toThrow('BOT_STATE_TEMPORARY_BUSY')
    expect(counts().interpret).toBe(0)

    const failedBotUsers = store.listBotMessages(pid).filter((m) => m.role === 'user' && m.text === input.text)
    expect(failedBotUsers).toHaveLength(1)
    const placeholder = store.db.prepare(
      'SELECT id, source_id FROM team_messages WHERE project_id = ? AND client_request_id = ?'
    ).get(pid, input.clientRequestId) as { id: string; source_id: string | null }
    expect(placeholder.source_id).toBeNull()

    const outerFailed = getChatSendRequest(store.db, {
      channel: 'team', scope: `message:${ensureDefaultTeam(store, pid).user.id}`, projectId: pid, clientRequestId: input.clientRequestId
    })
    expect(outerFailed).toMatchObject({ state: 'failed', dispatchedAt: null })
    const innerFailed = getChatSendRequest(store.db, {
      channel: 'bot', scope: pid, projectId: pid, clientRequestId: `team:${ensureDefaultTeam(store, pid).user.id}:${input.clientRequestId}`
    })
    expect(innerFailed).toMatchObject({ state: 'failed', dispatchedAt: null, userRefId: failedBotUsers[0]!.id })

    const recovered = await routeTeamSend(store, bot, input)
    expect(recovered.status).toBe('stored')
    expect(recovered.sendState).toBeUndefined()
    expect(recovered.messageId).toBe(placeholder.id)
    expect(counts().interpret).toBe(1)
    expect(store.listBotMessages(pid).filter((m) => m.role === 'user' && m.text === input.text)).toHaveLength(1)
    expect(store.listBotMessages(pid).find((m) => m.id === failedBotUsers[0]!.id)?.id).toBe(failedBotUsers[0]!.id)

    const linked = store.db.prepare('SELECT source_id FROM team_messages WHERE id = ?').get(placeholder.id) as { source_id: string | null }
    expect(linked.source_id).toBe(failedBotUsers[0]!.id)
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ? AND client_request_id = ?')
      .get(pid, input.clientRequestId)).toMatchObject({ n: 1 })
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM team_changes WHERE message_id = ?')
      .get(placeholder.id)).toMatchObject({ n: 1 })

    const changesAfter = (store.db.prepare('SELECT COUNT(*) AS n FROM team_changes WHERE project_id = ?').get(pid) as { n: number }).n
    expect(await routeTeamSend(store, bot, input)).toEqual(recovered)
    expect(counts().interpret).toBe(1)
    expect((store.db.prepare('SELECT COUNT(*) AS n FROM team_changes WHERE project_id = ?').get(pid) as { n: number }).n)
      .toBe(changesAfter)
    expect(getChatSendRequest(store.db, {
      channel: 'team', scope: outerFailed!.scope, projectId: pid, clientRequestId: input.clientRequestId
    })).toMatchObject({ state: 'completed', resultJson: expect.any(String) })
  })

  it('派发后模型回执未知返回 TeamReceipt uncertain + DISPATCH_RECEIPT_UNKNOWN，重试不重复调模型', async () => {
    const dir = tempDir('e1-u04-uncertain-')
    const store = openTracked(join(dir, 'uncertain.sqlite'))
    const pid = store.createProject({ name: '群 uncertain 项目', category: '解压玩具' }).id
    bindCli(store, pid)
    const { bot, counts } = makeCountingBot(store, dir, {
      interpret: async () => {
        throw new Error('模型连接中断且回执未知')
      }
    })

    const input = groupSend(pid, 'u04-team-uncertain-1', '这条模型回执会丢失')
    const first = await routeTeamSend(store, bot, input)
    expect(first).toMatchObject({
      status: 'stored',
      sendState: 'uncertain',
      clientRequestId: input.clientRequestId,
      reasonCode: 'DISPATCH_RECEIPT_UNKNOWN',
      deliveryIds: []
    })
    expect(first.memberReceipts).toHaveLength(1)
    expect(first.memberReceipts?.[0]).toMatchObject({
      route: 'manager_bot',
      status: 'uncertain',
      reasonCode: 'DISPATCH_RECEIPT_UNKNOWN'
    })
    expect(first.memberReceipts?.[0]?.reason).toContain('模型连接中断且回执未知')
    expect(counts().interpret).toBe(1)

    const principalId = ensureDefaultTeam(store, pid).user.id
    expect(getChatSendRequest(store.db, {
      channel: 'team', scope: `message:${principalId}`, projectId: pid, clientRequestId: input.clientRequestId
    })).toMatchObject({ state: 'uncertain', dispatchedAt: expect.any(String) })

    const replay = await routeTeamSend(store, bot, input)
    expect(replay).toEqual(first)
    expect(counts().interpret).toBe(1)

    // 新 bot runtime 实例（驻留状态清空）重试同样只读账本，不再调模型
    const fresh = makeCountingBot(store, dir)
    const freshReplay = await routeTeamSend(store, fresh.bot, input)
    expect(freshReplay).toEqual(first)
    expect(fresh.counts().interpret).toBe(0)
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ? AND client_request_id = ?')
      .get(pid, input.clientRequestId)).toMatchObject({ n: 1 })
    expect(store.listBotMessages(pid).filter((m) => m.role === 'user' && m.text === input.text)).toHaveLength(1)
  })

  it('beforeBotSend 拦截路径只执行一次判定与一次通知，重试返回含原 reasonCode 的原回执', async () => {
    const dir = tempDir('e1-u04-intercept-')
    const store = openTracked(join(dir, 'intercept.sqlite'))
    const pid = store.createProject({ name: '群拦截项目', category: '解压玩具' }).id
    bindCli(store, pid)
    const { bot, counts } = makeCountingBot(store, dir)

    let interceptorCalls = 0
    const beforeBotSend = (): { intercepted: boolean; reasonCode: string; guidance: string } => {
      interceptorCalls += 1
      return { intercepted: true, reasonCode: 'PLAN_GUIDANCE_ONLY', guidance: '请先确认目标约束后再执行' }
    }

    const input = groupSend(pid, 'u04-team-intercept-1', '确认这个方案')
    const first = await routeTeamSend(store, bot, input, { beforeBotSend })
    expect(first).toMatchObject({ status: 'stored', reasonCode: 'PLAN_GUIDANCE_ONLY' })
    expect(first.sendState).toBeUndefined()
    expect(interceptorCalls).toBe(1)
    expect(counts().interpret).toBe(0)

    const guidanceCount = (): number => (store.db.prepare(
      "SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ? AND source_kind = 'team_decision_guidance' AND source_id = ?"
    ).get(pid, first.messageId) as { n: number }).n
    expect(guidanceCount()).toBe(1)
    const guidanceRow = store.db.prepare(
      "SELECT id FROM team_messages WHERE project_id = ? AND source_kind = 'team_decision_guidance' AND source_id = ?"
    ).get(pid, first.messageId) as { id: string }
    const totalChanges = (): number => (store.db.prepare('SELECT COUNT(*) AS n FROM team_changes WHERE project_id = ?').get(pid) as { n: number }).n
    const changesAfterFirst = totalChanges()

    const second = await routeTeamSend(store, bot, input, { beforeBotSend })
    expect(second).toEqual(first)
    expect(interceptorCalls).toBe(1)
    expect(guidanceCount()).toBe(1)
    expect(totalChanges()).toBe(changesAfterFirst)
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM team_changes WHERE message_id = ?').get(guidanceRow.id))
      .toMatchObject({ n: 1 })
    expect(counts().interpret).toBe(0)
  })
})


describe('TEAM_SEND 外层 uncertain 对账', () => {
  it('内层已完成时只读回放并收尾外层，不再次调用模型', async () => {
    const dir = tempDir('e1-u04-outer-reconcile-')
    const store = openTracked(join(dir, 'outer-reconcile.sqlite'))
    const pid = store.createProject({ name: '群对账项目', category: '解压玩具' }).id
    bindCli(store, pid)
    const { bot, counts } = makeCountingBot(store, dir)
    const input = groupSend(pid, 'u04-team-outer-reconcile', '原请求已经完成')
    const first = await routeTeamSend(store, bot, input)
    expect(counts().interpret).toBe(1)

    const principalId = ensureDefaultTeam(store, pid).user.id
    const key = {
      channel: 'team', scope: `message:${principalId}`, projectId: pid, clientRequestId: input.clientRequestId
    }
    const outer = getChatSendRequest(store.db, key)!
    store.db.prepare("UPDATE chat_send_requests SET state = 'uncertain', dispatched_at = COALESCE(dispatched_at, ?), result_json = NULL WHERE id = ?")
      .run(new Date().toISOString(), outer.id)
    store.db.prepare('UPDATE team_messages SET source_id = NULL WHERE id = ?').run(first.messageId)

    const reconciled = await routeTeamSend(store, bot, input)
    expect(reconciled.status).toBe('stored')
    expect(reconciled.sendState).toBeUndefined()
    expect(counts().interpret).toBe(1)
    expect(getChatSendRequest(store.db, key)).toMatchObject({ state: 'completed', resultJson: expect.any(String) })
  })
})
