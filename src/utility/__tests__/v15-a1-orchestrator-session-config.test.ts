import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { AgentSession, OpenAgentSessionInput, RuntimeBinding } from '../../shared/contracts'
import { orchestratorContextKey } from '../../shared/orchestrator-audience'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { AgentSessionService } from '../agent-session/service'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import { createBotRuntime } from '../bot/runtime'
import { createManagerTurnRunner } from '../bot/manager-runtime'
import { runBotTurn, resetBotTurnUsageCacheForTests, type BotTurnSessionPort } from '../bot/turn'
import {
  getOrchestratorConfig,
  resetOrchestratorConfig,
  resolveManagerRuntimeBinding,
  updateOrchestratorConfig
} from '../db/orchestrator-config'
import { enqueueManagerEvent, claimManagerEvents, getManagerEvent } from '../db/manager-events'
import { managerTurnLeaseHeld } from '../bot/manager-events'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, listTeamMembers } from '../db/team-collaboration'
import { getAgentSessionMemberBinding } from '../db/team-contexts'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { createMemberProfileRepository } from '../members/member-profile-repository'
import { resolveMemberRuntimeForMember } from '../members/runtime-resolver'
import { getToolSpec } from '../tools/tool-registry'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import { updateManagerSettings } from '../db/manager-policy'
import type { runStructuredCli } from '../runtime/cli-runner'
import { seedPassedMemberDeliveryTest } from './helpers/member-delivery-fixtures'

const dirs: string[] = []
const services: AgentSessionService[] = []
const stores: AdeStore[] = []

function trackStore(store: AdeStore): AdeStore {
  stores.push(store)
  return store
}

