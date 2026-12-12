import type {
  BotMessage,
  BotStatus,
  BotWorkflowState,
  PlanPreview,
  RuntimeBinding,
  SkillMeta
} from '../../shared/contracts'
import { previewPlan, previewPlanWithRuntime } from '../coordinator/planner'
import type { AdeStore } from '../db/store'
import { cancelTaskRun, runTaskExecutor } from '../executor/task-executor'
import type { GuardrailEngine } from '../guardrails/guardrail-engine'
import { createOkrRuntime, type OkrDueCheckResult, type OkrPostMessage } from '../okr/service'
import { buildOkrDraft } from '../okr/draft'
import { applyBotAction, type BotActionContext } from './actions'
import {
  buildFallbackNotice,
  createDefaultConversationInterpreter,
  isBrainCliRuntime,
  runtimeDisplayName,
  type ConversationInterpreter,
  type InterpretResult
} from './conversation'
import { classifyControl, classifyIntent, type BotIntentClassifier } from './intent'
import {
  appendBotMessage,
  appendBotText,
  appendUserMessage,
  confirmPlanAction,
  resumeAction
} from './messages'
import { computePreFlightIssues } from './preflight'
import { hasOpenHumanItems } from './task-selection'
import { handleInterpreted, handleWithBuiltinRules, type TurnHandlerDeps } from './turns'
import { runWorkflowLoop, type BotTaskRunner } from './workflow'

export const DEFAULT_BOT_TASK_RUNNER: BotTaskRunner = (options) =>
  runTaskExecutor({ ...options })

interface ProjectWorkflowState {
  running: boolean
  waiting: boolean
  // A CLI-backed plan is still being drafted: nothing is executing yet.
  planning: boolean
  cancelRequested: boolean
  activeTaskId: string | null
  failureCounts: Map<string, number>
}

export interface BotRuntimeOptions {
  store: AdeStore
  guardrails: GuardrailEngine
  dataDir: string
  getSkills: () => SkillMeta[]
  runTask?: BotTaskRunner
  classifyIntent?: BotIntentClassifier
  planAsync?: (projectId: string, text: string) => Promise<PlanPreview>
  /** 绑定外部 Agent 时的对话理解函数；默认实现走真实 CLI（可注入以便测试） */
  interpretConversation?: ConversationInterpreter
}

