/**
 * REL-03: host-side builders that bind an AgentSession / Guardrail check to the
 * unified execution context, grant rules and effective capability passport.
 * Host-persisted facts (session, run link, task execution contract, WorkerScope
 * and held lease) are the only sources; model-reported identity is ignored.
 */

import type { AgentCapabilitySnapshot } from '../../shared/agent-capabilities'
import type { AgentSession, GuardrailCheckInput, ToolSpec } from '../../shared/contracts'
import {
  ADE_MCP_ACTIONS,
  decideExecutionAuthorization,
  executionAuthorizationGrantState,
  interactiveSessionBinding,
  workspaceAuthorizationDecision,
  type ExecutionActionRequest,
  type ExecutionAuthorizationDecision,
  type ExecutionGrant,
  type ExecutionGrantRule,
  type ExecutionResourceContext
} from '../../shared/execution-authorization'
import {
  authorizeWorkspaceTask,
  TASK_SCOPED_WORKSPACE_TOOLS,
  type WorkspaceTaskAuthorization
} from '../../shared/workspace-task-authorization'
import { normalizeResearchOrigins } from '../../shared/browser-harness'
import type { DshPermissionOption, DshPermissionRequest } from '../agent-session/driver-events'
import {
  getWorkerScopeStopBlockReason,
  listWorkerResourceLeases,
  listWorkerScopes
} from '../db/worker-collaboration'
import type { AdeStore } from '../db/store'

export interface SessionAuthorizationBundle {
  context: ExecutionResourceContext
  grant: ExecutionGrant | null
  effectivePassport: AgentCapabilitySnapshot | null
  reason: string | null
}

function trimmed(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : ''
}

function baseContext(input: {
  projectId: string
  sessionId: string
  scopeId: string
  grantRef: string
}): ExecutionResourceContext {
  return {
    projectId: input.projectId,
    sessionId: input.sessionId,
    scopeId: input.scopeId,
    grantRef: input.grantRef,
    callerId: 'session:' + input.sessionId
  }
}

function compileWorkspaceRules(
  authorization: WorkspaceTaskAuthorization,
  mcpBrowserOrigins: readonly string[] = []
): ExecutionGrantRule[] {
  const operations = new Set(authorization.operations)
  const rules: ExecutionGrantRule[] = []
  if (operations.has('agent_read_input') || operations.has('agent_read_delivery')) {
    rules.push({ action: 'file.read', decision: 'allow', workspaceScoped: true })
    // REL-04: ADE MCP read tools follow the same task-scoped read coverage.
    rules.push({ action: ADE_MCP_ACTIONS.workOrderRead, decision: 'allow' })
    rules.push({ action: ADE_MCP_ACTIONS.artifactRead, decision: 'allow' })
    rules.push({ action: ADE_MCP_ACTIONS.artifactReadContent, decision: 'allow', workspaceScoped: true })
    // REL-05: host-mediated workspace read stays inside the grant workspace root.
    rules.push({ action: ADE_MCP_ACTIONS.workspaceRead, decision: 'allow', workspaceScoped: true })
  }
  if (operations.has('agent_write_delivery')) {
    rules.push({
      action: 'file.write',
      decision: 'allow',
      workspaceScoped: true,
      requiresVerifiedCapability: 'tools.workspace'
    })
    // REL-04: host-mediated deliverable/evidence submission (host computes hash
    // and path containment; it does not write files itself).
    rules.push({ action: ADE_MCP_ACTIONS.deliverySubmit, decision: 'allow', workspaceScoped: true })
    // REL-05: host-mediated workspace write; lease + realpath checks happen per call.
    rules.push({ action: ADE_MCP_ACTIONS.workspaceWrite, decision: 'allow', workspaceScoped: true })
  }
  if (mcpBrowserOrigins.length > 0) {
    // REL-05: controlled read-only browser research for native sessions; the
    // concrete origin and single-writer Lease are enforced by BrowserHarness.
    rules.push({ action: ADE_MCP_ACTIONS.browserResearch, decision: 'allow' })
  }
  // Shell/network are not part of the HC-06 workspace contract operations.
  rules.push({ action: 'shell.command', decision: 'needs_approval' })
  if (authorization.browserGrant) {
    rules.push({ action: 'network', decision: 'allow' })
    rules.push({ action: 'network.fetch', decision: 'allow' })
  } else {
    rules.push({ action: 'network', decision: 'needs_approval' })
    rules.push({ action: 'network.fetch', decision: 'needs_approval' })
  }
  rules.push({ action: 'permission.request', decision: 'needs_approval' })
  rules.push({ action: 'user.input', decision: 'needs_approval' })
  rules.push({ action: 'mcp.elicitation', decision: 'needs_approval' })
  rules.push({ action: 'unknown', decision: 'needs_approval' })
  return rules
}

