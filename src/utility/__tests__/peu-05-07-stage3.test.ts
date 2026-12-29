import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeInfo } from '../../shared/contracts'
import { REVIEW_CANDIDATE_CHANGED_PREFIX } from '../../shared/contracts'
import { MEMBER_DELIVERY_CONTRACT_VERSION } from '../../shared/execution-contract'
import { computeEngineIdentityKey } from '../runtime/runtime-engine-identity'
import { saveRuntimeLiveTestObservation, saveRuntimeProtocolObservation } from '../db/runtime-setup'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, listProjectMessages, sendTeamMessage } from '../db/team-collaboration'
import { inviteTeamMember, teamMemberVersion } from '../db/team-member-lifecycle'
import {
  addObligationLink,
  ensureObligationForSourceMessage,
  getObligationById,
  getObligationBySourceMessage,
  markObligationSatisfied
} from '../db/manager-obligations'
import { createMemberWorkTurn, finishMemberWorkTurn } from '../db/member-work-turns'
import { listBoardDelegationOverview } from '../db/board-delegations'
import { saveMessageDraft } from '../db/message-drafts'
import { promoteDelegationToTask } from '../db/lightweight-tasks'
import { submitTaskCandidateForReview } from '../db/task-review-submission'
import { getTaskTimeline } from '../db/task-timeline'
import { readManagerActionUsage } from '../db/manager-state'
import { isTaskAllowedByExecutionAuthorization } from '../db/task-execution-authorizations'
import { getManagerSettings, updateManagerSettings } from '../db/manager-policy'
import { createManagerActionTool } from '../bot/manager-executor'
import { respondManagerDecision } from '../bot/manager-decisions'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { resolveTaskRuntime } from '../members/task-runtime'

const cacheStub: { snapshot: { probedAt: string; runtimes: RuntimeInfo[] } | null } = { snapshot: null }

vi.mock('../runtime/cli-detector', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtime/cli-detector')>()
  return {
    ...actual,
    getCachedRuntimeDetection: vi.fn(() => cacheStub.snapshot),
    detectInstalledRuntimes: vi.fn(async () => ({
      probedAt: '2026-12-29T00:00:00.000Z',
      runtimes: cacheStub.snapshot?.runtimes ?? []
    }))
  }
})

const dirs: string[] = []
const stores: AdeStore[] = []

beforeEach(() => {
  cacheStub.snapshot = null
})

afterEach(() => {
  for (const s of stores.splice(0)) {
    try {
      s.close()
    } catch {
      // ignore
    }
  }
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true, maxRetries: 10 })
  }
})

function runtimeInfo(id: 'cli_codex' | 'cli_agy', label: string): RuntimeInfo & { id: 'cli_codex' | 'cli_agy' } {
  return {
    id,
    label,
    category: 'brain',
    available: true,
    version: '1.0.0',
    resolvedPath: `/tmp/fake-${id}`,
    supportsNativeVideo: false,
    supportsStructuredSchema: false,
    supportsMediaGen: false,
    supportsCancel: true,
    authStatus: 'ready',
    note: 'ready note',
    lastRealRun: null
  }
}

function seedRuntime(store: AdeStore, runtime: RuntimeInfo & { id: 'cli_codex' | 'cli_agy' }) {
  const identity = computeEngineIdentityKey({
    runtimeId: runtime.id,
    source: null,
    resolvedPath: runtime.resolvedPath,
    version: runtime.version,
    contentHash: null
  })
  saveRuntimeProtocolObservation(store, runtime.id, {
    status: 'verified',
    detail: 'ok',
    verifiedAt: '2026-12-29T00:00:00.000Z',
    binaryPath: runtime.resolvedPath,
    version: runtime.version,
    engineIdentityKey: identity
  })
  saveRuntimeLiveTestObservation(store, runtime.id, {
    status: 'passed',
    at: '2026-12-29T00:00:00.000Z',
    detail: null,
    binaryPath: runtime.resolvedPath,
    version: runtime.version,
    engineIdentityKey: identity,
    contractVersion: MEMBER_DELIVERY_CONTRACT_VERSION
  })
}

