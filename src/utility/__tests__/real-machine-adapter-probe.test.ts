import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createSessionDriver, type SessionDriverOptions } from '../agent-session/driver-factory'
import { AgentSessionService } from '../agent-session/service'
import type { AgentSessionHandle } from '../agent-session/session-handle'
import { AdeStore } from '../db/store'

// 真机握手探测（默认跳过）：只有显式设置 ADE_REAL_MACHINE_PROBE=agy 或 codex 才会运行。
// 它会拉起真实安装的 Agent（agy acp / codex app-server），建立一条带宿主 MCP 声明的原生会话，
// 然后可靠关闭。全程不发提示词、不调用模型、不产生费用；会在 Agent 自己的历史里留下一条空会话
// （Codex 的探测线程是 ephemeral，不落盘）。用途：新驱动上线前的 REL-06 探测，以及
// 「这条会话里到底挂没挂上宿主工具」的真机证据（spec-管家动作化与Agent通道 第 12 节「探测不发提示词」）。
const PROBE_TARGET =
  process.env.ADE_REAL_MACHINE_PROBE === 'agy'
    ? 'cli_agy'
    : process.env.ADE_REAL_MACHINE_PROBE === 'codex'
      ? 'cli_codex'
      : null

describe.skipIf(PROBE_TARGET === null)(`real machine handshake probe (${PROBE_TARGET ?? 'off'})`, () => {
  let dataDir = ''
  let store: AdeStore | null = null
  let service: AgentSessionService | null = null

  afterAll(() => {
    service?.closeAll()
    store?.close()
    if (dataDir) rmSync(dataDir, { recursive: true, force: true })
  })

  it(
    'opens a native session with the host MCP declaration and closes it, without a prompt',
    async () => {
      dataDir = mkdtempSync(join(tmpdir(), 'tk-adapter-probe-'))
      store = new AdeStore(join(dataDir, 'db.sqlite'), dataDir)
      // 探测结束时会话日志目录会被清掉：包一层真实的驱动，在关闭那一刻把日志读出来
      const captured: { driver?: AgentSessionHandle; sessionLog: string } = { sessionLog: '' }
      service = new AgentSessionService(store, {
        dataDir,
        createSession: (options: SessionDriverOptions) => {
          const driver = createSessionDriver(PROBE_TARGET as 'cli_agy' | 'cli_codex', options)
          const close = driver.close.bind(driver)
          driver.close = () => {
            try {
              captured.sessionLog = readFileSync(options.logPath, 'utf-8')
            } catch {
              // 日志还没写出来就按空处理
            }
            return close()
          }
          captured.driver = driver
          return driver
        }
      })
      const probe = await service.verifyAdapter(PROBE_TARGET as 'cli_agy' | 'cli_codex', {
        workDir: dataDir,
        timeoutMs: 150_000
      })
      // 证据原样打印：探测结果、驱动核实的宿主 MCP 状态、会话日志（令牌打码）
      console.log('[probe] ' + JSON.stringify(probe, null, 2))
      const status = captured.driver?.hostMcpStatus
      console.log(`[driver hostMcpStatus] ${status === undefined ? '(not implemented)' : status}`)
      const raw = captured.sessionLog
      console.log(
        `[session.log] bytes=${raw.length} tokenInLog=${/Bearer [0-9a-f]{16,}/i.test(raw)} loopbackUrlInLog=${raw.includes('127.0.0.1')}`
      )
      console.log('[session.log text]\n' + raw.replace(/Bearer [0-9a-f]+/gi, 'Bearer <redacted>'))
      expect(probe.started).toBe(true)
    },
    300_000
  )
})
