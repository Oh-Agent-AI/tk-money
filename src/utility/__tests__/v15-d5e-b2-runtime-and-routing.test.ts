import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeProviderId } from '../../shared/contracts'
import type { TeamSend } from '../../shared/team-contracts'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import { AgentSessionService } from '../agent-session/service'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { SESSION_ADAPTER_VERIFICATION_SOURCE } from '../agent-session/session-adapter-verification'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, routeTeamSend, sendTeamMessage } from '../db/team-collaboration'
import { listTeamDeliveries, TeamDeliveryEngine, type TeamDeliveryDispatchInput } from '../db/team-deliveries'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import { replaceRuntimeAdapterObservations } from '../db/runtime-adapter-observations'
import { appendBotText, appendUserMessage } from '../bot/messages'
import { createMemberProfileRepository } from '../members/member-profile-repository'
import { listMemberRouteReceipts } from '../members/group-receipts'
import {
  defaultMemberRuntimeAvailability,
  resolveMemberRuntime,
  resolveMemberRuntimeForMember
} from '../members/runtime-resolver'

const tempDirs: string[] = []
const cleanups: Array<() => void> = []
let prevDisableAutoDelivery: string | undefined

beforeEach(() => {
  prevDisableAutoDelivery = process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY
  process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY = '1'
})

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* ignore */ }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
  if (prevDisableAutoDelivery === undefined) delete process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY
  else process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY = prevDisableAutoDelivery
})

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeStore(prefix = 'd5e-b2-rt-'): { store: AdeStore; projectId: string; dir: string } {
  const dir = makeDir(prefix)
  const store = new AdeStore(join(dir, 'store.sqlite'))
  cleanups.push(() => { try { store.close() } catch { /* ignore */ } })
  const projectDir = join(dir, 'project')
  mkdirSync(projectDir, { recursive: true })
  const projectId = store.createProject({ name: 'Batch2 Runtime 项目', category: '玩具', projectDir }).id
  ensureDefaultTeam(store, projectId)
  return { store, projectId, dir }
}

function addAgent(store: AdeStore, projectId: string, name: string, role = 'research', runtimeId: string | null = 'cli_codex'): string {
  if (runtimeId) {
    return inviteTeamMember(store, { projectId, displayName: name, role, runtimeId, responsibility: `${name}职责` }).memberId
  }
  return inviteTeamMember(store, { projectId, displayName: name, role, responsibility: `${name}职责` }).memberId
}

function groupSend(projectId: string, clientRequestId: string, text: string, extra: Partial<TeamSend> = {}): TeamSend {
  return { projectId, clientRequestId, operationKind: 'message', text, mode: 'discuss', ...extra }
}

function makeCountingBotPort(store: AdeStore) {
  const calls: string[] = []
  const sendOne = (projectId: string, text: string) => {
    calls.push(text)
    const user = appendUserMessage(store, projectId, text)
    const reply = appendBotText(store, projectId, `管家收到：${text}`)
    return [user, reply]
  }
  return {
    calls,
    port: {
      send: vi.fn(async (projectId: string, text: string) => sendOne(projectId, text)),
      sendIdempotent: vi.fn(async (projectId: string, text: string) => ({
        sendState: 'completed' as const,
        messages: sendOne(projectId, text)
      }))
    }
  }
}

