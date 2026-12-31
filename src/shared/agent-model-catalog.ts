import type { RuntimeProviderId } from './contracts'

/**
 * 常用模型目录（静态种子）。
 *
 * 逐条对齐 Orca 仓库的静态目录（只读参考）：
 * - src/shared/agent-session/options/catalog-providers/agent-session-option-catalog-claude-codex.ts
 * - src/shared/agent-session/options/catalog-providers/agent-session-option-catalog-gemini-cursor.ts
 *
 * 与 Orca 的差别：Orca 会用 `claude models` / ACP 探测把真实模型合并进来，
 * 这里只提供“可点选的明确列表”，模型是否有效仍由对应 CLI 决定。
 * id 是传给 CLI --model 的原始值；label 只用于界面显示。
 */
export interface AgentModelChoice {
  id: string
  label: string
  description?: string
  /**
   * 该 Agent 的默认模型：留空的模型按它解释（界面标注 + 宿主侧的会话驱动兜底）。
   * 没标默认的运行时，空模型 = 交给 CLI 自己的默认。
   */
  isDefault?: boolean
  /**
   * 该模型支持的最高 effort 档位（对齐 Orca 逐模型的上限，如 codex sol=ultra、5.5=xhigh）。
   * 缺省 = 不支持 effort；模型不在目录里时按运行时的完整档位处理。
   */
  effortCeiling?: string
  /**
   * 仅作「引擎默认模型」哨兵展示（如 'default'）：不得作为 `--model` 参数原样下发，
   * 选择器点选时应写回空模型（留空）。
   */
  doNotPassAsFlag?: boolean
}

export interface AgentEffortChoice {
  id: string
  label: string
}

export const AGENT_MODEL_CATALOG: Partial<
  Record<RuntimeProviderId, readonly AgentModelChoice[]>
