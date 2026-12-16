import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { OutputSpec, TaskExecution } from '../../shared/contracts'
import { classifyExecution, genericDocumentExecution } from '../../shared/execution'
import {
  authorizeWorkspaceTask,
  workspaceTaskAuthorizationDenial
} from '../../shared/workspace-task-authorization'
import { setBrowserMainRpcTransportForTest } from '../browser/browser-client'
import { grantBrowserSourceAuthorization } from '../db/browser-source-authorizations'
import { AdeStore } from '../db/store'
import {
  executeWorkspaceTool,
  getWorkspaceToolDefinition,
  resolveWorkspaceTools,
  type WorkspaceToolContext
} from '../executor/workspace-tools'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'

const CSV_OUTPUT: OutputSpec = {
  key: 'orders',
  kind: 'structured_data',
  format: 'csv',
  required: true,
  acceptanceCriteria: []
}

const CSV_BODY = JSON.stringify({
  schemaVersion: 1,
  source: '脱敏订单',
  scope: '全部订单',
  rows: [{ order_id: 'A-1', amount: 42 }]
})

let tempDir = ''

afterEach(() => {
  setBrowserMainRpcTransportForTest(null)
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = ''
})

function setup(role: 'growth_analyst' | 'creative' = 'growth_analyst') {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-hc-r2-auth-'))
  const store = new AdeStore(':memory:')
  const guardrails = new GuardrailEngine(store, getToolSpec)
  const project = store.createProject({ name: '任务级授权', category: '软件' })
  store.setRuntimeBinding({ agentRole: role, runtimeId: 'cli_codex' })
  seedVerifiedCodexObservation(store)
  return { store, guardrails, project, dataDir: tempDir }
}

function respond<T>(req: { zodSchema: { parse: (value: unknown) => T } }, data: unknown) {
  return {
    data: req.zodSchema.parse(data),
    rawOutput: '',
    modelUsed: 'fake-hc-r2-auth-model',
    durationMs: 1
  }
}

function csvWorkspaceExecution(): TaskExecution {
  return {
    ...genericDocumentExecution([]),
    runtimeMode: 'workspace',
    expectedOutputs: [CSV_OUTPUT]
  }
}

