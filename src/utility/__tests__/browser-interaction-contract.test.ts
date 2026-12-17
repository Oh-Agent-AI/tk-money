import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { TaskExecution } from '../../shared/contracts'
import {
  BROWSER_INTERACTION_CAPABILITIES,
  RESEARCH_BROWSER_CAPABILITIES,
  normalizeBrowserInteractionTestOrigins
} from '../../shared/browser-harness'
import {
  authorizeWorkspaceTask,
  workspaceOperationsForContract
} from '../../shared/workspace-task-authorization'
import { genericDocumentExecution, parseProposedExecution, parseTaskExecution } from '../../shared/execution'
import { resolveWorkspaceTools } from '../executor/workspace-tools'
import { buildPlanPreviewFromManagerProposal } from '../coordinator/manager-plan-preview'
import { confirmPlan } from '../coordinator/planner'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { runTaskExecutor } from '../executor/task-executor'
import type { runStructuredCli } from '../runtime/cli-runner'
import { setBrowserMainRpcTransportForTest } from '../browser/browser-client'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'

const LOCAL_ORIGIN = 'http://127.0.0.1:41235'
let tempDir = ''
const originalFlag = process.env.ADE_BROWSER_RESEARCH_ALLOW_PRIVATE

afterEach(() => {
  setBrowserMainRpcTransportForTest(null)
  if (originalFlag === undefined) delete process.env.ADE_BROWSER_RESEARCH_ALLOW_PRIVATE
  else process.env.ADE_BROWSER_RESEARCH_ALLOW_PRIVATE = originalFlag
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = ''
})

function interactionExecution(): TaskExecution {
  return {
    ...genericDocumentExecution(),
    runtimeMode: 'workspace',
    browserResearch: { allowedOrigins: [LOCAL_ORIGIN], allowInteractionTest: true }
  }
}

function setupTask(store: AdeStore, guardrails: GuardrailEngine) {
  const project = store.createProject({ name: '本地浏览器交互测试', category: '软件' })
  store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex' })
  seedVerifiedCodexObservation(store)
  const item = {
    key: 'research',
    title: '完成本地测试页交互并写报告',
    description: '仅在本地自建测试页验证点击，不对外写入。',
    deliverable: '交互测试报告',
    taskType: 'research' as const,
    agentRole: 'research' as const,
    execution: interactionExecution(),
    accountTrackId: null, accountName: null, accountStage: null, skuId: null, skuCode: null,
    skills: [], estimatedCostUsd: 0, requiresHumanConfirm: false, humanConfirmNote: null,
    dependsOnKey: null, executorSupported: true
  }
  const preview = buildPlanPreviewFromManagerProposal({
    store,
    projectId: project.id,
    proposal: { summary: item.title, items: [item] },
    prompt: '运行本地自建测试页的交互测试'
  })
  const [task] = confirmPlan(store, { projectId: project.id, previewToken: preview.previewToken }).createdTasks
  return { project, task, guardrails }
}

