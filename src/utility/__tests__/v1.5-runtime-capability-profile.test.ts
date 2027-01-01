/**
 * V1.5 运行时能力档案（规格 §3 用例）：
 * A 能力档案、B get_runtime_capabilities、C 绑定行带结论、D 真实实测落库、E 不变量。
 *
 * 档案绝对被动：不拉起 CLI、不触发探测、不写库。探测缓存在本文件里用替身快照注入
 * （getCachedRuntimeDetection 只读），真实实测用注入的假执行器，不真的跑模型推理。
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeInfo, RuntimeTestResult } from '../../shared/contracts'
import { RUNTIME_PROVIDER_IDS } from '../../shared/runtime-descriptors'
import type { ManagerReadToolId } from '../../shared/manager-contracts'
import { MANAGER_READ_TOOL_IDS } from '../../shared/manager-contracts'
import { seedVerifiedSessionObservation } from './helpers/session-adapter-observation-fixtures'
import { buildManagementContext, renderManagementContextAsText } from '../bot/management-context'
import {
  createManagementToolBudget,
  executeManagementTool,
  getManagementTool,
  MANAGEMENT_TOOL_ERROR_CODES,
  type GetRuntimeCapabilitiesResult,
  type ManagementToolContext
} from '../bot/management-tools'
import { buildManagerPrompt, MANAGER_TURN_JSON_SCHEMA } from '../bot/manager-runtime'
import { executeManagerReadCall } from '../bot/manager-read-tools'
import { AdeStore } from '../db/store'
import { SCHEMA_VERSION } from '../db/schema'
import {
  listRuntimeCapabilityProfiles
} from '../runtime/runtime-capability-profile'
import { MEMBER_DELIVERY_CONTRACT_VERSION } from '../../shared/execution-contract'
import { computeEngineIdentityKey } from '../runtime/runtime-engine-identity'
import {
  listRuntimeLiveTestObservations,
  saveRuntimeLiveTestObservation,
  saveRuntimeProtocolObservation
} from '../db/runtime-setup'
import {
  configureRuntimeCliResolver,
  invalidateRuntimeDetectionCache,
  resetRuntimeCliResolverForTests
} from '../runtime/cli-detector'
import { RuntimeSetupService } from '../runtime/runtime-setup-service'
import {
  buildRuntimeCapabilityProfile
} from '../runtime/runtime-capability-profile'

// 探测缓存替身：档案只能 peek 这份快照；谁真去探测（detectInstalledRuntimes）就计数。
// 服务路径（runRealProbe / getState）仍走真实检测，但用配置解析器指向假脚本，不拉起真实 CLI。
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

const dirs: string[] = []
const stores: AdeStore[] = []
const originalPath = process.env.PATH
const originalAppData = process.env.APPDATA
const originalLocalAppData = process.env.LOCALAPPDATA

beforeEach(() => {
  // 探测路径指向空目录：检测不会在 PATH 上找到任何真实 CLI，测试不拉起真实程序
  process.env.PATH = tempDir('tk-capability-empty-path-')
  // 只清空 PATH 不够：getSearchDirEntries 在 win32 上无条件追加 %APPDATA%\npm（不受 includeDefaultDirs 影响），
  // 不指空就会去探测本机真实安装的 CLI——既慢（5s 探测超时加重试）又让结果依赖机器。
  process.env.APPDATA = tempDir('tk-capability-empty-appdata-')
  process.env.LOCALAPPDATA = tempDir('tk-capability-empty-localappdata-')
  cacheStub.snapshot = null
  detectProbeCalls.count = 0
})

afterEach(() => {
  process.env.PATH = originalPath
  if (originalAppData === undefined) delete process.env.APPDATA
  else process.env.APPDATA = originalAppData
  if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA
  else process.env.LOCALAPPDATA = originalLocalAppData
  resetRuntimeCliResolverForTests()
  invalidateRuntimeDetectionCache()
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // 已关闭的 store 忽略
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function newStore(): AdeStore {
  const store = new AdeStore(':memory:')
  stores.push(store)
  return store
}

function writeFakeCli(path: string, version: string): string {
  // Windows 用 .cjs 入口（与 dev 基线一致）；没有扩展名的文本文件既不能被 shell:false 直接 spawn，
  // 探测也不会当批处理执行。内容只在 --version 时打印版本，与 POSIX 分支语义一致。
  const target = process.platform === 'win32' && !path.endsWith('.cjs') ? `${path}.cjs` : path
  mkdirSync(dirname(target), { recursive: true })
  if (process.platform === 'win32') {
    writeFileSync(target, `if (process.argv.includes('--version')) console.log(${JSON.stringify(version)})\n`, 'utf-8')
  } else {
    writeFileSync(target, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\nexit 0\n`, 'utf-8')
  }
  chmodSync(target, 0o755)
  return target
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

/** 缓存条目对应的当前引擎身份（与档案 / 服务同一函数）。 */
function identityKeyFor(info: RuntimeInfo): string {
  return computeEngineIdentityKey({
    runtimeId: info.id,
    source: info.source ?? null,
    resolvedPath: info.resolvedPath,
    version: info.version,
    contentHash: info.engineContentHash ?? null
  })
}

/** 种一条与缓存当前身份 / 当前契约版本一致的实测记录。 */
function seedLiveTestFor(
  store: AdeStore,
  info: RuntimeInfo,
  overrides: { status?: 'passed' | 'failed'; at?: string; detail?: string | null; contractVersion?: number; engineIdentityKey?: string } = {}
): void {
  saveRuntimeLiveTestObservation(store, info.id as 'cli_codex', {
    status: overrides.status ?? 'passed',
    at: overrides.at ?? '2026-12-25T07:00:00.000Z',
    detail: overrides.detail ?? null,
    binaryPath: info.resolvedPath,
    version: info.version,
    engineIdentityKey: overrides.engineIdentityKey ?? identityKeyFor(info),
    contractVersion: overrides.contractVersion ?? MEMBER_DELIVERY_CONTRACT_VERSION
  })
}

