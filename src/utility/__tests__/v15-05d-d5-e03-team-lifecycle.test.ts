/**
 * D5-E E3 管家组队与成员生命周期（SPEC V1.2 §9 T11 / T12，§4.1、§6.1）。
 *
 * 真实临时 SQLite；Runtime 可用性用可控端口替身，外部推理用 DB 计数与 spy 验证为零。
 * 覆盖：
 * - T11：requestId/actionId 重放幂等、同名可共存且可按 shortId/职责区分、active 匹配优先复用、只邀请讨论；
 *   停用 wait / handoff / cancel 在途策略，不遗任务/运行/scope/租约，不通过改名转移授权，进程退出不等于成员退出。
 * - T12：Manager 关闭、Runtime 缺失、预算不足/计费未确认时零自动推理、零自动扩员（Manager 路径），
 *   手工增员与群内讨论路线保留，原因在回执/审计中可见；超授权工具默认拒绝。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ManagerActionEnvelope,
  ManagerActionProposal,
  ManagerActionReceipt
} from '../../shared/manager-contracts'
import type { TeamMemberDeactivationResult, TeamMemberInviteResult } from '../../shared/manager-contracts'
import type { WorkOrderProposalContent } from '../../shared/work-order-contracts'
import { bindManagerActionProposal, parseManagerAction, parseManagerActionProposal } from '../bot/manager-actions'
import { createManagerActionTool } from '../bot/manager-executor'
import { authorizeManagerAction, resolveManagerPolicy } from '../bot/manager-policy'
import { getCostAuthorization, confirmCostAuthorization } from '../db/cost-authorization'
import { getManagerSettings, updateManagerSettings } from '../db/manager-policy'
import { listManagerActionLedger } from '../db/manager-state'
import { AdeStore } from '../db/store'
import {
  confirmOrder,
  createWorkOrderProposal,
  linkTask,
  submitWorkOrderProposal
} from '../db/work-orders'
import { listTaskHandoffRecords } from '../db/task-handoffs'
import {
  blockWorkerScopeLeaseRelease,
  claimWorkerResourceLease,
  listWorkerResourceLeases,
  listWorkerScopes
} from '../db/worker-collaboration'
import { createWorkerScope } from '../db/worker-collaboration'
import {
  ensureDefaultTeam,
  getTeamMessageById,
  listTeamMembers,
  sendTeamMessage
} from '../db/team-collaboration'
import {
  TeamMemberLifecycleError,
  assignTeamMemberTask,
  deactivateTeamMember,
  getTeamMemberInFlightSnapshot,
  getTeamMemberRow,
  inviteTeamMember,
  listTeamMemberDirectory
} from '../db/team-member-lifecycle'
import { revokeCostAuthorization } from '../db/cost-authorization'
import { seedPassedMemberDeliveryTest } from './helpers/member-delivery-fixtures'

const dirs: string[] = []
const stores: AdeStore[] = []

afterEach(() => {
  for (const store of stores.splice(0)) {
    try { store.close() } catch { /* already closed */ }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 50 })
  }
})

