import { describe, expect, it, vi } from 'vitest'
import type { RuntimeInfo, RuntimeProviderId } from '../../shared/contracts'
import { createRuntimeDetector, type RuntimeStaticMeta } from '../runtime/cli-detector'
import { CODEX_AUTH_REQUIRED, codexAuthFailed, codexLoginStatus, needsCodexLogin } from '../runtime/codex-auth'
import { resolveRuntimeProtocolState } from '../runtime/runtime-protocol-state'

// 全部用替身，不拉起真实 CLI；缓存过期用注入的 now 控制，不真的等待

// 让微任务（worker 认领下一个探测、gate 放行后的续体）跑完
const flushMicrotasks = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

type CliId = Exclude<RuntimeProviderId, 'local_builtin'>

const CLI_IDS: readonly CliId[] = [
  'cli_agy',
  'cli_codex',
  'cli_claude',
  'cli_gemini',
  'cli_mcode',
  'cli_zcode',
  'cli_kimi',
  'cli_dsh',
  'cli_mmx'
]

function makeMeta(id: CliId): RuntimeStaticMeta {
  return {
    id,
    label: `CLI ${id}`,
    category: 'brain',
    supportsNativeVideo: false,
    supportsStructuredSchema: false,
    supportsMediaGen: false,
    supportsCancel: true,
    readyNote: `ready:${id}`,
    missingNote: `missing:${id}`
  }
}

function makeMetas(count: number): RuntimeStaticMeta[] {
  return CLI_IDS.slice(0, count).map((id) => makeMeta(id))
}

function makeInfo(meta: RuntimeStaticMeta): RuntimeInfo {
  return {
    id: meta.id,
    label: meta.label,
    category: meta.category,
    available: true,
    version: `1.0.0-${meta.id}`,
    resolvedPath: `C:\\fake\\${meta.id}.exe`,
    supportsNativeVideo: meta.supportsNativeVideo,
    supportsStructuredSchema: meta.supportsStructuredSchema,
    supportsMediaGen: meta.supportsMediaGen,
    supportsCancel: meta.supportsCancel,
    authStatus: 'unknown',
    note: meta.readyNote,
    lastRealRun: null
  }
}

/** 计数替身：记录探测调用次数 */
function createCountingProbe() {
  const probe = vi.fn(async (meta: RuntimeStaticMeta) => makeInfo(meta))
  return { probe, callCount: () => probe.mock.calls.length }
}

/** 可控替身：探测挂起直到手动放行，同时记录在跑数量、峰值与开始顺序 */
function createGatedProbe() {
  let running = 0
  let peak = 0
  const startedIds: CliId[] = []
  const gates: Array<() => void> = []
  const probe = (meta: RuntimeStaticMeta): Promise<RuntimeInfo> => {
    startedIds.push(meta.id)
    running += 1
    peak = Math.max(peak, running)
    return new Promise<RuntimeInfo>((resolve) => {
      gates.push(() => {
        running -= 1
        resolve(makeInfo(meta))
      })
    })
  }
  return {
    probe,
    running: () => running,
    peak: () => peak,
    startedIds: () => [...startedIds],
    // 反复放行直到不再有挂起的探测（放行后 worker 会认领并挂起下一批）
    releaseAll: async () => {
      for (;;) {
        const pending = gates.splice(0)
        if (pending.length === 0) break
        for (const release of pending) release()
        await flushMicrotasks()
      }
    }
  }
}

