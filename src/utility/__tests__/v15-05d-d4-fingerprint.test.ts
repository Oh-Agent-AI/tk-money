/**
 * 05D D4 · 登记新工具导致的适配器指纹变化（规格 §6「登记新工具导致适配器指纹变化后重新验证」）。
 *
 * - 开关关闭（显式 0 / 注入 false；V1.5 宿主策略默认解锁后产品默认是打开）：
 *   configDigest 与没有这四个工具时逐字相同——关闭时指纹不变；
 * - 开关打开：工具名单多四个名字，configDigest 随之变化；
 * - 已验证的 Runtime 记录（旧指纹）在新指纹下不再算「当前」，需要按新指纹重新验证；
 *   重新验证（落新指纹的 verified 记录）之后恢复可用。
 * 全程不跑真实握手：验证记录直接经 recordRuntimeAdapterObservation 落库，
 * freshSessionAdapterVerification 就是规划器 REL-06 预检读取的那条查询。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ADE_BOT_TOOL_NAMES, ADE_BOT_WORKFLOW_TOOL_NAMES } from '../mcp/bot-tools'
import { ADE_MCP_TOOL_DEFINITIONS } from '../mcp/ade-mcp-credentials'
import { TEAM_MCP_TOOL_DEFINITIONS } from '../mcp/team-tools'
import {
  sessionAdapterConfigDigest,
  freshSessionAdapterVerification,
  type SessionAdapterFingerprint
} from '../agent-session/session-adapter-verification'
import { recordRuntimeAdapterObservation } from '../db/runtime-adapter-observations'
import { AdeStore } from '../db/store'
import { AgentSessionService } from '../agent-session/service'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeService(workflowTools: () => boolean): {
  service: AgentSessionService
  store: AdeStore
  dispose: () => void
} {
  const dir = mkdtempSync(join(tmpdir(), 'tk-05d-d4-fingerprint-'))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
  store.updateAppSettings({ agentAutoName: false })
  const service = new AgentSessionService(store, { dataDir: dir, workflowTools })
  return {
    service,
    store,
    dispose: () => {
      service.closeAll()
      store.close()
    }
  }
}

/** D4 之前的指纹口径（对照基线）：不含 Workflow、也不含后来纳入 G15 的团队工具。 */
const legacyDigest = sessionAdapterConfigDigest({
  mcpToolNames: [
    ...ADE_MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
    ...ADE_BOT_TOOL_NAMES
  ]
})

/** 开关关闭时的当前口径：含 G15 团队工具，不含四个 Workflow 工具。 */
const toolsOffDigest = sessionAdapterConfigDigest({
  backend: 'agent-interaction-ts',
  mcpToolNames: [
    ...ADE_MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
    ...ADE_BOT_TOOL_NAMES,
    ...TEAM_MCP_TOOL_DEFINITIONS.map((tool) => tool.name)
  ]
})

/** 开关打开后的指纹口径：同样的名单再加四个 Workflow 管家工具。 */
const toolsOnDigest = sessionAdapterConfigDigest({
  backend: 'agent-interaction-ts',
  mcpToolNames: [
    ...ADE_MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
    ...ADE_BOT_TOOL_NAMES,
    ...TEAM_MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
    ...ADE_BOT_WORKFLOW_TOOL_NAMES
  ]
})

function fingerprintOf(service: AgentSessionService): SessionAdapterFingerprint {
  const fingerprint = service.sessionAdapterFingerprint('cli_codex')
  if (!fingerprint) throw new Error('cli_codex 不是会话驱动')
  return fingerprint
}

function recordVerified(store: AdeStore, fingerprint: SessionAdapterFingerprint, verifiedAt: Date): void {
  recordRuntimeAdapterObservation(store, {
    runtime: fingerprint.runtime,
    adapterVersion: fingerprint.adapterVersion,
    os: fingerprint.os,
    configDigest: fingerprint.configDigest,
    verifiedAt: verifiedAt.toISOString(),
    result: 'verified',
    source: 'host:session-adapter-verification'
  })
}

