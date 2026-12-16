import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { OutputSpec, TaskExecution } from '../../shared/contracts'
import {
  classifyExecution,
  genericDocumentExecution,
  MAX_OPTIONAL_ATTACHMENT_FILES,
  MAX_OPTIONAL_ATTACHMENT_TOTAL_BYTES,
  outputKeyRejectionReason,
  parseTaskExecution,
  type ExecutionWithWorkspaceLimits
} from '../../shared/execution'
import { AdeStore } from '../db/store'
import { runTaskExecutor } from '../executor/task-executor'
import { loadArtifactInputs, type WorkspacePromptReferenceTrace } from '../executor/artifact-input'
import {
  MAX_RECOVERABLE_REJECTIONS_PER_CATEGORY,
  MAX_TOTAL_RECOVERABLE_REJECTIONS,
  runWorkspaceAgent
} from '../executor/workspace-agent'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import type { StructuredCliRequest, StructuredCliResult } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'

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
  seedVerifiedCodexObservation(store)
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

describe('HC-13 independent recoverable error budgets', () => {
  it('recovers through parameter, format and validation errors in independent categories', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const task = store.createTask({
        projectId: project.id,
        title: '独立错误类别恢复',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: {
          ...genericDocumentExecution([]),
          runtimeMode: 'workspace',
          expectedOutputs: [output('delivery'), output('appendix')]
        }
      })
      const prompts: string[] = []
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => {
          prompts.push(req.prompt)
          if (prompts.length === 1) {
            // 参数错：agent_write_delivery 缺少必填 body。
            return respond(req, {
              actions: [{ action: 'tool', toolId: 'agent_write_delivery', input: { key: 'delivery' } }]
            })
          }
          if (prompts.length === 2) {
            // 修复成功：通过交付检查，算作进展。
            return respond(req, {
              actions: [{ action: 'tool', toolId: 'agent_write_delivery', input: { key: 'delivery', body: '已修复的主件草稿' } }]
            })
          }
          if (prompts.length === 3) {
            // 格式错：结构化 CLI 边界抛出 ZodError。
            return respond(req, { bogus: true })
          }
          if (prompts.length === 4) {
            // 校验错：finish 时缺少另一个必需产物。
            return respond(req, { actions: [{ action: 'finish', summary: '提前完成' }] })
          }
          return respond(req, {
            actions: [
              { action: 'tool', toolId: 'agent_write_delivery', input: { key: 'appendix', body: '补齐的附录' } },
              { action: 'finish', summary: '全部完成' }
            ]
          })
        }
      })
      expect(prompts).toHaveLength(5)
      expect(prompts[1]).toContain('INVALID_TOOL_INPUT')
      expect(prompts[3]).toContain('INVALID_ACTION_RESPONSE')
      expect(prompts[4]).toContain('MISSING_OUTPUTS')
      expect(result.run.status, result.run.errorMessage ?? undefined).toBe('succeeded')
      expect(result.run.artifactIds).toHaveLength(2)
    } finally {
      store.close()
    }
  })

  it('allows the second same-category rejection and then completes on a valid call', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const task = store.createTask({
        projectId: project.id,
        title: '第二次可恢复拒绝仍允许',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: { ...genericDocumentExecution([]), runtimeMode: 'workspace' }
      })
      const prompts: string[] = []
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => {
          prompts.push(req.prompt)
          if (prompts.length <= 2) {
            return respond(req, {
              actions: [{
                action: 'tool', toolId: 'agent_write_delivery',
                input: { key: 'still_not_declared', body: 'x' }
              }]
            })
          }
          return respond(req, {
            actions: [
              { action: 'tool', toolId: 'agent_write_delivery', input: { key: 'delivery', body: '第二次拒绝后的修复正文' } },
              { action: 'finish', summary: '修复后完成' }
            ]
          })
        }
      })
      expect(prompts).toHaveLength(3)
      expect(prompts[2]).toContain(`delivery_validation:${MAX_RECOVERABLE_REJECTIONS_PER_CATEGORY}`)
      expect(prompts[2]).toContain(`总计 ${MAX_RECOVERABLE_REJECTIONS_PER_CATEGORY}/${MAX_TOTAL_RECOVERABLE_REJECTIONS}`)
      expect(result.run.status, result.run.errorMessage ?? undefined).toBe('succeeded')
      expect(result.run.artifactIds).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('does not count a repeated identical input read as new evidence', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const content = '唯一输入证据：订单合计 42。'
      const inputPath = join(tempDir, 'evidence.txt')
      writeFileSync(inputPath, content, 'utf8')
      const inputAsset = store.createAsset({
        projectId: project.id, kind: 'document', filePath: inputPath, sha256: shaOf(content)
      })
      const task = store.createTask({
        projectId: project.id,
        title: '重复读取不算进展',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: {
          ...genericDocumentExecution([]),
          runtimeMode: 'workspace',
          inputArtifactIds: [inputAsset.id]
        }
      })
      let calls = 0
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => {
          calls += 1
          if (calls === 1 || calls === 4) {
            return respond(req, {
              actions: [{
                action: 'tool', toolId: 'agent_read_input',
                input: { artifactId: inputAsset.id, offset: 0, maxBytes: 1024 }
              }]
            })
          }
          return respond(req, {
            actions: [{
              action: 'tool', toolId: 'agent_write_delivery',
              input: { key: 'not_declared', body: 'still invalid' }
            }]
          })
        }
      })
      expect(calls).toBe(5)
      expect(result.run.status).toBe('failed')
      expect(result.run.errorMessage).toContain('WORKSPACE_RECOVERABLE_REJECTIONS_EXHAUSTED')
      const progress = store.listAuditLogs(project.id).filter(({ action }) => action === 'runtime.workspace_progress')
      expect(progress).toHaveLength(1)
      expect(progress[0].metadataJson).toContain('new_evidence')
    } finally {
      store.close()
    }
  })

  it('resets category counters only after a delivery check passes, not after failed calls', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const task = store.createTask({
        projectId: project.id,
        title: '交付检查算进展',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: { ...genericDocumentExecution([]), runtimeMode: 'workspace' }
      })
      let calls = 0
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => {
          calls += 1
          if (calls === 1 || calls === 2 || calls === 4) {
            return respond(req, {
              actions: [{
                action: 'tool', toolId: 'agent_write_delivery',
                input: { key: 'not_declared', body: `bad-${calls}` }
              }]
            })
          }
          if (calls === 3) {
            return respond(req, {
              actions: [{ action: 'tool', toolId: 'agent_write_delivery', input: { key: 'delivery', body: '通过检查的草稿一' } }]
            })
          }
          return respond(req, {
            actions: [
              { action: 'tool', toolId: 'agent_write_delivery', input: { key: 'delivery', body: '通过检查的最终稿' } },
              { action: 'finish', summary: '已修复并完成' }
            ]
          })
        }
      })
      expect(calls).toBe(5)
      expect(result.run.status, result.run.errorMessage ?? undefined).toBe('succeeded')
      const progress = store.listAuditLogs(project.id).filter(({ action }) => action === 'runtime.workspace_progress')
      expect(progress.filter(({ metadataJson }) => metadataJson.includes('delivery_check'))).toHaveLength(2)
    } finally {
      store.close()
    }
  })

  it('keeps a hard total recovery cap even when progress resets category counters', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const task = store.createTask({
        projectId: project.id,
        title: '运行总上限',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: {
          ...genericDocumentExecution([]),
          runtimeMode: 'workspace',
          maxToolTurns: 32
        }
      })
      let calls = 0
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => {
          calls += 1
          if (calls % 2 === 1) {
            return respond(req, {
              actions: [{
                action: 'tool', toolId: 'agent_write_delivery',
                input: { key: 'not_declared', body: `bad-${calls}` }
              }]
            })
          }
          return respond(req, {
            actions: [{
              action: 'tool', toolId: 'agent_write_delivery',
              input: { key: 'delivery', body: `progress-${calls}` }
            }]
          })
        }
      })
      expect(calls).toBe(MAX_TOTAL_RECOVERABLE_REJECTIONS * 2 + 1)
      expect(result.run.status).toBe('failed')
      expect(result.run.errorMessage).toContain('WORKSPACE_RECOVERABLE_REJECTIONS_EXHAUSTED')
      expect(result.run.errorMessage).toContain(`总计 ${MAX_TOTAL_RECOVERABLE_REJECTIONS}/${MAX_TOTAL_RECOVERABLE_REJECTIONS}`)
      const exhausted = store.listAuditLogs(project.id).filter(({ metadataJson }) => metadataJson.includes('recoverableExhausted'))
      expect(exhausted).toHaveLength(1)
      expect(exhausted[0].metadataJson).toContain('"exhaustedBy":"run_total"')
    } finally {
      store.close()
    }
  })

  it('does not route an authorization refusal into correction retries', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const task = store.createTask({
        projectId: project.id,
        title: '授权拒绝不续跑',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: { ...genericDocumentExecution([]), runtimeMode: 'workspace' }
      })
      let calls = 0
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => {
          calls += 1
          return respond(req, {
            actions: [{
              action: 'tool', toolId: 'tiktok_studio_publish',
              input: { key: 'delivery', body: 'must not run' }
            }]
          })
        }
      })
      expect(calls).toBe(1)
      expect(result.run.status).toBe('failed')
      expect(result.run.errorMessage).toContain('未注册的宿主工具')
      expect(result.run.errorMessage).not.toContain('RECOVERABLE_REJECTIONS_EXHAUSTED')
      expect(result.run.artifactIds).toEqual([])
    } finally {
      store.close()
    }
  })
})