function setupProject() {
  const dataDir = mkdtempSync(join(tmpdir(), 'tk-money-peu-s3-'))
  dirs.push(dataDir)
  const store = new AdeStore(':memory:')
  stores.push(store)
  const project = store.createProject({ name: 'PEU 阶段3 测试项目', category: 'toys' })
  ensureDefaultTeam(store, project.id)
  const codex = runtimeInfo('cli_codex', 'Codex CLI')
  const agy = runtimeInfo('cli_agy', 'Antigravity agy')
  cacheStub.snapshot = { probedAt: '2026-12-29T00:00:00.000Z', runtimes: [codex, agy] }
  seedRuntime(store, codex)
  seedRuntime(store, agy)
  allowFreeManagerRuntime(store, project.id, 'cli_codex', 'cli_agy')
  store.setRuntimeBinding({ projectId: project.id, agentRole: 'creative', runtimeId: 'cli_codex' })
  return { store, dataDir, projectId: project.id }
}

function inviteWriter(
  store: AdeStore,
  projectId: string,
  displayName: string,
  runtimeId: 'cli_codex' | 'cli_agy',
  requestId: string
) {
  const invited = inviteTeamMember(store, {
    projectId,
    displayName,
    role: 'creative',
    runtimeId,
    separateIdentity: true,
    parallelReason: '测试用',
    requestId
  })
  const member = store.db.prepare('SELECT * FROM team_members WHERE id = ?').get(invited.memberId) as {
    id: string
    updated_at: string
  }
  return {
    memberId: invited.memberId,
    version: teamMemberVersion({
      id: member.id,
      projectId,
      kind: 'agent',
      displayName,
      role: 'creative',
      runtimeBindingRef: runtimeId,
      status: 'active',
      createdAt: member.updated_at
    })
  }
}

function makeActionTool(store: AdeStore, projectId: string) {
  return createManagerActionTool({
    store,
    projectId,
    policy: getManagerSettings(store, projectId).policy
  })
}

async function createAuthorizedLightweightTask(
  store: AdeStore,
  projectId: string,
  member: { memberId: string; version: number },
  sourceMessageId: string,
  actionId: string
) {
  const tool = makeActionTool(store, projectId)
  const receipt = await tool.execute({
    projectId,
    actionId,
    targetRef: member.memberId,
    expectedVersion: member.version,
    reason: '创建轻量正式任务',
    action: {
      kind: 'delegate_member_work',
      payload: {
        memberId: member.memberId,
        sourceMessageId,
        instruction: '撰写推广文案',
        expectedResult: '一份 Markdown 文案',
        taskDraft: {
          title: '撰写推广文案',
          deliverable: '推广文案.md',
          acceptanceCriteria: ['可读且含卖点'],
          expectedOutputs: [{ key: 'copy_doc', kind: 'document', required: true }]
        }
      }
    }
  })
  expect(receipt.status).toBe('applied')
  const data = receipt.data as { taskId: string; approvalId: string; obligationId: string }
  respondManagerDecision(store, {
    approvalId: data.approvalId,
    optionKey: 'confirm_task',
    actor: 'ceo'
  })
  return { taskId: data.taskId, obligationId: data.obligationId, tool }
}

function projectMessages(store: AdeStore, projectId: string) {
  return listProjectMessages(store, projectId, { limit: 50 }).items
}

