import { getTeamMemberRow } from '../db/team-member-lifecycle'
/**
 * 统一计划校验（TK-Money V1.3 · INT-13）。
 *
 * Coordinator、Manager、手工创建和 Plan Patch 共用这一份业务规则；各入口只补充自己的上下文：
 * - stage：proposal（提案）/ preview（预览成卡）/ patch（计划变更）/ confirm（确认）/ pre_execute（执行前）
 * - 范围：Coordinator 传本次规划的账号、SKU 范围与可用技能；其余入口默认项目内全部活跃账号，
 *   技能目录由调用方提供（没有目录就不校验技能，生产接线必须提供）
 * - 浏览器来源只认宿主已登记、当前仍有效的结构化授权（pending / 过期 / 撤销都不算）。
 *   CEO 自由文本、网页内容、事件上下文与模型输出都不能直接成为授权；未覆盖的来源只能先成为待审批候选。
 *
 * 每个问题都带：错误码、任务键、字段路径、原因、修复建议，以及「补资源或补授权后原样重试能否通过」。
 * 所有校验都发生在写入之前——被拒绝时不会留下孤立任务、部分目标或外部调用。
 */
import type {
  AccountStage,
  AccountTrack,
  AgentRole,
  PlanPreviewItem,
  SkillMeta,
  Task,
  TaskExecution,
  TaskType,
  WorkflowTrialSummary
} from '../../shared/contracts'
import {
  CHANNEL_ROLES,
  classifyExecution,
  executionRuntimeGapReason,
  parseProposedExecution,
  videoExecution
} from '../../shared/execution'
import { isValidArtifactPort, normalizePlanArtifactBindings, orderedPlanArtifactBindings, type PlanArtifactBindings } from '../../shared/artifact-bindings'
import { WORKFLOW_KIT_EXECUTOR_ID } from '../../shared/execution-contract'
import { channelRoleForPlatform, getPlatformProfile } from '../../shared/platform-registry'
import { isWarmupSkuExternalPromotion } from '../../shared/warmup-policy'
import { resolveSkillApplicability } from '../../shared/skill-applicability'
import { INPUT_ERROR_CODES, TEXT_INPUT_KINDS, preflightArtifactInputs } from '../executor/artifact-input'
import { EXECUTOR_ENTRY_TOOLS, getToolSpec, listBuiltinTools } from '../tools/tool-registry'
import { browserSourceOriginsAuthorizedFor } from '../db/browser-source-authorizations'
import { hostRuntimeAdapterCapabilityOptions } from '../db/runtime-adapter-observations'
import { selectHostExecutionRuntimeMode } from '../../shared/execution-routing'
import { resolveRuntimeForTaskLike } from '../members/task-runtime'
import { hostNativeSessionPolicy } from './host-native-session-policy'
import { WORKFLOW_KIT_PLANNING_ENV, workflowKitPolicy } from './workflow-kit-policy'
import { checkWorkflowPlanItem, outputKindFor, WORKFLOW_PLAN_ISSUE_CODES } from '../executor/workflow-kit-service'
import { builtinKitCatalog } from '../kits'
import type { AdeStore } from '../db/store'

export { browserOriginsInRequest } from '../../shared/browser-source-authorization'

export type PlanValidationStage = 'proposal' | 'preview' | 'patch' | 'confirm' | 'pre_execute'

export const PLAN_ISSUE_CODES = {
  PLAN_PROPOSAL_INVALID: 'PLAN_PROPOSAL_INVALID',
  EMPTY_PLAN: 'EMPTY_PLAN',
  INVALID_DEPENDENCY_GRAPH: 'INVALID_DEPENDENCY_GRAPH',
  ACCOUNT_OUT_OF_SCOPE: 'ACCOUNT_OUT_OF_SCOPE',
  SKU_OUT_OF_SCOPE: 'SKU_OUT_OF_SCOPE',
  WARMUP_SKU: 'WARMUP_SKU',
  PRODUCT_ATTACHMENT_UNAVAILABLE: 'PRODUCT_ATTACHMENT_UNAVAILABLE',
  SKILL_UNAVAILABLE: 'SKILL_UNAVAILABLE',
  CHANNEL_ROLE_MISMATCH: 'CHANNEL_ROLE_MISMATCH',
  PUBLISH_ACCOUNT_REQUIRED: 'PUBLISH_ACCOUNT_REQUIRED',
  PUBLISH_UNAVAILABLE: 'PUBLISH_UNAVAILABLE',
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  EXECUTION_REQUIRED: 'EXECUTION_REQUIRED',
  EXECUTION_CONTRACT_INVALID: 'EXECUTION_CONTRACT_INVALID',
  BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER: 'BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER',
  BROWSER_INTERACTION_TEST_NOT_ENABLED: 'BROWSER_INTERACTION_TEST_NOT_ENABLED',
  HUMAN_CHANNEL_REQUIRED: 'HUMAN_CHANNEL_REQUIRED',
  EXECUTION_UNSUPPORTED: 'EXECUTION_UNSUPPORTED',
  PUBLISH_OUTPUT_UNSUPPORTED: 'PUBLISH_OUTPUT_UNSUPPORTED',
  HUMAN_EXECUTION_INVALID: 'HUMAN_EXECUTION_INVALID',
  EXECUTOR_ROLE_NOT_AUTHORIZED: 'EXECUTOR_ROLE_NOT_AUTHORIZED',
  RUNTIME_UNAVAILABLE: 'RUNTIME_UNAVAILABLE',
  PLATFORM_OUTPUT_UNSUPPORTED: 'PLATFORM_OUTPUT_UNSUPPORTED',
  OUTPUT_COMBINATION_UNSUPPORTED: 'OUTPUT_COMBINATION_UNSUPPORTED',
  INPUTS_UNSUPPORTED_BY_EXECUTOR: 'INPUTS_UNSUPPORTED_BY_EXECUTOR',
  ARTIFACT_BINDING_INVALID: 'ARTIFACT_BINDING_INVALID',
  OUTPUT_KEY_DUPLICATE: 'OUTPUT_KEY_DUPLICATE',
  CAPABILITY_UNREGISTERED: 'CAPABILITY_UNREGISTERED',
  // 工作流 Kit 任务（05D D1）：开关关闭、目录找不到、绑定与输出不匹配
  ...WORKFLOW_PLAN_ISSUE_CODES
} as const