describe('HC-14 bounded optional workspace attachments', () => {
  it('accepts a required report plus an undeclared optional table and signs it off without publishing', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const task = store.createTask({
        projectId: project.id,
        title: '报告加可选对比表',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: {
          ...genericDocumentExecution([]),
          runtimeMode: 'workspace',
          allowOptionalAttachments: true,
          expectedOutputs: [output('report')]
        }
      })
      let prompt = ''
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => {
          prompt = req.prompt
          return respond(req, {
            actions: [
              {
                action: 'tool', toolId: 'agent_write_delivery',
                input: { key: 'report', body: '# 研究报告\n必需主件内容，引用订单对比表。' }
              },
              {
                action: 'tool', toolId: 'agent_write_delivery',
                input: {
                  key: 'comparison',
                  kind: 'structured_data',
                  body: JSON.stringify({
                    schemaVersion: 1,
                    source: '订单对账输入',
                    scope: '全部有效订单',
                    rows: [{ region: 'A', orders: 2 }, { region: 'B', orders: 1 }]
                  })
                }
              },
              { action: 'finish', summary: '报告与对比表已完成' }
            ]
          })
        }
      })
      expect(prompt).toContain('allowOptionalAttachments=true')
      expect(prompt).toContain('最多 3 个可选附件')
      expect(prompt).toContain('structured_data 附件正文同样使用结构化 JSON')
      expect(result.run.status, result.run.errorMessage ?? undefined).toBe('succeeded')
      expect(result.run.artifactIds).toHaveLength(2)
      const assets = store.listTaskArtifacts(task.id)
      expect(assets.map(({ kind }) => kind).sort()).toEqual(['document', 'structured_data'])
      expect(store.getAsset(result.task.targetArtifactId!)?.kind).toBe('document')
      const attachment = assets.find(({ kind }) => kind === 'structured_data')!
      const metadata = JSON.parse(attachment.metadataJson) as Record<string, unknown>
      expect(metadata).toMatchObject({
        outputKey: 'comparison',
        outputKind: 'structured_data',
        optionalAttachment: true
      })
      expect(readFileSync(attachment.filePath, 'utf8')).toContain('订单对账输入')
      // 附件只登记为待验收资产：没有发布审批、没有发布记录，也没有被执行。
      expect(store.listPublishRecords(project.id)).toEqual([])
      expect(store.listApprovals(project.id)).toEqual([])
      expect(store.reviewTask({ taskId: task.id, decision: 'approve' }).status).toBe('done')
      expect(store.getAsset(attachment.id)?.verificationStatus).toBe('verified')
    } finally {
      store.close()
    }
  })

  it('fails when only an optional attachment exists and the required report is missing', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const task = store.createTask({
        projectId: project.id,
        title: '只有附件没有主件',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: {
          ...genericDocumentExecution([]),
          runtimeMode: 'workspace',
          allowOptionalAttachments: true,
          expectedOutputs: [output('report')]
        }
      })
      let calls = 0
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => {
          calls += 1
          if (calls === 1) {
            return respond(req, {
              actions: [
                {
                  action: 'tool', toolId: 'agent_write_delivery',
                  input: { key: 'comparison', kind: 'structured_data', body: JSON.stringify({
                    schemaVersion: 1, source: '对账', scope: '全部', rows: [{ n: 1 }]
                  }) }
                },
                { action: 'finish', summary: '只有附件就提交' }
              ]
            })
          }
          return respond(req, { actions: [{ action: 'finish', summary: '放弃补齐主件' }] })
        }
      })
      expect(calls).toBe(3)
      expect(result.run.status).toBe('failed')
      expect(result.run.errorMessage).toContain('WORKSPACE_RECOVERABLE_REJECTIONS_EXHAUSTED')
      expect(result.run.artifactIds).toEqual([])
      expect(store.listTaskArtifacts(task.id)).toEqual([])
      const protocol = store.listAuditLogs(project.id).filter(({ action }) => action === 'runtime.workspace_protocol')
      expect(protocol.some(({ metadataJson }) => metadataJson.includes('MISSING_OUTPUTS'))).toBe(true)
    } finally {
      store.close()
    }
  })

  it('enforces the optional attachment file-count and kind whitelist limits', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const task = store.createTask({
        projectId: project.id,
        title: '可选附件数量与类型上限',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: {
          ...genericDocumentExecution([]),
          runtimeMode: 'workspace',
          allowOptionalAttachments: true,
          expectedOutputs: [output('report')],
          maxActionsPerTurn: 12
        }
      })
      const attachmentAction = (key: string, kind?: string) => ({
        action: 'tool', toolId: 'agent_write_delivery',
        input: { key, body: `body for ${key}`, ...(kind ? { kind } : {}) }
      })
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => respond(req, {
          actions: [
            { action: 'tool', toolId: 'agent_write_delivery', input: { key: 'report', body: '必需报告' } },
            ...Array.from({ length: MAX_OPTIONAL_ATTACHMENT_FILES }, (_, index) => attachmentAction(`extra${index + 1}`)),
            attachmentAction('extra-over-limit'),
            attachmentAction('picture', 'image'),
            { action: 'finish', summary: '必需主件与允许范围内的附件已提交' }
          ]
        })
      })
      expect(result.run.status, result.run.errorMessage ?? undefined).toBe('succeeded')
      const assets = store.listTaskArtifacts(task.id)
      expect(assets).toHaveLength(1 + MAX_OPTIONAL_ATTACHMENT_FILES)
      const attachmentKeys = assets
        .map((asset) => JSON.parse(asset.metadataJson) as { outputKey?: string; optionalAttachment?: boolean })
        .filter(({ optionalAttachment }) => optionalAttachment === true)
        .map(({ outputKey }) => outputKey)
      expect(attachmentKeys.sort()).toEqual(['extra1', 'extra2', 'extra3'])
      const blocked = store.listAuditLogs(project.id).filter(({ action, decision }) =>
        action === 'runtime.workspace_tool' && decision === 'blocked'
      )
      expect(blocked.some(({ metadataJson }) => metadataJson.includes('ATTACHMENT_LIMIT_EXCEEDED'))).toBe(true)
      expect(blocked.some(({ metadataJson }) => metadataJson.includes('ATTACHMENT_KIND_NOT_ALLOWED'))).toBe(true)
    } finally {
      store.close()
    }
  })

  it('enforces the optional attachment total-byte limit', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const task = store.createTask({
        projectId: project.id,
        title: '可选附件总字节上限',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: {
          ...genericDocumentExecution([]),
          runtimeMode: 'workspace',
          allowOptionalAttachments: true,
          expectedOutputs: [output('report')]
        }
      })
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => respond(req, {
          actions: [
            { action: 'tool', toolId: 'agent_write_delivery', input: { key: 'report', body: '必需报告' } },
            {
              action: 'tool', toolId: 'agent_write_delivery',
              input: { key: 'too-big', body: 'x'.repeat(MAX_OPTIONAL_ATTACHMENT_TOTAL_BYTES + 1) }
            },
            { action: 'finish', summary: '超过字节上限的附件没有登记' }
          ]
        })
      })
      expect(result.run.status, result.run.errorMessage ?? undefined).toBe('succeeded')
      expect(result.run.artifactIds).toHaveLength(1)
      expect(store.listTaskArtifacts(task.id).map(({ kind }) => kind)).toEqual(['document'])
      const blocked = store.listAuditLogs(project.id).filter(({ action, decision }) =>
        action === 'runtime.workspace_tool' && decision === 'blocked'
      )
      expect(blocked.some(({ metadataJson }) => metadataJson.includes('ATTACHMENT_TOTAL_BYTES_EXCEEDED'))).toBe(true)
    } finally {
      store.close()
    }
  })

  it('does not widen tool authorization when optional attachments are enabled', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const task = store.createTask({
        projectId: project.id,
        title: '附件不扩大工具授权',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: {
          ...genericDocumentExecution([]),
          runtimeMode: 'workspace',
          allowOptionalAttachments: true
        }
      })
      let calls = 0
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => {
          calls += 1
          return respond(req, {
            actions: [{
              action: 'tool', toolId: 'agent_run_executable',
              input: { key: 'delivery', body: 'never run' }
            }]
          })
        }
      })
      expect(calls).toBe(1)
      expect(result.run.status).toBe('failed')
      expect(result.run.errorMessage).toContain('未注册的宿主工具')
      expect(result.run.artifactIds).toEqual([])
    } finally {
      store.close()
    }
  })
})

