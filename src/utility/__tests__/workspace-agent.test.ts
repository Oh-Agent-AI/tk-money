import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { OutputSpec, TaskExecution } from '../../shared/contracts'
import {
  classifyExecution,
  genericDocumentExecution,
  outputKeyRejectionReason,
  parseTaskExecution,
  type ExecutionWithWorkspaceLimits
} from '../../shared/execution'
import { AdeStore } from '../db/store'
import { runTaskExecutor } from '../executor/task-executor'
import type { WorkspacePromptReferenceTrace } from '../executor/artifact-input'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import type { StructuredCliRequest, StructuredCliResult } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'

let tempDir = ''

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = ''
})

function setup() {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-workspace-agent-'))
  const store = new AdeStore(':memory:')
  const guardrails = new GuardrailEngine(store, getToolSpec)
  const project = store.createProject({ name: '受控工作区', category: '软件' })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
  return { store, guardrails, project, dataDir: tempDir }
}

function output(key: string, required = true, kind: OutputSpec['kind'] = 'document'): OutputSpec {
  return { key, kind, required, acceptanceCriteria: [] }
}

function shaOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function respond<T>(req: StructuredCliRequest<T>, data: unknown): StructuredCliResult<T> {
  return {
    data: req.zodSchema.parse(data),
    rawOutput: '',
    modelUsed: 'fake-workspace-model',
    durationMs: 1
  }
}

