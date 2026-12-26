import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { genericDocumentExecution } from '../../shared/execution'
import type { TaskExecution } from '../../shared/contracts'
import type { runStructuredCli, StructuredCliResult } from '../runtime/cli-runner'
import { validateTaskBeforeExecution } from '../coordinator/plan-validation'
import { AdeStore } from '../db/store'
import {
  browserSourceOriginsAuthorizedFor,
  grantBrowserSourceAuthorization,
  revokeBrowserSourceAuthorization
} from '../db/browser-source-authorizations'
import { ensureDefaultTeam, initializeTeamProject } from '../db/team-collaboration'
import { assignTeamMemberTask, inviteTeamMember } from '../db/team-member-lifecycle'
import { setAgentSessionMemberBinding } from '../db/team-contexts'
import { createMemberProfileRepository } from '../members/member-profile-repository'
import { buildChildSessionContext, getSessionLineage, recordChildSessionLineage } from '../db/session-lineage'
import { claimManagerEvents, enqueueManagerEvent } from '../db/manager-events'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { runWithTurnId } from '../bot/turn-audience'
import { seedPassedMemberDeliveryTest } from './helpers/member-delivery-fixtures'

function seedManagerTurn(store: AdeStore, projectId: string, turnId: string): void {
  const eventId = `seed:${turnId}`
  enqueueManagerEvent(store, projectId, {
    eventId,
    type: 'ceo_request',
    ref: turnId,
    occurredAt: new Date().toISOString(),
    stateVersion: 0
  })
  claimManagerEvents(store, projectId, [eventId], turnId)
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'v15-d-integration-'))
  dirs.push(dir)
  const store = new AdeStore(join(dir, 'store.sqlite'), join(dir, 'data'))
  const projectDir = join(dir, 'project')
  const projectId = store.createProject({ name: 'D 集成验收', category: '玩具', projectDir }).id
  const team = ensureDefaultTeam(store, projectId)
  seedPassedMemberDeliveryTest(store, 'cli_codex')
  seedPassedMemberDeliveryTest(store, 'cli_dsh')
  initializeTeamProject(store, projectId)
  const memberId = inviteTeamMember(store, {
    projectId, displayName: '执行成员', role: 'research', runtimeId: 'cli_codex', separateIdentity: true
  }).memberId
  store.db.prepare('UPDATE team_members SET runtime_binding_ref = NULL WHERE id = ?').run(memberId)
  store.setRuntimeBinding({ projectId, agentRole: 'research', runtimeId: 'cli_dsh', modelOverride: 'role-model' })
  createMemberProfileRepository(store).saveRuntimePreference({
    projectId, memberId, runtimeId: 'cli_codex', modelOverride: 'member-child-model', effort: 'high'
  })

  return { store, dir, projectDir, projectId, memberId, userId: team.user.id }
}

function browserExecution(): TaskExecution {
  return {
    ...genericDocumentExecution([]),
    runtimeMode: 'workspace',
    browserResearch: { allowedOrigins: ['https://example.com'] }
  } as TaskExecution
}

function textRunner(body: string): typeof runStructuredCli {
  return async (req) => {
    const data = req.zodSchema.parse({ summary: '已写好正文', body })
    return { data, rawOutput: body, modelUsed: 'fake-model', durationMs: 5 } as StructuredCliResult<typeof data>
  }
}

