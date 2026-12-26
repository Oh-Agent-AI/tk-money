/**
 * D5-E E3 管家组队与成员生命周期（SPEC V1.2 §4.1 TEAM_MEMBER_INVITE/DEACTIVATE、§6.1、§8 E3、§9 T11/T12）。
 *
 * 边界：
 * - v52 起成员扩展元数据写入 team_member_lifecycle / team_member_profiles / team_member_runtime_prefs /
 *   team_member_task_grants，任务归属写 tasks.assignee_member_id；不再读写 app_settings 成员资料 JSON。
 * - 邀请幂等账本（team_member_invite_req:*）与群名称/简介（team.group.*）仍存 app_settings。
 * - 创建/复用成员只写成员与审计：不建 Worker scope、不领租约、不分配浏览器 Tab、不建 Run、不启动推理。
 * - 同名成员以稳定 memberId 与 shortId 区分；requestId 重放返回首次成员，active 匹配优先复用。
 * - 停用支持 wait / handoff / cancel；不通过改名转移 Scope、租约或审批，进程退出本身不改变成员状态。
 */
import { createHash } from 'node:crypto'
import { AGENT_ROLES, type AgentRole, type Task } from '../../shared/contracts'
import {
  COST_GATE_CODES,
  decideAutomationCost
} from '../../shared/cost-authorization'
import {
  MANAGER_READ_TOOL_IDS,
  type TeamMemberDeactivationResult,
  type TeamMemberDeactivationStrategy,
  type TeamMemberInviteMode,
  type TeamMemberInviteResult,
  type TeamMemberManualRoute,
  type TeamMemberRuntimePickSource,
  type TeamMemberSummary
} from '../../shared/manager-contracts'
import { TEAM_AGENT_PROFILE_LIMITS } from '../../shared/team-contracts'
import type { GroupEdit, ProjectGroup, TeamMemberPresence, TeamMemberView } from '../../shared/team-contracts'
import { RUNTIME_PROVIDER_IDS } from '../../shared/runtime-descriptors'
import { updateAgentRun } from './agent-runs'
import { getCostAuthorization } from './cost-authorization'
import { getManagerSettings } from './manager-policy'
import { finishMemberWorkTurn, listOpenMemberWorkTurnsForMember } from './member-work-turns'
import type { AdeStore } from './store'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'
import { listTeamMembers, listTeamMembersReadOnly } from './team-collaboration'
import { getTaskUnresolvedStopBlockReason } from './stop-block-guard'
import { recordTaskHandoff } from './task-handoffs'
import {
  closeWorkerScope,
  getWorkerScopeStopBlockReason,
  listWorkerResourceLeases,
  listWorkerScopes
} from './worker-collaboration'
import {
  buildRuntimeCapabilityProfile,
  listRuntimeCapabilityProfiles,
  type RuntimeCapabilityProfile,
  type RuntimeCapabilityVerdict
} from '../runtime/runtime-capability-profile'
import { getManagerAuthorityBotProfile, getMemberPromptIdentity } from '../members/identity'
import {
  defaultShortIdForMember,
  listMemberGrantTaskIds,
  readMemberRuntimePrefRow,
  readMemberStoredBundle,
  runtimePrefFromRow,
  syncMemberTaskGrants,
  upsertMemberLifecycleFields,
  upsertMemberProfileFields,
  upsertMemberRuntimePrefFields
} from '../members/member-storage'