/**
 * 补资源或补授权后，同一份提案原样重试就能通过的问题——不需要模型重新提案。
 * 其余问题都要求修改提案（换执行器、改角色、补 execution 等）。
 */
export const USER_FIXABLE_ISSUE_CODES: ReadonlySet<string> = new Set([
  PLAN_ISSUE_CODES.SKILL_UNAVAILABLE,
  PLAN_ISSUE_CODES.RUNTIME_UNAVAILABLE,
  PLAN_ISSUE_CODES.BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER,
  INPUT_ERROR_CODES.notAccepted,
  INPUT_ERROR_CODES.fileUnreadable,
  'WORKSPACE_TOOL_ISOLATION_UNAVAILABLE',
  // 打开宿主开关后，同一份提案原样重试就能通过
  PLAN_ISSUE_CODES.WORKFLOW_KIT_DISABLED
])

/** 不处于活跃阶段、不能承接新任务的账号阶段。 */
const INACTIVE_ACCOUNT_STAGES: ReadonlySet<AccountStage> = new Set(['setup', 'paused'])

export interface PlanIssue {
  code: string
  severity: 'block'
  /** 字段路径，例如 accountTrackId、execution.browserResearch、expectedOutputs.1.format */
  field: string
  taskKey?: string
  reason: string
  /** 给模型或用户的修复建议 */
  resolution: string
  /** 补资源或补授权后，同一份提案原样重试是否可能通过 */
  retryable: boolean
}

export interface PlanValidationScope {
  /** 允许引用的账号；null 表示项目内全部账号（仍须属于本项目且处于活跃阶段）。 */
  accountIds: ReadonlySet<string> | null
  /** 允许引用的 SKU；null 表示项目内全部 SKU。 */
  skuIds: ReadonlySet<string> | null
  /** 已加载的技能目录；undefined 表示本次没有目录，不校验技能范围。 */
  skills?: readonly SkillMeta[]
}

export interface PlanValidationContext {
  store: AdeStore
  projectId: string
  stage: PlanValidationStage
  scope: PlanValidationScope
  /** A1 初始计划/预览/确认：允许识别 from=task 图边；直接创建与执行入口保持禁用。 */
  allowTaskBindings?: boolean
  /** 测试可注入的当前时间，用于核对授权期限。 */
  now?: Date
}

/** 模型或人工提交的一项任务；execution 是尚未经宿主认可的原始值。 */
export interface PlanItemDraft {
  key: string
  title: string
  taskType: TaskType
  agentRole: AgentRole
  accountTrackId: string | null
  skuId: string | null
  skills: string[]
  estimatedCostUsd: number
  requiresHumanConfirm: boolean
  assigneeMemberId?: string | null
  assignee?: string | null
  execution?: unknown
  artifactBindings?: unknown
  requiredCapabilities?: string[]
}

/** 通过校验后的任务：账号 / SKU 归属与展示信息、执行契约都由宿主重算。 */
export interface NormalizedPlanItem {
  assigneeMemberId?: string
  key: string
  title: string
  taskType: TaskType
  agentRole: AgentRole
  accountTrackId: string | null
  accountName: string | null
  accountStage: AccountStage | null
  skuId: string | null
  skuCode: string | null
  skills: string[]
  estimatedCostUsd: number
  requiresHumanConfirm: boolean
  execution: TaskExecution
  /** 普通任务按端口声明的上游产物绑定（D5 A2）；确认时再解析为真实任务 ID。 */
  artifactBindings?: PlanArtifactBindings
  /** 工作流 Kit 任务的静态试算；由宿主计算，只有契约与目录核对都通过时才有值。 */
  workflowTrial?: WorkflowTrialSummary
}

export interface PlanItemValidation {
  issues: PlanIssue[]
  /** 没有任何问题时才有值 */
  item: NormalizedPlanItem | null
}

/** 把问题列表拼成一行说明：任务「键」[错误码] · 字段路径：原因 → 修复建议。 */
export function formatPlanIssues(issues: readonly Pick<PlanIssue, 'code' | 'taskKey' | 'field' | 'reason' | 'resolution'>[], limit = 5): string {
  return issues
    .slice(0, limit)
    .map(({ code, taskKey, field, reason, resolution }) =>
      `${taskKey ? `任务「${taskKey}」` : '计划'}[${code}] · ${field}：${reason} → ${resolution}`)
    .join('；')
}

function registeredCapabilityIds(): ReadonlySet<string> {
  const ids = new Set<string>(listBuiltinTools().map((tool) => tool.name))
  for (const executorId of Object.keys(EXECUTOR_ENTRY_TOOLS)) ids.add(executorId)
  return ids
}

