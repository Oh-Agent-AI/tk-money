/**
 * Hardcode R2 · P0/P1 直接误判回归（HC-01 / HC-02 / HC-05）。
 *
 * HC-01：预检的实拍素材要求来自显式执行契约，不再按 taskType=content + skuId 一概要求补拍。
 * HC-02：耗时数字与 author 等普通单词不触发认证失败；结构化 HTTP 状态/错误类型优先，真实 401/403 仍转人工。
 * HC-05：Manager 提案省略由宿主重算的展示字段与显式 null 等价，真实引用校验与字段路径保持不变。
 */
import { describe, expect, it } from 'vitest'
import type { PlanPreview, PlanPreviewItem } from '../../shared/contracts'
import {
  DEFAULT_MANAGER_POLICY,
  DEFAULT_MANAGER_TURN_BUDGET,
  MANAGER_ERROR_CODES,
  type ManagerPlanItem
} from '../../shared/manager-contracts'
import { genericDocumentExecution, videoExecution } from '../../shared/execution'
import { computePreFlightIssues } from '../bot/preflight'
import {
  bindManagerActionProposal,
  parseManagerActionProposal,
  parseManagerTurn
} from '../bot/manager-actions'
import { createManagerActionTool } from '../bot/manager-executor'
import { managerTurnOutcome, thrownManagerTurnOutcome } from '../bot/manager-events'
import { runManagerTurn, type ManagerTurnResult } from '../bot/manager-turn'
import { confirmPlan } from '../coordinator/planner'
import { buildPlanPreviewFromManagerProposal } from '../coordinator/manager-plan-preview'
import { AdeStore } from '../db/store'

function createProjectWithSku(): {
  store: AdeStore
  projectId: string
  accountId: string
  skuId: string
  accountName: string
  skuCode: string
} {
  const store = new AdeStore(':memory:')
  const project = store.createProject({
    name: 'HC-R2 回归项目',
    category: 'SaaS',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500,
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  for (const agentRole of ['coordinator', 'research', 'creative'] as const) {
    store.setRuntimeBinding({ agentRole, runtimeId: 'cli_codex', projectId: project.id })
  }
  const account = store.createAccountTrack({
    projectId: project.id,
    name: 'TK-Selling-01',
    platform: 'tiktok',
    accountKind: 'tiktok_marketing',
    stage: 'selling'
  })
  const sku = store.createSku({
    projectId: project.id,
    code: 'SKU-A',
    name: '童鞋',
    tier: 'S'
  })
  return {
    store,
    projectId: project.id,
    accountId: account.id,
    skuId: sku.id,
    accountName: account.name,
    skuCode: sku.code
  }
}

function basePlanItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: 'task',
    title: '任务',
    deliverable: '交付物',
    description: '说明',
    taskType: 'general',
    agentRole: 'coordinator',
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
    execution: genericDocumentExecution([]),
    ...overrides
  }
}

function proposePlanTurn(
  projectId: string,
  items: unknown[],
  actionId = 'plan-1'
): Record<string, unknown> {
  return {
    reply: null,
    actions: [
      {
        actionId,
        targetRef: projectId,
        expectedVersion: 0,
        reason: '按目标拆解任务',
        action: {
          kind: 'propose_plan',
          payload: { summary: 'HC-05 计划', items }
        }
      }
    ]
  }
}

function managerToolFor(store: AdeStore, projectId: string) {
  return createManagerActionTool({
    store,
    projectId,
    policy: {
      ...DEFAULT_MANAGER_POLICY,
      autoReprioritizePendingTasks: true,
      maxAdditionalTasks: 100
    },
    text: '为同一 SKU 写文案',
    browserAuthorizationText: '为同一 SKU 写文案'
  })
}

