/**
 * OPT-4C（二）：只读巡检建议（Look-around Suggestions）。
 *
 * 严格只读：
 * - 绝不创建任务、绝不修改数据库、绝不发起外发动作（遵守 autoCreateLightweightTasks = false 纪律）；
 * - 仅汇总当前项目中待验收、失败、阻塞、待审批与未回答成员提问，给出下一步建议清单。
 */
import type { AdeStore } from '../db/store'

export type LookAroundCategory =
  | 'pending_approval'
  | 'failed_task'
  | 'blocked_task'
  | 'review_task'
  | 'open_member_question'

export type LookAroundPriority = 'high' | 'medium' | 'low'

export interface LookAroundSuggestion {
  id: string
  category: LookAroundCategory
  priority: LookAroundPriority
  title: string
  detail: string
  suggestedNextStep: string
  taskId: string | null
  approvalId: string | null
}

export interface LookAroundReport {
  projectId: string
  generatedAt: string
  readOnly: true
  suggestions: LookAroundSuggestion[]
}

export function runReadOnlyLookAround(
  store: AdeStore,
  projectId: string,
  nowMs: number = Date.now()
): LookAroundReport {
  if (!store.getProject(projectId)) {
    throw new Error(`项目不存在：${projectId}`)
  }

  const suggestions: LookAroundSuggestion[] = []

  // 1. 待审批事项
  const approvals = store.listApprovals(projectId).filter((a) => a.status === 'pending')
  for (const approval of approvals) {
    suggestions.push({
      id: `approval:${approval.id}`,
      category: 'pending_approval',
      priority: 'high',
      title: `待确认审批：${approval.title}`,
      detail: approval.detail?.trim() || '等待 CEO 裁决后才能继续推进',
      suggestedNextStep: '前往待处理抽屉或项目群确认或拒绝该审批',
      taskId: approval.taskId ?? null,
      approvalId: approval.id
    })
  }

  // 2. 失败 / 阻塞 / 待验收任务
  const tasks = store.listTasks(projectId)
  for (const task of tasks) {
    if (task.status === 'failed') {
      suggestions.push({
        id: `failed:${task.id}`,
        category: 'failed_task',
        priority: 'high',
        title: `任务失败：${task.title}`,
        detail: task.errorMessage?.trim() || '执行失败，需要检查原因后重试或改派',
        suggestedNextStep: '核查失败原因并决定重试、换引擎或改派成员',
        taskId: task.id,
        approvalId: null
      })
    } else if (task.status === 'needs_you' || (task.blockedReason?.trim() && task.status !== 'done' && task.status !== 'cancelled')) {
      suggestions.push({
        id: `blocked:${task.id}`,
        category: 'blocked_task',
        priority: 'high',
        title: `任务阻塞：${task.title}`,
        detail: task.blockedReason?.trim() || '当前等待人工介入或外部条件满足',
        suggestedNextStep: '补充缺失条件或解除阻塞原因',
        taskId: task.id,
        approvalId: null
      })
    } else if (task.status === 'review') {
      suggestions.push({
        id: `review:${task.id}`,
        category: 'review_task',
        priority: 'medium',
        title: `待验收交付：${task.title}`,
        detail: task.outputSummary?.trim() || '已提交候选交付，等待质检签收',
        suggestedNextStep: '查阅交付产物并验收通过或给出退回意见',
        taskId: task.id,
        approvalId: null
      })
    }
  }

  // 3. 未回答的成员提问
  try {
    const openQuestions = store.db
      .prepare(
        `SELECT id, task_id, question FROM member_questions
          WHERE project_id = ? AND status = 'open'
          ORDER BY created_at ASC LIMIT 20`
      )
      .all(projectId) as Array<{ id: string; task_id: string | null; question: string }>
    for (const q of openQuestions) {
      suggestions.push({
        id: `question:${q.id}`,
        category: 'open_member_question',
        priority: 'medium',
        title: '成员有待回答提问',
        detail: q.question.slice(0, 160),
        suggestedNextStep: '由管家或 CEO 回复该问题以继续推进任务',
        taskId: q.task_id ?? null,
        approvalId: null
      })
    }
  } catch {
    // 兼容不含 member_questions 的旧库场景
  }

  const order: Record<LookAroundPriority, number> = { high: 0, medium: 1, low: 2 }
  suggestions.sort((a, b) => order[a.priority] - order[b.priority])

  return {
    projectId,
    generatedAt: new Date(nowMs).toISOString(),
    readOnly: true,
    suggestions
  }
}
