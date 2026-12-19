import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { AgentSessionService } from '../agent-session/service'
import { AdeStore } from '../db/store'

// 真机握手探测（默认跳过）：只有显式设置 ADE_REAL_MACHINE_PROBE=agy 或 codex 才会运行。
// 它会拉起真实安装的 Agent（agy acp / codex app-server），建立一条带宿主 MCP 声明的原生会话，
// 然后可靠关闭。全程不发提示词、不调用模型、不产生费用；会在 Agent 自己的历史里留下一条空会话。
// 用途：新驱动上线前的 REL-06 探测，以及「这条会话里到底挂没挂上宿主工具」的真机证据
// （spec-管家动作化与Agent通道 第 12 节「探测不发提示词」）。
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
      service = new AgentSessionService(store, { dataDir })
      const probe = await service.verifyAdapter(PROBE_TARGET as 'cli_agy' | 'cli_codex', {
        workDir: dataDir,
        timeoutMs: 150_000
      })
      // 证据原样打印：探测结果 + 这次探测在数据目录里留下的全部日志
      console.log('[probe] ' + JSON.stringify(probe, null, 2))
      const printLogs = (dir: string): void => {
        if (!existsSync(dir)) return
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = join(dir, entry.name)
          if (entry.isDirectory()) {
            printLogs(path)
          } else if (entry.name.endsWith('.log')) {
            const text = readFileSync(path, 'utf-8')
            // 令牌不该出现在日志里；真出现了也不能把它打印出来
            console.log(`[${path.slice(dataDir.length)}]\n` + text.replace(/Bearer [0-9a-f]+/g, 'Bearer <redacted>'))
          }
        }
      }
      printLogs(dataDir)
      expect(probe.started).toBe(true)
    },
    300_000
  )
})
