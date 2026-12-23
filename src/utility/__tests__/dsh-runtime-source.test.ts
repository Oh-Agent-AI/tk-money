import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildCliSpawnEnv,
  detectInstalledRuntimes,
  probeDshRuntime,
  resolveCliCommand,
  type ResolvedCommand,
  type RuntimeStaticMeta
} from '../runtime/cli-detector'
import {
  BUNDLED_DSH_COLD_START_TIMEOUT_MS,
  BUNDLED_DSH_NODE_SOURCE_SHARED,
  BUNDLED_DSH_NODE_VERSION,
  BUNDLED_DSH_PACKAGE,
  BUNDLED_DSH_VERSION,
  DSH_BUNDLED_DIR_ENV,
  DSH_SHARED_NODE_EXECUTABLE_ENV,
  DSH_SOURCE_ENV,
  buildBundledDshEnv,
  bundledDshWarmMarkerPath,
  defaultBundledDshRoot,
  dshPlatformKey,
  inspectBundledDsh,
  isBundledDshWarmMarkerValid,
  markBundledDshWarmed,
  mergeProvisionedDshCredentials,
  resolveDshRuntime,
  resolveDshStartTimeoutPolicy,
  satisfiesBundledDshNodeRange,
  type BundledDshManifest
} from '../runtime/dsh-runtime'

const tempDirs: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

function tempDir(prefix = 'tk-dsh-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function externalCommand(): ResolvedCommand {
  return {
    executable: join('C:', 'external', 'DeepSeek Harness.exe'),
    prefixArgs: ['--expose-internals', 'cli.js'],
    resolvedPath: join('C:', 'external', 'dsh.cmd'),
    env: { ELECTRON_RUN_AS_NODE: '1' }
  }
}

const DSH_META: RuntimeStaticMeta = {
  id: 'cli_dsh',
  label: 'DeepSeek Harness (dsh)',
  category: 'brain',
  supportsNativeVideo: false,
  supportsStructuredSchema: false,
  supportsMediaGen: false,
  supportsCancel: true,
  readyNote: 'ready',
  missingNote: 'missing'
}

function makeBundledRoot(
  overrides: Partial<BundledDshManifest> = {},
  options: { writeEntry?: boolean; writeNode?: boolean } = {}
): string {
  const root = tempDir('tk-dsh-bundled-')
  mkdirSync(join(root, 'runtime', 'dsh', 'lib'), { recursive: true })
  mkdirSync(join(root, 'runtime', 'node'), { recursive: true })
  if (options.writeEntry !== false) writeFileSync(join(root, 'runtime', 'dsh', 'lib', 'bin.js'), '')
  if (options.writeNode !== false) writeFileSync(join(root, 'runtime', 'node', 'node.exe'), '')
  const manifest: BundledDshManifest = {
    schemaVersion: 1,
    package: BUNDLED_DSH_PACKAGE,
    version: BUNDLED_DSH_VERSION,
    node: BUNDLED_DSH_NODE_VERSION,
    platform: dshPlatformKey(),
    entry: 'runtime/dsh/lib/bin.js',
    nodeExecutable: 'runtime/node/node.exe',
    ...overrides
  }
  writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest))
  return root
}

function makeExecutableNodeStub(name = 'node'): string {
  const dir = tempDir('tk-dsh-shared-node-')
  const nodePath = join(dir, name)
  writeFileSync(nodePath, '#!/bin/sh\nexit 0\n')
  chmodSync(nodePath, 0o755)
  return nodePath
}

function makeSharedBundledRoot(
  overrides: Record<string, unknown> = {},
  options: { writeEntry?: boolean } = {}
): string {
  const root = tempDir('tk-dsh-shared-root-')
  mkdirSync(join(root, 'runtime', 'dsh', 'lib'), { recursive: true })
  if (options.writeEntry !== false) writeFileSync(join(root, 'runtime', 'dsh', 'lib', 'bin.js'), '')
  const manifest = {
    schemaVersion: 1,
    package: BUNDLED_DSH_PACKAGE,
    version: BUNDLED_DSH_VERSION,
    node: BUNDLED_DSH_NODE_VERSION,
    platform: dshPlatformKey(),
    entry: 'runtime/dsh/lib/bin.js',
    nodeSource: BUNDLED_DSH_NODE_SOURCE_SHARED,
    nodeExecutable: BUNDLED_DSH_NODE_SOURCE_SHARED,
    ...overrides
  }
  writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest))
  return root
}

