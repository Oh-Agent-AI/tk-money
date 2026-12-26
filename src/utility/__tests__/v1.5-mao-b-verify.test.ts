/**
 * V1.5 管家自主运营 包 B（MAO-02、04、09 去重）验收用例：
 * - B1–B5 能力结论四档、引擎身份、自动重验、成功刷新、可用性
 * - C1 交付实测；C2 邀请自动实测 / 批准；C3 存量成员实测状态与 readiness；C4 去重；C5 绑引擎入口
 */
import type { RuntimeInfo, RuntimeTestResult } from '../../shared/contracts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MEMBER_DELIVERY_CONTRACT_VERSION } from '../../shared/execution-contract'
import { AdeStore } from '../db/store'
import { listRuntimeLiveTestObservations } from '../db/runtime-setup'
import { computeEngineIdentityKey } from '../runtime/runtime-engine-identity'
import {
  MEMBER_DELIVERY_LIVE_TEST_PROMPT,
  runMemberDeliveryLiveTest
} from '../runtime/member-delivery-live-test'
import type { runStructuredCli } from '../runtime/cli-runner'

const stores: AdeStore[] = []

beforeEach(() => {
  // 不拉起真实 CLI：本文件的用例都注入替身 runner / 替身缓存
  vi.stubEnv('PATH', '/tk-mao-b-empty-path')
})

afterEach(() => {
  vi.unstubAllEnvs()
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