/**
 * Build the host-bound context/grant for one session permission request.
 * CLEANUP-01: the grant source is chosen from host-persisted facts only —
 * - no caller runId and no host Run link on the session → explicit
 *   project/session grant inside the session workDir/projectDir (no fake
 *   Task/Run is created);
 * - a runId or host Run link exists → run-bound grant derived from the
 *   persisted Run link + Task execution contract; ended/cancelled/revoked/
 *   missing links fail closed.
 * The purpose field is kept only as an audit label, never as an authorization
 * input.
 */
export function buildSessionExecutionAuthorization(
  store: AdeStore,
  session: AgentSession,
  input: {
    runId?: string | null
    capabilityPassport?: AgentCapabilitySnapshot | null
    /** Actual host-resolved workspace root for this session process. */
    workspaceRoot?: string | null
  } = {}
): SessionAuthorizationBundle {
  const effectivePassport = input.capabilityPassport ?? null
  const project = store.getProject(session.projectId)
  const labels = { purpose: session.purpose, surface: session.surface }

  // CLEANUP-01: decide by host Run linkage, not by the purpose field.
  // A task_run session is always created together with its Run link; a caller
  // passing an explicit runId always takes the run-bound path (fail closed on
  // a missing/mismatched link).
  const links = store.listAgentSessionRunLinks(session.id)
  if (!input.runId && links.length === 0) {
    const scopeId = 'session:' + session.id
    const grantRef = 'session-grant:' + session.id
    if (!project) {
      return {
        context: baseContext({
          projectId: session.projectId,
          sessionId: session.id,
          scopeId,
          grantRef
        }),
        grant: {
          grantRef,
          projectId: session.projectId,
          sessionId: session.id,
          scopeId,
          status: 'revoked',
          revokedReason: '项目不存在，无法建立交互式项目/会话授权',
          rules: [],
          labels
        },
        effectivePassport,
        reason: '项目不存在'
      }
    }
    const workspaceRoot =
      trimmed(input.workspaceRoot) || trimmed(session.workDir) || trimmed(project.projectDir)
    const binding = interactiveSessionBinding({
      projectId: session.projectId,
      sessionId: session.id,
      workspaceRoot,
      capabilityPassport: effectivePassport,
      labels
    })
    return { ...binding, effectivePassport, reason: null }
  }

  // Business task_run session: bind to the persisted run link; never infer from
  // model output or from another project's session.
  const linkedActive = links.find((link) => {
    const candidate = store.getAgentRun(link.runId)
    return candidate && (candidate.status === 'running' || candidate.status === 'queued')
  })
  const selectedRunId = input.runId ?? linkedActive?.runId ?? links[links.length - 1]?.runId ?? null
  const link = selectedRunId ? store.getAgentSessionRunLink(selectedRunId) : null
  const fallbackScopeId = selectedRunId ? 'run:' + selectedRunId : 'session:' + session.id
  const fallbackGrantRef = selectedRunId ? 'run:' + selectedRunId : 'session-run:' + session.id

  if (!selectedRunId || !link || link.sessionId !== session.id) {
    return {
      context: {
        projectId: session.projectId,
        sessionId: session.id,
        runId: selectedRunId ?? undefined,
        scopeId: fallbackScopeId,
        grantRef: fallbackGrantRef
      },
      grant: {
        grantRef: fallbackGrantRef,
        projectId: session.projectId,
        sessionId: session.id,
        ...(selectedRunId ? { runId: selectedRunId } : {}),
        scopeId: fallbackScopeId,
        status: 'revoked',
        revokedReason: '缺少与当前会话绑定的业务 Run 授权，拒绝继续获取新副作用授权',
        rules: [],
        labels
      },
      effectivePassport,
      reason: '缺少业务 Run 链接'
    }
  }

  const run = store.getAgentRun(link.runId)
  const task = store.getTask(link.taskId)
  const allScopes = listWorkerScopes(store, { taskId: link.taskId, projectId: session.projectId })
    .filter((scope) => scope.runId === link.runId)
  const workerScope = allScopes.find((scope) => scope.status === 'active') ?? allScopes[allScopes.length - 1]
  const heldLeases = workerScope
    ? listWorkerResourceLeases(store, { scopeId: workerScope.id, status: 'held' })
    : []
  const lease = heldLeases[0]
  const scopeId = workerScope ? workerScope.id : 'run:' + link.runId
  const grantRef = 'run:' + link.runId
  const context: ExecutionResourceContext = {
    projectId: session.projectId,
    sessionId: session.id,
    runId: link.runId,
    taskId: task?.id ?? link.taskId,
    scopeId,
    grantRef,
    ...(workerScope
      ? {
          workerId: workerScope.workerId,
          workerScopeId: workerScope.id,
          callerId: 'worker:' + workerScope.workerId,
          ...(lease ? { leaseFence: lease.fence, leaseExpiresAt: lease.expiresAt } : {})
        }
      : {})
  }

  let status: ExecutionGrant['status'] = 'active'
  let revokedReason: string | undefined
  if (!run) {
    status = 'revoked'
    revokedReason = '业务 Run 不存在，拒绝继续获取新副作用授权'
  } else if (run.status !== 'running' && run.status !== 'queued') {
    status = 'revoked'
    revokedReason = 'Run ' + run.id + ' 已结束（' + run.status + '），不能继续获取新副作用授权'
  } else if (workerScope && workerScope.status !== 'active') {
    status = 'revoked'
    revokedReason = 'Worker scope 已关闭（' + workerScope.status + '），不能继续获取新副作用授权'
  } else if (workerScope && getWorkerScopeStopBlockReason(store, workerScope.id)) {
    status = 'revoked'
    revokedReason = 'Worker scope 处于停止结果未核实/在途未结算阻断状态，禁止旧 Worker 继续获取新副作用授权'
  } else if (run.stopBlockedReason) {
    status = 'revoked'
    revokedReason = 'Run 处于停止结果未核实/在途未结算阻断状态，禁止旧 Worker 继续获取新副作用授权'
  } else if (lease?.releaseBlockedReason) {
    status = 'revoked'
    revokedReason = 'Worker 资源租约处于停止阻断状态，禁止继续获取新副作用授权'
  }

  const workspaceRoot =
    trimmed(link.workDir) || trimmed(session.workDir) || trimmed(project?.projectDir)
  const nativeSession = Boolean(
    task &&
      task.execution &&
      task.execution.mode === 'agent' &&
      task.execution.executorId === 'generic_agent' &&
      task.execution.runtimeMode === 'native_session'
  )
  let workspaceAuthorization: WorkspaceTaskAuthorization | undefined
  if (
    run &&
    task &&
    task.projectId === session.projectId &&
    task.execution &&
    task.execution.mode === 'agent' &&
    task.execution.executorId === 'generic_agent' &&
    (task.execution.runtimeMode === 'workspace' || task.execution.runtimeMode === 'native_session') &&
    workspaceRoot
  ) {
    const result = authorizeWorkspaceTask({
      projectId: task.projectId,
      taskId: task.id,
      runId: run.id,
      workspaceRoot,
      roleLabel: task.agentRole,
      execution: task.execution,
      outputs: task.execution.expectedOutputs,
      browserGrant: null,
      allowNativeSession: task.execution.runtimeMode === 'native_session'
    })
    if (result.ok) workspaceAuthorization = result.authorization
  }
  // REL-05: native session browser research origins come from the persisted
  // task execution contract (never model input); BrowserHarness re-verifies them.
  let mcpBrowserOrigins: string[] = []
  if (nativeSession && task?.execution?.browserResearch?.allowedOrigins?.length) {
    const normalized = normalizeResearchOrigins([
      ...task.execution.browserResearch.allowedOrigins
    ])
    if (normalized.rejected.length === 0) mcpBrowserOrigins = normalized.origins
  }

  const grant: ExecutionGrant = {
    grantRef,
    projectId: run?.projectId ?? link.projectId,
    taskId: task?.id ?? link.taskId,
    runId: link.runId,
    sessionId: session.id,
    scopeId,
    status,
    ...(revokedReason ? { revokedReason } : {}),
    ...(workerScope ? { workerId: workerScope.workerId, workerScopeId: workerScope.id } : {}),
    ...(lease ? { fence: lease.fence } : {}),
    ...(workspaceRoot ? { workspaceRoot } : {}),
    ...(workspaceAuthorization ? { workspaceAuthorization } : {}),
    ...(workspaceAuthorization?.browserGrant
      ? { allowedOrigins: workspaceAuthorization.browserGrant.allowedOrigins }
      : mcpBrowserOrigins.length > 0
        ? { allowedOrigins: mcpBrowserOrigins }
        : {}),
    capabilityPassport: effectivePassport,
    rules: workspaceAuthorization
      ? compileWorkspaceRules(workspaceAuthorization, mcpBrowserOrigins)
      : [
          { action: 'permission.request', decision: 'needs_approval' },
          { action: 'user.input', decision: 'needs_approval' },
          { action: 'mcp.elicitation', decision: 'needs_approval' },
          { action: 'unknown', decision: 'needs_approval' }
        ],
    labels
  }
  return { context, grant, effectivePassport, reason: null }
}

