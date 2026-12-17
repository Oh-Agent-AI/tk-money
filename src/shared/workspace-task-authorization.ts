/**
 * HC-06 / HC-07: task-level workspace and read-only browser authorization.
 *
 * A role name is never the permission. Permission comes from a host-built
 * authorization derived from the persisted task execution contract plus the
 * host-issued run/browser Grant. The authorization is bound to one project,
 * task and Run, and enumerates the allowed output keys, input IDs, operations,
 * workspace root and tool quotas.
 */

import type { AgentRole } from './contracts'
import {
  DEFAULT_MAX_ACTIONS_PER_TURN,
  DEFAULT_MAX_TOOL_TURNS,
  type OutputSpec,
  type TaskExecution
} from './execution-contract'
import {
  ALL_BROWSER_CAPABILITIES,
  BROWSER_ALL_TOOL_NAMES,
  BROWSER_CAPABILITIES,
  BROWSER_INTERACTION_CAPABILITIES,
  BROWSER_INTERACTION_TOOL_NAMES,
  BROWSER_TAB_TOOL_NAMES,
  BROWSER_TOOL_NAMES,
  normalizeBrowserInteractionTestOrigins,
  normalizeResearchOrigins,
  type BrowserCapability
} from './browser-harness'

export const WORKSPACE_TASK_OPERATIONS = [
  'agent_read_input',
  'agent_write_delivery',
  'agent_read_delivery',
  'agent_capture_frame',
  ...BROWSER_ALL_TOOL_NAMES
] as const

export type WorkspaceTaskOperation = (typeof WORKSPACE_TASK_OPERATIONS)[number]

/**
 * Host tools whose legacy ToolSpec.allowedRoles is only a display/default hint.
 * Their actual admission is decided by a WorkspaceTaskAuthorization.
 */
export const TASK_SCOPED_WORKSPACE_TOOLS: ReadonlySet<string> = new Set(WORKSPACE_TASK_OPERATIONS)

export interface WorkspaceTaskLimits {
  maxToolTurns: number
  maxActionsPerTurn: number
  maxActionsPerRun: number
}

export interface WorkspaceBrowserGrantReference {
  /** Host-issued BrowserGrant id. The Main-process harness owns expiry/revocation. */
  readonly grantId: string
  readonly allowedOrigins: readonly string[]
  /** Present for explicitly authorized local interaction tests only. */
  readonly allowedCapabilities?: readonly BrowserCapability[]
}

export interface WorkspaceTaskAuthorization {
  readonly authorizationVersion: 1
  readonly projectId: string
  readonly taskId: string
  readonly runId: string
  /** Absolute host directory for this Run; staging/draft files must stay inside it. */
  readonly workspaceRoot: string
  readonly outputKeys: readonly string[]
  readonly inputArtifactIds: readonly string[]
  readonly operations: readonly WorkspaceTaskOperation[]
  /** Contract flag: bounded text-like optional attachments may use undeclared output keys. */
  readonly allowOptionalAttachments: boolean
  readonly limits: WorkspaceTaskLimits
  readonly browserGrant: WorkspaceBrowserGrantReference | null
  /** Audit label only — never consulted for admission. */
  readonly roleLabel: AgentRole | null
}

export interface WorkspaceTaskAuthorizationInput {
  projectId: string
  taskId: string
  runId: string
  workspaceRoot: string
  roleLabel?: AgentRole | null
  execution: Pick<
    TaskExecution,
    | 'mode'
    | 'executorId'
    | 'runtimeMode'
    | 'expectedOutputs'
    | 'inputArtifactIds'
    | 'browserResearch'
    | 'allowOptionalAttachments'
    | 'maxToolTurns'
    | 'maxActionsPerTurn'
    | 'maxActionsPerRun'
  >
  /** Outputs loaded by the executor from the same execution contract. */
  outputs: readonly OutputSpec[]
  /** Present only when the host already issued a BrowserResearch Grant for this Run. */
  browserGrant?: WorkspaceBrowserGrantReference | null
  /**
   * REL-05: native_session task runs use the same host-built contract coverage
   * for host-mediated ADE MCP resources (workspace/artifact/delivery). Native
   * shell/file tools remain gated by the host-verified capability passport.
   */
  allowNativeSession?: boolean
}