describe('05D D4 · 工具面变化后的会话适配器指纹', () => {
  it('开关关闭：指纹含 Team 工具且不含四个 Workflow 工具，与 D4 之前旧口径不同', () => {
    const off = makeService(() => false)
    try {
      expect(fingerprintOf(off.service).configDigest).toBe(toolsOffDigest)
      expect(fingerprintOf(off.service).configDigest).not.toBe(legacyDigest)
      expect(fingerprintOf(off.service).configDigest).not.toBe(toolsOnDigest)
    } finally {
      off.dispose()
    }
  })

  it('开关打开：工具名单多四个名字，configDigest 变化；两份指纹互不相同', () => {
    const on = makeService(() => true)
    const off = makeService(() => false)
    try {
      const onFingerprint = fingerprintOf(on.service)
      expect(onFingerprint.configDigest).toBe(toolsOnDigest)
      expect(onFingerprint.configDigest).not.toBe(legacyDigest)
      // 同一份实现里，开关是唯一的差异：Runtime、适配器版本与 OS 都相同
      const offFingerprint = fingerprintOf(off.service)
      expect(offFingerprint.runtime).toBe(onFingerprint.runtime)
      expect(offFingerprint.adapterVersion).toBe(onFingerprint.adapterVersion)
      expect(offFingerprint.os).toBe(onFingerprint.os)
      expect(offFingerprint.configDigest).not.toBe(onFingerprint.configDigest)
    } finally {
      on.dispose()
      off.dispose()
    }
  })

  it('已验证记录按旧指纹落库后，新指纹下不再算「当前」；按新指纹重新验证后恢复可用', () => {
    const on = makeService(() => true)
    try {
      const onFingerprint = fingerprintOf(on.service)
      const offFingerprint: SessionAdapterFingerprint = { ...onFingerprint, configDigest: toolsOffDigest }
      const now = Date.now()

      // 开关关闭时的已验证记录：开关关闭指纹下是「当前」的，D4 前旧记录则已失效
      recordVerified(on.store, offFingerprint, new Date(now - 1_000))
      expect(freshSessionAdapterVerification(on.store, offFingerprint, now)?.configDigest).toBe(toolsOffDigest)
      expect(freshSessionAdapterVerification(on.store, { ...offFingerprint, configDigest: legacyDigest }, now)).toBeNull()

      // 开关打开（新指纹）：同一条记录不再匹配——REL-06 预检会判「未验证」，需要重新握手
      expect(freshSessionAdapterVerification(on.store, onFingerprint, now)).toBeNull()

      // 重新验证：落新指纹的 verified 记录之后，新指纹下恢复「当前」
      recordVerified(on.store, onFingerprint, new Date(now))
      const refreshed = freshSessionAdapterVerification(on.store, onFingerprint, now)
      expect(refreshed?.configDigest).toBe(toolsOnDigest)
      expect(refreshed?.result).toBe('verified')
    } finally {
      on.dispose()
    }
  })
})

describe('G15 · Team 工具名单进入会话适配器指纹', () => {
  it('全部 TEAM_MCP_TOOL_DEFINITIONS 均计入 configDigest；名单顺序不影响摘要（内部排序）', () => {
    const fx = makeService(() => false)
    try {
      const fp = fx.service.sessionAdapterFingerprint('cli_agy')!
      const teamNames = TEAM_MCP_TOOL_DEFINITIONS.map((tool) => tool.name)
      expect(teamNames).toHaveLength(5)
      const withTeam = sessionAdapterConfigDigest({
        backend: 'agent-interaction-ts',
        mcpToolNames: [
          ...ADE_MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
          ...ADE_BOT_TOOL_NAMES,
          ...teamNames
        ]
      })
      const reversedOrder = sessionAdapterConfigDigest({
        backend: 'agent-interaction-ts',
        mcpToolNames: [
          ...teamNames,
          ...ADE_BOT_TOOL_NAMES,
          ...ADE_MCP_TOOL_DEFINITIONS.map((tool) => tool.name)
        ].reverse()
      })
      expect(fp.configDigest).toBe(withTeam)
      expect(reversedOrder).toBe(withTeam)
      expect(fx.service.sessionAdapterFingerprint('cli_agy')!.configDigest).toBe(fp.configDigest)
    } finally {
      fx.dispose()
    }
  })

  it('Team 名单变化（缺任一团队工具或名单变更）使 configDigest 变化，旧 verified 记录不再算当前', () => {
    const fx = makeService(() => true)
    try {
      const current = fx.service.sessionAdapterFingerprint('cli_codex')!
      const withoutOneTeamTool = sessionAdapterConfigDigest({
        backend: 'agent-interaction-ts',
        mcpToolNames: [
          ...ADE_MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
          ...ADE_BOT_TOOL_NAMES,
          ...TEAM_MCP_TOOL_DEFINITIONS.map((tool) => tool.name).slice(1),
          ...ADE_BOT_WORKFLOW_TOOL_NAMES
        ]
      })
      expect(withoutOneTeamTool).not.toBe(current.configDigest)
      const now = Date.now()
      recordVerified(fx.store, { ...current, configDigest: withoutOneTeamTool }, new Date(now - 1_000))
      expect(freshSessionAdapterVerification(fx.store, { ...current, configDigest: withoutOneTeamTool }, now)).not.toBeNull()
      expect(freshSessionAdapterVerification(fx.store, current, now)).toBeNull()
    } finally {
      fx.dispose()
    }
  })
})