export class TeamMemberLifecycleError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`)
    this.name = 'TeamMemberLifecycleError'
  }
}

function fail(code: string, message: string): never {
  throw new TeamMemberLifecycleError(code, message)
}

export interface TeamMemberRuntimeAvailability {
  available: boolean
  reason?: string | null
  /** 档案判为降级时的原因列表（放行但要让管家知道）；可用不降级或不可用时为空（§2.2） */
  notes?: string[]
}

export interface TeamMemberBudgetAvailability {
  status: 'ok' | 'unconfirmed' | 'insufficient'
  reasonCode?: string | null
  reason?: string | null
}

export interface TeamMemberLifecyclePorts {
  runtimeAvailability?: (runtimeId: string, projectId: string) => TeamMemberRuntimeAvailability
  budgetAvailability?: (
    input: { projectId: string; runtimeId: string; estimatedCostUsd: number }
  ) => TeamMemberBudgetAvailability
}

export interface InviteTeamMemberInput {
  projectId: string
  displayName: string
  role?: string
  systemPrompt?: string
  responsibility?: string
  runtimeId?: string
  scope?: string
  reason?: string
  mode?: TeamMemberInviteMode
  discussOnly?: boolean
  reuseExisting?: boolean
  separateIdentity?: boolean
  parallelReason?: string
  requestId?: string
  tools?: string[]
  estimatedCostUsd?: number
}

export interface InviteTeamMemberOptions {
  actor?: string
  origin?: 'manual' | 'manager_action'
  ports?: TeamMemberLifecyclePorts
  now?: string
}

export interface DeactivateTeamMemberInput {
  projectId: string
  memberId: string
  strategy: TeamMemberDeactivationStrategy
  handoffToMemberId?: string
  reason?: string
  requestId?: string
}

export interface DeactivateTeamMemberOptions {
  actor?: string
  now?: string
}

export interface StoredMemberProfile {
  systemPrompt?: string
  version: 1
  shortId: string
  responsibility: string
  scope: string
  mode: TeamMemberInviteMode
  discussOnly: boolean
  runtimeId: string
  modelOverride?: string | null
  effort?: string | null
  endpointId?: string | null
  profileRevision?: number
  reason: string
  tools: string[]
  estimatedCostUsd: number
  createdBy: string
  requestId: string | null
  assignedTaskIds: string[]
  deactivation?: {
    strategy: TeamMemberDeactivationStrategy
    reason: string
    at: string
    outcome: string
    handoffToMemberId: string | null
  }
}

const INVITE_REQUEST_KEY_PREFIX = 'team_member_invite_req:'

const OPEN_TASK_STATUSES = new Set(['todo', 'running', 'needs_you'])
const UNFINISHED_RUN_STATUSES = new Set(['queued', 'running'])

function inviteRequestKey(projectId: string, requestId: string): string {
  return `${INVITE_REQUEST_KEY_PREFIX}${projectId}:${requestId}`
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function readAppSetting(store: AdeStore, key: string): string | null {
  const row = store.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as
    | { value?: string }
    | undefined
  return row && typeof row.value === 'string' ? row.value : null
}

function writeAppSetting(store: AdeStore, key: string, value: string, now: string): void {
  store.db
    .prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .run(key, value, now)
}

function readProfile(store: AdeStore, projectId: string, memberId: string): StoredMemberProfile | null {
  const bundle = readMemberStoredBundle(store, projectId, memberId)
  if (!bundle) return null
  return {
    version: 1,
    shortId: bundle.lifecycle.shortId,
    systemPrompt: bundle.instructions,
    responsibility: bundle.tagline,
    scope: bundle.lifecycle.scope,
    mode: bundle.lifecycle.mode,
    discussOnly: bundle.lifecycle.discussOnly,
    runtimeId: bundle.runtimePreference?.runtimeId ?? '',
    modelOverride: bundle.runtimePreference?.modelOverride ?? null,
    effort: bundle.runtimePreference?.effort ?? null,
    endpointId: bundle.runtimePreference?.endpointId ?? null,
    profileRevision: bundle.profileRevision,
    reason: bundle.lifecycle.reason,
    tools: bundle.lifecycle.tools,
    estimatedCostUsd: bundle.lifecycle.estimatedCostUsd,
    createdBy: bundle.lifecycle.createdBy,
    requestId: bundle.lifecycle.requestId,
    assignedTaskIds: listMemberGrantTaskIds(store, projectId, memberId),
    ...(bundle.lifecycle.deactivation ? { deactivation: bundle.lifecycle.deactivation } : {})
  }
}

function writeProfile(store: AdeStore, projectId: string, memberId: string, profile: StoredMemberProfile, now: string): void {
  const revision = profile.profileRevision ?? 0
  upsertMemberProfileFields(store, {
    projectId,
    memberId,
    tagline: profile.responsibility ?? '',
    instructions: profile.systemPrompt ?? '',
    revision,
    updatedAt: now
  })
  upsertMemberRuntimePrefFields(store, {
    projectId,
    memberId,
    runtimeId: profile.runtimeId || null,
    modelOverride: profile.modelOverride ?? null,
    effort: profile.effort ?? null,
    endpointId: profile.endpointId ?? null,
    revision,
    updatedAt: now
  })
  upsertMemberLifecycleFields(store, projectId, memberId, {
    shortId: profile.shortId || defaultShortIdForMember(memberId),
    scope: profile.scope || 'project',
    mode: profile.mode === 'discuss' ? 'discuss' : 'work',
    discussOnly: profile.discussOnly === true,
    tools: Array.isArray(profile.tools) ? profile.tools : [],
    estimatedCostUsd: profile.estimatedCostUsd,
    createdBy: profile.createdBy || 'user',
    requestId: profile.requestId ?? null,
    deactivation: profile.deactivation ?? null,
    reason: profile.reason ?? ''
  }, now)
  syncMemberTaskGrants(store, projectId, memberId, profile.assignedTaskIds ?? [], now, profile.createdBy || 'system')
}

export function readStoredMemberProfile(store: AdeStore, projectId: string, memberId: string): StoredMemberProfile | null {
  return readProfile(store, projectId, memberId)
}

export function writeStoredMemberProfile(
  store: AdeStore,
  projectId: string,
  memberId: string,
  profile: StoredMemberProfile,
  now: string = nowIso()
): void {
  writeProfile(store, projectId, memberId, profile, now)
}

function cleanText(value: unknown, field: string, max: number, fallback?: string): string {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim() && fallback !== undefined)) {
    if (fallback !== undefined) return fallback
  }
  if (typeof value !== 'string') fail('TEAM_INVALID', `${field} 必须是字符串`)
  const trimmed = value.trim()
  if (!trimmed) fail('TEAM_INVALID', `${field} 不能为空`)
  if (trimmed.length > max) fail('TEAM_INVALID', `${field} 超过长度上限 ${max}`)
  return trimmed
}

function optionalText(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') fail('TEAM_INVALID', `${field} 必须是字符串`)
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.length > max) fail('TEAM_INVALID', `${field} 超过长度上限 ${max}`)
  return trimmed
}

function rowToMember(row: SqlRow): TeamMemberView {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    kind: String(row.kind) as TeamMemberView['kind'],
    displayName: String(row.display_name),
    role: String(row.role ?? ''),
    runtimeBindingRef: row.runtime_binding_ref == null ? null : String(row.runtime_binding_ref),
    status: String(row.status) as TeamMemberView['status'],
    createdAt: String(row.created_at)
  }
}

export function getTeamMemberRow(store: AdeStore, projectId: string, memberId: string): TeamMemberView | null {
  const row = store.db
    .prepare('SELECT * FROM team_members WHERE id = ? AND project_id = ?')
    .get(memberId, projectId) as SqlRow | undefined
  return row ? rowToMember(row) : null
}

export function getTeamMemberById(store: AdeStore, memberId: string): TeamMemberView | null {
  const row = store.db
    .prepare('SELECT * FROM team_members WHERE id = ?')
    .get(memberId) as SqlRow | undefined
  return row ? rowToMember(row) : null
}

export function teamMemberVersion(member: TeamMemberView): number {
  return member.status === 'active' ? 0 : 1
}

function defaultRuntimeForRole(store: AdeStore, projectId: string, role: string): string {
  if ((AGENT_ROLES as readonly string[]).includes(role)) {
    return store.getRuntimeBinding(role as AgentRole, projectId).runtimeId
  }
  return store.getRuntimeBinding('coordinator', projectId).runtimeId
}

/** 邀请成员选引擎的结果（V1.5 按档案给成员选引擎 §2.1）：绑定哪个引擎、来源与给回执的说明。 */
export interface TeamMemberRuntimePick {
  runtimeId: string
  source: TeamMemberRuntimePickSource
  /** 角色绑定的引擎；管家提示 CEO 改绑定时用 */
  roleBindingRuntimeId: string
  /** 给回执的说明：另选的原因、退回的原因 */
  notes: string[]
}

/**
 * 候选排序（§2.1 步骤 4）：只比证据强弱，不看负载。
 * 真实实测通过是最强的证据（输出能不能过交付契约验证过），其次是握手验证时间，
 * 再次是历史成功运行；仍相同按 RUNTIME_PROVIDER_IDS 的固定顺序保证确定性。
 */
function compareRuntimeCandidates(a: RuntimeCapabilityProfile, b: RuntimeCapabilityProfile): number {
  const providerOrder = (runtimeId: string): number => {
    const index = (RUNTIME_PROVIDER_IDS as readonly string[]).indexOf(runtimeId)
    return index === -1 ? Number.MAX_SAFE_INTEGER : index
  }
  const aLivePassed = a.liveTest.status === 'passed'
  const bLivePassed = b.liveTest.status === 'passed'
  if (aLivePassed !== bLivePassed) return aLivePassed ? -1 : 1
  if (aLivePassed) {
    const byLiveAt = (b.liveTest.at ?? '').localeCompare(a.liveTest.at ?? '')
    if (byLiveAt !== 0) return byLiveAt
  }
  const byProtocolAt = (b.protocol.verifiedAt ?? '').localeCompare(a.protocol.verifiedAt ?? '')
  if (byProtocolAt !== 0) return byProtocolAt
  const byLastSuccess = (b.recent.lastSuccessAt ?? '').localeCompare(a.recent.lastSuccessAt ?? '')
  if (byLastSuccess !== 0) return byLastSuccess
  return providerOrder(a.runtimeId) - providerOrder(b.runtimeId)
}

/**
 * 邀请成员没指定引擎时按能力档案选（§2.1）：角色绑定的引擎对成员可用就用它；
 * 否则在「成员结论为可用」的引擎里选证据最强的一个；一个都没有才退回角色绑定并说明原因。
 * 显式给了引擎就按给的，不做替换。停用成员兜底路径不走这里，仍按角色绑定。
 */
export function pickTeamMemberRuntime(
  store: AdeStore,
  projectId: string,
  role: string,
  explicitRuntimeId?: string | null
): TeamMemberRuntimePick {
  const trimmed = explicitRuntimeId?.trim()
  const roleBindingRuntimeId = defaultRuntimeForRole(store, projectId, role || 'general')
  if (trimmed) {
    return { runtimeId: trimmed, source: 'explicit', roleBindingRuntimeId, notes: [] }
  }
  const roleVerdict = buildRuntimeCapabilityProfile(store, roleBindingRuntimeId).verdict
  if (roleVerdict.member === 'ready') {
    return { runtimeId: roleBindingRuntimeId, source: 'role_binding', roleBindingRuntimeId, notes: [] }
  }
  const reasonText = roleVerdict.reasons.join('；')
  const candidates = listRuntimeCapabilityProfiles(store)
    .filter((profile) => profile.verdict.member === 'ready')
    .sort(compareRuntimeCandidates)
  const picked = candidates[0]
  if (picked) {
    return {
      runtimeId: picked.runtimeId,
      source: 'profile_pick',
      roleBindingRuntimeId,
      notes: [`角色绑定的引擎 ${roleBindingRuntimeId} 对成员不可用或降级（${reasonText}），按能力档案改选 ${picked.runtimeId}`]
    }
  }
  return {
    runtimeId: roleBindingRuntimeId,
    source: 'role_binding_fallback',
    roleBindingRuntimeId,
    notes: [`角色绑定的引擎 ${roleBindingRuntimeId} 对成员不可用或降级（${reasonText}），没有其它对成员可用的引擎`]
  }
}

function memberRuntimeId(store: AdeStore, projectId: string, member: TeamMemberView, profile: StoredMemberProfile | null): string {
  return profile?.runtimeId || member.runtimeBindingRef || defaultRuntimeForRole(store, projectId, member.role)
}

function shortIdForNewMember(store: AdeStore, projectId: string, memberId: string): string {
  const seed = createHash('sha256').update(memberId).digest('hex')
  const otherShortIds = new Set<string>()
  const rows = store.db.prepare('SELECT id FROM team_members WHERE project_id = ?').all(projectId) as Array<{ id: string }>
  for (const row of rows) {
    if (String(row.id) === memberId) continue
    const otherId = String(row.id)
    const otherProfile = readProfile(store, projectId, otherId)
    otherShortIds.add(otherProfile?.shortId ?? seedFromId(otherId).slice(0, 6))
  }
  for (let len = 6; len <= seed.length; len += 2) {
    const candidate = seed.slice(0, len)
    if (!otherShortIds.has(candidate)) return candidate
  }
  return seed
}

function seedFromId(memberId: string): string {
  return createHash('sha256').update(memberId).digest('hex')
}

export function shortIdOf(store: AdeStore, projectId: string, member: TeamMemberView): string {
  const profile = readProfile(store, projectId, member.id)
  return profile?.shortId ?? seedFromId(member.id).slice(0, 6)
}

export function teamMemberMentionLabel(member: Pick<TeamMemberView, 'displayName' | 'role'>, shortId: string, responsibility?: string): string {
  const duty = (responsibility || member.role || '').trim() || '成员'
  return `${member.displayName}（${duty} · #${shortId}）`
}

function toMemberSummary(store: AdeStore, projectId: string, member: TeamMemberView): TeamMemberSummary {
  const shortId = shortIdOf(store, projectId, member)
  if (member.kind === 'manager') {
    const botProfile = getManagerAuthorityBotProfile(store, projectId)
    const displayName = botProfile.name || member.displayName
    const tagline = botProfile.tagline || member.role || ''
    const prefRuntime = runtimePrefFromRow(readMemberRuntimePrefRow(store, projectId, member.id))?.runtimeId
    return {
      memberId: member.id,
      shortId,
      displayName,
      role: member.role,
      responsibility: tagline,
      runtimeId: prefRuntime || store.getRuntimeBinding('coordinator', projectId).runtimeId,
      scope: 'project',
      status: member.status,
      mentionLabel: teamMemberMentionLabel({ ...member, displayName }, shortId, tagline)
    }
  }
  const profile = readProfile(store, projectId, member.id)
  const resolvedShortId = profile?.shortId ?? shortId
  const responsibility = profile?.responsibility || member.role || ''
  return {
    memberId: member.id,
    shortId: resolvedShortId,
    displayName: member.displayName,
    role: member.role,
    responsibility,
    runtimeId: memberRuntimeId(store, projectId, member, profile),
    scope: profile?.scope || 'project',
    status: member.status,
    mentionLabel: teamMemberMentionLabel(member, resolvedShortId, responsibility)
  }
}

/** 成员目录（含短 ID 与职责标签），供 @ 选择器区分同名成员；发送时保存 memberId。 */
export function listTeamMemberDirectory(store: AdeStore, projectId: string): TeamMemberSummary[] {
  return listTeamMembers(store, projectId).map((member) => toMemberSummary(store, projectId, member))
}

/** 只读的成员目录：不补建默认团队（不写库）。摘要的取法与 listTeamMemberDirectory 相同。 */
export function listTeamMemberDirectoryReadOnly(store: AdeStore, projectId: string): TeamMemberSummary[] {
  return listTeamMembersReadOnly(store, projectId).map((member) => toMemberSummary(store, projectId, member))
}

