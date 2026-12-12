import type { BotAction, BotMessage, Task } from '../../shared/contracts'
import { confirmPlan } from '../coordinator/planner'
import type { AdeStore } from '../db/store'
import type { GuardrailEngine } from '../guardrails/guardrail-engine'
import { approveRetroById, createObjectiveFromDraft, rejectRetroById } from '../okr/service'
import { appendBotText, appendNeedsYou, openTaskAction } from './messages'
import type { BotTaskRunner } from './workflow'

export interface BotActionContext {
  store: AdeStore
  guardrails: GuardrailEngine
  dataDir: string
  runTask: BotTaskRunner
  startWorkflow: (projectId: string) => void
  resetTaskFailures: (taskId: string) => void
}

export interface BotActionRequest {
  projectId: string
  message: BotMessage
  action: BotAction
  note?: string
}

function getTaskOrThrow(store: AdeStore, taskId: string | null): Task {
  const task = taskId ? store.getTask(taskId) : null
  if (!task) {
    throw new Error('任务不存在或已被删除，无法处理该操作')
  }
  return task
}

function cancelTaskBranch(ctx: BotActionContext, rootTaskId: string, note?: string): string[] {
  const project = ctx.store.getTask(rootTaskId)?.projectId ?? ''
  const allTasks = project ? ctx.store.listTasks(project) : []
  const childrenByParent = new Map<string, string[]>()
  for (const task of allTasks) {
    if (!task.parentTaskId) continue
    const siblings = childrenByParent.get(task.parentTaskId) ?? []
    siblings.push(task.id)
    childrenByParent.set(task.parentTaskId, siblings)
  }

  const cancelled: string[] = []
  const queue = [rootTaskId]
  const visited = new Set<string>()
  while (queue.length > 0) {
    const taskId = queue.shift()!
    if (visited.has(taskId)) continue
    visited.add(taskId)

    const task = ctx.store.getTask(taskId)
    if (task && task.status !== 'cancelled' && task.status !== 'done') {
      ctx.store.transitionTask({
        taskId: task.id,
        toStatus: 'cancelled',
        actor: 'bot',
        reason: `CEO 指示取消${note ? `：${note}` : ''}`
      })
      cancelled.push(task.id)
    }
    for (const childId of childrenByParent.get(taskId) ?? []) {
      queue.push(childId)
    }
  }
  return cancelled
}

export async function applyBotAction(
  ctx: BotActionContext,
  request: BotActionRequest
): Promise<BotMessage[]> {
  const { projectId, message, action, note } = request
  const { store } = ctx

  switch (action.type) {
    case 'confirm_plan': {
      const token = message.plan?.previewToken
      if (!token) {
        throw new Error('该消息不包含计划预览，无法确认执行')
      }
      const warnings: string[] = []
      try {
        warnings.push(...confirmPlan(store, { previewToken: token, projectId, actor: 'ceo' }).warnings)
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        store.setBotPendingPlanToken(projectId, null)
        return [
          appendNeedsYou(store, projectId, {
            text: `计划已过期或无法确认（${errMsg}）。请重新发一次目标，我会重新制定计划。`
          })
        ]
      }
      store.setBotPendingPlanToken(projectId, null)
      const created = [
        appendBotText(
          store,
          projectId,
          '计划已确认，开始派发任务。执行过程中需要你决策时我会提醒你。'
        )
      ]
      // 计划附带了 OKR 草案且当前没有进行中的周期：确认计划即锁定本周期目标
      const draft = message.plan?.okrDraft ?? null
      if (draft && draft.keyResults.length > 0 && !store.getActiveObjective(projectId)) {
        try {
          const objective = createObjectiveFromDraft(store, projectId, draft, 'bot_draft')
          created.push(
            appendBotText(
              store,
              projectId,
              `本周期目标已锁定：「${objective.title}」，共 ${draft.keyResults.length} 条关键结果。我会按周对照关键结果汇报进展，周期结束时给出评分和复盘。`
            )
          )
        } catch (err) {
          // 草案落库失败不能挡住已确认的执行，只如实说明
          const errMsg = err instanceof Error ? err.message : String(err)
          created.push(appendBotText(store, projectId, `本周期目标未能创建：${errMsg}`))
        }
      }
      // 确认时会按账号最新阶段复核，被拦截或被改写的任务必须说出来，不能让计划悄悄少做
      if (warnings.length > 0) {
        created.push(
          appendBotText(
            store,
            projectId,
            `确认时按账号当前阶段做了调整：\n${warnings.map((w) => `- ${w}`).join('\n')}`
          )
        )
      }
      ctx.startWorkflow(projectId)
      return created
    }

    case 'rerun_task': {
      const task = getTaskOrThrow(store, action.taskId)
      store.transitionTask({
        taskId: task.id,
        toStatus: 'todo',
        actor: 'bot',
        reason: `CEO 指示重跑${note ? `：${note}` : ''}`
      })
      ctx.resetTaskFailures(task.id)
      ctx.startWorkflow(projectId)
      return []
    }

    case 'cancel_task': {
      const task = getTaskOrThrow(store, action.taskId)
      cancelTaskBranch(ctx, task.id, note)
      ctx.startWorkflow(projectId)
      return []
    }

    case 'approve_publish':
    case 'reject_publish': {
      const approval = action.approvalId ? store.getApproval(action.approvalId) : null
      if (!approval) {
        throw new Error('审批单不存在或已被删除，无法处理')
      }
      const approved = action.type === 'approve_publish'
      store.resolveApproval(approval.id, approved ? 'approved' : 'rejected', note)
      const taskId = approval.taskId ?? action.taskId
      const text = approved
        ? '发布审批已通过。请在账号浏览器中完成平台发布，然后回到任务卡登记平台内容 ID，我会继续跟进。'
        : `发布审批已驳回${note ? `：${note}` : ''}。任务保留在看板，可调整后重新发起审批。`
      return [appendBotText(store, projectId, text, taskId ? [openTaskAction(taskId)] : undefined)]
    }

    case 'resume': {
      store.setBotPaused(projectId, false)
      const confirmation = appendBotText(store, projectId, '已恢复执行，继续推进任务。')
      ctx.startWorkflow(projectId)
      return [confirmation]
    }

    case 'approve_retro': {
      const retroId = message.retrospectiveId
      if (!retroId) {
        throw new Error('该消息不包含复盘报告，无法确认')
      }
      const retro = approveRetroById(store, retroId, note ?? null)
      const lessonCount = retro.report.lessons?.length ?? 0
      return [
        appendBotText(
          store,
          projectId,
          `复盘已确认，${lessonCount} 条经验已写入项目记忆，后续规划会参考这些经验。下一周期草案已随复盘生成，可在「目标」面板里查看并采用。`
        )
      ]
    }

    case 'reject_retro': {
      const retroId = message.retrospectiveId
      if (!retroId) {
        throw new Error('该消息不包含复盘报告，无法退回')
      }
      const retro = rejectRetroById(store, retroId, note ?? null)
      return [
        appendBotText(
          store,
          projectId,
          `已记录你的意见${retro.reviewNote ? `：${retro.reviewNote}` : ''}。可在「目标」面板里对已结束的周期重新生成复盘，我会按新的口径重新评分。`
        )
      ]
    }

    case 'open_task': {
      throw new Error('open_task 由界面本地处理，不会到达后端')
    }

    default: {
      throw new Error(`未知的操作类型: ${String(action.type)}`)
    }
  }
}
