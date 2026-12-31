import { describe, expect, it } from 'vitest'
import {
  MANAGER_ERROR_CODES,
  type ManagerAction,
  type ManagerActionEnvelope,
  type ManagerActionProposal
} from '../../shared/manager-contracts'
import {
  applyManagerAction,
  bindManagerActionProposal,
  parseManagerAction,
  parseManagerActionProposal,
  parseManagerTurn,
  validateManagerActionForHost,
  type ManagerActionExecutor,
  type ManagerActionHost,
  type ManagerActionRecorded
} from '../bot/manager-actions'
import type { ManagerAuthorizationDecision } from '../bot/manager-policy'
import { genericDocumentExecution } from '../../shared/execution'

// ==================== 管理动作契约、宿主校验与回执（SPEC V1.1 §7.2 / SPEC 第 5 节） ====================
//
// 覆盖：Zod 解析与结构化错误、动作提案逐个解析（不合格只拒绝它自己，spec 5.1）、
// projectId 宿主绑定、targetRef 归属、expectedVersion 冲突、actionId 幂等（duplicate）、
// 依赖未完成、授权回执与 executor 分发。

const HOST_PROJECT = 'project-host'

function dispatchProposal(actionId = 'act-1'): ManagerActionProposal {
  return {
    actionId,
    targetRef: 'task-1',
    expectedVersion: 1,
    reason: '派发已批准任务',
    action: { kind: 'dispatch_task', payload: { taskId: 'task-1' } }
  }
}

interface HarnessOptions {
  targetProject?: string | null
  currentVersion?: number | null
  recorded?: Iterable<string>
  dependenciesDone?: Iterable<string>
  decision?: ManagerAuthorizationDecision
  /** null 表示不注入 executor */
  executor?: ManagerActionExecutor | null
}

function createHarness(options: HarnessOptions = {}) {
  const recorded = new Set<string>(options.recorded ?? [])
  const records = new Map<string, ManagerActionRecorded>(
    [...recorded].map((actionId) => [actionId, {
      envelope: { ...dispatchProposal(actionId), projectId: HOST_PROJECT },
      receipt: { actionId, status: 'applied' as const, reason: '首次保存的回执' }
    }])
  )
  const dependenciesDone = new Set<string>(options.dependenciesDone ?? [])
  const executed: ManagerActionEnvelope[] = []
  const recordedActions: string[] = []

  const defaultExecutor: ManagerActionExecutor = {
    execute: (envelope) => {
      executed.push(envelope)
      return { ok: true }
    }
  }
  const executor =
    options.executor === null ? undefined : (options.executor ?? defaultExecutor)

  const host: ManagerActionHost = {
    authorize: () =>
      options.decision ?? { tier: 'auto', allowed: true, outcome: 'allowed' },
    resolveTargetProjectId: () =>
      options.targetProject === undefined ? HOST_PROJECT : options.targetProject,
    resolveCurrentVersion: () =>
      options.currentVersion === undefined ? 1 : options.currentVersion,
    findActionRecord: (actionId) => records.get(actionId) ?? null,
    ...(options.dependenciesDone !== undefined
      ? { isDependencySatisfied: (actionId: string) => dependenciesDone.has(actionId) }
      : {}),
    ...(executor ? { executor } : {}),
    recordAction: (actionId, envelope, receipt) => {
      recordedActions.push(actionId)
      recorded.add(actionId)
      records.set(actionId, { envelope, receipt })
    }
  }

  return { host, executed, recordedActions, recorded, dependenciesDone }
}

