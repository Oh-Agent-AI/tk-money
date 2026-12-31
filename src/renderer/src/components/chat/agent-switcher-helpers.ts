import type {
  AgentRole,
  RuntimeBinding,
  RuntimeInfo,
  RuntimeProviderId,
  SetRuntimeBindingInput
} from '@shared/contracts'
import { getAgentModelChoices } from '@shared/agent-model-catalog'
import { BOT_TURN_MODE_HINTS, BOT_TURN_MODE_LABELS } from '@shared/bot-turn-copy'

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
  cli_dsh: 'DSH · 内置',
  cli_dsh_external: 'DSH · 外置',
  cli_mcode: 'MiniMax Code',
  cli_zcode: 'ZCode',
  cli_kimi: 'Kimi Code',
  cli_mmx: 'MiniMax',
  local_builtin: '内置规则'
}

/**
 * 这个运行时算不算可用的 Agent：外部推理 CLI 才是 Agent。
 * 内置规则已退役（没有 Agent 的 Bot 不是 Bot），MiniMax（cli_mmx）是媒体运行时，
 * 都不能驱动项目 Bot——切换器、空状态与「正在回复」提示共用这一处判断。
 */
export function isUsableAgentRuntime(runtimeId: RuntimeProviderId): boolean {
  return runtimeId !== 'local_builtin' && runtimeId !== 'cli_mmx'
}

/** 顶栏、成员区和会话列表共用的 Manager 引擎文案。不可用引擎显示待配置。 */
export function managerEngineLabel(
  runtimeId: RuntimeProviderId | null | undefined,
  labelFor: (id: RuntimeProviderId) => string
): string {
  if (!runtimeId || !isUsableAgentRuntime(runtimeId)) return '待配置'
  return labelFor(runtimeId)
}

/**
 * 示例模型种子：统一从 @shared/agent-model-catalog 的目录派生（数据源见那边的注释）。
 * 保留这个 id 列表是为了兼容既有调用方；界面请优先用 getAgentModelChoices()，
 * 因为那里带 label / 描述，能显示成「明确的模型」而不是一串原始 id。
 */
function seedIds(runtimeId: RuntimeProviderId): readonly string[] {
  return getAgentModelChoices(runtimeId).map((choice) => choice.id)
}

export const SEED_MODEL_SUGGESTIONS: Record<RuntimeProviderId, readonly string[]> = {
  cli_codex: seedIds('cli_codex'),
  cli_claude: seedIds('cli_claude'),
  cli_gemini: seedIds('cli_gemini'),
  cli_dsh: seedIds('cli_dsh'),
  cli_dsh_external: seedIds('cli_dsh_external'),
  cli_mcode: seedIds('cli_mcode'),
  cli_zcode: seedIds('cli_zcode'),
  cli_kimi: seedIds('cli_kimi'),
  cli_agy: seedIds('cli_agy'),
  cli_mmx: seedIds('cli_mmx'),
  local_builtin: seedIds('local_builtin')
}

/** 某个运行时的示例模型；没有种子的返回空数组（界面显示「留空用默认模型」） */
export function getSeedModelSuggestions(runtimeId: RuntimeProviderId): readonly string[] {
  return SEED_MODEL_SUGGESTIONS[runtimeId] ?? []
}

export interface RuntimeBadge {
  label: string
  className: string
  /** 悬停说明：实测失败时放错误详情，其它徽标解释「这个标记到底代表什么」 */
  title?: string
}

function formatRealRunTime(at: string): string {
  const ts = Date.parse(at)
  return Number.isNaN(ts) ? at : new Date(ts).toLocaleString()
}

function truncateTitle(text: string, max = 200): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine
}

/**
 * 真实调用徽标：lastRealRun 来自运行时最近一次完整真实推理的结果。
 * 检测（--version）只证明「已安装」，绝不等于「实测通过」——两者分开呈现。
 */
