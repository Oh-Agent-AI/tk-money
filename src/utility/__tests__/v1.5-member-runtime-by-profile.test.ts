/**
 * V1.5 按档案给成员选引擎（规格 §3 用例）：
 * A 选引擎、B 可用性判定、C 邀请流程、D 提示词、E 不变量。
 *
 * 引擎状态全部用种数据：探测缓存在本文件里用替身快照注入（getCachedRuntimeDetection 只读），
 * 协议握手与真实实测直接写观测记录，不拉起真实 CLI、不真的跑模型推理。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeInfo } from '../../shared/contracts'
import type { ManagerActionProposal, ManagerActionReceipt } from '../../shared/manager-contracts'
import type { TeamMemberInviteResult } from '../../shared/manager-contracts'
import { RUNTIME_PROVIDER_IDS } from '../../shared/runtime-descriptors'
import { bindManagerActionProposal } from '../bot/manager-actions'
import { createManagerActionTool } from '../bot/manager-executor'
import { buildManagerPrompt } from '../bot/manager-runtime'
import { resolveManagerPolicy } from '../bot/manager-policy'
import { confirmCostAuthorization } from '../db/cost-authorization'
import { updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import { listTeamMembers } from '../db/team-collaboration'
import { saveRuntimeLiveTestObservation, saveRuntimeProtocolObservation } from '../db/runtime-setup'
import {
  configureRuntimeCliResolver,
  invalidateRuntimeDetectionCache,
  resetRuntimeCliResolverForTests
} from '../runtime/cli-detector'
import {
  deactivateTeamMember,
  evaluateTeamMemberRuntimeAvailability,
  inviteTeamMember,
  listTeamMemberDirectory,
  pickTeamMemberRuntime
} from '../db/team-member-lifecycle'
import { SCHEMA_VERSION } from '../db/schema'
import { sessionAdapterConfigDigest } from '../agent-session/session-adapter-verification'
import { MEMBER_DELIVERY_CONTRACT_VERSION } from '../../shared/execution-contract'
import { computeEngineIdentityKey } from '../runtime/runtime-engine-identity'

// 探测缓存替身：档案只 peek 这份快照；谁真去探测（detectInstalledRuntimes）就计数。
const cacheStub: { snapshot: { probedAt: string; runtimes: RuntimeInfo[] } | null } = {
  snapshot: null
}
const detectProbeCalls = { count: 0 }

vi.mock('../runtime/cli-detector', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtime/cli-detector')>()
  return {
    ...actual,
    getCachedRuntimeDetection: vi.fn(() => cacheStub.snapshot),
    detectInstalledRuntimes: vi.fn(async (...args: Parameters<typeof actual.detectInstalledRuntimes>) => {
      detectProbeCalls.count += 1
      return actual.detectInstalledRuntimes(...args)
    })
  }
})

const stores: AdeStore[] = []
const originalPath = process.env.PATH

beforeEach(() => {
  // 探测路径指向不存在的目录：检测不会在 PATH 上找到任何真实 CLI，测试不拉起真实程序
  process.env.PATH = '/tk-member-runtime-empty-path'
  cacheStub.snapshot = null
  detectProbeCalls.count = 0
})

afterEach(() => {
  process.env.PATH = originalPath
  resetRuntimeCliResolverForTests()
  invalidateRuntimeDetectionCache()
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // 已关闭的 store 忽略
    }
  }
})

function newStore(): AdeStore {
  const store = new AdeStore(':memory:')
  stores.push(store)
  return store
}

function setupProject(store: AdeStore, bindings: Array<{ role: 'coordinator' | 'research'; runtimeId: RuntimeInfo['id'] }> = []): string {
  const project = store.createProject({ name: '按档案选引擎项目', category: 'SaaS' })
  for (const binding of bindings) {
    store.setRuntimeBinding({ projectId: project.id, agentRole: binding.role, runtimeId: binding.runtimeId })
  }
  return project.id
}

/** 探测缓存替身里的一份 RuntimeInfo（只填档案读的字段）。 */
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
  cacheStub.snapshot = { probedAt: '2026-12-25T08:00:00.000Z', runtimes: infos }
}

function identityKeyFor(info: RuntimeInfo): string {
  return computeEngineIdentityKey({
    runtimeId: info.id,
    source: info.source ?? null,
    resolvedPath: info.resolvedPath,
    version: info.version,
    contentHash: info.engineContentHash ?? null
  })
}

/** 种一条协议握手观测：默认 verified，引擎身份与缓存条目一致（不按过期处理）。 */
function seedProtocol(
  store: AdeStore,
  info: RuntimeInfo,
  overrides: { status?: 'verified' | 'unverified'; verifiedAt?: string | null } = {}
): void {
  saveRuntimeProtocolObservation(store, info.id as 'cli_codex', {
    status: overrides.status ?? 'verified',
    detail: overrides.status === 'unverified' ? '尚未执行零提示词协议握手。' : '零提示词协议握手通过。',
    verifiedAt: overrides.verifiedAt ?? (overrides.status === 'unverified' ? null : '2026-12-24T00:00:00.000Z'),
    binaryPath: info.resolvedPath,
    version: info.version,
    engineIdentityKey: identityKeyFor(info)
  })
}

