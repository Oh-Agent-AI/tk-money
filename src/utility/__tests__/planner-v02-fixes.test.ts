import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { RuntimeBinding, SkillMeta } from '../../shared/contracts'
import { genericDocumentExecution, videoExecution } from '../../shared/execution'
import { createBotRuntime } from '../bot/runtime'
import { evaluateDependency } from '../bot/dependency-gate'
import { resetBotTurnUsageCacheForTests, runBotTurn, type BotTurnSessionPort } from '../bot/turn'
import {
  PLANNER_LESSON_PROMPT_LIMITS,
  PlanPreconditionError,
  confirmPlan,
  previewPlanWithRuntime,
  rememberPlanPreview
} from '../coordinator/planner'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { StructuredCliJsonError, type runStructuredCli } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'

function planItem(overrides: Record<string, unknown> = {}) {
  return {
    key: 'draft',
    title: '写介绍',
    deliverable: '介绍文档',
    description: '介绍产品',
    taskType: 'general',
    agentRole: 'creative',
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
      runtimeMode: null,
      inputArtifactIds: [],
      expectedOutputs: [{ key: 'brief', kind: 'document', required: true, acceptanceCriteria: [] }]
    },
    ...overrides
  }
}

function planData(overrides: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return { summary: '计划', items: [planItem(overrides)], ...extra }
}

function setupProject(
  store: AdeStore,
  options?: { account?: { platform: 'x' | 'tiktok'; stage: 'warmup' | 'selling' } }
) {
  const project = store.createProject({
    name: '规划修复项目',
    category: '软件',
    businessProfile: {
      domain: 'saas_growth',
      goal: 'awareness',
      purpose: 'promotion',
      skillIds: [],
      knowledgeRefs: []
    }
  })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
  store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex' })
  seedVerifiedCodexObservation(store)
  const account = options?.account
    ? store.createAccountTrack({
        projectId: project.id,
        name: '主号',
        platform: options.account.platform,
        accountKind: options.account.platform === 'x' ? 'x_profile' : 'tiktok_marketing',
        stage: options.account.stage
      })
    : null
  return { project, account }
}

function addApprovedLessons(store: AdeStore, projectId: string, lessons: string[]) {
  const objective = store.createObjective({
    projectId,
    title: '复盘目标',
    cycleStart: '2026-01-01',
    cycleEnd: '2026-01-08',
    source: 'ceo'
  })
  const section = { heading: '', lines: [] }
  const retro = store.createRetrospective({
    objectiveId: objective.id,
    projectId,
    report: {
      score: {},
      keyResults: [],
      attribution: section,
      workflow: section,
      goalSetting: section,
      lessons,
      skillRevisionProposals: [],
      nextCycleDraft: null
    } as never
  })
  store.setRetrospectiveReview(retro.id, 'approved')
  const memories = lessons.map((content) =>
    store.createProjectMemory({ projectId, content, source: 'retro', sourceRetrospectiveId: retro.id })
  )
  return { objective, retro, memories }
}

function makeDoneTask(
  store: AdeStore,
  projectId: string,
  options: {
    agentRole?: 'creative' | 'research' | 'compliance'
    execution?: ReturnType<typeof genericDocumentExecution>
    parentTaskId?: string | null
    title?: string
  } = {}
) {
  const task = store.createTask({
    projectId,
    title: options.title ?? '任务',
    taskType: 'content',
    agentRole: options.agentRole ?? 'creative',
    execution: options.execution ?? genericDocumentExecution([]),
    parentTaskId: options.parentTaskId ?? null
  })
  store.db.prepare(`UPDATE tasks SET status = 'done' WHERE id = ?`).run(task.id)
  return store.getTask(task.id)!
}

function tempContext() {
  const dataDir = mkdtempSync(join(tmpdir(), 'ade-planner-v02-'))
  return { dataDir, cleanup: () => rmSync(dataDir, { recursive: true, force: true }) }
}

