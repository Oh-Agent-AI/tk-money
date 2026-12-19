import type { BotMessage, RuntimeBinding } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { MEMORY_PROMPT_HEADING } from '../memory/prompt-memory'
import type {
  AdeBotToolHandlers,
  AdeProjectReadSection
} from '../mcp/bot-tools'
import { isBrainCliRuntime, type InterpretResult } from './conversation'
import { buildConversationContext, renderContextAsText } from './context'
import { handleInterpreted, type TurnHandlerDeps } from './turns'

// ==================== 管家级工具的宿主执行器（spec 管家动作化 §6.1 / §6.2） ====================
//
// 工具调用翻译成对应的 InterpretResult，复用 handleInterpreted 现有入口执行：
// 模型只表达，不执行。项目此刻是否暂停 / 正忙由 handleInterpreted 里现有的判断决定，
// 执行器只通过「依赖有没有被触发」辨认结果，不自己再抄一遍状态判断。
// 定目标只出计划预览；CEO 确认之后才创建任务（postPlanCard / startGoalPlan 现有闸门不变）。

/** 只读项目内容的总长度上限；超过截断并在结果里注明 */
const MAX_PROJECT_READ_CHARS = 20_000

/** 项目事实各节（renderContextAsText 的节标题） */
const FACTS_HEADINGS = ['【项目】', '【账号与阶段目标】', '【SKU】', '【当前周期】', '【关键结果】', '【目标当前得分】']
/** 待办各节 */
const TODOS_HEADINGS = ['【等着 CEO 处理的任务】', '【待审批】', '【正在执行的任务】']

export interface BotToolHandlerOptions {
  store: AdeStore
  /** Bot 运行时的回合处理依赖（runtime.ts 组装）；动作执行走同一份 */
  turnDeps: TurnHandlerDeps
}

interface HandledRun {
  messages: BotMessage[]
  /** 被监视的依赖是否被 handleInterpreted 触发（触发 = 动作真的执行了） */
  fired: boolean
}

type WatchedDep = 'startGoalPlan' | 'pauseProject' | 'resumeProject'

/**
 * 用带哨兵的依赖跑一次 handleInterpreted：被监视的依赖被调用时置 fired。
 * 这样「暂停中 / 正忙被挡下」与「真的执行了」的区分完全来自 handleInterpreted
 * 自己的判断，状态也严格在动作到达时读（spec §6.2）。
 */
function runInterpretedWithWatch(
  options: BotToolHandlerOptions,
  projectId: string,
  interpreted: InterpretResult,
  binding: RuntimeBinding,
  watched: WatchedDep
): HandledRun {
  let fired = false
  const base = options.turnDeps
  const deps: TurnHandlerDeps =
    watched === 'startGoalPlan'
      ? {
          ...base,
          startGoalPlan: (pid, text, runBinding, planOptions) => {
            fired = true
            return base.startGoalPlan(pid, text, runBinding, planOptions)
          }
        }
      : watched === 'pauseProject'
        ? {
            ...base,
            pauseProject: (pid) => {
              fired = true
              return base.pauseProject(pid)
            }
          }
        : {
            ...base,
            resumeProject: (pid) => {
              fired = true
              return base.resumeProject(pid)
            }
          }
  const messages = handleInterpreted(deps, projectId, '', interpreted, binding)
  return { messages, fired }
}

/** 动作被挡下时，CEO 看到的那条提示就是给模型的原因 */
function reasonOf(messages: BotMessage[]): string {
  const text = messages
    .map((message) => message.text)
    .join('；')
    .trim()
  return text || '项目当前状态不允许这个动作。'
}

function lastMessageOrThrow(messages: BotMessage[], what: string): BotMessage {
  const last = messages[messages.length - 1]
  if (!last) throw new Error(what + '没有落库，不能谎报成功')
  return last
}

interface RenderedSection {
  heading: string
  lines: string[]
}

/** renderContextAsText 的输出按「【」开头的节标题切块（recent:'none' 时没有最近对话节） */
function splitRenderedSections(text: string): RenderedSection[] {
  const sections: RenderedSection[] = []
  for (const line of text.split('\n')) {
    if (line.startsWith('【')) {
      sections.push({ heading: line, lines: [] })
    } else if (sections.length > 0) {
      sections[sections.length - 1]!.lines.push(line)
    }
  }
  return sections
}

