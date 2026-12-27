import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AdeStore } from '../src/utility/db/store'
import { runMemberDeliveryLiveTest } from '../src/utility/runtime/member-delivery-live-test'
import { DshAcpSession } from '../src/utility/runtime/dsh-acp-client'

describe('agy 1.6.4 真机车道实测（手动脚本，不进全量回归）', () => {
  it('成员交付 liveTest（一次性 --json-schema + deny command）真实通过', async () => {
    const store = new AdeStore(':memory:')
    try {
      const result = await runMemberDeliveryLiveTest(store, 'cli_agy')
      console.log('[agy-live-probe] result:', JSON.stringify({ ok: result.ok, output: result.output, error: result.error, durationMs: result.durationMs }))
      expect(result.ok).toBe(true)
    } finally {
      store.close()
    }
  }, 120_000)

  it('agy ACP 会话回合（成员问询所用车道）真实返回非空文本', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-acp-probe-'))
    const session = new DshAcpSession({
      runtimeId: 'cli_agy',
      workDir: dir,
      logPath: join(dir, 'session.log'),
      modelOverride: null,
      fallbackModel: null,
      effort: null,
      sessionPersistence: 'ephemeral'
    })
    try {
      const started = await session.start()
      console.log('[agy-acp-probe] started:', JSON.stringify(started))
      const result = await session.prompt('请直接写一句中文解压玩具宣传文案（15-40字），只回复这句文案本身，不要调用任何工具或命令。', {
        timeoutMs: 90_000
      })
      console.log('[agy-acp-probe] prompt result:', JSON.stringify({ stopReason: result.stopReason, text: result.text.slice(0, 300), len: result.text.length }))
      expect(result.text.trim().length).toBeGreaterThan(0)
    } finally {
      session.close({ captureTree: false })
      await session.waitForExit(2_000).catch(() => undefined)
      rmSync(dir, { recursive: true, force: true })
    }
  }, 150_000)
})

describe('agy 非法模型在会话车道的真实失败形态', () => {
  it('agy ACP 以非法 modelOverride 启动/发回合的报错与分类', async () => {
    const { readAttachedEngineFailure, classifyEngineFailure } = await import('../src/shared/engine-failure')
    const dir = mkdtempSync(join(tmpdir(), 'agy-bad-model-'))
    const session = new DshAcpSession({
      runtimeId: 'cli_agy',
      workDir: dir,
      logPath: join(dir, 'session.log'),
      modelOverride: 'gpt-nonexistent-tk-s9-test-999',
      fallbackModel: null,
      effort: null,
      sessionPersistence: 'ephemeral'
    })
    try {
      const s = await session.start()
      console.log('[agy-bad-model] start ok:', JSON.stringify(s))
      try {
        const r = await session.prompt('hi', { timeoutMs: 45_000 })
        console.log('[agy-bad-model] prompt resolved unexpectedly:', JSON.stringify({ stopReason: r.stopReason, text: r.text.slice(0, 200) }))
      } catch (err) {
        const f = readAttachedEngineFailure(err) ?? classifyEngineFailure({ error: err, runtime: 'cli_agy' })
        console.log('[agy-bad-model] prompt rejected:', JSON.stringify({ message: (err as Error).message, kind: f.kind, retryable: f.retryable }))
      }
    } catch (err) {
      const f = readAttachedEngineFailure(err) ?? classifyEngineFailure({ error: err, runtime: 'cli_agy' })
      console.log('[agy-bad-model] start rejected:', JSON.stringify({ message: (err as Error).message, kind: f.kind, retryable: f.retryable }))
    } finally {
      session.close({ captureTree: false })
      await session.waitForExit(2_000).catch(() => undefined)
      rmSync(dir, { recursive: true, force: true })
    }
  }, 90_000)
})

describe('agy 权限拒绝回 selected reject 后的真实回合结算', () => {
  it('诱导 agy 跑 shell 且宿主拒绝权限（onPermission 返回 null），回合应在 45s 内正常结算而非挂起', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-perm-deny-'))
    const session = new DshAcpSession({
      runtimeId: 'cli_agy',
      workDir: dir,
      logPath: join(dir, 'session.log'),
      modelOverride: null,
      fallbackModel: null,
      effort: null,
      sessionPersistence: 'ephemeral',
      onPermission: () => null
    })
    try {
      await session.start()
      const t0 = Date.now()
      const r = await session.prompt('请先用 run_command 执行 ls -la 查看当前目录，然后告诉我目录名或直接说明被拒绝。', {
        timeoutMs: 45_000
      })
      console.log('[agy-perm-deny] result:', JSON.stringify({ elapsedMs: Date.now() - t0, stopReason: r.stopReason, text: r.text.slice(0, 300), len: r.text.length }))
    } finally {
      session.close({ captureTree: false })
      await session.waitForExit(2_000).catch(() => undefined)
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})