export function runtimeRealRunBadge(
  info: Pick<RuntimeInfo, 'available' | 'lastRealRun'>
): RuntimeBadge | null {
  if (!info.available) return null
  const realRun = info.lastRealRun ?? null
  if (realRun?.ok) {
    return {
      label: '实测通过',
      className: 'bg-success-surface text-success-fg border-emerald-500/30',
      title: `最近一次真实推理成功（${formatRealRunTime(realRun.at)}）`
    }
  }
  if (realRun) {
    return {
      label: '实测失败',
      className: 'bg-danger-surface text-danger-fg border-rose-500/35',
      title: truncateTitle(`最近一次真实推理失败：${realRun.error ?? '原因未知'}`)
    }
  }
  return {
    label: '未实测',
    className: 'bg-surface text-fg-subtle border-slate-500/25',
    title: '还没有真实调用记录。安装不等于可用，可在设置 → 执行引擎里「实测一次」验证。'
  }
}

/** 可用性 + 真实调用 + 鉴权状态映射成徽标；鉴权未知时不额外出徽标，避免噪音 */
export function runtimeStatusBadges(
  info: Pick<RuntimeInfo, 'available' | 'authStatus' | 'lastRealRun'>
): RuntimeBadge[] {
  const badges: RuntimeBadge[] = [
    info.available
      ? {
          label: '已安装',
          className: 'bg-success-surface text-success-fg border-emerald-500/30',
          title: '本机检测到该 CLI。只代表命令存在，不代表推理能跑通。'
        }
      : {
          label: '未安装',
          className: 'bg-surface text-fg-subtle border-slate-500/25',
          title: '本机没有检测到该 CLI。'
        }
  ]
  const realRunBadge = runtimeRealRunBadge(info)
  if (realRunBadge) {
    badges.push(realRunBadge)
  }
  if (info.authStatus === 'ready') {
    badges.push({
      label: '鉴权就绪',
      className: 'bg-success-surface text-success-fg border-emerald-500/30'
    })
  } else if (info.authStatus === 'missing_auth') {
    badges.push({
      label: '缺少鉴权',
      className: 'bg-warning-surface text-warning-fg border-amber-500/35'
    })
  }
  return badges
}

/**
 * DSH 来源徽标：bundled = TK-Money 自带固定版本；external = 本机已安装的外部 DSH。
 * 没有 source（其他运行时或旧 fixture）时不显示，绝不猜测来源。
 */
export function runtimeSourceBadge(info: Pick<RuntimeInfo, 'source'>): RuntimeBadge | null {
  if (info.source === 'bundled') {
    return {
      label: 'TK-Money 内置',
      className: 'bg-info-surface text-info-fg border-info-fg/30',
      title: '来源：TK-Money 自带固定版本的 DSH（bundled）。'
    }
  }
  if (info.source === 'external') {
    return {
      label: '外部 DSH',
      className: 'bg-warning-surface text-warning-fg border-warning-fg/30',
      title: '来源：本机已安装的外部 DSH（external），不是 TK-Money 自带固定版本。'
    }
  }
  return null
}

/** 不可用运行时的悬停说明：优先用探测给出的 note，否则统一「未安装」 */
export function runtimeUnavailableReason(
  info: Pick<RuntimeInfo, 'available' | 'note'>
): string {
  if (info.available) return ''
  return info.note || '未安装'
}

/**
 * 管家回合模式徽标（spec 管家动作化 §6.5/§8.4）：事实来自宿主的 RuntimeInfo.botTurnMode，
 * 渲染层不按运行时 id 推断。旧探测记录没有这个字段时不显示，绝不猜测。
 * 文字与悬停说明都取自共享模块 bot-turn-copy；动作模式用 info 色（同「本项目自设」），
 * 信封与一次性调用用中性色（同「沿用全局」）。
 */
export function runtimeTurnModeBadge(info: Pick<RuntimeInfo, 'botTurnMode'>): RuntimeBadge | null {
  const mode = info.botTurnMode
  if (!mode) return null
  return {
    label: BOT_TURN_MODE_LABELS[mode],
    className:
      mode === 'action'
        ? 'bg-info-surface text-info-fg border-indigo-500/30'
        : 'bg-surface text-fg-subtle border-slate-500/25',
    title: BOT_TURN_MODE_HINTS[mode]
  }
}

export interface AgentRuntimeOption {
  id: RuntimeProviderId
  name: string
  /** 探测到的版本（可能为 null），展示为副标题 */
  subtitle: string
  version: string | null
  available: boolean
  badges: RuntimeBadge[]
  /** 不可用时悬停说明：note 或「未安装」 */
  disabledReason: string
}

