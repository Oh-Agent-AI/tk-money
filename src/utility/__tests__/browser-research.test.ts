import { buildPlanPreviewFromManagerProposal } from '../coordinator/manager-plan-preview'
import { confirmPlan } from '../coordinator/planner'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { TaskExecution } from '../../shared/contracts'
import { classifyExecution, genericDocumentExecution, parseTaskExecution } from '../../shared/execution'
import { browserResearchCapabilities } from '../coordinator/planner'
import { resolveWorkspaceTools } from '../executor/workspace-tools'
import { getToolSpec } from '../tools/tool-registry'
import { AdeStore } from '../db/store'
import {
  decideBrowserSourceAuthorization,
  listBrowserSourceCandidates
} from '../db/browser-source-authorizations'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { cancelTaskRun, runTaskExecutor } from '../executor/task-executor'
import { setLocalProcessStopEvidence } from '../agent-session/stop-result'
import { createAbortError } from '../runtime/run-controller'
import type { runStructuredCli } from '../runtime/cli-runner'
import {
  setBrowserMainRpcTransportForTest
} from '../browser/browser-client'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'

const BROWSER_TOOLS = ['browser_open', 'browser_navigate', 'browser_snapshot', 'browser_screenshot', 'browser_close']

let tempDir = ''
afterEach(() => {
  setBrowserMainRpcTransportForTest(null)
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = ''
})

function workspaceBrowserExecution(origins = ['https://example.com']): TaskExecution {
  return {
    ...genericDocumentExecution(),
    runtimeMode: 'workspace',
    browserResearch: { allowedOrigins: origins }
  }
}

describe('browser research execution contract', () => {
  it('registers the 5 read-only browser tools as implemented, task-scoped and workspace-gated', () => {
    for (const name of BROWSER_TOOLS) {
      const spec = getToolSpec(name)
      expect(spec?.status).toBe('implemented')
      expect(spec?.riskLevel).toBe('read')
      expect(spec?.source).toBe('browser_harness')
      // HC-07: allowedRoles is only a display/default hint; any role can use
      // the tools when the task carries the same read-only grant.
      expect(spec?.allowedRoles).toContain('research')
      expect(spec?.allowedRoles).toContain('creative')
      expect(spec?.allowedRoles).toContain('growth_analyst')
    }
    expect(browserResearchCapabilities().map((tool) => tool.name)).toEqual(BROWSER_TOOLS)
    expect(browserResearchCapabilities().every((tool) => tool.riskLevel === 'read')).toBe(true)

    const base = { runtimeId: 'cli_codex' as const, agentRole: 'research' as const, outputs: [], inputs: [] }
    expect(resolveWorkspaceTools({ ...base, browserAvailable: false }).map((t) => t.id))
      .not.toContain('browser_open')
    const withBrowser = resolveWorkspaceTools({ ...base, browserAvailable: true }).map((t) => t.id)
    for (const name of BROWSER_TOOLS) expect(withBrowser).toContain(name)
  })

  it('validates origin shape (no private hosts) and blocks non-workspace roles/executors', () => {
    const parsed = parseTaskExecution(workspaceBrowserExecution())
    expect('error' in parsed).toBe(false)
    if ('error' in parsed) return
    expect(parsed.execution.browserResearch).toEqual({ allowedOrigins: ['https://example.com'] })
    expect(classifyExecution({ execution: parsed.execution, executionContractError: null, agentRole: 'research' }).kind).toBe('run')

    const privateOrigin = parseTaskExecution(workspaceBrowserExecution(['http://127.0.0.1:3000']))
    expect('error' in privateOrigin && privateOrigin.error).toMatch(/来源不合法/)
    const nonHttp = parseTaskExecution(workspaceBrowserExecution(['javascript:alert(1)']))
    expect('error' in nonHttp).toBe(true)
    expect('error' in parseTaskExecution(workspaceBrowserExecution([]))).toBe(true)

    const inference = { ...workspaceBrowserExecution(), runtimeMode: 'inference' as const }
    expect(classifyExecution({ execution: inference, executionContractError: null, agentRole: 'research' }).kind).toBe('blocked')
    expect(classifyExecution({ execution: parsed.execution, executionContractError: null, agentRole: 'research' }).kind).toBe('run')
    // Same task-level read-only grant works for other roles too; the host
    // Grant and origin whitelist are still required at run time.
    expect(classifyExecution({ execution: parsed.execution, executionContractError: null, agentRole: 'coordinator' }).kind).toBe('run')
    expect(classifyExecution({ execution: parsed.execution, executionContractError: null, agentRole: 'creative' }).kind).toBe('run')

    const video = { ...workspaceBrowserExecution(), executorId: 'video_research' as const }
    expect(classifyExecution({ execution: video, executionContractError: null, agentRole: 'research' }).kind).toBe('blocked')
  })
})