describe('HC-01 纯文案不误报缺实拍，实拍路径缺素材仍提示', () => {
  it('同一 SKU：纯文案/文档不报缺实拍，video_replication 缺素材仍指出所需文件', () => {
    const { store, projectId, accountId, skuId } = createProjectWithSku()
    try {
      const copy = basePlanItem({
        key: 'copy-fr',
        title: '法语商品文案',
        taskType: 'content',
        agentRole: 'coordinator',
        accountTrackId: accountId,
        skuId,
        execution: genericDocumentExecution([])
      })
      const video = basePlanItem({
        key: 'video',
        title: '商品实拍复刻视频',
        taskType: 'content',
        agentRole: 'creative',
        accountTrackId: accountId,
        skuId,
        execution: videoExecution('video_replication')
      })
      const preview = buildPlanPreviewFromManagerProposal({
        store,
        projectId,
        proposal: {
          summary: '同一 SKU 的文案与实拍视频',
          items: [copy, video] as unknown as ManagerPlanItem[]
        }
      })

      const material = computePreFlightIssues(store, preview).filter((issue) => issue.kind === 'material')
      expect(material).toHaveLength(1)
      expect(material[0]).toMatchObject({ blocking: true })
      expect(material[0].message).toContain('商品实拍复刻视频')
      expect(material[0].message).toContain('SKU-A')
      expect(material[0].message).toContain('raw_footage')
      expect(material[0].message).toContain('product_image')
      expect(material[0].message).not.toContain('法语商品文案')

      // 同 SKU 补上商品图（product_image 同样满足）后，实拍视频的素材提示消失；其他预检照旧。
      store.createAsset({
        projectId,
        skuId,
        kind: 'product_image',
        filePath: 'fixture://shoe.png',
        sha256: 'fixture-shoe-png'
      })
      expect(computePreFlightIssues(store, preview).filter((issue) => issue.kind === 'material')).toEqual([])
    } finally {
      store.close()
    }
  })

  it('普通任务与没有契约的历史行按角色兜底，不被文案任务连带误报', () => {
    const { store, projectId, accountId, skuId } = createProjectWithSku()
    try {
      const general = basePlanItem({
        key: 'general',
        title: '普通运营文档',
        taskType: 'general',
        agentRole: 'coordinator',
        accountTrackId: accountId,
        skuId,
        execution: genericDocumentExecution([])
      })
      const preview = buildPlanPreviewFromManagerProposal({
        store,
        projectId,
        proposal: { summary: '普通任务', items: [general] as unknown as ManagerPlanItem[] }
      })
      expect(computePreFlightIssues(store, preview).filter((issue) => issue.kind === 'material')).toEqual([])

      // 历史计划行没有 execution 时沿用按角色分发的旧规则：creative 内容仍按实拍路径检查。
      const creativeLegacy: PlanPreviewItem = {
        ...preview.items[0],
        key: 'legacy-video',
        title: '历史创意任务',
        taskType: 'content',
        agentRole: 'creative',
        execution: undefined
      }
      const coordinatorLegacy: PlanPreviewItem = {
        ...preview.items[0],
        key: 'legacy-copy',
        title: '历史文案任务',
        taskType: 'content',
        agentRole: 'coordinator',
        execution: undefined
      }
      const legacyVideoPreview: PlanPreview = { ...preview, items: [creativeLegacy] }
      const legacyCopyPreview: PlanPreview = { ...preview, items: [coordinatorLegacy] }
      const legacyVideoIssues = computePreFlightIssues(store, legacyVideoPreview).filter(
        (issue) => issue.kind === 'material'
      )
      expect(legacyVideoIssues).toHaveLength(1)
      expect(legacyVideoIssues[0].blocking).toBe(true)
      expect(legacyVideoIssues[0].message).toContain('历史创意任务')
      expect(computePreFlightIssues(store, legacyCopyPreview).filter((issue) => issue.kind === 'material')).toEqual([])
    } finally {
      store.close()
    }
  })
})

