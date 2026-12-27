/**
 * INT-13 统一计划校验（TK-Money V1.3 §05）。
 *
 * 同一组反例——跨项目的账号 / SKU / 输入产物、失效技能、错误渠道、计划环、未授权来源、
 * 不支持的 Runtime、未确认的发布、养号期挂车、未登记能力、缺少 execution——
 * 从四个入口提交时必须得到同一个错误码，并且被拒绝后不留下任务、目标或外部调用：
 * - Coordinator：模型输出 → CoordinatorPlanCliSchema → 统一规则（允许一次修复）
 * - Manager：模型原始输出 → parseManagerTurn → 管理动作工具的回执
 * - Plan Patch：已确认计划上的 add_task（不授权浏览器来源）
 * - 手工创建：IPC 使用的 createManualTask
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentRole, SkillMeta, TaskExecution, TaskType } from '../../shared/contracts'
import type { ManagerPlanItem } from '../../shared/manager-contracts'
import { DEFAULT_MANAGER_POLICY } from '../../shared/manager-contracts'
import { bindManagerActionProposal, parseManagerTurn } from '../bot/manager-actions'
import { createManagerActionTool } from '../bot/manager-executor'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import { seedPassedMemberDeliveryTest } from './helpers/member-delivery-fixtures'
import { AdeStore } from '../db/store'
import { listManagerActionLedger } from '../db/manager-state'
import { createManualTask } from '../coordinator/manual-task'
import { buildPlanPreviewFromManagerProposal } from '../coordinator/manager-plan-preview'
import { PlanInputError } from '../coordinator/plan-errors'
import { confirmPlan, PlanProposalError, previewPlanWithRuntime } from '../coordinator/planner'
import { validatePlanItem, validateTaskBeforeExecution } from '../coordinator/plan-validation'
import type { runStructuredCli } from '../runtime/cli-runner'

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-plan-validation-'))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

const PROMPT = '整理一份公开资料调研报告'

const SKILLS: SkillMeta[] = [{
  id: 'research-basics',
  name: 'research-basics',
  description: '公开资料调研的基础方法',
  scope: 'research',
  filePath: '/skills/research-basics/SKILL.md',
  platforms: [],
  stages: [],
  content: '# 调研\n先列出来源，再整理结论。'
}]

function genericExecution(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mode: 'agent',
    executorId: 'generic_agent',
    runtimeId: 'cli_codex',
    inputArtifactIds: [],
    expectedOutputs: [{ key: 'report', kind: 'document', required: true, acceptanceCriteria: [] }],
    ...overrides
  }
}

function humanExecution(): Record<string, unknown> {
  return { mode: 'human', executorId: null, runtimeId: null, inputArtifactIds: [], expectedOutputs: [] }
}

/** 在项目 A 里合法的一项任务；每个反例在它的基础上只改一处。 */
function baseItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: 'draft',
    title: '公开资料调研',
    deliverable: '调研报告',
    description: '阅读公开资料并整理成报告',
    taskType: 'research',
    agentRole: 'research',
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
    execution: genericExecution(),
    ...overrides
  }
}

interface Fixture {
  store: AdeStore
  projectId: string
  /** 占位符 → 项目内的真实 ID；反例用占位符书写，提交前替换 */
  ids: Record<string, string>
  /** 已确认的一份计划（一项任务），供 Plan Patch 入口追加任务 */
  planId: string
}