> = {
  cli_codex: [
    { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', effortCeiling: 'ultra' },
    { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra', effortCeiling: 'ultra' },
    { id: 'gpt-5.6-luna', label: 'GPT-5.6 Luna', effortCeiling: 'max' },
    { id: 'gpt-5.5', label: 'GPT-5.5', effortCeiling: 'xhigh' },
    { id: 'gpt-5.2-codex', label: 'GPT-5.2 Codex', effortCeiling: 'xhigh' }
  ],
  cli_claude: [
    {
      id: 'fable',
      label: 'Fable',
      description: '最强，适合最难、耗时最长的任务',
      effortCeiling: 'max'
    },
    {
      id: 'opus',
      label: 'Opus',
      description: '适合日常的复杂任务',
      effortCeiling: 'max'
    },
    {
      id: 'sonnet',
      label: 'Sonnet',
      description: '常规任务够用，速度更稳',
      isDefault: true,
      effortCeiling: 'max'
    },
    {
      id: 'haiku',
      label: 'Haiku',
      description: '最快，适合简单问答'
    }
  ],
  cli_gemini: [
    { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro Preview' },
    { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
    { id: 'gemini-3-flash-preview', label: 'Gemini 3 Flash Preview' },
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
    { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite' }
  ],
  // 本目录只是模型列表探测失败时的兜底（模型栏实测列表来自 DSH session/new 宣告的模型）；
  // 内置 DSH 默认走 API Key 路由（deepseek-official），可用密钥设置里的 Base URL 指向官方或第三方；
  // 已登录官方 DSH 账号的环境仍可手选 deepseek-account 路由。模型栏也支持手填 provider/model。
  // 目录项不代表运行时一定列出：实际可用性以实测列表为准，未列出的项不会自动下发。
  cli_dsh: [
    {
      id: 'deepseek-official/deepseek-flash',
      label: 'DeepSeek V4.1 Flash',
      description: 'API Key 路由；使用已配置的 API Key 与 Base URL，日常任务够用（静态目录兜底，实际可用性以运行时实测列表为准）',
      isDefault: true,
      effortCeiling: 'max'
    },
    {
      id: 'deepseek-official/deepseek-v4-pro',
      label: 'DeepSeek V4 Pro',
      description: 'API Key 路由；更强的复杂推理与编码，成本更高（静态目录兜底，实际可用性以运行时实测列表为准）',
      effortCeiling: 'max'
    },
    {
      id: 'deepseek-account/deepseek-flash',
      label: 'DeepSeek V4.1 Flash（账号）',
      description: '官方 DSH 账号登录路由；需要已有账号登录态（静态目录兜底，实际可用性以运行时实测列表为准）',
      effortCeiling: 'max'
    },
    {
      id: 'deepseek-account/deepseek-v4-pro',
      label: 'DeepSeek V4 Pro（账号）',
      description: '官方 DSH 账号登录路由；需要已有账号登录态（静态目录兜底，实际可用性以运行时实测列表为准）',
      effortCeiling: 'max'
    }
  ],
  // Kimi ACP 探测失败时的静态兜底：default 只表示 Kimi 自身配置默认（不作为 --model default 下发），
  // 其余模型 id 保持 provider/model 格式。均不设 isDefault，让留空保持 null。
  cli_kimi: [
    {
      id: 'default',
      label: 'Kimi 默认模型',
      description: '使用 Kimi Code 当前配置的默认模型（仅作哨兵，不作为 --model 下发）',
      doNotPassAsFlag: true
    },
    { id: 'kimi-code/kimi-for-coding', label: 'Kimi K2.6' },
    { id: 'kimi-code/k3', label: 'Kimi K3' }
  ],
  // agy 探测失败时的静态兜底：default 表示 agy 自身配置默认，不作为 --model default 下发。
  cli_agy: [
    {
      id: 'default',
      label: 'Antigravity 默认模型',
      description: '由 agy 自身配置决定（仅作哨兵，不作为 --model 下发）',
      doNotPassAsFlag: true
    }
  ]
  // cli_zcode / cli_mcode / cli_mmx / local_builtin：不提供静态模型 id（zcode 手填/Provider Config，mcode 以 ACP 宣告或手填为准）
}

/** 某个运行时的可选模型；没有目录的返回空数组（界面只显示自由输入） */
export function getAgentModelChoices(runtimeId: RuntimeProviderId): readonly AgentModelChoice[] {
  return AGENT_MODEL_CATALOG[runtimeId] ?? []
}

/** 目录里标了默认的那个模型 id；没有目录或没标默认时返回 null（交给 CLI 自己的默认） */
export function defaultAgentModelId(runtimeId: RuntimeProviderId): string | null {
  return getAgentModelChoices(runtimeId).find((choice) => choice.isDefault)?.id ?? null
}

/**
 * 下拉列表的过滤：匹配 id / label / 描述，忽略大小写与连字符。
 * 空查询返回全部（用于打开时直接浏览）。
 */
export function filterAgentModelChoices(
  choices: readonly AgentModelChoice[],
  query: string
): AgentModelChoice[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return [...choices]
  const squash = (text: string): string => text.toLowerCase().replace(/[\s\-_./]+/g, '')
  const needle = squash(normalized)
  return choices.filter((choice) => {
    const haystack = squash(`${choice.id} ${choice.label} ${choice.description ?? ''}`)
    return haystack.includes(needle)
  })
}

// ==================== 推理强度（effort） ====================
//
// 档位与顺序对齐 Orca：
// - CODEX_SESSION_OPTION_CATALOG：minimal → ultra，逐模型上限（sol/terra=ultra、luna=max、5.5= xhigh）
// - CLAUDE_SESSION_OPTION_CATALOG：low → max（haiku 没有 effort）
// 传输映射见 cli-runner：codex 用 `-c model_reasoning_effort=...`，claude 用 `--effort`。

const CODEX_EFFORT_LEVELS: readonly AgentEffortChoice[] = [
  { id: 'minimal', label: '极少' },
  { id: 'low', label: '低' },
  { id: 'medium', label: '中' },
  { id: 'high', label: '高' },
  { id: 'xhigh', label: '极高' },
  { id: 'max', label: '最大' },
  { id: 'ultra', label: 'Ultra' }
]

const CLAUDE_EFFORT_LEVELS: readonly AgentEffortChoice[] = [
  { id: 'low', label: '低' },
  { id: 'medium', label: '中' },
  { id: 'high', label: '高' },
  { id: 'xhigh', label: '极高' },
  { id: 'max', label: '最大' }
]

// DSH 的档位来自实测 ACP 会话（账号路由提供 off/low/high/max）；'' = provider default，界面用「默认」表示
const DSH_EFFORT_LEVELS: readonly AgentEffortChoice[] = [
  { id: 'off', label: '关闭' },
  { id: 'low', label: '低' },
  { id: 'high', label: '高' },
  { id: 'max', label: '最大' }
]

const AGENT_EFFORT_CATALOG: Partial<Record<RuntimeProviderId, readonly AgentEffortChoice[]>> = {
  cli_codex: CODEX_EFFORT_LEVELS,
  cli_claude: CLAUDE_EFFORT_LEVELS,
  cli_dsh_external: DSH_EFFORT_LEVELS,
  cli_dsh: DSH_EFFORT_LEVELS
}

/**
 * 某个运行时（可指定模型）可选的 effort 档位。
 * - 运行时本身不支持 effort：返回 []，界面不显示这一栏；
 * - 模型不在目录里：按运行时完整档位（沿用 CLI 默认上限）；
 * - 模型在目录里但没写上限：返回 []（该模型不支持）。
 */
export function getAgentEffortChoices(
  runtimeId: RuntimeProviderId,
  modelId?: string | null,
  probed?: readonly import('./runtime-models').RuntimeModelOption[]
): readonly AgentEffortChoice[] {
  const levels = AGENT_EFFORT_CATALOG[runtimeId]
  const offered = probed?.find(m => modelId?.trim() ? m.id === modelId.trim() : m.isDefault)?.effortOptions
  if (offered) {
    return [...new Set(offered)].map(id => levels?.find(level => level.id === id) ?? { id, label: id })
  }
  if (!levels) return []
  const model = modelId?.trim()
  if (!model) return levels
  const choice = (AGENT_MODEL_CATALOG[runtimeId] ?? []).find((item) => item.id === model)
  if (!choice) return levels
  if (!choice.effortCeiling) return []
  const ceilingIndex = levels.findIndex((level) => level.id === choice.effortCeiling)
  return ceilingIndex >= 0 ? levels.slice(0, ceilingIndex + 1) : levels
}

