import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CodexAppServerSession
} from '../agent-session/legacy/codex-app-server-session'
import type { AgentDriverEvent, DshPermissionDecision, DshPermissionRequest } from '../agent-session/driver-events'
import type { AgentPromptOptions, AgentPromptResult, HostMcpAttachState } from '../agent-session/session-handle'
import { mustHoldResourcesForRunStop, type AgentStopResult } from '../agent-session/stop-result'
import { loadAgentInteractionLock, verifyLockFileIntegrity, AgentInteractionProcessManager } from '../agent-interaction/process-manager'
import { AgentInteractionSessionDriver, AgentInteractionSessionHub } from '../agent-interaction/session-driver'
import { BackendSelector } from '../agent-interaction/backend-selector'
import {
  canDisplaySafeStopped,
  type AgentInteractionStopState
} from '../../shared/agent-interaction-contracts'
import { readAttachedEngineFailure } from '../../shared/engine-failure'
import { genericDocumentExecution } from '../../shared/execution'
import type { TaskExecution } from '../../shared/contracts'
import type { AcpMcpHttpServer } from '../runtime/dsh-acp-client'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam } from '../db/team-collaboration'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import { resolveRuntimeForTaskLike, resolveTaskRuntime } from '../members/task-runtime'
import { resolveMemberRuntimeForMember } from '../members/runtime-resolver'
import { seedPassedMemberDeliveryTest } from './helpers/member-delivery-fixtures'
import {
  countMethod,
  createSharedFakeCodex,
  extractMcpTokenFromThreadConfig,
  readFakeLog,
  updateFakeCodexConfig,
  type SharedFakeCodexConfig
} from './helpers/shared-fake-codex-app-server'

type BackendId = 'legacy' | 'agent-interaction-ts'
const BACKENDS: BackendId[] = ['legacy', 'agent-interaction-ts']
const MCP_SERVER_NAME = 'tk-money-ade'

function findRepoRoot(): string {
  let cur = process.cwd()
  for (let i = 0; i < 5; i += 1) {
    if (existsSync(join(cur, 'packaging', 'agent-interaction-lock.json'))) return cur
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return process.cwd()
}

function resolveLockedSidecarEntry(): string | null {
  const repoRoot = findRepoRoot()
  const lock = loadAgentInteractionLock(join(repoRoot, 'packaging', 'agent-interaction-lock.json'))
  const expected = lock.artifacts[lock.entryFile]
  if (!expected) return null

  const candidates: string[] = []
  if (process.env.TK_MONEY_AGENT_INTERACTION_TS_ENTRY) {
    candidates.push(process.env.TK_MONEY_AGENT_INTERACTION_TS_ENTRY)
  }
  let dir = repoRoot
  for (let i = 0; i < 4; i += 1) {
    candidates.push(join(dir, 'agent-interaction-engine', 'ts', 'dist', lock.entryFile))
    dir = dirname(dir)
  }
  candidates.push(join(repoRoot, 'resources', 'agent-interaction', lock.entryFile))

  for (const candidate of candidates) {
    try {
      verifyLockFileIntegrity(candidate, expected)
      return candidate
    } catch { /* not staged or hash mismatch; try next candidate */ }
  }
  return null
}

const LOCKED_SIDECAR_ENTRY = resolveLockedSidecarEntry()

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop()!
    try { rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch { /* ignore */ }
  }
})

function newCaseDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'ac13-h5-'))
  tempDirs.push(d)
  return d
}

function makeHostMcpServer(token: string): AcpMcpHttpServer {
  return {
    type: 'http',
    name: MCP_SERVER_NAME,
    url: 'http://127.0.0.1:4545/mcp',
    headers: [{ name: 'Authorization', value: `Bearer ${token}` }]
  }
}

interface HarnessInit {
  dir?: string
  mcpToken?: string
  withMcp?: boolean
  expectedTools?: string[]
  hostMcpSettleTimeoutMs?: number
  requireHostMcpReady?: boolean
  resumeSessionId?: string | null
  modelOverride?: string | null
  generation?: string
  hostSessionId?: string
  fakeConfig?: SharedFakeCodexConfig
  onPermission?: (req: DshPermissionRequest) => Promise<DshPermissionDecision> | DshPermissionDecision
  onEvent?: (event: AgentDriverEvent) => void
}

