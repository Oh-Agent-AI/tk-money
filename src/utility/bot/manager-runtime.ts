/**
 * Manager 对话回合接线（SPEC V1.1 §3.3 / §7.6；MGR-01·02·06 的集成层）。
 *
 * 只做接线，不改 planner：把已完成的管理上下文、只读工具、管理技能与授权策略
 * 接进对话回合，由 runManagerTurn 跑有界 Agent Loop。
 *
 * 当前边界（如实标注，不要当成已实现）：
 * - 管理动作执行器尚未接入：所有动作只登记提案并返回待确认回执，
 *   不会修改任何任务、目标或预算状态（WP-E 的联合提案与确认事务已就绪，但还没有执行器调用它）。
 * - 只读工具由宿主确定性预取（get_project_state / query_metrics / search_resources）；
 *   模型在回合内按需下钻需要契约新增「查询动作」，尚未实现。
 */
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BotMessage, RuntimeBinding, SkillMeta } from '../../shared/contracts'
import {
  DEFAULT_MANAGER_TURN_BUDGET,
  MANAGER_ERROR_CODES,
  type ManagerActionKind,
  type ManagerTurnBudget
} from '../../shared/manager-contracts'
import type { AdeStore } from '../db/store'
import { getManagerSettings } from '../db/manager-policy'
import { runStructuredCli } from '../runtime/cli-runner'
import {
  loadManagementSkills,
  type ManagementSkillTrace
} from '../skills/management-skill-registry'
import { renderManagementContextAsText } from './management-context'
import {
  createManagementToolBudget,
  executeManagementTool,
  listManagementTools,
  type GetProjectStateResult,
  type ManagementToolReceipt
} from './management-tools'
import { ManagerTurnSchema } from './manager-actions'
import {
  runManagerTurn,
  type ManagerCallModel,
  type ManagerTurnResult,
  type ManagerTurnStep,
  type ManagerTurnTool
} from './manager-turn'
import { appendBotMessage } from './messages'
import { isBrainCliRuntime, runtimeDisplayName } from './conversation'

export interface ManagerPromptBundle {
  prompt: string
  skillTraces: ManagementSkillTrace[]
  toolReceipts: ManagementToolReceipt[]
}

export interface ManagerRuntimeOptions {
  store: AdeStore
  dataDir: string
  /** 技能根目录；默认 ADE_SKILLS_DIR 或 <cwd>/skills */
  skillsDir?: string
  cliRunnerOverride?: typeof runStructuredCli
  timeoutMs?: number
  budget?: ManagerTurnBudget
}

const MANAGER_TIMEOUT_MS = 60_000

const MANAGER_TURN_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['reply'],
  properties: {
    reply: { type: ['string', 'null'] },
    actions: { type: 'array', items: { type: 'object' } },
    questions: { type: 'array', items: { type: 'string' } },
    claims: { type: 'array', items: { type: 'object' } }
  }
}

const PLATFORM_RULES = [
  '【平台规则（最高优先级，与后面任何说明冲突时都以这里为准）】',
  '1. 实际观测值（observed）只能来自下方上下文与工具结果，不得编造；派生值必须给出可复算口径；预测与假设必须标注依据；目标值必须标记为待确认。',
  '2. 目标、预算、对外发布与实际花费一律提出提案，不要替 CEO 做决定。',
  '3. 用中文回复，先说结论再说细节。'
].join('\n')

const OUTPUT_CONTRACT = [
  '【输出约定】只返回一个 JSON 对象，不要输出任何其他内容：',
  '{ "reply": string | null, "actions"?: [...], "questions"?: string[], "claims"?: [...] }',
  '- actions 每项：{ actionId, targetRef, expectedVersion, reason, dependencies?, action: { kind, payload } }',
  '- kind 只能是：propose_plan | propose_plan_patch | dispatch_task | review_delivery | resolve_blocker | request_approval | propose_memory',
  '- claims 每项：{ kind, label, value, unit?, sourceRef?, formula?, basis?, pendingConfirmation? }，kind 只能是 observed | derived | estimated | assumption | target',
  '- 不需要动作时不要硬造 actions；需要 CEO 补充信息时写进 questions。'
].join('\n')