export function createBotRuntime(options: BotRuntimeOptions) {
  const { store, guardrails, dataDir, getSkills } = options
  const runTask = options.runTask ?? DEFAULT_BOT_TASK_RUNNER
  const classify = options.classifyIntent ?? classifyIntent
  const interpret = options.interpretConversation ?? createDefaultConversationInterpreter({ dataDir })
  const planAsync =
    options.planAsync ??
    ((projectId: string, text: string) =>
      previewPlanWithRuntime(store, getSkills(), projectId, text, undefined, dataDir))

  const workflows = new Map<string, ProjectWorkflowState>()

  const okrPostMessage: OkrPostMessage = (input) =>
    appendBotMessage(store, {
      projectId: input.projectId,
      kind: input.kind,
      text: input.text,
      actions: input.actions ?? [],
      retrospectiveId: input.retrospectiveId ?? null
    })
  const okr = createOkrRuntime({ store, postMessage: okrPostMessage })

  // 项目还没有进行中的目标时，把本周期 OKR 草案附在计划上；确认计划即生效。
  // 草案生成失败不能挡住计划本身：降级为不带草案的计划。
  function withOkrDraft(projectId: string, preview: PlanPreview): PlanPreview {
    if (store.getActiveObjective(projectId)) {
      return preview
    }
    try {
      return { ...preview, okrDraft: buildOkrDraft(store, projectId, preview.prompt, preview) }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.error(`[bot] 生成 OKR 草案失败（计划不受影响）: ${msg}`)
      return preview
    }
  }

  function ensureWorkflow(projectId: string): ProjectWorkflowState {
    let wf = workflows.get(projectId)
    if (!wf) {
      wf = {
        running: false,
        waiting: false,
        planning: false,
        cancelRequested: false,
        activeTaskId: null,
        failureCounts: new Map()
      }
      workflows.set(projectId, wf)
    }
    return wf
  }

  function startWorkflow(projectId: string): void {
    const wf = ensureWorkflow(projectId)
    if (wf.running) return
    wf.running = true
    wf.cancelRequested = false
    wf.waiting = false
    wf.activeTaskId = null

    void runWorkflowLoop({
      store,
      guardrails,
      dataDir,
      projectId,
      runTask,
      isCancelled: () => wf.cancelRequested,
      failureCounts: wf.failureCounts,
      onTaskStarted: (taskId) => {
        wf.activeTaskId = taskId
      }
    })
      .then((result) => {
        wf.running = false
        wf.waiting = result.waitingOnHuman
        wf.activeTaskId = null
      })
      .catch((err) => {
        wf.running = false
        wf.waiting = true
        wf.activeTaskId = null
        const errMsg = err instanceof Error ? err.message : String(err)
        appendBotText(store, projectId, `执行循环异常终止：${errMsg}`)
      })
  }

  function postPlanMessage(
    projectId: string,
    preview: ReturnType<typeof previewPlan>,
    generatedBy?: string | null
  ): BotMessage {
    const issues = computePreFlightIssues(store, preview)
    const message = appendBotMessage(store, {
      projectId,
      kind: 'plan',
      text: preview.summary,
      plan: withOkrDraft(projectId, preview),
      preFlight: issues,
      actions: [confirmPlanAction()],
      generatedBy: generatedBy ?? null
    })
    store.setBotPendingPlanToken(projectId, preview.previewToken)
    return message
  }

  /** 暂停项目：取消正在跑的任务、置暂停位、发带「恢复执行」按钮的消息（spec §6.2 的 control=pause） */
  function pauseProject(projectId: string): BotMessage {
    const wf = ensureWorkflow(projectId)
    if (wf.running) {
      wf.cancelRequested = true
      if (wf.activeTaskId) {
        const activeRun = store
          .listAgentRuns(wf.activeTaskId)
          .find((r) => r.status === 'running')
        if (activeRun) {
          cancelTaskRun(store, activeRun.id)
        }
      }
    }
    store.setBotPaused(projectId, true)
    return appendBotText(
      store,
      projectId,
      '已暂停当前执行，正在运行的任务会被安全取消。需要继续时点击「恢复执行」。',
      [resumeAction()]
    )
  }

  /** 恢复执行：取消暂停位、发确认并启动执行循环（spec §6.2 的 control=resume） */
  function resumeProject(projectId: string): BotMessage {
    store.setBotPaused(projectId, false)
    const confirmation = appendBotText(store, projectId, '已恢复执行，继续推进任务。')
    startWorkflow(projectId)
    return confirmation
  }

  /**
   * 下目标：出计划。绑定外部 Agent 时先回「正在制定计划」，异步出计划；
   * 否则（内置规则 / 回退路径）用规则计划器同步出计划。
   */
  function startGoalPlan(projectId: string, goalText: string, binding: RuntimeBinding): BotMessage[] {
    const wf = ensureWorkflow(projectId)
    if (!isBrainCliRuntime(binding.runtimeId)) {
      return [postPlanMessage(projectId, previewPlan(store, getSkills(), projectId, goalText))]
    }

    // CLI-backed planning may take minutes: reply at once, post the plan later.
    const thinking = appendBotText(store, projectId, '收到目标，正在制定计划，请稍候…')
    const planGeneratedBy = runtimeDisplayName(binding.runtimeId, binding.modelOverride)
    wf.planning = true
    void planAsync(projectId, goalText)
      .then((preview) => {
        postPlanMessage(projectId, preview, planGeneratedBy)
      })
      .catch((err) => {
        const errMsg = err instanceof Error ? err.message : String(err)
        appendBotText(store, projectId, `计划制定失败：${errMsg}`)
      })
      .finally(() => {
        wf.planning = false
      })
    return [thinking]
  }

  // 意图处理的依赖注入：具体分派逻辑在 bot/turns.ts（内置规则与模型意图共用一套出口）
  const turnDeps: TurnHandlerDeps = {
    store,
    classify: (text) => classify(text),
    buildRulePlan: (pid, goalText) => previewPlan(store, getSkills(), pid, goalText),
    postPlanCard: (pid, preview, generatedBy) => postPlanMessage(pid, preview, generatedBy),
    pauseProject,
    resumeProject,
    startGoalPlan
  }

  async function send(projectId: string, text: string): Promise<BotMessage[]> {
    const created: BotMessage[] = [appendUserMessage(store, projectId, text)]
    const state = store.ensureBotState(projectId)
    const wf = ensureWorkflow(projectId)

    // 暂停中只认明确的一句「继续」；其余消息仍然回带「恢复执行」按钮的卡片。
    // 这里只走内置分类，不调用外部 Agent。
    if (state.paused) {
      if (classifyControl(text) === 'resume') {
        created.push(resumeProject(projectId))
        return created
      }
      created.push(
        appendBotText(store, projectId, '项目已暂停，暂不执行新目标。需要继续时点击「恢复执行」。', [
          resumeAction()
        ])
      )
      return created
    }

    // 执行中 / 制定计划中不再接受新目标，但问进展、打招呼、暂停仍然照常处理
    // （否则「先暂停后再下达新目标」这句话本身就做不到）。
    // 这期间同样只走内置分类，不再发起一次可能很慢的外部调用。
    if (wf.running || wf.planning) {
      if (classify(text) === 'goal') {
        created.push(
          appendBotText(
            store,
            projectId,
            wf.planning
              ? '上一个目标的计划还在制定中，请等计划出来后再下达新目标。'
              : '当前已有执行中的计划，请等本轮任务完成或先暂停后再下达新目标。'
          )
        )
        return created
      }
      if (classifyControl(text) === 'resume') {
        created.push(appendBotText(store, projectId, '项目没有暂停，不需要恢复。'))
        return created
      }
      created.push(
        ...handleWithBuiltinRules(turnDeps, projectId, text, store.getBotProfile(projectId))
      )
      return created
    }

    const binding = store.getRuntimeBinding('coordinator', projectId)
    const profile = store.getBotProfile(projectId)

    if (!isBrainCliRuntime(binding.runtimeId)) {
      created.push(...handleWithBuiltinRules(turnDeps, projectId, text, profile))
      return created
    }

    // 外部推理 CLI 驱动对话；失败（超时/报错/非合法 JSON）不重试，本条退回内置规则并说明
    let interpreted: InterpretResult
    try {
      interpreted = await interpret({ store, projectId, text, binding })
    } catch (err) {
      created.push(...handleWithBuiltinRules(turnDeps, projectId, text, profile))
      created.push(appendBotText(store, projectId, buildFallbackNotice(binding.runtimeId, err)))
      return created
    }

    created.push(...handleInterpreted(turnDeps, projectId, text, interpreted, binding, profile))
    return created
  }

  async function act(
    projectId: string,
    messageId: string,
    actionId: string,
    note?: string
  ): Promise<BotMessage[]> {
    const message = store.getBotMessage(messageId)
    if (!message || message.projectId !== projectId) {
      throw new Error(`消息不存在: ${messageId}`)
    }
    // 处理结果落在消息上，重启后旧卡片也不会被重复执行
    if (message.actedAt) {
      throw new Error('该消息的操作已执行过，不能重复执行')
    }
    const action = message.actions.find((a) => a.id === actionId)
    if (!action) {
      throw new Error(`消息中不存在该操作: ${actionId}`)
    }

    const ctx: BotActionContext = {
      store,
      guardrails,
      dataDir,
      runTask,
      startWorkflow,
      resetTaskFailures: (taskId) => {
        ensureWorkflow(projectId).failureCounts.delete(taskId)
      }
    }
    const created = await applyBotAction(ctx, { projectId, message, action, note })
    store.markBotMessageActed(messageId)
    return created
  }

  function listMessages(projectId: string, limit?: number): BotMessage[] {
    return store.listBotMessages(projectId, limit)
  }

  function resolveWorkflowState(projectId: string): {
    state: BotWorkflowState
    activeTaskId: string | null
  } {
    const state = store.ensureBotState(projectId)
    if (state.paused) {
      return { state: 'paused', activeTaskId: null }
    }
    const wf = workflows.get(projectId)
    if (wf?.running) {
      return { state: 'running', activeTaskId: wf.activeTaskId }
    }
    if (wf?.planning) {
      return { state: 'planning', activeTaskId: null }
    }
    if (wf?.waiting || hasOpenHumanItems(store, projectId)) {
      return { state: 'waiting', activeTaskId: null }
    }
    return { state: 'idle', activeTaskId: null }
  }

  function status(projectId: string): BotStatus {
    const { state, activeTaskId } = resolveWorkflowState(projectId)
    const last = store.getLatestBotMessage(projectId)
    return {
      projectId,
      state,
      activeTaskId,
      pendingPlanPreviewToken: store.getBotState(projectId)?.pendingPlanToken ?? null,
      lastMessageId: last?.id ?? null
    }
  }

  async function pause(projectId: string): Promise<BotStatus> {
    pauseProject(projectId)
    return status(projectId)
  }

  function runDueChecks(projectId: string): OkrDueCheckResult {
    return okr.runDueChecks(projectId)
  }

  function runDueChecksForAllProjects(): OkrDueCheckResult[] {
    const results: OkrDueCheckResult[] = []
    for (const project of store.listProjects()) {
      // 该项目的执行循环正在推进时跳过，避免周报 / 复盘与执行互相交错
      if (workflows.get(project.id)?.running) continue
      try {
        results.push(okr.runDueChecks(project.id))
      } catch (err) {
        // 定时检查出错只记录，不抛出，更不能拖垮整个 utility 进程
        const msg = err instanceof Error ? err.message : String(err)
        console.error(`[okr] 项目 ${project.id} 周期检查失败: ${msg}`)
      }
    }
    return results
  }

  return { send, act, listMessages, status, pause, runDueChecks, runDueChecksForAllProjects }
}

export type BotRuntime = ReturnType<typeof createBotRuntime>
