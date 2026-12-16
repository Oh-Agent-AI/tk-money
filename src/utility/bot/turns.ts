import type { BotMessage, PlanPreview, PlanPreviewSource, RuntimeBinding } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { runtimeDisplayName, type InterpretResult } from './conversation'
import { appendBotMessage, appendBotText, resumeAction } from './messages'
import { buildStatusReport } from './report'

// ==================== 一条消息的处理（spec §6.2） ====================
//
// 意图只来自主 Agent。模型判断完以后，代码按项目当时的状态限制动作：
// 暂停中、执行中、制定计划中不下新目标，其余意图照常处理。
// 依赖通过 TurnHandlerDeps 注入，方便测试。

export interface TurnHandlerDeps {
  store: AdeStore
  /** 项目此刻是否暂停 */
  isPaused: (projectId: string) => boolean
  /** 项目此刻是否正忙（执行中或制定计划中）；忙时返回给 CEO 看的原因，不忙返回 null */
  busyReason: (projectId: string) => string | null
  /** 把计划预览落成带确认按钮的计划卡片 */
  postPlanCard: (
    projectId: string,
    preview: PlanPreview,
    generatedBy?: string | null
  ) => BotMessage
  pauseProject: (projectId: string) => BotMessage
  resumeProject: (projectId: string) => BotMessage
  /** 下目标：先回“正在制定计划”，计划出来后再发计划卡片 */
  startGoalPlan: (
    projectId: string,
    goalText: string,
    binding: RuntimeBinding,
    options?: GoalPlanOptions
  ) => BotMessage[]
}

/**
 * 显式规划选项（FIX-04.2）：只由明确的调用参数传入，不做自然语言关键词猜测。
 * learningRequired=true 表示本轮必须基于已确认复盘规划并提交结构化 learning。
 */
export interface GoalPlanOptions {
  learningRequired?: boolean
  /** 预览来源（INT-14）：基于已确认复盘/目标入口重新规划时标为 goal */
  source?: PlanPreviewSource
}

export function handleInterpreted(
  deps: TurnHandlerDeps,
  projectId: string,
  text: string,
  interpreted: InterpretResult,
  binding: RuntimeBinding,
  planOptions?: GoalPlanOptions
): BotMessage[] {
  const { store } = deps
  // 状态在模型返回之后才读：一次调用最长 45 秒，期间项目可能已经暂停或开始执行
  const paused = deps.isPaused(projectId)

  if (interpreted.intent === 'goal') {
    if (paused) {
      return [
        appendBotText(
          store,
          projectId,
          '项目已暂停，暂不执行新目标。需要继续时点击「恢复执行」。',
          [resumeAction()]
        )
      ]
    }
    const busyReason = deps.busyReason(projectId)
    if (busyReason) {
      return [appendBotText(store, projectId, busyReason)]
    }
    return deps.startGoalPlan(projectId, interpreted.goalText ?? text, binding, planOptions)
  }

  switch (interpreted.intent) {
    case 'chat': {
      const generatedBy = runtimeDisplayName(
        binding.runtimeId,
        interpreted.modelUsed ?? binding.modelOverride
      )
      return [
        appendBotMessage(store, {
          projectId,
          kind: 'text',
          // 调用方已保证闲聊意图带回复内容
          text: interpreted.reply ?? '',
          generatedBy
        })
      ]
    }
    // 问进展出确定性报告，数字才可靠（spec §6.1）
    case 'status_question':
      return [buildStatusReport(store, projectId)]
    case 'control': {
      if (interpreted.control === 'pause') {
        return paused
          ? [
              appendBotText(
                store,
                projectId,
                '项目已经是暂停状态。需要继续时点击「恢复执行」。',
                [resumeAction()]
              )
            ]
          : [deps.pauseProject(projectId)]
      }
      // 没暂停时说「继续」不会谎称已恢复
      return paused
        ? [deps.resumeProject(projectId)]
        : [appendBotText(store, projectId, '项目没有暂停，不需要恢复。')]
    }
  }
}
