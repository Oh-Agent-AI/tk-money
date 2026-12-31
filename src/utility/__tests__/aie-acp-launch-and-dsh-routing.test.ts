import { resolveLockedSidecarEntry } from './helpers/locked-sidecar'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ResolvedCommand } from '../runtime/cli-detector'
import { resolveCliDshRuntime } from '../runtime/cli-detector'
import { dshAcpSessionCapabilitySnapshot } from '../runtime/dsh-acp-client'
import { buildAieAcpRuntimeLaunch, buildAieZcodeRuntimeLaunch, buildDefaultAieAcpLaunches, windowsDshDesktopShim } from '../agent-interaction/acp-launch'
import { BackendSelector, resolveSessionBackendChoice } from '../agent-interaction/backend-selector'
import { AgentInteractionRuntimeHost } from '../agent-interaction/runtime-host'
import { AgentInteractionSessionDriver, AIE_SESSION_DRIVER_ADAPTER_VERSION, aieSessionDriverCapabilitySnapshot } from '../agent-interaction/session-driver'
import type { AgentInteractionClient, AgentInteractionClientHandlers } from '../agent-interaction/client'
import type { AgentInteractionSessionOpenResult } from '../../shared/agent-interaction-contracts'
import { resolveAgentCapability } from '../../shared/agent-capabilities'
import { AgentSessionService } from '../agent-session/service'
import { AdeStore } from '../db/store'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) } catch { /* ignore */ }
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe('AIE-03.1 ACP launch 组装（与 legacy DshAcpSession 同源）', () => {
  it('launches the existing Windows desktop DSH shim without shell expansion of unsafe paths', () => {
    const shim = String.raw`C:\Program Files\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`
    const command = { executable: String.raw`C:\Program Files\DeepSeek Harness\DeepSeek Harness.exe`, prefixArgs: [], resolvedPath: shim }
    const root = String.raw`C:\Windows`
    expect(windowsDshDesktopShim(command, root, () => true)).toEqual({
      executable: String.raw`C:\Windows\System32\cmd.exe`,
      args: ['/d', '/v:off', '/c', 'call', shim, '--profile', 'acp']
    })
    expect(windowsDshDesktopShim({...command, resolvedPath: shim.replace('Program Files', '%USERPROFILE%')}, root, () => true)).toBeNull()
    expect(windowsDshDesktopShim(command, root, () => false)).toBeNull()
  })

  it('cli_dsh launch preserves bundled Node executable, prefixArgs, isolated envPolicy and DSH_HOME/DSH_AGENTS_HOME', async () => {
    const cmd: ResolvedCommand = {
      executable: '/opt/node24/bin/node',
      prefixArgs: ['/app/dsh-runtime/lib/bin.js'],
      resolvedPath: '/app/dsh-runtime/lib/bin.js',
      env: { DSH_HOME: '/state/dsh-home', DSH_AGENTS_HOME: '/state/dsh-agents' },
      envPolicy: 'isolated',
      dshSource: 'bundled'
    }
    const resolveDsh = vi.fn(() => ({ source: 'bundled' as const, command: cmd, error: null }))
    const toSpawnable = vi.fn(async (c: ResolvedCommand | null) => c ? { ...c, executable: '/real/node24' } : null)
    const spec = await buildAieAcpRuntimeLaunch('cli_dsh', {
      resolveDsh: resolveDsh as never,
      toSpawnable
    })
    expect(resolveDsh).toHaveBeenCalledTimes(1)
    expect(toSpawnable).toHaveBeenCalledWith(cmd)
    expect(spec).toMatchObject({
      executable: '/real/node24',
      args: ['/app/dsh-runtime/lib/bin.js', '--profile', 'acp'],
      env: { DSH_HOME: '/state/dsh-home', DSH_AGENTS_HOME: '/state/dsh-agents' },
      envPolicy: 'isolated'
    })
  })

  it('cli_dsh bundled candidate failure returns null launch instead of falling back to external dsh', async () => {
    const spec = await buildAieAcpRuntimeLaunch('cli_dsh', {
      resolveDsh: (() => ({ source: 'bundled', command: null, error: '内置候选校验失败' })) as never,
      resolveCommand: (() => { throw new Error('must not call external resolveCliCommand for cli_dsh') }) as never
    })
    expect(spec).toBeNull()
  })

  it('generic ACP launch uses resolveCliCommand + toSpawnableCommand and buildDefaultAieAcpLaunches covers 4 ACP runtimes', async () => {
    const seen: string[] = []
    const spec = await buildAieAcpRuntimeLaunch('cli_kimi', {
      resolveCommand: ((id: string) => {
        seen.push(id)
        return { executable: '/bin/kimi', prefixArgs: [], resolvedPath: '/bin/kimi' }
      }) as never,
      toSpawnable: (async (c: ResolvedCommand | null) => c) as never
    })
    expect(seen).toEqual(['cli_kimi'])
    expect(spec).toMatchObject({ executable: '/bin/kimi', args: ['acp'], envPolicy: 'isolated', startupTimeoutMs: expect.any(Number) })

    const map = await buildDefaultAieAcpLaunches({
      resolveDsh: (() => ({ source: 'bundled', command: null, error: 'not staged' })) as never,
      resolveCommand: (() => null) as never
    })
    expect(map).toEqual({})
  })

  it('cli_zcode launch pins app-server args and carries trusted default model, state dir and provider rule template env', async () => {
    const ruleDir = tempDir('aie-zcode-rules-')
    const userConfigPath = join(ruleDir, 'provider_config.json')
    const providerConfigRules = { providerRules: [{ providerId: 'deepseek', providerName: 'DeepSeek' }] }
    writeFileSync(userConfigPath, JSON.stringify({
      schemaVersion: 1,
      config: { providerConfigRules, modelConfigRules: { providerModelRules: [] }, defaultModelSelection: { providerId: 'other', modelId: 'x' } }
    }))
    const spec = await buildAieZcodeRuntimeLaunch({
      dataDir: '/state/data',
      selection: { providerId: 'acct', modelId: 'm1', reasoningLevel: 'high' },
      env: {
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: '/state/builtin.json',
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: userConfigPath
      },
      resolveCommand: (() => ({ executable: '/bin/zcode', prefixArgs: [], resolvedPath: '/bin/zcode' })) as never,
      toSpawnable: (async (c: ResolvedCommand | null) => c) as never
    })
    expect(spec).toMatchObject({
      executable: '/bin/zcode',
      args: ['app-server'],
      envPolicy: 'isolated',
      env: {
        AGENT_INTERACTION_ZCODE_STATE_DIR: join('/state/data', 'agent-interaction', 'zcode'),
        AGENT_INTERACTION_ZCODE_DEFAULT_PROVIDER_ID: 'acct',
        AGENT_INTERACTION_ZCODE_DEFAULT_MODEL_ID: 'm1',
        AGENT_INTERACTION_ZCODE_DEFAULT_REASONING_LEVEL: 'high',
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: '/state/builtin.json',
        AGENT_INTERACTION_ZCODE_PROVIDER_RULES_JSON: JSON.stringify({
          providerConfigRules,
          modelConfigRules: { providerModelRules: [] }
        })
      }
    })

    const fromEnv = await buildAieZcodeRuntimeLaunch({
      dataDir: '/state/data',
      env: {
        ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: '/state/builtin.json',
        TK_MONEY_ZCODE_MODEL_SELECTION: 'deepseek/deepseek-flash#max'
      },
      resolveCommand: (() => ({ executable: '/bin/zcode', prefixArgs: [], resolvedPath: '/bin/zcode' })) as never,
      toSpawnable: (async (c: ResolvedCommand | null) => c) as never
    })
    expect(fromEnv?.env).toMatchObject({
      AGENT_INTERACTION_ZCODE_DEFAULT_PROVIDER_ID: 'deepseek',
      AGENT_INTERACTION_ZCODE_DEFAULT_MODEL_ID: 'deepseek-flash',
      AGENT_INTERACTION_ZCODE_DEFAULT_REASONING_LEVEL: 'max'
    })
  })
})

