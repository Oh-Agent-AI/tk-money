import type { RuntimeProviderId } from '@shared/contracts'
import { defaultAgentModelId, getAgentModelChoices } from '@shared/agent-model-catalog'

/** Agent 会话可选的引擎（对应 utility 侧的常驻会话驱动）；会话列表和输入舱里的选择器共用 */
export const AGENT_SESSION_RUNTIME_OPTIONS: Array<{
  id: RuntimeProviderId
  label: string
  /** 进程方式，显示在选择器里 */
  mode: string
  hint: string
}> = [
  {
    id: 'cli_dsh',
    label: 'DSH · 内置',
    mode: '常驻',
    hint: 'DSH 常驻进程；留空用 API Key 路由默认模型，可在密钥设置里配置 Base URL'
  },
  {
    id: 'cli_dsh_external',
    label: 'DSH · 外置',
    mode: '常驻',
    hint: '使用本机安装的 DSH；模型、登录和参数由用户自己的 DSH 配置管理'
  },
  {
    id: 'cli_codex',
    label: 'Codex',
    mode: '常驻',
    hint: 'Codex 常驻线程；不出思考文字，回合里显示阶段进度'
  },
  {
    id: 'cli_zcode',
    label: 'ZCode',
    mode: '续接',
    hint: 'ZCode headless 不接受模型参数；模型请在 ZCode 内切换，会话经会话 id 续接'
  },
  {
    id: 'cli_mcode',
    label: 'mcode',
    mode: '常驻',
    hint: 'MiniMax Code 常驻进程（mcode acp）；模型留空走账号默认'
  },
  {
    id: 'cli_agy',
    label: 'Antigravity',
    mode: '常驻',
    hint: 'Antigravity 常驻进程（agy acp）；模型留空走它自己的默认模型'
  },
  {
    id: 'cli_kimi',
    label: 'Kimi Code',
    mode: '常驻',
    hint: 'Kimi Code 常驻进程（kimi acp）；模型、登录与权限由 Kimi Code 管理'
  }
]

export function sessionRuntimeLabel(runtimeId: RuntimeProviderId): string {
  return AGENT_SESSION_RUNTIME_OPTIONS.find((option) => option.id === runtimeId)?.label ?? runtimeId
}

/** 模型的显示名：目录里有就用它的名字；留空是「默认模型」（ZCode 的模型在它自己里面选） */
export function sessionModelLabel(runtimeId: RuntimeProviderId, model: string | null | undefined): string {
  const id = (model ?? '').trim()
  if (!id) return runtimeId === 'cli_zcode' ? '模型在 ZCode 内选' : '默认模型'
  return getAgentModelChoices(runtimeId).find((choice) => choice.id === id)?.label ?? id
}

/**
 * 新会话实际绑定的模型：输入框留空就用目录里标了默认的那一个。
 * DSH 默认走 API Key 路由（deepseek-official），可在密钥设置中配置 Base URL；
 * ZCode headless 不接受模型参数。
 */
export function resolveSessionModel(
  runtimeId: RuntimeProviderId,
  model: string | null | undefined
): string | null {
  if (runtimeId === 'cli_zcode') return null
  const typed = (model ?? '').trim()
  if (typed) {
    const sentinel = getAgentModelChoices(runtimeId).find((choice) => choice.id === typed)
    if (sentinel?.doNotPassAsFlag) return null
    return typed
  }
  if (runtimeId === 'cli_dsh' || runtimeId === 'cli_dsh_external') return null
  return defaultAgentModelId(runtimeId)
}

/** 选择器里模型栏下面的一句说明：这里的「留空」是目录默认模型，和 Bot 设置里「交给 CLI 默认」不是一回事 */
export function sessionModelHint(runtimeId: RuntimeProviderId): string {
  if (runtimeId === 'cli_dsh' || runtimeId === 'cli_dsh_external') return '留空使用所选 DSH 自己的默认模型；也可选择实时探测的模型。'
  const fallback = getAgentModelChoices(runtimeId).find((choice) => choice.isDefault)
  if (!fallback) return '留空用这个 Agent 自己的默认模型；也可以手填 provider/model。'
  return `留空用默认模型「${fallback.label}」${fallback.description ? `：${fallback.description}` : ''}。也可以手填 provider/model。`
}
