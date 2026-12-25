/**
 * 计划卡片显示状态映射（UX-01 / UX-02）。
 *
 * 唯一依据是宿主回执 state（plan_confirmations / plan_previews），不是消息的 actedAt：
 * 提交后响应丢失、另一个窗口已经确认、旧消息留下 actedAt 却找不到确认记录，都要能如实显示。
 */
import type { PlanPreviewState } from '@shared/contracts'

export type PlanCardStatus =
  | 'loading'
  | 'pending'
  | 'confirming'
  | 'confirmed'
  | 'partial'
  | 'empty'
  | 'failed'
  | 'expired'
  | 'superseded'
  | 'cancelled'
  | 'missing'

export interface PlanCardDescription {
  status: PlanCardStatus
  label: string
  detail: string
  /** 可再次调用 confirm_plan（待确认或被拒绝后补齐条件重试） */
  canConfirm: boolean
  /** 显示「基于原需求重新生成」入口 */
  canRegenerate: boolean
  /** 被替代时显示「打开新版」 */
  canOpenNew: boolean
  /** 已创建任务但调度失败：只重试调度 */
  canRetryDispatch: boolean
  /** 是否显示有效期（待确认/确认中/失败可重试） */
  showExpiry: boolean
  /** 调度状态与创建结果分开呈现 */
  dispatch: 'none' | 'pending' | 'scheduled' | 'failed'
  dispatchError: string | null
}

export function describePlanCard(
  state: PlanPreviewState | null,
  acting = false
): PlanCardDescription {
  if (!state) {
    return {
      status: 'loading',
      label: '读取确认结果…',
      detail: '正在向宿主读取计划确认记录与预览状态。',
      canConfirm: false,
      canRegenerate: false,
      canOpenNew: false,
      canRetryDispatch: false,
      showExpiry: false,
      dispatch: 'none',
      dispatchError: null
    }
  }

  if (state.confirmation) {
    const confirmation = state.confirmation
    const dispatch: PlanCardDescription['dispatch'] = confirmation.dispatch?.status ?? 'none'
    const dispatchError = confirmation.dispatch?.error ?? null
    const base = {
      canConfirm: false,
      canRegenerate: false,
      canOpenNew: false,
      canRetryDispatch: dispatch === 'failed',
      showExpiry: false,
      dispatch,
      dispatchError
    }
    if (confirmation.outcome === 'empty') {
      return {
        ...base,
        status: 'empty',
        label: '未创建任务',
        detail:
          confirmation.skipped.length > 0
            ? `本次确认没有创建任务：${confirmation.skipped.length} 项被跳过，未派工。`
            : '本次确认没有创建任务，未派工。'
      }
    }
    if (confirmation.outcome === 'partial') {
      // 管家自动确认（V1.5 计划自动确认 §2.4）：confirmedBy 缺失的旧记录不猜，按 CEO 确认口径显示
      if (confirmation.confirmedBy === 'manager') {
        return {
          ...base,
          status: 'partial',
          label: '已自动确认（部分创建）',
          detail: `管家已自动确认，创建 ${confirmation.createdTaskIds.length} 项任务，跳过 ${confirmation.skipped.length} 项。`
        }
      }
      return {
        ...base,
        status: 'partial',
        label: '部分创建',
        detail: `已创建 ${confirmation.createdTaskIds.length} 项任务，跳过 ${confirmation.skipped.length} 项。`
      }
    }
    if (confirmation.confirmedBy === 'manager') {
      return {
        ...base,
        status: 'confirmed',
        label: '已自动确认',
        detail: `管家已自动确认，创建 ${confirmation.createdTaskIds.length} 项任务。可随时在任务卡上查看进度或取消。`
      }
    }
    return {
      ...base,
      status: 'confirmed',
      label: '已确认',
      detail: `已提交确认记录，创建 ${confirmation.createdTaskIds.length} 项任务。`
    }
  }

  if (state.status === 'pending') {
    if (acting) {
      return {
        status: 'confirming',
        label: '确认中',
        detail: '已提交确认，正在核对宿主结果…',
        canConfirm: false,
        canRegenerate: false,
        canOpenNew: false,
        canRetryDispatch: false,
        showExpiry: true,
        dispatch: 'none',
        dispatchError: null
      }
    }
    if (state.lastFailure) {
      return {
        status: 'failed',
        label: '确认失败',
        detail:
          state.lastFailure.issues[0]?.reason ??
          '确认被拒绝，事务已回滚，没有创建任务。补齐条件后可重试。',
        canConfirm: true,
        canRegenerate: true,
        canOpenNew: false,
        canRetryDispatch: false,
        showExpiry: true,
        dispatch: 'none',
        dispatchError: null
      }
    }
    return {
      status: 'pending',
      label: '待确认',
      detail: '有效且校验通过的预览；确认前请核对目标、任务、输入与费用。',
      canConfirm: true,
      canRegenerate: true,
      canOpenNew: false,
      canRetryDispatch: false,
      showExpiry: true,
      dispatch: 'none',
      dispatchError: null
    }
  }

  const terminal = {
    canConfirm: false,
    canRegenerate: true,
    canOpenNew: false,
    canRetryDispatch: false,
    showExpiry: false,
    dispatch: 'none' as const,
    dispatchError: null
  }
  if (state.status === 'expired') {
    return {
      ...terminal,
      status: 'expired',
      label: '已过期',
      detail: '预览已过有效期，旧令牌不能确认；请基于原需求重新生成计划。'
    }
  }
  if (state.status === 'cancelled') {
    return {
      ...terminal,
      status: 'cancelled',
      label: '已取消',
      detail: '预览已被取消，不能确认；如需继续请基于原需求重新生成计划。'
    }
  }
  if (state.status === 'superseded') {
    return {
      ...terminal,
      status: 'superseded',
      label: '已被替代',
      canOpenNew: Boolean(state.supersededBy),
      detail: state.supersededBy
        ? '已有更新的计划版本；旧卡片不能确认，请打开新版。'
        : '已有更新的计划版本；旧卡片不能确认，请基于原需求重新生成。'
    }
  }
  if (state.status === 'missing') {
    return {
      ...terminal,
      status: 'missing',
      label: '缺少可验证快照',
      detail: '历史计划卡片没有可验证的持久化快照，不能直接确认；请基于原需求重新生成，不会自动确认。'
    }
  }
  return {
    ...terminal,
    status: 'confirmed',
    label: '已确认',
    detail: '已有确认记录。'
  }
}

/** 计划有效期的可读展示；无到期时间时返回 null。 */
export function formatPlanExpiry(iso: string | null | undefined): string | null {
  if (!iso) return null
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  return date.toLocaleString('zh-CN', { hour12: false })
}
