import type { BotMessage, BotProfile, PlanPreview, RuntimeBinding } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import {
  buildBuiltinChatReply,
  runtimeDisplayName,
  type InterpretResult
} from './conversation'
import { classifyControl, type BotIntent } from './intent'
import { appendBotMessage, appendBotText } from './messages'
import { buildStatusReport } from './report'

// ==================== 一条消息的意图处理（spec §6.2） ====================
//
// 内置规则与外部 Agent 给出的意图最终都走这里：chat 回文本、问进展出确定性报告、
// 控制映射到暂停 / 恢复、下目标走向计划路径。依赖通过 TurnHandlerDeps 注入，方便测试。

export interface TurnHandlerDeps {
  store: AdeStore
  /** 内置规则的意图分类（可注入替换） */
  classify: (text: string) => BotIntent
  /** 用规则计划器出计划预览（内置规则 / 回退路径） */
  buildRulePlan: (projectId: string, goalText: string) => PlanPreview
  /** 把计划预览落成带确认按钮的计划卡片 */
  postPlanCard: (projectId: string, preview: PlanPreview, generatedBy?: string | null) => BotMessage
  /** 控制类意图：暂停 / 恢复 */
  pauseProject: (projectId: string) => BotMessage
  resumeProject: (projectId: string) => BotMessage
  /** 下目标：出计划（绑定外部 Agent 时先回“正在制定计划”，异步出计划） */
  startGoalPlan: (projectId: string, goalText: string, binding: RuntimeBinding) => BotMessage[]
}

/** 内置规则处理一条消息：闲聊 / 问进展 / 暂停继续 / 下目标（规则计划器） */
export function handleWithBuiltinRules(
  deps: TurnHandlerDeps,
  projectId: string,
  text: string,
  profile: BotProfile
): BotMessage[] {
  switch (deps.classify(text)) {
    case 'chat':
      return [appendBotText(deps.store, projectId, buildBuiltinChatReply(profile.name, text))]
    case 'status_question':
      return [buildStatusReport(deps.store, projectId)]
    case 'control':
      return [
        classifyControl(text) === 'pause'
          ? deps.pauseProject(projectId)
          : deps.resumeProject(projectId)
      ]
    case 'goal':
      return [deps.postPlanCard(projectId, deps.buildRulePlan(projectId, text))]
  }
}

/** 按模型给出的意图处理；只有 chat 使用模型回复，其余意图保持系统行为（spec §6.5） */
export function handleInterpreted(
  deps: TurnHandlerDeps,
  projectId: string,
  text: string,
  interpreted: InterpretResult,
  binding: RuntimeBinding,
  profile: BotProfile
): BotMessage[] {
  switch (interpreted.intent) {
    case 'chat': {
      const generatedBy = runtimeDisplayName(
        binding.runtimeId,
        interpreted.modelUsed ?? binding.modelOverride
      )
      // 模型没给出有效回复时，用内置闲聊文案兜底，仍然带上归属标注
      const modelReply = interpreted.reply?.trim() ? interpreted.reply : null
      const replyText = modelReply ?? buildBuiltinChatReply(profile.name, text)
      return [appendBotMessage(deps.store, { projectId, kind: 'text', text: replyText, generatedBy })]
    }
    // 问进展仍出确定性报告，数字才可靠（spec §6.2）
    case 'status_question':
      return [buildStatusReport(deps.store, projectId)]
    case 'control':
      return [
        interpreted.control === 'pause'
          ? deps.pauseProject(projectId)
          : deps.resumeProject(projectId)
      ]
    case 'goal':
      return deps.startGoalPlan(projectId, interpreted.goalText ?? text, binding)
  }
}
