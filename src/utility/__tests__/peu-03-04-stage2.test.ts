import { observeModel } from '../runtime/model-readiness'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeInfo } from '../../shared/contracts'
import { MEMBER_DELIVERY_CONTRACT_VERSION } from '../../shared/execution-contract'
import { computeEngineIdentityKey } from '../runtime/runtime-engine-identity'
import { saveRuntimeLiveTestObservation, saveRuntimeProtocolObservation } from '../db/runtime-setup'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, sendTeamMessage } from '../db/team-collaboration'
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
import {
  getLatestTaskExecutionAuthorization,
  isTaskAllowedByExecutionAuthorization,
  isTaskAuthorizedForManagerDispatch
} from '../db/task-execution-authorizations'
import { getManagerSettings, updateManagerSettings } from '../db/manager-policy'
import { createManagerActionTool } from '../bot/manager-executor'
import { respondManagerDecision } from '../bot/manager-decisions'
import { pickReadyTask, pickWorkflowStartTask } from '../bot/task-selection'
import { captureTaskClaimSnapshot, lockTaskForRunningClaim } from '../executor/task-claim'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import { managerTaskStateVersion } from '../bot/manager-versions'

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

function setupProject() {
  const dataDir = mkdtempSync(join(tmpdir(), 'tk-money-peu-s2-'))
  dirs.push(dataDir)
  const store = new AdeStore(':memory:')
  stores.push(store)
  const project = store.createProject({ name: 'PEU 阶段2 测试项目', category: 'toys' })
  ensureDefaultTeam(store, project.id)
  return { store, dataDir, projectId: project.id }
}

function seedVerifiedCodex(store: AdeStore, projectId: string) {
  const runtime: RuntimeInfo = {
    id: 'cli_codex',
    label: 'Codex CLI',
    category: 'brain',
    available: true,
    version: '1.0.0',
    resolvedPath: '/tmp/fake-cli_codex',
    supportsNativeVideo: false,
    supportsStructuredSchema: false,
    supportsMediaGen: false,
    supportsCancel: true,
    authStatus: 'ready',
    note: 'ready note',
    lastRealRun: null
  }
  cacheStub.snapshot = { probedAt: '2026-12-29T00:00:00.000Z', runtimes: [runtime] }
  const identity = computeEngineIdentityKey({
    runtimeId: 'cli_codex',
    source: null,
    resolvedPath: runtime.resolvedPath,
    version: runtime.version,
    contentHash: null
  })
  saveRuntimeProtocolObservation(store, 'cli_codex', {
    status: 'verified',
    detail: 'ok',
    verifiedAt: '2026-12-29T00:00:00.000Z',
    binaryPath: runtime.resolvedPath,
    version: runtime.version,
    engineIdentityKey: identity
  })
  saveRuntimeLiveTestObservation(store, 'cli_codex', {
    status: 'passed',
    at: '2026-12-29T00:00:00.000Z',
    detail: null,
    binaryPath: runtime.resolvedPath,
    version: runtime.version,
    engineIdentityKey: identity,
    contractVersion: MEMBER_DELIVERY_CONTRACT_VERSION
  })
  allowFreeManagerRuntime(store, projectId, 'cli_codex')
  store.setRuntimeBinding({ projectId, agentRole: 'creative', runtimeId: 'cli_codex' })
}