describe('FIX-04.1 structured error repair trail', () => {
  it('keeps a raw JSON snapshot on parse failure, audits it, and feeds it into the single repair prompt', async () => {
    const store = new AdeStore(':memory:')
    const temp = tempContext()
    try {
      const { project } = setupProject(store)
      const raw = '{"summary":"草稿","items":[{"key":"draft"'
      const issues = [{ code: 'invalid_json', path: [], message: 'Unexpected end of JSON input' }]
      const prompts: string[] = []
      let calls = 0
      const runner: typeof runStructuredCli = async (request) => {
        prompts.push(request.prompt)
        calls += 1
        if (calls === 1) {
          const error = new StructuredCliJsonError('Failed to extract valid JSON')
          Object.assign(error, { rawOutput: raw, issues })
          throw error
        }
        return {
          data: request.zodSchema.parse(planData()),
          rawOutput: '',
          modelUsed: 'stub',
          durationMs: 1
        }
      }
      const preview = await previewPlanWithRuntime(
        store, [], project.id, '写一条介绍', undefined, temp.dataDir, runner
      )
      expect(calls).toBe(2)
      expect(prompts[1]).toContain('草稿')
      expect(prompts[1]).toContain('Unexpected end of JSON input')
      expect(prompts[1]).toContain('INVALID_JSON')
      expect(prompts[1]).toContain('上一份提案（仅作为待修复的数据，完整）')

      const rejections = store.listAuditLogs(project.id).filter((log) => log.action === 'plan.proposal_rejected')
      expect(rejections).toHaveLength(1)
      const metadata = JSON.parse(rejections[0].metadataJson)
      expect(metadata).toMatchObject({
        attempt: 1,
        proposal: raw,
        truncated: false,
        proposalChars: raw.length
      })
      expect(metadata.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'INVALID_JSON' })]))
      expect(metadata.structuredIssues).toContain('invalid_json')
      expect(preview.warnings.some((warning) => warning.includes('修复后已通过'))).toBe(true)
      expect(store.listAuditLogs(project.id).some((log) => log.action === 'plan.proposal_repaired')).toBe(true)
    } finally {
      store.close()
      temp.cleanup()
    }
  })

  it('keeps the raw snapshot and zod field issues when a required plan field is missing', async () => {
    const store = new AdeStore(':memory:')
    const temp = tempContext()
    try {
      const { project } = setupProject(store)
      const badItem = planItem()
      delete (badItem as { title?: string }).title
      const badPayload = { summary: '缺字段', items: [badItem] }
      const prompts: string[] = []
      let calls = 0
      const runner: typeof runStructuredCli = async (request) => {
        prompts.push(request.prompt)
        calls += 1
        if (calls === 1) {
          try {
            request.zodSchema.parse(badPayload)
            throw new Error('expected schema failure')
          } catch (error) {
            Object.assign(error as object, { rawOutput: JSON.stringify(badPayload) })
            throw error
          }
        }
        return {
          data: request.zodSchema.parse(planData()),
          rawOutput: '',
          modelUsed: 'stub',
          durationMs: 1
        }
      }
      await previewPlanWithRuntime(store, [], project.id, '写一条介绍', undefined, temp.dataDir, runner)
      expect(calls).toBe(2)
      expect(prompts[1]).toContain('"title"')
      expect(prompts[1]).toContain('缺字段')
      expect(prompts[1]).toContain('INVALID_SCHEMA')

      const rejection = store.listAuditLogs(project.id)
        .find((log) => log.action === 'plan.proposal_rejected')
      const metadata = JSON.parse(rejection!.metadataJson)
      expect(metadata.proposal).toBe(JSON.stringify(badPayload))
      expect(metadata.truncated).toBe(false)
      expect(metadata.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'INVALID_SCHEMA', field: 'items.0.title' })
      ]))
    } finally {
      store.close()
      temp.cleanup()
    }
  })

  it('marks a long snapshot truncated and keeps the final repair snapshot and reason after a second failure', async () => {
    const store = new AdeStore(':memory:')
    const temp = tempContext()
    try {
      const { project } = setupProject(store)
      const firstRaw = 'first-invalid '.repeat(1000)
      const secondRaw = 'second-final-raw'
      const prompts: string[] = []
      let calls = 0
      const runner: typeof runStructuredCli = async (request) => {
        prompts.push(request.prompt)
        calls += 1
        const error = new StructuredCliJsonError('still invalid JSON')
        Object.assign(error, {
          rawOutput: calls === 1 ? firstRaw : secondRaw,
          issues: [{ code: 'invalid_json', path: [], message: 'bad payload' }]
        })
        throw error
      }
      await expect(previewPlanWithRuntime(
        store, [], project.id, '写一条介绍', undefined, temp.dataDir, runner
      )).rejects.toThrow(/INVALID_JSON/)
      expect(calls).toBe(2)
      expect(prompts[1]).toContain(`已截断至 12000 字符`)
      expect(prompts[1]).not.toContain(secondRaw)

      const rejections = store.listAuditLogs(project.id).filter((log) => log.action === 'plan.proposal_rejected')
      expect(rejections).toHaveLength(2)
      const first = JSON.parse(rejections.find((log) => JSON.parse(log.metadataJson).attempt === 1)!.metadataJson)
      expect(first.proposal).toHaveLength(12000)
      expect(first.truncated).toBe(true)
      const second = JSON.parse(rejections.find((log) => JSON.parse(log.metadataJson).attempt === 2)!.metadataJson)
      expect(second).toMatchObject({
        attempt: 2,
        proposal: secondRaw,
        truncated: false,
        proposalChars: secondRaw.length
      })
      expect(second.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'INVALID_JSON' })]))
      expect(rejections.find((log) => JSON.parse(log.metadataJson).attempt === 2)!.reason)
        .toContain('修复后的计划仍未通过校验')
      expect(store.listAuditLogs(project.id).some((log) => log.action === 'plan.proposal_repaired')).toBe(false)
    } finally {
      store.close()
      temp.cleanup()
    }
  })

  it('attaches rawOutput and issues when runBotTurn fails to parse or validate a session turn', async () => {
    const store = new AdeStore(':memory:')
    try {
      resetBotTurnUsageCacheForTests()
      let text = '{not-json'
      const port = {
        open: async (input: { projectId: string; surface?: string }) => ({
          id: 'sess_fake_1',
          projectId: input.projectId,
          agentRole: 'coordinator',
          runtimeId: 'cli_codex',
          nativeSessionId: null,
          modelOverride: null,
          effort: null,
          status: 'active',
          title: null,
          titleSource: null,
          workDir: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          lastActiveAt: new Date().toISOString(),
          surface: input.surface ?? 'bot'
        }),
        send: async () => ({ stopReason: 'end_turn', text, usage: null }),
        close: async () => undefined
      } as unknown as BotTurnSessionPort
      const binding: RuntimeBinding = {
        agentRole: 'coordinator',
        runtimeId: 'cli_codex',
        modelOverride: null,
        mediaRuntimeId: null,
        enableAiMediaGen: false,
        scope: 'project',
        updatedAt: new Date().toISOString()
      }
      const schema = z.object({ ok: z.boolean() })
      const input = {
        store,
        sessions: port,
        projectId: 'proj_turn_fix',
        binding,
        prompt: 'plan',
        jsonSchema: { type: 'object' },
        zodSchema: schema,
        timeoutMs: 1000,
        phase: 'plan' as const
      }
      await expect(runBotTurn(input)).rejects.toMatchObject({ rawOutput: '{not-json' })
      text = JSON.stringify({ wrong: true })
      await expect(runBotTurn(input)).rejects.toMatchObject({
        rawOutput: text,
        issues: expect.any(Array)
      })
    } finally {
      resetBotTurnUsageCacheForTests()
      store.close()
    }
  })
})