describe('AIE-03.1 cli_dsh dshCredentials 协议下发', () => {
  function fakeClient() {
    let handlers: AgentInteractionClientHandlers = {}
    const openResult: AgentInteractionSessionOpenResult = {
      sessionId: 'ps1',
      generation: 'g1',
      nativeSessionId: 'native-1',
      backend: 'agent-interaction-ts',
      coreVersion: '0.6.5',
      adapterVersion: '0.6.5',
      engineVersion: null,
      hostMcp: { status: 'not_configured', toolCount: null }
    }
    const openSession = vi.fn(async (_params?: Record<string, unknown>) => openResult)
    const recoverSession = vi.fn(async (_params?: Record<string, unknown>) => ({
      outcome: 'resumed' as const,
      nativeSessionId: 'native-1',
      resumeProof: { verifiedAt: new Date().toISOString(), method: 'session_load_rpc' as const },
      lastConfirmedTurnId: null,
      lastConfirmedTurnStatus: null,
      replayFromSeq: 0,
      openToolCalls: []
    }))
    const closeSession = vi.fn(async () => ({
      state: 'tree_cleared' as const, openToolCalls: [], lastConfirmedTurnId: null, lastConfirmedTurnStatus: null
    }))
    const client = {
      setHandlers: (h: AgentInteractionClientHandlers) => { handlers = h },
      openSession,
      recoverSession,
      closeSession
    } as unknown as AgentInteractionClient
    return { client, openSession, recoverSession, handlers: () => handlers }
  }

  it('passes dshCredentials on fresh open for cli_dsh and never for other ACP runtimes', async () => {
    const dir = tempDir('aie-dsh-cred-open-')
    const resolveCreds = vi.fn(async () => ({ DEEPSEEK_API_KEY: 'sk-host-secret-not-logged' }))

    const dshFake = fakeClient()
    const dshDriver = new AgentInteractionSessionDriver({
      client: dshFake.client,
      hostSessionId: 's-dsh',
      generation: 'g1',
      workDir: dir,
      runtimeId: 'cli_dsh',
      resolveDshCredentials: resolveCreds
    })
    await dshDriver.start()
    expect(resolveCreds).toHaveBeenCalledTimes(1)
    expect(dshFake.openSession.mock.calls[0]![0]).toMatchObject({
      dshCredentials: { DEEPSEEK_API_KEY: 'sk-host-secret-not-logged' }
    })
    dshDriver.close()

    const kimiFake = fakeClient()
    const kimiDriver = new AgentInteractionSessionDriver({
      client: kimiFake.client,
      hostSessionId: 's-kimi',
      generation: 'g1',
      workDir: dir,
      runtimeId: 'cli_kimi',
      resolveDshCredentials: resolveCreds
    })
    await kimiDriver.start()
    expect(kimiFake.openSession.mock.calls[0]![0]).not.toHaveProperty('dshCredentials')
    expect(resolveCreds).toHaveBeenCalledTimes(1)
    kimiDriver.close()
  })

  it('passes dshCredentials on session/recover when resumeSessionId is set', async () => {
    const dir = tempDir('aie-dsh-cred-recover-')
    const fake = fakeClient()
    const driver = new AgentInteractionSessionDriver({
      client: fake.client,
      hostSessionId: 's-dsh-r',
      generation: 'g2',
      workDir: dir,
      runtimeId: 'cli_dsh',
      resumeSessionId: 'native-prev-1',
      sessionPersistence: 'persistent',
      resolveDshCredentials: async () => ({ DEEPSEEK_API_KEY: 'sk-resume-key' })
    })
    await driver.start()
    expect(fake.recoverSession).toHaveBeenCalledTimes(1)
    expect(fake.recoverSession.mock.calls[0]![0]).toMatchObject({
      nativeSessionId: 'native-prev-1',
      dshCredentials: { DEEPSEEK_API_KEY: 'sk-resume-key' }
    })
    driver.close()
  })
})

