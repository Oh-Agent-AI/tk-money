/**
 * 项目设置 → Manager 的纯规则与界面辅助（INT-11B / INT-16 UI）。
 *
 * 只做草稿形状、差异说明与表单组装；授权/计费规则仍以宿主 shared/cost-authorization.ts、
 * shared/manager-contracts.ts 为准，界面不另写一套判断。
 */
import type { BotAction, BotMessage, RuntimeInfo, RuntimeProviderId, AgentRole } from '@shared/contracts'
import type {
  ManagerCostSpendView,
  ManagerEventType,
  ManagerManualEventView,
  ManagerPolicy,
  ManagerRuntimeBindingView,
  ManagerSettingsPatch,
  ManagerSettingsState,
  ManagerSettingsView
} from '@shared/manager-contracts'
import type {
  ConfirmCostAuthorizationInput,
  CostAuthorization,
  CostBillingMode
} from '@shared/cost-authorization'
import { RUNTIME_SHORT_NAME } from '../components/chat/agent-switcher-helpers'

export const AUTO_POLICY_KEYS = [
  'autoDispatchApprovedTasks',
  'autoReprioritizePendingTasks',
  'autoReviewInternalDeliveries',
  'autoRecoverFailedTasks',
  'autoTeamMemberLifecycle',
  'autoConfirmPlan',
  'autoReassignTasks',
  'autoCancelTasks',
  'autoWriteMemory'
] as const
export type AutoPolicyKey = (typeof AUTO_POLICY_KEYS)[number]

export const MANAGER_ENABLE_META = {
  label: '启用 Manager',
  impact:
    '默认开启。开启后，本项目的对话与后台事件走 Manager 回合；自动动作（派发、重排、复审、恢复、组队、改派任务、取消任务）默认可用，可在下方逐项关闭。关闭后回到原有对话意图路径。启用本身不授权任何花费：模型调用以费用授权为准；对外发布、实际扣费、预算变更与主要目标变更永远不会自动执行。'
} as const

export const MANAGER_POLICY_META: Record<AutoPolicyKey, { label: string; impact: string }> = {
  autoDispatchApprovedTasks: {
    label: '自动派发已批准任务',
    impact:
      '默认开启。仅限已确认计划中、依赖已满足且可自动执行的待办任务。Manager 只请求唤醒调度器，不等于指定任务已经启动。'
  },
  autoReprioritizePendingTasks: {
    label: '自动调整优先级',
    impact: '默认开启。只作用于可调整的待办项（未启动任务），不会修改正在运行、待验收或已完成的任务。'
  },
  autoReviewInternalDeliveries: {
    label: '自动验收内部交付',
    impact: '默认开启。按验收契约检查版本与证据后自动验收内部交付；对外发布仍需单独审批，不在自动范围内。'
  },
  autoRecoverFailedTasks: {
    label: '自动恢复失败任务',
    impact:
      '默认开启。允许 Manager 按原执行契约重试失败任务（受最大恢复次数限制）；重规划需要新的执行契约并交给 CEO 确认。'
  },
  autoTeamMemberLifecycle: {
    label: '允许 Manager 自动组队',
    impact:
      '默认开启。Manager 可以邀请或复用成员（team_member_invite）、停用成员（team_member_deactivate）。邀请仍受 Manager 是否启用、Runtime 是否可用与预算门禁约束，不会自动启动推理、不分配浏览器。关闭后由你手动增员。'
  },
  autoConfirmPlan: {
    label: '允许 Manager 自动确认计划',
    impact:
      '默认开启。管家提交的计划立即确认并开始执行；带新周期目标的计划仍等你确认。已创建的任务可随时在任务卡上查看进度或取消；发布任务仍停在发布审批。'
  },
  autoReassignTasks: {
    label: '允许 Manager 改派任务',
    impact:
      '默认开启。Manager 可以把任务改派给其他成员：待办任务直接换归属；进行中的任务会先登记改派、再停止原执行，停止确认后由新成员接手。停止未确认时任务进入「需要你处理」。关闭时由你在任务卡上手动指派。'
  },
  autoCancelTasks: {
    label: '允许 Manager 取消任务',
    impact:
      '默认开启。Manager 可以取消任务：进行中的任务先停止原执行，停止确认后才取消。取消必需质检或发布类任务时会在回复里标出。关闭时由你手动取消。'
  },
  autoWriteMemory: {
    label: '允许管家直接写入项目记忆',
    impact:
      '默认开启。管家提交的记忆立即写入项目记忆并进入之后的对话，来源标为管家记录，你可以修改或删除。关闭后退回为只发一条待办消息。'
  }
}