/** 种一条交付实测记录：引擎身份与契约版本都与当前一致（不按过期处理）。 */
function seedLiveTest(
  store: AdeStore,
  info: RuntimeInfo,
  overrides: { status?: 'passed' | 'failed'; at?: string; detail?: string | null } = {}
): void {
  saveRuntimeLiveTestObservation(store, info.id as 'cli_codex', {
    status: overrides.status ?? 'passed',
    at: overrides.at ?? '2026-12-25T07:00:00.000Z',
    detail: overrides.detail ?? null,
    binaryPath: info.resolvedPath,
    version: info.version,
    engineIdentityKey: identityKeyFor(info),
    contractVersion: MEMBER_DELIVERY_CONTRACT_VERSION
  })
}

function seedRuns(
  store: AdeStore,
  projectId: string,
  runtimeId: RuntimeInfo['id'],
  runs: Array<{ status: 'succeeded' | 'failed'; startedAt: string; errorMessage?: string }>
): void {
  const task = store.createTask({
    projectId,
    taskType: 'general',
    agentRole: 'coordinator',
    title: `选引擎运行任务 ${runtimeId}`
  })
  for (const run of runs) {
    store.createAgentRun({
      taskId: task.id,
      projectId,
      agentRole: 'coordinator',
      runtimeId,
      status: run.status,
      startedAt: run.startedAt,
      finishedAt: run.startedAt,
      ...(run.errorMessage ? { errorMessage: run.errorMessage } : {})
    })
  }
}

// ==================== A. 选引擎（§2.1） ====================