/**
 * 候选运行时列表：按探测顺序列出推理类运行时（category === 'brain'）；
 * 媒体类（如 MiniMax mmx）不是推理 Agent，不进列表，内置规则也不再是候选。
 * 一个都没探测到时返回空数组，由界面提示先选一个 Agent。
 */
export function buildRuntimeOptions(runtimes: readonly RuntimeInfo[]): AgentRuntimeOption[] {
  const options: AgentRuntimeOption[] = []
  for (const rt of runtimes) {
    if (rt.category !== 'brain') continue
    const badges = [...runtimeStatusBadges(rt)]
    // 管家回合模式徽标排在状态徽标之后；宿主没给模式（旧记录）时不加
    const turnMode = runtimeTurnModeBadge(rt)
    if (turnMode) badges.push(turnMode)
    options.push({
      id: rt.id,
      name: RUNTIME_SHORT_NAME[rt.id] ?? rt.label,
      subtitle: rt.version ?? '',
      version: rt.version,
      available: rt.available,
      badges,
      disabledReason: runtimeUnavailableReason(rt)
    })
  }
  return options
}

export interface SwitcherLabelInput {
  binding: Pick<RuntimeBinding, 'runtimeId' | 'modelOverride'> | null
  runtimeInfo: Pick<RuntimeInfo, 'id' | 'available'> | null
}

/** 触发按钮文案：没有可用引擎时「管家引擎：未配置」；否则如「管家引擎：Codex · gpt-5.5」「管家引擎：Codex · 默认模型（未安装）」 */
export function formatSwitcherLabel(input: SwitcherLabelInput): string {
  const runtimeId = input.binding?.runtimeId ?? null
  if (runtimeId === null || !isUsableAgentRuntime(runtimeId)) {
    return '管家引擎：未配置'
  }
  const name = RUNTIME_SHORT_NAME[runtimeId] ?? runtimeId
  const model = input.binding?.modelOverride?.trim()
  const modelSuffix = model ? ` · ${model}` : ' · 默认模型'
  const unavailableSuffix =
    input.runtimeInfo && input.runtimeInfo.id === runtimeId && !input.runtimeInfo.available
      ? '（未安装）'
      : ''
  return `管家引擎：${name}${modelSuffix}${unavailableSuffix}`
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
  /** undefined = 保留现有档位；'' / null = 用 Agent 默认 */
  effort?: string | null
  projectId?: string
}): SetRuntimeBindingInput {
  const trimmed = input.modelOverride?.trim() ?? ''
  const effort = input.effort?.trim() ?? ''
  return {
    agentRole: COORDINATOR_ROLE,
    runtimeId: input.runtimeId,
    modelOverride: trimmed ? trimmed : null,
    ...(input.effort === undefined ? {} : { effort: effort ? effort : null }),
    mediaRuntimeId: null,
    enableAiMediaGen: false,
    ...(input.projectId ? { projectId: input.projectId } : {})
  }
}

/** 从绑定列表里找总控的绑定；还没保存过时返回 null（视作未选择 Agent） */
export function findCoordinatorBinding(
  bindings: readonly RuntimeBinding[]
): RuntimeBinding | null {
  return bindings.find((b) => b.agentRole === COORDINATOR_ROLE) ?? null
}

/**
 * 绑定来源标记：项目自设 > 全局默认。界面上始终显示其一，
 * 没有绑定（还没保存过）也按「沿用全局」理解。
 */
export function bindingScopeBadge(scope: RuntimeBinding['scope'] | null): RuntimeBadge {
  if (scope === 'project') {
    return {
      label: '本项目自设',
      className: 'bg-info-surface text-info-fg border-indigo-500/30'
    }
  }
  return {
    label: '沿用全局',
    className: 'bg-surface text-fg-subtle border-slate-500/25'
  }
}

/** 当前生效的总控绑定是不是可用 Agent：不是的话 Bot 无法回复，界面要用琥珀色提示选 Agent */
export function coordinatorHasAgent(bindings: readonly RuntimeBinding[]): boolean {
  const binding = findCoordinatorBinding(bindings)
  return binding !== null && isUsableAgentRuntime(binding.runtimeId)
}
