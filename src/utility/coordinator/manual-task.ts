/**
 * 手工创建任务（TK-Money V1.3 · INT-13 的第四个入口）。
 *
 * 与模型提案走同一份规则：新任务必须显式声明 execution（交由人工处理的选 human），
 * 账号 / SKU 归属、阶段与平台能力、执行契约、输入与输出都由宿主校验；不通过时不写入任何任务。
 * 手工创建没有 CEO 原文，不能新增浏览器来源授权；来源只认当前项目中已登记且有效的结构化授权。
 */
import type { CreateTaskInput, SkillMeta, Task, TaskType } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { defaultTaskTypeForRole } from '../db/tasks'
import { PlanInputError } from './plan-errors'
import { projectPlanScope } from './manager-plan-preview'
import { formatPlanIssues, validatePlanItem } from './plan-validation'

const MANUAL_TASK_KEY = '手工任务'

export function createManualTask(
  store: AdeStore,
  input: CreateTaskInput,
  options: { skills?: readonly SkillMeta[] } = {}
): Task {
  const taskType: TaskType = input.taskType ?? defaultTaskTypeForRole(input.agentRole)
  const validated = validatePlanItem(
    {
      store,
      projectId: input.projectId,
      stage: 'proposal',
      scope: projectPlanScope({
        ...(options.skills ? { skills: options.skills } : {})
      })
    },
    {
      key: MANUAL_TASK_KEY,
      title: input.title ?? '',
      taskType,
      agentRole: input.agentRole,
      assigneeMemberId: input.assigneeMemberId,
      accountTrackId: input.accountTrackId ?? null,
      skuId: input.skuId ?? null,
      skills: input.skills ?? [],
      estimatedCostUsd: input.estimatedCostUsd ?? 0,
      // 发布任务由人自己在界面创建，即视为确认需要人工发布
      requiresHumanConfirm: taskType === 'publish',
      execution: input.execution ?? undefined
    }
  )
  if (!validated.item) {
    throw new PlanInputError(
      validated.issues[0].code,
      formatPlanIssues(validated.issues),
      validated.issues
    )
  }
  const { item } = validated
  return store.createTask({
    ...input,
    taskType,
    accountTrackId: item.accountTrackId,
    skuId: item.skuId,
    skills: item.skills,
    estimatedCostUsd: input.estimatedCostUsd == null ? undefined : item.estimatedCostUsd,
    execution: item.execution
  })
}
