import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentSessionService } from '../agent-session/service'
import { createBotRuntime } from '../bot/runtime'
import { updateManagerSettings } from '../db/manager-policy'
import { getAgentSessionMemberBinding } from '../db/team-contexts'
import { ensureDefaultTeam } from '../db/team-collaboration'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { allowFreeManagerRuntime } from './manager-cost-test-support'

const target = process.env.ADE_REAL_MANAGER_ACCEPTANCE
const RUNTIME_BY_TARGET: Record<string, 'cli_agy' | 'cli_kimi'> = { agy: 'cli_agy', kimi: 'cli_kimi' }
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* best-effort cleanup */ }
  }
})

describe.skipIf(!RUNTIME_BY_TARGET[target ?? ''])(`PC-23 / PC-24 真实 ${target} Manager 回合`, () => {
  it('Manager 关闭走项目聊天主会话，Manager 开启走管理闸门且不新建 Bot 原生会话', async () => {
    const runtimeId = RUNTIME_BY_TARGET[target!]!
    const runtimeLabel = target === 'kimi' ? 'Kimi Code' : 'Antigravity'
    const command = target === 'kimi' ? 'kimi' : 'agy'
    const dir = mkdtempSync(join(tmpdir(), `tk-real-manager-${target}-`))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
    const store = new AdeStore(join(dir, 'ade.sqlite'), dir)
    cleanups.push(() => store.close())
    const projectDir = join(dir, 'project')
    const projectId = store.createProject({
      name: '真实 Manager 验收', category: '软件', projectDir
    }).id
    ensureDefaultTeam(store, projectId)
    store.setRuntimeBinding({ projectId, agentRole: 'coordinator', runtimeId })
    allowFreeManagerRuntime(store, projectId, runtimeId)
    updateManagerSettings(store, projectId, { enabled: false })

    const sessions = new AgentSessionService(store, { dataDir: join(dir, 'sessions'), mcpEnabled: true })
    cleanups.push(() => sessions.closeAllAndWait(2_000))
    const bot = createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: join(dir, 'bot'),
      getSkills: () => [],
      skillsDir: join(process.cwd(), 'skills'),
      sessions,
      agentSessions: sessions
    })
    const version = execFileSync(command, ['--version'], { encoding: 'utf-8' }).trim()
    const offToken = `PC23_${Date.now().toString(36).toUpperCase()}`
    const offMessages = await bot.send(
      projectId,
      `这是只读验收。不要调用工具、不要建任务或计划，只回复 chat 意图并在 reply 中包含原文：${offToken}`,
      { teamOrigin: true, audience: 'team' }
    )
    const offReplies = offMessages.filter((message) => message.role !== 'user')
    expect(offReplies.some((message) => message.text.includes(offToken))).toBe(true)
    const mainSessions = store.listAgentSessions(projectId).filter((session) =>
      session.surface === 'bot' && session.agentRole === 'coordinator'
    )
    expect(mainSessions.length).toBeGreaterThan(0)
    expect(mainSessions.some((session) =>
      getAgentSessionMemberBinding(store, session.id)?.contextKey === 'orchestrator:main_chat'
    )).toBe(true)

    await sessions.closeAllAndWait(2_000)
    const botSessionCountBeforeOn = store.listAgentSessions(projectId).filter((session) => session.surface === 'bot').length
    updateManagerSettings(store, projectId, { enabled: true })
    const onToken = `PC24_${Date.now().toString(36).toUpperCase()}`
    const onMessages = await bot.send(
      projectId,
      `这是只读验收。不要调用工具、不要执行任何管理动作，只回复包含原文的普通说明：${onToken}`,
      { teamOrigin: true, audience: 'team' }
    )
    const onReplies = onMessages.filter((message) => message.role !== 'user')
    expect(onReplies.some((message) => message.text.includes(onToken))).toBe(true)
    const botSessionCountAfterOn = store.listAgentSessions(projectId).filter((session) => session.surface === 'bot').length
    expect(botSessionCountAfterOn).toBe(botSessionCountBeforeOn)
    expect(store.listAuditLogs(projectId, 100).some((log) => log.action.includes('manager'))).toBe(true)
    console.log(JSON.stringify({
      runtime: `${runtimeLabel} ${version}`,
      authorization: target === 'kimi' ? 'Kimi Code 订阅路径（0 美元额外额度上限）' : '免费订阅路径（Google AI Pro，0 美元额外额度上限）',
      pc23: { offTokenFound: true, mainSessionContextKey: 'orchestrator:main_chat' },
      pc24: { onTokenFound: true, botNativeSessionsUnchanged: botSessionCountAfterOn === botSessionCountBeforeOn }
    }))
  }, 420_000)
})