describe('createRuntimeDetector（探测缓存 / 在途去重 / 并发限制）', () => {
  describe('结果缓存', () => {
    it('有效期内第二次调用直接返回缓存，不再探测', async () => {
      const metas = makeMetas(3)
      const { probe, callCount } = createCountingProbe()
      let nowMs = 1_000_000
      const detector = createRuntimeDetector({ probe, metas, now: () => nowMs })

      const first = await detector.detect()
      expect(callCount()).toBe(3)

      nowMs += 5 * 60_000 // 前进 5 分钟，仍在有效期内
      const second = await detector.detect()
      expect(callCount()).toBe(3) // 没有新的探测
      expect(second.map((r) => r.version)).toEqual(first.map((r) => r.version))
    })

    it('超过有效期后重新探测并刷新缓存', async () => {
      const metas = makeMetas(3)
      const { probe, callCount } = createCountingProbe()
      let nowMs = 0
      const detector = createRuntimeDetector({ probe, metas, now: () => nowMs })

      await detector.detect()
      expect(callCount()).toBe(3)

      nowMs += 10 * 60_000 - 1 // 差 1ms 才到 TTL：仍算有效
      await detector.detect()
      expect(callCount()).toBe(3)

      nowMs += 1 // 恰好到 TTL：过期，重新探测
      const third = await detector.detect()
      expect(callCount()).toBe(6)
      expect(third).toHaveLength(3)

      nowMs += 60_000 // 新缓存从 now()=600_001 起算，仍在有效期内
      await detector.detect()
      expect(callCount()).toBe(6)
    })

    it('force: true 在有效期内也重新探测，并刷新缓存时间戳', async () => {
      const metas = makeMetas(3)
      const { probe, callCount } = createCountingProbe()
      let nowMs = 0
      const detector = createRuntimeDetector({ probe, metas, now: () => nowMs })

      await detector.detect()
      expect(callCount()).toBe(3)

      nowMs += 60_000
      await detector.detect({ force: true })
      expect(callCount()).toBe(6)

      // force 写入的新缓存生效：随后的普通调用不再探测
      nowMs += 60_000
      await detector.detect()
      expect(callCount()).toBe(6)
    })
  })

  describe('在途去重', () => {
    it('并发发起 3 次（含一次 force）只探测一轮，三次结果一致', async () => {
      const metas = makeMetas(3)
      const { probe, callCount } = createCountingProbe()
      const detector = createRuntimeDetector({ probe, metas, now: () => 0 })

      const [r1, r2, r3] = await Promise.all([
        detector.detect(),
        detector.detect(),
        detector.detect({ force: true })
      ])
      expect(callCount()).toBe(3) // 每个 meta 只探测了一次：共用同一轮
      expect(r2).toEqual(r1)
      expect(r3).toEqual(r1)

      // 这一轮结束后缓存生效，再来一次不再探测
      await detector.detect()
      expect(callCount()).toBe(3)
    })
  })

  describe('并发限制', () => {
    it('同时在跑的探测不超过 2 个，结果顺序与 metas 一致', async () => {
      const metas = makeMetas(6)
      const gated = createGatedProbe()
      const detector = createRuntimeDetector({ probe: gated.probe, metas, concurrency: 2 })

      const detecting = detector.detect()
      await flushMicrotasks()
      expect(gated.running()).toBe(2) // 两个 worker 各占一个坑

      await gated.releaseAll()
      const result = await detecting

      expect(gated.peak()).toBe(2)
      // 探测按 metas 顺序被认领，返回顺序也一致
      expect(gated.startedIds()).toEqual(metas.map((m) => m.id))
      expect(result.map((r) => r.id)).toEqual(metas.map((m) => m.id))
    })
  })

  describe('lastRealRun 现填', () => {
    it('每次返回（含缓存命中）都按当前登记表重填，不被缓存冻住', async () => {
      const metas = makeMetas(3)
      const { probe, callCount } = createCountingProbe()
      const registry = new Map<CliId, NonNullable<RuntimeInfo['lastRealRun']>>()
      const detector = createRuntimeDetector({
        probe,
        metas,
        now: () => 0,
        lastRealRun: (id) => registry.get(id as CliId) ?? null
      })

      const first = await detector.detect()
      expect(first.find((r) => r.id === 'cli_agy')!.lastRealRun).toBeNull()

      // 探测之后发生了真实调用：下一次返回（走缓存）要立刻看到新登记
      const record = { ok: true, at: '2026-12-13T00:00:00.000Z', error: null }
      registry.set('cli_agy', record)
      const second = await detector.detect()
      expect(callCount()).toBe(3) // 确认走的是缓存
      expect(second.find((r) => r.id === 'cli_agy')!.lastRealRun).toEqual(record)
    })
  })

  describe('单项探测抛错', () => {
    it('整轮不失败，失败项降级为 available: false，且这一轮不写缓存', async () => {
      const metas = makeMetas(3)
      const probe = vi.fn(async (meta: RuntimeStaticMeta) => {
        if (meta.id === 'cli_codex') throw new Error('spawn boom')
        return makeInfo(meta)
      })
      const detector = createRuntimeDetector({ probe, metas, now: () => 0 })

      const result = await detector.detect() // 不 reject
      expect(result).toHaveLength(3)
      const codex = result.find((r) => r.id === 'cli_codex')!
      expect(codex.available).toBe(false)
      expect(codex.note).toContain('探测失败')
      expect(codex.note).toContain('spawn boom')
      expect(result.find((r) => r.id === 'cli_agy')!.available).toBe(true)

      // 失败轮不写缓存：有效期内再次调用也重新探测（可自愈）
      await detector.detect()
      expect(probe).toHaveBeenCalledTimes(6)
    })
  })

  describe('返回值隔离', () => {
    it('调用方修改返回数组不影响下一次返回（缓存不被污染）', async () => {
      const metas = makeMetas(3)
      const { probe, callCount } = createCountingProbe()
      const detector = createRuntimeDetector({ probe, metas, now: () => 0 })

      const first = await detector.detect()
      first[0]!.version = 'tampered'
      first.push(first[0]!)

      const second = await detector.detect()
      expect(callCount()).toBe(3) // 走缓存
      expect(second).toHaveLength(3)
      expect(second.map((r) => r.version)).toEqual([
        '1.0.0-cli_agy',
        '1.0.0-cli_codex',
        '1.0.0-cli_claude'
      ])
    })
  })
})

