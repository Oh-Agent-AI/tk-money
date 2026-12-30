import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { genericDocumentExecution } from '../../../shared/execution'
import { applyPlanPatch } from '../../coordinator/plan-patch'
import { getPlanConfirmation, savePlanConfirmation } from '../../db/analytics'
import { AdeStore } from '../../db/store'
import {
  authorizePendingTaskExecution,
  createPendingTaskExecutionAuthorization,
  getTaskExecutionAuthorization,
  taskProposalDigest
} from '../../db/task-execution-authorizations'
import { sendTeamMessage } from '../../db/team-collaboration'
import { getTeamDelivery, listTeamDeliveries, TeamDeliveryEngine } from '../../db/team-deliveries'
import { captureTaskClaimSnapshot, claimTaskRun } from '../../executor/task-claim'

const TASK_STEPS = [
  'patch', 'patch-stale', 'claim', 'approve', 'approve', 'claim',
  'claim', 'reload', 'cancel', 'cancel', 'claim'
] as const
const EARLY_CANCEL_STEPS: readonly (typeof TASK_STEPS[number])[] = [
  'patch', 'patch-stale', 'claim', 'approve', 'cancel', 'claim',
  'reload', 'approve', 'cancel', 'claim'
]
const DELIVERY_STEPS = ['pump', 'reload', 'retry-delivery', 'retry-delivery'] as const
const REPEATS = ['claim', 'approve', 'cancel', 'reload', 'patch-stale', 'retry-delivery'] as const
const STEPS = new Set<string>([...TASK_STEPS, ...DELIVERY_STEPS])
type Step = typeof TASK_STEPS[number] | typeof DELIVERY_STEPS[number]
type Oracle = 'normal' | 'inject-duplicate-observation'
export const D5_MAX_STEPS = 24
const TRACE_MAX_BYTES = 1024
const TRACE_BUDGET_MS = 5_000
const LOGICAL_EPOCH_MS = Date.UTC(2030, 0, 1)

interface Trace {
  version: 1
  seed: number
  oracle: Oracle
  steps: Step[]
}

function isSeed(seed: unknown): seed is number {
  return typeof seed === 'number' && Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff
}

function encodeTrace(trace: Trace): string {
  return JSON.stringify(trace)
}