describe('HC-06 task-level workspace authorization', () => {
  it('authorizes project/task/Run, declared output, operation and quota from the contract, not the role', () => {
    const execution: TaskExecution = {
      ...csvWorkspaceExecution(),
      maxToolTurns: 3,
      maxActionsPerTurn: 2,
      maxActionsPerRun: 5
    }
    const result = authorizeWorkspaceTask({
      projectId: 'project-a',
      taskId: 'task-a',
      runId: 'run-a',
      workspaceRoot: 'C:\\work\\project-a\\run-a',
      roleLabel: 'growth_analyst',
      execution,
      outputs: execution.expectedOutputs
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const authorization = result.authorization
    expect(authorization).toMatchObject({
      projectId: 'project-a',
      taskId: 'task-a',
      runId: 'run-a',
      workspaceRoot: 'C:\\work\\project-a\\run-a',
      outputKeys: ['orders'],
      operations: ['agent_read_input', 'agent_write_delivery', 'agent_read_delivery'],
      limits: { maxToolTurns: 3, maxActionsPerTurn: 2, maxActionsPerRun: 5 },
      roleLabel: 'growth_analyst'
    })
    expect(workspaceTaskAuthorizationDenial(authorization, {
      projectId: 'project-a', taskId: 'task-a', runId: 'run-a',
      toolId: 'agent_write_delivery', outputKey: 'orders'
    })).toBeNull()
    expect(workspaceTaskAuthorizationDenial(authorization, {
      projectId: 'project-a', taskId: 'task-a', runId: 'run-a',
      toolId: 'agent_write_delivery', outputKey: 'other'
    })).toMatch(/未在当前任务授权中声明/)
    // Cross-project/cross-task/cross-Run requests always fail closed.
    expect(workspaceTaskAuthorizationDenial(authorization, {
      projectId: 'project-b', taskId: 'task-a', runId: 'run-a', toolId: 'agent_write_delivery'
    })).toMatch(/项目不匹配/)
    expect(workspaceTaskAuthorizationDenial(authorization, {
      projectId: 'project-a', taskId: 'task-b', runId: 'run-a', toolId: 'agent_write_delivery'
    })).toMatch(/任务不匹配/)
    expect(workspaceTaskAuthorizationDenial(authorization, {
      projectId: 'project-a', taskId: 'task-a', runId: 'run-b', toolId: 'agent_write_delivery'
    })).toMatch(/Run 不匹配/)
    expect(workspaceTaskAuthorizationDenial(authorization, {
      projectId: 'project-a', taskId: 'task-a', runId: 'run-a', toolId: 'browser_open'
    })).toMatch(/未包含操作/)
  })

  it('denies the same role without a workspace contract and refuses contract/output mismatch', () => {
    const withoutWorkspace = authorizeWorkspaceTask({
      projectId: 'p', taskId: 't', runId: 'r', workspaceRoot: 'C:\\work',
      roleLabel: 'growth_analyst',
      execution: genericDocumentExecution([]),
      outputs: genericDocumentExecution([]).expectedOutputs
    })
    expect(withoutWorkspace.ok).toBe(false)
    if (!withoutWorkspace.ok) expect(withoutWorkspace.reason).toMatch(/runtimeMode=workspace/)

    const zeroOutputs = authorizeWorkspaceTask({
      projectId: 'p', taskId: 't', runId: 'r', workspaceRoot: 'C:\\work',
      roleLabel: 'growth_analyst',
      execution: { ...csvWorkspaceExecution(), expectedOutputs: [] },
      outputs: []
    })
    expect(zeroOutputs.ok).toBe(false)

    const mismatch = authorizeWorkspaceTask({
      projectId: 'p', taskId: 't', runId: 'r', workspaceRoot: 'C:\\work',
      roleLabel: 'growth_analyst',
      execution: csvWorkspaceExecution(),
      outputs: [{ ...CSV_OUTPUT, key: 'other_task_output' }]
    })
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.reason).toMatch(/输出声明与执行契约不一致/)

    // A role name alone unlocks no workspace tool when there is no declared contract.
    expect(resolveWorkspaceTools({
      runtimeId: 'cli_codex', agentRole: 'growth_analyst', outputs: [], inputs: []
    })).toEqual([])
    expect(resolveWorkspaceTools({
      runtimeId: 'cli_codex', agentRole: 'growth_analyst', outputs: [CSV_OUTPUT], inputs: []
    }).map((tool) => tool.id)).toContain('agent_write_delivery')
  })

  it('rejects a task authorization used against another project root or staging directory', () => {
    const execution = csvWorkspaceExecution()
    const result = authorizeWorkspaceTask({
      projectId: 'project-a', taskId: 'task-a', runId: 'run-a',
      workspaceRoot: join(tempDir, 'project-a-run'),
      roleLabel: 'growth_analyst', execution, outputs: execution.expectedOutputs
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    mkdirSync(join(tempDir, 'project-a-run', 'staged'), { recursive: true })
    mkdirSync(join(tempDir, 'project-b-run', 'staged'), { recursive: true })
    const definition = getWorkspaceToolDefinition('agent_write_delivery')!
    const contextFor = (stagingDir: string): WorkspaceToolContext => ({
      turn: 1,
      outputs: execution.expectedOutputs,
      inputs: [],
      stagingDir,
      authorization: result.authorization,
      projectId: 'project-a',
      taskId: 'task-a',
      runId: 'run-a',
      drafts: new Map(),
      readRanges: new Map(),
      budget: { inputReadBytes: 0, maxInputReadBytes: 1024, deliveryReadBytes: 0, maxDeliveryReadBytes: 1024 },
      readInputChunk: () => { throw new Error('unused') }
    })
    expect(() => executeWorkspaceTool(
      definition,
      { key: 'orders', body: CSV_BODY },
      contextFor(join(tempDir, 'project-b-run', 'staged'))
    )).toThrow(/WORKSPACE_SCOPE_PATH_ESCAPE|不在任务授权的工作目录内/)
    expect(existsSync(join(tempDir, 'project-b-run', 'staged', 'draft'))).toBe(false)
  })

  it('allows a growth_analyst with a declared workspace contract to deliver the specified CSV', async () => {
    const { store, guardrails, project, dataDir } = setup('growth_analyst')
    try {
      const task = store.createTask({
        projectId: project.id,
        title: '导出订单 CSV',
        taskType: 'general',
        agentRole: 'growth_analyst',
        execution: csvWorkspaceExecution()
      })
      let calls = 0
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => {
          calls += 1
          if (calls === 1) {
            return respond(req, {
              actions: [{
                action: 'tool',
                toolId: 'agent_write_delivery',
                input: { key: 'orders', body: CSV_BODY }
              }]
            })
          }
          if (calls === 2) {
            return respond(req, { actions: [{ action: 'finish', summary: '订单 CSV 已交付' }] })
          }
          throw new Error('unexpected extra turn')
        }
      })
      expect(result.run.status, result.run.errorMessage ?? '').toBe('succeeded')
      expect(result.task.status).toBe('review')
      expect(result.run.artifactIds).toHaveLength(1)
      const asset = store.getAsset(result.run.artifactIds[0])!
      expect(asset.filePath.endsWith('.csv')).toBe(true)
      expect(readFileSync(asset.filePath, 'utf8')).toContain('order_id')
      expect(store.listAuditLogs(project.id).some((entry) =>
        entry.action === 'runtime.workspace_tool' && entry.decision === 'allowed'
      )).toBe(true)
    } finally {
      store.close()
    }
  })

  it('keeps task-scoped tools denied to a role-only guardrail call and allows them with the task authorization', () => {
    const { store, guardrails, project } = setup('growth_analyst')
    try {
      const execution = csvWorkspaceExecution()
      const task = store.createTask({
        projectId: project.id,
        title: '护栏任务级授权',
        taskType: 'general',
        agentRole: 'growth_analyst',
        execution
      })
      const result = authorizeWorkspaceTask({
        projectId: project.id, taskId: task.id, runId: 'run-1',
        workspaceRoot: 'C:\\work', roleLabel: 'growth_analyst', execution, outputs: execution.expectedOutputs
      })
      expect(result.ok).toBe(true)
      if (!result.ok) return
      const input = {
        projectId: project.id,
        taskId: task.id,
        agentRole: 'growth_analyst' as const,
        toolName: 'agent_write_delivery',
        estimatedCostUsd: 0
      }
      expect(guardrails.check(input).allowed).toBe(false)
      expect(guardrails.check(input, result.authorization).allowed).toBe(true)
    } finally {
      store.close()
    }
  })

  it('keeps HC-09: a cli_dsh workspace task is refused before any model call', async () => {
    const { store, guardrails, project, dataDir } = setup('growth_analyst')
    try {
      store.setRuntimeBinding({ agentRole: 'growth_analyst', runtimeId: 'cli_dsh', projectId: project.id })
      const task = store.createTask({
        projectId: project.id,
        title: 'DSH 未验证工作区',
        taskType: 'general',
        agentRole: 'growth_analyst',
        execution: csvWorkspaceExecution()
      })
      let cliCalls = 0
      await expect(runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async () => {
          cliCalls += 1
          throw new Error('模型不应在 cli_dsh 未验证工作区时被调用')
        }
      })).rejects.toThrow(/cli_dsh/)
      expect(cliCalls).toBe(0)
      expect(store.getTask(task.id)?.status).toBe('needs_you')
      expect(store.getTask(task.id)?.errorMessage ?? store.getTask(task.id)?.blockedReason ?? '').toMatch(/未验证|没有已验证/)
    } finally {
      store.close()
    }
  })
})