/** Convert a driver permission request into the unified action request. */
export function driverPermissionActionRequest(request: DshPermissionRequest): ExecutionActionRequest {
  const binding = request.binding
  if (binding && typeof binding.action === 'string' && binding.action.trim()) {
    return {
      kind: 'driver_permission',
      action: binding.action.trim(),
      resources: {
        ...(binding.paths && binding.paths.length > 0 ? { paths: [...binding.paths] } : {}),
        ...(binding.cwd ? { cwd: binding.cwd } : {}),
        ...(binding.origins && binding.origins.length > 0 ? { origins: [...binding.origins] } : {})
      }
    }
  }
  return { kind: 'driver_permission', action: 'unknown' }
}

/**
 * Choose the allow-style option the driver actually offered; null when none.
 *
 * A one-shot allow is always preferred: the host re-decides every permission
 * request against the current grant, and an "always" option would let the driver
 * answer later requests itself. "Always" is only used when the driver offered
 * nothing else, so a driver that only has "always" still works.
 */
export function selectAllowOptionId(options: readonly DshPermissionOption[]): string | null {
  if (options.length === 0) return ''
  const kindOf = (option: DshPermissionOption): string => (option.kind ?? '').toLowerCase()
  const once = options.find((option) => kindOf(option) === 'allow_once' || kindOf(option) === 'allow')
  if (once) return once.optionId
  let always: string | null = null
  for (const option of options) {
    if (kindOf(option) === 'allow_always') {
      always ??= option.optionId
      continue
    }
    const label = (option.optionId + ' ' + option.name).toLowerCase()
    if (!/(^|\s)(allow|approve|accept|yes|ok)(\s|$)|允许|批准|同意/.test(label)) continue
    if (/always|forever|永久|总是|始终/.test(label)) {
      always ??= option.optionId
      continue
    }
    return option.optionId
  }
  return always
}