function parseTrace(input: string): Trace {
  if (Buffer.byteLength(input) > TRACE_MAX_BYTES) throw new Error('D5_INVALID_TRACE')
  let raw: unknown
  try {
    raw = JSON.parse(input)
  } catch {
    throw new Error('D5_INVALID_TRACE')
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('D5_INVALID_TRACE')
  const { version, seed, oracle, steps, ...extra } = raw as Record<string, unknown>
  if (Object.keys(extra).length || version !== 1 || !isSeed(seed) ||
      (oracle !== 'normal' && oracle !== 'inject-duplicate-observation') ||
      !Array.isArray(steps) || steps.length === 0 || steps.length > D5_MAX_STEPS ||
      !steps.every((step) => typeof step === 'string' && STEPS.has(step))) {
    throw new Error('D5_INVALID_TRACE')
  }
  const generated = generateSteps(seed)
  if (steps.some((step, index) => step !== generated[index])) throw new Error('D5_INVALID_TRACE')
  return { version, seed, oracle, steps }
}

function generateSteps(seed: number): Step[] {
  let state = seed
  const pick = (count: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor(state / 0x100000000 * count)
  }
  const steps: Step[] = []
  const taskSteps = seed % 2 === 0 ? EARLY_CANCEL_STEPS : TASK_STEPS
  let taskIndex = 0
  let deliveryIndex = 0
  while (taskIndex < taskSteps.length || deliveryIndex < DELIVERY_STEPS.length) {
    if (deliveryIndex === DELIVERY_STEPS.length ||
        (taskIndex < taskSteps.length && pick(2) === 0)) {
      steps.push(taskSteps[taskIndex++]!)
    } else {
      steps.push(DELIVERY_STEPS[deliveryIndex++]!)
    }
  }
  while (steps.length < D5_MAX_STEPS) steps.push(REPEATS[pick(REPEATS.length)]!)
  return steps
}

export function generateD5Trace(seed: number, oracle: Oracle = 'normal'): string {
  if (!isSeed(seed)) throw new Error('D5_INVALID_TRACE')
  return encodeTrace({ version: 1, seed, oracle, steps: generateSteps(seed) })
}

class InvariantFailure extends Error {}

function check(condition: unknown, code: string): asserts condition {
  if (!condition) throw new InvariantFailure(code)
}

function runExpecting(operation: () => unknown, expectedCode: string | null): void {
  let code: unknown = null
  try {
    operation()
  } catch (error) {
    if (!(error instanceof Error)) throw error
    code = 'code' in error ? error.code : error.message.split('：', 1)[0]
    if (code !== expectedCode) throw error
  }
  check(code === expectedCode, 'EXPECTED_REJECTION')
}

export async function replayD5Trace(input: string): Promise<void> {
  const trace = parseTrace(input)
  const deadline = performance.now() + TRACE_BUDGET_MS
  const directory = mkdtempSync(join(tmpdir(), 'tk-d5-verification-d-'))
  const dbPath = join(directory, 'd5.sqlite')
  let openStore: AdeStore | undefined
  let stepNumber = 0
  try {
    let store = openStore = new AdeStore(dbPath)
    const { id: projectId } = store.createProject({
      name: 'D5 verification D', category: 'SaaS',
      businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
    })
    const task = store.createTask({
      projectId, title: 'Fixture task', taskType: 'general', agentRole: 'coordinator',
      execution: genericDocumentExecution(), priority: 'P1'
    })
    const planId = 'd5-verification-plan'
    savePlanConfirmation(store, planId, projectId, [task.id])
    const proposalHash = taskProposalDigest(task)
    const authorization = createPendingTaskExecutionAuthorization(store, {
      projectId, taskId: task.id, proposalHash, expectedVersion: 1
    })
    let snapshot = captureTaskClaimSnapshot(store, task)

    // Synthetic recipient setup follows the E04 delivery fixture.
    const memberId = 'd5-verification-member'
    const fixtureTime = new Date(LOGICAL_EPOCH_MS).toISOString()
    store.db.prepare(`
      INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
      VALUES (?, ?, 'agent', 'Fixture recipient', 'research', 'cli_codex', 'active', ?, ?)
    `).run(memberId, projectId, fixtureTime, fixtureTime)
    const clientRequestId = 'd5-verification-message'
    const enqueue = () => sendTeamMessage(store, {
      send: {
        projectId, clientRequestId, operationKind: 'message', text: 'Fixture message',
        mentionIds: [memberId], requestReply: true
      }
    })
    const initialReceipt = enqueue()
    const deliveryId = initialReceipt.deliveryIds[0]
    check(initialReceipt.deliveryIds.length === 1 && deliveryId, 'FIXTURE_DELIVERY_COUNT')

    let dispatchCalls = 0
    const engineForStore = () => new TeamDeliveryEngine(store, {
      nowMs: () => LOGICAL_EPOCH_MS + stepNumber * 120_000,
      leaseMs: 60_000,
      driver: {
        isOnline: () => true,
        dispatch: async () => {
          dispatchCalls += 1
          throw new Error('fixture receipt unavailable')
        }
      }
    })
    let engine = engineForStore()
    let approved = false
    let claimed = false
    let cancelled = false
    let dispatched = false
    let planVersion = 1
    let runId: string | undefined
    let recoveredRun = false
    let grantedAt: string | null = null

    for (const step of trace.steps) {
      stepNumber += 1
      check(performance.now() < deadline, 'TIME_BUDGET')
      switch (step) {
        case 'patch':
        case 'patch-stale': {
          runExpecting(() => applyPlanPatch(store, projectId, {
            planId, expectedVersion: 1, reason: 'Fixture priority change',
            changes: [{
              type: 'update_priority', taskKey: task.id, priority: step === 'patch' ? 'P0' : 'P2'
            }]
          }), step === 'patch-stale' ? 'PLAN_PATCH_STALE_VERSION' : null)
          if (step === 'patch') {
            planVersion = 2
            snapshot = captureTaskClaimSnapshot(store, store.getTask(task.id)!)
          }
          break
        }
        case 'approve':
          runExpecting(() => authorizePendingTaskExecution(store, {
            authorizationId: authorization.id, expectedProposalHash: proposalHash, grantedBy: 'ceo'
          }), approved ? 'TASK_EXECUTION_AUTH_STALE' : null)
          if (!approved) {
            grantedAt = getTaskExecutionAuthorization(store, authorization.id)?.grantedAt ?? null
            check(grantedAt, 'TASK_APPROVAL_TIMESTAMP')
          }
          approved = true
          break
        case 'claim':
          runExpecting(() => {
            runId = claimTaskRun(store, {
              task, snapshot, actor: 'user', reason: 'Fixture claim', run: {}
            }).fence.id
          }, claimed || cancelled ? 'TASK_CLAIM_STALE' : approved ? null : 'TASK_EXECUTION_NOT_AUTHORIZED')
          if (approved && !cancelled) claimed = true
          break
        case 'cancel':
          store.transitionTask({ taskId: task.id, toStatus: 'cancelled', actor: 'user', reason: 'Fixture cancel' })
          cancelled = true
          break
        case 'reload':
          store.close()
          openStore = undefined
          store = openStore = new AdeStore(dbPath)
          engine = engineForStore()
          await engine.recover(projectId)
          recoveredRun ||= claimed
          break
        case 'pump':
        case 'retry-delivery':
          check(enqueue().deliveryIds[0] === deliveryId, 'MESSAGE_REPLAY_CHANGED_DELIVERY')
          await engine.pump(projectId)
          dispatched = true
          break
      }

      const current = store.getTask(task.id)
      const runs = store.listAgentRuns(task.id)
      check(current?.status === (cancelled ? 'cancelled' : claimed ? 'running' : 'todo'), 'TASK_STATE')
      check(runs.length === Number(claimed) && (!claimed || (runs[0]?.id === runId &&
        runs[0]?.projectId === projectId && runs[0]?.taskId === task.id)), 'TASK_RUN_FENCE')
      check(!recoveredRun || (runs[0]?.status === 'failed' && runs[0]?.stopBlockedAt != null), 'INTERRUPTED_RUN')
      const grant = getTaskExecutionAuthorization(store, authorization.id)
      check(grant?.status === (approved ? 'authorized' : 'pending_confirmation') &&
        grant.taskId === task.id && grant.projectId === projectId && grant.proposalHash === proposalHash &&
        grant.grantedAt === grantedAt && grant.grantedBy === (approved ? 'ceo' : null), 'TASK_APPROVAL')
      const transitions = store.listAuditLogs(projectId, 100, task.id)
        .filter((log) => log.action === 'task.transition')
      check(transitions.length === Number(claimed) + Number(cancelled), 'DUPLICATE_TASK_TRANSITION')
      check(getPlanConfirmation(store, planId)?.version === planVersion &&
        current?.priority === (planVersion === 2 ? 'P0' : 'P1'), 'PLAN_VERSION_AND_PRIORITY')

      // Only the negative oracle adds a synthetic observation. The store and driver are unchanged.
      const injected = trace.oracle === 'inject-duplicate-observation' && step === 'retry-delivery'
      check(dispatchCalls + Number(injected) === Number(dispatched), 'DUPLICATE_OR_MISSING_DISPATCH')
      const delivery = getTeamDelivery(store, deliveryId)
      check(delivery && listTeamDeliveries(store, { projectId }).length === 1 &&
        delivery.messageId === initialReceipt.messageId, 'DELIVERY_IDENTITY')
      check(delivery.state === (dispatched ? 'uncertain' : 'queued') &&
        delivery.attempt === Number(dispatched) &&
        delivery.reasonCode === (dispatched ? 'DISPATCH_RECEIPT_UNKNOWN' : null) &&
        Boolean(delivery.dispatchedAt) === dispatched &&
        delivery.receiptReceivedAt === null && delivery.replyMessageId === null &&
        delivery.processedAt === null, 'DELIVERY_STATE')
      const messageCount = store.db.prepare(
        'SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ? AND client_request_id = ?'
      ).get(projectId, clientRequestId)
      check(messageCount?.n === 1, 'DUPLICATE_MESSAGE')
      check(performance.now() < deadline, 'TIME_BUDGET')
    }
  } catch (error) {
    const code = error instanceof InvariantFailure ? error.message : 'UNEXPECTED_STORE_ERROR'
    const prefix = stepNumber === 0 ? trace : { ...trace, steps: trace.steps.slice(0, stepNumber) }
    throw new Error(`D5 ${code} at step ${stepNumber} replay=${encodeTrace(prefix)}`)
  } finally {
    try {
      openStore?.close()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }
}
