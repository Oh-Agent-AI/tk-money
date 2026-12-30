/**
 * D5-E E4 真实 MCP 工具（SPEC V1.2 §4.1）：
 * - ade_team_list_members / ade_team_read_messages / ade_team_send_message / ade_work_get_progress
 * - 参数只收当前项目业务参数：projectId/sender/role/scope/nativeSessionId/contextKey/消费游标等一律拒绝；
 * - 身份、项目、成员、上下文与可见任务范围全部由宿主会话派生；读取绝不确认消费；
 * - 拒绝走统一审计记录，审计与返回载荷均不回显正文、文件路径、工具参数值或凭据。
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { AgentSession } from '../../shared/contracts'
import type { ExecutionAuthorizationDecision } from '../../shared/execution-authorization'
import { TEAM_PAGE_SIZE, TEAM_TEXT_MAX_CHARS, type TeamMessageView } from '../../shared/team-contracts'
import { TEAM_DEFAULT_CONTEXT_KEY } from '../../shared/team-context-contracts'
import { isOrchestratorContextKey } from '../../shared/orchestrator-audience'
import type { AdeStore } from '../db/store'
import {
  authorInfo,
  ensureDefaultTeam,
  getTeamMessageById,
  listTeamMembers,
  listTeamIncrementalMessages,
  listTaskCommentRowsForMember,
  routeTeamSend
} from '../db/team-collaboration'
import { listTeamMemberDirectory } from '../db/team-member-lifecycle'
import {
  findTeamContextBySession,
  getAgentSessionMemberBinding,
  getTeamContext,
  normalizeTeamContextKey
} from '../db/team-contexts'
import {
  canMemberSeeMessageRow,
  getMemberAuthorizedTaskIds,
  getMemberGrantedRestrictedTaskIds,
  memberCanAccessTask
} from '../db/team-deliveries'
import { getWorkOrderTaskLink } from '../db/work-orders'
import { listRunCheckpoints } from '../db/run-checkpoints'
import { recordExecutionAuthorizationAudit } from '../guardrails/execution-authorization-context'
import { resolveSessionWorkerScope } from './ade-mcp-resources'
import {
  askMemberQuestion,
  consumeQueuedMemberNotes,
  reportMemberProgress,
  waitForMemberQuestionAnswer
} from '../db/member-collab'
import type { AdeMcpToolDefinition } from './ade-mcp-credentials'
import type { AdeMcpSessionRuntimeState } from './ade-mcp-authorization'

export const TEAM_MCP_ACTIONS = {
  listMembers: 'mcp.ade.team.members.read',
  readMessages: 'mcp.ade.team.messages.read',
  sendMessage: 'mcp.ade.team.message.send',
  workProgress: 'mcp.ade.work.progress.read',
  taskDiscussion: 'mcp.ade.team.discussion.read',
  workAsk: 'mcp.ade.work.ask',
  reportProgress: 'mcp.ade.work.progress.report'
} as const

export const TEAM_MCP_TOOL_NAMES = [
  'ade_team_list_members',
  'ade_team_read_messages',
  'ade_team_send_message',
  'ade_work_get_progress',
  'ade_task_discussion_read',
  'ade_work_ask',
  'ade_work_report_progress'
] as const

export type TeamMcpToolName = (typeof TEAM_MCP_TOOL_NAMES)[number]

export function isTeamMcpToolName(name: string): name is TeamMcpToolName {
  return (TEAM_MCP_TOOL_NAMES as readonly string[]).includes(name)
}

export const TEAM_MCP_TOOL_DEFINITIONS: readonly AdeMcpToolDefinition[] = [
  {
    name: 'ade_team_list_members',
    action: TEAM_MCP_ACTIONS.listMembers,
    description:
      'List active members of the bound project team with role and responsibility summary. Identity and project are host-derived; no projectId or memberId argument is accepted.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'ade_team_read_messages',
    action: TEAM_MCP_ACTIONS.readMessages,
    description:
      'Read authorized team messages by message cursor (afterSeq) or incremental changes (afterChangeSeq). Reading never confirms model consumption. projectId, sender, role, scope, nativeSessionId and consumption cursors are host-derived and rejected if passed.',
    inputSchema: {
      type: 'object',
      properties: {
        afterSeq: { type: 'number', minimum: 0, description: 'Return messages with seq greater than this value.' },
        afterChangeSeq: { type: 'number', minimum: 0, description: 'Return incremental changes after this change sequence (updates, shares, removals).' },
        limit: { type: 'number', minimum: 1, maximum: 50 },
        taskId: { type: 'string', description: 'Optional task inside the bound project and caller authorization scope.' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'ade_team_send_message',
    action: TEAM_MCP_ACTIONS.sendMessage,
    description:
      'Send a team message or reply as the host-bound team member. Explicit mentionIds with requestReply=true or mode=ask create directed deliveries. Does not accept sender, role, system/approval/completion source kinds, or projectId.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Message body (max 8192 chars).' },
        mentionIds: { type: 'array', maxItems: 5, items: { type: 'string' } },
        replyToId: { type: 'string' },
        taskId: { type: 'string' },
        requestReply: { type: 'boolean' },
        publishToProject: { type: 'boolean' },
        mode: { type: 'string', enum: ['discuss', 'ask', 'notice'] },
        clientRequestId: { type: 'string' }
      },
      required: ['text'],
      additionalProperties: false
    }
  },
  {
    name: 'ade_work_get_progress',
    action: TEAM_MCP_ACTIONS.workProgress,
    description:
      'Read progress facts (authorized runs, checkpoints and artifact references) from host records. Only runs/tasks within caller authorization are returned; no projectId or memberId argument is accepted.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        runId: { type: 'string' },
        limit: { type: 'number', minimum: 1, maximum: 50 }
      },
      additionalProperties: false
    }
  },
  {
    name: 'ade_task_discussion_read',
    action: TEAM_MCP_ACTIONS.taskDiscussion,
    description:
      'Read task-card comments on a specific task of the bound project. Comments not synced to the project chat are only visible to members authorized on that task. Reading never confirms consumption; projectId and memberId are host-derived and rejected if passed.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task inside the bound project and caller authorization scope.' },
        afterSeq: { type: 'number', minimum: 0, description: 'Return comments with seq greater than this value.' },
        limit: { type: 'number', minimum: 1, maximum: 50 }
      },
      required: ['taskId'],
      additionalProperties: false
    }
  },
  {
    name: 'ade_work_ask',
    action: TEAM_MCP_ACTIONS.workAsk,
    description:
      'Ask the project manager a question as the host-bound member. blocking=true saves a checkpoint, hangs this call until the manager answers, then returns the answer so the same turn can continue. Does not accept projectId or memberId.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        blocking: { type: 'boolean' },
        options: {
          type: 'array',
          maxItems: 4,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['key', 'label'],
            properties: { key: { type: 'string' }, label: { type: 'string' } }
          }
        },
        taskId: { type: 'string' }
      },
      required: ['question'],
      additionalProperties: false
    }
  },
  {
    name: 'ade_work_report_progress',
    action: TEAM_MCP_ACTIONS.reportProgress,
    description:
      'Record a passive progress note for the current member turn. This never wakes the manager. Does not accept projectId or memberId.',
    inputSchema: {
      type: 'object',
      properties: {
        note: { type: 'string' },
        stage: { type: 'string' },
        taskId: { type: 'string' }
      },
      required: ['note'],
      additionalProperties: false
    }
  }
]

const nonEmpty = (label: string) => z.string({ invalid_type_error: `${label} 类型无效` }).trim().min(1).max(256)

const listMembersSchema = z.object({}).strict()
const readMessagesSchema = z.object({
  afterSeq: z.number().int().min(0).optional(),
  afterChangeSeq: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(TEAM_PAGE_SIZE).optional(),
  taskId: nonEmpty('taskId').optional()
}).strict()
const sendMessageSchema = z.object({
  text: z.string({ invalid_type_error: 'text 类型无效' }).trim().min(1).max(TEAM_TEXT_MAX_CHARS),
  mentionIds: z.array(nonEmpty('mentionId')).max(5).optional(),
  replyToId: nonEmpty('replyToId').optional(),
  taskId: nonEmpty('taskId').optional(),
  requestReply: z.boolean().optional(),
  publishToProject: z.boolean().optional(),
  mode: z.enum(['discuss', 'ask', 'notice']).optional(),
  clientRequestId: nonEmpty('clientRequestId').optional()
}).strict()
const workProgressSchema = z.object({
  taskId: nonEmpty('taskId').optional(),
  runId: nonEmpty('runId').optional(),
  limit: z.number().int().min(1).max(50).optional()
}).strict()
// V1.5 任务卡评论可达性 §2.5：taskId 必填；projectId/memberId 由宿主派生，传了就拒
const taskDiscussionSchema = z.object({
  taskId: nonEmpty('taskId'),
  afterSeq: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(50).optional()
}).strict()
const workAskSchema = z.object({
  question: z.string().trim().min(1).max(2000),
  blocking: z.boolean().optional(),
  options: z.array(z.object({ key: nonEmpty('key'), label: z.string().trim().min(1).max(200) }).strict()).max(4).optional(),
  taskId: nonEmpty('taskId').optional()
}).strict()
const reportProgressSchema = z.object({
  note: z.string().trim().min(1).max(500),
  stage: z.string().trim().min(1).max(80).optional(),
  taskId: nonEmpty('taskId').optional()
}).strict()

const ALLOWED_KEYS: Record<TeamMcpToolName, readonly string[]> = {
  ade_team_list_members: [],
  ade_team_read_messages: ['afterSeq', 'afterChangeSeq', 'limit', 'taskId'],
  ade_team_send_message: ['text', 'mentionIds', 'replyToId', 'taskId', 'requestReply', 'publishToProject', 'mode', 'clientRequestId'],
  ade_work_get_progress: ['taskId', 'runId', 'limit'],
  ade_task_discussion_read: ['taskId', 'afterSeq', 'limit'],
  ade_work_ask: ['question', 'blocking', 'options', 'taskId'],
  ade_work_report_progress: ['note', 'stage', 'taskId']
}

const SCHEMAS: Record<TeamMcpToolName, z.ZodType> = {
  ade_team_list_members: listMembersSchema,
  ade_team_read_messages: readMessagesSchema,
  ade_team_send_message: sendMessageSchema,
  ade_work_get_progress: workProgressSchema,
  ade_task_discussion_read: taskDiscussionSchema,
  ade_work_ask: workAskSchema,
  ade_work_report_progress: reportProgressSchema
}

const HOST_DERIVED_KEYS = new Set([
  'projectId', 'project_id', 'authorMemberId', 'author_member_id', 'sender', 'senderId', 'senderMemberId',
  'memberId', 'member_id', 'role', 'scope', 'nativeSessionId', 'native_session_id', 'sessionId', 'adeSessionId',
  'contextKey', 'context_key', 'rootMessageId', 'sourceKind', 'sourceId', 'originSurface', 'operationKind',
  'actor', 'principalId', 'consumeCursor', 'consumptionCursor', 'lastAppliedChangeSeq', 'markRead', 'acknowledge',
  'processedMessageIds', 'turnRef', 'systemAuthor', 'isSystem', 'approved', 'approvalId', 'status'
])

function safeKeyNames(keys: string[]): string[] {
  return keys.map((k) => (/^[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(k) ? k : 'invalid_key')).slice(0, 20)
}

export function validateTeamMcpArgs(
  toolName: TeamMcpToolName,
  rawArgs: Record<string, unknown>
): { ok: true; args: Record<string, unknown> } | {
  ok: false
  error: 'forbidden_argument' | 'invalid_argument'
  forbiddenKeys?: string[]
  issues?: Array<{ path: string; code: string }>
  code: string
} {
  const allowed = new Set(ALLOWED_KEYS[toolName])
  const extra = Object.keys(rawArgs).filter((key) => !allowed.has(key))
  const hostDerived = extra.filter((k) => HOST_DERIVED_KEYS.has(k))
  if (hostDerived.length > 0) {
    return {
      ok: false,
      error: 'forbidden_argument',
      forbiddenKeys: safeKeyNames(hostDerived),
      code: 'HOST_DERIVED_FIELD_FORBIDDEN'
    }
  }
  const parsed = SCHEMAS[toolName].safeParse(rawArgs)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path.length > 0 ? issue.path.filter((s) => typeof s === 'number' || /^[A-Za-z_]{1,30}$/.test(String(s))).join('.') || '(root)' : '(root)',
      code: String(issue.code)
    })).slice(0, 20)
    if (extra.length > 0) {
      return { ok: false, error: 'invalid_argument', issues: issues.length > 0 ? issues : [{ path: '(root)', code: 'unrecognized_keys' }], code: 'UNEXPECTED_ARGUMENT' }
    }
    return { ok: false, error: 'invalid_argument', issues, code: 'INVALID_ARGUMENT' }
  }
  return { ok: true, args: parsed.data as Record<string, unknown> }
}

interface TeamMcpTextResult {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

function jsonResult(payload: unknown, isError = false): TeamMcpTextResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {})
  }
}

function auditDenial(
  store: AdeStore,
  sessionId: string,
  projectId: string,
  action: string,
  code: string,
  safeReason: string,
  requestId: string | number | null,
  crossProject = false
): void {
  const decision: ExecutionAuthorizationDecision = {
    decision: 'deny',
    allowed: false,
    requiresApproval: false,
    code: crossProject ? 'cross_project' : 'forbidden',
    reason: `${code}: ${safeReason}`
  }
  recordExecutionAuthorizationAudit(store, {
    actor: 'ade_mcp',
    context: {
      projectId,
      sessionId,
      scopeId: `session:${sessionId}`,
      grantRef: `session-grant:${sessionId}`
    },
    request: { kind: 'mcp_tool', action },
    decision,
    sessionId,
    requestId
  })
}

export type TeamMcpPrincipal =
  | { ok: true; projectId: string; memberId: string; contextKey: string; memberKind: string }
  | { ok: false; code: string; reason: string }

/** 宿主派生当前 MCP 会话对应的团队成员、项目与上下文键；不信任何模型参数。 */
export function resolveMcpTeamPrincipal(
  store: AdeStore,
  sessionId: string,
  state: AdeMcpSessionRuntimeState | null
): TeamMcpPrincipal {
  if (!state) return { ok: false, code: 'SESSION_NOT_FOUND', reason: '宿主会话不存在' }
  const projectId = state.session.projectId
  if (!store.getProject(projectId)) return { ok: false, code: 'PROJECT_NOT_FOUND', reason: '会话绑定项目不存在' }

  const binding = getAgentSessionMemberBinding(store, sessionId)
  const ctxBySession = findTeamContextBySession(store, sessionId)
  let memberId = binding?.memberId ?? ctxBySession?.memberId ?? null
  let derivedContextKey = binding?.contextKey ?? ctxBySession?.contextKey ?? null
  if (!memberId && state.session.surface === 'bot') {
    // 总控会话以 orchestrator context_key 识别。空成员 id 本身不能提权。
    if (!isOrchestratorContextKey(derivedContextKey)) {
      return { ok: false, code: 'TEAM_MEMBER_UNBOUND', reason: '未绑定成员的 bot 会话不能调用团队 MCP 工具' }
    }
    memberId = ensureDefaultTeam(store, projectId).manager.id
  }
  if (!memberId && state.session.purpose === 'task_run') {
    const activeRunId = state.activeTurn?.runId ?? null
    const run = activeRunId ? store.getAgentRun(activeRunId) : null
    if (run && run.projectId === projectId) {
      const ctxByRun = store.db
        .prepare(`
          SELECT tc.member_id, tc.context_key
            FROM team_contexts tc
            JOIN team_members tm ON tm.id = tc.member_id
           WHERE tc.project_id = ? AND tc.run_id = ? AND tm.project_id = ? AND tm.status = 'active' AND tm.kind = 'agent'
        `)
        .all(projectId, run.id, projectId) as Array<{ member_id?: string; context_key?: string }>
      const distinctRunMembers = new Set(ctxByRun.map((r) => String(r.member_id ?? '')).filter(Boolean))
      if (distinctRunMembers.size === 1) {
        memberId = [...distinctRunMembers][0]!
        derivedContextKey = ctxByRun[0]?.context_key ? String(ctxByRun[0].context_key) : null
      } else {
        const ctxByTask = store.db
          .prepare(`
            SELECT tc.member_id, tc.context_key
              FROM team_contexts tc
              JOIN team_members tm ON tm.id = tc.member_id
             WHERE tc.project_id = ? AND tc.task_id = ? AND tm.project_id = ? AND tm.status = 'active' AND tm.kind = 'agent'
          `)
          .all(projectId, run.taskId, projectId) as Array<{ member_id?: string; context_key?: string }>
        const distinctTaskMembers = new Set(ctxByTask.map((r) => String(r.member_id ?? '')).filter(Boolean))
        if (distinctTaskMembers.size === 1) {
          memberId = [...distinctTaskMembers][0]!
          derivedContextKey = ctxByTask[0]?.context_key ? String(ctxByTask[0].context_key) : null
        } else {
          const task = store.getTask(run.taskId)
          const assigneeMemberId = task?.assigneeMemberId ?? null
          if (assigneeMemberId) {
            const matched = store.db
              .prepare("SELECT id FROM team_members WHERE project_id = ? AND status = 'active' AND kind = 'agent' AND id = ?")
              .get(projectId, assigneeMemberId) as { id?: string } | undefined
            if (matched?.id) memberId = String(matched.id)
          } else {
            const assignee = task?.assignee?.trim() ?? ''
            if (assignee) {
              const matched = store.db
                .prepare(`
                  SELECT id FROM team_members
                   WHERE project_id = ? AND status = 'active' AND kind = 'agent'
                     AND (id = ? OR display_name = ?)
                `)
                .all(projectId, assignee, assignee) as Array<{ id?: string }>
              if (matched.length === 1 && matched[0]?.id) {
                memberId = String(matched[0].id)
              }
            }
          }
        }
      }
    }
  }
  if (!memberId) {
    return { ok: false, code: 'TEAM_MEMBER_UNBOUND', reason: '当前会话未绑定项目团队成员身份' }
  }
  const row = store.db.prepare('SELECT project_id, status, kind FROM team_members WHERE id = ?').get(memberId) as
    | { project_id?: string; status?: string; kind?: string }
    | undefined
  if (!row || String(row.project_id) !== projectId) {
    return { ok: false, code: 'TEAM_MEMBER_PROJECT_MISMATCH', reason: '成员不属于会话绑定项目' }
  }
  if (String(row.status) !== 'active') {
    return { ok: false, code: 'TEAM_MEMBER_INACTIVE', reason: '成员已停用或授权已撤销，拒绝访问团队工具' }
  }
  return {
    ok: true,
    projectId,
    memberId,
    contextKey: normalizeTeamContextKey(derivedContextKey ?? TEAM_DEFAULT_CONTEXT_KEY),
    memberKind: String(row.kind ?? 'agent')
  }
}

