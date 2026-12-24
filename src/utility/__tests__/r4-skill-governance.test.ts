import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AccountTrack, Project, SkillMeta } from '../../shared/contracts'
import { resolveSkillApplicability } from '../../shared/skill-applicability'
import { genericDocumentExecution } from '../../shared/execution'
import { AdeStore } from '../db/store'
import { validatePlanItem } from '../coordinator/plan-validation'
import { previewPlan } from '../coordinator/planner'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { runTaskExecutor } from '../executor/task-executor'
import { getToolSpec } from '../tools/tool-registry'
import {
  composeWorkerReferences,
  promptContentHash,
  readSkillChunk,
  SKILL_SECTION_HEADER,
  SKILL_TRUNCATED_NOTICE
} from '../executor/skill-prompt'
import { loadSkillsFromDir } from '../skills/skill-loader'
import { loadDomainKnowledge, selectDomainKnowledge } from '../knowledge/domain-catalog'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'

function skill(id: string, content: string, over: Partial<SkillMeta> = {}): SkillMeta {
  return {
    id, name: `${id} 手册`, description: `摘要-${id}`, scope: 'custom', version: '1',
    filePath: `/skills/${id}.md`, platforms: [], stages: [], content, ...over
  }
}

describe('V1.4 R4 SK-02 统一技能适用性', () => {
  it('treats accountless platform guides as readable references without implying account access', () => {
    const scoped = { platforms: ['tiktok'] as const, stages: ['selling'] as const }
    const accountless = resolveSkillApplicability(scoped, null)
    expect(accountless.applicable).toBe(true)
    expect(accountless.accountless).toBe(true)
    expect(accountless.reason).toContain('不授予账号或外部动作权限')
    const mismatch = resolveSkillApplicability(scoped, { platform: 'x', stage: 'warmup' } as AccountTrack)
    expect(mismatch.applicable).toBe(false)
    expect(mismatch.reason).toContain('账号平台 x')
    expect(mismatch.reason).toContain('账号阶段 warmup')
    expect(resolveSkillApplicability(scoped, { platform: 'tiktok', stage: 'selling' } as AccountTrack).applicable).toBe(true)
  })

  it('lets accountless planning reference a public platform guide but still rejects account mismatches', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '账号无关研究', category: '软件' })
      store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex' })
      const account = store.createAccountTrack({
        projectId: project.id, platform: 'x', name: 'X 账号', accountKind: 'x_profile', stage: 'warmup'
      })
      const xWarmup = skill('x-warmup', '公开 X 指南', { platforms: ['x'], stages: ['warmup'], scope: 'platform' })
      const tiktokSelling = skill('tiktok-selling', 'TikTok 指南', { platforms: ['tiktok'], stages: ['selling'], scope: 'platform' })
      const draft = (skills: string[], accountTrackId: string | null = null) => ({
        key: 'draft', title: '研究用户反馈', taskType: 'general' as const, agentRole: 'creative' as const,
        accountTrackId, skuId: null, skills, estimatedCostUsd: 0, requiresHumanConfirm: false,
        execution: genericDocumentExecution(skills)
      })
      const ctx = { store, projectId: project.id, stage: 'proposal' as const,
        scope: { accountIds: null, skuIds: null, skills: [xWarmup, tiktokSelling] } }
      const accountless = validatePlanItem(ctx, draft(['x-warmup']))
      expect(accountless.issues).toEqual([])
      expect(accountless.item?.accountTrackId).toBeNull()
      expect(accountless.item?.skills).toEqual(['x-warmup'])
      expect(store.listAccountTracks(project.id)).toHaveLength(1)
      const wrong = validatePlanItem(ctx, draft(['tiktok-selling'], account.id))
      expect(wrong.issues.some((issue) => issue.code === 'SKILL_UNAVAILABLE' && issue.reason.includes('账号平台 x'))).toBe(true)
    } finally { store.close() }
  })
})

