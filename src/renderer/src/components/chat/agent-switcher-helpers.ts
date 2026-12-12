import type {
  AgentRole,
  RuntimeBinding,
  RuntimeInfo,
  RuntimeProviderId,
  SetRuntimeBindingInput
} from '@shared/contracts'

// ==================== 总控 Agent 切换器（对话页） ====================
//
// 项目 Bot（项目经理）由「总控 Coordinator」角色的运行时绑定驱动。
// 这里集中放切换器的纯逻辑：示例模型种子、触发按钮文案、候选运行时整理
// 与保存输入的组装，方便单测覆盖；组件只负责状态与渲染。

/** 驱动项目 Bot 的角色：总控 Coordinator */
export const COORDINATOR_ROLE: AgentRole = 'coordinator'

/** 面板与触发按钮用的紧凑显示名（设置页的 label 太长，如「Codex CLI (codex)」） */
export const RUNTIME_SHORT_NAME: Record<RuntimeProviderId, string> = {
  cli_agy: 'Antigravity',
  cli_codex: 'Codex',
  cli_claude: 'Claude Code',
  cli_gemini: 'Gemini',
  cli_mmx: 'MiniMax',
  local_builtin: '内置规则'
}

/** 内置规则在面板里的副标题 */
export const BUILTIN_SUBTITLE = '不联网、秒回、按固定规则出计划'

/**
 * 示例模型种子：逐条取自 Orca 仓库的内置目录（只读参考）：
 * - src/shared/agent-session/options/catalog-providers/agent-session-option-catalog-claude-codex.ts
 *   （CODEX_SESSION_OPTION_CATALOG.models 与 CLAUDE_SESSION_OPTION_CATALOG.models）
 * - src/shared/agent-session/options/catalog-providers/agent-session-option-catalog-gemini-cursor.ts
 *   （GEMINI_SESSION_OPTION_CATALOG.models）
 * - Antigravity 在 agent-session-option-catalog-antigravity.ts 中 models 为空（模型由账号决定），
 *   因此不提供示例。
 * 这些只是「常用示例」，不是校验过的清单——模型名是否有效由对应 CLI 决定。
 */
export const SEED_MODEL_SUGGESTIONS: Record<RuntimeProviderId, readonly string[]> = {
  cli_codex: ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.2-codex'],
  cli_claude: ['fable', 'opus', 'sonnet', 'haiku'],
  cli_gemini: [
    'gemini-3.1-pro-preview',
    'gemini-3.8-flash',
    'gemini-3-flash-preview',
    'gemini-2.5-pro',
    'gemini-3.5-flash-lite'
  ],
  cli_agy: [],
  cli_mmx: [],
  local_builtin: []
}

/** 某个运行时的示例模型；没有种子的返回空数组（界面显示「留空用默认模型」） */
export function getSeedModelSuggestions(runtimeId: RuntimeProviderId): readonly string[] {
  return SEED_MODEL_SUGGESTIONS[runtimeId] ?? []
}

export interface RuntimeBadge {
  label: string
  className: string
}

/** 可用性 + 鉴权状态映射成徽标；鉴权未知时不额外出徽标，避免噪音 */
export function runtimeStatusBadges(
  info: Pick<RuntimeInfo, 'available' | 'authStatus'>
): RuntimeBadge[] {
  const badges: RuntimeBadge[] = [
    info.available
      ? {
          label: '可用',
          className: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
        }
      : {
          label: '未安装',
          className: 'bg-slate-800 text-slate-400 border-slate-700'
        }
  ]
  if (info.authStatus === 'ready') {
    badges.push({
      label: '鉴权就绪',
      className: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
    })
  } else if (info.authStatus === 'missing_auth') {
    badges.push({
      label: '缺少鉴权',
      className: 'bg-amber-500/15 text-amber-300 border-amber-500/30'
    })
  }
  return badges
}

/** 不可用运行时的悬停说明：优先用探测给出的 note，否则统一「未安装」 */
export function runtimeUnavailableReason(
  info: Pick<RuntimeInfo, 'available' | 'note'>
): string {
  if (info.available) return ''
  return info.note || '未安装'
}

export interface AgentRuntimeOption {
  id: RuntimeProviderId
  name: string
  /** 内置规则：固定说明；外部 CLI：探测到的版本（可能为 null） */
  subtitle: string
  version: string | null
  available: boolean
  badges: RuntimeBadge[]
  /** 不可用时悬停说明：note 或「未安装」 */
  disabledReason: string
  isBuiltin: boolean
}