describe('Batch2 · 5 级 Runtime 解析纯函数与存储解析', () => {
  it('严格按 Run/Session 快照 > 任务显式 > 成员偏好 > 项目角色绑定 > 全局默认 解析', () => {
    const member = { runtimeId: 'cli_codex' as RuntimeProviderId, modelOverride: 'm-member', effort: 'medium', endpointId: 'ep-m' }
    const role = { runtimeId: 'cli_dsh' as RuntimeProviderId, modelOverride: 'm-role', effort: 'low', endpointId: null }
    const global = { runtimeId: 'cli_claude' as RuntimeProviderId, modelOverride: 'm-global', effort: 'high' }
    const task = { runtimeId: 'cli_codex' as RuntimeProviderId, modelOverride: 'm-task', effort: 'xhigh' }
    const snap = { runtimeId: 'cli_zcode' as RuntimeProviderId, modelOverride: 'm-snap', effort: null, nativeSessionId: 'native-1' }

    expect(resolveMemberRuntime({ globalDefault: global }).source).toBe('global_default')
    expect(resolveMemberRuntime({ globalDefault: global }).runtimeId).toBe('cli_claude')
    expect(resolveMemberRuntime({ projectRoleBinding: role, globalDefault: global }).source).toBe('project_role')
    expect(resolveMemberRuntime({ memberPreference: member, projectRoleBinding: role, globalDefault: global })).toMatchObject({
      source: 'member_preference', effectiveRuntimeSource: 'member', runtimeId: 'cli_codex', modelOverride: 'm-member', effort: 'medium', endpointId: 'ep-m', priority: 3
    })
    expect(resolveMemberRuntime({ taskExplicit: task, memberPreference: member, projectRoleBinding: role }).source).toBe('task_explicit')
    const resolvedSnap = resolveMemberRuntime({ snapshot: snap, taskExplicit: task, memberPreference: member })
    expect(resolvedSnap).toMatchObject({
      source: 'run_session_snapshot', priority: 1, runtimeId: 'cli_zcode', modelOverride: 'm-snap', nativeSessionId: 'native-1'
    })
    // 非快照来源绝不携带 nativeSessionId 续接
    expect(resolveMemberRuntime({ taskExplicit: task, memberPreference: member }).nativeSessionId).toBeNull()
  })

  it('Runtime 不可用时明确阻塞原因，绝不静默降级到下级可用引擎', () => {
    const resolved = resolveMemberRuntime({
      memberPreference: { runtimeId: 'cli_codex', modelOverride: 'm1', effort: null, endpointId: null },
      projectRoleBinding: { runtimeId: 'cli_dsh' },
      globalDefault: { runtimeId: 'cli_dsh' },
      isRuntimeAvailable: (id) => (id === 'cli_codex' ? { available: false, reason: 'Codex CLI 未登录' } : { available: true })
    })
    expect(resolved.runtimeId).toBe('cli_codex')
    expect(resolved.available).toBe(false)
    expect(resolved.reason).toContain('Codex CLI 未登录')
    expect(resolved.reasonCode).toBeTruthy()
    expect(resolveMemberRuntime({ globalDefault: { runtimeId: 'local_builtin' } }).available).toBe(false)
  })

  it('存储解析区分项目角色覆盖（level 4）与全局默认（level 5），成员偏好（level 3）优先于角色默认', () => {
    const { store, projectId } = makeStore()
    store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_dsh', modelOverride: 'global-m' })
    const agentId = addAgent(store, projectId, '角色默认成员', 'research', null)
    store.db.prepare('UPDATE team_member_runtime_prefs SET runtime_id = NULL, model_override = NULL, effort = NULL WHERE project_id = ? AND member_id = ?')
      .run(projectId, agentId)
    store.db.prepare('UPDATE team_members SET runtime_binding_ref = NULL WHERE id = ?').run(agentId)

    const globalOnly = resolveMemberRuntimeForMember(store, { projectId, memberId: agentId })
    expect(globalOnly).toMatchObject({ source: 'global_default', effectiveRuntimeSource: 'global_default', runtimeId: 'cli_dsh', modelOverride: 'global-m' })

    store.setRuntimeBinding({ projectId, agentRole: 'research', runtimeId: 'cli_codex', modelOverride: 'proj-m' })
    const withProjectRole = resolveMemberRuntimeForMember(store, { projectId, memberId: agentId })
    expect(withProjectRole).toMatchObject({ source: 'project_role', effectiveRuntimeSource: 'project_role', runtimeId: 'cli_codex', modelOverride: 'proj-m' })

    const repo = createMemberProfileRepository(store)
    repo.saveRuntimePreference({ projectId, memberId: agentId, runtimeId: 'cli_claude', modelOverride: 'member-m', effort: 'high' })
    const withMember = resolveMemberRuntimeForMember(store, { projectId, memberId: agentId })
    expect(withMember).toMatchObject({ source: 'member_preference', effectiveRuntimeSource: 'member', runtimeId: 'cli_claude', modelOverride: 'member-m', effort: 'high' })
    expect(defaultMemberRuntimeAvailability('local_builtin').available).toBe(false)
  })
})