describe('HC-07 task-level read-only browser authorization', () => {
  function browserExecution(origins = ['https://example.com']): TaskExecution {
    return {
      ...genericDocumentExecution([]),
      runtimeMode: 'workspace',
      browserResearch: { allowedOrigins: origins }
    }
  }

  it('allows other roles only when the task has browserResearch plus a host-issued grant', () => {
    const execution = browserExecution()
    expect(classifyExecution({
      execution, executionContractError: null, agentRole: 'creative'
    }).kind).toBe('run')
    expect(classifyExecution({
      execution, executionContractError: null, agentRole: 'growth_analyst'
    }).kind).toBe('run')

    const withoutGrant = authorizeWorkspaceTask({
      projectId: 'p', taskId: 't', runId: 'r', workspaceRoot: 'C:\\work',
      roleLabel: 'creative', execution, outputs: execution.expectedOutputs
    })
    expect(withoutGrant.ok).toBe(true)
    if (!withoutGrant.ok) return
    expect(withoutGrant.authorization.operations).not.toContain('browser_open')
    expect(resolveWorkspaceTools({
      runtimeId: 'cli_codex', agentRole: 'creative', outputs: execution.expectedOutputs, inputs: [],
      browserAvailable: true, authorization: withoutGrant.authorization
    }).map((tool) => tool.id)).not.toContain('browser_open')

    const withGrant = authorizeWorkspaceTask({
      projectId: 'p', taskId: 't', runId: 'r', workspaceRoot: 'C:\\work',
      roleLabel: 'creative', execution, outputs: execution.expectedOutputs,
      browserGrant: { grantId: 'bgr_1', allowedOrigins: ['https://example.com', 'https://elsewhere.example.net'] }
    })
    expect(withGrant.ok).toBe(true)
    if (!withGrant.ok) return
    expect(withGrant.authorization.operations).toEqual(expect.arrayContaining([
      'browser_open', 'browser_navigate', 'browser_snapshot', 'browser_screenshot', 'browser_close'
    ]))
    // A grant can only narrow the contract origins, never widen them.
    expect(withGrant.authorization.browserGrant).toEqual({
      grantId: 'bgr_1', allowedOrigins: ['https://example.com']
    })
    expect(resolveWorkspaceTools({
      runtimeId: 'cli_codex', agentRole: 'creative', outputs: execution.expectedOutputs, inputs: [],
      browserAvailable: true, authorization: withGrant.authorization
    }).map((tool) => tool.id)).toContain('browser_open')

    // A browser tool needs a task authorization: role alone is never enough.
    const browserOpen = getToolSpec('browser_open')!
    expect(browserOpen.allowedRoles).toContain('creative')
  })

  it('issues a host Grant and runs the read-only browser flow for a creative-role task', async () => {
    const { store, guardrails, project, dataDir } = setup('creative')
    try {
      grantBrowserSourceAuthorization(store, {
        projectId: project.id,
        origins: ['https://example.com'],
        purpose: 'HC-07 任务级只读浏览器授权测试'
      })
      const execution = browserExecution()
      const task = store.createTask({
        projectId: project.id,
        title: '核对公开页面',
        taskType: 'general',
        agentRole: 'creative',
        execution
      })
      const rpcCalls: Array<{ method: string; params: any }> = []
      setBrowserMainRpcTransportForTest(async (method, params: any) => {
        rpcCalls.push({ method, params })
        if (method === 'browser.harness.createGrant') {
          return {
            id: 'bgr_creative_1',
            kind: 'research',
            projectId: params.projectId,
            taskId: params.taskId,
            runId: params.runId,
            sessionId: 'brs_1',
            allowedOrigins: params.allowedOrigins,
            allowedCapabilities: params.allowedCapabilities,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            policyVersion: 'test'
          }
        }
        if (method === 'browser.harness.tool') {
          if (params.tool === 'browser_open') {
            return { ok: true, result: { lease: { leaseId: 'ble_1', grantId: 'bgr_creative_1', sessionId: 'brs_1', state: 'active' } } }
          }
          if (params.tool === 'browser_navigate') {
            return { ok: true, result: { receipt: {
              requestId: 'bnav_1', sessionId: 'brs_1', leaseId: 'ble_1', status: 'loaded',
              requestedUrl: params.args.url, finalUrl: params.args.url, pageRevision: 'rev-1',
              capturedAt: new Date().toISOString()
            } } }
          }
        }
        if (method === 'browser.harness.revokeGrant') {
          return { grantId: params.grantId, revoked: true, releasedLeases: 1 }
        }
        throw new Error(`unexpected RPC ${method}`)
      })
      let calls = 0
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => {
          calls += 1
          if (calls === 1) {
            return respond(req, { actions: [{ action: 'tool', toolId: 'browser_open', input: {} }] })
          }
          if (calls === 2) {
            return respond(req, { actions: [{ action: 'tool', toolId: 'browser_navigate',
              input: { leaseId: 'ble_1', url: 'https://example.com/page' } }] })
          }
          if (calls === 3) {
            return respond(req, { actions: [{ action: 'tool', toolId: 'agent_write_delivery',
              input: { key: 'delivery', body: '公开页面核对完成：示例事实。' } }] })
          }
          return respond(req, { actions: [{ action: 'finish', summary: '公开来源核对完成' }] })
        }
      })
      expect(result.run.status, result.run.errorMessage ?? '').toBe('succeeded')
      expect(result.run.artifactIds).toHaveLength(1)
      const create = rpcCalls.find((call) => call.method === 'browser.harness.createGrant')!
      expect(create.params.allowedOrigins).toEqual(['https://example.com'])
      expect(create.params.allowedCapabilities).toEqual(['open', 'navigate', 'observe', 'screenshot', 'close'])
      expect(rpcCalls.some((call) => call.method === 'browser.harness.revokeGrant')).toBe(true)
      expect(store.listAuditLogs(project.id).some((entry) => entry.action === 'browser.grant_created')).toBe(true)
    } finally {
      store.close()
    }
  })

  it('denies browser tools when the host Grant cannot be issued', async () => {
    const { store, guardrails, project, dataDir } = setup('creative')
    try {
      grantBrowserSourceAuthorization(store, {
        projectId: project.id,
        origins: ['https://example.com'],
        purpose: 'HC-07 宿主 Grant 失败测试'
      })
      const task = store.createTask({
        projectId: project.id,
        title: '无宿主 Grant 的浏览请求',
        taskType: 'general',
        agentRole: 'creative',
        execution: browserExecution()
      })
      setBrowserMainRpcTransportForTest(async (method) => {
        if (method === 'browser.harness.createGrant') {
          throw new Error('BROWSER_GRANT_INVALID: host denied this Grant')
        }
        throw new Error(`unexpected RPC ${method}`)
      })
      let cliCalls = 0
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async () => {
          cliCalls += 1
          throw new Error('model must not be called without a host browser Grant')
        }
      })
      expect(result.run.status).toBe('failed')
      expect(result.run.errorMessage ?? '').toContain('BROWSER_GRANT_INVALID')
      expect(cliCalls).toBe(0)
      expect(store.listAuditLogs(project.id).some((entry) => entry.action === 'browser.grant_created')).toBe(false)
    } finally {
      store.close()
    }
  })
})