function setup(options: { runtimeAvailable?: boolean; managerEnabled?: boolean; costAuthorized?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-e03-team-'))
  dirs.push(dir)
  const store = new AdeStore(join(dir, 'ade.sqlite'))
  stores.push(store)
  const project = store.createProject({
    name: 'E3 组队测试项目',
    category: 'SaaS',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 1500
  })
  // V1.5 绑定门：引擎需有当前身份与契约版本的 passed 交付实测（夹具种子）
  seedPassedMemberDeliveryTest(store, 'cli_codex')
  const runtimeState = { available: options.runtimeAvailable ?? true }
  const ports = {
    runtimeAvailability: () =>
      runtimeState.available
        ? { available: true }
        : { available: false, reason: `Runtime cli_codex 未安装（测试观测）` }
  }
  // V1.5 默认解锁后 Manager 默认启用：managerEnabled === false 必须显式写存值（§2.6）
  if (options.managerEnabled === true) {
    updateManagerSettings(store, project.id, { enabled: true })
  } else if (options.managerEnabled === false) {
    updateManagerSettings(store, project.id, { enabled: false })
  }
  if (options.costAuthorized !== false) {
    confirmCostAuthorization(store, {
      projectId: project.id,
      billingMode: 'subscription',
      allowedRuntimeIds: ['cli_codex', 'cli_agy'],
      extraSpendCapUsd: 0,
      subscriptionSource: 'e3-test-plan',
      subscriptionDailyCallLimit: 50
    })
  }
  return { store, dir, projectId: project.id, runtimeState, ports }
}

function countRows(store: AdeStore, table: string): number {
  return Number((store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n)
}

function expectNoExecutionArtifacts(store: AdeStore, projectId: string): void {
  expect(listWorkerScopes(store, { projectId })).toEqual([])
  expect(listWorkerResourceLeases(store, { projectId })).toEqual([])
  expect(countRows(store, 'agent_runs')).toBe(0)
  expect(countRows(store, 'agent_sessions')).toBe(0)
  expect(countRows(store, 'production_cost_reservations')).toBe(0)
  expect(countRows(store, 'cost_entries')).toBe(0)
}

function makeOrder(store: AdeStore, projectId: string, suffix: string): { orderId: string } {
  const content: WorkOrderProposalContent = {
    title: `E3 测试工单 ${suffix}`,
    ownerId: 'manager-1',
    planId: null,
    originalRef: { quote: '组队生命周期测试' },
    intent: { summary: '验证在途停用', expectedOutcome: '任务与租约可追溯' },
    constraints: [],
    criteria: [
      {
        id: 'report',
        statement: '提交报告',
        required: true,
        method: '写作',
        scope: '本项目',
        source: '任务交付',
        target: { kind: 'artifact', deliverable: 'report.md' },
        window: null,
        verifier: 'ceo'
      }
    ],
    deadline: null,
    timezone: null,
    pendingAuthorizations: [],
    notes: null
  }
  const created = createWorkOrderProposal(store, { projectId, content })
  const submitted = submitWorkOrderProposal(store, {
    proposalId: created.proposal.id,
    expectedRevision: created.order.revision
  })
  confirmOrder(store, {
    proposalId: created.proposal.id,
    expectedRevision: submitted.order.revision,
    requestId: `e3-order-${suffix}`
  })
  return { orderId: created.order.id }
}

function makeLinkedTask(store: AdeStore, projectId: string, orderId: string, title: string) {
  const task = store.createTask({ projectId, title, taskType: 'general', agentRole: 'coordinator' })
  linkTask(store, { taskId: task.id, orderId, purpose: 'direct', criterionIds: ['report'] })
  return task
}

function makeTool(
  store: AdeStore,
  projectId: string,
  overrides: Partial<Parameters<typeof createManagerActionTool>[0]> = {}
) {
  const startWorkflow = vi.fn()
  const tool = createManagerActionTool({
    store,
    projectId,
    policy: resolveManagerPolicy(store, projectId, { autoTeamMemberLifecycle: true }),
    teamMemberLifecyclePorts: overrides.teamMemberLifecyclePorts,
    startWorkflow,
    ...overrides
  })
  return { tool, startWorkflow }
}

function inviteProposal(
  projectId: string,
  actionId: string,
  payload: Record<string, unknown>,
  extra: Record<string, unknown> = {}
): ManagerActionProposal {
  return {
    actionId,
    targetRef: projectId,
    expectedVersion: 0,
    reason: '测试组队邀请',
    ...extra,
    action: { kind: 'team_member_invite', payload }
  } as unknown as ManagerActionProposal
}

function envelopeOf(projectId: string, proposal: ManagerActionProposal): ManagerActionEnvelope {
  return bindManagerActionProposal(projectId, proposal)
}

function inviteData(receipt: ManagerActionReceipt): TeamMemberInviteResult {
  expect(receipt.data).toBeTruthy()
  return receipt.data as TeamMemberInviteResult
}

function deactivateData(receipt: ManagerActionReceipt): TeamMemberDeactivationResult {
  expect(receipt.data).toBeTruthy()
  return receipt.data as TeamMemberDeactivationResult
}

function expectManualDiscussionRoutes(resultOrData: { manualRoutes: Array<{ action: string }> }): void {
  const actions = resultOrData.manualRoutes.map((route) => route.action)
  expect(actions).toContain('manual_invite')
  expect(actions).toContain('team_discussion')
  expect(actions).toContain('confirm_plan')
}

describe('E3 Manager 组队契约解析、宿主绑定与默认授权', () => {
  it('parse/宿主绑定：接受新动作、剥离模型伪造 projectId，拒绝 strict 外字段与未知 kind', () => {
    const okInvite = parseManagerActionProposal({
      actionId: 'a1',
      targetRef: 'proj_host',
      expectedVersion: 0,
      reason: '组队',
      projectId: 'proj_fake',
      action: { kind: 'team_member_invite', payload: { displayName: ' 小明 ', role: 'creative' } }
    })
    expect(okInvite.ok).toBe(true)
    if (okInvite.ok) {
      const bound = bindManagerActionProposal('proj_host', okInvite.value)
      expect(bound.projectId).toBe('proj_host')
      expect('projectId' in bound).toBe(true)
      expect(okInvite.value).not.toHaveProperty('projectId')
    }

    const extraField = parseManagerAction({
      kind: 'team_member_invite',
      payload: { displayName: '小明', browserTabId: 'tab_1' }
    })
    expect(extraField.ok).toBe(false)
    if (!extraField.ok) expect(extraField.code).toBe('MANAGER_ACTION_TARGET_INVALID')

    const fakeProjectInPayload = parseManagerActionProposal({
      actionId: 'a2',
      targetRef: 'proj_host',
      expectedVersion: 0,
      reason: '组队',
      action: { kind: 'team_member_invite', payload: { displayName: '小明', projectId: 'proj_fake' } }
    })
    expect(fakeProjectInPayload.ok).toBe(false)

    const deactivate = parseManagerAction({
      kind: 'team_member_deactivate',
      payload: { memberId: 'tmm_1', strategy: 'cancel' }
    })
    expect(deactivate.ok).toBe(true)
    const badStrategy = parseManagerAction({
      kind: 'team_member_deactivate',
      payload: { memberId: 'tmm_1', strategy: 'rename' }
    })
    expect(badStrategy.ok).toBe(false)
  })

  it('组队开关关闭时未授权自动组队/停用；模型伪造 projectId 在宿主绑定下仍只落宿主项目', async () => {
    const { store, projectId, ports } = setup()
    const otherProjectId = store.createProject({ name: '另一项目', category: 'SaaS' }).id
    // 默认解锁后开关默认开启：这个拒绝行为只在显式关闭 autoTeamMemberLifecycle 时成立（§2.6）
    const policy = resolveManagerPolicy(store, projectId, { autoTeamMemberLifecycle: false })
    const env = envelopeOf(projectId, inviteProposal(projectId, 'act-default-deny', { displayName: '默认拒绝成员' }))
    const decision = authorizeManagerAction(policy, env)
    expect(decision.allowed).toBe(false)
    expect(decision.code).toBe('MANAGER_ACTION_NOT_AUTHORIZED')

    const { tool } = makeTool(store, projectId, {
      policy,
      teamMemberLifecyclePorts: ports
    })
    const denied = await tool.execute(env)
    expect(denied.status).toBe('rejected')
    expect(denied.reason).toContain('autoTeamMemberLifecycle')
    expect(denied.reason).toContain('手工增员')
    expect(listTeamMembers(store, projectId).filter((m) => m.kind === 'agent')).toEqual([])

    // 模型在 envelope 里塞入别的 projectId，createManagerActionTool 内部重新 parse+bind 宿主 projectId
    const forged = {
      ...envelopeOf(projectId, inviteProposal(projectId, 'act-forge-pid', { displayName: '宿主项目成员', runtimeId: 'cli_codex' })),
      projectId: otherProjectId
    } as ManagerActionEnvelope
    updateManagerSettings(store, projectId, { enabled: true })
    const { tool: boundTool } = makeTool(store, projectId, { teamMemberLifecyclePorts: ports })
    const applied = await boundTool.execute(forged)
    expect(applied.status).toBe('applied')
    const member = listTeamMembers(store, projectId).find((m) => m.displayName === '宿主项目成员')
    expect(member).toBeTruthy()
    expect(getTeamMemberRow(store, otherProjectId, member!.id)).toBeNull()
    expect(listTeamMembers(store, otherProjectId).filter((m) => m.kind === 'agent')).toEqual([])

    // 跨项目停用目标在宿主归属检查处拒绝
    const otherMember = inviteTeamMember(store, { projectId: otherProjectId, displayName: '外部成员' })
    const cross = await boundTool.execute(envelopeOf(projectId, {
      actionId: 'act-cross-deact',
      targetRef: otherMember.memberId,
      expectedVersion: 0,
      reason: '越界停用',
      action: { kind: 'team_member_deactivate', payload: { memberId: otherMember.memberId, strategy: 'cancel' } }
    }))
    expect(cross.status).toBe('rejected')
    expect(cross.reason).toContain('MANAGER_ACTION_TARGET_INVALID')
    expect(getTeamMemberRow(store, otherProjectId, otherMember.memberId)?.status).toBe('active')
  })
})

describe('T11 邀请幂等、重名共存区分、复用与零执行副作用', () => {
  it('回执含完整字段；requestId 重放返回同一成员；重名可共存并按 shortId/职责区分；active 优先复用', () => {
    const { store, projectId, ports } = setup()
    const baseInput = {
      projectId,
      displayName: '林测试',
      role: 'creative',
      responsibility: '移动端脚本',
      runtimeId: 'cli_codex',
      scope: 'project:移动端',
      reason: '邀请讨论移动端脚本方向',
      mode: 'discuss' as const,
      tools: ['read_artifact', 'query_metrics']
    }

    const first = inviteTeamMember(store, { ...baseInput, requestId: 'req-invite-1' }, { ports })
    expect(first.disposition).toBe('created')
    expect(first.created).toBe(true)
    expect(first.status).toBe('active')
    expect(first.displayName).toBe('林测试')
    expect(first.runtimeId).toBe('cli_codex')
    expect(first.responsibility).toBe('移动端脚本')
    expect(first.scope).toBe('project:移动端')
    expect(first.reason).toBe('邀请讨论移动端脚本方向')
    expect(first.shortId.length).toBeGreaterThanOrEqual(6)
    expect(first.costPossibility).toBeTruthy()
    expect(first.mentionLabel).toContain('移动端脚本')
    expect(first.mentionLabel).toContain(first.shortId)
    expect(first.readiness).toBe('discussion_only')
    expect(first.discussOnly).toBe(true)
    expect(first.effects).toEqual({
      inferenceCalls: 0,
      processesStarted: 0,
      scopesCreated: 0,
      leasesAcquired: 0,
      browserTabsAssigned: 0
    })
    expectManualDiscussionRoutes(first)
    expectNoExecutionArtifacts(store, projectId)

    const memberRow = getTeamMemberRow(store, projectId, first.memberId)
    expect(memberRow?.kind).toBe('agent')
    expect(memberRow?.runtimeBindingRef).toBe('cli_codex')

    // 同一 requestId 同参数重放：返回原成员与原 shortId，不重复写成员也不重复记业务审计
    const inviteAuditCountBefore = countRowsWhere(store, 'audit_logs', "action = 'team_member.invite'")
    const replay = inviteTeamMember(store, { ...baseInput, requestId: 'req-invite-1' }, { ports })
    expect(replay.disposition).toBe('replayed')
    expect(replay.replayed).toBe(true)
    expect(replay.created).toBe(false)
    expect(replay.memberId).toBe(first.memberId)
    expect(replay.shortId).toBe(first.shortId)
    expect(listTeamMembers(store, projectId).filter((m) => m.displayName === '林测试')).toHaveLength(1)
    expect(countRowsWhere(store, 'audit_logs', "action = 'team_member.invite'")).toBe(inviteAuditCountBefore)

    // 同一 requestId 不同参数：明确冲突，不悄悄覆盖
    expect(() =>
      inviteTeamMember(store, { ...baseInput, role: 'research', requestId: 'req-invite-1' }, { ports })
    ).toThrowError(expect.objectContaining({ code: 'TEAM_MEMBER_REQUEST_CONFLICT' }))

    // 新 requestId 同参数 active 成员：优先复用已有 active 成员
    const reused = inviteTeamMember(store, { ...baseInput, requestId: 'req-invite-2' }, { ports })
    expect(reused.disposition).toBe('reused')
    expect(reused.memberId).toBe(first.memberId)
    expect(reused.reused).toBe(true)

    // 新 requestId 明确需要不同身份/隔离：同名创建独立成员，可共存且 shortId 不同；各自 requestId 重放可区分
    const parallelMember = inviteTeamMember(
      store,
      {
        ...baseInput,
        mode: 'work',
        requestId: 'req-invite-3',
        separateIdentity: true,
        reason: '需要独立身份并行试稿'
      },
      { ports }
    )
    expect(parallelMember.disposition).toBe('created')
    expect(parallelMember.memberId).not.toBe(first.memberId)
    expect(parallelMember.shortId).not.toBe(first.shortId)
    expect(parallelMember.displayName).toBe('林测试')

    const replayParallel = inviteTeamMember(
      store,
      { ...baseInput, mode: 'work', requestId: 'req-invite-3', separateIdentity: true, reason: '改了原因仍归原请求' },
      { ports }
    )
    // 注意 reason 不参与 payloadHash，仍视为同请求重放，返回第二个同名成员而非第一个
    expect(replayParallel.memberId).toBe(parallelMember.memberId)
    expect(replayParallel.disposition).toBe('replayed')

    const sameName = listTeamMembers(store, projectId).filter((m) => m.displayName === '林测试' && m.kind === 'agent')
    expect(sameName).toHaveLength(2)
    const directory = listTeamMemberDirectory(store, projectId).filter((m) => m.displayName === '林测试')
    expect(new Set(directory.map((d) => d.shortId)).size).toBe(2)
    expect(directory.find((d) => d.memberId === first.memberId)?.mentionLabel).not.toBe(
      directory.find((d) => d.memberId === parallelMember.memberId)?.mentionLabel
    )

    // 重命名与停用后，历史消息仍按稳定 memberId / mentionIds 定位
    const msg = sendTeamMessage(store, {
      send: {
        projectId,
        clientRequestId: 'msg-e3-1',
        operationKind: 'message',
        text: '@林测试 请看一下脚本结构',
        mentionIds: [parallelMember.memberId],
        mode: 'discuss'
      }
    })
    expect(msg.status).toBe('stored')
    store.db.prepare('UPDATE team_members SET display_name = ?, updated_at = ? WHERE id = ?')
      .run('改名后的林测试', new Date().toISOString(), parallelMember.memberId)
    deactivateTeamMember(store, { projectId, memberId: parallelMember.memberId, strategy: 'cancel' })
    const historical = getTeamMessageById(store, projectId, msg.messageId)!
    expect(historical.mentionIds).toEqual([parallelMember.memberId])
    expect(getTeamMemberRow(store, projectId, parallelMember.memberId)?.id).toBe(parallelMember.memberId)
    expect(getTeamMemberRow(store, projectId, parallelMember.memberId)?.status).toBe('inactive')
    expectNoExecutionArtifacts(store, projectId)
  })

  it('只邀请讨论不建 scope/租约/进程/浏览器 Tab；超授权工具默认拒绝并落审计', async () => {
    const { store, projectId, ports } = setup()
    const before = countRows(store, 'team_members')
    expect(() =>
      inviteTeamMember(store, {
        projectId,
        displayName: '越权工具成员',
        tools: ['publish_content'],
        requestId: 'req-bad-tool'
      }, { ports })
    ).toThrowError(expect.objectContaining({ code: 'TEAM_MEMBER_TOOL_NOT_AUTHORIZED' }))
    expect(countRows(store, 'team_members')).toBe(before)

    updateManagerSettings(store, projectId, { enabled: true })
    const { tool, startWorkflow } = makeTool(store, projectId, { teamMemberLifecyclePorts: ports })
    const receipt = await tool.execute(envelopeOf(projectId, inviteProposal(projectId, 'act-bad-tool', {
      displayName: '越权浏览器成员',
      runtimeId: 'cli_codex',
      tools: ['browser_click']
    })))
    expect(receipt.status).toBe('rejected')
    expect(receipt.reason).toContain('TEAM_MEMBER_TOOL_NOT_AUTHORIZED')
    expect(receipt.reason).toContain('默认拒绝超授权工具')
    expect(listTeamMembers(store, projectId).filter((m) => m.kind === 'agent')).toEqual([])
    expect(startWorkflow).not.toHaveBeenCalled()
    expectNoExecutionArtifacts(store, projectId)
    const auditRows = store.db.prepare("SELECT decision FROM audit_logs WHERE event_type = 'team_member_invite'").all() as Array<{ decision: string }>
    expect(auditRows.some((row) => row.decision === 'blocked')).toBe(true)
  })
})

function countRowsWhere(store: AdeStore, table: string, where: string): number {
  return Number((store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n)
}

describe('T11 成员停用：wait / handoff / cancel 与在途、租约边界', () => {
  it('进程退出不等于成员退出；wait 有在途保持 active，cancel 清理任务/运行/scope/租约且重复停用幂等', () => {
    const { store, projectId, dir, ports } = setup()
    const { orderId } = makeOrder(store, projectId, 'cancel')
    const member = inviteTeamMember(store, { projectId, displayName: '执行成员', runtimeId: 'cli_codex' }, { ports })
    const task = makeLinkedTask(store, projectId, orderId, '成员在途任务')
    assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: member.memberId })
    store.transitionTask({ taskId: task.id, toStatus: 'running', actor: 'user' })
    const run = store.createAgentRun({
      taskId: task.id,
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      status: 'running'
    })
    const scope = createWorkerScope(store, {
      orderId,
      taskId: task.id,
      runId: run.id,
      workerId: member.memberId,
      workspaceDir: join(dir, 'workers', member.shortId)
    })
    const leaseA = claimWorkerResourceLease(store, { scopeId: scope.id, resourceKind: 'file_write', resourceKey: 'file:e3-wait-1' })
    const leaseB = claimWorkerResourceLease(store, { scopeId: scope.id, resourceKind: 'browser_page', resourceKey: 'tab-e3-1' })
    expect(leaseA.acquired).toBe(true)
    expect(leaseB.acquired).toBe(true)

    // 进程退出（run 结束）本身不改变成员状态
    store.db.prepare("UPDATE agent_runs SET status = 'succeeded', finished_at = ? WHERE id = ?").run(new Date().toISOString(), run.id)
    expect(getTeamMemberRow(store, projectId, member.memberId)?.status).toBe('active')
    // 重新开一个 running run 用于验证 cancel 会取消未结束运行
    const run2 = store.createAgentRun({
      taskId: task.id,
      projectId,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      status: 'running'
    })

    // wait：有在途任务/scope/租约，成员保持 active，不提前释放租约也不取消任务
    const waitResult = deactivateTeamMember(store, {
      projectId,
      memberId: member.memberId,
      strategy: 'wait',
      reason: '等当前发布任务自然收尾'
    })
    expect(waitResult.outcome).toBe('waiting')
    expect(waitResult.deactivated).toBe(false)
    expect(waitResult.status).toBe('active')
    expect(waitResult.inFlight.tasks.map((t) => t.taskId)).toContain(task.id)
    expect(waitResult.inFlight.runs.map((r) => r.runId)).toContain(run2.id)
    expect(waitResult.inFlight.scopeIds).toContain(scope.id)
    expect(waitResult.inFlight.leaseIds).toHaveLength(2)
    expect(waitResult.strategyReason).toContain('handoff')
    expect(getTeamMemberRow(store, projectId, member.memberId)?.status).toBe('active')
    expect(store.getTask(task.id)?.status).toBe('running')
    expect(listWorkerResourceLeases(store, { scopeId: scope.id, status: 'held' })).toHaveLength(2)

    // cancel：取消在途任务与未结束运行、关闭 scope 并释放全部 held 租约，成员 inactive 且不改名
    const cancelResult = deactivateTeamMember(store, {
      projectId,
      memberId: member.memberId,
      strategy: 'cancel',
      reason: 'CEO 决定取消该成员工作'
    })
    expect(cancelResult.outcome).toBe('deactivated')
    expect(cancelResult.status).toBe('inactive')
    expect(cancelResult.deactivated).toBe(true)
    expect(cancelResult.historicalMessagesPreserved).toBe(true)
    expect(cancelResult.resolved.cancelledTaskIds).toContain(task.id)
    expect(cancelResult.resolved.cancelledRunIds).toContain(run2.id)
    expect(cancelResult.resolved.closedScopeIds).toContain(scope.id)
    expect(cancelResult.resolved.remainingHeldLeaseIds).toEqual([])

    const memberAfter = getTeamMemberRow(store, projectId, member.memberId)!
    expect(memberAfter.status).toBe('inactive')
    expect(memberAfter.displayName).toBe('执行成员')
    expect(store.getTask(task.id)?.status).toBe('cancelled')
    expect(store.getAgentRun(run2.id)?.status).toBe('cancelled')
    expect(store.getAgentRun(run2.id)?.finishedAt).toBeTruthy()
    const scopeAfter = listWorkerScopes(store, { projectId }).find((s) => s.id === scope.id)!
    expect(scopeAfter.status).toBe('cancelled')
    expect(listWorkerResourceLeases(store, { scopeId: scope.id, status: 'held' })).toEqual([])
    expect(listWorkerResourceLeases(store, { projectId, status: 'held' })).toEqual([])
    expect(getTeamMemberInFlightSnapshot(store, projectId, member.memberId).leaseIds).toEqual([])

    const auditsBefore = countRowsWhere(store, 'audit_logs', "action = 'team_member.deactivate'")
    const repeat = deactivateTeamMember(store, {
      projectId,
      memberId: member.memberId,
      strategy: 'cancel',
      reason: '重复请求'
    })
    expect(repeat.outcome).toBe('already_inactive')
    expect(repeat.alreadyInactive).toBe(true)
    expect(repeat.status).toBe('inactive')
    expect(countRowsWhere(store, 'audit_logs', "action = 'team_member.deactivate'")).toBe(auditsBefore)
  })

  it('handoff 将任务移交目标成员并留交接记录，但不通过改名转移原 scope/租约', () => {
    const { store, projectId, dir, ports } = setup()
    const { orderId } = makeOrder(store, projectId, 'handoff')
    const from = inviteTeamMember(store, { projectId, displayName: '同名交接', responsibility: '方案A', runtimeId: 'cli_codex' }, { ports })
    const to = inviteTeamMember(store, { projectId, displayName: '同名交接', responsibility: '方案B', runtimeId: 'cli_codex', separateIdentity: true }, { ports })
    expect(from.memberId).not.toBe(to.memberId)

    const task = makeLinkedTask(store, projectId, orderId, '待移交任务')
    assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: from.memberId })
    const scope = createWorkerScope(store, {
      orderId,
      taskId: task.id,
      workerId: from.memberId,
      workspaceDir: join(dir, 'workers', 'handoff-from')
    })
    const lease = claimWorkerResourceLease(store, { scopeId: scope.id, resourceKind: 'file_write', resourceKey: 'file:e3-handoff' })
    expect(lease.acquired).toBe(true)

    // 缺少目标或目标无效时不做任何部分写入
    expect(() =>
      deactivateTeamMember(store, { projectId, memberId: from.memberId, strategy: 'handoff' })
    ).toThrowError(expect.objectContaining({ code: 'TEAM_HANDOFF_TARGET_REQUIRED' }))
    expect(getTeamMemberRow(store, projectId, from.memberId)?.status).toBe('active')
    expect(listWorkerResourceLeases(store, { projectId, status: 'held' })).toHaveLength(1)

    const result = deactivateTeamMember(store, {
      projectId,
      memberId: from.memberId,
      strategy: 'handoff',
      handoffToMemberId: to.memberId,
      reason: '方案调整，改派另一成员继续'
    })
    expect(result.outcome).toBe('deactivated')
    expect(result.handoffToMemberId).toBe(to.memberId)
    expect(result.resolved.reassignedTaskIds).toEqual([task.id])
    expect(result.resolved.cancelledTaskIds).toEqual([])
    expect(result.strategyReason).toContain('未通过改名转移')

    const fromAfter = getTeamMemberRow(store, projectId, from.memberId)!
    expect(fromAfter.status).toBe('inactive')
    const taskAfter = store.getTask(task.id)!
    expect(taskAfter.assignee).toBe('同名交接') // displayName 同名，但下方快照/记录归属为 to
    expect(listTaskHandoffRecords(store, projectId, task.id).length).toBeGreaterThanOrEqual(1)
    expect(store.getTask(task.id)?.status).toBe('todo')
    expect(getTeamMemberRow(store, projectId, to.memberId)?.status).toBe('active')

    // 原 scope 与租约未把 worker_id / scope_id 改成别人：scope 关闭、租约释放
    const scopeRow = store.db.prepare('SELECT worker_id, status FROM collab_worker_scopes WHERE id = ?').get(scope.id) as { worker_id: string; status: string }
    expect(scopeRow.worker_id).toBe(from.memberId)
    expect(scopeRow.status).toBe('cancelled')
    expect(listWorkerResourceLeases(store, { scopeId: scope.id, status: 'held' })).toEqual([])
    expect(countRows(store, 'approvals')).toBe(0)
  })

  it('未核实停止/租约释放阻断与默认主体保护：不能伪造退出或遗留 held 租约', () => {
    const { store, projectId, dir, ports } = setup()
    const { orderId } = makeOrder(store, projectId, 'stopblock')
    const member = inviteTeamMember(store, { projectId, displayName: '阻断成员', runtimeId: 'cli_codex' }, { ports })
    const task = makeLinkedTask(store, projectId, orderId, '阻断任务')
    assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: member.memberId })
    const scope = createWorkerScope(store, {
      orderId,
      taskId: task.id,
      workerId: member.memberId,
      workspaceDir: join(dir, 'workers', 'blocked')
    })
    claimWorkerResourceLease(store, { scopeId: scope.id, resourceKind: 'browser_page', resourceKey: 'tab-blocked' })
    blockWorkerScopeLeaseRelease(store, { scopeId: scope.id, reason: '停止结果未核实（测试）' })

    expect(() =>
      deactivateTeamMember(store, { projectId, memberId: member.memberId, strategy: 'cancel' })
    ).toThrowError(expect.objectContaining({ code: 'TEAM_MEMBER_STOP_RECONCILIATION_REQUIRED' }))
    expect(getTeamMemberRow(store, projectId, member.memberId)?.status).toBe('active')
    expect(listWorkerResourceLeases(store, { scopeId: scope.id, status: 'held' })).toHaveLength(1)

    const defaults = ensureDefaultTeam(store, projectId)
    for (const principal of [defaults.user, defaults.manager]) {
      expect(() =>
        deactivateTeamMember(store, { projectId, memberId: principal.id, strategy: 'cancel' })
      ).toThrowError(expect.objectContaining({ code: 'TEAM_MEMBER_PRINCIPAL_PROTECTED' }))
    }
    expect(TeamMemberLifecycleError.prototype).toBeInstanceOf(Error)
  })
})

