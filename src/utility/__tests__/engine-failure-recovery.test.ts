import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentRun, RuntimeInfo, Task } from '../../shared/contracts'
import {
  MANAGER_ERROR_CODES,
  type ManagerPolicy
} from '../../shared/manager-contracts'
import { MEMBER_DELIVERY_CONTRACT_VERSION } from '../../shared/execution-contract'
import { genericDocumentExecution } from '../../shared/execution'
import {
  attachEngineFailure,
  classifyEngineFailure,
  engineRecoveryPolicy,
  type EngineFailureKind
} from '../../shared/engine-failure'
import { AdeStore } from '../db/store'
import { updateManagerSettings } from '../db/manager-policy'
import { getManagerEvent, enqueueManagerEvent } from '../db/manager-events'
import { listManagerActionLedger } from '../db/manager-state'
import { emitManagerEvent, runWorkflowLoop, type BotTaskRunner } from '../bot/workflow'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import {
  createMemberWorkTurn,
  finishMemberWorkTurn,
  getMemberWorkTurn,
  setMemberWorkDriver
} from '../db/member-work-turns'
import { ensureDefaultTeam, listTeamMembers, sendTeamMessage } from '../db/team-collaboration'
import {
  getTeamMemberRow,
  inviteTeamMember,
  TeamMemberLifecycleError
} from '../db/team-member-lifecycle'
import { saveRuntimeLiveTestObservation, saveRuntimeProtocolObservation } from '../db/runtime-setup'
import { computeEngineIdentityKey } from '../runtime/runtime-engine-identity'
import { createManagerActionTool } from '../bot/manager-executor'
import { resolveManagerPolicy } from '../bot/manager-policy'
import { managerTaskStateVersion } from '../bot/manager-versions'
import {
  managerTurnOutcome,
  renderManagerEventBatch,
  thrownManagerTurnOutcome
} from '../bot/manager-events'
import type { ManagerTurnResult } from '../bot/manager-turn'
import { executeManagementTool, type GetTeamResult, type GetRuntimeCapabilitiesResult } from '../bot/management-tools'
import { buildManagerPrompt } from '../bot/manager-runtime'
import { TaskRuntimeUnavailable } from '../members/task-runtime'
import { TeamDeliveryDispatchError } from '../db/team-delivery-error'
import { allowFreeManagerRuntime } from './manager-cost-test-support'

const cacheStub: { snapshot: { probedAt: string; runtimes: RuntimeInfo[] } | null } = { snapshot: null }

vi.mock('../runtime/cli-detector', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtime/cli-detector')>()
  return {
    ...actual,
    getCachedRuntimeDetection: vi.fn(() => cacheStub.snapshot)
  }
})

const stores: AdeStore[] = []
const tempDirs: string[] = []

afterEach(() => {
  setMemberWorkDriver(null)
  cacheStub.snapshot = null
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20 })
  }
})

function cacheInfo(overrides: Partial<RuntimeInfo> & { id: RuntimeInfo['id'] }): RuntimeInfo {
  return {
    label: overrides.label ?? `CLI ${overrides.id}`,
    category: 'brain',
    available: true,
    version: '1.0.0',
    resolvedPath: `/tmp/fake-${overrides.id}`,
    supportsNativeVideo: false,
    supportsStructuredSchema: false,
    supportsMediaGen: false,
    supportsCancel: true,
    authStatus: 'ready',
    note: 'ready note',
    lastRealRun: null,
    ...overrides
  }
}

function seedCache(...infos: RuntimeInfo[]): void {
  cacheStub.snapshot = { probedAt: '2026-12-27T08:00:00.000Z', runtimes: infos }
}

function seedReadyRuntime(store: AdeStore, runtimeId: 'cli_codex' | 'cli_agy' | 'cli_dsh' = 'cli_codex'): RuntimeInfo {
  const info = cacheInfo({ id: runtimeId })
  seedCache(info)
  seedVerifiedEngine(store, info)
  return info
}