describe('A 选引擎', () => {
  it('A1 给了引擎（含空白）→ explicit，就是给的那个，notes 为空', () => {
    const store = newStore()
    const projectId = setupProject(store, [{ role: 'coordinator', runtimeId: 'cli_codex' }])
    const pick = pickTeamMemberRuntime(store, projectId, 'coordinator', ' cli_claude ')
    expect(pick.source).toBe('explicit')
    expect(pick.runtimeId).toBe('cli_claude')
    expect(pick.notes).toEqual([])
    expect(pick.roleBindingRuntimeId).toBe('cli_codex')

    // 显式给了就按给的，即使角色绑定是另一个健康引擎、档案里还有别的可用引擎
    seedCache(cacheInfo({ id: 'cli_codex' }), cacheInfo({ id: 'cli_claude' }))
    seedProtocol(store, cacheStub.snapshot!.runtimes[0]!)
    const pickAgain = pickTeamMemberRuntime(store, projectId, 'coordinator', 'cli_claude')
    expect(pickAgain.source).toBe('explicit')
    expect(pickAgain.runtimeId).toBe('cli_claude')
    expect(pickAgain.notes).toEqual([])
  })

  it('A2 角色绑定的引擎档案结论为可用 → role_binding，notes 为空', () => {
    const store = newStore()
    const projectId = setupProject(store, [{ role: 'coordinator', runtimeId: 'cli_codex' }])
    const info = cacheInfo({ id: 'cli_codex' })
    seedCache(info)
    seedProtocol(store, info)
    seedLiveTest(store, info, { status: 'passed' })
    const pick = pickTeamMemberRuntime(store, projectId, 'coordinator', null)
    expect(pick.source).toBe('role_binding')
    expect(pick.runtimeId).toBe('cli_codex')
    expect(pick.roleBindingRuntimeId).toBe('cli_codex')
    expect(pick.notes).toEqual([])
  })

  it('A3 角色绑定的引擎降级（实测失败），另有一个成员结论为可用的引擎 → profile_pick，notes 写明原因与改选', () => {
    const store = newStore()
    const projectId = setupProject(store, [{ role: 'coordinator', runtimeId: 'cli_codex' }])
    const codex = cacheInfo({ id: 'cli_codex' })
    const claude = cacheInfo({ id: 'cli_claude' })
    seedCache(codex, claude)
    seedProtocol(store, codex)
    seedLiveTest(store, codex, { status: 'failed', detail: '模型返回了不合法的 JSON' })
    seedLiveTest(store, claude, { status: 'passed' })
    const pick = pickTeamMemberRuntime(store, projectId, 'coordinator', null)
    expect(pick.source).toBe('profile_pick')
    expect(pick.runtimeId).toBe('cli_claude')
    expect(pick.roleBindingRuntimeId).toBe('cli_codex')
    expect(pick.notes).toHaveLength(1)
    expect(pick.notes[0]).toContain('cli_codex')
    expect(pick.notes[0]).toContain('最近一次真实实测失败')
    expect(pick.notes[0]).toContain('按能力档案改选 cli_claude')
  })

  it('A4 候选排序：实测通过的赢 → 实测时间新的赢 → 握手验证时间新的赢 → 最近成功运行新的赢 → RUNTIME_PROVIDER_IDS 顺序', () => {
    // 4a 三个可用引擎，只有一个真实实测通过 → 它赢（哪怕握手验证时间更早）
    const storeA = newStore()
    const projectIdA = setupProject(storeA, [{ role: 'coordinator', runtimeId: 'local_builtin' }])
    const agy = cacheInfo({ id: 'cli_agy' })
    const codex = cacheInfo({ id: 'cli_codex' })
    const claude = cacheInfo({ id: 'cli_claude' })
    seedCache(agy, codex, claude)
    seedProtocol(storeA, agy, { verifiedAt: '2026-12-25T00:00:00.000Z' })
    seedProtocol(storeA, codex, { verifiedAt: '2026-12-24T00:00:00.000Z' })
    seedLiveTest(storeA, codex, { status: 'passed', at: '2026-12-25T06:00:00.000Z' })
    seedLiveTest(storeA, agy, { status: 'passed', at: '2026-12-24T06:00:00.000Z' })
    const pickA = pickTeamMemberRuntime(storeA, projectIdA, 'coordinator', null)
    expect(pickA.source).toBe('profile_pick')
    expect(pickA.runtimeId).toBe('cli_codex')

    // 4b 都实测通过 → 实测时间从新到旧
    const storeB = newStore()
    const projectIdB = setupProject(storeB, [{ role: 'coordinator', runtimeId: 'local_builtin' }])
    const agyB = cacheInfo({ id: 'cli_agy' })
    const codexB = cacheInfo({ id: 'cli_codex' })
    seedCache(agyB, codexB)
    seedProtocol(storeB, agyB, { verifiedAt: '2026-12-25T00:00:00.000Z' })
    seedProtocol(storeB, codexB, { verifiedAt: '2026-12-24T00:00:00.000Z' })
    seedLiveTest(storeB, agyB, { status: 'passed', at: '2026-12-24T06:00:00.000Z' })
    seedLiveTest(storeB, codexB, { status: 'passed', at: '2026-12-25T06:00:00.000Z' })
    const pickB = pickTeamMemberRuntime(storeB, projectIdB, 'coordinator', null)
    expect(pickB.runtimeId).toBe('cli_codex')

    // 4c 都没实测 → 握手验证时间从新到旧
    const storeC = newStore()
    const projectIdC = setupProject(storeC, [{ role: 'coordinator', runtimeId: 'local_builtin' }])
    const agyC = cacheInfo({ id: 'cli_agy' })
    const codexC = cacheInfo({ id: 'cli_codex' })
    seedCache(agyC, codexC)
    seedProtocol(storeC, agyC, { verifiedAt: '2026-12-23T00:00:00.000Z' })
    seedProtocol(storeC, codexC, { verifiedAt: '2026-12-24T00:00:00.000Z' })
    seedLiveTest(storeC, agyC, { status: 'passed', at: '2026-12-25T06:00:00.000Z' })
    seedLiveTest(storeC, codexC, { status: 'passed', at: '2026-12-25T06:00:00.000Z' })
    expect(pickTeamMemberRuntime(storeC, projectIdC, 'coordinator', null).runtimeId).toBe('cli_codex')

    // 4d 实测与握手证据相同（structured_cli 不需要握手）→ 最近一次成功运行从新到旧
    const storeD = newStore()
    const projectIdD = setupProject(storeD, [{ role: 'coordinator', runtimeId: 'local_builtin' }])
    const claudeD = cacheInfo({ id: 'cli_claude' })
    const geminiD = cacheInfo({ id: 'cli_gemini' })
    seedCache(claudeD, geminiD)
    seedLiveTest(storeD, claudeD, { status: 'passed', at: '2026-12-25T06:00:00.000Z' })
    seedLiveTest(storeD, geminiD, { status: 'passed', at: '2026-12-25T06:00:00.000Z' })
    seedRuns(storeD, projectIdD, 'cli_claude', [
      { status: 'succeeded', startedAt: '2026-12-24T00:00:00.000Z' }
    ])
    seedRuns(storeD, projectIdD, 'cli_gemini', [
      { status: 'succeeded', startedAt: '2026-12-25T00:00:00.000Z' }
    ])
    expect(pickTeamMemberRuntime(storeD, projectIdD, 'coordinator', null).runtimeId).toBe('cli_gemini')

    // 4e 证据完全相同 → 按 RUNTIME_PROVIDER_IDS 顺序取最前面的可用引擎
    const storeE = newStore()
    const projectIdE = setupProject(storeE, [{ role: 'coordinator', runtimeId: 'local_builtin' }])
    const claudeE = cacheInfo({ id: 'cli_claude' })
    const geminiE = cacheInfo({ id: 'cli_gemini' })
    seedCache(geminiE, claudeE)
    seedLiveTest(storeE, claudeE, { status: 'passed', at: '2026-12-25T06:00:00.000Z' })
    seedLiveTest(storeE, geminiE, { status: 'passed', at: '2026-12-25T06:00:00.000Z' })
    const pickE = pickTeamMemberRuntime(storeE, projectIdE, 'coordinator', null)
    expect(pickE.runtimeId).toBe('cli_claude')
    expect((RUNTIME_PROVIDER_IDS as readonly string[]).indexOf('cli_claude'))
      .toBeLessThan((RUNTIME_PROVIDER_IDS as readonly string[]).indexOf('cli_gemini'))
  })

  it('A5 没有任何成员结论为可用的引擎 → role_binding_fallback，引擎是角色绑定，notes 写明没有其它可用', () => {
    const store = newStore()
    const projectId = setupProject(store, [{ role: 'coordinator', runtimeId: 'cli_codex' }])
    const codex = cacheInfo({ id: 'cli_codex', authStatus: 'missing_auth', note: '未登录 Codex CLI' })
    const claude = cacheInfo({ id: 'cli_claude', available: false, note: '未检测到 claude CLI' })
    seedCache(codex, claude)
    const pick = pickTeamMemberRuntime(store, projectId, 'coordinator', null)
    expect(pick.source).toBe('role_binding_fallback')
    expect(pick.runtimeId).toBe('cli_codex')
    expect(pick.roleBindingRuntimeId).toBe('cli_codex')
    expect(pick.notes).toHaveLength(1)
    expect(pick.notes[0]).toContain('cli_codex')
    expect(pick.notes[0]).toContain('缺少登录授权')
    expect(pick.notes[0]).toContain('没有其它对成员可用的引擎')
  })

  it('A6 探测缓存为空（所有引擎都是尚未探测的降级）→ role_binding_fallback，与改动前的缺省相同', () => {
    const store = newStore()
    const projectId = setupProject(store, [{ role: 'coordinator', runtimeId: 'cli_codex' }])
    cacheStub.snapshot = null
    const pick = pickTeamMemberRuntime(store, projectId, 'coordinator', null)
    expect(pick.source).toBe('role_binding_fallback')
    expect(pick.runtimeId).toBe('cli_codex')
    expect(pick.runtimeId).toBe(store.getRuntimeBinding('coordinator', projectId).runtimeId)
    expect(pick.notes[0]).toContain('本进程尚未探测这个引擎')
    // 建档案是被动的：选引擎没有触发探测
    expect(cacheStub.snapshot).toBeNull()
  })

  it('A7 确定性：同样的库与缓存，两次选择逐字相同', () => {
    const store = newStore()
    const projectId = setupProject(store, [{ role: 'coordinator', runtimeId: 'cli_codex' }])
    const codex = cacheInfo({ id: 'cli_codex' })
    const claude = cacheInfo({ id: 'cli_claude' })
    const gemini = cacheInfo({ id: 'cli_gemini' })
    seedCache(codex, claude, gemini)
    seedProtocol(store, codex)
    seedLiveTest(store, codex, { status: 'failed', detail: '实测失败' })
    seedLiveTest(store, claude, { status: 'passed' })
    const first = JSON.stringify(pickTeamMemberRuntime(store, projectId, 'coordinator', null))
    const second = JSON.stringify(pickTeamMemberRuntime(store, projectId, 'coordinator', null))
    expect(second).toBe(first)
    expect(JSON.parse(first).source).toBe('profile_pick')
  })
})