describe('Zod Schema 解析与结构化错误', () => {
  it('合法动作与提案解析成功', () => {
    const parsed = parseManagerActionProposal(dispatchProposal())
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.value.action.kind).toBe('dispatch_task')
    }

    const action = parseManagerAction({
      kind: 'request_approval',
      payload: { subject: '发布审批', detail: '等待 CEO 确认' }
    })
    expect(action.ok).toBe(true)
  })

  it('未知 kind 整条拒绝，错误码为 MANAGER_ACTION_KIND_UNKNOWN', () => {
    const unknownAction = { kind: 'publish_externally', payload: { taskId: 't1' } }

    const actionResult = parseManagerAction(unknownAction)
    expect(actionResult.ok).toBe(false)
    if (!actionResult.ok) {
      expect(actionResult.code).toBe(MANAGER_ERROR_CODES.ACTION_KIND_UNKNOWN)
      expect(actionResult.reason).toContain('publish_externally')
    }

    const proposalResult = parseManagerActionProposal({
      ...dispatchProposal(),
      action: unknownAction
    })
    expect(proposalResult.ok).toBe(false)
    if (!proposalResult.ok) {
      expect(proposalResult.code).toBe(MANAGER_ERROR_CODES.ACTION_KIND_UNKNOWN)
    }

    // 回合里的动作逐个解析：未知 kind 只拒绝它自己（spec 5.1），不再整条拒绝
    const turnResult = parseManagerTurn({
      reply: '尝试发布',
      actions: [dispatchProposal('ok-1'), { ...dispatchProposal('bad-1'), action: unknownAction }]
    })
    expect(turnResult.ok).toBe(true)
    if (turnResult.ok) {
      expect(turnResult.value.actions?.map((proposal) => proposal.actionId)).toEqual(['ok-1'])
      expect(turnResult.rejectedActions).toHaveLength(1)
      expect(turnResult.rejectedActions[0]).toMatchObject({
        index: 1,
        actionId: 'bad-1',
        code: MANAGER_ERROR_CODES.ACTION_KIND_UNKNOWN
      })
      expect(turnResult.rejectedActions[0].reason).toContain('publish_externally')
    }
  })

  it('reply 可缺省（spec 5.1）；动作参数保持严格，多余键只拒绝那一个动作', () => {
    const omitted = parseManagerTurn({ actions: [dispatchProposal()] })
    expect(omitted.ok).toBe(true)
    if (omitted.ok) {
      expect(omitted.value.reply).toBeNull()
      expect(omitted.value.actions).toHaveLength(1)
      expect(omitted.rejectedActions).toHaveLength(0)
    }

    const extraKey = parseManagerTurn({
      actions: [
        dispatchProposal('ok-1'),
        {
          ...dispatchProposal('bad-1'),
          action: { kind: 'dispatch_task', payload: { taskId: 'task-1' }, surprise: true }
        }
      ]
    })
    expect(extraKey.ok).toBe(true)
    if (extraKey.ok) {
      expect(extraKey.value.actions?.map((proposal) => proposal.actionId)).toEqual(['ok-1'])
      expect(extraKey.rejectedActions[0]).toMatchObject({
        actionId: 'bad-1',
        code: MANAGER_ERROR_CODES.ACTION_TARGET_INVALID
      })
      expect(extraKey.rejectedActions[0].reason).toContain('surprise')
    }
  })

  it('动作 payload 不符合契约时返回 MANAGER_ERROR_CODES 中的结构化错误', () => {
    const result = parseManagerAction({
      kind: 'dispatch_task',
      payload: { taskId: '' }
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(Object.values(MANAGER_ERROR_CODES)).toContain(result.code)
      expect(result.reason.length).toBeGreaterThan(0)
    }

    const turnResult = parseManagerTurn({ reply: null, actions: 'not-an-array' })
    expect(turnResult.ok).toBe(false)
    if (!turnResult.ok) {
      expect(Object.values(MANAGER_ERROR_CODES)).toContain(turnResult.code)
    }
  })

  it('合法回合（含提问、数字声明、动作）解析成功', () => {
    const result = parseManagerTurn({
      reply: '已检查项目状态',
      actions: [dispatchProposal()],
      questions: ['是否继续投放？'],
      claims: [
        { kind: 'observed', label: 'GMV', value: 1200, sourceRef: 'tool:metrics:1' }
      ]
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.value.actions).toHaveLength(1)
      expect(result.value.questions).toEqual(['是否继续投放？'])
      expect(result.value.claims).toHaveLength(1)
    }
  })

  it('模型提案里伪造的 projectId 在解析时被剥离，宿主绑定后才成为可信动作', () => {
    const forged = {
      ...dispatchProposal(),
      projectId: 'project-forged'
    }
    const parsed = parseManagerActionProposal(forged)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect('projectId' in parsed.value).toBe(false)

    const envelope = bindManagerActionProposal(HOST_PROJECT, parsed.value)
    expect(envelope.projectId).toBe(HOST_PROJECT)
  })
})

