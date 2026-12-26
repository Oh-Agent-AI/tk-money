/**
 * REL-03 / CLEANUP-01: unified execution context and authorization decision.
 *
 * One decision entry for Grant / Permission checks instead of per-surface or
 * per-purpose branches:
 * - the execution context and grant reference are host-bound (never taken from
 *   model output or driver permission titles);
 * - panel / bot / task_run share the same rules; purpose and surface stay as
 *   ownership / display / lifecycle labels only;
 * - existing grants (WorkspaceTaskAuthorization, explicit interactive
 *   project/session grants, WorkerScope lease fences) and the host-verified
 *   capability passport are the only inputs to the decision.
 *
 * Keep this file free of Node built-ins: renderer/shared bundles import it.
 */

import type { AgentCapabilityKey, AgentCapabilitySnapshot } from './agent-capabilities'
import { resolveAgentCapability } from './agent-capabilities'
import {
  workspaceTaskAuthorizationDenial,
  type WorkspaceTaskAuthorization,
  type WorkspaceTaskAuthorizationCheck
} from './workspace-task-authorization'

/** Host-bound resource context for one execution (session or business run). */
export interface ExecutionResourceContext {
  projectId: string
  /** Business runs only; interactive sessions have no fake Task/Run. */
  runId?: string
  taskId?: string
  orderId?: string
  /** Existing authorization or collaboration scope reference. */
  scopeId: string
  /** Present for sessions; task-level guardrail checks bind project/task/run instead. */
  sessionId?: string
  /** Only set when the host can trust the caller identity; never from model output. */
  callerId?: string
  /** Trace only; never a permission level. */
  parentAgentId?: string
  /** Host-issued grant reference that must match the grant being evaluated. */
  grantRef: string
  /** Host-observed WorkerScope/lease binding (trusted caller adaptation). */
  workerId?: string
  workerScopeId?: string
  leaseFence?: number
  leaseExpiresAt?: string
}

export interface ExecutionGrantRule {
  /** Concrete action id (e.g. file.read, shell.command, tool name) or '*'. */
  action: string
  decision: 'allow' | 'needs_approval' | 'deny'
  /** True when the requested path/cwd must stay inside the grant workspace root. */
  workspaceScoped?: boolean
  /** Only auto-allow when this capability is host-verified in the effective passport. */
  requiresVerifiedCapability?: AgentCapabilityKey
  reason?: string
}

export interface ExecutionGrant {
  grantRef: string
  projectId: string
  taskId?: string
  runId?: string
  orderId?: string
  sessionId?: string
  scopeId: string
  status: 'active' | 'revoked' | 'expired'
  expiresAt?: string
  revokedReason?: string
  /** Optional fence expected for this grant (e.g. WorkerScope lease fence). */
  fence?: number
  workerId?: string
  workerScopeId?: string
  workspaceRoot?: string
  /** Existing HC-06/HC-07 task authorization; only consulted when covered by this grant. */
  workspaceAuthorization?: WorkspaceTaskAuthorization
  /** Allowed origins for explicit browser/network grants; absent means not covered. */
  allowedOrigins?: readonly string[]
  /** Host-verified effective capability passport (driver declaration merged with host records). */
  capabilityPassport?: AgentCapabilitySnapshot | null
  /** Declarative action rules compiled by the host. */
  rules: readonly ExecutionGrantRule[]
  /** Audit labels only - never authorization inputs. */
  labels?: { purpose?: string; surface?: string }
}

/** Concrete action/resource binding carried by a driver permission request. */
export interface DriverPermissionActionBinding {
  action: string
  /** Untrusted resource hints from the driver protocol; compared to host scope only. */
  paths?: string[]
  cwd?: string
  origins?: string[]
  /** Protocol kind/method for audit only. */
  protocolKind?: string
}

/**
 * REL-04: host-bound action ids for the minimal ADE MCP tools. Rules are
 * compiled into the same host grant as driver permissions / workspace tools;
 * MCP tool calls go through decideExecutionAuthorization like every other path.
 */
