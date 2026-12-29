/**
 * PEU V0.2 P0-2 / P0-3：统一的群聊/问询升级为正式轻量任务服务。
 *
 * 约定：
 * - 「保存草稿」只走 message-drafts.ts 的 saveMessageDraft（不建任务、不改状态）；
 * - 所有由群聊或已回复问询升级为正式轻量任务的需求，统一经本服务执行；
 * - 首期严格禁止将 private / control 受限消息升级或复制到公开任务；
 * - 原 request 义务若已处于终态（如 S9 已 satisfied），保持原终态不变，
 *   通过 ensureDeliveryFollowupObligation 追加 delivery_followup 后续义务；
 * - 同 (project_id, source_message_id) 在活跃状态下最多允许 1 条轻量/升级任务；
 *   取消后可新建活跃任务（由 v63 部分唯一索引与此处检查双重保证）。
 */
import type {
  AgentRole,
  PromoteDelegationToTaskInput,
  PromoteDelegationToTaskResult
} from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import { parseMessageAudience } from '../../shared/orchestrator-audience'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { addObligationLink, ensureDeliveryFollowupObligation } from './manager-obligations'
import { saveMessageDraft } from './message-drafts'
import {
  computeTaskExecutionProposalHash,
  createAuthorizedTaskExecutionAuthorization,
  findTaskExecutionAuthorizationByRequestId
} from './task-execution-authorizations'
import { withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

function resolveSourceAudience(store: AdeStore, projectId: string, sourceMessageId: string): 'team' | 'control' | 'private' {
  const row = store.db
    .prepare('SELECT audience FROM team_messages WHERE id = ? AND project_id = ?')
    .get(sourceMessageId, projectId) as { audience?: string | null } | undefined
  if (!row) {
    throw new Error(`PROMOTE_SOURCE_NOT_FOUND：来源消息不存在或不属于当前项目：${sourceMessageId}`)
  }
  return parseMessageAudience(row.audience, 'team')
}

function findActiveLightweightTaskForSource(
  store: AdeStore,
  projectId: string,
  sourceMessageId: string
): { id: string; title: string; status: string } | null {
  const row = store.db
    .prepare(
      `SELECT id, title, status FROM tasks
        WHERE project_id = ?
          AND source_message_id = ?
          AND origin_kind IN ('lightweight_delegation', 'chat_promotion')
          AND status <> 'cancelled'
        LIMIT 1`
    )
    .get(projectId, sourceMessageId) as { id?: string; title?: string; status?: string } | undefined
  if (!row?.id) return null
  return { id: String(row.id), title: String(row.title ?? ''), status: String(row.status ?? 'todo') }
}

function resolveMemberForPromote(
  store: AdeStore,
  projectId: string,
  memberId?: string | null
): { id: string; displayName: string; role: AgentRole } | null {
  if (!memberId?.trim()) return null
  const row = store.db
    .prepare(
      `SELECT id, display_name, role, status, kind FROM team_members
        WHERE id = ? AND project_id = ?`
    )
    .get(memberId.trim(), projectId) as SqlRow | undefined
  if (!row || String(row.status) !== 'active' || String(row.kind) !== 'agent') {
    throw new Error(`PROMOTE_MEMBER_INVALID：目标成员不存在、已停用或不是本项目 Agent：${memberId}`)
  }
  const rawRole = String(row.role ?? 'creative')
  const allowedRoles: AgentRole[] = [
    'coordinator',
    'research',
    'creative',
    'compliance',
    'growth_analyst',
    'channel_tiktok',
    'channel_youtube',
    'channel_x',
    'channel_xiaohongshu'
  ]
  const role: AgentRole = allowedRoles.includes(rawRole as AgentRole)
    ? (rawRole as AgentRole)
    : 'creative'
  return { id: String(row.id), displayName: String(row.display_name ?? ''), role }
}

export function promoteDelegationToTask(
  store: AdeStore,
  dataDir: string,
  input: PromoteDelegationToTaskInput
): PromoteDelegationToTaskResult {
  const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : ''
  const sourceMessageId = typeof input.sourceMessageId === 'string' ? input.sourceMessageId.trim() : ''
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  const deliverable = typeof input.deliverable === 'string' ? input.deliverable.trim() : ''
  const acceptanceCriteria = Array.isArray(input.acceptanceCriteria)
    ? input.acceptanceCriteria.map((c) => String(c).trim()).filter(Boolean)
    : []
  if (!projectId || !store.getProject(projectId)) {
    throw new Error(`PROMOTE_PROJECT_NOT_FOUND：项目不存在：${projectId}`)
  }
  if (!sourceMessageId) throw new Error('PROMOTE_INVALID：sourceMessageId 不能为空')
  if (!title) throw new Error('PROMOTE_INVALID：任务标题不能为空')
  if (!deliverable) throw new Error('PROMOTE_INVALID：交付物说明不能为空')
  if (acceptanceCriteria.length === 0) {
    throw new Error('PROMOTE_INVALID：至少需要一条验收标准')
  }

  const audience = resolveSourceAudience(store, projectId, sourceMessageId)
  if (audience !== 'team') {
    throw new Error('PROMOTE_AUDIENCE_RESTRICTED：受限或私密消息首期禁止升级为公开项目任务')
  }

  const requestId = input.requestId?.trim() || null
  if (requestId) {
    const existingAuth = findTaskExecutionAuthorizationByRequestId(store, projectId, requestId)
    if (existingAuth) {
      const existingTask = store.getTask(existingAuth.taskId)
      if (existingTask) {
        return {
          task: existingTask,
          asset: null,
          obligationId: existingTask.obligationId ?? '',
          followupCreated: false,
          deduplicated: true
        }
      }
    }
  }

  const activeExisting = findActiveLightweightTaskForSource(store, projectId, sourceMessageId)
  if (activeExisting) {
    throw new Error(
      `LIGHTWEIGHT_TASK_ALREADY_EXISTS：该消息已存在活跃正式任务「${activeExisting.title}」（${activeExisting.id}，${activeExisting.status}）`
    )
  }

  const member = resolveMemberForPromote(store, projectId, input.assigneeMemberId)
  const agentRole: AgentRole = member?.role ?? 'creative'

  const createdResult = withTransaction(store, () => {
    const { target, createdFollowup } = ensureDeliveryFollowupObligation(store, {
      projectId,
      sourceMessageId,
      designatedMemberId: member?.id ?? null,
      initialState: 'in_progress'
    })

    const execution = genericDocumentExecution([], acceptanceCriteria)
    const task = store.createTask({
      projectId,
      title,
      deliverable,
      description: `由群聊消息 ${sourceMessageId} 升级为正式交付任务`,
      taskType: 'content',
      agentRole,
      assignee: member?.displayName ?? '未指派',
      assigneeMemberId: member?.id ?? null,
      acceptanceCriteria,
      execution,
      originKind: 'chat_promotion',
      sourceMessageId,
      obligationId: target.id
    })

    const proposalHash = computeTaskExecutionProposalHash({
      projectId,
      sourceMessageId,
      memberId: member?.id ?? null,
      title: task.title,
      deliverable: task.deliverable,
      acceptanceCriteria: task.acceptanceCriteria,
      taskType: task.taskType,
      executionJson: task.execution ? JSON.stringify(task.execution) : null
    })

    createAuthorizedTaskExecutionAuthorization(store, {
      projectId,
      taskId: task.id,
      proposalHash,
      expectedVersion: managerTaskStateVersion(task),
      grantedBy: 'ceo',
      requestId,
      reason: 'CEO 从群聊/委派记录主动升级为正式任务',
      payloadJson: JSON.stringify({
        sourceMessageId,
        memberId: member?.id ?? null,
        promotedBy: 'ceo'
      })
    })

    addObligationLink(store, {
      projectId,
      obligationId: target.id,
      linkKind: 'task',
      linkRef: task.id
    })

    store.recordActivity({
      projectId,
      taskId: task.id,
      actor: 'ceo',
      action: 'task.promoted_from_chat',
      eventType: 'task_promoted',
      decision: 'allowed',
      reason: `从群聊消息 ${sourceMessageId} 升级为正式任务「${task.title}」`,
      metadata: {
        sourceMessageId,
        obligationId: target.id,
        followupCreated: createdFollowup,
        assigneeMemberId: member?.id ?? null
      }
    })

    return { task, obligationId: target.id, followupCreated: createdFollowup }
  })

  // 解耦：若调用方同时要求保存已有回复为草稿，独立调用 saveMessageDraft（不改变任务状态或 targetArtifactId）。
  let savedAsset = null
  if (input.saveReplyMessageId?.trim()) {
    savedAsset = saveMessageDraft(store, dataDir, {
      projectId,
      messageId: input.saveReplyMessageId.trim(),
      taskId: createdResult.task.id,
      title,
      format: input.draftFormat ?? 'md'
    }).asset
  }

  return {
    task: createdResult.task,
    asset: savedAsset,
    obligationId: createdResult.obligationId,
    followupCreated: createdResult.followupCreated,
    deduplicated: false
  }
}
