/** REL-06 host-side native_session admission, selection policy and CLEANUP-01 linkage criterion. */
import { afterEach, describe, expect, it } from 'vitest'
import type { TaskExecution } from '../../shared/contracts'
import { executionRuntimeGapReason, genericDocumentExecution } from '../../shared/execution'
import { automaticRunAllowed } from '../bot/task-selection'
import { PLAN_ISSUE_CODES, validatePlanItem, type PlanItemDraft } from '../coordinator/plan-validation'
import {
  hostRuntimeAdapterCapabilityOptions,
  hostSessionAdapterVerificationRecords
} from '../db/runtime-adapter-observations'
import { AdeStore } from '../db/store'
import { buildSessionExecutionAuthorization } from '../guardrails/execution-authorization-context'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'
import { seedVerifiedSessionObservation } from './helpers/session-adapter-observation-fixtures'

const stores: AdeStore[] = []
const originalSelectionEnv = process.env.ADE_NATIVE_SESSION_HOST_SELECTION
const originalPaidEnv = process.env.ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  if (originalSelectionEnv === undefined) delete process.env.ADE_NATIVE_SESSION_HOST_SELECTION
  else process.env.ADE_NATIVE_SESSION_HOST_SELECTION = originalSelectionEnv
  if (originalPaidEnv === undefined) delete process.env.ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION
  else process.env.ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION = originalPaidEnv
})

function createStore(): { store: AdeStore; projectId: string } {
  const store = new AdeStore(':memory:')
  stores.push(store)
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
  const projectId = store.createProject({ name: 'REL-06 原生会话准入', category: 'SaaS' }).id
  return { store, projectId }
}

function nativeTask(store: AdeStore, projectId: string) {
  return store.createTask({
    projectId,
    title: '原生会话文本任务',
    taskType: 'general',
    agentRole: 'coordinator',
    execution: { ...genericDocumentExecution([]), runtimeMode: 'native_session' }
  })
}

function nativeDraft(overrides: Partial<PlanItemDraft> = {}): PlanItemDraft {
  return {
    key: 'native-task',
    title: '需要多轮工具的原生任务',
    taskType: 'general',
    agentRole: 'coordinator',
    accountTrackId: null,
    skuId: null,
    skills: [],
    estimatedCostUsd: 0,
    requiresHumanConfirm: false,
    execution: { ...genericDocumentExecution([]), maxToolTurns: 3 },
    ...overrides
  }
}

describe('REL-06 native_session admission consumes host verification records', () => {
  it('rejects native_session without a host-verified record and admits after the host records one', () => {
    const { store, projectId } = createStore()
    const task = nativeTask(store, projectId)

    expect(
      executionRuntimeGapReason(task, 'cli_codex', hostRuntimeAdapterCapabilityOptions(store, 'cli_codex'))
    ).toContain('native_session')
    expect(automaticRunAllowed(store, task)).toBe(false)

    seedVerifiedSessionObservation(store)
    const options = hostRuntimeAdapterCapabilityOptions(store, 'cli_codex')
    expect(hostSessionAdapterVerificationRecords(options.hostObservations ?? [])).toHaveLength(1)
    expect(executionRuntimeGapReason(task, 'cli_codex', options)).toBeNull()
    expect(automaticRunAllowed(store, task)).toBe(true)
  })

  it('does not borrow the HC-16 workspace record as native_session verification', () => {
    const { store, projectId } = createStore()
    const task = nativeTask(store, projectId)
    seedVerifiedCodexObservation(store)
    const options = hostRuntimeAdapterCapabilityOptions(store, 'cli_codex')
    expect(hostSessionAdapterVerificationRecords(options.hostObservations ?? [])).toHaveLength(0)
    const gap = executionRuntimeGapReason(task, 'cli_codex', options)
    expect(gap).not.toBeNull()
    expect(gap).toContain('native_session')
    expect(automaticRunAllowed(store, task)).toBe(false)
  })
})