describe('PC-11 / PC-25 / PC-26 子会话实际委派与门禁', () => {
  it('PC-11：子任务用成员自己的 Runtime 与既有契约执行，提示词只带宿主裁剪上下文', async () => {
    const { store, dir, projectId, memberId } = setup()
    try {
      const parent = store.createAgentSession({ projectId, agentRole: 'research', runtimeId: 'cli_codex', surface: 'panel' })
      setAgentSessionMemberBinding(store, parent.id, memberId, 'default')
      store.appendAgentSessionEvent(parent.id, 'text', { text: 'PARENT_PRIVATE_NATIVE_HISTORY_MARKER' })
      const execution = genericDocumentExecution([])
      const task = store.createTask({ projectId, title: '子任务标题', agentRole: 'research', execution })
      assignTeamMemberTask(store, { projectId, taskId: task.id, memberId })
      let captured: { runtimeId: string; modelOverride?: string | null; prompt: string } | null = null
      const result = await runTaskExecutor({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: join(dir, 'runs'),
        taskId: task.id,
        parentSessionId: parent.id,
        cliRunnerOverride: async (req) => {
          captured = { runtimeId: req.runtimeId, modelOverride: req.modelOverride, prompt: req.prompt }
          return textRunner('子任务完成')(req)
        }
      })
      expect(result.run.status).toBe('succeeded')
      expect(captured).toMatchObject({ runtimeId: 'cli_codex', modelOverride: 'member-child-model' })
      expect(captured!.prompt).toContain('【子会话宿主上下文】')
      expect(captured!.prompt).toContain('子任务标题')
      expect(captured!.prompt).not.toContain('PARENT_PRIVATE_NATIVE_HISTORY_MARKER')
      expect(captured!.prompt).not.toContain(parent.nativeSessionId ?? 'never-parent-native')
      expect(store.getTask(task.id)?.execution?.expectedOutputs.map((output) => output.key)).toEqual(['delivery'])
    } finally {
      store.close()
    }
  })

  it('生产执行入口在 Manager 回合内自动带上父回合，不依赖调用方自报', async () => {
    const { store, dir, projectId, memberId } = setup()
    try {
      seedManagerTurn(store, projectId, 'turn-host-prod')
      const execution = genericDocumentExecution([])
      const task = store.createTask({ projectId, title: '宿主回合委派', agentRole: 'research', execution })
      assignTeamMemberTask(store, { projectId, taskId: task.id, memberId })
      let prompt = ''
      const result = await runWithTurnId(projectId, 'turn-host-prod', () => runTaskExecutor({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: join(dir, 'runs-host'),
        taskId: task.id,
        cliRunnerOverride: async (req) => {
          prompt = req.prompt
          return textRunner('宿主回合完成')(req)
        }
      }))
      expect(result.run.status).toBe('succeeded')
      expect(prompt).toContain('【子会话宿主上下文】')
      expect(prompt).toContain('turn-host-prod')
    } finally {
      store.close()
    }
  })

  it('PC-25 / PC-26：子任务不继承父任务浏览器授权；授权撤销后再次执行被阻断且零模型调用', async () => {
    const { store, projectId, agentId } = (() => {
      const fixture = setup()
      const agentId = fixture.memberId
      return { ...fixture, agentId }
    })()
    try {
      const parentTask = store.createTask({
        projectId, title: '父浏览器任务', agentRole: 'research', execution: browserExecution()
      })
      const childTask = store.createTask({
        projectId, title: '子浏览器任务', agentRole: 'research', execution: browserExecution()
      })
      assignTeamMemberTask(store, { projectId, taskId: childTask.id, memberId: agentId })
      const parent = store.createAgentSession({ projectId, agentRole: 'research', runtimeId: 'cli_codex', surface: 'panel' })
      setAgentSessionMemberBinding(store, parent.id, agentId, 'default')
      const auth = grantBrowserSourceAuthorization(store, {
        projectId,
        taskId: parentTask.id,
        origins: ['https://example.com'],
        purpose: '只读来源'
      })
      expect(browserSourceOriginsAuthorizedFor(store, projectId, { taskId: parentTask.id }).has('https://example.com')).toBe(true)
      expect(browserSourceOriginsAuthorizedFor(store, projectId, { taskId: childTask.id }).has('https://example.com')).toBe(false)
      expect(validateTaskBeforeExecution(store, childTask).some((issue) =>
        JSON.stringify(issue).includes('BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER')
      )).toBe(true)
      expect(buildChildSessionContext(store, { projectId, taskId: childTask.id, parentSessionId: parent.id }).browserSourceOrigins).toEqual([])

      let calls = 0
      const inherited = await runTaskExecutor({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: '/tmp/unused-child-browser-runs',
        taskId: childTask.id,
        parentSessionId: parent.id,
        cliRunnerOverride: (async () => {
          calls += 1
          throw new Error('MUST_NOT_RUN_MODEL')
        }) as unknown as typeof runStructuredCli
      })
      expect(inherited.run.status).toBe('failed')
      expect(inherited.run.errorMessage).toContain('BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER')
      expect(calls).toBe(0)

      revokeBrowserSourceAuthorization(store, {
        projectId, authorizationId: auth.id, expectedRevision: auth.revision, revokedBy: 'ceo'
      })
      expect(browserSourceOriginsAuthorizedFor(store, projectId, { taskId: parentTask.id }).size).toBe(0)
      const refused = await runTaskExecutor({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: '/tmp/unused-child-browser-runs-revoked',
        taskId: childTask.id,
        parentSessionId: parent.id,
        cliRunnerOverride: (async () => {
          calls += 1
          throw new Error('MUST_NOT_RUN_MODEL')
        }) as unknown as typeof runStructuredCli
      })
      expect(refused.run.status).toBe('failed')
      expect(refused.run.errorMessage).toContain('BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER')
      expect(refused.task.status).toBe('needs_you')
      expect(calls).toBe(0)
      expect(validateTaskBeforeExecution(store, childTask).some((issue) =>
        JSON.stringify(issue).includes('BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER')
      )).toBe(true)
    } finally {
      store.close()
    }
  })

  it('recordChildSessionLineage 对独立父级只记录不授权执行', () => {
    const { store, projectId, memberId } = setup()
    try {
      const parent = store.createAgentSession({ projectId, agentRole: 'research', runtimeId: 'cli_codex' })
      setAgentSessionMemberBinding(store, parent.id, memberId, 'default')
      const child = store.createAgentSession({ projectId, agentRole: 'research', runtimeId: 'cli_codex', purpose: 'task_run' })
      recordChildSessionLineage(store, { projectId, childSessionId: child.id, parentSessionId: parent.id })
      expect(() => recordChildSessionLineage(store, {
        projectId,
        childSessionId: store.createAgentSession({ projectId, agentRole: 'research', runtimeId: 'cli_codex', purpose: 'task_run' }).id,
        parentTurnId: 'turn-does-not-exist'
      })).toThrow(/CHILD_PARENT_TURN_MISSING/)
      seedManagerTurn(store, projectId, 'turn-real-lineage')
      const hosted = store.createAgentSession({ projectId, agentRole: 'research', runtimeId: 'cli_codex', purpose: 'task_run' })
      recordChildSessionLineage(store, { projectId, childSessionId: hosted.id, parentTurnId: 'turn-real-lineage' })
      expect(getSessionLineage(store, hosted.id)?.parentRef).toBe('turn-real-lineage')
      const envelope = buildChildSessionContext(store, {
        projectId, taskId: store.createTask({ projectId, title: '任务', agentRole: 'research', execution: genericDocumentExecution([]) }).id,
        parentSessionId: parent.id
      })
      expect(envelope.canExecute).toBe(false)
      expect(envelope.requiresHostAuthorization).toBe(true)
    } finally {
      store.close()
    }
  })
})