describe('local browser interaction test contract', () => {
  it('accepts loopback origins only with the explicit flag and preserves legacy read-only parses unchanged', () => {
    const parsed = parseTaskExecution(interactionExecution())
    expect('execution' in parsed && parsed.execution.browserResearch).toEqual({
      allowedOrigins: [LOCAL_ORIGIN], allowInteractionTest: true
    })
    const privateWithoutFlag: TaskExecution = {
      ...genericDocumentExecution(),
      runtimeMode: 'workspace',
      browserResearch: { allowedOrigins: [LOCAL_ORIGIN] }
    }
    expect(parseTaskExecution(privateWithoutFlag)).toHaveProperty('error')
    const publicWithFlag: TaskExecution = {
      ...genericDocumentExecution(),
      runtimeMode: 'workspace',
      browserResearch: { allowedOrigins: ['https://example.com'], allowInteractionTest: true }
    }
    expect(parseTaskExecution(publicWithFlag)).toHaveProperty('error')
    expect(normalizeBrowserInteractionTestOrigins([LOCAL_ORIGIN]).origins).toEqual([LOCAL_ORIGIN])

    const raw = {
      mode: 'agent', executorId: 'generic_agent', runtimeMode: 'workspace',
      inputArtifactIds: [], expectedOutputs: genericDocumentExecution().expectedOutputs,
      browserResearch: { allowedOrigins: [LOCAL_ORIGIN], allowInteractionTest: true }
    }
    const proposed = parseProposedExecution(raw, { skillIds: [] })
    expect('error' in proposed).toBe(false)
    if ('error' in proposed) return
    expect(proposed.execution.browserResearch).toEqual({
      allowedOrigins: [LOCAL_ORIGIN], allowInteractionTest: true
    })
  })

  it('requires both the contract flag and all host capabilities before exposing interaction tools', () => {
    const execution = interactionExecution()
    const interactionCapabilities = [...RESEARCH_BROWSER_CAPABILITIES, ...BROWSER_INTERACTION_CAPABILITIES]
    const granted = authorizeWorkspaceTask({
      projectId: 'p', taskId: 't', runId: 'r', workspaceRoot: 'C:/tmp/workspace', execution,
      outputs: execution.expectedOutputs,
      browserGrant: { grantId: 'g', allowedOrigins: [LOCAL_ORIGIN], allowedCapabilities: interactionCapabilities }
    })
    expect(granted.ok).toBe(true)
    if (!granted.ok) return
    expect(granted.authorization.operations).toEqual(expect.arrayContaining(['browser_click', 'browser_fill', 'browser_wait']))
    expect(granted.authorization.browserGrant).toMatchObject({
      allowedOrigins: [LOCAL_ORIGIN],
      allowedCapabilities: interactionCapabilities
    })
    const tools = resolveWorkspaceTools({
      runtimeId: 'cli_codex', agentRole: 'research', outputs: execution.expectedOutputs, inputs: [],
      browserAvailable: true, browserInteractionAvailable: true, authorization: granted.authorization
    }).map((tool) => tool.id)
    expect(tools).toEqual(expect.arrayContaining(['browser_click', 'browser_fill', 'browser_wait']))
    expect(getToolSpec('browser_click')?.riskLevel).toBe('write')

    const readOnlyGrant = authorizeWorkspaceTask({
      projectId: 'p', taskId: 't', runId: 'r', workspaceRoot: 'C:/tmp/workspace', execution,
      outputs: execution.expectedOutputs,
      browserGrant: { grantId: 'g', allowedOrigins: [LOCAL_ORIGIN], allowedCapabilities: [...RESEARCH_BROWSER_CAPABILITIES] }
    })
    expect(readOnlyGrant.ok).toBe(true)
    if (!readOnlyGrant.ok) return
    expect(readOnlyGrant.authorization.operations).not.toContain('browser_click')
    expect(workspaceOperationsForContract({ outputs: execution.expectedOutputs, browserAvailable: true }))
      .not.toContain('browser_click')
    expect(resolveWorkspaceTools({
      runtimeId: 'cli_codex', agentRole: 'research', outputs: execution.expectedOutputs, inputs: [],
      browserAvailable: true, browserInteractionAvailable: false, authorization: readOnlyGrant.authorization
    }).map((tool) => tool.id)).not.toContain('browser_click')
  })

  it('blocks the plan unless the host test switch is explicitly enabled', () => {
    delete process.env.ADE_BROWSER_RESEARCH_ALLOW_PRIVATE
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '未开启开关的项目', category: '软件' })
      store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex' })
      seedVerifiedCodexObservation(store)
      const item = {
        key: 'research', title: '本地交互', description: 'x', deliverable: 'report',
        taskType: 'research' as const, agentRole: 'research' as const,
        execution: interactionExecution(), accountTrackId: null, accountName: null, accountStage: null,
        skuId: null, skuCode: null, skills: [], estimatedCostUsd: 0, requiresHumanConfirm: false,
        humanConfirmNote: null, dependsOnKey: null, executorSupported: true
      }
      expect(() => buildPlanPreviewFromManagerProposal({
        store, projectId: project.id, proposal: { summary: item.title, items: [item] }, prompt: '运行本地交互测试'
      })).toThrow('BROWSER_INTERACTION_TEST_NOT_ENABLED')
    } finally {
      store.close()
    }
  })

  it('exposes the three interaction tools through a real workspace loop only for the host-test Grant', async () => {
    process.env.ADE_BROWSER_RESEARCH_ALLOW_PRIVATE = '1'
    tempDir = mkdtempSync(join(tmpdir(), 'ade-browser-interaction-'))
    const store = new AdeStore(':memory:')
    try {
      const guardrails = new GuardrailEngine(store, getToolSpec)
      const { project, task } = setupTask(store, guardrails)
      expect(task.execution?.browserResearch?.allowInteractionTest).toBe(true)
      const rpcCalls: Array<{ method: string; params: any }> = []
      const responses = [
        { actions: [{ action: 'tool', toolId: 'browser_open', input: {} }] },
        { actions: [{ action: 'tool', toolId: 'browser_navigate', input: { leaseId: 'ble_1', url: `${LOCAL_ORIGIN}/test` } }] },
        { actions: [{ action: 'tool', toolId: 'browser_snapshot', input: { leaseId: 'ble_1' } }] },
        { actions: [{ action: 'tool', toolId: 'browser_click', input: { leaseId: 'ble_1', ref: 'bref_1', expectedRevision: 'rev-1' } }] },
        { actions: [{ action: 'tool', toolId: 'agent_write_delivery', input: { key: 'delivery', body: 'Local browser interaction verified via browser_click.' } }] },
        { actions: [{ action: 'finish', summary: '已完成本地浏览器交互报告' }] }
      ]
      let turn = 0
      const prompts: string[] = []
      const runner = (async (req: any) => {
        prompts.push(req.prompt)
        const step = responses[turn++]
        if (!step) throw new Error('unexpected model call')
        return { data: req.zodSchema.parse(step), rawOutput: '', modelUsed: 'fake-browser-model', durationMs: 1 }
      }) as unknown as typeof runStructuredCli

      setBrowserMainRpcTransportForTest(async (method, params: any) => {
        rpcCalls.push({ method, params })
        if (method === 'browser.harness.createGrant') {
          return {
            id: 'bgr_test_1', kind: 'research', projectId: params.projectId, taskId: params.taskId,
            runId: params.runId, sessionId: 'brs_test_1', allowedOrigins: params.allowedOrigins,
            allowedCapabilities: params.allowedCapabilities,
            expiresAt: new Date(Date.now() + 60_000).toISOString(), policyVersion: 'browser-harness-v0.1'
          }
        }
        if (method === 'browser.harness.tool') {
          const { tool, args } = params
          if (tool === 'browser_open') return { ok: true, result: { lease: { leaseId: 'ble_1', grantId: 'bgr_test_1', sessionId: 'brs_test_1', state: 'active' } } }
          if (tool === 'browser_navigate') return { ok: true, result: { receipt: { requestId: 'bnav_1', sessionId: 'brs_test_1', leaseId: 'ble_1', status: 'loaded', requestedUrl: args.url, finalUrl: args.url, pageRevision: 'rev-1', capturedAt: new Date().toISOString() } } }
          if (tool === 'browser_snapshot') return { ok: true, result: { snapshot: { leaseId: 'ble_1', sessionId: 'brs_test_1', pageRevision: 'rev-1', url: args.url ?? `${LOCAL_ORIGIN}/test`, title: 'Test', capturedAt: new Date().toISOString(), text: 'Test page', offset: 0, totalChars: 9, nextOffset: null, truncated: false, links: [], headings: [], source: 'host_dom', semantic: { pageRevision: 'rev-1', url: `${LOCAL_ORIGIN}/test`, title: 'Test', ariaTree: '- button "Run"', elements: [{ ref: 'bref_1', role: 'button', name: 'Run' }], truncated: false, iframesOmitted: 0, source: 'zcode_playwright_aria' } } } }
          if (tool === 'browser_click') {
            expect(args).toEqual({ leaseId: 'ble_1', ref: 'bref_1', expectedRevision: 'rev-1' })
            return { ok: true, result: { receipt: { operationId: 'bact_1', kind: 'click', status: 'applied', beforeRevision: 'rev-1', afterRevision: 'rev-2', targetRef: 'bref_1', errorCode: undefined } } }
          }
          return { ok: false, code: 'UNEXPECTED_TOOL', message: String(tool) }
        }
        if (method === 'browser.harness.revokeGrant') return { grantId: params.grantId, revoked: true, releasedLeases: 1 }
        throw new Error('unexpected RPC ' + method)
      })

      const result = await runTaskExecutor({ store, guardrails, dataDir: tempDir, taskId: task.id, cliRunnerOverride: runner })
      expect(result.run.status).toBe('succeeded')
      expect(turn).toBe(6)
      expect(prompts[0]).toContain('browser_click（write')
      expect(prompts[0]).toContain('browser_fill（write')
      const create = rpcCalls.find((call) => call.method === 'browser.harness.createGrant')!
      expect(create.params.allowedCapabilities).toEqual(expect.arrayContaining(['click', 'fill', 'wait']))
      const toolNames = rpcCalls.filter((call) => call.method === 'browser.harness.tool').map((call) => call.params.tool)
      expect(toolNames).toContain('browser_click')
      const actions = store.listAuditLogs(project.id).filter((entry) => entry.action === 'runtime.workspace_tool')
      expect(actions.some((entry) => entry.metadataJson.includes('browser_click'))).toBe(true)
      const asset = store.getAsset(result.task.targetArtifactId!)!
      expect(readFileSync(asset.filePath, 'utf8')).toContain('browser_click')
    } finally {
      store.close()
    }
  })
})
