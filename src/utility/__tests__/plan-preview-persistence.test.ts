/**
 * INT-14 计划预览持久化 / UX-01 / UX-02 的数据库与 confirmPlan 行为（T04 自动化）。
 *
 * 授权前提：这里的确认由测试直接以 user/ceo 调用 confirmPlan（同步宿主确认入口），
 * 不驱动 Manager 模型回合，也不发起任何外部模型调用，所以不需要 allowFreeManagerRuntime。
 * 反例中故意撤销费用授权 / 改 Runtime 绑定，用来证明确认复查确实拦住了旧计划。
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ManagerKeyResultProposal, ManagerPlanItem } from '../../shared/manager-contracts'
import { buildPlanPreviewFromManagerProposal } from '../coordinator/manager-plan-preview'
import { confirmPlan, rememberPlanPreview } from '../coordinator/planner'
import { grantBrowserSourceAuthorization, revokeBrowserSourceAuthorization } from '../db/browser-source-authorizations'
import { replaceRuntimeAdapterObservations } from '../db/runtime-adapter-observations'
import { verifiedSessionObservationInput, seedVerifiedSessionObservation } from './helpers/session-adapter-observation-fixtures'
import { sessionAdapterVersion } from '../agent-session/driver-factory'
import { HOST_SESSION_ADAPTER_VERIFICATION_SOURCE } from '../../shared/runtime-adapter-capability'
import { confirmCostAuthorization, revokeCostAuthorization } from '../db/cost-authorization'
import {
  DEFAULT_PLAN_PREVIEW_TTL_MS,
  PLAN_PREVIEW_ISSUE_CODES,
  canonicalJson,
  contentHashOf,
  expirePlanPreviews,
  getPlanPreview,
  getPlanPreviewState,
  listPlanPreviews,
  markPlanPreviewCancelled,
  setPlanPreviewTtlMs
} from '../db/plan-previews'
import { AdeStore } from '../db/store'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
  vi.resetModules()
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-plan-preview-'))
  tempDirs.push(dir)
  return dir
}

function genericExecution(inputArtifactIds: string[] = []): Record<string, unknown> {
  return {
    mode: 'agent',
    executorId: 'generic_agent',
    runtimeId: 'cli_codex',
    inputArtifactIds,
    expectedOutputs: [{ key: 'report', kind: 'document', required: true, acceptanceCriteria: [] }]
  }
}

function baseItem(overrides: Record<string, unknown> = {}): ManagerPlanItem {
  return {
    key: 'report',
    title: '整理公开资料',
    deliverable: '一份调研报告',
    description: '整理公开资料形成调研报告',
    taskType: 'research',
    agentRole: 'research',
    accountTrackId: null,
    skuId: null,
    skills: [],
    estimatedCostUsd: 0,
    requiresHumanConfirm: false,
    humanConfirmNote: null,
    dependsOnKey: null,
    execution: genericExecution(),
    ...overrides
  } as unknown as ManagerPlanItem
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

function setup(dbPath = ':memory:'): { store: AdeStore; projectId: string } {
  const store = new AdeStore(dbPath)
  const project = store.createProject({
    name: 'INT-14 计划持久化',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: project.id })
  store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex', projectId: project.id })
  return { store, projectId: project.id }
}

function buildPreview(
  store: AdeStore,
  projectId: string,
  items: ManagerPlanItem[],
  extra: {
    objectiveProposal?: { title: string; cycleDays: number }
    keyResultProposals?: ManagerKeyResultProposal[]
    prompt?: string
  } = {}
) {
  return buildPlanPreviewFromManagerProposal({
    store,
    projectId,
    proposal: {
      summary: 'INT-14 测试计划',
      items,
      ...(extra.objectiveProposal ? { objectiveProposal: extra.objectiveProposal } : {}),
      ...(extra.keyResultProposals ? { keyResultProposals: extra.keyResultProposals } : {})
    },
    prompt: extra.prompt ?? '整理一份公开资料调研报告'
  })
}

function expectConfirmCode(fn: () => unknown, code: string): Error {
  let caught: unknown
  try {
    fn()
  } catch (err) {
    caught = err
  }
  expect(caught, `应抛出 ${code}`).toBeInstanceOf(Error)
  expect((caught as Error).message).toContain(code)
  return caught as Error
}

describe('INT-14 规范化内容哈希与有效期设置', () => {
  it('contentHashOf 对键顺序不敏感、对内容变化敏感', () => {
    expect(canonicalJson({ b: 1, a: { y: 2, x: [1, { d: 4, c: 3 }] }, skip: undefined }))
      .toBe(canonicalJson({ a: { x: [1, { c: 3, d: 4 }], y: 2 }, b: 1 }))
    const first = contentHashOf({ a: 1, b: [2, 3], text: '原始计划' })
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(contentHashOf({ text: '原始计划', b: [2, 3], a: 1 })).toBe(first)
    expect(contentHashOf({ a: 1, b: [2, 3], text: '被改动' })).not.toBe(first)
    expect(contentHashOf({ a: 1, b: [3, 2], text: '原始计划' })).not.toBe(first)
  })

  it('默认有效期 24 小时，可通过 app_settings 配置，非法值直接拒绝', () => {
    const { store, projectId } = setup()
    try {
      const preview = buildPreview(store, projectId, [baseItem()])
      const record = getPlanPreview(store, preview.previewToken)!
      expect(DEFAULT_PLAN_PREVIEW_TTL_MS).toBe(24 * 60 * 60 * 1000)
      expect(Date.parse(record.expiresAt) - Date.parse(record.createdAt)).toBe(DEFAULT_PLAN_PREVIEW_TTL_MS)
      expect(record.contentHash).toBe(contentHashOf(preview))
      expect(record.contentHashValid).toBe(true)
      expect(record.source).toBe('manager')
      expect(record.status).toBe('pending')

      setPlanPreviewTtlMs(store, 60_000)
      const short = buildPreview(store, projectId, [baseItem()])
      const shortRecord = getPlanPreview(store, short.previewToken)!
      expect(Date.parse(shortRecord.expiresAt) - Date.parse(shortRecord.createdAt)).toBe(60_000)
      expect(() => setPlanPreviewTtlMs(store, 1)).toThrow(/有效期/)
      expect(() => setPlanPreviewTtlMs(store, Number.NaN)).toThrow(/有效期/)
    } finally {
      store.close()
    }
  })
})

describe('INT-14 保存、版本、替代与终态', () => {
  it('同一项目新预览原子 supersede 旧 pending，旧卡指向新令牌；旧令牌与已取消/已过期令牌确认被拒', () => {
    const { store, projectId } = setup()
    try {
      const first = buildPreview(store, projectId, [baseItem({ key: 'first', title: '第一版任务' })])
      const firstRecord = getPlanPreview(store, first.previewToken)!
      expect(firstRecord.version).toBe(1)
      expect(firstRecord.status).toBe('pending')

      const second = buildPreview(store, projectId, [baseItem({ key: 'second', title: '第二版任务' })])
      const secondRecord = getPlanPreview(store, second.previewToken)!
      expect(secondRecord.version).toBe(2)
      const old = getPlanPreview(store, first.previewToken)!
      expect(old.status).toBe('superseded')
      expect(old.supersededBy).toBe(second.previewToken)
      expect(listPlanPreviews(store, projectId).filter((p) => p.status === 'pending')).toHaveLength(1)

      const supersededError = expectConfirmCode(
        () => confirmPlan(store, { previewToken: first.previewToken, projectId }),
        PLAN_PREVIEW_ISSUE_CODES.SUPERSEDED
      )
      expect(supersededError.message).toContain(second.previewToken)
      expect(store.listTasks(projectId)).toHaveLength(0)
      expect(store.getPlanConfirmation(first.previewToken)).toBeNull()

      const oldState = getPlanPreviewState(store, first.previewToken)
      expect(oldState.status).toBe('superseded')
      expect(oldState.supersededBy).toBe(second.previewToken)
      expect(oldState.confirmation).toBeNull()

      const third = buildPreview(store, projectId, [baseItem({ key: 'third', title: '第三版任务' })])
      expect(markPlanPreviewCancelled(store, third.previewToken)).toBe(true)
      expect(markPlanPreviewCancelled(store, third.previewToken)).toBe(false)
      expect(getPlanPreviewState(store, third.previewToken).status).toBe('cancelled')
      expectConfirmCode(
        () => confirmPlan(store, { previewToken: third.previewToken, projectId }),
        PLAN_PREVIEW_ISSUE_CODES.CANCELLED
      )
      // 取消/替代后没有创建任何任务或确认记录
      expect(store.listTasks(projectId)).toHaveLength(0)
      expect(store.getPlanConfirmation(third.previewToken)).toBeNull()

      const fourth = buildPreview(store, projectId, [baseItem({ key: 'fourth', title: '第四版任务' })])
      const expiredAt = new Date(Date.now() - 60_000).toISOString()
      store.db.prepare('UPDATE plan_previews SET expires_at = ? WHERE preview_token = ?').run(expiredAt, fourth.previewToken)
      expect(getPlanPreviewState(store, fourth.previewToken).status).toBe('expired')
      expectConfirmCode(
        () => confirmPlan(store, { previewToken: fourth.previewToken, projectId }),
        PLAN_PREVIEW_ISSUE_CODES.EXPIRED
      )
      expect(expirePlanPreviews(store)).toBe(0)
      expect(store.listTasks(projectId)).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('expirePlanPreviews 只把到期的 pending 标成 expired，并返回受影响数量', () => {
    const { store, projectId } = setup()
    try {
      const preview = buildPreview(store, projectId, [baseItem()])
      const past = new Date(Date.now() - 10_000).toISOString()
      store.db.prepare('UPDATE plan_previews SET expires_at = ? WHERE preview_token = ?').run(past, preview.previewToken)
      expect(expirePlanPreviews(store)).toBe(1)
      expect(getPlanPreview(store, preview.previewToken)!.status).toBe('expired')
      expect(expirePlanPreviews(store)).toBe(0)
    } finally {
      store.close()
    }
  })
})

describe('INT-14 重启恢复与幂等/并发（UX-02）', () => {
  it('关闭数据库并重新加载模块（模拟重启、空内存缓存）后，合法预览仍可确认且目标/KR/任务等价', async () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const { store, projectId } = setup(dbPath)
    const preview = buildPreview(
      store,
      projectId,
      [
        baseItem({
          key: 'research',
          title: '第一阶段调研',
          contributesTo: [{ kind: 'proposed_kr', key: 'publish' }]
        }),
        baseItem({
          key: 'write',
          title: '第二阶段写作',
          taskType: 'content',
          dependsOnKey: 'research',
          contributesTo: [{ kind: 'proposed_kr', key: 'publish' }]
        })
      ],
      {
        objectiveProposal: { title: '重启后仍要锁定的目标', cycleDays: 14 },
        keyResultProposals: [kr('publish', { title: '发布条数', target: 8 })]
      }
    )
    const expectedItems = preview.items.map((item) => ({ key: item.key, title: item.title }))
    store.close()

    // 新模块图 → previewCache 为空，只能从 plan_previews 回读
    vi.resetModules()
    const freshStoreModule = await import('../db/store')
    const freshPlanner = await import('../coordinator/planner')
    const freshPreviews = await import('../db/plan-previews')
    const reopened = new freshStoreModule.AdeStore(dbPath)
    try {
      const before = freshPreviews.getPlanPreviewState(reopened, preview.previewToken)
      expect(before.status).toBe('pending')
      expect(before.confirmation).toBeNull()

      const result = freshPlanner.confirmPlan(reopened, {
        previewToken: preview.previewToken,
        projectId,
        actor: 'ceo'
      })
      expect(result.deduplicated).toBe(false)
      expect(result.outcome).toBe('confirmed')
      expect(result.createdTaskIds).toHaveLength(2)
      expect(result.createdTaskIds).toEqual(result.createdTasks.map((task) => task.id))
      expect(result.objectiveId).toBeTruthy()

      const objective = reopened.getActiveObjective(projectId)
      expect(objective?.title).toBe('重启后仍要锁定的目标')
      const krs = reopened.listKeyResults(objective!.id)
      expect(krs.map((entry) => [entry.title, entry.target, entry.unit])).toEqual([['发布条数', 8, '条']])
      expect(reopened.listTasks(projectId).map((task) => task.title).sort()).toEqual(
        expectedItems.map((entry) => entry.title).sort()
      )
      expect(reopened.listTasks(projectId).every((task) => task.objectiveId === objective!.id)).toBe(true)
      const dependent = reopened.listTasks(projectId).find((task) => task.title === '第二阶段写作')!
      const parent = reopened.listTasks(projectId).find((task) => task.title === '第一阶段调研')!
      expect(dependent.parentTaskId).toBe(parent.id)

      const after = freshPreviews.getPlanPreviewState(reopened, preview.previewToken)
      expect(after.status).toBe('confirmed')
      expect(after.confirmation?.outcome).toBe('confirmed')
      expect(after.confirmation?.version).toBe(1)
      expect(after.confirmation?.createdTaskIds).toEqual(result.createdTaskIds)
      expect(after.confirmation?.objectiveId).toBe(objective!.id)
      expect(after.confirmation?.dispatch).toBeNull()

      const again = freshPlanner.confirmPlan(reopened, {
        previewToken: preview.previewToken,
        projectId,
        actor: 'ceo'
      })
      expect(again.deduplicated).toBe(true)
      expect(again.createdTaskIds).toEqual(result.createdTaskIds)
      expect(reopened.listTasks(projectId)).toHaveLength(2)
      expect(reopened.db.prepare('SELECT COUNT(*) AS n FROM objectives WHERE project_id = ?').get(projectId))
        .toMatchObject({ n: 1 })
    } finally {
      reopened.close()
    }
  })

  it('双击/并发确认同一令牌（Promise.all 的不同子集）只创建一组任务，后到者拿到相同任务 ID', async () => {
    const { store, projectId } = setup()
    try {
      const preview = buildPreview(store, projectId, [
        baseItem({ key: 'a', title: '任务 A' }),
        baseItem({ key: 'b', title: '任务 B' })
      ])
      const [first, second] = await Promise.all([
        Promise.resolve().then(() => confirmPlan(store, { previewToken: preview.previewToken, projectId, selectedKeys: ['a'] })),
        Promise.resolve().then(() => confirmPlan(store, { previewToken: preview.previewToken, projectId, selectedKeys: ['b'] }))
      ])
      expect([first.deduplicated, second.deduplicated].sort()).toEqual([false, true])
      expect(second.createdTaskIds).toEqual(first.createdTaskIds)
      expect(first.createdTaskIds).toEqual(first.createdTasks.map((task) => task.id))
      expect(store.listTasks(projectId)).toHaveLength(first.createdTaskIds.length)
      expect(store.listTasks(projectId)).toHaveLength(1)
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM plan_confirmations').get()).toMatchObject({ n: 1 })
      expect(getPlanPreviewState(store, preview.previewToken).confirmation?.createdTaskIds)
        .toEqual(first.createdTaskIds)
    } finally {
      store.close()
    }
  })

  it('两个窗口（同一 DB 文件两条连接）确认不同子集：后到者读取已生效的确认记录，不产生第二组任务', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const windowA = setup(dbPath).store
    const projectId = windowA.listProjects()[0]!.id
    const preview = buildPreview(windowA, projectId, [
      baseItem({ key: 'a', title: '窗口 A 子集任务' }),
      baseItem({ key: 'b', title: '窗口 B 子集任务' })
    ])
    const windowB = new AdeStore(dbPath)
    try {
      const first = confirmPlan(windowA, {
        previewToken: preview.previewToken,
        projectId,
        selectedKeys: ['a']
      })
      const late = confirmPlan(windowB, {
        previewToken: preview.previewToken,
        projectId,
        selectedKeys: ['b']
      })
      expect(first.deduplicated).toBe(false)
      expect(late.deduplicated).toBe(true)
      expect(late.createdTaskIds).toEqual(first.createdTaskIds)
      expect(late.createdTasks.map((task) => task.title)).toEqual(['窗口 A 子集任务'])
      expect(windowB.listTasks(projectId)).toHaveLength(1)
      // 后到者能看到已生效的版本和任务清单（不是只收到一句「已处理」）
      const state = getPlanPreviewState(windowB, preview.previewToken)
      expect(state.status).toBe('confirmed')
      expect(state.confirmation?.version).toBe(1)
      expect(state.confirmation?.createdTaskIds).toEqual(first.createdTaskIds)
    } finally {
      windowB.close()
      windowA.close()
    }
  })
})

describe('INT-14 预览后变化必须阻断（UX-02）', () => {
  it('预览后输入文件内容被改动：整单拒绝并写明哪个输入被改动，无任务/目标/确认记录', () => {
    const dir = makeTempDir()
    const store = setup().store
    try {
      const project = store.createProject({ name: '输入版本', category: 'SaaS' })
      store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex', projectId: project.id })
      const filePath = join(dir, 'brief.md')
      writeFileSync(filePath, '原始素材正文')
      const sha = createHash('sha256').update(readFileSync(filePath)).digest('hex')
      const asset = store.createAsset({
        projectId: project.id,
        kind: 'document',
        filePath,
        sha256: sha
      })
      const preview = buildPreview(store, project.id, [
        baseItem({ execution: genericExecution([asset.id]) })
      ])
      const record = getPlanPreview(store, preview.previewToken)!
      expect(record.inputVersions).toEqual([{
        artifactId: asset.id,
        sha256: sha,
        fileSha256: sha,
        taskKeys: ['report']
      }])

      writeFileSync(filePath, '预览后被改动的素材正文')
      const caught = expectConfirmCode(
        () => confirmPlan(store, { previewToken: preview.previewToken, projectId: project.id }),
        PLAN_PREVIEW_ISSUE_CODES.INPUT_CHANGED
      ) as Error & { issues?: Array<{ code: string; field: string; taskKey?: string; reason: string }> }
      expect(caught.issues?.[0]).toMatchObject({
        code: PLAN_PREVIEW_ISSUE_CODES.INPUT_CHANGED,
        field: 'execution.inputArtifactIds',
        taskKey: 'report'
      })
      expect(caught.issues?.[0]?.reason).toContain(asset.id)
      expect(caught.issues?.[0]?.reason).toContain('预览后被改动')
      expect(store.listTasks(project.id)).toHaveLength(0)
      expect(store.getPlanConfirmation(preview.previewToken)).toBeNull()
      expect(getPlanPreviewState(store, preview.previewToken).status).toBe('pending')
    } finally {
      store.close()
    }
  })

  it('预览后登记 sha256 变更同样被拦截（即使磁盘文件没动）', () => {
    const dir = makeTempDir()
    const store = setup().store
    try {
      const project = store.createProject({ name: '登记哈希变化', category: 'SaaS' })
      store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex', projectId: project.id })
      const filePath = join(dir, 'brief.md')
      writeFileSync(filePath, '登记版本素材')
      const asset = store.createAsset({
        projectId: project.id,
        kind: 'document',
        filePath,
        sha256: createHash('sha256').update(readFileSync(filePath)).digest('hex')
      })
      const preview = buildPreview(store, project.id, [
        baseItem({ execution: genericExecution([asset.id]) })
      ])
      store.db.prepare('UPDATE assets SET sha256 = ? WHERE id = ?').run('f'.repeat(64), asset.id)
      expectConfirmCode(
        () => confirmPlan(store, { previewToken: preview.previewToken, projectId: project.id }),
        PLAN_PREVIEW_ISSUE_CODES.INPUT_CHANGED
      )
      expect(store.listTasks(project.id)).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('落库快照被篡改（内容哈希异常）整单拒绝；跨项目确认被拒；无任务与确认记录', () => {
    const { store, projectId } = setup()
    try {
      const other = store.createProject({ name: '另一个项目', category: 'SaaS' })
      const preview = buildPreview(store, projectId, [baseItem()])
      expectConfirmCode(
        () => confirmPlan(store, { previewToken: preview.previewToken, projectId: other.id }),
        PLAN_PREVIEW_ISSUE_CODES.PROJECT_MISMATCH
      )
      const row = store.db.prepare('SELECT preview_json FROM plan_previews WHERE preview_token = ?').get(preview.previewToken) as { preview_json: string }
      const tampered = JSON.parse(row.preview_json)
      tampered.items[0].title = '被篡改的任务标题'
      store.db.prepare('UPDATE plan_previews SET preview_json = ? WHERE preview_token = ?')
        .run(JSON.stringify(tampered), preview.previewToken)
      expect(getPlanPreview(store, preview.previewToken)!.contentHashValid).toBe(false)
      expectConfirmCode(
        () => confirmPlan(store, { previewToken: preview.previewToken, projectId }),
        PLAN_PREVIEW_ISSUE_CODES.CONTENT_HASH_MISMATCH
      )
      expect(store.listTasks(projectId)).toHaveLength(0)
      expect(store.listTasks(other.id)).toHaveLength(0)
      expect(store.getPlanConfirmation(preview.previewToken)).toBeNull()
    } finally {
      store.close()
    }
  })

  it('预览后 Runtime 绑定被撤（INT-13 确认校验接入）：整单拒绝 RUNTIME_UNAVAILABLE', () => {
    const { store, projectId } = setup()
    try {
      // G14：未钉死 execution.runtimeId 的草稿随角色绑定解析，预检与执行端一致判断撤销后的绑定
      const preview = buildPreview(store, projectId, [
        baseItem({ execution: { ...genericExecution(), runtimeId: null } })
      ])
      store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'local_builtin', projectId })
      const caught = expectConfirmCode(
        () => confirmPlan(store, { previewToken: preview.previewToken, projectId }),
        'RUNTIME_UNAVAILABLE'
      ) as Error & { issues?: Array<{ code: string; field: string }> }
      expect(caught.issues?.[0]?.field).toBe('execution.runtimeId')
      expect(store.listTasks(projectId)).toHaveLength(0)
      expect(store.getPlanConfirmation(preview.previewToken)).toBeNull()
      // 补回绑定后同一份预览原样重试即可确认
      store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex', projectId })
      expect(confirmPlan(store, { previewToken: preview.previewToken, projectId }).createdTasks).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('预览后费用授权被撤销：拒绝 PLAN_AUTHORIZATION_REVOKED，不创建任务', () => {
    const { store, projectId } = setup()
    try {
      confirmCostAuthorization(store, {
        projectId,
        billingMode: 'free',
        allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 0,
        note: '测试免费授权'
      })
      const preview = buildPreview(store, projectId, [baseItem()])
      revokeCostAuthorization(store, projectId, '测试撤权')
      const caught = expectConfirmCode(
        () => confirmPlan(store, { previewToken: preview.previewToken, projectId }),
        PLAN_PREVIEW_ISSUE_CODES.AUTHORIZATION_REVOKED
      ) as Error & { issues?: Array<{ field: string }> }
      expect(caught.issues?.[0]?.field).toBe('authorization')
      expect(store.listTasks(projectId)).toHaveLength(0)
      expect(store.getPlanConfirmation(preview.previewToken)).toBeNull()
    } finally {
      store.close()
    }
  })

  it('预览后账号阶段变化：受影响任务被跳过（部分创建 / 全部跳过零任务），结果可回查', () => {
    const { store, projectId } = setup()
    try {
      const account = store.createAccountTrack({
        projectId,
        name: '待暂停账号',
        platform: 'tiktok',
        accountKind: 'tiktok_marketing',
        stage: 'selling'
      })
      const partialPreview = buildPreview(store, projectId, [
        baseItem({ key: 'account-task', title: '账号任务', accountTrackId: account.id }),
        baseItem({ key: 'free-task', title: '无账号任务' })
      ])
      store.updateAccountStage(account.id, 'paused', '确认前暂停')
      const partial = confirmPlan(store, { previewToken: partialPreview.previewToken, projectId })
      expect(partial.outcome).toBe('partial')
      expect(partial.createdTaskIds).toHaveLength(1)
      expect(partial.skipped.map((entry) => entry.key)).toEqual(['account-task'])
      expect(partial.skipped[0]!.issues.map((issue) => issue.code)).toContain('ACCOUNT_OUT_OF_SCOPE')
      expect(partial.warnings.length).toBeGreaterThan(0)
      expect(store.listTasks(projectId)).toHaveLength(1)
      const partialState = getPlanPreviewState(store, partialPreview.previewToken)
      expect(partialState.status).toBe('confirmed')
      expect(partialState.confirmation?.outcome).toBe('partial')
      expect(partialState.confirmation?.skipped[0]?.key).toBe('account-task')

      // 预览只能在活跃账号上生成；生成后再次暂停，确认时全部任务被跳过
      store.updateAccountStage(account.id, 'selling', '恢复后生成下一份预览')
      const zeroPreview = buildPreview(store, projectId, [
        baseItem({ key: 'only-account', title: '唯一账号任务', accountTrackId: account.id })
      ])
      store.updateAccountStage(account.id, 'paused', '确认前再次暂停')
      const zero = confirmPlan(store, { previewToken: zeroPreview.previewToken, projectId })
      expect(zero.outcome).toBe('empty')
      expect(zero.createdTaskIds).toEqual([])
      expect(zero.skipped).toHaveLength(1)
      const zeroState = getPlanPreviewState(store, zeroPreview.previewToken)
      expect(zeroState.confirmation?.outcome).toBe('empty')
      expect(zeroState.confirmation?.createdTaskIds).toEqual([])
      // 零任务也是一条确认记录（而不是「已确认并执行」）
      expect(store.getPlanConfirmation(zeroPreview.previewToken)?.taskIds).toEqual([])
      expect(store.listTasks(projectId)).toHaveLength(1)
    } finally {
      store.close()
    }
  })
})

describe('INT-14 确认事务原子性', () => {
  it('创建目标之后、创建任务之前注入失败：目标、KR、任务、确认记录、预览状态与回执全部回滚，重试成功', () => {
    const { store, projectId } = setup()
    try {
      const preview = buildPreview(
        store,
        projectId,
        [baseItem({ contributesTo: [{ kind: 'proposed_kr', key: 'publish' }] })],
        {
          objectiveProposal: { title: '事务回滚目标', cycleDays: 14 },
          keyResultProposals: [kr('publish')]
        }
      )
      const originalCreateTask = store.createTask
      let calls = 0
      ;(store as unknown as { createTask: typeof store.createTask }).createTask = function patched(input) {
        calls += 1
        if (calls === 1) throw new Error('injected failure after objective/KR, before task')
        return originalCreateTask.call(store, input)
      }
      let caught: unknown
      try {
        confirmPlan(store, { previewToken: preview.previewToken, projectId })
      } catch (err) {
        caught = err
      }
      expect((caught as Error)?.message).toContain('injected failure')
      expect(store.getActiveObjective(projectId)).toBeNull()
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM key_results').get()).toMatchObject({ n: 0 })
      expect(store.listTasks(projectId)).toHaveLength(0)
      expect(store.getPlanConfirmation(preview.previewToken)).toBeNull()
      const afterFailure = getPlanPreviewState(store, preview.previewToken)
      expect(afterFailure.status).toBe('pending')
      expect(afterFailure.confirmation).toBeNull()
      expect(afterFailure.lastFailure).toBeNull()
      expect(store.db.prepare('SELECT confirm_result_json FROM plan_previews WHERE preview_token = ?')
        .get(preview.previewToken)).toMatchObject({ confirm_result_json: null })

      delete (store as unknown as { createTask?: unknown }).createTask
      const retried = confirmPlan(store, { previewToken: preview.previewToken, projectId })
      expect(retried.createdTasks).toHaveLength(1)
      expect(retried.outcome).toBe('confirmed')
      expect(store.getActiveObjective(projectId)?.title).toBe('事务回滚目标')
      expect(store.listKeyResults(store.getActiveObjective(projectId)!.id)).toHaveLength(1)
      expect(store.listTasks(projectId)).toHaveLength(1)
      expect(getPlanPreviewState(store, preview.previewToken).status).toBe('confirmed')
    } finally {
      store.close()
    }
  })
})

describe('INT-14 预览状态查询（前端真值）', () => {
  it('缺失快照的旧卡返回 missing；legacy 确认记录（无回执）返回 confirmed 并可回查任务 ID', () => {
    const { store, projectId } = setup()
    try {
      const missing = getPlanPreviewState(store, 'plan_never_persisted')
      expect(missing.status).toBe('missing')
      expect(missing.confirmation).toBeNull()
      expect(missing.version).toBeNull()

      const task = store.createTask({
        projectId,
        title: 'legacy 确认创建的任务',
        taskType: 'research',
        agentRole: 'research'
      })
      store.savePlanConfirmation('legacy_token', projectId, [task.id])
      const legacy = getPlanPreviewState(store, 'legacy_token')
      expect(legacy.status).toBe('confirmed')
      expect(legacy.confirmation).toMatchObject({
        outcome: 'confirmed',
        createdTaskIds: [task.id],
        version: 1,
        deduplicated: false
      })
      expect(legacy.version).toBeNull()
    } finally {
      store.close()
    }
  })
})


describe('trusted persisted preview revalidates host-native browser lane', () => {
  function nativeBrowserFixture() {
    const { store, projectId } = setup()
    store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_dsh', projectId })
    const observation = verifiedSessionObservationInput({
      runtime: 'cli_dsh',
      adapterVersion: sessionAdapterVersion('cli_dsh'),
      configDigest: 'sha256:native-browser-confirm-fixture',
      verifiedAt: new Date().toISOString()
    })
    seedVerifiedSessionObservation(store, observation)
    const grant = grantBrowserSourceAuthorization(store, {
      projectId, origins: ['https://www.gov.uk'], purpose: '只读公开学校申请研究'
    })
    const research = baseItem({
      key: 'research',
      execution: {
        ...genericExecution(),
        runtimeId: 'cli_dsh',
        runtimeMode: 'inference',
        browserResearch: { allowedOrigins: ['https://www.gov.uk'] },
        expectedOutputs: [
          { key: 'sourceMaterial', kind: 'text', required: true, acceptanceCriteria: [] },
          { key: 'sourceEvidence', kind: 'text', required: true, acceptanceCriteria: [] }
        ]
      }
    })
    const article = baseItem({
      key: 'article', title: '文章 Kit', agentRole: 'creative', taskType: 'content',
      dependsOnKey: 'research',
      execution: {
        mode: 'builtin', executorId: 'workflow_kit', runtimeBindingId: null,
        inputArtifactIds: [], expectedOutputs: [
          { key: 'articleCandidate', kind: 'text', required: true, acceptanceCriteria: [] },
          { key: 'sourceReview', kind: 'text', required: true, acceptanceCriteria: [] },
          { key: 'reviewPassed', kind: 'structured_data', required: true, acceptanceCriteria: [] }
        ],
        workflow: {
          method: { source: 'kit', kitId: 'article-production', version: '1.0.0' },
          bindings: {
            sourceMaterial: { from: 'task', taskKey: 'research', outputKey: 'sourceMaterial' },
            sourceEvidence: { from: 'task', taskKey: 'research', outputKey: 'sourceEvidence' }
          },
          selectionReason: '真实来源资产任务交接'
        }
      }
    })
    return { store, projectId, grant, observation, research, article }
  }

  it('confirms a persisted host-stamped native_session plus downstream from:task bindings', () => {
    const { store, projectId, research, article } = nativeBrowserFixture()
    try {
      const preview = buildPreview(store, projectId, [research, article])
      expect(preview.items[0].execution?.runtimeMode).toBe('native_session')
      expect(getPlanPreview(store, preview.previewToken)?.contentHashValid).toBe(true)
      const result = confirmPlan(store, { projectId, previewToken: preview.previewToken })
      expect(result.createdTasks).toHaveLength(2)
      const upstream = result.createdTasks.find(t => t.execution?.runtimeMode === 'native_session')!
      const downstream = result.createdTasks.find(t => t.execution?.executorId === 'workflow_kit')!
      expect(upstream.execution?.browserResearch?.allowedOrigins).toEqual(['https://www.gov.uk'])
      expect(downstream.execution?.workflow?.bindings.sourceMaterial).toMatchObject({
        from: 'task', taskKey: 'research', outputKey: 'sourceMaterial'
      })
      expect(store.listTaskDependencies(downstream.id).map(row => row.upstreamTaskId)).toContain(upstream.id)
    } finally { store.close() }
  })

  it('blocks after source authorization is revoked between preview and confirm', () => {
    const { store, projectId, research, grant } = nativeBrowserFixture()
    try {
      const preview = buildPreview(store, projectId, [research])
      revokeBrowserSourceAuthorization(store, {
        projectId, authorizationId: grant.id, revokedBy: 'ceo', expectedRevision: grant.revision
      })
      expectConfirmCode(() => confirmPlan(store, { projectId, previewToken: preview.previewToken }),
        'BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER')
      expect(store.listTasks(projectId)).toHaveLength(0)
    } finally { store.close() }
  })

  it('blocks when the current session adapter verification changed to a failed passport', () => {
    const { store, projectId, research, observation } = nativeBrowserFixture()
    try {
      const preview = buildPreview(store, projectId, [research])
      replaceRuntimeAdapterObservations(store, 'cli_dsh', [{
        ...observation, configDigest: 'sha256:changed-native-browser-fixture',
        result: 'failed', reason: 'host handshake failure'
      }], { onlySource: HOST_SESSION_ADAPTER_VERIFICATION_SOURCE })
      expectConfirmCode(() => confirmPlan(store, { projectId, previewToken: preview.previewToken }),
        'RUNTIME_UNAVAILABLE')
      expect(store.listTasks(projectId)).toHaveLength(0)
    } finally { store.close() }
  })

  it('requires re-planning after a new verified passport replaces the preview authority', async () => {
    const { store, projectId, research, observation } = nativeBrowserFixture()
    try {
      const preview = buildPreview(store, projectId, [research])
      await new Promise(resolve => setTimeout(resolve, 15))
      replaceRuntimeAdapterObservations(store, 'cli_dsh', [{
        ...observation, configDigest: 'sha256:new-verified-native-browser-fixture',
        verifiedAt: new Date().toISOString(), result: 'verified'
      }], { onlySource: HOST_SESSION_ADAPTER_VERIFICATION_SOURCE })
      expectConfirmCode(() => confirmPlan(store, { projectId, previewToken: preview.previewToken }),
        'RUNTIME_UNAVAILABLE')
      expect(store.listTasks(projectId)).toHaveLength(0)
    } finally { store.close() }
  })

  it('never accepts the host-only runtimeMode from model or cache-only preview data', () => {
    const { store, projectId, research } = nativeBrowserFixture()
    try {
      const forged = { ...research, execution: { ...research.execution!, runtimeMode: 'native_session' } } as unknown as ManagerPlanItem
      expect(() => buildPreview(store, projectId, [forged])).toThrow(/EXECUTION_CONTRACT_INVALID/)
      const persisted = buildPreview(store, projectId, [research])
      const cacheOnly = { ...persisted, previewToken: 'untrusted-cache-only-native-preview' }
      rememberPlanPreview(cacheOnly)
      expectConfirmCode(() => confirmPlan(store, { projectId, previewToken: cacheOnly.previewToken }),
        'EXECUTION_CONTRACT_INVALID')
      expect(store.listTasks(projectId)).toHaveLength(0)
    } finally { store.close() }
  })
})
