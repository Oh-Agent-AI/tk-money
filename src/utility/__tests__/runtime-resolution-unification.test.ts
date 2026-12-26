import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PlanPreview, PlanPreviewItem, Task, TaskExecution } from '../../shared/contracts'
import { genericDocumentExecution, videoExecution } from '../../shared/execution'
import type { RuntimeConfigSnapshot } from '../../shared/member-contracts'
import { automaticRunAllowed, pickReadyTask } from '../bot/task-selection'
import { computePreFlightIssues } from '../bot/preflight'
import { PlanProposalError, previewPlanWithRuntime } from '../coordinator/planner'
import {
  validatePlanItem,
  type PlanItemDraft,
  type PlanValidationContext
} from '../coordinator/plan-validation'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam } from '../db/team-collaboration'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { resolveTaskRuntime, resolveRuntimeForTaskLike } from '../members/task-runtime'
import { applyReviewDecision } from '../review/apply-review'
import { getToolSpec } from '../tools/tool-registry'
import type { runStructuredCli } from '../runtime/cli-runner'
import { seedPassedMemberDeliveryTest } from './helpers/member-delivery-fixtures'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'

vi.mock('../executor/task-executor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../executor/task-executor')>()
  return {
    ...actual,
    runTaskExecutor: vi.fn((...args: Parameters<typeof actual.runTaskExecutor>) =>
      actual.runTaskExecutor(...args))
  }
})

const tempDirs: string[] = []
let store: AdeStore
let projectId: string
let memberId: string
const dataDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'ade-g14-'))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  store = new AdeStore(':memory:')
  const project = store.createProject({
    name: 'G14 项目',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  projectId = project.id
  process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY = '1'
  seedPassedMemberDeliveryTest(store, 'cli_codex')
  ensureDefaultTeam(store, projectId)
  memberId = inviteTeamMember(store, {
    projectId,
    displayName: '文案写手',
    role: 'creative',
    responsibility: '撰写文案',
    runtimeId: 'cli_codex'
  }).memberId
})

afterEach(() => {
  vi.clearAllMocks()
  store.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  delete process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY
})

function setMemberPref(runtimeId: string | null, targetMemberId = memberId, targetProjectId = projectId): void {
  store.db
    .prepare('UPDATE team_member_runtime_prefs SET runtime_id = ?, model_override = NULL, effort = NULL WHERE project_id = ? AND member_id = ?')
    .run(runtimeId, targetProjectId, targetMemberId)
}

function genericExec(overrides: Record<string, unknown> = {}): TaskExecution {
  return {
    ...genericDocumentExecution([]),
    ...overrides
  } as TaskExecution
}

function makeTask(overrides: Partial<Parameters<AdeStore['createTask']>[0]> = {}): Task {
  return store.createTask({
    projectId,
    title: '写商品文案',
    taskType: 'content',
    agentRole: 'creative',
    assignee: '文案写手',
    assigneeMemberId: memberId,
    execution: genericExec(),
    ...overrides
  })
}

function previewItem(overrides: Partial<PlanPreviewItem> & { key: string }): PlanPreviewItem {
  return {
    title: overrides.title ?? overrides.key,
    deliverable: '文案文档',
    description: '撰写文案',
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
    ...overrides,
    execution: overrides.execution ?? genericExec()
  }
}

function makePreview(items: PlanPreviewItem[]): PlanPreview {
  return {
    previewToken: `prev_${Math.random().toString(36).slice(2, 10)}`,
    projectId,
    prompt: '写文案',
    scope: {},
    summary: '文案计划',
    items,
    totalEstimatedCostUsd: 0,
    accountStageSnapshot: {},
    warnings: [],
    okrDraft: null,
    createdAt: new Date().toISOString()
  } as PlanPreview
}

function planDraft(overrides: Partial<PlanItemDraft> = {}): PlanItemDraft {
  return {
    key: 'copy-1',
    title: '写商品文案',
    taskType: 'content',
    agentRole: 'creative',
    accountTrackId: null,
    skuId: null,
    skills: [],
    estimatedCostUsd: 0,
    requiresHumanConfirm: false,
    execution: genericExec(),
    ...overrides
  }
}

function validationCtx(): PlanValidationContext {
  return { store, projectId, stage: 'proposal', scope: { accountIds: null, skuIds: null } }
}