describe('AIE-03.1 路由默认值单一来源（service.ts 与 backend-selector.ts）', () => {
  it('AgentSessionService fingerprint and BackendSelector resolve identically across default/runtime/project policies', () => {
    const dir = tempDir('aie-route-parity-')
    const store = new AdeStore(':memory:')
    const policy = {
      runtimeBackends: { cli_dsh: 'agent-interaction-ts' as const },
      projectBackends: { p_aie: 'agent-interaction-ts' as const }
    }
    const service = new AgentSessionService(store, { dataDir: dir, mcpEnabled: false, agentInteraction: policy })
    try {
      const cases: Array<{ runtimeId: string; projectId?: string }> = [
        { runtimeId: 'cli_codex' },
        { runtimeId: 'cli_dsh' },
        { runtimeId: 'cli_kimi', projectId: 'p_other' },
        { runtimeId: 'cli_kimi', projectId: 'p_aie' },
        { runtimeId: 'cli_mcode' },
        { runtimeId: 'cli_zcode', projectId: 'p_aie' }
      ]
      for (const c of cases) {
        const expected = resolveSessionBackendChoice({ runtimeId: c.runtimeId, policy, projectId: c.projectId })
        expect(new BackendSelector(policy).selectBackend({ runtimeId: c.runtimeId, projectId: c.projectId })).toBe(expected)
        const fp = service.sessionAdapterFingerprint(c.runtimeId, c.projectId)
        expect(fp).not.toBeNull()
        if (expected === 'agent-interaction-ts') {
          expect(fp!.adapterVersion).toBe(AIE_SESSION_DRIVER_ADAPTER_VERSION)
        } else if (c.runtimeId !== 'cli_codex') {
          expect(fp!.adapterVersion).not.toBe(AIE_SESSION_DRIVER_ADAPTER_VERSION)
        }
      }
      // cli_zcode 已迁入 AIE：默认与显式 AIE 策略都使用 AIE 适配器指纹
      expect(service.sessionAdapterFingerprint('cli_zcode')!.adapterVersion).toBe(AIE_SESSION_DRIVER_ADAPTER_VERSION)
      expect(service.sessionAdapterFingerprint('cli_zcode', 'p_aie')!.adapterVersion).toBe(AIE_SESSION_DRIVER_ADAPTER_VERSION)
    } finally {
      service.closeAll()
      store.close()
    }
  })
})

