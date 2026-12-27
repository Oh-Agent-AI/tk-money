import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentCapabilitySnapshot } from '../../shared/agent-capabilities'
import {
  createAgentDriverCapabilitySnapshot,
  createAgentCapabilitySnapshot,
  resolveAgentCapability
} from '../../shared/agent-capabilities'
import type { AgentSession, Task } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import { CODEX_WORKSPACE_ADAPTER_VERSION } from '../../shared/runtime-adapter-capability'
import { CODEX_APP_SERVER_SESSION_ADAPTER_VERSION } from '../agent-session/legacy/codex-app-server-session'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import type { AgentDriverEvent, DshPermissionDecision, DshPermissionRequest } from '../agent-session/driver-events'
import { AgentSessionService } from '../agent-session/service'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { AdeStore } from '../db/store'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'

const tempDirs: string[] = []
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor：条件在超时前未满足')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function askPermission(
  driver: FakeDriver,
  request: DshPermissionRequest
): Promise<DshPermissionDecision> {
  return Promise.resolve(driver.driverOptions.onPermission!(request))
}

interface FakeBehavior {
  capabilityPassport?: AgentCapabilitySnapshot
  supportsTurnCancel?: boolean
  prompt?: (context: {
    text: string
    options: AgentPromptOptions
    emit: (event: AgentDriverEvent) => void
  }) => Promise<AgentPromptResult>
}

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel: boolean
  readonly capabilityPassport?: AgentCapabilitySnapshot
  readonly promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly behavior: FakeBehavior
  ) {
    this.supportsTurnCancel = behavior.supportsTurnCancel !== false
    if (behavior.capabilityPassport) this.capabilityPassport = behavior.capabilityPassport
  }

  get sessionId(): string {
    return 'native-rel-03'
  }

  get isClosed(): boolean {
    return this.closed
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: null }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.promptCalls.push({ text, options })
    const emit = (event: AgentDriverEvent): void => {
      this.driverOptions.onEvent?.(event)
      options.onEvent?.(event)
    }
    if (this.behavior.prompt) return this.behavior.prompt({ text, options, emit })
    emit({ type: 'text', text: 'ok:' + text })
    emit({ type: 'turn-end', stopReason: 'end_turn' })
    return { stopReason: 'end_turn', text: 'ok:' + text }
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

interface Fixture {
  dir: string
  workDir: string
  store: AdeStore
  service: AgentSessionService
  projectId: string
  drivers: FakeDriver[]
}

function setup(behavior: FakeBehavior = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'rel-03-authz-'))
  tempDirs.push(dir)
  const workDir = join(dir, 'work')
  mkdirSync(workDir, { recursive: true })
  const store = new AdeStore(':memory:')
  store.updateAppSettings({ agentAutoName: false })
  const drivers: FakeDriver[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => {
      const driver = new FakeDriver(driverOptions, behavior)
      drivers.push(driver)
      return driver
    }
  })
  let disposed = false
  cleanups.push(() => {
    if (disposed) return
    disposed = true
    service.closeAll()
    store.close()
  })
  const project = store.createProject({
    name: 'REL-03 授权测试',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500,
    projectDir: workDir
  })
  return { dir, workDir, store, service, projectId: project.id, drivers }
}

function createWorkspaceTask(fx: Fixture): Task {
  return fx.store.createTask({
    projectId: fx.projectId,
    title: '统一授权任务',
    description: 'REL-03 集成验证',
    agentRole: 'coordinator',
    taskType: 'general',
    execution: {
      ...genericDocumentExecution([]),
      runtimeMode: 'workspace',
      runtimeId: 'cli_codex'
    }
  })
}