export const ADE_MCP_ACTIONS = {
  workOrderRead: 'mcp.ade.work_order.read',
  artifactRead: 'mcp.ade.artifact.read',
  artifactReadContent: 'mcp.ade.artifact.read_content',
  deliverySubmit: 'mcp.ade.delivery.submit',
  // REL-05: host-mediated workspace file access and controlled read-only browser research.
  workspaceRead: 'mcp.ade.workspace.read',
  workspaceWrite: 'mcp.ade.workspace.write',
  browserResearch: 'mcp.ade.browser.research',
  // 管家动作化（spec §6.1）：管家级工具由管家对话里的模型提出、宿主执行；
  // 定目标只出计划预览，创建任务仍要 CEO 确认。只加进交互式会话授权，
  // 任务运行的 Run 授权不含它们。
  botGoalPropose: 'mcp.ade.bot.goal.propose',
  botStatusReport: 'mcp.ade.bot.status.report',
  botExecutionPause: 'mcp.ade.bot.execution.pause',
  botExecutionResume: 'mcp.ade.bot.execution.resume',
  botProjectRead: 'mcp.ade.bot.project.read',
  botWorkOrderPropose: 'mcp.ade.bot.work_order.propose',
  botMetricsRecord: 'mcp.ade.bot.metrics.record',
  // 管家浏览器交互（ZCode Browser Use 风格）：只对管家对话开放，来源必须由项目级授权批准。
  botBrowserUse: 'mcp.ade.bot.browser.use',
  // 05D D4：Workflow 管家工具（状态 / 取消 / 决定 / 重试）的动作 id。与上面的管家级工具
  // 同一套边界：由管家对话里的模型提出、宿主按会话绑定的项目执行，只加进交互式会话授权；
  // 工具面对模型的可见性由宿主 MCP 服务按 ADE_WORKFLOW_KIT_TOOLS 开关核对，不在这里分支。
  // 项目身份永远来自会话绑定：动作里没有也不接受 projectId 参数。
  botWorkflowStatus: 'mcp.ade.bot.workflow.status',
  botWorkflowCancel: 'mcp.ade.bot.workflow.cancel',
  botWorkflowDecision: 'mcp.ade.bot.workflow.decision',
  botWorkflowRetry: 'mcp.ade.bot.workflow.retry',
  // 会话上下文检索（V1.5 会话上下文期二 §6.4）：两个只读工具，走管家级工具的同一套边界
  // （交互式会话授权；会话绑定的项目；可见面只对 surface=bot 的管家对话开放）。
  botContextSearch: 'mcp.ade.bot.context.search',
  botContextRead: 'mcp.ade.bot.context.read'
} as const

export type ExecutionActionKind = 'workspace_tool' | 'driver_permission' | 'legacy_tool' | 'mcp_tool'

export interface ExecutionActionRequest {
  kind: ExecutionActionKind
  /** Concrete action id, e.g. file.read / shell.command / tool name. */
  action: string
  /** Untrusted resource hints; only compared against host-bound grant scope. */
  resources?: {
    paths?: string[]
    cwd?: string
    origins?: string[]
  }
  /** HC-06 workspace tool coverage check (host-built). */
  workspaceCheck?: WorkspaceTaskAuthorizationCheck
  /** Legacy tool-registry role policy retained until CLEANUP-04/REL-07. */
  legacyToolPolicy?: { toolName: string; allowedRoles: readonly string[]; agentRole: string }
  /** Caller-supplied fence (e.g. old lease fence); compared with host grant/context fence. */
  fence?: number
}

export type ExecutionAuthorizationCode =
  | 'allowed'
  | 'legacy_role_allowed'
  | 'context_invalid'
  | 'grant_mismatch'
  | 'cross_project'
  | 'revoked'
  | 'expired'
  | 'fence_stale'
  | 'forbidden'
  | 'scope_outside'
  | 'capability_unverified'
  | 'needs_approval'
  | 'legacy_role_denied'
  | 'workspace_denied'

export interface ExecutionAuthorizationDecision {
  decision: 'allow' | 'needs_approval' | 'deny'
  allowed: boolean
  requiresApproval: boolean
  code: ExecutionAuthorizationCode
  reason: string
  approvalKind?: 'driver_permission' | 'execution_action'
  grantRef?: string
}