/** 任务里声明的 requiredCapabilities 必须是已登记的执行器或工具；未登记的按字段拒绝。 */
export function unregisteredCapabilityReason(capabilityId: string): string | null {
  if (registeredCapabilityIds().has(capabilityId)) return null
  return `能力「${capabilityId}」未登记，宿主没有对应的执行器或工具`
}

/**
 * 校验一项任务提案：归属与范围、阶段与平台能力、技能、渠道角色、发布审批、执行契约、
 * 输入与输出。任何一条不满足都拒绝整项，不会替模型改写成别的执行方式。
 */
export function validatePlanItem(ctx: PlanValidationContext, draft: PlanItemDraft): PlanItemValidation {
  const { store, projectId, scope } = ctx
  const issues: PlanIssue[] = []
  const key = draft.key?.trim() ?? ''
  const add = (code: string, field: string, reason: string, resolution: string): void => {
    issues.push({
      code,
      severity: 'block',
      field,
      ...(key ? { taskKey: key } : {}),
      reason,
      resolution,
      retryable: USER_FIXABLE_ISSUE_CODES.has(code)
    })
  }

  const title = (draft.title ?? '').trim()
  if (!key) add(PLAN_ISSUE_CODES.PLAN_PROPOSAL_INVALID, 'key', '任务缺少唯一 key', '为每项任务提供计划内唯一的 key。')
  if (!title) add(PLAN_ISSUE_CODES.PLAN_PROPOSAL_INVALID, 'title', '任务标题不能为空', '写明任务标题。')
  if (!Number.isFinite(draft.estimatedCostUsd) || draft.estimatedCostUsd < 0) {
    add(PLAN_ISSUE_CODES.PLAN_PROPOSAL_INVALID, 'estimatedCostUsd', '预估费用必须是非负有限数字', '填写 0 或正数的美金预估费用。')
  }

  const agentRole = draft.agentRole
  const memberId = draft.assigneeMemberId?.trim()
  if (draft.assigneeMemberId != null) {
    const member = memberId && getTeamMemberRow(store, projectId, memberId)
    if (!member || member.status !== 'active' || (member.kind !== 'agent' && member.kind !== 'manager')) {
      add(PLAN_ISSUE_CODES.PLAN_PROPOSAL_INVALID, 'assigneeMemberId', '指定成员不可用或不属于本项目', '选择本项目的活跃 Agent。')
      return { issues, item: null }
    }
  }
  const isPublishTask = draft.taskType === 'publish'
  const accountRow = draft.accountTrackId ? store.getAccountTrack(draft.accountTrackId) : null
  const account =
    accountRow && accountRow.projectId === projectId && !INACTIVE_ACCOUNT_STAGES.has(accountRow.stage) &&
      (scope.accountIds === null || scope.accountIds.has(accountRow.id))
      ? accountRow
      : null
  if (draft.accountTrackId !== null && !account) {
    add(PLAN_ISSUE_CODES.ACCOUNT_OUT_OF_SCOPE, 'accountTrackId', '账号超出所选范围或非活跃',
      '使用允许的活跃账号；不需要账号的任务可填 null。')
  }
  const skuRow = draft.skuId ? store.getSku(draft.skuId) : null
  const sku = skuRow && skuRow.projectId === projectId && (scope.skuIds === null || scope.skuIds.has(skuRow.id))
    ? skuRow
    : null
  if (draft.skuId !== null && !sku) {
    add(PLAN_ISSUE_CODES.SKU_OUT_OF_SCOPE, 'skuId', 'SKU 超出所选范围',
      '选择允许的 SKU，或为无需商品的任务填 null。')
  }
  if (sku && account && isPublishTask &&
      (!account.capabilities.canAttachProduct || !getPlatformProfile(account.platform)?.supportsProductAttachment)) {
    add(PLAN_ISSUE_CODES.PRODUCT_ATTACHMENT_UNAVAILABLE, 'skuId', '账号或平台未开放商品绑定',
      '选择有权限的目标账号，或提交无需商品绑定的发布任务。')
  }
  if (scope.skills) {
    const skillById = new Map(scope.skills.map((skill) => [skill.id, skill]))
    for (const id of draft.skills ?? []) {
      const skill = skillById.get(id)
      // SK-02：与 Worker 共用同一解析。无账号可参考公开平台指南；有账号才校验平台/阶段范围。
      // 技能的适用性只说明方法是否适合，绝不授予账号访问、发布或花费权限。
      if (!skill) {
        add(PLAN_ISSUE_CODES.SKILL_UNAVAILABLE, 'skills',
          `技能「${id}」未在可用范围内：提供的技能目录中没有该 id`,
          '可从当前提供的技能索引中改选，或提交不依赖该技能的任务。')
        continue
      }
      const applicability = resolveSkillApplicability(skill, account)
      if (!applicability.applicable) {
        add(PLAN_ISSUE_CODES.SKILL_UNAVAILABLE, 'skills',
          `技能「${id}」未在可用范围内：${applicability.reason ?? '适用性校验未通过'}`,
          '可从当前提供的技能索引中改选，或提交不依赖该技能的任务。')
      }
    }
  }
  for (const capabilityId of draft.requiredCapabilities ?? []) {
    const reason = unregisteredCapabilityReason(capabilityId)
    if (reason) {
      add(PLAN_ISSUE_CODES.CAPABILITY_UNREGISTERED, 'requiredCapabilities', reason,
        '只声明已登记的执行器或工具；没有对应能力时改用人工任务或调整交付。')
    }
  }
  if (account && (isPublishTask || CHANNEL_ROLES.has(agentRole)) && agentRole !== channelRoleForPlatform(account.platform)) {
    add(PLAN_ISSUE_CODES.CHANNEL_ROLE_MISMATCH, 'agentRole', '渠道角色与账号平台不一致',
      `使用账号平台对应的角色 ${channelRoleForPlatform(account.platform)}。`)
  }
  if (isPublishTask && draft.accountTrackId === null) {
    add(PLAN_ISSUE_CODES.PUBLISH_ACCOUNT_REQUIRED, 'accountTrackId', '发布任务缺少目标账号', '选择授权范围内的活跃账号。')
  }
  if (isPublishTask && account && (!account.capabilities.canPublish || !getPlatformProfile(account.platform)?.opened)) {
    add(PLAN_ISSUE_CODES.PUBLISH_UNAVAILABLE, 'accountTrackId', '目标账号或平台当前未开放发布',
      '选择具备发布能力的目标账号，或将任务调整为仅准备交付。')
  }
  if (isPublishTask && !draft.requiresHumanConfirm) {
    add(PLAN_ISSUE_CODES.APPROVAL_REQUIRED, 'requiresHumanConfirm', '发布任务必须经过人工确认', '将该字段设为 true。')
  }

  if (draft.execution == null) {
    add(PLAN_ISSUE_CODES.EXECUTION_REQUIRED, 'execution', '新任务缺少执行契约',
      '明确选择执行方式和预期交付；交由人工处理的任务选择 human。')
    return { issues, item: null }
  }
  const parsed = parseProposedExecution(
    draft.execution,
    { skillIds: draft.skills ?? [] },
    { allowTaskBindings: ctx.allowTaskBindings === true }
  )
  if ('error' in parsed) {
    for (const contractIssue of parsed.issues) {
      add(PLAN_ISSUE_CODES.EXECUTION_CONTRACT_INVALID,
        contractIssue.path === '' ? 'execution' : `execution.${contractIssue.path}`,
        contractIssue.reason,
        '按 execution 的字段说明修正：只使用已登记的执行器、Runtime、输出种类与格式，不写契约外的字段。')
    }
    return { issues, item: null }
  }
  const runtimeResolution = resolveRuntimeForTaskLike(store, {
    projectId,
    agentRole,
    execution: parsed.execution,
    assigneeMemberId: draft.assigneeMemberId,
    assignee: draft.assignee
  })
  const targetRuntimeId = runtimeResolution.runtimeId
  const runtimeCapabilityOptions = hostRuntimeAdapterCapabilityOptions(store, targetRuntimeId)
  const hostPolicy = hostNativeSessionPolicy()
  const selection = selectHostExecutionRuntimeMode({
    execution: parsed.execution,
    runtimeId: targetRuntimeId,
    capabilityOptions: runtimeCapabilityOptions,
    policy: hostPolicy.selection,
    allowPaidAutomation: hostPolicy.allowPaidAutomation,
    estimatedCostUsd: Number.isFinite(draft.estimatedCostUsd) ? draft.estimatedCostUsd : 0
  })
  const execution = selection.execution ?? parsed.execution
  if (
    hostPolicy.selection !== 'off' &&
    selection.required &&
    !selection.selected &&
    execution.runtimeMode !== 'workspace'
  ) {
    add(PLAN_ISSUE_CODES.RUNTIME_UNAVAILABLE, 'execution.runtimeMode',
      selection.reason ?? '任务需要宿主已验证的 native_session 能力',
      '为该角色绑定并通过宿主核验 native_session 的 Runtime，或改用受控工作区/推理方案。')
  }

  // HC-03：warmup 账号可以读取商品资料、做内部研究或离线草稿；只有对外推广/挂车
  // （publish、渠道角色、视频/内容包产出等）引用 SKU 才被拒。实际发布/挂车仍由下文
  // 平台能力、发布审批与运行时 attach_product 护栏逐层拦截。
  if (sku && account?.stage === 'warmup' && isWarmupSkuExternalPromotion({
    taskType: draft.taskType,
    agentRole,
    execution
  })) {
    add(PLAN_ISSUE_CODES.WARMUP_SKU, 'skuId', 'warmup 阶段不允许对外推广或挂车任务引用 SKU',
      '把该项改为内部研究、商品资料读取或离线草稿任务，或为无需对外推广的任务解除 SKU 绑定。')
  }

  if (execution.browserResearch) {
    if (execution.browserResearch.allowInteractionTest === true) {
      if (process.env.ADE_BROWSER_RESEARCH_ALLOW_PRIVATE !== '1') {
        add(PLAN_ISSUE_CODES.BROWSER_INTERACTION_TEST_NOT_ENABLED, 'execution.browserResearch.allowInteractionTest',
          '本地浏览器交互测试未由宿主显式启用（需要 ADE_BROWSER_RESEARCH_ALLOW_PRIVATE=1）',
          '这是宿主级隔离测试开关，不能让模型或计划自行开启；关闭该测试任务，或由宿主在自有机上显式开启后重试。')
      }
    } else {
      // 结构化授权是唯一授权依据：pending 候选、CEO 原文里的网址与网页内容都不算。
      const authorizedOrigins = browserSourceOriginsAuthorizedFor(store, projectId, { now: ctx.now })
      for (const origin of execution.browserResearch.allowedOrigins) {
        if (!authorizedOrigins.has(origin)) {
          add(PLAN_ISSUE_CODES.BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER, 'execution.browserResearch',
            `浏览器研究来源 ${origin} 没有当前项目内有效的结构化授权（待审批、已过期、已撤销或不属于当前任务）`,
            '请由 CEO 在项目设置 → 浏览器来源授权中明确批准该来源候选（待审批候选不算授权），或改用有效授权内的来源；模型、网页内容和自由文本不能自行授权。')
        }
      }
    }
  }
  // 工作流 Kit 任务（05D D1）：宿主开关关闭时一律拒绝，不改写成其他执行方式；
  // 打开后按目录核对 Kit、绑定与输出；无任务输入的合法项才生成静态试算并盖在任务项上。
  let workflowTrial: WorkflowTrialSummary | undefined
  const hasTaskBindings = Object.values(execution.workflow?.bindings ?? {}).some((binding) => binding.from === 'task')
  if (execution.executorId === WORKFLOW_KIT_EXECUTOR_ID || execution.workflow) {
    if (!workflowKitPolicy().planning) {
      add(PLAN_ISSUE_CODES.WORKFLOW_KIT_DISABLED, 'execution.executorId',
        `工作流 Kit 规划未启用（宿主开关 ${WORKFLOW_KIT_PLANNING_ENV}=1 才打开）；宿主不会把工作流任务改写成其他执行方式`,
        '按普通任务重新提案（agent、builtin 或 human），并说明这个 Kit 当前不可用')
    } else {
      const checked = checkWorkflowPlanItem({ store, projectId, execution })
      for (const issue of checked.issues) add(issue.code, issue.field, issue.reason, issue.resolution)
      // A1 不生成无法解析任务输入的试算回执；Kit、端口与输出检查仍走上面的既有工作流校验。
      workflowTrial = hasTaskBindings ? undefined : (checked.trial ?? undefined)
    }
  }

  const parsedBindings = normalizePlanArtifactBindings(draft.artifactBindings)
  for (const issue of parsedBindings.issues) {
    add(PLAN_ISSUE_CODES.ARTIFACT_BINDING_INVALID, issue.path, issue.reason,
      '按 { 端口名: { from: "task", taskKey, outputKey } } 声明普通任务输入端口；工作流任务使用 execution.workflow.bindings。')
  }
  const artifactBindings = parsedBindings.value
  if (artifactBindings && Object.keys(artifactBindings).length > 0) {
    if (execution.executorId === WORKFLOW_KIT_EXECUTOR_ID) {
      add(PLAN_ISSUE_CODES.ARTIFACT_BINDING_INVALID, 'artifactBindings',
        '工作流任务（executorId=workflow_kit）使用 execution.workflow.bindings，不能再声明 artifactBindings',
        '把端口绑定写入 execution.workflow.bindings，并删除 artifactBindings。')
    } else if (execution.executorId !== 'generic_agent' && execution.executorId !== 'video_assembly') {
      add(PLAN_ISSUE_CODES.INPUTS_UNSUPPORTED_BY_EXECUTOR, 'artifactBindings',
        `执行器 ${execution.executorId ?? '未指定'} 没有声明多输入产物交接能力`,
        '改用支持多输入的 generic_agent 或 video_assembly，或把这部分拆成独立任务。')
    }
    if (execution.inputArtifactIds.length > 0) {
      add(PLAN_ISSUE_CODES.ARTIFACT_BINDING_INVALID, 'artifactBindings',
        'artifactBindings 与 execution.inputArtifactIds 不能同时声明，避免同一任务出现两个可独立编辑的输入来源',
        '删除 inputArtifactIds，只保留按端口声明的 artifactBindings。')
    }
  }

  const planExecutionForDispatch = artifactBindings && Object.keys(artifactBindings).length > 0
    ? {
        ...execution,
        artifactBindings: orderedPlanArtifactBindings(artifactBindings).map(({ port, binding }) => ({
          port,
          upstreamTaskId: binding.taskKey,
          outputKey: binding.outputKey,
          expectedKind: execution.executorId === 'video_assembly' ? ('video' as const) : ('document' as const)
        }))
      }
    : execution
  const dispatch = classifyExecution({ execution: planExecutionForDispatch, executionContractError: null, agentRole })
  if ((isPublishTask || CHANNEL_ROLES.has(agentRole)) && execution.mode !== 'human') {
    add(PLAN_ISSUE_CODES.HUMAN_CHANNEL_REQUIRED, 'execution.mode', '渠道与发布任务需要人工执行', '将执行方式设为 human。')
  }
  if (dispatch.kind === 'blocked') {
    const planningOnlyTaskHandoff = ctx.allowTaskBindings === true && hasTaskBindings && dispatch.reason.includes('from=task')
    if (!planningOnlyTaskHandoff) {
      add(PLAN_ISSUE_CODES.EXECUTION_UNSUPPORTED, 'execution', dispatch.reason,
        '选择支持该交付的执行器，或把不同交付拆成独立任务。')
    }
  } else if (dispatch.kind === 'human') {
    if (isPublishTask && execution.expectedOutputs.length > 0) {
      add(PLAN_ISSUE_CODES.PUBLISH_OUTPUT_UNSUPPORTED, 'execution.expectedOutputs', '发布回执通过发布登记验收',
        '提交空输出列表，人工发布后再登记回执。')
    }
    if (execution.executorId || execution.runtimeId) {
      add(PLAN_ISSUE_CODES.HUMAN_EXECUTION_INVALID, 'execution', '人工任务不能同时指定自动执行器或 Runtime',
        '将 executorId 和 runtimeId 设为 null。')
    }
  } else if (dispatch.kind === 'run') {
    const tool = getToolSpec(EXECUTOR_ENTRY_TOOLS[dispatch.executorId])
    if (tool?.status !== 'implemented' || !tool.allowedRoles.includes(agentRole)) {
      add(PLAN_ISSUE_CODES.EXECUTOR_ROLE_NOT_AUTHORIZED, 'execution.executorId', '任务角色没有调用该执行能力的授权',
        '选择当前角色已获授权的能力，或提交符合工具授权的分工。')
    }
    const runtimeGap = executionRuntimeGapReason(
      { execution, executionContractError: null, agentRole },
      targetRuntimeId,
      runtimeCapabilityOptions
    )
    if (runtimeGap) add(PLAN_ISSUE_CODES.RUNTIME_UNAVAILABLE, 'execution.runtimeId', runtimeGap,
      '为该角色绑定可用的 Runtime，或提交人工执行方案。')
    const outputs = execution.expectedOutputs
    if (account && dispatch.executorId === 'generic_agent' &&
        outputs.some(({ kind, required }) => required && kind === 'content_package') &&
        !getPlatformProfile(account.platform)?.contentTypes.includes('text')) {
      add(PLAN_ISSUE_CODES.PLATFORM_OUTPUT_UNSUPPORTED, 'execution.expectedOutputs', '平台不接受纯文本内容包',
        '提交符合平台媒体能力的交付，或将任务规划为不发布的文档。')
    }
    if (!outputs.some(({ required }) => required) || outputs.some(({ key: outputKey }) => !/^[a-zA-Z0-9_-]+$/.test(outputKey))) {
      add(PLAN_ISSUE_CODES.OUTPUT_COMBINATION_UNSUPPORTED, 'execution.expectedOutputs', '自动执行需要至少一项带有效 key 的必需产物',
        '声明必需交付，并用 ASCII 字母、数字、下划线或短横线命名输出键。')
    } else if (
      dispatch.executorId !== 'generic_agent' && dispatch.executorId !== 'video_assembly' && dispatch.executorId !== 'govuk_source_capture' &&
      dispatch.executorId !== WORKFLOW_KIT_EXECUTOR_ID
    ) {
      const [supported] = videoExecution(dispatch.executorId).expectedOutputs
      const [output] = outputs
      if (outputs.length !== 1 || output.kind !== supported.kind || output.key !== supported.key) {
        add(PLAN_ISSUE_CODES.OUTPUT_COMBINATION_UNSUPPORTED, 'execution.expectedOutputs', '应用专用执行器的固定交付契约',
          `仅声明输出 ${supported.key}，类型为 ${supported.kind}。`)
      }
    }
  }

  // 工作流任务的输入产物由宿主按 asset 绑定派生（与绑定不一致的列表已在契约层拒绝）
  if (execution.inputArtifactIds.length > 0 &&
      dispatch.kind !== 'workflow' &&
      !(dispatch.kind === 'run' && (dispatch.executorId === 'generic_agent' || dispatch.executorId === 'video_assembly'))) {
    add(PLAN_ISSUE_CODES.INPUTS_UNSUPPORTED_BY_EXECUTOR, 'execution.inputArtifactIds',
      '只有 generic_agent 和 video_assembly 执行器接受声明输入',
      '移除 inputArtifactIds，或改用 generic_agent 执行器。')
  }
  // 与执行器同一套 preflight：验收状态、类型、可读性、重复与数量 / 大小上限，附可修复的说明。
  // 绑定输入此时只有计划 key 还没有已签收资产，由 validateArtifactTaskBindings 核对输出键/类型，
  // 确认和真实执行阶段再按解析后的确切资产做完整 preflight。
  const hasPlanArtifactBindings = artifactBindings !== undefined && Object.keys(artifactBindings).length > 0
  if (!hasPlanArtifactBindings) {
    const inputPreflight = preflightArtifactInputs(store, { projectId }, execution)
    for (const inputIssue of inputPreflight.issues) {
      add(inputIssue.code, 'execution.inputArtifactIds', inputIssue.reason,
        inputIssue.remediation ?? '仅引用当前项目中已验收的文本类产物，并遵守输入数量与大小上限。')
    }
  }
  if (execution.expectedOutputs.length > 1 &&
      new Set(execution.expectedOutputs.map(({ key: outputKey }) => outputKey)).size !== execution.expectedOutputs.length) {
    add(PLAN_ISSUE_CODES.OUTPUT_KEY_DUPLICATE, 'execution.expectedOutputs', '输出键重复', '为各输出使用不同的 key。')
  }

  if (issues.length > 0) return { issues, item: null }
  return {
    issues,
    item: {
      ...(memberId ? { assigneeMemberId: memberId } : {}),
      key,
      title,
      taskType: draft.taskType,
      agentRole,
      accountTrackId: account?.id ?? null,
      accountName: account?.name ?? null,
      accountStage: account?.stage ?? null,
      skuId: sku?.id ?? null,
      skuCode: sku?.code ?? null,
      skills: [...new Set(draft.skills ?? [])],
      estimatedCostUsd: Math.round(Math.max(0, draft.estimatedCostUsd) * 100) / 100,
      requiresHumanConfirm: draft.requiresHumanConfirm,
      execution,
      ...(artifactBindings && Object.keys(artifactBindings).length > 0 ? { artifactBindings } : {}),
      ...(workflowTrial ? { workflowTrial } : {})
    }
  }
}