function setTaskInReview(task: Task): Task {
  const dir = dataDir()
  const filePath = join(dir, 'candidate.md')
  writeFileSync(filePath, 'candidate-content')
  store.createAsset({
    projectId,
    taskId: task.id,
    kind: 'document',
    filePath,
    sha256: `sha-${task.id}`,
    verificationStatus: 'verified'
  })
  store.transitionTask({ taskId: task.id, toStatus: 'running' })
  store.transitionTask({ taskId: task.id, toStatus: 'review' })
  return store.getTask(task.id)!
}

describe('G14 统一 Runtime 解析入口（resolveRuntimeForTaskLike）', () => {
  it('主场景：角色绑定失效（local_builtin），成员「文案写手」偏好 cli_agy 时，计划校验/预检/挑任务/执行解析同源放行', async () => {
    store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'local_builtin', projectId })
    store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'local_builtin' })
    setMemberPref('cli_agy')

    const task = makeTask()
    const unified = resolveRuntimeForTaskLike(store, task)
    expect(unified.runtimeId).toBe('cli_agy')
    expect(unified.resolvedRuntimeId).toBe('cli_agy')
    expect(unified.source).toBe('member_preference')
    expect(unified.priority).toBe(3)
    expect(unified.available).toBe(true)
    expect(unified.taskRuntimeResolution?.source).toBe('member_preference')

    // resolveTaskRuntime 保持原有 5 个字段且与统一入口一致
    const execResolved = resolveTaskRuntime(store, task)
    expect(Object.keys(execResolved).sort()).toEqual(
      ['isVideoAssembly', 'resolvedHighPriorityRuntime', 'roleBinding', 'runtimeId', 'taskRuntimeResolution'].sort()
    )
    expect(execResolved.runtimeId).toBe('cli_agy')
    expect(execResolved.taskRuntimeResolution).toEqual(unified.taskRuntimeResolution)

    // 计划校验：带成员归属（ID 或名称）按成员偏好；不带成员归属仍读角色绑定 local_builtin 拦截
    const byId = validatePlanItem(validationCtx(), planDraft({ assigneeMemberId: memberId }))
    expect(byId.issues).toEqual([])
    expect(byId.item).not.toBeNull()
    const byName = validatePlanItem(validationCtx(), planDraft({ assignee: '文案写手', assigneeMemberId: null }))
    expect(byName.issues).toEqual([])
    const noMember = validatePlanItem(validationCtx(), planDraft())
    expect(noMember.issues.map((issue) => issue.code)).toContain('RUNTIME_UNAVAILABLE')

    // preflight：generic_agent 预览项带成员归属时不误报阻塞；无成员归属且角色为 local_builtin 时报阻塞
    const previewWithMember = makePreview([
      previewItem({
        key: 'p1',
        execution: genericExec(),
        ...({ assigneeMemberId: memberId } as Record<string, unknown>)
      })
    ])
    expect(computePreFlightIssues(store, previewWithMember).filter((i) => i.kind === 'runtime' && i.blocking)).toEqual([])
    const previewWithoutMember = makePreview([previewItem({ key: 'p2', execution: genericExec() })])
    const genericIssues = computePreFlightIssues(store, previewWithoutMember).filter((i) => i.kind === 'runtime' && i.blocking)
    expect(genericIssues).toHaveLength(1)
    expect(genericIssues[0]!.message).toContain('通用执行需要为角色 creative 绑定可用的 Agent')

    // 挑任务与执行端一致选择 cli_agy（cliRunnerOverride 捕获实际下发给 CLI 层的 runtimeId）
    expect(automaticRunAllowed(store, task)).toBe(true)
    expect(pickReadyTask(store, projectId)?.id).toBe(task.id)

    const cliRuntimes: string[] = []
    const runner: typeof runStructuredCli = async (request) => {
      cliRuntimes.push(request.runtimeId)
      throw new Error('G14_TEST_CAPTURED_RUNTIME')
    }
    let executorError: unknown = null
    try {
      await runTaskExecutor({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: dataDir(),
        taskId: task.id,
        cliRunnerOverride: runner
      })
    } catch (err) {
      executorError = err
    }
    expect(cliRuntimes.length).toBeGreaterThan(0)
    expect([...new Set(cliRuntimes)]).toEqual(['cli_agy'])
    if (executorError) expect(String((executorError as Error).message)).toContain('G14_TEST_CAPTURED_RUNTIME')
  }, 30000)

  it('成员偏好不可用：标记 RUNTIME_UNAVAILABLE 并保留成员偏好来源，绝不静默回退到可用角色绑定', async () => {
    store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_dsh', projectId })
    setMemberPref('cli_agy')

    const resolved = resolveRuntimeForTaskLike(store, {
      projectId,
      agentRole: 'creative',
      execution: genericExec(),
      assigneeMemberId: memberId,
      isRuntimeAvailable: (id) => id === 'cli_agy'
        ? { available: false, reason: 'agy 缺少登录授权' }
        : { available: true, reason: null }
    })
    expect(resolved.runtimeId).toBe('cli_agy')
    expect(resolved.available).toBe(false)
    expect(resolved.reasonCode).toBe('RUNTIME_UNAVAILABLE')
    expect(resolved.reason).toContain('agy 缺少登录授权')
    expect(resolved.source).toBe('member_preference')
    expect(resolved.resolvedHighPriorityRuntime?.runtimeId).toBe('cli_agy')

    // 真实默认可用性下用 local_builtin 作为不可用成员偏好（角色绑定改为可用 cli_agy）：
    // 执行端与挑任务一致拒绝 local_builtin，不回退到角色绑定 cli_agy。
    store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_agy', projectId })
    setMemberPref('local_builtin')
    const task = makeTask()
    const execResolved = resolveTaskRuntime(store, task)
    expect(execResolved.runtimeId).toBe('local_builtin')
    expect(execResolved.taskRuntimeResolution?.source).toBe('member_preference')
    expect(execResolved.taskRuntimeResolution?.available).toBe(false)
    expect(automaticRunAllowed(store, task)).toBe(false)
    expect(pickReadyTask(store, projectId)).toBeNull()

    await expect(runTaskExecutor({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: dataDir(),
      taskId: task.id
    })).rejects.toThrow(/RUNTIME_UNAVAILABLE/)
    const after = store.getTask(task.id)!
    expect(after.status).toBe('needs_you')
    expect(after.blockedReason).toContain('member_preference')
    expect(after.blockedReason).toContain('目标 Runtime local_builtin')
  }, 30000)

  it('task-executor runtimeGap 拒绝路径的错误消息保留原原因并附解析来源与目标 Runtime', async () => {
    store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'local_builtin', projectId })
    const task = makeTask({ assigneeMemberId: null, assignee: '' })
    let caught: Error | null = null
    try {
      await runTaskExecutor({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: dataDir(),
        taskId: task.id
      })
    } catch (err) {
      caught = err as Error
    }
    expect(caught).not.toBeNull()
    expect(caught!.message).toContain('没有可用的 Agent')
    expect(caught!.message).toContain('解析来源')
    expect(caught!.message).toContain('目标 Runtime local_builtin')
  }, 30000)

  it('plan-validation 的 runtimeCapabilityOptions 与 executionRuntimeGapReason 都基于统一目标 runtime', () => {
    // 只给角色绑定 cli_codex 种 workspace 观测护照；成员偏好 cli_agy 无 workspace 护照。
    store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex', projectId })
    seedVerifiedCodexObservation(store)
    setMemberPref('cli_agy')
    const execution = genericExec({ runtimeMode: 'workspace' })

    const withoutMember = validatePlanItem(validationCtx(), planDraft({ execution }))
    expect(withoutMember.issues.filter((i) => i.code === 'RUNTIME_UNAVAILABLE')).toEqual([])

    const withMember = validatePlanItem(validationCtx(), planDraft({ execution, assigneeMemberId: memberId }))
    expect(withMember.issues.some((i) => i.code === 'RUNTIME_UNAVAILABLE' && i.field === 'execution.runtimeId')).toBe(true)
  })

  it('5 级优先级不变：runSnapshot > task_explicit > member_preference > project_role；显式契约的 modelOverride 继承规则不变', () => {
    store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex', modelOverride: 'role-m', effort: 'high', projectId })
    setMemberPref('cli_agy')

    const snap: RuntimeConfigSnapshot = { runtimeId: 'cli_zcode', modelOverride: 'snap-m', effort: 'low' }
    const withSnap = resolveRuntimeForTaskLike(store, {
      projectId,
      agentRole: 'creative',
      execution: genericExec({ runtimeId: 'cli_dsh' }),
      assigneeMemberId: memberId,
      runSnapshot: snap
    })
    expect(withSnap).toMatchObject({ runtimeId: 'cli_zcode', source: 'run_session_snapshot', priority: 1 })

    const explicit = resolveRuntimeForTaskLike(store, {
      projectId,
      agentRole: 'creative',
      execution: genericExec({ runtimeId: 'cli_dsh' }),
      assigneeMemberId: memberId
    })
    expect(explicit).toMatchObject({ runtimeId: 'cli_dsh', source: 'task_explicit', priority: 2 })
    expect(explicit.taskRuntimeResolution?.modelOverride).toBeNull()

    const inherit = resolveRuntimeForTaskLike(store, {
      projectId,
      agentRole: 'creative',
      execution: genericExec({ runtimeId: 'cli_codex' }),
      assigneeMemberId: memberId
    })
    expect(inherit).toMatchObject({ runtimeId: 'cli_codex', source: 'task_explicit', priority: 2 })
    expect(inherit.taskRuntimeResolution?.modelOverride).toBe('role-m')
    expect(inherit.taskRuntimeResolution?.effort).toBe('high')

    // 新 Run 领取入口 resolveTaskRuntime 不继承旧 run 快照，仍按任务显式 cli_dsh 解析
    const task = makeTask({ execution: genericExec({ runtimeId: 'cli_dsh' }) })
    expect(resolveTaskRuntime(store, task).runtimeId).toBe('cli_dsh')

    // 成员偏好优先于项目角色绑定
    const prefOverRole = resolveRuntimeForTaskLike(store, {
      projectId, agentRole: 'creative', execution: genericExec(), assigneeMemberId: memberId
    })
    expect(prefOverRole).toMatchObject({ runtimeId: 'cli_agy', source: 'member_preference' })
  })

  it('成员归属边界：跨项目成员或他角色 assignee 不串用他人偏好；显式 manager assigneeMemberId 支持 manager 分支', () => {
    store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_dsh', projectId })
    setMemberPref('cli_agy')
    const otherProject = store.createProject({ name: '别的项目', category: 'SaaS' })
    seedPassedMemberDeliveryTest(store, 'cli_codex')
    ensureDefaultTeam(store, otherProject.id)
    const outsider = inviteTeamMember(store, {
      projectId: otherProject.id, displayName: '外人', role: 'creative', responsibility: '外部成员', runtimeId: 'cli_codex'
    }).memberId
    store.db.prepare('UPDATE team_member_runtime_prefs SET runtime_id = ? WHERE member_id = ?').run('cli_kimi', outsider)

    const crossProject = resolveRuntimeForTaskLike(store, {
      projectId,
      agentRole: 'creative',
      execution: genericExec(),
      assigneeMemberId: outsider
    })
    expect(crossProject.runtimeId).toBe('cli_dsh')
    expect(crossProject.taskRuntimeResolution?.source).toBe('project_role')

    const managerId = store.db
      .prepare("SELECT id FROM team_members WHERE project_id = ? AND kind = 'manager' LIMIT 1")
      .get(projectId) as { id: string }
    const managerResolved = resolveRuntimeForTaskLike(store, {
      projectId,
      agentRole: 'coordinator',
      execution: genericExec(),
      assigneeMemberId: managerId.id
    })
    expect(managerResolved.taskRuntimeResolution).not.toBeNull()
  })

  it('特殊规则与 resolveTaskRuntime 完全一致：video_assembly 固定 local_builtin，human/blocked 不算成员解析并回退角色绑定', () => {
    store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_dsh', projectId })
    setMemberPref('cli_agy')

    const assemblyTask = makeTask({
      execution: {
        mode: 'builtin',
        executorId: 'video_assembly',
        runtimeBindingId: null,
        skillIds: [],
        runtimeId: 'local_builtin',
        inputArtifactIds: ['clip-1'],
        expectedOutputs: [{ key: 'video', kind: 'video', required: true, acceptanceCriteria: [] }]
      } as TaskExecution
    })
    const assemblyUnified = resolveRuntimeForTaskLike(store, assemblyTask)
    const assemblyExec = resolveTaskRuntime(store, assemblyTask)
    expect(assemblyUnified).toMatchObject({ runtimeId: 'local_builtin', isVideoAssembly: true, taskRuntimeResolution: null })
    expect(assemblyExec).toMatchObject({ runtimeId: 'local_builtin', isVideoAssembly: true, taskRuntimeResolution: null })

    const humanTask = makeTask({
      execution: { mode: 'human', inputArtifactIds: [], expectedOutputs: [] } as unknown as TaskExecution
    })
    const humanUnified = resolveRuntimeForTaskLike(store, humanTask)
    expect(humanUnified.runtimeId).toBe('cli_dsh')
    expect(humanUnified.taskRuntimeResolution).toBeNull()
    expect(resolveTaskRuntime(store, humanTask)).toEqual({
      roleBinding: humanUnified.roleBinding,
      isVideoAssembly: false,
      taskRuntimeResolution: null,
      resolvedHighPriorityRuntime: null,
      runtimeId: 'cli_dsh'
    })

    const blocked = resolveRuntimeForTaskLike(store, {
      projectId,
      agentRole: 'creative',
      execution: genericExec(),
      executionContractError: '契约损坏',
      assigneeMemberId: memberId
    })
    expect(blocked.taskRuntimeResolution).toBeNull()
    expect(blocked.runtimeId).toBe('cli_dsh')
  })
})