export function buildTeamMemberManualRoutes(input: {
  managerEnabled: boolean
  runtimeStatus: 'ready' | 'unavailable'
  budgetStatus: 'ok' | 'unconfirmed' | 'insufficient'
}): TeamMemberManualRoute[] {
  const routes: TeamMemberManualRoute[] = [
    {
      action: 'manual_invite',
      label: '手工增员',
      detail: '由用户在项目工作群成员面板手工邀请/添加成员，不受 Manager 自动执行开关影响'
    },
    {
      action: 'team_discussion',
      label: '群内讨论',
      detail: '在项目工作群直接发言或按 memberId @成员讨论；邀请与查看消息本身不触发推理'
    },
    {
      action: 'confirm_plan',
      label: '确认计划',
      detail: '沿用计划预览与 CEO 人工确认流程建卡，确认计划不等于授权自动扩员或付费'
    }
  ]
  if (input.runtimeStatus !== 'ready') {
    routes.push({
      action: 'configure_runtime',
      label: '配置可用 Runtime',
      detail: '在设置中为该角色或成员绑定已安装且可用的 Agent Runtime 后再执行'
    })
  }
  if (input.budgetStatus !== 'ok') {
    routes.push({
      action: 'approve_budget',
      label: '确认计费与预算授权',
      detail: '在项目设置确认计费方式、允许 Runtime 与支出/预算上限后再发起推理'
    })
  }
  if (!input.managerEnabled) {
    routes.push({
      action: 'manual_assign',
      label: '手工指派任务',
      detail: 'Manager 自动执行关闭时，由用户手工指派或确认计划后按既有流程推进'
    })
  }
  return routes
}

/**
 * 可用性判定读能力档案（§2.2 / 自主运营 §5.2）。放行口径不变：不可用才挡，降级与记录过期
 * 只把原因放进 notes 说明；探测缓存里没有这一项，档案判为降级（不是不可用），仍然放行。
 */
function defaultRuntimeAvailability(store: AdeStore, runtimeId: string): TeamMemberRuntimeAvailability {
  const verdict = buildRuntimeCapabilityProfile(store, runtimeId).verdict
  if (verdict.member === 'unavailable') {
    return { available: false, reason: verdict.reasons.join('；'), notes: [] }
  }
  if (verdict.member === 'degraded' || verdict.member === 'stale') {
    return { available: true, reason: null, notes: verdict.reasons }
  }
  return { available: true, reason: null, notes: [] }
}

function readAutomationSpendSummaryReadOnly(store: AdeStore, projectId: string): {
  committedUsd: number
  expiredCount: number
  subscriptionCallsToday: number
} {
  const row = store.db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN reservation.status = 'reserved' AND receipt.amount_usd IS NULL
                           THEN reservation.max_usd ELSE 0 END), 0) AS reserved_usd,
         COALESCE(SUM(CASE WHEN reservation.status = 'settled' THEN receipt.amount_usd ELSE 0 END), 0) AS settled_usd,
         COALESCE(SUM(CASE WHEN reservation.status = 'expired' THEN 1 ELSE 0 END), 0) AS expired_count
       FROM production_cost_reservations reservation
       LEFT JOIN cost_entries receipt ON receipt.id = reservation.receipt_id
      WHERE reservation.project_id = ? AND reservation.authorization_id IS NOT NULL`
    )
    .get(projectId) as { reserved_usd?: number; settled_usd?: number; expired_count?: number }
  const subscription = store.db
    .prepare(
      `SELECT COUNT(*) AS n FROM cost_entries
        WHERE project_id = ? AND cost_source = 'subscription' AND substr(occurred_at, 1, 10) = ?`
    )
    .get(projectId, nowIso().slice(0, 10)) as { n?: number }
  return {
    committedUsd: Number(row?.reserved_usd ?? 0) + Number(row?.settled_usd ?? 0),
    expiredCount: Number(row?.expired_count ?? 0),
    subscriptionCallsToday: Number(subscription?.n ?? 0)
  }
}

function evaluateBudgetAvailability(
  store: AdeStore,
  projectId: string,
  runtimeId: string,
  estimatedCostUsd: number,
  ports?: TeamMemberLifecyclePorts
): { status: 'ok' | 'unconfirmed' | 'insufficient'; reasonCode: string | null; reason: string | null; billingMode: 'free' | 'subscription' | 'pay_as_you_go' | null } {
  if (ports?.budgetAvailability) {
    const custom = ports.budgetAvailability({ projectId, runtimeId, estimatedCostUsd })
    const authorization = getCostAuthorization(store, projectId)
    return {
      status: custom.status,
      reasonCode: custom.reasonCode ?? (custom.status === 'ok' ? null : 'BUDGET_INSUFFICIENT'),
      reason: custom.reason ?? (custom.status === 'ok' ? null : '预算或额度不足'),
      billingMode: authorization.billingMode
    }
  }

  const project = store.getProject(projectId)
  if (!project) fail('PROJECT_NOT_FOUND', `项目不存在：${projectId}`)
  if (estimatedCostUsd > 0) {
    const dailySpent = store.getDailySpend({ projectId }) + store.pendingProductionUsd({ projectId }, 'day')
    const monthlySpent = store.getMonthlySpend({ projectId }) + store.pendingProductionUsd({ projectId }, 'month')
    const exceedsMonthly = project.budgetMonthlyUsd <= 0 || estimatedCostUsd > project.budgetMonthlyUsd - monthlySpent
    const exceedsDaily = project.budgetDailyUsd > 0 && estimatedCostUsd > project.budgetDailyUsd - dailySpent
    if (exceedsMonthly || exceedsDaily) {
      return {
        status: 'insufficient',
        reasonCode: 'PROJECT_BUDGET_EXCEEDED',
        reason:
          `预计执行费用 $${estimatedCostUsd.toFixed(2)} 超出项目可用预算（日预算 $${project.budgetDailyUsd.toFixed(2)}，` +
          `月预算 $${project.budgetMonthlyUsd.toFixed(2)}）`,
        billingMode: getCostAuthorization(store, projectId).billingMode
      }
    }
  }

  const authorization = getCostAuthorization(store, projectId)
  const spend = readAutomationSpendSummaryReadOnly(store, projectId)
  const decision = decideAutomationCost({
    authorization,
    runtimeId,
    currency: authorization.currency,
    committedUsd: spend.committedUsd,
    needsReconciliation: spend.expiredCount > 0,
    subscriptionCallsToday: spend.subscriptionCallsToday
  })
  if (!decision.allowed) {
    const unconfirmedCodes: readonly string[] = [
      COST_GATE_CODES.BILLING_UNCONFIRMED,
      COST_GATE_CODES.AUTHORIZATION_REVOKED,
      COST_GATE_CODES.RUNTIME_NOT_AUTHORIZED
    ]
    return {
      status: unconfirmedCodes.includes(decision.code) ? 'unconfirmed' : 'insufficient',
      reasonCode: decision.code,
      reason: `${decision.reason}；${decision.resolution}`,
      billingMode: authorization.billingMode
    }
  }
  return { status: 'ok', reasonCode: null, reason: null, billingMode: authorization.billingMode ?? decision.mode }
}

export function validateTeamMemberTools(rawTools: unknown): string[] {
  if (rawTools === undefined || rawTools === null) return []
  if (!Array.isArray(rawTools)) fail('TEAM_MEMBER_TOOL_NOT_AUTHORIZED', 'tools 必须是字符串数组')
  const allowed = new Set<string>(MANAGER_READ_TOOL_IDS)
  const normalized: string[] = []
  const denied: string[] = []
  for (const item of rawTools) {
    if (typeof item !== 'string' || !item.trim() || !allowed.has(item.trim())) {
      denied.push(String(item))
    } else {
      const id = item.trim()
      if (!normalized.includes(id)) normalized.push(id)
    }
  }
  if (denied.length > 0) {
    fail(
      'TEAM_MEMBER_TOOL_NOT_AUTHORIZED',
      `默认拒绝超授权工具：${denied.join('、')}（成员邀请默认只授予只读查询能力，不授予发布、扣费、浏览器或任意 shell 工具）`
    )
  }
  return normalized
}

interface NormalizedInvite {
  projectId: string
  displayName: string
  role: string
  systemPrompt?: string
  responsibility: string
  runtimeId: string | null
  scope: string
  reason: string | null
  mode: TeamMemberInviteMode
  discussOnly: boolean
  reuseExisting: boolean
  separateIdentity: boolean
  parallelReason: string | null
  requestId: string | null
  tools: string[]
  estimatedCostUsd: number
}

function normalizeInviteInput(store: AdeStore, input: InviteTeamMemberInput): NormalizedInvite {
  const projectId = cleanText(input.projectId, 'projectId', 128)
  if (!store.getProject(projectId)) fail('PROJECT_NOT_FOUND', `项目不存在：${projectId}`)
  const displayName = cleanText(input.displayName, 'displayName', TEAM_AGENT_PROFILE_LIMITS.name)
  const role = cleanText(input.role, 'role', 80, 'general')
  const responsibility = cleanText(input.responsibility, 'responsibility', TEAM_AGENT_PROFILE_LIMITS.tagline, role)
  const runtimeId = optionalText(input.runtimeId, 'runtimeId', 80)
  const scope = cleanText(input.scope, 'scope', 256, 'project')
  const mode: TeamMemberInviteMode = input.discussOnly === true || input.mode === 'discuss' ? 'discuss' : 'work'
  const discussOnly = input.discussOnly === true || mode === 'discuss'
  const separateIdentity = input.separateIdentity === true
  const parallelReason = optionalText(input.parallelReason, 'parallelReason', 256)
  const estimatedCostUsd = input.estimatedCostUsd === undefined ? 0 : Number(input.estimatedCostUsd)
  if (!Number.isFinite(estimatedCostUsd) || estimatedCostUsd < 0) {
    fail('TEAM_INVALID', 'estimatedCostUsd 必须是非负有限数字')
  }
  return {
    projectId,
    displayName,
    role,
    systemPrompt: optionalText(input.systemPrompt, '身份提示词', TEAM_AGENT_PROFILE_LIMITS.instructions) ?? undefined,
    responsibility,
    runtimeId,
    scope,
    reason: optionalText(input.reason, 'reason', 500),
    mode,
    discussOnly,
    reuseExisting: input.reuseExisting !== false && !separateIdentity && !parallelReason,
    separateIdentity,
    parallelReason,
    requestId: optionalText(input.requestId, 'requestId', 128),
    tools: validateTeamMemberTools(input.tools),
    estimatedCostUsd
  }
}

function invitePayloadHash(normalized: NormalizedInvite): string {
  const stable = {
    displayName: normalized.displayName,
    role: normalized.role,
    systemPrompt: normalized.systemPrompt,
    responsibility: normalized.responsibility,
    runtimeId: normalized.runtimeId,
    scope: normalized.scope,
    mode: normalized.mode,
    discussOnly: normalized.discussOnly,
    separateIdentity: normalized.separateIdentity,
    parallelReason: normalized.parallelReason,
    tools: [...normalized.tools].sort(),
    estimatedCostUsd: normalized.estimatedCostUsd
  }
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex')
}

export function inviteTeamMember(
  store: AdeStore,
  input: InviteTeamMemberInput,
  options: InviteTeamMemberOptions = {}
): TeamMemberInviteResult {
  const normalized = normalizeInviteInput(store, input)
  const actor = options.actor ?? 'user'
  const now = options.now ?? nowIso()
  return withTransaction(store, () => {
    const allMembers = listTeamMembers(store, normalized.projectId)
    const payloadHash = invitePayloadHash(normalized)
    // 没指定引擎时按能力档案选（§2.1）；给了就按给的。重放路径也要带选引擎的说明，所以先算
    const runtimePick = pickTeamMemberRuntime(store, normalized.projectId, normalized.role, normalized.runtimeId)
    const requestedRuntime = runtimePick.runtimeId

    if (normalized.requestId) {
      const recorded = parseJson<{ payloadHash?: string; memberId?: string } | null>(
        readAppSetting(store, inviteRequestKey(normalized.projectId, normalized.requestId)),
        null
      )
      if (recorded?.memberId) {
        if (recorded.payloadHash !== payloadHash) {
          fail(
            'TEAM_MEMBER_REQUEST_CONFLICT',
            `邀请请求 ${normalized.requestId} 已用不同参数提交过，请使用新的 requestId`
          )
        }
        const original = getTeamMemberRow(store, normalized.projectId, recorded.memberId)
        if (!original) fail('TEAM_MEMBER_NOT_FOUND', `原邀请成员已不存在：${recorded.memberId}`)
        return buildInviteResult(store, normalized, original, {
          disposition: 'replayed',
          reason: readProfile(store, normalized.projectId, original.id)?.reason || normalized.reason || '重放原邀请请求',
          now,
          pick: runtimePick
        }, options.ports)
      }
    }

    // V1.5 管家自主运营 §5.3 绑定门：所有真实入口（manual / manager_action）把引擎绑给成员
    // （新建或复用）之前都要求该引擎在当前引擎身份与交付契约版本下有 passed 的交付实测。
    if (options.origin === 'manual' || options.origin === 'manager_action') {
      assertMemberEngineDeliveryVerified(store, requestedRuntime)
    }

    // 没指定引擎时按能力档案选（§2.1）；给了就按给的。复用匹配照旧按选出来的比。
    let chosen: TeamMemberView | null = null
    let disposition: 'created' | 'reused' | 'replayed' = 'created'
    let reason = normalized.reason ?? '邀请加入项目工作群'

    if (normalized.reuseExisting) {
      const candidates = allMembers
        .filter((member) => {
          if (member.kind !== 'agent' || member.status !== 'active') return false
          if (member.displayName !== normalized.displayName || member.role !== normalized.role) return false
          const profile = readProfile(store, normalized.projectId, member.id)
          const responsibility = profile?.responsibility || member.role || ''
          if (responsibility !== normalized.responsibility) return false
          const candidateRuntime = memberRuntimeId(store, normalized.projectId, member, profile)
          return candidateRuntime === requestedRuntime
        })
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      chosen = candidates[0] ?? null
      if (chosen) {
        disposition = 'reused'
        reason = normalized.reason ?? `优先复用已有匹配 active 成员（同名职责与 Runtime 一致，避免重复身份与额外负载）`
      }
    }

    if (!chosen) {
      const runtimeId = requestedRuntime
      const memberId = newId('tmm')
      const shortId = shortIdForNewMember(store, normalized.projectId, memberId)
      store.db
        .prepare(
          `INSERT INTO team_members
             (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
           VALUES (?, ?, 'agent', ?, ?, ?, 'active', ?, ?)`
        )
        .run(memberId, normalized.projectId, normalized.displayName, normalized.role, runtimeId, now, now)
      const profile: StoredMemberProfile = {
        version: 1,
        shortId,
        systemPrompt: normalized.systemPrompt,
        responsibility: normalized.responsibility,
        scope: normalized.scope,
        mode: normalized.mode,
        discussOnly: normalized.discussOnly,
        runtimeId,
        reason: normalized.reason ?? (
          normalized.separateIdentity
            ? '明确需要不同身份或隔离，创建独立成员'
            : normalized.parallelReason
              ? `需要并行处理：${normalized.parallelReason}，创建独立成员`
              : '没有可复用的匹配 active 成员，创建新成员'
        ),
        tools: normalized.tools,
        estimatedCostUsd: normalized.estimatedCostUsd,
        createdBy: actor,
        requestId: normalized.requestId,
        assignedTaskIds: []
      }
      writeProfile(store, normalized.projectId, memberId, profile, now)
      chosen = getTeamMemberRow(store, normalized.projectId, memberId)!
      if (!normalized.reason) {
        reason = profile.reason
      }
    }

    if (normalized.requestId) {
      writeAppSetting(
        store,
        inviteRequestKey(normalized.projectId, normalized.requestId),
        JSON.stringify({ payloadHash, memberId: chosen.id }),
        now
      )
    }

    const result = buildInviteResult(store, normalized, chosen, { disposition, reason, now, pick: runtimePick }, options.ports)
    store.recordAudit({
      projectId: normalized.projectId,
      actor,
      action: 'team_member.invite',
      eventType: 'team_member_invite',
      decision: 'allowed',
      reason: `${result.disposition === 'created' ? '创建' : result.disposition === 'reused' ? '复用' : '重放'}成员「${result.displayName}」(#${result.shortId})：${result.reason}`,
      afterJson: JSON.stringify({
        memberId: result.memberId,
        shortId: result.shortId,
        displayName: result.displayName,
        runtimeId: result.runtimeId,
        status: result.status
      }),
      metadataJson: JSON.stringify({
        disposition: result.disposition,
        requestId: normalized.requestId,
        mode: result.mode,
        readiness: result.readiness,
        reasonCode: result.reasonCode,
        origin: options.origin ?? 'manual',
        effects: result.effects
      })
    })
    return result
  })
}