describe('resolveDshRuntime source resolution', () => {
  it('auto falls back to the external DSH only when no bundled candidate directory exists, and marks it', () => {
    const missingRoot = join(tempDir(), 'not-staged')
    const findExternal = vi.fn(() => externalCommand())
    const result = resolveDshRuntime({
      bundledRoot: missingRoot,
      dataDir: tempDir('tk-dsh-data-'),
      findExternal
    })

    expect(result.preference).toBe('auto')
    expect(result.source).toBe('external')
    expect(result.autoFallbackToExternal).toBe(true)
    expect(result.version).toBeNull()
    expect(result.error).toBeNull()
    expect(result.note).toContain('未暂存')
    expect(result.note).toContain('外部 DSH')
    expect(findExternal).toHaveBeenCalledTimes(1)
    expect(result.command).toMatchObject({ dshSource: 'external' })
    expect(result.command?.envPolicy).toBeUndefined()
    // 外部 DSH 原样保留它自己的启动 env（如桌面版需要的 ELECTRON_RUN_AS_NODE）
    expect(result.command?.env).toEqual({ ELECTRON_RUN_AS_NODE: '1' })
  })

  it('uses a valid bundled candidate with the pinned version, separate data dirs and an isolated env policy', () => {
    const root = makeBundledRoot()
    const dataDir = tempDir('tk-dsh-data-')
    const findExternal = vi.fn(() => externalCommand())
    const result = resolveDshRuntime({ bundledRoot: root, dataDir, findExternal })

    expect(findExternal).not.toHaveBeenCalled()
    expect(result.source).toBe('bundled')
    expect(result.version).toBe(BUNDLED_DSH_VERSION)
    expect(result.error).toBeNull()
    expect(result.command).toMatchObject({
      executable: join(root, 'runtime', 'node', 'node.exe'),
      prefixArgs: [join(root, 'runtime', 'dsh', 'lib', 'bin.js')],
      resolvedPath: join(root, 'runtime', 'dsh', 'lib', 'bin.js'),
      envPolicy: 'isolated',
      dshSource: 'bundled',
      dshVersion: BUNDLED_DSH_VERSION,
      env: {
        DSH_HOME: join(dataDir, 'dsh', 'home'),
        DSH_AGENTS_HOME: join(dataDir, 'dsh', 'agents')
      }
    })
    expect(result.note).toContain('TK-Money 内置 DSH')
  })

  it('fails closed when a bundled candidate exists but its manifest/file is invalid (never calls external)', () => {
    const wrongPlatform = dshPlatformKey() === 'win32-x64' ? 'linux-x64' : 'win32-x64'
    const makeBadJsonRoot = (): string => {
      const root = tempDir('tk-dsh-bad-json-')
      writeFileSync(join(root, 'manifest.json'), '{not json')
      return root
    }
    const cases: Array<[string, () => string, RegExp]> = [
      ['missing manifest', () => tempDir('tk-dsh-empty-'), /缺少 manifest/],
      ['invalid json', makeBadJsonRoot, /不是合法 JSON/],
      ['version mismatch', () => makeBundledRoot({ version: '0.2.0' }), /版本不匹配/],
      ['node below engines range', () => makeBundledRoot({ node: '22.16.0' }), /engines\.node/],
      ['platform mismatch', () => makeBundledRoot({ platform: wrongPlatform }), /平台不匹配/],
      ['missing entry file', () => makeBundledRoot({}, { writeEntry: false }), /入口不存在/],
      ['manifest path escape', () => makeBundledRoot({ entry: '../outside.js' }), /entry 无效/],
      ['missing node executable', () => makeBundledRoot({}, { writeNode: false }), /Node 可执行文件不存在/]
    ]

    for (const [name, makeRoot, errorPattern] of cases) {
      const findExternal = vi.fn(() => externalCommand())
      const result = resolveDshRuntime({
        bundledRoot: makeRoot(),
        dataDir: tempDir('tk-dsh-data-'),
        findExternal
      })
      expect(result.command, name).toBeNull()
      expect(result.source, name).toBe('bundled')
      expect(result.error, name).toMatch(errorPattern)
      expect(result.note, name).toMatch(errorPattern)
      expect(result.note, name).toContain('不会回退')
      expect(findExternal, name).not.toHaveBeenCalled()
    }
  })

  it('explicit external skips even a valid bundled runtime and is marked as an explicit choice', () => {
    const root = makeBundledRoot()
    const findExternal = vi.fn(() => externalCommand())
    const result = resolveDshRuntime({
      preference: 'external',
      bundledRoot: root,
      dataDir: tempDir('tk-dsh-data-'),
      findExternal
    })

    expect(result.preference).toBe('external')
    expect(result.source).toBe('external')
    expect(result.autoFallbackToExternal).toBe(false)
    expect(result.note).toContain('明确选择')
    expect(findExternal).toHaveBeenCalledTimes(1)
    expect(result.command?.dshSource).toBe('external')
    expect(result.command?.prefixArgs).toEqual(['--expose-internals', 'cli.js'])
  })

  it('reads the source preference from TK_MONEY_DSH_SOURCE and treats a blank value as auto', () => {
    const external = resolveDshRuntime({
      env: { [DSH_SOURCE_ENV]: 'external' },
      bundledRoot: makeBundledRoot(),
      findExternal: vi.fn(() => externalCommand())
    })
    expect(external.source).toBe('external')
    expect(external.preference).toBe('external')

    const auto = resolveDshRuntime({
      env: { [DSH_SOURCE_ENV]: '   ' },
      bundledRoot: join(tempDir(), 'not-staged'),
      findExternal: vi.fn(() => externalCommand())
    })
    expect(auto.preference).toBe('auto')
    expect(auto.source).toBe('external')
    expect(auto.autoFallbackToExternal).toBe(true)
  })

  it('explicit bundled without a staged candidate fails without consulting external', () => {
    const findExternal = vi.fn(() => externalCommand())
    const root = join(tempDir(), 'not-staged')
    const result = resolveDshRuntime({
      preference: 'bundled',
      bundledRoot: root,
      findExternal
    })
    expect(result.command).toBeNull()
    expect(result.source).toBe('bundled')
    expect(result.error).toContain('未暂存 TK-Money 内置 DSH')
    expect(result.error).toContain(root)
    expect(findExternal).not.toHaveBeenCalled()
  })

  it('an invalid source preference fails closed instead of silently acting as auto', () => {
    const findExternal = vi.fn(() => externalCommand())
    const result = resolveDshRuntime({
      env: { [DSH_SOURCE_ENV]: 'latest' },
      bundledRoot: makeBundledRoot(),
      findExternal
    })
    expect(result.command).toBeNull()
    expect(result.preference).toBeNull()
    expect(result.source).toBeNull()
    expect(result.error).toContain(DSH_SOURCE_ENV)
    expect(findExternal).not.toHaveBeenCalled()
  })
})

