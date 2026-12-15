import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import type { OkrDraft, PlanPreview, PlanPreviewItem } from '../../shared/contracts'
import type { GoalRef, ManagerKeyResultProposal, ObjectiveProposal } from '../../shared/manager-contracts'
import { applyBotAction } from '../bot/actions'
import { buildAction } from '../bot/messages'
import { confirmPlan, rememberPlanPreview } from '../coordinator/planner'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { createObjectiveFromDraft } from '../okr/objective-setup'
import { getToolSpec } from '../tools/tool-registry'

function item(
  partial: Partial<PlanPreviewItem> & Pick<PlanPreviewItem, 'key' | 'title'>
): PlanPreviewItem {
  return {
    deliverable: '交付',
    description: '说明',
    taskType: 'content',
    agentRole: 'creative',
    accountTrackId: null,
    accountName: null,
    accountStage: null,
    skuId: null,
    skuCode: null,
    skills: [],
    estimatedCostUsd: 0,
    requiresHumanConfirm: false,
    humanConfirmNote: null,
    dependsOnKey: null,
    executorSupported: true,
    ...partial
  }
}

function kr(key: string, extra: Partial<ManagerKeyResultProposal> = {}): ManagerKeyResultProposal {
  return {
    key,
    title: `关键结果 ${key}`,
    metric: { kind: 'publish_count' },
    direction: 'higher',
    baseline: 0,
    target: 10,
    unit: '条',
    dataSource: '发布登记记录',
    weight: 1,
    ...extra
  }
}

function preview(
  store: AdeStore,
  projectId: string,
  token: string,
  items: PlanPreviewItem[],
  extra: {
    objectiveProposal?: ObjectiveProposal
    keyResultProposals?: ManagerKeyResultProposal[]
    okrDraft?: OkrDraft | null
  } = {}
): PlanPreview {
  const value: PlanPreview = {
    previewToken: token,
    projectId,
    prompt: '联合规划测试',
    scope: {},
    summary: '联合规划测试预览',
    items,
    totalEstimatedCostUsd: 0,
    accountStageSnapshot: {},
    warnings: [],
    okrDraft: extra.okrDraft ?? null,
    createdAt: new Date().toISOString(),
    ...(extra.objectiveProposal ? { objectiveProposal: extra.objectiveProposal } : {}),
    ...(extra.keyResultProposals ? { keyResultProposals: extra.keyResultProposals } : {})
  }
  rememberPlanPreview(value)
  return value
}

function okrDraft(): OkrDraft {
  return {
    objectiveTitle: '已有活跃目标',
    cycleDays: 30,
    keyResults: [
      {
        title: '发布条数',
        metric: { kind: 'publish_count' },
        direction: 'higher',
        baseline: 0,
        target: 12,
        unit: '条',
        dataSource: '发布登记记录',
        weight: 1
      }
    ]
  }
}

