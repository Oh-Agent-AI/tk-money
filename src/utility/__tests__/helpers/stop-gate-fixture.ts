import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Task } from '../../../shared/contracts'
import { genericDocumentExecution } from '../../../shared/execution'
import type { StructuredCliResult } from '../../runtime/cli-runner'
import type { WorkOrderProposalContent } from '../../../shared/work-order-contracts'
import { AdeStore } from '../../db/store'
import {
  confirmOrder,
  createWorkOrderProposal,
  linkTask,
  submitWorkOrderProposal
} from '../../db/work-orders'
import { GuardrailEngine } from '../../guardrails/guardrail-engine'
import { getToolSpec } from '../../tools/tool-registry'

export function stopOrderContent(title: string): WorkOrderProposalContent {
  return {
    title,
    ownerId: 'manager-1',
    planId: null,
    originalRef: { quote: '停止未确认时不得转交账号资源。' },
    intent: { summary: '验证停止与资源释放边界', expectedOutcome: '资源在核实前保持阻断' },
    constraints: [],
    criteria: [
      {
        id: 'report',
        statement: '提交一份可核验的报告',
        required: true,
        method: '本地研究与写作',
        scope: '本项目本工单',
        source: '任务交付',
        target: { kind: 'artifact', deliverable: 'delivery.md' },
        window: null,
        verifier: 'ceo'
      }
    ],
    deadline: null,
    timezone: null,
    pendingAuthorizations: [],
    notes: null
  }
}

export function confirmOrderForTest(store: AdeStore, projectId: string, title: string): string {
  const created = createWorkOrderProposal(store, { projectId, content: stopOrderContent(title) })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision
  })
  confirmOrder(store, {
    proposalId: created.proposal.id,
    expectedRevision: submitted.order.revision,
    requestId: 'rel10-confirm-' + title
  })
  return created.order.id
}

export function stopTextRunner(body: string): typeof import('../../runtime/cli-runner').runStructuredCli {
  return async (req) => {
    const data = req.zodSchema.parse({ summary: '已完成交付', body })
    return {
      data,
      rawOutput: body,
      modelUsed: 'fake-model',
      durationMs: 1
    } as StructuredCliResult<typeof data>
  }
}

const fixtures: Array<{ dispose: () => void }> = []

export function cleanupStopGateFixtures(): void {
  for (const fixture of fixtures.splice(0)) {
    try {
      fixture.dispose()
    } catch {
      // ignore cleanup failures
    }
  }
}

export interface StopGateFixture {
  dir: string
  dbPath: string
  store: AdeStore
  guardrails: GuardrailEngine
  projectId: string
  orderId: string
  accountId: string
  createTask: (title: string, overrides?: Partial<Parameters<AdeStore['createTask']>[0]>) => Task
  createLinkedTask: (
    title: string,
    overrides?: Partial<Parameters<AdeStore['createTask']>[0]>,
    orderId?: string
  ) => Task
  dispose: () => void
}

export function createStopGateFixture(): StopGateFixture {
  const dir = mkdtempSync(join(tmpdir(), 'tk-rel10-stop-gate-'))
  const dbPath = join(dir, 'ade.sqlite')
  const store = new AdeStore(dbPath)
  const guardrails = new GuardrailEngine(store, getToolSpec)
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
  const projectId = store.createProject({ name: 'REL-10 停止门禁项目', category: 'SaaS' }).id
  const orderId = confirmOrderForTest(store, projectId, 'REL-10 工单')
  const accountId = store.createAccountTrack({
    projectId,
    name: 'REL-10 账号',
    platform: 'tiktok',
    accountKind: 'tiktok_marketing',
    stage: 'selling'
  }).id

  const createTask: StopGateFixture['createTask'] = (title, overrides = {}) =>
    store.createTask({
      projectId,
      title,
      agentRole: 'coordinator',
      taskType: 'general',
      execution: genericDocumentExecution(),
      accountTrackId: accountId,
      ...overrides
    })

  const createLinkedTask: StopGateFixture['createLinkedTask'] = (title, overrides = {}, targetOrderId = orderId) => {
    const task = createTask(title, overrides)
    linkTask(store, { taskId: task.id, orderId: targetOrderId, purpose: 'direct', criterionIds: ['report'] })
    return store.getTask(task.id)!
  }

  let disposed = false
  const fixtureRef: { current: StopGateFixture | null } = { current: null }
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    const current = fixtureRef.current
    if (current) {
      try {
        current.store.close()
      } catch {
        // ignore
      }
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
    } catch {
      // ignore
    }
  }
  const fixture: StopGateFixture = {
    dir,
    dbPath,
    store,
    guardrails,
    projectId,
    orderId,
    accountId,
    createTask,
    createLinkedTask,
    dispose
  }
  fixtureRef.current = fixture
  fixtures.push(fixture)
  return fixture
}
