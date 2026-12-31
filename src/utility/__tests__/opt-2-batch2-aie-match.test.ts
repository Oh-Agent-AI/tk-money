import { resolveMemberRuntimeForMember } from '../members/runtime-resolver'
import { createMemberProfileRepository } from '../members/member-profile-repository'
import { seedPassedMemberDeliveryTest } from './helpers/member-delivery-fixtures'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IPC_CHANNELS } from '../../shared/ipc'
import { createUtilityRuntime } from '../index'
import { AdeStore } from '../db/store'
import { updateManagerSettings } from '../db/manager-policy'
import { createMemberWorkTurn } from '../db/member-work-turns'
import {
  answerMemberQuestion,
  askMemberQuestion,
  getMemberProgress,
  markTaskWaitingExternal,
  queueMemberNote,
  reportMemberProgress,
  taskIsWaitingExternal,
  waitForMemberQuestionAnswer
} from '../db/member-collab'
import { enqueueManagerEvent, getManagerEvent, listPendingManagerEvents } from '../db/manager-events'
import {
  parseLaunchReceipt,
  parseRateLimitObservation,
  runtimeSteerSupported
} from '../../shared/aie-host-observation'
import { modelReadiness, observeModel } from '../runtime/model-readiness'
import { runtimeQuota } from '../runtime/runtime-quota'
import { maybeApplyApprovedRuntimeFallback, setRuntimeFallbackChain } from '../runtime/runtime-fallback'
import { buildRuntimeCapabilityProfile } from '../runtime/runtime-capability-profile'
import { TEAM_MCP_TOOL_NAMES } from '../mcp/team-tools'
import { MANAGER_ACTION_KINDS } from '../bot/manager-executor'
import { MANAGER_READ_TOOL_IDS } from '../../shared/manager-contracts'
import { MANAGER_PROTECTED_OPERATIONS } from '../bot/manager-policy'
import lock from '../../../packaging/agent-interaction-lock.json'

const stores: AdeStore[] = []
afterEach(() => {
  for (const store of stores.splice(0)) {
    try { store.close() } catch { /* already closed */ }
  }
})

function setup() {
  const store = new AdeStore(':memory:')
  stores.push(store)
  const projectId = store.createProject({ name: 'OPT-2 协作', category: 'SaaS' }).id
  updateManagerSettings(store, projectId, { enabled: true })
  const memberId = `tmm_opt2_${Math.random().toString(36).slice(2, 8)}`
  const now = new Date().toISOString()
  store.db
    .prepare(
      `INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
       VALUES (?, ?, 'agent', '协作成员', 'research', 'cli_codex', 'active', ?, ?)`
    )
    .run(memberId, projectId, now, now)
  return { store, projectId, memberId }
}

