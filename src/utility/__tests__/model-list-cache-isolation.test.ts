import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ResolvedCommand } from '../runtime/cli-detector'
import { setDshCredentialTransportForTest } from '../runtime/dsh-credentials'
import {
  classifyRuntimeModelListError,
  computeModelListCacheContext,
  listRuntimeModels,
  resetRuntimeModelListCacheForTest
} from '../runtime/model-list'
import type { RuntimeModelOption } from '../../shared/runtime-models'

const tempDirs: string[] = []

afterEach(() => {
  setDshCredentialTransportForTest(null)
  resetRuntimeModelListCacheForTest()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeCommand(label: string, env?: Record<string, string>): ResolvedCommand {
  const dir = makeTempDir(`ml-cache-${label}-`)
  const script = join(dir, 'fake-cli.mjs')
  writeFileSync(script, `// ${label}\nexport const tag = ${JSON.stringify(label)}\n`, 'utf-8')
  return {
    executable: process.execPath,
    prefixArgs: [script],
    resolvedPath: script,
    ...(env ? { env } : {})
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise((r) => setTimeout(r, 5))
  }
}

function modelsFor(id: string): RuntimeModelOption[] {
  return [{ id, label: `Label ${id}`, effortOptions: ['low', 'high'] }]
}

describe('computeModelListCacheContext 复合缓存键与配置指纹', () => {
  it('Base URL、凭据哈希、commandOverride 路径与非敏感 env 变化都会产生新指纹且不含明文密钥', async () => {
    const secretA = 'sk-secret-account-alpha-123456'
    const secretB = 'sk-secret-account-beta-789012'
    setDshCredentialTransportForTest(async () => ({ DEEPSEEK_API_KEY: secretA }))

    const baseCmd = makeCommand('dsh-a', { DEEPSEEK_BASE_URL: 'https://api-a.example.com/anthropic/' })
    const c1 = await computeModelListCacheContext('cli_dsh', { commandOverride: baseCmd })
    expect(c1.cacheKey.startsWith('cli_dsh:')).toBe(true)
    expect(c1.cacheKey).not.toContain(secretA)

    const c1Repeat = await computeModelListCacheContext('cli_dsh', { commandOverride: baseCmd })
    expect(c1Repeat).toEqual(c1)

    setDshCredentialTransportForTest(async () => ({ DEEPSEEK_API_KEY: secretB }))
    const cCredB = await computeModelListCacheContext('cli_dsh', { commandOverride: baseCmd })
    expect(cCredB.configFingerprint).not.toBe(c1.configFingerprint)
    expect(cCredB.cacheKey).not.toContain(secretB)

    setDshCredentialTransportForTest(async () => ({ DEEPSEEK_API_KEY: secretA }))
    const cUrlB = await computeModelListCacheContext('cli_dsh', {
      commandOverride: makeCommand('dsh-b', { DEEPSEEK_BASE_URL: 'https://api-b.example.com/anthropic' })
    })
    expect(cUrlB.configFingerprint).not.toBe(c1.configFingerprint)

    const cPathB = await computeModelListCacheContext('cli_dsh', {
      commandOverride: makeCommand('other', { DEEPSEEK_BASE_URL: 'https://api-a.example.com/anthropic/' })
    })
    expect(cPathB.configFingerprint).not.toBe(c1.configFingerprint)

    const cEnvB = await computeModelListCacheContext('cli_dsh', {
      commandOverride: {
        ...baseCmd,
        env: { ...baseCmd.env, DEEPSEEK_BASE_URL: 'https://api-a.example.com/anthropic/', CUSTOM_FLAG: '1' }
      }
    })
    expect(cEnvB.configFingerprint).not.toBe(c1.configFingerprint)

    const cEnvKeyA = await computeModelListCacheContext('cli_kimi', {
      commandOverride: makeCommand('kimi', { KIMI_CODE_HOME: '/tmp/kimi-acct-a', CUSTOM_TOKEN: 'tok-1' })
    })
    const cEnvKeyB = await computeModelListCacheContext('cli_kimi', {
      commandOverride: makeCommand('kimi2', { KIMI_CODE_HOME: '/tmp/kimi-acct-a', CUSTOM_TOKEN: 'tok-2' })
    })
    expect(cEnvKeyB.configFingerprint).not.toBe(cEnvKeyA.configFingerprint)
    expect(JSON.stringify(cEnvKeyB)).not.toContain('tok-2')
  })

  it('二进制/入口文件 size 或 mtime 变化会改变指纹，CODEX_HOME 变化也会改变指纹', async () => {
    const cmd = makeCommand('codex-stat')
    const base = await computeModelListCacheContext('cli_codex', { commandOverride: cmd })

    writeFileSync(cmd.resolvedPath, '// replaced binary entry with a different size\n', 'utf-8')
    const afterSize = await computeModelListCacheContext('cli_codex', { commandOverride: cmd })
    expect(afterSize.configFingerprint).not.toBe(base.configFingerprint)

    const future = new Date(Date.now() + 60_000)
    utimesSync(cmd.resolvedPath, future, future)
    const afterMtime = await computeModelListCacheContext('cli_codex', { commandOverride: cmd })
    expect(afterMtime.configFingerprint).not.toBe(afterSize.configFingerprint)

    const homeA = await computeModelListCacheContext('cli_codex', {
      commandOverride: { ...cmd, env: { CODEX_HOME: '/tmp/codex-home-a' } }
    })
    const homeB = await computeModelListCacheContext('cli_codex', {
      commandOverride: { ...cmd, env: { CODEX_HOME: '/tmp/codex-home-b' } }
    })
    expect(homeA.configFingerprint).not.toBe(homeB.configFingerprint)
  })
})

describe('listRuntimeModels 缓存隔离、单飞与代次围栏（AC18）', () => {
  it('不同 Base URL / 凭据上下文各自独立探测与缓存，切回旧上下文才命中旧缓存', async () => {
    const cmdA = makeCommand('acct-a', { DEEPSEEK_BASE_URL: 'https://a.example.com/anthropic' })
    const cmdB = makeCommand('acct-b', { DEEPSEEK_BASE_URL: 'https://b.example.com/anthropic' })
    setDshCredentialTransportForTest(async () => ({ DEEPSEEK_API_KEY: 'key-account-a' }))

    let probeCalls = 0
    const probeRunner = vi.fn(async (_runtimeId, options) => {
      probeCalls += 1
      const baseUrl = options.commandOverride?.env?.DEEPSEEK_BASE_URL ?? ''
      return baseUrl.includes('a.example.com') ? modelsFor('model-from-A') : modelsFor('model-from-B')
    })

    const viewA1 = await listRuntimeModels('cli_dsh', { commandOverride: cmdA, probeRunner })
    expect(viewA1.source).toBe('probed')
    expect(viewA1.models[0]?.id).toBe('model-from-A')
    expect(viewA1.configFingerprint).toBeTruthy()
    expect(viewA1.errorKind).toBeNull()

    const viewB = await listRuntimeModels('cli_dsh', { commandOverride: cmdB, probeRunner })
    expect(viewB.source).toBe('probed')
    expect(viewB.models[0]?.id).toBe('model-from-B')
    expect(viewB.configFingerprint).not.toBe(viewA1.configFingerprint)
    expect(probeCalls).toBe(2)

    const viewA2 = await listRuntimeModels('cli_dsh', { commandOverride: cmdA, probeRunner })
    expect(viewA2.models[0]?.id).toBe('model-from-A')
    expect(viewA2.verifiedAt).toBe(viewA1.verifiedAt)
    expect(probeCalls).toBe(2)

    setDshCredentialTransportForTest(async () => ({ DEEPSEEK_API_KEY: 'key-account-a2' }))
    const viewA2ndCred = await listRuntimeModels('cli_dsh', { commandOverride: cmdA, probeRunner })
    expect(viewA2ndCred.configFingerprint).not.toBe(viewA1.configFingerprint)
    expect(probeCalls).toBe(3)
  })

  it('不同配置并发在途探测不共用 inflight Promise；同上下文非 force 并发只跑一次', async () => {
    const cmdA = makeCommand('conc-a', { DEEPSEEK_BASE_URL: 'https://a.example.com' })
    const cmdB = makeCommand('conc-b', { DEEPSEEK_BASE_URL: 'https://b.example.com' })

    const pendingA = deferred<RuntimeModelOption[]>()
    const pendingB = deferred<RuntimeModelOption[]>()
    let calls = 0
    const probeRunner = vi.fn((runtimeId, options) => {
      calls += 1
      const url = options.commandOverride?.env?.DEEPSEEK_BASE_URL ?? ''
      if (url.includes('a.example.com')) return pendingA.promise
      return pendingB.promise
    })

    const pA1 = listRuntimeModels('cli_dsh', { commandOverride: cmdA, probeRunner })
    const pA2 = listRuntimeModels('cli_dsh', { commandOverride: cmdA, probeRunner })
    const pB = listRuntimeModels('cli_dsh', { commandOverride: cmdB, probeRunner })
    await waitFor(() => calls === 2)

    pendingA.resolve(modelsFor('shared-A'))
    pendingB.resolve(modelsFor('only-B'))
    const [a1, a2, b] = await Promise.all([pA1, pA2, pB])
    expect(a1.models[0]?.id).toBe('shared-A')
    expect(a2.models[0]?.id).toBe('shared-A')
    expect(b.models[0]?.id).toBe('only-B')
    expect(calls).toBe(2)
  })

  it('同一上下文命中缓存保留首次 verifiedAt', async () => {
    const cmd = makeCommand('ttl')
    let clock = 1_700_000_000_000
    let calls = 0
    const probeRunner = vi.fn(async () => {
      calls += 1
      return modelsFor('ttl-model')
    })
    const first = await listRuntimeModels('cli_codex', { commandOverride: cmd, probeRunner, now: () => clock })
    clock += 5 * 60_000
    const second = await listRuntimeModels('cli_codex', { commandOverride: cmd, probeRunner, now: () => clock })
    expect(second.source).toBe('probed')
    expect(second.verifiedAt).toBe(first.verifiedAt)
    expect(calls).toBe(1)
  })

  it('两次 force 并发：先发起但晚到的旧探测不覆盖后发起的更新缓存', async () => {
    const cmd = makeCommand('force-fence')
    const dOld = deferred<RuntimeModelOption[]>()
    const dNew = deferred<RuntimeModelOption[]>()
    let callIndex = 0
    const probeRunner = vi.fn(() => {
      callIndex += 1
      return callIndex === 1 ? dOld.promise : dNew.promise
    })

    const pOld = listRuntimeModels('cli_kimi', { commandOverride: cmd, probeRunner, force: true })
    const pNew = listRuntimeModels('cli_kimi', { commandOverride: cmd, probeRunner, force: true })
    await waitFor(() => callIndex === 2)

    dNew.resolve(modelsFor('newer-model'))
    const newView = await pNew
    expect(newView.models[0]?.id).toBe('newer-model')

    dOld.resolve(modelsFor('older-model'))
    const oldView = await pOld
    expect(oldView.models[0]?.id).toBe('older-model')

    const after = await listRuntimeModels('cli_kimi', { commandOverride: cmd, probeRunner })
    expect(after.models[0]?.id).toBe('newer-model')
    expect(after.verifiedAt).toBe(newView.verifiedAt)
    expect(callIndex).toBe(2)
  })

  it('reset 递增 epoch 后，在途旧探测回包不写缓存也不写 lastGood', async () => {
    const cmd = makeCommand('epoch-reset')
    const pending = deferred<RuntimeModelOption[]>()
    let calls = 0
    const probeRunner = vi.fn(() => {
      calls += 1
      if (calls === 1) return pending.promise
      return Promise.resolve(modelsFor('after-reset'))
    })

    const inflightCall = listRuntimeModels('cli_dsh', { commandOverride: cmd, probeRunner })
    await waitFor(() => calls === 1)
    resetRuntimeModelListCacheForTest()

    pending.resolve(modelsFor('stale-before-reset'))
    await inflightCall

    const fresh = await listRuntimeModels('cli_dsh', { commandOverride: cmd, probeRunner })
    expect(fresh.models[0]?.id).toBe('after-reset')
    expect(calls).toBe(2)

    const failing = await listRuntimeModels('cli_dsh', {
      commandOverride: cmd,
      force: true,
      probeRunner: async () => {
        throw new Error('timeout while listing models')
      }
    })
    expect(failing.source).toBe('catalog')
    expect(failing.lastGood?.models[0]?.id).toBe('after-reset')

    resetRuntimeModelListCacheForTest()
    const lateFail = await listRuntimeModels('cli_dsh', {
      commandOverride: cmd,
      force: true,
      probeRunner: async () => {
        throw new Error('boom engine crash')
      }
    })
    expect(lateFail.lastGood).toBeNull()
  })

  it('同上下文失败保留 lastGood 与原 verifiedAt（不受失败 30s TTL 抹除），其他上下文失败 lastGood 为空', async () => {
    const cmdA = makeCommand('last-good-a', { DEEPSEEK_BASE_URL: 'https://lg-a.example.com' })
    const cmdB = makeCommand('last-good-b', { DEEPSEEK_BASE_URL: 'https://lg-b.example.com' })
    let clock = 1_700_100_000_000
    const goodModels = [{ id: 'deepseek-good-1', label: 'DeepSeek Good 1', effortOptions: ['low'] }]
    let shouldFail = false

    const probeRunner = vi.fn(async () => {
      if (shouldFail) throw new Error('no API key for provider route "deepseek-official"')
      return goodModels
    })

    const okView = await listRuntimeModels('cli_dsh', {
      commandOverride: cmdA,
      probeRunner,
      now: () => clock
    })
    expect(okView.source).toBe('probed')
    expect(okView.errorKind).toBeNull()
    const originalVerifiedAt = okView.verifiedAt!

    clock += 5_000
    shouldFail = true
    const failView = await listRuntimeModels('cli_dsh', {
      commandOverride: cmdA,
      probeRunner,
      force: true,
      now: () => clock
    })
    expect(failView.source).toBe('catalog')
    expect(failView.verifiedAt).toBeNull()
    expect(failView.error).toContain('DSH 模型列表探测失败')
    expect(failView.error).toContain('缺少 API Key')
    expect(failView.errorKind).toBe('auth_required')
    expect(failView.configFingerprint).toBe(okView.configFingerprint)
    expect(failView.lastGood?.verifiedAt).toBe(originalVerifiedAt)
    expect(failView.lastGood?.models).toEqual(goodModels)

    if (failView.lastGood) {
      failView.lastGood.models[0]!.label = 'mutated by caller'
      failView.lastGood.models[0]!.effortOptions!.push('mutated')
    }
    clock += 31_000
    const failAfterTtl = await listRuntimeModels('cli_dsh', {
      commandOverride: cmdA,
      probeRunner,
      now: () => clock
    })
    expect(failAfterTtl.source).toBe('catalog')
    expect(failAfterTtl.lastGood?.verifiedAt).toBe(originalVerifiedAt)
    expect(failAfterTtl.lastGood?.models).toEqual(goodModels)

    shouldFail = false
    const recovered = await listRuntimeModels('cli_dsh', {
      commandOverride: cmdA,
      probeRunner,
      force: true,
      now: () => clock
    })
    expect(recovered.source).toBe('probed')
    expect(recovered.error).toBeNull()
    expect(recovered.errorKind).toBeNull()

    shouldFail = true
    const failB = await listRuntimeModels('cli_dsh', {
      commandOverride: cmdB,
      probeRunner,
      force: true,
      now: () => clock
    })
    expect(failB.source).toBe('catalog')
    expect(failB.lastGood).toBeNull()
    expect(failB.configFingerprint).not.toBe(okView.configFingerprint)
  })

  it('probeRunner 返回空数组时按 empty 失败回退 catalog', async () => {
    const cmd = makeCommand('empty-list')
    const view = await listRuntimeModels('cli_codex', {
      commandOverride: cmd,
      probeRunner: async () => []
    })
    expect(view.source).toBe('catalog')
    expect(view.error).toBeTruthy()
    expect(view.errorKind).toBe('empty')
  })

  it('ZCode returns the runtime model list instead of pretending a static catalog is live', async () => {
    const view = await listRuntimeModels('cli_zcode', { force:true, probeRunner: async () => modelsFor('zcode-live') })
    expect(view.source).toBe('probed')
    expect(view.models).toEqual(modelsFor('zcode-live'))
  })

  it('非 PROBEABLE_RUNTIMES 仍直接返回静态目录，不调用 probeRunner', async () => {
    const probeRunner = vi.fn(async () => modelsFor('should-not-run'))
    for (const runtimeId of ['cli_gemini', 'cli_mmx', 'local_builtin'] as const) {
      const view = await listRuntimeModels(runtimeId, { probeRunner })
      expect(view.source).toBe('catalog')
      expect(view.error).toBeNull()
      expect(view.configFingerprint).toBeUndefined()
    }
    expect(probeRunner).not.toHaveBeenCalled()
  })
})

describe('classifyRuntimeModelListError 错误类型分类', () => {
  it.each([
    { kind: 'timeout', error: Object.assign(new Error('socket hung up'), { name: 'TimeoutError' }) },
    { kind: 'timeout', error: new Error('DSH 模型列表探测超时（25000ms 内未完成握手）') },
    { kind: 'timeout', error: new Error('request timed out after 20000ms') },
    { kind: 'auth_required', error: new Error('llm-deepseek: no API key for provider route "deepseek-official"') },
    { kind: 'auth_required', error: new Error('no api key') },
    { kind: 'auth_required', error: new Error('auth_required: token expired') },
    { kind: 'auth_required', error: new Error('401 Unauthorized') },
    { kind: 'auth_required', error: new Error('not logged in, please login') },
    { kind: 'auth_required', error: new Error('当前未登录，请先登录') },
    { kind: 'not_installed', error: Object.assign(new Error('spawn dsh ENOENT'), { code: 'ENOENT' }) },
    { kind: 'not_installed', error: new Error('Codex CLI (codex) is not installed or could not be resolved') },
    { kind: 'not_installed', error: new Error('本机未安装该运行时 CLI') },
    { kind: 'empty', error: new Error('DSH 会话没有宣告任何可选模型（session/new 未返回 model 配置项）') },
    { kind: 'empty', error: new Error('Codex app-server model/list 未返回任何可用模型') },
    { kind: 'empty', error: new Error('模型列表为空') },
    { kind: 'unsupported', error: new Error('capability_unsupported: model/list') },
    { kind: 'invalid_config', error: new Error('invalid config: expected TOML table') },
    { kind: 'invalid_config', error: new Error('配置文件格式错误：缺少字段') },
    { kind: 'engine_error', error: new Error('boom: dsh handshake refused') },
    { kind: 'engine_error', error: new Error('ECONNRESET') }
  ])('归为 $kind', ({ kind, error }) => {
    expect(classifyRuntimeModelListError(error)).toBe(kind)
  })

  it('mtime/size 的目录 stat 失败返回 null 不抛错（路径不存在时指纹仍可计算）', async () => {
    const dir = makeTempDir('missing-stat-')
    const missing = join(dir, 'nested', 'missing-cli')
    mkdirSync(dir, { recursive: true })
    const ctx = await computeModelListCacheContext('cli_codex', {
      commandOverride: { executable: missing, prefixArgs: [missing], resolvedPath: missing }
    })
    expect(ctx.configFingerprint).toMatch(/^[0-9a-f]{64}$/)
  })
})