describe('T12 Manager 关闭 / Runtime 缺 / 预算不足：零自动推理并保留手工路线', () => {
  it('Manager 关闭：Manager 自动邀请 approval_required 且不建成员；手工邀请与讨论仍可用、原因与路线可见', async () => {
    const { store, projectId, ports } = setup({ managerEnabled: false })
    expect(getManagerSettings(store, projectId).enabled).toBe(false)
    const { tool, startWorkflow } = makeTool(store, projectId, {
      teamMemberLifecyclePorts: ports,
      liveAuthorization: () => ({
        policy: resolveManagerPolicy(store, projectId, { autoTeamMemberLifecycle: true }),
        enabled: false,
        paused: false,
        revision: getManagerSettings(store, projectId).revision
      })
    })

    const receipt = await tool.execute(envelopeOf(projectId, inviteProposal(projectId, 'act-mgr-off', {
      displayName: 'Manager关闭不应自动出现',
      runtimeId: 'cli_codex'
    })))
    expect(receipt.status).toBe('approval_required')
    expect(receipt.reason).toContain('Manager')
    expect(receipt.reason).toContain('手工增员')
    const data = receipt.data as { reasonCode?: string; manualRoutes?: Array<{ action: string }> }
    expect(data.reasonCode).toBe('TEAM_MANAGER_AUTO_DISABLED')
    expect(data.manualRoutes).toBeTruthy()
    expectManualDiscussionRoutes({ manualRoutes: data.manualRoutes! })
    expect(listTeamMembers(store, projectId).filter((m) => m.kind === 'agent')).toEqual([])
    expect(startWorkflow).not.toHaveBeenCalled()
    expect(listManagerActionLedger(store, projectId)).toEqual([])
    expectNoExecutionArtifacts(store, projectId)

    // 无 liveAuthorization 快照调用时同样检查持久化 Manager 关闭状态
    const { tool: snapshotTool } = makeTool(store, projectId, { teamMemberLifecyclePorts: ports })
    const snapshotReceipt = await snapshotTool.execute(envelopeOf(projectId, inviteProposal(projectId, 'act-mgr-off-2', {
      displayName: '快照也不能绕过关闭',
      runtimeId: 'cli_codex'
    })))
    expect(snapshotReceipt.status).toBe('approval_required')
    expect(snapshotReceipt.reason).toContain('Manager 自动执行已关闭')
    expect(listTeamMembers(store, projectId).filter((m) => m.kind === 'agent')).toEqual([])

    // 手工增员路线仍成功落成员，并保留讨论与原因说明
    const manual = inviteTeamMember(store, {
      projectId,
      displayName: '手工讨论成员',
      runtimeId: 'cli_codex',
      mode: 'discuss'
    }, { ports })
    expect(manual.created).toBe(true)
    expect(manual.status).toBe('active')
    expect(manual.managerEnabled).toBe(false)
    expect(manual.autoExecutionAllowed).toBe(false)
    expect(manual.notices.join('\n')).toContain('Manager 自动执行已关闭')
    expectManualDiscussionRoutes(manual)
    expectNoExecutionArtifacts(store, projectId)
  })

  it('Runtime 缺失：Manager 路径显示待配置不自动扩员、补齐 Runtime 后原 actionId 可重试；手工路径建成员并标待配置', async () => {
    const { store, projectId, runtimeState, ports } = setup({ managerEnabled: true, runtimeAvailable: false })
    const { tool, startWorkflow } = makeTool(store, projectId, { teamMemberLifecyclePorts: ports })
    const proposal = inviteProposal(projectId, 'act-runtime-missing', {
      displayName: '缺运行时成员',
      runtimeId: 'cli_codex',
      responsibility: '脚本测试',
      // V1.5 去重：已有同名 active 成员时必须显式声明复用（重试路径复用刚才手工创建的成员）
      reuseExisting: true
    })
    const envelope = envelopeOf(projectId, proposal)

    const blocked = await tool.execute(envelope)
    expect(blocked.status).toBe('approval_required')
    expect(blocked.reason).toContain('Runtime')
    expect(blocked.reason).toContain('待配置')
    expect(blocked.reason).toContain('手工增员')
    const blockedData = blocked.data as { reasonCode?: string; manualRoutes?: Array<{ action: string }> }
    expect(blockedData.reasonCode).toBe('TEAM_RUNTIME_UNAVAILABLE')
    expectManualDiscussionRoutes({ manualRoutes: blockedData.manualRoutes! })
    expect(blockedData.manualRoutes!.map((r) => r.action)).toContain('configure_runtime')
    expect(listTeamMembers(store, projectId).filter((m) => m.kind === 'agent')).toEqual([])
    expect(startWorkflow).not.toHaveBeenCalled()
    expect(listManagerActionLedger(store, projectId)).toEqual([])
    expectNoExecutionArtifacts(store, projectId)

    // 手工路线：Runtime 缺失仍创建成员用于讨论，但回执标明待配置原因与零执行
    const manual = inviteTeamMember(store, {
      projectId,
      displayName: '缺运行时成员',
      responsibility: '脚本测试',
      runtimeId: 'cli_codex',
      mode: 'discuss'
    }, { ports })
    expect(manual.created).toBe(true)
    expect(manual.readiness).toBe('pending_runtime')
    expect(manual.reasonCode).toBe('TEAM_RUNTIME_UNAVAILABLE')
    expect(manual.readinessReason).toContain('未安装')
    expect(manual.autoExecutionAllowed).toBe(false)
    expectManualDiscussionRoutes(manual)
    expectNoExecutionArtifacts(store, projectId)

    // 补齐 Runtime 后用同一 actionId 重试：之前未 applied 未占账本，可以正常生效
    runtimeState.available = true
    const retried = await tool.execute(envelope)
    expect(retried.status).toBe('applied')
    const retryData = inviteData(retried)
    expect(retryData.memberId).toBe(manual.memberId) // 复用刚才手工邀请的 active 同名匹配成员
    expect(retryData.runtimeId).toBe('cli_codex')
    expect(startWorkflow).not.toHaveBeenCalled()
    expectNoExecutionArtifacts(store, projectId)
  })

  it('预算/额度不足：真实费用门禁拦截且零预占零推理，手工路线与待批准原因保留；讨论路线默认不动预算', async () => {
    const { store, projectId, ports } = setup({ managerEnabled: true })
    confirmCostAuthorization(store, {
      projectId,
      billingMode: 'pay_as_you_go',
      allowedRuntimeIds: ['cli_codex'],
      extraSpendCapUsd: 0,
      perCallCapUsd: 0.5,
      perCallCapEvidenceRef: '外部强制上限 0.5 美元'
    })
    expect(getCostAuthorization(store, projectId).extraSpendCapUsd).toBe(0)

    const { tool, startWorkflow } = makeTool(store, projectId, { teamMemberLifecyclePorts: ports })
    const receipt = await tool.execute(envelopeOf(projectId, inviteProposal(projectId, 'act-budget-zero', {
      displayName: '预算不足不自动扩员',
      runtimeId: 'cli_codex',
      estimatedCostUsd: 0.5
    })))
    expect(receipt.status).toBe('approval_required')
    expect(receipt.reason).toContain('预算')
    expect(receipt.reason).toContain('手工增员')
    const data = receipt.data as { reasonCode?: string; manualRoutes?: Array<{ action: string }> }
    expect(data.reasonCode).toBe('COST_CAP_ZERO')
    expect(data.manualRoutes!.map((r) => r.action)).toContain('approve_budget')
    expectManualDiscussionRoutes({ manualRoutes: data.manualRoutes! })
    expect(listTeamMembers(store, projectId).filter((m) => m.kind === 'agent')).toEqual([])
    expect(startWorkflow).not.toHaveBeenCalled()
    expect(listManagerActionLedger(store, projectId)).toEqual([])
    expectNoExecutionArtifacts(store, projectId)

    // 手工路径：成员可建（用于手工指派或讨论），但明确 budgetStatus insufficient 且不预占不推理
    const manual = inviteTeamMember(store, {
      projectId,
      displayName: '手工预算待批成员',
      runtimeId: 'cli_codex',
      estimatedCostUsd: 0.5
    }, { ports })
    expect(manual.created).toBe(true)
    expect(manual.readiness).toBe('pending_budget')
    expect(manual.budgetStatus).toBe('insufficient')
    expect(manual.readinessReason).toContain('额外支出上限')
    expect(manual.autoExecutionAllowed).toBe(false)
    expectManualDiscussionRoutes(manual)
    expectNoExecutionArtifacts(store, projectId)

    // 费用授权被撤销（V1.5 默认放开后，新项目读取为默认授权并放行；被拒前提改为显式撤销）同样不自动推理
    const fresh = new AdeStore(join(mkdtempSync(join(tmpdir(), 'tk-money-e03-billing-')), 'b.sqlite'))
    stores.push(fresh)
    const proj = fresh.createProject({ name: '未确认计费项目', category: 'SaaS' })
    updateManagerSettings(fresh, proj.id, { enabled: true })
    revokeCostAuthorization(fresh, proj.id, 'CEO 暂停自动化')
    const unconfirmed = inviteTeamMember(fresh, {
      projectId: proj.id,
      displayName: '待确认计费成员',
      runtimeId: 'cli_codex'
    })
    expect(unconfirmed.budgetStatus).toBe('unconfirmed')
    expect(unconfirmed.budgetStatus).not.toBe('ok')
    expect(unconfirmed.reasonCode).toBe('COST_AUTHORIZATION_REVOKED')
    expectManualDiscussionRoutes(unconfirmed)
  })
})