async function setup(): Promise<Fixture> {
  const store = new AdeStore(':memory:')
  const profile = { domain: 'saas_growth' as const, goal: null, purpose: 'promotion' as const }
  const project = store.createProject({ name: '计划校验 A', category: 'SaaS', businessProfile: profile })
  const other = store.createProject({ name: '计划校验 B', category: 'SaaS', businessProfile: profile })
  for (const agentRole of ['coordinator', 'research', 'creative'] as const) {
    store.setRuntimeBinding({ agentRole, runtimeId: 'cli_codex', projectId: project.id })
  }
  const ids: Record<string, string> = {
    accountA: store.createAccountTrack({
      projectId: project.id, name: 'A 主账号', platform: 'tiktok', accountKind: 'tiktok_marketing', stage: 'selling'
    }).id,
    warmupAccountA: store.createAccountTrack({
      projectId: project.id, name: 'A 养号账号', platform: 'tiktok', accountKind: 'tiktok_marketing', stage: 'warmup'
    }).id,
    skuA: store.createSku({ projectId: project.id, code: 'A-1', name: '商品 A', tier: 'S' }).id,
    accountB: store.createAccountTrack({
      projectId: other.id, name: 'B 主账号', platform: 'tiktok', accountKind: 'tiktok_marketing', stage: 'selling'
    }).id,
    skuB: store.createSku({ projectId: other.id, code: 'B-1', name: '商品 B', tier: 'S' }).id
  }
  const filePath = join(tempDir, 'b-brief.md')
  writeFileSync(filePath, '项目 B 的资料')
  ids.assetB = store.createAsset({
    projectId: other.id, kind: 'document', filePath, sha256: 'fixture-b'
  }).id

  const preview = buildPlanPreviewFromManagerProposal({
    store,
    projectId: project.id,
    // 模型原始形状的条目：由宿主校验，这里只负责组装提案
    proposal: {
      summary: '种子计划',
      items: [baseItem({ key: 'seed', title: '已确认的调研任务' })] as unknown as ManagerPlanItem[]
    },
    prompt: PROMPT,
    skills: SKILLS
  })
  confirmPlan(store, { previewToken: preview.previewToken, projectId: project.id })
  return { store, projectId: project.id, ids, planId: preview.previewToken }
}

type EntryName = 'coordinator' | 'manager' | 'patch' | 'manual'
const ALL_ENTRIES: readonly EntryName[] = ['coordinator', 'manager', 'patch', 'manual']

interface Outcome {
  /** 入口返回或抛出的全部错误码；空数组表示被接受 */
  codes: string[]
}

/**
 * 四个入口都走真实路径：模型原始输出先过各自的 Zod，再进统一规则。
 * 返回入口给出的错误码，而不是直接调 validatePlanItem——要验的就是入口之间没有差别。
 */
