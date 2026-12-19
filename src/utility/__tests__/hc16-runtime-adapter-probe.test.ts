/** HC-16 follow-up: host Codex probe -> RuntimeAdapterObservation -> planning/execution gates. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { TaskExecution } from '../../shared/contracts'
import { genericDocumentExecution, workspaceRuntimeCapability } from '../../shared/execution'
import {
  CODEX_WORKSPACE_ADAPTER_VERSION,
  VERIFIED_CODEX_WORKSPACE_ADAPTER,
  VERIFIED_CODEX_WORKSPACE_ADAPTERS
} from '../../shared/runtime-adapter-capability'
import { automaticRunAllowed } from '../bot/task-selection'
import { PLAN_ISSUE_CODES, validatePlanItem, type PlanItemDraft } from '../coordinator/plan-validation'
import { previewPlanWithRuntime } from '../coordinator/planner'
import {
  hostRuntimeAdapterCapabilityOptions,
  listRuntimeAdapterObservations,
  recordRuntimeAdapterObservation
} from '../db/runtime-adapter-observations'
import { AdeStore } from '../db/store'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import type { StructuredCliRequest, StructuredCliResult } from '../runtime/cli-runner'
import {
  CODEX_WORKSPACE_ADAPTER_SOURCE,
  computeCodexWorkspaceConfigDigest,
  deriveCodexWorkspaceAdapterHostFacts,
  probeCodexWorkspaceAdapter,
  verifyAndRecordCodexWorkspaceAdapter
} from '../runtime/codex-workspace-adapter-probe'
import { getToolSpec } from '../tools/tool-registry'
import { verifiedCodexObservationInput } from './helpers/runtime-adapter-observation-fixtures'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hc16-runtime-probe-'))
  tempDirs.push(dir)
  return dir
}

function setup() {
  const store = new AdeStore(':memory:')
  const project = store.createProject({ name: 'HC-16 宿主探测', category: '软件' })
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

function workspaceProposal() {
  return {
    summary: '宿主探测后规划工作区',
    items: [{
      key: 'workspace-task',
      title: '受控工作区任务',
      deliverable: '交付文档',
      description: '用受控工作区写一份文档',
      taskType: 'general',
      agentRole: 'coordinator',
      accountTrackId: null,
      skuId: null,
      skills: [],
      estimatedCostUsd: 0,
      requiresHumanConfirm: false,
      humanConfirmNote: null,
      dependsOnKey: null,
      execution: {
        mode: 'agent',
        executorId: 'generic_agent',
        runtimeId: null,
        runtimeMode: 'workspace',
        inputArtifactIds: [],
        expectedOutputs: [{ key: 'delivery', kind: 'document', required: true, acceptanceCriteria: [] }]
      }
    }]
  }
}

function inferenceProposal() {
  const proposal = workspaceProposal()
  return {
    ...proposal,
    items: proposal.items.map((item) => ({
      ...item,
      execution: { ...item.execution, runtimeMode: null }
    }))
  }
}

function respond<T>(req: StructuredCliRequest<T>, data: unknown): StructuredCliResult<T> {
  return {
    data: req.zodSchema.parse(data),
    rawOutput: '',
    modelUsed: 'hc16-probe-fake-model',
    durationMs: 1
  }
}

function capability(store: AdeStore) {
  return workspaceRuntimeCapability('cli_codex', hostRuntimeAdapterCapabilityOptions(store, 'cli_codex'))
}

/** 本机平台在注册表里有没有 verified 记录：有 → 放行；没有 → 即使探测通过也保持 os_mismatch。 */
const HOST_PLATFORM_REGISTERED = VERIFIED_CODEX_WORKSPACE_ADAPTERS.some(
  (record) => record.os === process.platform && record.result === 'verified'
)

/**
 * REL-06：机制用例（通过的探测 → 观测 → 放行）不该取决于跑测试的机器登记了没有。
 * 本机平台有 verified 记录就用真实指纹；没有（例如尚未实测的 linux）就把模拟宿主钉在
 * 主验收平台的记录上，机制照样完整走通。准入跟着注册表走的断言另见
 * 「本机平台的准入跟着注册表走」和规划器集成那条用例。
 */
