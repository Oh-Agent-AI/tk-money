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
import { summarizeBeforeRotate } from './summary'
import {
  attachRepairTrail,
  buildRepairPrompt,
  collectRepairIssues,
  isFormatRepairableError,
  structuredTurnLogLine,
  StructuredFormatError,
  type RepairIssue
} from './structured-repair'

// ==================== Bot 回合：常驻会话里的一次结构化 prompt（设计 §4.5 / spec 5.1） ====================
//
// 有常驻驱动的运行时（DSH、MiniMax Code、Codex），Bot 的两次模型调用改走会话服务的一个
// 回合：只是换传输方式——提示词、上下文装配、解析约定和失败语义都与 runStructuredCli
// 完全一致，返回形状也一样，调用方的清洗、卡片和失败文案都不用改。
// 「第一回合」按原生会话 id 判（spec 5.1），换会话前先让旧会话写摘要（spec 5.4）。

/** Bot 回合交给会话服务 send 的选项；与升级后的 AgentSessionService.send 参数结构一致 */
export interface BotTurnSendOptions {
  timeoutMs?: number
  outputSchema?: Record<string, unknown>
  /** 回合事件回调；Bot 回合不读事件内容，只为对齐会话服务的签名 */
  onEvent?: (event: unknown) => void
  /** interpret = 理解消息，plan = 制定计划，summarize = 换会话前整理摘要；会话服务把它带给界面 */
  phase?: 'interpret' | 'plan' | 'summarize'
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
  /**
   * 可选的会话日志钩子（spec 5.5）：每个结构化回合结束时记一行
   * （提取是否成功、不合格的字段路径、有没有修复、结果）。没有就跳过，
   * 接线由会话服务那一侧负责。
   */
  logLine?: (sessionId: string, line: string) => void
}

/** 一次成功的格式修复（spec 5.3）：只在真的修复过一次时出现在返回值上 */
export interface BotTurnRepairInfo {
  attempts: 2
  /** 第一次的不合格项 */
  issues: RepairIssue[]
}

/** runBotTurn 的返回形状：StructuredCliResult 加可选的修复标记（计划预览照旧当 StructuredCliResult 用） */
export interface BotTurnResult<T> extends StructuredCliResult<T> {
  repair?: BotTurnRepairInfo
}

export interface BotTurnInput<T> {
  store: AdeStore
  sessions: BotTurnSessionPort
  projectId: string
  binding: RuntimeBinding
  /**
   * 现成的提示词（计划回合照旧传这个，不带最近对话，spec 5.1）。
   * 给了 buildPrompt 时忽略。
   */
  prompt?: string
  /**
   * 提示词组装：先开会话、判出是不是第一回合之后再调（spec 5.1）。
   * 对话回合用：第一回合带摘录、项目记忆和上一段摘要，之后只带事实和项目记忆。
   */
  buildPrompt?: (isFirstTurn: boolean) => string
  jsonSchema: Record<string, unknown>
  zodSchema: z.ZodType<T>
  timeoutMs: number
  phase: 'interpret' | 'plan'
  /**
   * spec 5.3 的格式修复开关，默认关闭：解析不合格时在同一条会话里再发一次修复提示，
   * 只改一次。计划预览有自己的修复循环，不打开；只有解释回合传 true。
   */
  repair?: boolean
  /**
   * 提取与 zod 校验之后的可用性校验（解释回合的 assertUsableInterpretation）。
   * 它抛出的错误视同格式不合格，走同一个修复开关；只在 repair 打开时有意义。
   */
  checkUsable?: (data: T) => void
  /** 修复调用之前调一次（界面据此显示「正在让 Agent 修正格式」；渲染层接线由负责人做） */
  onRepairStart?: () => void
}

/** 一个会话到目前的占用：驱动报了用量就用量，没报就按累计发进去的提示词字符估 */
interface SessionMemory {
  usage?: AgentTurnUsage
  promptChars: number
  /**
   * 上一次发消息时这条会话记录用的原生会话 id（spec 5.1）。
   * open 返回的记录里 nativeSessionId 和它不一样，就是第一回合。
   */
  nativeSessionId: string | null
}

// 用量只随 send 结果回来，会话对象上没有：按 sessionId 记一份小缓存，
// 用来决定「上下文超过窗口一半就换会话」和「这一条是不是第一回合」（spec 5.1）。
// 旧会话关闭后条目一并清掉。
const sessionMemoryById = new Map<string, SessionMemory>()

/** 测试用：清空会话占用与原生会话 id 的缓存，避免用例之间互相污染 */
export function resetBotTurnUsageCacheForTests(): void {
  sessionMemoryById.clear()
}

