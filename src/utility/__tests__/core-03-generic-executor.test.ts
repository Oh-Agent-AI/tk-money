import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SkillMeta } from '../../shared/contracts'
import { genericDocumentExecution, videoExecution } from '../../shared/execution'
import { readContentPackage } from '../acceptance/content-package'
import { runWorkflowLoop } from '../bot/workflow'
import { confirmPlan, previewPlan, previewPlanWithRuntime } from '../coordinator/planner'
import { AdeStore } from '../db/store'
import { cancelTaskRun, runTaskExecutor } from '../executor/task-executor'
import { buildGenericAgentPrompt } from '../executor/generic-agent'
import { setLocalProcessStopEvidence } from '../agent-session/stop-result'
import { isRunActive } from '../runtime/run-controller'
import { verifyPackageMedia } from '../media/ffprobe-ffmpeg'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import type { StructuredCliResult } from '../runtime/cli-runner'
import { runStructuredCli } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'
import type { WorkspacePromptReferenceTrace } from '../executor/artifact-input'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'

const SKILLS: SkillMeta[] = []

function sha256Of(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

let tempDir = ''

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = ''
})

function setup() {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-core03-'))
  const store = new AdeStore(':memory:')
  const guardrails = new GuardrailEngine(store, getToolSpec)
  seedVerifiedCodexObservation(store)
  return { store, guardrails, dataDir: tempDir }
}

function textRunner(body: string, outputs?: Array<{ key: string; kind: string; path?: string | null }>): typeof runStructuredCli {
  return async (req) => {
    const data = req.zodSchema.parse({
      summary: '已写好正文',
      body,
      outputs
    })
    return {
      data,
      rawOutput: body,
      modelUsed: 'fake-model',
      durationMs: 5
    } as StructuredCliResult<typeof data>
  }
}

