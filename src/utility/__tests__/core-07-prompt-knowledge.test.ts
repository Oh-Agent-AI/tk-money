import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SkillMeta } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import { previewPlanWithRuntime } from '../coordinator/planner'
import { AdeStore } from '../db/store'
import { runTaskExecutor } from '../executor/task-executor'
import { promptContentHash } from '../executor/skill-prompt'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'ade-prompt-trace-'))
  const store = new AdeStore(':memory:')
  const project = store.createProject({
    name: '推广试点', category: '软件',
    businessProfile: {
      domain: 'saas_growth', purpose: 'promotion', goal: 'awareness',
      knowledgeRefs: ['saas-promotion', '../private/OTHER.md']
    }
  })
  const account = store.createAccountTrack({
    projectId: project.id, platform: 'x', name: 'X', accountKind: 'x_profile', stage: 'warmup'
  })
  const skill: SkillMeta = {
    id: 'content-copywriting', name: '稿件手册', description: '试点文案和证据方法', scope: 'custom',
    filePath: '/skills/content-copywriting.md', platforms: [], stages: [], version: '7',
    content: '已确认手册全文：只使用用户给出的产品事实。'
  }
  return {
    store, project, account, dataDir, skill,
    close: () => { store.close(); rmSync(dataDir, { recursive: true, force: true }) }
  }
}