/** Re-check whether the host-bound session grant is still active at answer time. */
export function sessionAuthorizationActiveReason(
  store: AdeStore,
  session: AgentSession,
  input: {
    runId?: string | null
    capabilityPassport?: AgentCapabilitySnapshot | null
    workspaceRoot?: string | null
    nowMs?: number
  } = {}
): { granted: boolean; reason: string | null; decision?: ExecutionAuthorizationDecision } {
  const bundle = buildSessionExecutionAuthorization(store, session, input)
  if (!bundle.grant) return { granted: false, reason: bundle.reason ?? '缺少有效授权' }
  const stateDenial = executionAuthorizationGrantState(
    bundle.context,
    bundle.grant,
    input.nowMs ?? Date.now()
  )
  if (stateDenial) {
    return { granted: false, reason: stateDenial.reason, decision: stateDenial }
  }
  return { granted: true, reason: null }
}

/** Unified decision for GuardrailEngine tool authorization (HC-06 + legacy roles). */
export function decideGuardrailToolAuthorization(input: {
  check: GuardrailCheckInput
  tool: ToolSpec
  taskAuthorization?: WorkspaceTaskAuthorization
  nowMs?: number
}): ExecutionAuthorizationDecision {
  const { check, tool, taskAuthorization } = input
  if (TASK_SCOPED_WORKSPACE_TOOLS.has(tool.name)) {
    return workspaceAuthorizationDecision(taskAuthorization, {
      projectId: check.projectId,
      taskId: check.taskId ?? '',
      toolId: tool.name
    })
  }
  const scopeId = check.taskId ? 'task:' + check.taskId : 'project:' + check.projectId
  const grantRef = 'guardrail-tool:' + check.projectId + ':' + tool.name
  const context: ExecutionResourceContext = {
    projectId: check.projectId,
    ...(check.taskId ? { taskId: check.taskId } : {}),
    scopeId,
    grantRef,
    callerId: 'guardrail:' + check.agentRole
  }
  const grant: ExecutionGrant = {
    grantRef,
    projectId: check.projectId,
    ...(check.taskId ? { taskId: check.taskId } : {}),
    scopeId,
    status: 'active',
    rules: []
  }
  return decideExecutionAuthorization({
    context,
    grant,
    request: {
      kind: 'legacy_tool',
      action: tool.name,
      legacyToolPolicy: {
        toolName: tool.name,
        allowedRoles: tool.allowedRoles,
        agentRole: check.agentRole
      }
    },
    nowMs: input.nowMs
  })
}