afterEach(() => {
  resetBotTurnUsageCacheForTests()
  for (const service of services.splice(0)) {
    try { service.closeAll() } catch { /* ignore */ }
  }
  for (const store of stores.splice(0)) {
    try { store.close() } catch { /* already closed */ }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

function makeStore(): { store: AdeStore; dir: string; projectId: string; managerId: string } {
  const dir = mkdtempSync(join(tmpdir(), 'v15-a1-orch-'))
  dirs.push(dir)
  const store = trackStore(new AdeStore(join(dir, 'store.sqlite')))
  const projectId = store.createProject({ name: 'A1 总控', category: '玩具' }).id
  seedPassedMemberDeliveryTest(store, 'cli_codex')
  seedPassedMemberDeliveryTest(store, 'cli_dsh')
  // 会话驱动接线用例默认走经典路径；需要 Manager 的用例各自显式开启（§2.6）
  updateManagerSettings(store, projectId, { enabled: false })
  ensureDefaultTeam(store, projectId)
  const managerId = listTeamMembers(store, projectId).find((member) => member.kind === 'manager')!.id
  return { store, dir, projectId, managerId }
}

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  closed = false
  nativeId = ''
  constructor(readonly opts: SessionDriverOptions, private readonly seq: { n: number }) {}
  get sessionId(): string { return this.nativeId }
  get isClosed(): boolean { return this.closed }
  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    const resumeId = (this.opts as { resumeSessionId?: string | null }).resumeSessionId ?? null
    this.nativeId = resumeId ?? `native-${++this.seq.n}`
    return { sessionId: this.nativeId, modelUsed: null }
  }
  async prompt(_text: string, _options?: AgentPromptOptions): Promise<AgentPromptResult> {
    return { stopReason: 'end_turn', text: '{"intent":"chat","reply":"ok"}' }
  }
  close(): void { this.closed = true }
  async waitForExit(): Promise<void> {}
}

function makeSessions(store: AdeStore, dir: string): AgentSessionService {
  const seq = { n: 0 }
  const service = new AgentSessionService(store, {
    dataDir: join(dir, 'sess'),
    mcpEnabled: false,
    createSession: (options) => new FakeDriver(options, seq)
  })
  services.push(service)
  return service
}

const BINDING: RuntimeBinding = {
  agentRole: 'coordinator',
  runtimeId: 'cli_dsh',
  modelOverride: 'model-a',
  effort: 'high',
  endpointId: null,
  mediaRuntimeId: null,
  enableAiMediaGen: false,
  scope: 'project',
  updatedAt: new Date().toISOString()
}

describe('V1.5 A1 orchestrator sessions and Manager config', () => {
  it('opens bot sessions with orchestrator context keys and does not resume across keys or retired_legacy', async () => {
    const { store, dir, projectId } = makeStore()
    const sessions = makeSessions(store, dir)
    const openKey = async (audience: 'team' | 'control' | 'private') =>
      sessions.open({
        projectId,
        agentRole: 'coordinator',
        runtimeId: 'cli_dsh',
        surface: 'bot',
        contextKey: orchestratorContextKey(audience)
      })

    const team = await openKey('team')
    const control = await openKey('control')
    const priv = await openKey('private')
    expect(team.id).not.toBe(control.id)
    expect(control.id).not.toBe(priv.id)
    expect(getAgentSessionMemberBinding(store, team.id)).toEqual({
      memberId: null,
      contextKey: 'orchestrator:main_chat'
    })
    expect(getAgentSessionMemberBinding(store, control.id)?.contextKey).toBe('orchestrator:control')
    expect(getAgentSessionMemberBinding(store, priv.id)?.contextKey).toBe('orchestrator:private')

    sessions.close(team.id)
    sessions.close(control.id)
    sessions.close(priv.id)
    store.updateAgentSession(team.id, { status: 'closed', nativeSessionId: team.nativeSessionId ?? 'native-team' })
    store.updateAgentSession(control.id, { status: 'closed', nativeSessionId: control.nativeSessionId ?? 'native-control' })

    const resumedTeam = await openKey('team')
    expect(resumedTeam.id).toBe(team.id)
    const resumedControl = await openKey('control')
    expect(resumedControl.id).toBe(control.id)

    store.db.prepare("UPDATE agent_sessions SET status = 'retired_legacy' WHERE id = ?").run(priv.id)
    const afterRetired = await openKey('private')
    expect(afterRetired.id).not.toBe(priv.id)
    expect(store.getAgentSession(priv.id)?.status).toBe('retired_legacy')
  })

  it('runBotTurn passes contextKey, omitted memberId, surface bot, and binding endpoint', async () => {
    const { store, projectId } = makeStore()
    const opened: OpenAgentSessionInput[] = []
    const port: BotTurnSessionPort = {
      async open(input) {
        opened.push(input)
        return {
          id: 'sess-bot',
          projectId,
          agentRole: 'coordinator',
          runtimeId: 'cli_dsh',
          nativeSessionId: 'native-1',
          modelOverride: input.modelOverride ?? null,
          effort: input.effort ?? null,
          endpointId: input.endpointId ?? null,
          status: 'active',
          title: null,
          titleSource: null,
          workDir: null,
          surface: 'bot',
          purpose: 'interactive',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          lastActiveAt: new Date().toISOString()
        } as AgentSession
      },
      async send() {
        return { stopReason: 'end', text: '{"ok":true}', modelUsed: null, usage: null }
      },
      close() {}
    }
    await runBotTurn({
      store,
      sessions: port,
      projectId,
      binding: { ...BINDING, endpointId: null },
      prompt: 'hi',
      jsonSchema: { type: 'object' },
      zodSchema: z.object({ ok: z.boolean() }),
      timeoutMs: 1000,
      phase: 'interpret',
      turnAudience: 'control'
    })
    expect(opened[0]).toMatchObject({
      surface: 'bot',
      contextKey: 'orchestrator:control',
      endpointId: null
    })
    expect(opened[0]?.memberId).toBeUndefined()
  })

  it('runtime change opens a new orchestrator session instead of resuming the old native id', async () => {
    const { store, dir, projectId } = makeStore()
    const sessions = makeSessions(store, dir)
    const first = await sessions.open({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh',
      modelOverride: 'model-a',
      effort: 'high',
      surface: 'bot',
      contextKey: 'orchestrator:main_chat'
    })
    const firstNative = first.nativeSessionId
    const second = await sessions.open({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      modelOverride: 'model-a',
      effort: 'high',
      surface: 'bot',
      contextKey: 'orchestrator:main_chat'
    })
    expect(second.id).not.toBe(first.id)
    expect(second.nativeSessionId).not.toBe(firstNative)
    expect(store.getAgentSession(first.id)?.status).toBe('closed')
  })

  it('PC-02/PC-36: shared config writer bumps version, keeps reads aligned, and reset conflicts on stale version', () => {
    const { store, projectId, managerId } = makeStore()
    store.setRuntimeBinding({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      modelOverride: 'gpt-a',
      effort: 'high'
    })
    const afterRuntime = getOrchestratorConfig(store, projectId)
    expect(afterRuntime.runtimeId).toBe('cli_codex')
    expect(afterRuntime.modelOverride).toBe('gpt-a')
    expect(afterRuntime.effort).toBe('high')
    expect(afterRuntime.endpointId).toBeNull()
    expect(afterRuntime.configVersion).toBeGreaterThan(1)

    const repo = createMemberProfileRepository(store)
    expect(repo.getSummary(projectId, managerId)?.capabilities.canStartDirectChat).toBe(false)
    expect(repo.getSummary(projectId, managerId)?.capabilities.canDeactivate).toBe(false)
    expect(repo.getSummary(projectId, managerId)?.displayName).toBe('项目管家')
    expect(getOrchestratorConfig(store, projectId).name).toBe('项目管家')

    repo.saveProfile({
      projectId,
      memberId: managerId,
      displayName: '项目主持',
      tagline: '主持项目聊天',
      instructions: '用同一份配置',
      expectedRevision: repo.getDetail(projectId, managerId)!.profileRevision
    })
    const afterName = getOrchestratorConfig(store, projectId)
    expect(afterName.name).toBe('项目主持')
    expect(afterName.configVersion).toBe(afterRuntime.configVersion + 1)

    store.db.prepare(
      `INSERT INTO team_member_runtime_prefs (
         member_id, project_id, runtime_id, model_override, effort, endpoint_id, revision, updated_at
       ) VALUES (?, ?, 'cli_claude', 'ignored', 'low', NULL, 1, ?)
       ON CONFLICT(member_id) DO UPDATE SET runtime_id = 'cli_claude'`
    ).run(managerId, projectId, new Date().toISOString())
    const resolved = resolveMemberRuntimeForMember(store, { projectId, memberId: managerId })
    expect(resolved.runtimeId).toBe('cli_codex')
    expect(resolved.modelOverride).toBe('gpt-a')

    const reset = resetOrchestratorConfig(store, projectId, afterName.configVersion)
    expect(reset.ok).toBe(true)
    expect(
      store.db.prepare("SELECT 1 FROM project_runtime_bindings WHERE project_id = ? AND agent_role = 'coordinator'").get(projectId)
    ).toBeUndefined()
    const stale = updateOrchestratorConfig(store, {
      projectId,
      expectedConfigVersion: afterName.configVersion,
      name: '不该写入'
    })
    expect(stale.conflict).toBe(true)
    expect(stale.config.name).not.toBe('不该写入')
    expect(getOrchestratorConfig(store, projectId).name).toBe(stale.config.name)

    const globalBefore = getOrchestratorConfig(store, projectId).configVersion
    store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_dsh' })
    expect(getOrchestratorConfig(store, projectId).configVersion).toBe(globalBefore)
  })

  it('legacy Bot profile writes advance configVersion so stale Manager pages cannot overwrite them', () => {
    const { store, projectId, managerId } = makeStore()
    const repo = createMemberProfileRepository(store)
    const stale = repo.getDetail(projectId, managerId)!
    store.updateBotProfile({
      projectId,
      name: '旧入口的新名字',
      tagline: stale.tagline,
      instructions: stale.instructions
    })
    expect(repo.getDetail(projectId, managerId)?.profileRevision).toBeGreaterThan(stale.profileRevision)
    expect(() => repo.saveProfile({
      projectId,
      memberId: managerId,
      displayName: '过期页面覆盖',
      tagline: stale.tagline,
      instructions: stale.instructions,
      expectedRevision: stale.profileRevision
    })).toThrowError(expect.objectContaining({ code: 'MEMBER_REVISION_CONFLICT' }))
    expect(repo.getDetail(projectId, managerId)?.displayName).toBe('旧入口的新名字')
  })

  it('requires Manager runtime expectedRevision and still checks supplied versions', () => {
    const { store, projectId, managerId } = makeStore()
    const repo = createMemberProfileRepository(store)
    expect(() => repo.saveRuntimePreference({
      projectId,
      memberId: managerId,
      runtimeId: 'cli_codex',
      modelOverride: null,
      effort: null
    })).toThrowError(expect.objectContaining({ code: 'MEMBER_REVISION_CONFLICT' }))
    const saved = repo.saveRuntimePreference({
      projectId,
      memberId: managerId,
      runtimeId: 'cli_codex',
      modelOverride: null,
      effort: null,
      expectedRevision: repo.getDetail(projectId, managerId)!.profileRevision
    })
    expect(saved.runtimePreference?.runtimeId).toBe('cli_codex')
    expect(getOrchestratorConfig(store, projectId).configVersion).toBe(2)
  })

  it('treats an active bot session as running only while its latest user turn has no turn-end', () => {
    const { store, projectId } = makeStore()
    const session = store.createAgentSession({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      surface: 'bot'
    })
    expect(getOrchestratorConfig(store, projectId).appliesFromNextTurn).toBe(false)
    store.appendAgentSessionEvent(session.id, 'user', { text: '进行中的回合' })
    expect(getOrchestratorConfig(store, projectId).appliesFromNextTurn).toBe(true)
    store.appendAgentSessionEvent(session.id, 'turn-end', { stopReason: 'end_turn' })
    expect(getOrchestratorConfig(store, projectId).appliesFromNextTurn).toBe(false)
  })

  it('rejects a stale Manager member save so an older page cannot overwrite a newer name', () => {
    const { store, projectId, managerId } = makeStore()
    const repo = createMemberProfileRepository(store)
    const stale = repo.getDetail(projectId, managerId)!
    repo.saveProfile({
      projectId,
      memberId: managerId,
      displayName: '先保存的管家',
      tagline: stale.tagline,
      instructions: stale.instructions,
      expectedRevision: stale.profileRevision
    })
    expect(() => repo.saveProfile({
      projectId,
      memberId: managerId,
      displayName: '过期页面的管家',
      tagline: stale.tagline,
      instructions: stale.instructions,
      expectedRevision: stale.profileRevision
    })).toThrowError(expect.objectContaining({ code: 'MEMBER_REVISION_CONFLICT' }))
    expect(getOrchestratorConfig(store, projectId).name).toBe('先保存的管家')
    expect(repo.getDetail(projectId, managerId)?.displayName).toBe('先保存的管家')
    expect(repo.getDetail(projectId, managerId)?.profileRevision).toBe(getOrchestratorConfig(store, projectId).configVersion)

    const staleRuntime = repo.getDetail(projectId, managerId)!
    repo.saveRuntimePreference({
      projectId,
      memberId: managerId,
      runtimeId: 'cli_codex',
      modelOverride: 'gpt-new',
      effort: 'high',
      endpointId: null,
      expectedRevision: staleRuntime.profileRevision
    })
    expect(() => repo.saveRuntimePreference({
      projectId,
      memberId: managerId,
      runtimeId: 'cli_dsh',
      modelOverride: 'dsh-stale',
      effort: 'low',
      endpointId: null,
      expectedRevision: staleRuntime.profileRevision
    })).toThrowError(expect.objectContaining({ code: 'MEMBER_REVISION_CONFLICT' }))
    expect(getOrchestratorConfig(store, projectId).runtimeId).toBe('cli_codex')
    expect(getOrchestratorConfig(store, projectId).modelOverride).toBe('gpt-new')
  })

  it('clears the previous model when only the Manager runtime changes', () => {
    const { store, projectId } = makeStore()
    const current = getOrchestratorConfig(store, projectId)
    const first = updateOrchestratorConfig(store, {
      projectId,
      expectedConfigVersion: current.configVersion,
      runtimeId: 'cli_dsh',
      modelOverride: 'dsh-model',
      effort: 'high'
    })
    expect(first.ok).toBe(true)
    expect(first.config.modelOverride).toBe('dsh-model')

    const switched = updateOrchestratorConfig(store, {
      projectId,
      expectedConfigVersion: first.config.configVersion,
      runtimeId: 'cli_codex'
    })
    expect(switched.ok).toBe(true)
    expect(switched.config.runtimeId).toBe('cli_codex')
    expect(switched.config.modelOverride).toBeNull()
    expect(switched.config.effort).toBeNull()
    expect(getOrchestratorConfig(store, projectId).modelOverride).toBeNull()
  })

  it('rejects a non-empty endpoint when the runtime cannot apply it', () => {
    const { store, projectId } = makeStore()
    const current = getOrchestratorConfig(store, projectId)
    expect(() =>
      updateOrchestratorConfig(store, {
        projectId,
        expectedConfigVersion: current.configVersion,
        runtimeId: 'cli_dsh',
        endpointId: 'ep-1'
      })
    ).toThrow(/还不能真正使用绑定 endpoint/)
  })

  it('blocks Manager turns when no binding row exists or the runtime is local_builtin', async () => {
    const { store, dir, projectId } = makeStore()
    store.db.prepare("DELETE FROM runtime_bindings WHERE agent_role = 'coordinator'").run()
    store.db.prepare("DELETE FROM project_runtime_bindings WHERE project_id = ? AND agent_role = 'coordinator'").run(projectId)
    expect(resolveManagerRuntimeBinding(store, projectId).ok).toBe(false)

    const bot = createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: dir,
      getSkills: () => [],
      interpretConversation: async () => ({
        intent: 'chat',
        reply: 'should-not-run',
        goalText: null,
        control: null,
        modelUsed: null
      })
    })
    const messages = await bot.send(projectId, '你好')
    expect(messages.some((message) => /配置/.test(message.text))).toBe(true)

    store.setRuntimeBinding({ projectId, agentRole: 'coordinator', runtimeId: 'local_builtin' })
    expect(resolveManagerRuntimeBinding(store, projectId).ok).toBe(false)
  })

  it('PC-41: manager CLI call includes binding.effort', async () => {
    const { store, dir, projectId } = makeStore()
    allowFreeManagerRuntime(store, projectId, 'cli_codex')
    let seenEffort: string | null | undefined
    const runner = createManagerTurnRunner({
      store,
      dataDir: dir,
      cliRunnerOverride: (async (request: { effort?: string | null }) => {
        seenEffort = request.effort ?? null
        return { data: { reply: '已按强度调用' }, modelUsed: 'test-model' }
      }) as unknown as typeof runStructuredCli
    })
    await runner.run({
      projectId,
      text: '看一下进度',
      binding: { ...BINDING, runtimeId: 'cli_codex', effort: 'high' }
    })
    expect(seenEffort).toBe('high')
  })

  it('PC-34: stale lease does not call the model', async () => {
    const { store, dir, projectId } = makeStore()
    allowFreeManagerRuntime(store, projectId, 'cli_codex')
    updateManagerSettings(store, projectId, { enabled: true })
    enqueueManagerEvent(store, projectId, {
      eventId: 'ceo_request:lease-1',
      type: 'ceo_request',
      ref: 'lease-1',
      occurredAt: new Date().toISOString(),
      stateVersion: 0
    })
    const [claim] = claimManagerEvents(store, projectId, ['ceo_request:lease-1'], 'mgr_ceo_lease-1')
    expect(claim).toBeTruthy()
    store.db
      .prepare("UPDATE manager_events SET lease_expires_at = ? WHERE event_id = ?")
      .run(new Date(Date.now() - 1000).toISOString(), 'ceo_request:lease-1')
    expect(managerTurnLeaseHeld(store, projectId, 'mgr_ceo_lease-1')).toBe(false)

    let calls = 0
    const runner = createManagerTurnRunner({
      store,
      dataDir: dir,
      cliRunnerOverride: (async () => {
        calls += 1
        return { data: { reply: 'should-not-run' }, modelUsed: 'test-model' }
      }) as unknown as typeof runStructuredCli
    })
    const { result } = await runner.run({
      projectId,
      text: '排队后的请求',
      binding: { ...BINDING, runtimeId: 'cli_codex' },
      turnId: 'mgr_ceo_lease-1'
    })
    expect(result.error?.reason).toMatch(/MANAGER_LEASE_STALE/)
    expect(calls).toBe(0)
    expect(
      store.listAuditLogs(projectId, 20).some((log) => log.action === 'manager.lease_stale_skip_model')
    ).toBe(true)
    expect(getManagerEvent(store, 'ceo_request:lease-1')?.status).toBe('processing')
  })
})