export const MANAGER_LIMIT_META = {
  maxRecoveryAttempts: {
    label: '最大恢复次数',
    impact: '跨回合累计的自动恢复次数上限；0 表示不可自动增加。已用次数来自持久账本。'
  },
  maxAdditionalTasks: {
    label: '最大新增任务数',
    impact: '计划补丁可累计新增的任务数上限；0 表示不可自动增加。'
  },
  maxConcurrentTaskRuns: {
    label: '并发任务上限',
    impact: '同时执行的正式任务数；1 表示逐个执行。范围 1–8，超出按边界执行。'
  }
} as const

/** 蜂群调度包 B：并发上限的界面读取规则与宿主一致（缺键/非有限数按默认 2，取整并夹到 1–8）。 */
export function effectiveMaxConcurrentTaskRuns(value: number | undefined): number {
  const fallback = 2
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const floored = Math.floor(value)
  if (floored < 1) return 1
  if (floored > 8) return 8
  return floored
}

/** 并发上限的量词与恢复/新增不同（没有 0 = 不可增加 的语义），单独给出展示文案；超出 1–8 按边界显示。 */
export function formatManagerConcurrency(value: number | string): string {
  const parsed = typeof value === 'string' ? parseManagerLimit(value) : value
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    return typeof value === 'string' ? `无效输入「${value}」` : '无效取值'
  }
  const effective = effectiveMaxConcurrentTaskRuns(parsed)
  if (parsed !== effective) return `按边界执行：${effective === 1 ? '逐个执行' : `同时执行 ${effective} 个`}`
  return effective === 1 ? '逐个执行' : `同时执行 ${effective} 个`
}

export interface ManagerSettingsDraft {
  enabled: boolean
  policy: Record<AutoPolicyKey, boolean>
  maxRecoveryAttempts: string
  maxAdditionalTasks: string
  maxConcurrentTaskRuns: string
}

export function managerDraftFromSettings(settings: ManagerSettingsState): ManagerSettingsDraft {
  return {
    enabled: settings.enabled,
    policy: {
      autoDispatchApprovedTasks: settings.policy.autoDispatchApprovedTasks,
      autoReprioritizePendingTasks: settings.policy.autoReprioritizePendingTasks,
      autoReviewInternalDeliveries: settings.policy.autoReviewInternalDeliveries,
      autoRecoverFailedTasks: settings.policy.autoRecoverFailedTasks,
      // 只防手写的旧快照缺这个可选键（宿主读取会补齐）：草稿按最严格取值兜底，避免出现 undefined
      autoTeamMemberLifecycle: settings.policy.autoTeamMemberLifecycle === true,
      // 计划自动确认的宿主默认是开启；草稿兜底取最严格值，与宿主读取规则分开
      autoConfirmPlan: settings.policy.autoConfirmPlan === true,
      // 任务级改派/取消（V1.5 运行控制）同理：旧快照缺键按最严格取值兜底
      autoReassignTasks: settings.policy.autoReassignTasks === true,
      autoCancelTasks: settings.policy.autoCancelTasks === true,
      // 管家写记忆（V1.5）同理：旧快照缺键按最严格取值兜底
      autoWriteMemory: settings.policy.autoWriteMemory === true
    },
    maxRecoveryAttempts: String(settings.policy.maxRecoveryAttempts),
    maxAdditionalTasks: String(settings.policy.maxAdditionalTasks),
    // 蜂群调度包 B：旧快照缺键按宿主读取口径显示产品默认 2
    maxConcurrentTaskRuns: String(effectiveMaxConcurrentTaskRuns(settings.policy.maxConcurrentTaskRuns))
  }
}

