import { verifyAndRecordSessionAdapter } from '../agent-session/session-adapter-verification'
import { setTeamWorkMemoryEnabled } from '../db/team-contexts'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentSessionService } from '../agent-session/service'
import { AdeStore } from '../db/store'
import { DshAcpSession } from '../runtime/dsh-acp-client'
import {
  captureRequests,
  cleanupAgentDirs,
  commandFor,
  makeAgentScript,
  PREAMBLE,
  readCapturedRequests
} from './acp-agent-mock'

// 实测形状：DSH 的 session/new 把 currentValue 停在 API Key 路由（deepseek-official），账号路由并列在选项里。
// 这里是假 Agent，只验证宿主在「没人指定模型」时选哪一条；真实 DSH 上的结果另见实机记录。
const DSH_MODEL_OPTION = {
  id: 'model',
  category: 'model',
  currentValue: '["deepseek-official","deepseek-v4-flash"]',
  options: [
    {
      group: 'deepseek-official',
      name: 'DeepSeek',
      options: [
        { value: '["deepseek-official","deepseek-flash"]', name: 'deepseek-flash' },
        { value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' },
        { value: '["deepseek-official","deepseek-v4-pro"]', name: 'deepseek-v4-pro' }
      ]
    },
    {
      group: 'deepseek-account',
      name: 'DeepSeek Account',
      options: [
        { value: '["deepseek-account","deepseek-flash"]', name: 'deepseek-flash' },
        { value: '["deepseek-account","deepseek-v4-pro"]', name: 'deepseek-v4-pro' }
      ]
    }
  ]
}
const OFFICIAL_ROUTE = '["deepseek-official","deepseek-flash"]'

const tempDirs: string[] = []

afterEach(() => {
  cleanupAgentDirs()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/** 假 DSH：新建回 native-new；续接只回 configOptions（实测 DSH 的 session/resume 不带 sessionId） */
function fakeDsh(capture: string) {
  return commandFor(
    makeAgentScript(`${PREAMBLE}
${captureRequests(capture, ['session/new', 'session/resume', 'session/set_config_option'])}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  __captureRequest(msg)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    SESSION_ID = 'native-new'
    send({ id: msg.id, result: { sessionId: SESSION_ID, configOptions: [${JSON.stringify(DSH_MODEL_OPTION)}] } })
  } else if (msg.method === 'session/resume') {
    SESSION_ID = msg.params.sessionId
    send({ id: msg.id, result: { configOptions: [${JSON.stringify(DSH_MODEL_OPTION)}] } })
  } else if (msg.method === 'session/set_config_option') {
    send({ id: msg.id, result: { configOptions: [] } })
  } else if (msg.method === 'session/close') {
    send({ id: msg.id, result: {} })
  } else if (msg.method === 'session/prompt') {
    chunk('ok')
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
process.on('SIGTERM', () => process.exit(0))
`)
  )
}

function createService(store: AdeStore, dataDir: string, capture: string): AgentSessionService {
  return new AgentSessionService(store, {
    dataDir,
    mcpEnabled: false, // 本夹具只提供模型与会话协议，不提供 MCP 客户端
    agentInteraction: { runtimeBackends: { cli_dsh: 'legacy' } },
    createSession: (options) => new DshAcpSession({ ...options, commandOverride: fakeDsh(capture) })
  })
}

function modelRequests(capture: string) {
  return readCapturedRequests(capture).filter(
    (request) => request.method === 'session/set_config_option' && request.params.configId === 'model'
  )
}

describe('DSH 会话在没人指定模型时的默认模型', () => {
  it('Bot 绑定的模型留空时下发 API Key 路由，并把它记为本回合的 modelUsed', async () => {
    const dir = makeTempDir('dsh-default-model-')
    const capture = join(dir, 'requests.jsonl')
    const store = new AdeStore(':memory:')
    const service = createService(store, dir, capture)
    try {
      const projectId = store.createProject({ name: 'DSH 默认模型', category: 'SaaS' }).id
      // Bot 路径：模型栏留空，binding.modelOverride 是 null
      const session = await service.open({
        projectId,
        agentRole: 'coordinator',
        runtimeId: 'cli_dsh',
        modelOverride: null,
        surface: 'bot'
      })

      const result = await service.send(session.id, '只回复：ok')

      expect(result.text).toBe('ok')
      expect(result.modelUsed).toBe('deepseek-official/deepseek-flash')
      expect(modelRequests(capture)).toContainEqual({
        method: 'session/set_config_option',
        params: { sessionId: 'native-new', configId: 'model', value: OFFICIAL_ROUTE }
      })
      // 记录仍是「留空」：兜底按每次会话实际列出的选项决定，不改写用户的绑定
      expect(store.getAgentSession(session.id)!.modelOverride).toBeNull()
    } finally {
      await service.closeAllAndWait()
      store.close()
    }
  }, 30_000)

  it('升级前留下、模型为空的旧会话续接时同样恢复到 API Key 路由', async () => {
    const dir = makeTempDir('dsh-default-model-resume-')
    const capture = join(dir, 'requests.jsonl')
    const store = new AdeStore(':memory:')
    const projectId = store.createProject({ name: 'DSH 默认模型', category: 'SaaS' }).id
    // 旧记录：Bot 会话、模型为空、原生会话 id 已经在——之后每条消息都落在 API Key 路由上报错
    const legacy = store.createAgentSession({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_dsh',
      modelOverride: null,
      effort: null,
      surface: 'bot'
    })
    store.updateAgentSession(legacy.id, { nativeSessionId: 'native-old' })
    const service = createService(store, dir, capture)
    try {
      setTeamWorkMemoryEnabled(store, projectId, true)
      const verification = await verifyAndRecordSessionAdapter(service, store, 'cli_dsh')
      expect(verification.status, verification.reason ?? '').toBe('verified')
      writeFileSync(capture, '') // 探测用的 session/new 不属于旧会话续接
      const resumed = await service.resume(legacy.id)

      expect(resumed.nativeSessionId).toBe('native-old')
      const result = await service.send(resumed.id, '只回复：ok')
      expect(result.modelUsed).toBe('deepseek-official/deepseek-flash')
      expect(modelRequests(capture)).toContainEqual({
        method: 'session/set_config_option',
        params: { sessionId: 'native-old', configId: 'model', value: OFFICIAL_ROUTE }
      })
      // 续接的还是原来那条原生会话，没有另开新会话
      expect(readCapturedRequests(capture).map((request) => request.method)).not.toContain(
        'session/new'
      )
    } finally {
      await service.closeAllAndWait()
      store.close()
    }
  }, 30_000)
})
