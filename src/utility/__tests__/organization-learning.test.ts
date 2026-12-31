import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RetroReport, Task } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import {
  TEAM_MEMORY_EXTRACT_POLICY_VERSION,
  type TeamDigestViewer,
  type TeamMemoryExtractionInput,
  type TeamMemoryModelDriver,
  type TeamMemoryModelResult
} from '../../shared/team-memory-contracts'
import { AdeStore } from '../db/store'
import { updateProjectMemoryContent } from '../db/okr'
import { createMemberWorkTurn, finishMemberWorkTurn } from '../db/member-work-turns'
import {
  bindTaskReviewCandidates,
  bindTaskReviewExecution,
  registerTaskReviewReport
} from '../db/task-quality'
import { sendTeamMessage } from '../db/team-collaboration'
import {
  getTeamBrief,
  listMemoryIndex,
  saveTeamDigest,
  transitionTeamDigestState
} from '../db/team-memory'
import {
  getTeamMemoryJobStats,
  listTeamMemoryIntents,
  reconcileTeamMemoryIntents,
  runTeamMemoryExtraction,
  syncTeamMemoryTrigger
} from '../db/team-memory-jobs'
import { setTeamMemorySettings } from '../db/team-memory-settings'
import { buildUnifiedTeamMemory } from '../db/team-work-context'
import { approveRetroById } from '../okr/review'
import {
  assertPlanLearningCurrent,
  confirmedLessons,
  validatePlanLearning
} from '../coordinator/plan-learning'
import { buildManagementContext } from '../bot/management-context'
import { executeManagerReadCall } from '../bot/manager-read-tools'
import { IPC_CHANNELS } from '../../shared/ipc'
import { createUtilityRuntime } from '../index'
import { listManagementTools } from '../bot/management-tools'
import {
  OrganizationLearningError,
  approveLearningCandidate,
  authorizeHostHumanLearningAction,
  collectLearningCandidates,
  getLearningCandidate,
  getProjectLearningPolicyVersion,
  listLearningCandidates,
  rejectLearningCandidate,
  resolveProjectHumanMemberId,
  resolveProjectManagerMemberId,
  revokeLearningCandidate,
  setProjectLearningPolicyVersion,
  submitModelLearningCandidate,
  type HostAuthorizedHumanAction
} from '../memory/organization-learning'
import { readContextItem } from '../search/context-query'
import { isApprovedRetroMemory } from '../memory/prompt-memory'

const tempDirs: string[] = []
const openStores: AdeStore[] = []

afterEach(() => {
  for (const store of openStores.splice(0)) store.close()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
  }
})

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf-8').digest('hex')
}

function makeTempFile(dir: string, name: string, content: string): { path: string; sha256: string } {
  const path = join(dir, name)
  writeFileSync(path, content, 'utf-8')
  return { path, sha256: sha256(content) }
}

function addMember(
  store: AdeStore,
  projectId: string,
  id: string,
  kind: 'user' | 'manager' | 'agent',
  status: 'active' | 'inactive' = 'active'
): string {
  const now = '2026-12-30T10:00:00.000Z'
  store.db
    .prepare(
      `INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'ops', NULL, ?, ?, ?)`
    )
    .run(id, projectId, kind, id, status, now, now)
  return id
}

function linkRestrictedWorkOrder(store: AdeStore, projectId: string, task: Task): void {
  const now = '2026-12-30T10:05:00.000Z'
  const orderId = `wo_${task.id}`
  store.db
    .prepare(
      `INSERT INTO work_orders (id, project_id, title, owner_id, state, revision, baseline_version, created_at, updated_at)
       VALUES (?, ?, '受限工单', 'manager', 'active', 1, 1, ?, ?)`
    )
    .run(orderId, projectId, now, now)
  store.db
    .prepare(
      `INSERT INTO work_order_baselines (
         order_id, version, project_id, title, owner_id, original_ref_json, intent_json,
         constraints_json, pending_authorizations_json, approved_by, approved_at, created_at
       ) VALUES (?, 1, ?, '受限工单', 'manager', '{}', '{}', '[]', '[]', 'user', ?, ?)`
    )
    .run(orderId, projectId, now, now)
  store.db
    .prepare(
      `INSERT INTO work_order_task_links (id, task_id, order_id, project_id, baseline_version, purpose, criterion_ids_json, supports_json, purpose_note, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, 'direct', '[]', '[]', '受限任务', ?, ?)`
    )
    .run(`wol_${task.id}`, task.id, orderId, projectId, now, now)
}

interface LearningFixture {
  dir: string
  projectDir: string
  store: AdeStore
  projectId: string
  userId: string
  managerId: string
  workerId: string
  inactiveUserId: string
}