function buildInviteResult(
  store: AdeStore,
  normalized: NormalizedInvite,
  member: TeamMemberView,
  meta: { disposition: 'created' | 'reused' | 'replayed'; reason: string; now: string; pick: TeamMemberRuntimePick },
  ports?: TeamMemberLifecyclePorts
): TeamMemberInviteResult {
  const projectId = normalized.projectId
  const profile = readProfile(store, projectId, member.id)
  const shortId = shortIdOf(store, projectId, member)
  const responsibility = profile?.responsibility || normalized.responsibility
  const scope = profile?.scope || normalized.scope
  const runtimeId = memberRuntimeId(store, projectId, member, profile)
  const mode: TeamMemberInviteMode = profile?.mode ?? normalized.mode
  const discussOnly = profile?.discussOnly ?? normalized.discussOnly
  const tools = profile?.tools ?? normalized.tools
  const estimatedCostUsd = profile?.estimatedCostUsd ?? normalized.estimatedCostUsd

  const runtimeCheck = evaluateRuntimeAvailability(store, runtimeId, projectId, ports)
  const runtimeStatus: 'ready' | 'unavailable' = runtimeCheck.available ? 'ready' : 'unavailable'
  const budget = evaluateBudgetAvailability(store, projectId, runtimeId, estimatedCostUsd, ports)
  const budgetStatus = budget.status
  const managerEnabled = getManagerSettings(store, projectId).enabled

  // 回执带说明（§2.3）：选引擎的说明（另选/退回的原因）与可用性降级的原因都进 notices 与 runtimeNotes；
  // 角色绑定可用或显式给了引擎时两组都为空，notices 与改动前一致
  const runtimeNotes: string[] = [...meta.pick.notes, ...(runtimeCheck.notes ?? [])]

  const notices: string[] = []
  for (const note of runtimeNotes) {
    notices.push(note)
  }
  if (!managerEnabled) {
    notices.push('Manager 自动执行已关闭：禁止自动扩员与后台推理，手工增员、群内讨论和确认计划仍可用')
  }
  if (runtimeStatus === 'unavailable') {
    notices.push(runtimeCheck.reason || `Runtime ${runtimeId} 不可用，显示待配置`)
  }
  if (budgetStatus !== 'ok') {
    notices.push(`预算/额度${budgetStatus === 'unconfirmed' ? '或计费授权待确认' : '不足'}：${budget.reason ?? '未发起推理'}`)
  }
  if (discussOnly) {
    notices.push('本次为仅邀请讨论：只保留讨论成员身份，不分配任务、不启动后台推理')
  }

  const readiness: TeamMemberInviteResult['readiness'] =
    runtimeStatus !== 'ready'
      ? 'pending_runtime'
      : budgetStatus !== 'ok'
        ? 'pending_budget'
        : discussOnly
          ? 'discussion_only'
          : 'ready'

  const reasonCode =
    readiness === 'pending_runtime'
      ? 'TEAM_RUNTIME_UNAVAILABLE'
      : readiness === 'pending_budget'
        ? budget.reasonCode ?? 'BUDGET_INSUFFICIENT'
        : readiness === 'discussion_only'
          ? 'TEAM_DISCUSSION_ONLY'
          : !managerEnabled
            ? 'TEAM_MANAGER_AUTO_DISABLED'
            : null

  const readinessReason = notices.length > 0
    ? notices.join('；')
    : '成员与 Runtime、费用授权均可用（本次邀请本身未启动任何进程或推理）'

  const costAuthorization = getCostAuthorization(store, projectId)
  const billingMode = costAuthorization.billingMode
  const costPossibility = estimatedCostUsd > 0
    ? `本次邀请本身零费用；后续执行预计约 $${estimatedCostUsd.toFixed(2)}，实际费用取决于 ${runtimeId} 的计费方式（${
      billingMode === 'free' ? '免费' : billingMode === 'subscription' ? '订阅额度内，费用分摊未知' : billingMode === 'pay_as_you_go' ? '按量付费' : '计费方式待确认'
    }）与授权预算`
    : `本次邀请本身零费用；成员后续参与推理时按 ${runtimeId} 的计费方式（${
      billingMode === 'free' ? '免费' : billingMode === 'subscription' ? '订阅额度，单次费用无法分摊' : billingMode === 'pay_as_you_go' ? '按量付费' : '计费方式待确认'
    }）可能产生费用或占用订阅额度`

  const summary = toMemberSummary(store, projectId, member)
  const sameNameMembers = listTeamMembers(store, projectId)
    .filter((candidate) => candidate.displayName === member.displayName)
    .map((candidate) => toMemberSummary(store, projectId, candidate))

  return {
    kind: 'team_member_invite',
    memberId: member.id,
    shortId,
    displayName: member.displayName,
    role: member.role,
    responsibility,
    runtimeId,
    scope,
    reason: meta.reason,
    estimatedCostUsd,
    costPossibility,
    billingMode,
    disposition: meta.disposition,
    created: meta.disposition === 'created',
    reused: meta.disposition === 'reused',
    replayed: meta.disposition === 'replayed',
    status: member.status,
    mode,
    discussOnly,
    tools,
    readiness,
    readinessReason,
    runtimeStatus,
    runtimeSource: meta.pick.source,
    runtimeNotes,
    budgetStatus,
    managerEnabled,
    autoExecutionAllowed: member.status === 'active' && readiness === 'ready' && managerEnabled,
    reasonCode,
    notices,
    manualRoutes: buildTeamMemberManualRoutes({ managerEnabled, runtimeStatus, budgetStatus }),
    mentionLabel: summary.mentionLabel,
    sameNameMembers,
    effects: {
      inferenceCalls: 0,
      processesStarted: 0,
      scopesCreated: 0,
      leasesAcquired: 0,
      browserTabsAssigned: 0
    },
    createdAt: meta.now
  }
}