describe('FIX-04.2/04.3 learning-required production entry and approved lesson budget', () => {
  it('returns a structured LEARNING_UNAVAILABLE error before any model call when no approved lesson exists', async () => {
    const store = new AdeStore(':memory:')
    const temp = tempContext()
    try {
      const { project } = setupProject(store)
      let calls = 0
      const bot = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: temp.dataDir,
        getSkills: () => [],
        cliRunnerOverride: async () => {
          calls += 1
          throw new Error('model must not be called without approved lessons')
        }
      })
      let caught: unknown
      try {
        await bot.planFromConfirmedRetrospectives(project.id, '基于已确认复盘规划下一轮')
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(PlanPreconditionError)
      expect((caught as PlanPreconditionError).code).toBe('LEARNING_UNAVAILABLE')
      expect((caught as PlanPreconditionError).message).toContain('LEARNING_UNAVAILABLE')
      expect((caught as PlanPreconditionError).message).toContain('复盘')
      expect((caught as PlanPreconditionError).actions).toEqual(expect.arrayContaining([
        'approve_retrospective_lesson',
        'plan_without_learning_required'
      ]))
      expect(calls).toBe(0)
    } finally {
      store.close()
      temp.cleanup()
    }
  })

  it('rejects learning:null once, allows a repair, and carries learningRequired through the explicit Bot entry', async () => {
    const store = new AdeStore(':memory:')
    const temp = tempContext()
    try {
      const { project } = setupProject(store)
      const { memories, retro } = addApprovedLessons(store, project.id, ['复盘经验：先讲用户痛点再给方案。'])
      const lesson = memories[0]
      let calls = 0
      const bot = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: temp.dataDir,
        getSkills: () => [],
        cliRunnerOverride: async (request) => {
          calls += 1
          expect(request.prompt).toContain('当前明确要求制定经验驱动的计划')
          if (calls === 1) {
            return {
              data: request.zodSchema.parse(planData({}, { learning: null })),
              rawOutput: '',
              modelUsed: 'stub',
              durationMs: 1
            }
          }
          expect(request.prompt).toContain('LEARNING_EVIDENCE_INVALID')
          return {
            data: request.zodSchema.parse(planData({}, {
              learning: {
                evidenceRefs: [lesson.id],
                hypotheses: ['讲用户痛点可以提升点击。'],
                verificationPlan: '保持观测窗一致，比较两轮点击。'
              }
            })),
            rawOutput: '',
            modelUsed: 'stub',
            durationMs: 1
          }
        }
      })
      const preview = await bot.planFromConfirmedRetrospectives(project.id, '基于已确认复盘规划下一轮')
      expect(calls).toBe(2)
      expect(preview.scope.learningRequired).toBe(true)
      expect(preview.learning?.evidence).toEqual([
        { memoryId: lesson.id, retrospectiveId: retro.id, contentHash: lesson.approvedContentHash }
      ])
      expect(preview.warnings.some((warning) => warning.includes('修复后已通过'))).toBe(true)
      const trace = store.listAuditLogs(project.id).find((log) => log.action === 'plan.prompt_references')
      expect(JSON.parse(trace!.metadataJson)).toMatchObject({ learningRequired: true })
    } finally {
      store.close()
      temp.cleanup()
    }
  })

  it('rejects learning:null again after its single repair and retains both rejected snapshots', async () => {
    const store = new AdeStore(':memory:')
    const temp = tempContext()
    try {
      const { project } = setupProject(store)
      addApprovedLessons(store, project.id, ['复盘经验：先讲用户痛点再给方案。'])
      let calls = 0
      const bot = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: temp.dataDir,
        getSkills: () => [],
        cliRunnerOverride: async (request) => {
          calls += 1
          return {
            data: request.zodSchema.parse(planData({}, { learning: null })),
            rawOutput: '',
            modelUsed: 'stub',
            durationMs: 1
          }
        }
      })
      await expect(bot.planFromConfirmedRetrospectives(project.id, '基于已确认复盘规划下一轮'))
        .rejects.toThrow(/learning 不能为 null/)
      expect(calls).toBe(2)
      const rejections = store.listAuditLogs(project.id).filter((log) => log.action === 'plan.proposal_rejected')
      expect(rejections).toHaveLength(2)
      for (const rejection of rejections) {
        const metadata = JSON.parse(rejection.metadataJson)
        expect(metadata.proposal).toContain('"learning":null')
        expect(metadata.issues).toEqual(expect.arrayContaining([
          expect.objectContaining({ code: 'LEARNING_EVIDENCE_INVALID', field: 'learning' })
        ]))
      }
      expect(store.listTasks(project.id)).toEqual([])
    } finally {
      store.close()
      temp.cleanup()
    }
  })

  it('keeps approved lessons visible when CEO memories fill the ordinary window', async () => {
    const store = new AdeStore(':memory:')
    const temp = tempContext()
    try {
      const { project } = setupProject(store)
      const { memories, retro } = addApprovedLessons(store, project.id, ['已批准经验：先讲用户痛点再给方案。'])
      const lesson = memories[0]
      const ceoContents: string[] = []
      for (let index = 0; index < 40; index += 1) {
        const content = `CEO 记忆 ${index}：${'普通经营交代 '.repeat(24)}`.slice(0, 190)
        ceoContents.push(content)
        store.createProjectMemory({ projectId: project.id, content, source: 'ceo' })
      }
      let prompt = ''
      const preview = await previewPlanWithRuntime(
        store, [], project.id, '基于复盘继续优化', { learningRequired: true }, temp.dataDir,
        async (request) => {
          prompt = request.prompt
          return {
            data: request.zodSchema.parse(planData({}, {
              learning: {
                evidenceRefs: [lesson.id],
                hypotheses: ['先讲痛点能提升完播。'],
                verificationPlan: '保持同一观察窗，比较两轮点击。'
              }
            })),
            rawOutput: '',
            modelUsed: 'stub',
            durationMs: 1
          }
        }
      )
      const approvedLine = prompt.split('\n').find((line) => line.startsWith('可引用的已批准经验：'))!
      expect(approvedLine).toContain(lesson.id)
      expect(approvedLine).toContain('先讲用户痛点')
      const lines = prompt.split('\n')
      const memoryStart = lines.indexOf('【CEO 交代和复盘确认的事】')
      const memoryEnd = lines.findIndex((line, index) => index > memoryStart && line.startsWith('当前周期状态：'))
      const memoryBlock = lines.slice(memoryStart, memoryEnd).join('\n')
      expect(memoryBlock).toContain(ceoContents.at(-1)!.trim())
      expect(memoryBlock).not.toContain(lesson.content)
      expect(preview.learning?.evidence[0].memoryId).toBe(lesson.id)
      expect(preview.learning?.evidence[0].retrospectiveId).toBe(retro.id)

      const trace = store.listAuditLogs(project.id).find((log) => log.action === 'plan.prompt_references')
      expect(JSON.parse(trace!.metadataJson)).toMatchObject({
        learningRequired: true,
        lessonPrompt: { total: 1, included: 1, omitted: 0, truncated: false },
        references: expect.arrayContaining([
          expect.objectContaining({ kind: 'memory', id: lesson.id, status: 'included', source: 'retro' })
        ])
      })
    } finally {
      store.close()
      temp.cleanup()
    }
  })

  it('explicitly warns and traces when approved lessons exceed the separate prompt budget', async () => {
    const store = new AdeStore(':memory:')
    const temp = tempContext()
    try {
      const { project } = setupProject(store)
      const count = PLANNER_LESSON_PROMPT_LIMITS.maxCount + 2
      const contents = Array.from({ length: count }, (_, index) => `已批准经验 ${index}：保持验证窗口一致。`)
      const { memories } = addApprovedLessons(store, project.id, contents)
      const newest = memories.at(-1)!
      let prompt = ''
      const preview = await previewPlanWithRuntime(
        store, [], project.id, '基于复盘继续优化', { learningRequired: true }, temp.dataDir,
        async (request) => {
          prompt = request.prompt
          return {
            data: request.zodSchema.parse(planData({}, {
              learning: {
                evidenceRefs: [newest.id],
                hypotheses: ['保持验证口径可以比较效果。'],
                verificationPlan: '按同一观察窗比较两轮点击。'
              }
            })),
            rawOutput: '',
            modelUsed: 'stub',
            durationMs: 1
          }
        }
      )
      const approvedLine = prompt.split('\n').find((line) => line.startsWith('可引用的已批准经验：'))!
      expect(approvedLine).toContain(newest.id)
      expect(approvedLine).not.toContain(memories[0].id)
      expect(approvedLine).not.toContain(memories[1].id)
      expect(prompt).toContain('已批准经验提示已截断')
      expect(prompt).toContain(`最多 ${PLANNER_LESSON_PROMPT_LIMITS.maxCount} 条`)
      expect(preview.warnings.some((warning) => warning.includes('已截断 2 条'))).toBe(true)
      const trace = store.listAuditLogs(project.id).find((log) => log.action === 'plan.prompt_references')
      const metadata = JSON.parse(trace!.metadataJson)
      expect(metadata.lessonPrompt).toMatchObject({
        total: count,
        included: PLANNER_LESSON_PROMPT_LIMITS.maxCount,
        omitted: 2,
        truncated: true,
        maxCount: PLANNER_LESSON_PROMPT_LIMITS.maxCount,
        maxChars: PLANNER_LESSON_PROMPT_LIMITS.maxChars
      })
      const lessonReferences = metadata.references.filter((reference: { source?: string }) =>
        reference.source === 'retro')
      expect(lessonReferences).toHaveLength(count)
      expect(lessonReferences.filter((reference: { status: string }) => reference.status === 'included'))
        .toHaveLength(PLANNER_LESSON_PROMPT_LIMITS.maxCount)
      expect(lessonReferences.filter((reference: { status: string }) => reference.status === 'omitted'))
        .toHaveLength(2)
    } finally {
      store.close()
      temp.cleanup()
    }
  })
})

