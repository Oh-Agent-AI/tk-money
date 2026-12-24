import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { AdeStore } from '../db/store'
import {
  configureRuntimeCliResolver,
  refreshRuntimeSearchEnvironment,
  resetRuntimeCliResolverForTests,
  resolveRuntimeCliDetailed
} from '../runtime/cli-detector'
import {
  RuntimeSetupService,
  type RuntimeInstallRunner
} from '../runtime/runtime-setup-service'
import { RUNTIME_CLI_DESCRIPTORS } from '../../shared/runtime-cli-descriptors'

const isWindows = process.platform === 'win32'
const tempDirs: string[] = []
const originalPath = process.env.PATH
const originalAppData = process.env.APPDATA
const originalLocalAppData = process.env.LOCALAPPDATA

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeExecutable(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, 'utf-8')
  chmodSync(path, 0o755)
}

function writeFakeCli(
  dir: string,
  name: string,
  version = '1.2.3',
  login: { text: string; ok: boolean } = { text: 'Logged in using ChatGPT', ok: true }
): string {
  if (isWindows) {
    mkdirSync(dir, { recursive: true })
    const scriptPath = join(dir, `${name}.js`)
    writeFileSync(
      scriptPath,
      [
        'const args = process.argv.slice(2)',
        `if (args[0] === '--version') { console.log(${JSON.stringify(`${name} ${version}`)}); process.exit(0) }`,
        `if (args[0] === 'login' && args[1] === 'status') { console.log(${JSON.stringify(login.text)}); process.exit(${login.ok ? 0 : 1}) }`,
        "console.log('ok')"
      ].join('\n'),
      'utf-8'
    )
    const shimPath = join(dir, `${name}.cmd`)
    writeFileSync(shimPath, `@echo off\r\nnode "%~dp0${name}.js" %*\r\n`, 'utf-8')
    return shimPath
  }
  const path = join(dir, name)
  writeExecutable(
    path,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${name} ${version}"; exit 0; fi\nif [ "$1" = "login" ] && [ "$2" = "status" ]; then echo "${login.text}"; exit ${login.ok ? 0 : 1}; fi\necho ok\n`
  )
  return path
}