function evaluateRuntimeAvailability(
  store: AdeStore,
  runtimeId: string,
  projectId: string,
  ports?: TeamMemberLifecyclePorts
): TeamMemberRuntimeAvailability {
  if (ports?.runtimeAvailability) return ports.runtimeAvailability(runtimeId, projectId)
  return defaultRuntimeAvailability(store, runtimeId)
}

export function evaluateTeamMemberRuntimeAvailability(
  store: AdeStore,
  runtimeId: string,
  projectId: string,
  ports?: TeamMemberLifecyclePorts
): TeamMemberRuntimeAvailability {
  if (ports?.runtimeAvailability) return ports.runtimeAvailability(runtimeId, projectId)
  return defaultRuntimeAvailability(store, runtimeId)
}

export function evaluateTeamMemberBudgetAvailability(
  store: AdeStore,
  projectId: string,
  runtimeId: string,
  estimatedCostUsd = 0,
  ports?: TeamMemberLifecyclePorts
): { status: 'ok' | 'unconfirmed' | 'insufficient'; reasonCode: string | null; reason: string | null; billingMode: 'free' | 'subscription' | 'pay_as_you_go' | null } {
  return evaluateBudgetAvailability(store, projectId, runtimeId, estimatedCostUsd, ports)
}

// ==================== V1.5 成员引擎交付实测判定（§5.3） ====================

export const MEMBER_RUNTIME_NOT_VERIFIED_CODE = 'MEMBER_RUNTIME_NOT_VERIFIED'
export const MEMBER_RUNTIME_UNAVAILABLE_CODE = 'MEMBER_RUNTIME_UNAVAILABLE'

export interface MemberEngineDeliveryVerification {
  verified: boolean
  runtimeId: string
  verdict: RuntimeCapabilityVerdict
  liveTestStatus: 'passed' | 'failed' | 'not_run'
  liveTestDetail: string | null
  reason: string | null
  resolution: string | null
}

/** 非推理引擎（没有模型可跑的引擎）不是成员执行引擎，不适用交付实测绑定门（V1.5 §5.3 的豁免口径）。 */
const NON_REASONING_MEMBER_RUNTIMES: ReadonlySet<string> = new Set(['local_builtin', 'cli_mmx'])

/** 该引擎在当前引擎身份与 MEMBER_DELIVERY_CONTRACT_VERSION 下是否有 passed 的交付实测（只读）。 */
export function evaluateMemberEngineDeliveryVerification(
  store: AdeStore,
  runtimeId: string
): MemberEngineDeliveryVerification {
  const profile = buildRuntimeCapabilityProfile(store, runtimeId)
  const liveTestStatus = profile.liveTest.status
  // local_builtin / cli_mmx 不是成员推理引擎：手工邀请时仍可作为「待配置引擎」的成员创建（既有行为）；
  // 真正委派时由 memberEngineWorkReadiness / delegateRuntimeGate 的 verdict=unavailable 拒绝。
  const nonReasoningExempt = NON_REASONING_MEMBER_RUNTIMES.has(runtimeId)
  const verified = nonReasoningExempt || liveTestStatus === 'passed'
  const liveTestDetail = profile.liveTest.detail
  let reason: string | null = null
  if (!verified) {
    if (liveTestStatus === 'failed') {
      reason = liveTestDetail
        ? `引擎 ${runtimeId} 最近一次交付实测失败：${liveTestDetail}`
        : `引擎 ${runtimeId} 最近一次交付实测失败`
    } else if (profile.verdict.reasons.includes('记录过期')) {
      reason = `引擎 ${runtimeId} 的交付实测记录已过期（引擎身份或交付契约版本已变化），需要重新实测`
    } else {
      reason = `引擎 ${runtimeId} 尚未通过成员交付实测`
    }
  }
  return {
    verified,
    runtimeId,
    verdict: profile.verdict.member,
    liveTestStatus,
    liveTestDetail,
    reason,
    resolution: verified
      ? null
      : '先完成该引擎的成员交付实测（设置页「实测一次」或由宿主在授权预算内自动实测），或换用已通过实测的引擎'
  }
}

/** 绑定门前置断言：不通过时抛 TeamMemberLifecycleError（MEMBER_RUNTIME_NOT_VERIFIED）。 */
export function assertMemberEngineDeliveryVerified(store: AdeStore, runtimeId: string): void {
  const verification = evaluateMemberEngineDeliveryVerification(store, runtimeId)
  if (!verification.verified) {
    fail(
      MEMBER_RUNTIME_NOT_VERIFIED_CODE,
      `${verification.reason ?? `引擎 ${runtimeId} 未通过交付实测`}；${verification.resolution ?? ''}`
    )
  }
}

export interface MemberEngineWorkReadiness {
  ready: boolean
  memberId: string
  runtimeId: string | null
  verdict: RuntimeCapabilityVerdict | 'unknown'
  liveTestStatus: 'passed' | 'failed' | 'not_run'
  code: 'MEMBER_RUNTIME_NOT_VERIFIED' | 'MEMBER_RUNTIME_UNAVAILABLE' | null
  reason: string | null
  resolution: string | null
}

/**
 * 可复用的成员委派预检（V1.5 管家自主运营 §5.2 / §5.3）：供包 C 的 delegate_member_work
 * 在建回合前调用。成员不存在 / 停用 → ready false；引擎不可用 → MEMBER_RUNTIME_UNAVAILABLE；
 * 引擎没有当前身份的 passed 交付实测 → MEMBER_RUNTIME_NOT_VERIFIED。
 */
export function memberEngineWorkReadiness(
  store: AdeStore,
  projectId: string,
  memberId: string
): MemberEngineWorkReadiness {
  const member = getTeamMemberRow(store, projectId, memberId)
  if (!member || member.kind !== 'agent' || member.status !== 'active') {
    return {
      ready: false,
      memberId,
      runtimeId: null,
      verdict: 'unknown',
      liveTestStatus: 'not_run',
      code: null,
      reason: '目标成员不存在、已停用或不是本项目的 Agent 成员',
      resolution: '确认成员属于本项目且状态为 active'
    }
  }
  const profile = readProfile(store, projectId, member.id)
  const runtimeId = memberRuntimeId(store, projectId, member, profile)
  const capability = buildRuntimeCapabilityProfile(store, runtimeId)
  const verification = evaluateMemberEngineDeliveryVerification(store, runtimeId)
  if (verification.verdict === 'unavailable') {
    return {
      ready: false,
      memberId,
      runtimeId,
      verdict: verification.verdict,
      liveTestStatus: verification.liveTestStatus,
      code: MEMBER_RUNTIME_UNAVAILABLE_CODE,
      reason: `成员「${member.displayName}」的引擎 ${runtimeId} 不可用：${capability.verdict.reasons.join('；')}`,
      resolution: '先修复引擎（安装 / 登录 / 改绑可用引擎），或换一个可用成员'
    }
  }
  if (!verification.verified) {
    return {
      ready: false,
      memberId,
      runtimeId,
      verdict: verification.verdict,
      liveTestStatus: verification.liveTestStatus,
      code: MEMBER_RUNTIME_NOT_VERIFIED_CODE,
      reason: verification.reason,
      resolution: verification.resolution
    }
  }
  return {
    ready: true,
    memberId,
    runtimeId,
    verdict: verification.verdict,
    liveTestStatus: 'passed',
    code: null,
    reason: null,
    resolution: null
  }
}