function sectionGroupOf(heading: string): AdeProjectReadSection | null {
  if (heading.startsWith(MEMORY_PROMPT_HEADING)) return 'memory'
  if (FACTS_HEADINGS.some((fact) => heading.startsWith(fact))) return 'facts'
  if (TODOS_HEADINGS.some((todo) => heading.startsWith(todo))) return 'todos'
  return null
}

function renderProjectSection(text: string, section: Exclude<AdeProjectReadSection, 'all'>): string {
  const picked = splitRenderedSections(text).filter(
    (rendered) => sectionGroupOf(rendered.heading) === section
  )
  return picked
    .map((rendered) => [rendered.heading, ...rendered.lines].join('\n'))
    .join('\n')
    .trim()
}

function boundedProjectContent(text: string): { content: string; truncated: boolean } {
  if (text.length <= MAX_PROJECT_READ_CHARS) {
    return { content: text, truncated: false }
  }
  return {
    content: text.slice(0, MAX_PROJECT_READ_CHARS) + `\n…（内容超过 ${MAX_PROJECT_READ_CHARS} 字符上限，已截断）`,
    truncated: true
  }
}

/**
 * 组装管家级工具的执行器。 Bot 的绑定在执行时取（getRuntimeBinding），取不到或
 * 不是外部 Agent 时如实返回错误，不兜底（不用内置规则顶替，也不猜默认绑定）。
 */
export function createBotToolHandlers(options: BotToolHandlerOptions): AdeBotToolHandlers {
  const { store } = options

  function bindingOf(projectId: string): RuntimeBinding {
    return store.getRuntimeBinding('coordinator', projectId)
  }

  return {
    async goalPropose(projectId, args) {
      const binding = bindingOf(projectId)
      if (!isBrainCliRuntime(binding.runtimeId)) {
        return {
          status: 'blocked',
          reason: `这个项目还没有绑定可用的主 Agent（当前绑定：${binding.runtimeId}），不能制定计划。请 CEO 先绑定外部 Agent，再重新调用本工具。`
        }
      }
      const run = runInterpretedWithWatch(
        options,
        projectId,
        { intent: 'goal', reply: null, goalText: args.goalText, control: null, modelUsed: null },
        binding,
        'startGoalPlan'
      )
      if (run.fired) {
        const last = run.messages[run.messages.length - 1]
        return { status: 'planning', messageId: last?.id ?? null }
      }
      // 没走到 startGoalPlan：项目此刻已暂停或正忙，原因已按现有文案发给 CEO
      return { status: 'blocked', reason: reasonOf(run.messages) }
    },

    async statusReport(projectId) {
      const messages = handleInterpreted(
        options.turnDeps,
        projectId,
        '',
        { intent: 'status_question', reply: null, goalText: null, control: null, modelUsed: null },
        bindingOf(projectId)
      )
      const report = lastMessageOrThrow(messages, '进展报告')
      return { status: 'sent', messageId: report.id }
    },

    async executionPause(projectId) {
      const run = runInterpretedWithWatch(
        options,
        projectId,
        { intent: 'control', reply: null, goalText: null, control: 'pause', modelUsed: null },
        bindingOf(projectId),
        'pauseProject'
      )
      if (run.fired) {
        return { status: 'paused', messageId: lastMessageOrThrow(run.messages, '暂停提示').id }
      }
      return { status: 'unchanged', reason: reasonOf(run.messages) }
    },

    async executionResume(projectId) {
      const run = runInterpretedWithWatch(
        options,
        projectId,
        { intent: 'control', reply: null, goalText: null, control: 'resume', modelUsed: null },
        bindingOf(projectId),
        'resumeProject'
      )
      if (run.fired) {
        return { status: 'resumed', messageId: lastMessageOrThrow(run.messages, '恢复提示').id }
      }
      return { status: 'unchanged', reason: reasonOf(run.messages) }
    },

    async projectRead(projectId, args) {
      if (!store.getProject(projectId)) {
        return { status: 'error', reason: '项目不存在: ' + projectId }
      }
      const section = args.section ?? 'all'
      const rendered = renderContextAsText(
        buildConversationContext(store, projectId, { recent: 'none' })
      )
      const content =
        section === 'all' ? rendered.trim() : renderProjectSection(rendered, section)
      return { status: 'content', ...boundedProjectContent(content) }
    }
  }
}