/** Record an authorization decision in the host audit log (no secrets). */
export function recordExecutionAuthorizationAudit(
  store: AdeStore,
  input: {
    actor: string
    context: ExecutionResourceContext | null | undefined
    request: ExecutionActionRequest | null | undefined
    decision: ExecutionAuthorizationDecision
    grant?: ExecutionGrant | null
    sessionId?: string | null
    requestId?: string | number | null
  }
): void {
  const { context, decision, request } = input
  try {
    store.recordActivity({
      projectId: context?.projectId ?? null,
      taskId: context?.taskId ?? null,
      actor: input.actor,
      action: 'execution_authorization.' + decision.decision,
      eventType: 'execution_authorization',
      decision:
        decision.decision === 'allow'
          ? 'allowed'
          : decision.decision === 'needs_approval'
            ? 'needs_you'
            : 'blocked',
      reason: decision.reason,
      metadata: {
        code: decision.code,
        grantRef: decision.grantRef ?? context?.grantRef ?? null,
        projectId: context?.projectId ?? null,
        taskId: context?.taskId ?? null,
        runId: context?.runId ?? null,
        sessionId: input.sessionId ?? context?.sessionId ?? null,
        scopeId: context?.scopeId ?? null,
        workerId: context?.workerId ?? null,
        actionKind: request?.kind ?? null,
        action: request?.action ?? null,
        requestId: input.requestId ?? null,
        // Audit labels only; purpose/surface are never authorization inputs.
        labels: input.grant?.labels ?? null
      }
    })
  } catch {
    // Audit failure must not silently allow; callers already have their decision.
  }
}