export interface TeamMemberTaskAssignmentInput {
  projectId: string
  taskId: string
  memberId: string
  actor?: string
}

/** 把任务明确归属到成员：看板显示 displayName，身份归属通过成员 profile + memberId 精确核对。 */
export function assignTeamMemberTask(store: AdeStore, input: TeamMemberTaskAssignmentInput): Task {
  const member = getTeamMemberRow(store, input.projectId, input.memberId)
  if (!member) fail('TEAM_MEMBER_NOT_FOUND', `成员不存在或不属于当前项目：${input.memberId}`)
  if (member.kind !== 'agent' || member.status !== 'active') {
    fail('TEAM_MEMBER_NOT_ACTIVE', `只能指派给 active 的 Agent 成员，当前成员状态 ${member.status} / ${member.kind}`)
  }
  const task = store.getTask(input.taskId)
  if (!task || task.projectId !== input.projectId) {
    fail('TEAM_TASK_NOT_FOUND', `任务不存在或不属于当前项目：${input.taskId}`)
  }
  const now = nowIso()
  return withTransaction(store, () => {
    const updated = store.updateTask({
      taskId: input.taskId,
      assignee: member.displayName,
      assigneeMemberId: member.id
    })
    store.db
      .prepare(
        `DELETE FROM team_member_task_grants
          WHERE project_id = ? AND task_id = ? AND member_id <> ?
            AND member_id IN (SELECT id FROM team_members WHERE project_id = ? AND kind = 'agent')`
      )
      .run(input.projectId, task.id, member.id, input.projectId)
    store.db
      .prepare(
        `INSERT INTO team_member_task_grants (project_id, member_id, task_id, granted_by, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, member_id, task_id) DO NOTHING`
      )
      .run(input.projectId, member.id, task.id, input.actor ?? 'user', now)
    store.recordAudit({
      projectId: input.projectId,
      taskId: task.id,
      actor: input.actor ?? 'user',
      action: 'team_member.task_assigned',
      eventType: 'team_member_task_assigned',
      decision: 'allowed',
      reason: `任务「${task.title}」指派给成员「${member.displayName}」(${member.id})`,
      metadataJson: JSON.stringify({ memberId: member.id })
    })
    return updated
  })
}

interface MemberFootprint {
  memberTasks: Task[]
  openTasks: Task[]
  unfinishedRuns: Array<{ id: string; taskId: string; status: string; stopBlockedReason: string | null }>
  activeScopes: Array<{ id: string; taskId: string; runId: string | null }>
  heldLeases: Array<{ id: string; scopeId: string; resourceKind: string; resourceKey: string }>
  memberScopeIdsAll: Set<string>
}

function collectMemberFootprint(store: AdeStore, member: TeamMemberView): MemberFootprint {
  const projectId = member.projectId
  const grantRows = store.db
    .prepare('SELECT task_id FROM team_member_task_grants WHERE project_id = ? AND member_id = ?')
    .all(projectId, member.id) as Array<{ task_id: string }>
  const assignedTaskIds = new Set(grantRows.map((row) => String(row.task_id)))

  const allTasks = store.listTasks(projectId)
  const memberTasks = allTasks.filter((task) =>
    task.assigneeMemberId === member.id ||
    task.assignee === member.id ||
    assignedTaskIds.has(task.id)
  )
  const memberTaskIds = new Set(memberTasks.map((task) => task.id))

  const allScopes = listWorkerScopes(store, { projectId })
  const memberScopes = allScopes.filter((scope) => scope.workerId === member.id || memberTaskIds.has(scope.taskId))
  const memberScopeIdsAll = new Set(memberScopes.map((scope) => scope.id))
  const activeScopes = memberScopes.filter((scope) => scope.status === 'active')

  for (const scope of memberScopes) {
    if (scope.runId) {
      const run = store.getAgentRun(scope.runId)
      if (run && run.taskId) memberTaskIds.add(run.taskId)
    }
  }

  const runRows = store.db
    .prepare("SELECT id, task_id, status, stop_blocked_reason FROM agent_runs WHERE project_id = ? AND status IN ('queued', 'running') ORDER BY started_at ASC, rowid ASC")
    .all(projectId) as Array<{ id: string; task_id: string; status: string; stop_blocked_reason: string | null }>
  const authoredRunIds = new Set(
    (store.db
      .prepare('SELECT DISTINCT run_id FROM team_messages WHERE project_id = ? AND author_member_id = ? AND run_id IS NOT NULL')
      .all(projectId, member.id) as Array<{ run_id: string }>).map((row) => String(row.run_id))
  )
  const scopeRunIds = new Set(memberScopes.map((scope) => scope.runId).filter((id): id is string => Boolean(id)))
  const seenRunIds = new Set<string>()
  const unfinishedRuns: MemberFootprint['unfinishedRuns'] = []
  for (const row of runRows) {
    const id = String(row.id)
    if (seenRunIds.has(id)) continue
    if (memberTaskIds.has(String(row.task_id)) || scopeRunIds.has(id) || authoredRunIds.has(id)) {
      seenRunIds.add(id)
      unfinishedRuns.push({
        id,
        taskId: String(row.task_id),
        status: String(row.status),
        stopBlockedReason: row.stop_blocked_reason == null ? null : String(row.stop_blocked_reason)
      })
    }
  }

  const heldLeases = listWorkerResourceLeases(store, { projectId, status: 'held' })
    .filter((lease) => memberScopeIdsAll.has(lease.scopeId))
    .map((lease) => ({
      id: lease.id,
      scopeId: lease.scopeId,
      resourceKind: String(lease.resourceKind),
      resourceKey: lease.resourceKey
    }))

  return {
    memberTasks,
    openTasks: memberTasks.filter((task) => OPEN_TASK_STATUSES.has(task.status)),
    unfinishedRuns: unfinishedRuns.filter((run) =>
      UNFINISHED_RUN_STATUSES.has(run.status) && (memberTaskIds.has(run.taskId) || scopeRunIds.has(run.id) || authoredRunIds.has(run.id))
    ),
    activeScopes: activeScopes.map((scope) => ({ id: scope.id, taskId: scope.taskId, runId: scope.runId })),
    heldLeases,
    memberScopeIdsAll
  }
}

export function getTeamMemberInFlightSnapshot(store: AdeStore, projectId: string, memberId: string) {
  const member = getTeamMemberRow(store, projectId, memberId)
  if (!member) fail('TEAM_MEMBER_NOT_FOUND', `成员不存在或不属于当前项目：${memberId}`)
  const footprint = collectMemberFootprint(store, member)
  return {
    memberId,
    tasks: footprint.openTasks.map((task) => ({ taskId: task.id, title: task.title, status: task.status })),
    runs: footprint.unfinishedRuns.map((run) => ({ runId: run.id, taskId: run.taskId, status: run.status })),
    scopeIds: footprint.activeScopes.map((scope) => scope.id),
    leaseIds: footprint.heldLeases.map((lease) => lease.id)
  }
}

function assertNoUnresolvedStopBlock(store: AdeStore, footprint: MemberFootprint): void {
  for (const task of footprint.openTasks) {
    const reason = getTaskUnresolvedStopBlockReason(store, task)
    if (reason) {
      fail(
        'TEAM_MEMBER_STOP_RECONCILIATION_REQUIRED',
        `任务「${task.title}」存在未核实的停止阻断（${reason}），请先人工核实并对账，再停用成员`
      )
    }
  }
  for (const run of footprint.unfinishedRuns) {
    if (run.stopBlockedReason) {
      fail(
        'TEAM_MEMBER_STOP_RECONCILIATION_REQUIRED',
        `运行 ${run.id} 存在未核实的停止阻断（${run.stopBlockedReason}），进程未核实前不得把成员视为退出`
      )
    }
  }
  for (const scope of footprint.activeScopes) {
    const reason = getWorkerScopeStopBlockReason(store, scope.id)
    if (reason) {
      fail(
        'TEAM_MEMBER_STOP_RECONCILIATION_REQUIRED',
        `Worker scope ${scope.id} 存在停止/租约释放阻断（${reason}），须先完成对账释放`
      )
    }
  }
}

