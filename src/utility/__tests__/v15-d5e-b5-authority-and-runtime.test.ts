import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { genericDocumentExecution } from '../../shared/execution'
import type { RuntimeProviderId, TaskExecution } from '../../shared/contracts'
import type { AgentSessionHandle, AgentPromptOptions, AgentPromptResult } from '../agent-session/session-handle'
import { AgentSessionService } from '../agent-session/service'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { StructuredCliResult, runStructuredCli } from '../runtime/cli-runner'
import { buildConversationContext } from '../bot/context'
import { buildManagementContext } from '../bot/management-context'
import { ConversationMessageReader } from '../chat/conversation-message-reader'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { previewPlanWithRuntime } from '../coordinator/planner'
import { runTaskExecutor } from '../executor/task-executor'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, getTeamMessageById, initializeTeamProject, listProjectMessages, sendTeamMessage } from '../db/team-collaboration'
import { getMemberAuthorizedTaskIds } from '../db/team-deliveries'
import {
  assignTeamMemberTask,
  deactivateTeamMember,
  editProjectGroup,
  inviteTeamMember,
  listTeamMemberDirectory,
  memberInstructions,
  readProjectGroup,
  resolveTaskAgentMember
} from '../db/team-member-lifecycle'
import { createMemberProfileRepository } from '../members/member-profile-repository'
import { getMemberPromptIdentity } from '../members/identity'
import { resolveMemberRuntimeForMember } from '../members/runtime-resolver'
import type { AgentSessionService as AgentSessionServiceType } from '../agent-session/service'
import { seedPassedMemberDeliveryTest } from './helpers/member-delivery-fixtures'

const dirs: string[] = []
const services: Array<{ closeAll(): void | Promise<void> }> = []
const stores: AdeStore[] = []

function trackStore(store: AdeStore): AdeStore {
  stores.push(store)
  return store
}

