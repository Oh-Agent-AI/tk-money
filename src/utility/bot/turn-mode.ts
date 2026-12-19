import type { BotTurnMode } from '../../shared/bot-turn-copy'
import { isSessionDriverRuntime, runtimeToolChannel } from '../../shared/runtime-descriptors'

export type { BotTurnMode }

/**
 * 预测这条运行时上的管家回合会走哪种模式（spec 管家动作化 §4/§6.4/§8.4）：
 * - 不是常驻会话驱动的运行时 → 一次性调用（每条消息一个 CLI 进程，没有会话）；
 * - 是常驻驱动，但宿主工具挂不上（协议通道没有可挂的会话，或宿主 MCP 总开关关着）→ 信封模式
 *   （挂不上不换通道，spec §8.4）；
 * - 其余 → 动作模式。会话实际挂没挂上由 `AgentSessionService.hostToolsAttached` 在会话
 *   打开后回答，`runBotActionTurn` 每回合都判；这里只回答探测时点能确定的部分，
 *   供界面在 Agent 选择器里如实标注（§6.5）。
 */
export function predictBotTurnMode(runtimeId: string, hostToolsSupported: boolean): BotTurnMode {
  if (!isSessionDriverRuntime(runtimeId)) return 'oneshot'
  if (runtimeToolChannel(runtimeId) === 'none' || !hostToolsSupported) return 'envelope'
  return 'action'
}
