/**
 * V1.5 管家自主运营 包 B（MAO-02、04、09 去重）验收用例：
 * - B1–B5 能力结论四档、引擎身份、自动重验、成功刷新、可用性
 * - C1 交付实测；C2 邀请自动实测 / 批准；C3 存量成员实测状态与 readiness；C4 去重；C5 绑引擎入口
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { RuntimeInfo, RuntimeTestResult } from '../../shared/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MEMBER_DELIVERY_CONTRACT_VERSION } from '../../shared/execution-contract'
import { AdeStore } from '../db/store'
import {
  listRuntimeLiveTestObservations,
  listRuntimeProtocolObservations,
  saveRuntimeLiveTestObservation,
  saveRuntimeProtocolObservation
} from '../db/runtime-setup'
import { computeEngineIdentityKey } from '../runtime/runtime-engine-identity'
import {
  buildRuntimeCapabilityProfile,
  evaluateRuntimeCapabilityVerdict
} from '../runtime/runtime-capability-profile'
import {
  MEMBER_DELIVERY_LIVE_TEST_PROMPT,
  runMemberDeliveryLiveTest
} from '../runtime/member-delivery-live-test'
import type { runStructuredCli } from '../runtime/cli-runner'
import {
  configureRuntimeCliResolver,
  detectInstalledRuntimes,
  invalidateRuntimeDetectionCache,
  resetRuntimeCliResolverForTests
} from '../runtime/cli-detector'
import { RuntimeSetupService } from '../runtime/runtime-setup-service'
import {
  REVERIFY_DISABLED_ENV,
  reverifyStaleProtocolsOnStartup
} from '../runtime/protocol-reverify'
import {
  evaluateTeamMemberRuntimeAvailability,
  inviteTeamMember
} from '../db/team-member-lifecycle'
import { AgentSessionService } from '../agent-session/service'
import type { AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'

// 探测缓存替身：档案只 peek 这份快照；B2 的服务路径仍走真实检测（用假 CLI + 解析器覆盖）
const cacheStub: { snapshot: { probedAt: string; runtimes: RuntimeInfo[] } | null } = {
  snapshot: null
}

vi.mock('../runtime/cli-detector', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtime/cli-detector')>()
  return {
    ...actual,
    getCachedRuntimeDetection: vi.fn(() => cacheStub.snapshot)
  }
})

const stores: AdeStore[] = []
const tempDirs: string[] = []

beforeEach(() => {
  // 不拉起真实 CLI：本文件的用例都注入替身 runner / 替身缓存 / 假 CLI
  vi.stubEnv('PATH', '/tk-mao-b-empty-path')
  cacheStub.snapshot = null
})

afterEach(() => {
  vi.unstubAllEnvs()
  resetRuntimeCliResolverForTests()
  invalidateRuntimeDetectionCache()
  cacheStub.snapshot = null
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // 已关闭的 store 忽略
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function newStore(): AdeStore {
  const store = new AdeStore(':memory:')
  stores.push(store)
  return store
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeFakeCli(path: string, version: string): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\nexit 0\n`, 'utf-8')
  chmodSync(path, 0o755)
  return path
}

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

function seedProtocol(
  store: AdeStore,
  info: RuntimeInfo,
  overrides: {
    status?: 'verified' | 'unverified' | 'failed'
    engineIdentityKey?: string
    verifiedAt?: string | null
    detail?: string | null
  } = {}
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

function seedLiveTest(
  store: AdeStore,
  info: RuntimeInfo,
  overrides: {
    status?: 'passed' | 'failed'
    engineIdentityKey?: string
    contractVersion?: number
    at?: string
    detail?: string | null
  } = {}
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

function fakeCliRunner(payload: unknown, modelUsed: string | null = 'test-model'): typeof runStructuredCli {
  return (async () => ({
    data: payload,
    rawOutput: JSON.stringify(payload),
    modelUsed,
    durationMs: 12
  })) as unknown as typeof runStructuredCli
}

const LIVE_TEST_IDENTITY = {
  resolvedPath: '/tmp/mao-b-fake-claude',
  version: 'claude 1.2.3'
}

function expectedIdentityKey(): string {
  return computeEngineIdentityKey({
    runtimeId: 'cli_claude',
    resolvedPath: LIVE_TEST_IDENTITY.resolvedPath,
    version: LIVE_TEST_IDENTITY.version
  })
}

describe('C1 成员交付实测', () => {
  it('C1a 合法 {summary, body} → passed，记录带引擎身份与契约版本', async () => {
    const store = newStore()
    const result = await runMemberDeliveryLiveTest(store, 'cli_claude', {
      cliRunnerOverride: fakeCliRunner({ summary: '交付完成', body: '这是完整正文' }),
      identity: LIVE_TEST_IDENTITY
    })
    expect(result.ok).toBe(true)
    expect(result.error).toBeNull()
    expect(result.output).toContain('成员式交付解析通过')
    const record = listRuntimeLiveTestObservations(store).cli_claude!
    expect(record.status).toBe('passed')
    expect(record.detail).toBeNull()
    expect(record.engineIdentityKey).toBe(expectedIdentityKey())
    expect(record.contractVersion).toBe(MEMBER_DELIVERY_CONTRACT_VERSION)
    expect(record.binaryPath).toBe(LIVE_TEST_IDENTITY.resolvedPath)
    expect(record.version).toBe(LIVE_TEST_IDENTITY.version)
  })

  it('C1b 缺 summary → failed 并记录原因「交付缺 summary」，仍带身份与契约版本', async () => {
    const store = newStore()
    const result = await runMemberDeliveryLiveTest(store, 'cli_claude', {
      cliRunnerOverride: fakeCliRunner({ body: '只有正文没有摘要' }),
      identity: LIVE_TEST_IDENTITY
    })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('交付缺 summary')
    const record = listRuntimeLiveTestObservations(store).cli_claude!
    expect(record.status).toBe('failed')
    expect(record.detail).toContain('交付缺 summary')
    expect(record.engineIdentityKey).toBe(expectedIdentityKey())
    expect(record.contractVersion).toBe(MEMBER_DELIVERY_CONTRACT_VERSION)
  })

  it('C1c 空 body 同样 failed；提示词与真实成员交付同一协议句', async () => {
    const store = newStore()
    const result = await runMemberDeliveryLiveTest(store, 'cli_claude', {
      cliRunnerOverride: fakeCliRunner({ summary: '看似完成', body: '   ' }),
      identity: LIVE_TEST_IDENTITY
    })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('交付缺 body')
    expect(MEMBER_DELIVERY_LIVE_TEST_PROMPT).toContain('请只输出一个 JSON 对象，字段为 summary 和 body')
    expect(MEMBER_DELIVERY_LIVE_TEST_PROMPT).toContain('交付键：delivery')
  })

  it('C1d 非推理引擎 / 缺少可执行入口 → failed 且不假装通过', async () => {
    const store = newStore()
    const builtin = await runMemberDeliveryLiveTest(store, 'local_builtin', {
      cliRunnerOverride: fakeCliRunner({ summary: 'x', body: 'y' })
    })
    expect(builtin.ok).toBe(false)
    expect(builtin.error).toContain('不是可执行成员交付的推理引擎')
    const missing = await runMemberDeliveryLiveTest(store, 'cli_claude', {
      resolveOverride: () => null
    })
    expect(missing.ok).toBe(false)
    expect(missing.error).toContain('无法实测')
    expect(listRuntimeLiveTestObservations(store).cli_claude?.status).toBe('failed')
  })
})

// ==================== B1 能力结论四档 ====================

describe('B1 能力结论四档', () => {
  it('B1a 协议记录引擎身份变了（曾有有效记录）→ stale 且原因「记录过期」', () => {
    const store = newStore()
    const info = cacheInfo({ id: 'cli_codex' })
    seedCache(info)
    seedProtocol(store, info, { engineIdentityKey: 'external:cli_codex:/old/path@0.9.0' })
    seedLiveTest(store, info, { status: 'passed' })
    const profile = buildRuntimeCapabilityProfile(store, 'cli_codex')
    expect(profile.verdict.manager).toBe('stale')
    expect(profile.verdict.member).toBe('stale')
    expect(profile.verdict.reasons).toContain('记录过期')
    expect(profile.verdict.reasons).not.toContain('协议握手未验证或已失效')
  })

  it('B1b 无协议记录 / 握手 failed / 交付实测 failed → degraded；缺登录 → unavailable；正常 → ready', () => {
    const storeNoRecord = newStore()
    const codex = cacheInfo({ id: 'cli_codex' })
    seedCache(codex)
    const none = buildRuntimeCapabilityProfile(storeNoRecord, 'cli_codex')
    expect(none.verdict.manager).toBe('degraded')
    expect(none.verdict.reasons).toContain('协议握手未验证或已失效')

    const storeFailed = newStore()
    seedCache(codex)
    seedProtocol(storeFailed, codex, { status: 'failed' })
    seedLiveTest(storeFailed, codex, { status: 'passed' })
    const failed = buildRuntimeCapabilityProfile(storeFailed, 'cli_codex')
    expect(failed.verdict.manager).toBe('degraded')
    expect(failed.verdict.reasons).toContain('协议握手未验证或已失效')

    const storeLiveFailed = newStore()
    seedCache(codex)
    seedProtocol(storeLiveFailed, codex, { status: 'verified' })
    seedLiveTest(storeLiveFailed, codex, { status: 'failed', detail: '交付缺 summary' })
    const liveFailed = buildRuntimeCapabilityProfile(storeLiveFailed, 'cli_codex')
    expect(liveFailed.verdict.manager).toBe('degraded')
    expect(liveFailed.verdict.reasons).toContain('最近一次真实实测失败')

    const storeNoAuth = newStore()
    seedCache(cacheInfo({ id: 'cli_codex', authStatus: 'missing_auth', note: '未登录 Codex CLI' }))
    const noAuth = buildRuntimeCapabilityProfile(storeNoAuth, 'cli_codex')
    expect(noAuth.verdict.manager).toBe('unavailable')
    expect(noAuth.verdict.member).toBe('unavailable')
    expect(noAuth.verdict.reasons.join('；')).toContain('缺少登录授权')

    const storeReady = newStore()
    seedCache(codex)
    seedProtocol(storeReady, codex, { status: 'verified' })
    seedLiveTest(storeReady, codex, { status: 'passed' })
    const ready = buildRuntimeCapabilityProfile(storeReady, 'cli_codex')
    expect(ready.verdict.manager).toBe('ready')
    expect(ready.verdict.member).toBe('ready')
    expect(ready.verdict.reasons).toEqual([])
  })

  it('B1c 优先级 unavailable > degraded > stale > ready；stale 不被降级原因盖过', () => {
    const store = newStore()
    const info = cacheInfo({ id: 'cli_codex' })
    seedCache(info)
    seedProtocol(store, info, { engineIdentityKey: 'old' })
    seedLiveTest(store, info, { status: 'passed' })
    // 直接构造规则入参：同时 stale 与 degraded → degraded 优先，原因按命中顺序列出
    const mixed = evaluateRuntimeCapabilityVerdict({
      listedReasoningRuntime: true,
      cacheEntryPresent: true,
      installStatus: 'installed',
      cacheNote: null,
      authStatus: 'ready',
      driverNeedsProtocol: true,
      protocolStatus: 'unverified',
      liveTestStatus: 'failed',
      consecutiveFailures: 0,
      protocolRecordExpired: true,
      liveTestRecordExpired: false
    })
    expect(mixed.manager).toBe('degraded')
    expect(mixed.reasons).toContain('记录过期')
    expect(mixed.reasons).toContain('最近一次真实实测失败')
  })
})

// ==================== B4 引擎身份不含应用包路径 ====================

describe('B4 引擎身份与契约版本', () => {
  const bundled = (overrides: Partial<RuntimeInfo> = {}): RuntimeInfo =>
    cacheInfo({
      id: 'cli_dsh',
      source: 'bundled',
      version: '0.3.0-rc.3',
      engineContentHash: 'hash-a',
      resolvedPath: '/old/TK-Money.app/Contents/Resources/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js',
      ...overrides
    })

  it('B4a 内置引擎重打包（路径变、版本与内容哈希不变）不使记录过期', () => {
    const store = newStore()
    const oldInfo = bundled()
    seedCache(oldInfo)
    seedProtocol(store, oldInfo)
    seedLiveTest(store, oldInfo)
    expect(buildRuntimeCapabilityProfile(store, 'cli_dsh').verdict.manager).toBe('ready')

    seedCache(
      bundled({
        resolvedPath: '/new/TK-Money.app/Contents/Resources/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js'
      })
    )
    const profile = buildRuntimeCapabilityProfile(store, 'cli_dsh')
    expect(profile.verdict.manager).toBe('ready')
    expect(profile.verdict.reasons).toEqual([])
  })

  it('B4b 引擎版本 / 内容哈希变化 → 记录过期', () => {
    const store = newStore()
    const info = bundled()
    seedCache(info)
    seedProtocol(store, info)
    seedLiveTest(store, info)

    seedCache(bundled({ engineContentHash: 'hash-b' }))
    const hashChanged = buildRuntimeCapabilityProfile(store, 'cli_dsh')
    expect(hashChanged.verdict.manager).toBe('stale')
    expect(hashChanged.verdict.reasons).toContain('记录过期')

    seedCache(bundled({ version: '0.3.0-rc.4' }))
    const versionChanged = buildRuntimeCapabilityProfile(store, 'cli_dsh')
    expect(versionChanged.verdict.manager).toBe('stale')
    expect(versionChanged.verdict.reasons).toContain('记录过期')
  })

  it('B4c 交付契约版本变化 → 交付实测记录过期（stale）；外部 CLI 路径变化也过期', () => {
    const store = newStore()
    const info = bundled()
    seedCache(info)
    seedProtocol(store, info)
    seedLiveTest(store, info, { contractVersion: MEMBER_DELIVERY_CONTRACT_VERSION - 1 })
    const contractChanged = buildRuntimeCapabilityProfile(store, 'cli_dsh')
    expect(contractChanged.liveTest.status).toBe('not_run')
    expect(contractChanged.verdict.manager).toBe('stale')
    expect(contractChanged.verdict.reasons).toContain('记录过期')

    const externalStore = newStore()
    const codex = cacheInfo({ id: 'cli_codex', resolvedPath: '/tmp/a/codex', version: '1.0.0' })
    seedCache(codex)
    seedProtocol(externalStore, codex)
    seedLiveTest(externalStore, codex)
    seedCache(cacheInfo({ id: 'cli_codex', resolvedPath: '/tmp/b/codex', version: '1.0.0' }))
    const moved = buildRuntimeCapabilityProfile(externalStore, 'cli_codex')
    expect(moved.verdict.manager).toBe('stale')
  })
})

// ==================== B2 启动自动重握手 ====================

describe('B2 启动自动重握手', () => {
  it('B2 只对过期 / 未验证且被使用（角色或 active 成员）的引擎重验一次，写当前身份与审计，单飞', async () => {
    const dir = tempDir('tk-mao-b-reverify-')
    const store = newStore()
    const projectId = store.createProject({ name: '自动重验项目', category: 'SaaS' }).id
    const fakeCodex = writeFakeCli(join(dir, 'bin', 'codex'), 'codex 1.0.0')
    const fakeAgy = writeFakeCli(join(dir, 'bin', 'agy'), 'agy 2.0.0')
    const fakeKimi = writeFakeCli(join(dir, 'bin', 'kimi'), 'kimi 3.0.0')
    const fakeMcode = writeFakeCli(join(dir, 'bin', 'mcode'), 'mcode 4.0.0')
    configureRuntimeCliResolver({
      overrides: {
        cli_codex: fakeCodex,
        cli_agy: fakeAgy,
        cli_kimi: fakeKimi,
        cli_mcode: fakeMcode
      },
      includeDefaultDirs: false
    })
    invalidateRuntimeDetectionCache()
    const infos = await detectInstalledRuntimes()
    const infoOf = (id: string): RuntimeInfo => infos.find((item) => item.id === id)!

    // 被角色绑定：cli_codex（过期）；cli_mcode（failed，不该重验）
    store.setRuntimeBinding({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex' })
    store.setRuntimeBinding({ projectId, agentRole: 'research', runtimeId: 'cli_mcode' })
    // 被 active 成员使用：cli_agy（过期）
    inviteTeamMember(store, {
      projectId,
      displayName: '旧手 member',
      role: 'creator',
      runtimeId: 'cli_agy',
      separateIdentity: true
    })
    // 未被使用：cli_kimi（过期但没人用，不重验）
    for (const id of ['cli_codex', 'cli_agy', 'cli_kimi'] as const) {
      saveRuntimeProtocolObservation(store, id, {
        status: 'verified',
        detail: '旧握手',
        verifiedAt: '2026-12-01T00:00:00.000Z',
        binaryPath: '/old/path',
        version: '0.0.1',
        engineIdentityKey: `old-identity:${id}`
      })
    }
    saveRuntimeProtocolObservation(store, 'cli_mcode', {
      status: 'failed',
      detail: '旧握手失败',
      verifiedAt: '2026-12-01T00:00:00.000Z',
      binaryPath: infoOf('cli_mcode').resolvedPath,
      version: infoOf('cli_mcode').version,
      engineIdentityKey: identityKeyFor(infoOf('cli_mcode'))
    })
    const verifyProtocol = vi.fn(async (_id: string) => ({ ok: true, detail: '零提示词协议握手通过。' }))
    const service = new RuntimeSetupService({ store, dataDir: dir, homeDir: dir, verifyProtocol })

    // 单飞：并发两次只跑一遍；每个引擎每进程最多一次
    const [first, second] = await Promise.all([
      reverifyStaleProtocolsOnStartup({ store, runtimeSetup: service }),
      reverifyStaleProtocolsOnStartup({ store, runtimeSetup: service })
    ])
    expect(first).toEqual(second)
    expect([...first.attempted].sort()).toEqual(['cli_agy', 'cli_codex'])
    expect([...first.verified].sort()).toEqual(['cli_agy', 'cli_codex'])
    expect(first.failed).toEqual([])
    expect(verifyProtocol.mock.calls.map((call) => call[0]).sort()).toEqual(['cli_agy', 'cli_codex'])

    const codexRecord = listRuntimeProtocolObservations(store).cli_codex!
    expect(codexRecord.status).toBe('verified')
    expect(codexRecord.engineIdentityKey).toBe(identityKeyFor(infoOf('cli_codex')))
    const agyRecord = listRuntimeProtocolObservations(store).cli_agy!
    expect(agyRecord.status).toBe('verified')
    expect(agyRecord.engineIdentityKey).toBe(identityKeyFor(infoOf('cli_agy')))
    // 失败与未使用的引擎没有被重验
    expect(listRuntimeProtocolObservations(store).cli_mcode!.status).toBe('failed')
    expect(listRuntimeProtocolObservations(store).cli_kimi!.engineIdentityKey).toBe('old-identity:cli_kimi')

    const audits = store.db
      .prepare("SELECT action, metadata_json FROM audit_logs WHERE action LIKE 'runtime.protocol_rever%'")
      .all() as Array<{ action: string; metadata_json: string }>
    expect(audits.filter((row) => row.action === 'runtime.protocol_reverified')).toHaveLength(2)
    expect(audits.filter((row) => row.action === 'runtime.protocol_reverify_failed')).toHaveLength(0)
    expect(audits.every((row) => row.metadata_json.includes('cli_codex') || row.metadata_json.includes('cli_agy'))).toBe(true)

    // 同进程再次调用：不再重复重验
    const third = await reverifyStaleProtocolsOnStartup({ store, runtimeSetup: service })
    expect(third.attempted).toEqual([])
    expect(verifyProtocol).toHaveBeenCalledTimes(2)
  })

  it('B2b 环境变量关闭自动重验', async () => {
    const dir = tempDir('tk-mao-b-reverify-off-')
    const store = newStore()
    const projectId = store.createProject({ name: '关闭重验项目', category: 'SaaS' }).id
    store.setRuntimeBinding({ projectId, agentRole: 'coordinator', runtimeId: 'cli_codex' })
    const verifyProtocol = vi.fn(async (_id: string) => ({ ok: true, detail: 'ok' }))
    const service = new RuntimeSetupService({ store, dataDir: dir, homeDir: dir, verifyProtocol })
    const result = await reverifyStaleProtocolsOnStartup({
      store,
      runtimeSetup: service,
      env: { [REVERIFY_DISABLED_ENV]: '1' }
    })
    expect(result.skipped).toBe(true)
    expect(result.attempted).toEqual([])
    expect(verifyProtocol).not.toHaveBeenCalled()
  })
})

// ==================== B3 真实成功刷新 ====================

describe('B3 真实成功刷新协议记录', () => {
  class MinimalSession implements AgentSessionHandle {
    readonly capabilities = { streams: true, structuredOutput: true } as const
    private closed = false
    constructor(
      private readonly behavior: {
        prompt: () => Promise<AgentPromptResult>
      }
    ) {}
    get sessionId(): string {
      return 'native-b3'
    }
    get isClosed(): boolean {
      return this.closed
    }
    async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
      return { sessionId: 'native-b3', modelUsed: null }
    }
    async prompt(): Promise<AgentPromptResult> {
      return this.behavior.prompt()
    }
    close(): void {
      this.closed = true
    }
    async waitForExit(): Promise<void> {}
  }

  function setupService(behavior: { prompt: () => Promise<AgentPromptResult> }) {
    const store = newStore()
    const projectId = store.createProject({ name: '成功刷新项目', category: 'SaaS' }).id
    const dir = tempDir('tk-mao-b-refresh-')
    const service = new AgentSessionService(store, {
      dataDir: dir,
      createSession: () => new MinimalSession(behavior)
    })
    return { store, projectId, service }
  }

  const codexCache = cacheInfo({
    id: 'cli_codex',
    resolvedPath: '/tmp/mao-b-codex',
    version: 'codex 1.0.0'
  })

  it('B3a 正常 end_turn 回合把当前身份的协议记录刷新为 verified；已 verified 且身份一致不重复写', async () => {
    seedCache(codexCache)
    const { store, projectId, service } = setupService({
      prompt: async () => ({ stopReason: 'end_turn', text: '完成' })
    })
    const session = await service.open({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      surface: 'panel'
    })
    const result = await service.send(session.id, '你好')
    expect(result.stopReason).toBe('end_turn')
    const record = listRuntimeProtocolObservations(store).cli_codex!
    expect(record.status).toBe('verified')
    expect(record.detail).toBe('真实会话成功自动刷新')
    expect(record.engineIdentityKey).toBe(identityKeyFor(codexCache))

    // 已 verified 且身份一致：再次成功不重写（保留原详情）
    saveRuntimeProtocolObservation(store, 'cli_codex', {
      ...record,
      detail: '手动握手详情',
      verifiedAt: '2026-01-01T00:00:00.000Z'
    })
    await service.send(session.id, '再来一次')
    const after = listRuntimeProtocolObservations(store).cli_codex!
    expect(after.detail).toBe('手动握手详情')
    expect(after.verifiedAt).toBe('2026-01-01T00:00:00.000Z')
    service.closeAll()
  })

  it('B3b 失败 / 非 end_turn 回合不刷新协议记录', async () => {
    seedCache(codexCache)
    const { store, projectId, service } = setupService({
      prompt: async () => ({ stopReason: 'error', text: '' })
    })
    const session = await service.open({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      surface: 'panel'
    })
    try {
      await service.send(session.id, '会失败')
    } catch {
      // 失败回合可能抛错，均不应写协议记录
    }
    expect(listRuntimeProtocolObservations(store).cli_codex).toBeUndefined()
    service.closeAll()
  })
})

// ==================== B5 可用性判定 ====================

describe('B5 stale 在 defaultRuntimeAvailability 里算可用', () => {
  it('stale → available true 且 notes 带原因；unavailable 仍不可用', () => {
    const store = newStore()
    const projectId = store.createProject({ name: '可用性项目', category: 'SaaS' }).id
    const info = cacheInfo({ id: 'cli_codex' })
    seedCache(info)
    seedProtocol(store, info, { engineIdentityKey: 'external:cli_codex:/old@0.1.0' })
    seedLiveTest(store, info, { status: 'passed' })
    const stale = evaluateTeamMemberRuntimeAvailability(store, 'cli_codex', projectId)
    expect(stale.available).toBe(true)
    expect(stale.reason).toBeNull()
    expect(stale.notes).toContain('记录过期')

    seedCache(cacheInfo({ id: 'cli_codex', authStatus: 'missing_auth', note: '未登录 Codex CLI' }))
    const unavailable = evaluateTeamMemberRuntimeAvailability(store, 'cli_codex', projectId)
    expect(unavailable.available).toBe(false)
    expect(unavailable.reason).toContain('缺少登录授权')
  })
})