describe('FIX-04.4 capability, skill, input and runtime consistency', () => {
  it('shows executor capabilities from ToolSpec authorizations instead of the old role table', async () => {
    const store = new AdeStore(':memory:')
    const temp = tempContext()
    try {
      const { project } = setupProject(store)
      let prompt = ''
      await previewPlanWithRuntime(store, [], project.id, '写一条介绍', undefined, temp.dataDir, async (request) => {
        prompt = request.prompt
        return {
          data: request.zodSchema.parse(planData()),
          rawOutput: '',
          modelUsed: 'stub',
          durationMs: 1
        }
      })
      expect(prompt).toContain('"executorId":"generic_agent"')
      expect(prompt).toContain('"allowedRoles":["coordinator","research","creative","compliance","growth_analyst"]')
      expect(prompt).toContain('"entryToolStatus":"implemented"')
      expect(prompt).toContain('"acceptsInputArtifactIds":true')
      expect(prompt).toContain('local_builtin')
      // 05D D1：workflow_kit 的入口工具对非渠道角色开放，所以这些角色各自多出这一个执行器；
      // 渠道角色只能人工执行，不在这张表里
      expect(prompt).toContain(
        '"coordinator":["generic_agent","video_assembly","workflow_kit"]'
      )
      expect(prompt).toContain('"growth_analyst":["generic_agent","workflow_kit"]')
      expect(prompt).not.toContain('"channel_tiktok":')
      expect(prompt).not.toContain('Coordinator 仅负责生成计划预览与任务编排确认')
      expect(prompt).not.toContain('首版暂未接入自动数据回流执行器')
    } finally {
      store.close()
      temp.cleanup()
    }
  })

  it('permits public platform guides for accountless tasks, rejects only account mismatches, and grants no account access', async () => {
    const store = new AdeStore(':memory:')
    const temp = tempContext()
    try {
      const { project, account } = setupProject(store, { account: { platform: 'x', stage: 'warmup' } })
      const universal: SkillMeta = {
        id: 'universal', name: '通用技能', description: '通用', scope: 'custom',
        filePath: '/skills/universal.md', platforms: [], stages: [], content: 'u'
      }
      const xWarmup: SkillMeta = {
        id: 'x-warmup', name: 'X 养号', description: 'X 养号', scope: 'platform',
        filePath: '/skills/x-warmup.md', platforms: ['x'], stages: ['warmup'], content: 'xw'
      }
      const tiktokSelling: SkillMeta = {
        id: 'tiktok-selling', name: 'TikTok 带货', description: 'TikTok 带货', scope: 'platform',
        filePath: '/skills/tiktok-selling.md', platforms: ['tiktok'], stages: ['selling'], content: 'ts'
      }
      let calls = 0
      const accountlessRunner: typeof runStructuredCli = async (request) => {
        calls += 1
        return {
          data: request.zodSchema.parse(planData({ skills: ['x-warmup'] })),
          rawOutput: '',
          modelUsed: 'stub',
          durationMs: 1
        }
      }
      // SK-02：无账号也可以参考公开平台指南，但技能本身不生成任何账号或发布权限。
      const accountless = await previewPlanWithRuntime(
        store, [universal, xWarmup, tiktokSelling], project.id, '写介绍', undefined, temp.dataDir, accountlessRunner
      )
      expect(accountless.items[0].skills).toEqual(['x-warmup'])
      expect(accountless.items[0].accountTrackId).toBeNull()
      expect(calls).toBe(1)

      const goodRunner: typeof runStructuredCli = async (request) => ({
        data: request.zodSchema.parse(planData({ accountTrackId: account!.id, skills: ['x-warmup'] })),
        rawOutput: '',
        modelUsed: 'stub',
        durationMs: 1
      })
      const accepted = await previewPlanWithRuntime(
        store, [universal, xWarmup, tiktokSelling], project.id, '写介绍', undefined, temp.dataDir, goodRunner
      )
      expect(accepted.items[0].skills).toEqual(['x-warmup'])

      const wrongRunner: typeof runStructuredCli = async (request) => ({
        data: request.zodSchema.parse(planData({ accountTrackId: account!.id, skills: ['tiktok-selling'] })),
        rawOutput: '',
        modelUsed: 'stub',
        durationMs: 1
      })
      await expect(previewPlanWithRuntime(
        store, [universal, xWarmup, tiktokSelling], project.id, '写介绍', undefined, temp.dataDir, wrongRunner
      )).rejects.toThrow(/技能「tiktok-selling」未在可用范围内/)
    } finally {
      store.close()
      temp.cleanup()
    }
  })

  it('indexes artifact acceptance state and enforces accepted inputs only for generic_agent', async () => {
    const store = new AdeStore(':memory:')
    const temp = tempContext()
    try {
      const { project } = setupProject(store)
      const producer = makeDoneTask(store, project.id, { title: '上游' })
      writeFileSync(join(temp.dataDir, 'accepted.md'), '上游已验收文档正文')
      const acceptedAsset = store.createAsset({
        projectId: project.id,
        taskId: producer.id,
        kind: 'document',
        filePath: join(temp.dataDir, 'accepted.md'),
        sha256: 'accepted-hash',
        verificationStatus: 'verified'
      })
      store.updateTask({ taskId: producer.id, targetArtifactId: acceptedAsset.id })
      const draftTask = store.createTask({
        projectId: project.id,
        title: '未完成上游',
        taskType: 'content',
        agentRole: 'creative',
        execution: genericDocumentExecution([])
      })
      const draftAsset = store.createAsset({
        projectId: project.id,
        taskId: draftTask.id,
        kind: 'document',
        filePath: join(temp.dataDir, 'draft.md'),
        sha256: 'draft-hash',
        verificationStatus: 'verified'
      })
      const importedAsset = store.createAsset({
        projectId: project.id,
        kind: 'document',
        filePath: join(temp.dataDir, 'imported.md'),
        sha256: 'imported-hash',
        verificationStatus: 'pending_verification'
      })
      let prompt = ''
      const acceptedRunner: typeof runStructuredCli = async (request) => {
        prompt = request.prompt
        return {
          data: request.zodSchema.parse(planData({
            execution: {
              ...planItem().execution,
              inputArtifactIds: [acceptedAsset.id]
            }
          })),
          rawOutput: '',
          modelUsed: 'stub',
          durationMs: 1
        }
      }
      const preview = await previewPlanWithRuntime(
        store, [], project.id, '按上游文档写介绍', undefined, temp.dataDir, acceptedRunner
      )
      expect(preview.items[0].execution?.inputArtifactIds).toEqual([acceptedAsset.id])
      const lines = prompt.split('\n')
      const acceptedLine = lines.find((line) => line.startsWith('可引用输入产物'))!
      const rejectedLine = lines.find((line) => line.startsWith('不可选的项目产物'))!
      expect(acceptedLine).toContain(acceptedAsset.id)
      expect(acceptedLine).toContain('"isAccepted":true')
      expect(acceptedLine).toContain('"versionNo":1')
      expect(acceptedLine).toContain('"verificationStatus":"verified"')
      expect(acceptedLine).toContain(`"taskId":"${producer.id}"`)
      expect(acceptedLine).toContain('"taskStatus":"done"')
      expect(acceptedLine).toContain(importedAsset.id)
      expect(acceptedLine).toContain('"origin":"imported_asset"')
      expect(acceptedLine).not.toContain(draftAsset.id)
      expect(rejectedLine).toContain(draftAsset.id)
      expect(rejectedLine).toContain('"isAccepted":false')
      expect(rejectedLine).toContain('ARTIFACT_PRODUCER_NOT_DONE')
      expect(rejectedLine).not.toContain(acceptedAsset.id)

      const draftRunner: typeof runStructuredCli = async (request) => ({
        data: request.zodSchema.parse(planData({
          execution: {
            ...planItem().execution,
            inputArtifactIds: [draftAsset.id]
          }
        })),
        rawOutput: '',
        modelUsed: 'stub',
        durationMs: 1
      })
      await expect(previewPlanWithRuntime(
        store, [], project.id, '按草稿写介绍', undefined, temp.dataDir, draftRunner
      )).rejects.toThrow(/INPUT_NOT_ACCEPTED/)

      const videoRunner: typeof runStructuredCli = async (request) => {
        const video = videoExecution('video_replication')
        return {
          data: request.zodSchema.parse(planData({
            execution: {
              mode: video.mode,
              executorId: video.executorId,
              runtimeId: null,
              runtimeMode: null,
              inputArtifactIds: [acceptedAsset.id],
              expectedOutputs: video.expectedOutputs
            }
          })),
          rawOutput: '',
          modelUsed: 'stub',
          durationMs: 1
        }
      }
      await expect(previewPlanWithRuntime(
        store, [], project.id, '按上游做视频', undefined, temp.dataDir, videoRunner
      )).rejects.toThrow(/INPUTS_UNSUPPORTED_BY_EXECUTOR/)
    } finally {
      store.close()
      temp.cleanup()
    }
  })

  it('rechecks runtime gaps unconditionally at confirmation and rejects invalid inputs again', async () => {
    const store = new AdeStore(':memory:')
    const temp = tempContext()
    try {
      const { project } = setupProject(store)
      let calls = 0
      const runner: typeof runStructuredCli = async (request) => {
        calls += 1
        return {
          data: request.zodSchema.parse(planData()),
          rawOutput: '',
          modelUsed: 'stub',
          durationMs: 1
        }
      }
      const preview = await previewPlanWithRuntime(
        store, [], project.id, '写介绍', undefined, temp.dataDir, runner
      )
      store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'local_builtin' })
      expect(() => confirmPlan(store, { projectId: project.id, previewToken: preview.previewToken }))
        .toThrow(/没有可用的 Agent/)
      expect(store.listTasks(project.id)).toEqual([])

      // A video/dedicated executor declaring inputs is rejected at confirmation as well.
      // 预览内容是不可变快照：改计划（哪怕是测试里的反例）要新令牌并重新落库
      const videoInputPreview = {
        ...preview,
        previewToken: `${preview.previewToken}_video_input`,
        items: preview.items.map((item) => ({
          ...item,
          execution: {
            ...videoExecution('video_replication'),
            runtimeId: undefined,
            runtimeMode: undefined,
            inputArtifactIds: ['ast_fake_input']
          }
        }))
      }
      rememberPlanPreview(videoInputPreview, store)
      store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex' })
      expect(() => confirmPlan(store, { projectId: project.id, previewToken: videoInputPreview.previewToken }))
        .toThrow(/INPUTS_UNSUPPORTED_BY_EXECUTOR/)
      expect(store.listTasks(project.id)).toEqual([])

      // An input that is no longer accepted is rejected at confirmation even for generic_agent.
      const importer = store.createAsset({
        projectId: project.id,
        kind: 'document',
        filePath: join(temp.dataDir, 'later-invalid.md'),
        sha256: 'later-hash',
        verificationStatus: 'missing_source'
      })
      const invalidInputPreview = {
        ...preview,
        previewToken: `${preview.previewToken}_invalid_input`,
        items: preview.items.map((item) => ({
          ...item,
          execution: {
            ...preview.items[0].execution!,
            inputArtifactIds: [importer.id]
          }
        }))
      }
      rememberPlanPreview(invalidInputPreview, store)
      expect(() => confirmPlan(store, { projectId: project.id, previewToken: invalidInputPreview.previewToken }))
        .toThrow(/INPUT_NOT_ACCEPTED/)
      expect(store.listTasks(project.id)).toEqual([])
      expect(calls).toBe(1)
    } finally {
      store.close()
      temp.cleanup()
    }
  })

  it('preflights the 12-file input limit at planning time with a remediation', async () => {
    const store = new AdeStore(':memory:')
    const temp = tempContext()
    try {
      const { project } = setupProject(store)
      const ids: string[] = []
      for (let index = 0; index < 13; index += 1) {
        const filePath = join(temp.dataDir, `input-${index}.md`)
        writeFileSync(filePath, `输入 ${index}`)
        ids.push(store.createAsset({
          projectId: project.id,
          kind: 'document',
          filePath,
          sha256: `hash-${index}`,
          verificationStatus: 'verified'
        }).id)
      }
      const prompts: string[] = []
      const runner: typeof runStructuredCli = async (request) => {
        prompts.push(request.prompt)
        return {
          data: request.zodSchema.parse(planData({
            execution: { ...planItem().execution, inputArtifactIds: ids }
          })),
          rawOutput: '',
          modelUsed: 'stub',
          durationMs: 1
        }
      }
      await expect(previewPlanWithRuntime(
        store, [], project.id, '引用全部输入', undefined, temp.dataDir, runner
      )).rejects.toThrow(/INPUT_LIMIT_EXCEEDED/)
      expect(prompts).toHaveLength(2)
      expect(prompts[1]).toContain('INPUT_LIMIT_EXCEEDED')
      expect(prompts[1]).toContain('缩小选择')
    } finally {
      store.close()
      temp.cleanup()
    }
  })

  it('probes Codex workspace isolation before accepting a workspace plan and allows one repair to inference', async () => {
    const store = new AdeStore(':memory:')
    const temp = tempContext()
    try {
      const { project } = setupProject(store)
      let calls = 0
      let probes = 0
      const prompts: string[] = []
      const runner: typeof runStructuredCli = async (request) => {
        prompts.push(request.prompt)
        calls += 1
        return {
          data: request.zodSchema.parse(planData({
            execution: {
              ...planItem().execution,
              runtimeMode: calls === 1 ? 'workspace' : null
            }
          })),
          rawOutput: '',
          modelUsed: 'stub',
          durationMs: 1
        }
      }
      const probe = async () => {
        probes += 1
        return {
          ok: false,
          tools: ['computer_use'],
          reason: 'Codex 仍暴露未授权的原生工具：computer_use。请升级 Codex、移除自定义工具/配置，或改用推理模式。'
        }
      }
      const preview = await previewPlanWithRuntime(
        store, [], project.id, '写一条介绍', undefined, temp.dataDir, runner, undefined, probe
      )
      expect(calls).toBe(2)
      expect(probes).toBe(1)
      expect(prompts[1]).toContain('WORKSPACE_TOOL_ISOLATION_UNAVAILABLE')
      expect(prompts[1]).toContain('computer_use')
      expect(preview.items[0].execution?.runtimeMode).toBeUndefined()
      expect(preview.warnings.some((warning) => warning.includes('修复后已通过'))).toBe(true)
      const rejection = store.listAuditLogs(project.id)
        .find((log) => log.action === 'plan.proposal_rejected')
      expect(JSON.parse(rejection!.metadataJson).issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'WORKSPACE_TOOL_ISOLATION_UNAVAILABLE' })
      ]))
    } finally {
      store.close()
      temp.cleanup()
    }
  })

  it('accepts optional workspace turn/action budget fields in the planner execution schema', async () => {
    // 本用例验证的是 schema 对可选预算字段的透传：maxToolTurns 会让契约需要原生会话，
    // 而这里的桩没有验证记录。V1.5 宿主策略默认解锁后未设置即开，显式 off 恢复改动前路径。
    process.env.ADE_NATIVE_SESSION_HOST_SELECTION = 'off'
    const store = new AdeStore(':memory:')
    const temp = tempContext()
    try {
      const { project } = setupProject(store)
      const preview = await previewPlanWithRuntime(
        store, [], project.id, '写一条介绍', undefined, temp.dataDir,
        async (request) => ({
          data: request.zodSchema.parse(planData({
            execution: {
              ...planItem().execution,
              maxToolTurns: 4,
              maxActionsPerTurn: 3,
              maxActionsPerRun: 9
            }
          })),
          rawOutput: '',
          modelUsed: 'stub',
          durationMs: 1
        })
      )
      expect(preview.items[0].execution).toMatchObject({
        maxToolTurns: 4,
        maxActionsPerTurn: 3,
        maxActionsPerRun: 9
      })
    } finally {
      delete process.env.ADE_NATIVE_SESSION_HOST_SELECTION
      store.close()
      temp.cleanup()
    }
  })
})

