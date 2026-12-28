import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { sessionAdapterVersion } from '../agent-session/driver-factory'
import { AgentSessionService } from '../agent-session/service'
import { AdeStore } from '../db/store'
import { ADE_MCP_TOOL_DEFINITIONS } from '../mcp/ade-mcp-credentials'
import { ADE_BOT_TOOL_DEFINITIONS, ADE_BOT_WORKFLOW_TOOL_NAMES } from '../mcp/bot-tools'
import { TEAM_MCP_TOOL_DEFINITIONS } from '../mcp/team-tools'
import {
  ACP_LAUNCH_PROFILES,
  DSH_ACP_SESSION_ADAPTER_VERSION,
  DshAcpSession,
  dshAcpSessionCapabilitySnapshot,
  type AcpMcpServer
} from '../runtime/dsh-acp-client'
import { ZCODE_APP_SERVER_SESSION_ADAPTER_VERSION } from '../agent-session/zcode-app-server-session'
import { DEFAULT_CLI_ZCODE_MODEL_SELECTION } from '../runtime/zcode-provider-runtime'
import { sessionAdapterConfigDigest } from '../agent-session/session-adapter-verification'
import {
  captureRequests,
  cleanupAgentDirs,
  commandFor,
  makeAgentScript,
  PREAMBLE,
  readCapturedRequests
} from './acp-agent-mock'

/**
 * Antigravity（cli_agy）接入通用 ACP 驱动的回归：启动定义、宿主 MCP 声明、
 * 模型按通用规则（无兜底）、能力护照如实（没有一项 verified）、适配器指纹与 mcode 同面。
 * 全部用假 Agent 进程（commandOverride），不启动真实的 agy。
 */

const MODEL_OPTION = {
  id: 'model',
  category: 'model',
  currentValue: '',
  options: [{ value: 'glm-5.3', name: 'GLM' }]
}

// 与 mcode 的声明方式一致：宿主 MCP 按会话签发的 HTTP 环回端点（字段为协议必填形状）
const HOST_MCP_SERVERS: AcpMcpServer[] = [
  {
    type: 'http',
    name: 'ade-mcp',
    url: 'http://127.0.0.1:43119/mcp',
    headers: [{ name: 'Authorization', value: 'Bearer test-token' }]
  }
]

const tempDirs: string[] = []