describe('OPT-2 Batch 2 与 AIE 宿主匹配', () => {
  it('登记成员提问、被动进度、回答与指示动作，且不放开四类受保护操作', () => {
    expect(TEAM_MCP_TOOL_NAMES).toEqual(expect.arrayContaining(['ade_work_ask', 'ade_work_report_progress']))
    expect(MANAGER_ACTION_KINDS).toEqual(expect.arrayContaining(['answer_member_question', 'send_member_note']))
    expect(MANAGER_READ_TOOL_IDS).toContain('get_member_progress')
    expect([...MANAGER_PROTECTED_OPERATIONS]).toEqual(['publish', 'spend', 'budget_change', 'goal_change'])
  })

  it('成员提问会入队 member_question；进度上报不唤醒管家', () => {
    const { store, projectId, memberId } = setup()
    const turn = createMemberWorkTurn(store, {
      projectId,
      memberId,
      managerActionId: 'act-ask',
      kind: 'inquiry',
      title: '问一句',
      instructionText: '需要确认口径'
    })
    const asked = askMemberQuestion(store, {
      projectId,
      memberId,
      question: '这个口径按哪一版？',
      blocking: true,
      turnId: turn.id
    })
    expect(asked.status).toBe('open')
    expect(asked.checkpointJson).toBeTruthy()
    expect(getManagerEvent(store, `member_question:${asked.id}`)?.type).toBe('member_question')
    expect(getManagerEvent(store, `member_question:${asked.id}`)?.priority).toBe('urgent')

    const before = listPendingManagerEvents(store, projectId).length
    const progress = reportMemberProgress(store, {
      projectId,
      memberId,
      turnId: turn.id,
      note: '已核对一半资料',
      stage: 'research'
    })
    expect(progress.wokeManager).toBe(false)
    expect(listPendingManagerEvents(store, projectId)).toHaveLength(before)
    expect(getMemberProgress(store, projectId, { turnId: turn.id })[0]?.note).toBe('已核对一半资料')
  })

  it('阻塞提问保存检查点，管家作答后同一等待调用拿到答案并续跑', async () => {
    const { store, projectId, memberId } = setup()
    const turn = createMemberWorkTurn(store, {
      projectId,
      memberId,
      managerActionId: 'act-block',
      kind: 'inquiry',
      title: '卡住',
      instructionText: '需要口径'
    })
    const asked = askMemberQuestion(store, {
      projectId,
      memberId,
      question: '按哪一版口径？',
      blocking: true,
      turnId: turn.id
    })
    expect(asked.checkpointJson).toBeTruthy()
    const waiting = waitForMemberQuestionAnswer(store, asked.id, { timeoutMs: 1000, pollMs: 20 })
    answerMemberQuestion(store, { projectId, questionId: asked.id, answer: '按 12 月版' })
    const settled = await waiting
    expect(settled.status).toBe('answered')
    expect(settled.answer).toBe('按 12 月版')
  })

  it('引擎未声明 steer 时，指示只能 queued_next_turn', () => {
    const { store, projectId, memberId } = setup()
    expect(runtimeSteerSupported(undefined)).toBe(false)
    expect(runtimeSteerSupported({ steer: false })).toBe(false)
    expect(runtimeSteerSupported({ steer: true })).toBe(true)
    const note = queueMemberNote(store, {
      projectId,
      memberId,
      text: '先停一下',
      requestedDelivery: 'steer',
      steerSupported: false
    })
    expect(note.receiptStatus).toBe('queued_next_turn')
  })

  it('waiting_external 把任务标成 needs_you，且不能被当成失败去盲目重试', () => {
    const { store, projectId, memberId } = setup()
    const task = store.createTask({
      projectId,
      title: '等外部素材',
      description: '等素材到位',
      agentRole: 'research',
      taskType: 'research'
    })
    store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'test' })
    const turn = createMemberWorkTurn(store, {
      projectId,
      memberId,
      managerActionId: 'act-wait',
      kind: 'task',
      taskId: task.id,
      title: task.title,
      instructionText: task.description
    })
    const checkAfter = new Date(Date.now() + 60 * 60_000).toISOString()
    markTaskWaitingExternal(store, {
      projectId,
      taskId: task.id,
      turnId: turn.id,
      pending: { waitingOn: '客户确认口径', checkAfter, resumeTrigger: 'customer_reply' }
    })
    const updated = store.getTask(task.id)!
    expect(updated.status).toBe('needs_you')
    expect(updated.blockedReason).toContain('等待外部条件：客户确认口径')
    expect(taskIsWaitingExternal(store, task.id)).toBe(true)
    const due = getManagerEvent(store, `waiting_external_due:${task.id}:${checkAfter}`)
    expect(due?.priority).toBe('high')
    expect(due?.nextAttemptAt).toBe(checkAfter)
    expect(listPendingManagerEvents(store, projectId).some((event) => event.type === 'waiting_external_due')).toBe(false)
    store.updateTask({ taskId: task.id, actor: 'ceo', blockedReason: null })
    store.transitionTask({ taskId: task.id, toStatus: 'todo', actor: 'ceo' })
    store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'host' })
    store.transitionTask({ taskId: task.id, toStatus: 'failed', actor: 'host', reason: '连接失败' })
    expect(taskIsWaitingExternal(store, task.id)).toBe(false)
    expect(store.db.prepare('SELECT completion_outcome FROM member_work_turns WHERE id = ?').get(turn.id))
      .toMatchObject({ completion_outcome: 'waiting_external' })
  })

  it('钉住的 AIE 0.7.10 在缺少观测字段时保持 unknown / unsupported，不编造配额或启动回执', () => {
    expect(lock.version).toBe('0.7.10')
    expect(parseRateLimitObservation(undefined)).toBeNull()
    expect(parseLaunchReceipt(undefined)).toBeNull()
    expect(runtimeSteerSupported({})).toBe(false)
    const { store } = setup()
    expect(runtimeQuota(store, 'cli_codex').status).toBe('unknown')
    expect(buildRuntimeCapabilityProfile(store, 'cli_codex').quota.status).toBe('unknown')
    observeModel(store, { runtimeId: 'cli_codex' }, 'rate_limited')
    const readiness = modelReadiness(store, { runtimeId: 'cli_codex' })
    expect(readiness.availabilityKind).toBe('temporary_rate_limit')
    expect(readiness.status).not.toBe('unavailable')
  })

  it('A4 只在确认 quota_exhausted / auth_required 且存在预批准链时切换', () => {
    const { store, projectId, memberId } = setup()
    setRuntimeFallbackChain(store, projectId, ['cli_codex', 'cli_dsh'])
    expect(maybeApplyApprovedRuntimeFallback({
      store,
      projectId,
      fromRuntimeId: 'cli_codex',
      failureKind: 'timeout'
    }).switched).toBe(false)
    expect(maybeApplyApprovedRuntimeFallback({
      store,
      projectId,
      fromRuntimeId: 'cli_codex',
      failureKind: 'quota_exhausted',
      pinnedRuntimeId: 'cli_codex'
    }).reason).toBe('execution_contract_pins_runtime')
    expect(maybeApplyApprovedRuntimeFallback({
      store,
      projectId,
      fromRuntimeId: 'cli_zcode',
      failureKind: 'quota_exhausted'
    }).reason).toBe('current_runtime_not_on_chain')
    const target = { projectId, memberId }
    seedPassedMemberDeliveryTest(store, 'cli_codex')
    const repo = createMemberProfileRepository(store)
    const before = repo.saveRuntimePreference({
      ...target, runtimeId: 'cli_codex', modelOverride: 'alpha', effort: 'high', endpointId: 'old'
    })
    const request = { ...target, store, fromRuntimeId: 'cli_codex', failureKind: 'quota_exhausted', costUsd: 0 }
    expect(maybeApplyApprovedRuntimeFallback(request).switched).toBe(false)
    seedPassedMemberDeliveryTest(store, 'cli_dsh')
    for (const costUsd of [null, undefined, NaN, Infinity, -1]) {
      expect(maybeApplyApprovedRuntimeFallback({ ...request, costUsd }).reason).toBe('unknown_cost')
    }
    expect(maybeApplyApprovedRuntimeFallback({ ...request, memberId: null }).switched).toBe(false)
    expect(resolveMemberRuntimeForMember(store, target).runtimeId).toBe('cli_codex')
    const switched = maybeApplyApprovedRuntimeFallback(request)
    expect(resolveMemberRuntimeForMember(store, target)).toMatchObject({
      runtimeId: 'cli_dsh', source: 'member_preference', modelOverride: null, endpointId: null, effort: null
    })
    expect(repo.getDetail(projectId, memberId)?.profileRevision).toBe(before.profileRevision + 1)
    expect(maybeApplyApprovedRuntimeFallback(request).reason).toBe('binding_changed')
    expect(switched).toMatchObject({ switched: true, toRuntimeId: 'cli_dsh' })
    expect(
      (store.db.prepare('SELECT runtime_binding_ref FROM team_members WHERE id = ?').get(memberId) as { runtime_binding_ref: string }).runtime_binding_ref
    ).toBe('cli_dsh')
  })

  it('rolls back the preference and revision if the compatibility write fails', () => {
    const { store, projectId, memberId } = setup()
    const target = { projectId, memberId }
    seedPassedMemberDeliveryTest(store, 'cli_dsh')
    setRuntimeFallbackChain(store, projectId, ['cli_codex', 'cli_dsh'])
    store.db.exec(`CREATE TRIGGER reject_runtime BEFORE UPDATE OF runtime_binding_ref ON team_members
      WHEN NEW.runtime_binding_ref = 'cli_dsh' BEGIN SELECT RAISE(ABORT, 'write failed'); END`)
    const result = maybeApplyApprovedRuntimeFallback({
      ...target, store, fromRuntimeId: 'cli_codex', failureKind: 'auth_required', costUsd: 0
    })
    expect(result).toMatchObject({ switched: false, reason: 'fallback_binding_rejected' })
    expect(resolveMemberRuntimeForMember(store, target).runtimeId).toBe('cli_codex')
    expect(createMemberProfileRepository(store).getDetail(projectId, memberId)?.profileRevision).toBe(0)
  })

  it('CEO 可通过项目设置读写预批准备选链，未知引擎被拒绝', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'opt2-fallback-'))
    const runtime = createUtilityRuntime({
      dataDir: dir,
      dbPath: join(dir, 'ade.sqlite'),
      skillsDir: join(dir, 'skills')
    })
    try {
      const projectId = runtime.store.createProject({ name: '备选链项目', category: 'SaaS' }).id
      const empty = await runtime.handleRequest({
        id: '1',
        method: IPC_CHANNELS.PROJECT_RUNTIME_FALLBACK_CHAIN_GET,
        params: { projectId }
      })
      expect(empty.ok).toBe(true)
      expect(empty.result).toEqual([])
      const saved = await runtime.handleRequest({
        id: '2',
        method: IPC_CHANNELS.PROJECT_RUNTIME_FALLBACK_CHAIN_SET,
        params: { projectId, chain: ['cli_codex', 'cli_dsh'] }
      })
      expect(saved.ok).toBe(true)
      expect(saved.result).toEqual(['cli_codex', 'cli_dsh'])
      const rejected = await runtime.handleRequest({
        id: '3',
        method: IPC_CHANNELS.PROJECT_RUNTIME_FALLBACK_CHAIN_SET,
        params: { projectId, chain: ['not_a_runtime'] }
      })
      expect(rejected.ok).toBe(false)
    } finally {
      runtime.store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('urgent 事件排在普通事件前面', () => {
    const { store, projectId } = setup()
    enqueueManagerEvent(store, projectId, {
      eventId: 'normal-1',
      type: 'project_idle',
      ref: projectId,
      occurredAt: '2026-12-30T00:00:00.000Z',
      stateVersion: 0
    })
    enqueueManagerEvent(store, projectId, {
      eventId: 'urgent-1',
      type: 'member_question',
      ref: 'mq_1',
      occurredAt: '2026-12-30T00:01:00.000Z',
      stateVersion: 0
    })
    expect(listPendingManagerEvents(store, projectId).map((event) => event.eventId)).toEqual(['urgent-1', 'normal-1'])
  })
})