describe('REL-06 host-side native_session selection through plan validation (config-gated)', () => {
  it('keeps explicit off off: an explicit tool-budget task stays on the existing lane (default is now when_verified)', () => {
    process.env.ADE_NATIVE_SESSION_HOST_SELECTION = 'off'
    const { store, projectId } = createStore()
    seedVerifiedSessionObservation(store)
    const validated = validatePlanItem(
      { store, projectId, stage: 'proposal', scope: { accountIds: null, skuIds: null } },
      nativeDraft()
    )
    expect(validated.issues).toEqual([])
    expect(validated.item?.execution?.runtimeMode).toBeUndefined()
  })

  it('selects native_session only when the host switch is on and the capability passport is verified', () => {
    process.env.ADE_NATIVE_SESSION_HOST_SELECTION = 'when_verified'
    const { store, projectId } = createStore()

    const unverified = validatePlanItem(
      { store, projectId, stage: 'proposal', scope: { accountIds: null, skuIds: null } },
      nativeDraft()
    )
    expect(unverified.item).toBeNull()
    expect(unverified.issues.map((issue) => issue.code)).toContain(PLAN_ISSUE_CODES.RUNTIME_UNAVAILABLE)
    expect(unverified.issues.some((issue) => issue.reason.includes('native_session'))).toBe(true)

    seedVerifiedSessionObservation(store)
    const verified = validatePlanItem(
      { store, projectId, stage: 'proposal', scope: { accountIds: null, skuIds: null } },
      nativeDraft()
    )
    expect(verified.issues).toEqual([])
    expect(verified.item?.execution?.runtimeMode).toBe('native_session')
    // Host stamping keeps the explicit contract fields; nothing about paid/usage is invented.
    expect(verified.item?.execution?.executorId).toBe('generic_agent')
  })

  it('selects paid tasks onto host native_session by default once the passport is verified (D-03 closed 2026-12-25)', () => {
    process.env.ADE_NATIVE_SESSION_HOST_SELECTION = 'when_verified'
    delete process.env.ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION
    const { store, projectId } = createStore()
    seedVerifiedSessionObservation(store)
    const paid = validatePlanItem(
      { store, projectId, stage: 'proposal', scope: { accountIds: null, skuIds: null } },
      nativeDraft({ estimatedCostUsd: 2.5 })
    )
    expect(paid.issues).toEqual([])
    expect(paid.item?.execution?.runtimeMode).toBe('native_session')
  })

  it('blocks paid tasks from host native_session selection when paid automation is explicitly disabled', () => {
    process.env.ADE_NATIVE_SESSION_HOST_SELECTION = 'when_verified'
    process.env.ADE_NATIVE_SESSION_ALLOW_PAID_AUTOMATION = '0'
    const { store, projectId } = createStore()
    seedVerifiedSessionObservation(store)
    const paid = validatePlanItem(
      { store, projectId, stage: 'proposal', scope: { accountIds: null, skuIds: null } },
      nativeDraft({ estimatedCostUsd: 2.5 })
    )
    expect(paid.item).toBeNull()
    expect(paid.issues.map((issue) => issue.code)).toContain(PLAN_ISSUE_CODES.RUNTIME_UNAVAILABLE)
    expect(paid.issues.some((issue) => issue.reason.includes('付费任务不自动选择 native_session'))).toBe(true)
  })

  it('still requires every new task to declare an explicit execution contract (CLEANUP-04 evidence)', () => {
    const { store, projectId } = createStore()
    const missing = validatePlanItem(
      { store, projectId, stage: 'proposal', scope: { accountIds: null, skuIds: null } },
      nativeDraft({ execution: null as unknown as TaskExecution })
    )
    expect(missing.item).toBeNull()
    expect(missing.issues.map((issue) => issue.code)).toContain(PLAN_ISSUE_CODES.EXECUTION_REQUIRED)
  })
})

describe('CLEANUP-01 authorization grant source is host Run linkage, not the purpose field', () => {
  it('binds a linked task_run session to its Run and keeps an unlinked session on the session-scoped grant', () => {
    const { store, projectId } = createStore()
    const task = store.createTask({
      projectId,
      title: '关联 Run 的会话',
      taskType: 'general',
      agentRole: 'coordinator',
      execution: genericDocumentExecution([])
    })
    const run = store.createAgentRun({
      taskId: task.id,
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      modelUsed: null,
      triggeredBy: 'test',
      status: 'running',
      inputVersion: 'input-1'
    })
    const linkedSession = store.createAgentSession({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      surface: 'panel',
      purpose: 'task_run'
    })
    store.createAgentSessionRunLink({
      runId: run.id,
      sessionId: linkedSession.id,
      inputVersion: 'input-1',
      configurationFingerprint: 'fp-1',
      workDir: 'C:\\work\\rel06'
    })

    // No explicit runId: the host link alone selects the run-bound grant.
    const linked = buildSessionExecutionAuthorization(store, linkedSession)
    expect(linked.context.runId).toBe(run.id)
    expect(linked.grant?.runId).toBe(run.id)
    expect(linked.grant?.status).toBe('active')

    const unlinked = store.createAgentSession({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      surface: 'panel',
      purpose: 'interactive'
    })
    const sessionScoped = buildSessionExecutionAuthorization(store, unlinked)
    expect(sessionScoped.context.runId).toBeUndefined()
    expect(sessionScoped.grant?.runId).toBeUndefined()
    expect(sessionScoped.grant?.status).toBe('active')

    // An explicit runId without a matching host link still fails closed.
    const orphan = store.createAgentSession({
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      surface: 'panel',
      purpose: 'task_run'
    })
    const missingLink = buildSessionExecutionAuthorization(store, orphan, { runId: 'run_missing' })
    expect(missingLink.grant?.status).toBe('revoked')
    expect(missingLink.reason).toContain('缺少业务 Run 链接')
  })
})