async function submitThrough(
  entry: EntryName,
  fixture: Fixture,
  items: Record<string, unknown>[],
  seq: number
): Promise<Outcome> {
  const { store, projectId, planId } = fixture
  if (entry === 'coordinator') {
    let attempts = 0
    const runner = (async (req: { zodSchema: { parse: (value: unknown) => unknown } }) => {
      attempts += 1
      return { data: req.zodSchema.parse({ summary: '反例计划', items }), rawOutput: '', modelUsed: 'stub', durationMs: 1 }
    }) as unknown as typeof runStructuredCli
    try {
      await previewPlanWithRuntime(store, SKILLS, projectId, PROMPT, undefined, tempDir, runner)
      return { codes: [] }
    } catch (err) {
      if (err instanceof PlanProposalError) {
        // 一次修复机会用完才拒绝
        expect(attempts).toBe(2)
        return { codes: err.issues.map(({ code }) => code) }
      }
      throw err
    }
  }
  if (entry === 'manual') {
    const item = items[items.length - 1]
    try {
      createManualTask(store, {
        projectId,
        title: String(item.title),
        agentRole: item.agentRole as AgentRole,
        taskType: item.taskType as TaskType,
        accountTrackId: (item.accountTrackId ?? null) as string | null,
        skuId: (item.skuId ?? null) as string | null,
        skills: item.skills as string[],
        execution: item.execution as TaskExecution | undefined
      }, { skills: SKILLS })
      return { codes: [] }
    } catch (err) {
      if (err instanceof PlanInputError) return { codes: err.issues.map(({ code }) => code) }
      throw err
    }
  }

  // Manager 与 Plan Patch 共用管理动作工具，从模型原始输出开始解析。
  // 授权与校验是两件事：打开自动调整计划的授权，动作才会走到统一校验。
  const tool = createManagerActionTool({
    store,
    projectId,
    policy: { ...DEFAULT_MANAGER_POLICY, autoReprioritizePendingTasks: true, maxAdditionalTasks: 100 },
    text: PROMPT,
    skills: SKILLS
  })
  const added = items[items.length - 1]
  const rawTurn = entry === 'manager'
    ? {
        reply: null,
        actions: [{
          actionId: `act-${seq}`, targetRef: projectId, expectedVersion: 0, reason: '提交反例',
          action: { kind: 'propose_plan', payload: { summary: '反例计划', items } }
        }]
      }
    : {
        reply: null,
        actions: [{
          actionId: `patch-${seq}`, targetRef: planId, expectedVersion: 1, reason: '追加反例任务',
          action: {
            kind: 'propose_plan_patch',
            payload: {
              planId, expectedVersion: 1, reason: '追加反例任务',
              changes: [{ type: 'add_task', item: added }]
            }
          }
        }]
      }
  const parsed = parseManagerTurn(rawTurn)
  if (!parsed.ok) return { codes: ['INVALID_SCHEMA'] }
  const receipt = await tool.execute(bindManagerActionProposal(projectId, parsed.value.actions![0]))
  if (receipt.status === 'applied') return { codes: [] }
  return { codes: (receipt.issues ?? []).map(({ code }) => code) }
}

interface Counterexample {
  name: string
  code: string
  /** 不适用的入口及原因 */
  skip?: Partial<Record<EntryName, string>>
  items: () => Record<string, unknown>[]
}

const COUNTEREXAMPLES: Counterexample[] = [
  { name: '跨项目的账号', code: 'ACCOUNT_OUT_OF_SCOPE', items: () => [baseItem({ accountTrackId: 'accountB' })] },
  { name: '跨项目的 SKU', code: 'SKU_OUT_OF_SCOPE', items: () => [baseItem({ skuId: 'skuB' })] },
  {
    name: '跨项目的输入产物', code: 'INPUT_NOT_ACCEPTED',
    items: () => [baseItem({ execution: genericExecution({ inputArtifactIds: ['assetB'] }) })]
  },
  { name: '失效技能', code: 'SKILL_UNAVAILABLE', items: () => [baseItem({ skills: ['ghost-skill'] })] },
  {
    name: '错误渠道', code: 'CHANNEL_ROLE_MISMATCH',
    items: () => [baseItem({
      taskType: 'publish', agentRole: 'creative', accountTrackId: 'accountA', execution: humanExecution()
    })]
  },
  {
    name: '计划环 / 依赖不在计划中', code: 'INVALID_DEPENDENCY_GRAPH',
    items: () => [baseItem({ key: 'a', dependsOnKey: 'b' }), baseItem({ key: 'b', dependsOnKey: 'a' })],
    skip: { manual: '手工创建只有一项任务，没有依赖图' }
  },
  {
    name: '未授权来源', code: 'BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER',
    items: () => [baseItem({ execution: genericExecution({
      runtimeMode: 'workspace', browserResearch: { allowedOrigins: ['https://not-mentioned.example.com'] }
    }) })]
  },
  {
    // G14 后预检与执行端一致按任务显式 runtimeId 解析：cli_claude 本身是可用推理引擎，
    // 不再因「与角色绑定不同」被拒；local_builtin 对 generic_agent 才是两端一致拒绝的不支持 Runtime。
    name: '不支持的 Runtime', code: 'RUNTIME_UNAVAILABLE',
    items: () => [baseItem({ execution: genericExecution({ runtimeId: 'local_builtin' }) })]
  },
  {
    name: '发布未经人工确认', code: 'APPROVAL_REQUIRED',
    items: () => [baseItem({
      taskType: 'publish', agentRole: 'channel_tiktok', accountTrackId: 'accountA',
      requiresHumanConfirm: false, execution: humanExecution()
    })],
    skip: { manual: '手工创建发布任务时由创建者本人确认，入口总是视为需要人工发布' }
  },
  {
    name: '养号期挂车', code: 'WARMUP_SKU',
    items: () => [baseItem({ taskType: 'content', agentRole: 'creative', accountTrackId: 'warmupAccountA', skuId: 'skuA' })]
  },
  {
    name: '养号期挂车发布', code: 'WARMUP_SKU',
    items: () => [baseItem({
      taskType: 'publish', agentRole: 'channel_tiktok', accountTrackId: 'warmupAccountA', skuId: 'skuA',
      requiresHumanConfirm: true, execution: humanExecution()
    })]
  },
  {
    name: '未登记的能力', code: 'CAPABILITY_UNREGISTERED',
    items: () => [baseItem({ requiredCapabilities: ['time_travel'] })],
    skip: {
      coordinator: 'Coordinator 的计划 Schema 没有这个字段，多余字段在 Zod 层被剥离',
      manual: '手工创建的输入没有 requiredCapabilities 字段'
    }
  },
  { name: '缺少 execution', code: 'EXECUTION_REQUIRED', items: () => [baseItem({ execution: undefined })] }
]