describe('CORE-07 prompt reference evidence', () => {
  it('indexes scoped knowledge and only current project memory, then plans an X content package', async () => {
    const f = setup()
    try {
      const foreign = f.store.createProject({ name: '其他项目', category: '其他' })
      f.store.createProjectMemory({ projectId: f.project.id, content: '本项目审阅后才发布', source: 'ceo' })
      f.store.createProjectMemory({ projectId: foreign.id, content: '跨项目私有资料', source: 'ceo' })
      f.store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      f.store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex' })
      const execution = {
        mode: 'agent', executorId: 'generic_agent', runtimeId: 'cli_codex', inputArtifactIds: [],
        expectedOutputs: [{ key: 'post', kind: 'content_package', required: true, acceptanceCriteria: [] }]
      }
      let attempts = 0
      const result = await previewPlanWithRuntime(f.store, [f.skill], f.project.id, '做 X 推广', undefined, f.dataDir,
        async (req) => {
          attempts++
          if (attempts === 2) expect(req.prompt).toContain('"code":"APPROVAL_REQUIRED"')
          expect(req.prompt).toContain('saas-promotion')
          expect(req.prompt).toContain(f.skill.description)
          expect(req.prompt).not.toContain(f.skill.content)
          expect(req.prompt).not.toContain('跨项目私有资料')
          expect(req.prompt).toContain('本项目审阅后才发布')
          expect(req.prompt).not.toContain('电商视频的产物与经营证据')
          const shared = {
            accountTrackId: f.account.id, skuId: null, skills: [], estimatedCostUsd: 0,
            requiresHumanConfirm: false, humanConfirmNote: null, description: '介绍真实功能'
          }
          return {
            data: req.zodSchema.parse({
              summary: 'X 文案与人工发布',
              items: [
                { ...shared, key: 'draft', title: '写介绍', deliverable: 'X 内容包', taskType: 'general', agentRole: 'creative', dependsOnKey: null, execution },
                { ...shared, key: 'publish', title: '人工发布', deliverable: '回执', taskType: 'publish', agentRole: 'channel_x', dependsOnKey: 'draft', requiresHumanConfirm: attempts === 2, execution: { mode: 'human', executorId: null, runtimeId: null, inputArtifactIds: [], expectedOutputs: [] } }
              ]
            }), rawOutput: '', modelUsed: 'stub', durationMs: 1
          }
        })
      expect(attempts).toBe(2)
      expect(result.items[0].execution?.expectedOutputs[0].kind).toBe('content_package')
      expect(result.items[1].requiresHumanConfirm).toBe(true)
      expect(result.warnings.some((warning) => warning.includes('未在当前领域'))).toBe(true)
      const audit = f.store.listAuditLogs(f.project.id).find((row) => row.action === 'plan.prompt_references')
      expect(JSON.parse(audit!.metadataJson)).toMatchObject({
        runtimeId: 'cli_codex', references: expect.arrayContaining([
          expect.objectContaining({ kind: 'knowledge', id: 'saas-promotion', status: 'indexed' }),
          expect.objectContaining({ kind: 'skill', id: f.skill.id, status: 'indexed' }),
          expect.objectContaining({ kind: 'memory', status: 'included' }),
          expect.objectContaining({ kind: 'knowledge', status: 'missing' })
        ])
      })
      expect(f.store.listTasks(f.project.id)).toEqual([])
    } finally {
      f.close()
    }
  })

  it('keeps an explicit document for X when the task does not request a content package', async () => {
    const f = setup()
    try {
      f.store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      f.store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex' })
      const result = await previewPlanWithRuntime(
        f.store, [], f.project.id, '写一条 X 推广', undefined, f.dataDir,
        async (req) => ({
          data: req.zodSchema.parse({
            summary: 'X 文案',
            items: [{
              key: 'draft', title: '写介绍', description: '介绍真实功能', deliverable: 'X 内容包',
              taskType: 'general', agentRole: 'creative', accountTrackId: f.account.id, skuId: null,
              skills: [], estimatedCostUsd: 0, requiresHumanConfirm: false,
              humanConfirmNote: null, dependsOnKey: null,
              execution: { mode: 'agent', executorId: 'generic_agent', runtimeId: null, inputArtifactIds: [], expectedOutputs: [{ key: 'brief', kind: 'document', required: true, acceptanceCriteria: [] }] }
            }]
          }),
          rawOutput: '', modelUsed: 'stub', durationMs: 1
        })
      )
      expect(result.items[0].execution?.expectedOutputs[0].kind).toBe('document')
    } finally {
      f.close()
    }
  })

  it('records included, missing, truncated and omitted versions from the submitted worker prompt, including retries', async () => {
    const f = setup()
    try {
      const long = { ...f.skill, id: 'long', name: '长手册', content: '裁切候选'.repeat(6000) }
      const late = { ...f.skill, id: 'late', name: '末尾手册', content: '这段不应被提交。' }
      const task = f.store.createTask({
        projectId: f.project.id, accountTrackId: f.account.id, taskType: 'general', title: '试点文案',
        agentRole: 'creative', execution: genericDocumentExecution([f.skill.id, 'missing-skill', 'long', 'late'])
      })
      const guardrails = new GuardrailEngine(f.store, getToolSpec)
      f.store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex' })
      const first = await runTaskExecutor({
        ...f, guardrails, taskId: task.id, skills: [f.skill, long, late],
        cliRunnerOverride: async (req) => {
          expect(req.prompt).toContain(f.skill.content)
          expect(req.prompt).toContain('截断：正文未完整发送')
          expect(req.prompt).toContain('SaaS 推广的首轮观测')
          expect(req.prompt).not.toContain(late.content)
          return { data: req.zodSchema.parse({ summary: '候选', body: '第一稿' }), rawOutput: '', modelUsed: '第一模型', durationMs: 1 }
        }
      })
      const trace = f.store.getAgentRun(first.run.id)?.promptReferences
      expect(trace).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: f.skill.id, status: 'included', version: '7', sentHash: promptContentHash(f.skill.content) }),
        expect.objectContaining({ id: 'missing-skill', status: 'missing' }),
        expect.objectContaining({ id: 'long', status: 'truncated', contentHash: promptContentHash(long.content) }),
        // SK-01：预算外的方法只保留适用摘要，正文未发送，不能再标成 included。
        expect.objectContaining({ id: 'late', status: 'indexed' }),
        expect.objectContaining({ kind: 'knowledge', id: 'saas-promotion', status: 'included', version: '2' })
      ]))
      const partial = trace?.find((ref) => ref.id === 'long')
      expect(partial?.sentHash).toBe(promptContentHash(long.content.slice(0, partial?.sentChars)))
      f.store.reviewTask({
        taskId: task.id,
        decision: 'reject',
        feedback: '请改用新说明',
        candidateArtifactId: f.store.getTask(task.id)!.targetArtifactId
      })
      f.store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_agy' })
      const revised = { ...f.skill, version: '8', content: '第二版手册正文。' }
      const second = await runTaskExecutor({
        ...f, guardrails, taskId: task.id, skills: [revised], retryOfRunId: first.run.id,
        cliRunnerOverride: async (req) => {
          expect(req.prompt).toContain(revised.content)
          expect(req.prompt).not.toContain(f.skill.content)
          return { data: req.zodSchema.parse({ summary: '修订', body: '第二稿' }), rawOutput: '', modelUsed: '第二模型', durationMs: 1 }
        }
      })
      expect(second.run.runtimeId).toBe('cli_agy')
      expect(second.run.promptReferences).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: revised.id, version: '8', sentHash: promptContentHash(revised.content) })
      ]))
      expect(f.store.getAgentRun(first.run.id)?.promptReferences).toEqual(trace)
    } finally {
      f.close()
    }
  })
})
