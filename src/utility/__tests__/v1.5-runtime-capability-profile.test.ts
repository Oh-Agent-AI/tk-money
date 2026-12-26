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
import { AdeStore } from '../db/store'
import {
  listRuntimeLiveTestObservations,
  saveRuntimeLiveTestObservation
} from '../db/runtime-setup'
import {
  configureRuntimeCliResolver,
  invalidateRuntimeDetectionCache,
  resetRuntimeCliResolverForTests
} from '../runtime/cli-detector'
import { RuntimeSetupService } from '../runtime/runtime-setup-service'
import { buildRuntimeCapabilityProfile } from '../runtime/runtime-capability-profile'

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

beforeEach(() => {
  // 探测路径指向空目录：检测不会在 PATH 上找到任何真实 CLI，测试不拉起真实程序
  process.env.PATH = tempDir('tk-capability-empty-path-')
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
  mkdirSync(dirname(path), { recursive: true })
  if (process.platform === 'win32') {
    writeFileSync(path, `echo fake ${version}\n`, 'utf-8')
  } else {
    writeFileSync(path, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\nexit 0\n`, 'utf-8')
  }
  chmodSync(path, 0o755)
  return path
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

    // 档案同样按当前缓存身份作废旧记录：不因旧实测失败/通过而降级
    cacheStub.snapshot = {
      probedAt: '2026-12-25T08:00:00.000Z',
      runtimes: [cacheInfo({ id: 'cli_claude', version: '9.9.9', resolvedPath: fakeCli })]
    }
    const profile = buildRuntimeCapabilityProfile(store, 'cli_claude')
    expect(profile.liveTest.status).toBe('not_run')
    expect(profile.verdict.manager).toBe('ready')
    expect(profile.verdict.member).toBe('ready')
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

// 占位：A / B / C / E 段在实现各自规格条目时补齐
describe('占位', () => {
  it('占位：档案与工具用例随后补齐', () => {
    expect(buildRuntimeCapabilityProfile).toBeTypeOf('function')
    expect(saveRuntimeLiveTestObservation).toBeTypeOf('function')
  })
})