describe('G14 各调用点迁移', () => {
  it('apply-review：复审返工按任务/成员解析 runtimeId；成员偏好 local_builtin 时拦下而不调用执行器，成员偏好 cli_agy 时不被失效角色绑定误拦', async () => {
    const { runTaskExecutor: executorSpy } = await import('../executor/task-executor')
    const mockExec = vi.mocked(executorSpy)

    // 1) 角色绑定是可用 cli_agy，但成员偏好不可用 local_builtin → 统一解析选 local_builtin → pending_manual，不启动执行器
    store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_agy', projectId })
    setMemberPref('local_builtin')
    const taskA = makeTask()
    setTaskInReview(taskA)
    const rejectedA = await applyReviewDecision(
      { store, guardrails: new GuardrailEngine(store, getToolSpec), dataDir: dataDir() },
      { taskId: taskA.id, decision: 'reject', feedback: '重做', actor: 'user', candidateArtifactId: store.getTask(taskA.id)!.targetArtifactId }
    )
    expect(rejectedA.receipt.rework).toBe('pending_manual')
    expect(rejectedA.receipt.message).toContain('local_builtin')
    expect(mockExec).not.toHaveBeenCalled()

    // 2) 角色绑定失效 local_builtin，成员偏好可用 cli_agy → 统一解析选 cli_agy 通过 executionRuntimeGapReason 进入执行器
    store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'local_builtin', projectId })
    setMemberPref('cli_agy')
    const taskB = makeTask()
    setTaskInReview(taskB)
    mockExec.mockResolvedValueOnce({
      task: store.getTask(taskB.id)!,
      run: { id: 'run_fake_g14_rework', status: 'succeeded' }
    } as never)
    const rejectedB = await applyReviewDecision(
      { store, guardrails: new GuardrailEngine(store, getToolSpec), dataDir: dataDir() },
      { taskId: taskB.id, decision: 'reject', feedback: '重做', actor: 'user', candidateArtifactId: store.getTask(taskB.id)!.targetArtifactId }
    )
    expect(rejectedB.receipt.rework).toBe('started')
    expect(mockExec).toHaveBeenCalledTimes(1)
  })

  it('preflight：竞品拆解检查按预览 research 项的成员偏好解析；成员偏好可用时不报「调研角色未绑模型」', () => {
    store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'local_builtin', projectId })
    seedPassedMemberDeliveryTest(store, 'cli_codex')
    const researcherId = inviteTeamMember(store, {
      projectId, displayName: '调研专员', role: 'research', responsibility: '拆解竞品', runtimeId: 'cli_codex'
    }).memberId
    store.db.prepare('UPDATE team_member_runtime_prefs SET runtime_id = ? WHERE project_id = ? AND member_id = ?')
      .run('cli_agy', projectId, researcherId)

    const researchItem = previewItem({
      key: 'r1',
      title: '竞品拆解',
      taskType: 'research',
      agentRole: 'research',
      execution: videoExecution('video_research'),
      ...({ assigneeMemberId: researcherId, assignee: '调研专员' } as Record<string, unknown>)
    })
    const issuesWithMember = computePreFlightIssues(store, makePreview([researchItem]))
    expect(issuesWithMember.some((i) => i.message.includes('计划里的竞品拆解需要模型'))).toBe(false)

    const roleOnlyResearchItem = previewItem({
      key: 'r2', title: '竞品拆解 2', taskType: 'research', agentRole: 'research', execution: videoExecution('video_research')
    })
    const issuesRoleOnly = computePreFlightIssues(store, makePreview([roleOnlyResearchItem]))
    expect(issuesRoleOnly.some((i) => i.message === '计划里的竞品拆解需要模型：请先在设置里为「调研」角色绑定可用的 Agent，否则拆解任务会停下来等你。')).toBe(true)
  })

  it('planner：workspace 探测按统一解析出的目标 runtime（任务显式 cli_codex vs 角色绑定非 codex / cli_dsh）决定是否探测', async () => {
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_dsh', projectId })
    store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_dsh', projectId })
    const dir = dataDir()

    const workspaceItem = (runtimeId: string) => ({
      key: 'w1',
      title: '工作区任务',
      deliverable: '文档',
      description: '生成文档',
      taskType: 'general',
      agentRole: 'creative',
      accountTrackId: null,
      skuId: null,
      skills: [],
      estimatedCostUsd: 0,
      requiresHumanConfirm: false,
      humanConfirmNote: null,
      dependsOnKey: null,
      execution: {
        mode: 'agent',
        executorId: 'generic_agent',
        runtimeId,
        runtimeMode: 'workspace',
        inputArtifactIds: [],
        expectedOutputs: [{ key: 'brief', kind: 'document', required: true, acceptanceCriteria: [] }]
      }
    })

    const makeRunner = (item: Record<string, unknown>): typeof runStructuredCli =>
      (async (request: { zodSchema: { parse: (v: unknown) => unknown } }) => ({
        data: request.zodSchema.parse({ summary: 's', items: [item] }),
        rawOutput: '',
        modelUsed: 'stub',
        durationMs: 1
      })) as unknown as typeof runStructuredCli

    const probePositive = vi.fn(async () => ({ ok: false, tools: ['bash'], reason: '测试隔离探测失败' }))
    await expect(previewPlanWithRuntime(
      store, [], projectId, '写文档', undefined, dir, makeRunner(workspaceItem('cli_codex')), undefined, probePositive
    )).rejects.toBeInstanceOf(PlanProposalError)
    expect(probePositive).toHaveBeenCalledTimes(2)

    // 反向：角色绑定 cli_codex，但任务显式目标 runtime 为 cli_dsh → 不对其做 Codex 探测
    store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex', projectId })
    const probeNegative = vi.fn(async () => ({ ok: true, tools: [], reason: null }))
    await expect(previewPlanWithRuntime(
      store, [], projectId, '写文档', undefined, dir, makeRunner(workspaceItem('cli_dsh')), undefined, probeNegative
    )).rejects.toBeInstanceOf(PlanProposalError)
    expect(probeNegative).not.toHaveBeenCalled()
  }, 30000)

  it('planner：native_session 适配器验证按统一解析出的目标 runtime 触发，而不是角色绑定 runtime', async () => {
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_dsh', projectId })
    store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex', projectId })
    const item = {
      key: 'n1',
      title: '原生会话任务',
      deliverable: '文档',
      description: '生成文档',
      taskType: 'general',
      agentRole: 'creative',
      accountTrackId: null,
      skuId: null,
      skills: [],
      estimatedCostUsd: 0,
      requiresHumanConfirm: false,
      humanConfirmNote: null,
      dependsOnKey: null,
      execution: {
        mode: 'agent',
        executorId: 'generic_agent',
        runtimeId: 'cli_agy',
        runtimeMode: 'inference',
        maxToolTurns: 4,
        inputArtifactIds: [],
        expectedOutputs: [{ key: 'brief', kind: 'document', required: true, acceptanceCriteria: [] }]
      }
    }
    const runner = (async (request: { zodSchema: { parse: (v: unknown) => unknown } }) => ({
      data: request.zodSchema.parse({ summary: 's', items: [item] }),
      rawOutput: '',
      modelUsed: 'stub',
      durationMs: 1
    })) as unknown as typeof runStructuredCli
    const fingerprintSpy = vi.fn((runtimeId: string) => ({
      runtime: runtimeId, adapterVersion: '1', os: 'darwin', configDigest: `cfg-${runtimeId}`
    }))
    const sessions = {
      sessionAdapterFingerprint: fingerprintSpy,
      verifyAdapter: vi.fn(async () => {
        throw new Error('G14_TEST_VERIFY_STOP')
      })
    }

    await previewPlanWithRuntime(
      store, [], projectId, '写文档', undefined, dataDir(), runner, sessions as never
    ).catch(() => undefined)

    expect(fingerprintSpy).toHaveBeenCalledWith('cli_agy')
    expect(fingerprintSpy).not.toHaveBeenCalledWith('cli_codex')
  }, 30000)
})