describe('E3 Manager 动作执行链路：事务账本、回执去重、审计与版本冲突', () => {
  it('team_member_invite / deactivate 走账本幂等与审计；同 actionId 重投返回首次完整回执且副作用不重复', async () => {
    const { store, projectId, ports } = setup({ managerEnabled: true })
    const { tool, startWorkflow } = makeTool(store, projectId, { teamMemberLifecyclePorts: ports })
    const proposal = inviteProposal(projectId, 'act-e3-create', {
      displayName: '账本成员',
      role: 'research',
      responsibility: '竞品调研',
      runtimeId: 'cli_codex',
      scope: 'project:竞品',
      estimatedCostUsd: 0.1
    })
    const envelope = envelopeOf(projectId, proposal)

    const first = await tool.execute(envelope)
    expect(first.status).toBe('applied')
    const data = inviteData(first)
    expect(first.reason).toContain(data.shortId)
    expect(first.reason).toContain('cli_codex')
    expect(first.reason).toContain('竞品调研')
    expect(data.costPossibility).toBeTruthy()
    expect(listManagerActionLedger(store, projectId)).toHaveLength(1)

    const replay = await tool.execute(envelope)
    expect(replay).toEqual(first)
    expect(listTeamMembers(store, projectId).filter((m) => m.displayName === '账本成员')).toHaveLength(1)
    expect(listManagerActionLedger(store, projectId)).toHaveLength(1)
    expect(countRowsWhere(store, 'audit_logs', "action = 'manager.action.team_member_invite'")).toBe(1)
    expect(countRowsWhere(store, 'audit_logs', "action = 'team_member.invite'")).toBe(1)
    expect(startWorkflow).not.toHaveBeenCalled()
    expectNoExecutionArtifacts(store, projectId)

    // 同 actionId 异内容冲突：不执行第二次
    const conflict = await tool.execute(envelopeOf(projectId, inviteProposal(projectId, 'act-e3-create', {
      displayName: '另一个名字'
    })))
    expect(conflict.status).toBe('conflict')
    expect(listTeamMembers(store, projectId).filter((m) => m.displayName === '另一个名字')).toEqual([])

    // deactivate 经账本与版本校验
    const member = getTeamMemberRow(store, projectId, data.memberId)!
    const deactEnvelope = envelopeOf(projectId, {
      actionId: 'act-e3-deact',
      targetRef: member.id,
      expectedVersion: 0,
      reason: '任务结束，释放成员席位',
      action: { kind: 'team_member_deactivate', payload: { memberId: member.id, strategy: 'cancel' } }
    } as ManagerActionProposal)
    const deactFirst = await tool.execute(deactEnvelope)
    expect(deactFirst.status).toBe('applied')
    const deactData = deactivateData(deactFirst)
    expect(deactData.status).toBe('inactive')
    expect(getTeamMemberRow(store, projectId, member.id)?.status).toBe('inactive')

    const updatedAtAfterFirst = store.db.prepare('SELECT updated_at FROM team_members WHERE id = ?').get(member.id) as { updated_at: string }
    const deactReplay = await tool.execute(deactEnvelope)
    expect(deactReplay).toEqual(deactFirst)
    expect((store.db.prepare('SELECT updated_at FROM team_members WHERE id = ?').get(member.id) as { updated_at: string }).updated_at)
      .toBe(updatedAtAfterFirst.updated_at)
    expect(countRowsWhere(store, 'audit_logs', "action = 'manager.action.team_member_deactivate'")).toBe(1)
    expect(listManagerActionLedger(store, projectId)).toHaveLength(2)

    // 新 actionId 但过期 expectedVersion=0 对已停用成员：宿主版本检查返回 conflict
    const stale = await tool.execute(envelopeOf(projectId, {
      actionId: 'act-e3-deact-stale',
      targetRef: member.id,
      expectedVersion: 0,
      reason: '过期版本停用',
      action: { kind: 'team_member_deactivate', payload: { memberId: member.id, strategy: 'wait' } }
    } as ManagerActionProposal))
    expect(stale.status).toBe('conflict')
    expect(stale.reason).toContain('MANAGER_ACTION_STALE_VERSION')
    expect(startWorkflow).not.toHaveBeenCalled()
  })
})