/**
 * 不报用量的 Agent（例如 DSH）没有窗口数字，按累计发进去的提示词字符估。
 * 一个回合的提示词带项目事实和项目记忆（第一回合另有摘录），以中文为主；
 * 15 万字符约合七八万 token，对常见的 12.8 万～20 万 token 窗口正好在一半上下。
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

/** checkUsable 抛出的错误包装：标记为「可用性不合格」（spec 5.3 的可修复范围之一） */
class CheckFailedError extends Error {
  /** 校验方点名的字段（抛出的错误上带 repairPath）；没有就是整体 */
  readonly path: string
  constructor(readonly inner: unknown) {
    super(inner instanceof Error ? inner.message : String(inner))
    this.name = 'CheckFailedError'
    const path = (inner as { repairPath?: unknown } | null)?.repairPath
    this.path = typeof path === 'string' && path ? path : ''
  }
}

/**
 * 在常驻会话里跑一个 Bot 回合：打开（必要时换）会话 → 判出是不是第一回合 → 装配提示词 →
 * 发一次 → 按 runStructuredCli 的同一套约定提取 JSON 并过 Zod。任何失败（打开、发送、超时、
 * 解析）都原样向上抛，由调用方现有的 catch 生成规格 §6.6 的失败文案；
 * 这里不吞错、不退回一次性调用。
 * repair 打开时（只有解释回合），解析或可用性不合格会在同一条会话里让同一个 Agent
 * 只改一次格式（spec 5.3）；超时、中止、驱动报错照旧立刻抛出，不修复。
 */