interface SessionHarness {
  backend: BackendId
  dir: string
  start(): Promise<string>
  nativeSessionId(): string
  resumedNativeSession(): boolean
  hostMcpStatus(): HostMcpAttachState | null
  prompt(text: string, options?: AgentPromptOptions): Promise<AgentPromptResult>
  getStopDiagnostic(): AgentStopResult | null
  lastCancelStopState(): AgentInteractionStopState
  closeSession(): Promise<{ confirmed: boolean; protocolStopState: AgentInteractionStopState }>
  promptRequiringToolsGate(text: string): Promise<{ blockedBeforeDispatch: boolean }>
  readHostDiagnosticLog(): string
  isResultUnknownError(err: unknown): boolean
  dispose(): Promise<void>
}

async function createHarness(backend: BackendId, init: HarnessInit = {}): Promise<SessionHarness> {
  const dir = init.dir ?? newCaseDir()
  const scriptPath = existsSync(join(dir, 'fake-codex.cjs'))
    ? join(dir, 'fake-codex.cjs')
    : createSharedFakeCodex(dir, init.fakeConfig ?? {})
  if (init.fakeConfig && existsSync(join(dir, 'config.json'))) {
    updateFakeCodexConfig(dir, init.fakeConfig)
  }
  const workDir = join(dir, 'work')
  rmSync(workDir, { recursive: true, force: true })
  const { mkdirSync } = await import('node:fs')
  mkdirSync(workDir, { recursive: true })

  const hostMcpServer = init.withMcp === false ? null : makeHostMcpServer(init.mcpToken ?? 'token-initial-1')
  const generation = init.generation ?? 'g1'

  if (backend === 'legacy') {
    const logPath = join(dir, 'legacy-session.log')
    const events: AgentDriverEvent[] = []
    const handle = new CodexAppServerSession({
      workDir,
      logPath,
      ...(init.modelOverride ? { modelOverride: init.modelOverride } : {}),
      ...(init.resumeSessionId ? { resumeSessionId: init.resumeSessionId } : {}),
      sessionPersistence: 'persistent',
      hostMcpServer,
      ...(init.hostMcpSettleTimeoutMs !== undefined ? { hostMcpSettleTimeoutMs: init.hostMcpSettleTimeoutMs } : {}),
      commandOverride: { executable: process.execPath, prefixArgs: [scriptPath], resolvedPath: scriptPath },
      onEvent: (ev) => { events.push(ev); init.onEvent?.(ev) },
      ...(init.onPermission ? { onPermission: init.onPermission } : {})
    })
    return {
      backend,
      dir,
      async start() {
        const r = await handle.start()
        return r.sessionId
      },
      nativeSessionId: () => handle.sessionId,
      resumedNativeSession: () => handle.resumedNativeSession === true,
      hostMcpStatus: () => handle.hostMcpStatus ?? null,
      prompt: (text, options) => handle.prompt(text, options),
      getStopDiagnostic: () => handle.getStopDiagnostic(),
      lastCancelStopState: () => {
        const diag = handle.getStopDiagnostic()
        if (!diag) return 'unknown'
        if (!diag.confirmed) return diag.outcome === 'cancelled' ? 'requested' : 'unknown'
        return diag.outcome === 'cancelled' ? 'turn_ended' : 'process_exited'
      },
      async closeSession() {
        const res = await handle.stopOwnedProcess({ timeoutMs: 5_000 })
        const protocolStopState: AgentInteractionStopState = res.confirmed && (res.descendants === 'isolated' || res.descendants === 'released')
          ? 'tree_cleared'
          : res.confirmed
            ? 'process_exited'
            : 'unknown'
        return { confirmed: res.confirmed, protocolStopState }
      },
      async promptRequiringToolsGate(text) {
        const before = countMethod(dir, 'turn/start')
        // service.ts §3611/§3448 的门控：只有 hostMcpStatus === 'ready' 才挂载工具发送；未 ready 走信封回退不挂工具
        if (handle.hostMcpStatus !== 'ready') {
          return { blockedBeforeDispatch: countMethod(dir, 'turn/start') === before }
        }
        await handle.prompt(text, { timeoutMs: 5_000 })
        return { blockedBeforeDispatch: false }
      },
      readHostDiagnosticLog: () => (existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''),
      isResultUnknownError: (err) => {
        const attached = readAttachedEngineFailure(err)
        return attached?.kind === 'result_unknown' || attached?.kind === 'engine_unavailable'
      },
      async dispose() {
        handle.close()
        await handle.waitForExit(4_000).catch(() => undefined)
      }
    }
  }

  if (!LOCKED_SIDECAR_ENTRY) throw new Error('locked agent-interaction-ts bundle not available')
  const lock = loadAgentInteractionLock(join(findRepoRoot(), 'packaging', 'agent-interaction-lock.json'))
  const pm = new AgentInteractionProcessManager({
    entryPath: LOCKED_SIDECAR_ENTRY,
    enforceHashForEntryPath: true,
    codexExecutable: scriptPath,
    allowEnvOverride: false,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' },
    startupTimeoutMs: 15_000,
    shutdownTimeoutMs: 4_000
  })
  await pm.start()

  const bridgedEvents: string[] = []
  const hub = new AgentInteractionSessionHub(pm.client, {
    onLiveEvent: (e) => bridgedEvents.push(JSON.stringify(e)),
    onDurableEvent: (e) => bridgedEvents.push(JSON.stringify(e))
  })
  void lock
  const driver = new AgentInteractionSessionDriver({
    client: pm.client,
    hostSessionId: init.hostSessionId ?? `sess_${randomUUID().slice(0, 8)}`,
    generation,
    workDir,
    sessionPersistence: 'persistent',
    ...(init.modelOverride ? { modelOverride: init.modelOverride } : {}),
    ...(init.resumeSessionId ? { resumeSessionId: init.resumeSessionId } : {}),
    hostMcpServer,
    ...(init.hostMcpSettleTimeoutMs !== undefined ? { hostMcpSettleTimeoutMs: init.hostMcpSettleTimeoutMs } : {}),
    ...(init.expectedTools ? { expectedTools: init.expectedTools } : {}),
    requireHostMcpReady: init.requireHostMcpReady ?? false,
    ...(init.onPermission ? { onPermission: init.onPermission } : {}),
    ...(init.onEvent ? { onEvent: init.onEvent } : {})
  }, hub)

  return {
    backend,
    dir,
    async start() {
      const r = await driver.start()
      return r.sessionId
    },
    nativeSessionId: () => driver.sessionId,
    resumedNativeSession: () => driver.resumedNativeSession,
    hostMcpStatus: () => driver.hostMcpStatus ?? null,
    prompt: (text, options) => driver.prompt(text, options),
    getStopDiagnostic: () => driver.getStopDiagnostic(),
    lastCancelStopState: () => driver.lastStopReceiptState ?? 'unknown',
    async closeSession() {
      const res = await driver.closeSession({ timeoutMs: 6_000 })
      return { confirmed: res.confirmed, protocolStopState: driver.lastStopReceiptState ?? 'unknown' }
    },
    async promptRequiringToolsGate(text) {
      const before = countMethod(dir, 'turn/start')
      try {
        await pm.client.sendSession({
          sessionId: driver.protocolSessionId,
          generation: driver.generation,
          attemptId: `gate_${randomUUID().slice(0, 6)}`,
          idempotencyKey: `gate_${randomUUID().slice(0, 6)}`,
          text,
          requireHostMcpReady: true
        }, 10_000)
        return { blockedBeforeDispatch: false }
      } catch {
        return { blockedBeforeDispatch: countMethod(dir, 'turn/start') === before }
      }
    },
    readHostDiagnosticLog: () => `${pm.getStderrTail()}\n${bridgedEvents.join('\n')}`,
    isResultUnknownError: (err) => readAttachedEngineFailure(err)?.kind === 'result_unknown',
    async dispose() {
      await driver.closeSession({ timeoutMs: 4_000 }).catch(() => undefined)
      await pm.stop()
    }
  }
}