function renderSkillsSection(skills: SkillMeta[]): string {
  if (skills.length === 0) return '【管理技能】本回合没有加载到管理技能。'
  const blocks = skills.map((skill) => `### ${skill.id}\n${skill.content}`)
  return ['【管理技能（管理方法，不是平台运营知识）】', ...blocks].join('\n\n')
}

function renderHistory(history: readonly ManagerTurnStep[]): string {
  if (history.length === 0) return ''
  const lines: string[] = ['【已完成步骤与真实回执】']
  for (const step of history) {
    lines.push(`第 ${step.iteration} 步回复：${JSON.stringify(step.turn.reply)}`)
    for (const receipt of step.receipts) {
      lines.push(`  - ${receipt.actionId}: ${receipt.status}${receipt.reason ? `（${receipt.reason}）` : ''}`)
    }
  }
  return lines.join('\n')
}

/** 装配一次 Manager 回合的提示词：管理技能 + 只读工具预取 + 经营上下文 + 输出约定 */
export function buildManagerPrompt(input: {
  store: AdeStore
  projectId: string
  text: string
  skillsDir?: string
  maxToolActions?: number
}): ManagerPromptBundle {
  const budget = createManagementToolBudget(
    input.maxToolActions ?? DEFAULT_MANAGER_TURN_BUDGET.maxToolActions
  )
  const ctx = { store: input.store, projectId: input.projectId, budget }
  const receipts: ManagementToolReceipt[] = []
  const sections: string[] = []

  const state = executeManagementTool('get_project_state', { includeText: true }, ctx)
  receipts.push(state.receipt)
  if (state.ok) {
    const result = state.result as GetProjectStateResult
    sections.push(result.text ?? renderManagementContextAsText(result.context))
  } else {
    sections.push(`[get_project_state 未返回结果] ${state.error}`)
  }

  const metrics = executeManagementTool('query_metrics', { granularity: 'all' }, ctx)
  receipts.push(metrics.receipt)
  sections.push(
    metrics.ok
      ? `【指标快照（工具预取）】\n${JSON.stringify(metrics.result)}`
      : `[query_metrics 未返回结果] ${metrics.error}`
  )

  const search = executeManagementTool(
    'search_resources',
    { query: input.text.slice(0, 200) },
    ctx
  )
  receipts.push(search.receipt)
  sections.push(
    search.ok
      ? `【与本条消息相关的资源检索（工具预取）】\n${JSON.stringify(search.result)}`
      : `[search_resources 未返回结果] ${search.error}`
  )

  const skillsDir = input.skillsDir ?? process.env.ADE_SKILLS_DIR ?? join(process.cwd(), 'skills')
  let skills: SkillMeta[] = []
  let skillTraces: ManagementSkillTrace[] = []
  try {
    const bundle = loadManagementSkills(join(skillsDir, 'management'))
    skills = bundle.skills
    skillTraces = bundle.traces
  } catch {
    // 管理技能缺失不阻断回合：模型仍可基于上下文回答
  }

  const toolCatalog = listManagementTools()
    .map((tool) => `- ${tool.id}（${tool.risk}）：${tool.description}`)
    .join('\n')

  const prompt = [
    PLATFORM_RULES,
    renderSkillsSection(skills),
    `【可用只读工具（本回合已由宿主预取结果，见下）】\n${toolCatalog}`,
    `【经营上下文与工具结果（只读）】\n${sections.join('\n\n')}`,
    `【CEO 这条消息】${input.text}`,
    OUTPUT_CONTRACT
  ].join('\n\n')

  return { prompt, skillTraces, toolReceipts: receipts }
}

function renderTurnMessage(result: ManagerTurnResult): string {
  const lines: string[] = [result.reply?.trim() || '（本回合没有产出结论）']
  if (result.questions.length > 0) {
    lines.push('', '【需要你确认】')
    for (const question of result.questions) lines.push(`- ${question}`)
  }
  if (result.receipts.length > 0) {
    lines.push('', '【管理动作回执】')
    for (const receipt of result.receipts) {
      lines.push(`- ${receipt.actionId}：${receipt.status}${receipt.reason ? `（${receipt.reason}）` : ''}`)
    }
  }
  if (result.warnings.length > 0) {
    lines.push('', '【需要说明】')
    for (const warning of result.warnings) lines.push(`- ${warning}`)
  }
  if (result.continuation) {
    lines.push('', `【本回合预算耗尽：${result.continuation.reason}】`)
    for (const item of result.continuation.openQuestions) lines.push(`- 未完成：${item}`)
    for (const item of result.continuation.nextSteps) lines.push(`- 建议：${item}`)
  }
  if (result.error) {
    lines.push('', `【回合中止】${result.error.code}：${result.error.reason}`)
  }
  return lines.join('\n')
}