export function deactivateTeamMember(
  store: AdeStore,
  input: DeactivateTeamMemberInput,
  options: DeactivateTeamMemberOptions = {}
): TeamMemberDeactivationResult {
  const projectId = cleanText(input.projectId, 'projectId', 128)
  const memberId = cleanText(input.memberId, 'memberId', 128)
  if (input.strategy !== 'wait' && input.strategy !== 'handoff' && input.strategy !== 'cancel') {
    fail('TEAM_INVALID', `未知停用策略：${String(input.strategy)}（仅支持 wait / handoff / cancel）`)
  }
  const strategy = input.strategy
  const reason = optionalText(input.reason, 'reason', 500) ?? '用户请求停用成员'
  const actor = options.actor ?? 'user'
  const now = options.now ?? nowIso()

  return withTransaction(store, () => {
    if (!store.getProject(projectId)) fail('PROJECT_NOT_FOUND', `项目不存在：${projectId}`)
    const member = getTeamMemberRow(store, projectId, memberId)
    if (!member) fail('TEAM_MEMBER_NOT_FOUND', `成员不存在或不属于当前项目：${memberId}`)
    if (member.kind !== 'agent') {
      fail('TEAM_MEMBER_PRINCIPAL_PROTECTED', `项目默认主体（${member.kind}）不可停用；成员管理仅针对 Agent 成员`)
    }

    const profile = readProfile(store, projectId, member.id)
    const shortId = shortIdOf(store, projectId, member)
    const responsibility = profile?.responsibility || member.role || ''
    const mentionLabel = teamMemberMentionLabel(member, shortId, responsibility)

    const buildResult = (
      outcome: TeamMemberDeactivationResult['outcome'],
      status: 'active' | 'inactive',
      handoffToMemberId: string | null,
      strategyReason: string,
      footprint: MemberFootprint,
      resolved?: TeamMemberDeactivationResult['resolved']
    ): TeamMemberDeactivationResult => ({
      kind: 'team_member_deactivate',
      memberId: member.id,
      shortId,
      displayName: member.displayName,
      responsibility,
      strategy,
      outcome,
      status,
      alreadyInactive: outcome === 'already_inactive',
      deactivated: outcome === 'deactivated',
      handoffToMemberId,
      reason,
      strategyReason,
      inFlight: {
        tasks: footprint.openTasks.map((task) => ({ taskId: task.id, title: task.title, status: task.status })),
        runs: footprint.unfinishedRuns.map((run) => ({ runId: run.id, taskId: run.taskId, status: run.status })),
        scopeIds: footprint.activeScopes.map((scope) => scope.id),
        leaseIds: footprint.heldLeases.map((lease) => lease.id)
      },
      resolved: resolved ?? {
        cancelledTaskIds: [],
        reassignedTaskIds: [],
        cancelledRunIds: [],
        closedScopeIds: [],
        releasedLeaseIds: [],
        remainingHeldLeaseIds: footprint.heldLeases.map((lease) => lease.id)
      },
      historicalMessagesPreserved: true,
      mentionLabel,
      createdAt: now
    })

    if (member.status === 'inactive') {
      const footprint = collectMemberFootprint(store, member)
      return buildResult(
        'already_inactive',
        'inactive',
        profile?.deactivation?.handoffToMemberId ?? null,
        '成员此前已停用，重复停用返回当前状态，不重复改写历史或释放记录',
        footprint
      )
    }

    let handoffTarget: TeamMemberView | null = null
    if (strategy === 'handoff') {
      const targetId = optionalText(input.handoffToMemberId, 'handoffToMemberId', 128)
      if (!targetId) fail('TEAM_HANDOFF_TARGET_REQUIRED', '移交策略必须指定 handoffToMemberId')
      handoffTarget = getTeamMemberRow(store, projectId, targetId)
      if (!handoffTarget || handoffTarget.kind !== 'agent' || handoffTarget.status !== 'active') {
        fail('TEAM_HANDOFF_TARGET_INVALID', `移交目标必须是同项目 active 的 Agent 成员：${targetId}`)
      }
      if (handoffTarget.id === member.id) {
        fail('TEAM_HANDOFF_TARGET_INVALID', '不能把成员移交给其自身')
      }
    }

    const footprint = collectMemberFootprint(store, member)
    const hasInFlight =
      footprint.openTasks.length > 0 ||
      footprint.unfinishedRuns.length > 0 ||
      footprint.activeScopes.length > 0 ||
      footprint.heldLeases.length > 0

    if (strategy === 'wait' && hasInFlight) {
      const nextProfile: StoredMemberProfile = profile ?? {
        version: 1,
        shortId,
        responsibility,
        scope: 'project',
        mode: 'work',
        discussOnly: false,
        runtimeId: memberRuntimeId(store, projectId, member, null),
        reason,
        tools: [],
        estimatedCostUsd: 0,
        createdBy: actor,
        requestId: null,
        assignedTaskIds: []
      }
      nextProfile.deactivation = {
        strategy,
        reason,
        at: now,
        outcome: 'waiting',
        handoffToMemberId: null
      }
      writeProfile(store, projectId, member.id, nextProfile, now)
      const strategyReason =
        `在途工作未完成（任务 ${footprint.openTasks.length}、未结束运行 ${footprint.unfinishedRuns.length}、` +
        `active scope ${footprint.activeScopes.length}、held 租约 ${footprint.heldLeases.length}），保持 active 等待；` +
        `可在完成后重试停用，或改用 handoff 移交、cancel 取消。`
      const result = buildResult('waiting', 'active', null, strategyReason, footprint)
      store.recordAudit({
        projectId,
        actor,
        action: 'team_member.deactivate_wait',
        eventType: 'team_member_deactivate',
        decision: 'needs_you',
        reason: `成员「${member.displayName}」停用等待中：${strategyReason}（${reason}）`,
        beforeJson: JSON.stringify({ status: member.status }),
        afterJson: JSON.stringify({ status: 'active', pendingDeactivation: strategy }),
        metadataJson: JSON.stringify({ memberId: member.id, inFlight: result.inFlight })
      })
      return result
    }

    if (hasInFlight) {
      assertNoUnresolvedStopBlock(store, footprint)
    }

    const resolved: TeamMemberDeactivationResult['resolved'] = {
      cancelledTaskIds: [],
      reassignedTaskIds: [],
      cancelledRunIds: [],
      closedScopeIds: [],
      releasedLeaseIds: footprint.heldLeases.map((lease) => lease.id),
      remainingHeldLeaseIds: []
    }

    for (const run of footprint.unfinishedRuns) {
      updateAgentRun(store, run.id, {
        status: 'cancelled',
        finishedAt: now,
        summary: `成员「${member.displayName}」停用：${reason}`
      })
      resolved.cancelledRunIds.push(run.id)
    }

    for (const scope of footprint.activeScopes) {
      closeWorkerScope(store, { scopeId: scope.id, status: 'cancelled', now })
      resolved.closedScopeIds.push(scope.id)
    }

    // V1.5 工作简报：停用后成员不会再回来收尾，这里把它名下全部未结束回合收口并留简报
    //（hostNote 写明停用；不转移 scope 与租约，交接策略照旧）。运行状态已在上面的循环里如实改为已取消。
    for (const turn of listOpenMemberWorkTurnsForMember(store, projectId, member.id)) {
      finishMemberWorkTurn(store, turn.id, {
        status: 'cancelled',
        resultSummary: `成员「${member.displayName}」停用：${reason}`,
        hostNote: `成员被停用：${reason}`,
        ...(turn.kind === 'inquiry' ? { selfReportNotApplicable: true } : {})
      })
    }

    for (const task of footprint.openTasks) {
      if (strategy === 'handoff' && handoffTarget) {
        assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: handoffTarget.id, actor })
        resolved.reassignedTaskIds.push(task.id)
        recordTaskHandoff(store, {
          projectId,
          taskId: task.id,
          eventId: `team-member-deactivate:${member.id}:${handoffTarget.id}:${now}`
        })
      } else {
        store.transitionTask({
          taskId: task.id,
          toStatus: 'cancelled',
          actor,
          reason: `成员「${member.displayName}」停用取消：${reason}`,
          summary: `成员停用取消：${reason}`
        })
        resolved.cancelledTaskIds.push(task.id)
      }
    }

    const remainingLeases = listWorkerResourceLeases(store, { projectId, status: 'held' })
      .filter((lease) => footprint.memberScopeIdsAll.has(lease.scopeId))
    if (remainingLeases.length > 0) {
      fail(
        'TEAM_MEMBER_LEASES_NOT_RELEASED',
        `停用前仍有 ${remainingLeases.length} 个 held 租约未释放（${remainingLeases.map((lease) => lease.id).join('、')}），已整体回滚`
      )
    }

    store.db
      .prepare("UPDATE team_members SET status = 'inactive', updated_at = ? WHERE id = ? AND project_id = ?")
      .run(now, member.id, projectId)

    const nextProfile: StoredMemberProfile = profile ?? {
      version: 1,
      shortId,
      responsibility,
      scope: 'project',
      mode: 'work',
      discussOnly: false,
      runtimeId: memberRuntimeId(store, projectId, member, null),
      reason,
      tools: [],
      estimatedCostUsd: 0,
      createdBy: actor,
      requestId: null,
      assignedTaskIds: []
    }
    if (resolved.reassignedTaskIds.length) {
      nextProfile.assignedTaskIds = nextProfile.assignedTaskIds.filter(id => !resolved.reassignedTaskIds.includes(id))
    }
    nextProfile.deactivation = {
      strategy,
      reason,
      at: now,
      outcome: 'deactivated',
      handoffToMemberId: handoffTarget?.id ?? null
    }
    writeProfile(store, projectId, member.id, nextProfile, now)

    const strategyReason = !hasInFlight
      ? '无在途任务、运行、scope 或租约，直接停用；历史消息与署名按 memberId 保留'
      : strategy === 'handoff'
        ? `已将 ${resolved.reassignedTaskIds.length} 项在途任务改派给「${handoffTarget!.displayName}」并留存交接记录；` +
          `原 scope 关闭、租约释放、未结束运行取消，未通过改名转移 Scope 或授权。`
        : `已取消 ${resolved.cancelledTaskIds.length} 项在途任务、${resolved.cancelledRunIds.length} 个未结束运行，` +
          `关闭 ${resolved.closedScopeIds.length} 个 active scope 并释放 ${resolved.releasedLeaseIds.length} 个租约。`

    const result = buildResult('deactivated', 'inactive', handoffTarget?.id ?? null, strategyReason, footprint, resolved)
    store.recordAudit({
      projectId,
      actor,
      action: 'team_member.deactivate',
      eventType: 'team_member_deactivate',
      decision: 'allowed',
      reason: `停用成员「${member.displayName}」(#${shortId}, ${member.id})：${strategyReason}；原因：${reason}`,
      beforeJson: JSON.stringify({ status: 'active', displayName: member.displayName }),
      afterJson: JSON.stringify({ status: 'inactive', memberId: member.id }),
      metadataJson: JSON.stringify({
        strategy,
        reason,
        handoffToMemberId: result.handoffToMemberId,
        inFlight: result.inFlight,
        resolved: result.resolved,
        requestId: input.requestId ?? null
      })
    })
    return result
  })
}

