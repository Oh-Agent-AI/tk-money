import type {
  AgentRole,
  ExecutorId,
  OutputKind,
  OutputSpec,
  PlanPreviewItem,
  Task,
  TaskExecution,
  TaskType
} from './contracts'

const EXECUTOR_IDS = new Set<ExecutorId>([
  'generic_agent',
  'video_research',
  'video_replication',
  'video_compliance'
])

const OUTPUT_KINDS = new Set<OutputKind>([
  'document',
  'text',
  'image',
  'video',
  'structured_data',
  'content_package'
])

const GENERIC_OUTPUT_KINDS = new Set<OutputKind>(['document', 'text', 'content_package', 'structured_data'])

const CHANNEL_ROLES = new Set<AgentRole>([
  'channel_tiktok',
  'channel_youtube',
  'channel_x',
  'channel_xiaohongshu'
])

export const MANUAL_STEP_MARK = '尚未接入自动执行器'

export type ExecutionDispatch =
  | { kind: 'legacy'; executorId: 'video_research' | 'video_replication' | 'video_compliance' }
  | { kind: 'legacy_unsupported' }
  | { kind: 'run'; executorId: ExecutorId; execution: TaskExecution }
  | { kind: 'human'; reason: string; execution: TaskExecution }
  | { kind: 'blocked'; reason: string; execution: TaskExecution | null }

export function humanExecution(skillIds: string[] = []): TaskExecution {
  return {
    mode: 'human',
    executorId: null,
    runtimeBindingId: null,
    skillIds: [...skillIds],
    inputArtifactIds: [],
    expectedOutputs: []
  }
}

export function genericDocumentExecution(
  skillIds: string[] = [],
  acceptanceCriteria: string[] = []
): TaskExecution {
  return {
    mode: 'agent',
    executorId: 'generic_agent',
    runtimeBindingId: null,
    skillIds: [...skillIds],
    inputArtifactIds: [],
    expectedOutputs: [
      {
        key: 'delivery',
        kind: 'document',
        required: true,
        acceptanceCriteria:
          acceptanceCriteria.length > 0
            ? [...acceptanceCriteria]
            : ['正文非空，并与任务目标一致']
      }
    ]
  }
}

export function genericTextPackageExecution(
  skillIds: string[],
  acceptanceCriteria: string[]
): TaskExecution {
  const execution = genericDocumentExecution(skillIds, acceptanceCriteria)
  return {
    ...execution,
    expectedOutputs: execution.expectedOutputs.map((output) => ({ ...output, kind: 'content_package' }))
  }
}

export function videoExecution(
  executorId: 'video_research' | 'video_replication' | 'video_compliance',
  skillIds: string[] = []
): TaskExecution {
  const output: OutputSpec =
    executorId === 'video_replication'
      ? {
          key: 'video',
          kind: 'video',
          required: true,
          acceptanceCriteria: ['可播放的视频成片']
        }
      : executorId === 'video_research'
        ? {
            key: 'blueprint',
            kind: 'structured_data',
            required: true,
            acceptanceCriteria: ['有版本的分镜蓝图']
          }
        : {
            key: 'audit',
            kind: 'document',
            required: true,
            acceptanceCriteria: ['审核证据，发布仍由人批准']
          }
  return {
    mode: 'agent',
    executorId,
    runtimeBindingId: null,
    skillIds: [...skillIds],
    inputArtifactIds: [],
    expectedOutputs: [output]
  }
}

export function executionForPlanItem(
  item: { agentRole: AgentRole; taskType: TaskType; skills?: string[] | null },
  ecommerce: boolean
): TaskExecution {
  const skills = item.skills ?? []
  if (item.taskType === 'publish' || CHANNEL_ROLES.has(item.agentRole)) {
    return humanExecution(skills)
  }
  if (!ecommerce) return genericDocumentExecution(skills)
  if (item.agentRole === 'research') return videoExecution('video_research', skills)
  if (item.agentRole === 'creative') return videoExecution('video_replication', skills)
  if (item.agentRole === 'compliance') return videoExecution('video_compliance', skills)
  return humanExecution(skills)
}

export function stampPreviewItem(item: PlanPreviewItem, ecommerce: boolean): PlanPreviewItem {
  const execution = item.execution ?? executionForPlanItem(item, ecommerce)
  const dispatch = classifyExecution({
    execution,
    executionContractError: null,
    agentRole: item.agentRole
  })
  return {
    ...item,
    execution,
    executorSupported: dispatch.kind === 'run' || dispatch.kind === 'legacy'
  }
}