/** 反例里的 ID 占位符换成项目内的真实 ID（accountB / skuB / assetB 指向项目 B）。 */
function resolveIds(value: unknown, ids: Record<string, string>): unknown {
  if (Array.isArray(value)) return value.map((entry) => resolveIds(entry, ids))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, resolveIds(entry, ids)]))
  }
  return typeof value === 'string' && value in ids ? ids[value] : value
}

describe('INT-13 同一组反例在所有入口得到一致结果', () => {
  for (const counterexample of COUNTEREXAMPLES) {
    it(`${counterexample.name} → ${counterexample.code}`, async () => {
      const fixture = await setup()
      const { store, projectId } = fixture
      try {
        const items = counterexample.items().map((item) => resolveIds(item, fixture.ids) as Record<string, unknown>)
        const tasksBefore = store.listTasks(projectId).length
        let seq = 0
        for (const entry of ALL_ENTRIES) {
          if (counterexample.skip?.[entry]) continue
          seq += 1
          // Plan Patch 只追加一项：依赖图反例改成依赖一个不在计划里的 key
          const submitted = entry === 'patch'
            ? [{
                ...items[items.length - 1],
                key: `patch-${seq}`,
                ...(counterexample.code === 'INVALID_DEPENDENCY_GRAPH' ? { dependsOnKey: 'not-in-plan' } : {})
              }]
            : items
          const outcome = await submitThrough(entry, fixture, submitted, seq)
          expect(outcome.codes, entry).toContain(counterexample.code)

          // 被拒绝后不留痕迹：没有新任务、没有目标、没有已应用的管理动作、没有新的计划卡片
          expect(store.listTasks(projectId), entry).toHaveLength(tasksBefore)
          expect(store.getActiveObjective(projectId), entry).toBeNull()
          expect(listManagerActionLedger(store, projectId), entry).toEqual([])
          expect(
            store.listBotMessages(projectId).some((message) =>
              message.kind === 'plan' && message.plan?.items.some(({ key }) => key !== 'seed')),
            entry
          ).toBe(false)
        }
      } finally {
        store.close()
      }
    })
  }

  it('合法的任务在四个入口都被接受，错误码为空', async () => {
    const fixture = await setup()
    const { store, projectId } = fixture
    try {
      let seq = 0
      for (const entry of ALL_ENTRIES) {
        seq += 1
        const outcome = await submitThrough(entry, fixture, [{ ...baseItem(), key: `ok-${seq}` }], seq)
        expect(outcome.codes, entry).toEqual([])
      }
      // Coordinator 的提案只生成预览；Manager 的提案在 V1.5 计划自动确认后默认立即确认建任务（仍只发一张计划卡片）；
      // 落库的是种子计划、Manager 自动确认的一项、Plan Patch 追加的一项和手工创建的一项
      expect(store.listTasks(projectId)).toHaveLength(4)
      expect(store.listBotMessages(projectId).filter((message) => message.kind === 'plan')).toHaveLength(1)
    } finally {
      store.close()
    }
  })
})