// ==================== B. 可用性判定（§2.2） ====================

describe('B 可用性判定', () => {
  it('B1 不可用的三种（不是推理引擎、没检测到可执行程序、缺登录）→ available false，reason 含档案的原因', () => {
    const store = newStore()
    const projectId = setupProject(store)
    // 不是推理引擎（V1）：没有缓存条目时 V4 的降级原因一并按「；」连接进 reason
    const builtin = evaluateTeamMemberRuntimeAvailability(store, 'local_builtin', projectId)
    expect(builtin.available).toBe(false)
    expect(builtin.reason).toContain('不是可用的推理引擎')
    expect(builtin.reason).toContain('；')

    // 没检测到可执行程序（V2）
    seedCache(cacheInfo({ id: 'cli_codex', available: false, note: '未检测到 codex CLI' }))
    const missing = evaluateTeamMemberRuntimeAvailability(store, 'cli_codex', projectId)
    expect(missing.available).toBe(false)
    expect(missing.reason).toContain('未检测到可执行程序')
    expect(missing.reason).toContain('未检测到 codex CLI')

    // 缺登录（V3）
    seedCache(cacheInfo({ id: 'cli_codex', authStatus: 'missing_auth', note: '未登录 Codex CLI' }))
    const noAuth = evaluateTeamMemberRuntimeAvailability(store, 'cli_codex', projectId)
    expect(noAuth.available).toBe(false)
    expect(noAuth.reason).toContain('缺少登录授权')
    expect(noAuth.reason).toContain('未登录 Codex CLI')
  })

  it('B2 降级（握手未验证）→ available true，notes 含原因，reason 为 null', () => {
    const store = newStore()
    const projectId = setupProject(store)
    const info = cacheInfo({ id: 'cli_codex' })
    seedCache(info)
    seedProtocol(store, info, { status: 'unverified' })
    seedLiveTest(store, info, { status: 'passed' })
    const availability = evaluateTeamMemberRuntimeAvailability(store, 'cli_codex', projectId)
    expect(availability.available).toBe(true)
    expect(availability.reason).toBeNull()
    expect(availability.notes).toEqual(['协议握手未验证或已失效'])
  })

  it('B3 可用 → available true，notes 为空', () => {
    const store = newStore()
    const projectId = setupProject(store)
    const info = cacheInfo({ id: 'cli_claude' })
    seedCache(info)
    seedLiveTest(store, info, { status: 'passed' })
    const availability = evaluateTeamMemberRuntimeAvailability(store, 'cli_claude', projectId)
    expect(availability).toEqual({ available: true, reason: null, notes: [] })
  })

  it('B4 探测缓存里没有这一项 → available true（放行口径与改动前一致），原因进 notes', () => {
    const store = newStore()
    const projectId = setupProject(store)
    seedCache(cacheInfo({ id: 'cli_codex' }))
    // 缓存里只有 cli_codex 一项，问 cli_gemini：档案判降级（尚未探测），但不挡
    const availability = evaluateTeamMemberRuntimeAvailability(store, 'cli_gemini', projectId)
    expect(availability.available).toBe(true)
    expect(availability.reason).toBeNull()
    expect(availability.notes).toContain('本进程尚未探测这个引擎')

    // 整个缓存为空也一样放行
    cacheStub.snapshot = null
    expect(evaluateTeamMemberRuntimeAvailability(store, 'cli_gemini', projectId).available).toBe(true)
    expect(evaluateTeamMemberRuntimeAvailability(store, 'cli_gemini', projectId).reason).toBeNull()
  })

  it('B5 注入的 ports.runtimeAvailability 仍然优先，档案不参与', () => {
    const store = newStore()
    const projectId = setupProject(store)
    const info = cacheInfo({ id: 'cli_codex' })
    seedCache(info)
    seedProtocol(store, info)
    // 档案判可用，注入判不可用 → 注入赢
    const blocked = evaluateTeamMemberRuntimeAvailability(store, 'cli_codex', projectId, {
      runtimeAvailability: () => ({ available: false, reason: '注入的不可用观测' })
    })
    expect(blocked.available).toBe(false)
    expect(blocked.reason).toBe('注入的不可用观测')

    // 档案判不可用（缺登录），注入判可用 → 注入也赢
    seedCache(cacheInfo({ id: 'cli_claude', authStatus: 'missing_auth' }))
    const allowed = evaluateTeamMemberRuntimeAvailability(store, 'cli_claude', projectId, {
      runtimeAvailability: () => ({ available: true, reason: null })
    })
    expect(allowed.available).toBe(true)
    expect(allowed.reason).toBeNull()
  })
})

