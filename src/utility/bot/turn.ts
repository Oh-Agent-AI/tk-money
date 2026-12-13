import type { z } from 'zod'
import type {
  AgentSession,
  AgentSessionSendResult,
  AgentTurnUsage,
  OpenAgentSessionInput,
  RuntimeBinding
} from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { extractJsonValue, type StructuredCliResult } from '../runtime/cli-runner'

// ==================== Bot 回合：常驻会话里的一次结构化 prompt（设计 §4.5） ====================
//
// 有常驻驱动的运行时（DSH、MiniMax Code、Codex），Bot 的两次模型调用改走会话服务的一个
// 回合：只是换传输方式——提示词、上下文装配、解析约定和失败语义都与 runStructuredCli
// 完全一致，返回形状也一样，调用方的清洗、卡片和失败文案都不用改。

/** Bot 回合交给会话服务 send 的选项；与升级后的 AgentSessionService.send 参数结构一致 */
export interface BotTurnSendOptions {
  timeoutMs?: number
  outputSchema?: Record<string, unknown>
  /** 回合事件回调；Bot 回合不读事件内容，只为对齐会话服务的签名 */
  onEvent?: (event: unknown) => void
  /** interpret = 理解消息，plan = 制定计划；会话服务把它带给界面 */
  phase?: 'interpret' | 'plan'
}

/** Bot 回合需要的会话服务能力；AgentSessionService 结构上满足它 */
export interface BotTurnSessionPort {
  open(input: OpenAgentSessionInput): Promise<AgentSession>
  send(
    sessionId: string,
    text: string,
    options?: BotTurnSendOptions
  ): Promise<AgentSessionSendResult>
  close(sessionId: string): void | Promise<void>
}

export interface BotTurnInput<T> {
  store: AdeStore
  sessions: BotTurnSessionPort
  projectId: string
  binding: RuntimeBinding
  prompt: string
  jsonSchema: Record<string, unknown>
  zodSchema: z.ZodType<T>
  timeoutMs: number
  phase: 'interpret' | 'plan'
}

/** 一个会话到目前的占用：驱动报了用量就用量，没报就按累计发进去的提示词字符估 */
interface SessionMemory {
  usage?: AgentTurnUsage
  promptChars: number
}

// 用量只随 send 结果回来，会话对象上没有：按 sessionId 记一份小缓存，
// 只用来决定「上下文超过窗口一半就换会话」。旧会话关闭后条目一并清掉。
const sessionMemoryById = new Map<string, SessionMemory>()

/** 测试用：清空会话占用的缓存，避免用例之间互相污染 */
export function resetBotTurnUsageCacheForTests(): void {
  sessionMemoryById.clear()
}

/**
 * 不报用量的 Agent（例如 DSH）没有窗口数字，按累计发进去的提示词字符估。
 * 一个回合的提示词带最近 20 条对话和项目数据，以中文为主；15 万字符约合七八万 token，
 * 对常见的 12.8 万～20 万 token 窗口正好在一半上下。
 */
const ROTATE_PROMPT_CHARS = 150_000

/** 上下文超过窗口一半时换新会话（设计 §4.5 的换会话规则） */
function shouldRotateSession(memory: SessionMemory | undefined): boolean {
  if (!memory) return false
  const usage = memory.usage
  if (typeof usage?.contextWindow === 'number' && typeof usage.inputTokens === 'number') {
    return usage.inputTokens > usage.contextWindow / 2
  }
  return memory.promptChars > ROTATE_PROMPT_CHARS
}

/**
 * 在常驻会话里跑一个 Bot 回合：打开（必要时换）会话 → 发一次 prompt → 按 runStructuredCli
 * 的同一套约定提取 JSON 并过 Zod。任何失败（打开、发送、超时、解析）都原样向上抛，
 * 由调用方现有的 catch 生成规格 §6.6 的失败文案；这里不吞错、不重试、不退回一次性调用。
 */
export async function runBotTurn<T>(input: BotTurnInput<T>): Promise<StructuredCliResult<T>> {
  const startedAt = Date.now()
  const openInput: OpenAgentSessionInput = {
    projectId: input.projectId,
    agentRole: 'coordinator',
    runtimeId: input.binding.runtimeId,
    modelOverride: input.binding.modelOverride,
    effort: input.binding.effort ?? null,
    surface: 'bot'
  }

  let session = await input.sessions.open(openInput)
  // 换会话：旧会话留作已关闭的记录供回看，新会话从第一回合的上下文规则重新开始
  if (shouldRotateSession(sessionMemoryById.get(session.id))) {
    await input.sessions.close(session.id)
    sessionMemoryById.delete(session.id)
    session = await input.sessions.open(openInput)
  }

  const sendResult = await input.sessions.send(session.id, input.prompt, {
    timeoutMs: input.timeoutMs,
    outputSchema: input.jsonSchema,
    phase: input.phase
  })
  const memory = sessionMemoryById.get(session.id) ?? { promptChars: 0 }
  memory.promptChars += input.prompt.length
  if (sendResult.usage) {
    memory.usage = sendResult.usage
  }
  sessionMemoryById.set(session.id, memory)

  // 解析与 runStructuredCli 同一套：extractJsonValue 的报错文案也一样
  const payload = extractJsonValue(sendResult.text)
  const validated = input.zodSchema.parse(payload)

  return {
    data: validated,
    rawOutput: sendResult.text,
    modelUsed: sendResult.modelUsed ?? input.binding.modelOverride ?? null,
    durationMs: Date.now() - startedAt
  }
}