describe('Batch2 · U14 修改成员偏好不影响在途快照，新会话/新任务采用新配置', () => {
  class FakeSessionDriver implements AgentSessionHandle {
    readonly capabilities = { streams: true, structuredOutput: true } as const
    closed = false
    nativeId = ''
    constructor(readonly opts: SessionDriverOptions) {}
    get sessionId(): string { return this.nativeId }
    get isClosed(): boolean { return this.closed }
    async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
      this.nativeId = (this.opts as { resumeSessionId?: string | null }).resumeSessionId ?? `native-${Math.random().toString(36).slice(2, 10)}`
      return { sessionId: this.nativeId, modelUsed: null }
    }
    async prompt(_text: string, _options?: AgentPromptOptions): Promise<AgentPromptResult> {
      return { stopReason: 'end_turn', text: 'ok' }
    }
    close(): void { this.closed = true }
    async waitForExit(): Promise<void> {}
  }

  it('在途 Run 快照保持原配置；偏好修改后新会话解析与新 openMemberContext 采用新 Runtime/模型/强度', async () => {
    const { store, projectId, dir } = makeStore('d5e-b2-u14-')
    const agentId = addAgent(store, projectId, 'U14 成员', 'research', 'cli_codex')
    const repo = createMemberProfileRepository(store)
    repo.saveRuntimePreference({
      projectId, memberId: agentId, runtimeId: 'cli_codex', modelOverride: 'old-model', effort: 'low'
    })

    const task = store.createTask({ projectId, title: '在途任务', agentRole: 'research', assignee: agentId })
    const run = store.createAgentRun({ taskId: task.id, runtimeId: 'cli_codex', status: 'running' })

    const service = new AgentSessionService(store, {
      dataDir: join(dir, 'data'),
      mcpEnabled: false,
      createSession: (options) => new FakeSessionDriver(options)
    })
    cleanups.push(() => service.closeAllAndWait(1000))
    for (const rt of ['cli_codex', 'cli_dsh'] as const) {
      const fp = service.sessionAdapterFingerprint(rt)!
      replaceRuntimeAdapterObservations(store, rt, [{
        runtime: fp.runtime, adapterVersion: fp.adapterVersion, os: fp.os, configDigest: fp.configDigest,
        verifiedAt: new Date().toISOString(), result: 'verified', reason: null, source: SESSION_ADAPTER_VERIFICATION_SOURCE
      }], { onlySource: SESSION_ADAPTER_VERIFICATION_SOURCE })
    }

    const openedBefore = await service.openMemberContext({
      projectId, memberId: agentId, contextKey: 'direct', agentRole: 'research'
    })
    expect(openedBefore.session).not.toBeNull()
    expect(openedBefore.session!.runtimeId).toBe('cli_codex')
    expect(openedBefore.session!.modelOverride).toBe('old-model')

    // 修改默认偏好
    const updatedPref = repo.saveRuntimePreference({
      projectId, memberId: agentId, runtimeId: 'cli_dsh', modelOverride: 'new-model', effort: 'high'
    })
    expect(updatedPref.runtimePreference).toMatchObject({ runtimeId: 'cli_dsh', modelOverride: 'new-model', effort: 'high' })

    // 1) 在途 Run 快照解析不变
    const inFlightResolution = resolveMemberRuntimeForMember(store, {
      projectId, memberId: agentId,
      snapshot: { runtimeId: run.runtimeId, modelOverride: 'old-model', effort: 'low', nativeSessionId: 'native-run' }
    })
    expect(inFlightResolution).toMatchObject({ runtimeId: 'cli_codex', modelOverride: 'old-model', priority: 1 })

    // 2) 新任务显式未指定时按成员新偏好解析
    const newDispatchResolution = resolveMemberRuntimeForMember(store, { projectId, memberId: agentId })
    expect(newDispatchResolution).toMatchObject({ source: 'member_preference', runtimeId: 'cli_dsh', modelOverride: 'new-model', effort: 'high' })

    // 3) 已绑定活动会话（非 fresh）保持原快照；显式新开会话采用新配置
    const resumedBound = await service.openMemberContext({ projectId, memberId: agentId, contextKey: 'direct', agentRole: 'research' })
    expect(resumedBound.session?.id).toBe(openedBefore.session!.id)
    expect(resumedBound.session?.runtimeId).toBe('cli_codex')

    const openedAfter = await service.openMemberContext({
      projectId, memberId: agentId, contextKey: 'direct-new', agentRole: 'research'
    })
    expect(openedAfter.session).not.toBeNull()
    expect(openedAfter.session).toMatchObject({ runtimeId: 'cli_dsh', modelOverride: 'new-model', effort: 'high' })
  })
})