afterEach(async () => {
  for (const service of services.splice(0).reverse()) {
    try {
      await service.closeAll()
    } catch {
      // ignore cleanup errors
    }
  }
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // already closed
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

function makeTempStore(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  const store = trackStore(new AdeStore(join(dir, 'store.sqlite'), join(dir, 'data')))
  const project = store.createProject({ name: 'Batch5 项目', category: '玩具', projectDir: join(dir, 'proj') })
  seedPassedMemberDeliveryTest(store, 'cli_codex')
  seedPassedMemberDeliveryTest(store, 'cli_claude')
  seedPassedMemberDeliveryTest(store, 'cli_dsh')
  const team = ensureDefaultTeam(store, project.id)
  initializeTeamProject(store, project.id)
  return { dir, store, projectId: project.id, userId: team.user.id, managerId: team.manager.id }
}

function inviteAgent(store: AdeStore, projectId: string, name: string, runtimeId = 'cli_codex'): string {
  const memberId = inviteTeamMember(store, {
    projectId,
    displayName: name,
    role: 'research',
    responsibility: `${name}职责`,
    systemPrompt: `${name}工作方式`,
    runtimeId,
    separateIdentity: true
  }).memberId
  // runtime_binding_ref 是旧 scope 引用列；成员 runtime 偏好已由 team_member_runtime_prefs 承载
  store.db.prepare('UPDATE team_members SET runtime_binding_ref = NULL WHERE id = ?').run(memberId)
  return memberId
}

function groupRef(projectId: string) {
  return { kind: 'project_group' as const, projectId, conversationId: `group:${projectId}` as const }
}

describe('Batch5 · U08 任务归属 ID 化与改名安全、作者快照', () => {
  it('接过任务的 Agent 改名成功、归属与授权集合不变；历史消息显示快照名且目录显示新名', () => {
    const { store, projectId } = makeTempStore('b5-u08-')
    const agentId = inviteAgent(store, projectId, '接单人原名')
    const task = store.createTask({ projectId, title: '接手任务', agentRole: 'research' })
    assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: agentId })

    // 再写一条历史兼容文本为旧名的任务，但已有 assignee_member_id，不应阻止改名
    store.db.prepare('UPDATE tasks SET assignee = ? WHERE id = ?').run('接单人原名', task.id)

    const receipt = sendTeamMessage(store, {
      send: { projectId, clientRequestId: 'u08-msg-1', operationKind: 'message', text: '改名前的发言', mode: 'discuss', publishToProject: true },
      authorMemberId: agentId
    })
    expect(receipt.status).not.toBe('blocked')

    const beforeAuth = [...getMemberAuthorizedTaskIds(store, projectId, agentId)].sort()
    const repo = createMemberProfileRepository(store)
    const detail = repo.getDetail(projectId, agentId)!
    const saved = repo.saveProfile({
      projectId, memberId: agentId, displayName: '接单人新名',
      tagline: '新定位职责', instructions: '新工作方式\n第二行', expectedRevision: detail.profileRevision
    })
    expect(saved.displayName).toBe('接单人新名')

    const afterTask = store.getTask(task.id)!
    expect(afterTask.assigneeMemberId).toBe(agentId)
    expect(afterTask.assignee).toBe('接单人原名') // 兼容显示文本保留
    expect(resolveTaskAgentMember(store, afterTask)?.id).toBe(agentId)
    expect([...getMemberAuthorizedTaskIds(store, projectId, agentId)].sort()).toEqual(beforeAuth)

    expect(repo.getSummary(projectId, agentId)?.displayName).toBe('接单人新名')
    expect(listTeamMemberDirectory(store, projectId).find((m) => m.memberId === agentId)?.displayName).toBe('接单人新名')
    expect(getMemberPromptIdentity(store, projectId, agentId)).toMatchObject({
      displayName: '接单人新名', tagline: '新定位职责', instructions: '新工作方式\n第二行'
    })

    const legacyView = getTeamMessageById(store, projectId, receipt.messageId)!
    expect(legacyView.authorKind).toBe('agent')
    expect(legacyView.authorName).toBe('接单人原名')
    expect(legacyView.authorMemberId).toBe(agentId)
    expect(listProjectMessages(store, projectId, { limit: 50 }).items.find((m) => m.id === receipt.messageId)?.authorName).toBe('接单人原名')

    const page = new ConversationMessageReader(store).read(groupRef(projectId), { limit: 50 })
    const chatMsg = page.items.find((i) => i.source.kind === 'team_message' && i.source.id === receipt.messageId)!
    expect(chatMsg.author).toMatchObject({
      kind: 'agent', memberId: agentId, displayName: '接单人原名', currentDisplayName: '接单人新名', canInspectProfile: true
    })
  })

  it('旧 app_settings 资料 JSON 全程零双读双写；显式授权 ID 化后改名不丢 grant 访问', () => {
    const { store, projectId } = makeTempStore('b5-no-json-')
    const agentId = inviteAgent(store, projectId, '无JSON成员')
    const t = store.createTask({ projectId, title: '显式 grant 任务', agentRole: 'research' }).id
    store.db.prepare('INSERT INTO team_member_task_grants (project_id, member_id, task_id, granted_by, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(projectId, agentId, t, 'test', new Date().toISOString())
    const before = [...getMemberAuthorizedTaskIds(store, projectId, agentId)].sort()
    const repo = createMemberProfileRepository(store)
    const d = repo.getDetail(projectId, agentId)!
    repo.saveProfile({ projectId, memberId: agentId, displayName: '改名后', tagline: '新tag', instructions: '新prompt', expectedRevision: d.profileRevision })
    editProjectGroup(store, { kind: 'agent', projectId, memberId: agentId, displayName: '群编辑再改名', responsibility: '群介绍', systemPrompt: '群系统提示' })
    store.updateBotProfile({ projectId, name: '管家新名', tagline: '管家新介绍', instructions: '管家新指令' })
    expect([...getMemberAuthorizedTaskIds(store, projectId, agentId)].sort()).toEqual(before)
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM app_settings WHERE key GLOB 'team_member_profile:*'").get()).toMatchObject({ n: 0 })
  })
})

describe('Batch5 · U09 停用与孤儿作者', () => {
  it('停用成员禁止发消息/编辑/改偏好但历史可读；孤儿作者不伪装 system 且禁用打开资料', async () => {
    const { store, projectId } = makeTempStore('b5-u09-')
    const offAgent = inviteAgent(store, projectId, '待停用作者')
    const orphanAgent = inviteAgent(store, projectId, '将删除作者')

    const msgOff = sendTeamMessage(store, {
      send: { projectId, clientRequestId: 'u09-off', operationKind: 'message', text: '停用前历史发言', mode: 'discuss', publishToProject: true },
      authorMemberId: offAgent
    }).messageId
    const msgOrphan = sendTeamMessage(store, {
      send: { projectId, clientRequestId: 'u09-orphan', operationKind: 'message', text: '孤儿历史发言', mode: 'discuss', publishToProject: true },
      authorMemberId: orphanAgent
    }).messageId

    const deactivated = deactivateTeamMember(store, { projectId, memberId: offAgent, strategy: 'wait' })
    expect(deactivated.status).toBe('inactive')
    const repo = createMemberProfileRepository(store)
    const offDetail = repo.getDetail(projectId, offAgent)!
    expect(() => repo.saveProfile({
      projectId, memberId: offAgent, displayName: '停用后改名', tagline: '', instructions: '', expectedRevision: offDetail.profileRevision
    })).toThrowError(expect.objectContaining({ code: 'MEMBER_INACTIVE' }))
    expect(() => repo.saveRuntimePreference({
      projectId, memberId: offAgent, runtimeId: 'cli_dsh', modelOverride: null, effort: null
    })).toThrowError(expect.objectContaining({ code: 'MEMBER_INACTIVE' }))
    expect(() => sendTeamMessage(store, {
      send: { projectId, clientRequestId: 'u09-after-off', operationKind: 'message', text: '停用后发言', mode: 'discuss' },
      authorMemberId: offAgent
    })).toThrow(/TEAM_AUTHOR_INVALID/)
    expect(repo.getSummary(projectId, offAgent)?.capabilities.canStartDirectChat).toBe(false)

    // 删除成员触发 FK ON DELETE SET NULL -> author_member_id = NULL 的孤儿历史
    store.db.prepare('DELETE FROM team_members WHERE id = ?').run(orphanAgent)
    expect(store.db.prepare('SELECT author_member_id FROM team_messages WHERE id = ?').get(msgOrphan)).toEqual({ author_member_id: null })

    const page = new ConversationMessageReader(store).read(groupRef(projectId), { limit: 50 })
    const offChat = page.items.find((i) => i.source.id === msgOff)!
    expect(offChat.author).toMatchObject({ kind: 'agent', displayName: '待停用作者', canInspectProfile: true })
    const orphanChat = page.items.find((i) => i.source.id === msgOrphan)!
    expect(orphanChat.author.kind).not.toBe('system')
    expect(orphanChat.author).toMatchObject({ kind: 'agent', memberId: null, displayName: '将删除作者', canInspectProfile: false })
    expect(getTeamMessageById(store, projectId, msgOrphan)).toMatchObject({ authorKind: 'agent', authorName: '将删除作者' })
  })
})

describe('Batch5 · Manager coordinator 与 runtime prefs 单源、全读者同源', () => {
  it('Manager 引擎以 coordinator 项目绑定为权威，不再读写 manager 偏好', () => {
    const { store, projectId, managerId } = makeTempStore('b5-mgr-single-')
    const repo = createMemberProfileRepository(store)

    const saved = repo.saveRuntimePreference({
      projectId, memberId: managerId, runtimeId: 'cli_codex', modelOverride: 'gpt-m', effort: 'high', endpointId: null,
      expectedRevision: repo.getDetail(projectId, managerId)!.profileRevision
    })
    expect(saved.runtimePreference).toMatchObject({ runtimeId: 'cli_codex', modelOverride: 'gpt-m', effort: 'high' })
    expect(store.getRuntimeBinding('coordinator', projectId)).toMatchObject({ runtimeId: 'cli_codex', modelOverride: 'gpt-m', effort: 'high', scope: 'project' })
    expect(resolveMemberRuntimeForMember(store, { projectId, memberId: managerId })).toMatchObject({
      priority: 4, runtimeId: 'cli_codex', modelOverride: 'gpt-m'
    })
    expect(store.db.prepare('SELECT runtime_id FROM team_member_runtime_prefs WHERE member_id = ?').get(managerId)).toBeUndefined()

    store.setRuntimeBinding({ projectId, agentRole: 'coordinator', runtimeId: 'cli_dsh', modelOverride: 'dsh-m', effort: 'low' })
    expect(store.db.prepare('SELECT runtime_id FROM team_member_runtime_prefs WHERE member_id = ?').get(managerId)).toBeUndefined()
    expect(repo.getDetail(projectId, managerId)?.runtimePreference).toMatchObject({ runtimeId: 'cli_dsh', modelOverride: 'dsh-m' })

    store.clearProjectRuntimeBinding(projectId, 'coordinator')
    expect(store.getRuntimeBinding('coordinator', projectId).scope).not.toBe('project')
    expect(repo.getDetail(projectId, managerId)?.runtimePreference?.runtimeId ?? null).toBeNull()
  })

  it('Manager 与 Agent 资料在 Repository/Bot上下文/Planner/team group/MCP目录 读取完全一致', async () => {
    const { store, projectId, managerId } = makeTempStore('b5-readers-')
    const repo = createMemberProfileRepository(store)
    const mgr = repo.getDetail(projectId, managerId)!
    repo.saveProfile({
      projectId, memberId: managerId, displayName: '唯一权威管家', tagline: '唯一一句话',
      instructions: '唯一管家多行\nInstructions', expectedRevision: mgr.profileRevision
    })

    expect(store.getBotProfile(projectId)).toMatchObject({ name: '唯一权威管家', tagline: '唯一一句话', instructions: '唯一管家多行\nInstructions' })
    expect(buildConversationContext(store, projectId).profile).toEqual({ name: '唯一权威管家', tagline: '唯一一句话', instructions: '唯一管家多行\nInstructions' })
    expect(buildManagementContext(store, projectId).business.botProfile).toMatchObject({ name: '唯一权威管家', tagline: '唯一一句话' })
    expect(readProjectGroup(store, projectId).members.find((m) => m.kind === 'manager')).toMatchObject({
      displayName: '唯一权威管家', responsibility: '唯一一句话', systemPrompt: '唯一管家多行\nInstructions'
    })
    expect(listTeamMemberDirectory(store, projectId).find((m) => m.memberId === managerId)).toMatchObject({
      displayName: '唯一权威管家', responsibility: '唯一一句话'
    })

    // Planner 直接读取 team_member_profiles，而非 bot_profiles 旧表残留或 app_settings JSON
    store.db.prepare("UPDATE bot_profiles SET instructions = '旧表残留不应被读到' WHERE project_id = ?").run(projectId)
    store.setRuntimeBinding({ projectId, agentRole: 'coordinator', runtimeId: 'cli_claude' })
    let plannerPrompt = ''
    await expect(previewPlanWithRuntime(store, [], projectId, '制定本周目标', undefined, undefined, async (req) => {
      plannerPrompt = req.prompt
      throw new Error('CAPTURE_PLANNER_PROMPT')
    })).rejects.toThrow()
    expect(plannerPrompt).toContain('唯一管家多行\nInstructions')
    expect(plannerPrompt).not.toContain('旧表残留不应被读到')
  })

  it('Agent 资料在身份注入、Bot/群目录与 legacy editProjectGroup 间同源且写入新表', () => {
    const { store, projectId } = makeTempStore('b5-agent-readers-')
    const agentId = inviteAgent(store, projectId, '研究员A')
    editProjectGroup(store, { kind: 'agent', projectId, memberId: agentId, displayName: '研究员A2', responsibility: '群定位A', systemPrompt: '群提示词A' })
    expect(getMemberPromptIdentity(store, projectId, agentId)).toMatchObject({
      displayName: '研究员A2', tagline: '群定位A', instructions: '群提示词A'
    })
    expect(memberInstructions(store, projectId, agentId)).toContain('群提示词A')
    expect(readProjectGroup(store, projectId).members.find((m) => m.memberId === agentId)).toMatchObject({
      displayName: '研究员A2', responsibility: '群定位A', systemPrompt: '群提示词A'
    })
    expect(createMemberProfileRepository(store).getDetail(projectId, agentId)).toMatchObject({
      displayName: '研究员A2', tagline: '群定位A', instructions: '群提示词A'
    })
  })
})

describe('Batch5 · 五级 Runtime 接入正式任务执行主链', () => {
  function textRunner(body: string): typeof runStructuredCli {
    return async (req) => {
      const data = req.zodSchema.parse({ summary: '已写好正文', body, outputs: undefined })
      return { data, rawOutput: body, modelUsed: 'fake-model', durationMs: 5 } as StructuredCliResult<typeof data>
    }
  }

  it('成员偏好(3)优先于角色绑定(4)；成员未配偏好回落角色绑定；Run 快照不被中途改偏好影响', async () => {
    const { store, dir, projectId } = makeTempStore('b5-exec-levels-')
    const guardrails = new GuardrailEngine(store, getToolSpec)
    store.setRuntimeBinding({ projectId, agentRole: 'research', runtimeId: 'cli_dsh', modelOverride: 'role-model' })
    const agentId = inviteAgent(store, projectId, '执行成员', 'cli_codex')
    const repo = createMemberProfileRepository(store)
    repo.saveRuntimePreference({
      projectId, memberId: agentId, runtimeId: 'cli_codex', modelOverride: 'member-model', effort: 'high'
    })
    const identityBefore = getMemberPromptIdentity(store, projectId, agentId)
    expect(identityBefore.instructions).toBeTruthy()

    const execution: TaskExecution = genericDocumentExecution([])
    const task = store.createTask({ projectId, title: '成员偏好执行任务', agentRole: 'research', execution })
    assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: agentId })

    let captured: { runtimeId: string; modelOverride?: string | null; effort?: string | null; prompt: string } | null = null
    const result = await runTaskExecutor({
      store, guardrails, dataDir: join(dir, 'runs-a'), taskId: task.id,
      cliRunnerOverride: async (req) => {
        captured = { runtimeId: req.runtimeId, modelOverride: req.modelOverride, effort: req.effort, prompt: req.prompt }
        // 在途运行期间修改成员偏好：当前 Run 快照必须保持原配置
        const cur = repo.getDetail(projectId, agentId)!
        repo.saveRuntimePreference({
          projectId, memberId: agentId, runtimeId: 'cli_dsh', modelOverride: 'switched-model', effort: 'low', expectedRevision: cur.profileRevision
        })
        return textRunner('成员偏好任务交付正文')(req)
      }
    })
    expect(result.run.status).toBe('succeeded')
    expect(result.run.runtimeId).toBe('cli_codex')
    expect(captured!).toMatchObject({ runtimeId: 'cli_codex', modelOverride: 'member-model', effort: 'high' })
    expect(captured!.prompt).toContain('执行成员')
    expect(resolveMemberRuntimeForMember(store, { projectId, memberId: agentId })).toMatchObject({ runtimeId: 'cli_dsh', modelOverride: 'switched-model' })

    // 清空成员偏好（prefs 行 runtime_id NULL）后新任务回落角色默认引擎
    store.db.prepare('UPDATE team_member_runtime_prefs SET runtime_id = NULL, model_override = NULL, effort = NULL WHERE project_id = ? AND member_id = ?')
      .run(projectId, agentId)
    const task2 = store.createTask({ projectId, title: '回落角色默认任务', agentRole: 'research', execution })
    assignTeamMemberTask(store, { projectId, taskId: task2.id, memberId: agentId })
    const r2 = await runTaskExecutor({ store, guardrails, dataDir: join(dir, 'runs-b'), taskId: task2.id, cliRunnerOverride: textRunner('回落角色任务交付正文') })
    expect(r2.run.runtimeId).toBe('cli_dsh')
  }, 60_000)

  it('任务契约显式 Runtime(2) 优先于成员偏好(3)；成员目标 Runtime 不可用时不静默降级且不建 Run', async () => {
    const { store, dir, projectId } = makeTempStore('b5-exec-explicit-')
    const guardrails = new GuardrailEngine(store, getToolSpec)
    store.setRuntimeBinding({ projectId, agentRole: 'research', runtimeId: 'cli_dsh', modelOverride: 'role-model' })
    const agentId = inviteAgent(store, projectId, '契约优先级成员', 'cli_codex')
    const repo = createMemberProfileRepository(store)
    repo.saveRuntimePreference({ projectId, memberId: agentId, runtimeId: 'cli_codex', modelOverride: 'member-model', effort: 'high' })

    // 角色默认与契约显式均为 cli_dsh（宿主契约已授权），成员偏好 cli_codex 不应覆盖 level 2
    const execExplicit: TaskExecution = { ...genericDocumentExecution([]), runtimeId: 'cli_dsh' as RuntimeProviderId }
    const t1 = store.createTask({ projectId, title: '契约显式任务', agentRole: 'research', execution: execExplicit })
    assignTeamMemberTask(store, { projectId, taskId: t1.id, memberId: agentId })
    let seenRuntime = ''
    const r1 = await runTaskExecutor({
      store, guardrails, dataDir: join(dir, 'runs-c'), taskId: t1.id,
      cliRunnerOverride: async (req) => { seenRuntime = req.runtimeId; return textRunner('契约显式交付正文')(req) }
    })
    expect(r1.run.runtimeId).toBe('cli_dsh')
    expect(seenRuntime).toBe('cli_dsh')

    // 成员偏好改为 local_builtin（无推理 Agent 能力）：必须阻断并提示，绝不回落 cli_dsh。
    // 绑定门会拒绝把成员绑到未通过交付实测的引擎，这里直接写偏好行模拟历史已绑数据。
    store.db
      .prepare('UPDATE team_member_runtime_prefs SET runtime_id = ?, model_override = NULL, effort = NULL WHERE project_id = ? AND member_id = ?')
      .run('local_builtin', projectId, agentId)
    const execNoExplicit: TaskExecution = genericDocumentExecution([])
    const t2 = store.createTask({ projectId, title: '不可用偏好阻断任务', agentRole: 'research', execution: execNoExplicit })
    assignTeamMemberTask(store, { projectId, taskId: t2.id, memberId: agentId })
    let modelCalled = false
    await expect(runTaskExecutor({
      store, guardrails, dataDir: join(dir, 'runs-d'), taskId: t2.id,
      cliRunnerOverride: async (req) => { modelCalled = true; return textRunner('不应调用')(req) }
    })).rejects.toThrow(/RUNTIME_UNAVAILABLE/)
    expect(modelCalled).toBe(false)
    expect(store.listAgentRuns(t2.id)).toEqual([])
    expect(store.getTask(t2.id)?.status).toBe('needs_you')
  }, 60_000)
})