function deny(
  code: ExecutionAuthorizationCode,
  reason: string,
  grantRef?: string
): ExecutionAuthorizationDecision {
  return {
    decision: 'deny',
    allowed: false,
    requiresApproval: false,
    code,
    reason,
    ...(grantRef ? { grantRef } : {})
  }
}

function needsApproval(
  code: ExecutionAuthorizationCode,
  reason: string,
  grantRef?: string
): ExecutionAuthorizationDecision {
  return {
    decision: 'needs_approval',
    allowed: false,
    requiresApproval: true,
    approvalKind: 'execution_action',
    code,
    reason,
    ...(grantRef ? { grantRef } : {})
  }
}

function allowDecision(
  code: ExecutionAuthorizationCode,
  reason: string,
  grantRef?: string
): ExecutionAuthorizationDecision {
  return {
    decision: 'allow',
    allowed: true,
    requiresApproval: false,
    code,
    reason,
    ...(grantRef ? { grantRef } : {})
  }
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * Verify the host-bound context/grant identity, status, expiry and lease fence.
 * Exported separately so other paths (e.g. answering a pending permission) can
 * re-check whether the authorization is still active.
 */
export function executionAuthorizationGrantState(
  context: ExecutionResourceContext | null | undefined,
  grant: ExecutionGrant | null | undefined,
  nowMs: number = Date.now()
): ExecutionAuthorizationDecision | null {
  if (!context || !grant) {
    return deny('context_invalid', '缺少宿主绑定的执行上下文或授权引用')
  }
  if (
    !nonEmpty(context.projectId) ||
    !nonEmpty(context.scopeId) ||
    !nonEmpty(context.grantRef)
  ) {
    return deny('context_invalid', '执行上下文缺少项目、范围或授权引用（须由宿主绑定）')
  }
  if (!nonEmpty(grant.grantRef) || !nonEmpty(grant.projectId) || !nonEmpty(grant.scopeId)) {
    return deny('context_invalid', '授权记录缺少项目、范围或授权引用')
  }
  if (grant.grantRef !== context.grantRef) {
    return deny('grant_mismatch', '授权引用不匹配：宿主上下文为 ' + context.grantRef + '，授权为 ' + grant.grantRef, grant.grantRef)
  }
  if (grant.projectId !== context.projectId) {
    return deny('cross_project', '项目不匹配：授权属于项目 ' + grant.projectId + '，请求项目为 ' + context.projectId, grant.grantRef)
  }
  if (grant.scopeId !== context.scopeId) {
    return deny('grant_mismatch', '授权范围不匹配：授权绑定 ' + grant.scopeId + '，请求范围为 ' + context.scopeId, grant.grantRef)
  }
  if ((grant.runId ?? null) !== (context.runId ?? null)) {
    return deny(
      'grant_mismatch',
      grant.runId
        ? 'Run 不匹配：授权属于 ' + grant.runId + '，请求 Run 为 ' + (context.runId ?? '无')
        : '交互式授权不绑定业务 Run，拒绝以 Run 上下文复用',
      grant.grantRef
    )
  }
  if ((grant.taskId ?? null) !== (context.taskId ?? null)) {
    return deny(
      'grant_mismatch',
      grant.taskId
        ? '任务不匹配：授权属于 ' + grant.taskId + '，请求任务为 ' + (context.taskId ?? '无')
        : '交互式授权不绑定业务任务，拒绝以任务上下文复用',
      grant.grantRef
    )
  }
  if ((grant.orderId ?? null) !== (context.orderId ?? null)) {
    return deny('grant_mismatch', '工单不匹配：授权与宿主上下文的工单范围不一致', grant.grantRef)
  }
  if ((grant.sessionId ?? null) !== (context.sessionId ?? null)) {
    return deny('grant_mismatch', '会话不匹配：授权与宿主上下文的会话归属不一致', grant.grantRef)
  }
  if (grant.fence !== undefined && context.leaseFence === undefined) {
    return deny('fence_stale', '缺少当前租约 fence：带 fence 的授权不能脱离宿主租约执行', grant.grantRef)
  }
  if (grant.fence !== undefined && context.leaseFence !== undefined && grant.fence !== context.leaseFence) {
    return deny('fence_stale', '旧 fence 被拒绝：授权要求 fence ' + grant.fence + '，当前租约 fence 为 ' + context.leaseFence, grant.grantRef)
  }
  if (grant.workerId && context.workerId && grant.workerId !== context.workerId) {
    return deny('fence_stale', '旧 Worker 身份被拒绝：授权绑定 ' + grant.workerId + '，当前为 ' + context.workerId, grant.grantRef)
  }
  if (grant.workerScopeId && context.workerScopeId && grant.workerScopeId !== context.workerScopeId) {
    return deny('fence_stale', '旧协作 scope 被拒绝：授权与当前 Worker scope 不一致', grant.grantRef)
  }
  if (grant.status === 'revoked') {
    return deny('revoked', grant.revokedReason ?? '授权已撤销，不能继续获取新副作用授权', grant.grantRef)
  }
  if (grant.status === 'expired') {
    return deny('expired', '授权已过期，不能继续使用', grant.grantRef)
  }
  if (grant.expiresAt !== undefined) {
    const expires = Date.parse(grant.expiresAt)
    if (!Number.isFinite(expires) || nowMs >= expires) {
      return deny('expired', '授权已过期（有效期至 ' + grant.expiresAt + '）', grant.grantRef)
    }
  }
  if (context.leaseExpiresAt !== undefined) {
    const leaseExpires = Date.parse(context.leaseExpiresAt)
    if (!Number.isFinite(leaseExpires) || nowMs >= leaseExpires) {
      return deny('fence_stale', '租约已过期（到期时间 ' + context.leaseExpiresAt + '），旧执行者不能继续获取授权', grant.grantRef)
    }
  }
  return null
}

function normalizePathForCompare(input: string): string {
  return input.split(String.fromCharCode(92)).join('/')
}

/**
 * Conservative pure containment check (no Node builtins): resolves '.' and '..'
 * segments and compares the normalized absolute path against the workspace
 * root. Escapes, NUL, empty roots and different drives are rejected.
 */
export function pathWithinWorkspaceRoot(root: string | null | undefined, candidate: string | null | undefined): boolean {
  if (!nonEmpty(root) || !nonEmpty(candidate)) return false
  const nul = String.fromCharCode(0)
  if (candidate.includes(nul) || root.includes(nul)) return false
  const normalizedRoot = normalizePathForCompare(root.trim())
  let normalizedCandidate = normalizePathForCompare(candidate.trim())
  if (!normalizedRoot) return false
  const driveRegex = /^[A-Za-z]:\//
  const absoluteCandidate = driveRegex.test(normalizedCandidate) || normalizedCandidate.startsWith('/')
  if (!absoluteCandidate) {
    const base = normalizedRoot.endsWith('/') ? normalizedRoot : normalizedRoot + '/'
    normalizedCandidate = base + normalizedCandidate
  }
  const resolveSegments = (value: string): { prefix: string; segments: string[]; absolute: boolean } | null => {
    const driveMatch = driveRegex.exec(value)
    const leading = driveMatch ? driveMatch[0].toLowerCase() : value.startsWith('/') ? '/' : ''
    const rest = value.slice(leading.length)
    const segments: string[] = []
    for (const part of rest.split('/')) {
      if (!part || part === '.') continue
      if (part === '..') {
        if (segments.length === 0) return null
        segments.pop()
        continue
      }
      segments.push(part)
    }
    return { prefix: leading, segments, absolute: leading.length > 0 }
  }
  const rootParts = resolveSegments(normalizedRoot)
  const candidateParts = resolveSegments(normalizedCandidate)
  if (!rootParts || !candidateParts) return false
  if (!candidateParts.absolute) return false
  if (rootParts.prefix !== candidateParts.prefix) return false
  if (candidateParts.segments.length < rootParts.segments.length) return false
  for (let i = 0; i < rootParts.segments.length; i += 1) {
    if (rootParts.segments[i] !== candidateParts.segments[i]) return false
  }
  return true
}

function sameOriginList(allowed: readonly string[], requested: readonly string[]): boolean {
  const normalize = (value: string): string => {
    try {
      const url = new URL(value)
      return url.origin.toLowerCase()
    } catch {
      return value.trim().replace(/\/+$/, '').toLowerCase()
    }
  }
  const allowedSet = new Set(allowed.map(normalize))
  return requested.length > 0 && requested.every((origin) => allowedSet.has(normalize(origin)))
}

function resolveRule(
  rules: readonly ExecutionGrantRule[],
  action: string
): ExecutionGrantRule | null {
  const exact = rules.filter((rule) => rule.action === action)
  if (exact.length > 0) {
    const denyRule = exact.find((rule) => rule.decision === 'deny')
    if (denyRule) return denyRule
    const approvalRule = exact.find((rule) => rule.decision === 'needs_approval')
    if (approvalRule) return approvalRule
    return exact.find((rule) => rule.decision === 'allow') ?? null
  }
  const wildcard = rules.filter((rule) => rule.action === '*')
  if (wildcard.length > 0) {
    const denyRule = wildcard.find((rule) => rule.decision === 'deny')
    if (denyRule) return denyRule
    const approvalRule = wildcard.find((rule) => rule.decision === 'needs_approval')
    if (approvalRule) return approvalRule
    return wildcard.find((rule) => rule.decision === 'allow') ?? null
  }
  return null
}

/**
 * The single authorization decision entry for Grant / Permission checks.
 * Unknown actions never auto-allow: they stay 'needs_approval' (or are denied
 * when the context/grant itself is invalid/revoked/expired/out of scope).
 */
export function decideExecutionAuthorization(input: {
  context: ExecutionResourceContext | null | undefined
  grant: ExecutionGrant | null | undefined
  request: ExecutionActionRequest
  nowMs?: number
  /** Host-verified effective passport; overrides grant.capabilityPassport when provided. */
  capabilityPassport?: AgentCapabilitySnapshot | null
}): ExecutionAuthorizationDecision {
  const { context, grant, request } = input
  const nowMs = input.nowMs ?? Date.now()
  const stateDenial = executionAuthorizationGrantState(context, grant, nowMs)
  if (stateDenial) return stateDenial
  const validGrant = grant!
  if (request.fence !== undefined) {
    const expectedFence = validGrant.fence ?? context!.leaseFence
    if (expectedFence === undefined) {
      return deny('fence_stale', '授权没有绑定租约 fence，拒绝带 fence 的执行请求', validGrant.grantRef)
    }
    if (request.fence !== expectedFence) {
      return deny(
        'fence_stale',
        '旧 fence 被拒绝：请求 fence ' + request.fence + '，当前授权 fence 为 ' + expectedFence,
        validGrant.grantRef
      )
    }
  }

  // Legacy tool-registry role policy: retained compatibility for non-task-scoped
  // tools until CLEANUP-04/REL-07 retires implicit role dispatch.
  if (request.kind === 'legacy_tool' && request.legacyToolPolicy) {
    const policy = request.legacyToolPolicy
    if (!policy.allowedRoles.includes(policy.agentRole)) {
      return deny(
        'legacy_role_denied',
        '角色 ' + policy.agentRole + ' 无权调用工具 ' + policy.toolName + '（仅允许: ' + policy.allowedRoles.join(', ') + '）',
        validGrant.grantRef
      )
    }
    const rule = resolveRule(validGrant.rules, request.action)
    if (rule?.decision === 'deny') {
      return deny('forbidden', rule.reason ?? '动作 ' + request.action + ' 被明确禁止', validGrant.grantRef)
    }
    return allowDecision('legacy_role_allowed', '工具角色策略允许（旧工具兼容路径）', validGrant.grantRef)
  }

  // HC-06/HC-07 task-scoped workspace tools: coverage comes from the host-built
  // WorkspaceTaskAuthorization inside the unified grant; no role shortcut.
  if (request.kind === 'workspace_tool' || request.workspaceCheck) {
    if (!validGrant.workspaceAuthorization) {
      return deny('workspace_denied', '缺少有效的任务级工作区授权', validGrant.grantRef)
    }
    const check: WorkspaceTaskAuthorizationCheck = request.workspaceCheck ?? {
      projectId: context!.projectId,
      taskId: context!.taskId ?? '',
      runId: context!.runId,
      toolId: request.action
    }
    const denial = workspaceTaskAuthorizationDenial(validGrant.workspaceAuthorization, check)
    if (denial) {
      const code: ExecutionAuthorizationCode =
        /项目不匹配|任务不匹配|Run 不匹配/.test(denial) ? 'cross_project' : 'workspace_denied'
      return deny(code, denial, validGrant.grantRef)
    }
    return allowDecision('allowed', '任务级工作区授权覆盖本次操作', validGrant.grantRef)
  }

  const action = nonEmpty(request.action) ? request.action.trim() : ''
  if (!action) {
    return needsApproval(
      'needs_approval',
      '无法识别具体动作，不能自动放行；需人工核实或明确授权',
      validGrant.grantRef
    )
  }
  const rule = resolveRule(validGrant.rules, action)
  if (!rule) {
    return needsApproval(
      'needs_approval',
      '动作 ' + action + ' 未包含在当前有效授权中，需人工核实或审批',
      validGrant.grantRef
    )
  }
  if (rule.decision === 'deny') {
    return deny('forbidden', rule.reason ?? '动作 ' + action + ' 被明确禁止', validGrant.grantRef)
  }
  if (rule.decision === 'needs_approval') {
    return {
      ...needsApproval(
        'needs_approval',
        rule.reason ?? '动作 ' + action + ' 需要人工审批',
        validGrant.grantRef
      ),
      approvalKind: validGrant.sessionId ? 'driver_permission' : 'execution_action'
    }
  }

  const passport =
    input.capabilityPassport !== undefined
      ? input.capabilityPassport
      : validGrant.capabilityPassport ?? null
  if (rule.requiresVerifiedCapability) {
    const resolution = resolveAgentCapability(passport, rule.requiresVerifiedCapability)
    // Defence in depth: only host-anchored evidence ('host:...', e.g. the HC-16
    // adapter record ref) counts at the authorization entry. A driver that
    // hands over a raw verified claim with self-asserted evidence is treated
    // as unverified even if it bypassed host-side resolution.
    const evidenceRef = resolution.claim?.evidenceRef
    const hostVerified =
      resolution.verified && typeof evidenceRef === 'string' && evidenceRef.startsWith('host:')
    if (!hostVerified) {
      const reason = resolution.verified
        ? '动作 ' + action + ' 需要宿主已验证能力 ' + rule.requiresVerifiedCapability + '：能力快照的验证证据不是宿主记录（' + (evidenceRef ?? '缺失') + '），按未验证处理'
        : '动作 ' + action + ' 需要宿主已验证能力 ' + rule.requiresVerifiedCapability + '：' + (resolution.reason ?? '尚未验证')
      // CLEANUP-01 retained distinction (no purpose/surface read): a Run-bound
      // business grant (host Run link → context.runId) has no interactive human
      // supervising each step, so an unverified isolation profile is denied
      // outright; a session-scoped supervised grant routes to explicit human
      // approval instead of auto-allowing. Both decisions come from the same
      // entry and never let an unverified capability auto-allow.
      if (context?.runId) {
        return deny('capability_unverified', reason, validGrant.grantRef)
      }
      return needsApproval('capability_unverified', reason, validGrant.grantRef)
    }
  }

  if (rule.workspaceScoped) {
    const root = validGrant.workspaceRoot ?? validGrant.workspaceAuthorization?.workspaceRoot
    if (!nonEmpty(root)) {
      return deny('scope_outside', '授权没有绑定宿主工作目录，拒绝工作区范围内的动作', validGrant.grantRef)
    }
    const paths = [
      ...(request.resources?.paths ?? []),
      ...(request.resources?.cwd ? [request.resources.cwd] : [])
    ]
    if (paths.length === 0) {
      return needsApproval(
        'needs_approval',
        '动作 ' + action + ' 缺少可由宿主核对的具体路径，不能自动放行',
        validGrant.grantRef
      )
    }
    for (const candidate of paths) {
      if (!pathWithinWorkspaceRoot(root, candidate)) {
        return deny(
          'scope_outside',
          '路径越出当前授权范围：' + candidate + ' 不在 ' + root + ' 内',
          validGrant.grantRef
        )
      }
    }
  }

  if (action === 'network' || action.startsWith('network.')) {
    const requestedOrigins = request.resources?.origins ?? []
    if (!validGrant.allowedOrigins || !sameOriginList(validGrant.allowedOrigins, requestedOrigins)) {
      return needsApproval(
        'needs_approval',
        '网络访问未包含在宿主签发并仍有效的来源授权中，需人工核实或审批',
        validGrant.grantRef
      )
    }
  }
  if (action === ADE_MCP_ACTIONS.browserResearch) {
    // REL-05: a concrete navigation URL origin hint must be covered by the
    // host-bound task contract origins; non-navigation operations rely on the
    // host-issued BrowserHarness Grant / Lease for per-call origin enforcement.
    const requestedOrigins = request.resources?.origins ?? []
    if (
      requestedOrigins.length > 0 &&
      (!validGrant.allowedOrigins || !sameOriginList(validGrant.allowedOrigins, requestedOrigins))
    ) {
      return needsApproval(
        'needs_approval',
        '浏览器访问来源未包含在宿主任务契约与仍有效的来源授权中，需人工核实或审批',
        validGrant.grantRef
      )
    }
  }

  return allowDecision('allowed', rule.reason ?? '动作 ' + action + ' 已由宿主绑定授权覆盖', validGrant.grantRef)
}

/** Host-built context/grant from an HC-06 WorkspaceTaskAuthorization. */
export function workspaceAuthorizationBinding(authorization: WorkspaceTaskAuthorization): {
  context: ExecutionResourceContext
  grant: ExecutionGrant
} {
  const scopeId = 'run:' + authorization.runId
  const grantRef = 'workspace-task:' + authorization.projectId + ':' + authorization.taskId + ':' + authorization.runId
  return {
    context: {
      projectId: authorization.projectId,
      taskId: authorization.taskId,
      runId: authorization.runId,
      scopeId,
      grantRef
    },
    grant: {
      grantRef,
      projectId: authorization.projectId,
      taskId: authorization.taskId,
      runId: authorization.runId,
      scopeId,
      status: 'active',
      workspaceRoot: authorization.workspaceRoot,
      workspaceAuthorization: authorization,
      rules: [],
      labels: { purpose: 'task_run' }
    }
  }
}

/** Unified decision wrapper for workspace tool coverage checks. */
export function workspaceAuthorizationDecision(
  authorization: WorkspaceTaskAuthorization | null | undefined,
  check: WorkspaceTaskAuthorizationCheck
): ExecutionAuthorizationDecision {
  if (!authorization) {
    return deny('workspace_denied', '缺少有效的任务级工作区授权')
  }
  const binding = workspaceAuthorizationBinding(authorization)
  return decideExecutionAuthorization({
    context: binding.context,
    grant: binding.grant,
    request: {
      kind: 'workspace_tool',
      action: check.toolId ?? 'workspace',
      workspaceCheck: check
    }
  })
}

/** Explicit interactive project/session grant (no fake Task/Run). */
export function createInteractiveSessionGrant(input: {
  projectId: string
  sessionId: string
  workspaceRoot: string
  capabilityPassport?: AgentCapabilitySnapshot | null
  labels?: { purpose?: string; surface?: string }
  expiresAt?: string
  status?: 'active' | 'revoked' | 'expired'
}): ExecutionGrant {
  const scopeId = 'session:' + input.sessionId
  const grantRef = 'session-grant:' + input.sessionId
  return {
    grantRef,
    projectId: input.projectId,
    sessionId: input.sessionId,
    scopeId,
    status: input.status ?? 'active',
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    workspaceRoot: input.workspaceRoot,
    capabilityPassport: input.capabilityPassport ?? null,
    ...(input.labels ? { labels: input.labels } : {}),
    rules: [
      // Explicit project/session read inside the bound workspace root.
      { action: 'file.read', decision: 'allow', workspaceScoped: true },
      // Writes and shell execution need host-verified native tool isolation.
      {
        action: 'file.write',
        decision: 'allow',
        workspaceScoped: true,
        requiresVerifiedCapability: 'tools.workspace'
      },
      {
        action: 'shell.command',
        decision: 'allow',
        workspaceScoped: true,
        requiresVerifiedCapability: 'tools.workspace'
      },
      { action: 'network', decision: 'needs_approval' },
      { action: 'network.fetch', decision: 'needs_approval' },
      { action: 'permission.request', decision: 'needs_approval' },
      { action: 'user.input', decision: 'needs_approval' },
      { action: 'mcp.elicitation', decision: 'needs_approval' },
      // REL-04: minimal ADE MCP tools. Reads are project/session scoped by the
      // host-bound context; content reads and delivery submissions stay inside
      // the host workspace root.
      { action: ADE_MCP_ACTIONS.workOrderRead, decision: 'allow' },
      { action: ADE_MCP_ACTIONS.artifactRead, decision: 'allow' },
      { action: ADE_MCP_ACTIONS.artifactReadContent, decision: 'allow', workspaceScoped: true },
      { action: ADE_MCP_ACTIONS.deliverySubmit, decision: 'allow', workspaceScoped: true },
      // REL-05: host-mediated workspace tools stay inside the bound session root.
      // Native tools still require the host-verified tools.workspace passport above.
      { action: ADE_MCP_ACTIONS.workspaceRead, decision: 'allow', workspaceScoped: true },
      { action: ADE_MCP_ACTIONS.workspaceWrite, decision: 'allow', workspaceScoped: true },
      // 管家级工具（spec §7.1）：交互式会话的授权按会话签发；可见范围（只对
      // surface=bot 的管家对话开放）由宿主 MCP 服务在裁决入口前核对，不在这里分支。
      { action: ADE_MCP_ACTIONS.botGoalPropose, decision: 'allow' },
      { action: ADE_MCP_ACTIONS.botStatusReport, decision: 'allow' },
      { action: ADE_MCP_ACTIONS.botExecutionPause, decision: 'allow' },
      { action: ADE_MCP_ACTIONS.botExecutionResume, decision: 'allow' },
      { action: ADE_MCP_ACTIONS.botProjectRead, decision: 'allow' },
      { action: ADE_MCP_ACTIONS.botWorkOrderPropose, decision: 'allow' },
      { action: ADE_MCP_ACTIONS.botMetricsRecord, decision: 'allow' },
      { action: ADE_MCP_ACTIONS.botBrowserUse, decision: 'allow' },
      // 05D D4：Workflow 管家工具与上面的管家级工具同一口径（交互式会话授权；会话绑定的项目）。
      // 是否真的可调用由宿主 MCP 服务的可见范围（开关 + 管家执行器登记）先核对，不在这里放行越权。
      { action: ADE_MCP_ACTIONS.botWorkflowStatus, decision: 'allow' },
      { action: ADE_MCP_ACTIONS.botWorkflowCancel, decision: 'allow' },
      { action: ADE_MCP_ACTIONS.botWorkflowDecision, decision: 'allow' },
      { action: ADE_MCP_ACTIONS.botWorkflowRetry, decision: 'allow' },
      // 会话上下文检索（期二 §6.4/§6.5）：只读，项目范围与受众在查询层再过一道闸
      { action: ADE_MCP_ACTIONS.botContextSearch, decision: 'allow' },
      { action: ADE_MCP_ACTIONS.botContextRead, decision: 'allow' },
      { action: 'unknown', decision: 'needs_approval' }
    ]
  }
}

/** Bind an interactive session context to its explicit session grant. */
export function interactiveSessionBinding(input: {
  projectId: string
  sessionId: string
  workspaceRoot: string
  capabilityPassport?: AgentCapabilitySnapshot | null
  labels?: { purpose?: string; surface?: string }
}): { context: ExecutionResourceContext; grant: ExecutionGrant } {
  const scopeId = 'session:' + input.sessionId
  const grant = createInteractiveSessionGrant(input)
  return {
    context: {
      projectId: input.projectId,
      sessionId: input.sessionId,
      scopeId,
      grantRef: grant.grantRef,
      // Host-created session identity only; never a model-reported caller.
      callerId: 'session:' + input.sessionId
    },
    grant
  }
}