const SIMULATED_HOST_OS =
  VERIFIED_CODEX_WORKSPACE_ADAPTERS.find((record) => record.os === process.platform)?.os ??
  VERIFIED_CODEX_WORKSPACE_ADAPTER.os

describe('HC-16 host adapter probe facts', () => {
  it('derives adapterVersion/os/configDigest from host constants, platform and the actual isolation argv', () => {
    expect(CODEX_WORKSPACE_ADAPTER_VERSION).toBe(VERIFIED_CODEX_WORKSPACE_ADAPTER.adapterVersion)
    const digest = computeCodexWorkspaceConfigDigest()
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(digest).toBe(VERIFIED_CODEX_WORKSPACE_ADAPTER.configDigest)
    const facts = deriveCodexWorkspaceAdapterHostFacts()
    expect(facts).toMatchObject({
      runtime: VERIFIED_CODEX_WORKSPACE_ADAPTER.runtime,
      adapterVersion: VERIFIED_CODEX_WORKSPACE_ADAPTER.adapterVersion,
      os: process.platform,
      configDigest: digest,
      cliVersion: null,
      cliPath: null
    })
    expect(facts.osRelease.length).toBeGreaterThan(0)
  })

  it('collects CLI version/path as host provenance from the resolved executable after the prompt-input probe passes', async () => {
    const dir = makeTempDir()
    const script = join(dir, 'fake-codex.cjs')
    writeFileSync(script, [
      "const args = process.argv.slice(2);",
      "if (args.includes('--version')) { console.log('codex-cli 9.9.9-fake'); process.exit(0); }",
      "if (args.includes('debug') && args.includes('prompt-input')) {",
      "  console.log(JSON.stringify([{ type: 'message', content: [{ type: 'input_text', text: 'no tools' }] }]));",
      "  process.exit(0);",
      "}",
      "console.error('unexpected arg'); process.exit(2);"
    ].join('\n'))
    const outcome = await probeCodexWorkspaceAdapter({
      commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script },
      workDir: dir
    })
    expect(outcome).toMatchObject({
      ok: true, tools: [], reason: null,
      cliVersion: 'codex-cli 9.9.9-fake',
      cliPath: script
    })
  })
})