/** 数字输入草稿转数字：留空按 0（不可自动增加）；非法值原样交给宿主 zod 拒绝。 */
export function parseManagerLimit(text: string): number {
  const trimmed = text.trim()
  if (trimmed === '') return 0
  return Number(trimmed)
}

/** 保存前组装最小 patch：只发送与服务器快照不同的字段。 */
export function buildManagerSettingsPatch(
  settings: ManagerSettingsState,
  draft: ManagerSettingsDraft
): ManagerSettingsPatch {
  const patch: ManagerSettingsPatch = {}
  if (draft.enabled !== settings.enabled) patch.enabled = draft.enabled
  const policy: Partial<ManagerPolicy> = {}
  for (const key of AUTO_POLICY_KEYS) {
    // 手写的旧快照可能缺 autoTeamMemberLifecycle：两侧都按布尔比较，避免把缺省当修改
    if (draft.policy[key] !== (settings.policy[key] === true)) {
      policy[key] = draft.policy[key]
    }
  }
  const recovery = parseManagerLimit(draft.maxRecoveryAttempts)
  if (!Object.is(recovery, settings.policy.maxRecoveryAttempts)) policy.maxRecoveryAttempts = recovery
  const additional = parseManagerLimit(draft.maxAdditionalTasks)
  if (!Object.is(additional, settings.policy.maxAdditionalTasks)) policy.maxAdditionalTasks = additional
  // 蜂群调度包 B：与服务器快照比较用同一读取口径（缺键/越界先夹取），避免把等值当作修改；
  // 有限数按宿主规则取整并夹到 1–8，非有限数（非法输入）原样交给宿主 zod 拒绝
  const concurrencyRaw = parseManagerLimit(draft.maxConcurrentTaskRuns)
  const concurrency = Number.isFinite(concurrencyRaw)
    ? effectiveMaxConcurrentTaskRuns(concurrencyRaw)
    : concurrencyRaw
  if (!Object.is(concurrency, effectiveMaxConcurrentTaskRuns(settings.policy.maxConcurrentTaskRuns))) {
    policy.maxConcurrentTaskRuns = concurrency
  }
  if (Object.keys(policy).length > 0) patch.policy = policy
  return patch
}

export function isManagerDraftDirty(settings: ManagerSettingsState, draft: ManagerSettingsDraft): boolean {
  return Object.keys(buildManagerSettingsPatch(settings, draft)).length > 0
}

export function hasAutoManagerPermission(policy: ManagerPolicy): boolean {
  return AUTO_POLICY_KEYS.some((key) => policy[key])
}

export function formatManagerLimit(value: number | string): string {
  const parsed = typeof value === 'string' ? parseManagerLimit(value) : value
  if (!Number.isFinite(parsed) || parsed < 0 || !Number.isInteger(parsed)) {
    return typeof value === 'string' ? `无效输入「${value}」` : '无效取值'
  }
  return parsed === 0 ? '不可自动增加' : `最多 ${parsed}`
}

export interface ManagerImpactRow {
  field: string
  label: string
  before: string
  after: string
  impact: string
}

const onOff = (value: boolean): string => (value ? '开启' : '关闭')