type ScopeCheckResult =
  | { ok: true }
  | { ok: false; code: string; reason: string; crossProject?: boolean }

function checkTaskAndRunScope(
  store: AdeStore,
  session: AgentSession,
  state: AdeMcpSessionRuntimeState,
  memberId: string,
  projectId: string,
  taskId?: string,
  runId?: string
): ScopeCheckResult {
  let effectiveTaskId = taskId ?? null
  if (taskId !== undefined) {
    const task = store.getTask(taskId)
    if (!task || task.projectId !== projectId) {
      return { ok: false, code: 'CROSS_PROJECT_TASK', reason: '目标资源不属于当前会话项目', crossProject: true }
    }
    if (!memberCanAccessTask(store, projectId, memberId, taskId)) {
      return { ok: false, code: 'TEAM_TASK_FORBIDDEN', reason: '目标任务不在当前成员授权范围内' }
    }
  }
  if (runId !== undefined) {
    const run = store.getAgentRun(runId)
    if (!run || run.projectId !== projectId) {
      return { ok: false, code: 'CROSS_PROJECT_RUN', reason: '目标运行不属于当前会话项目', crossProject: true }
    }
    if (effectiveTaskId && run.taskId !== effectiveTaskId) {
      return { ok: false, code: 'RUN_TASK_MISMATCH', reason: '指定运行与任务不匹配' }
    }
    effectiveTaskId = run.taskId
    if (!memberCanAccessTask(store, projectId, memberId, run.taskId)) {
      return { ok: false, code: 'TEAM_RUN_FORBIDDEN', reason: '目标运行所属任务不在当前成员授权范围内' }
    }
  }

  // 跨工单防线：当前会话有活动 Worker scope 时，所查/所发工单任务若属于另一工单且不在成员个人授权内，拒绝。
  const scope = state.activeTurn?.runId ? resolveSessionWorkerScope(store, session, state.activeTurn.runId) : null
  if (scope && effectiveTaskId) {
    const link = getWorkOrderTaskLink(store, effectiveTaskId)
    if (link && link.orderId !== scope.orderId) {
      return { ok: false, code: 'CROSS_WORK_ORDER_SCOPE', reason: '目标属于其他工单范围，当前会话无权跨工单读取或写入' }
    }
  }
  return { ok: true }
}