// ==================== C. 邀请流程（§2.3） ====================

/** 种一个角色绑定降级（实测失败）、另有一个结构化引擎可用的库：profile_pick 的标准布景。 */
function seedDegradedBindingWithReadyAlternative(store: AdeStore, projectId: string): void {
  const codex = cacheInfo({ id: 'cli_codex' })
  const claude = cacheInfo({ id: 'cli_claude' })
  seedCache(codex, claude)
  seedProtocol(store, codex)
  seedLiveTest(store, codex, { status: 'failed', detail: '模型返回了不合法的 JSON' })
  seedLiveTest(store, claude, { status: 'passed' })
}

function setupFlow(bindings: Array<{ role: 'coordinator' | 'research'; runtimeId: RuntimeInfo['id'] }> = []) {
  const store = newStore()
  const projectId = setupProject(store, bindings)
  updateManagerSettings(store, projectId, { enabled: true })
  confirmCostAuthorization(store, {
    projectId,
    billingMode: 'subscription',
    allowedRuntimeIds: [...RUNTIME_PROVIDER_IDS],
    extraSpendCapUsd: 0,
    subscriptionSource: 'member-runtime-by-profile-test',
    subscriptionDailyCallLimit: 50
  })
  const startWorkflow = vi.fn()
  const tool = createManagerActionTool({
    store,
    projectId,
    policy: resolveManagerPolicy(store, projectId, { autoTeamMemberLifecycle: true }),
    startWorkflow
  })
  return { store, projectId, tool, startWorkflow }
}