/** 保存前/冲突时的字段差异与影响说明：权限范围逐项列出，预算影响另行给出。 */
export function describeManagerDraftChanges(
  settings: ManagerSettingsState,
  draft: ManagerSettingsDraft
): ManagerImpactRow[] {
  const rows: ManagerImpactRow[] = []
  if (draft.enabled !== settings.enabled) {
    rows.push({
      field: 'enabled',
      label: MANAGER_ENABLE_META.label,
      before: onOff(settings.enabled),
      after: onOff(draft.enabled),
      impact: MANAGER_ENABLE_META.impact
    })
  }
  for (const key of AUTO_POLICY_KEYS) {
    // 与 buildManagerSettingsPatch 同一比较口径：旧快照缺省的键按最严格取值比较
    if (draft.policy[key] !== (settings.policy[key] === true)) {
      rows.push({
        field: key,
        label: MANAGER_POLICY_META[key].label,
        before: onOff(settings.policy[key] === true),
        after: onOff(draft.policy[key]),
        impact: MANAGER_POLICY_META[key].impact
      })
    }
  }
  for (const key of ['maxRecoveryAttempts', 'maxAdditionalTasks'] as const) {
    const beforeValue = settings.policy[key]
    const afterValue = parseManagerLimit(draft[key])
    if (!Object.is(beforeValue, afterValue) || formatManagerLimit(beforeValue) !== formatManagerLimit(draft[key])) {
      rows.push({
        field: key,
        label: MANAGER_LIMIT_META[key].label,
        before: formatManagerLimit(beforeValue),
        after: formatManagerLimit(draft[key]),
        impact: MANAGER_LIMIT_META[key].impact
      })
    }
  }
  // 蜂群调度包 B：并发上限按宿主读取口径（缺键/越界夹取）比较
  {
    const beforeValue = effectiveMaxConcurrentTaskRuns(settings.policy.maxConcurrentTaskRuns)
    const afterRaw = parseManagerLimit(draft.maxConcurrentTaskRuns)
    const afterValue = Number.isFinite(afterRaw) ? effectiveMaxConcurrentTaskRuns(afterRaw) : afterRaw
    if (!Object.is(beforeValue, afterValue)) {
      rows.push({
        field: 'maxConcurrentTaskRuns',
        label: MANAGER_LIMIT_META.maxConcurrentTaskRuns.label,
        before: formatManagerConcurrency(beforeValue),
        after: formatManagerConcurrency(draft.maxConcurrentTaskRuns),
        impact: MANAGER_LIMIT_META.maxConcurrentTaskRuns.impact
      })
    }
  }
  return rows
}

export const COST_BILLING_MODE_LABEL: Record<CostBillingMode, string> = {
  free: '免费',
  subscription: '订阅',
  pay_as_you_go: '按量付费'
}

export const COST_BILLING_MODES_UI: readonly CostBillingMode[] = ['free', 'subscription', 'pay_as_you_go']

export const COST_BILLING_MODE_HINT: Record<CostBillingMode, string> = {
  free: '本地免费执行：只在明确确认所选运行时不产生外部扣费时记 0。',
  subscription: '使用已绑定的订阅额度：不得按免费计入实际支出，费用未知时保持未知。',
  pay_as_you_go: '调用前按可信单次上限预占额外支出额度，再发起调用；结果不明时保留待对账。'
}

export const COST_AUTHORIZATION_STATUS_LABEL: Record<CostAuthorization['status'], string> = {
  unconfirmed: '待确认',
  active: '已生效',
  revoked: '已撤销'
}

/**
 * 状态徽标文案（V1.5 费用默认放开）：默认授权是读取时计算的初始状态，
 * 不是 CEO 明确确认过的「已生效」，单独显示「默认授权」。
 */
export function costAuthorizationStatusLabel(auth: Pick<CostAuthorization, 'status' | 'origin'>): string {
  if (auth.status === 'active' && auth.origin === 'default') return '默认授权'
  return COST_AUTHORIZATION_STATUS_LABEL[auth.status]
}

export const MANAGER_MODE_LABEL: Record<ManagerMode, string> = {
  disabled: '未启用',
  enabled: '已启用',
  paused: '已暂停',
  revoked: '已撤销'
}

export const MANAGER_MODE_DETAIL: Record<ManagerMode, string> = {
  disabled: 'Manager 未启用：继续沿用旧版对话路径，不处理后台事件。',
  enabled: 'Manager 已启用：自动动作默认开启，可逐项关闭；对外发布、实际扣费、预算变更与主要目标变更永远不会自动执行。',
  paused: '已暂停：不领取新事件、不执行自动动作；CEO 对话仍然可用。',
  revoked: '自动管理权限已撤销：仅保留对话与提案，排队与重试的动作会按新权限重新核验。'
}