interface Fleet {
  resumeIds: Array<string | null>
  starts: Array<{ runtimeId?: string; resumeId: string | null; nativeId: string }>
  seq: number
}

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  closed = false
  nativeId = ''
  constructor(readonly opts: SessionDriverOptions, private readonly fleet: Fleet) {}
  get sessionId(): string { return this.nativeId }
  get isClosed(): boolean { return this.closed }
  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    const resumeId = (this.opts as { resumeSessionId?: string | null }).resumeSessionId ?? null
    this.fleet.resumeIds.push(resumeId)
    this.nativeId = resumeId ?? `b5-native-${++this.fleet.seq}`
    this.fleet.starts.push({ resumeId, nativeId: this.nativeId })
    return { sessionId: this.nativeId, modelUsed: null }
  }
  async prompt(_text: string, _options?: AgentPromptOptions): Promise<AgentPromptResult> {
    return { stopReason: 'end_turn', text: 'ok' }
  }
  close(): void { this.closed = true }
  async waitForExit(): Promise<void> {}
}

function makeSessionService(store: AdeStore, dir: string, fleet: Fleet): AgentSessionServiceType {
  const service = new AgentSessionService(store, {
    dataDir: join(dir, 'sess-data'),
    mcpEnabled: false,
    createSession: (options) => new FakeDriver(options, fleet)
  })
  services.push(service)
  return service
}