/**
 * 候选运行时列表：内置规则固定排第一（兜底永远可得，探测失败也保留），
 * 之后按探测顺序列出推理类运行时（category === 'brain'）；
 * 媒体类（如 MiniMax mmx）不是推理 Agent，不进列表。
 */
export function buildRuntimeOptions(runtimes: readonly RuntimeInfo[]): AgentRuntimeOption[] {
  const builtinInfo = runtimes.find((rt) => rt.id === 'local_builtin') ?? null
  const options: AgentRuntimeOption[] = [
    {
      id: 'local_builtin',
      name: RUNTIME_SHORT_NAME.local_builtin,
      subtitle: BUILTIN_SUBTITLE,
      version: builtinInfo?.version ?? null,
      available: builtinInfo?.available ?? true,
      badges: builtinInfo
        ? runtimeStatusBadges(builtinInfo)
        : [
            {
              label: '可用',
              className: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
            }
          ],
      disabledReason: '',
      isBuiltin: true
    }
  ]
  for (const rt of runtimes) {
    if (rt.id === 'local_builtin' || rt.category !== 'brain') continue
    options.push({
      id: rt.id,
      name: RUNTIME_SHORT_NAME[rt.id] ?? rt.label,
      subtitle: rt.version ?? '',
      version: rt.version,
      available: rt.available,
      badges: runtimeStatusBadges(rt),
      disabledReason: runtimeUnavailableReason(rt),
      isBuiltin: false
    })
  }
  return options
}

export interface SwitcherLabelInput {
  binding: Pick<RuntimeBinding, 'runtimeId' | 'modelOverride'> | null
  runtimeInfo: Pick<RuntimeInfo, 'id' | 'available'> | null
}

/** 触发按钮文案：如「总控：内置规则」「总控：Codex · gpt-5.5」「总控：Codex · 默认模型（未安装）」 */
export function formatSwitcherLabel(input: SwitcherLabelInput): string {
  const runtimeId = input.binding?.runtimeId ?? 'local_builtin'
  if (runtimeId === 'local_builtin') {
    return `总控：${RUNTIME_SHORT_NAME.local_builtin}`
  }
  const name = RUNTIME_SHORT_NAME[runtimeId] ?? runtimeId
  const model = input.binding?.modelOverride?.trim()
  const modelSuffix = model ? ` · ${model}` : ' · 默认模型'
  const unavailableSuffix =
    input.runtimeInfo && input.runtimeInfo.id === runtimeId && !input.runtimeInfo.available
      ? '（未安装）'
      : ''
  return `总控：${name}${modelSuffix}${unavailableSuffix}`
}

/**
 * 组装保存输入。与设置页 EngineSettingsContent 保存非 creative 角色的行为保持一致：
 * 总控不涉及媒体生成，固定传 mediaRuntimeId: null、enableAiMediaGen: false，
 * 不会动到其他角色的绑定。模型只保留去除首尾空格后的值，空串视作默认模型。
 * 传 projectId 时写入该项目的自设绑定；不传则改全局默认。
 */
export function buildCoordinatorBindingInput(input: {
  runtimeId: RuntimeProviderId
  modelOverride: string | null
  projectId?: string
}): SetRuntimeBindingInput {
  const trimmed = input.modelOverride?.trim() ?? ''
  return {
    agentRole: COORDINATOR_ROLE,
    runtimeId: input.runtimeId,
    modelOverride: trimmed ? trimmed : null,
    mediaRuntimeId: null,
    enableAiMediaGen: false,
    ...(input.projectId ? { projectId: input.projectId } : {})
  }
}

/** 从绑定列表里找总控的绑定；还没保存过时返回 null（视作内置规则） */
export function findCoordinatorBinding(
  bindings: readonly RuntimeBinding[]
): RuntimeBinding | null {
  return bindings.find((b) => b.agentRole === COORDINATOR_ROLE) ?? null
}

/**
 * 绑定来源标记：项目自设 > 全局默认。界面上始终显示其一，
 * 没有绑定（还没保存过、视作内置规则）也按「沿用全局」理解。
 */
export function bindingScopeBadge(scope: RuntimeBinding['scope'] | null): RuntimeBadge {
  if (scope === 'project') {
    return {
      label: '本项目自设',
      className: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30'
    }
  }
  return {
    label: '沿用全局',
    className: 'bg-slate-800 text-slate-400 border-slate-700'
  }
}

/** 当前生效的总控绑定是不是内置规则：内置即时返回，发消息时不用显示「正在回复」 */
export function coordinatorUsesBuiltin(bindings: readonly RuntimeBinding[]): boolean {
  const binding = findCoordinatorBinding(bindings)
  return (binding?.runtimeId ?? 'local_builtin') === 'local_builtin'
}
