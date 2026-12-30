/**
 * TK-Money V1.4 R4 M4 — ADE-13 持久化调度 / ADE-14 生命周期 Hooks 共享契约。
 *
 * 纯类型、常量与纯函数输入形状：不依赖 node 内置模块或 zod（node / web 两个
 * TypeScript 工程都会编译 src/shared）。时间计算在 utility/scheduler/preview-next-run.ts，
 * 持久化在 utility/db/scheduler.ts 与 utility/db/lifecycle-hooks.ts。
 *
 * 边界：调度只产生「候选检查」（scheduler_check），不直接执行任何外部动作。
 * 「检查去重键」和「外部操作幂等键」是两个不同的键：检查按（工单版本 / 检查目的 /
 * 观察窗口）合并；外部操作的回执逐笔挂在调度槽位上，绝不复用检查键去重。
 */

// ==================== 触发条件 ====================

export const SCHEDULE_TRIGGER_KINDS = ['once', 'daily', 'weekly'] as const
export type ScheduleTriggerKind = (typeof SCHEDULE_TRIGGER_KINDS)[number]

/** 一次性：本地日期时间 YYYY-MM-DDTHH:mm（按 schedule.timezone 解释）。 */
export interface ScheduleOnceTrigger {
  kind: 'once'
  localDateTime: string
}

/** 每天本地时间 HH:mm。 */
export interface ScheduleDailyTrigger {
  kind: 'daily'
  localTime: string
}

/** 每周指定星期（0=周日 … 6=周六）的本地时间 HH:mm。 */
export interface ScheduleWeeklyTrigger {
  kind: 'weekly'
  localTime: string
  weekdays: number[]
}

export type ScheduleTrigger = ScheduleOnceTrigger | ScheduleDailyTrigger | ScheduleWeeklyTrigger

export const SCHEDULE_MISSED_POLICIES = ['coalesce', 'run_each'] as const
export type ScheduleMissedPolicy = (typeof SCHEDULE_MISSED_POLICIES)[number]

/** 调度前置检查：exit 0 放行；非 0 或超时记 skipped_precheck，不唤醒 Manager。 */
export interface SchedulePrecheck {
  command: string
  /** 超时毫秒；缺省 60_000。 */
  timeoutMs?: number
}

export const DEFAULT_SCHEDULE_PRECHECK_TIMEOUT_MS = 60_000

/** 能写入或改写 precheck.command 的来源。普通成员回合与非受控输入一律拒绝。 */
export const SCHEDULE_PRECHECK_WRITE_ACTORS = ['ceo', 'reviewed_project_config'] as const
export type SchedulePrecheckWriteActor = (typeof SCHEDULE_PRECHECK_WRITE_ACTORS)[number]

export type ScheduleWriteActor = SchedulePrecheckWriteActor | 'member' | 'untrusted' | 'system'

/** 本切片只有 Manager 一种执行人。 */
export const SCHEDULE_EXECUTORS = ['manager'] as const
export type ScheduleExecutor = (typeof SCHEDULE_EXECUTORS)[number]

/** 调度可要求的最小授权范围（白名单，不含任何发布/付款等外部动作）。 */
export const SCHEDULER_ALLOWED_SCOPES = ['manager.context.read', 'manager.event.enqueue'] as const
export type SchedulerAllowedScope = (typeof SCHEDULER_ALLOWED_SCOPES)[number]

/** 默认最小授权：只允许让宿主把一个候选检查放进已有 Manager 事件队列。 */
export const DEFAULT_SCHEDULE_REQUIRED_SCOPES: readonly string[] = ['manager.event.enqueue']

// ==================== 展示 / 持久化记录 ====================

/** 最近一次回执：只描述最近一次造成的状态变化，不代替逐笔外部回执。 */
export interface ScheduleReceipt {
  at: string
  status: 'enqueued' | 'consumed' | 'blocked' | 'waiting' | 'cancelled' | 'skipped_precheck' | 'skipped_missed_grace'
  checkKey: string | null
  eventId: string | null
  code: string | null
  reason: string | null
  /** 本回执对应的合并检查覆盖了多少个到期槽位。 */
  missedCount: number
}

export interface ScheduleDefinition {
  id: string
  projectId: string
  /** 可选工单：有值时合并键带工单版本，消费前还要复查工单版本与关闭状态。 */
  orderId: string | null
  name: string
  /** 检查目的（合并键的一部分）。 */
  purpose: string
  trigger: ScheduleTrigger
  /** IANA 时区，例如 Asia/Shanghai / America/New_York。 */
  timezone: string
  /** 规则版本：每次改变触发条件 / 授权 / 预算等规则时 +1。 */
  ruleVersion: number
  executor: ScheduleExecutor
  /** 最小授权：只允许白名单内的非外部动作 scope。 */
  requiredScopes: string[]
  /** 单次检查允许占用的最大费用（USD）。0 表示只允许零费用的免费/订阅调用。 */
  costLimitUsd: number
  enabled: boolean
  missedPolicy: ScheduleMissedPolicy
  /** 可选前置检查命令；null 表示不检查。 */
  precheck: SchedulePrecheck | null
  /**
   * 错过槽位的宽限分钟数。null 保持现有补跑行为；超出宽限的未跑槽位截断为
   * skipped_missed_grace，不再唤醒 Manager。
   */
  missedRunGraceMinutes: number | null
  /** 下一次 UTC 时刻（ISO）；一次性规则用完后为 null。 */
  nextRunAt: string | null
  /** 最近一次被物化（materialize）的本地计划槽位键 YYYY-MM-DDTHH:mm。 */
  lastScheduledSlot: string | null
  lastReceipt: ScheduleReceipt | null
  /** 依赖的前置调度：必须都已成功消费过一次检查才允许派发。 */
  dependsOnScheduleIds: string[]
  createdAt: string
  updatedAt: string
  disabledAt: string | null
}