export type WorkflowDependencyPlanItem = Pick<
  PlanPreviewItem,
  'key' | 'title' | 'dependsOnKey' | 'dependsOnKeys' | 'execution' | 'artifactBindings'
>

/** D5 A2：普通任务 artifactBindings 的来源、输出键与类型兼容校验（与执行器输入能力同口径）。 */
export function validateArtifactTaskBindings(
  items: readonly Pick<PlanPreviewItem, 'key' | 'title' | 'execution' | 'artifactBindings'>[]
): PlanIssue[] {
  const issues: PlanIssue[] = []
  const byKey = new Map(items.map((item) => [item.key.trim(), item]))
  for (const item of items) {
    if (!item.artifactBindings) continue
    const taskKey = item.key.trim()
    const executorId = item.execution?.executorId
    if (executorId === WORKFLOW_KIT_EXECUTOR_ID) {
      issues.push({
        code: PLAN_ISSUE_CODES.ARTIFACT_BINDING_INVALID,
        severity: 'block',
        field: 'artifactBindings',
        taskKey,
        reason: '工作流任务使用 execution.workflow.bindings，不能再声明 artifactBindings',
        resolution: '把端口绑定写入 execution.workflow.bindings，并删除 artifactBindings。',
        retryable: false
      })
      continue
    }
    if (executorId !== 'generic_agent' && executorId !== 'video_assembly') {
      issues.push({
        code: PLAN_ISSUE_CODES.INPUTS_UNSUPPORTED_BY_EXECUTOR,
        severity: 'block',
        field: 'artifactBindings',
        taskKey,
        reason: `执行器 ${executorId ?? '未指定'} 没有声明多输入产物交接能力`,
        resolution: '改用支持多输入的 generic_agent 或 video_assembly，或拆分任务。',
        retryable: false
      })
      continue
    }
    if ((item.execution?.inputArtifactIds?.length ?? 0) > 0) {
      issues.push({
        code: PLAN_ISSUE_CODES.ARTIFACT_BINDING_INVALID,
        severity: 'block',
        field: 'artifactBindings',
        taskKey,
        reason: 'artifactBindings 与 execution.inputArtifactIds 不能同时存在，避免两个可独立编辑的输入来源',
        resolution: '移除 inputArtifactIds，只保留按端口声明的 artifactBindings。',
        retryable: false
      })
    }
    const entries = orderedPlanArtifactBindings(item.artifactBindings)
    if (executorId === 'video_assembly' && (entries.length < 1 || entries.length > 5)) {
      issues.push({
        code: PLAN_ISSUE_CODES.ARTIFACT_BINDING_INVALID,
        severity: 'block',
        field: 'artifactBindings',
        taskKey,
        reason: `本地视频拼接需要 1–5 个视频输入端口，当前 ${entries.length} 个`,
        resolution: '按播放顺序声明 1–5 个视频输入端口。',
        retryable: false
      })
    }
    const allowedKinds: ReadonlySet<string> = executorId === 'video_assembly'
      ? new Set(['video'])
      : TEXT_INPUT_KINDS
    for (const { port, binding } of entries) {
      const path = `artifactBindings.${port}`
      if (!isValidArtifactPort(port)) {
        issues.push({
          code: PLAN_ISSUE_CODES.ARTIFACT_BINDING_INVALID,
          severity: 'block',
          field: path,
          taskKey,
          reason: '输入端口名不合法',
          resolution: '端口名以字母开头，只能包含字母、数字、下划线或短横线（最多 64 个字符）。',
          retryable: false
        })
        continue
      }
      const upstream = byKey.get(binding.taskKey)
      if (!upstream) {
        issues.push({
          code: PLAN_ISSUE_CODES.INVALID_DEPENDENCY_GRAPH,
          severity: 'block',
          field: `${path}.taskKey`,
          taskKey,
          reason: `输入端口「${port}」引用的上游任务「${binding.taskKey}」不在计划中`,
          resolution: '只绑定同一计划内已声明的任务 key。',
          retryable: false
        })
        continue
      }
      const output = upstream.execution?.expectedOutputs.find((candidate) => candidate.key === binding.outputKey)
      if (!output) {
        issues.push({
          code: PLAN_ISSUE_CODES.ARTIFACT_BINDING_INVALID,
          severity: 'block',
          field: `${path}.outputKey`,
          taskKey,
          reason: `上游任务「${binding.taskKey}」没有声明输出「${binding.outputKey}」`,
          resolution: '绑定上游 execution.expectedOutputs 中已声明的输出键。',
          retryable: false
        })
        continue
      }
      if (!allowedKinds.has(output.kind)) {
        issues.push({
          code: PLAN_ISSUE_CODES.ARTIFACT_BINDING_INVALID,
          severity: 'block',
          field: `${path}.outputKey`,
          taskKey,
          reason: `输入端口「${port}」类型不兼容：执行器 ${executorId} 不接受 ${output.kind} 输出「${binding.outputKey}」`,
          resolution: executorId === 'video_assembly'
            ? '视频拼接只接受视频类上游输出。'
            : '通用任务只接受文档、文本、结构化数据或内容包类型输出。',
          retryable: false
        })
      }
    }
  }
  return issues
}