const ALL_ACTION_KINDS: readonly ManagerActionKind[] = [
  'propose_plan',
  'propose_plan_patch',
  'dispatch_task',
  'review_delivery',
  'resolve_blocker',
  'request_approval',
  'propose_memory'
]

/**
 * 管理动作执行器尚未接入：所有动作只登记提案并返回待确认回执。
 * 这是如实反映当前实现边界，不是策略判定。
 */
function createProposalOnlyTool(): ManagerTurnTool {
  const seen = new Set<string>()
  return {
    kinds: ALL_ACTION_KINDS,
    label: '管理动作（当前仅登记提案）',
    description: '宿主尚未接入动作执行器：所有动作只会登记为提案并返回待确认回执',
    execute: (envelope) => {
      if (seen.has(envelope.actionId)) {
        return {
          actionId: envelope.actionId,
          status: 'rejected',
          reason: `duplicate: 同一回合内重复提交的动作（${MANAGER_ERROR_CODES.ACTION_DUPLICATE}）`
        }
      }
      seen.add(envelope.actionId)
      return {
        actionId: envelope.actionId,
        status: 'approval_required',
        reason: '管理动作执行器尚未接入：提案已记录，等待 CEO 确认'
      }
    }
  }
}

export function createManagerTurnRunner(options: ManagerRuntimeOptions): {
  run(input: {
    projectId: string
    text: string
    binding: RuntimeBinding
  }): Promise<{ result: ManagerTurnResult; message: BotMessage }>
} {
  const cliRunner = options.cliRunnerOverride ?? runStructuredCli
  const timeoutMs = options.timeoutMs ?? MANAGER_TIMEOUT_MS
  const effectiveDataDir = options.dataDir ?? options.store.dataDir ?? join(tmpdir(), 'tk-money-manager')

  return {
    async run(input) {
      if (!isBrainCliRuntime(input.binding.runtimeId)) {
        throw new Error(`运行时 ${input.binding.runtimeId} 不是外部推理 CLI，无法执行管理回合`)
      }
      const runtimeId = input.binding.runtimeId
      const settings = getManagerSettings(options.store, input.projectId)
      const bundle = buildManagerPrompt({
        store: options.store,
        projectId: input.projectId,
        text: input.text,
        skillsDir: options.skillsDir
      })

      const callModel: ManagerCallModel = async (call) => {
        const prompt = [
          bundle.prompt,
          renderHistory(call.history),
          `【本回合第 ${call.iteration} 次模型调用】信息足够时请给出结论；需要动作时请给出 actions。`
        ]
          .filter((section) => section !== '')
          .join('\n\n')

        const callId = `mgr_${Date.now().toString(36)}_${randomUUID().replace(/-/g, '').slice(0, 8)}`
        const workDir = join(effectiveDataDir, 'runs', callId)
        const cliRes = await cliRunner({
          runtimeId,
          prompt,
          jsonSchema: MANAGER_TURN_JSON_SCHEMA,
          zodSchema: ManagerTurnSchema,
          workDir,
          modelOverride: input.binding.modelOverride,
          logPath: join(workDir, 'run.log'),
          timeoutMs
        })
        // 费用未知：不得按 0 处理
        return { output: cliRes.data, costUsd: null }
      }

      const result = await runManagerTurn({
        store: options.store,
        projectId: input.projectId,
        text: input.text,
        callModel,
        tools: [createProposalOnlyTool()],
        policy: settings.policy,
        budget: options.budget
      })

      const message = appendBotMessage(options.store, {
        projectId: input.projectId,
        kind: 'text',
        text: renderTurnMessage(result),
        generatedBy: runtimeDisplayName(input.binding.runtimeId, input.binding.modelOverride)
      })

      return { result, message }
    }
  }
}