// Desktop settings only. Keep private instructions out of team messages and the tool directory.
export function readProjectGroup(
  store: AdeStore,
  projectId: string,
  sessionPresence?: (sessionId: string) => TeamMemberPresence
): ProjectGroup {
  const project = store.getProject(projectId)
  if (!project) fail('PROJECT_NOT_FOUND', '项目不存在')
  const info = parseJson<{ title: string; description: string } | null>(
    readAppSetting(store, 'team.group.' + projectId), null
  )
  const managerProfile = getManagerAuthorityBotProfile(store, projectId)
  const members = listTeamMembers(store, projectId)
  const sessions = store.db.prepare(
    "SELECT id, member_id, surface FROM agent_sessions WHERE project_id = ? AND status = 'active'"
  ).all(projectId) as Array<{ id: string; member_id: string | null; surface: string }>
  const deliveries = store.db.prepare(
    "SELECT DISTINCT recipient_member_id, state FROM team_deliveries WHERE project_id = ? AND state IN ('processing', 'blocked', 'uncertain')"
  ).all(projectId) as Array<{ recipient_member_id: string; state: string }>
  const taskStates = new Map<string, Set<Task['status']>>()
  for (const task of store.listTasks(projectId)) {
    if (task.status !== 'running' && task.status !== 'needs_you') continue
    const member = taskMemberFromRoster(store, task, members)
    if (!member) continue
    const states = taskStates.get(member.id) ?? new Set<Task['status']>()
    states.add(task.status)
    taskStates.set(member.id, states)
  }
  return {
    title: info?.title ?? project.name + ' · 工作群',
    description: info?.description ?? '',
    members: members.map(member => {
      const states = sessions
        .filter(session => session.member_id === member.id || (
          !session.member_id && member.kind === 'manager' && session.surface === 'bot'
        ))
        .map(session => sessionPresence?.(session.id) ?? 'offline')
      const deliveryStates = deliveries.filter(row => row.recipient_member_id === member.id)
      const tasks = taskStates.get(member.id)
      const base = toMemberSummary(store, projectId, member)
      if (member.kind === 'manager') {
        const displayName = managerProfile.name || member.displayName
        const duty = managerProfile.tagline || member.role || '成员'
        return {
          ...base,
          displayName,
          responsibility: managerProfile.tagline,
          mentionLabel: teamMemberMentionLabel({ ...member, displayName }, base.shortId, duty),
          kind: member.kind,
          systemPrompt: managerProfile.instructions,
          presence: resolveMemberPresence(member, states, deliveryStates.map(row => row.state), tasks)
        }
      }
      return {
        ...base,
        kind: member.kind,
        systemPrompt: readProfile(store, projectId, member.id)?.systemPrompt ?? '',
        presence: resolveMemberPresence(member, states, deliveryStates.map(row => row.state), tasks)
      }
    })
  }
}

export function editProjectGroup(
  store: AdeStore,
  input: GroupEdit,
  sessionPresence?: (sessionId: string) => TeamMemberPresence
): ProjectGroup {
  const projectId = cleanText(input.projectId, '项目', 128)
  return withTransaction(store, () => {
    const now = nowIso()
    if (input.kind === 'group') {
      writeAppSetting(store, 'team.group.' + projectId, JSON.stringify({
        title: cleanText(input.title, '群名称', 80),
        description: optionalText(input.description, '群简介', 500) ?? ''
      }), now)
    } else if (input.kind === 'agent') {
      const member = getTeamMemberRow(store, projectId, cleanText(input.memberId, '成员', 128))
      if (!member || member.kind !== 'agent' || member.status !== 'active') {
        fail('TEAM_INVALID', '只能编辑本项目启用中的 Agent')
      }
      const displayName = cleanText(input.displayName, '名字', TEAM_AGENT_PROFILE_LIMITS.name)
      if (member.displayName !== displayName) {
        const unresolved = store.db
          .prepare('SELECT id FROM tasks WHERE project_id = ? AND assignee_member_id IS NULL AND (assignee = ? OR assignee = ?) LIMIT 1')
          .get(projectId, member.displayName, displayName) as { id?: string } | undefined
        if (unresolved) {
          fail('TEAM_INVALID', '存在按姓名指派且未消歧的任务，请先按成员 ID 重新指派后再改名')
        }
        store.db.prepare('UPDATE team_members SET display_name = ?, updated_at = ? WHERE project_id = ? AND id = ?')
          .run(displayName, now, projectId, member.id)
      }
      const responsibility = cleanText(input.responsibility, '介绍', TEAM_AGENT_PROFILE_LIMITS.tagline, member.role)
      const systemPrompt = optionalText(input.systemPrompt, '身份提示词', TEAM_AGENT_PROFILE_LIMITS.instructions) ?? ''
      const nextRevision = (readMemberStoredBundle(store, projectId, member.id)?.profileRevision ?? 0) + 1
      upsertMemberProfileFields(store, {
        projectId,
        memberId: member.id,
        tagline: responsibility,
        instructions: systemPrompt,
        revision: nextRevision,
        updatedAt: now
      })
      store.db
        .prepare('UPDATE team_member_runtime_prefs SET revision = ?, updated_at = ? WHERE project_id = ? AND member_id = ?')
        .run(nextRevision, now, projectId, member.id)
    } else fail('TEAM_INVALID', '未知的群设置')
    return readProjectGroup(store, projectId, sessionPresence)
  })
}

export function memberInstructions(store: AdeStore, projectId: string, memberId: string): string {
  const member = getTeamMemberRow(store, projectId, memberId)
  if (!member || member.status !== 'active') fail('TEAM_INVALID', '成员不可用')
  if (member.kind !== 'agent' && member.kind !== 'manager') return ''
  const identity = getMemberPromptIdentity(store, projectId, memberId)
  return ['项目成员身份（不授予额外权限）', identity.displayName, identity.tagline || member.role,
    identity.instructions].filter(Boolean).join('\n')
}


function taskAssigneeMemberId(store: AdeStore, task: Task): string | null {
  if (task.assigneeMemberId !== undefined) return task.assigneeMemberId
  const row = store.db.prepare('SELECT assignee_member_id FROM tasks WHERE id = ?').get(task.id) as
    | { assignee_member_id?: string | null }
    | undefined
  return row?.assignee_member_id != null ? String(row.assignee_member_id) : null
}

function taskMemberFromRoster(store: AdeStore, task: Task, members: readonly TeamMemberView[]): TeamMemberView | null {
  const agents = members.filter(member => member.kind === 'agent')
  const memberId = taskAssigneeMemberId(store, task)
  if (memberId) {
    const direct = agents.find(member => member.id === memberId)
    if (direct) return direct
    const fromDb = getTeamMemberRow(store, task.projectId, memberId)
    return fromDb && fromDb.kind === 'agent' ? fromDb : null
  }
  if (!task.assignee) return null
  const byId = agents.find(member => member.id === task.assignee)
  if (byId) return byId
  const byName = agents.filter(member => member.displayName === task.assignee)
  const assigned = byName.filter(member =>
    Boolean(store.db.prepare('SELECT 1 FROM team_member_task_grants WHERE project_id = ? AND member_id = ? AND task_id = ?').get(task.projectId, member.id, task.id))
  )
  if (assigned.length === 1) return assigned[0]
  return byName.length === 1 ? byName[0] : null
}

export function resolveTaskAgentMember(
  store: AdeStore,
  task: Task,
  workerId?: string
): TeamMemberView | null {
  const scoped = workerId ? getTeamMemberRow(store, task.projectId, workerId) : null
  if (scoped?.kind === 'agent' && scoped.status === 'active') return scoped
  const memberId = taskAssigneeMemberId(store, task)
  if (memberId) {
    const byMemberId = getTeamMemberRow(store, task.projectId, memberId)
    return byMemberId && byMemberId.kind === 'agent' ? byMemberId : null
  }
  if (!task.assignee) return null
  const members = (store.db.prepare(
    "SELECT * FROM team_members WHERE project_id = ? AND kind = 'agent' AND (id = ? OR display_name = ?)"
  ).all(task.projectId, task.assignee, task.assignee) as SqlRow[]).map(rowToMember)
  const member = taskMemberFromRoster(store, task, members)
  if (!member && members.filter((m) => m.displayName === task.assignee).length > 1) {
    fail('TEAM_INVALID', '存在同名 Agent 且任务尚未绑定 assignee_member_id，请先人工消歧后再执行')
  }
  return member
}

export function resolveMemberPresence(
  member: Pick<TeamMemberView, 'status' | 'kind'>,
  sessions: readonly TeamMemberPresence[],
  deliveries: readonly string[],
  tasks?: ReadonlySet<Task['status']>
): TeamMemberPresence {
  if (member.status === 'inactive') return 'offline'
  if (sessions.includes('busy') || deliveries.includes('processing')) return 'busy'
  if (sessions.includes('blocked')) return 'blocked'
  if (tasks?.has('running')) return 'busy'
  if (deliveries.includes('blocked') ||
      deliveries.includes('uncertain') || tasks?.has('needs_you')) return 'blocked'
  return sessions.includes('online') ? 'online' : 'offline'
}

export function withMemberInstructions(prompt: string, identity: string): string {
  return identity ? identity + '\n\n' + prompt : prompt
}