function toSafeMcpMessage(msg: TeamMessageView): Record<string, unknown> {
  return {
    id: msg.id,
    seq: msg.seq,
    revision: msg.revision,
    authorMemberId: msg.authorMemberId,
    authorKind: msg.authorKind,
    authorName: msg.authorName,
    originSurface: msg.originSurface,
    sourceKind: msg.sourceKind,
    mode: msg.mode,
    visibility: msg.visibility,
    body: msg.body,
    replyToId: msg.replyToId,
    mentionIds: msg.mentionIds,
    taskId: msg.taskId,
    runId: msg.runId,
    artifactRefs: msg.artifactRefs.map((r) => ({ artifactId: r.artifactId, versionNo: r.versionNo })),
    createdAt: msg.createdAt
  }
}

const SAFE_CODES: Record<string, string> = {
  TEAM_INVALID: '消息或参数格式不符合团队契约',
  TEAM_TEXT_TOO_LONG: '消息正文超过长度上限',
  TEAM_TOO_MANY_MENTIONS: '单次明确提及成员数超过上限',
  TEAM_MENTION_INVALID: '提及成员不存在、已停用或不属于当前项目',
  TEAM_TASK_INVALID: '目标任务不存在或不属于当前项目',
  TEAM_RUN_INVALID: '目标运行不存在或不属于当前项目',
  TEAM_REPLY_INVALID: '回复目标不存在、跨项目或跨任务越权',
  TEAM_ARTIFACT_INVALID: '产物引用不存在、不属于当前项目或版本摘要不符',
  TEAM_AUTHOR_INVALID: '发送者成员身份无效或已停用',
  REQUEST_CONFLICT: '同一 clientRequestId 被用于不同内容',
  TEAM_MEMBER_INACTIVE: '成员已停用'
}