async function waitUntil(cond: () => boolean, timeoutMs = 5_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`waitUntil timed out: ${label}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

describe.each(BACKENDS)('AC-13 / H5 cross-backend conformance on %s', (backend) => {
  it('H5-1 取消时机：发送前已取消绝不派发 turn/start；已发送则按协议 cancel 并跟踪回执', async (ctx) => {
    if (backend === 'agent-interaction-ts' && !LOCKED_SIDECAR_ENTRY) return ctx.skip()
    const h = await createHarness(backend)
    try {
      await h.start()
      const pre = new AbortController()
      pre.abort()
      await expect(h.prompt('[hang] pre-cancelled', { signal: pre.signal, attemptId: 'att_pre' })).rejects.toThrow()
      await new Promise((r) => setTimeout(r, 120))
      expect(countMethod(h.dir, 'turn/start')).toBe(0)

      const inflight = new AbortController()
      const p = h.prompt('[hang] in-flight', { signal: inflight.signal, attemptId: 'att_inflight' })
      const assertion = expect(p).rejects.toThrow()
      await waitUntil(() => countMethod(h.dir, 'turn/start') >= 1, 5_000, 'turn/start dispatched')
      inflight.abort()
      await assertion
      await waitUntil(() => countMethod(h.dir, 'turn/interrupt') >= 1, 5_000, 'turn/interrupt sent')
      expect(countMethod(h.dir, 'turn/interrupt')).toBeGreaterThanOrEqual(1)
    } finally {
      await h.dispose()
    }
  }, 30_000)

  it('H5-2 回合隔离：旧 turn / 迟到事件不结束也不污染新回合正文与状态', async (ctx) => {
    if (backend === 'agent-interaction-ts' && !LOCKED_SIDECAR_ENTRY) return ctx.skip()
    const streamedTexts: string[] = []
    const h = await createHarness(backend, {
      onEvent: (ev) => { if (ev.type === 'text') streamedTexts.push(ev.text) }
    })
    try {
      await h.start()
      const result = await h.prompt('[late-turn] current-payload', { attemptId: 'att_current_1', timeoutMs: 15_000 })
      expect(result.stopReason).toBe('end_turn')
      expect(result.text).toContain('CURRENT:')
      expect(result.text).not.toContain('STALE_')
      expect(result.text).not.toContain('POISON')
      expect(streamedTexts.join('')).not.toContain('STALE_')
    } finally {
      await h.dispose()
    }
  }, 30_000)

  it('H5-3 会话恢复：区分实际续接与新建（非仅凭 ID），续接/重建都重签 MCP 令牌且不落明文日志', async (ctx) => {
    if (backend === 'agent-interaction-ts' && !LOCKED_SIDECAR_ENTRY) return ctx.skip()
    const sharedDir = newCaseDir()
    const tokenA = 'tok-session-A-111111'
    const tokenB = 'tok-session-B-222222'
    const tokenC = 'tok-session-C-333333'

    const a = await createHarness(backend, { dir: sharedDir, mcpToken: tokenA, hostSessionId: 'sess_resume_a' })
    let nativeId1 = ''
    try {
      nativeId1 = await a.start()
      expect(nativeId1).toBeTruthy()
      expect(a.resumedNativeSession()).toBe(false)
    } finally {
      await a.dispose()
    }

    // 正常续接：实际 thread/resume 成功
    const b = await createHarness(backend, { dir: sharedDir, mcpToken: tokenB, resumeSessionId: nativeId1, hostSessionId: 'sess_resume_b' })
    try {
      const nativeIdB = await b.start()
      expect(b.resumedNativeSession()).toBe(true)
      expect(b.nativeSessionId()).toBe(nativeId1)
      expect(nativeIdB).toBe(nativeId1)
    } finally {
      await b.dispose()
    }

    const resumes = readFakeLog(sharedDir).filter((e) => e.kind === 'req' && e.method === 'thread/resume')
    expect(resumes.length).toBeGreaterThanOrEqual(1)
    const lastResumeToken = extractMcpTokenFromThreadConfig(resumes[resumes.length - 1]!.params)
    expect(lastResumeToken).toBe(tokenB)

    // 原线程失效：新建（recreated），不得伪报 resumed，也不得把旧 nativeSessionId 当新会话记忆连续
    updateFakeCodexConfig(sharedDir, { resumeFail: true })
    const c = await createHarness(backend, { dir: sharedDir, mcpToken: tokenC, resumeSessionId: nativeId1, hostSessionId: 'sess_resume_c' })
    try {
      const nativeIdC = await c.start()
      expect(c.resumedNativeSession()).toBe(false)
      expect(nativeIdC).toBeTruthy()
      expect(nativeIdC).not.toBe(nativeId1)
    } finally {
      await c.dispose()
    }

    const starts = readFakeLog(sharedDir).filter((e) => e.kind === 'req' && e.method === 'thread/start')
    const lastStartToken = extractMcpTokenFromThreadConfig(starts[starts.length - 1]!.params)
    expect(lastStartToken).toBe(tokenC)

    // 令牌不能出现在宿主会话日志或桥后事件流中
    for (const leaked of [tokenA, tokenB, tokenC]) {
      expect(c.readHostDiagnosticLog()).not.toContain(leaked)
    }
  }, 45_000)

  it('H5-4 MCP 握手就绪：按真实工具发现结果判定就绪并处理通知时序竞争；未就绪不得挂工具提示', async (ctx) => {
    if (backend === 'agent-interaction-ts' && !LOCKED_SIDECAR_ENTRY) return ctx.skip()
    // 场景 1：前两次 list 仍 starting/空工具 + 先收到 starting 通知，随后通知与 list 就绪竞争，最终必须真实 ready
    const hReady = await createHarness(backend, {
      withMcp: true,
      fakeConfig: { mcpEmptyPolls: 2, mcpReadyDelayMs: 120 },
      hostMcpSettleTimeoutMs: 6_000,
      expectedTools: ['probe_tool']
    })
    try {
      await hReady.start()
      expect(hReady.hostMcpStatus()).toBe('ready')
      expect(countMethod(hReady.dir, 'turn/start')).toBe(0)
    } finally {
      await hReady.dispose()
    }

    // 场景 2：工具始终未就绪且超时预算很短 → 状态保持 pending 不谎报 ready；工具依赖提示在派发前被门禁挡住
    const hPending = await createHarness(backend, {
      withMcp: true,
      fakeConfig: { mcpNeverReady: true },
      hostMcpSettleTimeoutMs: 500,
      expectedTools: ['probe_tool']
    })
    try {
      await hPending.start()
      expect(hPending.hostMcpStatus()).toBe('pending')
      const gate = await hPending.promptRequiringToolsGate('needs host MCP tools')
      expect(gate.blockedBeforeDispatch).toBe(true)
    } finally {
      await hPending.dispose()
    }
  }, 40_000)

  it('H5-5 错误分类：结构化终态/结构化错误码优先于 stderr 横幅噪音（quota、model_unavailable）', async (ctx) => {
    if (backend === 'agent-interaction-ts' && !LOCKED_SIDECAR_ENTRY) return ctx.skip()
    const h1 = await createHarness(backend)
    try {
      await h1.start()
      let quotaErr: unknown
      try {
        await h1.prompt('[quota-fail] trigger', { timeoutMs: 10_000 })
      } catch (err) { quotaErr = err }
      expect(quotaErr).toBeInstanceOf(Error)
      expect(readAttachedEngineFailure(quotaErr)?.kind).toBe('quota_exhausted')
    } finally {
      await h1.dispose()
    }

    const h2 = await createHarness(backend)
    try {
      await h2.start()
      let modelErr: unknown
      try {
        await h2.prompt('[turn-start-rpc-model-error] trigger', { timeoutMs: 10_000 })
      } catch (err) { modelErr = err }
      expect(modelErr).toBeInstanceOf(Error)
      expect(readAttachedEngineFailure(modelErr)?.kind).toBe('model_unavailable')
    } finally {
      await h2.dispose()
    }
  }, 30_000)

  it('H5-6 结果未知与权限边界：崩溃后不自动重发副作用请求、不改模型指定；审批故障 fail-closed 不越权限', async (ctx) => {
    if (backend === 'agent-interaction-ts' && !LOCKED_SIDECAR_ENTRY) return ctx.skip()
    const dir = newCaseDir()
    const h1 = await createHarness(backend, { dir, modelOverride: 'gpt-configured-model' })
    try {
      await h1.start()
      let crashErr: unknown
      try {
        await h1.prompt('[engine-crash-mid-turn] side effect payload', { timeoutMs: 10_000 })
      } catch (err) { crashErr = err }
      expect(crashErr).toBeInstanceOf(Error)

      // 请求确实到达引擎一次；崩溃后绝不自动重发，也不换模型
      await new Promise((r) => setTimeout(r, 350))
      const starts = readFakeLog(dir).filter((e) => e.kind === 'req' && e.method === 'turn/start')
      expect(starts).toHaveLength(1)
      expect(starts[0]!.params?.model).toBe('gpt-configured-model')
      if (backend === 'agent-interaction-ts') {
        expect(h1.isResultUnknownError(crashErr)).toBe(true)
      }

      const selector = new BackendSelector({ runtimeBackends: { cli_codex: backend === 'legacy' ? 'legacy' : 'agent-interaction-ts' } })
      selector.selectBackendForDispatch({
        sessionKey: 's-crash',
        runtimeId: 'cli_codex',
        versions: { protocolVersion: 'agent-interaction/v1', coreVersion: '0.2.3', adapterVersion: '0.2.3' }
      })
      selector.recordDispatch('s-crash')
      const plan = selector.planAfterDispatchError('s-crash', crashErr)
      expect(plan.allowAutomaticResend).toBe(false)
      expect(plan.allowBackendSwitch).toBe(false)
    } finally {
      await h1.dispose()
    }

    // 权限边界：审批回调抛错必须 fail-closed 拒绝，而不是默认放行
    const h2 = await createHarness(backend, {
      onPermission: async () => { throw new Error('authorization store unavailable') }
    })
    try {
      await h2.start()
      const res = await h2.prompt('[approval] sensitive action', { timeoutMs: 15_000 })
      expect(res.text).toBe('DECLINED_OK')
      const decisions = readFakeLog(h2.dir).filter((e) => e.kind === 'approval-decision')
      expect(decisions).toHaveLength(1)
      expect(decisions[0]!.accepted).toBe(false)
    } finally {
      await h2.dispose()
    }
  }, 45_000)

  it('H5-7 日志与诊断脱敏：错误消息、附加失败事实与宿主日志均不含 Bearer/API Key/Cookie/token 原文', async (ctx) => {
    if (backend === 'agent-interaction-ts' && !LOCKED_SIDECAR_ENTRY) return ctx.skip()
    const h = await createHarness(backend, { fakeConfig: { stderrBannerSecret: 'sk-stderrsecret1234567890' } })
    try {
      await h.start()
      let err: unknown
      try {
        await h.prompt('[quota-fail] secret redaction check', { timeoutMs: 10_000 })
      } catch (e) { err = e }
      expect(err).toBeInstanceOf(Error)
      const errorObj = err as Error
      const attached = readAttachedEngineFailure(err)
      const surfaces = [errorObj.message, JSON.stringify(attached ?? null), h.readHostDiagnosticLog()]
      for (const secret of ['sk-live-abcdef1234567890', 'cookie-secret-999', 'rt-secret-777', 'sk-stderrsecret1234567890']) {
        for (const surface of surfaces) {
          expect(surface, `secret leaked in diagnostic surface: ${secret}`).not.toContain(secret)
        }
      }
      expect(errorObj.message.length).toBeLessThan(2_000)
    } finally {
      await h.dispose()
    }
  }, 30_000)

  it('H5-8 预检与派工同源：计划预检、任务选择、会话派发/恢复共用同一 Runtime 解析规则，且不受 backend 切换影响', async (ctx) => {
    if (backend === 'agent-interaction-ts' && !LOCKED_SIDECAR_ENTRY) return ctx.skip()
    const prevDisable = process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY
    process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY = '1'
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({
        name: 'AC-13 同源项目',
        category: 'SaaS',
        businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
      })
      seedPassedMemberDeliveryTest(store, 'cli_codex')
      ensureDefaultTeam(store, project.id)
      const memberId = inviteTeamMember(store, {
        projectId: project.id,
        displayName: '文案写手',
        role: 'creative',
        responsibility: '撰写文案',
        runtimeId: 'cli_codex'
      }).memberId
      store.db
        .prepare('UPDATE team_member_runtime_prefs SET runtime_id = ?, model_override = NULL, effort = NULL WHERE project_id = ? AND member_id = ?')
        .run('cli_codex', project.id, memberId)

      const execution = { ...genericDocumentExecution([]), runtimeId: 'cli_codex' } as TaskExecution
      const task = store.createTask({
        projectId: project.id,
        title: 'G14 同源验证任务',
        taskType: 'content',
        agentRole: 'creative',
        assignee: '文案写手',
        assigneeMemberId: memberId,
        execution
      })

      const preflight = resolveRuntimeForTaskLike(store, {
        id: task.id,
        projectId: project.id,
        agentRole: task.agentRole,
        execution: task.execution,
        assigneeMemberId: memberId
      })
      const selection = resolveTaskRuntime(store, task)
      const recovery = resolveMemberRuntimeForMember(store, { projectId: project.id, memberId })

      expect(selection.runtimeId).toBe(preflight.runtimeId)
      expect(recovery.runtimeId).toBe(preflight.runtimeId)
      expect(preflight.runtimeId).toBe('cli_codex')

      // 选择 legacy 或 sidecar backend 都不会改变成员/任务解析出的 Runtime，也不越界选择非本引擎
      const selector = new BackendSelector(backend === 'agent-interaction-ts' ? { runtimeBackends: { cli_codex: 'agent-interaction-ts' } } : {})
      expect(selector.selectBackend({ runtimeId: preflight.runtimeId })).toBe(backend)
      const afterChoice = resolveTaskRuntime(store, task)
      expect(afterChoice.runtimeId).toBe(preflight.runtimeId)

      // 另一个角色默认引擎不同时，成员偏好/任务显式仍优先且预检与执行一致
      const explicitOverride = resolveRuntimeForTaskLike(store, {
        id: task.id,
        projectId: project.id,
        agentRole: task.agentRole,
        execution: { ...execution, runtimeId: 'cli_claude' },
        assigneeMemberId: memberId
      })
      expect(explicitOverride.runtimeId).toBe('cli_claude')
      expect(resolveMemberRuntimeForMember(store, { projectId: project.id, memberId, taskExplicit: { runtimeId: 'cli_claude' } }).runtimeId).toBe('cli_claude')
    } finally {
      store.close()
      if (prevDisable === undefined) delete process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY
      else process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY = prevDisable
    }
  }, 20_000)

  it('H5-9 停止判决：未确认停止绝不显示已安全停止也不释放资源；只有 tree_cleared 级才允许安全停止展示', async (ctx) => {
    if (backend === 'agent-interaction-ts' && !LOCKED_SIDECAR_ENTRY) return ctx.skip()
    // 纯协议状态机约束（两边共用同一展示判定函数）
    expect(canDisplaySafeStopped('tree_cleared')).toBe(true)
    for (const st of ['requested', 'turn_ended', 'process_exited', 'unknown'] as const) {
      expect(canDisplaySafeStopped(st)).toBe(false)
    }

    // 场景 1：引擎不回 interrupt 确认 → 根回合停止未确认，诊断 confirmed=false，必须阻断资源释放/重派
    const dir = newCaseDir()
    createSharedFakeCodex(dir, { interruptNeverAck: true })
    const h1 = await createHarness(backend, { dir })
    try {
      await h1.start()
      const controller = new AbortController()
      const p = h1.prompt('[hang] never ack interrupt', { signal: controller.signal, timeoutMs: 10_000 })
      const assertion = expect(p).rejects.toThrow()
      await waitUntil(() => countMethod(dir, 'turn/start') >= 1, 5_000, 'turn started')
      controller.abort()
      await assertion
      await waitUntil(() => countMethod(dir, 'turn/interrupt') >= 1, 5_000, 'interrupt sent')

      const diag = h1.getStopDiagnostic()
      expect(diag).not.toBeNull()
      expect(diag!.confirmed).toBe(false)
      expect(mustHoldResourcesForRunStop({ ...diag!, inFlight: 'pending' })).toBe(true)
      expect(canDisplaySafeStopped(h1.lastCancelStopState())).toBe(false)
    } finally {
      await h1.dispose()
    }

    // 场景 2：正常关闭回收会话/进程树后，display 映射严格遵循 confirmed 与 tree_cleared 一致性
    const h2 = await createHarness(backend)
    try {
      await h2.start()
      const closed = await h2.closeSession()
      if (closed.protocolStopState === 'tree_cleared') {
        expect(closed.confirmed).toBe(true)
        expect(canDisplaySafeStopped(closed.protocolStopState)).toBe(true)
      } else {
        expect(canDisplaySafeStopped(closed.protocolStopState)).toBe(false)
      }
    } finally {
      await h2.dispose()
    }
  }, 45_000)
})

describe('AC-13 environment check', () => {
  it('locates the lock-verified agent-interaction-ts bundle in this checkout environment', () => {
    expect(LOCKED_SIDECAR_ENTRY).toBeTruthy()
    expect(LOCKED_SIDECAR_ENTRY!).toContain('agent-interaction-ts-0.6.4.cjs')
  })
})
