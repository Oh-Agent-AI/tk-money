import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Platform, SkillMeta } from '../../shared/contracts'
import { unknownPlatformMessage } from '../../shared/platform-registry'
import { applyBotAction } from '../bot/actions'
import { buildAction } from '../bot/messages'
import { previewPlan, previewPlanWithRuntime } from '../coordinator/planner'
import { SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { buildOkrDraft } from '../okr/draft'
import { runStructuredCli } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'

const SKILLS: SkillMeta[] = ['platform-tiktok'].map((id) => ({
  id,
  name: id,
  description: id,
  scope: 'platform',
  filePath: `/skills/${id}/SKILL.md`,
  platforms: ['tiktok'],
  stages: ['warmup', 'selling'],
  content: `# ${id}`
}))

let tempDir = ''

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = ''
})

function commerceBlob(titles: string[]): string {
  return titles.join('\n')
}

describe('CORE-02 business profile, platforms, planner and KR', () => {
  it('keeps historical projects on the ecommerce baseline and allows more than one account', () => {
    const store = new AdeStore(':memory:')
    try {
      expect(SCHEMA_VERSION).toBe(15)
      const columns = store.db.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>
      expect(columns.map((column) => column.name)).toEqual(
        expect.arrayContaining(['business_profile_json', 'single_account'])
      )
      const accountColumns = store.db.prepare('PRAGMA table_info(account_tracks)').all() as Array<{
        name: string
      }>
      expect(accountColumns.map((column) => column.name)).toContain('landing_url_override')

      const project = store.createProject({ name: '历史童鞋', category: '童鞋' })
      expect(project.businessProfileLegacy).toBe(true)
      expect(project.businessProfile.domain).toBe('ecommerce')
      expect(project.singleAccount).toBe(false)

      const selling = store.createAccountTrack({
        projectId: project.id,
        name: '卖货号',
        platform: 'tiktok',
        accountKind: 'tiktok_marketing',
        stage: 'selling'
      })
      store.createAccountTrack({
        projectId: project.id,
        name: '第二条',
        platform: 'tiktok',
        accountKind: 'tiktok_official',
        stage: 'warmup'
      })
      expect(store.listAccountTracks(project.id)).toHaveLength(2)
      expect(selling.capabilities.canSpendAds).toBe(false)
      expect(selling.objectiveTarget).toBe(500)

      const preview = previewPlan(store, SKILLS, project.id, '做一轮竞品拆解并规划带货')
      expect(commerceBlob(preview.items.map((item) => item.title))).toContain('带货')
      expect(preview.items.some((item) => item.agentRole === 'research')).toBe(true)

      const draft = buildOkrDraft(store, project.id, '挂车放量', preview)
      expect(draft.needsConfirmation).toBeUndefined()
      expect(draft.cycleDays).toBe(30)
      expect(draft.keyResults.some((kr) => kr.target === 500)).toBe(true)
    } finally {
      store.close()
    }
  })

  it('lets a promotion project omit SKU and refuses commerce templates, unknown platforms and a second account', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-core02-'))
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({
        name: '自己的内容推广',
        category: '自有栏目',
        singleAccount: true,
        businessProfile: {
          domain: 'saas_growth',
          goal: null,
          purpose: 'promotion',
          skillIds: [],
          knowledgeRefs: []
        },
        initialAccount: {
          name: '主号',
          platform: 'x',
          accountKind: 'x_profile',
          stage: 'warmup',
          landingUrlOverride: 'https://example.com/owner-page'
        }
      })
      expect(project.businessProfileLegacy).toBe(false)
      expect(store.listSkus(project.id)).toHaveLength(0)
      const account = store.listAccountTracks(project.id)[0]
      expect(account.platform).toBe('x')
      expect(account.accountKind).toBe('x_profile')
      expect(account.landingUrlOverride).toBe('https://example.com/owner-page')
      expect(account.capabilities.canAttachProduct).toBe(false)
      expect(account.capabilities.canSpendAds).toBe(false)
      expect(account.objectiveTarget).toBe(1)
      expect(account.objectiveTitle).not.toContain('1000')
      expect(account.objectiveTitle).not.toContain('GMV')

      expect(() =>
        store.createAccountTrack({
          projectId: project.id,
          name: '第二个',
          platform: 'x',
          accountKind: 'x_profile'
        })
      ).toThrow(/一个项目一个账号/)

      expect(() =>
        store.createAccountTrack({
          projectId: project.id,
          name: '抖音号',
          platform: 'douyin' as Platform,
          accountKind: 'x_profile'
        })
      ).toThrow(unknownPlatformMessage('douyin'))

      const closedProject = store.createProject({ name: '未开放平台', category: '测试' })
      expect(() =>
        store.createAccountTrack({
          projectId: closedProject.id,
          name: '小红书号',
          platform: 'xiaohongshu',
          accountKind: 'xiaohongshu_profile'
        })
      ).toThrow(/本轮未作为试点开放/)

      const preview = previewPlan(store, SKILLS, project.id, '做一轮竞品拆解并写介绍')
      expect(preview.summary).not.toContain('Oh Agent')
      expect(preview.items.every((item) => !/带货|挂车|复刻|剪映/.test(item.title))).toBe(true)
      expect(preview.items.every((item) => !item.description.includes('Oh Agent'))).toBe(true)
      expect(preview.items.every((item) => item.skuId == null)).toBe(true)
      expect(preview.items.some((item) => item.agentRole === 'research')).toBe(false)
      expect(preview.items.some((item) => item.agentRole === 'creative')).toBe(false)
      expect(preview.items.some((item) => item.agentRole === 'channel_x')).toBe(true)

      const unset = buildOkrDraft(store, project.id, '先做一轮内容', preview)
      expect(unset.needsConfirmation).toBe(true)
      expect(unset.keyResults).toEqual([])
      expect(unset.confirmationPrompt).toContain('不会填入 GMV')
      expect(unset.cycleDays).toBe(14)

      store.db
        .prepare(`UPDATE projects SET business_profile_json = ? WHERE id = ?`)
        .run(
          JSON.stringify({
            domain: 'saas_growth',
            goal: 'awareness',
            purpose: 'promotion',
            skillIds: [],
            knowledgeRefs: []
          }),
          project.id
        )
      const aware = buildOkrDraft(store, project.id, '先做一轮内容', preview)
      expect(aware.needsConfirmation).toBe(true)
      expect(aware.keyResults.some((kr) => kr.metric.kind === 'platform_metric' && kr.metric.field === 'organic_gmv_usd')).toBe(
        false
      )
      expect(aware.keyResults.every((kr) => kr.target !== 500 && kr.target !== 1000)).toBe(true)

      store.db
        .prepare(`UPDATE projects SET business_profile_json = ? WHERE id = ?`)
        .run(
          JSON.stringify({
            domain: 'saas_growth',
            goal: 'revenue',
            purpose: 'promotion',
            skillIds: [],
            knowledgeRefs: []
          }),
          project.id
        )
      const revenue = buildOkrDraft(store, project.id, '看收入', preview)
      expect(revenue.keyResults).toEqual([])
      expect(revenue.confirmationPrompt).toContain('不会改填 GMV')

      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      const throwing: typeof runStructuredCli = async () => {
        throw new Error('CLI runtime "cli_codex" exited with code 1: login required')
      }
      await expect(
        previewPlanWithRuntime(store, SKILLS, project.id, '写介绍', undefined, tempDir, throwing)
      ).rejects.toThrow(/login required/)
      expect(store.listTasks(project.id)).toHaveLength(0)

      const commerceFallback: typeof runStructuredCli = async (req) => ({
        data: req.zodSchema.parse({
          summary: '带货计划',
          items: [
            {
              key: 'sell_1',
              title: '带货快复刻',
              deliverable: '成片',
              description: '挂车视频',
              taskType: 'content',
              agentRole: 'creative',
              accountTrackId: account.id,
              skuId: null,
              skills: ['replication-fast-clone'],
              estimatedCostUsd: 1,
              requiresHumanConfirm: false,
              humanConfirmNote: null,
              dependsOnKey: null
            }
          ]
        }),
        rawOutput: '',
        modelUsed: 'fake',
        durationMs: 1
      })
      await expect(
        previewPlanWithRuntime(store, SKILLS, project.id, '写介绍', undefined, tempDir, commerceFallback)
      ).rejects.toThrow(/不会改用电商带货模板/)

      const humanPlan: typeof runStructuredCli = async (req) => ({
        data: req.zodSchema.parse({
          summary: '写一条介绍',
          items: [
            {
              key: 'copy_1',
              title: '写一条介绍帖',
              deliverable: '文案',
              description: '人工起草',
              taskType: 'general',
              agentRole: 'creative',
              accountTrackId: account.id,
              skuId: null,
              skills: [],
              estimatedCostUsd: 0,
              requiresHumanConfirm: false,
              humanConfirmNote: null,
              dependsOnKey: null
            }
          ]
        }),
        rawOutput: '',
        modelUsed: 'fake',
        durationMs: 1
      })
      const accepted = await previewPlanWithRuntime(
        store,
        SKILLS,
        project.id,
        '写介绍',
        undefined,
        tempDir,
        humanPlan
      )
      expect(accepted.items).toHaveLength(1)
      expect(accepted.items[0].agentRole).toBe('coordinator')
      expect(accepted.items[0].executorSupported).toBe(false)
      expect(accepted.summary).not.toContain('带货')

      const goalBack = store.getProject(project.id)
      expect(goalBack?.businessProfile.goal).toBe('revenue')
      store.db
        .prepare(`UPDATE projects SET business_profile_json = ? WHERE id = ?`)
        .run(
          JSON.stringify({
            domain: 'saas_growth',
            goal: null,
            purpose: 'promotion',
            skillIds: [],
            knowledgeRefs: []
          }),
          project.id
        )
      const fresh = previewPlan(store, SKILLS, project.id, '写介绍')
      const draft = buildOkrDraft(store, project.id, fresh.prompt, fresh)
      const message = store.createBotMessage({
        projectId: project.id,
        role: 'bot',
        kind: 'plan',
        text: fresh.summary,
        plan: { ...fresh, okrDraft: draft },
        actions: [buildAction({ type: 'confirm_plan', label: '确认并开始执行', recommended: true })]
      })
      const replied = await applyBotAction(
        {
          store,
          guardrails: new GuardrailEngine(store, getToolSpec),
          dataDir: tempDir,
          runTask: async () => {
            throw new Error('不应派工')
          },
          startWorkflow: () => undefined,
          resetTaskFailures: () => undefined
        },
        { projectId: project.id, message, action: message.actions[0] }
      )
      expect(store.listTasks(project.id).length).toBeGreaterThan(0)
      expect(store.getActiveObjective(project.id)).toBeNull()
      expect(replied.some((entry) => entry.text.includes('不会填入 GMV'))).toBe(true)
      expect(store.listTasks(project.id).every((task) => task.agentRole !== 'creative')).toBe(true)
      expect(store.listTasks(project.id).every((task) => !task.title.includes('带货'))).toBe(true)
    } finally {
      store.close()
    }
  })

  it('keeps a new ecommerce profile on the video baseline, but an unset goal does not invent KR numbers', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({
        name: '新电商',
        category: '玩具',
        businessProfile: { domain: 'ecommerce', goal: null, purpose: 'commerce' }
      })
      store.createAccountTrack({
        projectId: project.id,
        name: '卖货号',
        platform: 'tiktok',
        accountKind: 'tiktok_marketing',
        stage: 'selling'
      })
      const preview = previewPlan(store, SKILLS, project.id, '做带货视频')
      expect(preview.items.some((item) => item.title.includes('带货'))).toBe(true)
      const draft = buildOkrDraft(store, project.id, '做带货视频', preview)
      expect(draft.needsConfirmation).toBe(true)
      expect(draft.keyResults).toEqual([])
      expect(draft.confirmationPrompt).toContain('不会填入 GMV')
    } finally {
      store.close()
    }
  })
})
