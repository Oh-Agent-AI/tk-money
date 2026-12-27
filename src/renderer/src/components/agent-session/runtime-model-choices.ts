import type { RuntimeProviderId } from '@shared/contracts'
import type { RuntimeModelListView } from '@shared/runtime-models'
import { getAgentModelChoices } from '@shared/agent-model-catalog'
import { sessionModelHint } from './runtime-options'

export type RuntimeModelSource = 'probed' | 'catalog'

export interface SessionModelChoice {
  id: string
  label: string
  description?: string
  /** 哨兵行（如 'default'）：点选表示用引擎默认（留空 ''），不把该 id 写进模型参数 */
  effortOptions?: string[]
  defaultEffort?: string | null
  doNotPassAsFlag?: boolean
}

export interface ResolvedRuntimeModelChoices {
  source: RuntimeModelSource
  models: SessionModelChoice[]
  error: string | null
}

/** 静态目录兜底列表（source === 'catalog' 时使用） */
export function catalogModelChoices(runtimeId: RuntimeProviderId): SessionModelChoice[] {
  return getAgentModelChoices(runtimeId).map((choice) => ({
    id: choice.id,
    label: choice.label,
    ...(choice.description ? { description: choice.description } : {}),
    ...(choice.doNotPassAsFlag ? { doNotPassAsFlag: true } : {})
  }))
}

/**
 * 把宿主返回的模型列表视图解析为界面可直接消费的选择列表。
 * - 还没拿到视图：返回 null（仍在校验/读取，不提前伪装成任何来源）；
 * - source === 'probed'：只使用运行时实测返回的列表，不混入静态目录；
 * - source === 'catalog'：静态目录兜底；
 * - error：原样保留给模型栏附近展示，不静默吞掉。
 */
export function resolveRuntimeModelChoices(
  view: RuntimeModelListView | null | undefined,
  runtimeId: RuntimeProviderId
): ResolvedRuntimeModelChoices | null {
  if (!view) return null
  const error = typeof view.error === 'string' && view.error.trim() ? view.error.trim() : null
  if (view.source === 'probed') {
    return {
      source: 'probed',
      models: view.models.map((model) => ({
        id: model.id,
        label: model.label,
        ...(model.effortOptions ? { effortOptions: [...model.effortOptions] } : {}),
        ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
        ...(model.description ? { description: model.description } : {}),
        ...(model.doNotPassAsFlag ? { doNotPassAsFlag: true } : {})
      })),
      error
    }
  }
  return {
    source: 'catalog',
    models: catalogModelChoices(runtimeId),
    error
  }
}

export function filterSessionModelChoices(
  models: readonly SessionModelChoice[],
  query: string
): SessionModelChoice[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return [...models]
  const squash = (text: string): string => text.toLowerCase().replace(/[\s\-_./]+/g, '')
  const needle = squash(normalized)
  return models.filter((model) =>
    squash(model.id + ' ' + model.label + ' ' + (model.description ?? '')).includes(needle)
  )
}

/** 模型显示名：在给定列表里按 id 找 label，找不到原样显示 id；留空 = 默认模型 */
export function sessionModelLabelFromChoices(
  runtimeId: RuntimeProviderId,
  model: string | null | undefined,
  models: readonly SessionModelChoice[]
): string {
  const id = (model ?? '').trim()
  if (!id) return runtimeId === 'cli_zcode' ? '模型在 ZCode 内选' : '默认模型'
  return models.find((choice) => choice.id === id)?.label ?? id
}

/** 模型栏下方说明：probed 明确写实测来源；catalog 沿用原静态目录说明 */
export function sessionModelHintFromChoices(
  runtimeId: RuntimeProviderId,
  resolved: ResolvedRuntimeModelChoices | null
): string {
  if (resolved === null) {
    return '正在读取运行时的可用模型列表…；也可以手填 provider/model，或留空用默认模型。'
  }
  if (resolved.source === 'probed') {
    return resolved.models.length > 0
      ? '列表来自运行时实测的可用模型；留空用默认模型，也可以手填 provider/model。'
      : '运行时没有返回可选模型；可以手填 provider/model，或留空用默认模型。'
  }
  return sessionModelHint(runtimeId)
}