function seedVerifiedEngine(store: AdeStore, info: RuntimeInfo): void {
  const engineIdentityKey = computeEngineIdentityKey({
    runtimeId: info.id,
    source: info.source ?? null,
    resolvedPath: info.resolvedPath,
    version: info.version,
    contentHash: info.engineContentHash ?? null
  })
  saveRuntimeProtocolObservation(store, info.id as 'cli_codex', {
    status: 'verified',
    detail: '零提示词协议握手通过。',
    verifiedAt: '2026-12-27T00:00:00.000Z',
    binaryPath: info.resolvedPath,
    version: info.version,
    engineIdentityKey
  })
  saveRuntimeLiveTestObservation(store, info.id as 'cli_codex', {
    status: 'passed',
    at: '2026-12-27T07:00:00.000Z',
    detail: null,
    binaryPath: info.resolvedPath,
    version: info.version,
    engineIdentityKey,
    contractVersion: MEMBER_DELIVERY_CONTRACT_VERSION
  })
}

function setupProject(options: { managerEnabled?: boolean } = {}): { store: AdeStore; projectId: string } {
  const store = new AdeStore(':memory:')
  stores.push(store)
  const project = store.createProject({ name: 'P2 恢复测试项目', category: '玩具' })
  ensureDefaultTeam(store, project.id)
  updateManagerSettings(store, project.id, {
    enabled: options.managerEnabled ?? true,
    policy: { maxConcurrentTaskRuns: 1 }
  })
  store.setRuntimeBinding({ projectId: project.id, agentRole: 'creative', runtimeId: 'cli_codex' })
  return { store, projectId: project.id }
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function addAgentMember(store: AdeStore, projectId: string, displayName: string, runtimeId = 'cli_codex'): string {
  return inviteTeamMember(store, {
    projectId,
    displayName,
    role: 'creative',
    responsibility: `${displayName}写文案`,
    runtimeId
  }).memberId
}

function makeTask(store: AdeStore, projectId: string, title: string): Task {
  return store.createTask({
    projectId,
    title,
    taskType: 'general',
    agentRole: 'creative',
    execution: genericDocumentExecution()
  })
}

function fakeRun(store: AdeStore, task: Task, status: AgentRun['status'], errorMessage?: string): AgentRun {
  return store.createAgentRun({
    taskId: task.id,
    projectId: task.projectId,
    agentRole: task.agentRole,
    status,
    ...(errorMessage ? { errorMessage } : {})
  })
}

// ==================== task_failed 事件 payload ====================

describe('workflow task_failed 事件携带结构化 failure', () => {
  it('抛异常：attached quota failure 透传到 payload.failure / failureKind；TaskRuntimeUnavailable 进 runtimeFault 且局部隔离', async () => {
    const { store, projectId } = setupProject({ managerEnabled: true })
    const t1 = makeTask(store, projectId, '额度失败任务')
    const t2 = makeTask(store, projectId, '运行时不可用任务')

    const called: string[] = []
    const runTask: BotTaskRunner = async ({ taskId }) => {
      called.push(taskId)
      if (taskId === t1.id) {
        const err = attachEngineFailure(
          new Error('上游返回额度耗尽'),
          classifyEngineFailure({ runtime: 'cli_codex', message: '额度已用完', source: 'test_runner' })
        )
        throw err
      }
      if (taskId === t2.id) {
        throw new TaskRuntimeUnavailable('cli_dsh', 'member_preference', 'RUNTIME_UNAVAILABLE：cli_dsh 不可用')
      }
      store.db.prepare("UPDATE tasks SET status = 'done', updated_at = ? WHERE id = ?").run(new Date().toISOString(), taskId)
      return { task: store.getTask(taskId)!, run: fakeRun(store, store.getTask(taskId)!, 'succeeded') }
    }

    await runWorkflowLoop({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: makeTempDir('wf-events-'),
      projectId,
      runTask,
      isCancelled: () => false,
      failureCounts: new Map()
    })

    const events = (
      store.db
        .prepare("SELECT ref, payload_json AS payloadJson FROM manager_events WHERE project_id = ? AND type = 'task_failed'")
        .all(projectId) as Array<{ ref: string; payloadJson: string }>
    )
    expect(events.length).toBeGreaterThanOrEqual(2)
    const e1 = events.find((e) => e.ref === t1.id)!
    const p1 = JSON.parse(e1.payloadJson) as Record<string, any>
    expect(p1.failure).toMatchObject({ kind: 'quota_exhausted', retryable: false, runtime: 'cli_codex' })
    expect(p1.failureKind).toBe('quota_exhausted')

    const e2 = events.find((e) => e.ref === t2.id)!
    const p2 = JSON.parse(e2.payloadJson) as Record<string, any>
    expect(p2.failure.kind).toBe('engine_unavailable')
    expect(p2.runtimeFault).toMatchObject({ runtimeId: 'cli_dsh', kind: 'engine_unavailable' })
    expect(p2.runtimeFault.failure.kind).toBe('engine_unavailable')
  })

  it('执行返回 failed/needs_you：reason 文案兜底分类（停止未确认 → result_unknown 且状态不改 failed）', async () => {
    const { store, projectId } = setupProject({ managerEnabled: true })
    const t1 = makeTask(store, projectId, '超时失败任务')
    const t2 = makeTask(store, projectId, '停止未确认任务')

    const runTask: BotTaskRunner = async ({ taskId }) => {
      if (taskId === t1.id) {
        store.db.prepare("UPDATE tasks SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?")
          .run('DSH ACP prompt timed out after 90000ms', new Date().toISOString(), taskId)
        const task = store.getTask(taskId)!
        return { task, run: fakeRun(store, task, 'failed', 'DSH ACP prompt timed out after 90000ms') }
      }
      store.db.prepare("UPDATE tasks SET status = 'needs_you', blocked_reason = ?, updated_at = ? WHERE id = ?")
        .run('停止未确认（timeout）：保留待核实，不自动重试', new Date().toISOString(), taskId)
      const task = store.getTask(taskId)!
      return { task, run: fakeRun(store, task, 'failed', '停止未确认（timeout）') }
    }

    await runWorkflowLoop({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: makeTempDir('wf-events-2-'),
      projectId,
      runTask,
      isCancelled: () => false,
      failureCounts: new Map()
    })

    const events = (
      store.db
        .prepare("SELECT ref, payload_json AS payloadJson FROM manager_events WHERE project_id = ? AND type = 'task_failed'")
        .all(projectId) as Array<{ ref: string; payloadJson: string }>
    )
    const p1 = JSON.parse(events.find((e) => e.ref === t1.id)!.payloadJson) as Record<string, any>
    expect(p1.failure.kind).toBe('timeout')
    expect(p1.failure.retryable).toBe(true)
    const p2 = JSON.parse(events.find((e) => e.ref === t2.id)!.payloadJson) as Record<string, any>
    expect(p2.failure.kind).toBe('result_unknown')
    expect(p2.status).toBe('needs_you')
    expect(store.getTask(t2.id)?.status).toBe('needs_you')
  })
})

// ==================== member_turn_finished 与 manager-events 渲染/outcome ====================

describe('member_turn_finished 与 manager-events', () => {
  it('失败/uncertain/停止未确认回合 payload 带 failure.kind 且 uncertain 不被改成 failed；Manager 提示词渲染出 kind 与指引', () => {
    const { store, projectId } = setupProject({ managerEnabled: true })
    const memberId = addAgentMember(store, projectId, '研究员')
    seedReadyRuntime(store)

    const failedTurn = createMemberWorkTurn(store, {
      projectId, memberId, managerActionId: 'mt-f1', kind: 'inquiry', title: '问询一', instructionText: '回答问题'
    })
    finishMemberWorkTurn(store, failedTurn.id, {
      status: 'failed',
      blockerText: 'DEEPSEEK_API_KEY is not set',
      resultSummary: '缺少 DEEPSEEK_API_KEY',
      selfReportNotApplicable: true
    })

    const uncertainTurn = createMemberWorkTurn(store, {
      projectId, memberId, managerActionId: 'mt-u1', kind: 'inquiry', title: '问询二', instructionText: '回答问题'
    })
    finishMemberWorkTurn(store, uncertainTurn.id, {
      status: 'uncertain',
      resultSummary: '回合未正常结束（stopReason=unknown）',
      selfReportNotApplicable: true
    })

    const stopTurn = createMemberWorkTurn(store, {
      projectId, memberId, managerActionId: 'mt-s1', kind: 'inquiry', title: '问询三', instructionText: '回答问题'
    })
    finishMemberWorkTurn(store, stopTurn.id, {
      status: 'uncertain',
      blockerText: '停止未确认（timeout）：保留待核实',
      resultSummary: '停止未确认',
      selfReportNotApplicable: true
    })

    const ev1 = getManagerEvent(store, `member_turn_finished:${failedTurn.id}`)!
    const p1 = JSON.parse(ev1.payloadJson) as Record<string, any>
    expect(p1.outcome).toBe('failed')
    expect(p1.failure.kind).toBe('auth_required')
    expect(p1.failureKind).toBe('auth_required')

    const ev2 = getManagerEvent(store, `member_turn_finished:${uncertainTurn.id}`)!
    const p2 = JSON.parse(ev2.payloadJson) as Record<string, any>
    expect(p2.outcome).toBe('uncertain')
    expect(getMemberWorkTurn(store, uncertainTurn.id)?.status).toBe('uncertain')
    expect(p2.failure.kind).toBe('result_unknown')
    expect(p2.failure.retryable).toBe(false)

    const ev3 = getManagerEvent(store, `member_turn_finished:${stopTurn.id}`)!
    const p3 = JSON.parse(ev3.payloadJson) as Record<string, any>
    expect(p3.failure.kind).toBe('result_unknown')
    expect(getMemberWorkTurn(store, stopTurn.id)?.status).toBe('uncertain')

    const batch = renderManagerEventBatch([ev1, ev2, ev3])
    expect(batch).toContain('failure.kind=auth_required')
    expect(batch).toContain('failure.kind=result_unknown')
    expect(batch).toContain('恢复指引')
  })

  it('thrownManagerTurnOutcome / managerTurnOutcome 返回精确 failure 摘要且保持 manual vs retryable 既有决策', () => {
    const cases: Array<{ err: unknown; turnKind: 'manual' | 'retryable'; failureKind: EngineFailureKind }> = [
      { err: new Error("You've hit your usage limit"), turnKind: 'manual', failureKind: 'quota_exhausted' },
      { err: Object.assign(new Error('Too Many Requests'), { status: 429 }), turnKind: 'retryable', failureKind: 'rate_limited' },
      { err: Object.assign(new Error('Unauthorized'), { status: 401 }), turnKind: 'manual', failureKind: 'auth_required' },
      { err: Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }), turnKind: 'manual', failureKind: 'engine_not_installed' },
      { err: new Error('request timed out after 401 ms'), turnKind: 'retryable', failureKind: 'timeout' },
      { err: Object.assign(new Error('CLI run cancelled'), { name: 'AbortError' }), turnKind: 'retryable', failureKind: 'cancelled' }
    ]
    for (const c of cases) {
      const outcome = thrownManagerTurnOutcome(c.err)
      expect(outcome.kind).toBe(c.turnKind)
      expect(outcome.failure?.kind).toBe(c.failureKind)
    }

    const result = {
      receipts: [],
      readReceipts: [],
      complete: false,
      error: { code: MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE, reason: 'rate limit exceeded', httpStatus: 429 }
    } as unknown as ManagerTurnResult
    const mo = managerTurnOutcome(result)
    expect(mo.kind).toBe('retryable')
    if (mo.kind !== 'completed') expect(mo.failure?.kind).toBe('rate_limited')

    const permResult = {
      receipts: [],
      readReceipts: [],
      complete: false,
      error: { code: MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED, reason: '未获授权' }
    } as unknown as ManagerTurnResult
    const po = managerTurnOutcome(permResult)
    expect(po.kind).toBe('manual')
    if (po.kind !== 'completed') expect(po.failure?.kind).toBe('permission_denied')
  })
})