/** A1 只核对计划期可判定的任务绑定；实际输入快照、文件交接与执行仍属于 A2。 */
export function validateWorkflowTaskBindings(items: readonly WorkflowDependencyPlanItem[]): PlanIssue[] {
  const issues: PlanIssue[] = []
  const byKey = new Map(items.map((item) => [item.key.trim(), item]))
  for (const item of items) {
    const workflow = item.execution?.workflow
    if (!workflow || workflow.method.source !== 'kit') continue
    const lookup = builtinKitCatalog().lookup(workflow.method.kitId, workflow.method.version)
    if (lookup.status !== 'ok') continue
    for (const [port, binding] of Object.entries(workflow.bindings)) {
      if (binding.from !== 'task') continue
      const taskKey = item.key.trim()
      const field = `execution.workflow.bindings.${port}.outputKey`
      const upstream = byKey.get(binding.taskKey.trim())
      if (!upstream) continue
      const output = upstream.execution?.expectedOutputs.find((candidate) => candidate.key === binding.outputKey.trim())
      if (!output) {
        issues.push({
          code: WORKFLOW_PLAN_ISSUE_CODES.WORKFLOW_BINDING_INVALID,
          severity: 'block',
          field,
          taskKey,
          reason: `上游任务「${binding.taskKey.trim()}」没有声明输出「${binding.outputKey.trim()}」`,
          resolution: '在上游 execution.expectedOutputs 声明该输出，或改用已声明的输出 key。',
          retryable: false
        })
        continue
      }
      const inputSchema = lookup.summary.inputs[port]
      if (inputSchema === undefined) continue
      const expectedKind = outputKindFor(inputSchema)
      if (output.kind !== expectedKind) {
        issues.push({
          code: WORKFLOW_PLAN_ISSUE_CODES.WORKFLOW_BINDING_INVALID,
          severity: 'block',
          field,
          taskKey,
          reason: `输入端口「${port}」类型不符：需要 ${expectedKind}，上游输出「${output.key}」是 ${output.kind}`,
          resolution: `改用种类为 ${expectedKind} 的上游输出，或调整 Kit 输入绑定。`,
          retryable: false
        })
      }
    }
  }
  return issues
}