export type ManagerMode = 'disabled' | 'enabled' | 'paused' | 'revoked'

export function deriveManagerMode(
  settings: ManagerSettingsState | null | undefined,
  paused: boolean
): ManagerMode {
  if (!settings || !settings.enabled) return 'disabled'
  if (paused) return 'paused'
  if (!hasAutoManagerPermission(settings.policy)) return 'revoked'
  return 'enabled'
}

export function managerBudgetImpactText(auth: CostAuthorization): string {
  // 默认授权不是 CEO 的决定，不写成「已生效」；也不再断言「未确认计费方式时不会发出」（V1.5 默认放开后不成立）
  const flag =
    auth.status === 'active' && auth.origin === 'default'
      ? '当前费用授权：默认授权（不设金额上限）'
      : auth.status === 'active' && auth.billingMode
        ? `当前计费方式已生效：${COST_BILLING_MODE_LABEL[auth.billingMode]}`
        : `当前费用授权：${COST_AUTHORIZATION_STATUS_LABEL[auth.status]}`
  return (
    `预算影响：${flag}。开启自动动作只会增加 Manager 回合触发的模型调用，` +
    '每次调用仍逐次经过费用门禁；' +
    'Worker 的生产预算与费用预占走独立入口，不由此处授权。'
  )
}

// ==================== 费用授权草稿 ====================

export interface CostAuthorizationDraft {
  billingMode: CostBillingMode
  allowedRuntimeIds: string[]
  freeConfirmed: boolean
  extraSpendCapUsd: string
  perCallCapUsd: string
  perCallCapEvidenceRef: string
  subscriptionSource: string
  subscriptionDailyCallLimit: string
  note: string
}

export function costDraftFromAuthorization(auth: CostAuthorization): CostAuthorizationDraft {
  return {
    billingMode: auth.billingMode ?? 'free',
    allowedRuntimeIds: [...auth.allowedRuntimeIds],
    freeConfirmed: auth.status === 'active' && auth.billingMode === 'free',
    extraSpendCapUsd: auth.billingMode === 'pay_as_you_go' ? String(auth.extraSpendCapUsd) : '',
    perCallCapUsd: auth.perCallCap ? String(auth.perCallCap.amountUsd) : '',
    perCallCapEvidenceRef: auth.perCallCap?.evidenceRef ?? '',
    subscriptionSource: auth.subscription?.source ?? '',
    subscriptionDailyCallLimit:
      auth.subscription && auth.subscription.dailyCallLimit !== null
        ? String(auth.subscription.dailyCallLimit)
        : '',
    note: auth.note ?? ''
  }
}

function costDraftKey(draft: CostAuthorizationDraft): string {
  return JSON.stringify({
    billingMode: draft.billingMode,
    allowedRuntimeIds: [...draft.allowedRuntimeIds].sort(),
    freeConfirmed: draft.freeConfirmed,
    extraSpendCapUsd: draft.extraSpendCapUsd.trim(),
    perCallCapUsd: draft.perCallCapUsd.trim(),
    perCallCapEvidenceRef: draft.perCallCapEvidenceRef.trim(),
    subscriptionSource: draft.subscriptionSource.trim(),
    subscriptionDailyCallLimit: draft.subscriptionDailyCallLimit.trim(),
    note: draft.note.trim()
  })
}

/** 与"上次同步/保存的草稿基准"比较，而不是直接和服务器当前授权比较。 */
export function isCostDraftDirty(
  draft: CostAuthorizationDraft,
  base: CostAuthorizationDraft | null | undefined
): boolean {
  if (!base) return false
  return costDraftKey(draft) !== costDraftKey(base)
}

function parseDraftNumber(text: string): number | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  return Number(trimmed)
}

/**
 * 组装确认授权的入参：只带当前计费模式有效的字段。
 * 空白必填项保持缺失（交给宿主校验并显示宿主文本），不在这里复制一份业务判断。
 */