describe('CORE-03 explicit execution and generic agent', () => {
  it('does not send a new generic text task through video replication, and stops at review', async () => {
    const { store, guardrails, dataDir } = setup()
    try {
      const project = store.createProject({
        name: '推广',
        category: '栏目',
        businessProfile: {
          domain: 'saas_growth',
          goal: 'awareness',
          purpose: 'promotion',
          skillIds: [],
          knowledgeRefs: []
        }
      })
      const task = store.createTask({
        projectId: project.id,
        taskType: 'content',
        title: '写一条介绍帖',
        description: '介绍产品能做什么，不要做视频。',
        agentRole: 'creative',
        execution: genericDocumentExecution([])
      })
      store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex' })
      let calls = 0
      const result = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: task.id,
        cliRunnerOverride: async (req) => {
          calls += 1
          expect(req.prompt).toContain('不要制作视频')
          expect(req.prompt).not.toContain('Oh Agent')
          return textRunner('这是一篇介绍正文，只谈功能和点击。')(req)
        }
      })
      expect(calls).toBe(1)
      expect(result.task.status).toBe('review')
      expect(result.task.status).not.toBe('done')
      expect(result.run.status).toBe('succeeded')
      expect(result.run.modelUsed).toBe('fake-model')
      expect(result.run.artifactIds).toHaveLength(1)
      expect(result.task.blockedReason ?? '').not.toMatch(/分镜|复刻/)
      const assets = store.listTaskArtifacts(task.id)
      expect(assets).toHaveLength(1)
      expect(assets[0].kind).toBe('document')
      expect(assets[0].projectId).toBe(project.id)
      expect(assets[0].runId).toBe(result.run.id)
      expect(readFileSync(assets[0].filePath, 'utf-8')).toContain('这是一篇介绍正文')
      expect(assets[0].sha256).toMatch(/^[a-f0-9]{64}$/)
    } finally {
      store.close()
    }
  })

  it('builds one output protocol per mode and keeps the shared permission denials', () => {
    const task = {
      title: '分析订单并写报告',
      deliverable: '研究报告与订单 CSV',
      description: '按订单明细统计，未知值留空，不要编造。',
      acceptanceCriteria: [],
      reviewFeedback: null
    }
    const report = { key: 'report', kind: 'document' as const, required: true, acceptanceCriteria: [] }
    const orders = {
      key: 'orders', kind: 'structured_data' as const, format: 'csv' as const,
      required: true, acceptanceCriteria: []
    }
    const text = buildGenericAgentPrompt({
      task, outputs: [report], workspace: false, acceptanceCriteria: [], project: null, referencesText: ''
    })
    expect(text).toContain('请只输出一个 JSON 对象，字段为 summary 和 body')
    expect(text).toContain('"key":"report"')
    expect(text).not.toContain('请只输出一个 JSON 对象，字段为 summary 和 deliveries')
    expect(text).not.toContain('受控工作区协议')
    expect(text).not.toContain('只交付文本或 Markdown 正文')
    expect(text).toContain('不要发布到任何平台')
    expect(text).toContain('不要花费广告预算')

    const research = buildGenericAgentPrompt({
      task, outputs: [report, orders], workspace: false, acceptanceCriteria: [], project: null, referencesText: ''
    })
    expect(research).toContain('请只输出一个 JSON 对象，字段为 summary 和 deliveries')
    expect(research).toContain('"key":"report"')
    expect(research).toContain('"key":"orders"')
    expect(research).toContain('format=csv')
    expect(research).toContain('scope（统计口径）')
    expect(research).toContain('schemaVersion:1')
    expect(research).not.toContain('只交付文本或 Markdown 正文')
    expect(research).not.toContain('受控工作区协议')

    const workspace = buildGenericAgentPrompt({
      task, outputs: [report, orders], workspace: true, acceptanceCriteria: [], project: null, referencesText: ''
    })
    expect(workspace).toContain('【受控工作区协议】')
    expect(workspace).toContain('agent_write_delivery')
    expect(workspace).toContain('scope（统计口径）')
    expect(workspace).not.toContain('请只输出一个 JSON 对象')
    expect(workspace).not.toContain('只交付文本或 Markdown 正文')
    expect(workspace).not.toContain('正文由宿主写入本次运行目录')
    expect(workspace).toContain('不要发布到任何平台')
  })

  it('executes a research-plus-CSV inference task with the multi-delivery JSON protocol', async () => {
    const { store, guardrails, dataDir } = setup()
    try {
      const project = store.createProject({ name: '订单研究', category: '软件' })
      store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex' })
      const task = store.createTask({
        projectId: project.id,
        title: '分析订单研究并导出 CSV',
        taskType: 'research',
        agentRole: 'research',
        execution: {
          ...genericDocumentExecution([]),
          expectedOutputs: [
            { key: 'report', kind: 'document', required: true, acceptanceCriteria: ['说明统计口径'] },
            { key: 'orders', kind: 'structured_data', format: 'csv', required: true, acceptanceCriteria: [] }
          ]
        }
      })
      let prompt = ''
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => {
          prompt = req.prompt
          return {
            data: req.zodSchema.parse({
              summary: '完成订单分析',
              deliveries: [
                { key: 'report', body: '# 订单研究\n统计口径：全部订单，未知值留空。' },
                {
                  key: 'orders',
                  body: JSON.stringify({
                    schemaVersion: 1,
                    source: '订单明细输入',
                    scope: '全部有效订单',
                    rows: [{ orderId: 'A-1', amount: 12.5 }, { orderId: 'A-2', amount: null }]
                  })
                }
              ]
            }),
            rawOutput: '', modelUsed: 'fixture-research-model', durationMs: 1
          }
        }
      })
      expect(prompt).toContain('请只输出一个 JSON 对象，字段为 summary 和 deliveries')
      expect(prompt).toContain('"key":"report"')
      expect(prompt).toContain('"key":"orders"')
      expect(prompt).toContain('scope（统计口径）')
      expect(prompt).not.toContain('只交付文本或 Markdown 正文')
      expect(prompt).not.toContain('【受控工作区协议】')
      expect(result.run.status, result.run.errorMessage ?? undefined).toBe('succeeded')
      const assets = store.listTaskArtifacts(task.id)
      expect(assets.map(({ kind }) => kind).sort()).toEqual(['document', 'structured_data'])
      const csv = assets.find(({ kind }) => kind === 'structured_data')!
      expect(csv.filePath.endsWith('.csv')).toBe(true)
      expect(readFileSync(csv.filePath, 'utf8')).toContain('"orderId","amount"')
      expect(JSON.parse(csv.metadataJson)).toMatchObject({ structuredOutputFormat: 'csv' })
    } finally {
      store.close()
    }
  })

  it('gives a workspace tool task only the workspace action protocol, with inputs, scope and keys', async () => {
    const { store, guardrails, dataDir } = setup()
    try {
      const project = store.createProject({ name: '订单工作区', category: '软件' })
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      const task = store.createTask({
        projectId: project.id,
        title: '分析订单并写报告',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: {
          ...genericDocumentExecution([]),
          runtimeMode: 'workspace',
          expectedOutputs: [
            { key: 'report', kind: 'document', required: true, acceptanceCriteria: ['说明输入来源与统计口径'] },
            { key: 'orders', kind: 'structured_data', format: 'csv', required: true, acceptanceCriteria: [] }
          ]
        }
      })
      let prompt = ''
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => {
          prompt = req.prompt
          return {
            data: req.zodSchema.parse({
              actions: [
                { action: 'tool', toolId: 'agent_write_delivery', input: { key: 'report', body: '# 报告\n来源与口径见下。' } },
                {
                  action: 'tool', toolId: 'agent_write_delivery',
                  input: {
                    key: 'orders',
                    body: JSON.stringify({
                      schemaVersion: 1,
                      source: '订单明细输入',
                      scope: '全部有效订单',
                      rows: [{ amount: 12.5 }]
                    })
                  }
                },
                { action: 'finish', summary: '报告与表格已完成' }
              ]
            }),
            rawOutput: '', modelUsed: 'fixture-workspace-model', durationMs: 1
          }
        }
      })
      expect(prompt).toContain('【受控工作区协议】')
      expect(prompt).toContain('"actions":[...]')
      expect(prompt).toContain('agent_write_delivery')
      expect(prompt).toContain('agent_read_input')
      expect(prompt).toContain('"key":"report"')
      expect(prompt).toContain('"key":"orders"')
      expect(prompt).toContain('scope（统计口径）')
      expect(prompt).not.toContain('请只输出一个 JSON 对象')
      expect(prompt).not.toContain('只交付文本或 Markdown 正文')
      expect(prompt).not.toContain('正文由宿主写入本次运行目录')
      expect(prompt).toContain('不要发布到任何平台')
      expect(prompt).toContain('不要花费广告预算')
      expect(result.run.status, result.run.errorMessage ?? undefined).toBe('succeeded')
    } finally {
      store.close()
    }
  })

  it('hands off verified upstream content and refuses to register a result if that input changes', async () => {
    const { store, guardrails, dataDir } = setup()
    try {
      const project = store.createProject({ name: '独立交接演练', category: '软件' })
      store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex' })
      store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex' })
      const parent = store.createTask({
        projectId: project.id, title: '找数据', taskType: 'research', agentRole: 'research',
        execution: genericDocumentExecution()
      })
      const verifiedFact = 'Unique upstream fact: 37 weekend trial registrations'
      const research = await runTaskExecutor({
        store, guardrails, dataDir, taskId: parent.id, cliRunnerOverride: textRunner(verifiedFact)
      })
      store.reviewTask({ taskId: parent.id, decision: 'approve' })
      const input = store.getAsset(research.run.artifactIds[0])!
      const child = store.createTask({
        projectId: project.id, parentTaskId: parent.id, title: '写文案', taskType: 'content', agentRole: 'creative',
        execution: genericDocumentExecution()
      })
      const success = await runTaskExecutor({
        store, guardrails, dataDir, taskId: child.id,
        cliRunnerOverride: async (req) => {
          const line = req.prompt.split('\n').find((segment) => segment.startsWith('[{"id":'))
          const [supplied] = JSON.parse(line ?? '[]')
          expect(supplied).toMatchObject({ id: input.id, version: input.versionNo, sha256: input.sha256 })
          expect(supplied.content.trim()).toBe(verifiedFact)
          return textRunner(`Evidence from ${supplied.id}: ${supplied.content.trim()}`)(req)
        }
      })
      expect(success.run.promptReferences).toContainEqual(expect.objectContaining({
        kind: 'artifact', id: input.id, contentHash: input.sha256,
        source: 'accepted_parent', status: 'included'
      }))
      expect(readFileSync(store.getAsset(success.run.artifactIds[0])!.filePath, 'utf8')).toContain(verifiedFact)

      const retry = await runTaskExecutor({
        store, guardrails, dataDir, taskId: child.id,
        cliRunnerOverride: async (req) => {
          writeFileSync(input.filePath, 'Edited after the Runtime received the input.')
          return textRunner('This result must not be registered.')(req)
        }
      })
      expect(retry.run.status).toBe('failed')
      expect(retry.run.errorMessage).toContain('在运行期间发生变化')
      expect(store.listTaskArtifacts(child.id)).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('requires each declared output and verifies the complete run bundle during approval', async () => {
    const { store, guardrails, dataDir } = setup()
    try {
      const project = store.createProject({ name: '多产物验收', category: '软件' })
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      const task = store.createTask({
        projectId: project.id, title: '交付文案、数据和内容包', taskType: 'general', agentRole: 'coordinator',
        execution: {
          ...genericDocumentExecution(),
          expectedOutputs: [
            { key: 'copy', kind: 'document', required: true, acceptanceCriteria: ['包含建议'] },
            { key: 'metrics', kind: 'structured_data', required: true, acceptanceCriteria: [] },
            { key: 'post', kind: 'content_package', required: true, acceptanceCriteria: [] }
          ]
        }
      })
      const copy = { key: 'copy', body: '试用引导文案' }
      const metrics = { key: 'metrics', body: JSON.stringify({
        schemaVersion: 1, source: '试点记录', scope: '首日', rows: [{ visits: 14 }]
      }) }
      const post = { key: 'post', body: '独立的正文，用于发布审批。' }
      const run = (deliveries: Array<{ key: string; body: string }>) => runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => {
          expect(req.prompt).toContain('"key":"metrics"')
          return {
            data: req.zodSchema.parse({ summary: '交付', deliveries }),
            rawOutput: '', modelUsed: 'stub', durationMs: 1
          }
        }
      })

      const partial = await run([copy, post])
      expect(partial.run.status).toBe('failed')
      expect(partial.run.errorMessage).toContain('缺少必需产物 metrics')
      expect(store.listTaskArtifacts(task.id)).toEqual([])

      const complete = await run([post, metrics, copy])
      expect(complete.task.status).toBe('review')
      expect(complete.run.artifactIds).toHaveLength(3)
      const assets = store.listTaskArtifacts(task.id)
      expect(assets.map(({ kind }) => kind).sort()).toEqual(['content_package', 'document', 'structured_data'])
      expect(store.getAsset(complete.task.targetArtifactId!)?.kind).toBe('content_package')
      const doc = assets.find(({ kind }) => kind === 'document')!
      const original = readFileSync(doc.filePath, 'utf8')
      writeFileSync(doc.filePath, 'Tampered secondary output')
      expect(() => store.reviewTask({ taskId: task.id, decision: 'approve' })).toThrow(/哈希/)
      expect(store.getTask(task.id)?.status).toBe('review')
      writeFileSync(doc.filePath, original)
      expect(store.reviewTask({ taskId: task.id, decision: 'approve' }).status).toBe('done')
    } finally {
      store.close()
    }
  })

  it('brokers workspace reads and writes, records receipts, and denies out-of-scope tool actions', async () => {
    const { store, guardrails, dataDir } = setup()
    try {
      const project = store.createProject({ name: '受控工具演练', category: '软件' })
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      const inputPath = join(dataDir, 'reference.md')
      const fact = 'Controlled input fact: 37 trial registrations'
      writeFileSync(inputPath, fact)
      const input = store.createAsset({
        projectId: project.id, kind: 'document', filePath: inputPath, sha256: sha256Of(inputPath)
      })
      const task = store.createTask({
        projectId: project.id, title: '交付有证据的文案', taskType: 'general', agentRole: 'coordinator',
        execution: {
          ...genericDocumentExecution(),
          runtimeMode: 'workspace',
          inputArtifactIds: [input.id]
        }
      })
      const turns: string[] = []
      const steps = [
        { action: 'tool', toolId: 'agent_read_input', key: input.id, body: null, summary: null },
        { action: 'tool', toolId: 'agent_write_delivery', key: 'delivery', body: fact, summary: null },
        { action: 'finish', toolId: null, key: null, body: null, summary: '已完成文案' }
      ]
      const complete = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async (req) => {
          expect(req.hostToolsOnly).toBe(true)
          expect(req.workDir).toMatch(/turn-\d+$/)
          turns.push(req.prompt)
          const step = steps[turns.length - 1]
          return { data: req.zodSchema.parse(step), rawOutput: '', modelUsed: 'stub', durationMs: 1 }
        }
      })
      expect(turns).toHaveLength(3)
      expect(turns[0]).not.toContain(fact)
      expect(turns[1]).toContain(fact)
      expect(turns[2]).toContain('宿主工具回执')
      expect(complete.task.status).toBe('review')
      expect(complete.run.promptReferences).toContainEqual(expect.objectContaining({
        kind: 'artifact', id: input.id, status: 'included', delivery: 'read',
        contentHash: input.sha256, source: 'imported_asset'
      }))
      const readTrace = complete.run.promptReferences?.find(({ kind, id }) => kind === 'artifact' && id === input.id) as
        | WorkspacePromptReferenceTrace
        | undefined
      expect(readTrace?.readRanges).toContainEqual(expect.objectContaining({
        offset: 0, size: Buffer.byteLength(fact), sha256: input.sha256
      }))
      expect(readFileSync(store.getAsset(complete.run.artifactIds[0])!.filePath, 'utf8')).toContain(fact)
      const receipts = store.listAuditLogs(project.id).filter(({ action }) => action === 'runtime.workspace_tool')
      expect(receipts.filter(({ decision }) => decision === 'allowed')).toHaveLength(2)

      for (const bad of [
        { toolId: 'ads_spend_execute', key: 'account', body: '1' },
        { toolId: 'tiktok_studio_publish', key: 'account', body: 'draft' },
        { toolId: 'agent_read_input', key: '../outside.md', body: null },
        { toolId: 'agent_write_delivery', key: '../outside.md', body: 'outside' }
      ]) {
        const failed = await runTaskExecutor({
          store, guardrails, dataDir, taskId: task.id,
          cliRunnerOverride: async (req) => ({
            data: req.zodSchema.parse({ ...bad, action: 'tool', summary: null }),
            rawOutput: '', modelUsed: 'stub', durationMs: 1
          })
        })
        expect(failed.run.status).toBe('failed')
        expect(failed.run.artifactIds).toEqual([])
      }
      const blocked = store.listAuditLogs(project.id).filter(({ action, decision }) =>
        action === 'runtime.workspace_tool' && decision === 'blocked'
      )
      expect(blocked).toHaveLength(4)
      expect(store.listTaskArtifacts(task.id)).toHaveLength(1)

      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_claude' })
      await expect(runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async () => { throw new Error('unexpected model invocation') }
      })).rejects.toThrow(/没有接入受控工作区模式/)
    } finally {
      store.close()
    }
  })

  it('checks the actual task role before dispatching an explicitly selected media executor', async () => {
    const { store, guardrails, dataDir } = setup()
    try {
      const project = store.createProject({ name: '工具授权演练', category: '软件' })
      const task = store.createTask({
        projectId: project.id, title: '请求视频能力', taskType: 'content', agentRole: 'research',
        execution: videoExecution('video_replication')
      })
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async () => { throw new Error('unauthorized model invocation') }
      })
      expect(result.run.status).toBe('failed')
      expect(result.run.errorMessage).toContain('research 无权调用工具 export_jianying_and_ffmpeg')
      expect(store.listTaskArtifacts(task.id)).toEqual([])
    } finally {
      store.close()
    }
  })

  it('plans and assembles an authorized local SaaS demo from ordered clips without a benchmark', async () => {
    const { store, guardrails, dataDir } = setup()
    try {
      const project = store.createProject({
        name: '演示视频', category: '软件', businessProfile: { domain: 'saas_growth', purpose: 'promotion' }
      })
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_claude' })
      const clipIds = ['red', 'blue'].map((color) => {
        const filePath = join(dataDir, `${color}.mp4`)
        execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=96x64:r=30:d=0.5`,
          '-threads', '1', '-c:v', 'mpeg4', filePath])
        return store.createAsset({ projectId: project.id, kind: 'raw_footage', filePath, sha256: sha256Of(filePath) }).id
      })
      const preview = await previewPlanWithRuntime(
        store, [], project.id, '将已登记素材剪成产品演示', undefined, dataDir,
        async (req) => ({
          data: req.zodSchema.parse({
            summary: '按两个演示片段制作视频',
            items: [{
              key: 'demo', title: '制作产品演示视频', deliverable: '演示 MP4', description: '按指定顺序拼接',
              taskType: 'content', agentRole: 'creative', accountTrackId: null, skuId: null, skills: [],
              estimatedCostUsd: 0, requiresHumanConfirm: false, humanConfirmNote: null, dependsOnKey: null,
              execution: {
                mode: 'builtin', executorId: 'video_assembly', runtimeId: 'local_builtin', inputArtifactIds: clipIds,
                expectedOutputs: [{ key: 'video', kind: 'video', required: true, acceptanceCriteria: [] }]
              }
            }]
          }), rawOutput: '', modelUsed: 'fixture-planner', durationMs: 1
        })
      )
      const [task] = confirmPlan(store, { projectId: project.id, previewToken: preview.previewToken }).createdTasks
      const completed = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id,
        cliRunnerOverride: async () => { throw new Error('unexpected model invocation') }
      })
      expect(completed.run.runtimeId).toBe('local_builtin')
      expect(completed.task.status, completed.run.errorMessage ?? undefined).toBe('review')
      const asset = store.getAsset(completed.run.artifactIds[0])!
      expect(asset).toMatchObject({ kind: 'generated_video', verificationStatus: 'verified' })
      expect(JSON.parse(asset.metadataJson).sourceVersions.map(({ assetId }: { assetId: string }) => assetId)).toEqual(clipIds)
      expect(await verifyPackageMedia(asset.filePath, false)).toMatchObject({ width: 1280, height: 720 })
      const samplePixel = (seconds: string) => execFileSync('ffmpeg', [
        '-v', 'error', '-ss', seconds, '-i', asset.filePath, '-frames:v', '1',
        '-vf', 'scale=1:1', '-threads', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'
      ])
      const red = samplePixel('0.2')
      const blue = samplePixel('0.7')
      expect(red[0]).toBeGreaterThan(red[2])
      expect(blue[2]).toBeGreaterThan(blue[0])
      expect(store.getMonthlySpend({ projectId: project.id })).toBe(0)
      expect(store.reviewTask({ taskId: task.id, decision: 'approve' }).status).toBe('done')

      const changedInput = store.getAsset(clipIds[0])!
      writeFileSync(changedInput.filePath, 'changed video')
      const revised = store.createTask({
        projectId: project.id, title: '重跑演示', taskType: 'content', agentRole: 'creative', execution: task.execution
      })
      const failure = await runTaskExecutor({ store, guardrails, dataDir, taskId: revised.id })
      expect(failure.run.errorMessage).toContain('哈希与登记版本不一致')
      expect(store.listTaskArtifacts(revised.id)).toEqual([])
    } finally {
      store.close()
    }
  }, 30_000)

  it('accepts copy, a captured PNG and safe CSV together, with no partial registration', async () => {
    const { store, guardrails, dataDir } = setup()
    try {
      const project = store.createProject({
        name: '演示交付', category: '软件', businessProfile: { domain: 'saas_growth', purpose: 'promotion' }
      })
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex' })
      const clipPath = join(dataDir, 'demo.mp4')
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=96x64:r=30:d=0.6',
        '-threads', '1', '-c:v', 'mpeg4', clipPath])
      const clip = store.createAsset({
        projectId: project.id, kind: 'raw_footage', filePath: clipPath, sha256: sha256Of(clipPath), durationMs: 600
      })
      const preview = await previewPlanWithRuntime(store, [], project.id, '交付介绍、视频截图与 CSV', undefined, dataDir,
        async (req) => ({
          data: req.zodSchema.parse({
            summary: '同一任务交付三项',
            items: [{
              key: 'bundle', title: '产品图文数据', deliverable: '文案、PNG、CSV', description: '使用已登记素材',
              taskType: 'content', agentRole: 'creative', accountTrackId: null, skuId: null, skills: [],
              estimatedCostUsd: 0, requiresHumanConfirm: false, humanConfirmNote: null, dependsOnKey: null,
              execution: {
                mode: 'agent', executorId: 'generic_agent', runtimeMode: 'workspace', runtimeId: 'cli_codex',
                inputArtifactIds: [clip.id],
                expectedOutputs: [
                  { key: 'copy', kind: 'document', required: true, acceptanceCriteria: [] },
                  { key: 'shot', kind: 'image', required: true, acceptanceCriteria: [] },
                  { key: 'data', kind: 'structured_data', format: 'csv', required: true, acceptanceCriteria: [] }
                ]
              }
            }]
          }), rawOutput: '', modelUsed: 'fixture', durationMs: 1
        }))
      const [task] = confirmPlan(store, { projectId: project.id, previewToken: preview.previewToken }).createdTasks
      const text = { action: 'tool', toolId: 'agent_write_delivery', key: 'copy', body: '产品使用说明', summary: null }
      const capture = {
        action: 'tool', toolId: 'agent_capture_frame', key: 'shot',
        body: JSON.stringify({ artifactId: clip.id, seconds: 0.2 }), summary: null
      }
      const table = {
        action: 'tool', toolId: 'agent_write_delivery', key: 'data', summary: null,
        body: JSON.stringify({
          schemaVersion: 1, source: 'fixture', scope: '首日',
          rows: [{ visits: 14, note: '=1+1' }, { visits: -4, note: '说明, "原文"' }]
        })
      }
      const finish = { action: 'finish', toolId: null, key: null, body: null, summary: '已交付三项' }
      const prompts: string[] = []
      const run = (actions: object[]) => {
        prompts.length = 0
        let turn = 0
        return runTaskExecutor({
          store, guardrails, dataDir, taskId: task.id,
          cliRunnerOverride: async (req) => {
            prompts.push(req.prompt)
            return { data: req.zodSchema.parse(actions[turn++] ?? finish), rawOutput: '', modelUsed: 'fixture', durationMs: 1 }
          }
        })
      }
      const fakeImage = await run([{ ...text, key: 'shot' }, finish])
      expect(fakeImage.run.status).toBe('failed')
      expect(prompts[1]).toContain('UNKNOWN_OUTPUT_KEY')
      const incomplete = await run([text, capture, finish])
      expect(incomplete.run.status).toBe('failed')
      expect(prompts[3]).toContain('缺少必需输出：data')
      expect(store.listTaskArtifacts(task.id)).toEqual([])

      const completed = await run([text, capture, table, finish])
      expect(completed.task.status, completed.run.errorMessage ?? undefined).toBe('review')
      expect(completed.run.artifactIds).toHaveLength(3)
      const assets = store.listTaskArtifacts(task.id)
      const image = assets.find(({ kind }) => kind === 'image')!
      expect(await verifyPackageMedia(image.filePath, true)).toBeNull()
      expect(JSON.parse(image.metadataJson).capture).toMatchObject({ artifactId: clip.id, seconds: 0.2, sha256: clip.sha256 })
      const csv = assets.find(({ kind }) => kind === 'structured_data')!
      expect(csv.filePath.endsWith('.csv')).toBe(true)
      const lines = readFileSync(csv.filePath, 'utf8').split('\r\n')
      expect(lines[0]).toBe('"visits","note"')
      expect(lines[1]).toContain(String.fromCharCode(39) + '=1+1')
      expect(lines[2]).toContain('"说明, ""原文')
      expect(store.reviewTask({ taskId: task.id, decision: 'approve' }).status).toBe('done')
    } finally {
      store.close()
    }
  })

  it('keeps a historical video task on the video path', async () => {
    const { store, guardrails, dataDir } = setup()
    try {
      const project = store.createProject({ name: '历史童鞋', category: '童鞋' })
      const legacy = store.createTask({
        projectId: project.id,
        taskType: 'content',
        title: '旧的复刻任务',
        agentRole: 'creative'
      })
      expect(legacy.execution).toBeNull()
      let calls = 0
      const legacyResult = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: legacy.id,
        cliRunnerOverride: async () => {
          calls += 1
          throw new Error('历史视频任务不应调用通用文本')
        }
      })
      expect(calls).toBe(0)
      expect(legacyResult.task.status).toBe('needs_you')
      expect(legacyResult.task.blockedReason).toMatch(/分镜蓝图/)
      expect(store.listTaskArtifacts(legacy.id)).toHaveLength(0)

      const explicitVideo = store.createTask({
        projectId: project.id,
        taskType: 'content',
        title: '新的视频任务仍走复刻',
        agentRole: 'creative',
        execution: videoExecution('video_replication', [])
      })
      const videoResult = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: explicitVideo.id,
        cliRunnerOverride: async () => {
          calls += 1
          throw new Error('视频路径不应调用通用文本')
        }
      })
      expect(calls).toBe(0)
      expect(videoResult.task.blockedReason).toMatch(/分镜蓝图/)
    } finally {
      store.close()
    }
  })

  it('blocks a missing capability instead of falling back to video or commerce', async () => {
    const { store, guardrails, dataDir } = setup()
    try {
      const project = store.createProject({ name: '推广', category: '栏目' })
      const task = store.createTask({
        projectId: project.id,
        taskType: 'content',
        title: '需要图片的任务',
        agentRole: 'creative',
        execution: {
          mode: 'agent',
          executorId: 'generic_agent',
          runtimeBindingId: null,
          skillIds: [],
          inputArtifactIds: [],
          expectedOutputs: [
            { key: 'picture', kind: 'image', required: true, acceptanceCriteria: ['一张图'] }
          ]
        }
      })
      let calls = 0
      const blocked = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: task.id,
        cliRunnerOverride: async () => {
          calls += 1
          throw new Error('不应调用')
        }
      })
      expect(calls).toBe(0)
      expect(blocked.task.status).toBe('needs_you')
      expect(blocked.run.status).toBe('failed')
      expect(blocked.task.blockedReason).toMatch(/没有匹配的执行能力/)
      expect(blocked.task.blockedReason).toMatch(/不会改走视频复刻/)
      expect(blocked.task.blockedReason).not.toMatch(/分镜蓝图/)
      expect(store.listTaskArtifacts(task.id)).toHaveLength(0)

      const builtin = store.createTask({
        projectId: project.id,
        taskType: 'content',
        title: '没有内置能力',
        agentRole: 'creative',
        execution: {
          mode: 'builtin',
          executorId: 'video_replication',
          runtimeBindingId: null,
          skillIds: [],
          inputArtifactIds: [],
          expectedOutputs: []
        }
      })
      const builtinResult = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: builtin.id
      })
      expect(builtinResult.task.status).toBe('needs_you')
      expect(builtinResult.task.blockedReason).toMatch(/builtin/)
      expect(builtinResult.task.blockedReason).toMatch(/不会改走视频复刻或带货/)
      expect(store.listTaskArtifacts(builtin.id)).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('records missing output, timeout, cancel, unavailable runtime, and a bad path', async () => {
    const { store, guardrails, dataDir } = setup()
    try {
      const project = store.createProject({ name: '推广', category: '栏目' })
      store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex' })

      const unavailable = store.createTask({
        projectId: project.id,
        taskType: 'research',
        title: '没有运行时',
        agentRole: 'coordinator',
        execution: genericDocumentExecution([])
      })
      await expect(
        runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: unavailable.id,
          cliRunnerOverride: async () => {
            throw new Error('不应调用不可用运行时')
          }
        })
      ).rejects.toThrow(/没有可用的 Agent/)
      const blocked = store.getTask(unavailable.id)
      expect(blocked?.status).toBe('needs_you')
      expect(blocked?.status).not.toBe('failed')
      expect(blocked?.blockedReason).toMatch(/local_builtin/)
      expect(blocked?.blockedReason).toMatch(/不会改走视频复刻或带货/)
      expect(store.listAgentRuns(unavailable.id)).toHaveLength(0)
      expect(store.listTaskArtifacts(unavailable.id)).toHaveLength(0)

      const empty = store.createTask({
        projectId: project.id,
        taskType: 'research',
        title: '空正文',
        agentRole: 'research',
        execution: genericDocumentExecution([])
      })
      const emptyResult = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: empty.id,
        cliRunnerOverride: textRunner('   ')
      })
      expect(emptyResult.task.status).toBe('failed')
      expect(emptyResult.run.errorMessage).toMatch(/没有必需的正文输出/)
      expect(store.listTaskArtifacts(empty.id)).toHaveLength(0)

      const escaped = store.createTask({
        projectId: project.id,
        taskType: 'research',
        title: '非法路径',
        agentRole: 'research',
        execution: genericDocumentExecution([])
      })
      const outside = join(tempDir, 'other-project.md')
      writeFileSync(outside, '不属于这次运行', 'utf-8')
      const escapedResult = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: escaped.id,
        cliRunnerOverride: textRunner('看起来成功了', [
          { key: 'delivery', kind: 'document', path: outside }
        ])
      })
      expect(escapedResult.task.status).toBe('failed')
      expect(escapedResult.run.errorMessage).toMatch(/不在本次 Run 目录内/)
      expect(store.listTaskArtifacts(escaped.id)).toHaveLength(0)

      const timed = store.createTask({
        projectId: project.id,
        taskType: 'research',
        title: '超时',
        agentRole: 'research',
        execution: genericDocumentExecution([])
      })
      const timedResult = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: timed.id,
        cliRunnerOverride: async () => {
          throw new Error('CLI runtime "cli_codex" timed out after 180000ms')
        }
      })
      expect(timedResult.task.status).toBe('failed')
      expect(timedResult.run.status).toBe('failed')
      expect(timedResult.run.errorMessage).toMatch(/timed out/)

      const duplicate = store.createTask({
        projectId: project.id,
        taskType: 'research',
        title: '重复触发',
        agentRole: 'research',
        execution: genericDocumentExecution([])
      })
      store.createAgentRun({
        taskId: duplicate.id,
        projectId: project.id,
        agentRole: 'research',
        status: 'running'
      })
      await expect(
        runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: duplicate.id,
          cliRunnerOverride: textRunner('不应开始第二次')
        })
      ).rejects.toThrow(/已有执行中的 Run/)
      expect(store.listAgentRuns(duplicate.id).filter((run) => run.status === 'running')).toHaveLength(1)

      const cancelTask = store.createTask({
        projectId: project.id,
        taskType: 'research',
        title: '取消',
        agentRole: 'research',
        execution: genericDocumentExecution([])
      })
      const pending = runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: cancelTask.id,
        cliRunnerOverride: async (req) => {
          setLocalProcessStopEvidence(req.signal, {
            started: true,
            processExited: false,
            detail: '测试子进程已启动'
          })
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => resolve(), 20_000)
            const abort = () => {
              clearTimeout(timer)
              setLocalProcessStopEvidence(req.signal, {
                started: true,
                processExited: true,
                detail: '测试子进程在取消后已退出'
              })
              const err = new Error('aborted')
              err.name = 'AbortError'
              reject(err)
            }
            if (req.signal?.aborted) {
              abort()
              return
            }
            req.signal?.addEventListener('abort', abort, { once: true })
          })
          return textRunner('不应交付')(req)
        }
      })
      const started = Date.now()
      let runningId: string | null = null
      while (Date.now() - started < 5_000) {
        runningId = store.listAgentRuns(cancelTask.id).find((run) => run.status === 'running')?.id ?? null
        if (runningId && isRunActive(runningId)) break
        await new Promise((resolve) => setTimeout(resolve, 15))
      }
      expect(runningId && isRunActive(runningId)).toBe(true)
      cancelTaskRun(store, runningId!)
      const cancelled = await pending
      expect(cancelled.run.status).toBe('cancelled')
      expect(cancelled.task.status).not.toBe('done')
      expect(cancelled.task.status).not.toBe('review')
      expect(store.listTaskArtifacts(cancelTask.id)).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('plans promotion text through the generic executor and keeps ecommerce video explicit', async () => {
    const { store, guardrails, dataDir } = setup()
    try {
      const promotion = store.createProject({
        name: 'X 栏目',
        category: '栏目',
        businessProfile: {
          domain: 'creator',
          goal: 'traffic',
          purpose: 'promotion',
          skillIds: [],
          knowledgeRefs: []
        }
      })
      store.createAccountTrack({
        projectId: promotion.id,
        name: '主号',
        platform: 'x',
        accountKind: 'x_profile',
        stage: 'warmup'
      })
      const preview = previewPlan(store, SKILLS, promotion.id, '写一条介绍')
      const draft = preview.items.find((item) => item.taskType !== 'publish')
      const publish = preview.items.find((item) => item.taskType === 'publish')
      expect(draft?.execution?.executorId).toBe('generic_agent')
      expect(draft?.execution?.mode).toBe('agent')
      expect(publish?.execution?.mode).toBe('human')
      expect(preview.items.every((item) => item.execution?.executorId !== 'video_replication')).toBe(true)

      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      const confirmed = confirmPlan(store, { previewToken: preview.previewToken, projectId: promotion.id })
      const draftTask = confirmed.createdTasks.find((task) => task.taskType !== 'publish')
      expect(draftTask?.execution?.executorId).toBe('generic_agent')
      expect(draftTask?.agentRole).not.toBe('creative')
      const executed = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: draftTask!.id,
        cliRunnerOverride: textRunner('栏目介绍，只看播放和点击。')
      })
      expect(executed.task.status).toBe('review')
      const artifact = store.listTaskArtifacts(draftTask!.id)[0]
      expect(artifact.kind).toBe('content_package')
      expect(artifact.runId).toBe(executed.run.id)
      expect(readContentPackage(artifact)).toMatchObject({
        type: 'text',
        body: '栏目介绍，只看播放和点击。',
        media: [],
        contentHash: expect.stringMatching(/^[a-f0-9]{64}$/)
      })
      expect(() => store.transitionTask({ taskId: draftTask!.id, toStatus: 'done' })).toThrow(/人工验收/)
      expect(() => store.reviewTask({ taskId: draftTask!.id, decision: 'approve', actor: 'bot' })).toThrow(/用户/)
      const manifestBytes = readFileSync(artifact.filePath)
      writeFileSync(artifact.filePath, manifestBytes.toString('utf8').replace('栏目介绍', '修改后的介绍'))
      expect(() => store.reviewTask({ taskId: draftTask!.id, decision: 'approve' })).toThrow(/哈希/)
      expect(store.getTask(draftTask!.id)?.status).toBe('review')
      writeFileSync(artifact.filePath, manifestBytes)
      expect(store.reviewTask({ taskId: draftTask!.id, decision: 'approve' }).status).toBe('done')

      const shop = store.createProject({ name: '童鞋', category: '童鞋' })
      store.createAccountTrack({
        projectId: shop.id,
        name: '卖货号',
        platform: 'tiktok',
        accountKind: 'tiktok_marketing',
        stage: 'selling'
      })
      const shopPreview = previewPlan(store, SKILLS, shop.id, '做一条带货视频')
      const creative = shopPreview.items.find((item) => item.agentRole === 'creative')
      expect(creative?.execution?.executorId).toBe('video_replication')
      const shopTasks = confirmPlan(store, { previewToken: shopPreview.previewToken, projectId: shop.id })
      const creativeTask = shopTasks.createdTasks.find((task) => task.agentRole === 'creative')
      expect(creativeTask?.execution?.executorId).toBe('video_replication')
      const videoResult = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: creativeTask!.id
      })
      expect(videoResult.task.blockedReason).toMatch(/分镜蓝图/)
    } finally {
      store.close()
    }
  })

  it('validates structured delivery rows and preserves unknown values until human review', async () => {
    const { store, dataDir, guardrails } = setup()
    try {
      const projectId = store.createProject({ name: '结构化证据', category: '栏目' }).id
      const execution = {
        ...genericDocumentExecution([]),
        expectedOutputs: [{ key: 'metrics', kind: 'structured_data' as const, required: true, acceptanceCriteria: [] }]
      }
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      const task = store.createTask({
        title: '已记录的表现', projectId, taskType: 'general', agentRole: 'coordinator', execution
      })
      const base = { store, dataDir, guardrails, taskId: task.id }
      const failed = await runTaskExecutor({ ...base, cliRunnerOverride: textRunner('{"rows":[{}]}') })
      expect(failed.run.status).toBe('failed')
      expect(store.listTaskArtifacts(task.id)).toEqual([])
      store.transitionTask({ taskId: task.id, toStatus: 'todo' })
      const delivered = await runTaskExecutor({
        ...base,
        cliRunnerOverride: textRunner(JSON.stringify({
          schemaVersion: 1, source: '人工导出', scope: '测试期日级汇总', rows: [{ views: 0, clicks: null }]
        }))
      })
      expect(delivered.task.status).toBe('review')
      const asset = store.listTaskArtifacts(task.id)[0]
      expect(asset.kind).toBe('structured_data')
      expect(JSON.parse(readFileSync(asset.filePath, 'utf8')).rows).toEqual([{ views: 0, clicks: null }])
      expect(store.reviewTask({ taskId: task.id, decision: 'approve' }).status).toBe('done')
    } finally {
      store.close()
    }
  })

  it('accepts a content generic document and still requires a verified video for video content', async () => {
    const { store, guardrails, dataDir } = setup()
    try {
      const project = store.createProject({ name: '文案', category: '栏目' })
      const textTask = store.createTask({
        projectId: project.id,
        taskType: 'content',
        title: 'X 文案',
        agentRole: 'creative',
        execution: genericDocumentExecution([])
      })
      store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex' })
      const drafted = await runTaskExecutor({
        store,
        guardrails,
        dataDir,
        taskId: textTask.id,
        cliRunnerOverride: textRunner('一条可以发出去的介绍。')
      })
      expect(drafted.task.status).toBe('review')
      const accepted = store.reviewTask({
        taskId: textTask.id,
        decision: 'approve',
        feedback: '文案可以用'
      })
      expect(accepted.status).toBe('done')
      const document = store.listTaskArtifacts(textTask.id)[0]
      expect(document.kind).toBe('document')
      expect(document.verificationStatus).toBe('verified')

      const historical = store.createTask({
        projectId: project.id,
        taskType: 'content',
        title: '旧的视频任务',
        agentRole: 'creative'
      })
      const notePath = join(dataDir, 'not-a-video.md')
      writeFileSync(notePath, '只有文字，不是成片', 'utf-8')
      store.createAsset({
        projectId: project.id,
        taskId: historical.id,
        kind: 'document',
        filePath: notePath,
        sha256: sha256Of(notePath),
        outputLabel: '文档'
      })
      store.transitionTask({ taskId: historical.id, toStatus: 'review', actor: 'user' })
      expect(() =>
        store.reviewTask({ taskId: historical.id, decision: 'approve', feedback: '当成片收下' })
      ).toThrow(/缺少已通过技术核验的成片/)
      expect(store.getTask(historical.id)?.status).toBe('review')

      const explicitVideo = store.createTask({
        projectId: project.id,
        taskType: 'content',
        title: '显式复刻',
        agentRole: 'creative',
        execution: videoExecution('video_replication')
      })
      store.createAsset({
        projectId: project.id,
        taskId: explicitVideo.id,
        kind: 'document',
        filePath: notePath,
        sha256: sha256Of(notePath),
        outputLabel: '文档'
      })
      store.transitionTask({ taskId: explicitVideo.id, toStatus: 'review', actor: 'user' })
      expect(() =>
        store.reviewTask({ taskId: explicitVideo.id, decision: 'approve', feedback: '当成片收下' })
      ).toThrow(/缺少已通过技术核验的成片/)

      const clipPath = join(dataDir, 'clip.mp4')
      writeFileSync(clipPath, 'fake-mp4-bytes', 'utf-8')
      const clip = store.createAsset({
        projectId: project.id,
        taskId: explicitVideo.id,
        kind: 'generated_video',
        filePath: clipPath,
        sha256: sha256Of(clipPath),
        outputLabel: '成片',
        verificationStatus: 'pending_verification',
        durationMs: 1000
      })
      store.updateTask({ taskId: explicitVideo.id, targetArtifactId: clip.id, actor: 'user' })
      expect(() =>
        store.reviewTask({ taskId: explicitVideo.id, decision: 'approve', feedback: '还没核验' })
      ).toThrow(/技术核验/)

      store.db
        .prepare("UPDATE assets SET verification_status = 'verified', duration_ms = 15000 WHERE id = ?")
        .run(clip.id)
      const videoAccepted = store.reviewTask({
        taskId: explicitVideo.id,
        decision: 'approve',
        feedback: '成片可以'
      })
      expect(videoAccepted.status).toBe('done')
      expect(store.getAsset(clip.id)?.verificationStatus).toBe('verified')
    } finally {
      store.close()
    }
  })

  it('does not start the default promotion draft when coordinator is local_builtin', async () => {
    const { store, guardrails, dataDir } = setup()
    try {
      const project = store.createProject({
        name: '默认推广',
        category: '栏目',
        businessProfile: {
          domain: 'creator',
          goal: 'traffic',
          purpose: 'promotion',
          skillIds: [],
          knowledgeRefs: []
        }
      })
      store.createAccountTrack({
        projectId: project.id,
        name: '主号',
        platform: 'x',
        accountKind: 'x_profile',
        stage: 'warmup'
      })
      expect(store.getRuntimeBinding('coordinator', project.id).runtimeId).toBe('local_builtin')
      const preview = previewPlan(store, SKILLS, project.id, '写一条介绍')
      // Confirmation validates Runtime availability for every automatically executable contract.
      expect(() => confirmPlan(store, { previewToken: preview.previewToken, projectId: project.id }))
        .toThrow(/没有可用的 Agent/)
      const draft = store.createTask({
        projectId: project.id,
        title: '默认推广草稿',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: genericDocumentExecution([])
      })
      let runCalls = 0
      await runWorkflowLoop({
        store,
        guardrails,
        dataDir,
        projectId: project.id,
        runTask: async () => {
          runCalls += 1
          throw new Error('不应在没有可用 Agent 时启动执行')
        },
        isCancelled: () => false,
        failureCounts: new Map()
      })
      expect(runCalls).toBe(0)
      const blocked = store.getTask(draft.id)
      expect(blocked?.status).toBe('needs_you')
      expect(blocked?.blockedReason).toMatch(/local_builtin/)
      expect(blocked?.blockedReason).toMatch(/通用文本执行不会开始/)
      expect(blocked?.blockedReason).toMatch(/不会改走视频复刻或带货/)
      expect(store.listAgentRuns(draft.id)).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('reaches review for a promotion draft once coordinator is bound to a brain CLI', async () => {
    const { store, guardrails, dataDir } = setup()
    try {
      const project = store.createProject({
        name: '已绑定推广',
        category: '栏目',
        businessProfile: {
          domain: 'creator',
          goal: 'traffic',
          purpose: 'promotion',
          skillIds: [],
          knowledgeRefs: []
        }
      })
      store.createAccountTrack({
        projectId: project.id,
        name: '主号',
        platform: 'x',
        accountKind: 'x_profile',
        stage: 'warmup'
      })
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      const preview = previewPlan(store, SKILLS, project.id, '写一条介绍')
      const confirmed = confirmPlan(store, { previewToken: preview.previewToken, projectId: project.id })
      const draft = confirmed.createdTasks.find((task) => task.execution?.executorId === 'generic_agent')
      await runWorkflowLoop({
        store,
        guardrails,
        dataDir,
        projectId: project.id,
        runTask: (options) =>
          runTaskExecutor({
            ...options,
            cliRunnerOverride: textRunner('注入的正文，不是一次真实 CLI 调用。')
          }),
        isCancelled: () => false,
        failureCounts: new Map()
      })
      const reviewed = store.getTask(draft!.id)
      expect(reviewed?.status).toBe('review')
      expect(store.listAgentRuns(draft!.id)[0]?.status).toBe('succeeded')
      expect(readFileSync(store.listTaskArtifacts(draft!.id)[0].filePath, 'utf-8')).toContain(
        '注入的正文'
      )
    } finally {
      store.close()
    }
  })

  it('sends a task with no builtin capability to needs_you from the workflow', async () => {
    const { store, guardrails, dataDir } = setup()
    try {
      const project = store.createProject({ name: '推广', category: '栏目' })
      const task = store.createTask({
        projectId: project.id,
        title: '没有内置步骤',
        agentRole: 'creative',
        execution: {
          mode: 'builtin',
          executorId: null,
          runtimeBindingId: null,
          skillIds: [],
          inputArtifactIds: [],
          expectedOutputs: []
        }
      })
      await runWorkflowLoop({
        store,
        guardrails,
        dataDir,
        projectId: project.id,
        runTask: async () => {
          throw new Error('不应派给视频执行器')
        },
        isCancelled: () => false,
        failureCounts: new Map()
      })
      const updated = store.getTask(task.id)
      expect(updated?.status).toBe('needs_you')
      expect(updated?.blockedReason).toMatch(/没有匹配的内置能力/)
      expect(updated?.blockedReason).toMatch(/不会改走视频复刻或带货/)
    } finally {
      store.close()
    }
  })
})
