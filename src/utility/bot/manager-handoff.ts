/**
 * 审查特性：管家引擎切换的交接摘要。
 *
 * 主Agent+subAgent 架构下，管家的可持久上下文都在宿主侧（bot_messages 按受众层落库 +
 * 项目记忆/事实），切换引擎后新会话由宿主按库内消息回灌——对话记忆跟人走，不跟引擎走。
 * 损耗只有两处：旧引擎原生会话线程的隐式状态不跨引擎；回灌受新引擎上下文窗口限制。
 * 本模块在「绑定运行时与上一个管家会话的运行时不一致」时，由宿主生成并落库结构化交接摘要：
 * 进主聊天上下文（新引擎首回合即可消费，管家自身也可见）+ 审计。
 */
import type { AdeStore } from '../db/store'
import { appendBotMessage } from './messages'

const HANDOFF_TITLE = '【管家引擎交接】'
const SUMMARY_SNIPPET_CHARS = 120

export interface ManagerEngineHandoffInput {
  projectId: string
  toRuntimeId: string
  actor?: string
}

export interface ManagerEngineHandoff {
  fromRuntimeId: string
  toRuntimeId: string
  document: string
  botMessageId: string
}

/**
 * 判定是否需要引擎交接：上一个 bot 面会话的运行时与本次绑定不同才交接。
 * 同运行时（含会话续接）不交接；从未有过 bot 会话（首回合）也不交接。
 * 最近一条消息已经是本次切换的交接摘要时不再重复（回合失败重试的场景）。
 */
export function detectManagerEngineHandoff(
  store: AdeStore,
  projectId: string,
  toRuntimeId: string
): { fromRuntimeId: string } | null {
  const latestSession = store.listAgentSessions(projectId).find((session) => session.surface === 'bot')
  if (!latestSession) return null
  if (latestSession.runtimeId === toRuntimeId) return null
  const latestMessage = store.listBotMessages(projectId, 1)[0]
  if (
    latestMessage?.text.startsWith(HANDOFF_TITLE) &&
    latestMessage.text.includes(` → ${toRuntimeId}`)
  ) {
    return null
  }
  return { fromRuntimeId: latestSession.runtimeId }
}

/**
 * 宿主拼装结构化交接摘要（不调用模型，旧引擎死活都可用）：
 * 引擎切换说明 / 最近结论与决定（最近管家文本消息）/ 待你处理（needs_you 与待审批）/ 进行中。
 */
export function buildManagerEngineHandoffDocument(
  store: AdeStore,
  projectId: string,
  input: { fromRuntimeId: string | null; toRuntimeId: string }
): string {
  const lines: string[] = [
    `${HANDOFF_TITLE}${input.fromRuntimeId ?? '（无）'} → ${input.toRuntimeId}`,
    '上下文与记忆由宿主按库内消息回灌；原生会话线程不跨引擎，要点如下：'
  ]

  const recentManagerTexts = store
    .listBotMessages(projectId, 8)
    .filter((message) => message.kind === 'text' && message.text.trim())
    .slice(0, 3)
  if (recentManagerTexts.length > 0) {
    lines.push('最近结论与决定：')
    for (const message of recentManagerTexts) {
      const snippet = message.text.replace(/\r?\n+/g, ' ').trim().slice(0, SUMMARY_SNIPPET_CHARS)
      lines.push(`- ${snippet}${message.text.length > SUMMARY_SNIPPET_CHARS ? '…' : ''}`)
    }
  }

  const tasks = store.listTasks(projectId)
  const needsYou = tasks.filter((task) => task.status === 'needs_you')
  if (needsYou.length > 0) {
    lines.push(`待你处理 ${needsYou.length} 项：${needsYou.map((task) => task.title).join('；')}`)
  }
  const running = tasks.filter((task) => task.status === 'running')
  if (running.length > 0) {
    lines.push(`进行中 ${running.length} 项：${running.map((task) => task.title).join('；')}`)
  }
  const pendingApprovals = store.listApprovals(projectId).filter((approval) => approval.status === 'pending')
  if (pendingApprovals.length > 0) {
    lines.push(`待审批 ${pendingApprovals.length} 项：${pendingApprovals.map((approval) => approval.title).join('；')}`)
  }

  return lines.join('\n')
}

/**
 * 检测并在需要时落库交接摘要：主聊天文本消息（进上下文回灌）+ manager_engine_handoff 审计。
 * 不需要交接时返回 null。
 */
export function recordManagerEngineHandoff(
  store: AdeStore,
  input: ManagerEngineHandoffInput
): ManagerEngineHandoff | null {
  const detected = detectManagerEngineHandoff(store, input.projectId, input.toRuntimeId)
  if (!detected) return null
  const document = buildManagerEngineHandoffDocument(store, input.projectId, {
    fromRuntimeId: detected.fromRuntimeId,
    toRuntimeId: input.toRuntimeId
  })
  const message = appendBotMessage(store, {
    projectId: input.projectId,
    kind: 'text',
    text: document,
    audience: 'team'
  })
  store.recordActivity({
    projectId: input.projectId,
    actor: input.actor ?? 'host',
    action: 'manager.engine_handoff',
    eventType: 'manager_engine_handoff',
    decision: 'allowed',
    reason: `管家引擎切换 ${detected.fromRuntimeId} → ${input.toRuntimeId}，交接摘要已写入主聊天`,
    metadata: {
      fromRuntimeId: detected.fromRuntimeId,
      toRuntimeId: input.toRuntimeId,
      botMessageId: message.id
    }
  })
  return {
    fromRuntimeId: detected.fromRuntimeId,
    toRuntimeId: input.toRuntimeId,
    document,
    botMessageId: message.id
  }
}