describe('Batch2 · U11 / U12 群路由矩阵与分项回执', () => {
  it('U11：群内无 @ 普通发言默认管家且仅一次，重复 clientRequestId 不重复推理、零 Agent 投递', async () => {
    const { store, projectId } = makeStore('d5e-b2-u11-')
    const agentId = addAgent(store, projectId, '群成员甲')
    const { port, calls } = makeCountingBotPort(store)
    const input = groupSend(projectId, 'u11-plain', '今天大家同步一下进展')

    const r1 = await routeTeamSend(store, port, input)
    expect(r1.status).toBe('stored')
    expect(r1.deliveryIds).toEqual([])
    expect(calls).toHaveLength(1)
    expect(listTeamDeliveries(store, { projectId, messageId: r1.messageId })).toHaveLength(0)

    const r2 = await routeTeamSend(store, port, input)
    expect(r2).toEqual(r1)
    expect(calls).toHaveLength(1)
    expect(agentId).toBeTruthy()
  })

  it('显式 @管家（requestReply=true）只走一次管家；只 @Agent 只建 Agent 定向投递', async () => {
    const { store, projectId } = makeStore('d5e-b2-mention-')
    const team = ensureDefaultTeam(store, projectId)
    const a = addAgent(store, projectId, '定向甲')
    const b = addAgent(store, projectId, '定向乙')
    const { port, calls } = makeCountingBotPort(store)

    const atManager = await routeTeamSend(store, port, groupSend(projectId, 'm-only', '请管家看下', {
      mentionIds: [team.manager.id], requestReply: true
    }))
    expect(atManager.deliveryIds).toEqual([])
    expect(calls).toHaveLength(1)

    const atAgents = await routeTeamSend(store, port, groupSend(projectId, 'agents-only', '两位请回复', {
      mentionIds: [a, b], requestReply: true
    }))
    expect(atAgents.status).toBe('queued')
    expect(atAgents.deliveryIds).toHaveLength(2)
    expect(calls).toHaveLength(1)
    expect(listTeamDeliveries(store, { projectId, messageId: atAgents.messageId }).map((d) => d.recipientMemberId).sort())
      .toEqual([a, b].sort())
  })

  it('U12：同时 @管家 + 2 名 Agent 时管家走一次 Bot 路径，各 Agent 独立 delivery、分项回执且不互相覆盖', async () => {
    const { store, projectId } = makeStore('d5e-b2-u12-')
    const team = ensureDefaultTeam(store, projectId)
    const a1 = addAgent(store, projectId, '市场分析师', 'research', 'cli_dsh')
    const a2 = addAgent(store, projectId, '内容策划师', 'creative', 'cli_dsh')
    const { port, calls } = makeCountingBotPort(store)

    const input = groupSend(projectId, 'u12-mixed', '请管家统筹，两位分别给方案', {
      mentionIds: [team.manager.id, a1, a2],
      requestReply: true
    })
    const receipt = await routeTeamSend(store, port, input)
    expect(calls).toHaveLength(1)
    expect(receipt.status).toBe('queued')
    expect(receipt.deliveryIds).toHaveLength(2)
    expect(receipt.deliveryIds.length).toBe(listTeamDeliveries(store, { projectId, messageId: receipt.messageId }).length)

    const rows = listTeamDeliveries(store, { projectId, messageId: receipt.messageId })
    expect(rows.every((d) => d.recipientMemberId !== team.manager.id)).toBe(true)
    expect(rows.map((d) => d.recipientMemberId).sort()).toEqual([a1, a2].sort())
    expect(rows.every((d) => d.reasonCode !== 'RECIPIENT_NOT_AGENT')).toBe(true)

    // 初始分项回执覆盖管家与两名 Agent
    expect(receipt.memberReceipts).toHaveLength(3)
    const managerItem = receipt.memberReceipts!.find((r) => r.memberId === team.manager.id)!
    expect(managerItem).toMatchObject({ route: 'manager_bot', status: 'completed', kind: 'manager' })
    const agentItems = receipt.memberReceipts!.filter((r) => r.route === 'team_delivery')
    expect(agentItems.map((r) => r.memberId).sort()).toEqual([a1, a2].sort())
    expect(agentItems.every((r) => r.deliveryId !== null)).toBe(true)

    // 幂等重放：不重复调用管家、不重复建投递，返回同一回执
    const replay = await routeTeamSend(store, port, input)
    expect(replay).toEqual(receipt)
    expect(calls).toHaveLength(1)
    expect(listTeamDeliveries(store, { projectId, messageId: receipt.messageId })).toHaveLength(2)

    // 引擎派发后：一名成功完成，一名 Runtime 不可用而阻塞/延后；分项回执如实展示各自状态
    let activeDispatches = 0
    const driver = {
      dispatch: async (input: TeamDeliveryDispatchInput) => {
        activeDispatches += 1
        return { turnRef: `turn-${input.deliveryId}`, replyText: `回复 ${input.memberId}` }
      }
    }
    const memberAwareEngine = new TeamDeliveryEngine(store, {
      driver,
      runtimeCheck: ({ memberId }) => {
        if (memberId === a2) {
          return { ok: false, reasonCode: 'RUNTIME_UNAVAILABLE', reason: `${a2} Runtime 未就绪`, retryable: true }
        }
        return { ok: true }
      },
      budgetCheck: () => ({ ok: true })
    })
    const summary = await memberAwareEngine.pump(projectId)
    expect(summary.processedIds).toHaveLength(1)
    expect(summary.deferredIds.length + summary.blockedIds.length).toBe(1)
    expect(activeDispatches).toBe(1)

    const items = listMemberRouteReceipts(store, projectId, receipt.messageId)
    expect(items).toHaveLength(3)
    expect(items.find((i) => i.memberId === a1)).toMatchObject({ status: 'completed' })
    const blockedItem = items.find((i) => i.memberId === a2)!
    expect(['deferred', 'blocked']).toContain(blockedItem.status)
    expect(blockedItem.reasonCode).toBe('RUNTIME_UNAVAILABLE')
    expect(items.find((i) => i.memberId === team.manager.id)?.status).toBe('completed')
    expect(rows.every((d) => d.reasonCode !== 'RECIPIENT_NOT_AGENT')).toBe(true)
  })

  it('U12 变体：3 名 Agent 其中 1 名未配 Runtime，分项状态互不累加覆盖；群内混合时不报 RECIPIENT_NOT_AGENT', async () => {
    const { store, projectId } = makeStore('d5e-b2-u12-3-')
    const a1 = addAgent(store, projectId, '甲', 'research', 'cli_dsh')
    const a2 = addAgent(store, projectId, '乙', 'creative', 'cli_dsh')
    // 丙：无 runtime_binding_ref 且角色 project/global 绑定不可用（local_builtin）
    const a3 = addAgent(store, projectId, '丙', 'research', null)
    store.db.prepare('UPDATE team_member_runtime_prefs SET runtime_id = NULL WHERE project_id = ? AND member_id = ?')
      .run(projectId, a3)
    store.db.prepare('UPDATE team_members SET runtime_binding_ref = NULL WHERE id = ?').run(a3)
    store.db.prepare("DELETE FROM project_runtime_bindings WHERE project_id = ? AND agent_role = 'research'").run(projectId)
    store.db.prepare("DELETE FROM runtime_bindings WHERE agent_role = 'research'").run()

    const msg = sendTeamMessage(store, {
      send: groupSend(projectId, 'u12-three', '三位一起评估', { mentionIds: [a1, a2, a3], requestReply: true })
    })
    expect(msg.status).toBe('queued')
    expect(msg.deliveryIds).toHaveLength(3)

    const engine = new TeamDeliveryEngine(store, {
      driver: { dispatch: async (d) => ({ turnRef: `t-${d.deliveryId}`, replyText: 'done' }) },
      runtimeCheck: ({ runtimeId }) => {
        if (!runtimeId || !defaultMemberRuntimeAvailability(runtimeId).available) {
          return { ok: false, reasonCode: 'RUNTIME_UNAVAILABLE', reason: '成员 Runtime 未配置或不可用', retryable: true }
        }
        return { ok: true }
      },
      budgetCheck: () => ({ ok: true })
    })
    const pumped = await engine.pump(projectId)
    expect(pumped.processedIds).toHaveLength(2)
    expect(pumped.deferredIds.length + pumped.blockedIds.length).toBe(1)

    const receipts = listMemberRouteReceipts(store, projectId, msg.messageId)
    expect(receipts).toHaveLength(3)
    expect(receipts.filter((r) => r.status === 'completed').map((r) => r.memberId).sort()).toEqual([a1, a2].sort())
    const unconfigured = receipts.find((r) => r.memberId === a3)!
    expect(unconfigured.reasonCode).toBe('RUNTIME_UNAVAILABLE')
    expect(unconfigured.reason).toBeTruthy()
  })

  it('requestReply 显式为 false：@管家 或 @Agent 均只落库，0 模型调用、0 待执行 delivery', async () => {
    const { store, projectId } = makeStore('d5e-b2-reqfalse-')
    const team = ensureDefaultTeam(store, projectId)
    const a = addAgent(store, projectId, '被提及不回复')
    const { port, calls } = makeCountingBotPort(store)

    const rManager = await routeTeamSend(store, port, groupSend(projectId, 'rf-manager', '仅提及管家不调用', {
      mentionIds: [team.manager.id], requestReply: false
    }))
    const rAgent = await routeTeamSend(store, port, groupSend(projectId, 'rf-agent', '仅提及Agent不调用', {
      mentionIds: [a], requestReply: false
    }))
    const rMixed = await routeTeamSend(store, port, groupSend(projectId, 'rf-mixed', '提及双方但关闭回复', {
      mentionIds: [team.manager.id, a], requestReply: false
    }))
    expect(rManager.status).toBe('stored')
    expect(rAgent.status).toBe('stored')
    expect(rMixed.status).toBe('stored')
    expect(rManager.deliveryIds).toEqual([])
    expect(rAgent.deliveryIds).toEqual([])
    expect(rMixed.deliveryIds).toEqual([])
    expect(calls).toHaveLength(0)
    expect(listTeamDeliveries(store, { projectId })).toHaveLength(0)
  })

  it('正文手打 @名字 / 邮箱 / 代码块 @ 不激活成员投递；Agent 发言不自动唤醒管家', async () => {
    const { store, projectId } = makeStore('d5e-b2-plaintext-')
    const a = addAgent(store, projectId, '手打名字成员')
    const { port, calls } = makeCountingBotPort(store)

    // 正文含 @手打名字成员 但 mentionIds 为空：只按结构化目标路由（默认管家一次），绝不给甲建定向投递
    const typed = await routeTeamSend(store, port, groupSend(projectId, 'typed-at', '问一下 @手打名字成员 和 test@example.com，以及 `@代码`'))
    expect(typed.deliveryIds).toEqual([])
    expect(listTeamDeliveries(store, { projectId }).some((d) => d.recipientMemberId === a)).toBe(false)
    expect(calls).toHaveLength(1)

    // Agent 作者在群内回复（带 mentionIds 和 requestReply）不触发管家 Bot 推理
    const agentUtterance = await routeTeamSend(store, port, groupSend(projectId, 'agent-msg', 'Agent 的群内回复', {
      mentionIds: [ensureDefaultTeam(store, projectId).manager.id],
      requestReply: true,
      mode: 'ask'
    }), { authorMemberId: a, principalId: a })
    expect(calls).toHaveLength(1)
    expect(agentUtterance.messageId).toBeTruthy()
  })
})