export async function executeTeamMcpTool(input: {
  store: AdeStore
  sessionId: string
  state: AdeMcpSessionRuntimeState
  toolName: TeamMcpToolName
  args: Record<string, unknown>
  requestId: string | number | null
}): Promise<TeamMcpTextResult> {
  const { store, sessionId, state, toolName, args, requestId } = input
  const definition = TEAM_MCP_TOOL_DEFINITIONS.find((t) => t.name === toolName)!
  const projectId = state.session.projectId

  const validated = validateTeamMcpArgs(toolName, args)
  if (!validated.ok) {
    const reason = validated.error === 'forbidden_argument'
      ? `不接受宿主派生的身份/范围/游标字段：${(validated.forbiddenKeys ?? []).join(', ')}`
      : '工具参数不符合 JSON Schema（已隐藏参数值）'
    auditDenial(store, sessionId, projectId, definition.action, validated.code, reason, requestId)
    return jsonResult(
      {
        error: validated.error,
        code: validated.code,
        ...(validated.forbiddenKeys ? { forbiddenKeys: validated.forbiddenKeys } : {}),
        ...(validated.issues ? { issues: validated.issues } : {})
      },
      true
    )
  }

  const principal = resolveMcpTeamPrincipal(store, sessionId, state)
  if (!principal.ok) {
    auditDenial(store, sessionId, projectId, definition.action, principal.code, principal.reason, requestId)
    return jsonResult({ error: 'authorization_denied', code: principal.code, reason: principal.reason }, true)
  }

  const v = validated.args
  try {
    if (toolName === 'ade_team_list_members') {
      const directory = new Map(listTeamMemberDirectory(store, principal.projectId).map((d) => [d.memberId, d]))
      const members = listTeamMembers(store, principal.projectId)
        .filter((m) => m.status === 'active')
        .map((m) => ({
          id: m.id,
          displayName: m.displayName,
          kind: m.kind,
          role: m.role,
          status: m.status,
          summary: directory.get(m.id)?.responsibility || m.role,
          mentionLabel: directory.get(m.id)?.mentionLabel ?? m.displayName
        }))
      return jsonResult({ members })
    }

    if (toolName === 'ade_team_read_messages') {
      const taskId = v.taskId as string | undefined
      const scope = checkTaskAndRunScope(store, state.session, state, principal.memberId, principal.projectId, taskId)
      if (!scope.ok) {
        auditDenial(store, sessionId, projectId, definition.action, scope.code, scope.reason, requestId, scope.crossProject)
        return jsonResult({ error: 'authorization_denied', code: scope.code, reason: scope.reason }, true)
      }
      const limit = (v.limit as number | undefined) ?? TEAM_PAGE_SIZE
      const grantedTaskIds = [...getMemberAuthorizedTaskIds(store, principal.projectId, principal.memberId)]
      const grantedRestricted = getMemberGrantedRestrictedTaskIds(store, principal.projectId, principal.memberId)
      const boundTaskId = getTeamContext(store, principal.projectId, principal.memberId, principal.contextKey)?.taskId ?? null

      if (v.afterChangeSeq !== undefined) {
        const page = listTeamIncrementalMessages(store, {
          projectId: principal.projectId,
          afterChangeSeq: v.afterChangeSeq as number,
          limit,
          viewerMemberId: principal.memberId,
          grantedTaskIds,
          grantedRestrictedTaskIds: grantedRestricted
        })
        return jsonResult({
          afterChangeSeq: v.afterChangeSeq,
          nextAfterChangeSeq: page.nextAfterChangeSeq,
          hasMore: page.hasMore,
          items: page.items.map((item) => ({
            messageId: item.messageId,
            changeSeq: item.changeSeq,
            revision: item.revision,
            op: item.op,
            ...(item.op === 'upsert' && item.message ? { message: toSafeMcpMessage(item.message) } : {})
          })),
          removedMessageIds: page.removedMessageIds,
          consumptionAdvanced: false
        })
      }

      const afterSeq = (v.afterSeq as number | undefined) ?? 0
      const rows = store.db.prepare(`
        SELECT id, seq FROM team_messages
         WHERE project_id = ? AND seq > ? ${taskId ? 'AND task_id = ?' : ''}
         ORDER BY seq ASC
         LIMIT ?
      `).all(...(taskId ? [principal.projectId, afterSeq, taskId, limit * 5] : [principal.projectId, afterSeq, limit * 5])) as Array<{ id: string; seq: number }>
      const views: Record<string, unknown>[] = []
      let lastSeq = afterSeq
      let hasMore = false
      for (const r of rows) {
        if (views.length >= limit) {
          hasMore = true
          break
        }
        const raw = store.db.prepare('SELECT * FROM team_messages WHERE id = ?').get(r.id) as Record<string, unknown>
        if (!canMemberSeeMessageRow(store, raw, principal.memberId, grantedTaskIds, grantedRestricted, boundTaskId)) continue
        const view = getTeamMessageById(store, principal.projectId, r.id)
        if (view && view.audience !== 'control' && view.audience !== 'private') {
          views.push(toSafeMcpMessage(view))
          lastSeq = view.seq
        }
      }
      return jsonResult({
        items: views,
        ...(views.length > 0 ? { nextCursor: String(lastSeq) } : {}),
        hasMore,
        consumptionAdvanced: false
      })
    }

    if (toolName === 'ade_team_send_message') {
      const taskId = v.taskId as string | undefined
      const replyToId = v.replyToId as string | undefined
      const mentionIds = (v.mentionIds as string[] | undefined) ?? []
      const scope = checkTaskAndRunScope(store, state.session, state, principal.memberId, principal.projectId, taskId)
      if (!scope.ok) {
        auditDenial(store, sessionId, projectId, definition.action, scope.code, scope.reason, requestId, scope.crossProject)
        return jsonResult({ error: 'authorization_denied', code: scope.code, reason: scope.reason }, true)
      }
      for (const memberId of mentionIds) {
        const m = store.db.prepare('SELECT project_id, status FROM team_members WHERE id = ?').get(memberId) as { project_id?: string; status?: string } | undefined
        if (!m || String(m.project_id) !== principal.projectId || String(m.status) !== 'active') {
          auditDenial(store, sessionId, projectId, definition.action, 'TEAM_MENTION_INVALID', '提及成员不存在、已停用或不属于当前项目', requestId)
          return jsonResult({ error: 'authorization_denied', code: 'TEAM_MENTION_INVALID', reason: '提及成员不存在、已停用或不属于当前项目' }, true)
        }
      }
      if (replyToId) {
        const parent = store.db.prepare('SELECT project_id, task_id FROM team_messages WHERE id = ?').get(replyToId) as { project_id?: string; task_id?: string | null } | undefined
        if (!parent || String(parent.project_id) !== principal.projectId) {
          auditDenial(store, sessionId, projectId, definition.action, 'CROSS_PROJECT_REPLY', '回复目标不属于当前项目', requestId, true)
          return jsonResult({ error: 'authorization_denied', code: 'CROSS_PROJECT_REPLY', reason: '回复目标不属于当前项目' }, true)
        }
        if (parent.task_id && !memberCanAccessTask(store, principal.projectId, principal.memberId, String(parent.task_id))) {
          auditDenial(store, sessionId, projectId, definition.action, 'REPLY_PARENT_FORBIDDEN', '无权回复目标消息所属范围', requestId)
          return jsonResult({ error: 'authorization_denied', code: 'REPLY_PARENT_FORBIDDEN', reason: '无权回复目标消息所属范围' }, true)
        }
      }

      const turnTag = state.activeTurn?.turnId ?? ''
      const defaultRequestId = 'mcp_' + createHash('sha256')
        .update(JSON.stringify([sessionId, turnTag, v.text, mentionIds, replyToId ?? null, taskId ?? null, v.mode ?? 'discuss', v.requestReply === true]))
        .digest('hex')
        .slice(0, 32)

      const clientRequestId = (v.clientRequestId as string | undefined) ?? defaultRequestId
      const receipt = await routeTeamSend(
        store,
        {
          send: async () => {
            throw new Error('成员经 MCP 发送的消息不允许转发到 BOT_SEND')
          }
        },
        {
          projectId: principal.projectId,
          clientRequestId,
          operationKind: 'message',
          text: v.text,
          ...(mentionIds.length > 0 ? { mentionIds } : {}),
          ...(replyToId ? { replyToId } : {}),
          ...(taskId ? { taskId } : {}),
          ...(v.publishToProject !== undefined ? { publishToProject: v.publishToProject } : {}),
          ...(v.requestReply !== undefined ? { requestReply: v.requestReply } : {}),
          ...(v.mode !== undefined ? { mode: v.mode } : {})
        },
        { authorMemberId: principal.memberId, principalId: principal.memberId }
      )
      if (receipt.status === 'blocked') {
        auditDenial(
          store,
          sessionId,
          projectId,
          definition.action,
          receipt.reasonCode ?? 'SEND_BLOCKED',
          `团队发送被宿主范围门禁阻止：${receipt.reasonCode ?? 'BLOCKED'}`,
          requestId
        )
        return jsonResult({ ...receipt, tool: toolName }, true)
      }
      return jsonResult({ ...receipt, tool: toolName })
    }

    if (toolName === 'ade_work_get_progress') {
      const taskId = v.taskId as string | undefined
      const runId = v.runId as string | undefined
      const scope = checkTaskAndRunScope(store, state.session, state, principal.memberId, principal.projectId, taskId, runId)
      if (!scope.ok) {
        auditDenial(store, sessionId, projectId, definition.action, scope.code, scope.reason, requestId, scope.crossProject)
        return jsonResult({ error: 'authorization_denied', code: scope.code, reason: scope.reason }, true)
      }
      const limit = (v.limit as number | undefined) ?? 10
      const isPrivileged = principal.memberKind === 'manager' || principal.memberKind === 'user'
      const allowedTasks = new Set(
        [...getMemberAuthorizedTaskIds(store, principal.projectId, principal.memberId)]
          .filter((id) => memberCanAccessTask(store, principal.projectId, principal.memberId, id))
      )
      if (!isPrivileged && taskId && !allowedTasks.has(taskId)) {
        auditDenial(
          store,
          sessionId,
          projectId,
          definition.action,
          'TEAM_TASK_FORBIDDEN',
          '目标任务不在当前成员授权范围内',
          requestId
        )
        return jsonResult({ error: 'authorization_denied', code: 'TEAM_TASK_FORBIDDEN', reason: '目标任务不在当前成员授权范围内' }, true)
      }
      let runs: ReturnType<AdeStore['listAgentRuns']> = []
      if (runId) {
        const targetRun = store.getAgentRun(runId)!
        if (!isPrivileged && !allowedTasks.has(targetRun.taskId)) {
          auditDenial(
            store,
            sessionId,
            projectId,
            definition.action,
            'TEAM_RUN_FORBIDDEN',
            '目标运行所属任务不在当前成员授权范围内',
            requestId
          )
          return jsonResult({ error: 'authorization_denied', code: 'TEAM_RUN_FORBIDDEN', reason: '目标运行所属任务不在当前成员授权范围内' }, true)
        }
        runs = [targetRun]
      } else if (taskId) {
        runs = store.listAgentRuns(taskId)
      } else if (isPrivileged) {
        for (const task of store.listTasks(principal.projectId)) runs.push(...store.listAgentRuns(task.id))
      } else {
        for (const tid of allowedTasks) runs.push(...store.listAgentRuns(tid))
      }
      runs = runs
        .filter((r) => r.projectId === principal.projectId && (isPrivileged || allowedTasks.has(r.taskId)))
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id))
        .slice(0, limit)

      const items = runs.map((run) => {
        const checkpoints = listRunCheckpoints(store, { projectId: principal.projectId, taskId: run.taskId })
          .filter((cp) => cp.runId === run.id)
          .sort((a, b) => b.seq - a.seq)
          .slice(0, 3)
          .map((cp) => ({ id: cp.id, seq: cp.seq, status: cp.status, nextAction: cp.nextAction, updatedAt: cp.updatedAt }))
        const artifacts = store.listTaskArtifacts(run.taskId)
          .filter((a) => a.projectId === principal.projectId && (a.runId === run.id || (a.runId === null && run.artifactIds.includes(a.id))))
          .slice(0, 20)
          .map((a) => ({ id: a.id, versionNo: a.versionNo, kind: a.kind, verificationStatus: a.verificationStatus, sha256: a.sha256 }))
        return {
          id: run.id,
          taskId: run.taskId,
          status: run.status,
          summary: run.summary,
          costUsd: run.costUsd,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
          stopBlockedReason: run.stopBlockedReason ?? null,
          checkpoints,
          artifacts
        }
      })
      return jsonResult({ runs: items })
    }

    // V1.5 任务卡评论可达性 §2.5：成员按需读取指定任务上的评论。
    // 行来自 listTaskCommentRows，成员可见性只走 canMemberSeeMessageRow（经 listTaskCommentRowsForMember），
    // control/private 永不返回；范围检查沿用 checkTaskAndRunScope（本项目内 + 非受限任务放行 + 跨工单防线）。
    if (toolName === 'ade_task_discussion_read') {
      const taskId = v.taskId as string
      const scope = checkTaskAndRunScope(store, state.session, state, principal.memberId, principal.projectId, taskId)
      if (!scope.ok) {
        auditDenial(store, sessionId, projectId, definition.action, scope.code, scope.reason, requestId, scope.crossProject)
        return jsonResult({ error: 'authorization_denied', code: scope.code, reason: scope.reason }, true)
      }
      const afterSeq = (v.afterSeq as number | undefined) ?? 0
      const limit = (v.limit as number | undefined) ?? 20
      const boundTaskId = getTeamContext(store, principal.projectId, principal.memberId, principal.contextKey)?.taskId ?? null
      const rows = listTaskCommentRowsForMember(store, principal.projectId, taskId, principal.memberId, { boundTaskId })
      const eligible = rows.filter((row) => Number(row.seq) > afterSeq)
      const page = eligible.slice(0, limit)
      const items = page.map((row) => {
        const author = authorInfo(store, row)
        return {
          seq: Number(row.seq),
          id: String(row.id),
          authorName: author.name,
          authorKind: author.kind,
          createdAt: String(row.created_at),
          text: row.body == null ? '' : String(row.body),
          mode: String(row.mode),
          visibility: String(row.visibility),
          replyToId: row.reply_to_id == null ? null : String(row.reply_to_id)
        }
      })
      return jsonResult({
        taskId,
        items,
        nextAfterSeq: page.length > 0 ? Number(page[page.length - 1]!.seq) : afterSeq,
        hasMore: eligible.length > page.length,
        consumptionAdvanced: false
      })
    }

    if (toolName === 'ade_work_ask') {
      const taskId = v.taskId as string | undefined
      if (taskId) {
        const scope = checkTaskAndRunScope(store, state.session, state, principal.memberId, principal.projectId, taskId)
        if (!scope.ok) {
          auditDenial(store, sessionId, projectId, definition.action, scope.code, scope.reason, requestId, scope.crossProject)
          return jsonResult({ error: 'authorization_denied', code: scope.code, reason: scope.reason }, true)
        }
      }
      const asked = askMemberQuestion(store, {
        projectId: principal.projectId,
        memberId: principal.memberId,
        question: String(v.question),
        blocking: v.blocking === true,
        options: (v.options as Array<{ key: string; label: string }> | undefined) ?? [],
        taskId: taskId ?? null,
        sessionId
      })
      if (asked.blocking) {
        const settled = await waitForMemberQuestionAnswer(store, asked.id)
        if (settled.status === 'answered' && settled.answer) {
          consumeQueuedMemberNotes(store, principal.projectId, principal.memberId)
          return jsonResult({
            questionId: settled.id,
            status: settled.status,
            blocking: true,
            checkpointSaved: Boolean(settled.checkpointJson),
            answer: settled.answer,
            resumed: true
          })
        }
        return jsonResult({
          questionId: settled.id,
          status: settled.status,
          blocking: true,
          checkpointSaved: Boolean(settled.checkpointJson),
          hung: true,
          resumed: false
        })
      }
      return jsonResult({
        questionId: asked.id,
        status: asked.status,
        blocking: asked.blocking,
        checkpointSaved: Boolean(asked.checkpointJson)
      })
    }

    if (toolName === 'ade_work_report_progress') {
      const reported = reportMemberProgress(store, {
        projectId: principal.projectId,
        memberId: principal.memberId,
        note: String(v.note),
        stage: (v.stage as string | undefined) ?? null
      })
      return jsonResult(reported)
    }
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : ''
    if (code && SAFE_CODES[code]) {
      auditDenial(store, sessionId, projectId, definition.action, code, SAFE_CODES[code], requestId)
      return jsonResult({ error: 'tool_rejected', code, reason: SAFE_CODES[code] }, true)
    }
    auditDenial(store, sessionId, projectId, definition.action, 'TEAM_TOOL_ERROR', '团队工具执行失败（详细内部错误不回传给模型）', requestId)
    return jsonResult({ error: 'tool_error', code: 'TEAM_TOOL_ERROR', reason: '团队工具执行未完成，请核对参数或联系宿主管理员' }, true)
  }

  return jsonResult({ error: 'unknown_tool' }, true)
}