describe('V1.4 R4 SK-01 Worker 可选方法参考', () => {
  it('shows candidate summaries but only sends the explicitly chosen method body', () => {
    const chosen = skill('chosen', 'CHOSEN_BODY_ONLY')
    const platformGuide = skill('platform-x', 'PLATFORM_X_BODY_ONLY', { scope: 'platform', platforms: ['x'], stages: [] })
    const unrelated = skill('unrelated', 'UNRELATED_BODY_ONLY')
    const account = { platform: 'x', stage: 'warmup' } as AccountTrack
    const result = composeWorkerReferences(
      { skills: ['chosen'], agentRole: 'creative' },
      [chosen, platformGuide, unrelated],
      null,
      account
    )
    expect(result.text).toContain(SKILL_SECTION_HEADER)
    expect(result.text).toContain('不是强制要求')
    expect(result.text).toContain('CHOSEN_BODY_ONLY')
    expect(result.text).toContain('[平台候选] platform-x')
    expect(result.text).toContain('摘要-platform-x')
    expect(result.text).not.toContain('PLATFORM_X_BODY_ONLY')
    expect(result.text).not.toContain('UNRELATED_BODY_ONLY')
    expect(result.text).not.toContain('【技能手册（必须遵守）】')
    expect(result.references).toContainEqual(expect.objectContaining({ id: 'chosen', status: 'included', selectedBy: 'chosen' }))
    expect(result.references).toContainEqual(expect.objectContaining({ id: 'platform-x', status: 'indexed', selectedBy: 'platform_suggested' }))
    expect(result.skillDocuments.map((doc) => doc.id)).toEqual(expect.arrayContaining(['chosen', 'platform-x']))
  })

  it('accepts accountless explicit platform guidance and records inapplicable account scoped skills as omitted', () => {
    const guide = skill('platform-tiktok', 'TIKTOK_PUBLIC_GUIDE_BODY', { platforms: ['tiktok'], stages: ['selling'] })
    const accountless = composeWorkerReferences({ skills: ['platform-tiktok'], agentRole: 'creative' }, [guide], null, null)
    expect(accountless.text).toContain('TIKTOK_PUBLIC_GUIDE_BODY')
    expect(accountless.references.find((ref) => ref.id === 'platform-tiktok')?.status).toBe('included')
    const mismatched = composeWorkerReferences(
      { skills: ['platform-tiktok'], agentRole: 'creative' }, [guide], null,
      { platform: 'x', stage: 'warmup' } as AccountTrack
    )
    expect(mismatched.text).not.toContain('TIKTOK_PUBLIC_GUIDE_BODY')
    expect(mismatched.references.find((ref) => ref.id === 'platform-tiktok')).toMatchObject({ status: 'omitted' })
    expect(mismatched.skillDocuments).toEqual([])
  })

  it('marks truncation with sent/total chars, nextOffset, and enables skill_read only when the workspace offers it', () => {
    const long = skill('long-guide', '甲'.repeat(13_000) + 'TAIL_EXCEPTION_XYZ')
    const without = composeWorkerReferences({ skills: ['long-guide'], agentRole: 'creative' }, [long], null, null)
    const withoutRef = without.references.find((ref) => ref.id === 'long-guide')!
    expect(without.text).toContain(SKILL_TRUNCATED_NOTICE)
    expect(without.text).not.toContain('TAIL_EXCEPTION_XYZ')
    expect(without.text).toContain('当前执行器不提供续读工具')
    expect(withoutRef.status).toBe('truncated')
    expect(withoutRef.nextOffset).toBe(withoutRef.sentChars)
    expect(withoutRef.sentHash).toBe(promptContentHash(long.content.slice(0, withoutRef.sentChars)))
    expect(withoutRef.sentChars).toBeLessThan(long.content.length)
    const withRead = composeWorkerReferences(
      { skills: ['long-guide'], agentRole: 'creative' }, [long], null, null, { allowSkillRead: true }
    )
    expect(withRead.text).toContain(`offset=${withoutRef.sentChars}`)
    expect(withRead.text).toContain('skill_read')
  })

  it('readSkillChunk continues exactly where the previous chunk ended and reports eof/hash', () => {
    const full = '0123456789abcdef'
    const first = readSkillChunk({ id: 'x', content: full }, 0, 10)
    expect(first).toMatchObject({ offset: 0, nextOffset: 10, eof: false, content: '0123456789', totalChars: 16 })
    const second = readSkillChunk({ id: 'x', content: full }, first.nextOffset, 10)
    expect(second).toMatchObject({ offset: 10, nextOffset: 16, eof: true, content: 'abcdef' })
    expect(second.sentHash).toBe(promptContentHash('abcdef'))
    expect(readSkillChunk({ id: 'x', content: full }, 99, 10)).toMatchObject({ offset: 16, content: '', eof: true })
  })
})