export function stampPreviewItems(items: PlanPreviewItem[], ecommerce: boolean): PlanPreviewItem[] {
  return items.map((item) => stampPreviewItem(item, ecommerce))
}

function asStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  if (!value.every((item) => typeof item === 'string')) return null
  return value
}

function parseOutput(value: unknown): OutputSpec | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  if (typeof raw.key !== 'string' || !raw.key.trim()) return null
  if (typeof raw.kind !== 'string' || !OUTPUT_KINDS.has(raw.kind as OutputKind)) return null
  const criteria = raw.acceptanceCriteria == null ? [] : asStringArray(raw.acceptanceCriteria)
  if (!criteria) return null
  return {
    key: raw.key.trim(),
    kind: raw.kind as OutputKind,
    required: raw.required !== false,
    acceptanceCriteria: criteria
  }
}

export function parseTaskExecution(
  raw: unknown
): { execution: TaskExecution } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: '执行契约不是对象，不会按角色改走其他业务' }
  }
  const record = raw as Record<string, unknown>
  if (record.mode !== 'agent' && record.mode !== 'builtin' && record.mode !== 'human') {
    return { error: `未知执行方式「${String(record.mode)}」，不会按角色改走其他业务` }
  }
  let executorId: ExecutorId | null = null
  if (record.executorId != null && record.executorId !== '') {
    if (typeof record.executorId !== 'string' || !EXECUTOR_IDS.has(record.executorId as ExecutorId)) {
      return {
        error: `没有匹配的执行能力：${String(record.executorId)}。不会改走视频复刻或带货。`
      }
    }
    executorId = record.executorId as ExecutorId
  }
  const skillIds = record.skillIds == null ? [] : asStringArray(record.skillIds)
  const inputArtifactIds =
    record.inputArtifactIds == null ? [] : asStringArray(record.inputArtifactIds)
  if (!skillIds || !inputArtifactIds) {
    return { error: '执行契约里的技能或输入产物不是字符串列表，不会按角色改走其他业务' }
  }
  const expectedOutputs: OutputSpec[] = []
  if (record.expectedOutputs != null) {
    if (!Array.isArray(record.expectedOutputs)) {
      return { error: '执行契约的预期输出不是列表，不会按角色改走其他业务' }
    }
    for (const item of record.expectedOutputs) {
      const output = parseOutput(item)
      if (!output) {
        return { error: '执行契约含有无法识别的输出种类，不会按角色改走其他业务' }
      }
      expectedOutputs.push(output)
    }
  }
  const runtimeBindingId =
    record.runtimeBindingId == null || record.runtimeBindingId === ''
      ? null
      : typeof record.runtimeBindingId === 'string'
        ? record.runtimeBindingId
        : null
  if (record.runtimeBindingId != null && record.runtimeBindingId !== '' && runtimeBindingId == null) {
    return { error: '执行契约的运行时绑定不是字符串，不会按角色改走其他业务' }
  }
  return {
    execution: {
      mode: record.mode,
      executorId,
      runtimeBindingId,
      skillIds,
      inputArtifactIds,
      expectedOutputs
    }
  }
}

export function readStoredExecution(raw: unknown): {
  execution: TaskExecution | null
  executionContractError: string | null
} {
  if (raw == null || String(raw).trim() === '') {
    return { execution: null, executionContractError: null }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(String(raw))
  } catch {
    return {
      execution: null,
      executionContractError: '执行契约无法读取，不会按角色改走其他业务'
    }
  }
  const result = parseTaskExecution(parsed)
  if ('error' in result) {
    return { execution: null, executionContractError: result.error }
  }
  return { execution: result.execution, executionContractError: null }
}

function humanReason(role: AgentRole): string {
  return `执行方式是人工（human）。角色 ${role} ${MANUAL_STEP_MARK}，需要人工完成。不会自动代发、不会花费广告预算，也不会改走视频复刻或带货。`
}