describe('applyManagerAction 宿主校验与回执', () => {
  it('校验与授权通过后调用注入的 executor，返回 applied 并记账', async () => {
    const harness = createHarness()
    const receipt = await applyManagerAction({
      projectId: HOST_PROJECT,
      proposal: dispatchProposal(),
      host: harness.host
    })
    expect(receipt).toEqual({ actionId: 'act-1', status: 'applied' })
    expect(harness.executed).toHaveLength(1)
    expect(harness.executed[0].projectId).toBe(HOST_PROJECT)
    expect(harness.recordedActions).toEqual(['act-1'])
  })

  it('绕过解析伪造 projectId 也不能把动作切到别的项目', async () => {
    const harness = createHarness()
    const forged = {
      ...dispatchProposal(),
      projectId: 'project-forged'
    } as ManagerActionProposal
    const receipt = await applyManagerAction({
      projectId: HOST_PROJECT,
      proposal: forged,
      host: harness.host
    })
    expect(receipt.status).toBe('applied')
    expect(harness.executed[0].projectId).toBe(HOST_PROJECT)
  })

  it('actionId 同内容重投返回首次原回执，不重复执行或记账', async () => {
    const harness = createHarness({ recorded: ['act-1'] })
    const original = harness.host.findActionRecord('act-1')!.receipt
    const check = validateManagerActionForHost(HOST_PROJECT, dispatchProposal(), harness.host)
    expect(check).toMatchObject({ ok: true, replayReceipt: original })

    const receipt = await applyManagerAction({
      projectId: HOST_PROJECT,
      proposal: dispatchProposal(),
      host: harness.host
    })
    expect(receipt).toEqual(original)
    expect(harness.executed).toHaveLength(0)
    expect(harness.recordedActions).toEqual([])
  })

  it('actionId 异内容重投返回 conflict 和明确原因，不执行或覆盖原记录', async () => {
    const harness = createHarness({ recorded: ['act-1'] })
    const original = harness.host.findActionRecord('act-1')
    const proposal = { ...dispatchProposal(), reason: '不同内容' }
    const receipt = await applyManagerAction({
      projectId: HOST_PROJECT,
      proposal,
      host: harness.host
    })
    expect(receipt.status).toBe('conflict')
    expect(receipt.reason).toContain('内容冲突')
    expect(receipt.reason).toContain(MANAGER_ERROR_CODES.ACTION_DUPLICATE)
    expect(harness.executed).toHaveLength(0)
    expect(harness.recordedActions).toEqual([])
    expect(harness.host.findActionRecord('act-1')).toEqual(original)
  })

  it('targetRef 不属于当前项目（或不存在）时拒绝 ACTION_TARGET_INVALID', async () => {
    const otherProject = createHarness({ targetProject: 'project-other' })
    const rejected = await applyManagerAction({
      projectId: HOST_PROJECT,
      proposal: dispatchProposal(),
      host: otherProject.host
    })
    expect(rejected.status).toBe('rejected')
    expect(rejected.reason).toContain(MANAGER_ERROR_CODES.ACTION_TARGET_INVALID)
    expect(otherProject.executed).toHaveLength(0)

    const missing = createHarness({ targetProject: null })
    const missingReceipt = await applyManagerAction({
      projectId: HOST_PROJECT,
      proposal: dispatchProposal(),
      host: missing.host
    })
    expect(missingReceipt.status).toBe('rejected')
    expect(missingReceipt.reason).toContain(MANAGER_ERROR_CODES.ACTION_TARGET_INVALID)
    expect(missing.executed).toHaveLength(0)
  })

  it('expectedVersion 与宿主注入的当前版本不一致时返回 conflict', async () => {
    const harness = createHarness({ currentVersion: 3 })
    const receipt = await applyManagerAction({
      projectId: HOST_PROJECT,
      proposal: dispatchProposal(),
      host: harness.host
    })
    expect(receipt.status).toBe('conflict')
    expect(receipt.reason).toContain(MANAGER_ERROR_CODES.ACTION_STALE_VERSION)
    expect(harness.executed).toHaveLength(0)
    expect(harness.recordedActions).toEqual([])
  })

  it('无法读取当前版本时拒绝，不冒进执行', async () => {
    const harness = createHarness({ currentVersion: null })
    const receipt = await applyManagerAction({
      projectId: HOST_PROJECT,
      proposal: dispatchProposal(),
      host: harness.host
    })
    expect(receipt.status).toBe('rejected')
    expect(receipt.reason).toContain(MANAGER_ERROR_CODES.ACTION_TARGET_INVALID)
    expect(harness.executed).toHaveLength(0)
  })

  it('dependencies 未完成时拒绝 ACTION_DEPENDENCY_UNMET；完成后放行', async () => {
    const proposal: ManagerActionProposal = {
      ...dispatchProposal(),
      dependencies: ['act-0']
    }
    const unmet = createHarness()
    const rejected = await applyManagerAction({
      projectId: HOST_PROJECT,
      proposal,
      host: unmet.host
    })
    expect(rejected.status).toBe('rejected')
    expect(rejected.reason).toContain(MANAGER_ERROR_CODES.ACTION_DEPENDENCY_UNMET)
    expect(rejected.reason).toContain('act-0')
    expect(unmet.executed).toHaveLength(0)

    const done = createHarness({ recorded: ['act-0'] })
    const applied = await applyManagerAction({
      projectId: HOST_PROJECT,
      proposal,
      host: done.host
    })
    expect(applied.status).toBe('applied')
    expect(done.executed).toHaveLength(1)
  })

  it('自依赖视为依赖未完成', async () => {
    const harness = createHarness()
    const receipt = await applyManagerAction({
      projectId: HOST_PROJECT,
      proposal: { ...dispatchProposal('self'), dependencies: ['self'] },
      host: harness.host
    })
    expect(receipt.status).toBe('rejected')
    expect(receipt.reason).toContain(MANAGER_ERROR_CODES.ACTION_DEPENDENCY_UNMET)
    expect(harness.executed).toHaveLength(0)
  })

  it('授权返回 approval_required（ceo_confirm / host_gate）时回执待审批，不调用 executor', async () => {
    const harness = createHarness({
      decision: {
        tier: 'ceo_confirm',
        allowed: false,
        outcome: 'approval_required',
        code: MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED,
        reason: '需要 CEO 批准'
      }
    })
    const receipt = await applyManagerAction({
      projectId: HOST_PROJECT,
      proposal: dispatchProposal(),
      host: harness.host
    })
    expect(receipt.status).toBe('approval_required')
    expect(receipt.reason).toContain('CEO')
    expect(harness.executed).toHaveLength(0)
  })

  it('授权拒绝时回执 rejected 且带 ACTION_NOT_AUTHORIZED', async () => {
    const harness = createHarness({
      decision: {
        tier: 'pre_authorized',
        allowed: false,
        outcome: 'denied',
        code: MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED,
        reason: 'autoDispatchApprovedTasks 关闭'
      }
    })
    const receipt = await applyManagerAction({
      projectId: HOST_PROJECT,
      proposal: dispatchProposal(),
      host: harness.host
    })
    expect(receipt.status).toBe('rejected')
    expect(receipt.reason).toContain('autoDispatchApprovedTasks')
    expect(receipt.reason).toContain(MANAGER_ERROR_CODES.ACTION_NOT_AUTHORIZED)
    expect(harness.executed).toHaveLength(0)
  })

  it('未注入 executor 时返回 CAPABILITY_UNAVAILABLE 拒绝', async () => {
    const harness = createHarness({ executor: null })
    const receipt = await applyManagerAction({
      projectId: HOST_PROJECT,
      proposal: dispatchProposal(),
      host: harness.host
    })
    expect(receipt.status).toBe('rejected')
    expect(receipt.reason).toContain(MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE)
  })

  it('executor 返回失败或抛错时回执 rejected，不记为 applied', async () => {
    const failing = createHarness({
      executor: { execute: () => ({ ok: false, reason: '业务校验失败' }) }
    })
    const failed = await applyManagerAction({
      projectId: HOST_PROJECT,
      proposal: dispatchProposal(),
      host: failing.host
    })
    expect(failed.status).toBe('rejected')
    expect(failed.reason).toContain('业务校验失败')
    expect(failing.recordedActions).toEqual([])

    const throwing = createHarness({
      executor: {
        execute: () => {
          throw new Error('数据库不可用')
        }
      }
    })
    const thrown = await applyManagerAction({
      projectId: HOST_PROJECT,
      proposal: dispatchProposal(),
      host: throwing.host
    })
    expect(thrown.status).toBe('rejected')
    expect(thrown.reason).toContain('数据库不可用')
    expect(throwing.recordedActions).toEqual([])
  })

  it('未知 kind 在 apply 时整条拒绝并返回结构化错误，不调用 executor', async () => {
    const harness = createHarness()
    const bad = {
      ...dispatchProposal(),
      action: { kind: 'publish_externally', payload: { taskId: 't1' } }
    } as unknown as ManagerActionProposal
    const receipt = await applyManagerAction({
      projectId: HOST_PROJECT,
      proposal: bad,
      host: harness.host
    })
    expect(receipt.actionId).toBe('act-1')
    expect(receipt.status).toBe('rejected')
    expect(receipt.reason).toContain(MANAGER_ERROR_CODES.ACTION_KIND_UNKNOWN)
    expect(harness.executed).toHaveLength(0)
  })

  it('宿主 projectId 为空时拒绝，不接受无归属动作', async () => {
    const harness = createHarness()
    const receipt = await applyManagerAction({
      projectId: '   ',
      proposal: dispatchProposal(),
      host: harness.host
    })
    expect(receipt.status).toBe('rejected')
    expect(receipt.reason).toContain(MANAGER_ERROR_CODES.ACTION_TARGET_INVALID)
    expect(harness.executed).toHaveLength(0)
  })
})