describe('bundled DSH directory and manifest conventions', () => {
  it('resolves the staged root from ADE_DSH_RUNTIME_DIR, then resourcesPath, then cwd/resources', () => {
    const cwd = tempDir('tk-dsh-cwd-')
    expect(
      defaultBundledDshRoot({
        env: { [DSH_BUNDLED_DIR_ENV]: join('relative', 'staged') },
        cwd
      })
    ).toBe(resolve(cwd, 'relative', 'staged'))
    expect(
      defaultBundledDshRoot({
        env: {},
        cwd,
        resourcesPath: join('C:', 'app', 'resources')
      })
    ).toBe(resolve(join('C:', 'app', 'resources'), 'dsh-runtime'))
    expect(defaultBundledDshRoot({ env: {}, cwd, resourcesPath: null })).toBe(
      resolve(cwd, 'resources', 'dsh-runtime')
    )
  })

  it('accepts only Node versions satisfying ^24.22.3 || >=26.13.1', () => {
    expect(satisfiesBundledDshNodeRange('24.22.3')).toBe(true)
    expect(satisfiesBundledDshNodeRange('24.23.0')).toBe(true)
    expect(satisfiesBundledDshNodeRange('26.13.1')).toBe(true)
    expect(satisfiesBundledDshNodeRange('27.0.0')).toBe(true)
    expect(satisfiesBundledDshNodeRange('24.22.2')).toBe(false)
    expect(satisfiesBundledDshNodeRange('22.16.0')).toBe(false)
    expect(satisfiesBundledDshNodeRange('25.1.0')).toBe(false)
    expect(satisfiesBundledDshNodeRange('26.13.0')).toBe(false)
    expect(satisfiesBundledDshNodeRange('not-a-version')).toBe(false)
  })
})