describe('INT-13 确认阶段重读当前状态', () => {
  it('preserves the selected member through preview and confirmation even with two agents in the role', async () => {
    const { store, projectId } = await setup()
    try {
      seedPassedMemberDeliveryTest(store, 'cli_codex')
      const ids = ['甲', '乙'].map(displayName => inviteTeamMember(store, {
        projectId, displayName, role: 'research', responsibility: '拆解竞品', runtimeId: 'cli_codex', separateIdentity: true
      }).memberId)
      const preview = (id: string) => buildPlanPreviewFromManagerProposal({
        store, projectId, prompt: PROMPT, skills: SKILLS,
        proposal: { summary: '指派调研', items: [baseItem({ assigneeMemberId: id })] as unknown as ManagerPlanItem[] }
      })
      expect(() => preview('unknown')).toThrow()
      const plan = preview(ids[1])
      expect(plan.items[0].assigneeMemberId).toBe(ids[1])
      const result = confirmPlan(store, { previewToken: plan.previewToken, projectId })
      expect(result.createdTasks[0].assigneeMemberId).toBe(ids[1])
    } finally { store.close() }
  })

  function previewOf(fixture: Fixture, summary: string): string {
    return buildPlanPreviewFromManagerProposal({
      store: fixture.store,
      projectId: fixture.projectId,
      // 未显式钉死 execution.runtimeId 的任务随角色绑定解析；改角色绑定后预检与执行端一致拒跑。
      proposal: { summary, items: [baseItem({ execution: genericExecution({ runtimeId: null }) })] as unknown as ManagerPlanItem[] },
      prompt: PROMPT,
      skills: SKILLS
    }).previewToken
  }

  it('预览后 Runtime 绑定被换掉：整单拒绝并指出错误码与字段，不创建任何任务', async () => {
    const fixture = await setup()
    const { store, projectId } = fixture
    try {
      const previewToken = previewOf(fixture, '会被拒绝的计划')
      store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'local_builtin', projectId })
      const tasksBefore = store.listTasks(projectId).length
      let caught: unknown
      try {
        confirmPlan(store, { previewToken, projectId })
      } catch (err) {
        caught = err
      }
      const issues = (caught as { issues?: Array<{ code: string; field: string; retryable: boolean }> }).issues ?? []
      expect(issues.map(({ code }) => code)).toContain('RUNTIME_UNAVAILABLE')
      expect(issues[0].field).toBe('execution.runtimeId')
      expect(issues[0].retryable).toBe(true)
      expect((caught as Error).message).toContain('RUNTIME_UNAVAILABLE')
      expect(store.listTasks(projectId)).toHaveLength(tasksBefore)
      expect(store.getPlanConfirmation(previewToken)).toBeNull()
    } finally {
      store.close()
    }
  })

  it('补齐 Runtime 后同一份预览原样重试即可确认（可重试的问题如实标记）', async () => {
    const fixture = await setup()
    const { store, projectId } = fixture
    try {
      const previewToken = previewOf(fixture, '稍后确认的计划')
      store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'local_builtin', projectId })
      expect(() => confirmPlan(store, { previewToken, projectId })).toThrow(/RUNTIME_UNAVAILABLE/)
      store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex', projectId })
      expect(confirmPlan(store, { previewToken, projectId }).createdTasks).toHaveLength(1)
    } finally {
      store.close()
    }
  })
})