export type WorkspaceTaskAuthorizationResult =
  | { ok: true; authorization: WorkspaceTaskAuthorization }
  | { ok: false; reason: string }

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function sameOutputShape(left: readonly OutputSpec[], right: readonly OutputSpec[]): boolean {
  if (left.length !== right.length) return false
  const byKey = new Map(right.map((output) => [output.key, output]))
  return left.every((output) => {
    const expected = byKey.get(output.key)
    return Boolean(
      expected &&
      expected.kind === output.kind &&
      expected.format === output.format &&
      expected.required === output.required
    )
  })
}

/**
 * Operations permitted by the contract alone (before any host browser Grant).
 * No outputs means no workspace contract operations at all: a role by itself
 * never unlocks read or write tools.
 */
export function workspaceOperationsForContract(input: {
  outputs: readonly OutputSpec[]
  browserAvailable?: boolean
  browserInteractionAvailable?: boolean
}): WorkspaceTaskOperation[] {
  const operations: WorkspaceTaskOperation[] = []
  if (input.outputs.length > 0) {
    operations.push('agent_read_input', 'agent_write_delivery', 'agent_read_delivery')
    if (input.outputs.some((output) => output.kind === 'image')) {
      operations.push('agent_capture_frame')
    }
  }
  if (input.browserAvailable === true) {
    operations.push(...BROWSER_TOOL_NAMES)
    operations.push(...BROWSER_TAB_TOOL_NAMES)
  }
  if (input.browserAvailable === true && input.browserInteractionAvailable === true) {
    // Interaction operations are only unlocked by the explicit contract flag
    // plus a host-issued Grant containing all interaction capabilities.
    operations.push(...BROWSER_INTERACTION_TOOL_NAMES)
  }
  return operations
}

function limitsFromExecution(
  execution: Pick<TaskExecution, 'maxToolTurns' | 'maxActionsPerTurn' | 'maxActionsPerRun'>
): WorkspaceTaskLimits {
  const maxToolTurns = execution.maxToolTurns ?? DEFAULT_MAX_TOOL_TURNS
  const maxActionsPerTurn = execution.maxActionsPerTurn ?? DEFAULT_MAX_ACTIONS_PER_TURN
  const maxActionsPerRun = execution.maxActionsPerRun ?? maxToolTurns * maxActionsPerTurn
  return { maxToolTurns, maxActionsPerTurn, maxActionsPerRun }
}

function narrowedBrowserGrant(
  execution: Pick<TaskExecution, 'browserResearch'>,
  grant: WorkspaceBrowserGrantReference | null | undefined
): WorkspaceBrowserGrantReference | null {
  if (!grant || !nonEmpty(grant.grantId) || !grant.allowedOrigins || grant.allowedOrigins.length === 0) {
    return null
  }
  const interactionTest = execution.browserResearch?.allowInteractionTest === true
  const declaredRaw = execution.browserResearch?.allowedOrigins ?? []
  const declared = interactionTest
    ? normalizeBrowserInteractionTestOrigins(declaredRaw)
    : normalizeResearchOrigins(declaredRaw)
  const granted = interactionTest
    ? normalizeBrowserInteractionTestOrigins([...grant.allowedOrigins])
    : normalizeResearchOrigins([...grant.allowedOrigins])
  if (declared.rejected.length > 0 || declared.origins.length === 0 || granted.rejected.length > 0) {
    return null
  }
  // Narrow to the intersection; host-supplied origins can never widen the task contract.
  const grantedSet = new Set(granted.origins)
  const origins = declared.origins.filter((origin) => grantedSet.has(origin))
  if (origins.length === 0) return null
  if (!interactionTest) return { grantId: grant.grantId, allowedOrigins: origins }
  const sawCapability = new Set(grant.allowedCapabilities ?? [])
  const allowed = new Set<BrowserCapability>(ALL_BROWSER_CAPABILITIES)
  const allowedCapabilities = [...sawCapability].filter((capability) => allowed.has(capability))
  return { grantId: grant.grantId, allowedOrigins: origins, allowedCapabilities }
}

/**
 * Build the task-level authorization. Returns a reason instead of throwing so
 * planning/confirmation and the executor can show why a workspace was denied.
 */