describe('HC-02 耗时数字与普通单词不触发认证失败', () => {
  function baseTurnResult(): ManagerTurnResult {
    return {
      projectId: 'project-hc02',
      reply: null,
      receipts: [],
      readReceipts: [],
      questions: [],
      claims: [],
      rejectedClaims: [],
      warnings: [],
      continuation: null,
      complete: true,
      stopReason: null,
      budgetState: { modelCalls: 0, toolActions: 0, costUsd: 0, startedAtMs: 0 },
      steps: []
    }
  }

  function outcomeForReason(
    reason: string,
    extra: Partial<NonNullable<ManagerTurnResult['error']>> = {}
  ) {
    return managerTurnOutcome({
      ...baseTurnResult(),
      error: { code: MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE, reason, ...extra }
    })
  }

  it('managerTurnOutcome 与 thrownManagerTurnOutcome：401 ms / 403ms 超时与 author 均为 retryable', () => {
    const retryableReasons = [
      '模型调用失败：request timed out after 401 ms',
      '模型调用失败：request timed out after 403 ms',
      'request timed out after 403ms',
      'waited 401 milliseconds before timeout',
      'author lookup unavailable',
      'authority metadata missing'
    ]
    for (const reason of retryableReasons) {
      expect(outcomeForReason(reason), reason).toMatchObject({ kind: 'retryable' })
      expect(thrownManagerTurnOutcome(new Error(reason)), reason).toMatchObject({ kind: 'retryable' })
    }
  })

  it('managerTurnOutcome 与 thrownManagerTurnOutcome：真实 HTTP 401/403 与明确认证失效仍为 manual', () => {
    const manualReasons = [
      '模型调用失败：HTTP 401 Unauthorized，请重新 login',
      '模型调用失败：HTTP 403 Forbidden',
      'Request failed with status code 403',
      'API Error: 401',
      '状态码 401',
      '登录已失效',
      '认证失败',
      'auth failed',
      'Authentication Fails',
      'OAuth token expired',
      'invalid api key',
      'login required',
      'Unauthorized',
      'status_code=403',
      '{"status":401}'
    ]
    for (const reason of manualReasons) {
      expect(outcomeForReason(reason), reason).toMatchObject({ kind: 'manual' })
      expect(thrownManagerTurnOutcome(new Error(reason)), reason).toMatchObject({ kind: 'manual' })
    }
  })

  it('结构化 HTTP 状态与错误类型优先于文案', () => {
    // 文案像超时，但结构化 HTTP 状态明确是 401/403：进入人工。
    expect(
      thrownManagerTurnOutcome(
        Object.assign(new Error('request timed out after 401 ms'), { status: 401 })
      )
    ).toMatchObject({ kind: 'manual' })
    expect(
      thrownManagerTurnOutcome(
        Object.assign(new Error('gateway timeout'), { statusCode: 403 })
      )
    ).toMatchObject({ kind: 'manual' })

    // 文案里有 HTTP 401 字样，但结构化状态是 500：按结构化状态走可重试。
    expect(
      thrownManagerTurnOutcome(
        Object.assign(new Error('HTTP 401 Unauthorized'), { statusCode: 500 })
      )
    ).toMatchObject({ kind: 'retryable' })

    // 错误类型/错误码同样属于结构化事实。
    expect(
      thrownManagerTurnOutcome(
        Object.assign(new Error('upstream request failed'), { name: 'UnauthorizedError' })
      )
    ).toMatchObject({ kind: 'manual' })
    expect(
      thrownManagerTurnOutcome(Object.assign(new Error('request failed'), { code: 'ETIMEDOUT' }))
    ).toMatchObject({ kind: 'retryable' })
    expect(
      thrownManagerTurnOutcome(
        Object.assign(new Error('HTTP 401 Unauthorized'), { name: 'TimeoutError' })
      )
    ).toMatchObject({ kind: 'retryable' })

    // managerTurnOutcome 读取回合错误里保留的结构化状态，不被耗时文案覆盖。
    expect(outcomeForReason('request timed out after 401 ms', { httpStatus: 403 })).toMatchObject({
      kind: 'manual'
    })
    expect(outcomeForReason('HTTP 401 Unauthorized', { httpStatus: 500 })).toMatchObject({
      kind: 'retryable'
    })
  })

  it('runManagerTurn 把模型调用异常的结构化事实带入 result.error，分类入口可直接使用', async () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: 'HC-02 测试', category: 'SaaS' })
      const withStatus = await runManagerTurn({
        store,
        projectId: project.id,
        text: '查看状态',
        callModel: () => {
          throw Object.assign(new Error('request timed out after 401 ms'), { statusCode: 401 })
        },
        tools: [],
        budget: DEFAULT_MANAGER_TURN_BUDGET
      })
      expect(withStatus.error).toMatchObject({
        code: MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        httpStatus: 401
      })
      expect(managerTurnOutcome(withStatus).kind).toBe('manual')

      const timeout = await runManagerTurn({
        store,
        projectId: project.id,
        text: '查看状态',
        callModel: () => {
          throw Object.assign(new Error('request timed out after 403 ms'), { code: 'ETIMEDOUT' })
        },
        tools: [],
        budget: DEFAULT_MANAGER_TURN_BUDGET
      })
      expect(timeout.error).toMatchObject({
        code: MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        errorCode: 'ETIMEDOUT'
      })
      expect(managerTurnOutcome(timeout).kind).toBe('retryable')
    } finally {
      store.close()
    }
  })
})