export function buildConfirmCostAuthorizationInput(
  projectId: string,
  draft: CostAuthorizationDraft
): ConfirmCostAuthorizationInput {
  const note = draft.note.trim()
  const base = {
    projectId,
    allowedRuntimeIds: [...draft.allowedRuntimeIds],
    extraSpendCapUsd: 0,
    currency: 'USD',
    ...(note ? { note } : {})
  }
  if (draft.billingMode === 'free') {
    return { ...base, billingMode: 'free' }
  }
  if (draft.billingMode === 'subscription') {
    const source = draft.subscriptionSource.trim()
    const dailyRaw = draft.subscriptionDailyCallLimit.trim()
    const daily = dailyRaw === '' ? null : Number(dailyRaw)
    return {
      ...base,
      billingMode: 'subscription',
      ...(source ? { subscriptionSource: source } : {}),
      subscriptionDailyCallLimit: daily
    }
  }
  const perCall = parseDraftNumber(draft.perCallCapUsd)
  const evidence = draft.perCallCapEvidenceRef.trim()
  const capRaw = draft.extraSpendCapUsd.trim()
  return {
    ...base,
    billingMode: 'pay_as_you_go',
    extraSpendCapUsd: capRaw === '' ? Number.NaN : Number(capRaw),
    ...(perCall !== undefined ? { perCallCapUsd: perCall } : {}),
    ...(evidence ? { perCallCapEvidenceRef: evidence } : {})
  }
}

export interface CostRuntimeOption {
  id: RuntimeProviderId
  label: string
  probe: RuntimeInfo | null
  boundRoles: AgentRole[]
  authorized: boolean
}

export function runtimeLabel(runtimeId: RuntimeProviderId | string): string {
  return RUNTIME_SHORT_NAME[runtimeId as RuntimeProviderId] ?? runtimeId
}

/**
 * 允许的运行时选项：已探测到的运行时优先，另补上当前绑定的、授权里已有的
 * 以及草稿里已勾选的（已授权但当前离线/探测失败的运行时必须仍可查看与保留）。
 */
export function buildCostRuntimeOptions(
  view: ManagerSettingsView,
  draft: CostAuthorizationDraft | null
): CostRuntimeOption[] {
  const byId = new Map<string, CostRuntimeOption>()
  const ensure = (id: string): CostRuntimeOption => {
    let option = byId.get(id)
    if (!option) {
      option = {
        id: id as RuntimeProviderId,
        label: runtimeLabel(id),
        probe: null,
        boundRoles: [],
        authorized: false
      }
      byId.set(id, option)
    }
    return option
  }
  for (const info of view.runtimes) {
    ensure(info.id).probe = info
  }
  for (const binding of view.runtimeBindings) {
    const option = ensure(binding.binding.runtimeId)
    if (!option.boundRoles.includes(binding.binding.agentRole)) {
      option.boundRoles.push(binding.binding.agentRole)
    }
    if (!option.probe && binding.probe) option.probe = binding.probe
  }
  for (const id of view.costAuthorization.allowedRuntimeIds) ensure(id).authorized = true
  for (const id of draft?.allowedRuntimeIds ?? []) ensure(id)
  return [...byId.values()]
}

export interface CostSpendSummary {
  committedUsd: number
  reservedUsd: number
  settledUsd: number
  remainingUsd: number | null
  expiredCount: number
  subscriptionCallsToday: number
  subscriptionRemainingCalls: number | null
}

export function costSpendSummary(
  auth: CostAuthorization,
  spend: ManagerCostSpendView
): CostSpendSummary {
  const active = auth.status === 'active'
  const remainingUsd =
    active && auth.billingMode === 'pay_as_you_go'
      ? Math.max(0, auth.extraSpendCapUsd - spend.committedUsd)
      : null
  const limit = auth.subscription?.dailyCallLimit ?? null
  const subscriptionRemainingCalls =
    active && auth.billingMode === 'subscription' && limit !== null
      ? Math.max(0, limit - spend.subscriptionCallsToday)
      : null
  return {
    committedUsd: spend.committedUsd,
    reservedUsd: spend.reservedUsd,
    settledUsd: spend.settledUsd,
    remainingUsd,
    expiredCount: spend.expiredCount,
    subscriptionCallsToday: spend.subscriptionCallsToday,
    subscriptionRemainingCalls
  }
}