function inviteProposal(projectId: string, actionId: string, payload: Record<string, unknown>): ManagerActionProposal {
  return {
    actionId,
    targetRef: projectId,
    expectedVersion: 0,
    reason: '按档案选引擎的邀请',
    action: { kind: 'team_member_invite', payload }
  } as unknown as ManagerActionProposal
}

function envelopeOf(projectId: string, proposal: ManagerActionProposal): ReturnType<typeof bindManagerActionProposal> {
  return bindManagerActionProposal(projectId, proposal)
}

function inviteData(receipt: ManagerActionReceipt): TeamMemberInviteResult {
  expect(receipt.data).toBeTruthy()
  return receipt.data as TeamMemberInviteResult
}

function agentMembers(store: AdeStore, projectId: string): number {
  return listTeamMembers(store, projectId).filter((member) => member.kind === 'agent').length
}

describe('C 邀请流程', () => {
  it('C1 管家路径没给引擎、角色绑定的引擎降级 → 成员建在选出来的引擎上，回执带 profile_pick 与原因，notices 里有同一句', async () => {
    const { store, projectId, tool, startWorkflow } = setupFlow([{ role: 'coordinator', runtimeId: 'cli_codex' }])
    seedDegradedBindingWithReadyAlternative(store, projectId)

    const receipt = await tool.execute(envelopeOf(projectId, inviteProposal(projectId, 'act-pick-c1', {
      displayName: '档案选引擎成员',
      role: 'coordinator',
      responsibility: '数据处理'
    })))
    expect(receipt.status).toBe('applied')
    const data = inviteData(receipt)
    expect(data.runtimeId).toBe('cli_claude')
    expect(data.created).toBe(true)
    expect(data.runtimeSource).toBe('profile_pick')
    expect(data.runtimeNotes!.join('\n')).toContain('最近一次真实实测失败')
    expect(data.runtimeNotes!.join('\n')).toContain('按能力档案改选 cli_claude')
    // notices 里有同一句说明
    expect(data.notices.join('\n')).toContain(data.runtimeNotes![0]!)
    // 成员确实建在选出来的引擎上，邀请本身零执行
    const member = listTeamMembers(store, projectId).find((item) => item.kind === 'agent')
    expect(member?.runtimeBindingRef).toBe('cli_claude')
    expect(agentMembers(store, projectId)).toBe(1)
    expect(startWorkflow).not.toHaveBeenCalled()
  })

  it('C2 给了引擎且它不可用 → 用给的那个不替换，走既有的 approval_required + TEAM_RUNTIME_UNAVAILABLE', async () => {
    const { store, projectId, tool } = setupFlow([{ role: 'coordinator', runtimeId: 'cli_codex' }])
    const codex = cacheInfo({ id: 'cli_codex' })
    seedCache(codex, cacheInfo({ id: 'cli_claude', available: false, note: '未检测到 claude CLI' }))
    seedProtocol(store, codex)

    const receipt = await tool.execute(envelopeOf(projectId, inviteProposal(projectId, 'act-pick-c2', {
      displayName: '显式不可用成员',
      role: 'coordinator',
      runtimeId: 'cli_claude'
    })))
    expect(receipt.status).toBe('approval_required')
    const data = receipt.data as TeamMemberInviteResult & { reasonCode?: string }
    expect(data.reasonCode).toBe('TEAM_RUNTIME_UNAVAILABLE')
    // 给了就按给的，不替换成可用的引擎
    expect(data.runtimeId).toBe('cli_claude')
    expect(data.runtimeSource).toBe('explicit')
    expect(agentMembers(store, projectId)).toBe(0)
  })

  it('C3 手动路径与管家路径选到同一个引擎', async () => {
    const { store, projectId, tool } = setupFlow([{ role: 'coordinator', runtimeId: 'cli_codex' }])
    seedDegradedBindingWithReadyAlternative(store, projectId)

    const manual = inviteTeamMember(store, {
      projectId,
      displayName: '手动路径成员',
      role: 'research',
      responsibility: '数据处理'
    })
    expect(manual.runtimeId).toBe('cli_claude')
    expect(manual.runtimeSource).toBe('profile_pick')

    const receipt = await tool.execute(envelopeOf(projectId, inviteProposal(projectId, 'act-pick-c3', {
      displayName: '管家路径成员',
      role: 'coordinator',
      responsibility: '数据处理'
    })))
    const data = inviteData(receipt)
    expect(receipt.status).toBe('applied')
    expect(data.runtimeId).toBe(manual.runtimeId)
    expect(data.runtimeSource).toBe('profile_pick')
  })

  it('C4 复用匹配：已有成员绑在选出来的引擎上 → reused', () => {
    const { store, projectId } = setupFlow([{ role: 'coordinator', runtimeId: 'cli_codex' }])
    seedDegradedBindingWithReadyAlternative(store, projectId)

    const first = inviteTeamMember(store, {
      projectId,
      displayName: '复用匹配成员',
      role: 'coordinator',
      responsibility: '数据处理'
    })
    expect(first.created).toBe(true)
    expect(first.runtimeId).toBe('cli_claude')

    const second = inviteTeamMember(store, {
      projectId,
      displayName: '复用匹配成员',
      role: 'coordinator',
      responsibility: '数据处理'
    })
    expect(second.reused).toBe(true)
    expect(second.memberId).toBe(first.memberId)
    expect(second.runtimeId).toBe('cli_claude')
    expect(second.runtimeSource).toBe('profile_pick')
    expect(agentMembers(store, projectId)).toBe(1)
  })

  it('C5 角色绑定的引擎可用 → runtimeSource 是 role_binding，notices 与 readinessReason 和改动前逐字一致', async () => {
    const { store, projectId, tool } = setupFlow([{ role: 'coordinator', runtimeId: 'cli_codex' }])
    const info = cacheInfo({ id: 'cli_codex' })
    seedCache(info)
    seedProtocol(store, info)
    seedLiveTest(store, info, { status: 'passed' })

    const manual = inviteTeamMember(store, {
      projectId,
      displayName: '角色绑定成员',
      role: 'coordinator'
    })
    expect(manual.runtimeId).toBe('cli_codex')
    expect(manual.runtimeSource).toBe('role_binding')
    expect(manual.runtimeNotes).toEqual([])
    // 改动前：可用时 notices 为空，readinessReason 是默认句
    expect(manual.notices).toEqual([])
    expect(manual.readiness).toBe('ready')
    expect(manual.readinessReason).toBe('成员与 Runtime、费用授权均可用（本次邀请本身未启动任何进程或推理）')

    const receipt = await tool.execute(envelopeOf(projectId, inviteProposal(projectId, 'act-pick-c5', {
      displayName: '角色绑定管家成员',
      role: 'general'
    })))
    const data = inviteData(receipt)
    expect(receipt.status).toBe('applied')
    expect(data.runtimeSource).toBe('role_binding')
    expect(receipt.reason).not.toContain('（引擎按能力档案选择）')
  })

  it('C6 回执摘要在 profile_pick 时带「（引擎按能力档案选择）」，其它时候不带', async () => {
    const picked = setupFlow([{ role: 'coordinator', runtimeId: 'cli_codex' }])
    seedDegradedBindingWithReadyAlternative(picked.store, picked.projectId)
    const pickedReceipt = await picked.tool.execute(envelopeOf(picked.projectId, inviteProposal(picked.projectId, 'act-pick-c6a', {
      displayName: '摘要改选成员',
      role: 'coordinator'
    })))
    expect(pickedReceipt.status).toBe('applied')
    expect(inviteData(pickedReceipt).runtimeSource).toBe('profile_pick')
    expect(pickedReceipt.reason).toContain('（引擎按能力档案选择）')

    // 显式给了引擎：来源是 explicit，摘要不带这句话
    const explicit = setupFlow([{ role: 'coordinator', runtimeId: 'cli_codex' }])
    const info = cacheInfo({ id: 'cli_codex' })
    seedCache(info)
    seedProtocol(explicit.store, info)
    seedLiveTest(explicit.store, info, { status: 'passed' })
    const explicitReceipt = await explicit.tool.execute(envelopeOf(explicit.projectId, inviteProposal(explicit.projectId, 'act-pick-c6b', {
      displayName: '摘要显式成员',
      role: 'coordinator',
      runtimeId: 'cli_codex'
    })))
    expect(explicitReceipt.status).toBe('applied')
    expect(inviteData(explicitReceipt).runtimeSource).toBe('explicit')
    expect(explicitReceipt.reason).not.toContain('（引擎按能力档案选择）')
  })
})