export function authorizeWorkspaceTask(input: WorkspaceTaskAuthorizationInput): WorkspaceTaskAuthorizationResult {
  if (!nonEmpty(input.projectId) || !nonEmpty(input.taskId) || !nonEmpty(input.runId)) {
    return { ok: false, reason: '工作区任务授权缺少项目、任务或 Run 标识' }
  }
  if (!nonEmpty(input.workspaceRoot)) {
    return { ok: false, reason: '工作区任务授权缺少宿主工作目录' }
  }
  const execution = input.execution
  if (execution.mode !== 'agent' || execution.executorId !== 'generic_agent') {
    return { ok: false, reason: '受控工作区仅由通用 Agent 执行器使用，其他执行器没有工作区授权' }
  }
  if (
    execution.runtimeMode !== 'workspace' &&
    !(input.allowNativeSession === true && execution.runtimeMode === 'native_session')
  ) {
    return { ok: false, reason: '当前任务没有声明 runtimeMode=workspace 的工作区契约' }
  }
  if (!Array.isArray(execution.expectedOutputs) || execution.expectedOutputs.length === 0) {
    return { ok: false, reason: '受控工作区契约必须至少声明一项预期输出，不能只靠角色获得写入权限' }
  }
  if (!sameOutputShape(input.outputs, execution.expectedOutputs)) {
    return { ok: false, reason: '工作区工具使用的输出声明与执行契约不一致，拒绝授权' }
  }
  const limits = limitsFromExecution(execution)
  if (
    !Number.isInteger(limits.maxToolTurns) || limits.maxToolTurns < 1 ||
    !Number.isInteger(limits.maxActionsPerTurn) || limits.maxActionsPerTurn < 1 ||
    !Number.isInteger(limits.maxActionsPerRun) || limits.maxActionsPerRun < 1 ||
    limits.maxActionsPerRun > limits.maxToolTurns * limits.maxActionsPerTurn
  ) {
    return { ok: false, reason: '工作区动作额度不合法，拒绝授权' }
  }
  const browserGrant = narrowedBrowserGrant(execution, input.browserGrant)
  const browserInteractionAvailable = browserGrant !== null &&
    execution.browserResearch?.allowInteractionTest === true &&
    BROWSER_INTERACTION_CAPABILITIES.every((capability) =>
      browserGrant.allowedCapabilities?.includes(capability) === true
    )
  const operations = workspaceOperationsForContract({
    outputs: input.outputs,
    browserAvailable: browserGrant !== null,
    browserInteractionAvailable
  })
  return {
    ok: true,
    authorization: {
      authorizationVersion: 1,
      projectId: input.projectId,
      taskId: input.taskId,
      runId: input.runId,
      workspaceRoot: input.workspaceRoot,
      outputKeys: input.outputs.map((output) => output.key),
      inputArtifactIds: [...execution.inputArtifactIds],
      operations,
      allowOptionalAttachments: execution.allowOptionalAttachments === true,
      limits,
      browserGrant,
      roleLabel: input.roleLabel ?? null
    }
  }
}

export interface WorkspaceTaskAuthorizationCheck {
  projectId: string
  taskId: string
  runId?: string | null
  toolId?: string
  outputKey?: string
  artifactId?: string
}

/**
 * Returns null when the host authorization covers the request, otherwise a
 * concrete denial reason. Cross-project/cross-task/cross-run requests and
 * undeclared files/operations are always denied here.
 */
export function workspaceTaskAuthorizationDenial(
  authorization: WorkspaceTaskAuthorization | null | undefined,
  check: WorkspaceTaskAuthorizationCheck
): string | null {
  if (!authorization || authorization.authorizationVersion !== 1) {
    return '缺少有效的任务级工作区授权'
  }
  if (check.projectId !== authorization.projectId) {
    return `项目不匹配：任务授权属于 ${authorization.projectId}，请求项目为 ${check.projectId}`
  }
  if (check.taskId !== authorization.taskId) {
    return `任务不匹配：任务授权属于 ${authorization.taskId}，请求任务为 ${check.taskId}`
  }
  if (check.runId != null && check.runId !== authorization.runId) {
    return `Run 不匹配：任务授权属于 ${authorization.runId}，请求 Run 为 ${check.runId}`
  }
  if (check.toolId && !authorization.operations.includes(check.toolId as WorkspaceTaskOperation)) {
    return `任务授权未包含操作 ${check.toolId}`
  }
  if (check.outputKey && !authorization.outputKeys.includes(check.outputKey)) {
    const optionalAttachmentAccess = authorization.allowOptionalAttachments === true &&
      (check.toolId === 'agent_write_delivery' || check.toolId === 'agent_read_delivery')
    if (!optionalAttachmentAccess) return `交付键 ${check.outputKey} 未在当前任务授权中声明`
  }
  if (check.artifactId && !authorization.inputArtifactIds.includes(check.artifactId)) {
    return `输入产物 ${check.artifactId} 未在当前任务授权中声明`
  }
  return null
}