/** previewNextRun 的纯函数结果。 */
export interface ScheduleOccurrence {
  /** 实际执行的 UTC 时刻（ISO）。 */
  at: string
  /** 计划中的本地槽位键（YYYY-MM-DDTHH:mm）；DST 顺延时仍保留原计划槽位。 */
  slotKey: string
  /** 该本地时刻在时区中不存在，已顺延到首个有效时刻。 */
  deferredFromMissingLocalTime: boolean
  /** 该本地时刻在时区中重复出现；只取较早的一次，后一次不再执行。 */
  fromRepeatedLocalTime: boolean
}

// ==================== 候选检查（检查去重） ====================

export type SchedulerCheckStatus =
  | 'candidate'
  | 'queued'
  | 'consumed'
  | 'blocked'
  | 'cancelled'
  | 'skipped_precheck'
  | 'skipped_missed_grace'

export const SCHEDULER_CHECK_STATUSES = [
  'candidate',
  'queued',
  'consumed',
  'blocked',
  'cancelled',
  'skipped_precheck',
  'skipped_missed_grace'
] as const

export type LifecycleHookKind =
  | 'verification'
  | 'work_order_recheck'
  | 'metric_observed'
  | 'dependency_completed'
  | 'approval_decided'
  | 'task_failed'

export const LIFECYCLE_HOOK_KINDS = [
  'verification',
  'work_order_recheck',
  'metric_observed',
  'dependency_completed',
  'approval_decided',
  'task_failed'
] as const

/** 合并后保留的全部来源。 */
export interface SchedulerCheckSource {
  kind: 'schedule' | 'lifecycle_hook'
  /** 调度 id 或 hook 来源 id。 */
  sourceId: string
  at: string
  /** schedule 槽位键。 */
  slotKey?: string
  /** 是否属于离线错过后被合并的槽位。 */
  missed?: boolean
  /** 手动立即运行：跳过 precheck。 */
  manual?: boolean
  /** 计划槽位的 UTC 时刻，失败重跑时沿用。 */
  scheduledFor?: string
  /** 调度时区，失败重跑时沿用。 */
  timezone?: string
  /** schedule 的规则版本（来源时的快照）。 */
  ruleVersion?: number
  /** lifecycle_hook 的 hookKind。 */
  hookKind?: LifecycleHookKind
  replayId?: string
  deliveryId?: string
}

export interface SchedulerCheckRecord {
  /** 检查去重键：sha256(projectId, orderId, orderVersion, purpose, windowStart, windowEnd)。 */
  checkKey: string
  projectId: string
  orderId: string | null
  orderVersion: number
  purpose: string
  windowStart: string
  windowEnd: string
  ruleVersion: number
  scheduleId: string | null
  requiredScopes: string[]
  status: SchedulerCheckStatus
  /** 合并进这条检查的到期槽位数。 */
  missedCount: number
  sources: SchedulerCheckSource[]
  queuedEventId: string | null
  lastGateCode: string | null
  lastGateReason: string | null
  leaseOwner: string | null
  leaseVersion: number
  leaseExpiresAt: string | null
  createdAt: string
  updatedAt: string
  consumedAt: string | null
}

export type ScheduleOccurrenceSkipStatus = 'materialized' | 'skipped_missed_grace' | 'skipped_precheck'

export interface ScheduleOccurrenceRecord {
  id: string
  scheduleId: string
  slotKey: string
  scheduledFor: string
  checkKey: string
  missed: boolean
  skipStatus: ScheduleOccurrenceSkipStatus
  createdAt: string
}

export interface SchedulerExternalReceiptRecord {
  id: string
  projectId: string
  scheduleId: string
  occurrenceId: string
  checkKey: string
  /** 外部操作的幂等键，与 checkKey 分开生成、分开唯一约束。 */
  externalActionKey: string
  status: 'succeeded' | 'failed' | 'unknown'
  amountUsd: number | null
  receipt: unknown
  recordedAt: string
}

// ==================== 生命周期 Hooks ====================

export interface LifecycleHookSourceRecord {
  id: string
  projectId: string
  label: string
  enabled: boolean
  createdAt: string
  updatedAt: string
  disabledAt: string | null
}

export interface LifecycleHookWindow {
  start: string
  end: string
}

/** 外部提交的结构化事实。facts 只是数据，不执行其中任何指令。 */
export interface LifecycleHookInput {
  sourceId: string
  projectId: string
  hookKind: LifecycleHookKind
  /** 重放标识：同一来源内一次性。 */
  replayId: string
  occurredAt: string
  orderId: string | null
  orderVersion: number | null
  purpose: string
  observationWindow: LifecycleHookWindow
  facts: Record<string, unknown>
  /** HMAC-SHA256(来源密钥, canonical(input)) 的 hex。 */
  signature: string
}

export type LifecycleHookCode =
  | 'HOOK_ACCEPTED'
  | 'HOOK_INPUT_INVALID'
  | 'HOOK_SOURCE_UNKNOWN'
  | 'HOOK_SOURCE_DISABLED'
  | 'HOOK_PROJECT_MISMATCH'
  | 'HOOK_SIGNATURE_INVALID'
  | 'HOOK_REPLAYED'
  | 'HOOK_TARGET_MISMATCH'

export interface LifecycleHookResult {
  accepted: boolean
  code: LifecycleHookCode
  reason: string
  checkKey: string | null
  check: SchedulerCheckRecord | null
  deliveryId: string | null
  created: boolean
  merged: boolean
}