describe('Batch5 · U18 重启恢复、切换 Runtime/端点诚实 rebuilt、跨引擎不续 nativeSession', () => {
  it('重启可续接为 resumed；切端点/切引擎后新建线程 rebuilt 且不携带旧 nativeSessionId；跨引擎 openForRun 拒绝', async () => {
    const { store, dir, projectId } = makeTempStore('b5-u18-')
    const agentId = inviteAgent(store, projectId, 'U18成员', 'cli_dsh')
    const repo = createMemberProfileRepository(store)
    repo.saveRuntimePreference({ projectId, memberId: agentId, runtimeId: 'cli_dsh', modelOverride: null, effort: null, endpointId: 'ep-A' })

    const fleet: Fleet = { resumeIds: [], starts: [], seq: 0 }
    const service1 = makeSessionService(store, dir, fleet)
    const first = await service1.openMemberContext({ projectId, memberId: agentId, contextKey: 'direct' })
    expect(first.session).not.toBeNull()
    const firstNative = first.session!.nativeSessionId!
    expect(firstNative).toBeTruthy()
    expect(first.continuity.continuityMode).toBe('live')
    expect(first.continuity.reason).toBe('initial_new_thread')

    await service1.closeAll()

    const fleet2: Fleet = { resumeIds: [], starts: [], seq: 100 }
    const service2 = makeSessionService(store, dir, fleet2)
    const reopened = await service2.openMemberContext({ projectId, memberId: agentId, contextKey: 'direct' })
    expect(reopened.session?.id).toBe(first.session!.id)
    expect(reopened.session?.nativeSessionId).toBe(firstNative)
    expect(reopened.continuity.continuityMode).toBe('resumed')
    expect(fleet2.resumeIds).toContain(firstNative)

    // 切换 endpointId：原 nativeSessionId 不得跨端点续接，走 rebuilt 且附摘要
    repo.saveRuntimePreference({ projectId, memberId: agentId, runtimeId: 'cli_dsh', modelOverride: null, effort: null, endpointId: 'ep-B' })
    const afterEndpoint = await service2.openMemberContext({ projectId, memberId: agentId, contextKey: 'direct' })
    expect(afterEndpoint.session?.id).not.toBe(first.session!.id)
    expect(afterEndpoint.session?.endpointId).toBe('ep-B')
    expect(afterEndpoint.session?.nativeSessionId).not.toBe(firstNative)
    expect(afterEndpoint.continuity.continuityMode).toBe('rebuilt')
    expect(afterEndpoint.continuity.summaryIncluded).toBe(true)
    expect(afterEndpoint.summaryText).toBeTruthy()
    const endpointStartResume = fleet2.starts[fleet2.starts.length - 1]?.resumeId
    expect(endpointStartResume ?? null).not.toBe(firstNative)

    // 显式切换 runtimeId：新引擎会话不得携带原引擎 nativeSessionId
    const beforeSwitchCount = fleet2.starts.length
    const afterRuntime = await service2.openMemberContext({
      projectId, memberId: agentId, contextKey: 'direct', runtimeId: 'cli_codex'
    })
    expect(afterRuntime.session?.runtimeId).toBe('cli_codex')
    expect(afterRuntime.session?.id).not.toBe(afterEndpoint.session?.id)
    expect(afterRuntime.session?.nativeSessionId).not.toBe(afterEndpoint.session?.nativeSessionId)
    expect(afterRuntime.continuity.continuityMode).toBe('rebuilt')
    expect(afterRuntime.continuity.summaryIncluded).toBe(true)
    for (const start of fleet2.starts.slice(beforeSwitchCount)) {
      expect(start.resumeId ?? null).not.toBe(firstNative)
    }

    // 跨 Runtime 复用 task_run 会话（openForRun sessionId）必须拒绝且不启动原会话续接
    const t = store.createTask({ projectId, title: 'U18 跨引擎任务', agentRole: 'research' })
    const runDsh = store.createAgentRun({ taskId: t.id, projectId, agentRole: 'research', runtimeId: 'cli_dsh', status: 'running' })
    const runCodex = store.createAgentRun({ taskId: t.id, projectId, agentRole: 'research', runtimeId: 'cli_codex', status: 'running' })
    const taskSession = await service2.openForRun({
      runId: runDsh.id, memberId: agentId, inputVersion: 'iv', configurationFingerprint: 'cf', workDir: dir
    })
    const startsBeforeReject = fleet2.starts.length
    await expect(service2.openForRun({
      runId: runCodex.id, sessionId: taskSession.id, inputVersion: 'iv', configurationFingerprint: 'cf', workDir: dir
    })).rejects.toThrow(/运行时不一致/)
    expect(fleet2.starts.length).toBe(startsBeforeReject)
  }, 60_000)
})