function allowOptions() {
  return [
    { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny once', kind: 'reject_once' }
  ]
}

function permissionRequest(
  requestId: number,
  extra: Partial<DshPermissionRequest> = {}
): DshPermissionRequest {
  return {
    requestId,
    sessionId: 'native-rel-03',
    title: '工具调用',
    options: allowOptions(),
    ...extra
  }
}

function authorizationAudits(fx: Fixture) {
  return fx.store.listAuditLogs(fx.projectId, 200).filter((log) => log.eventType === 'execution_authorization')
}

describe('REL-03 unified authorization across panel / bot / task_run', () => {
  it('routes unknown driver permission requests from all surfaces to the same approval path instead of cancelling by purpose/surface', async () => {
    const fx = setup()
    const panel = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', runtimeId: 'cli_codex' })
    const panelDriver = fx.drivers[0]
    const bot = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', runtimeId: 'cli_codex', surface: 'bot' })
    const botDriver = fx.drivers[1]
    const task = createWorkspaceTask(fx)
    const run = fx.store.createAgentRun({
      taskId: task.id,
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      modelUsed: null,
      triggeredBy: 'test',
      status: 'running',
      inputVersion: 'input-1'
    })
    const taskSession = await fx.service.openForRun({
      runId: run.id,
      inputVersion: 'input-1',
      configurationFingerprint: 'fp-1',
      workDir: fx.workDir
    })
    const taskDriver = fx.drivers[2]

    const cases: Array<{ session: AgentSession; driver: FakeDriver; requestId: number }> = [
      { session: panel, driver: panelDriver, requestId: 11 },
      { session: bot, driver: botDriver, requestId: 12 },
      { session: taskSession, driver: taskDriver, requestId: 13 }
    ]
    for (const item of cases) {
      expect(item.driver.driverOptions.onPermission).toBeTypeOf('function')
      let settled = false
      const pending = askPermission(item.driver, permissionRequest(item.requestId))
      void pending.then(() => { settled = true })
      await Promise.resolve()
      expect(settled).toBe(false)
      expect(fx.service.answerPermission(item.session.id, item.requestId, 'allow')).toBe(true)
      await expect(pending).resolves.toEqual({ decision: 'allow', optionId: 'allow' })
      const types = fx.service.listEvents(item.session.id).map((event) => event.type)
      expect(types).toContain('permission')
      expect(types).toContain('permission-answer')
    }
    const audits = authorizationAudits(fx)
    expect(audits.filter((log) => log.decision === 'needs_you')).toHaveLength(3)
  })

  it('auto-allows file.read inside the host-bound workspace for panel and bot and denies path escapes with audit', async () => {
    const fx = setup()
    const panel = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', runtimeId: 'cli_codex' })
    const panelDriver = fx.drivers[0]
    const insidePath = join(fx.workDir, 'docs', 'a.md')
    const allowed = await panelDriver.driverOptions.onPermission!(
      permissionRequest(21, { binding: { action: 'file.read', paths: [insidePath] } })
    )
    expect(allowed).toEqual({ decision: 'allow', optionId: 'allow' })
    const panelAnswers = fx.service
      .listEvents(panel.id)
      .filter((event) => event.type === 'permission-answer')
      .map((event) => event.payload)
    expect(panelAnswers.at(-1)).toMatchObject({ optionId: 'allow' })

    const escapedPath = join(fx.workDir, '..', 'secret.txt')
    const denied = await panelDriver.driverOptions.onPermission!(
      permissionRequest(22, { binding: { action: 'file.read', paths: [escapedPath] } })
    )
    expect(denied).toBeNull()
    const answers = fx.service
      .listEvents(panel.id)
      .filter((event) => event.type === 'permission-answer')
      .map((event) => event.payload)
    expect(answers.at(-1)).toMatchObject({ optionId: null })
    const audits = authorizationAudits(fx)
    expect(audits.some((log) => log.decision === 'allowed' && log.metadataJson.includes('file.read'))).toBe(true)
    expect(audits.some((log) => log.decision === 'blocked' && log.reason?.includes('路径越出当前授权范围'))).toBe(true)

    const bot = await fx.service.open({
      projectId: fx.projectId,
      agentRole: 'research',
      runtimeId: 'cli_codex',
      surface: 'bot'
    })
    const botDriver = fx.drivers[1]
    const botWorkDir = join(fx.dir, 'agent-sessions', bot.id)
    const botAllowed = await botDriver.driverOptions.onPermission!(
      permissionRequest(23, { binding: { action: 'file.read', paths: [join(botWorkDir, 'note.txt')] } })
    )
    expect(botAllowed).toEqual({ decision: 'allow', optionId: 'allow' })
  })

  it('keeps file.write behind approval until the host-verified capability passport covers the adapterVersion', async () => {
    const unverified = setup()
    const panel = await unverified.service.open({ projectId: unverified.projectId, agentRole: 'coordinator', runtimeId: 'cli_codex' })
    const driver = unverified.drivers[0]
    let settled = false
    const pending = askPermission(
      driver,
      permissionRequest(31, { binding: { action: 'file.write', paths: [join(unverified.workDir, 'out.md')] } })
    )
    void pending.then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(
      authorizationAudits(unverified).some(
        (log) => log.decision === 'needs_you' && log.metadataJson.includes('capability_unverified')
      )
    ).toBe(true)
    expect(unverified.service.answerPermission(panel.id, 31, 'allow')).toBe(true)
    await expect(pending).resolves.toEqual({ decision: 'allow', optionId: 'allow' })

    const matchingPassport = createAgentDriverCapabilitySnapshot({
      runtimeId: 'cli_codex',
      adapterVersion: CODEX_WORKSPACE_ADAPTER_VERSION,
      claims: [{ key: 'tools.workspace', state: 'unverified' }]
    })
    const verified = setup({ capabilityPassport: matchingPassport })
    seedVerifiedCodexObservation(verified.store)
    const verifiedSession = await verified.service.open({
      projectId: verified.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex'
    })
    const effective = verified.service.getEffectiveCapabilityPassport(verifiedSession.id)
    expect(resolveAgentCapability(effective, 'tools.workspace').verified).toBe(true)
    const autoAllowed = await verified.drivers[0].driverOptions.onPermission!(
      permissionRequest(32, { binding: { action: 'file.write', paths: [join(verified.workDir, 'out.md')] } })
    )
    expect(autoAllowed).toEqual({ decision: 'allow', optionId: 'allow' })

    // The HC-16 cli-runner record must not be borrowed by the app-server session adapter.
    const appServerPassport = createAgentDriverCapabilitySnapshot({
      runtimeId: 'cli_codex',
      adapterVersion: CODEX_APP_SERVER_SESSION_ADAPTER_VERSION,
      claims: [{ key: 'tools.workspace', state: 'unverified' }]
    })
    const notBorrowed = setup({ capabilityPassport: appServerPassport })
    seedVerifiedCodexObservation(notBorrowed.store)
    const appServerSession = await notBorrowed.service.open({
      projectId: notBorrowed.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex'
    })
    expect(
      resolveAgentCapability(notBorrowed.service.getEffectiveCapabilityPassport(appServerSession.id), 'tools.workspace').verified
    ).toBe(false)
    let stillPending = false
    const notBorrowedPending = askPermission(
      notBorrowed.drivers[0],
      permissionRequest(33, { binding: { action: 'file.write', paths: [join(notBorrowed.workDir, 'out.md')] } })
    )
    void notBorrowedPending.then(() => { stillPending = true })
    await Promise.resolve()
    expect(notBorrowedPending).toBeInstanceOf(Promise)
    expect(stillPending).toBe(false)
    expect(notBorrowed.service.answerPermission(appServerSession.id, 33, null)).toBe(true)
    await expect(notBorrowedPending).resolves.toBeNull()
  })

  it('allows task_run file.read inside its run workDir and denies after the run is cancelled, with audit', async () => {
    const fx = setup()
    const task = createWorkspaceTask(fx)
    const run = fx.store.createAgentRun({
      taskId: task.id,
      projectId: fx.projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      modelUsed: null,
      triggeredBy: 'test',
      status: 'running',
      inputVersion: 'input-1'
    })
    const session = await fx.service.openForRun({
      runId: run.id,
      inputVersion: 'input-1',
      configurationFingerprint: 'fp-1',
      workDir: fx.workDir
    })
    const driver = fx.drivers[0]
    const inside = await driver.driverOptions.onPermission!(
      permissionRequest(41, { binding: { action: 'file.read', paths: [join(fx.workDir, 'report.md')] } })
    )
    expect(inside).toEqual({ decision: 'allow', optionId: 'allow' })

    fx.store.updateAgentRun(run.id, { status: 'cancelled' })
    const denied = await driver.driverOptions.onPermission!(
      permissionRequest(42, { binding: { action: 'file.read', paths: [join(fx.workDir, 'report.md')] } })
    )
    expect(denied).toBeNull()
    const audits = authorizationAudits(fx)
    expect(audits.some((log) => log.decision === 'blocked' && log.reason?.includes('已结束'))).toBe(true)
    expect(fx.service.listEvents(session.id).some((event) => event.type === 'permission-answer')).toBe(true)
  })

  it('rejects a driver passport whose runtimeId differs from the session runtime and marks the session failed', async () => {
    const wrongRuntimePassport = createAgentDriverCapabilitySnapshot({
      runtimeId: 'cli_dsh',
      adapterVersion: 'dsh-acp-session/v1',
      claims: [{ key: 'tools.workspace', state: 'unverified' }]
    })
    const fx = setup({ capabilityPassport: wrongRuntimePassport })
    await expect(
      fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', runtimeId: 'cli_codex' })
    ).rejects.toThrow('不一致')
    expect(fx.drivers[0].isClosed).toBe(true)
    const sessions = fx.store.listAgentSessions(fx.projectId)
    expect(sessions[0]?.status).toBe('failed')
  })

  it('respects a passport declaring cancel.turn unsupported instead of pretending cancellation succeeded', async () => {
    const unsupportedCancel = createAgentCapabilitySnapshot({
      runtimeId: 'cli_codex',
      adapterVersion: 'codex-app-server-session/v1',
      claims: [{ key: 'cancel.turn', state: 'unsupported' }]
    })
    let releasePrompt!: () => void
    const fx = setup({
      capabilityPassport: unsupportedCancel,
      prompt: async () => {
        await new Promise<void>((resolve) => { releasePrompt = resolve })
        return { stopReason: 'end_turn', text: 'done' }
      }
    })
    const session = await fx.service.open({ projectId: fx.projectId, agentRole: 'coordinator', runtimeId: 'cli_codex' })
    const sending = fx.service.send(session.id, '长任务')
    await waitFor(() => fx.drivers[0]?.promptCalls.length === 1)
    expect(fx.service.cancelTurn(session.id)).toBe(false)
    releasePrompt()
    await expect(sending).resolves.toMatchObject({ stopReason: 'end_turn' })
  })
})