describe('bundled DSH probe wiring', () => {
  function makeRunnableBundledRoot(versionOutput = BUNDLED_DSH_VERSION, delayMs = 0): string {
    const root = tempDir('tk-dsh-runnable-')
    mkdirSync(join(root, 'runtime', 'node'), { recursive: true })
    mkdirSync(join(root, 'runtime', 'dsh'), { recursive: true })
    // 复用本机 Node 作为独立 Node 运行时（只复制到临时目录用于本测试，不进入 git）
    copyFileSync(process.execPath, join(root, 'runtime', 'node', 'node.exe'))
    const print = `console.log(${JSON.stringify(versionOutput)})`
    writeFileSync(
      join(root, 'runtime', 'dsh', 'bin.js'),
      delayMs > 0 ? `setTimeout(() => { ${print} }, ${delayMs})\n` : `${print}\n`
    )
    writeFileSync(
      join(root, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        package: BUNDLED_DSH_PACKAGE,
        version: BUNDLED_DSH_VERSION,
        node: BUNDLED_DSH_NODE_VERSION,
        platform: dshPlatformKey(),
        entry: 'runtime/dsh/bin.js',
        nodeExecutable: 'runtime/node/node.exe'
      } satisfies BundledDshManifest)
    )
    return root
  }

  it('resolveCliCommand returns the staged bundled command and source when ADE_DSH_RUNTIME_DIR is set', () => {
    const root = makeRunnableBundledRoot()
    vi.stubEnv(DSH_BUNDLED_DIR_ENV, root)
    vi.stubEnv(DSH_SOURCE_ENV, 'auto')
    const command = resolveCliCommand('cli_dsh')
    expect(command).toMatchObject({
      executable: join(root, 'runtime', 'node', 'node.exe'),
      prefixArgs: [join(root, 'runtime', 'dsh', 'bin.js')],
      dshSource: 'bundled',
      dshVersion: BUNDLED_DSH_VERSION,
      envPolicy: 'isolated'
    })
  })

  it('detection reports a staged bundled runtime as available, with the pinned version and source', async () => {
    const root = makeRunnableBundledRoot()
    const dataDir = join(root, 'app-data')
    vi.stubEnv(DSH_BUNDLED_DIR_ENV, root)
    vi.stubEnv('ADE_DATA_DIR', dataDir)
    vi.stubEnv(DSH_SOURCE_ENV, 'auto')

    const runtimes = await detectInstalledRuntimes({ force: true })
    const dsh = runtimes.find((runtime) => runtime.id === 'cli_dsh')
    expect(dsh).toMatchObject({
      source: 'bundled',
      available: true,
      version: BUNDLED_DSH_VERSION,
      resolvedPath: join(root, 'runtime', 'dsh', 'bin.js')
    })
    expect(dsh?.note).toContain('TK-Money 内置 DSH')
    expect(dsh?.note).toContain(join(dataDir, 'dsh', 'home'))
  }, 120_000)

  it('reports a staged bundle whose --version differs from the pinned version as unavailable without external fallback', async () => {
    const root = makeRunnableBundledRoot('0.4.0')
    vi.stubEnv(DSH_BUNDLED_DIR_ENV, root)
    vi.stubEnv('ADE_DATA_DIR', join(root, 'app-data'))
    vi.stubEnv(DSH_SOURCE_ENV, 'auto')

    const dsh = await probeDshRuntime(DSH_META)
    expect(dsh.source).toBe('bundled')
    expect(dsh.available).toBe(false)
    expect(dsh.version).toBe(BUNDLED_DSH_VERSION)
    expect(dsh.note).toContain('版本不一致')
    expect(dsh.note).toContain('0.4.0')
    expect(dsh.note).toContain('未回退到外部 DSH')
  }, 60_000)

  it('treats a timed-out bundled --version probe as unavailable without external fallback', async () => {
    const root = makeRunnableBundledRoot(BUNDLED_DSH_VERSION, 6_000)
    vi.stubEnv(DSH_BUNDLED_DIR_ENV, root)
    vi.stubEnv('ADE_DATA_DIR', join(root, 'app-data'))
    vi.stubEnv(DSH_SOURCE_ENV, 'auto')

    const dsh = await probeDshRuntime(DSH_META)
    expect(dsh.source).toBe('bundled')
    expect(dsh.available).toBe(false)
    expect(dsh.version).toBe(BUNDLED_DSH_VERSION)
    expect(dsh.note).toContain('探测超过')
    expect(dsh.note).toContain('未回退到外部 DSH')
  }, 60_000)
})

describe('bundled DSH cold-start timeout policy and warm marker', () => {
  it('uses a one-time bounded cold budget only for an unmarked bundled cli_dsh start', () => {
    const dataDir = tempDir('tk-dsh-warm-')
    const cold = resolveDshStartTimeoutPolicy({
      runtimeId: 'cli_dsh',
      source: 'bundled',
      defaultTimeoutMs: 30_000,
      dataDir
    })
    expect(cold).toMatchObject({
      timeoutMs: BUNDLED_DSH_COLD_START_TIMEOUT_MS,
      coldStart: true,
      warmed: false
    })
    expect(cold.timeoutMs).toBeGreaterThan(30_000)

    const markerPath = markBundledDshWarmed({ dataDir, now: new Date('2026-12-18T00:00:00.000Z') })
    expect(markerPath).toBe(bundledDshWarmMarkerPath({ dataDir }))
    expect(JSON.parse(readFileSync(markerPath, 'utf-8'))).toMatchObject({
      schemaVersion: 1,
      package: BUNDLED_DSH_PACKAGE,
      version: BUNDLED_DSH_VERSION,
      node: BUNDLED_DSH_NODE_VERSION,
      platform: dshPlatformKey(),
      warmedAt: '2026-12-18T00:00:00.000Z'
    })
    expect(isBundledDshWarmMarkerValid({ markerPath })).toBe(true)

    const warm = resolveDshStartTimeoutPolicy({
      runtimeId: 'cli_dsh',
      source: 'bundled',
      defaultTimeoutMs: 30_000,
      dataDir
    })
    expect(warm).toMatchObject({ timeoutMs: 30_000, coldStart: false, warmed: true })
  })

  it('keeps the default timeout for external DSH, MiniMax Code, and invalid or stale markers', () => {
    const dataDir = tempDir('tk-dsh-warm-stale-')
    for (const source of ['external', null] as const) {
      const policy = resolveDshStartTimeoutPolicy({
        runtimeId: 'cli_dsh',
        source,
        defaultTimeoutMs: 30_000,
        dataDir
      })
      expect(policy).toMatchObject({ timeoutMs: 30_000, coldStart: false })
    }
    const mcode = resolveDshStartTimeoutPolicy({
      runtimeId: 'cli_mcode',
      source: 'bundled',
      defaultTimeoutMs: 90_000,
      dataDir
    })
    expect(mcode).toMatchObject({ timeoutMs: 90_000, coldStart: false })

    const markerPath = markBundledDshWarmed({ dataDir })
    writeFileSync(
      markerPath,
      JSON.stringify({
        schemaVersion: 1,
        package: BUNDLED_DSH_PACKAGE,
        version: '0.2.0',
        node: BUNDLED_DSH_NODE_VERSION,
        platform: dshPlatformKey(),
        warmedAt: new Date().toISOString()
      })
    )
    expect(isBundledDshWarmMarkerValid({ markerPath })).toBe(false)
    expect(
      resolveDshStartTimeoutPolicy({
        runtimeId: 'cli_dsh',
        source: 'bundled',
        defaultTimeoutMs: 30_000,
        dataDir
      })
    ).toMatchObject({ timeoutMs: BUNDLED_DSH_COLD_START_TIMEOUT_MS, coldStart: true })

    writeFileSync(markerPath, '{not json')
    expect(isBundledDshWarmMarkerValid({ markerPath })).toBe(false)
  })
})