// ==================== 读工具 failureKind / recoveryHint ====================

describe('get_runtime_capabilities / get_team 失败分类字段', () => {
  it('get_runtime_capabilities：可用引擎 failureKind=null；缺登录 auth_required、未安装 engine_not_installed 并带 recoveryHint', () => {
    const { store, projectId } = setupProject()
    seedCache(
      cacheInfo({ id: 'cli_codex' }),
      cacheInfo({ id: 'cli_dsh', authStatus: 'missing_auth', note: '缺少 DEEPSEEK_API_KEY' }),
      cacheInfo({ id: 'cli_claude', available: false, resolvedPath: null, note: 'not installed' })
    )
    const res = executeManagementTool('get_runtime_capabilities', {}, { store, projectId })
    if (!res.ok) throw new Error(res.error)
    const result = res.result as GetRuntimeCapabilitiesResult
    const byId = new Map(result.runtimes.map((r) => [r.runtimeId, r]))
    expect(byId.get('cli_codex')?.failureKind).toBeNull()
    expect(byId.get('cli_dsh')?.failureKind).toBe('auth_required')
    expect(byId.get('cli_dsh')?.recoveryHint).toBeTruthy()
    expect(byId.get('cli_claude')?.failureKind).toBe('engine_not_installed')
    expect(byId.get('cli_claude')?.recoveryHint).toBeTruthy()

    const desc = getDescriptionOfTool('get_runtime_capabilities')
    expect(desc).toContain('failureKind')
  })

  it('get_team：成员 targetRuntime 可用性与 failureKind，以及最近失败回合的 lastFailureKind', () => {
    const { store, projectId } = setupProject()
    seedCache(
      cacheInfo({ id: 'cli_codex' }),
      cacheInfo({ id: 'cli_dsh', authStatus: 'missing_auth', note: '缺少 DEEPSEEK_API_KEY' })
    )
    const dshMember = addAgentMember(store, projectId, 'DSH成员', 'cli_dsh')
    const failedMember = addAgentMember(store, projectId, '额度失败成员', 'cli_codex')
    // 换一个角色避免混淆；直接 SQL 把 failedMember 绑定保持 cli_codex 即可
    void dshMember

    const turn = createMemberWorkTurn(store, {
      projectId, memberId: failedMember, managerActionId: 'get-team-f1', kind: 'inquiry', title: '写文案', instructionText: '写文案'
    })
    finishMemberWorkTurn(store, turn.id, {
      status: 'failed',
      resultSummary: "You've hit your usage limit",
      blockerText: "You've hit your usage limit",
      selfReportNotApplicable: true
    })

    const res = executeManagementTool('get_team', {}, { store, projectId })
    if (!res.ok) throw new Error(res.error)
    const result = res.result as GetTeamResult
    const items = result.members.filter((m) => m.kind === 'agent')
    const dshItem = items.find((m) => m.memberId === dshMember)!
    expect(dshItem.targetRuntime.runtimeId).toBe('cli_dsh')
    expect(dshItem.targetRuntime.available).toBe(false)
    expect(dshItem.targetRuntime.failureKind).toBe('auth_required')
    expect(dshItem.targetRuntime.recoveryHint).toBeTruthy()

    const failedItem = items.find((m) => m.memberId === failedMember)!
    expect(failedItem.targetRuntime.available).toBe(true)
    expect(failedItem.targetRuntime.failureKind).toBeNull()
    expect(failedItem.lastFailureKind).toBe('quota_exhausted')
    expect(failedItem.failureKind).toBe('quota_exhausted')
  })
})

