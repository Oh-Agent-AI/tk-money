/**
 * V1.5 按档案给成员选引擎（规格 §3 用例）：
 * A 选引擎、B 可用性判定、C 邀请流程、D 提示词、E 不变量。
 *
 * 引擎状态全部用种数据：探测缓存在本文件里用替身快照注入（getCachedRuntimeDetection 只读），
 * 协议握手与真实实测直接写观测记录，不拉起真实 CLI、不真的跑模型推理。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeInfo } from '../../shared/contracts'
import { RUNTIME_PROVIDER_IDS } from '../../shared/runtime-descriptors'
import { AdeStore } from '../db/store'
import { saveRuntimeLiveTestObservation, saveRuntimeProtocolObservation } from '../db/runtime-setup'
import {
  configureRuntimeCliResolver,
  invalidateRuntimeDetectionCache,
  resetRuntimeCliResolverForTests
} from '../runtime/cli-detector'
import { pickTeamMemberRuntime } from '../db/team-member-lifecycle'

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

/** 种一条协议握手观测：默认 verified，身份与缓存条目一致（不按失效处理）。 */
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
    version: info.version
  })
}

/** 种一条真实实测记录：身份与缓存条目一致（不按作废处理）。 */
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
    version: info.version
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
    expect(pickTeamMemberRuntime(storeC, projectIdC, 'coordinator', null).runtimeId).toBe('cli_codex')

    // 4d 都没实测、都没验证过握手（structured_cli 不需要握手）→ 最近一次成功运行从新到旧
    const storeD = newStore()
    const projectIdD = setupProject(storeD, [{ role: 'coordinator', runtimeId: 'local_builtin' }])
    const claudeD = cacheInfo({ id: 'cli_claude' })
    const geminiD = cacheInfo({ id: 'cli_gemini' })
    seedCache(claudeD, geminiD)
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
    const first = JSON.stringify(pickTeamMemberRuntime(store, projectId, 'coordinator', null))
    const second = JSON.stringify(pickTeamMemberRuntime(store, projectId, 'coordinator', null))
    expect(second).toBe(first)
    expect(JSON.parse(first).source).toBe('profile_pick')
  })
})