describe('HC-05 省略可选展示字段与显式 null 等价，真实引用仍校验', () => {
  it('省略 accountName/accountStage/skuCode/executorSupported 与显式 null/false 解析一致，执行时由宿主重算', async () => {
    const { store, projectId, accountId, skuId, accountName, skuCode } = createProjectWithSku()
    try {
      const base = basePlanItem({
        key: 'copy',
        title: '同 SKU 商品文案',
        taskType: 'content',
        agentRole: 'coordinator',
        accountTrackId: accountId,
        skuId
      })
      const explicit = {
        ...base,
        accountName: null,
        accountStage: null,
        skuCode: null,
        executorSupported: false
      }
      const omitted = { ...base }
      delete omitted.accountName
      delete omitted.accountStage
      delete omitted.skuCode
      delete omitted.executorSupported

      const parsedOmitted = parseManagerTurn(proposePlanTurn(projectId, [omitted]))
      const parsedExplicit = parseManagerTurn(proposePlanTurn(projectId, [explicit]))
      expect(parsedOmitted.ok).toBe(true)
      expect(parsedExplicit.ok).toBe(true)
      if (!parsedOmitted.ok || !parsedExplicit.ok) return
      const omittedAction = parsedOmitted.value.actions![0]
      const explicitAction = parsedExplicit.value.actions![0]
      expect(omittedAction.action).toEqual(explicitAction.action)
      if (omittedAction.action.kind !== 'propose_plan') return
      expect(omittedAction.action.payload.items[0]).toMatchObject({
        accountName: null,
        accountStage: null,
        skuCode: null,
        executorSupported: false
      })
      const patchParsed = parseManagerActionProposal({
        actionId: 'patch-1',
        targetRef: 'plan-1',
        expectedVersion: 1,
        reason: '追加任务',
        action: {
          kind: 'propose_plan_patch',
          payload: {
            planId: 'plan-1',
            expectedVersion: 1,
            reason: '追加任务',
            changes: [{ type: 'add_task', item: omitted }]
          }
        }
      })
      expect(patchParsed.ok).toBe(true)
      if (patchParsed.ok && patchParsed.value.action.kind === 'propose_plan_patch') {
        const change = patchParsed.value.action.payload.changes[0]
        expect(change?.type).toBe('add_task')
        if (change?.type === 'add_task') {
          expect(change.item).toMatchObject({
            accountName: null,
            accountStage: null,
            skuCode: null,
            executorSupported: false
          })
        }
      }

      const receipt = await managerToolFor(store, projectId).execute(
        bindManagerActionProposal(projectId, omittedAction)
      )
      expect(receipt.status).toBe('applied')
      const planMessage = store
        .listBotMessages(projectId)
        .find((message) => message.kind === 'plan' && message.plan?.items.some((item) => item.key === 'copy'))
      expect(planMessage).toBeTruthy()
      const item = planMessage!.plan!.items.find((entry) => entry.key === 'copy')!
      expect(item).toMatchObject({
        accountName,
        accountStage: 'selling',
        skuCode,
        executorSupported: true
      })
      expect(item.execution?.executorId).toBe('generic_agent')

      const confirmed = confirmPlan(store, {
        previewToken: planMessage!.plan!.previewToken,
        projectId
      })
      expect(confirmed.createdTasks).toHaveLength(1)
      expect(confirmed.createdTasks[0]).toMatchObject({
        accountTrackId: accountId,
        skuId,
        agentRole: 'coordinator'
      })
    } finally {
      store.close()
    }
  })

  it('省略展示字段后，虚构账号、跨项目 SKU 与不存在的工具仍按字段路径拒绝且不落任务', async () => {
    const fixture = createProjectWithSku()
    const { store, projectId, accountId, skuId } = fixture
    try {
      const otherProject = store.createProject({
        name: 'HC-R2 另一个项目',
        category: 'SaaS',
        businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
      })
      const otherSku = store.createSku({
        projectId: otherProject.id,
        code: 'SKU-B',
        name: '另一个项目的商品',
        tier: 'S'
      })
      const validBase = {
        ...basePlanItem({
          key: 'copy',
          title: '同 SKU 商品文案',
          taskType: 'content',
          agentRole: 'coordinator',
          accountTrackId: accountId,
          skuId
        })
      }
      for (const field of ['accountName', 'accountStage', 'skuCode', 'executorSupported']) {
        delete validBase[field]
      }

      const cases: Array<{
        name: string
        overrides: Record<string, unknown>
        code: string
        field: string
      }> = [
        {
          name: '虚构账号',
          overrides: { accountTrackId: 'account_does_not_exist' },
          code: 'ACCOUNT_OUT_OF_SCOPE',
          field: 'accountTrackId'
        },
        {
          name: '跨项目 SKU',
          overrides: { skuId: otherSku.id },
          code: 'SKU_OUT_OF_SCOPE',
          field: 'skuId'
        },
        {
          name: '不存在的工具',
          overrides: { requiredCapabilities: ['time_travel'] },
          code: 'CAPABILITY_UNREGISTERED',
          field: 'requiredCapabilities'
        },
        {
          name: '不存在的执行器',
          overrides: {
            execution: {
              ...genericDocumentExecution([]),
              executorId: 'invented_executor'
            }
          },
          code: 'EXECUTION_CONTRACT_INVALID',
          field: 'execution.executorId'
        }
      ]

      const tool = managerToolFor(store, projectId)
      for (const [index, entry] of cases.entries()) {
        const parsed = parseManagerTurn(
          proposePlanTurn(projectId, [{ ...validBase, ...entry.overrides }], `plan-${index}`)
        )
        expect(parsed.ok, entry.name).toBe(true)
        if (!parsed.ok) continue
        const receipt = await tool.execute(bindManagerActionProposal(projectId, parsed.value.actions![0]))
        expect(receipt.status, entry.name).toBe('rejected')
        const issue = receipt.issues?.find((candidate) => candidate.code === entry.code)
        expect(issue, `${entry.name}: ${JSON.stringify(receipt.issues)}`).toMatchObject({
          code: entry.code,
          field: entry.field,
          taskKey: 'copy'
        })
        expect(receipt.reason, entry.name).toContain(entry.field)
      }

      expect(store.listTasks(projectId)).toHaveLength(0)
      expect(store.listBotMessages(projectId).some((message) => message.kind === 'plan')).toBe(false)
    } finally {
      store.close()
    }
  })
})