afterEach(() => {
  cleanupAgentDirs()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe('Antigravity ACP launch profile', () => {
  it('starts the resident driver as cli_agy, appends the acp argument, and labels failures Antigravity', async () => {
    expect(ACP_LAUNCH_PROFILES.cli_agy).toMatchObject({
      resolveId: 'cli_agy',
      extraArgs: ['acp'],
      label: 'Antigravity',
      startTimeoutMs: 90_000
    })

    const capture = join(makeTempDir('agy-launch-'), 'requests.jsonl')
    const logPath = join(makeTempDir('agy-log-'), 'session.log')
    const script = makeAgentScript(`${PREAMBLE}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-agy', configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    // commandOverride 注入的是 process.execPath + 脚本 + 启动定义的 extraArgs
    chunk(JSON.stringify(process.argv.slice(2)))
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
process.on('SIGTERM', () => process.exit(0))
`)
    const driver = new DshAcpSession({
      runtimeId: 'cli_agy',
      workDir: tmpdir(),
      logPath,
      commandOverride: commandFor(script)
    })
    try {
      await driver.start()
      const result = await driver.prompt('argv', { timeoutMs: 10_000 })
      expect(JSON.parse(result.text)).toEqual(['acp'])
      // 日志按运行时记录，工厂不再把它折叠成 dsh/mcode
      expect(readFileSync(logPath, 'utf-8')).toContain('runtime=cli_agy')
    } finally {
      driver.close()
      await driver.waitForExit()
    }

    // 启动定义用哪张表的条目，报错文案的显示名就是哪个：Antigravity 而不是 DSH/MiniMax Code
    const exitScript = makeAgentScript('process.exit(3)\n')
    const failing = new DshAcpSession({
      runtimeId: 'cli_agy',
      workDir: tmpdir(),
      logPath: join(makeTempDir('agy-log-'), 'failing.log'),
      commandOverride: commandFor(exitScript)
    })
    await expect(failing.start()).rejects.toThrow('Antigravity ACP closed early')
    failing.close()
    await failing.waitForExit()
  }, 30_000)
})

describe('Antigravity host MCP declaration', () => {
  it('sends the host mcpServers on session/resume and on the fallback session/new; a failed resume retries once without them (spec 8.4)', async () => {
    const capture = join(makeTempDir('agy-mcp-'), 'requests.jsonl')
    const script = makeAgentScript(`${PREAMBLE}
${captureRequests(capture, ['session/new', 'session/resume'])}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  __captureRequest(msg)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/resume') {
    // 失效会话：带声明的那次失败后去掉声明重试一次，仍失败才退回 session/new
    send({ id: msg.id, error: { code: -32000, message: 'session not found' } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-agy-mcp', configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    chunk('ok')
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
process.on('SIGTERM', () => process.exit(0))
`)
    const session = new DshAcpSession({
      runtimeId: 'cli_agy',
      workDir: tmpdir(),
      logPath: join(makeTempDir('agy-log-'), 'mcp.log'),
      sessionPersistence: 'persistent',
      resumeSessionId: 'sess-stale',
      commandOverride: commandFor(script),
      mcpServers: HOST_MCP_SERVERS,
      readHostMcpHandshake: () => ({
        initializeSeen: true,
        toolsListSeen: true,
        lastToolNames: ['ade_work_order_read']
      })
    })
    try {
      await session.start()
      const captured = readCapturedRequests(capture)
      // 两次 session/resume：第一次带宿主声明，第二次去掉声明（spec 8.4 的重试）
      const resumes = captured.filter((request) => request.method === 'session/resume')
      expect(resumes).toHaveLength(2)
      expect(resumes[0].params.mcpServers).toEqual(HOST_MCP_SERVERS)
      expect(resumes[1].params.mcpServers).toEqual([])
      // 退让后回退新建的那次仍带宿主声明，会话挂上工具
      const news = captured.filter((request) => request.method === 'session/new')
      expect(news).toHaveLength(1)
      expect(news[0].params.mcpServers).toEqual(HOST_MCP_SERVERS)
      for (const request of captured) {
        expect(request.params.cwd).toBe(tmpdir())
      }
      expect(session.hostMcpStatus).toBe('ready')
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)
})

describe('Antigravity model handling follows the generic rules', () => {
  it('sends no config option and no fallback model when modelOverride is absent', async () => {
    const capture = join(makeTempDir('agy-model-'), 'requests.jsonl')
    const logPath = join(makeTempDir('agy-log-'), 'default-model.log')
    const script = makeAgentScript(`${PREAMBLE}
${captureRequests(capture, ['session/set_config_option', 'session/set_model'])}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  __captureRequest(msg)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-agy-model', configOptions: [${JSON.stringify(MODEL_OPTION)}] } })
  } else if (msg.method === 'session/prompt') {
    chunk('ok')
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
process.on('SIGTERM', () => process.exit(0))
`)
    // fallbackModel 是 DSH 专属的兜底：对 Antigravity 必须被忽略，不试任何默认模型
    const session = new DshAcpSession({
      runtimeId: 'cli_agy',
      workDir: tmpdir(),
      logPath,
      fallbackModel: 'deepseek-account/deepseek-flash',
      commandOverride: commandFor(script)
    })
    try {
      const started = await session.start()
      expect(started.modelUsed).toBeNull()
      expect(readCapturedRequests(capture)).toEqual([])
      expect(readFileSync(logPath, 'utf-8')).not.toContain('trying the fallback')
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('passes an explicit model through as-is without the DSH provider/model parsing', async () => {
    const capture = join(makeTempDir('agy-explicit-model-'), 'requests.jsonl')
    const script = makeAgentScript(`${PREAMBLE}
${captureRequests(capture, ['session/set_config_option', 'session/set_model'])}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  __captureRequest(msg)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-agy-explicit', configOptions: [${JSON.stringify(MODEL_OPTION)}] } })
  } else if (msg.method === 'session/set_config_option') {
    send({ id: msg.id, result: { configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    chunk('ok')
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
process.on('SIGTERM', () => process.exit(0))
`)
    const session = new DshAcpSession({
      runtimeId: 'cli_agy',
      workDir: tmpdir(),
      logPath: join(makeTempDir('agy-log-'), 'explicit-model.log'),
      modelOverride: 'glm-5.3',
      commandOverride: commandFor(script)
    })
    try {
      const started = await session.start()
      // 裸模型名不转 provider/model tuple，按通用规则原样下发
      expect(started.modelUsed).toBe('glm-5.3')
      expect(readCapturedRequests(capture)).toEqual([
        {
          method: 'session/set_config_option',
          params: { sessionId: 'sess-agy-explicit', configId: 'model', value: 'glm-5.3' }
        }
      ])
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)

  it('passes an explicit effort through the thought_level option Antigravity advertises (measured 2026-12-19, agy 1.5.30)', async () => {
    const thoughtLevel = {
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: 'high',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra' }
      ]
    }
    const capture = join(makeTempDir('agy-effort-'), 'requests.jsonl')
    const script = makeAgentScript(`${PREAMBLE}
${captureRequests(capture, ['session/set_config_option'])}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  __captureRequest(msg)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'sess-agy-effort', configOptions: [${JSON.stringify(thoughtLevel)}] } })
  } else if (msg.method === 'session/set_config_option') {
    send({ id: msg.id, result: { configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    chunk('ok')
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
process.on('SIGTERM', () => process.exit(0))
`)
    const session = new DshAcpSession({
      runtimeId: 'cli_agy',
      workDir: tmpdir(),
      logPath: join(makeTempDir('agy-log-'), 'effort.log'),
      effort: 'high',
      commandOverride: commandFor(script)
    })
    try {
      await session.start()
      expect(readCapturedRequests(capture)).toEqual([
        {
          method: 'session/set_config_option',
          params: { sessionId: 'sess-agy-effort', configId: 'thought_level', value: 'high' }
        }
      ])
    } finally {
      session.close()
      await session.waitForExit()
    }
  }, 30_000)
})

describe('Antigravity capability passport', () => {
  it('declares cli_agy with the shared adapter version and no verified claim or borrowed DSH evidence', () => {
    const snapshot = dshAcpSessionCapabilitySnapshot('cli_agy')
    expect(snapshot.runtimeId).toBe('cli_agy')
    expect(snapshot.adapterVersion).toBe(DSH_ACP_SESSION_ADAPTER_VERSION)
    for (const claim of snapshot.claims) {
      expect(claim.state === 'verified').toBe(false)
      // MiniMax Code 与 Antigravity 没有 DSH-02 验收依据：不借用任何 evidenceRef
      expect(claim.evidenceRef).toBeUndefined()
    }
    // 按通用规则能确定的：ACP prompt 不收 outputSchema；cancel 只停根回合
    expect(snapshot.claims).toContainEqual({ key: 'structured_output', state: 'unsupported' })
    expect(snapshot.claims).toContainEqual({ key: 'cancel.descendants', state: 'unsupported' })
    expect(snapshot.claims).toContainEqual({ key: 'cancel.turn', state: 'unverified', scope: 'root_turn' })
    expect(snapshot.claims).toContainEqual({ key: 'native_session', state: 'unverified' })
  })

  it('is the passport the resident driver carries for cli_agy', () => {
    const driver = new DshAcpSession({
      runtimeId: 'cli_agy',
      workDir: tmpdir(),
      logPath: join(makeTempDir('agy-log-'), 'passport.log')
    })
    expect(driver.capabilityPassport.runtimeId).toBe('cli_agy')
    expect(driver.capabilityPassport.adapterVersion).toBe(DSH_ACP_SESSION_ADAPTER_VERSION)
    driver.close()
  })
})

describe('Antigravity session adapter fingerprint', () => {
  it('shares the mcode config digest when host MCP is enabled, and stays null for non-resident runtimes', () => {
    const dir = makeTempDir('agy-fingerprint-')
    const store = new AdeStore(':memory:')
    const service = new AgentSessionService(store, { dataDir: dir })
    try {
      const agy = service.sessionAdapterFingerprint('cli_agy')
      const mcode = service.sessionAdapterFingerprint('cli_mcode')
      expect(agy).not.toBeNull()
      expect(mcode).not.toBeNull()
      // 工具面相同：都是 session 通道 + 同一套宿主 MCP 工具（任务级六个 + 管家级五个）
      expect(agy!.configDigest).toBe(mcode!.configDigest)
      expect(agy!.adapterVersion).toBe(sessionAdapterVersion('cli_agy', 'agent-interaction-ts'))
      expect(agy!.adapterVersion).toBe(sessionAdapterVersion('cli_mcode', 'agent-interaction-ts'))
      // V1.5 宿主策略默认解锁：ADE_WORKFLOW_KIT_TOOLS 未设置即为开，工具面含四个 Workflow 管家工具
      expect(agy!.configDigest).toBe(
        sessionAdapterConfigDigest({ backend: 'agent-interaction-ts',
          mcpToolNames: [
            ...ADE_MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
            ...ADE_BOT_TOOL_DEFINITIONS.map((tool) => tool.name),
            ...TEAM_MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
            ...ADE_BOT_WORKFLOW_TOOL_NAMES
          ]
        })
      )
      // 对照：显式 0 时工具面不含 Workflow、含 Team 工具（agy 与 mcode 仍共享同一份摘要）
      process.env.ADE_WORKFLOW_KIT_TOOLS = '0'
      try {
        const off = service.sessionAdapterFingerprint('cli_agy')!
        expect(off.configDigest).toBe(
          sessionAdapterConfigDigest({ backend: 'agent-interaction-ts',
            mcpToolNames: [
              ...ADE_MCP_TOOL_DEFINITIONS,
              ...ADE_BOT_TOOL_DEFINITIONS,
              ...TEAM_MCP_TOOL_DEFINITIONS
            ].map((tool) => tool.name)
          })
        )
        expect(service.sessionAdapterFingerprint('cli_mcode')!.configDigest).toBe(off.configDigest)
      } finally {
        delete process.env.ADE_WORKFLOW_KIT_TOOLS
      }
      // 对照：zcode 默认走 AIE 适配器，模型选择仍参与摘要；claude 无会话
      const zcode = service.sessionAdapterFingerprint('cli_zcode')
      expect(zcode).not.toBeNull()
      expect(zcode!.adapterVersion).toBe(sessionAdapterVersion('cli_zcode', 'agent-interaction-ts'))
      expect(zcode!.configDigest).toBe(
        sessionAdapterConfigDigest({
          backend: 'agent-interaction-ts',
          mcpToolNames: null,
          cliResume: {
            kind: 'cli-resume-handshake/v1',
            modelSelection: DEFAULT_CLI_ZCODE_MODEL_SELECTION
          }
        })
      )
      expect(service.sessionAdapterFingerprint('cli_claude')).toBeNull()
    } finally {
      service.closeAll()
      store.close()
    }
  })
})
