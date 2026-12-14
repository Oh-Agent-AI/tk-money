import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Platform, SkillMeta } from '../../shared/contracts'
import { unknownPlatformMessage } from '../../shared/platform-registry'
import { applyBotAction } from '../bot/actions'
import { buildAction } from '../bot/messages'
import { confirmPlan, previewPlan, previewPlanWithRuntime } from '../coordinator/planner'
import { looksLikeCommerceTemplate } from '../coordinator/promotion-baseline'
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
      expect(SCHEMA_VERSION).toBe(16)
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

      const xhsProject = store.createProject({
        name: '小红书栏目',
        category: '自有栏目',
        singleAccount: true,
        businessProfile: {
          domain: 'creator',
          goal: 'awareness',
          purpose: 'promotion',
          skillIds: [],
          knowledgeRefs: []
        },
        initialAccount: {
          name: '小红书主号',
          platform: 'xiaohongshu',
          accountKind: 'xiaohongshu_profile',
          stage: 'warmup'
        }
      })
      const xhs = store.listAccountTracks(xhsProject.id)[0]
      expect(xhs.platform).toBe('xiaohongshu')
      expect(xhs.accountKind).toBe('xiaohongshu_profile')
      expect(xhs.landingUrlOverride).toBeNull()
      expect(xhs.capabilities.canSpendAds).toBe(false)
      expect(xhs.capabilities.canAttachProduct).toBe(false)
      expect(xhs.objectiveTitle).not.toContain('GMV')
      const xhsPreview = previewPlan(store, SKILLS, xhsProject.id, '写一条笔记，看播放和关注')
      expect(xhsPreview.items.some((item) => item.agentRole === 'channel_xiaohongshu')).toBe(true)
      expect(xhsPreview.items.every((item) => item.skuId == null)).toBe(true)
      expect(xhsPreview.items.every((item) => !/带货|挂车|GMV/.test(item.title))).toBe(true)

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
      expect(accepted.items[0].agentRole).toBe('creative')
      expect(accepted.items[0].execution?.mode).toBe('agent')
      expect(accepted.items[0].execution?.executorId).toBe('generic_agent')
      expect(accepted.items[0].executorSupported).toBe(true)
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

  it('rejects paraphrased commerce plans and non-http landing overrides', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-core02-guard-'))
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({
        name: '推广栏目',
        category: '自有栏目',
        businessProfile: {
          domain: 'creator',
          goal: 'awareness',
          purpose: 'promotion',
          skillIds: [],
          knowledgeRefs: []
        }
      })
      const account = store.createAccountTrack({
        projectId: project.id,
        name: '主号',
        platform: 'x',
        accountKind: 'x_profile',
        stage: 'warmup',
        landingUrlOverride: 'https://example.com/owner-page'
      })
      expect(account.landingUrlOverride).toBe('https://example.com/owner-page')
      const stored = store.db
        .prepare('SELECT landing_url_override FROM account_tracks WHERE id = ?')
        .get(account.id) as { landing_url_override: string }
      expect(stored.landing_url_override).toBe('https://example.com/owner-page')

      for (const hostile of ['javascript:alert(1)', 'JavaScript:alert(1)', 'file:///etc/passwd', 'FILE:///etc/passwd']) {
        expect(() =>
          store.createAccountTrack({
            projectId: project.id,
            name: `坏链接 ${hostile}`,
            platform: 'x',
            accountKind: 'x_profile',
            landingUrlOverride: hostile
          })
        ).toThrow(/仅允许 http\/https/)
      }
      expect(store.listAccountTracks(project.id)).toHaveLength(1)
      const overrides = store.db
        .prepare('SELECT landing_url_override FROM account_tracks')
        .all() as Array<{ landing_url_override: string | null }>
      expect(
        overrides.some((row) => /^(javascript|file):/i.test(String(row.landing_url_override ?? '')))
      ).toBe(false)

      const blank = store.createAccountTrack({
        projectId: project.id,
        name: '空链接',
        platform: 'x',
        accountKind: 'x_profile',
        landingUrlOverride: '   '
      })
      expect(blank.landingUrlOverride).toBeNull()

      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      const plan = (
        items: Array<{ key: string; title: string; description: string }>
      ): typeof runStructuredCli => {
        return async (req) => ({
          data: req.zodSchema.parse({
            summary: '一轮内容',
            items: items.map((item) => ({
              key: item.key,
              title: item.title,
              deliverable: '文案',
              description: item.description,
              taskType: 'general',
              agentRole: 'coordinator',
              accountTrackId: account.id,
              skuId: null,
              skills: [],
              estimatedCostUsd: 0,
              requiresHumanConfirm: false,
              humanConfirmNote: null,
              dependsOnKey: null
            }))
          }),
          rawOutput: '',
          modelUsed: 'fake',
          durationMs: 1
        })
      }

      const rejected = [
        {
          key: 'shop',
          title: '为商品制作 TikTok Shop 短视频并添加商品链接',
          description: '起草一条短视频'
        },
        {
          key: 'clone',
          title: 'Clone viral product video with shopping cart',
          description: 'Draft a post'
        },
        {
          key: 'desc_only',
          title: '写一条内容帖',
          description: '请添加商品链接并放进购物车'
        }
      ]
      for (const item of rejected) {
        await expect(
          previewPlanWithRuntime(store, SKILLS, project.id, '写介绍', undefined, tempDir, plan([item]))
        ).rejects.toThrow(/不会改用电商带货模板/)
      }
      expect(store.listTasks(project.id)).toHaveLength(0)

      const kept = [
        {
          key: 'post',
          title: '写一条内容帖',
          description: '目标是播放、互动、关注和点击'
        },
        {
          key: 'style',
          title: 'Clone the caption style',
          description: 'Aim for views, engagement, follows, and clicks'
        },
        {
          key: 'en_refusal',
          title: 'Do not add product links or shopping carts',
          description: 'Keep the post about views, engagement, follows, and clicks'
        },
        {
          key: 'zh_refusal',
          title: '不要在内容里出现任何形式的购物车',
          description: '只看播放、互动、关注和点击'
        },
        { key: 'no_daihuo', title: '不带货', description: '看播放和关注' },
        { key: 'no_do_daihuo', title: '不做带货', description: '看播放和关注' },
        { key: 'no_link', title: '没有商品链接', description: '看播放和关注' },
        { key: 'no_cart_attach', title: '未挂车', description: '看播放和关注' },
        { key: 'no_clone', title: '不复刻', description: '看播放和关注' },
        { key: 'no_cart', title: '无购物车', description: '看播放和关注' }
      ]
      for (const item of kept) {
        expect(looksLikeCommerceTemplate(item)).toBe(false)
      }
      for (const item of rejected) {
        expect(looksLikeCommerceTemplate(item)).toBe(true)
      }

      const accepted = await previewPlanWithRuntime(
        store,
        SKILLS,
        project.id,
        '写介绍',
        undefined,
        tempDir,
        plan(kept)
      )
      expect(accepted.items.map((item) => item.title)).toEqual(kept.map((item) => item.title))
      const confirmed = confirmPlan(store, { previewToken: accepted.previewToken, projectId: project.id })
      const confirmedTitles = confirmed.createdTasks.map((task) => task.title)
      expect(confirmedTitles).toEqual(
        expect.arrayContaining([
          '写一条内容帖',
          'Clone the caption style',
          'Do not add product links or shopping carts',
          '不要在内容里出现任何形式的购物车',
          '不复刻',
          '没有商品链接',
          '无购物车'
        ])
      )
      expect(confirmed.createdTasks).toHaveLength(kept.length)
      expect(confirmedTitles.some((title) => title.includes('TikTok Shop'))).toBe(false)

      const mixed = await previewPlanWithRuntime(
        store,
        SKILLS,
        project.id,
        '写介绍',
        undefined,
        tempDir,
        plan([
          {
            key: 'keep',
            title: '再写一条内容帖',
            description: '继续看播放、互动、关注和点击'
          },
          {
            key: 'drop',
            title: '为商品制作 TikTok Shop 短视频并添加商品链接',
            description: '加上购物车'
          }
        ])
      )
      expect(mixed.items.map((item) => item.title)).toEqual(['再写一条内容帖'])
      const mixedConfirmed = confirmPlan(store, {
        previewToken: mixed.previewToken,
        projectId: project.id
      })
      expect(mixedConfirmed.createdTasks.map((task) => task.title)).toEqual(['再写一条内容帖'])
      expect(store.listTasks(project.id).some((task) => task.title.includes('TikTok Shop'))).toBe(false)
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