export async function runBotTurn<T>(input: BotTurnInput<T>): Promise<BotTurnResult<T>> {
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
  // 「第一回合」按原生会话 id 判（spec 5.1）：缓存里没有这条会话记录，或这次的原生会话 id
  // 和上一次发消息时不一样（新建、换会话、重启、切 Agent、续接失败退回新开），都算第一回合
  const prev = sessionMemoryById.get(session.id)
  const nativeSessionId = session.nativeSessionId ?? null
  let isFirstTurn = !prev || prev.nativeSessionId !== nativeSessionId
  if (isFirstTurn) {
    // 旧原生会话里的上下文已经不在了：占用估算清零，本回合不触发换会话。
    // 原生会话 id 先沿用旧值，发完这一条再记新值：发送失败时下一回合仍按第一回合带摘录
    sessionMemoryById.set(session.id, {
      promptChars: 0,
      nativeSessionId: prev?.nativeSessionId ?? null
    })
  }

  // 换会话：旧会话留作已关闭的记录供回看，新会话从第一回合的上下文规则重新开始
  if (shouldRotateSession(sessionMemoryById.get(session.id))) {
    // 换会话前先让旧会话的 Agent 写一份摘要存库（spec 5.4；设置里可关；失败不挡换会话）
    await summarizeBeforeRotate({
      store: input.store,
      sessions: input.sessions,
      projectId: input.projectId,
      sessionId: session.id,
      binding: input.binding
    })
    await input.sessions.close(session.id)
    sessionMemoryById.delete(session.id)
    session = await input.sessions.open(openInput)
    isFirstTurn = true
  }

  let prompt: string
  if (input.buildPrompt) {
    prompt = input.buildPrompt(isFirstTurn)
  } else if (input.prompt != null) {
    prompt = input.prompt
  } else {
    throw new Error('Bot 回合缺少提示词：请传 prompt 或 buildPrompt')
  }

  const doSend = (text: string): Promise<AgentSessionSendResult> =>
    input.sessions.send(session.id, text, {
      timeoutMs: input.timeoutMs,
      outputSchema: input.jsonSchema,
      phase: input.phase
    })

  // 发送成功后照 spec 5.1 记占用：发进去多少提示词、驱动报了什么用量、用的是哪条原生会话
  const rememberSend = (sentPrompt: string, sendResult: AgentSessionSendResult): void => {
    const memory =
      sessionMemoryById.get(session.id) ??
      { promptChars: 0, nativeSessionId: session.nativeSessionId ?? null }
    memory.promptChars += sentPrompt.length
    // 这一回合真的发进去了，才把原生会话 id 记成「上一次发消息时用的」（spec 5.1）
    memory.nativeSessionId = session.nativeSessionId ?? null
    if (sendResult.usage) {
      memory.usage = sendResult.usage
    }
    sessionMemoryById.set(session.id, memory)
  }

  // spec 5.5：会话日志拿不到文件，交给可选的 logLine 钩子；没有就跳过
  const logTurn = (
    extracted: boolean,
    issuePaths: string[],
    repaired: boolean,
    result: 'ok' | 'failed'
  ): void => {
    input.sessions.logLine?.(
      session.id,
      structuredTurnLogLine({ phase: input.phase, extracted, issuePaths, repaired, result })
    )
  }

  // 提取 → Zod → 可用性校验，和 runStructuredCli 同一套；checkUsable 的失败单独标记
  const extractAndValidate = (sendResult: AgentSessionSendResult): T => {
    const payload = extractJsonValue(sendResult.text)
    const validated = input.zodSchema.parse(payload)
    if (input.checkUsable) {
      try {
        input.checkUsable(validated)
      } catch (err) {
        throw new CheckFailedError(err)
      }
    }
    return validated
  }

  const buildResult = (
    sendResult: AgentSessionSendResult,
    validated: T,
    repairInfo?: BotTurnRepairInfo
  ): BotTurnResult<T> => ({
    data: validated,
    rawOutput: sendResult.text,
    modelUsed: sendResult.modelUsed ?? input.binding.modelOverride ?? null,
    durationMs: Date.now() - startedAt,
    ...(repairInfo ? { repair: repairInfo } : {})
  })

  const firstSend = await doSend(prompt)
  rememberSend(prompt, firstSend)

  try {
    const validated = extractAndValidate(firstSend)
    logTurn(true, [], false, 'ok')
    return buildResult(firstSend, validated)
  } catch (error) {
    const issuePaths = collectRepairIssues(error).map((issue) => issue.path)
    if (input.repair !== true) {
      // 照旧：FIX-04.1 挂诊断后原样上抛（计划预览有自己的修复循环，这里不修）
      logTurn(false, issuePaths, false, 'failed')
      if (error instanceof CheckFailedError) throw error.inner
      attachTurnDiagnostics(error, firstSend.text)
      throw error
    }
    if (!(isFormatRepairableError(error) || error instanceof CheckFailedError)) {
      // 超时、中止、驱动报错：不修复，照旧立刻抛出（spec 5.3 边界）
      logTurn(false, issuePaths, false, 'failed')
      throw error
    }
    // spec 5.3：同一个 Agent、同一条会话里只改一次格式
    const issues = collectRepairIssues(error)
    if (error instanceof CheckFailedError) {
      // 可用性失败没有 zod issues：把校验失败的原因本身作为一条待修复项带给模型
      issues.push({
        path: error.path,
        message: error.inner instanceof Error ? error.inner.message : String(error.inner)
      })
    }
    const issuePathsOf = (list: RepairIssue[]) => list.map((issue) => issue.path)
    input.onRepairStart?.()
    const repairPrompt = buildRepairPrompt(prompt, issues)
    let repairSend: AgentSessionSendResult
    try {
      repairSend = await doSend(repairPrompt)
    } catch (err) {
      // 修复那一次自己的超时 / 报错照原样抛：格式修复不掩盖传输失败
      logTurn(false, issuePathsOf(issues), true, 'failed')
      throw err
    }
    rememberSend(repairPrompt, repairSend)
    try {
      const validated = extractAndValidate(repairSend)
      logTurn(false, issuePathsOf(issues), true, 'ok')
      return buildResult(repairSend, validated, { attempts: 2, issues })
    } catch (secondError) {
      logTurn(false, [...issuePathsOf(issues), ...issuePathsOf(collectRepairIssues(secondError))], true, 'failed')
      if (secondError instanceof CheckFailedError) {
        // 仍不合格才报错：原错误上带两轮 issues、第二次原始输出与「已修复过一次」标记
        throw attachRepairTrail(
          secondError.inner instanceof Error ? secondError.inner : new Error(String(secondError.inner)),
          repairSend.text,
          [
            ...issues,
            {
              path: secondError.path,
              message: secondError.inner instanceof Error ? secondError.inner.message : String(secondError.inner)
            }
          ]
        )
      }
      if (isFormatRepairableError(secondError)) {
        throw new StructuredFormatError({
          latestIssues: collectRepairIssues(secondError),
          earlierIssues: issues,
          rawOutput: repairSend.text
        })
      }
      throw secondError
    }
  }
}

/** FIX-04.1: 与 runStructuredCli 一致，JSON 提取 / Zod 校验失败时让原错误带上
 * 受限原始输出（≤12000 字符）与结构化 issues，供 Planner 保留坏提案并修复。 */
function attachTurnDiagnostics(error: unknown, rawOutput: string): void {
  if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
    const target = error as Record<string, unknown>
    try {
      if (typeof target.rawOutput !== 'string') {
        target.rawOutput = rawOutput.slice(0, 12_000)
      }
      if (rawOutput.length > 12_000) {
        target.rawOutputTruncated = true
      }
      if (target.issues === undefined) {
        target.issues = [{
          code: 'invalid_json',
          path: [],
          message: error instanceof Error ? error.message : String(error)
        }]
      }
    } catch {
      // 不可扩展的错误对象保持原样向上抛
    }
  }
}