// ==================== D. 提示词（§2.4） ====================

describe('D 提示词', () => {
  function managerPromptLine(prompt: string, prefix: string): string {
    const line = prompt.split('\n').find((candidate) => candidate.startsWith(prefix))
    expect(line).not.toBeUndefined()
    return line!
  }

  it('D1 邀请行写明按档案选引擎、先查 get_runtime_capabilities、任务按角色绑定的引擎执行', () => {
    const store = newStore()
    const projectId = store.createProject({ name: '选引擎提示词项目', category: 'SaaS' }).id
    const { prompt } = buildManagerPrompt({ store, projectId, text: '选引擎提示词检查' })
    const inviteLine = managerPromptLine(prompt, '- team_member_invite:')
    expect(inviteLine).toContain('能力档案')
    expect(inviteLine).toContain('get_runtime_capabilities')
    expect(inviteLine).toContain('角色绑定的引擎')
    // 规则原文（§2.4 的两句）逐字在行内
    expect(inviteLine).toContain('省略 runtimeId 时宿主按能力档案选引擎：角色绑定的引擎对成员可用就用它，否则选一个成员结论为可用的引擎，回执里写明。')
    expect(inviteLine).toContain('建成员之前先用 get_runtime_capabilities 看结论。')
    expect(inviteLine).toContain('任务领取时按显式执行契约、成员偏好、角色绑定解析引擎，改派不覆盖已有契约。')
  })

  it('D2 停用行与硬规则句逐字不变', () => {
    const store = newStore()
    const projectId = store.createProject({ name: '选引擎提示词不变项目', category: 'SaaS' }).id
    const { prompt } = buildManagerPrompt({ store, projectId, text: '停用行不变检查' })
    expect(prompt).toContain('- team_member_deactivate: { memberId, strategy: "wait"|"handoff"|"cancel", handoffToMemberId?, reason? }。targetRef 用 memberId，expectedVersion 用该成员 version。outcome 是 waiting 时成员仍处于启用，不能说成已停用。')
    expect(prompt).toContain('硬规则：创建与停用执行成员只有这两个动作。宿主回执为 applied 之前，不得以任何措辞宣称成员已创建、已加入、已运行或已停用；你在本回合里自己做的分析不是成员，也不能说成新建了一个 Agent。授权范围内无可行方案时，说明缺少的授权或资源以及已尝试的措施。')
    // 停用行没有被追加邀请行的新句子
    const deactivateLine = managerPromptLine(prompt, '- team_member_deactivate:')
    expect(deactivateLine.endsWith('outcome 是 waiting 时成员仍处于启用，不能说成已停用。')).toBe(true)
  })
})