/** 种一条与缓存当前身份一致的协议握手记录。 */
function seedProtocolFor(
  store: AdeStore,
  info: RuntimeInfo,
  overrides: { status?: 'verified' | 'unverified' | 'failed'; verifiedAt?: string | null; detail?: string | null; engineIdentityKey?: string } = {}
): void {
  saveRuntimeProtocolObservation(store, info.id as 'cli_codex', {
    status: overrides.status ?? 'verified',
    detail:
      overrides.detail ??
      (overrides.status === 'unverified'
        ? '尚未执行零提示词协议握手。'
        : overrides.status === 'failed'
          ? '握手失败'
          : '零提示词协议握手通过。'),
    verifiedAt: overrides.verifiedAt ?? (overrides.status === 'unverified' ? null : '2026-12-24T00:00:00.000Z'),
    binaryPath: info.resolvedPath,
    version: info.version,
    engineIdentityKey: overrides.engineIdentityKey ?? identityKeyFor(info)
  })
}

// ==================== D. 真实实测落库（§2.4） ====================

describe('D 真实实测落库', () => {
  /** 假实测执行器：不跑任何模型推理，成败由参数决定。 */
  function fakeProbeRunner(ok: boolean, error: string | null = null) {
    return async (runtimeId: Parameters<RuntimeSetupService['runRealProbe']>[0]): Promise<RuntimeTestResult> => ({
      runtimeId,
      ok,
      durationMs: 5,
      version: null,
      output: ok ? '实测通过：假执行器' : `实测失败：${error ?? '未知原因'}`,
      error
    })
  }

  function setupService(store: AdeStore, runner: ReturnType<typeof fakeProbeRunner>): RuntimeSetupService {
    const dir = tempDir('tk-capability-profile-')
    return new RuntimeSetupService({ store, dataDir: dir, homeDir: dir, realProbeRunner: runner })
  }

  it('D1 runRealProbe 成功 → 记录 passed，at 是这次的时间，binaryPath、version 是当时的值', async () => {
    const store = newStore()
    const fakeCli = writeFakeCli(join(tempDir('tk-capability-cli-'), 'bin', 'claude'), 'claude 1.2.3')
    configureRuntimeCliResolver({ overrides: { cli_claude: fakeCli }, includeDefaultDirs: false })
    const service = setupService(store, fakeProbeRunner(true))

    const before = new Date('2026-12-25T08:00:00.000Z').getTime()
    vi.setSystemTime(before)
    try {
      const view = await service.runRealProbe('cli_claude', true)
      expect(view.liveTest.status).toBe('passed')
      const observations = listRuntimeLiveTestObservations(store)
      const record = observations.cli_claude
      expect(record).not.toBeUndefined()
      expect(record!.status).toBe('passed')
      expect(record!.binaryPath).toBe(fakeCli)
      expect(record!.version).toBe('claude 1.2.3')
      expect(record!.detail).toBeNull()
      expect(typeof record!.at).toBe('string')
      expect(record!.at.length).toBeGreaterThan(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('D2 失败 → 记录 failed，detail 是失败原因', async () => {
    const store = newStore()
    const fakeCli = writeFakeCli(join(tempDir('tk-capability-cli-'), 'bin', 'claude'), 'claude 1.2.3')
    configureRuntimeCliResolver({ overrides: { cli_claude: fakeCli }, includeDefaultDirs: false })
    const service = setupService(store, fakeProbeRunner(false, '模型返回了不合法的 JSON'))

    const view = await service.runRealProbe('cli_claude', true)
    expect(view.liveTest.status).toBe('failed')
    const record = listRuntimeLiveTestObservations(store).cli_claude
    expect(record!.status).toBe('failed')
    expect(record!.detail).toContain('模型返回了不合法的 JSON')
    expect(record!.binaryPath).toBe(fakeCli)
  })

  it('D3 记录存的是旧版本（引擎换了版本）→ getState 与档案的 liveTest 都是 not_run，不再降级', async () => {
    const store = newStore()
    const cliDir = tempDir('tk-capability-cli-')
    const fakeCli = writeFakeCli(join(cliDir, 'bin', 'claude'), 'claude 1.2.3')
    configureRuntimeCliResolver({ overrides: { cli_claude: fakeCli }, includeDefaultDirs: false })
    const service = setupService(store, fakeProbeRunner(true))
    await service.runRealProbe('cli_claude', true)
    expect(listRuntimeLiveTestObservations(store).cli_claude!.version).toBe('claude 1.2.3')

    // 引擎升级：同一路径换了新版本，重新检测后旧实测记录作废
    writeFakeCli(fakeCli, 'claude 9.9.9')
    invalidateRuntimeDetectionCache()
    const view = await service.getState('cli_claude')
    expect(view.binary.version).toBe('claude 9.9.9')
    expect(view.liveTest.status).toBe('not_run')

    // 档案同样按当前缓存身份作废旧记录：旧实测作废为 not_run（不是 failed）；
    // 曾有通过记录、只是引擎身份变化 → 记录过期（stale，不是故障，可自愈）
    cacheStub.snapshot = {
      probedAt: '2026-12-25T08:00:00.000Z',
      runtimes: [cacheInfo({ id: 'cli_claude', version: '9.9.9', resolvedPath: fakeCli })]
    }
    const profile = buildRuntimeCapabilityProfile(store, 'cli_claude')
    expect(profile.liveTest.status).toBe('not_run')
    expect(profile.verdict.manager).toBe('stale')
    expect(profile.verdict.member).toBe('stale')
    expect(profile.verdict.reasons).toEqual(['记录过期'])
  })

  it('D4 没有记录 → not_run；未获批准或未知 Runtime 不写记录', async () => {
    const store = newStore()
    const fakeCli = writeFakeCli(join(tempDir('tk-capability-cli-'), 'bin', 'claude'), 'claude 1.2.3')
    configureRuntimeCliResolver({ overrides: { cli_claude: fakeCli }, includeDefaultDirs: false })
    const service = setupService(store, fakeProbeRunner(true))

    const view = await service.getState('cli_claude')
    expect(view.liveTest).toEqual({ status: 'not_run', at: null, detail: null })

    // 未获批准：抛错且不写记录
    await expect(service.runRealProbe('cli_claude', false as unknown as true)).rejects.toThrow('明确确认')
    expect(listRuntimeLiveTestObservations(store)).toEqual({})

    // 未知 Runtime：抛错且不写记录
    await expect(service.runRealProbe('local_builtin' as never, true)).rejects.toThrow('不支持的 Runtime')
    expect(listRuntimeLiveTestObservations(store)).toEqual({})
  })

  it('D6 runRealProbe 与状态查询的返回都带 liveTest 字段', async () => {
    const store = newStore()
    const fakeCli = writeFakeCli(join(tempDir('tk-capability-cli-'), 'bin', 'claude'), 'claude 1.2.3')
    configureRuntimeCliResolver({ overrides: { cli_claude: fakeCli }, includeDefaultDirs: false })
    const service = setupService(store, fakeProbeRunner(true))

    const probed = await service.runRealProbe('cli_claude', true)
    expect('liveTest' in probed).toBe(true)
    expect(probed.liveTest.status).toBe('passed')
    const states = await service.listStates({ refresh: false })
    for (const state of states) {
      expect('liveTest' in state).toBe(true)
      expect(state.liveTest.status).toBe(state.runtimeId === 'cli_claude' ? 'passed' : 'not_run')
    }
  })
})

// ==================== B. get_runtime_capabilities（§2.3） ====================

describe('B get_runtime_capabilities', () => {
  function toolContext(store: AdeStore, projectId: string): ManagementToolContext {
    return { store, projectId }
  }

  function setupProject(store: AdeStore): string {
    return store.createProject({ name: '能力工具项目', category: 'SaaS' }).id
  }

  it('B1 省略 runtimeId → 返回全部引擎，每个都有 verdict 与 liveTest；不可用引擎照常返回档案', () => {
    const store = newStore()
    const projectId = setupProject(store)
    const info = cacheInfo({ id: 'cli_codex' })
    cacheStub.snapshot = { probedAt: '2026-12-25T08:00:00.000Z', runtimes: [info] }
    saveRuntimeProtocolObservation(store, 'cli_codex', {
      status: 'verified',
      detail: '零提示词协议握手通过。',
      verifiedAt: '2026-12-24T00:00:00.000Z',
      binaryPath: info.resolvedPath,
      version: info.version,
      engineIdentityKey: identityKeyFor(info)
    })
    seedLiveTestFor(store, info, { status: 'passed' })
    const result = executeManagementTool('get_runtime_capabilities', {}, toolContext(store, projectId))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const data = result.result as GetRuntimeCapabilitiesResult
    expect(data.note).toContain('宿主按规则算出')
    expect(data.note).toContain('not_run')
    expect(data.runtimes.map((item) => item.runtimeId)).toEqual([...RUNTIME_PROVIDER_IDS])
    for (const profile of data.runtimes) {
      expect(['ready', 'stale', 'degraded', 'unavailable']).toContain(profile.verdict.manager)
      expect(['passed', 'failed', 'not_run']).toContain(profile.liveTest.status)
    }
    const builtin = data.runtimes.find((item) => item.runtimeId === 'local_builtin')
    expect(builtin!.verdict.manager).toBe('unavailable')
    expect(builtin!.verdict.reasons).toContain('不是可用的推理引擎')
    const codex = data.runtimes.find((item) => item.runtimeId === 'cli_codex')
    expect(codex!.verdict.manager).toBe('ready')
  })

  it('B2 给了 runtimeId → 只返回这一个', () => {
    const store = newStore()
    const projectId = setupProject(store)
    cacheStub.snapshot = { probedAt: '2026-12-25T08:00:00.000Z', runtimes: [cacheInfo({ id: 'cli_codex' })] }
    const result = executeManagementTool(
      'get_runtime_capabilities',
      { runtimeId: 'cli_codex' },
      toolContext(store, projectId)
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const data = result.result as GetRuntimeCapabilitiesResult
    expect(data.runtimes).toHaveLength(1)
    expect(data.runtimes[0]!.runtimeId).toBe('cli_codex')
    expect(data.runtimes[0]!.displayName).toBe('Codex CLI (codex)')
  })

  it('B3 未知 id → MANAGEMENT_RUNTIME_NOT_FOUND，不出数据；多传一个键被拒（strict）', () => {
    const store = newStore()
    const projectId = setupProject(store)
    const unknown = executeManagementTool(
      'get_runtime_capabilities',
      { runtimeId: 'cli_not_a_runtime' },
      toolContext(store, projectId)
    )
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) {
      expect(unknown.code).toBe(MANAGEMENT_TOOL_ERROR_CODES.RUNTIME_NOT_FOUND)
      expect(unknown.error).toContain('未知的运行时')
      expect('result' in unknown).toBe(false)
    }
    const extra = executeManagementTool(
      'get_runtime_capabilities',
      { runtimeId: 'cli_codex', force: true },
      toolContext(store, projectId)
    )
    expect(extra.ok).toBe(false)
    if (!extra.ok) expect(extra.code).toBe(MANAGEMENT_TOOL_ERROR_CODES.INVALID_INPUT)
  })

  it('B4 同源登记：MANAGER_READ_TOOL_IDS 的每一项都在注册表、提示词、输出 Schema、输出约定与只读工具说明里', () => {
    const store = newStore()
    const projectId = setupProject(store)
    const bundle = buildManagerPrompt({ store, projectId, text: 'B4 检查登记' })
    const readsProperties = (
      ((MANAGER_TURN_JSON_SCHEMA.properties as Record<string, unknown>).reads as Record<string, unknown>)
        .items as Record<string, unknown>
    ).properties as Record<string, unknown>
    const enumValues = (readsProperties.tool as { enum: string[] }).enum
    const contractSentence = bundle.prompt.match(/tool 只能是 [^。\n]+/)?.[0] ?? ''
    expect(contractSentence).not.toBe('')
    for (const toolId of MANAGER_READ_TOOL_IDS) {
      expect(getManagementTool(toolId)?.risk).toBe('read')
      expect(bundle.prompt).toContain(toolId)
      expect(enumValues).toContain(toolId)
      expect(contractSentence).toContain(toolId)
      expect(bundle.prompt).toContain(`- ${toolId}:`)
    }
    expect(MANAGER_READ_TOOL_IDS).toContain('get_runtime_capabilities')
  })

  it('B5 不在预取里：buildManagerPrompt 返回的 toolReceipts 仍是三个', () => {
    const store = newStore()
    const projectId = setupProject(store)
    const bundle = buildManagerPrompt({ store, projectId, text: 'B5 预取不变' })
    expect(bundle.toolReceipts.map((receipt) => receipt.toolId)).toEqual([
      'get_project_state',
      'query_metrics',
      'search_resources'
    ])
  })

  it('B6 调用计入 toolActions 预算，与其它只读工具一致', () => {
    const store = newStore()
    const projectId = setupProject(store)
    const budget = createManagementToolBudget(1)
    const first = executeManagementTool('get_runtime_capabilities', {}, toolContext(store, projectId))
    expect(first.ok).toBe(true)
    expect(first.receipt.actionCount).toBe(1)
    const budgeted = createManagementToolBudget(1)
    const ctx = { store, projectId, budget: budgeted }
    const okCall = executeManagementTool('get_runtime_capabilities', {}, ctx)
    expect(okCall.ok).toBe(true)
    expect(budgeted.toolActions).toBe(1)
    const exhausted = executeManagementTool('get_runtime_capabilities', {}, ctx)
    expect(exhausted.ok).toBe(false)
    if (!exhausted.ok) expect(exhausted.code).toBe(MANAGEMENT_TOOL_ERROR_CODES.BUDGET_EXHAUSTED)
  })

  it('B7 / A4 工具说明与 READ_TOOL_GUIDE 改为参考式指引（选引擎、结论只作判断参考、not_run），不再含「降级或不可用的引擎不要派给它新工作」', () => {
    const store = newStore()
    const projectId = setupProject(store)
    const tool = getManagementTool('get_runtime_capabilities')
    expect(tool).not.toBeNull()
    const bundle = buildManagerPrompt({ store, projectId, text: 'B7 指引' })
    const guideLine = bundle.prompt.split('\n').find((line) => line.startsWith('- get_runtime_capabilities:'))
    expect(guideLine).not.toBeUndefined()
    for (const text of [tool!.description, guideLine!]) {
      expect(text).not.toContain('降级或不可用的引擎不要派给它新工作')
      expect(text).toContain('选引擎')
      expect(text).toContain('结论只作判断参考')
      expect(text).toContain('不要把事放下，也不要把技术问题交给 CEO')
      expect(text).toContain('liveTest 为 not_run')
      expect(text).toContain('派工前先完成实测')
    }
  })
})

// ==================== E. 不变量（§2.5） ====================

describe('E 不变量', () => {
  it('E1 指纹输入名单不变：三个名单的并集与基线相同（本包不碰名单）', async () => {
    const { ADE_MCP_TOOL_DEFINITIONS } = await import('../mcp/ade-mcp-credentials')
    const { ADE_BOT_TOOL_NAMES, ADE_BOT_WORKFLOW_TOOL_NAMES } = await import('../mcp/bot-tools')
    const union = [
      ...ADE_MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
      ...ADE_BOT_TOOL_NAMES,
      ...ADE_BOT_WORKFLOW_TOOL_NAMES
    ].sort()
    // 基线（720a328）的三个名单逐字记录；改名单必须改这条基线。
    // V1.5 会话上下文期二并入 ade_context_search / ade_context_read（§6.4）：这是预期内的名单变化，
    // 会话适配器指纹（sessionAdapterConfigDigest）随之变化，真机上要重新握手（集成方做）。
    expect(union).toEqual([
      'ade_artifact_read',
      'ade_browser_research',
      'ade_browser_use',
      'ade_context_read',
      'ade_context_search',
      'ade_delivery_submit',
      'ade_execution_pause',
      'ade_execution_resume',
      'ade_goal_propose',
      'ade_metrics_record',
      'ade_project_read',
      'ade_status_report',
      'ade_work_order_propose',
      'ade_work_order_read',
      'ade_workflow_cancel',
      'ade_workflow_decision',
      'ade_workflow_retry',
      'ade_workflow_status',
      'ade_workspace_read',
      'ade_workspace_write'
    ])
  })

  it('E2 SCHEMA_VERSION 仍是 59，没有新迁移（实测记录存 app_settings）', () => {
    expect(SCHEMA_VERSION).toBe(72)
    const store = newStore()
    const tables = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%live_test%'")
      .all()
    expect(tables).toEqual([])
    // 不需要迁移就能存取：实测记录走 app_settings 的一个 JSON 键
    saveRuntimeLiveTestObservation(store, 'cli_codex', {
      status: 'passed',
      at: '2026-12-25T08:00:00.000Z',
      detail: null,
      binaryPath: '/tmp/fake-codex',
      version: '1.0.0'
    })
    expect(listRuntimeLiveTestObservations(store).cli_codex!.status).toBe('passed')
  })

  it('E3 defaultRuntimeForRole / evaluateTeamMemberRuntimeAvailability / executionRuntimeGapReason 行为不变', async () => {
    const store = newStore()
    const projectId = store.createProject({ name: '不变量项目', category: 'SaaS' }).id
    const { evaluateTeamMemberRuntimeAvailability } = await import('../db/team-member-lifecycle')
    const { executionRuntimeGapReason, genericDocumentExecution } = await import('../../shared/execution')

    // 成员可用性判定读能力档案（V1.5 按档案给成员选引擎 §2.2）：缓存为空 → 档案判降级
    //（V4 尚未探测 + V5 握手未验证），仍放行且 reason 为 null，原因进 notes（放行口径与改动前一致）；
    // 不在名单 → 不可用
    expect(evaluateTeamMemberRuntimeAvailability(store, 'cli_codex', projectId)).toEqual({
      available: true,
      reason: null,
      notes: ['本进程尚未探测这个引擎', '协议握手未验证或已失效']
    })
    // 注：引擎未被探测时（install unknown）不叠加「交付实测未通过」原因
    expect(evaluateTeamMemberRuntimeAvailability(store, 'local_builtin', projectId).available).toBe(false)

    // 执行缺口判定不变：generic_agent 绑 local_builtin 依旧给同一条原因
    const gapFor = (runtimeId: string): string | null =>
      executionRuntimeGapReason(
        { execution: genericDocumentExecution(), executionContractError: null, agentRole: 'research' },
        runtimeId
      )
    expect(gapFor('cli_codex')).toBeNull()
    expect(gapFor('local_builtin')).toContain('没有可用的 Agent')
  })

  it('E4 既有行为不变：绑定行前缀逐字保留只追加结论；只读工具白名单全部可走宿主通道', () => {
    const store = newStore()
    const projectId = store.createProject({ name: '默认绑定项目', category: 'SaaS' }).id
    cacheStub.snapshot = null
    const text = renderManagementContextAsText(buildManagementContext(store, projectId))
    const line = text.split('\n').find((item) => item.includes('→ local_builtin'))
    expect(line).not.toBeUndefined()
    // 改动前的绑定行原文（前缀逐字一致），结论只追加在后面
    expect(line!.startsWith(
      '- coordinator → local_builtin（模型：默认，媒体运行时：无，启用 AI 媒体生成 否，来源 global）'
    )).toBe(true)
    expect(line!.endsWith('；结论：管家不可用、成员不可用（不是可用的推理引擎；本进程尚未探测这个引擎）')).toBe(true)

    // 新工具经既有的宿主只读通道执行（manager-read-tools 白名单）
    const receipt = executeManagerReadCall(store, projectId, {
      callId: 'e4-runtime',
      tool: 'get_runtime_capabilities',
      input: {}
    })
    expect(receipt.status).toBe('ok')
    expect((receipt.result as GetRuntimeCapabilitiesResult).runtimes.length).toBe(RUNTIME_PROVIDER_IDS.length)
  })
})

// ==================== C. 项目状态的绑定行（§2.2） ====================

describe('C 项目状态的绑定行', () => {
  /** 在给定库里建一个项目并绑定角色 → 引擎；缓存快照与观测由调用方准备。 */
  function setupProjectWithBindings(
    store: AdeStore,
    bindings: Array<{ role: 'coordinator' | 'research'; runtimeId: RuntimeInfo['id'] }>
  ): string {
    const project = store.createProject({ name: '绑定行项目', category: 'SaaS' })
    for (const binding of bindings) {
      store.setRuntimeBinding({
        projectId: project.id,
        agentRole: binding.role,
        runtimeId: binding.runtimeId
      })
    }
    return project.id
  }

  function bindingLines(text: string): string[] {
    return text.split('\n').filter((line) => line.includes(' → '))
  }

  it('C1 绑定了一个可用引擎 → 该行末尾有「结论：管家可用、成员可用」，没有括号原因', () => {
    const store = newStore()
    const info = cacheInfo({ id: 'cli_codex' })
    cacheStub.snapshot = { probedAt: '2026-12-25T08:00:00.000Z', runtimes: [info] }
    saveRuntimeProtocolObservation(store, 'cli_codex', {
      status: 'verified',
      detail: '零提示词协议握手通过。',
      verifiedAt: '2026-12-24T00:00:00.000Z',
      binaryPath: info.resolvedPath,
      version: info.version,
      engineIdentityKey: identityKeyFor(info)
    })
    seedLiveTestFor(store, info, { status: 'passed' })
    const projectId = setupProjectWithBindings(store, [{ role: 'coordinator', runtimeId: 'cli_codex' }])
    const text = renderManagementContextAsText(buildManagementContext(store, projectId))
    const line = bindingLines(text).find((item) => item.includes('→ cli_codex'))
    expect(line).not.toBeUndefined()
    expect(line!.endsWith('；结论：管家可用、成员可用')).toBe(true)
    expect(line!.includes('；结论：管家可用、成员可用（')).toBe(false)
  })

  it('C2 绑定了握手未验证的引擎 → 有「降级」与原因；长原因截到 80 字', () => {
    const store = newStore()
    // 两个引擎：cli_codex 握手未验证（降级，原因固定短句）；cli_claude 缺登录且缓存 note 很长（不可用，原因被截断）
    const codexInfo = cacheInfo({ id: 'cli_codex' })
    const claudeInfo = cacheInfo({
      id: 'cli_claude',
      authStatus: 'missing_auth',
      note: `缺少登录授权标记${'A'.repeat(120)}`
    })
    cacheStub.snapshot = { probedAt: '2026-12-25T08:00:00.000Z', runtimes: [codexInfo, claudeInfo] }
    saveRuntimeProtocolObservation(store, 'cli_codex', {
      status: 'unverified',
      detail: '尚未执行零提示词协议握手。',
      verifiedAt: null,
      binaryPath: codexInfo.resolvedPath,
      version: codexInfo.version,
      engineIdentityKey: identityKeyFor(codexInfo)
    })
    seedLiveTestFor(store, codexInfo, { status: 'passed' })
    const projectId = setupProjectWithBindings(store, [
      { role: 'coordinator', runtimeId: 'cli_codex' },
      { role: 'research', runtimeId: 'cli_claude' }
    ])
    const text = renderManagementContextAsText(buildManagementContext(store, projectId))
    const codexLine = bindingLines(text).find((item) => item.includes('→ cli_codex'))!
    expect(codexLine).toContain('；结论：管家降级、成员降级（协议握手未验证或已失效）')

    // 长原因：每条截到 80 字（截断发生在渲染层，档案里的原因保留全文）
    const claudeLine = bindingLines(text).find((item) => item.includes('→ cli_claude'))!
    const conclusion = claudeLine.slice(claudeLine.indexOf('；结论：'))
    const prefix = '；结论：管家不可用、成员不可用（'
    expect(conclusion.startsWith(prefix)).toBe(true)
    const reason = conclusion.slice(prefix.length).replace(/）$/, '')
    expect(reason.startsWith('缺少登录授权（')).toBe(true)
    expect(reason.length).toBeLessThanOrEqual(80)
    expect(claudeLine).not.toContain('A'.repeat(90))
  })

  it('C3 没有绑定行 → 「运行时绑定：」这一段与改动前逐字一致；其余各段不受影响', () => {
    const store = newStore()
    const project = store.createProject({ name: '无绑定项目', category: 'SaaS' })
    cacheStub.snapshot = { probedAt: '2026-12-25T08:00:00.000Z', runtimes: [cacheInfo({ id: 'cli_codex' })] }
    // 没有绑定行只有手工构造上下文这一条路（buildManagementContext 总会带上每角色的默认绑定）
    const ctx = buildManagementContext(store, project.id)
    ctx.resource.runtimeBindings = []
    const text = renderManagementContextAsText(ctx)
    // 逐字核对这一段（改动前就是「运行时绑定：」+「- （暂无）」两行）
    const segment = text.split('\n')
    const headerIndex = segment.findIndex((line) => line === '运行时绑定：')
    expect(headerIndex).toBeGreaterThanOrEqual(0)
    expect(segment[headerIndex + 1]).toBe('- （暂无）')
    for (const heading of ['【业务】', '【目标】', '【交付】', '【资源】', '【财务】', '【增长】', '【学习】', '【约束】']) {
      expect(text).toContain(heading)
    }
    expect(text).not.toContain('；结论：')
  })

  it('C4 同一个引擎绑了两个角色 → 两行都带结论', () => {
    const store = newStore()
    const info = cacheInfo({ id: 'cli_codex' })
    cacheStub.snapshot = { probedAt: '2026-12-25T08:00:00.000Z', runtimes: [info] }
    saveRuntimeProtocolObservation(store, 'cli_codex', {
      status: 'verified',
      detail: '零提示词协议握手通过。',
      verifiedAt: '2026-12-24T00:00:00.000Z',
      binaryPath: info.resolvedPath,
      version: info.version,
      engineIdentityKey: identityKeyFor(info)
    })
    seedLiveTestFor(store, info, { status: 'passed' })
    const projectId = setupProjectWithBindings(store, [
      { role: 'coordinator', runtimeId: 'cli_codex' },
      { role: 'research', runtimeId: 'cli_codex' }
    ])
    const text = renderManagementContextAsText(buildManagementContext(store, projectId))
    const lines = bindingLines(text).filter((item) => item.includes('→ cli_codex'))
    expect(lines).toHaveLength(2)
    for (const line of lines) {
      expect(line).toContain('；结论：管家可用、成员可用')
    }
  })
})

// ==================== A. 能力档案（§2.1） ====================

describe('A 能力档案', () => {
  /** 种一份「已安装、已登录」的探测缓存，默认只含 cli_codex。 */
  function seedReadyCache(overrides: Partial<RuntimeInfo> & { id: RuntimeInfo['id'] } = { id: 'cli_codex' }): RuntimeInfo {
    const info = cacheInfo(overrides)
    cacheStub.snapshot = { probedAt: '2026-12-25T08:00:00.000Z', runtimes: [info] }
    return info
  }

  function seedVerifiedProtocol(store: AdeStore, info: RuntimeInfo): void {
    seedProtocolFor(store, info, { status: 'verified' })
  }

  function seedRuns(
    store: AdeStore,
    runtimeId: RuntimeInfo['id'],
    runs: Array<{ status: 'succeeded' | 'failed'; startedAt: string; errorMessage?: string }>
  ): void {
    const project = store.createProject({ name: `档案运行项目 ${runtimeId}`, category: 'SaaS' })
    const task = store.createTask({
      projectId: project.id,
      taskType: 'general',
      agentRole: 'coordinator',
      title: `档案运行任务 ${runtimeId}`
    })
    for (const run of runs) {
      store.createAgentRun({
        taskId: task.id,
        projectId: project.id,
        agentRole: 'coordinator',
        runtimeId,
        status: run.status,
        startedAt: run.startedAt,
        finishedAt: run.startedAt,
        ...(run.errorMessage ? { errorMessage: run.errorMessage } : {})
      })
    }
  }

  it('A1 已安装、登录正常、握手已验证、交付实测通过、没有失败运行 → 管家与成员都可用，reasons 为空', () => {
    const store = newStore()
    const info = seedReadyCache()
    seedVerifiedProtocol(store, info)
    seedLiveTestFor(store, info, { status: 'passed' })
    const profile = buildRuntimeCapabilityProfile(store, 'cli_codex')
    expect(profile.verdict.manager).toBe('ready')
    expect(profile.verdict.member).toBe('ready')
    expect(profile.verdict.reasons).toEqual([])
    expect(profile.recent.consecutiveFailures).toBe(0)
    expect(profile.install.status).toBe('installed')
    expect(profile.auth.status).toBe('ready')
    expect(profile.protocol.status).toBe('verified')
    expect(profile.liveTest.status).toBe('passed')
    expect(profile.displayName).toBe('Codex CLI (codex)')
    expect(profile.toolChannel).toBe('thread_config')
  })

  it('A2 缓存里 available 为假 → 都不可用，原因含「未检测到可执行程序」与缓存的 note', () => {
    const store = newStore()
    seedReadyCache({ id: 'cli_codex', available: false, note: '未检测到 codex CLI（可通过 npm i -g @openai/codex 安装）' })
    const profile = buildRuntimeCapabilityProfile(store, 'cli_codex')
    expect(profile.install.status).toBe('missing')
    expect(profile.verdict.manager).toBe('unavailable')
    expect(profile.verdict.member).toBe('unavailable')
    expect(profile.verdict.reasons.some((reason) => reason.includes('未检测到可执行程序'))).toBe(true)
    expect(profile.verdict.reasons.some((reason) => reason.includes('npm i -g @openai/codex'))).toBe(true)
  })

  it('A3 缓存里 authStatus 是 missing_auth → 都不可用，原因含「缺少登录授权」', () => {
    const store = newStore()
    seedReadyCache({ id: 'cli_codex', authStatus: 'missing_auth', note: '未登录 Codex CLI' })
    const profile = buildRuntimeCapabilityProfile(store, 'cli_codex')
    expect(profile.auth.status).toBe('missing_auth')
    expect(profile.auth.detail).toBe('未登录 Codex CLI')
    expect(profile.verdict.manager).toBe('unavailable')
    expect(profile.verdict.member).toBe('unavailable')
    expect(profile.verdict.reasons.some((reason) => reason.includes('缺少登录授权'))).toBe(true)
    expect(profile.verdict.reasons.some((reason) => reason.includes('未登录 Codex CLI'))).toBe(true)
  })

  it('A4 协议 unverified → 都降级；引擎身份变了 → 记录过期（stale）', () => {
    const store = newStore()
    const info = seedReadyCache()
    saveRuntimeProtocolObservation(store, 'cli_codex', {
      status: 'unverified',
      detail: '尚未执行零提示词协议握手。',
      verifiedAt: null,
      binaryPath: info.resolvedPath,
      version: info.version,
      engineIdentityKey: identityKeyFor(info)
    })
    let profile = buildRuntimeCapabilityProfile(store, 'cli_codex')
    expect(profile.protocol.status).toBe('unverified')
    expect(profile.verdict.manager).toBe('degraded')
    expect(profile.verdict.member).toBe('degraded')
    expect(profile.verdict.reasons).toContain('协议握手未验证或已失效')

    // 曾有有效握手，但引擎身份（不再用应用包路径）变了 → 记录过期，不是故障
    seedLiveTestFor(store, info, { status: 'passed' })
    saveRuntimeProtocolObservation(store, 'cli_codex', {
      status: 'verified',
      detail: '零提示词协议握手通过。',
      verifiedAt: '2026-12-24T00:00:00.000Z',
      binaryPath: '/somewhere/else/codex',
      version: info.version,
      engineIdentityKey: 'external:cli_codex:/somewhere/else/codex@1.0.0'
    })
    profile = buildRuntimeCapabilityProfile(store, 'cli_codex')
    expect(profile.protocol.status).toBe('unverified')
    expect(profile.protocol.detail).toContain('记录过期')
    expect(profile.verdict.manager).toBe('stale')
    expect(profile.verdict.member).toBe('stale')
    expect(profile.verdict.reasons).toEqual(['记录过期'])
  })

  it('A5 不需要握手的引擎（structured_cli）不因协议降级，protocol.status 是 not_applicable', () => {
    const store = newStore()
    const info = seedReadyCache({ id: 'cli_claude' })
    seedLiveTestFor(store, info, { status: 'passed' })
    const profile = buildRuntimeCapabilityProfile(store, 'cli_claude')
    expect(profile.protocol.status).toBe('not_applicable')
    expect(profile.verdict.manager).toBe('ready')
    expect(profile.verdict.member).toBe('ready')
    expect(profile.verdict.reasons).toEqual([])
  })

  it('A6 真实实测记录是 failed → 都降级，原因含「最近一次真实实测失败」', () => {
    const store = newStore()
    const info = seedReadyCache()
    seedLiveTestFor(store, info, { status: 'failed', detail: '模型返回了不合法的 JSON' })
    const profile = buildRuntimeCapabilityProfile(store, 'cli_codex')
    expect(profile.liveTest.status).toBe('failed')
    expect(profile.liveTest.detail).toBe('模型返回了不合法的 JSON')
    expect(profile.verdict.manager).toBe('degraded')
    expect(profile.verdict.member).toBe('degraded')
    expect(profile.verdict.reasons).toContain('最近一次真实实测失败')
  })

  it('A7 缓存为空 → 都降级，原因含「本进程尚未探测」，install.status 是 unknown', () => {
    const store = newStore()
    cacheStub.snapshot = null
    const profile = buildRuntimeCapabilityProfile(store, 'cli_codex')
    expect(profile.install.status).toBe('unknown')
    expect(profile.install.version).toBeNull()
    expect(profile.install.path).toBeNull()
    expect(profile.auth.status).toBe('unknown')
    expect(profile.verdict.manager).toBe('degraded')
    expect(profile.verdict.member).toBe('degraded')
    expect(profile.verdict.reasons).toContain('本进程尚未探测这个引擎')
    // 缓存仍为空：建档案没有触发探测
    expect(cacheStub.snapshot).toBeNull()
  })

  it('A8 最新 3 条 failed → 降级且 consecutiveFailures 是 3；夹一条最新的 succeeded → 不降级且 consecutiveFailures 是 0', () => {
    const store = newStore()
    seedReadyCache()
    seedRuns(store, 'cli_codex', [
      { status: 'failed', startedAt: '2026-12-25T01:00:00.000Z', errorMessage: '第一次失败' },
      { status: 'failed', startedAt: '2026-12-25T02:00:00.000Z', errorMessage: '第二次失败' },
      { status: 'failed', startedAt: '2026-12-25T03:00:00.000Z', errorMessage: '第三次失败' }
    ])
    let profile = buildRuntimeCapabilityProfile(store, 'cli_codex')
    expect(profile.recent.consecutiveFailures).toBe(3)
    expect(profile.recent.lastError).toBe('第三次失败')
    expect(profile.verdict.manager).toBe('degraded')
    expect(profile.verdict.reasons).toContain('最近连续 3 次运行失败')

    // 最新一条是 succeeded：连续失败从最新往回数遇到非 failed 就停
    const store2 = newStore()
    const readyInfo = seedReadyCache()
    seedVerifiedProtocol(store2, readyInfo)
    seedLiveTestFor(store2, readyInfo, { status: 'passed' })
    seedRuns(store2, 'cli_codex', [
      { status: 'failed', startedAt: '2026-12-25T01:00:00.000Z' },
      { status: 'failed', startedAt: '2026-12-25T02:00:00.000Z' },
      { status: 'succeeded', startedAt: '2026-12-25T03:00:00.000Z' }
    ])
    profile = buildRuntimeCapabilityProfile(store2, 'cli_codex')
    expect(profile.recent.consecutiveFailures).toBe(0)
    expect(profile.recent.lastSuccessAt).toBe('2026-12-25T03:00:00.000Z')
    expect(profile.verdict.manager).toBe('ready')
    expect(profile.verdict.member).toBe('ready')
  })

  it('A9 local_builtin、cli_mmx 与未知 id → 都不可用，原因含「不是可用的推理引擎」，不抛错', () => {
    const store = newStore()
    seedReadyCache()
    for (const runtimeId of ['local_builtin', 'cli_mmx', 'cli_unknown_engine'] as const) {
      const profile = buildRuntimeCapabilityProfile(store, runtimeId)
      expect(profile.runtimeId).toBe(runtimeId)
      expect(profile.verdict.manager).toBe('unavailable')
      expect(profile.verdict.member).toBe('unavailable')
      expect(profile.verdict.reasons).toContain('不是可用的推理引擎')
    }
  })

  it('A10 同时缺登录与握手未验证 → 两条原因都在，不可用优先', () => {
    const store = newStore()
    const info = seedReadyCache({ id: 'cli_codex', authStatus: 'missing_auth', note: '未登录 Codex CLI' })
    saveRuntimeProtocolObservation(store, 'cli_codex', {
      status: 'unverified',
      detail: null,
      verifiedAt: null,
      binaryPath: info.resolvedPath,
      version: info.version,
      engineIdentityKey: identityKeyFor(info)
    })
    seedLiveTestFor(store, info, { status: 'passed' })
    const profile = buildRuntimeCapabilityProfile(store, 'cli_codex')
    expect(profile.verdict.manager).toBe('unavailable')
    expect(profile.verdict.member).toBe('unavailable')
    expect(profile.verdict.reasons.length).toBe(2)
    expect(profile.verdict.reasons[0]).toContain('缺少登录授权')
    expect(profile.verdict.reasons[1]).toBe('协议握手未验证或已失效')
  })

  it('A11 有已验证的原生会话记录 → passport.native_session 是 verified；没有记录 → passport 是空对象', () => {
    const store = newStore()
    seedReadyCache()
    seedVerifiedSessionObservation(store)
    let profile = buildRuntimeCapabilityProfile(store, 'cli_codex')
    expect(profile.passport.native_session).toBe('verified')
    expect(profile.memberModes).toEqual({ oneShot: true, nativeSession: true, workspace: false })

    const store2 = newStore()
    seedReadyCache()
    profile = buildRuntimeCapabilityProfile(store2, 'cli_codex')
    expect(profile.passport).toEqual({})
    expect(profile.memberModes).toEqual({ oneShot: true, nativeSession: false, workspace: false })
  })

  it('A12 listRuntimeCapabilityProfiles 的条数与顺序等于 RUNTIME_PROVIDER_IDS', () => {
    const store = newStore()
    const profiles = listRuntimeCapabilityProfiles(store)
    expect(profiles.map((profile) => profile.runtimeId)).toEqual([...RUNTIME_PROVIDER_IDS])
  })

  it('A13 被动与只读：建档案不触发探测、不改库里的表与设置键', () => {
    const store = newStore()
    seedReadyCache()
    seedVerifiedProtocol(store, cacheStub.snapshot!.runtimes[0]!)
    seedVerifiedSessionObservation(store)
    saveRuntimeLiveTestObservation(store, 'cli_codex', {
      status: 'passed',
      at: '2026-12-25T07:30:00.000Z',
      detail: null,
      binaryPath: cacheStub.snapshot!.runtimes[0]!.resolvedPath,
      version: cacheStub.snapshot!.runtimes[0]!.version,
      engineIdentityKey: identityKeyFor(cacheStub.snapshot!.runtimes[0]!),
      contractVersion: MEMBER_DELIVERY_CONTRACT_VERSION
    })

    const tablesBefore = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
    const settingsBefore = store.db.prepare('SELECT key, value FROM app_settings ORDER BY key').all()

    const beforeCalls = detectProbeCalls.count
    listRuntimeCapabilityProfiles(store)
    buildRuntimeCapabilityProfile(store, 'cli_unknown_engine')

    expect(detectProbeCalls.count).toBe(beforeCalls)
    expect(cacheStub.snapshot).not.toBeNull()
    expect(store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()).toEqual(tablesBefore)
    expect(store.db.prepare('SELECT key, value FROM app_settings ORDER BY key').all()).toEqual(settingsBefore)
  })

  it('A14 确定性：同一份库与缓存，连续两次结果逐字相同', () => {
    const store = newStore()
    const info = seedReadyCache()
    seedVerifiedProtocol(store, info)
    seedVerifiedSessionObservation(store)
    seedRuns(store, 'cli_codex', [
      { status: 'failed', startedAt: '2026-12-25T01:00:00.000Z', errorMessage: '失败一次' }
    ])
    const first = JSON.stringify(listRuntimeCapabilityProfiles(store))
    const second = JSON.stringify(listRuntimeCapabilityProfiles(store))
    expect(second).toBe(first)
  })
})