export function classifyExecution(input: {
  execution: TaskExecution | null
  executionContractError: string | null
  agentRole: AgentRole
}): ExecutionDispatch {
  if (input.executionContractError) {
    return { kind: 'blocked', reason: input.executionContractError, execution: null }
  }
  if (!input.execution) {
    if (input.agentRole === 'research') return { kind: 'legacy', executorId: 'video_research' }
    if (input.agentRole === 'creative') return { kind: 'legacy', executorId: 'video_replication' }
    if (input.agentRole === 'compliance') return { kind: 'legacy', executorId: 'video_compliance' }
    return { kind: 'legacy_unsupported' }
  }
  const execution = input.execution
  if (execution.mode === 'human') {
    return { kind: 'human', reason: humanReason(input.agentRole), execution }
  }
  if (execution.mode === 'builtin') {
    return {
      kind: 'blocked',
      reason: `执行方式是 builtin，但没有匹配的内置能力（${execution.executorId ?? '未指定'}）。不会改走视频复刻或带货。`,
      execution
    }
  }
  if (execution.mode !== 'agent') {
    return {
      kind: 'blocked',
      reason: '未知执行方式，不会按角色改走其他业务',
      execution
    }
  }
  if (!execution.executorId) {
    return {
      kind: 'blocked',
      reason: '执行方式是 agent，但没有指定执行能力。不会改走视频复刻或带货。',
      execution
    }
  }
  if (execution.executorId === 'generic_agent') {
    const required = execution.expectedOutputs.filter((output) => output.required)
    if (required.length > 1 && required.some((output) => output.kind === 'content_package' || output.kind === 'structured_data')) {
      return {
        kind: 'blocked',
        reason: '当前通用执行器一次只能生成一个必需的内容包或结构化交付。',
        execution
      }
    }
    const missing = execution.expectedOutputs.filter(
      (output) => output.required && !GENERIC_OUTPUT_KINDS.has(output.kind)
    )
    if (missing.length > 0) {
      const kinds = missing.map((output) => output.kind).join('、')
      return {
        kind: 'blocked',
        reason: `没有匹配的执行能力：必需输出 ${kinds}。通用执行器只能交付文本、文档、结构化数据或纯文本内容包，不会改走视频复刻或商品挂车。`,
        execution
      }
    }
  }
  return { kind: 'run', executorId: execution.executorId, execution }
}

export function canAutoExecute(
  task: Pick<Task, 'execution' | 'executionContractError' | 'agentRole'>
): boolean {
  const dispatch = classifyExecution(task)
  return dispatch.kind === 'run' || dispatch.kind === 'legacy'
}

/** A bound brain CLI. local_builtin and the media runtime are not agents. */
export function isUsableAgentRuntime(runtimeId: string): boolean {
  return runtimeId !== 'local_builtin' && runtimeId !== 'cli_mmx'
}

/**
 * Generic text uses the task role's own runtime binding.
 * A missing agent is a block, not a started run and not a video fallback.
 */
export function genericRuntimeGapReason(
  task: Pick<Task, 'execution' | 'executionContractError' | 'agentRole'>,
  runtimeId: string
): string | null {
  const dispatch = classifyExecution(task)
  if (dispatch.kind !== 'run' || dispatch.executorId !== 'generic_agent') return null
  if (isUsableAgentRuntime(runtimeId)) return null
  return `角色 ${task.agentRole} 当前绑定 ${runtimeId}，没有可用的 Agent。通用文本执行不会开始，也不会改走视频复刻或带货。`
}

export function nonAutomaticReason(
  task: Pick<Task, 'execution' | 'executionContractError' | 'agentRole'>
): string {
  const dispatch = classifyExecution(task)
  if (dispatch.kind === 'human' || dispatch.kind === 'blocked') return dispatch.reason
  return `角色 ${task.agentRole} ${MANUAL_STEP_MARK}，需要人工完成。`
}

export function executionBadge(execution: TaskExecution | null | undefined): string | null {
  if (!execution) return null
  const mode =
    execution.mode === 'agent' ? 'Agent' : execution.mode === 'human' ? '人工' : '内置'
  const executor =
    execution.executorId === 'generic_agent'
      ? '通用文本'
      : execution.executorId === 'video_research'
        ? '视频拆解'
        : execution.executorId === 'video_replication'
          ? '视频复刻'
          : execution.executorId === 'video_compliance'
            ? '视频审片'
            : '未指定能力'
  return `${mode} · ${executor}`
}

export function usesVideoResearch(item: PlanPreviewItem): boolean {
  if (item.execution) return item.execution.executorId === 'video_research'
  return item.taskType === 'research' && item.agentRole === 'research'
}