describe('HC-16 host verification writes RuntimeAdapterObservation', () => {
  it('records a verified observation after a successful probe and unlocks workspace planning and execution', async () => {
    const { store, project } = setup()
    const dataDir = makeTempDir()
    try {
      const ctx = {
        store,
        projectId: project.id,
        stage: 'proposal' as const,
        scope: { accountIds: null, skuIds: null }
      }
      expect(validatePlanItem(ctx, workspaceDraft()).issues.map((issue) => issue.code))
        .toContain(PLAN_ISSUE_CODES.RUNTIME_UNAVAILABLE)

      const verifiedAt = new Date('2026-12-17T02:00:00.000Z')
      const verification = await verifyAndRecordCodexWorkspaceAdapter(store, {
        probe: async () => ({ ok: true, tools: [], reason: null }),
        hostFacts: { os: SIMULATED_HOST_OS },
        now: () => verifiedAt
      })
      expect(verification.ok).toBe(true)
      expect(verification.result).toBe('verified')
      expect(verification.reason).toBeNull()
      expect(verification.hostFacts.osRelease.length).toBeGreaterThan(0)

      const observations = listRuntimeAdapterObservations(store, 'cli_codex')
      expect(observations).toHaveLength(1)
      expect(observations[0]).toMatchObject({
        runtime: VERIFIED_CODEX_WORKSPACE_ADAPTER.runtime,
        adapterVersion: VERIFIED_CODEX_WORKSPACE_ADAPTER.adapterVersion,
        // 观测的 os 取自宿主事实（deriveCodexWorkspaceAdapterHostFacts），不是固定值；
        // 已登记的平台就是 process.platform，见 SIMULATED_HOST_OS
        os: SIMULATED_HOST_OS,
        configDigest: VERIFIED_CODEX_WORKSPACE_ADAPTER.configDigest,
        verifiedAt: verifiedAt.toISOString(),
        result: 'verified',
        source: CODEX_WORKSPACE_ADAPTER_SOURCE
      })
      expect(capability(store)).toMatchObject({
        supportsWorkspace: true, nativeToolIsolation: 'allowlist', status: 'verified'
      })
      expect(validatePlanItem(ctx, workspaceDraft()).issues).toEqual([])

      const task = store.createTask({
        projectId: project.id,
        title: '受控工作区任务',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: workspaceExecution()
      })
      expect(automaticRunAllowed(store, task)).toBe(true)

      const guardrails = new GuardrailEngine(store, getToolSpec)
      let calls = 0
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => {
          calls += 1
          return respond(req, {
            actions: [
              { action: 'tool', toolId: 'agent_write_delivery', input: { key: 'delivery', body: '宿主探测后写入的交付' } },
              { action: 'finish', summary: '完成' }
            ]
          })
        }
      })
      expect(calls).toBe(1)
      expect(result.run.status).toBe('succeeded')
      expect(result.task.status).toBe('review')

      const audit = store.listAuditLogs(undefined, 50)
        .find((entry) => entry.action === 'runtime.adapter_observation_recorded')
      expect(audit).toBeTruthy()
      expect(JSON.parse(audit!.metadataJson)).toMatchObject({
        result: 'verified',
        source: CODEX_WORKSPACE_ADAPTER_SOURCE,
        configDigest: VERIFIED_CODEX_WORKSPACE_ADAPTER.configDigest
      })
    } finally {
      store.close()
    }
  })

  it('records failed/unverified outcomes with reasons and keeps workspace blocked', async () => {
    const { store, project } = setup()
    try {
      const ctx = {
        store, projectId: project.id, stage: 'proposal' as const,
        scope: { accountIds: null, skuIds: null }
      }
      let verification = await verifyAndRecordCodexWorkspaceAdapter(store, {
        probe: async () => ({
          ok: false, tools: ['function:computer_use'],
          reason: 'Codex 仍暴露未授权的原生工具：function:computer_use'
        })
      })
      expect(verification).toMatchObject({ ok: false, result: 'failed' })
      expect(verification.observation).toMatchObject({ result: 'failed' })
      expect(verification.observation.reason).toContain('computer_use')
      expect(verification.observation.source).toBe(CODEX_WORKSPACE_ADAPTER_SOURCE)
      expect(capability(store)).toMatchObject({ supportsWorkspace: false, status: 'failed' })
      expect(validatePlanItem(ctx, workspaceDraft()).issues.map((issue) => issue.code))
        .toContain(PLAN_ISSUE_CODES.RUNTIME_UNAVAILABLE)
      expect(listRuntimeAdapterObservations(store, 'cli_codex')).toHaveLength(1)

      verification = await verifyAndRecordCodexWorkspaceAdapter(store, {
        probe: async () => ({ ok: true, tools: ['custom:exec'], reason: null })
      })
      expect(verification.result).toBe('failed')
      expect(verification.reason).toContain('custom:exec')
      expect(listRuntimeAdapterObservations(store, 'cli_codex')).toHaveLength(1)

      verification = await verifyAndRecordCodexWorkspaceAdapter(store, {
        probe: async () => { throw new Error('probe crashed') }
      })
      expect(verification.result).toBe('failed')
      expect(verification.reason).toContain('probe crashed')
      expect(capability(store).status).toBe('failed')

      verification = await verifyAndRecordCodexWorkspaceAdapter(store, {
        probe: async () => ({ ok: true, tools: [], reason: null }),
        hostFacts: { configDigest: '' }
      })
      expect(verification.result).toBe('unverified')
      expect(verification.reason).toMatch(/事实不完整|configDigest/)
      expect(verification.observation.result).toBe('unverified')
      expect(capability(store)).toMatchObject({ supportsWorkspace: false, status: 'unverified' })
      expect(validatePlanItem(ctx, workspaceDraft()).issues.map((issue) => issue.code))
        .toContain(PLAN_ISSUE_CODES.RUNTIME_UNAVAILABLE)
    } finally {
      store.close()
    }
  })

  it('replaces the previous observation on version/config changes, and conflicting host rows fail closed until re-probed', async () => {
    const { store, project } = setup()
    try {
      const ctx = {
        store, projectId: project.id, stage: 'proposal' as const,
        scope: { accountIds: null, skuIds: null }
      }
      const success = async () => ({ ok: true, tools: [], reason: null })
      // 探测通过的几次都把模拟宿主钉在已登记的指纹上，只让被测的维度（版本、配置）变化
      const measured = { os: SIMULATED_HOST_OS }
      await verifyAndRecordCodexWorkspaceAdapter(store, { probe: success, hostFacts: measured })
      const first = listRuntimeAdapterObservations(store, 'cli_codex')[0]!
      expect(capability(store).status).toBe('verified')

      const upgraded = await verifyAndRecordCodexWorkspaceAdapter(store, {
        probe: success, hostFacts: { ...measured, adapterVersion: 'codex-host-tools-allowlist/v2' }
      })
      expect(upgraded.result).toBe('verified')
      const afterUpgrade = listRuntimeAdapterObservations(store, 'cli_codex')
      expect(afterUpgrade).toHaveLength(1)
      expect(afterUpgrade[0]!.id).not.toBe(first.id)
      expect(afterUpgrade[0]!.adapterVersion).toBe('codex-host-tools-allowlist/v2')
      expect(capability(store).status).toBe('version_mismatch')
      expect(validatePlanItem(ctx, workspaceDraft()).issues.map((issue) => issue.code))
        .toContain(PLAN_ISSUE_CODES.RUNTIME_UNAVAILABLE)

      await verifyAndRecordCodexWorkspaceAdapter(store, { probe: success, hostFacts: measured })
      expect(capability(store).status).toBe('verified')
      const configChanged = await verifyAndRecordCodexWorkspaceAdapter(store, {
        probe: success, hostFacts: { ...measured, configDigest: 'sha256:changed-config' }
      })
      expect(configChanged.result).toBe('verified')
      const afterConfig = listRuntimeAdapterObservations(store, 'cli_codex')
      expect(afterConfig).toHaveLength(1)
      expect(afterConfig[0]!.configDigest).toBe('sha256:changed-config')
      expect(capability(store).status).toBe('config_mismatch')

      await verifyAndRecordCodexWorkspaceAdapter(store, { probe: success, hostFacts: measured })
      recordRuntimeAdapterObservation(store, verifiedCodexObservationInput({
        configDigest: 'sha256:stale-conflict'
      }))
      expect(listRuntimeAdapterObservations(store, 'cli_codex')).toHaveLength(2)
      expect(capability(store).status).toBe('conflict')
      expect(validatePlanItem(ctx, workspaceDraft()).issues.map((issue) => issue.code))
        .toContain(PLAN_ISSUE_CODES.RUNTIME_UNAVAILABLE)

      await verifyAndRecordCodexWorkspaceAdapter(store, { probe: success, hostFacts: measured })
      const afterReprobe = listRuntimeAdapterObservations(store, 'cli_codex')
      expect(afterReprobe).toHaveLength(1)
      expect(afterReprobe[0]!.result).toBe('verified')
      expect(capability(store).status).toBe('verified')
    } finally {
      store.close()
    }
  })

  it('persists the observation across a database close/reopen', async () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'hc16-probe.sqlite')
    let projectId = ''
    let observationId = ''
    const store = new AdeStore(dbPath)
    try {
      const project = store.createProject({ name: 'HC-16 重启', category: '软件' })
      projectId = project.id
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      await verifyAndRecordCodexWorkspaceAdapter(store, {
        probe: async () => ({ ok: true, tools: [], reason: null }),
        hostFacts: { os: SIMULATED_HOST_OS }
      })
      observationId = listRuntimeAdapterObservations(store, 'cli_codex')[0]!.id ?? ''
    } finally {
      store.close()
    }

    const reopened = new AdeStore(dbPath)
    try {
      const observations = listRuntimeAdapterObservations(reopened, 'cli_codex')
      expect(observations).toHaveLength(1)
      expect(observations[0]).toMatchObject({ id: observationId, result: 'verified' })
      expect(capability(reopened)).toMatchObject({
        supportsWorkspace: true, nativeToolIsolation: 'allowlist', status: 'verified'
      })
      const ctx = {
        store: reopened, projectId, stage: 'proposal' as const,
        scope: { accountIds: null, skuIds: null }
      }
      expect(validatePlanItem(ctx, workspaceDraft()).issues).toEqual([])
    } finally {
      reopened.close()
    }
  })

  it('本机平台的准入跟着注册表走：登记过的平台放行，没登记的平台即使探测通过也保持 os_mismatch', async () => {
    const { store, project } = setup()
    try {
      // 不钉宿主事实：观测的 os 就是本机真实平台
      const verification = await verifyAndRecordCodexWorkspaceAdapter(store, {
        probe: async () => ({ ok: true, tools: [], reason: null })
      })
      // 探测通过只说明本次隔离生效，与平台是否登记无关
      expect(verification).toMatchObject({ ok: true, result: 'verified' })
      expect(verification.observation.os).toBe(process.platform)
      expect(capability(store)).toMatchObject(HOST_PLATFORM_REGISTERED
        ? { supportsWorkspace: true, nativeToolIsolation: 'allowlist', status: 'verified' }
        : { supportsWorkspace: false, status: 'os_mismatch' })
      const workspaceIssues = validatePlanItem(
        { store, projectId: project.id, stage: 'proposal', scope: { accountIds: null, skuIds: null } },
        workspaceDraft()
      ).issues.filter((issue) => issue.code === PLAN_ISSUE_CODES.RUNTIME_UNAVAILABLE)
      expect(workspaceIssues).toHaveLength(HOST_PLATFORM_REGISTERED ? 0 : 1)
    } finally {
      store.close()
    }
  })
})