function defaultCliDir(home: string, runtimeId: 'cli_agy' | 'cli_claude' | 'cli_codex'): string {
  if (isWindows) {
    return runtimeId === 'cli_agy'
      ? join(process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'agy', 'bin')
      : join(process.env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'npm')
  }
  return join(home, '.local', 'bin')
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

async function waitForTerminal(
  service: RuntimeSetupService,
  operationId: string
): Promise<ReturnType<RuntimeSetupService['getInstallState']>> {
  for (let i = 0; i < 200; i++) {
    const state = service.getInstallState(operationId)
    if (state.status !== 'running') return state
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('install did not settle')
}

describe('Runtime CLI lifecycle', () => {
  beforeEach(() => {
    process.env.PATH = tempDir('tk-runtime-empty-path-')
    if (isWindows) {
      process.env.APPDATA = tempDir('tk-runtime-appdata-')
      process.env.LOCALAPPDATA = tempDir('tk-runtime-localappdata-')
    }
    resetRuntimeCliResolverForTests()
  })

  afterEach(() => {
    process.env.PATH = originalPath
    if (isWindows) {
      restoreEnv('APPDATA', originalAppData)
      restoreEnv('LOCALAPPDATA', originalLocalAppData)
    }
    resetRuntimeCliResolverForTests()
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('declares every non-builtin Runtime with a valid descriptor identity', () => {
    for (const [id, descriptor] of Object.entries(RUNTIME_CLI_DESCRIPTORS)) {
      expect(descriptor.runtimeId).toBe(id)
      expect(descriptor.binaryNames.length).toBeGreaterThan(0)
      expect(descriptor.supportsManagedRuntime).toBe(false)
      const installer = 'installer' in descriptor ? descriptor.installer : undefined
      if (installer) {
        expect(installer.documentationUrl).toMatch(/^https:\/\//)
        expect(installer.timeoutMs).toBeGreaterThan(0)
      }
    }
  })

  it('finds a CLI only in the official default directory without shell PATH', () => {
    const home = tempDir('tk-runtime-home-')
    const binary = writeFakeCli(defaultCliDir(home, 'cli_agy'), 'agy')
    configureRuntimeCliResolver({ includeDefaultDirs: true, homeDir: home })
    const resolved = resolveRuntimeCliDetailed('cli_agy')
    expect(resolved.source).toBe('default_dir')
    expect(resolved.command?.resolvedPath).toBe(binary)
  })

  it('gives an explicit binaryPath precedence and skips a damaged path candidate', () => {
    const home = tempDir('tk-runtime-home-')
    const pathDir = tempDir('tk-runtime-path-')
    const explicitDir = tempDir('tk-runtime explicit-')
    const pathBinary = writeFakeCli(pathDir, 'claude', '0.1.0')
    const explicit = writeFakeCli(explicitDir, 'claude', '9.9.9')
    configureRuntimeCliResolver({
      includeDefaultDirs: true,
      homeDir: home,
      overrides: { cli_claude: explicit }
    })
    expect(resolveRuntimeCliDetailed('cli_claude').command?.resolvedPath).toBe(explicit)
    expect(resolveRuntimeCliDetailed('cli_claude').source).toBe('override')

    configureRuntimeCliResolver({ includeDefaultDirs: true, homeDir: home })
    process.env.PATH = pathDir
    expect(resolveRuntimeCliDetailed('cli_claude').command?.resolvedPath).toBe(pathBinary)
  })

  it('supports ~ and spaces in Binary Path, and rejects shell fragments', async () => {
    const home = tempDir('tk-runtime-home-')
    const binDir = join(home, 'my tools')
    const binary = writeFakeCli(binDir, 'claude')
    configureRuntimeCliResolver({ includeDefaultDirs: true, homeDir: home })
    const store = new AdeStore(':memory:')
    const service = new RuntimeSetupService({ store, dataDir: home, homeDir: home })
    const state = await service.setBinaryPath({
      runtimeId: 'cli_claude',
      binaryPath: '~/my tools/claude'
    })
    expect(state.binary.overridePath).toBe('~/my tools/claude')
    expect(state.binary.resolvedPath).toBe(binary)
    expect(state.binary.status).toBe('installed')
    expect(resolveRuntimeCliDetailed('cli_claude').command?.resolvedPath).toBe(binary)
    await expect(
      service.setBinaryPath({ runtimeId: 'cli_claude', binaryPath: 'FOO=bar claude' })
    ).rejects.toThrow(/格式无效/)
  })

  it('imports a login-shell PATH with a bounded command', async () => {
    const shellDir = tempDir('tk-runtime-shell-')
    const shellPath = join(shellDir, isWindows ? 'fake-shell.cmd' : 'fake-shell')
    const imported = tempDir('tk-runtime-imported-')
    if (isWindows) {
      writeFileSync(
        shellPath,
        '@echo off\r\necho __TK_MONEY_PATH__' + imported + delimiter + 'C:\\Windows\r\n',
        'utf-8'
      )
    } else {
      writeFileSync(
        shellPath,
        `#!/bin/sh\necho "__TK_MONEY_PATH__${imported}:/bin"\n`,
        'utf-8'
      )
      chmodSync(shellPath, 0o755)
    }
    const result = await refreshRuntimeSearchEnvironment({
      force: true,
      shell: shellPath,
      timeoutMs: 1_000
    })
    expect(result.refreshed).toBe(true)
    expect((process.env.PATH ?? '').split(delimiter)).toContain(imported)
  })

  it('persists deferring the welcome before any project exists', () => {
    const home = tempDir('tk-runtime-home-')
    configureRuntimeCliResolver({ includeDefaultDirs: true, homeDir: home })
    const store = new AdeStore(':memory:')
    const service = new RuntimeSetupService({ store, dataDir: home, homeDir: home })
    const skipped = service.skipOnboarding('')
    expect(skipped.status).toBe('skipped')
    expect(skipped.projectId).toBeNull()
    const restarted = new RuntimeSetupService({ store, dataDir: home, homeDir: home })
    expect(restarted.getOnboarding().status).toBe('skipped')
    expect(restarted.getOnboarding().origin).toEqual({ kind: 'global_board' })
  })

  it('persists skip and resume, then completes only after project Manager binding', async () => {
    const home = tempDir('tk-runtime-home-')
    configureRuntimeCliResolver({ includeDefaultDirs: true, homeDir: home })
    const store = new AdeStore(':memory:')
    const project = store.createProject({ name: '冷启动项目', category: '测试' })
    const service = new RuntimeSetupService({ store, dataDir: home, homeDir: home })
    expect(service.getOnboarding().status).toBe('not_started')

    const started = service.startOnboarding(project.id, {
      kind: 'project_team',
      projectId: project.id
    })
    expect(started.status).toBe('in_progress')
    const skipped = service.skipOnboarding(project.id)
    expect(skipped.status).toBe('skipped')

    const resumed = service.resumeOnboarding(project.id)
    expect(resumed.status).toBe('in_progress')
    await expect(
      service.completeOnboarding(project.id, 'cli_claude')
    ).rejects.toThrow(/管家绑定/)

    store.setRuntimeBinding({
      projectId: project.id,
      agentRole: 'coordinator',
      runtimeId: 'cli_claude'
    })
    const completed = await service.completeOnboarding(project.id, 'cli_claude')
    expect(completed.status).toBe('completed')
    expect(completed.activeRuntimeId).toBe('cli_claude')
    expect(service.startOnboarding(project.id, { kind: 'project_team', projectId: project.id }).status).toBe('completed')

    const second = store.createProject({ name: '第二个项目', category: '测试' })
    const auto = service.startOnboarding(second.id, { kind: 'project_team', projectId: second.id })
    expect(auto.status).toBe('completed')
    expect(auto.projectId).toBe(project.id)
    const explicitResume = service.resumeOnboarding(second.id)
    expect(explicitResume.status).toBe('in_progress')
    expect(explicitResume.projectId).toBe(second.id)
  })

  it('requires plan approval, rejects tampering, installs, binds nothing, and returns logs', async () => {
    const home = tempDir('tk-runtime-home-')
    configureRuntimeCliResolver({ includeDefaultDirs: true, homeDir: home })
    const store = new AdeStore(':memory:')
    const calls: string[] = []
    const runner: RuntimeInstallRunner = async (input) => {
      calls.push(input.runtimeId)
      input.onOutput('Bearer secret-token-value\nAPI_KEY=sk-supersecret12345\n')
      writeFakeCli(defaultCliDir(home, 'cli_claude'), 'claude')
      return { exitCode: 0, spawned: true, error: null }
    }
    const service = new RuntimeSetupService({
      store,
      dataDir: home,
      homeDir: home,
      installRunner: runner
    })
    const plan = service.prepareInstall('cli_claude')
    expect(plan.sourceUrl).toMatch(/^https:\/\//)
    expect(plan.displayCommand).toContain(plan.sourceUrl)
    expect(plan.usesSudo).toBe(false)
    expect(plan.modifiesShellProfile).toBe(false)

    await expect(
      service.startInstall({ planId: plan.planId, planHash: 'tampered' })
    ).rejects.toThrow(/planHash/)
    expect(calls).toHaveLength(0)

    const operation = await service.startInstall({
      planId: plan.planId,
      planHash: plan.planHash
    })
    const finished = await waitForTerminal(service, operation.operationId)
    expect(finished.status).toBe('succeeded')
    expect(calls).toEqual(['cli_claude'])
    expect(store.listRuntimeBindings().some((binding) => binding.runtimeId === 'cli_claude')).toBe(false)

    const logs = service.getInstallLogs(operation.operationId)
    expect(logs.text).toContain('[REDACTED]')
    expect(logs.text).not.toContain('secret-token-value')
    expect(logs.text).not.toContain('sk-supersecret12345')
  })

  it('separates auth and protocol failures, and invalidates a handshake after binary changes', async () => {
    const home = tempDir('tk-runtime-home-')
    writeFakeCli(defaultCliDir(home, 'cli_agy'), 'agy', '1.0.0')
    configureRuntimeCliResolver({ includeDefaultDirs: true, homeDir: home })
    const store = new AdeStore(':memory:')
    let protocolOk = false
    let protocolCalls = 0
    const service = new RuntimeSetupService({
      store,
      dataDir: home,
      homeDir: home,
      verifyProtocol: async () => {
        protocolCalls += 1
        return { ok: protocolOk, detail: protocolOk ? '握手通过' : '握手失败，未发送提示词' }
      }
    })
    let state = (await service.listStates({ refresh: true })).find((item) => item.runtimeId === 'cli_agy')!
    expect(state.binary.status).toBe('installed')
    expect(state.protocol.status).toBe('unverified')
    expect(state.status).toBe('protocol_unverified')

    state = await service.verify('cli_agy', 'protocol')
    expect(state.protocol.status).toBe('failed')
    expect(state.status).toBe('protocol_unverified')
    expect(protocolCalls).toBe(1)

    protocolOk = true
    state = await service.verify('cli_agy', 'protocol')
    expect(state.protocol.status).toBe('verified')
    expect(state.status).toBe('ready')

    writeFakeCli(defaultCliDir(home, 'cli_agy'), 'agy', '2.0.0')
    state = (await service.listStates({ refresh: true })).find((item) => item.runtimeId === 'cli_agy')!
    expect(state.protocol.status).toBe('unverified')
    expect(state.protocol.detail).toContain('路径或版本已变化')
  }, 20_000)

  it('reports missing CLI auth and keeps login cancellation token-free', async () => {
    const home = tempDir('tk-runtime-home-')
    writeFakeCli(defaultCliDir(home, 'cli_codex'), 'codex', '1.0.0', {
      text: 'Not logged in',
      ok: false
    })
    configureRuntimeCliResolver({ includeDefaultDirs: true, homeDir: home })
    const store = new AdeStore(':memory:')
    const service = new RuntimeSetupService({ store, dataDir: home, homeDir: home })
    let state = (await service.listStates({ refresh: true })).find((item) => item.runtimeId === 'cli_codex')!
    expect(state.auth.status).toBe('missing_auth')
    expect(state.status).toBe('auth_missing')

    const auth = service.prepareAuth('cli_codex')
    expect(auth.phase).toBe('waiting_user')
    expect(auth.interaction?.kind).toBe('terminal')
    expect(service.prepareAuth('cli_codex').operationId).toBe(auth.operationId)
    const cancelled = service.cancelAuth(auth.operationId!)
    expect(cancelled.phase).toBe('cancelled')
    const verified = await service.verifyAuthResult('cli_codex')
    expect(verified.phase).toBe('cancelled')
    expect(JSON.stringify(verified)).not.toMatch(/token|secret/i)
  })

  it('returns the active operation for repeated starts and cancels its process on request', async () => {
    const home = tempDir('tk-runtime-home-')
    configureRuntimeCliResolver({ includeDefaultDirs: true, homeDir: home })
    const store = new AdeStore(':memory:')
    let aborted = false
    const runner: RuntimeInstallRunner = async (input) => {
      await new Promise<void>((resolve) => {
        input.signal.addEventListener(
          'abort',
          () => {
            aborted = true
            resolve()
          },
          { once: true }
        )
      })
      return { exitCode: null, spawned: true, error: '安装已取消' }
    }
    const service = new RuntimeSetupService({
      store,
      dataDir: home,
      homeDir: home,
      installRunner: runner
    })
    const plan = service.prepareInstall('cli_claude')
    const first = await service.startInstall({ planId: plan.planId, planHash: plan.planHash })
    const repeated = await service.startInstall({ planId: plan.planId, planHash: plan.planHash })
    expect(repeated.operationId).toBe(first.operationId)
    service.cancelInstall(first.operationId)
    const finished = await waitForTerminal(service, first.operationId)
    expect(aborted).toBe(true)
    expect(finished.status).toBe('cancelled')
  })

  it('marks a persisted in-flight install uncertain after restart instead of rerunning', async () => {
    const home = tempDir('tk-runtime-home-')
    configureRuntimeCliResolver({ includeDefaultDirs: true, homeDir: home })
    const store = new AdeStore(':memory:')
    let release: (() => void) | null = null
    const runner: RuntimeInstallRunner = async (input) => {
      await new Promise<void>((resolve) => {
        release = resolve
        input.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      return { exitCode: null, spawned: true, error: '安装已取消' }
    }
    const service = new RuntimeSetupService({
      store,
      dataDir: home,
      homeDir: home,
      installRunner: runner
    })
    const plan = service.prepareInstall('cli_claude')
    const operation = await service.startInstall({ planId: plan.planId, planHash: plan.planHash })
    const restarted = new RuntimeSetupService({ store, dataDir: home, homeDir: home, installRunner: runner })
    expect(restarted.getInstallState(operation.operationId).status).toBe('uncertain')
    service.cancelInstall(operation.operationId)

    const logsPath = join(home, 'runtime-cli-logs', `${operation.operationId}.log`)
    if (existsSync(logsPath)) {
      expect(readFileSync(logsPath, 'utf-8').length).toBeLessThanOrEqual(64 * 1024 * 2)
    }

    // 重新检测后，uncertain 状态必须能根据最新二进制探测结果收敛，而不是永久卡死
    writeFakeCli(defaultCliDir(home, 'cli_claude'), 'claude', '1.5.0')
    const [reconciledView] = await restarted.refresh({ runtimeId: 'cli_claude' })
    expect(reconciledView?.status).toBe('ready')
    expect(restarted.getInstallState(operation.operationId).status).toBe('succeeded')
  })

  it('rejects media CLI as project manager during onboarding completion', async () => {
    const home = tempDir('tk-runtime-home-')
    configureRuntimeCliResolver({ includeDefaultDirs: true, homeDir: home })
    const store = new AdeStore(':memory:')
    const project = store.createProject({ name: '媒体拒绝项目', category: '测试' })
    const service = new RuntimeSetupService({ store, dataDir: home, homeDir: home })
    service.startOnboarding(project.id, { kind: 'project_team', projectId: project.id })
    store.setRuntimeBinding({ projectId: project.id, agentRole: 'coordinator', runtimeId: 'cli_mmx' })
    await expect(service.completeOnboarding(project.id, 'cli_mmx')).rejects.toThrow(/媒体 CLI 不能作为项目管家/)
  })

  it('allows user-confirmed auth for CLIs without read-only login probe while still failing explicit missing_auth', async () => {
    const home = tempDir('tk-runtime-home-')
    writeFakeCli(defaultCliDir(home, 'cli_claude'), 'claude', '1.0.0')
    configureRuntimeCliResolver({ includeDefaultDirs: true, homeDir: home })
    const store = new AdeStore(':memory:')
    const service = new RuntimeSetupService({ store, dataDir: home, homeDir: home })
    const prepared = service.prepareAuth('cli_claude')
    expect(prepared.phase).toBe('waiting_user')
    service.respondAuth({ operationId: prepared.operationId!, response: '' })
    const verified = await service.verifyAuthResult('cli_claude')
    expect(verified.phase).toBe('succeeded')
    expect(verified.error).toBeNull()
  })

  it('falls back safely when persisted onboarding JSON is malformed', () => {
    const home = tempDir('tk-runtime-home-')
    configureRuntimeCliResolver({ includeDefaultDirs: true, homeDir: home })
    const store = new AdeStore(':memory:')
    store.db
      .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
      .run('runtime_onboarding_v1', JSON.stringify({ schemaVersion: 1, status: 'bogus' }), new Date().toISOString())
    const service = new RuntimeSetupService({ store, dataDir: home, homeDir: home })
    expect(service.getOnboarding().status).toBe('not_started')
  })
})