describe('V1.4 R4 SK-01 受控工作区 skill_read 续读', () => {
  it('reads only a visible skill chunk and returns SKILL_NOT_FOUND for unseen ids', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'r4-skill-read-'))
    const store = new AdeStore(':memory:')
    const guardrails = new GuardrailEngine(store, getToolSpec)
    try {
      const project = store.createProject({ name: 'skill_read 试点', category: '软件' })
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      seedVerifiedCodexObservation(store)
      const tail = 'TAIL_EXCEPTION_AFTER_BUDGET_XYZ'
      const long = skill('long-guide', '甲'.repeat(13_000) + tail, { version: '5' })
      const execution = { ...genericDocumentExecution(['long-guide']), runtimeMode: 'workspace' as const }
      const task = store.createTask({
        projectId: project.id, title: '按需读取长手册', taskType: 'general', agentRole: 'coordinator', execution
      })
      const prompts: string[] = []
      const result = await runTaskExecutor({
        store, guardrails, dataDir, taskId: task.id, skills: [long],
        cliRunnerOverride: async (req) => {
          prompts.push(req.prompt)
          if (prompts.length === 1) {
            expect(req.prompt).toContain('skill_read')
            expect(req.prompt).toContain('可选方法参考')
            expect(req.prompt).not.toContain(tail)
            const sent = Number(req.prompt.match(/offset=(\d+)/)?.[1])
            expect(sent).toBeGreaterThan(0)
            return { data: req.zodSchema.parse({ action: 'tool', toolId: 'skill_read',
              input: { skillId: 'long-guide', offset: sent, maxChars: 4000 } }),
              rawOutput: '', modelUsed: 'stub', durationMs: 1 }
          }
          if (prompts.length === 2) {
            expect(req.prompt).toContain('skill_chunk')
            expect(req.prompt).toContain(tail)
            return { data: req.zodSchema.parse({ action: 'tool', toolId: 'skill_read',
              input: { skillId: 'not-visible', offset: 0, maxChars: 100 } }),
              rawOutput: '', modelUsed: 'stub', durationMs: 1 }
          }
          expect(req.prompt).toContain('SKILL_NOT_FOUND')
          return { data: req.zodSchema.parse({ actions: [
            { action: 'tool', toolId: 'agent_write_delivery', input: { key: 'delivery', body: '已按需读完整手册并交付' } },
            { action: 'finish', summary: '完成' }
          ] }), rawOutput: '', modelUsed: 'stub', durationMs: 1 }
        }
      })
      expect(result.run.status).toBe('succeeded')
      expect(prompts).toHaveLength(3)
      const trace = result.run.promptReferences?.find((ref) => ref.id === 'long-guide')
      expect(trace).toMatchObject({ kind: 'skill', status: 'truncated' })
      expect(trace?.nextOffset).toBe(trace?.sentChars)
      const readLog = store.listAuditLogs(project.id).find((log) =>
        log.action === 'runtime.workspace_tool' && log.reason?.includes('skill_read') === true && log.decision === 'allowed')
      expect(readLog?.metadataJson).toContain('"sentChars"')
      expect(store.listAuditLogs(project.id).some((log) =>
        log.decision === 'blocked' && log.metadataJson.includes('SKILL_NOT_FOUND'))).toBe(true)
    } finally {
      store.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})

describe('V1.4 R4 SK-03 领域知识与候选排序', () => {
  it('loads versioned domain knowledge from data and does not exclude an entry just because the role is not listed', () => {
    const entries = loadDomainKnowledge()
    expect(entries.map((entry) => entry.id)).toEqual(expect.arrayContaining(['saas-promotion', 'ecommerce-video']))
    expect(entries.every((entry) => entry.version === '2' && entry.source.length > 0 && entry.body.length > 0)).toBe(true)
    const project = { businessProfile: { domain: 'saas_growth', skillIds: [], knowledgeRefs: ['saas-promotion', 'missing-ref'] },
      businessProfileLegacy: false } as unknown as Project
    const selected = selectDomainKnowledge(project, 'creative')
    expect(selected.entries.map((entry) => entry.id)).toEqual(expect.arrayContaining(['saas-promotion']))
    expect(selected.entries.every((entry) => entry.domains.includes('saas_growth'))).toBe(true)
    expect(selected.unavailable).toEqual(['missing-ref'])
  })

  it('keeps an accountless research template to research, marks preset methods as assumptions, and does not publish', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '无账号调研', category: '解压玩具' })
      const preview = previewPlan(store, [], project.id, '只做竞品调研，不发布')
      expect(preview.items.length).toBeGreaterThan(0)
      expect(preview.items.every((item) => item.accountTrackId === null)).toBe(true)
      expect(preview.items.every((item) => item.taskType !== 'publish')).toBe(true)
      expect(preview.items.some((item) => item.taskType === 'research')).toBe(true)
      expect(preview.warnings.some((warning) => warning.includes('模板假设'))).toBe(true)
    } finally { store.close() }
  })
})

describe('V1.4 R4 SK-04 手册不再把经验写成普遍义务', () => {
  it('rewrites warmup, apparel, replication, draft export and review guidance as optional testable methods', () => {
    const loaded = new Map(loadSkillsFromDir(join(process.cwd(), 'skills')).map((entry) => [entry.id, entry]))
    const warmup = loaded.get('stage-warmup')!.content
    expect(warmup).toContain('假设')
    expect(warmup).toContain('观察窗口')
    expect(warmup).not.toContain('绝对不提价格')
    expect(warmup).not.toContain('必须遵守')
    const apparel = loaded.get('category-apparel-footwear')!.content
    expect(apparel).toContain('纯文案')
    expect(apparel).toContain('待证明')
    expect(apparel).not.toContain('强制必拍')
    expect(apparel).not.toContain('必须至少包含以下 3 类实拍细节镜头')
    const exportDraft = loaded.get('export-jianying-draft')!.content
    expect(exportDraft).toContain('按需')
    expect(exportDraft).toContain('只要求 MP4')
    const review = loaded.get('growth-analysis')!.content
    expect(review).toContain('反例')
    expect(review).toContain('未知')
    expect(readFileSync(join(process.cwd(), 'knowledge', 'domain-knowledge.json'), 'utf8')).toContain('"version": "2"')
  })
})