/**
 * 确认阶段允许「拦截受影响任务、其余照常创建」的问题：都是账号阶段或平台能力在预览后发生变化，
 * 计划本身仍然成立，宿主把受影响的任务拦下并如实告知。其余问题（跨项目、失效技能、未授权来源、
 * 契约或 Runtime 无效）一律整单拒绝，要求重新确认。
 */
export const CONFIRM_SKIPPABLE_ISSUE_CODES: ReadonlySet<string> = new Set([
  PLAN_ISSUE_CODES.ACCOUNT_OUT_OF_SCOPE,
  PLAN_ISSUE_CODES.WARMUP_SKU,
  PLAN_ISSUE_CODES.PUBLISH_UNAVAILABLE,
  PLAN_ISSUE_CODES.PRODUCT_ATTACHMENT_UNAVAILABLE
])

/**
 * 执行前复核可变条件：任务创建后账号或 SKU 被删除、挪到别的项目时不得继续启动。
 * 历史任务（没有显式契约）同样复核归属，其余执行条件仍由执行器自己的门禁负责。
 */
export function validateTaskBeforeExecution(store: AdeStore, task: Task, now: Date = new Date()): PlanIssue[] {
  const issues: PlanIssue[] = []
  const push = (code: string, field: string, reason: string): void => {
    issues.push({ code, severity: 'block', field, taskKey: task.id, reason, resolution: '请重新规划这项任务。', retryable: false })
  }
  const account = task.accountTrackId ? store.getAccountTrack(task.accountTrackId) : null
  if (task.accountTrackId && (!account || account.projectId !== task.projectId)) {
    push(PLAN_ISSUE_CODES.ACCOUNT_OUT_OF_SCOPE, 'accountTrackId', `任务引用的账号 ${task.accountTrackId} 已不存在或不属于当前项目`)
  }
  const sku = task.skuId ? store.getSku(task.skuId) : null
  if (task.skuId && (!sku || sku.projectId !== task.projectId)) {
    push(PLAN_ISSUE_CODES.SKU_OUT_OF_SCOPE, 'skuId', `任务引用的 SKU ${task.skuId} 已不存在或不属于当前项目`)
  }
  if (account?.stage === 'warmup' && task.skuId && isWarmupSkuExternalPromotion({
    taskType: task.taskType,
    agentRole: task.agentRole,
    execution: task.execution
  })) {
    push(PLAN_ISSUE_CODES.WARMUP_SKU, 'skuId', `账号「${account.name}」处于 warmup 阶段，不能执行引用 SKU 的对外推广或挂车任务`)
  }
  if (task.execution?.browserResearch) {
    if (task.execution.browserResearch.allowInteractionTest === true) {
      if (process.env.ADE_BROWSER_RESEARCH_ALLOW_PRIVATE !== '1') {
        push(PLAN_ISSUE_CODES.BROWSER_INTERACTION_TEST_NOT_ENABLED, 'execution.browserResearch.allowInteractionTest',
          '宿主本地浏览器交互测试开关已关闭，不能继续使用该测试任务')
      }
    } else {
      const authorizedOrigins = browserSourceOriginsAuthorizedFor(store, task.projectId, { taskId: task.id, now })
      for (const origin of task.execution.browserResearch.allowedOrigins) {
        if (!authorizedOrigins.has(origin)) {
          push(PLAN_ISSUE_CODES.BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER, 'execution.browserResearch',
            `浏览器研究来源 ${origin} 的任务授权已过期、被撤销或未覆盖当前任务`)
        }
      }
    }
  }
  return issues
}