const SIDECAR_ENTRY = resolveLockedSidecarEntry()
const HAS_REAL_DSH = (() => {
  const prev = process.env.ADE_DSH_NODE_EXECUTABLE
  process.env.ADE_DSH_NODE_EXECUTABLE = process.execPath
  try { return Boolean(resolveCliDshRuntime().command) } catch { return false } finally {
    if (prev === undefined) delete process.env.ADE_DSH_NODE_EXECUTABLE
    else process.env.ADE_DSH_NODE_EXECUTABLE = prev
  }
})()

describe('AIE-03.1 真实内置 DSH 0.3.0-rc.3 + 锁定 AIE sidecar 对照（零模型 prompt、零模型费用）', () => {
  it.runIf(Boolean(SIDECAR_ENTRY) && HAS_REAL_DSH)(
    'legacy vs AIE verifyAdapter all reach verified across MCP off/on with matching capability facts',
    async () => {
      const prevNode = process.env.ADE_DSH_NODE_EXECUTABLE
      process.env.ADE_DSH_NODE_EXECUTABLE = process.execPath
      const dir = tempDir('aie-dsh-real-cmp-')
      const legacyCap = dshAcpSessionCapabilitySnapshot('cli_dsh')
      const aieCap = aieSessionDriverCapabilitySnapshot({
        runtimeId: 'cli_dsh',
        structuredOutput: false,
        supportsTurnCancel: true,
        hostMcpConfigured: true
      })
      // 规格 03.1 步骤 1：能力声明对照——核心安全/停止声明一致
      for (const key of ['structured_output', 'cancel.descendants', 'usage.tree', 'usage.cost', 'attachments.image'] as const) {
        expect(resolveAgentCapability(aieCap, key).state).toBe(resolveAgentCapability(legacyCap, key).state)
      }
      expect(resolveAgentCapability(aieCap, 'cancel.turn').state).toBe('unverified')
      // AIE 0.6.5 ACP 不上报 usage 事件：用量能力声明 unsupported，费用保持未知不记 0
      expect(resolveAgentCapability(aieCap, 'usage.turn').state).toBe('unsupported')

      try {
        for (const mcpEnabled of [false, true]) {
          const results: Array<{ label: string; probe: Record<string, unknown> }> = []
          for (const mode of ['legacy', 'aie'] as const) {
            const store = new AdeStore(':memory:')
            store.updateAppSettings({ agentAutoName: false })
            const service = new AgentSessionService(store, {
              dataDir: dir,
              mcpEnabled,
              ...(mode === 'aie' ? {
                agentInteraction: {
                  runtimeBackends: { cli_dsh: 'agent-interaction-ts' },
                  processManagerOptions: {
                    entryPath: SIDECAR_ENTRY!,
                    enforceHashForEntryPath: true,
                    allowEnvOverride: false
                  }
                }
              } : { agentInteraction: { runtimeBackends: { cli_dsh: 'legacy' as const } } })
            })
            try {
              // 握手时限按实测放宽：空载约 10s/次，全量并发下 25s 会被拖过线（产品默认 150s）
              const probe = await service.verifyAdapter('cli_dsh', { timeoutMs: 90_000 })
              results.push({ label: mode, probe: probe as unknown as Record<string, unknown> })
              expect(probe).toMatchObject({
                runtimeId: 'cli_dsh',
                ok: true,
                outcome: 'verified',
                started: true,
                closed: true,
                processExited: true,
                mcpAttached: mcpEnabled,
                hostMcpStatus: mcpEnabled ? 'ready' : null,
                adapterVersion: mode === 'aie' ? AIE_SESSION_DRIVER_ADAPTER_VERSION : 'dsh-acp-session/v3'
              })
              // 零 prompt：probe.steps 仅含握手四步，不含 send/prompt
              expect(probe.steps.map((s) => s.step)).toEqual(['passport', 'start', 'close', 'process_exit'])
            } finally {
              await service.closeAllAndWait(10_000)
              store.close()
            }
          }
          expect(results).toHaveLength(2)
        }
      } finally {
        if (prevNode === undefined) delete process.env.ADE_DSH_NODE_EXECUTABLE
        else process.env.ADE_DSH_NODE_EXECUTABLE = prevNode
      }
    },
    600_000
  )

  it.runIf(Boolean(SIDECAR_ENTRY) && HAS_REAL_DSH)(
    'AIE cli_dsh native session recover via session/recover reports real resume outcome and rebinds driver',
    async () => {
      const prevNode = process.env.ADE_DSH_NODE_EXECUTABLE
      process.env.ADE_DSH_NODE_EXECUTABLE = process.execPath
      const dir = tempDir('aie-dsh-recover-')
      const workDir = join(dir, 'work')
      mkdirSync(workDir, { recursive: true })
      const launch = await buildAieAcpRuntimeLaunch('cli_dsh')
      expect(launch).not.toBeNull()
      const host = new AgentInteractionRuntimeHost({
        processManagerOptions: {
          entryPath: SIDECAR_ENTRY!,
          enforceHashForEntryPath: true,
          allowEnvOverride: false,
          extraEnv: {
            AGENT_INTERACTION_RUNTIME_LAUNCHES_JSON: JSON.stringify({ cli_dsh: launch })
          }
        }
      })
      try {
        const driver1 = await host.createDriver({
          hostSessionId: 'dsh-rec-host-1',
          generation: 'g1',
          workDir,
          runtimeId: 'cli_dsh',
          sessionPersistence: 'persistent'
        })
        const started = await driver1.start()
        const nativeId = started.sessionId
        expect(nativeId).toBeTruthy()

        await driver1.closeSession({ timeoutMs: 10_000 })

        const driver2 = await host.createDriver({
          hostSessionId: 'dsh-rec-host-2',
          generation: 'g2',
          workDir,
          runtimeId: 'cli_dsh',
          resumeSessionId: nativeId,
          sessionPersistence: 'persistent'
        })
        const second = await driver2.start()
        expect(second.sessionId).toBe(nativeId)
        expect(driver2.resumedNativeSession).toBe(true)
        await driver2.closeSession({ timeoutMs: 10_000 })
      } finally {
        await host.stop()
        if (prevNode === undefined) delete process.env.ADE_DSH_NODE_EXECUTABLE
        else process.env.ADE_DSH_NODE_EXECUTABLE = prevNode
      }
    },
    240_000
  )
})