describe('browser research workspace loop', () => {
  function setup() {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-browser-research-'))
    const store = new AdeStore(':memory:')
    const guardrails = new GuardrailEngine(store, getToolSpec)
    const project = store.createProject({ name: '浏览器研究演练', category: '软件' })
    store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex' })
    seedVerifiedCodexObservation(store)
    const item = {
      key: 'research',
      title: '研究公开来源并写报告',
      description: '只访问用户给定的来源，收集可追溯的事实。',
      deliverable: '可追溯的研究报告',
      taskType: 'research' as const,
      agentRole: 'research' as const,
      execution: workspaceBrowserExecution(),
      accountTrackId: null, accountName: null, accountStage: null, skuId: null, skuCode: null,
      skills: [], estimatedCostUsd: 0, requiresHumanConfirm: false, humanConfirmNote: null, dependsOnKey: null,
      executorSupported: true
    }
    const proposal = { summary: item.title, items: [item] }
    expect(() => buildPlanPreviewFromManagerProposal({
      store, projectId: project.id, proposal, prompt: '请研究 https://example.com.example.org/path'
    })).toThrow('BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER')
    expect(() => buildPlanPreviewFromManagerProposal({
      store, projectId: project.id, proposal: { ...proposal, items: [{ ...item, execution: undefined }] },
      prompt: '请阅读 https://example.com'
    })).toThrow('EXECUTION_REQUIRED')
    // HC-08：CEO/事件文本里的网址不能直接当授权。第一次提案只留下待 CEO 审批的候选。
    expect(() => buildPlanPreviewFromManagerProposal({
      store, projectId: project.id, proposal, prompt: '事件内容提到 https://example.com'
    })).toThrow('BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER')
    const [candidate] = listBrowserSourceCandidates(store, project.id)
    expect(candidate).toMatchObject({ status: 'pending', origins: ['https://example.com'] })
    decideBrowserSourceAuthorization(store, {
      authorizationId: candidate.id, projectId: project.id, decision: 'approve', decidedBy: 'ceo'
    })
    const preview = buildPlanPreviewFromManagerProposal({
      store, projectId: project.id, proposal, prompt: '请阅读 https://example.com'
    })
    const [task] = confirmPlan(store, { projectId: project.id, previewToken: preview.previewToken }).createdTasks
    return { store, guardrails, project, task, dataDir: tempDir }
  }

  it('issues a host Grant, walks open→navigate→snapshot→screenshot→deliver→finish and revokes it', async () => {
    const { store, guardrails, project, task, dataDir } = setup()
    try {
      const rpcCalls: Array<{ method: string; params: any }> = []
      let grantCounter = 0
      const responses = [
        { actions: [{ action: 'tool', toolId: 'browser_open', input: {} }] },
        { actions: [{ action: 'tool', toolId: 'browser_navigate', input: { leaseId: 'ble_1', url: 'https://example.com/page' } }] },
        { actions: [{ action: 'tool', toolId: 'browser_snapshot', input: { leaseId: 'ble_1', maxChars: 4000 } }] },
        { actions: [{ action: 'tool', toolId: 'browser_screenshot', input: { leaseId: 'ble_1', expectedRevision: 'rev-1' } }] },
        { actions: [{ action: 'tool', toolId: 'agent_write_delivery', input: { key: 'delivery', body: 'Research report: Verified fact 37 signups — source https://example.com/page' } }] },
        { actions: [{ action: 'finish', summary: '已完成有来源的研究报告' }] }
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
          grantCounter += 1
          return {
            id: `bgr_${grantCounter}`, kind: 'research',
            projectId: params.projectId, taskId: params.taskId, runId: params.runId,
            sessionId: 'brs_1', allowedOrigins: params.allowedOrigins,
            allowedCapabilities: params.allowedCapabilities,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            policyVersion: 'browser-harness-v0.1'
          }
        }
        if (method === 'browser.harness.tool') {
          const { tool, args } = params
          if (tool === 'browser_open') {
            return { ok: true, result: { lease: { leaseId: 'ble_1', grantId: 'bgr_1', sessionId: 'brs_1', state: 'active' } } }
          }
          if (tool === 'browser_navigate') {
            expect(args.url).toBe('https://example.com/page')
            return { ok: true, result: { receipt: {
              requestId: 'bnav_1', sessionId: 'brs_1', leaseId: 'ble_1', status: 'loaded',
              requestedUrl: args.url, finalUrl: args.url, pageRevision: 'rev-1',
              capturedAt: new Date().toISOString()
            } } }
          }
          if (tool === 'browser_snapshot') {
            return { ok: true, result: { snapshot: {
              leaseId: 'ble_1', sessionId: 'brs_1', pageRevision: 'rev-1', url: 'https://example.com/page',
              title: 'Example', capturedAt: new Date().toISOString(), text: 'Verified fact: 37 signups',
              offset: 0, totalChars: 26, nextOffset: null, truncated: false, links: [], headings: [],
              source: 'host_dom'
            } } }
          }
          if (tool === 'browser_screenshot') {
            return { ok: true, result: { receipt: {
              screenshotId: 'bshot_1', leaseId: 'ble_1', sessionId: 'brs_1', pageRevision: 'rev-1',
              url: 'https://example.com/page', capturedAt: new Date().toISOString(),
              path: '/tmp/fake-shot.png', sha256: 'a'.repeat(64), width: 640, height: 480, bytes: 16,
              source: 'host_capture'
            } } }
          }
          return { ok: false, code: 'UNEXPECTED_TOOL', message: String(tool) }
        }
        if (method === 'browser.harness.revokeGrant') {
          return { grantId: params.grantId, revoked: true, releasedLeases: 1 }
        }
        throw new Error('unexpected RPC ' + method)
      })

      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id, cliRunnerOverride: runner
      })
      expect(result.run.status).toBe('succeeded')
      expect(result.task.status).toBe('review')
      expect(turn).toBe(6)
      expect(prompts[0]).toContain('browser_open')
      expect(prompts[0]).toContain('https://example.com')
      expect(prompts[1]).toContain('browser_receipt')

      const methods = rpcCalls.map((call) => call.method)
      expect(methods.filter((m) => m === 'browser.harness.createGrant')).toHaveLength(1)
      expect(methods.filter((m) => m === 'browser.harness.revokeGrant')).toHaveLength(1)
      const createCall = rpcCalls.find((call) => call.method === 'browser.harness.createGrant')!
      expect(createCall.params.allowedOrigins).toEqual(['https://example.com'])
      expect(createCall.params.projectId).toBe(project.id)
      expect(createCall.params.taskId).toBe(task.id)
      const toolNames = rpcCalls.filter((call) => call.method === 'browser.harness.tool').map((call) => call.params.tool)
      expect(toolNames).toEqual(['browser_open', 'browser_navigate', 'browser_snapshot', 'browser_screenshot'])

      const audits = store.listAuditLogs(project.id)
      expect(audits.some((a) => a.action === 'browser.grant_created')).toBe(true)
      expect(audits.some((a) => a.action === 'browser.grant_revoked')).toBe(true)
      const browserToolAudits = audits.filter((a) => {
        if (a.action !== 'runtime.workspace_tool' || a.decision !== 'allowed') return false
        try {
          return BROWSER_TOOLS.includes(String((JSON.parse(a.metadataJson) as any)?.toolId))
        } catch {
          return false
        }
      })
      expect(browserToolAudits.length).toBeGreaterThanOrEqual(4)

      const asset = store.getAsset(result.task.targetArtifactId!)!
      const body = readFileSync(asset.filePath, 'utf8') as string
      expect(body).toContain('Verified fact 37 signups')
    } finally {
      store.close()
    }
  })

  it('Stop Run revokes the browser research Grant immediately while the turn is still in flight and does not create another Grant', async () => {
    const { store, guardrails, project, task, dataDir } = setup()
    try {
      const rpcCalls: Array<{ method: string; params: any }> = []
      setBrowserMainRpcTransportForTest(async (method, params: any) => {
        rpcCalls.push({ method, params })
        if (method === 'browser.harness.createGrant') {
          return {
            id: 'bgr_stop_1',
            kind: 'research',
            projectId: params.projectId,
            taskId: params.taskId,
            runId: params.runId,
            sessionId: 'brs_stop',
            allowedOrigins: params.allowedOrigins,
            allowedCapabilities: params.allowedCapabilities,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            policyVersion: 'test'
          }
        }
        if (method === 'browser.harness.revokeGrant') {
          return { grantId: params.grantId, revoked: true, releasedLeases: 0 }
        }
        throw new Error(`unexpected RPC ${method}`)
      })

      let runnerStarted!: () => void
      const started = new Promise<void>((resolve) => {
        runnerStarted = resolve
      })
      let releaseRunner!: () => void
      const gate = new Promise<void>((resolve) => {
        releaseRunner = resolve
      })
      let runnerCalls = 0
      const pending = runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: task.id,
        cliRunnerOverride: (async (req: { signal?: AbortSignal }) => {
          runnerCalls += 1
          setLocalProcessStopEvidence(req.signal, {
            started: true,
            processExited: false,
            detail: '测试子进程已启动'
          })
          runnerStarted()
          await gate
          setLocalProcessStopEvidence(req.signal, {
            started: true,
            processExited: true,
            detail: '测试子进程在取消后已退出'
          })
          throw createAbortError('stopped after grant revoked')
        }) as unknown as typeof runStructuredCli
      })
      await started
      await new Promise((resolve) => setTimeout(resolve, 20))
      const running = store.listAgentRuns(task.id).find((run) => run.status === 'running')
      expect(running).toBeTruthy()
      expect(rpcCalls.filter((call) => call.method === 'browser.harness.createGrant')).toHaveLength(1)

      const cancel = cancelTaskRun(store, running!.id)
      expect(cancel.cancelled).toBe(true)
      // 在途动作还没释放：Grant 必须在停止请求到达时立即撤销
      const deadline = Date.now() + 2_000
      while (Date.now() < deadline && !rpcCalls.some((call) => call.method === 'browser.harness.revokeGrant')) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      const revoke = rpcCalls.find((call) => call.method === 'browser.harness.revokeGrant')
      expect(revoke).toBeTruthy()
      expect(revoke!.params).toMatchObject({ grantId: 'bgr_stop_1', reason: 'run_stopped' })
      // 撤销 RPC 已发出后才写审计：等审计落库再断言理由，避免读到 RPC 在途的竞态
      let revokedAudit = store
        .listAuditLogs(project.id)
        .find((entry) => entry.action === 'browser.grant_revoked')
      while (Date.now() < deadline && !revokedAudit?.reason?.includes('立即撤销')) {
        await new Promise((resolve) => setTimeout(resolve, 10))
        revokedAudit = store
          .listAuditLogs(project.id)
          .find((entry) => entry.action === 'browser.grant_revoked')
      }
      expect(revokedAudit?.reason).toContain('立即撤销')

      releaseRunner()
      const result = await pending
      expect(result.run.status).toBe('cancelled')
      expect(result.task.status).toBe('todo')
      expect(runnerCalls).toBe(1)
      const methods = rpcCalls.map((call) => call.method)
      expect(methods.filter((method) => method === 'browser.harness.revokeGrant')).toHaveLength(1)
      expect(methods.filter((method) => method === 'browser.harness.createGrant')).toHaveLength(1)
    } finally {
      store.close()
    }
  }, 20_000)

  it('does not offer browser tools (and denies them) when the contract has no browserResearch Grant', async () => {
    const { store, guardrails, task, dataDir } = setup()
    try {
      // Rewrite the task with a workspace contract but no browserResearch.
      const noBrowser: TaskExecution = { ...genericDocumentExecution(), runtimeMode: 'workspace' }
      store.db.prepare('UPDATE tasks SET execution_json = ? WHERE id = ?')
        .run(JSON.stringify(noBrowser), task.id)
      const updated = store.getTask(task.id)!
      expect(updated.execution?.browserResearch).toBeUndefined()

      let calls = 0
      const runner = (async (req: any) => {
        calls += 1
        return {
          data: req.zodSchema.parse({ actions: [{ action: 'tool', toolId: 'browser_open', input: {} }] }),
          rawOutput: '', modelUsed: 'fake', durationMs: 1
        }
      }) as unknown as typeof runStructuredCli
      let rpcCalled = false
      setBrowserMainRpcTransportForTest(async () => { rpcCalled = true; return null })

      const result = await runTaskExecutor({ store, guardrails, dataDir, taskId: task.id, cliRunnerOverride: runner })
      expect(result.run.status).toBe('failed')
      expect(result.run.errorMessage ?? '').toContain('WORKSPACE_TOOL_NOT_AUTHORIZED')
      expect(rpcCalled).toBe(false)
      expect(calls).toBe(1)
    } finally {
      store.close()
    }
  })
})