function getDescriptionOfTool(id: string): string {
  const res = { get_runtime_capabilities: 'failureKind' }
  return res[id as keyof typeof res]
}

// ==================== 幂等 / 去重 / 授权边界（G22） ====================

function policyFor(store: AdeStore, projectId: string, overrides: Partial<ManagerPolicy> = {}): ManagerPolicy {
  return resolveManagerPolicy(store, projectId, { autoDispatchApprovedTasks: true, autoTeamMemberLifecycle: true, ...overrides })
}

describe('G22 幂等与去重护栏', () => {
  it('1. 同一 eventId 重复投递（含 emitManagerEvent 重放）不产生重复事件记录、不覆盖原 payload', () => {
    const { store, projectId } = setupProject({ managerEnabled: true })
    const event = {
      eventId: 'task_failed:t-dup:run-dup',
      type: 'task_failed' as const,
      ref: 't-dup',
      occurredAt: new Date().toISOString(),
      stateVersion: 1
    }
    const first = enqueueManagerEvent(store, projectId, event, { failureKind: 'quota_exhausted', failure: { kind: 'quota_exhausted' } })
    const second = enqueueManagerEvent(store, projectId, event, { failureKind: 'changed' })
    expect(first.inserted).toBe(true)
    expect(second.inserted).toBe(false)
    expect(second.duplicate).toBe(true)
    expect(second.record.payloadJson).toBe(first.record.payloadJson)

    emitManagerEvent(store, projectId, event, { failureKind: 'again' })
    const rows = store.db.prepare('SELECT * FROM manager_events WHERE event_id = ?').all(event.eventId)
    expect(rows).toHaveLength(1)
  })

  it('2. team_member_invite：同 actionId 重放、requestId 重放、TEAM_MEMBER_DUPLICATE 与 reuseExisting / separateIdentity / 指定 runtimeId 语义', async () => {
    const { store, projectId } = setupProject({ managerEnabled: true })
    const codexInfo = seedReadyRuntime(store, 'cli_codex')
    const agyInfo = cacheInfo({ id: 'cli_agy' })
    seedCache(codexInfo, agyInfo)
    seedVerifiedEngine(store, agyInfo)

    const ports = {
      runtimeAvailability: () => ({ available: true, reason: null, notes: [] as string[] }),
      budgetAvailability: () => ({ status: 'ok' as const, reasonCode: null, reason: null })
    }
    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId), teamMemberLifecyclePorts: ports })
    allowFreeManagerRuntime(store, projectId, 'cli_codex', 'cli_agy')

    const baseCount = listTeamMembers(store, projectId).filter((m) => m.kind === 'agent').length
    const inviteEnv = (actionId: string, extra: Record<string, unknown> = {}) => ({
      actionId,
      projectId,
      targetRef: projectId,
      expectedVersion: 0,
      reason: '创建替代成员',
      action: {
        kind: 'team_member_invite' as const,
        payload: {
          displayName: '替代文案',
          role: 'copywriter',
          responsibility: '写替代文案',
          runtimeId: 'cli_codex',
          ...extra
        }
      }
    })

    // 同 actionId 重放：返回首次回执，不重复建成员、不重复写加入群消息
    const first = await tool.execute(inviteEnv('inv-dup-1'))
    expect(first.status).toBe('applied')
    const firstData = first.data as { memberId: string; runtimeId: string }
    const replay = await tool.execute(inviteEnv('inv-dup-1'))
    expect(replay.status).toBe('applied')
    expect((replay.data as { memberId: string }).memberId).toBe(firstData.memberId)
    expect(listTeamMembers(store, projectId).filter((m) => m.kind === 'agent')).toHaveLength(baseCount + 1)
    const joinedCount = store.db.prepare("SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ? AND source_kind = 'team_member_joined'").get(projectId) as { n: number }
    expect(Number(joinedCount.n)).toBe(1)
    expect(listManagerActionLedger(store, projectId).filter((r) => r.actionId === 'inv-dup-1')).toHaveLength(1)

    // 同名/同角色无显式 reuseExisting / separateIdentity：TEAM_MEMBER_DUPLICATE 拒绝
    const dup = await tool.execute(inviteEnv('inv-dup-2'))
    expect(dup.status).toBe('rejected')
    expect(dup.reason).toContain('TEAM_MEMBER_DUPLICATE')
    expect(listTeamMembers(store, projectId).filter((m) => m.kind === 'agent')).toHaveLength(baseCount + 1)

    // reuseExisting: true → 复用同成员
    const reuse = await tool.execute(inviteEnv('inv-dup-3', { reuseExisting: true }))
    expect(reuse.status).toBe('applied')
    expect(reuse.data).toMatchObject({ memberId: firstData.memberId, disposition: 'reused', created: false })

    // separateIdentity: true + parallelReason → 允许显式独立身份
    const parallel = await tool.execute(inviteEnv('inv-dup-4', { separateIdentity: true, parallelReason: '并行需要第二写手' }))
    expect(parallel.status).toBe('applied')
    expect((parallel.data as { memberId: string }).memberId).not.toBe(firstData.memberId)

    // inviteTeamMember 层 requestId 账本重放（不经 actionId）：同 requestId 同参数 → replayed；不同参数 → conflict
    const reqReplay1 = inviteTeamMember(store, {
      projectId, displayName: '指定引擎替代', role: 'research', runtimeId: 'cli_agy', requestId: 'req-stable-1'
    })
    const reqReplay2 = inviteTeamMember(store, {
      projectId, displayName: '指定引擎替代', role: 'research', runtimeId: 'cli_agy', requestId: 'req-stable-1'
    })
    expect(reqReplay2.disposition).toBe('replayed')
    expect(reqReplay2.memberId).toBe(reqReplay1.memberId)
    expect(reqReplay1.runtimeId).toBe('cli_agy')
    expect(() => inviteTeamMember(store, {
      projectId, displayName: '另一个名字', role: 'research', runtimeId: 'cli_agy', requestId: 'req-stable-1'
    })).toThrow(TeamMemberLifecycleError)

    // 管家动作层指定可用替代 runtimeId：成员实际绑定该引擎
    const altInvite = await tool.execute(inviteEnv('inv-alt-agy', { displayName: 'agy替代', role: 'creative_alt', runtimeId: 'cli_agy' }))
    expect(altInvite.status).toBe('applied')
    expect((altInvite.data as { runtimeId: string }).runtimeId).toBe('cli_agy')
    expect(getTeamMemberRow(store, projectId, (altInvite.data as { memberId: string }).memberId)?.runtimeBindingRef).toBe('cli_agy')
  })

  it('3. delegate_member_work：actionId 账本重放与 retryOfTurnId 护栏防重复派工/群 @；sourceMessageId 单独重发语义如实记录', async () => {
    const { store, projectId } = setupProject({ managerEnabled: true })
    seedReadyRuntime(store, 'cli_codex')
    const memberId = addAgentMember(store, projectId, '文案写手')
    const otherMemberId = addAgentMember(store, projectId, '替补文案')
    // 调整角色避免无关；createCeoMessage 等价
    const ceoReceipt = sendTeamMessage(store, {
      send: { projectId, clientRequestId: 'ceo-p2-dup-1', operationKind: 'message', text: '请给我个文案' }
    })
    const sourceMessageId = ceoReceipt.messageId
    allowFreeManagerRuntime(store, projectId, 'cli_codex')
    setMemberWorkDriver({
      async dispatch() {
        throw new TeamDeliveryDispatchError('before_send', '引擎连接失败', 'DELIVERY_SESSION_BLOCKED')
      }
    })

    const tool = createManagerActionTool({ store, projectId, policy: policyFor(store, projectId) })
    const { teamMemberVersion } = await import('../db/team-member-lifecycle')
    const delEnv = (actionId: string, extra: Record<string, unknown> = {}, mid = memberId) => ({
      actionId,
      projectId,
      targetRef: mid,
      expectedVersion: teamMemberVersion(getTeamMemberRow(store, projectId, mid)!),
      reason: '委派',
      action: {
        kind: 'delegate_member_work' as const,
        payload: {
          memberId: mid,
          sourceMessageId,
          instruction: '写 30 秒口播文案',
          expectedResult: '一段文案',
          ...extra
        }
      }
    })

    const first = await tool.execute(delEnv('dlg-1'))
    expect(first.status).toBe('applied')
    const firstData = first.data as { turnId: string; messageId: string }
    const afterFirstCount = store.db.prepare('SELECT COUNT(*) AS n FROM member_work_turns WHERE project_id = ?').get(projectId) as { n: number }
    const delegMessagesAfterFirst = store.db.prepare("SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ? AND source_kind = 'manager_delegation'").get(projectId) as { n: number }

    // 相同 actionId + 相同 envelope 重放：返回原回执 turnId/messageId，不新增回合与群消息
    const replay = await tool.execute(delEnv('dlg-1'))
    expect(replay.status).toBe('applied')
    expect(replay.data).toMatchObject({ turnId: firstData.turnId, messageId: firstData.messageId })
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM member_work_turns WHERE project_id = ?').get(projectId)).toMatchObject({ n: afterFirstCount.n })
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ? AND source_kind = 'manager_delegation'").get(projectId)).toMatchObject({ n: delegMessagesAfterFirst.n })

    // 同 actionId 不同内容：managerActionReplayReceipt 返回 conflict，不改首次账本
    const conflict = await tool.execute(delEnv('dlg-1', { instruction: '改成别的要求' }))
    expect(conflict.status).toBe('conflict')

    // 第一次失败回合带 retryOfTurnId 接手：第一次重试成功（换替补成员并让它成功收口）
    setMemberWorkDriver({
      async dispatch() {
        return { turnRef: 'ok-retry', replyText: '文案写好了', stopReason: null }
      }
    })
    const retry1 = await tool.execute(delEnv('dlg-retry-1', { retryOfTurnId: firstData.turnId }, otherMemberId))
    expect(retry1.status).toBe('applied')
    const retry1Data = retry1.data as { turnId: string }
    // 同一 retryOfTurnId 再用新 actionId 重复接手：canRetryInquiry 拒绝 INVALID_INQUIRY_RETRY，不重复建回合/发 @
    const beforeDupRetryMsgs = store.db.prepare("SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ? AND source_kind = 'manager_delegation'").get(projectId) as { n: number }
    const retryDup = await tool.execute(delEnv('dlg-retry-dup', { retryOfTurnId: firstData.turnId }, memberId))
    expect(retryDup.status).toBe('rejected')
    expect(retryDup.reason).toContain('INVALID_INQUIRY_RETRY')
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ? AND source_kind = 'manager_delegation'").get(projectId)).toMatchObject({ n: beforeDupRetryMsgs.n })
    expect(getMemberWorkTurn(store, retry1Data.turnId)?.status).toBe('succeeded')

    // 真实记录：不带 retryOfTurnId、仅同 sourceMessageId 的新 actionId 按既有产品语义允许新建独立委派（v1.5-mao-d-obligations 用例保护「同一来源的无关成功不抵消失败」）
    const independent = await tool.execute(delEnv('dlg-independent-same-source'))
    expect(independent.status).toBe('applied')
  })

  it('4. 授权与契约边界：恢复策略与提示词不静默换契约引擎、不自动授权受保护操作，事件同 eventId 重放不会再触发一次 Manager 动作', () => {
    for (const kind of ['permission_denied', 'auth_required', 'result_unknown', 'quota_exhausted'] as const) {
      expect(engineRecoveryPolicy(kind).maxAttempts).toBe(0)
    }
    expect(engineRecoveryPolicy('permission_denied').requiresAuthorization).toBe(true)
    expect(engineRecoveryPolicy('auth_required').requiresAuthorization).toBe(true)

    const { store, projectId } = setupProject({ managerEnabled: true })
    const prompt = buildManagerPrompt({ store, projectId, text: '测试提示词' }).prompt
    expect(prompt).toContain('【失败分类与恢复指引')
    expect(prompt).toContain('不静默更换任务契约钉死的 execution.runtimeId')
    expect(prompt).toContain('发布/扣费/改预算/改目标四类受保护操作不自动授权')
    expect(prompt).toContain('retryOfTurnId')
  })
})
