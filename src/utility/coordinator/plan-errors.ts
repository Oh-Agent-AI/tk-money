/** 计划入口拒绝输入时使用的错误：message 保留机器可读错误码，issues 保留每个字段的问题。 */
import { formatPlanIssues, type PlanIssue } from './plan-validation'

export class PlanInputError extends Error {
  /** 字段级问题：错误码、任务键、字段路径、原因、修复建议、是否可重试 */
  readonly issues: readonly PlanIssue[]
  constructor(
    readonly code: string,
    message: string,
    issues: readonly PlanIssue[] = []
  ) {
    super(`${code}: ${message}`)
    this.name = 'PlanInputError'
    this.issues = issues
  }
}

/** 确认阶段整单拒绝：预览后状态变化导致计划不再成立，要求重新确认。 */
export class PlanConfirmError extends Error {
  constructor(readonly issues: readonly PlanIssue[]) {
    super(`计划确认被拒绝：${formatPlanIssues(issues)}`)
    this.name = 'PlanConfirmError'
  }
}