describe('Codex 认证与会话能力分离', () => {
  it('否定登录状态优先，不能把 not logged in 当成已登录', () => {
    expect(codexLoginStatus(true, 'Not logged in')).toBe('missing_auth')
    expect(codexLoginStatus(true, 'not authenticated')).toBe('missing_auth')
    expect(codexLoginStatus(true, 'Logged in using ChatGPT')).toBe('ready')
  })

  it('读取未截断的终态错误，忽略工具和模型正文中的认证文字', () => {
    const message = 'Your access token could not be refreshed. Please sign in again.'
    expect(codexAuthFailed(JSON.stringify({ type: 'turn.failed', error: { message } }), 'x'.repeat(4000))).toBe(true)
    expect(codexAuthFailed('', 'codex_models_manager::manager: 401 Unauthorized: Could not parse your authentication token.')).toBe(true)
    expect(codexAuthFailed(JSON.stringify({ type: 'item.completed', text: message }), 'MCP 401 Unauthorized')).toBe(false)
  })

  it('真实认证失败覆盖缓存，重新实测成功可恢复', async () => {
    const meta = makeMeta('cli_codex')
    let last: RuntimeInfo['lastRealRun'] = null
    const detector = createRuntimeDetector({
      metas: [meta], probe: async () => ({ ...makeInfo(meta), authStatus: 'ready' }),
      lastRealRun: () => last
    })
    await detector.detect()
    last = { ok: false, at: '2026-01-01T00:00:00Z', error: CODEX_AUTH_REQUIRED }
    expect(detector.peek()?.runtimes[0]).toMatchObject({ authStatus: 'missing_auth', note: CODEX_AUTH_REQUIRED })
    expect((await detector.detect({ force: true }))[0].authStatus).toBe('missing_auth')
    const live = { status: 'failed', at: last.at, detail: last.error }
    expect(needsCodexLogin(null, live)).toBe(true)
    last = { ok: true, at: '2026-01-01T00:01:00Z', error: null }
    expect(needsCodexLogin(last, live)).toBe(false)
    expect(detector.peek()?.runtimes[0].authStatus).toBe('ready')
  })

  it('常驻会话提前提示最低版本，达标后仍须握手', () => {
    const protocol = (version: string) => resolveRuntimeProtocolState({
      driverKind: 'codex_app_server', binary: { version, resolvedPath: '/bin/codex' }, stored: undefined
    })
    expect(protocol('codex-cli 0.172.0-alpha.2').detail).toContain('0.175.0')
    expect(protocol('codex-cli 0.175.0').status).toBe('unverified')
  })
})