function makeFixture(): LearningFixture {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-org-learning-'))
  tempDirs.push(dir)
  const projectDir = join(dir, 'project')
  const store = new AdeStore(join(dir, 'store.sqlite'))
  openStores.push(store)
  const project = store.createProject({
    name: '组织学习工作包 B 测试项目',
    category: 'SaaS',
    projectDir,
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  const userId = resolveProjectHumanMemberId(store, project.id)!
  const managerId = resolveProjectManagerMemberId(store, project.id)!
  const workerId = addMember(store, project.id, 'tmm_worker_a', 'agent', 'active')
  const inactiveUserId = userId
  return { dir, projectDir, store, projectId: project.id, userId, managerId, workerId, inactiveUserId }
}

function modelCandidateFixture(fx: ReturnType<typeof makeFixture>) {
  setTeamMemorySettings(fx.store, fx.projectId, { generateLearnedMemory: true })
  const message = sendTeamMessage(fx.store, {
    send: {
      projectId: fx.projectId,
      clientRequestId: 'learning-policy-source',
      operationKind: 'message',
      text: '核对样稿中的发布时段',
      publishToProject: true,
      mode: 'discuss'
    },
    authorMemberId: fx.userId
  })
  const input: TeamMemoryExtractionInput = {
    projectId: fx.projectId,
    trigger: 'chat_threshold',
    stream: { type: 'chat', audienceRef: 'project' },
    purpose: 'memory_candidate'
  }
  const payload = {
    facts: [],
    suggestions: ['发布前复核时段'],
    openQuestions: [],
    nextActions: []
  }
  return { input, payload, messageId: message.messageId }
}

function viewer(principalId: string): TeamDigestViewer {
  return { principalId, authorizationVersion: 'auth-org-v1' }
}

function testHumanAction(
  store: AdeStore,
  projectId: string,
  actorMemberId: string,
  action = 'test_learning_action',
  now?: string
): HostAuthorizedHumanAction {
  return authorizeHostHumanLearningAction(store, {
    projectId,
    trustSource: 'host_test_harness',
    actorMemberId,
    action,
    ...(now ? { now } : {})
  })
}

function expectLearningError(fn: () => unknown, code: string): void {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(OrganizationLearningError)
    expect((err as OrganizationLearningError).code).toBe(code)
    return
  }
  throw new Error(`预期抛出 ${code}，但未抛错`)
}

function setupIndependentReviewChangesRequired(
  fx: LearningFixture,
  suffix: string,
  checkId = 'mobile_layout',
  findingDesc = '移动端首屏按钮重叠'
): { target: Task; reviewer: Task; reviewInstanceId: string; reportPath: string } {
  const { store, projectId, dir } = fx
  const target = store.createTask({
    projectId,
    taskType: 'content',
    agentRole: 'creative',
    title: `落地页内容产出-${suffix}`,
    execution: genericDocumentExecution()
  })
  const reviewer = store.createTask({
    projectId,
    taskType: 'compliance',
    agentRole: 'compliance',
    title: `独立质检-${suffix}`,
    execution: genericDocumentExecution(),
    reviewTarget: {
      targetTaskId: target.id,
      required: true,
      independentReviewer: true,
      checkDefinitionId: 'check-v1',
      checkIds: ['build', checkId]
    }
  })
  const producerRun = store.createAgentRun({
    taskId: target.id,
    projectId,
    runtimeId: 'cli_codex',
    status: 'succeeded'
  })
  const candFile = makeTempFile(dir, `cand-${suffix}.md`, `content-${suffix}`)
  const candidate = store.createAsset({
    projectId,
    taskId: target.id,
    runId: producerRun.id,
    kind: 'document',
    filePath: candFile.path,
    sha256: candFile.sha256,
    verificationStatus: 'verified'
  })
  store.updateAgentRun(producerRun.id, { artifactIds: [candidate.id] })
  store.db
    .prepare("UPDATE tasks SET status = 'review', target_artifact_id = ? WHERE id = ?")
    .run(candidate.id, target.id)
  bindTaskReviewCandidates(store, target.id)

  const reviewerRun = store.createAgentRun({
    taskId: reviewer.id,
    projectId,
    runtimeId: 'cli_codex',
    status: 'succeeded'
  })
  const prodSession = store.createAgentSession({
    projectId,
    agentRole: 'creative',
    runtimeId: 'cli_codex',
    nativeSessionId: `native-prod-${suffix}`,
    purpose: 'task_run'
  })
  const revSession = store.createAgentSession({
    projectId,
    agentRole: 'compliance',
    runtimeId: 'cli_codex',
    nativeSessionId: `native-rev-${suffix}`,
    purpose: 'task_run'
  })
  store.createAgentSessionRunLink({ runId: producerRun.id, sessionId: prodSession.id })
  store.createAgentSessionRunLink({ runId: reviewerRun.id, sessionId: revSession.id })
  bindTaskReviewExecution(store, { reviewTaskId: reviewer.id, runId: reviewerRun.id })

  const evFile = makeTempFile(dir, `evidence-${suffix}.txt`, `screenshot-check-${suffix}`)
  const evAsset = store.createAsset({
    projectId,
    taskId: reviewer.id,
    runId: reviewerRun.id,
    kind: 'document',
    filePath: evFile.path,
    sha256: evFile.sha256,
    verificationStatus: 'verified',
    metadataJson: JSON.stringify({ outputKey: 'review_evidence', outputKind: 'document' })
  })
  const reportObj = {
    schema: 'review-report/v1' as const,
    verdict: 'changes_required' as const,
    checks: [
      { id: 'build', result: 'pass' as const, evidenceRefs: [evAsset.id] },
      { id: checkId, result: 'fail' as const, evidenceRefs: [evAsset.id] }
    ],
    findings: [{ severity: 'high' as const, description: findingDesc, checkId }]
  }
  const repFile = makeTempFile(dir, `report-${suffix}.json`, JSON.stringify(reportObj))
  const repAsset = store.createAsset({
    projectId,
    taskId: reviewer.id,
    runId: reviewerRun.id,
    kind: 'structured_data',
    filePath: repFile.path,
    sha256: repFile.sha256,
    verificationStatus: 'pending_verification',
    metadataJson: JSON.stringify({ outputKey: 'review_report', reviewReport: reportObj })
  })

  const inst = registerTaskReviewReport(store, {
    reviewTaskId: reviewer.id,
    runId: reviewerRun.id,
    reportArtifactId: repAsset.id
  })
  return { target, reviewer, reviewInstanceId: inst.id, reportPath: repFile.path }
}

describe('工作包 B：组织学习（Organization Learning）纵向闭环', () => {
  it('1) 从 WorkBrief 宿主失败事实与 D5 changes_required 报告生成可信候选，严格区分事实与未核实自述/模型推断', () => {
    const fx = makeFixture()
    const failedTask = fx.store.createTask({
      projectId: fx.projectId,
      taskType: 'content',
      agentRole: 'creative',
      title: '首屏文案生成',
      assigneeMemberId: fx.workerId
    })
    const run = fx.store.createAgentRun({
      taskId: failedTask.id,
      projectId: fx.projectId,
      agentRole: 'creative',
      status: 'failed',
      errorMessage: '字幕时长超出 15 秒上限'
    })
    fx.store.db
      .prepare("UPDATE tasks SET status = 'failed', error_message = ? WHERE id = ?")
      .run('字幕时长超出 15 秒上限', failedTask.id)

    const turn = createMemberWorkTurn(fx.store, {
      projectId: fx.projectId,
      memberId: fx.workerId,
      managerActionId: 'act-fail-1',
      kind: 'task',
      taskId: failedTask.id,
      title: failedTask.title,
      instructionText: '生成首屏文案'
    })
    finishMemberWorkTurn(fx.store, turn.id, {
      status: 'failed',
      runId: run.id,
      blockerText: '字幕时长超出 15 秒上限',
      selfReport: {
        status: 'provided',
        selfReport: {
          done: '写了初稿',
          remaining: '需压缩',
          issues: [{ type: 'quality', text: '我猜测以后都把字幕改成 3 秒就够了' }],
          needsDecision: '是否缩短口播模板？',
          nextStep: '等待确认',
          outputs: [],
          truncated: false,
          outputsDropped: 0
        }
      }
    })

    // 正常成功且仅有成员自述（无宿主失败事实）的任务不产生候选
    const okTask = fx.store.createTask({
      projectId: fx.projectId,
      taskType: 'content',
      agentRole: 'creative',
      title: '正常完成任务',
      assigneeMemberId: fx.workerId
    })
    const okTurn = createMemberWorkTurn(fx.store, {
      projectId: fx.projectId,
      memberId: fx.workerId,
      managerActionId: 'act-ok-1',
      kind: 'task',
      taskId: okTask.id,
      title: okTask.title,
      instructionText: '正常执行'
    })
    finishMemberWorkTurn(fx.store, okTurn.id, {
      status: 'succeeded',
      selfReport: {
        status: 'provided',
        selfReport: {
          done: '已完成',
          remaining: null,
          issues: [{ type: 'other', text: '纯自述建议不应自动当宿主事实' }],
          needsDecision: null,
          nextStep: null,
          outputs: [],
          truncated: false,
          outputsDropped: 0
        }
      }
    })
    const okScan = collectLearningCandidates(
      fx.store,
      {
        projectId: fx.projectId,
        taskId: okTask.id
      },
      {
        triggerSource: 'task_closure'
      }
    )
    expect(okScan.createdIds).toEqual([])
    expect(okScan.skippedReasons.some((s) => s.reason === 'NO_VERIFIED_HOST_EVIDENCE')).toBe(true)

    // 验证失败回合已自动沉淀 proposed 候选，且严格区分事实与未核实自述
    const overview = listLearningCandidates(fx.store, {
      projectId: fx.projectId,
      viewer: viewer(fx.userId)
    })
    expect(overview.items).toHaveLength(1)
    const cand = overview.items[0]!
    expect(cand.kind).toBe('memory_candidate')
    expect(cand.state).toBe('proposed')
    expect(cand.origin).toBe('host')
    expect(cand.targetType).toBe('knowledge')
    expect(cand.isCurrentForRecall).toBe(false)
    expect(cand.hostFacts.length).toBeGreaterThan(0)
    expect(cand.hostFacts.every((f) => !f.text.includes('我猜测以后都把字幕改成 3 秒'))).toBe(true)
    expect(cand.modelInferences).toHaveLength(1)
    expect(cand.modelInferences[0]).toMatchObject({
      source: 'member_self_report',
      verified: false
    })
    expect(cand.sourceRefs.some((r) => r.kind === 'task' && r.id === failedTask.id)).toBe(true)
    expect(cand.sourceRefs.some((r) => r.kind === 'run' && r.id === run.id)).toBe(true)

    // D5 独立质检 changes_required 自动沉淀候选并带报告与证据引用
    const rev = setupIndependentReviewChangesRequired(fx, 'r1', 'mobile_layout', '按钮在 375px 下重叠')
    const afterReview = listLearningCandidates(fx.store, {
      projectId: fx.projectId,
      viewer: viewer(fx.userId)
    })
    const reviewCand = afterReview.items.find(
      (i) => i.triggerSource === 'quality_review_changes_required'
    )
    expect(reviewCand).toBeDefined()
    expect(reviewCand!.state).toBe('proposed')
    expect(reviewCand!.evidenceSummary.reviewInstanceId).toBe(rev.reviewInstanceId)
    expect(reviewCand!.evidenceSummary.reviewReportArtifactId).toBeTruthy()
    expect(reviewCand!.evidenceSummary.reviewEvidenceArtifactIds.length).toBeGreaterThan(0)

    // 篡改质检报告文件后重扫不得再产出有效候选
    writeFileSync(rev.reportPath, '{"tampered":true}', 'utf-8')
    const tamperedScan = collectLearningCandidates(
      fx.store,
      {
        projectId: fx.projectId,
        reviewInstanceId: rev.reviewInstanceId
      },
      {
        triggerSource: 'manual'
      }
    )
    expect(tamperedScan.createdIds).toEqual([])
    expect(tamperedScan.skippedReasons.some((s) => s.reason === 'REVIEW_REPORT_TAMPERED')).toBe(true)

    // 伪造/空来源/私聊来源的模型候选必须被拒绝
    expectLearningError(
      () =>
        submitModelLearningCandidate(fx.store, {
          projectId: fx.projectId,
          topic: 'forged-empty',
          problem: '空来源',
          suggestion: '伪造建议',
          sourceRefs: [],
          inferences: ['凭空编造']
        }),
      'LEARNING_SOURCE_INVALID'
    )
    expectLearningError(
      () =>
        submitModelLearningCandidate(fx.store, {
          projectId: fx.projectId,
          topic: 'forged-id',
          problem: '伪造引用',
          suggestion: '伪造建议',
          sourceRefs: [{ kind: 'task', id: 'task_does_not_exist', version: 1 }],
          inferences: ['不存在的任务']
        }),
      'LEARNING_SOURCE_INVALID'
    )
    const privateMsg = sendTeamMessage(fx.store, {
      send: {
        projectId: fx.projectId,
        clientRequestId: 'priv-chat-1',
        operationKind: 'message',
        text: '私聊内容绝不能全量提取',
        publishToProject: false,
        mode: 'discuss'
      },
      authorMemberId: fx.userId
    })
    fx.store.db.prepare("UPDATE team_messages SET audience = 'private' WHERE id = ?").run(privateMsg.messageId)
    expectLearningError(
      () =>
        submitModelLearningCandidate(fx.store, {
          projectId: fx.projectId,
          topic: 'private-chat',
          problem: '试图提取私聊',
          suggestion: '不应成功',
          sourceRefs: [{ kind: 'message', id: privateMsg.messageId, version: 1 }],
          inferences: ['来自私聊']
        }),
      'LEARNING_SOURCE_INVALID'
    )
  })

  it('2) 重放去重、遗忘墓碑防复活、频次限流与跨项目/受限数据 ACL 隔离', () => {
    const fx = makeFixture()
    const otherProject = fx.store.createProject({ name: '其他项目 B', category: 'SaaS' })
    const otherUserId = resolveProjectHumanMemberId(fx.store, otherProject.id)!

    const failedTask = fx.store.createTask({
      projectId: fx.projectId,
      taskType: 'research',
      agentRole: 'research',
      title: '竞品调研失败'
    })
    fx.store.db
      .prepare("UPDATE tasks SET status = 'failed', error_message = ? WHERE id = ?")
      .run('来源页面超时无返回', failedTask.id)

    // 首次采集
    const first = collectLearningCandidates(
      fx.store,
      {
        projectId: fx.projectId,
        taskId: failedTask.id
      },
      {
        triggerSource: 'manual',
        now: '2026-12-30T11:00:00.000Z'
      }
    )
    expect(first.createdIds).toHaveLength(1)

    // 重放去重：相同输入不重复生成
    const replay = collectLearningCandidates(
      fx.store,
      {
        projectId: fx.projectId,
        taskId: failedTask.id
      },
      {
        triggerSource: 'manual',
        now: '2026-12-30T11:01:00.000Z'
      }
    )
    expect(replay.createdIds).toEqual([])
    expect(replay.replayedIds).toEqual(first.createdIds)

    // 跨项目采集被拒
    const crossCollect = collectLearningCandidates(
      fx.store,
      {
        projectId: otherProject.id,
        taskId: failedTask.id
      },
      {
        triggerSource: 'manual'
      }
    )
    expect(crossCollect.createdIds).toEqual([])
    expect(crossCollect.skippedReasons.some((s) => s.reason === 'CROSS_PROJECT_TASK')).toBe(true)

    // 受限工单任务不进入项目级候选
    const restrictedTask = fx.store.createTask({
      projectId: fx.projectId,
      taskType: 'research',
      agentRole: 'research',
      title: '受限工单失败任务'
    })
    linkRestrictedWorkOrder(fx.store, fx.projectId, restrictedTask)
    fx.store.db
      .prepare("UPDATE tasks SET status = 'failed', error_message = ? WHERE id = ?")
      .run('受限商业秘密失败原因 SECRET_WO', restrictedTask.id)
    const restrictedCollect = collectLearningCandidates(
      fx.store,
      {
        projectId: fx.projectId,
        taskId: restrictedTask.id
      },
      {
        triggerSource: 'manual'
      }
    )
    expect(restrictedCollect.createdIds).toEqual([])
    expect(restrictedCollect.skippedReasons.some((s) => s.reason === 'RESTRICTED_TASK')).toBe(true)

    // 跨项目与非活跃用户读取 ACL 拦截
    const crossRead = listLearningCandidates(fx.store, {
      projectId: fx.projectId,
      viewer: viewer(otherUserId)
    })
    expect(crossRead.deniedReason).toBe('principal_not_active')
    expect(crossRead.items).toEqual([])

    fx.store.db.prepare("UPDATE team_members SET status = 'inactive' WHERE id = ?").run(fx.inactiveUserId)
    try {
      const inactiveRead = listLearningCandidates(fx.store, {
        projectId: fx.projectId,
        viewer: viewer(fx.inactiveUserId)
      })
      expect(inactiveRead.deniedReason).toBe('principal_not_active')
      expect(inactiveRead.items).toEqual([])
    } finally {
      fx.store.db.prepare("UPDATE team_members SET status = 'active' WHERE id = ?").run(fx.inactiveUserId)
    }

    // 拒绝后写墓碑：同一输入重放不得复活
    const targetCand = getLearningCandidate(fx.store, {
      projectId: fx.projectId,
      candidateId: first.createdIds[0]!,
      viewer: viewer(fx.userId)
    }).item!
    rejectLearningCandidate(
      fx.store,
      {
        projectId: fx.projectId,
        candidateId: targetCand.id,
        expectedRevision: targetCand.revision,
        expectedInputHash: targetCand.inputHash,
        reason: '偶发网络抖动，不沉淀为长期规则'
      },
      { hostAction: testHumanAction(fx.store, fx.projectId, fx.userId, 'reject_learning_candidate') }
    )
    const afterRejectReplay = collectLearningCandidates(
      fx.store,
      {
        projectId: fx.projectId,
        taskId: failedTask.id
      },
      {
        triggerSource: 'manual',
        now: '2026-12-30T11:05:00.000Z'
      }
    )
    expect(afterRejectReplay.createdIds).toEqual([])
    expect(afterRejectReplay.skippedReasons.some((s) => s.reason === 'FORGOTTEN_TOMBSTONE')).toBe(true)

    // 被拒绝/遗忘的候选即便 includeDecided=true 也不再通过绕过 ACL 的 fallback 返回详情
    const decidedList = listLearningCandidates(fx.store, {
      projectId: fx.projectId,
      viewer: viewer(fx.userId),
      includeDecided: true
    })
    expect(decidedList.items.some((item) => item.id === targetCand.id)).toBe(false)

    // 频次限流：窗口内超过 maxPerWindow 被阻断并留审计
    const t2 = fx.store.createTask({ projectId: fx.projectId, title: '限流任务 2', agentRole: 'research' })
    const t3 = fx.store.createTask({ projectId: fx.projectId, title: '限流任务 3', agentRole: 'research' })
    fx.store.db.prepare("UPDATE tasks SET status = 'failed', error_message = '错误A' WHERE id = ?").run(t2.id)
    fx.store.db.prepare("UPDATE tasks SET status = 'failed', error_message = '错误B' WHERE id = ?").run(t3.id)
    const rateRes = collectLearningCandidates(
      fx.store,
      {
        projectId: fx.projectId
      },
      {
        triggerSource: 'manual',
        now: '2026-12-30T11:10:00.000Z',
        rateLimit: { maxPerWindow: 1, windowMs: 3_600_000 }
      }
    )
    expect(rateRes.rateLimited).toBe(true)
    expect(
      fx.store
        .listAuditLogs(fx.projectId, 100)
        .some((log) => log.action === 'learning.candidate_rate_limited')
    ).toBe(true)
  })

  it('3) 权限校验、旧版/哈希校验、批准晋升 -> plan-learning & Manager 复用 -> 撤回/修改后不可再召回', () => {
    const fx = makeFixture()
    const otherProject = fx.store.createProject({ name: '外部项目', category: 'SaaS' })
    const otherUserId = resolveProjectHumanMemberId(fx.store, otherProject.id)!

    const failedTask = fx.store.createTask({
      projectId: fx.projectId,
      taskType: 'content',
      agentRole: 'creative',
      title: '社媒标题生成任务'
    })
    fx.store.db
      .prepare("UPDATE tasks SET status = 'failed', error_message = ? WHERE id = ?")
      .run('标题包含禁用绝对化词汇导致合规失败', failedTask.id)

    const collected = collectLearningCandidates(
      fx.store,
      {
        projectId: fx.projectId,
        taskId: failedTask.id
      },
      {
        triggerSource: 'task_failed'
      }
    )
    expect(collected.createdIds).toHaveLength(1)
    const cand = collected.candidates[0]!

    // 批准前：绝不进入 confirmedLessons、Manager learning 层或统一学习记忆
    expect(confirmedLessons(fx.store, fx.projectId, fx.store.listProjectMemory(fx.projectId))).toEqual([])
    const ctxBefore = buildManagementContext(fx.store, fx.projectId)
    expect(ctxBefore.learning.memories.items).toEqual([])

    // Manager 可通过只读工具 get_learning_candidates 查阅候选详情，但无权批准
    const readReceipt = executeManagerReadCall(fx.store, fx.projectId, {
      callId: 'mgr-read-1',
      tool: 'get_learning_candidates',
      input: { states: ['proposed'] }
    })
    expect(readReceipt.status).toBe('ok')
    const readPayload = readReceipt.result as { items: Array<{ id: string; problem: string; targetType: string }> }
    expect(readPayload.items).toHaveLength(1)
    expect(readPayload.items[0]!.id).toBe(cand.id)
    expect(readPayload.items[0]!.targetType).toBe('knowledge')

    // 非有权批准（worker / manager / 跨项目 user / 停用 user）全部拒绝并记审计
    for (const unauthorizedActor of [fx.workerId, fx.managerId, otherUserId]) {
      expectLearningError(
        () =>
          approveLearningCandidate(
            fx.store,
            {
              projectId: fx.projectId,
              candidateId: cand.id,
              expectedRevision: cand.revision,
              expectedInputHash: cand.inputHash,
              note: '尝试越权批准'
            },
            {
              hostAction: testHumanAction(
                fx.store,
                fx.projectId,
                unauthorizedActor,
                'approve_learning_candidate'
              )
            }
          ),
        'LEARNING_APPROVER_UNAUTHORIZED'
      )
    }
    fx.store.db.prepare("UPDATE team_members SET status = 'inactive' WHERE id = ?").run(fx.inactiveUserId)
    try {
      expectLearningError(
        () =>
          approveLearningCandidate(
            fx.store,
            {
              projectId: fx.projectId,
              candidateId: cand.id,
              expectedRevision: cand.revision,
              expectedInputHash: cand.inputHash,
              note: '尝试停用用户越权批准'
            },
            {
              hostAction: testHumanAction(
                fx.store,
                fx.projectId,
                fx.inactiveUserId,
                'approve_learning_candidate'
              )
            }
          ),
        'LEARNING_APPROVER_UNAUTHORIZED'
      )
    } finally {
      fx.store.db.prepare("UPDATE team_members SET status = 'active' WHERE id = ?").run(fx.inactiveUserId)
    }

    const userHostAction = testHumanAction(fx.store, fx.projectId, fx.userId, 'approve_learning_candidate')

    // 错误 revision / 错误 inputHash 拒绝批准
    expectLearningError(
      () =>
        approveLearningCandidate(
          fx.store,
          {
            projectId: fx.projectId,
            candidateId: cand.id,
            expectedRevision: cand.revision + 1,
            expectedInputHash: cand.inputHash,
            note: '旧版本审批'
          },
          { hostAction: userHostAction }
        ),
      'LEARNING_CANDIDATE_REVISION_MISMATCH'
    )
    expectLearningError(
      () =>
        approveLearningCandidate(
          fx.store,
          {
            projectId: fx.projectId,
            candidateId: cand.id,
            expectedRevision: cand.revision,
            expectedInputHash: 'deadbeef',
            note: '旧哈希审批'
          },
          { hostAction: userHostAction }
        ),
      'LEARNING_CANDIDATE_HASH_MISMATCH'
    )

    // 有权 CEO 批准指定 revision + inputHash -> 正式晋升为 approved retro project_memory
    const approvedLessonText = '社媒标题生成前须过禁用词核查，禁止出现绝对化承诺'
    const approved = approveLearningCandidate(
      fx.store,
      {
        projectId: fx.projectId,
        candidateId: cand.id,
        expectedRevision: cand.revision,
        expectedInputHash: cand.inputHash,
        note: '确认纳入项目已批准经验',
        editedLesson: approvedLessonText
      },
      { hostAction: userHostAction }
    )
    expect(approved.state).toBe('current')
    expect(approved.governanceStatus).toBe('approved')
    expect(approved.isCurrentForRecall).toBe(true)
    expect(approved.approval?.memoryId).toBeTruthy()
    expect(approved.approval?.retrospectiveId).toBeTruthy()
    expect(approved.approval?.memoryContentHash).toBe(sha256(approvedLessonText))

    // 下一轮规划读取已批准经验并带来源哈希（真实走 plan-learning + isApprovedRetroMemory）
    const lessons = confirmedLessons(fx.store, fx.projectId, fx.store.listProjectMemory(fx.projectId))
    expect(lessons).toHaveLength(1)
    expect(lessons[0]!.memory.id).toBe(approved.approval!.memoryId)
    expect(lessons[0]!.contentHash).toBe(sha256(approvedLessonText))
    const planLearning = validatePlanLearning(
      {
        evidenceRefs: [lessons[0]!.memory.id],
        hypotheses: ['标题先做禁用词扫描可降低合规退回'],
        verificationPlan: '下一轮 3 条内容任务统计合规一次通过率'
      },
      lessons
    )
    expect(() => assertPlanLearningCurrent(fx.store, fx.projectId, planLearning)).not.toThrow()

    // Manager 上下文与统一团队记忆也能召回该已批准经验
    const ctxAfter = buildManagementContext(fx.store, fx.projectId)
    expect(ctxAfter.learning.memories.items.some((m) => m.id === approved.approval!.memoryId)).toBe(true)
    const unifiedAfter = buildUnifiedTeamMemory(fx.store, {
      memberId: fx.workerId,
      viewer: viewer(fx.workerId),
      useLearnedMemory: true
    })
    expect(unifiedAfter.promptText).toContain(approvedLessonText)

    // 撤回批准后：plan-learning / Manager / 统一记忆立即不可继续引用，审计留痕保留
    const revoked = revokeLearningCandidate(
      fx.store,
      {
        projectId: fx.projectId,
        candidateId: cand.id,
        expectedRevision: approved.revision,
        expectedInputHash: approved.inputHash,
        reason: '平台合规规则调整，撤回旧经验'
      },
      { hostAction: testHumanAction(fx.store, fx.projectId, fx.userId, 'revoke_learning_candidate') }
    )
    expect(revoked.state).toBe('forgotten')
    expect(revoked.governanceStatus).toBe('revoked')
    expect(revoked.isCurrentForRecall).toBe(false)

    expect(confirmedLessons(fx.store, fx.projectId, fx.store.listProjectMemory(fx.projectId))).toEqual([])
    expect(() => assertPlanLearningCurrent(fx.store, fx.projectId, planLearning)).toThrow('已修改或删除')
    const ctxRevoked = buildManagementContext(fx.store, fx.projectId)
    expect(ctxRevoked.learning.memories.items).toEqual([])
    const unifiedRevoked = buildUnifiedTeamMemory(fx.store, {
      memberId: fx.workerId,
      viewer: viewer(fx.workerId),
      useLearnedMemory: true
    })
    expect(unifiedRevoked.promptText).not.toContain(approvedLessonText)

    const audits = fx.store.listAuditLogs(fx.projectId, 100).map((a) => a.action)
    expect(audits).toContain('learning.approval_unauthorized')
    expect(audits).toContain('learning.candidate_approved')
    expect(audits).toContain('learning.candidate_revoked')
  })

  it('4) 已批准记忆被直接人工编辑后立即退出 plan-learning 当前性；不破坏普通历史记忆、Manager notes 与老 TeamDigest 语义', async () => {
    const fx = makeFixture()

    // 1) 普通 CEO 交代 + Manager notes + 普通 OKR 复盘经验
    const ceoMem = fx.store.createProjectMemory({
      projectId: fx.projectId,
      content: 'CEO 交代：保持品牌简洁语气',
      source: 'ceo'
    })
    const mgrNote = fx.store.createProjectMemory({
      projectId: fx.projectId,
      content: '管家笔记：本周素材已对齐',
      source: 'manager'
    })
    const okrObj = fx.store.createObjective({
      projectId: fx.projectId,
      title: 'Q4 OKR',
      cycleStart: '2026-12-01',
      cycleEnd: '2026-12-31',
      source: 'ceo'
    })
    const pendingRetro = fx.store.createRetrospective({
      objectiveId: okrObj.id,
      projectId: fx.projectId,
      report: { lessons: ['常规复盘经验：前 3 秒展示痛点'] } as unknown as RetroReport
    })
    approveRetroById(fx.store, pendingRetro.id, 'OKR 复盘确认')

    // 2) 老 TeamDigest 语义保持不变（host member_work / chat / 普通 memory_candidate 仍默认 current）
    const pubMsg = sendTeamMessage(fx.store, {
      send: {
        projectId: fx.projectId,
        clientRequestId: 'legacy-digest-1',
        operationKind: 'message',
        text: '老摘要来源消息',
        publishToProject: true,
        mode: 'discuss'
      },
      authorMemberId: fx.userId
    })
    const legacySaved = saveTeamDigest(fx.store, {
      projectId: fx.projectId,
      kind: 'memory_candidate',
      contextKey: 'default',
      audienceRef: 'project',
      topic: 'legacy-host-candidate',
      sourceRefs: [{ kind: 'message', id: pubMsg.messageId, version: 1 }],
      payload: { facts: [{ text: '既有 TeamDigest 行为不变', refs: [0] }], suggestions: [], openQuestions: [], nextActions: [] },
      origin: 'host',
      policyVersion: 'legacy-p1',
      authorizationVersion: 'auth-legacy'
    })
    expect(legacySaved.record.digest.state).toBe('current')
    expect(
      listMemoryIndex(fx.store, {
        projectId: fx.projectId,
        viewer: viewer(fx.userId),
        topic: 'legacy-host-candidate'
      }).items
    ).toHaveLength(1)

    // 3) 组织学习候选批准后若底层 project_memory 被修改，isApprovedRetroMemory 与 plan-learning 立刻拒绝旧哈希
    const t = fx.store.createTask({ projectId: fx.projectId, title: '改写校验任务', agentRole: 'creative' })
    fx.store.db.prepare("UPDATE tasks SET status = 'failed', error_message = '图片尺寸不合规' WHERE id = ?").run(t.id)
    const col = collectLearningCandidates(fx.store, { projectId: fx.projectId, taskId: t.id })
    const approved = approveLearningCandidate(
      fx.store,
      {
        projectId: fx.projectId,
        candidateId: col.createdIds[0]!,
        expectedRevision: 1,
        expectedInputHash: col.candidates[0]!.inputHash,
        note: '批准尺寸规范'
      },
      { hostAction: testHumanAction(fx.store, fx.projectId, fx.userId, 'approve_learning_candidate') }
    )
    const promotedMemId = approved.approval!.memoryId!
    const beforeLessons = confirmedLessons(fx.store, fx.projectId, fx.store.listProjectMemory(fx.projectId))
    // 常规 OKR 经验 + 新批准的组织学习经验同时有效（2 条）
    expect(beforeLessons).toHaveLength(2)
    const learningPlan = validatePlanLearning(
      {
        evidenceRefs: [promotedMemId],
        hypotheses: ['检查尺寸减少返工'],
        verificationPlan: '抽检 2 次'
      },
      beforeLessons
    )
    updateProjectMemoryContent(fx.store, promotedMemId, '被人工修改后的未经重确认版本')
    expect(isApprovedRetroMemory(fx.store, fx.projectId, fx.store.getProjectMemory(promotedMemId)!)).toBe(false)
    expect(() => assertPlanLearningCurrent(fx.store, fx.projectId, learningPlan)).toThrow('已修改或删除')

    // 既有 CEO 交代、Manager 笔记与普通 OKR 复盘经验均未被破坏
    expect(fx.store.getProjectMemory(ceoMem.id)?.content).toBe('CEO 交代：保持品牌简洁语气')
    expect(fx.store.getProjectMemory(mgrNote.id)?.source).toBe('manager')
    const remainingLessons = confirmedLessons(fx.store, fx.projectId, fx.store.listProjectMemory(fx.projectId))
    expect(remainingLessons).toHaveLength(1)
    expect(remainingLessons[0]!.memory.content).toBe('常规复盘经验：前 3 秒展示痛点')

    // 4) 接入 team-memory-jobs：syncTeamMemoryTrigger 0 模型调用 + model pipeline 落库 proposed 候选进同一审阅列表
    const syncRes = syncTeamMemoryTrigger(fx.store, {
      projectId: fx.projectId,
      trigger: 'task_end',
      memberId: fx.workerId,
      taskId: t.id
    })
    expect(syncRes.modelCalls).toBe(0)

    setTeamMemorySettings(fx.store, fx.projectId, {
      generateLearnedMemory: true,
      allowExternalExtraction: false,
      chatThresholdCount: 1
    })
    const localModelDriver: TeamMemoryModelDriver = {
      external: false,
      runtimeId: 'local_test',
      extract: async (): Promise<TeamMemoryModelResult> => ({
        payload: {
          facts: [{ text: '模型从公开消息整理出的建议要点', refs: [0] }],
          suggestions: ['建议在审稿前先核对发布时段'],
          openQuestions: [],
          nextActions: [],
          why: '模型提炼候选'
        },
        costUsd: 0
      })
    }
    const extRes = await runTeamMemoryExtraction(
      fx.store,
      {
        projectId: fx.projectId,
        trigger: 'chat_threshold',
        stream: { type: 'chat', audienceRef: 'project' },
        purpose: 'memory_candidate',
        topic: 'model-chat-candidate'
      },
      localModelDriver
    )
    expect(extRes.status).toBe('committed')
    const modelCand = getLearningCandidate(fx.store, {
      projectId: fx.projectId,
      candidateId: extRes.digestId!,
      viewer: viewer(fx.userId)
    }).item!
    expect(modelCand.origin).toBe('model')
    expect(modelCand.state).toBe('proposed')
    expect(modelCand.hostFacts).toEqual([])
    expect(modelCand.modelInferences.length).toBeGreaterThan(0)
    expect(modelCand.isCurrentForRecall).toBe(false)
  })

  it('fences model intents and approved lessons to the exact custom project policy', async () => {
    const fx = makeFixture()
    const { input, payload } = modelCandidateFixture(fx)
    const changePolicy = (policyVersion: string) => setProjectLearningPolicyVersion(fx.store, {
      projectId: fx.projectId,
      policyVersion,
      expectedPolicyVersion: getProjectLearningPolicyVersion(fx.store, fx.projectId),
      reason: '更新项目审批口径'
    }, { hostAction: testHumanAction(fx.store, fx.projectId, fx.userId, 'set_learning_policy_version') })
    changePolicy('custom-learning-a')

    const first = await runTeamMemoryExtraction(fx.store, input, {
      external: false,
      extract: async () => {
        expect(listTeamMemoryIntents(fx.store, fx.projectId)[0]).toMatchObject({
          policyVersion: TEAM_MEMORY_EXTRACT_POLICY_VERSION,
          governancePolicyVersion: 'custom-learning-a'
        })
        changePolicy('custom-learning-b')
        return { payload, costUsd: 0.02 }
      }
    })
    expect(first).toMatchObject({ status: 'expired', reason: 'LEARNING_POLICY_CHANGED', digestId: null })
    expect(getTeamMemoryJobStats(fx.store, fx.projectId)).toMatchObject({ cursors: {}, settledCostUsd: 0.02 })

    const second = await runTeamMemoryExtraction(fx.store, input, {
      external: false,
      extract: async () => ({ payload, costUsd: 0 })
    })
    expect(second.status).toBe('committed')
    const [oldIntent, newIntent] = listTeamMemoryIntents(fx.store, fx.projectId)
    expect(newIntent?.inputHash).not.toBe(oldIntent?.inputHash)
    expect(newIntent?.authorizationVersion).not.toBe(oldIntent?.authorizationVersion)
    const readCandidate = () => getLearningCandidate(fx.store, {
      projectId: fx.projectId,
      candidateId: second.digestId!,
      viewer: viewer(fx.userId)
    }).item
    const candidate = readCandidate()!
    expect(candidate).toMatchObject({ policyVersion: 'custom-learning-b', canApprove: true })
    const approved = approveLearningCandidate(fx.store, {
      projectId: fx.projectId,
      candidateId: candidate.id,
      expectedRevision: candidate.revision,
      expectedInputHash: candidate.inputHash,
      note: '已复核'
    }, { hostAction: testHumanAction(fx.store, fx.projectId, fx.userId, 'approve_learning_candidate') })
    expect(approved.isCurrentForRecall).toBe(true)
    expect(changePolicy('custom-learning-c').expiredCandidateIds).toContain(candidate.id)
    expect(readCandidate()).toMatchObject({ governanceStatus: 'stale', isCurrentForRecall: false })
    expect(confirmedLessons(fx.store, fx.projectId, fx.store.listProjectMemory(fx.projectId))).toEqual([])
  })

  it('fails closed for legacy model candidates with unknown project policy', () => {
    const fx = makeFixture()
    const { messageId, payload } = modelCandidateFixture(fx)
    const record = saveTeamDigest(fx.store, {
      projectId: fx.projectId,
      kind: 'memory_candidate',
      contextKey: 'chat',
      audienceRef: 'project',
      topic: 'legacy-model-without-governance',
      sourceRefs: [{ kind: 'message', id: messageId, version: 1 }],
      payload,
      origin: 'model',
      policyVersion: TEAM_MEMORY_EXTRACT_POLICY_VERSION,
      authorizationVersion: 'legacy-extraction'
    }).record
    const candidate = getLearningCandidate(fx.store, {
      projectId: fx.projectId, candidateId: record.digest.id, viewer: viewer(fx.userId)
    }).item
    expect(candidate).toMatchObject({ policyVersion: null, canApprove: false, governanceStatus: 'stale' })
    transitionTeamDigestState(fx.store, {
      projectId: fx.projectId, id: record.digest.id, state: 'current', expectedRevision: record.digest.revision, hostVerified: true
    })
    expect(getTeamBrief(fx.store, {
      projectId: fx.projectId, viewer: viewer(fx.workerId)
    }).items.some((item) => item.digest.id === record.digest.id)).toBe(false)
    expect(readContextItem(fx.store, {
      projectId: fx.projectId, kind: 'digest', refId: record.digest.id
    }).status).toBe('not_found')
    const recalled = buildUnifiedTeamMemory(fx.store, {
      memberId: fx.workerId,
      viewer: viewer(fx.workerId),
      useLearnedMemory: true
    })
    expect(recalled.promptText).not.toContain(payload.suggestions[0])
    transitionTeamDigestState(fx.store, {
      projectId: fx.projectId, id: record.digest.id, state: 'proposed', expectedRevision: record.digest.revision
    })
    expectLearningError(() => approveLearningCandidate(fx.store, {
      projectId: fx.projectId,
      candidateId: record.digest.id,
      expectedRevision: record.digest.revision,
      expectedInputHash: record.digest.inputHash,
      note: '旧政策来源不可核实'
    }, { hostAction: testHumanAction(fx.store, fx.projectId, fx.userId, 'approve_learning_candidate') }), 'LEARNING_POLICY_EXPIRED')
  })

  it.each([0.02, null])('rolls back candidate registration failure with reported cost %s', async (costUsd) => {
    const fx = makeFixture()
    const { input, payload } = modelCandidateFixture(fx)
    fx.store.db.exec(`
      CREATE TRIGGER block_learning_metadata BEFORE INSERT ON app_settings
      WHEN NEW.key LIKE 'org_learning_meta:%'
      BEGIN SELECT RAISE(ABORT, 'metadata registration failed'); END;
    `)
    let calls = 0
    const driver: TeamMemoryModelDriver = {
      external: false,
      extract: async () => {
        calls += 1
        return { payload, costUsd }
      }
    }
    const failed = await runTeamMemoryExtraction(fx.store, input, driver)
    expect(failed).toMatchObject({
      status: costUsd === null ? 'pending_reconciliation' : 'failed',
      reason: 'LEARNING_METADATA_REGISTRATION_FAILED',
      digestId: null,
      coveredSeq: null
    })
    expect(listMemoryIndex(fx.store, {
      projectId: fx.projectId, kind: 'memory_candidate', states: ['proposed'], viewer: viewer(fx.userId)
    }).items).toEqual([])
    expect(getTeamMemoryJobStats(fx.store, fx.projectId)).toMatchObject({
      cursors: {},
      settledCostUsd: costUsd ?? 0,
      pendingReconciliationCount: costUsd === null ? 1 : 0
    })
    if (costUsd === null) {
      expect(await runTeamMemoryExtraction(fx.store, input, driver)).toMatchObject({ reason: 'RECEIPT_UNKNOWN' })
      expect(calls).toBe(1)
      fx.store.db.exec('DROP TRIGGER block_learning_metadata')
      const receipt = { intentId: failed.intentId!, status: 'settled' as const, costUsd: 0.03, result: { payload } }
      for (let replay = 0; replay < 2; replay += 1) {
        reconcileTeamMemoryIntents(fx.store, { projectId: fx.projectId, receipts: [receipt] })
      }
      const [intent] = listTeamMemoryIntents(fx.store, fx.projectId)
      expect(intent?.digestId).toBeTruthy()
      expect(getTeamMemoryJobStats(fx.store, fx.projectId)).toMatchObject({
        settledCostUsd: 0.03, modelDispatched: 1, pendingReconciliationCount: 0
      })
    }
  })

  it('5) 真实本地合成案例：重复发帖治理 + 重复失败生成 actionable 技能/检查提案 + 过期政策与旧版审批阻断', () => {
    const fx = makeFixture()

    // 场景 A：第 1 次重复发帖失败（本地合成，无需外部发布适配器）
    const post1 = fx.store.createTask({
      projectId: fx.projectId,
      taskType: 'publish',
      agentRole: 'channel_tiktok',
      title: 'TikTok 发布批次 1'
    })
    fx.store.db
      .prepare("UPDATE tasks SET status = 'failed', error_message = ? WHERE id = ?")
      .run('重复发帖：同素材 24 小时内重复提交被平台拦截', post1.id)

    const round1 = collectLearningCandidates(
      fx.store,
      {
        projectId: fx.projectId,
        taskId: post1.id
      },
      {
        triggerSource: 'task_failed',
        now: '2026-12-30T12:00:00.000Z'
      }
    )
    expect(round1.createdIds).toHaveLength(1)
    const v1Cand = round1.candidates.find((c) => c.id === round1.createdIds[0])!
    expect(v1Cand.targetType).toBe('knowledge')
    expect(v1Cand.policyVersion).toBe('org-learning-v1')

    // CEO 批准第 1 次经验，下一轮规划可带哈希引用
    const v1Approved = approveLearningCandidate(
      fx.store,
      {
        projectId: fx.projectId,
        candidateId: v1Cand.id,
        expectedRevision: v1Cand.revision,
        expectedInputHash: v1Cand.inputHash,
        note: '批准发帖去重经验',
        editedLesson: '发帖前必须核对 24 小时内素材去重记录，避免重复发帖'
      },
      {
        hostAction: testHumanAction(
          fx.store,
          fx.projectId,
          fx.userId,
          'approve_learning_candidate',
          '2026-12-30T12:05:00.000Z'
        )
      }
    )
    const round2Lessons = confirmedLessons(fx.store, fx.projectId, fx.store.listProjectMemory(fx.projectId))
    const round2Learning = validatePlanLearning(
      {
        evidenceRefs: [v1Approved.approval!.memoryId!],
        hypotheses: ['发帖前核对去重清单避免重复发帖'],
        verificationPlan: '下一批次发布零重复发帖告警'
      },
      round2Lessons
    )
    expect(() => assertPlanLearningCurrent(fx.store, fx.projectId, round2Learning)).not.toThrow()

    // 场景 B：第 2 次仍发生同类重复发帖失败 -> 自动升级为 actionable skill_change 提案（仍须人工批准与 D5 验收）
    const post2 = fx.store.createTask({
      projectId: fx.projectId,
      taskType: 'publish',
      agentRole: 'channel_tiktok',
      title: 'TikTok 发布批次 2'
    })
    fx.store.db
      .prepare("UPDATE tasks SET status = 'failed', error_message = ? WHERE id = ?")
      .run('重复发帖：同素材 24 小时内重复提交被平台拦截', post2.id)

    const round2 = collectLearningCandidates(
      fx.store,
      {
        projectId: fx.projectId,
        taskId: post2.id
      },
      {
        triggerSource: 'task_failed',
        now: '2026-12-30T12:15:00.000Z'
      }
    )
    expect(round2.createdIds).toHaveLength(1)
    const skillCand = round2.candidates.find((c) => c.id === round2.createdIds[0])!
    expect(skillCand.targetType).toBe('skill_change')
    expect(skillCand.evidenceSummary.recurrenceCount).toBe(2)

    const skillApproved = approveLearningCandidate(
      fx.store,
      {
        projectId: fx.projectId,
        candidateId: skillCand.id,
        expectedRevision: skillCand.revision,
        expectedInputHash: skillCand.inputHash,
        note: '批准立项修订发帖技能，须经人工与 D5 验收'
      },
      {
        hostAction: testHumanAction(
          fx.store,
          fx.projectId,
          fx.userId,
          'approve_learning_candidate',
          '2026-12-30T12:20:00.000Z'
        )
      }
    )
    // 只生成治理任务与候选提案产物，不自动写入规则记忆，不修改 Skill/权限/测试/runtime
    expect(skillApproved.approval?.memoryId).toBeNull()
    expect(skillApproved.approval?.governanceTaskId).toBeTruthy()
    const govTask = fx.store.getTask(skillApproved.approval!.governanceTaskId!)!
    expect(govTask.status).toBe('todo')
    expect(govTask.taskType).toBe('compliance')
    expect(skillApproved.approval?.governanceArtifactId).toBeTruthy()
    const govAsset = fx.store.getAsset(skillApproved.approval!.governanceArtifactId!)!
    expect(govAsset.verificationStatus).toBe('pending_verification')
    expect(existsSync(govAsset.filePath)).toBe(true)
    expect(readFileSync(govAsset.filePath, 'utf-8')).toContain('不会自动修改任何权限、Skill 文件、测试文件或 Runtime 绑定')

    // 场景 C：D5 独立质检同一检查项重复 2 次 changes_required -> 生成 regression_check 提案
    setupIndependentReviewChangesRequired(fx, 'dup1', 'dedupe_publish_check', '缺少发帖去重校验')
    setupIndependentReviewChangesRequired(fx, 'dup2', 'dedupe_publish_check', '再次缺少发帖去重校验')
    const regCand = listLearningCandidates(fx.store, {
      projectId: fx.projectId,
      viewer: viewer(fx.userId),
      targetTypes: ['regression_check']
    }).items[0]
    expect(regCand).toBeDefined()
    expect(regCand!.evidenceSummary.recurrenceCount).toBe(2)

    // 场景 D：政策更新（过期政策）后，旧政策已批准经验立即退出召回，旧政策待审阅候选不可批准
    const policyRes = setProjectLearningPolicyVersion(
      fx.store,
      {
        projectId: fx.projectId,
        policyVersion: 'org-learning-v2',
        expectedPolicyVersion: 'org-learning-v1',
        reason: '平台发帖冷却窗口由 24h 调整为 48h，废止 v1 口径'
      },
      {
        hostAction: testHumanAction(
          fx.store,
          fx.projectId,
          fx.userId,
          'set_learning_policy_version',
          '2026-12-30T13:00:00.000Z'
        )
      }
    )
    expect(getProjectLearningPolicyVersion(fx.store, fx.projectId)).toBe('org-learning-v2')
    expect(policyRes.expiredCandidateIds).toContain(v1Cand.id)
    expect(policyRes.expiredCandidateIds).toContain(regCand!.id)

    // 旧计划引用已过期的 v1 经验 -> assertPlanLearningCurrent 立即拦截
    expect(() => assertPlanLearningCurrent(fx.store, fx.projectId, round2Learning)).toThrow('已修改或删除')

    // 旧政策下的候选（已标 stale）不能被批准
    expectLearningError(
      () =>
        approveLearningCandidate(
          fx.store,
          {
            projectId: fx.projectId,
            candidateId: regCand!.id,
            expectedRevision: regCand!.revision,
            expectedInputHash: regCand!.inputHash,
            note: '试图批准过期政策候选'
          },
          { hostAction: testHumanAction(fx.store, fx.projectId, fx.userId, 'approve_learning_candidate') }
        ),
      'LEARNING_CANDIDATE_STATE_INVALID'
    )

    // 计划版本推进后，基于旧计划版本的 proposed 候选不能直接批准（旧版审批阻断）
    const post3 = fx.store.createTask({
      projectId: fx.projectId,
      taskType: 'publish',
      agentRole: 'channel_tiktok',
      title: 'TikTok 发布批次 3'
    })
    fx.store.db
      .prepare("UPDATE tasks SET status = 'failed', error_message = ? WHERE id = ?")
      .run('封面比例 9:16 不符', post3.id)
    fx.store.db
      .prepare(
        'INSERT INTO plan_confirmations (preview_token, project_id, task_ids_json, version, created_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run('plan_v1', fx.projectId, JSON.stringify([post3.id]), 1, '2026-12-30T13:05:00.000Z')
    const stalePlanCol = collectLearningCandidates(
      fx.store,
      {
        projectId: fx.projectId,
        taskId: post3.id
      },
      {
        triggerSource: 'task_failed',
        now: '2026-12-30T13:10:00.000Z'
      }
    )
    const stalePlanCand = stalePlanCol.candidates.find((c) => c.id === stalePlanCol.createdIds[0])!
    expect(stalePlanCand.planVersion).toBe(1)

    // 推进到 plan v2
    fx.store.db
      .prepare(
        'INSERT INTO plan_confirmations (preview_token, project_id, task_ids_json, version, created_at) VALUES (?, ?, ?, ?, ?)'
      )
      .run('plan_v2', fx.projectId, JSON.stringify([post3.id]), 2, '2026-12-30T13:15:00.000Z')
    expectLearningError(
      () =>
        approveLearningCandidate(
          fx.store,
          {
            projectId: fx.projectId,
            candidateId: stalePlanCand.id,
            expectedRevision: stalePlanCand.revision,
            expectedInputHash: stalePlanCand.inputHash,
            note: '试图用旧计划版本候选直接批准'
          },
          { hostAction: testHumanAction(fx.store, fx.projectId, fx.userId, 'approve_learning_candidate') }
        ),
      'LEARNING_CANDIDATE_EXPIRED'
    )
  })
})

describe('组织学习权限边界与 IPC 严格契约（P0/P1 防伪造与 Fail-Closed）', () => {
  it('拒绝伪造有效人类 ID、伪造时钟/超额 rateLimit/触发源/未知字段、旧版本撤回/政策重放与低权/缺失主体，同时保障正常用户审批', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-org-learning-ipc-'))
    tempDirs.push(dir)
    const runtime = createUtilityRuntime({
      dataDir: dir,
      dbPath: join(dir, 'ade.sqlite'),
      skillsDir: join(dir, 'skills')
    })
    openStores.push(runtime.store)

    let seq = 0
    const call = (method: string, params: unknown) =>
      runtime.handleRequest({ id: String(++seq), method, params })

    const project = runtime.store.createProject({ name: '权限边界项目 A', category: 'SaaS' })
    const otherProject = runtime.store.createProject({ name: '权限边界项目 B', category: 'SaaS' })
    const userId = resolveProjectHumanMemberId(runtime.store, project.id)!
    const otherUserId = resolveProjectHumanMemberId(runtime.store, otherProject.id)!
    const managerId = resolveProjectManagerMemberId(runtime.store, project.id)!
    const workerId = addMember(runtime.store, project.id, 'tmm_worker_sec', 'agent', 'active')

    const failedTask = runtime.store.createTask({
      projectId: project.id,
      taskType: 'content',
      agentRole: 'creative',
      title: 'IPC 权限边界测试失败任务'
    })
    runtime.store.db
      .prepare("UPDATE tasks SET status = 'failed', error_message = ? WHERE id = ?")
      .run('封面未包含核心卖点', failedTask.id)

    // 1) Manager 工具保持只读，不包含任何写入/审批组织学习工具
    const learningToolIds = listManagementTools()
      .filter((t) => t.id.includes('learning'))
      .map((t) => ({ id: t.id, risk: t.risk }))
    expect(learningToolIds).toEqual([{ id: 'get_learning_candidates', risk: 'read' }])

    // 2) IPC MEMORY_LEARNING_COLLECT 拒绝 forged now / inflated rateLimit / triggerSource / authorizationVersion / unknown fields
    expect(
      (
        await call(IPC_CHANNELS.MEMORY_LEARNING_COLLECT, {
          projectId: project.id,
          taskId: failedTask.id,
          now: '2099-01-01T00:00:00.000Z'
        })
      ).ok
    ).toBe(false)
    expect(
      (
        await call(IPC_CHANNELS.MEMORY_LEARNING_COLLECT, {
          projectId: project.id,
          taskId: failedTask.id,
          rateLimit: { maxPerWindow: 999999, windowMs: 1 }
        })
      ).ok
    ).toBe(false)
    expect(
      (
        await call(IPC_CHANNELS.MEMORY_LEARNING_COLLECT, {
          projectId: project.id,
          taskId: failedTask.id,
          triggerSource: 'task_failed'
        })
      ).ok
    ).toBe(false)
    expect(
      (
        await call(IPC_CHANNELS.MEMORY_LEARNING_COLLECT, {
          projectId: project.id,
          taskId: failedTask.id,
          authorizationVersion: 'forged-auth'
        })
      ).ok
    ).toBe(false)
    expect(
      (
        await call(IPC_CHANNELS.MEMORY_LEARNING_COLLECT, {
          projectId: project.id,
          taskId: failedTask.id,
          actorMemberId: userId
        })
      ).ok
    ).toBe(false)
    expect(
      (
        await call(IPC_CHANNELS.MEMORY_LEARNING_COLLECT, {
          projectId: project.id,
          unknownField: true
        })
      ).ok
    ).toBe(false)

    // 正常业务字段 collect 成功，且由服务端固定为 manual
    const collectedResp = await call(IPC_CHANNELS.MEMORY_LEARNING_COLLECT, {
      projectId: project.id,
      taskId: failedTask.id
    })
    expect(collectedResp.ok).toBe(true)
    const collected = collectedResp.result as {
      createdIds: string[]
      candidates: Array<{ id: string; revision: number; inputHash: string; triggerSource: string }>
    }
    expect(collected.createdIds).toHaveLength(1)
    const cand = collected.candidates.find((c) => c.id === collected.createdIds[0])!
    expect(cand.triggerSource).toBe('manual')

    // 3) IPC APPROVE / REJECT / REVOKE / POLICY_SET / LIST 拒绝 spoof valid-human ID、forged now、forged authorizationVersion 与未知字段
    expect(
      (
        await call(IPC_CHANNELS.MEMORY_LEARNING_APPROVE, {
          projectId: project.id,
          candidateId: cand.id,
          expectedRevision: cand.revision,
          expectedInputHash: cand.inputHash,
          note: '试图伪造合法人类 ID',
          actorMemberId: userId
        })
      ).ok
    ).toBe(false)
    expect(
      (
        await call(IPC_CHANNELS.MEMORY_LEARNING_APPROVE, {
          projectId: project.id,
          candidateId: cand.id,
          expectedRevision: cand.revision,
          expectedInputHash: cand.inputHash,
          note: '试图伪造时钟',
          now: '2099-01-01T00:00:00.000Z'
        })
      ).ok
    ).toBe(false)
    expect(
      (
        await call(IPC_CHANNELS.MEMORY_LEARNING_APPROVE, {
          projectId: project.id,
          candidateId: cand.id,
          expectedRevision: cand.revision,
          expectedInputHash: cand.inputHash,
          note: '试图伪造授权版本',
          authorizationVersion: 'forged-v9'
        })
      ).ok
    ).toBe(false)
    expect(
      (
        await call(IPC_CHANNELS.MEMORY_LEARNING_REJECT, {
          projectId: project.id,
          candidateId: cand.id,
          expectedRevision: cand.revision,
          expectedInputHash: cand.inputHash,
          reason: '试图带额外字段拒绝',
          actorMemberId: userId
        })
      ).ok
    ).toBe(false)
    expect(
      (
        await call(IPC_CHANNELS.MEMORY_LEARNING_LIST, {
          projectId: project.id,
          actorMemberId: userId
        })
      ).ok
    ).toBe(false)

    expect((await call(IPC_CHANNELS.MEMORY_LEARNING_APPROVE, {
      projectId: project.id,
      candidateId: cand.id,
      expectedRevision: cand.revision,
      expectedInputHash: cand.inputHash,
      note: '尝试使用宿主测试授权',
      trustSource: 'host_test_harness'
    })).ok).toBe(false)

    // 4) 直接调用引擎伪造普通对象（即便填入合法人类 userId）或跨项目 hostAction 必须 fail closed
    const spoofedPlainAction = {
      projectId: project.id,
      actorMemberId: userId,
      authorizationVersion: 'spoofed',
      issuedAt: '2026-12-30T14:00:00.000Z',
      trustSource: 'trusted_desktop_ipc'
    } as unknown as HostAuthorizedHumanAction
    expectLearningError(
      () =>
        approveLearningCandidate(
          runtime.store,
          {
            projectId: project.id,
            candidateId: cand.id,
            expectedRevision: cand.revision,
            expectedInputHash: cand.inputHash,
            note: '未签发品牌凭证的伪造有效人类 ID'
          },
          { hostAction: spoofedPlainAction }
        ),
      'LEARNING_APPROVER_UNAUTHORIZED'
    )
    const otherProjectHostAction = testHumanAction(
      runtime.store,
      otherProject.id,
      otherUserId,
      'approve_learning_candidate'
    )
    expectLearningError(
      () =>
        approveLearningCandidate(
          runtime.store,
          {
            projectId: project.id,
            candidateId: cand.id,
            expectedRevision: cand.revision,
            expectedInputHash: cand.inputHash,
            note: '跨项目 hostAction 重放'
          },
          { hostAction: otherProjectHostAction }
        ),
      'LEARNING_APPROVER_UNAUTHORIZED'
    )
    // 低权 caller（worker / manager）无法签发授权
    for (const lowPrivId of [workerId, managerId]) {
      expectLearningError(
        () => testHumanAction(runtime.store, project.id, lowPrivId, 'approve_learning_candidate'),
        'LEARNING_APPROVER_UNAUTHORIZED'
      )
    }

    // 5) 正常用户通过受信桌面 IPC 批准（仅业务必要字段），由宿主派生真实 CEO 身份与时钟
    const approveResp = await call(IPC_CHANNELS.MEMORY_LEARNING_APPROVE, {
      projectId: project.id,
      candidateId: cand.id,
      expectedRevision: cand.revision,
      expectedInputHash: cand.inputHash,
      note: '正常 CEO 批准',
      editedLesson: '封面设计前必须确认包含核心卖点'
    })
    expect(approveResp.ok).toBe(true)
    const approvedView = approveResp.result as {
      id: string
      revision: number
      inputHash: string
      governanceStatus: string
      approval: { approvedBy: string }
    }
    expect(approvedView.governanceStatus).toBe('approved')
    expect(approvedView.approval.approvedBy).toBe(userId)

    // 6) 撤回复查当前 revision/hash，拒绝缺字段、旧版本、旧哈希与伪造字段
    expect(
      (
        await call(IPC_CHANNELS.MEMORY_LEARNING_REVOKE, {
          projectId: project.id,
          candidateId: cand.id,
          reason: '缺少 expectedRevision/expectedInputHash'
        })
      ).ok
    ).toBe(false)
    expect(
      (
        await call(IPC_CHANNELS.MEMORY_LEARNING_REVOKE, {
          projectId: project.id,
          candidateId: cand.id,
          expectedRevision: approvedView.revision + 1,
          expectedInputHash: approvedView.inputHash,
          reason: '旧版本撤回'
        })
      ).ok
    ).toBe(false)
    expect(
      (
        await call(IPC_CHANNELS.MEMORY_LEARNING_REVOKE, {
          projectId: project.id,
          candidateId: cand.id,
          expectedRevision: approvedView.revision,
          expectedInputHash: 'wrong-hash',
          reason: '旧哈希撤回'
        })
      ).ok
    ).toBe(false)
    expect(
      (
        await call(IPC_CHANNELS.MEMORY_LEARNING_REVOKE, {
          projectId: project.id,
          candidateId: cand.id,
          expectedRevision: approvedView.revision,
          expectedInputHash: approvedView.inputHash,
          reason: '试图携带 actorMemberId',
          actorMemberId: userId
        })
      ).ok
    ).toBe(false)

    // 正常撤回成功
    const revokeResp = await call(IPC_CHANNELS.MEMORY_LEARNING_REVOKE, {
      projectId: project.id,
      candidateId: cand.id,
      expectedRevision: approvedView.revision,
      expectedInputHash: approvedView.inputHash,
      reason: '正常 CEO 撤回'
    })
    expect(revokeResp.ok).toBe(true)

    // 7) 政策变更复查 expectedPolicyVersion，禁止旧授权重放和模糊批量操作
    expect(
      (
        await call(IPC_CHANNELS.MEMORY_LEARNING_POLICY_SET, {
          projectId: project.id,
          policyVersion: 'org-learning-v2',
          reason: '缺少 expectedPolicyVersion'
        })
      ).ok
    ).toBe(false)
    expect(
      (
        await call(IPC_CHANNELS.MEMORY_LEARNING_POLICY_SET, {
          projectId: project.id,
          policyVersion: 'org-learning-v2',
          expectedPolicyVersion: 'org-learning-stale',
          reason: '旧政策版本重放'
        })
      ).ok
    ).toBe(false)
    const policyOk = await call(IPC_CHANNELS.MEMORY_LEARNING_POLICY_SET, {
      projectId: project.id,
      policyVersion: 'org-learning-v2',
      expectedPolicyVersion: 'org-learning-v1',
      reason: '正常政策升级'
    })
    expect(policyOk.ok).toBe(true)

    // 8) team_members(project_id, kind) 唯一索引阻止同项目插入第二个 user 成员
    expect(() => addMember(runtime.store, project.id, 'tmm_second_ceo', 'user', 'active')).toThrow(
      /UNIQUE/i
    )

    // 9) 无活跃人类审批人（全部停用）时所有写操作 fail closed，LIST 返回 deniedReason，且 Manager 停用后不回退 CEO
    runtime.store.db
      .prepare("UPDATE team_members SET status = 'inactive' WHERE id = ?")
      .run(userId)
    const noHumanCollect = await call(IPC_CHANNELS.MEMORY_LEARNING_COLLECT, { projectId: project.id })
    expect(noHumanCollect.ok).toBe(false)
    expect(noHumanCollect.error).toContain('LEARNING_APPROVER_UNAUTHORIZED')
    const noHumanList = await call(IPC_CHANNELS.MEMORY_LEARNING_LIST, { projectId: project.id })
    expect(noHumanList.ok).toBe(true)
    expect((noHumanList.result as { deniedReason?: string; items: unknown[] }).deniedReason).toBe(
      'principal_not_active'
    )
    expect((noHumanList.result as { items: unknown[] }).items).toEqual([])

    // 恢复单 CEO 但停用 Manager：Manager 只读工具不回退到人类 CEO 视角
    runtime.store.db.prepare("UPDATE team_members SET status = 'active' WHERE id = ?").run(userId)
    runtime.store.db.prepare("UPDATE team_members SET status = 'inactive' WHERE id = ?").run(managerId)
    const inactiveMgrRead = executeManagerReadCall(runtime.store, project.id, {
      callId: 'mgr-read-inactive',
      tool: 'get_learning_candidates',
      input: {}
    })
    expect(inactiveMgrRead.status).toBe('ok')
    expect((inactiveMgrRead.result as { deniedReason?: string; items: unknown[] }).deniedReason).toBe(
      'principal_not_active'
    )
    expect((inactiveMgrRead.result as { items: unknown[] }).items).toEqual([])
  })

  it('来源当前性 P1：晋升元数据映射缺失 fail closed、终态 task/run 证据变更立即失效，同时保留普通历史复盘记忆', () => {
    const fx = makeFixture()

    // 1) 普通历史 OKR 复盘记忆（非组织学习归档目标、无组织学习归因标题）
    const okrObj = fx.store.createObjective({
      projectId: fx.projectId,
      title: 'Q4 常规复盘 OKR',
      cycleStart: '2026-12-01',
      cycleEnd: '2026-12-31',
      source: 'ceo'
    })
    const legacyRetro = fx.store.createRetrospective({
      objectiveId: okrObj.id,
      projectId: fx.projectId,
      report: { lessons: ['普通历史复盘经验：保持首屏核心卖点清晰'] } as unknown as RetroReport
    })
    approveRetroById(fx.store, legacyRetro.id, '常规复盘确认')

    // 2) 组织学习晋升记忆 A：模拟 org_learning_meta 中 byMemoryId 映射丢失（底层 retro 与 approvedContentHash 完好）
    const taskA = fx.store.createTask({
      projectId: fx.projectId,
      taskType: 'content',
      agentRole: 'creative',
      title: '元数据缺失校验任务'
    })
    fx.store.db
      .prepare("UPDATE tasks SET status = 'failed', error_message = ? WHERE id = ?")
      .run('正文缺少合规免责声明', taskA.id)
    const colA = collectLearningCandidates(fx.store, { projectId: fx.projectId, taskId: taskA.id })
    const approvedA = approveLearningCandidate(
      fx.store,
      {
        projectId: fx.projectId,
        candidateId: colA.createdIds[0]!,
        expectedRevision: 1,
        expectedInputHash: colA.candidates[0]!.inputHash,
        note: '批准免责声明经验',
        editedLesson: '正文发布前必须附带合规免责声明'
      },
      { hostAction: testHumanAction(fx.store, fx.projectId, fx.userId, 'approve_learning_candidate') }
    )
    const memIdA = approvedA.approval!.memoryId!

    // 3) 组织学习晋升记忆 B：模拟来源终态 task/run 证据内容变化（source token 变更）
    const taskB = fx.store.createTask({
      projectId: fx.projectId,
      taskType: 'content',
      agentRole: 'creative',
      title: '来源证据变更校验任务'
    })
    const runB = fx.store.createAgentRun({
      taskId: taskB.id,
      projectId: fx.projectId,
      agentRole: 'creative',
      status: 'failed',
      errorMessage: '封面字体小于 18px 导致模糊'
    })
    fx.store.db
      .prepare("UPDATE tasks SET status = 'failed', error_message = ? WHERE id = ?")
      .run('封面字体小于 18px 导致模糊', taskB.id)
    const colB = collectLearningCandidates(fx.store, { projectId: fx.projectId, taskId: taskB.id })
    const approvedB = approveLearningCandidate(
      fx.store,
      {
        projectId: fx.projectId,
        candidateId: colB.createdIds[0]!,
        expectedRevision: 1,
        expectedInputHash: colB.candidates[0]!.inputHash,
        note: '批准字体规范经验',
        editedLesson: '封面主标题字号不得低于 18px'
      },
      { hostAction: testHumanAction(fx.store, fx.projectId, fx.userId, 'approve_learning_candidate') }
    )
    const memIdB = approvedB.approval!.memoryId!

    // 初始状态：普通历史记忆 + A + B 共 3 条均可召回
    const initialLessons = confirmedLessons(fx.store, fx.projectId, fx.store.listProjectMemory(fx.projectId))
    expect(initialLessons).toHaveLength(3)
    const planA = validatePlanLearning(
      { evidenceRefs: [memIdA], hypotheses: ['补充免责声明'], verificationPlan: '抽检' },
      initialLessons
    )
    const planB = validatePlanLearning(
      { evidenceRefs: [memIdB], hypotheses: ['放大字号'], verificationPlan: '抽检' },
      initialLessons
    )
    expect(() => assertPlanLearningCurrent(fx.store, fx.projectId, planA)).not.toThrow()
    expect(() => assertPlanLearningCurrent(fx.store, fx.projectId, planB)).not.toThrow()

    // 删除 A 的元数据映射（byMemoryId），保留底层 approved retro 与相同 approvedContentHash
    const metaKey = `org_learning_meta:${fx.projectId}`
    const metaRow = fx.store.db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(metaKey) as { value: string }
    const parsedMeta = JSON.parse(metaRow.value) as {
      byDigestId: Record<string, unknown>
      byMemoryId: Record<string, string>
    }
    delete parsedMeta.byMemoryId[memIdA]
    fx.store.db
      .prepare('UPDATE app_settings SET value = ? WHERE key = ?')
      .run(JSON.stringify(parsedMeta), metaKey)

    // 底层 isApprovedRetroMemory 仍为 true（同一 approved retro 哈希未变），但组织学习 fail closed 拒绝召回
    expect(isApprovedRetroMemory(fx.store, fx.projectId, fx.store.getProjectMemory(memIdA)!)).toBe(true)
    expect(() => assertPlanLearningCurrent(fx.store, fx.projectId, planA)).toThrow('已修改或删除')

    expect(approvedB.isCurrentForRecall).toBe(true)
    expect(getLearningCandidate(fx.store, {
      projectId: fx.projectId, candidateId: approvedB.id, viewer: viewer(fx.userId)
    }).item?.isCurrentForRecall).toBe(true)

    // 变更 B 的来源终态 task/run 证据（保守失效，须重新确认）
    fx.store.db
      .prepare('UPDATE agent_runs SET summary = ? WHERE id = ?')
      .run('终态 run 证据已被修改', runB.id)
    expect(isApprovedRetroMemory(fx.store, fx.projectId, fx.store.getProjectMemory(memIdB)!)).toBe(true)
    expect(() => assertPlanLearningCurrent(fx.store, fx.projectId, planB)).toThrow('已修改或删除')

    const candidateAfterSourceChange = getLearningCandidate(fx.store, {
      projectId: fx.projectId, candidateId: approvedB.id, viewer: viewer(fx.userId)
    })
    expect(candidateAfterSourceChange).toMatchObject({ item: null, withheldReason: 'source_version_mismatch' })
    expect(listLearningCandidates(fx.store, {
      projectId: fx.projectId, viewer: viewer(fx.userId)
    }).items.map((item) => item.id)).not.toContain(approvedB.id)

    expect(readContextItem(fx.store, {
      projectId: fx.projectId, kind: 'memory', refId: memIdB
    }).status).toBe('not_found')

    // 仅普通历史复盘记忆保留召回，A 与 B 均退出 confirmedLessons / Manager / 统一记忆
    const remaining = confirmedLessons(fx.store, fx.projectId, fx.store.listProjectMemory(fx.projectId))
    expect(remaining).toHaveLength(1)
    expect(remaining[0]!.memory.content).toBe('普通历史复盘经验：保持首屏核心卖点清晰')

    const ctx = buildManagementContext(fx.store, fx.projectId)
    expect(ctx.learning.memories.items.map((m) => m.id)).not.toContain(memIdA)
    expect(ctx.learning.memories.items.map((m) => m.id)).not.toContain(memIdB)
    expect(ctx.learning.memories.items.some((m) => m.content.includes('普通历史复盘经验'))).toBe(true)

    const unified = buildUnifiedTeamMemory(fx.store, {
      memberId: fx.workerId,
      viewer: viewer(fx.workerId),
      useLearnedMemory: true
    })
    expect(unified.promptText).not.toContain('正文发布前必须附带合规免责声明')
    expect(unified.promptText).not.toContain('封面主标题字号不得低于 18px')
  })
})

describe('P0-2 terminal feedback to governed learning', () => {
  function terminalReceipt(fx: LearningFixture, name: string) {
    const { store, projectId } = fx
    const task = store.createTask({ projectId, taskType: 'content', agentRole: 'creative',
      title: '合成交付 ' + name, execution: genericDocumentExecution() })
    const run = store.createAgentRun({ projectId, taskId: task.id, runtimeId: 'cli_codex', status: 'succeeded' })
    const root = store.getProject(projectId)!.assetRootDir
    mkdirSync(root, { recursive: true })
    const receipt = makeTempFile(root, name + '.md', '合成技术验收回执；不是真实内容')
    const asset = store.createAsset({ projectId, taskId: task.id, runId: run.id, kind: 'document',
      filePath: receipt.path, sha256: receipt.sha256, verificationStatus: 'verified' })
    store.updateAgentRun(run.id, { artifactIds: [asset.id], finishedAt: '2026-12-30T10:20:00.000Z' })
    store.db.prepare("UPDATE tasks SET status='review', target_artifact_id=? WHERE id=?").run(asset.id, task.id)
    return { task, run, asset, receipt }
  }

  it('captures an actual accepted terminal receipt at the host review path; requires human approval and remains idempotent after restart', () => {
    const fx = makeFixture()
    const { task, run, asset, receipt } = terminalReceipt(fx, 'terminal-receipt')
    // Real host acceptance entry point, not a direct call to the new extractor.
    expect(fx.store.reviewTask({ taskId: task.id, decision: 'approve', actor: 'user',
      candidateArtifactId: asset.id, candidateVersionNo: asset.versionNo }).status).toBe('done')
    const first = listLearningCandidates(fx.store, { projectId: fx.projectId, viewer: viewer(fx.userId) })
    expect(first.items).toHaveLength(1)
    const candidate = first.items[0]!
    expect(candidate.governanceStatus).toBe('proposed')
    expect(candidate.isCurrentForRecall).toBe(false)
    expect(candidate.terminalFeedback).toMatchObject({
      outcome: 'succeeded', sourceRunId: run.id, rootCauseStatus: 'not_applicable',
      ruleKind: 'soft_guidance', evidence: [{ artifactId: asset.id, version: asset.versionNo, sha256: receipt.sha256 }]
    })
    expect(confirmedLessons(fx.store, fx.projectId, fx.store.listProjectMemory(fx.projectId))).toHaveLength(0)
    expect(collectLearningCandidates(fx.store, { projectId: fx.projectId, taskId: task.id }).replayedIds).toEqual([candidate.id])
    fx.store.close()
    openStores.splice(openStores.indexOf(fx.store), 1)
    const reopened = new AdeStore(join(fx.dir, 'store.sqlite'))
    openStores.push(reopened)
    expect(collectLearningCandidates(reopened, { projectId: fx.projectId, taskId: task.id }).replayedIds).toEqual([candidate.id])
    const approved = approveLearningCandidate(reopened, { projectId: fx.projectId, candidateId: candidate.id,
      expectedRevision: candidate.revision, expectedInputHash: candidate.inputHash, note: '合成验收通过' },
      { hostAction: testHumanAction(reopened, fx.projectId, fx.userId, 'approve_learning_candidate') })
    expect(approved.isCurrentForRecall).toBe(true)
    expect(confirmedLessons(reopened, fx.projectId, reopened.listProjectMemory(fx.projectId))).toHaveLength(1)
    // A changed file with untouched metadata must immediately block planning recall.
    writeFileSync(receipt.path, 'later corrupted bytes', 'utf8')
    expect(confirmedLessons(reopened, fx.projectId, reopened.listProjectMemory(fx.projectId))).toHaveLength(0)
    const after = getLearningCandidate(reopened, { projectId: fx.projectId, candidateId: candidate.id, viewer: viewer(fx.userId) })
    expect(after.item?.isCurrentForRecall).toBe(false)
    expect(after.item?.stalenessReason).toContain('终态运行回执')
  })

  it('rejects missing, tampered, incorrect project and unverified terminal evidence', () => {
    const fx = makeFixture()
    const { task, asset, receipt } = terminalReceipt(fx, 'tampered')
    fx.store.db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(task.id)
    const other = fx.store.createProject({ name: 'other synthetic project', category: 'SaaS' })
    expect(collectLearningCandidates(fx.store, { projectId: other.id, taskId: task.id }).skippedReasons[0]?.reason).toBe('CROSS_PROJECT_TASK')
    writeFileSync(receipt.path, 'tampered bytes', 'utf8')
    expect(collectLearningCandidates(fx.store, { projectId: fx.projectId, taskId: task.id }).skippedReasons[0]?.reason).toBe('NO_VERIFIED_TERMINAL_RECEIPT')
    fx.store.db.prepare("UPDATE assets SET verification_status='pending_verification' WHERE id=?").run(asset.id)
    expect(collectLearningCandidates(fx.store, { projectId: fx.projectId, taskId: task.id }).createdIds).toHaveLength(0)
    const missing = fx.store.createTask({projectId:fx.projectId, taskType:'content', agentRole:'creative', title:'无真实回执的普通完成', execution: genericDocumentExecution()})
    fx.store.db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(missing.id)
    expect(collectLearningCandidates(fx.store, { projectId: fx.projectId, taskId: missing.id }).skippedReasons[0]?.reason).toBe('NO_VERIFIED_TERMINAL_RECEIPT')
    expect(fx.store.listProjectMemory(fx.projectId)).toHaveLength(0)
  })

  it.each([
    '180s deadline 未贯通',
    '空截图',
    '失败回执只能对账，回执未知',
    '无证据金额',
    '并发上限超限'
  ])('turns a real failed-run observation into a hard-guard proposal, not a rule: %s', (symptom) => {
    const fx = makeFixture()
    const task = fx.store.createTask({ projectId: fx.projectId, taskType: 'content', agentRole: 'creative',
      title: '合成失败案例', execution: genericDocumentExecution() })
    const run = fx.store.createAgentRun({projectId:fx.projectId,taskId:task.id,runtimeId:'cli_codex',status:'failed'})
    fx.store.updateAgentRun(run.id,{errorMessage:symptom,finishedAt:'2026-12-30T10:20:00.000Z'})
    expect(fx.store.transitionTask({taskId:task.id,toStatus:'failed',reason:symptom}).status).toBe('failed')
    const beforeReplay=listLearningCandidates(fx.store,{projectId:fx.projectId,viewer:viewer(fx.userId)})
    expect(beforeReplay.items).toHaveLength(1)
    const candidate=beforeReplay.items[0]!
    const collected=collectLearningCandidates(fx.store,{projectId:fx.projectId,taskId:task.id})
    expect(collected.createdIds).toHaveLength(0)
    expect(collected.replayedIds).toEqual([candidate.id])
    expect(candidate).toMatchObject({ targetType:'regression_check', governanceStatus:'proposed', isCurrentForRecall:false,
      terminalFeedback:{sourceRunId:run.id, outcome:'failed', rootCauseStatus:'unverified', ruleKind:'hard_guard_proposal'} })
    expect(candidate.terminalFeedback?.phenomenon).toContain(symptom)
    expect(candidate.terminalFeedback?.verification).toBeTruthy()
    expect(fx.store.listProjectMemory(fx.projectId)).toHaveLength(0)
    const approved=approveLearningCandidate(fx.store,{projectId:fx.projectId,candidateId:candidate.id,
      expectedRevision:candidate.revision,expectedInputHash:candidate.inputHash,note:'仅批准合成回归治理任务，不激活规则'},
      {hostAction:testHumanAction(fx.store,fx.projectId,fx.userId,'approve_learning_candidate')})
    expect(approved.approval?.governanceTaskId).toBeTruthy()
    expect(approved.approval?.memoryId).toBeNull()
    expect(approved.isCurrentForRecall).toBe(false)
    expect(fx.store.listProjectMemory(fx.projectId)).toHaveLength(0)
  })
})