describe('HC-17 safe parallel independent reads and ordering', () => {
  it('runs three independent input reads concurrently and returns receipts in action order by actionId', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const texts = ['first independent source: alpha', 'second independent source: beta', 'third independent source: gamma']
      const inputIds = texts.map((text, index) => {
        const filePath = join(tempDir, `parallel-input-${index}.txt`)
        writeFileSync(filePath, text, 'utf8')
        return store.createAsset({
          projectId: project.id, kind: 'document', filePath, sha256: shaOf(text)
        }).id
      })
      const execution: ExecutionWithWorkspaceLimits = {
        ...genericDocumentExecution([]),
        runtimeMode: 'workspace',
        inputArtifactIds: inputIds,
        expectedOutputs: [output('delivery')]
      }
      const task = store.createTask({
        projectId: project.id,
        title: '三份独立来源并行读取',
        taskType: 'general',
        agentRole: 'coordinator',
        execution
      })
      const run = store.createAgentRun({
        taskId: task.id, projectId: project.id, agentRole: 'coordinator', runtimeId: 'cli_codex'
      })
      const workDir = join(dataDir, 'direct-parallel-run')
      mkdirSync(workDir, { recursive: true })
      const realInputs = loadArtifactInputs(store, task, execution)
      let active = 0
      let maxActive = 0
      const delayedInputs = {
        ...realInputs,
        readChunkAsync: async (artifactId: string, offset = 0, maxBytes?: number) => {
          active += 1
          maxActive = Math.max(maxActive, active)
          try {
            await new Promise((resolve) => setTimeout(resolve, 25))
            return await realInputs.readChunkAsync(artifactId, offset, maxBytes)
          } finally {
            active -= 1
          }
        }
      }
      const prompts: string[] = []
      let turn = 0
      const cliRunner = (async (req: StructuredCliRequest<unknown>) => {
        turn += 1
        prompts.push(req.prompt)
        if (turn === 1) {
          return {
            data: req.zodSchema.parse({
              actions: inputIds.map((id, index) => ({
                actionId: `read-${index}`,
                action: 'tool',
                toolId: 'agent_read_input',
                input: { artifactId: id, offset: 0, maxBytes: 1024 }
              }))
            }),
            rawOutput: '', modelUsed: 'fake-parallel-model', durationMs: 1
          }
        }
        return {
          data: req.zodSchema.parse({
            actions: [
              {
                actionId: 'write-delivery', action: 'tool', toolId: 'agent_write_delivery',
                input: { key: 'delivery', body: '基于三份独立来源完成的交付' }
              },
              { actionId: 'finish-1', action: 'finish', summary: '三份来源都已读取并完成交付' }
            ]
          }),
          rawOutput: '', modelUsed: 'fake-parallel-model', durationMs: 1
        }
      }) as unknown as typeof import('../runtime/cli-runner').runStructuredCli
      const result = await runWorkspaceAgent({
        store,
        task,
        runId: run.id,
        guardrails,
        request: {
          runtimeId: 'cli_codex',
          prompt: '读取三份独立来源并完成交付。',
          workDir,
          modelOverride: null,
          effort: null,
          logPath: join(workDir, 'run.log'),
          timeoutMs: 30_000
        },
        cliRunner,
        outputs: execution.expectedOutputs,
        execution,
        artifactInputs: delayedInputs
      })
      expect(maxActive).toBe(3)
      expect(result.deliveries).toHaveLength(1)
      expect(turn).toBe(2)
      const receiptLine = prompts[1].split('\n').find((line) => line.startsWith('上一轮宿主工具回执与错误'))
      const receipts = JSON.parse(receiptLine!.slice(receiptLine!.indexOf('：') + 1)) as Array<Record<string, unknown>>
      expect(receipts.map(({ actionId }) => actionId)).toEqual(['read-0', 'read-1', 'read-2'])
      expect(receipts.map(({ content }) => content)).toEqual(texts)
      const parallelLogs = store.listAuditLogs(project.id).filter(({ action, decision, metadataJson }) =>
        action === 'runtime.workspace_tool' && decision === 'allowed' && metadataJson.includes('"parallelReadBatch":true')
      )
      expect(parallelLogs).toHaveLength(3)
      expect(parallelLogs.map(({ metadataJson }) => (JSON.parse(metadataJson) as { actionId?: string }).actionId).sort())
        .toEqual(['read-0', 'read-1', 'read-2'])
    } finally {
      store.close()
    }
  })

  it('keeps write-then-read batches on the ordered path and preserves the read-after-write result', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const content = '输入资料原文'
      const inputPath = join(tempDir, 'ordered-input.txt')
      writeFileSync(inputPath, content, 'utf8')
      const inputAsset = store.createAsset({
        projectId: project.id, kind: 'document', filePath: inputPath, sha256: shaOf(content)
      })
      const task = store.createTask({
        projectId: project.id,
        title: '写入后读取保序',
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
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => {
          prompts.push(req.prompt)
          if (prompts.length === 1) {
            return respond(req, {
              actions: [
                {
                  actionId: 'write-first', action: 'tool', toolId: 'agent_write_delivery',
                  input: { key: 'delivery', body: '先写入的草稿正文' }
                },
                {
                  actionId: 'read-input', action: 'tool', toolId: 'agent_read_input',
                  input: { artifactId: inputAsset.id, offset: 0, maxBytes: 1024 }
                },
                {
                  actionId: 'read-draft', action: 'tool', toolId: 'agent_read_delivery',
                  input: { key: 'delivery', offset: 0, maxBytes: 1024 }
                }
              ]
            })
          }
          return respond(req, {
            actions: [
              { action: 'tool', toolId: 'agent_write_delivery', input: { key: 'delivery', body: '顺序读取后完成的正文' } },
              { action: 'finish', summary: '保序完成' }
            ]
          })
        }
      })
      expect(result.run.status, result.run.errorMessage ?? undefined).toBe('succeeded')
      const receiptLine = prompts[1].split('\n').find((line) => line.startsWith('上一轮宿主工具回执与错误'))!
      const receipts = JSON.parse(receiptLine.slice(receiptLine.indexOf('：') + 1)) as Array<Record<string, unknown>>
      expect(receipts.map(({ type }) => type)).toEqual(['delivery_written', 'input_chunk', 'delivery_chunk'])
      expect(receipts.map(({ actionId }) => actionId)).toEqual(['write-first', 'read-input', 'read-draft'])
      expect(receipts[2].content).toBe('先写入的草稿正文')
      const parallelLogs = store.listAuditLogs(project.id).filter(({ metadataJson }) =>
        metadataJson.includes('"parallelReadBatch":true')
      )
      expect(parallelLogs).toEqual([])
    } finally {
      store.close()
    }
  })

  it('parallelizes only the contiguous read run inside a mixed batch and keeps later write and finish ordered', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const texts = ['mixed source one', 'mixed source two']
      const inputIds = texts.map((text, index) => {
        const filePath = join(tempDir, `mixed-input-${index}.txt`)
        writeFileSync(filePath, text, 'utf8')
        return store.createAsset({
          projectId: project.id, kind: 'document', filePath, sha256: shaOf(text)
        }).id
      })
      const task = store.createTask({
        projectId: project.id,
        title: '混合批量按依赖执行',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: {
          ...genericDocumentExecution([]),
          runtimeMode: 'workspace',
          inputArtifactIds: inputIds
        }
      })
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => respond(req, {
          actions: [
            ...inputIds.map((id, index) => ({
              actionId: `mixed-read-${index}`, action: 'tool', toolId: 'agent_read_input',
              input: { artifactId: id, offset: 0, maxBytes: 1024 }
            })),
            {
              actionId: 'mixed-write', action: 'tool', toolId: 'agent_write_delivery',
              input: { key: 'delivery', body: '读取两份输入后写入的交付' }
            },
            { actionId: 'mixed-finish', action: 'finish', summary: '混合批量完成' }
          ]
        })
      })
      expect(result.run.status, result.run.errorMessage ?? undefined).toBe('succeeded')
      const parallelLogs = store.listAuditLogs(project.id).filter(({ action, decision, metadataJson }) =>
        action === 'runtime.workspace_tool' && decision === 'allowed' && metadataJson.includes('"parallelReadBatch":true')
      )
      expect(parallelLogs).toHaveLength(2)
      expect(parallelLogs.every(({ metadataJson }) => metadataJson.includes('"batchSize":2'))).toBe(true)
      expect(store.listTaskArtifacts(task.id)).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('stops a cancelled parallel read batch with one AbortError instead of writing results', async () => {
    const { store, guardrails, project, dataDir } = setup()
    try {
      const inputIds = ['cancel-a', 'cancel-b'].map((name) => {
        const filePath = join(tempDir, `${name}.txt`)
        writeFileSync(filePath, `content for ${name}`, 'utf8')
        return store.createAsset({
          projectId: project.id, kind: 'document', filePath, sha256: shaOf(`content for ${name}`)
        }).id
      })
      const execution: ExecutionWithWorkspaceLimits = {
        ...genericDocumentExecution([]),
        runtimeMode: 'workspace',
        inputArtifactIds: inputIds
      }
      const task = store.createTask({
        projectId: project.id,
        title: '并行读取取消',
        taskType: 'general',
        agentRole: 'coordinator',
        execution
      })
      const run = store.createAgentRun({
        taskId: task.id, projectId: project.id, agentRole: 'coordinator', runtimeId: 'cli_codex'
      })
      const workDir = join(dataDir, 'direct-cancel-run')
      mkdirSync(workDir, { recursive: true })
      const controller = new AbortController()
      const realInputs = loadArtifactInputs(store, task, execution)
      let started = 0
      let calls = 0
      const inputs = {
        ...realInputs,
        readChunkAsync: async (artifactId: string, offset = 0, maxBytes?: number) => {
          started += 1
          const chunk = await realInputs.readChunkAsync(artifactId, offset, maxBytes)
          if (started === inputIds.length) controller.abort()
          return chunk
        }
      }
      const cliRunner = (async (req: StructuredCliRequest<unknown>) => {
        calls += 1
        return {
          data: req.zodSchema.parse({
            actions: inputIds.map((id, index) => ({
              actionId: `cancel-read-${index}`, action: 'tool', toolId: 'agent_read_input',
              input: { artifactId: id, offset: 0, maxBytes: 1024 }
            }))
          }),
          rawOutput: '', modelUsed: 'fake-cancel-model', durationMs: 1
        }
      }) as unknown as typeof import('../runtime/cli-runner').runStructuredCli
      await expect(runWorkspaceAgent({
        store,
        task,
        runId: run.id,
        guardrails,
        request: {
          runtimeId: 'cli_codex',
          prompt: '读取后取消。',
          workDir,
          modelOverride: null,
          effort: null,
          logPath: join(workDir, 'run.log'),
          timeoutMs: 30_000,
          signal: controller.signal
        },
        cliRunner,
        outputs: execution.expectedOutputs,
        execution,
        artifactInputs: inputs
      })).rejects.toMatchObject({ name: 'AbortError' })
      expect(calls).toBe(1)
      expect(started).toBe(inputIds.length)
      expect(store.listAuditLogs(project.id).filter(({ action }) => action === 'runtime.workspace_tool')).toEqual([])
      expect(store.listTaskArtifacts(task.id)).toEqual([])
    } finally {
      store.close()
    }
  })
})