describe('HC-03 养号账号的内部商品研究与对外推广区分', () => {
  it('warmup 账号的内部研究/离线草稿引用 SKU 在四个入口都被接受', async () => {
    const fixture = await setup()
    const { store, projectId, ids } = fixture
    try {
      let seq = 0
      for (const entry of ALL_ENTRIES) {
        seq += 1
        const item = resolveIds({
          ...baseItem({
            key: `internal-${seq}`,
            title: '内部商品资料研究与离线草稿',
            taskType: 'research',
            agentRole: 'research',
            accountTrackId: 'warmupAccountA',
            skuId: 'skuA'
          })
        }, ids) as Record<string, unknown>
        const outcome = await submitThrough(entry, fixture, [item], seq)
        expect(outcome.codes, entry).toEqual([])
      }
      // 种子计划 1 项 + Plan Patch 追加 1 项 + 手工创建 1 项；Coordinator 只出预览，
      // Manager 的提案在 V1.5 计划自动确认后默认立即确认建任务（+1）。
      expect(store.listTasks(projectId)).toHaveLength(4)
      const warmupSkuTasks = store.listTasks(projectId).filter((task) =>
        task.accountTrackId === ids.warmupAccountA && task.skuId === ids.skuA)
      expect(warmupSkuTasks).toHaveLength(3)
      expect(warmupSkuTasks.every((task) => task.taskType === 'research')).toBe(true)
    } finally {
      store.close()
    }
  })

  it('warmup 账号的对外推广任务引用 SKU 即使执行方式是文档也继续被拒', async () => {
    const fixture = await setup()
    const { store, projectId, ids } = fixture
    try {
      const content = store.createTask({
        projectId,
        accountTrackId: ids.warmupAccountA,
        skuId: ids.skuA,
        taskType: 'content',
        agentRole: 'creative',
        title: '养号期对外推广',
        execution: genericExecution() as unknown as TaskExecution
      })
      expect(validateTaskBeforeExecution(store, content).map(({ code }) => code)).toContain('WARMUP_SKU')

      const allowed = store.createTask({
        projectId,
        accountTrackId: ids.warmupAccountA,
        skuId: ids.skuA,
        taskType: 'research',
        agentRole: 'research',
        title: '内部商品研究',
        execution: genericExecution() as unknown as TaskExecution
      })
      expect(validateTaskBeforeExecution(store, allowed)).toEqual([])

      const publish = store.createTask({
        projectId,
        accountTrackId: ids.warmupAccountA,
        skuId: ids.skuA,
        taskType: 'publish',
        agentRole: 'channel_tiktok',
        title: '养号期挂车发布',
      })
      expect(validateTaskBeforeExecution(store, publish).map(({ code }) => code)).toContain('WARMUP_SKU')
    } finally {
      store.close()
    }
  })

  it('warmup 账号的 general 离线文案任务引用 SKU 被接受，仍不执行对外发布', async () => {
    const fixture = await setup()
    const { store, projectId, ids } = fixture
    try {
      const validated = validatePlanItem(
        { store, projectId, stage: 'preview', scope: { accountIds: null, skuIds: null } },
        {
          key: 'offline-copy',
          title: '商品卖点离线文案草稿',
          taskType: 'general',
          agentRole: 'coordinator',
          accountTrackId: ids.warmupAccountA,
          skuId: ids.skuA,
          skills: [],
          estimatedCostUsd: 0,
          requiresHumanConfirm: false,
          execution: genericExecution({
            expectedOutputs: [{
              key: 'copy',
              kind: 'document',
              required: true,
              acceptanceCriteria: ['只生成内部离线草稿，不对外发布']
            }]
          })
        }
      )
      expect(validated.issues).toEqual([])
      expect(validated.item?.skuId).toBe(ids.skuA)
    } finally {
      store.close()
    }
  })
})