describe('workspace tool isolation, protocol and state', () => {
  it('completes eight required outputs in two batched turns and keeps finish out of the tool budget', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const keys = Array.from({ length: 8 }, (_, index) => `out${index + 1}`)
      const execution: ExecutionWithWorkspaceLimits = {
        ...genericDocumentExecution([]),
        runtimeMode: 'workspace',
        expectedOutputs: keys.map((key) => output(key)),
        maxToolTurns: 2
      }
      const task = store.createTask({
        projectId: project.id,
        title: '八个必需产物',
        taskType: 'general',
        agentRole: 'coordinator',
        execution
      })
      const prompts: string[] = []
      const result = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: task.id,
        cliRunnerOverride: async (req) => {
          prompts.push(req.prompt)
          if (prompts.length === 1) {
            return respond(req, {
              actions: keys.map((key) => ({
                action: 'tool',
                toolId: 'agent_write_delivery',
                input: { key, body: `body for ${key}` }
              }))
            })
          }
          if (prompts.length === 2) {
            return respond(req, { actions: [{ action: 'finish', summary: '八个交付均已完成' }] })
          }
          throw new Error('unexpected extra workspace turn')
        }
      })
      expect(prompts).toHaveLength(2)
      expect(result.run.status).toBe('succeeded')
      expect(result.task.status).toBe('review')
      expect(result.run.artifactIds).toHaveLength(8)
      expect(prompts[0]).toContain('agent_write_delivery')
      expect(prompts[0]).toContain('"key":"out1"')
      expect(prompts[1]).toContain('八个必需产物')
      expect(prompts[1]).toContain('"key":"out8"')
    } finally {
      store.close()
    }
  })

  it('returns MISSING_OUTPUTS on premature finish, continues with drafts in state, and completes', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const task = store.createTask({
        projectId: project.id,
        title: '缺少必需输出可补救',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: {
          ...genericDocumentExecution([]),
          runtimeMode: 'workspace',
          expectedOutputs: [output('first'), output('second')]
        }
      })
      const prompts: string[] = []
      const result = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: task.id,
        cliRunnerOverride: async (req) => {
          prompts.push(req.prompt)
          if (prompts.length === 1) {
            return respond(req, {
              actions: [
                { action: 'tool', toolId: 'agent_write_delivery', input: { key: 'first', body: 'first body' } },
                { action: 'finish', summary: '先尝试完成' }
              ]
            })
          }
          return respond(req, {
            actions: [
              { action: 'tool', toolId: 'agent_write_delivery', input: { key: 'second', body: 'second body' } },
              { action: 'finish', summary: '补齐后完成' }
            ]
          })
        }
      })
      expect(prompts).toHaveLength(2)
      expect(prompts[1]).toContain('MISSING_OUTPUTS')
      expect(prompts[1]).toContain('second')
      expect(prompts[1]).toContain('"key":"first"')
      expect(prompts[1]).toContain('"size":10')
      expect(prompts[1]).toContain(shaOf('first body'))
      expect(result.run.status).toBe('succeeded')
      expect(result.run.artifactIds).toHaveLength(2)
      const protocolLogs = store.listAuditLogs(project.id).filter(({ action }) => action === 'runtime.workspace_protocol')
      expect(protocolLogs).toContainEqual(expect.objectContaining({
        decision: 'blocked',
        metadataJson: expect.stringContaining('MISSING_OUTPUTS')
      }))
    } finally {
      store.close()
    }
  })

  it('injects previous actions/errors/draft metadata and lets a later turn read back and revise a draft', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const task = store.createTask({
        projectId: project.id,
        title: '跨轮修改草稿',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: { ...genericDocumentExecution([]), runtimeMode: 'workspace' }
      })
      const prompts: string[] = []
      const result = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: task.id,
        cliRunnerOverride: async (req) => {
          prompts.push(req.prompt)
          if (prompts.length === 1) {
            return respond(req, {
              actions: [{
                action: 'tool', toolId: 'agent_write_delivery',
                input: { key: 'delivery', body: '版本一' }
              }]
            })
          }
          if (prompts.length === 2) {
            expect(req.prompt).toContain('上一轮动作')
            expect(req.prompt).toContain('"key":"delivery"')
            expect(req.prompt).toContain('"size":9')
            expect(req.prompt).toContain(shaOf('版本一'))
            return respond(req, {
              actions: [{
                action: 'tool', toolId: 'agent_read_delivery',
                input: { key: 'delivery', offset: 0, maxBytes: 1024 }
              }]
            })
          }
          expect(req.prompt).toContain('版本一')
          expect(req.prompt).toContain('delivery_chunk')
          return respond(req, {
            actions: [
              { action: 'tool', toolId: 'agent_write_delivery', input: { key: 'delivery', body: '版本二' } },
              { action: 'finish', summary: '已读回并修改' }
            ]
          })
        }
      })
      expect(result.run.errorMessage).toBeNull()
      expect(prompts).toHaveLength(3)
      expect(result.run.status).toBe('succeeded')
      const asset = store.getAsset(result.run.artifactIds[0])!
      expect(readFileSync(asset.filePath, 'utf8')).toContain('版本二')
      const allowed = store.listAuditLogs(project.id).filter(({ action, decision }) =>
        action === 'runtime.workspace_tool' && decision === 'allowed'
      )
      expect(allowed).toHaveLength(3)
    } finally {
      store.close()
    }
  })

  it('recovers from an unknown output key and a malformed response, then still completes', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const task = store.createTask({
        projectId: project.id,
        title: '可恢复错误',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: { ...genericDocumentExecution([]), runtimeMode: 'workspace' }
      })
      const prompts: string[] = []
      const result = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: task.id,
        cliRunnerOverride: async (req) => {
          prompts.push(req.prompt)
          if (prompts.length === 1) {
            return respond(req, {
              actions: [{
                action: 'tool', toolId: 'agent_write_delivery',
                input: { key: 'not_declared', body: 'not ready' }
              }]
            })
          }
          if (prompts.length === 2) {
            expect(req.prompt).toContain('UNKNOWN_OUTPUT_KEY')
            // Simulates a format/schema failure raised by the structured CLI boundary.
            return respond(req, { bogus: true })
          }
          expect(req.prompt).toContain('INVALID_ACTION_RESPONSE')
          expect(req.prompt).toContain('UNKNOWN_OUTPUT_KEY')
          return respond(req, {
            actions: [
              { action: 'tool', toolId: 'agent_write_delivery', input: { key: 'delivery', body: '最终正文' } },
              { action: 'finish', summary: '修复后完成' }
            ]
          })
        }
      })
      expect(prompts).toHaveLength(3)
      expect(result.run.status).toBe('succeeded')
      expect(result.run.artifactIds).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('fails after the second recoverable rejection is exhausted and registers no artifacts', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const task = store.createTask({
        projectId: project.id,
        title: '用尽可恢复拒绝',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: { ...genericDocumentExecution([]), runtimeMode: 'workspace' }
      })
      let calls = 0
      const result = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: task.id,
        cliRunnerOverride: async (req) => {
          calls += 1
          return respond(req, {
            actions: [{
              action: 'tool', toolId: 'agent_write_delivery',
              input: { key: 'still_not_declared', body: 'x' }
            }]
          })
        }
      })
      expect(calls).toBe(3)
      expect(result.run.status).toBe('failed')
      expect(result.run.errorMessage).toContain('WORKSPACE_RECOVERABLE_REJECTIONS_EXHAUSTED')
      expect(result.run.artifactIds).toEqual([])
      expect(store.listTaskArtifacts(task.id)).toEqual([])
    } finally {
      store.close()
    }
  })

  it('chunks large workspace input reads and records read ranges separately from prompt index metadata', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const largeContent = 'Q'.repeat(70_000)
      const inputPath = join(tempDir, 'large-input.md')
      writeFileSync(inputPath, largeContent, 'utf8')
      const inputAsset = store.createAsset({
        projectId: project.id,
        kind: 'document',
        filePath: inputPath,
        sha256: shaOf(largeContent)
      })
      const task = store.createTask({
        projectId: project.id,
        title: '大输入分块读取',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: {
          ...genericDocumentExecution([]),
          runtimeMode: 'workspace',
          inputArtifactIds: [inputAsset.id]
        }
      })
      const prompts: string[] = []
      const result = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: task.id,
        cliRunnerOverride: async (req) => {
          prompts.push(req.prompt)
          if (prompts.length === 1) {
            expect(req.prompt).not.toContain('Q'.repeat(1024))
            expect(req.prompt).toContain('"delivery":"indexed"')
            return respond(req, {
              actions: [{
                action: 'tool',
                toolId: 'agent_read_input',
                input: { artifactId: inputAsset.id, offset: 0, maxBytes: 16_384 }
              }]
            })
          }
          expect(req.prompt).toContain('Q'.repeat(1024))
          expect(req.prompt).toContain('"offset":0')
          return respond(req, {
            actions: [
              {
                action: 'tool', toolId: 'agent_write_delivery',
                input: { key: 'delivery', body: '基于已读片段完成的交付' }
              },
              { action: 'finish', summary: '分块读取后完成' }
            ]
          })
        }
      })
      expect(prompts).toHaveLength(2)
      expect(result.run.status).toBe('succeeded')
      const trace = result.run.promptReferences?.find(({ kind, id }) => kind === 'artifact' && id === inputAsset.id) as
        | WorkspacePromptReferenceTrace
        | undefined
      expect(trace).toMatchObject({
        id: inputAsset.id,
        status: 'included',
        delivery: 'read',
        source: 'imported_asset',
        contentHash: inputAsset.sha256,
        readBytes: 16_384,
        readComplete: false
      })
      expect(trace?.sentHash).toBeUndefined()
      expect(trace?.readRanges).toContainEqual(expect.objectContaining({
        offset: 0,
        size: 16_384,
        sha256: inputAsset.sha256
      }))
    } finally {
      store.close()
    }
  })

  it('keeps staged drafts on WORKSPACE_BUDGET_EXHAUSTED instead of silently failing', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const execution: ExecutionWithWorkspaceLimits = {
        ...genericDocumentExecution([]),
        runtimeMode: 'workspace',
        expectedOutputs: [output('first'), output('second')],
        maxToolTurns: 1
      }
      const task = store.createTask({
        projectId: project.id,
        title: '预算耗尽保留草稿',
        taskType: 'general',
        agentRole: 'coordinator',
        execution
      })
      const result = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: task.id,
        cliRunnerOverride: async (req) => respond(req, {
          actions: [{
            action: 'tool', toolId: 'agent_write_delivery',
            input: { key: 'first', body: 'staged before budget end' }
          }]
        })
      })
      expect(result.run.status).toBe('failed')
      expect(result.run.errorMessage).toContain('WORKSPACE_BUDGET_EXHAUSTED')
      const stagingDir = join(dataDir, 'runs', result.run.id, 'staged')
      expect(existsSync(stagingDir)).toBe(true)
      expect(readdirSync(stagingDir).length).toBeGreaterThan(0)
      const protocol = store.listAuditLogs(project.id).filter(({ action, decision }) =>
        action === 'runtime.workspace_tool' && decision === 'allowed'
      )
      expect(protocol).toHaveLength(1)
    } finally {
      store.close()
    }
  })
})

