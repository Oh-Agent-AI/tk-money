import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Platform, SkillMeta } from '../../shared/contracts'
import { unknownPlatformMessage } from '../../shared/platform-registry'
import { applyBotAction } from '../bot/actions'
import { buildAction } from '../bot/messages'
import { confirmPlan, previewPlan, previewPlanWithRuntime } from '../coordinator/planner'
import { SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { runTaskExecutor } from '../executor/task-executor'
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
    expect(SCHEMA_VERSION).toBe(54)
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

      store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex' })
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
              dependsOnKey: null,
              execution: { mode: 'agent', executorId: 'video_replication', runtimeId: null, inputArtifactIds: [], expectedOutputs: [{ key: 'video', kind: 'video', required: true, acceptanceCriteria: [] }] }
            }
          ]
        }),
        rawOutput: '',
        modelUsed: 'fake',
        durationMs: 1
      })
      await expect(
        previewPlanWithRuntime(store, SKILLS, project.id, '写介绍', undefined, tempDir, commerceFallback)
      ).rejects.toThrow(/技能「replication-fast-clone」未在可用范围内/)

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
              dependsOnKey: null,
              execution: { mode: 'agent', executorId: 'generic_agent', runtimeId: null, inputArtifactIds: [], expectedOutputs: [{ key: 'brief', kind: 'document', required: true, acceptanceCriteria: [] }] }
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

      const explicitVideo: typeof runStructuredCli = async (req) => ({
        data: req.zodSchema.parse({
          summary: '制作 SaaS 产品演示',
          items: [{
            key: 'demo', title: '制作产品演示视频', description: '展示产品界面', deliverable: '演示 MP4',
            taskType: 'content', agentRole: 'creative', accountTrackId: account.id, skuId: null,
            skills: [], estimatedCostUsd: 0, requiresHumanConfirm: false, humanConfirmNote: null, dependsOnKey: null,
            execution: { mode: 'agent', executorId: 'video_replication', runtimeId: null, inputArtifactIds: [], expectedOutputs: [{ key: 'video', kind: 'video', required: true, acceptanceCriteria: [] }] }
          }]
        }),
        rawOutput: '', modelUsed: 'stub', durationMs: 1
      })
      const video = await previewPlanWithRuntime(store, SKILLS, project.id, '制作产品演示', undefined, tempDir, explicitVideo)
      expect(video.items[0].execution?.executorId).toBe('video_replication')
      expect(video.items[0].execution?.expectedOutputs[0].kind).toBe('video')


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
      let starts = 0
      const replied = await applyBotAction(
        {
          store,
          guardrails: new GuardrailEngine(store, getToolSpec),
          dataDir: tempDir,
          runTask: async () => {
            throw new Error('不应派工')
          },
          startWorkflow: () => {
            starts += 1
          },
          resetTaskFailures: () => undefined
        },
        { projectId: project.id, message, action: message.actions[0] }
      )
      // SPEC V1.1 §7.3：目标或数字未确认时，确认计划不得创建任务或派工。
      expect(store.listTasks(project.id)).toHaveLength(0)
      expect(store.getActiveObjective(project.id)).toBeNull()
      expect(replied.some((entry) => entry.text.includes('不会填入 GMV'))).toBe(true)
      expect(replied.some((entry) => entry.text.includes('没有创建任务'))).toBe(true)
      expect(replied.some((entry) => entry.text.includes('没有派工'))).toBe(true)
      expect(starts).toBe(0)
      expect(store.getPlanConfirmation(fresh.previewToken)).toBeNull()
      expect(store.listTasks(project.id).every((task) => task.agentRole !== 'creative')).toBe(true)
      expect(store.listTasks(project.id).every((task) => !task.title.includes('带货'))).toBe(true)
    } finally {
      store.close()
    }
  })

  it('accepts analytical wording while enforcing publication capability and safe landing overrides', async () => {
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
      const sku = store.createSku({ projectId: project.id, code: 'DEMO-SKU', name: '示例商品', tier: 'S' })
      store.updateAccountStage(account.id, 'selling', '验证发布能力')
      const phrases = [
        ['purchase', '比较网站购买流程', '记录商品链接和购物车步骤'],
        ['ads', '研究广告投流策略', '比较三种广告花费模型'],
        ['replica', '分析竞品爆款视频复刻趋势', '只交付文字报告'],
        ['price', '为商品比较三个标价', '记录 TikTok Shop 展示价']
      ]
      const readOnly = {
        mode: 'agent', executorId: 'generic_agent', runtimeId: 'cli_codex',
        inputArtifactIds: [], expectedOutputs: [{ key: 'report', kind: 'document', required: true, acceptanceCriteria: [] }]
      }
      const plan = (attachProduct: boolean): typeof runStructuredCli => async (req) => ({
        data: req.zodSchema.parse({
          summary: '一轮经营分析',
          items: [
            ...phrases.map(([key, title, description]) => ({
              key, title, description, deliverable: '报告', taskType: 'research', agentRole: 'coordinator',
              accountTrackId: account.id, skuId: null, skills: [], estimatedCostUsd: 0,
              requiresHumanConfirm: false, humanConfirmNote: null, dependsOnKey: null, execution: readOnly
            })),
            {
              key: 'publish', title: '人工发布', description: '走审批', deliverable: '人工平台回执',
              taskType: 'publish', agentRole: 'channel_x', accountTrackId: account.id,
              skuId: attachProduct ? sku.id : null, skills: [], estimatedCostUsd: 0,
              requiresHumanConfirm: true, humanConfirmNote: null, dependsOnKey: 'purchase',
              execution: { mode: 'human', executorId: null, runtimeId: null, inputArtifactIds: [], expectedOutputs: [] }
            }
          ]
        }), rawOutput: '', modelUsed: 'stub', durationMs: 1
      })
      let rejectedAttempts = 0
      const unchanged: typeof runStructuredCli = async (req) => {
        rejectedAttempts++
        return plan(true)(req)
      }
      await expect(previewPlanWithRuntime(store, SKILLS, project.id, '比较购买流程', undefined, tempDir, unchanged))
        .rejects.toThrow(/未开放商品绑定/)
      expect(rejectedAttempts).toBe(2)
      expect(store.listTasks(project.id)).toEqual([])

      const prompts: string[] = []
      const repair: typeof runStructuredCli = async (req) => {
        prompts.push(req.prompt)
        return plan(prompts.length === 1)(req)
      }
      const accepted = await previewPlanWithRuntime(store, SKILLS, project.id, '比较购买流程', undefined, tempDir, repair)
      expect(prompts).toHaveLength(2)
      expect(prompts[1]).toContain('"code":"PRODUCT_ATTACHMENT_UNAVAILABLE"')
      const confirmation = confirmPlan(store, { previewToken: accepted.previewToken, projectId: project.id })
      expect(confirmation.createdTasks.map(({ title }) => title)).toEqual([...phrases.map(([, title]) => title), '人工发布'])
      expect(confirmation.createdTasks.slice(0, -1).every(({ execution }) => execution?.executorId === 'generic_agent')).toBe(true)
      expect(confirmation.createdTasks.at(-1)?.execution?.mode).toBe('human')
    } finally {
      store.close()
    }
  })

  it('validates and persists explicit execution, refusing unknown executors and keeping the confirmed Runtime contract authoritative', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-planner-contract-'))
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({
        name: '童鞋', category: '童鞋', businessProfile: { domain: 'ecommerce', purpose: 'commerce' }
      })
      writeFileSync(join(tempDir, 'brief.md'), '上游商品简报：轻量、透气。')
      const asset = store.createAsset({
        projectId: project.id, kind: 'document', filePath: join(tempDir, 'brief.md'), sha256: 'fixture'
      })
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      store.setRuntimeBinding({ projectId: project.id, agentRole: 'creative', runtimeId: 'cli_claude' })

      const promptChecks: string[] = []
      const plan: typeof runStructuredCli = async (req) => {
        promptChecks.push(req.prompt)
        return {
          data: req.zodSchema.parse({
            summary: '准备营销文案',
            items: [{
              key: 'copy', title: '写童鞋文案', description: '按商品简报写', deliverable: '文本',
              taskType: 'content', agentRole: 'creative', accountTrackId: null, skuId: null, skills: [],
              estimatedCostUsd: 0, requiresHumanConfirm: false, humanConfirmNote: null, dependsOnKey: null,
              execution: {
                mode: 'agent',
                executorId: promptChecks.length === 1 ? 'invented_tool' : 'generic_agent',
                runtimeId: 'cli_claude',
                inputArtifactIds: [asset.id],
                expectedOutputs: [{ key: 'copy', kind: 'text', required: true, acceptanceCriteria: ['简报中有依据'] }]
              }
            }]
          }),
          rawOutput: '', modelUsed: 'stub', durationMs: 1
        }
      }
      const preview = await previewPlanWithRuntime(store, [], project.id, '写营销文案', undefined, tempDir, plan)
      expect(promptChecks).toHaveLength(2)
      expect(promptChecks[1]).toContain('EXECUTION_CONTRACT_INVALID')
      expect(promptChecks[1]).toContain('invented_tool')
      expect(preview.items[0].execution).toMatchObject({
        executorId: 'generic_agent', runtimeId: 'cli_claude', inputArtifactIds: [asset.id],
        expectedOutputs: [{ key: 'copy', kind: 'text', required: true, acceptanceCriteria: ['简报中有依据'] }]
      })
      const confirmation = { previewToken: preview.previewToken, projectId: project.id }
      store.setRuntimeBinding({ projectId: project.id, agentRole: 'creative', runtimeId: 'cli_codex' })
      expect(() => confirmPlan(store, confirmation)).toThrow(/要求 Runtime cli_claude/)
      expect(store.listTasks(project.id)).toEqual([])
      store.setRuntimeBinding({ projectId: project.id, agentRole: 'creative', runtimeId: 'cli_claude' })
      const [task] = confirmPlan(store, confirmation).createdTasks
      expect(task.execution).toEqual(preview.items[0].execution)
      store.setRuntimeBinding({ projectId: project.id, agentRole: 'creative', runtimeId: 'cli_codex' })
      const executed = await runTaskExecutor({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        taskId: task.id,
        cliRunnerOverride: async () => { throw new Error('Unexpected model call') }
      })
      expect(executed.run.runtimeId).toBe('cli_claude')
      expect(executed.run.errorMessage).toContain('INPUT_CONTENT_INVALID')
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