describe('bundled DSH shared Node mode (nodeSource=shared)', () => {
  it('keeps legacy root-private node working with 3-arg inspectBundledDsh and without shared node env', () => {
    const root = makeBundledRoot()
    const inspected = inspectBundledDsh(root)
    expect(inspected.ok).toBe(true)
    expect(inspected.nodeExecutable).toBe(join(root, 'runtime', 'node', 'node.exe'))
  })

  it('accepts an explicit private nodeSource while keeping the executable inside the runtime', () => {
    const root = makeBundledRoot()
    const manifestPath = join(root, 'manifest.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, nodeSource: 'private' }))

    expect(inspectBundledDsh(root)).toMatchObject({
      ok: true,
      nodeExecutable: join(root, 'runtime', 'node', 'node.exe')
    })
  })

  it('resolves shared node from options (priority over env) or ADE_DSH_NODE_EXECUTABLE env in inspectBundledDsh', () => {
    const root = makeSharedBundledRoot()
    const optionNode = makeExecutableNodeStub('node-option')
    const envNode = makeExecutableNodeStub('node-env')

    const fromOption = inspectBundledDsh(root, process.platform, process.arch, {
      sharedNodeExecutable: `  ${optionNode}  `,
      env: { [DSH_SHARED_NODE_EXECUTABLE_ENV]: envNode }
    })
    expect(fromOption).toMatchObject({ ok: true, nodeExecutable: optionNode, error: null })

    const fromEnv = inspectBundledDsh(root, process.platform, process.arch, {
      env: { [DSH_SHARED_NODE_EXECUTABLE_ENV]: envNode }
    })
    expect(fromEnv).toMatchObject({ ok: true, nodeExecutable: envNode, error: null })

    expect(existsSync(join(root, 'node'))).toBe(false)
    expect(existsSync(join(root, 'runtime', 'node'))).toBe(false)
  })

  it('fails closed on missing, relative, nonexistent or directory shared node paths, and non-executable on POSIX', () => {
    const root = makeSharedBundledRoot()
    const fileNode = makeExecutableNodeStub()
    const cases: Array<[string, NodeJS.ProcessEnv, string | undefined, RegExp]> = [
      ['missing option and env', {}, undefined, /宿主未提供共享 Node/],
      [
        'blank option does not silently fall back to env',
        { [DSH_SHARED_NODE_EXECUTABLE_ENV]: fileNode },
        '   ',
        /宿主未提供共享 Node/
      ],
      [
        'relative path inside root',
        { [DSH_SHARED_NODE_EXECUTABLE_ENV]: 'runtime/dsh/lib/bin.js' },
        undefined,
        /必须是绝对路径/
      ],
      ['parent traversal relative path', {}, '../outside-node', /必须是绝对路径/],
      ['bare shared string as path', {}, 'shared', /必须是绝对路径/],
      [
        'nonexistent absolute path',
        {},
        join(tempDir('tk-dsh-missing-node-'), 'node'),
        /不存在或不是普通文件/
      ],
      ['directory instead of file', {}, tempDir('tk-dsh-node-dir-'), /不存在或不是普通文件/]
    ]
    for (const [name, env, sharedNodeExecutable, pattern] of cases) {
      const inspected = inspectBundledDsh(root, process.platform, process.arch, {
        env,
        sharedNodeExecutable
      })
      expect(inspected.ok, name).toBe(false)
      expect(inspected.nodeExecutable, name).toBeNull()
      expect(inspected.error, name).toMatch(pattern)
    }

    if (process.platform !== 'win32') {
      const nonExec = join(tempDir('tk-dsh-nonexec-'), 'node')
      writeFileSync(nonExec, '#!/bin/sh\n')
      chmodSync(nonExec, 0o644)
      const inspected = inspectBundledDsh(root, process.platform, process.arch, {
        sharedNodeExecutable: nonExec
      })
      expect(inspected.ok).toBe(false)
      expect(inspected.error).toMatch(/不可执行/)
    }
  })

  it('enforces the fixed shared manifest pair and rejects unknown nodeSource values', () => {
    const sharedNode = makeExecutableNodeStub()
    const badCases: Array<[Record<string, unknown>, RegExp]> = [
      [{ nodeSource: 'shared', nodeExecutable: 'runtime/node/node' }, /nodeExecutable 必须固定为 'shared'/],
      [{ nodeSource: 'shared', nodeExecutable: sharedNode }, /nodeExecutable 必须固定为 'shared'/],
      [{ nodeSource: undefined, nodeExecutable: 'shared' }, /必须同时声明 nodeSource='shared'/],
      [{ nodeSource: 'external', nodeExecutable: sharedNode }, /nodeSource 无效/]
    ]
    for (const [overrides, pattern] of badCases) {
      const root = makeSharedBundledRoot(overrides)
      const inspected = inspectBundledDsh(root, process.platform, process.arch, {
        sharedNodeExecutable: sharedNode
      })
      expect(inspected.ok).toBe(false)
      expect(inspected.error).toMatch(pattern)

      const findExternal = vi.fn(() => externalCommand())
      const result = resolveDshRuntime({
        bundledRoot: root,
        sharedNodeExecutable: sharedNode,
        findExternal
      })
      expect(result.command).toBeNull()
      expect(result.source).toBe('bundled')
      expect(result.error).toMatch(pattern)
      expect(findExternal).not.toHaveBeenCalled()
    }
  })

  it('resolveDshRuntime returns shared node executable, [entry] prefixArgs and isolated env without ELECTRON_RUN_AS_NODE', () => {
    const root = makeSharedBundledRoot()
    const sharedNode = makeExecutableNodeStub('node24')
    const dataDir = tempDir('tk-dsh-data-')
    const findExternal = vi.fn(() => externalCommand())

    const fromOption = resolveDshRuntime({
      bundledRoot: root,
      dataDir,
      sharedNodeExecutable: sharedNode,
      findExternal
    })
    expect(findExternal).not.toHaveBeenCalled()
    expect(fromOption.source).toBe('bundled')
    expect(fromOption.version).toBe(BUNDLED_DSH_VERSION)
    expect(fromOption.command).toMatchObject({
      executable: sharedNode,
      prefixArgs: [join(root, 'runtime', 'dsh', 'lib', 'bin.js')],
      resolvedPath: join(root, 'runtime', 'dsh', 'lib', 'bin.js'),
      envPolicy: 'isolated',
      dshSource: 'bundled',
      dshVersion: BUNDLED_DSH_VERSION,
      env: {
        DSH_HOME: join(dataDir, 'dsh', 'home'),
        DSH_AGENTS_HOME: join(dataDir, 'dsh', 'agents')
      }
    })
    expect(fromOption.command?.env).not.toHaveProperty('ELECTRON_RUN_AS_NODE')

    const fromEnv = resolveDshRuntime({
      bundledRoot: root,
      dataDir,
      env: {
        [DSH_SHARED_NODE_EXECUTABLE_ENV]: sharedNode,
        ELECTRON_RUN_AS_NODE: '1',
        DEEPSEEK_API_KEY: 'host-secret'
      },
      findExternal
    })
    expect(fromEnv.error).toBeNull()
    expect(fromEnv.command?.executable).toBe(sharedNode)
    expect(fromEnv.command?.env).toEqual({
      DSH_HOME: join(dataDir, 'dsh', 'home'),
      DSH_AGENTS_HOME: join(dataDir, 'dsh', 'agents')
    })
  })

  it('auto and bundled fail closed without falling back to external when shared node is missing or invalid', () => {
    for (const preference of ['auto', 'bundled'] as const) {
      for (const env of [{}, { [DSH_SHARED_NODE_EXECUTABLE_ENV]: 'relative/node' }]) {
        const findExternal = vi.fn(() => externalCommand())
        const result = resolveDshRuntime({
          preference,
          bundledRoot: makeSharedBundledRoot(),
          env,
          findExternal
        })
        expect(result.command).toBeNull()
        expect(result.source).toBe('bundled')
        expect(result.error).toMatch(/共享 Node/)
        expect(result.note).toContain('不会回退')
        expect(result.autoFallbackToExternal).toBe(false)
        expect(findExternal).not.toHaveBeenCalled()
      }
    }
  })
})

describe('provisioned DSH credential env merge', () => {
  it('allowlists DEEPSEEK_API_KEY and DEEPSEEK_BASE_URL, ignores blank/unknown keys and does not mutate the base env', () => {
    const base: NodeJS.ProcessEnv = { Path: 'C:\\Windows', DEEPSEEK_API_KEY: 'host-key' }
    const merged = mergeProvisionedDshCredentials(base, {
      DEEPSEEK_API_KEY: '  provisioned-key  ',
      DEEPSEEK_BASE_URL: '  https://gateway.example.com/anthropic  ',
      OPENAI_API_KEY: 'must-not-pass',
      GEMINI_API_KEY: ''
    })
    expect(merged).toMatchObject({
      Path: 'C:\\Windows',
      DEEPSEEK_API_KEY: 'provisioned-key',
      DEEPSEEK_BASE_URL: 'https://gateway.example.com/anthropic'
    })
    expect(merged.OPENAI_API_KEY).toBeUndefined()
    expect(merged.GEMINI_API_KEY).toBeUndefined()
    expect(base.DEEPSEEK_API_KEY).toBe('host-key')

    expect(mergeProvisionedDshCredentials(base, null)).toBe(base)
    expect(mergeProvisionedDshCredentials(base, { DEEPSEEK_API_KEY: '   ' })).toBe(base)
  })

  it('still blocks inherited host provider keys in the isolated bundled env while allowing explicit overrides', () => {
    const env = mergeProvisionedDshCredentials(
      buildBundledDshEnv(
        { DSH_HOME: 'C:\\isolated\\home' },
        { Path: 'C:\\Windows', DEEPSEEK_API_KEY: 'host-key', OPENAI_API_KEY: 'host-openai' },
        'win32'
      ),
      { DEEPSEEK_API_KEY: 'provisioned-key', OPENAI_API_KEY: 'ignored' }
    )
    expect(env.DEEPSEEK_API_KEY).toBe('provisioned-key')
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.DSH_HOME).toBe('C:\\isolated\\home')
  })
})