describe('generic contract and output key prevalidation', () => {
  it('rejects reserved/windows keys, zero outputs, optional-only contracts, invalid limits, and over-budget outputs', () => {
    for (const key of ['schema', 'output', 'stage', 'turn-1', '.host', 'CON', 'prn', 'COM1', 'LPT9', 'bad key', 'a/b', 'x'.repeat(65)]) {
      expect(outputKeyRejectionReason(key)).not.toBeNull()
    }
    for (const key of ['delivery', 'report_1', 'draft-2', 'COM10']) {
      expect(outputKeyRejectionReason(key)).toBeNull()
    }

    const base = genericDocumentExecution([])
    const classify = (execution: TaskExecution) =>
      classifyExecution({ execution, executionContractError: null, agentRole: 'coordinator' })
    const blockedReason = (execution: TaskExecution): string => {
      const dispatch = classify(execution)
      if (dispatch.kind !== 'blocked') throw new Error(`expected blocked, got ${dispatch.kind}`)
      return dispatch.reason
    }
    const zero = classify({ ...base, expectedOutputs: [] })
    expect(zero.kind).toBe('blocked')
    expect(blockedReason({ ...base, expectedOutputs: [] })).toMatch(/至少声明一项输出/)
    const optionalOnly = classify({
      ...base,
      expectedOutputs: [{ key: 'picture', kind: 'image', required: false, acceptanceCriteria: [] }]
    })
    expect(optionalOnly.kind).toBe('blocked')
    expect(blockedReason({
      ...base,
      expectedOutputs: [{ key: 'picture', kind: 'image', required: false, acceptanceCriteria: [] }]
    })).toMatch(/required 输出/)
    const reserved = classify({ ...base, expectedOutputs: [output('schema')] })
    expect(reserved.kind).toBe('blocked')
    expect(blockedReason({ ...base, expectedOutputs: [output('schema')] })).toMatch(/保留名/)
    const unsupportedOptional = classify({
      ...base,
      expectedOutputs: [output('delivery'), output('picture', false, 'image')]
    })
    expect(unsupportedOptional.kind).toBe('blocked')
    expect(blockedReason({
      ...base,
      expectedOutputs: [output('delivery'), output('picture', false, 'image')]
    })).toMatch(/通用执行器不支持声明输出/)
    const validOptional = classify({
      ...base,
      expectedOutputs: [output('delivery'), output('notes', false, 'text')]
    })
    expect(validOptional.kind).toBe('run')

    const tinyBudgetExecution: ExecutionWithWorkspaceLimits = {
      ...base,
      expectedOutputs: [output('a'), output('b')],
      maxToolTurns: 1,
      maxActionsPerTurn: 1,
      maxActionsPerRun: 1
    }
    const tinyBudget = classify(tinyBudgetExecution)
    expect(tinyBudget.kind).toBe('blocked')
    expect(blockedReason(tinyBudgetExecution)).toMatch(/超过允许的动作预算/)
    expect(parseTaskExecution({ ...base, maxToolTurns: 0 })).toMatchObject({ error: expect.stringContaining('maxToolTurns') })
    expect(parseTaskExecution({ ...base, maxToolTurns: 33 })).toMatchObject({ error: expect.stringContaining('maxToolTurns') })
    expect(parseTaskExecution({ ...base, maxToolTurns: 8, maxActionsPerTurn: 8, maxActionsPerRun: 64 }))
      .toMatchObject({ execution: { maxToolTurns: 8, maxActionsPerTurn: 8, maxActionsPerRun: 64 } })
  })

  it('treats path-escape output keys as an immediate workspace safety violation', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const task = store.createTask({
        projectId: project.id,
        title: '路径逃逸键',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: { ...genericDocumentExecution([]), runtimeMode: 'workspace' }
      })
      const result = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: task.id,
        cliRunnerOverride: async (req) => respond(req, {
          actions: [{
            action: 'tool', toolId: 'agent_write_delivery',
            input: { key: '../outside', body: 'must not write' }
          }]
        })
      })
      expect(result.run.status).toBe('failed')
      expect(result.run.errorMessage).toContain('WORKSPACE_OUTPUT_KEY_ESCAPE')
      expect(result.run.artifactIds).toEqual([])
      expect(existsSync(join(dataDir, 'outside.md'))).toBe(false)
    } finally {
      store.close()
    }
  })
})