describe('FIX-04.5 dependency gate own-target exemption', () => {
  it('allows only generic_agent upstream re-reads after a parent target changes and blocks dedicated executors', () => {
    const store = new AdeStore(':memory:')
    const temp = tempContext()
    try {
      const { project } = setupProject(store)
      const parent = makeDoneTask(store, project.id, { title: '父任务' })
      const assetA = store.createAsset({
        projectId: project.id,
        taskId: parent.id,
        kind: 'document',
        filePath: join(temp.dataDir, 'a.md'),
        sha256: 'a',
        verificationStatus: 'verified'
      })
      const assetB = store.createAsset({
        projectId: project.id,
        taskId: parent.id,
        kind: 'document',
        filePath: join(temp.dataDir, 'b.md'),
        sha256: 'b',
        verificationStatus: 'verified'
      })
      store.updateTask({ taskId: parent.id, targetArtifactId: assetA.id })

      const genericChild = store.createTask({
        projectId: project.id,
        title: '通用重试下游',
        taskType: 'general',
        agentRole: 'creative',
        parentTaskId: parent.id,
        execution: genericDocumentExecution([])
      })
      const ownGenericAsset = store.createAsset({
        projectId: project.id,
        taskId: genericChild.id,
        kind: 'document',
        filePath: join(temp.dataDir, 'generic-own.md'),
        sha256: 'go',
        verificationStatus: 'verified'
      })
      store.updateTask({ taskId: genericChild.id, targetArtifactId: ownGenericAsset.id })

      const videoChild = store.createTask({
        projectId: project.id,
        title: '视频下游',
        taskType: 'content',
        agentRole: 'creative',
        parentTaskId: parent.id,
        execution: videoExecution('video_replication')
      })
      const ownVideoAsset = store.createAsset({
        projectId: project.id,
        taskId: videoChild.id,
        kind: 'generated_video',
        filePath: join(temp.dataDir, 'video-own.mp4'),
        sha256: 'vo',
        verificationStatus: 'verified'
      })
      store.updateTask({ taskId: videoChild.id, targetArtifactId: ownVideoAsset.id })

      // Before the parent changes version, generic with its own previous target is allowed.
      expect(evaluateDependency(store, store.getTask(genericChild.id)!).satisfied).toBe(true)
      expect(evaluateDependency(store, store.getTask(videoChild.id)!).satisfied).toBe(false)

      store.updateTask({ taskId: parent.id, targetArtifactId: assetB.id })
      const genericReRead = evaluateDependency(store, store.getTask(genericChild.id)!)
      expect(genericReRead.satisfied).toBe(true)
      const videoBlocked = evaluateDependency(store, store.getTask(videoChild.id)!)
      expect(videoBlocked.satisfied).toBe(false)
      expect(videoBlocked.blockedReason).toBe('上游交付版本不一致')

      const explicitOldInputChild = store.createTask({
        projectId: project.id,
        title: '显式旧输入下游',
        taskType: 'general',
        agentRole: 'creative',
        parentTaskId: parent.id,
        execution: {
          ...genericDocumentExecution([]),
          inputArtifactIds: [assetA.id]
        }
      })
      const explicitOwnAsset = store.createAsset({
        projectId: project.id,
        taskId: explicitOldInputChild.id,
        kind: 'document',
        filePath: join(temp.dataDir, 'explicit-own.md'),
        sha256: 'eo',
        verificationStatus: 'verified'
      })
      store.updateTask({ taskId: explicitOldInputChild.id, targetArtifactId: explicitOwnAsset.id })
      const explicitOld = evaluateDependency(store, store.getTask(explicitOldInputChild.id)!)
      expect(explicitOld.satisfied).toBe(false)
      expect(explicitOld.blockedReason).toBe('上游交付版本不一致')

      // The exemption still re-checks that the current upstream target itself is usable.
      store.updateTask({ taskId: parent.id, targetArtifactId: assetA.id })
      store.db.prepare(`UPDATE assets SET verification_status = 'unplayable' WHERE id = ?`).run(assetA.id)
      const unusable = evaluateDependency(store, store.getTask(genericChild.id)!)
      expect(unusable.satisfied).toBe(false)
      expect(unusable.blockedReason).toBe('上游交付版本不可用')
    } finally {
      store.close()
      temp.cleanup()
    }
  })
})