describe('HC-16 planner probe integration', () => {
  it('runs the injected probe before validation, records the observation, and admits the workspace preview only on a registered platform', async () => {
    const { store, project } = setup()
    const dataDir = makeTempDir()
    try {
      const prompts: string[] = []
      let probes = 0
      // 规划器内部按真实宿主事实落观测，没有接缝：第一次都提交 workspace 提案；本机平台没有
      // verified 记录时它过不了校验，第二次按修复提示退回 inference。结论跟着注册表走
      const runner = async (req: StructuredCliRequest<unknown>) => {
        prompts.push(req.prompt)
        return respond(req, prompts.length > 1 ? inferenceProposal() : workspaceProposal())
      }
      const preview = await previewPlanWithRuntime(
        store, [], project.id, '写一份受控工作区交付', undefined, dataDir,
        runner as never, undefined,
        async () => { probes += 1; return { ok: true, tools: [], reason: null } }
      )
      // 探测先于校验执行并落库，与本机平台是否登记无关
      expect(probes).toBe(1)
      expect(preview.items[0]!.execution?.runtimeMode).toBe(HOST_PLATFORM_REGISTERED ? 'workspace' : undefined)
      expect(listRuntimeAdapterObservations(store, 'cli_codex')).toHaveLength(1)
      expect(capability(store).status).toBe(HOST_PLATFORM_REGISTERED ? 'verified' : 'os_mismatch')
      expect(prompts[0]).toContain('Runtime 观测说明')
      expect(prompts[0]).toContain('observation_missing')

      let secondPrompt = ''
      await previewPlanWithRuntime(
        store, [], project.id, '再写一份受控工作区交付', undefined, dataDir,
        (async (req: StructuredCliRequest<unknown>) => {
          secondPrompt = req.prompt
          return respond(req, HOST_PLATFORM_REGISTERED ? workspaceProposal() : inferenceProposal())
        }) as never
      )
      const runtimeLine = secondPrompt.split('\n')
        .find((line) => line.startsWith('当前角色生效的 Runtime：'))!
      const runtimeStates = JSON.parse(runtimeLine.slice('当前角色生效的 Runtime：'.length)) as Array<{
        workspace: { supportsWorkspace: boolean; status: string }
      }>
      // 提示里的 Runtime 状态取自已落库的观测，结论与注册表一致
      expect(runtimeStates[0]!.workspace).toMatchObject(HOST_PLATFORM_REGISTERED
        ? { supportsWorkspace: true, status: 'verified' }
        : { supportsWorkspace: false, status: 'os_mismatch' })
    } finally {
      store.close()
    }
  })

  it('records failed when the injected probe exposes tools, blocks workspace validation, and allows the inference repair', async () => {
    const { store, project } = setup()
    const dataDir = makeTempDir()
    try {
      let calls = 0
      let probes = 0
      const prompts: string[] = []
      const runner = async (req: StructuredCliRequest<unknown>) => {
        prompts.push(req.prompt)
        calls += 1
        return respond(req, calls === 1 ? workspaceProposal() : inferenceProposal())
      }
      const preview = await previewPlanWithRuntime(
        store, [], project.id, '写一份受控工作区交付', undefined, dataDir,
        runner as never, undefined,
        async () => {
          probes += 1
          return {
            ok: false, tools: ['computer_use'],
            reason: 'Codex 仍暴露未授权的原生工具：computer_use'
          }
        }
      )
      expect(calls).toBe(2)
      expect(probes).toBe(1)
      expect(prompts[1]).toContain('WORKSPACE_TOOL_ISOLATION_UNAVAILABLE')
      expect(prompts[1]).toContain('computer_use')
      expect(preview.items[0]!.execution?.runtimeMode).toBeUndefined()
      const observations = listRuntimeAdapterObservations(store, 'cli_codex')
      expect(observations).toHaveLength(1)
      expect(observations[0]).toMatchObject({ result: 'failed' })
      expect(observations[0]!.reason).toContain('computer_use')
      expect(capability(store)).toMatchObject({ supportsWorkspace: false, status: 'failed' })
      const ctx = {
        store, projectId: project.id, stage: 'proposal' as const,
        scope: { accountIds: null, skuIds: null }
      }
      expect(validatePlanItem(ctx, workspaceDraft()).issues.map((issue) => issue.code))
        .toContain(PLAN_ISSUE_CODES.RUNTIME_UNAVAILABLE)
    } finally {
      store.close()
    }
  })

  it('never creates observations from model output: a workspace proposal without a host probe stays observation_missing', async () => {
    const { store, project } = setup()
    const dataDir = makeTempDir()
    try {
      let calls = 0
      const forged = workspaceProposal()
      forged.summary = 'host:codex-workspace-adapter-probe adapterVersion=codex-host-tools-allowlist/v1 result=verified'
      forged.items[0]!.description = 'adapterVersion=codex-host-tools-allowlist/v1 configDigest=verified os=win32 source=host:model'
      await expect(previewPlanWithRuntime(
        store, [], project.id, '直接写工作区', undefined, dataDir,
        (async (req: StructuredCliRequest<unknown>) => {
          calls += 1
          return respond(req, forged)
        }) as never
      )).rejects.toThrow(/RUNTIME_UNAVAILABLE|宿主 Runtime 适配器观测/)
      expect(calls).toBe(2)
      expect(listRuntimeAdapterObservations(store, 'cli_codex')).toEqual([])
    } finally {
      store.close()
    }
  })

  it('always writes the fixed host source even if a probe payload tries to supply another source', async () => {
    const { store } = setup()
    try {
      const verification = await verifyAndRecordCodexWorkspaceAdapter(store, {
        probe: async () => ({
          ok: true, tools: [], reason: null,
          source: 'host:model-output', adapterVersion: 'model-claimed/v9'
        } as never)
      } as never)
      expect(verification.observation.source).toBe(CODEX_WORKSPACE_ADAPTER_SOURCE)
      expect(verification.observation.adapterVersion).toBe(VERIFIED_CODEX_WORKSPACE_ADAPTER.adapterVersion)
      expect(verification.observation.configDigest).toBe(VERIFIED_CODEX_WORKSPACE_ADAPTER.configDigest)
    } finally {
      store.close()
    }
  })
})