describe('propose_plan 契约包含目标确认字段', () => {
  it('objectiveProposal 接受 needsConfirmation 与 confirmationPrompt（WP-E 扩展）', () => {
    const parsed = parseManagerAction({
      kind: 'propose_plan',
      payload: {
        summary: '先验证需求',
        objectiveProposal: {
          title: '14 天验证需求',
          cycleDays: 14,
          needsConfirmation: true,
          confirmationPrompt: '请确认目标和 KR 数字'
        },
        items: []
      }
    })
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.value.kind).toBe('propose_plan')
    }
  })

  it('HC-05 可空引用与展示字段省略等于 null，类型及必填任务字段仍严格校验', () => {
    const base = {
      key: 'copy',
      title: '商品法语文案',
      deliverable: '文案文档',
      description: '根据商品资料写文案',
      taskType: 'content' as const,
      agentRole: 'coordinator' as const,
      accountTrackId: null,
      skuId: null,
      skills: [],
      estimatedCostUsd: 0,
      requiresHumanConfirm: false,
      humanConfirmNote: null,
      dependsOnKey: null,
      execution: genericDocumentExecution()
    }
    const omitted = parseManagerAction({
      kind: 'propose_plan',
      payload: { summary: '无账号文案', items: [base] }
    })
    expect(omitted.ok).toBe(true)
    if (omitted.ok && omitted.value.kind === 'propose_plan') {
      const item = omitted.value.payload.items[0]!
      expect(item.accountName).toBeNull()
      expect(item.accountStage).toBeNull()
      expect(item.skuCode).toBeNull()
      expect(item.executorSupported).toBe(false)
    }
    const explicit = parseManagerAction({
      kind: 'propose_plan',
      payload: {
        summary: '无账号文案',
        items: [{ ...base, accountName: null, accountStage: null, skuCode: null, executorSupported: false }]
      }
    })
    expect(explicit.ok).toBe(true)
    if (explicit.ok && explicit.value.kind === 'propose_plan' && omitted.ok && omitted.value.kind === 'propose_plan') {
      expect(explicit.value.payload.items[0]).toEqual(omitted.value.payload.items[0])
    }
    const missingCore = parseManagerAction({
      kind: 'propose_plan',
      payload: { summary: '无账号无 SKU 无前置任务', items: [{ ...base, accountTrackId: undefined, skuId: undefined, dependsOnKey: undefined }] }
    })
    expect(missingCore.ok).toBe(true)
    if (missingCore.ok && missingCore.value.kind === 'propose_plan') {
      expect(missingCore.value.payload.items[0]).toMatchObject({ accountTrackId: null, skuId: null, dependsOnKey: null })
    }
    expect(parseManagerAction({ kind: 'propose_plan', payload: { summary: '错误引用类型', items: [{ ...base, accountTrackId: 1 }] } }).ok).toBe(false)
    expect(parseManagerAction({ kind: 'propose_plan', payload: { summary: '缺任务标题', items: [{ ...base, title: undefined }] } }).ok).toBe(false)
  })
})

describe('ManagerTurn reads 只读查询契约', () => {
  it('解析合法的 reads 调用；callId 缺失或未知只读工具整条拒绝', () => {
    const parsed = parseManagerTurn({
      reply: null,
      reads: [
        { callId: 'r1', tool: 'query_metrics', input: { granularity: 'all' } },
        { callId: 'r2', tool: 'read_artifact', input: { artifactId: 'asset_1' } }
      ]
    })
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.value.reads).toHaveLength(2)
      expect(parsed.value.reads?.[0].tool).toBe('query_metrics')
    }

    const missingCallId = parseManagerTurn({
      reply: null,
      reads: [{ tool: 'query_metrics', input: {} }]
    })
    expect(missingCallId.ok).toBe(false)

    const unknownTool = parseManagerTurn({
      reply: null,
      reads: [{ callId: 'r1', tool: 'propose_plan', input: {} }]
    })
    expect(unknownTool.ok).toBe(false)
    if (!unknownTool.ok) {
      expect(unknownTool.code).toBe(MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE)
    }
  })
})