function makeWriter(store: AdeStore, projectId: string, requestId = 'inv-writer') {
  const invited = inviteTeamMember(store, {
    projectId,
    displayName: '文案写手',
    role: 'creative',
    runtimeId: 'cli_codex',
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
      displayName: '文案写手',
      role: 'creative',
      runtimeBindingRef: 'cli_codex',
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

describe('PEU Stage 2 (PEU-03 confirmation path + PEU-04 decoupled drafts)', () => {
  it('prevents delegating to a known failed configuration even when the CLI passed its runtime test', async () => {
    const { store, projectId } = setupProject()
    seedVerifiedCodex(store, projectId)
    const writer = makeWriter(store, projectId)
    const msg = sendTeamMessage(store, {send: {
      projectId, operationKind: 'message', clientRequestId: 'unavailable', text: 'write', audience: 'team'
    }})
    observeModel(store, {runtimeId: 'cli_codex'}, 'auth_required')
    const receipt = await makeActionTool(store, projectId).execute({
      projectId, actionId: 'cannot-send', targetRef: writer.memberId, expectedVersion: writer.version,
      reason: 'test', action: {kind:'delegate_member_work', payload: {
        memberId: writer.memberId, sourceMessageId: msg.messageId, instruction:'write', expectedResult:'copy'
      }}
    })
    expect(receipt.status).toBe('rejected')
    expect(receipt.reason).toContain('auth_required')
    expect(store.db.prepare('SELECT COUNT(*) n FROM member_work_turns').get()).toMatchObject({n:0})
  })

  it('defaults autoCreateLightweightTasks to false and blocks pending task across all dispatch/claim gates until confirmed', async () => {
    const { store, projectId } = setupProject()
    seedVerifiedCodex(store, projectId)
    expect(getManagerSettings(store, projectId).policy.autoCreateLightweightTasks).toBe(false)

    const writer = makeWriter(store, projectId)
    const msg = sendTeamMessage(store, {
      send: {
        projectId,
        operationKind: 'message',
        clientRequestId: 'req-lw-1',
        text: '@文案写手 写一份东南亚推广文案文档',
        audience: 'team'
      }
    })

    const tool = makeActionTool(store, projectId)

    const receipt = await tool.execute({
      projectId,
      actionId: 'act-lw-1',
      targetRef: writer.memberId,
      expectedVersion: writer.version,
      reason: '单交付物需求，提案轻量正式任务',
      action: {
        kind: 'delegate_member_work',
        payload: {
          memberId: writer.memberId,
          sourceMessageId: msg.messageId,
          instruction: '撰写东南亚解压玩具三版推广文案',
          expectedResult: '一份 Markdown 文案草稿',
          taskDraft: {
            title: '撰写东南亚推广文案',
            deliverable: '推广文案.md',
            acceptanceCriteria: ['包含三个卖点版本', '语气符合当地市场'],
            expectedOutputs: [{ key: 'copy_doc', kind: 'document', required: true }]
          }
        }
      }
    })

    expect(receipt.status).toBe('applied')
    const data = receipt.data as {
      taskId: string
      authorizationId: string
      approvalId: string
      obligationId: string
      pendingConfirmation: boolean
    }
    expect(data.pendingConfirmation).toBe(true)

    const pendingTask = store.getTask(data.taskId)!
    expect(pendingTask.originKind).toBe('lightweight_delegation')
    expect(pendingTask.sourceMessageId).toBe(msg.messageId)

    // P0-1：所有入口一致阻断 pending_confirmation 任务
    expect(isTaskAllowedByExecutionAuthorization(store, pendingTask)).toBe(false)
    expect(isTaskAuthorizedForManagerDispatch(store, projectId, pendingTask)).toBe(false)
    expect(pickReadyTask(store, projectId)).toBeNull()
    expect(pickWorkflowStartTask(store, projectId)).toBeNull()
    expect(() =>
      lockTaskForRunningClaim(store, pendingTask.id, captureTaskClaimSnapshot(store, pendingTask))
    ).toThrow(/TASK_EXECUTION_NOT_AUTHORIZED/)

    const dispatchReceipt = await tool.execute({
      projectId,
      actionId: 'act-dispatch-blocked',
      targetRef: pendingTask.id,
      expectedVersion: managerTaskStateVersion(pendingTask),
      reason: '尝试绕过确认直接派发',
      action: { kind: 'dispatch_task', payload: { taskId: pendingTask.id } }
    })
    expect(dispatchReceipt.status).not.toBe('applied')

    // CEO 确认：复验通过后授予授权、清除阻塞、建回合与群聊委派消息，调度器立即选中。
    const confirmed = respondManagerDecision(store, {
      approvalId: data.approvalId,
      optionKey: 'confirm_task',
      actor: 'ceo'
    })
    expect(confirmed.response.effect?.kind).toBe('confirm_lightweight_task')

    const authorizedTask = store.getTask(data.taskId)!
    expect(authorizedTask.blockedReason).toBeNull()
    expect(getLatestTaskExecutionAuthorization(store, projectId, data.taskId)?.status).toBe('authorized')
    expect(isTaskAllowedByExecutionAuthorization(store, authorizedTask)).toBe(true)
    expect(isTaskAuthorizedForManagerDispatch(store, projectId, authorizedTask)).toBe(true)
    expect(pickReadyTask(store, projectId)?.id).toBe(data.taskId)

    store.updateTask({ taskId: data.taskId, deliverable: 'changed after confirmation', actor: 'user' })
    expect(store.getTask(data.taskId)?.deliverable).toBe('changed after confirmation')
    expect(pickReadyTask(store, projectId)?.id).not.toBe(data.taskId)
    const obl = getObligationById(store, data.obligationId)!
    expect(obl.state).toBe('in_progress')
  })

  it('rejects confirmation when task changed before confirm, and allows re-creating after cancel rejection', async () => {
    const { store, projectId } = setupProject()
    seedVerifiedCodex(store, projectId)
    const writer = makeWriter(store, projectId, 'inv-w2')
    const msg = sendTeamMessage(store, {
      send: {
        projectId,
        operationKind: 'message',
        clientRequestId: 'req-lw-2',
        text: '@文案写手 写活动文案',
        audience: 'team'
      }
    })
    const tool = makeActionTool(store, projectId)

    const r1 = await tool.execute({
      projectId,
      actionId: 'act-lw-2',
      targetRef: writer.memberId,
      expectedVersion: writer.version,
      reason: 'create pending',
      action: {
        kind: 'delegate_member_work',
        payload: {
          memberId: writer.memberId,
          sourceMessageId: msg.messageId,
          instruction: '写活动文案',
          expectedResult: '一份活动文案',
          taskDraft: {
            title: '活动文案 v1',
            deliverable: '活动文案.md',
            acceptanceCriteria: ['含 CTA'],
            expectedOutputs: [{ key: 'doc', kind: 'document', required: true }]
          }
        }
      }
    })
    const d1 = r1.data as { taskId: string; approvalId: string; authorizationId: string }

    // 取消后释放同 sourceMessageId 唯一约束，并撤销授权
    const rejected = respondManagerDecision(store, {
      approvalId: d1.approvalId,
      optionKey: 'cancel_task',
      actor: 'ceo'
    })
    expect(rejected.response.effect?.kind).toBe('reject_lightweight_task')
    expect(store.getTask(d1.taskId)?.status).toBe('cancelled')
    expect(getLatestTaskExecutionAuthorization(store, projectId, d1.taskId)?.status).toBe('revoked')

    // 再次为同一消息创建轻量任务应当成功
    const r2 = await tool.execute({
      projectId,
      actionId: 'act-lw-3',
      targetRef: writer.memberId,
      expectedVersion: writer.version,
      reason: 'recreate after cancel',
      action: {
        kind: 'delegate_member_work',
        payload: {
          memberId: writer.memberId,
          sourceMessageId: msg.messageId,
          instruction: '重新写活动文案',
          expectedResult: '一份新活动文案',
          taskDraft: {
            title: '活动文案 v2',
            deliverable: '活动文案.md',
            acceptanceCriteria: ['含卖点'],
            expectedOutputs: [{ key: 'doc', kind: 'document', required: true }]
          }
        }
      }
    })
    expect(r2.status).toBe('applied')
    const d2 = r2.data as { taskId: string; approvalId: string }

    // 篡改任务标题使摘要失效，确认时必须拒绝
    store.updateTask({ taskId: d2.taskId, title: '被外部改动的标题', actor: 'user' })
    expect(() =>
      respondManagerDecision(store, {
        approvalId: d2.approvalId,
        optionKey: 'confirm_task',
        actor: 'ceo'
      })
    ).toThrow(/版本已变化|摘要不一致/)
  })

  it('preserves satisfied S9 inquiry obligation and creates delivery_followup on promoteDelegationToTask', () => {
    const { store, dataDir, projectId } = setupProject()
    seedVerifiedCodex(store, projectId)
    const writer = makeWriter(store, projectId, 'inv-s9')
    const msg = sendTeamMessage(store, {
      send: {
        projectId,
        operationKind: 'message',
        clientRequestId: 'req-s9-up',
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
    finishMemberWorkTurn(store, turn.id, {
      status: 'succeeded',
      resultSummary: '三秒捏走焦虑，桌面解压神器！'
    })
    markObligationSatisfied(store, primary.id)

    const overviewBefore = listBoardDelegationOverview(store, { projectId })
    expect(overviewBefore.groups[0]!.state).toBe('satisfied')
    expect(overviewBefore.groups[0]!.hasUnlinkedInquiry).toBe(true)
    expect(overviewBefore.unlinkedInquiryGroups).toBe(1)
    const replyMessageId = overviewBefore.groups[0]!.attemptChains[0]![0]!.replyMessageId!

    // 升级 S9 历史已 satisfied 的问询
    const promoted = promoteDelegationToTask(store, dataDir, {
      projectId,
      sourceMessageId: msg.messageId,
      title: '东南亚推广文案正式稿',
      deliverable: '推广文案.md',
      acceptanceCriteria: ['可直接用于投放审阅'],
      assigneeMemberId: writer.memberId,
      saveReplyMessageId: replyMessageId,
      draftFormat: 'md'
    })
    expect(promoted.followupCreated).toBe(true)
    expect(promoted.asset).toBeTruthy()
    expect(promoted.task.status).toBe('todo')
    expect(promoted.task.targetArtifactId).toBeNull()

    // 原问询义务保持 satisfied，新 delivery_followup 义务为 in_progress
    expect(getObligationBySourceMessage(store, projectId, msg.messageId)?.state).toBe('satisfied')
    const followup = getObligationById(store, promoted.obligationId)!
    expect(followup.obligationKind).toBe('delivery_followup')
    expect(followup.parentObligationId).toBe(primary.id)
    expect(followup.state).toBe('in_progress')

    // 看板展示「已回复 → 正式任务待交付」，且已升级后不再计入未转任务问询
    const overviewAfter = listBoardDelegationOverview(store, { projectId })
    expect(overviewAfter.groups).toHaveLength(1)
    expect(overviewAfter.groups[0]!.state).toBe('satisfied')
    expect(overviewAfter.groups[0]!.followupState).toBe('in_progress')
    expect(overviewAfter.groups[0]!.progressionLabel).toBe('已回复 → 正式任务待交付')
    expect(overviewAfter.groups[0]!.hasUnlinkedInquiry).toBe(false)
    expect(overviewAfter.unlinkedInquiryGroups).toBe(0)
    expect(overviewAfter.groups[0]!.linkedTasks[0]!.taskId).toBe(promoted.task.id)

    // 重复点击升级应被防重拦截
    expect(() =>
      promoteDelegationToTask(store, dataDir, {
        projectId,
        sourceMessageId: msg.messageId,
        title: '重复任务',
        deliverable: '推广文案.md',
        acceptanceCriteria: ['标准']
      })
    ).toThrow(/LIGHTWEIGHT_TASK_ALREADY_EXISTS/)

    // 任务完成后 followup 推进到 satisfied，看板标签变为「已回复 → 正式任务已交付」
    store.updateTask({ taskId: promoted.task.id, targetArtifactId: promoted.asset!.id, actor: 'ceo' })
    store.transitionTask({ taskId: promoted.task.id, toStatus: 'review', actor: 'creative' })
    store.reviewTask({
      taskId: promoted.task.id,
      decision: 'approve',
      candidateArtifactId: promoted.asset!.id,
      actor: 'ceo'
    })
    const overviewDone = listBoardDelegationOverview(store, { projectId })
    expect(overviewDone.groups[0]!.followupState).toBe('satisfied')
    expect(overviewDone.groups[0]!.progressionLabel).toBe('已回复 → 正式任务已交付')
  })

  it('decouples saveMessageDraft: uses assetId filename, deduplicates clicks, blocks private messages and cleans up on DB error', () => {
    const { store, dataDir, projectId } = setupProject()
    const task = store.createTask({
      projectId,
      title: '草稿测试任务',
      agentRole: 'creative',
      taskType: 'content'
    })
    const teamMsg = sendTeamMessage(store, {
      send: {
        projectId,
        operationKind: 'message',
        clientRequestId: 'req-draft-1',
        text: '这是一条可保存的团队文案草稿。',
        audience: 'team'
      }
    })
    const privateMsg = sendTeamMessage(store, {
      send: {
        projectId,
        operationKind: 'message',
        clientRequestId: 'req-draft-priv',
        text: '仅限私密讨论的内容',
        audience: 'private'
      }
    })

    // 首期严格禁止将 private / control 消息保存为项目草稿
    expect(() =>
      saveMessageDraft(store, dataDir, {
        projectId,
        messageId: privateMsg.messageId,
        taskId: task.id,
        title: '私密草稿',
        format: 'md'
      })
    ).toThrow(/DRAFT_AUDIENCE_RESTRICTED/)

    store.db.prepare("UPDATE team_messages SET task_id=?, visibility='task', published_to_project_at=NULL WHERE id=?")
      .run(task.id, teamMsg.messageId)
    expect(() => saveMessageDraft(store, dataDir, {
      projectId, messageId: teamMsg.messageId, title: 'hidden', format: 'md'
    })).toThrow(/DRAFT_AUDIENCE_RESTRICTED/)
    store.db.prepare("UPDATE team_messages SET task_id=NULL, visibility='project', published_to_project_at=created_at WHERE id=?")
      .run(teamMsg.messageId)

    // 保存草稿不改任务状态和 targetArtifactId，文件名使用不可碰撞的 assetId
    const first = saveMessageDraft(store, dataDir, {
      projectId,
      messageId: teamMsg.messageId,
      taskId: task.id,
      title: '我的超级长标题/含特殊字符',
      format: 'md'
    })
    expect(first.deduplicated).toBe(false)
    expect(first.asset.filePath).toContain(join('projects', projectId, 'drafts', `${first.asset.id}.md`))
    expect(existsSync(first.asset.filePath)).toBe(true)
    expect(readFileSync(first.asset.filePath, 'utf8')).toBe('这是一条可保存的团队文案草稿。')
    expect(first.asset.versionNo).toBe(1)
    expect(store.getTask(task.id)?.status).toBe('todo')
    expect(store.getTask(task.id)?.targetArtifactId).toBeNull()

    // 重复点击幂等去重
    const second = saveMessageDraft(store, dataDir, {
      projectId,
      messageId: teamMsg.messageId,
      taskId: task.id,
      title: '再次点击',
      format: 'md'
    })
    expect(second.deduplicated).toBe(true)
    expect(second.asset.id).toBe(first.asset.id)
    expect(second.asset.versionNo).toBe(1)

    // 不同消息保存同一任务时版本号递增为 2
    const teamMsg2 = sendTeamMessage(store, {
      send: {
        projectId,
        operationKind: 'message',
        clientRequestId: 'req-draft-2',
        text: '第二版改进文案。',
        audience: 'team'
      }
    })
    const third = saveMessageDraft(store, dataDir, {
      projectId,
      messageId: teamMsg2.messageId,
      taskId: task.id,
      title: '第二版',
      format: 'md'
    })
    expect(third.deduplicated).toBe(false)
    expect(third.asset.versionNo).toBe(2)

    // 写库失败时必须清理已落盘文件（不留孤儿文件）
    const draftsDir = join(dataDir, 'projects', projectId, 'drafts')
    const filesBefore = readdirSync(draftsDir).sort()
    const teamMsg3 = sendTeamMessage(store, {
      send: {
        projectId,
        operationKind: 'message',
        clientRequestId: 'req-draft-3',
        text: '触发回滚的文案。',
        audience: 'team'
      }
    })
    const origPrepare = store.db.prepare.bind(store.db)
    const spy = vi.spyOn(store.db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('INSERT INTO assets')) {
        throw new Error('SIMULATED_DB_INSERT_FAILURE')
      }
      return origPrepare(sql)
    }) as typeof store.db.prepare)
    try {
      expect(() =>
        saveMessageDraft(store, dataDir, {
          projectId,
          messageId: teamMsg3.messageId,
          taskId: task.id,
          title: '应被清理',
          format: 'md'
        })
      ).toThrow(/SIMULATED_DB_INSERT_FAILURE/)
    } finally {
      spy.mockRestore()
    }
    expect(readdirSync(draftsDir).sort()).toEqual(filesBefore)
  })

  it('allows direct creation when pilot project explicitly enables autoCreateLightweightTasks', async () => {
    const { store, projectId } = setupProject()
    seedVerifiedCodex(store, projectId)
    updateManagerSettings(store, projectId, { policy: { autoCreateLightweightTasks: true } })
    const writer = makeWriter(store, projectId, 'inv-pilot')
    const msg = sendTeamMessage(store, {
      send: {
        projectId,
        operationKind: 'message',
        clientRequestId: 'req-pilot-1',
        text: '@文案写手 写一条试点文案',
        audience: 'team'
      }
    })
    const tool = makeActionTool(store, projectId)
    const receipt = await tool.execute({
      projectId,
      actionId: 'act-pilot-1',
      targetRef: writer.memberId,
      expectedVersion: writer.version,
      reason: 'pilot auto create',
      action: {
        kind: 'delegate_member_work',
        payload: {
          memberId: writer.memberId,
          sourceMessageId: msg.messageId,
          instruction: '写试点文案',
          expectedResult: '一份文案文档',
          taskDraft: {
            title: '试点推广文案',
            deliverable: '试点文案.md',
            acceptanceCriteria: ['可读'],
            expectedOutputs: [{ key: 'doc', kind: 'document', required: true }]
          }
        }
      }
    })
    expect(receipt.status).toBe('applied')
    const data = receipt.data as { taskId: string; pendingConfirmation: boolean; turnId: string }
    expect(data.pendingConfirmation).toBe(false)
    expect(data.turnId).toBeTruthy()
    expect(store.db.prepare('SELECT SUM(added_tasks) AS n FROM manager_action_ledger').get()).toMatchObject({ n: 1 })
    expect(pickReadyTask(store, projectId)?.id).toBe(data.taskId)
  })
})