describe('MGR-03/MGR-04 目标 · KR · 任务联合提案与确认事务', () => {
  it('同一事务创建 Objective → KR → Task，并把 proposed_kr 局部 key 映射为真实 KR ID', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '联合提案项目', category: '推广' })
      const p = preview(
        store,
        project.id,
        'joint_ok',
        [
          item({
            key: 'content',
            title: '内容制作',
            priority: 'P0',
            inputRefs: ['asset_brief_1'],
            objective: '用内容贡献 GMV 目标',
            contributesTo: [{ kind: 'proposed_kr', key: 'gmv' }]
          }),
          item({
            key: 'publish',
            title: '发布登记',
            dependsOnKey: 'content',
            contributesTo: [{ kind: 'proposed_kr', key: 'publish' }]
          })
        ],
        {
          objectiveProposal: { title: '本周期增长目标', cycleDays: 14 },
          keyResultProposals: [
            kr('gmv', { title: '自然流 GMV 日均', target: 500, unit: 'USD/天' }),
            kr('publish', { target: 8, weight: 0.5 })
          ]
        }
      )

      const result = confirmPlan(store, {
        previewToken: p.previewToken,
        projectId: project.id,
        actor: 'ceo'
      })
      const objective = store.getActiveObjective(project.id)
      expect(objective).not.toBeNull()
      expect(objective!.title).toBe('本周期增长目标')
      expect(objective!.source).toBe('bot_draft')
      expect(result.createdObjective?.id).toBe(objective!.id)
      const krs = store.listKeyResults(objective!.id)
      expect(krs).toHaveLength(2)
      const gmv = krs.find((entry) => entry.title === '自然流 GMV 日均')!
      const publish = krs.find((entry) => entry.title === '关键结果 publish')!

      const content = result.createdTasks.find((task) => task.title === '内容制作')!
      const publishTask = result.createdTasks.find((task) => task.title === '发布登记')!
      expect(content.objectiveId).toBe(objective!.id)
      expect(content.contributesTo).toEqual([{ kind: 'existing_kr', id: gmv.id }])
      expect(content.priority).toBe('P0')
      expect(content.inputRefs).toEqual(['asset_brief_1'])
      expect(publishTask.objectiveId).toBe(objective!.id)
      expect(publishTask.contributesTo).toEqual([{ kind: 'existing_kr', id: publish.id }])
      expect(publishTask.parentTaskId).toBe(content.id)
      // 读回也是真实 ID，不是只在返回值上做表面替换
      expect(store.getTask(content.id)?.contributesTo).toEqual([{ kind: 'existing_kr', id: gmv.id }])
      expect(store.getPlanConfirmation(p.previewToken)?.taskIds).toEqual(
        result.createdTasks.map((task) => task.id)
      )

      // 重复确认幂等：不重复建目标、KR 或任务
      const again = confirmPlan(store, { previewToken: p.previewToken, projectId: project.id })
      expect(again.deduplicated).toBe(true)
      expect(again.createdObjective).toBeUndefined()
      expect(store.listTasks(project.id)).toHaveLength(2)
      expect(store.listKeyResults(objective!.id)).toHaveLength(2)
    } finally {
      store.close()
    }
  })

  it('目标或数字 needsConfirmation 为真时确认被拒，不创建 Objective/KR/Task 也不留下确认记录', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '未确认目标项目', category: '推广' })
      const p = preview(
        store,
        project.id,
        'joint_unconfirmed',
        [item({ key: 'a', title: '内容', contributesTo: [{ kind: 'proposed_kr', key: 'publish' }] })],
        {
          objectiveProposal: {
            title: '待确认目标',
            cycleDays: 14,
            needsConfirmation: true,
            confirmationPrompt: '请确认目标数字'
          },
          keyResultProposals: [kr('publish')]
        }
      )
      expect(() => confirmPlan(store, { previewToken: p.previewToken, projectId: project.id })).toThrow(
        /目标或数字尚未确认/
      )
      expect(store.getActiveObjective(project.id)).toBeNull()
      expect(store.listKeyResults('never-created')).toEqual([])
      expect(store.listTasks(project.id)).toHaveLength(0)
      expect(store.getPlanConfirmation(p.previewToken)).toBeNull()
    } finally {
      store.close()
    }
  })

  it('旧 okrDraft.needsConfirmation 的确认路径同样不再创建任务或启动 Workflow', async () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '待确认草案项目', category: '推广' })
      const p = preview(store, project.id, 'legacy_unconfirmed', [item({ key: 'a', title: '内容' })])
      const draft: OkrDraft = {
        objectiveTitle: '待确认目标',
        cycleDays: 14,
        keyResults: [
          {
            title: '发布条数',
            metric: { kind: 'publish_count' },
            direction: 'higher',
            baseline: 0,
            target: 8,
            unit: '条',
            dataSource: '发布登记记录',
            weight: 1
          }
        ],
        needsConfirmation: true,
        confirmationPrompt: '请确认目标数字，不会填入默认 GMV。'
      }
      const message = store.createBotMessage({
        projectId: project.id,
        role: 'bot',
        kind: 'plan',
        text: p.summary,
        plan: { ...p, okrDraft: draft },
        actions: [buildAction({ type: 'confirm_plan', label: '确认并开始执行', recommended: true })]
      })
      let starts = 0
      const replies = await applyBotAction(
        {
          store,
          guardrails: new GuardrailEngine(store, getToolSpec),
          dataDir: tmpdir(),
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
      expect(replies[0].text).toContain('没有创建任务')
      expect(replies[0].text).toContain('没有派工')
      expect(replies[0].text).toContain('请确认目标数字')
      expect(replies[0].text).toContain('不会填入默认 GMV')
      expect(starts).toBe(0)
      expect(store.listTasks(project.id)).toHaveLength(0)
      expect(store.getActiveObjective(project.id)).toBeNull()
      expect(store.getPlanConfirmation(p.previewToken)).toBeNull()
    } finally {
      store.close()
    }
  })

  it('proposed_kr 必须是本次提案里的 key；没有 objectiveProposal 时不能提交局部引用', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '局部引用校验', category: '推广' })
      const missing = preview(
        store,
        project.id,
        'joint_missing_key',
        [item({ key: 'a', title: '内容', contributesTo: [{ kind: 'proposed_kr', key: 'nope' }] })],
        {
          objectiveProposal: { title: '目标', cycleDays: 14 },
          keyResultProposals: [kr('publish')]
        }
      )
      expect(() => confirmPlan(store, { previewToken: missing.previewToken, projectId: project.id })).toThrow(
        /提案中不存在的关键结果：nope/
      )
      expect(store.getActiveObjective(project.id)).toBeNull()
      expect(store.listTasks(project.id)).toHaveLength(0)
      expect(store.getPlanConfirmation(missing.previewToken)).toBeNull()

      const noObjective = preview(store, project.id, 'no_objective_ref', [
        item({ key: 'a', title: '内容', contributesTo: [{ kind: 'proposed_kr', key: 'publish' }] })
      ])
      expect(() =>
        confirmPlan(store, { previewToken: noObjective.previewToken, projectId: project.id })
      ).toThrow(/没有提出新目标/)
      expect(store.listTasks(project.id)).toHaveLength(0)
      expect(store.getPlanConfirmation(noObjective.previewToken)).toBeNull()

      // 没有目标提案的探索性任务允许不绑定 OKR 直接确认
      const exploratory = preview(store, project.id, 'exploratory_ok', [
        item({ key: 'a', title: '排查问题' })
      ])
      const result = confirmPlan(store, {
        previewToken: exploratory.previewToken,
        projectId: project.id
      })
      expect(result.createdTasks).toHaveLength(1)
      expect(result.createdTasks[0].objectiveId).toBeNull()
      expect(result.createdTasks[0].contributesTo).toBeNull()
      expect(result.createdObjective).toBeUndefined()
      expect(store.getActiveObjective(project.id)).toBeNull()
    } finally {
      store.close()
    }
  })

  it('existing_kr 必须属于当前活跃目标；有活跃目标时不得再提案新目标', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '既有目标引用', category: '推广' })
      const objective = createObjectiveFromDraft(store, project.id, okrDraft(), 'ceo')
      const existingKr = store.listKeyResults(objective.id)[0]
      const foreign = preview(
        store,
        project.id,
        'existing_missing',
        [
          item({
            key: 'a',
            title: '内容',
            contributesTo: [{ kind: 'existing_kr', id: 'kr_from_other_project' }]
          })
        ]
      )
      expect(() => confirmPlan(store, { previewToken: foreign.previewToken, projectId: project.id })).toThrow(
        /不属于当前活跃目标/
      )
      expect(store.listTasks(project.id)).toHaveLength(0)
      expect(store.getPlanConfirmation(foreign.previewToken)).toBeNull()

      const validRefs: GoalRef[] = [{ kind: 'existing_kr', id: existingKr.id }]
      const valid = preview(store, project.id, 'existing_ok', [
        item({ key: 'a', title: '内容', contributesTo: validRefs })
      ])
      const confirmed = confirmPlan(store, { previewToken: valid.previewToken, projectId: project.id })
      expect(confirmed.createdTasks[0].objectiveId).toBe(objective.id)
      expect(confirmed.createdTasks[0].contributesTo).toEqual(validRefs)
      expect(confirmed.createdObjective).toBeUndefined()

      const secondObjective = preview(
        store,
        project.id,
        'active_conflict',
        [item({ key: 'a', title: '内容' })],
        {
          objectiveProposal: { title: '第二个目标', cycleDays: 14 },
          keyResultProposals: [kr('publish')]
        }
      )
      expect(() =>
        confirmPlan(store, { previewToken: secondObjective.previewToken, projectId: project.id })
      ).toThrow(/已有进行中的周期/)
      expect(store.listTasks(project.id)).toHaveLength(1)
      expect(store.getPlanConfirmation(secondObjective.previewToken)).toBeNull()
    } finally {
      store.close()
    }
  })

  it('KR 校验失败时整个确认事务回滚：不留下目标、KR、任务或确认记录', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '原子性校验', category: '推广' })
      const bad = preview(
        store,
        project.id,
        'joint_bad_kr',
        [item({ key: 'a', title: '内容', contributesTo: [{ kind: 'proposed_kr', key: 'publish' }] })],
        {
          objectiveProposal: { title: '目标', cycleDays: 14 },
          keyResultProposals: [
            kr('publish'),
            kr('bad', { title: '没有数据来源的 KR', dataSource: '   ' })
          ]
        }
      )
      expect(() => confirmPlan(store, { previewToken: bad.previewToken, projectId: project.id })).toThrow(
        /没有数据来源/
      )
      expect(store.getActiveObjective(project.id)).toBeNull()
      expect(store.listTasks(project.id)).toHaveLength(0)
      expect(store.getPlanConfirmation(bad.previewToken)).toBeNull()
      const remainingKrs = store.db.prepare('SELECT COUNT(*) AS n FROM key_results').get() as { n: number }
      expect(remainingKrs.n).toBe(0)

      // 目标与 KR 已在事务内创建、随后任务写入失败时，必须整体回滚（不能留下无主目标或 KR）
      const badTask = preview(
        store,
        project.id,
        'joint_bad_task',
        [
          item({
            key: 'a',
            title: '内容',
            contributesTo: [{ kind: 'proposed_kr', key: 'publish' }],
            inputRefs: [42 as unknown as string]
          })
        ],
        {
          objectiveProposal: { title: '目标', cycleDays: 14 },
          keyResultProposals: [kr('publish')]
        }
      )
      expect(() => confirmPlan(store, { previewToken: badTask.previewToken, projectId: project.id })).toThrow(
        /inputRefs/
      )
      expect(store.getActiveObjective(project.id)).toBeNull()
      expect(store.listTasks(project.id)).toHaveLength(0)
      expect(store.getPlanConfirmation(badTask.previewToken)).toBeNull()
      expect((store.db.prepare('SELECT COUNT(*) AS n FROM key_results').get() as { n: number }).n).toBe(0)
    } finally {
      store.close()
    }
  })
})
