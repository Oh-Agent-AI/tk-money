/** HC-16: host-recorded Runtime adapter observation fingerprints wired into planning/execution. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { TaskExecution } from '../../shared/contracts'
import { genericDocumentExecution, workspaceRuntimeCapability } from '../../shared/execution'
import { VERIFIED_CODEX_WORKSPACE_ADAPTER } from '../../shared/runtime-adapter-capability'
import { automaticRunAllowed } from '../bot/task-selection'
import { PLAN_ISSUE_CODES, validatePlanItem, type PlanItemDraft } from '../coordinator/plan-validation'
import { previewPlanWithRuntime } from '../coordinator/planner'
import {
  hostRuntimeAdapterCapabilityOptions,
  listRuntimeAdapterObservations,
  recordRuntimeAdapterObservation,
  replaceRuntimeAdapterObservations
} from '../db/runtime-adapter-observations'
import { AdeStore } from '../db/store'
import { runTaskExecutor } from '../executor/task-executor'
import { resolveWorkspaceTools } from '../executor/workspace-tools'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import type { StructuredCliRequest, StructuredCliResult } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'
import {
  seedVerifiedCodexObservation,
  verifiedCodexObservationInput
} from './helpers/runtime-adapter-observation-fixtures'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hc16-runtime-observation-'))
  tempDirs.push(dir)
  return dir
}

function setup() {
  const store = new AdeStore(':memory:')
  const project = store.createProject({ name: 'HC-16 观测指纹', category: '软件' })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
  return { store, project }
}

function workspaceExecution(): TaskExecution {
  return {
    ...genericDocumentExecution([]),
    runtimeMode: 'workspace',
    expectedOutputs: [{ key: 'delivery', kind: 'document', required: true, acceptanceCriteria: [] }]
  }
}

function workspaceDraft(): PlanItemDraft {
  return {
    key: 'workspace-task',
    title: '受控工作区任务',
    taskType: 'general',
    agentRole: 'coordinator',
    accountTrackId: null,
    skuId: null,
    skills: [],
    estimatedCostUsd: 0,
    requiresHumanConfirm: false,
    execution: workspaceExecution()
  }
}

function respond<T>(req: StructuredCliRequest<T>, data: unknown): StructuredCliResult<T> {
  return {
    data: req.zodSchema.parse(data),
    rawOutput: '',
    modelUsed: 'hc16-fake-model',
    durationMs: 1
  }
}

describe('HC-16 host Runtime observation repository', () => {
  it('records, reads back, normalizes verifiedAt and survives closing/reopening the database', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'hc16.sqlite')
    let recordedId = ''
    const store = new AdeStore(dbPath)
    try {
      const recorded = recordRuntimeAdapterObservation(store, verifiedCodexObservationInput({
        verifiedAt: '2026-12-16T08:00:00+08:00'
      }))
      recordedId = recorded.id ?? ''
      expect(recorded).toMatchObject({
        runtime: 'cli_codex',
        adapterVersion: VERIFIED_CODEX_WORKSPACE_ADAPTER.adapterVersion,
        os: VERIFIED_CODEX_WORKSPACE_ADAPTER.os,
        configDigest: VERIFIED_CODEX_WORKSPACE_ADAPTER.configDigest,
        verifiedAt: '2026-12-16T00:00:00.000Z',
        result: 'verified',
        source: 'host:test-fixture'
      })
      expect(recorded.id).toMatch(/^rao_/)
      expect(Number.isFinite(Date.parse(recorded.recordedAt ?? ''))).toBe(true)
      expect(listRuntimeAdapterObservations(store)).toHaveLength(1)
      expect(listRuntimeAdapterObservations(store, 'cli_codex')).toHaveLength(1)
      expect(listRuntimeAdapterObservations(store, 'cli_dsh')).toEqual([])
      expect(hostRuntimeAdapterCapabilityOptions(store, 'cli_codex').hostObservations).toHaveLength(1)
    } finally {
      store.close()
    }

    const reopened = new AdeStore(dbPath)
    try {
      const listed = listRuntimeAdapterObservations(reopened, 'cli_codex')
      expect(listed).toHaveLength(1)
      expect(listed[0]).toMatchObject({ id: recordedId, runtime: 'cli_codex', result: 'verified' })
      expect(workspaceRuntimeCapability(
        'cli_codex',
        hostRuntimeAdapterCapabilityOptions(reopened, 'cli_codex')
      )).toMatchObject({ supportsWorkspace: true, nativeToolIsolation: 'allowlist', status: 'verified' })
    } finally {
      reopened.close()
    }
  })

  it('rejects non-host sources, missing fields and unexplained failed observations at the host API', () => {
    const store = new AdeStore(':memory:')
    try {
      expect(() => recordRuntimeAdapterObservation(store, verifiedCodexObservationInput({
        source: 'model-output'
      }))).toThrow(/host:/)
      expect(() => recordRuntimeAdapterObservation(store, verifiedCodexObservationInput({
        adapterVersion: '   '
      }))).toThrow(/adapterVersion/)
      expect(() => recordRuntimeAdapterObservation(store, verifiedCodexObservationInput({
        result: 'failed',
        reason: null
      }))).toThrow(/reason|失败原因/)
      expect(() => recordRuntimeAdapterObservation(store, verifiedCodexObservationInput({
        verifiedAt: 'not-a-date'
      }))).toThrow(/verifiedAt/)
      expect(listRuntimeAdapterObservations(store)).toEqual([])
    } finally {
      store.close()
    }
  })

  it('replaceRuntimeAdapterObservations retires the old fingerprint and installs the new verification atomically', () => {
    const store = new AdeStore(':memory:')
    try {
      seedVerifiedCodexObservation(store)
      const replaced = replaceRuntimeAdapterObservations(store, 'cli_codex', [
        verifiedCodexObservationInput({ adapterVersion: 'codex-host-tools-allowlist/v2' })
      ])
      expect(replaced).toHaveLength(1)
      expect(replaced[0]).toMatchObject({ adapterVersion: 'codex-host-tools-allowlist/v2', result: 'verified' })
      // New fingerprint no longer matches the verified registry record: narrower authorization.
      expect(workspaceRuntimeCapability(
        'cli_codex',
        hostRuntimeAdapterCapabilityOptions(store, 'cli_codex')
      )).toMatchObject({ supportsWorkspace: false, status: 'version_mismatch' })
    } finally {
      store.close()
    }
  })
})

describe('HC-16 observation-aware planning and execution gates', () => {
  it('validatePlanItem and automaticRunAllowed fail closed without an observation and admit only an exact match', () => {
    const { store, project } = setup()
    try {
      const ctx = {
        store,
        projectId: project.id,
        stage: 'proposal' as const,
        scope: { accountIds: null, skuIds: null }
      }
      const task = store.createTask({
        projectId: project.id,
        title: '受控工作区任务',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: workspaceExecution()
      })

      const missing = validatePlanItem(ctx, workspaceDraft())
      expect(missing.issues.map((issue) => issue.code)).toContain(PLAN_ISSUE_CODES.RUNTIME_UNAVAILABLE)
      expect(missing.issues.some((issue) => issue.reason.includes('宿主 Runtime 适配器观测'))).toBe(true)
      expect(missing.item).toBeNull()
      expect(automaticRunAllowed(store, task)).toBe(false)

      seedVerifiedCodexObservation(store)
      const admitted = validatePlanItem(ctx, workspaceDraft())
      expect(admitted.issues).toEqual([])
      expect(admitted.item?.execution?.runtimeMode).toBe('workspace')
      expect(automaticRunAllowed(store, task)).toBe(true)

      // A second, conflicting host observation must narrow the same decision path.
      seedVerifiedCodexObservation(store, { configDigest: 'changed-config' })
      expect(validatePlanItem(ctx, workspaceDraft()).issues.map((issue) => issue.code))
        .toContain(PLAN_ISSUE_CODES.RUNTIME_UNAVAILABLE)
      expect(automaticRunAllowed(store, task)).toBe(false)

      replaceRuntimeAdapterObservations(store, 'cli_codex', [
        verifiedCodexObservationInput({ adapterVersion: 'codex-host-tools-allowlist/v2' })
      ])
      const upgraded = validatePlanItem(ctx, workspaceDraft())
      expect(upgraded.issues.map((issue) => issue.code)).toContain(PLAN_ISSUE_CODES.RUNTIME_UNAVAILABLE)
      expect(upgraded.issues.some((issue) => issue.reason.includes('版本不匹配'))).toBe(true)
    } finally {
      store.close()
    }
  })

  it('runTaskExecutor blocks an unobserved workspace run and proceeds after the verified observation', async () => {
    const store = new AdeStore(':memory:')
    const dataDir = makeTempDir()
    try {
      const project = store.createProject({ name: 'HC-16 执行门', category: '软件' })
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      const guardrails = new GuardrailEngine(store, getToolSpec)
      const blocked = store.createTask({
        projectId: project.id,
        title: '无观测的工作区任务',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: workspaceExecution()
      })
      await expect(runTaskExecutor({
        store, guardrails, dataDir, taskId: blocked.id,
        cliRunnerOverride: async () => { throw new Error('must not run without observation') }
      })).rejects.toThrow(/没有宿主 Runtime 适配器观测记录/)
      expect(store.getTask(blocked.id)?.status).toBe('needs_you')

      seedVerifiedCodexObservation(store)
      const task = store.createTask({
        projectId: project.id,
        title: '观测匹配后的工作区任务',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: workspaceExecution()
      })
      let calls = 0
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => {
          calls += 1
          return respond(req, {
            actions: [
              { action: 'tool', toolId: 'agent_write_delivery', input: { key: 'delivery', body: '观测指纹匹配后的交付' } },
              { action: 'finish', summary: '完成' }
            ]
          })
        }
      })
      expect(calls).toBe(1)
      expect(result.run.status).toBe('succeeded')
      expect(result.task.status).toBe('review')
    } finally {
      store.close()
    }
  })

  it('resolveWorkspaceTools consumes hostObservations for the executor tool gate', () => {
    const store = new AdeStore(':memory:')
    try {
      const observed = seedVerifiedCodexObservation(store)
      const base = {
        runtimeId: 'cli_codex' as const,
        agentRole: 'coordinator' as const,
        outputs: workspaceExecution().expectedOutputs,
        inputs: []
      }
      // Legacy callers without the option keep the old lookup.
      expect(resolveWorkspaceTools(base).map((tool) => tool.id)).toContain('agent_write_delivery')
      expect(resolveWorkspaceTools({ ...base, hostObservations: [] })).toEqual([])
      expect(resolveWorkspaceTools({ ...base, hostObservations: [observed] }).map((tool) => tool.id))
        .toContain('agent_write_delivery')
      expect(resolveWorkspaceTools({
        ...base,
        hostObservations: [{ ...observed, adapterVersion: 'codex-host-tools-allowlist/v2' }]
      })).toEqual([])
    } finally {
      store.close()
    }
  })

  it('feeds the host observation state into the planner runtime capability prompt', async () => {
    const { store, project } = setup()
    const dataDir = makeTempDir()
    try {
      const prompts: string[] = []
      const proposal = {
        summary: '写一份介绍',
        items: [{
          key: 'intro',
          title: '写一份介绍',
          deliverable: '介绍文档',
          description: '介绍产品',
          taskType: 'general',
          agentRole: 'coordinator',
          accountTrackId: null,
          skuId: null,
          skills: [],
          estimatedCostUsd: 0,
          requiresHumanConfirm: false,
          humanConfirmNote: null,
          dependsOnKey: null,
          execution: genericDocumentExecution([])
        }]
      }
      const runner = async (req: StructuredCliRequest<unknown>) => {
        prompts.push(req.prompt)
        return respond(req, proposal)
      }
      const runtimeStateFromPrompt = (prompt: string) => {
        const line = prompt.split('\n').find((entry) => entry.startsWith('当前角色生效的 Runtime：'))!
        return JSON.parse(line.slice('当前角色生效的 Runtime：'.length)) as Array<{
          runtimeId: string
          workspace: { supportsWorkspace: boolean; status: string }
        }>
      }

      await previewPlanWithRuntime(store, [], project.id, '写一份介绍', undefined, dataDir, runner as never)
      expect(runtimeStateFromPrompt(prompts[0]!)[0]).toMatchObject({
        runtimeId: 'cli_codex',
        workspace: { supportsWorkspace: false, status: 'observation_missing' }
      })

      seedVerifiedCodexObservation(store)
      await previewPlanWithRuntime(store, [], project.id, '写一份介绍', undefined, dataDir, runner as never)
      expect(runtimeStateFromPrompt(prompts[1]!)[0]).toMatchObject({
        runtimeId: 'cli_codex',
        workspace: { supportsWorkspace: true, status: 'verified' }
      })
    } finally {
      store.close()
    }
  })
})