describe('PEU Stage 3 (PEU-05 same-task substitute + PEU-07 review loop)', () => {
  it('lets a substitute take over the same failed task_id and keeps delivery_followup obligation', async () => {
    const { store, projectId } = setupProject()
    const writer = inviteWriter(store, projectId, '文案写手', 'cli_codex', 'inv-s3-a')
    const msg = sendTeamMessage(store, {
      send: {
        projectId,
        operationKind: 'message',
        clientRequestId: 'req-s3-handoff',
        text: '@文案写手 写一份推广文案',
        audience: 'team'
      }
    })
    const created = await createAuthorizedLightweightTask(
      store,
      projectId,
      writer,
      msg.messageId,
      'act-s3-create'
    )
    const task = store.getTask(created.taskId)!
    expect(task.execution?.runtimeId).toBeUndefined()

    const firstTurn = store.db
      .prepare(`SELECT id FROM member_work_turns WHERE task_id = ? ORDER BY created_at ASC LIMIT 1`)
      .get(task.id) as { id: string }
    finishMemberWorkTurn(store, firstTurn.id, {
      status: 'failed',
      resultSummary: '模型不可用',
      blockerText: '模型不可用'
    })
    store.transitionTask({
      taskId: task.id,
      toStatus: 'failed',
      actor: 'host',
      reason: '原成员执行失败'
    })

    const substitute = inviteWriter(store, projectId, '替补写手', 'cli_agy', 'inv-s3-b')
    const failedTask = store.getTask(task.id)!
    const takeover = {
      projectId,
      actionId: 'act-s3-substitute',
      targetRef: failedTask.id,
      expectedVersion: managerTaskStateVersion(failedTask),
      reason: '原写手失败，改派替补接手同一任务',
      action: {
        kind: 'delegate_member_work' as const,
        payload: {
          memberId: substitute.memberId,
          sourceMessageId: msg.messageId,
          taskId: failedTask.id,
          instruction: '接续撰写推广文案',
          expectedResult: '一份 Markdown 文案'
        }
      }
    }
    updateManagerSettings(store, projectId, { policy: { maxRecoveryAttempts: 0 } })
    const limited = await created.tool.execute({ ...takeover, actionId: 'act-s3-over-limit' })
    expect(limited.status).toBe('rejected')
    expect(store.getTask(task.id)?.status).toBe('failed')
    expect(readManagerActionUsage(store, projectId).recoveryAttemptsUsed).toBe(0)
    updateManagerSettings(store, projectId, { policy: { maxRecoveryAttempts: 1 } })
    const receipt = await created.tool.execute(takeover)
    expect(receipt.status).toBe('applied')
    const updated = store.getTask(task.id)!
    expect(readManagerActionUsage(store, projectId).recoveryAttemptsUsed).toBe(1)
    expect(isTaskAllowedByExecutionAuthorization(store, updated)).toBe(true)
    expect(updated.id).toBe(task.id)
    expect(updated.status).toBe('todo')
    expect(updated.assigneeMemberId).toBe(substitute.memberId)
    expect(resolveTaskRuntime(store, updated).runtimeId).toBe('cli_agy')

    const handoffs = store.db
      .prepare('SELECT COUNT(*) AS n FROM task_handoffs WHERE task_id = ?')
      .get(task.id) as { n: number }
    expect(Number(handoffs.n)).toBeGreaterThanOrEqual(1)
    const reassigned = store.listAuditLogs(projectId, 50, task.id).some((log) => log.action === 'manager.task_reassigned')
    expect(reassigned).toBe(true)
    expect(projectMessages(store, projectId).some((item) => item.sourceKind === 'task_reassigned')).toBe(true)

    const turns = store.db
      .prepare('SELECT id, member_id, task_id, obligation_id, status FROM member_work_turns WHERE task_id = ? ORDER BY created_at ASC')
      .all(task.id) as Array<{ id: string; member_id: string; task_id: string; obligation_id: string | null; status: string }>
    expect(turns).toHaveLength(2)
    expect(turns[1]!.member_id).toBe(substitute.memberId)
    expect(turns[1]!.task_id).toBe(task.id)
    const followup = getObligationById(store, turns[1]!.obligation_id!)
    expect(followup?.obligationKind === 'delivery_followup' || followup?.id === created.obligationId).toBe(true)

    const overview = listBoardDelegationOverview(store, { projectId })
    const group = overview.groups[0]!
    expect(group.linkedTasks[0]!.taskId).toBe(task.id)
    expect(group.attemptChains.flat().filter((attempt) => attempt.taskId === task.id).length).toBeGreaterThanOrEqual(2)

    const timeline = getTaskTimeline(store, projectId, task.id, { filter: 'all', limit: 50 })
    expect(timeline.items.some((item) => item.sourceKind === 'member_work_attempt')).toBe(true)
    expect(timeline.items.some((item) => item.kind === 'handoff')).toBe(true)

    store.transitionTask({
      taskId: task.id,
      toStatus: 'failed',
      actor: 'host',
      reason: '再次失败以核对独立改派门禁'
    })
    const failedAgain = store.getTask(task.id)!
    const standalone = await created.tool.execute({
      projectId,
      actionId: 'act-s3-reassign-failed',
      targetRef: failedAgain.id,
      expectedVersion: managerTaskStateVersion(failedAgain),
      reason: '独立改派失败任务应拒绝',
      action: {
        kind: 'reassign_task',
        payload: { taskId: task.id, toMemberId: writer.memberId, reason: '不应允许' }
      }
    })
    expect(standalone.status).toBe('rejected')
    expect(store.getTask(task.id)?.status).toBe('failed')
    expect(store.getTask(task.id)?.assigneeMemberId).toBe(substitute.memberId)
  })

  it('rejects failed-task takeover when stop is unconfirmed or autoReassignTasks is off', async () => {
    const { store, projectId } = setupProject()
    const writer = inviteWriter(store, projectId, '文案写手', 'cli_codex', 'inv-s3-gate-a')
    const substitute = inviteWriter(store, projectId, '替补写手', 'cli_agy', 'inv-s3-gate-b')
    const msg = sendTeamMessage(store, {
      send: {
        projectId,
        operationKind: 'message',
        clientRequestId: 'req-s3-gate',
        text: '@文案写手 写文案',
        audience: 'team'
      }
    })
    const created = await createAuthorizedLightweightTask(store, projectId, writer, msg.messageId, 'act-s3-gate-create')
    store.transitionTask({ taskId: created.taskId, toStatus: 'failed', actor: 'host', reason: '失败' })
    const run = store.createAgentRun({
      taskId: created.taskId,
      projectId,
      status: 'failed',
      runtimeId: 'cli_codex'
    })
    store.db
      .prepare('UPDATE agent_runs SET stop_blocked_reason = ? WHERE id = ?')
      .run('停止结果未确认', run.id)

    const failed = store.getTask(created.taskId)!
    const blocked = await created.tool.execute({
      projectId,
      actionId: 'act-s3-stop-block',
      targetRef: failed.id,
      expectedVersion: managerTaskStateVersion(failed),
      reason: '停止未确认时接手',
      action: {
        kind: 'delegate_member_work',
        payload: {
          memberId: substitute.memberId,
          sourceMessageId: msg.messageId,
          taskId: failed.id,
          instruction: '接手',
          expectedResult: '文案'
        }
      }
    })
    expect(blocked.status).toBe('rejected')
    expect(store.getTask(created.taskId)?.status).toBe('failed')
    expect(store.getTask(created.taskId)?.assigneeMemberId).toBe(writer.memberId)

    store.db.prepare('UPDATE agent_runs SET stop_blocked_reason = NULL WHERE id = ?').run(run.id)
    updateManagerSettings(store, projectId, { policy: { autoReassignTasks: false } })
    const tool = makeActionTool(store, projectId)
    const denied = await tool.execute({
      projectId,
      actionId: 'act-s3-reassign-off',
      targetRef: failed.id,
      expectedVersion: managerTaskStateVersion(store.getTask(created.taskId)!),
      reason: '未授权改派',
      action: {
        kind: 'delegate_member_work',
        payload: {
          memberId: substitute.memberId,
          sourceMessageId: msg.messageId,
          taskId: created.taskId,
          instruction: '接手',
          expectedResult: '文案'
        }
      }
    })
    expect(denied.status).toBe('approval_required')
    expect(store.getTask(created.taskId)?.status).toBe('failed')
    expect(store.getTask(created.taskId)?.assigneeMemberId).toBe(writer.memberId)
  })

  it('keeps S9 satisfied inquiry while substitute continues the promoted task', async () => {
    const { store, dataDir, projectId } = setupProject()
    const writer = inviteWriter(store, projectId, '文案写手', 'cli_codex', 'inv-s3-s9-a')
    const msg = sendTeamMessage(store, {
      send: {
        projectId,
        operationKind: 'message',
        clientRequestId: 'req-s3-s9',
        text: '@文案写手 请给我个文案',
        audience: 'team'
      }
    })
    const primary = ensureObligationForSourceMessage(store, {
      projectId,
      sourceMessageId: msg.messageId,
      initialState: 'in_progress'
    })
    const turn = createMemberWorkTurn(store, {
      projectId,
      memberId: writer.memberId,
      managerActionId: 'act-s9-inq',
      kind: 'inquiry',
      title: '问询文案',
      instructionText: '给个文案',
      sourceMessageId: msg.messageId,
      replyToConversation: true,
      obligationId: primary.id
    })
    addObligationLink(store, { projectId, obligationId: primary.id, linkKind: 'member_turn', linkRef: turn.id })
    finishMemberWorkTurn(store, turn.id, { status: 'succeeded', resultSummary: '一版问询回复' })
    markObligationSatisfied(store, primary.id)

    const promoted = promoteDelegationToTask(store, dataDir, {
      projectId,
      sourceMessageId: msg.messageId,
      title: '正式推广文案',
      deliverable: '推广文案.md',
      acceptanceCriteria: ['可审阅'],
      assigneeMemberId: writer.memberId
    })
    store.transitionTask({ taskId: promoted.task.id, toStatus: 'failed', actor: 'host', reason: '正式任务失败' })
    const substitute = inviteWriter(store, projectId, '替补写手', 'cli_agy', 'inv-s3-s9-b')
    const failed = store.getTask(promoted.task.id)!
    const tool = makeActionTool(store, projectId)
    const receipt = await tool.execute({
      projectId,
      actionId: 'act-s3-s9-sub',
      targetRef: failed.id,
      expectedVersion: managerTaskStateVersion(failed),
      reason: 'S9 升级任务由替补接手',
      action: {
        kind: 'delegate_member_work',
        payload: {
          memberId: substitute.memberId,
          sourceMessageId: msg.messageId,
          taskId: failed.id,
          instruction: '接续正式交付',
          expectedResult: '正式文案'
        }
      }
    })
    expect(receipt.status).toBe('applied')
    expect(getObligationBySourceMessage(store, projectId, msg.messageId)?.state).toBe('satisfied')
    const data = receipt.data as { obligationId: string; turnId: string }
    expect(getObligationById(store, data.obligationId)?.obligationKind).toBe('delivery_followup')
    const substituteTurn = store.db
      .prepare('SELECT obligation_id, task_id FROM member_work_turns WHERE id = ?')
      .get(data.turnId) as { obligation_id: string; task_id: string }
    expect(substituteTurn.task_id).toBe(promoted.task.id)
    expect(substituteTurn.obligation_id).toBe(promoted.obligationId)

    const overview = listBoardDelegationOverview(store, { projectId })
    expect(overview.groups[0]!.progressionLabel).toBe('已回复 → 正式任务待交付')
    expect(overview.groups[0]!.linkedTasks[0]!.assigneeMemberId).toBe(substitute.memberId)
  })

  it('submits V1, rejects it, invalidates stale V1 review, then CEO signs off V2', async () => {
    const { store, dataDir, projectId } = setupProject()
    const writer = inviteWriter(store, projectId, '文案写手', 'cli_codex', 'inv-s3-rev')
    const msg = sendTeamMessage(store, {
      send: {
        projectId,
        operationKind: 'message',
        clientRequestId: 'req-s3-review',
        text: '@文案写手 写推广文案',
        audience: 'team'
      }
    })
    const created = await createAuthorizedLightweightTask(store, projectId, writer, msg.messageId, 'act-s3-rev-create')
    const reply = sendTeamMessage(store, {
      send: {
        projectId,
        operationKind: 'message',
        clientRequestId: 'req-s3-reply-v1',
        text: '第一版文案：轻松解压，随手捏一捏。',
        audience: 'team'
      }
    })
    const draftV1 = saveMessageDraft(store, dataDir, {
      projectId,
      messageId: reply.messageId,
      taskId: created.taskId,
      title: '推广文案 V1',
      format: 'md'
    })
    expect(store.getTask(created.taskId)?.status).toBe('todo')
    expect(store.getTask(created.taskId)?.targetArtifactId).toBeNull()

    const submittedV1 = submitTaskCandidateForReview(store, {
      projectId,
      taskId: created.taskId,
      assetId: draftV1.asset.id,
      actor: 'user'
    })
    expect(submittedV1.task.status).toBe('review')
    expect(submittedV1.task.targetArtifactId).toBe(draftV1.asset.id)
    expect(projectMessages(store, projectId).some((item) => (item.body ?? '').includes('v1') || (item.body ?? '').includes('v' + draftV1.asset.versionNo))).toBe(true)
    expect(projectMessages(store, projectId).some((item) => item.sourceKind === 'task_review_submitted')).toBe(true)

    store.reviewTask({
      taskId: created.taskId,
      decision: 'reject',
      candidateArtifactId: draftV1.asset.id,
      candidateVersionNo: draftV1.asset.versionNo,
      feedback: '补充痛点与 CTA',
      actor: 'user'
    })
    expect(store.getTask(created.taskId)?.status).toBe('todo')
    expect(projectMessages(store, projectId).some((item) => item.sourceKind === 'task_review_rejected')).toBe(true)
    expect(() =>
      submitTaskCandidateForReview(store, {
        projectId,
        taskId: created.taskId,
        assetId: draftV1.asset.id,
        actor: 'user'
      })
    ).toThrow(/CANDIDATE_ALREADY_REJECTED/)

    const replyV2 = sendTeamMessage(store, {
      send: {
        projectId,
        operationKind: 'message',
        clientRequestId: 'req-s3-reply-v2',
        text: '第二版文案：三秒捏走焦虑，现在下单还送收纳盒。',
        audience: 'team'
      }
    })
    const draftV2 = saveMessageDraft(store, dataDir, {
      projectId,
      messageId: replyV2.messageId,
      taskId: created.taskId,
      title: '推广文案 V2',
      format: 'md'
    })
    expect(draftV2.asset.versionNo).toBe(draftV1.asset.versionNo + 1)
    const submittedV2 = submitTaskCandidateForReview(store, {
      projectId,
      taskId: created.taskId,
      assetId: draftV2.asset.id,
      actor: 'user'
    })
    expect(submittedV2.task.status).toBe('review')
    expect(submittedV2.task.targetArtifactId).toBe(draftV2.asset.id)

    expect(() =>
      store.reviewTask({
        taskId: created.taskId,
        decision: 'approve',
        candidateArtifactId: draftV1.asset.id,
        candidateVersionNo: draftV1.asset.versionNo,
        actor: 'user'
      })
    ).toThrow(new RegExp(REVIEW_CANDIDATE_CHANGED_PREFIX))
    expect(store.getTask(created.taskId)?.status).toBe('review')

    const reviewTask = store.getTask(created.taskId)!
    const staleManager = await created.tool.execute({
      projectId,
      actionId: 'act-s3-stale-review',
      targetRef: reviewTask.id,
      expectedVersion: managerTaskStateVersion(reviewTask),
      reason: '旧候选验收应失败',
      action: {
        kind: 'review_delivery',
        payload: {
          taskId: reviewTask.id,
          decision: 'accept',
          feedback: '按 V1 签收',
          candidateArtifactId: draftV1.asset.id,
          candidateVersionNo: draftV1.asset.versionNo
        }
      }
    })
    expect(staleManager.status).toBe('rejected')
    expect(String(staleManager.reason ?? '')).toContain(REVIEW_CANDIDATE_CHANGED_PREFIX)
    expect(store.getTask(created.taskId)?.status).toBe('review')

    store.reviewTask({
      taskId: created.taskId,
      decision: 'approve',
      candidateArtifactId: draftV2.asset.id,
      candidateVersionNo: draftV2.asset.versionNo,
      actor: 'user',
      feedback: '通过签收'
    })
    expect(store.getTask(created.taskId)?.status).toBe('done')
    expect(store.getTask(created.taskId)?.targetArtifactId).toBe(draftV2.asset.id)
    expect(store.getAsset(draftV2.asset.id)?.verificationStatus).toBe('verified')
    expect(store.getAsset(draftV1.asset.id)?.id).toBe(draftV1.asset.id)
    expect(projectMessages(store, projectId).some((item) => item.sourceKind === 'task_review_approved')).toBe(true)
    expect(getObligationById(store, created.obligationId)?.state).toBe('satisfied')
  })

  it('keeps review notices restricted for work-order tasks', async () => {
    const { store, dataDir, projectId } = setupProject()
    const writer = inviteWriter(store, projectId, '文案写手', 'cli_codex', 'inv-s3-secret')
    const task = store.createTask({
      projectId,
      title: 'SECRET_REVIEW_TASK_773',
      agentRole: 'creative',
      taskType: 'content',
      assigneeMemberId: writer.memberId,
      execution: {
        mode: 'agent',
        executorId: 'generic_agent',
        runtimeBindingId: null,
        skillIds: [],
        inputArtifactIds: [],
        expectedOutputs: [{ key: 'delivery', kind: 'document', required: true, acceptanceCriteria: ['可读'] }]
      }
    })
    store.savePlanConfirmation('plan-secret', projectId, [task.id])
    const now = new Date().toISOString()
    store.db.prepare(`
      INSERT INTO work_orders (id, project_id, title, owner_id, state, revision, baseline_version, created_at, updated_at)
      VALUES ('wo_secret_s3', ?, '受限工单', 'manager', 'active', 1, 1, ?, ?)
    `).run(projectId, now, now)
    store.db.prepare(`
      INSERT INTO work_order_baselines (
        order_id, version, project_id, title, owner_id, original_ref_json, intent_json,
        constraints_json, pending_authorizations_json, approved_by, approved_at, created_at
      ) VALUES ('wo_secret_s3', 1, ?, '受限工单', 'manager', '{}', '{}', '[]', '[]', 'user', ?, ?)
    `).run(projectId, now, now)
    store.db.prepare(`
      INSERT INTO work_order_task_links (id, task_id, order_id, project_id, baseline_version, purpose, criterion_ids_json, supports_json, purpose_note, created_at, updated_at)
      VALUES ('wol_secret_s3', ?, 'wo_secret_s3', ?, 1, 'direct', '[]', '[]', '受限', ?, ?)
    `).run(task.id, projectId, now, now)

    const msg = sendTeamMessage(store, {
      send: {
        projectId,
        operationKind: 'message',
        clientRequestId: 'req-s3-secret',
        text: '受限任务草稿正文',
        audience: 'team'
      }
    })
    const draft = saveMessageDraft(store, dataDir, {
      projectId,
      messageId: msg.messageId,
      taskId: task.id,
      title: '受限草稿',
      format: 'md'
    })
    submitTaskCandidateForReview(store, {
      projectId,
      taskId: task.id,
      assetId: draft.asset.id,
      actor: 'user'
    })
    store.reviewTask({
      taskId: task.id,
      decision: 'reject',
      candidateArtifactId: draft.asset.id,
      candidateVersionNo: draft.asset.versionNo,
      feedback: '需要重写',
      actor: 'user'
    })
    const leaked = projectMessages(store, projectId).find((item) => (item.body ?? '').includes('SECRET_REVIEW_TASK_773'))
    expect(leaked).toBeUndefined()
    const row = store.db.prepare(`
      SELECT visibility FROM team_messages
       WHERE project_id = ? AND body LIKE '%SECRET_REVIEW_TASK_773%'
       ORDER BY seq DESC LIMIT 1
    `).get(projectId) as { visibility?: string } | undefined
    expect(row?.visibility).toBe('restricted')
  })
})