export function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`
}

export interface CostSummaryItem {
  label: string
  value: string
}

/** 服务器当前授权摘要（不以草稿/自然语言推断状态）。 */
export function costAuthorizationSummary(auth: CostAuthorization): CostSummaryItem[] {
  const items: CostSummaryItem[] = [
    { label: '状态', value: costAuthorizationStatusLabel(auth) },
    {
      label: '计费方式',
      value: auth.billingMode ? COST_BILLING_MODE_LABEL[auth.billingMode] : '—'
    },
    {
      label: '允许的运行时',
      value: auth.allowedRuntimeIds.length > 0 ? auth.allowedRuntimeIds.map(runtimeLabel).join('、') : '—'
    }
  ]
  if (auth.status === 'active' && auth.origin === 'default') {
    items.push({ label: '授权性质', value: '默认授权，费用保持未知' })
  }
  if (auth.billingMode === 'free') {
    items.push({
      label: '免费确认',
      value: auth.status === 'active' ? 'CEO 已确认无外部扣费（记 0）' : '尚未确认无外部扣费'
    })
  }
  if (auth.billingMode === 'pay_as_you_go') {
    items.push({
      label: '额外支出上限',
      value: `${formatUsd(auth.extraSpendCapUsd)}（${auth.extraSpendCapUsd === 0 ? '禁止新增扣费' : auth.currency}）`
    })
    items.push({
      label: '单次调用上限',
      value: auth.perCallCap ? formatUsd(auth.perCallCap.amountUsd) : '缺少可信单次上限'
    })
    items.push({
      label: '单次上限依据',
      value: auth.perCallCap?.evidenceRef?.trim() || '未填写'
    })
  }
  if (auth.billingMode === 'subscription') {
    items.push({
      label: '订阅额度来源',
      value: auth.subscription?.source?.trim() || '未填写'
    })
    items.push({
      label: '每日调用上限',
      value:
        auth.subscription?.dailyCallLimit == null
          ? '不按次数限制（留空）'
          : `${auth.subscription.dailyCallLimit} 次/日`
    })
  }
  items.push({ label: '授权 ID', value: auth.authorizationId })
  if (auth.decidedAt) items.push({ label: '决定时间', value: formatManagerTime(auth.decidedAt) })
  if (auth.revokedAt) items.push({ label: '撤销时间', value: formatManagerTime(auth.revokedAt) })
  if (auth.note) items.push({ label: '备注', value: auth.note })
  return items
}

export function costAuthorizationStatusDetail(auth: CostAuthorization): string {
  switch (auth.status) {
    case 'unconfirmed':
      // 正常读取不会再出现这个状态（读取层回落默认授权）；只有显式构造的待确认对象才会走到这里
      return '计费方式待确认：这是一份显式传入的待确认状态；确认计费方式后才会按确认的方式发起调用。'
    case 'revoked':
      return '费用授权已撤销：此后不再发起新的自动化调用；已产生的预占与费用保留，仍需对账。需要继续时在下方重新确认。'
    case 'active':
      if (auth.origin === 'default') {
        return '当前使用默认授权：所有已绑定的运行时都可以发起调用，按订阅方式记账（实际费用保持未知，不按次数限制，不设金额上限）。要改成按量付费并设上限，在下方确认；要停用，点撤销。'
      }
      return '费用授权已生效：Manager 每次模型调用前仍会逐次核验授权、运行时、上限与对账状态。'
  }
}

/** 草稿摘要（冲突时和服务器最新授权并排展示差异，不改变任何业务状态）。 */
export function describeCostDraft(draft: CostAuthorizationDraft): CostSummaryItem[] {
  const items: CostSummaryItem[] = [
    { label: '计费方式', value: COST_BILLING_MODE_LABEL[draft.billingMode] },
    {
      label: '允许的运行时',
      value: draft.allowedRuntimeIds.length > 0 ? draft.allowedRuntimeIds.map(runtimeLabel).join('、') : '—'
    }
  ]
  if (draft.billingMode === 'free') {
    items.push({ label: '免费确认', value: draft.freeConfirmed ? '已勾选确认无外部扣费' : '尚未勾选确认' })
  }
  if (draft.billingMode === 'subscription') {
    items.push({ label: '订阅额度来源', value: draft.subscriptionSource.trim() || '未填写' })
    items.push({
      label: '每日调用上限',
      value:
        draft.subscriptionDailyCallLimit.trim() === ''
          ? '不按次数限制（留空）'
          : `${draft.subscriptionDailyCallLimit.trim()} 次/日（按 UTC 自然日）`
    })
  }
  if (draft.billingMode === 'pay_as_you_go') {
    items.push({
      label: '额外支出上限（USD）',
      value: draft.extraSpendCapUsd.trim() === '' ? '未填写' : `$${draft.extraSpendCapUsd.trim()}`
    })
    items.push({
      label: '单次调用上限（USD）',
      value: draft.perCallCapUsd.trim() === '' ? '未填写' : `$${draft.perCallCapUsd.trim()}`
    })
    items.push({ label: '单次上限依据', value: draft.perCallCapEvidenceRef.trim() || '未填写' })
  }
  if (draft.note.trim()) items.push({ label: '备注', value: draft.note.trim() })
  return items
}

// ==================== 事件与暂停控件辅助 ====================

export const MANAGER_EVENT_TYPE_LABEL: Record<ManagerEventType, string> = {
  ceo_request: 'CEO 对话请求',
  task_failed: '任务失败',
  task_review_ready: '待验收交付',
  task_accepted: '任务已签收',
  project_idle: '项目待规划',
  metric_updated: '指标更新',
  work_order_recheck: '工单复查',
  scheduled_check: '定时检查',
  member_turn_finished: '成员回合结束',
  task_comment_added: '任务卡新评论',
  decision_resolved: '决策裁决',
  task_blocked: '上游取消待处理',
  member_question: '成员提问',
  waiting_external_due: '等待外部条件到期'
}

/** 费用门禁导致的事件失败（按宿主的稳定错误码判断，不解析自然语言）。 */
export function isCostRelatedManagerError(lastError: string | null | undefined): boolean {
  if (!lastError) return false
  return lastError.includes('MANAGER_COST_NOT_AUTHORIZED') || lastError.includes('[COST_')
}

export function formatManagerTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  return new Date(ms).toLocaleString()
}

/** 最近一条尚未操作的「恢复执行」消息动作（复用现有 resumeAction 路径，不另造恢复语义）。 */
export function findPendingResumeAction(
  messages: readonly BotMessage[],
  actedMessageIds: readonly string[]
): { messageId: string; action: BotAction } | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.actedAt !== null || actedMessageIds.includes(message.id)) continue
    const action = message.actions.find((candidate) => candidate.type === 'resume')
    if (action) return { messageId: message.id, action }
  }
  return null
}

/** 某个角色的绑定与探测结果摘要（设置页运行环境栏用）。 */
export function describeRuntimeBinding(binding: ManagerRuntimeBindingView): string {
  const parts: string[] = [runtimeLabel(binding.binding.runtimeId)]
  parts.push(binding.binding.scope === 'project' ? '项目覆盖' : '全局默认')
  if (binding.binding.modelOverride) parts.push(`模型 ${binding.binding.modelOverride}`)
  return parts.join(' · ')
}

/** 待人工恢复事件可用的下一步文案。 */
export function manualEventNextStep(event: ManagerManualEventView): string {
  if (isCostRelatedManagerError(event.lastError)) {
    return '先到「费用授权」补齐计费方式、运行时或额度，再恢复并重试；只继续未完成动作。'
  }
  return '修复失败原因后恢复并重试；事件回到待处理，只继续未完成动作。'
}