// ==================== E. 不变量（§2.5） ====================

describe('E 不变量', () => {
  it('E2 sessionAdapterConfigDigest 的输入名单不变：同一输入同摘要，cliResume 仍参与', () => {
    expect(sessionAdapterConfigDigest({ mcpToolNames: ['b', 'a'] }))
      .toBe(sessionAdapterConfigDigest({ mcpToolNames: ['a', 'b'] }))
    expect(sessionAdapterConfigDigest({ mcpToolNames: null }))
      .toBe(sessionAdapterConfigDigest({ mcpToolNames: null, cliResume: null }))
    expect(sessionAdapterConfigDigest({ mcpToolNames: ['a'] }))
      .not.toBe(sessionAdapterConfigDigest({ mcpToolNames: ['b'] }))
  })

  it('E3 本包不升 schema、不写迁移：59 之后只有检索层升上来的第 60 号迁移', () => {
    expect(SCHEMA_VERSION).toBe(72)
    const store = new AdeStore(':memory:')
    try {
      expect(
        store.db.prepare('SELECT version, name FROM schema_migrations WHERE version >= 59 ORDER BY version').all()
      ).toEqual([
        { version: 59, name: 'member_work_brief_v59' },
        { version: 60, name: 'context_search_index_v60' },
        { version: 61, name: 'manager_autonomous_operations_v61' },
        { version: 62, name: 'agent_interaction_receipts_v62' },
        { version: 63, name: 'project_execution_unification_v63' },
        { version: 64, name: 'scheduler_precheck_grace_v64' },
        { version: 65, name: 'member_collab_aie_match_v65' },
        { version: 66, name: 'controlled_publish_v66' },
        { version: 67, name: 'night_shift_v67' },
        { version: 68, name: 'feishu_channel_v68' },
        { version: 69, name: 'publish_after_approval_v69' },

        { version: 70, name: 'dual_dsh_engine_v70' },
        { version: 71, name: 'knowledge_sync_outbox_v71' },
        { version: 72, name: 'workflow_review_snapshot_v72' }
      ])
    } finally {
      store.close()
    }
  })

  it('E4 停用成员的兜底仍按角色绑定，不按档案另选', () => {
    const { store, projectId } = setupFlow([{ role: 'coordinator', runtimeId: 'cli_codex' }])
    seedDegradedBindingWithReadyAlternative(store, projectId)
    // 直接插一个没有成员画像的 agent 成员：停用兜底会走 memberRuntimeId → 角色绑定
    store.db
      .prepare(
        `INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
         VALUES (?, ?, 'agent', '无画像成员', 'coordinator', NULL, 'active', '2026-12-25T00:00:00.000Z', '2026-12-25T00:00:00.000Z')`
      )
      .run('tmm-e4-no-profile', projectId)

    const result = deactivateTeamMember(store, {
      projectId,
      memberId: 'tmm-e4-no-profile',
      strategy: 'cancel',
      reason: '不变量检查：停用兜底不换引擎'
    })
    expect(result.deactivated).toBe(true)
    // 兜底写进画像的是角色绑定的引擎（cli_codex），不是档案改选出来的 cli_claude
    const summary = listTeamMemberDirectory(store, projectId).find((member) => member.memberId === 'tmm-e4-no-profile')
    expect(summary?.runtimeId).toBe('cli_codex')
  })
})