describe('bundled DSH environment isolation', () => {
  it('keeps only allowlisted Windows system variables plus controlled DSH homes', () => {
    const hostEnv: NodeJS.ProcessEnv = {
      Path: 'C:\\Windows\\System32',
      SystemRoot: 'C:\\Windows',
      TEMP: 'C:\\Temp',
      USERPROFILE: 'C:\\Users\\host',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      DSH_TELEMETRY_DISABLED: '1',
      DEEPSEEK_API_KEY: 'secret-deepseek',
      DEEPSEEK_BASE_URL: 'https://host-env.example.com',
      OPENAI_API_KEY: 'secret-openai',
      ADE_DATA_DIR: 'C:\\app\\data',
      DATABASE_URL: 'sqlite:C:\\app\\data\\app.db',
      NODE_OPTIONS: '--require evil.js',
      COMPUTERNAME: 'HOST-PC',
      DSH_HOME: 'C:\\Users\\host\\.dsh',
      DSH_AGENTS_HOME: 'C:\\Users\\host\\.agents'
    }
    const env = buildBundledDshEnv(
      { DSH_HOME: 'C:\\isolated\\home', DSH_AGENTS_HOME: 'C:\\isolated\\agents' },
      hostEnv,
      'win32'
    )
    expect(env).toMatchObject({
      Path: 'C:\\Windows\\System32',
      SystemRoot: 'C:\\Windows',
      TEMP: 'C:\\Temp',
      USERPROFILE: 'C:\\Users\\host',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      DSH_TELEMETRY_DISABLED: '1',
      DSH_HOME: 'C:\\isolated\\home',
      DSH_AGENTS_HOME: 'C:\\isolated\\agents'
    })
    for (const leaked of [
      'DEEPSEEK_API_KEY',
      'DEEPSEEK_BASE_URL',
      'OPENAI_API_KEY',
      'ADE_DATA_DIR',
      'DATABASE_URL',
      'NODE_OPTIONS',
      'COMPUTERNAME'
    ]) {
      expect(env[leaked], leaked).toBeUndefined()
    }
  })

  it('uses the POSIX allowlist and does not leak unrelated secrets', () => {
    const env = buildBundledDshEnv(
      { DSH_HOME: '/isolated/home', DSH_AGENTS_HOME: '/isolated/agents' },
      {
        PATH: '/usr/bin',
        HOME: '/home/host',
        DEEPSEEK_API_KEY: 'secret',
        AWS_SECRET_ACCESS_KEY: 'secret',
        ADE_DATA_DIR: '/app/data',
        NODE_OPTIONS: '--require evil.js',
        DSH_HOME: '/home/host/.dsh'
      },
      'linux'
    )
    expect(env).toMatchObject({
      PATH: '/usr/bin',
      HOME: '/home/host',
      DSH_HOME: '/isolated/home',
      DSH_AGENTS_HOME: '/isolated/agents'
    })
    expect(env.DEEPSEEK_API_KEY).toBeUndefined()
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined()
    expect(env.ADE_DATA_DIR).toBeUndefined()
    expect(env.NODE_OPTIONS).toBeUndefined()
  })

  it('buildCliSpawnEnv keeps the old inheritance for external commands and isolates bundled ones', () => {
    const hostEnv: NodeJS.ProcessEnv = {
      [process.platform === 'win32' ? 'SystemRoot' : 'HOME']: 'host-root',
      DEEPSEEK_API_KEY: 'secret'
    }
    const inherited: ResolvedCommand = {
      executable: join('C:', 'external', 'dsh.exe'),
      prefixArgs: [],
      resolvedPath: join('C:', 'external', 'dsh.exe'),
      env: { ELECTRON_RUN_AS_NODE: '1' }
    }
    expect(buildCliSpawnEnv(inherited, hostEnv)).toMatchObject({
      DEEPSEEK_API_KEY: 'secret',
      ELECTRON_RUN_AS_NODE: '1'
    })

    const isolated: ResolvedCommand = {
      executable: join('C:', 'bundled', 'node.exe'),
      prefixArgs: ['cli.js'],
      resolvedPath: 'cli.js',
      envPolicy: 'isolated',
      env: { DSH_HOME: 'isolated-home', DSH_AGENTS_HOME: 'isolated-agents' }
    }
    const built = buildCliSpawnEnv(isolated, hostEnv)
    expect(built.DSH_HOME).toBe('isolated-home')
    expect(built.DSH_AGENTS_HOME).toBe('isolated-agents')
    expect(built.DEEPSEEK_API_KEY).toBeUndefined()
    expect(built[process.platform === 'win32' ? 'SystemRoot' : 'HOME']).toBe('host-root')
  })

  it('never injects ELECTRON_RUN_AS_NODE and never leaks ADE_DSH_NODE_EXECUTABLE into the isolated env', () => {
    const env = buildBundledDshEnv(
      { DSH_HOME: '/isolated/home', ELECTRON_RUN_AS_NODE: '1' },
      {
        PATH: '/usr/bin',
        ELECTRON_RUN_AS_NODE: '1',
        [DSH_SHARED_NODE_EXECUTABLE_ENV]: '/opt/ade/node',
        NODE_OPTIONS: '--require evil.js'
      },
      'linux'
    )
    expect(env).toEqual({ PATH: '/usr/bin', DSH_HOME: '/isolated/home' })
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(env[DSH_SHARED_NODE_EXECUTABLE_ENV]).toBeUndefined()

    const builtFromCommand = buildCliSpawnEnv(
      {
        executable: '/opt/ade/node',
        prefixArgs: ['/bundled/bin.js'],
        resolvedPath: '/bundled/bin.js',
        envPolicy: 'isolated',
        env: { DSH_HOME: '/isolated/home' }
      },
      { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' }
    )
    expect(builtFromCommand.ELECTRON_RUN_AS_NODE).toBeUndefined()
  })

  it('runs a shared manifest end-to-end with an external shared Node binary via ADE_DSH_NODE_EXECUTABLE', async () => {
    const root = tempDir('tk-dsh-shared-runnable-')
    mkdirSync(join(root, 'runtime', 'dsh'), { recursive: true })
    const sharedNode = join(tempDir('tk-dsh-shared-exe-'), process.platform === 'win32' ? 'node.exe' : 'node')
    copyFileSync(process.execPath, sharedNode)
    if (process.platform !== 'win32') chmodSync(sharedNode, 0o755)
    writeFileSync(join(root, 'runtime', 'dsh', 'bin.js'), `console.log(${JSON.stringify(BUNDLED_DSH_VERSION)})\n`)
    writeFileSync(
      join(root, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        package: BUNDLED_DSH_PACKAGE,
        version: BUNDLED_DSH_VERSION,
        node: BUNDLED_DSH_NODE_VERSION,
        platform: dshPlatformKey(),
        entry: 'runtime/dsh/bin.js',
        nodeSource: BUNDLED_DSH_NODE_SOURCE_SHARED,
        nodeExecutable: BUNDLED_DSH_NODE_SOURCE_SHARED
      } satisfies BundledDshManifest)
    )
    vi.stubEnv(DSH_BUNDLED_DIR_ENV, root)
    vi.stubEnv(DSH_SOURCE_ENV, 'auto')
    vi.stubEnv(DSH_SHARED_NODE_EXECUTABLE_ENV, sharedNode)
    vi.stubEnv('ADE_DATA_DIR', join(root, 'app-data'))

    const command = resolveCliCommand('cli_dsh')
    expect(command).toMatchObject({
      executable: sharedNode,
      prefixArgs: [join(root, 'runtime', 'dsh', 'bin.js')],
      dshSource: 'bundled',
      envPolicy: 'isolated'
    })

    const dsh = await probeDshRuntime(DSH_META)
    expect(dsh.source).toBe('bundled')
    expect(dsh.available).toBe(true)
    expect(dsh.version).toBe(BUNDLED_DSH_VERSION)
  }, 60_000)
})
