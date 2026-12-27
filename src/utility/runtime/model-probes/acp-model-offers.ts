import { isRecord, nonEmptyText } from './probe-process'

export interface AcpDiscoveredModel {
  /** 宿主展示/保存的模型 id（tuple 值转为 provider/model，其余保留协议值） */
  id: string
  /** 协议选项的显示名（缺省回退 id） */
  name: string
  description?: string
  provider?: string
  group?: string
  /** ACP session/set_config_option 的原始 wire value */
  value: string
}

export interface AcpModelDiscovery {
  models: AcpDiscoveredModel[]
  currentModelId: string | null
  /** 会话级强度 configOption 的取值（会话级设置，非逐模型宣告） */
  effortOptions: string[]
  currentEffort: string | null
}

const EFFORT_OPTION_IDS = ['thought_level', 'reasoning_effort', 'reasoningEffort', 'effort']

function parseTuple(value: string): [string, string] | null {
  try {
    const parsed: unknown = JSON.parse(value)
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string' &&
      parsed[0].trim() &&
      parsed[1].trim()
    ) {
      return [parsed[0].trim(), parsed[1].trim()]
    }
  } catch {
    // not a JSON tuple
  }
  return null
}

function normalizeWireModelId(value: string): string {
  const tuple = parseTuple(value)
  return tuple ? `${tuple[0]}/${tuple[1]}` : value
}

interface FlatLeaf {
  value: string
  name: string | null
  description?: string
  groupKey: string | null
  groupName: string | null
}

function walkOptionLeaves(
  nodes: unknown,
  groupKey: string | null,
  groupName: string | null,
  out: FlatLeaf[]
): void {
  if (!Array.isArray(nodes)) return
  for (const raw of nodes) {
    if (!isRecord(raw)) continue
    const isGrouping = Array.isArray(raw.options)
    const nextGroupKey =
      nonEmptyText(raw.group) ?? (isGrouping ? nonEmptyText(raw.name) : null) ?? groupKey
    const nextGroupName =
      nonEmptyText(raw.name) && (typeof raw.group === 'string' || isGrouping)
        ? nonEmptyText(raw.name)
        : groupName
    if (isGrouping) {
      walkOptionLeaves(raw.options, nextGroupKey, nextGroupName, out)
      continue
    }
    const value = nonEmptyText(raw.value)
    if (!value) continue
    const leaf: FlatLeaf = {
      value,
      name: nonEmptyText(raw.name),
      groupKey: nextGroupKey,
      groupName: nextGroupName
    }
    const description = nonEmptyText(raw.description)
    if (description) leaf.description = description
    out.push(leaf)
  }
}

function findModelConfigOption(configOptions: unknown): Record<string, unknown> | null {
  if (!Array.isArray(configOptions)) return null
  for (const item of configOptions) {
    if (!isRecord(item)) continue
    if (item.category === 'model' || item.id === 'model') return item
  }
  return null
}

function findEffortConfigOption(configOptions: unknown): Record<string, unknown> | null {
  if (!Array.isArray(configOptions)) return null
  for (const item of configOptions) {
    if (!isRecord(item)) continue
    if (
      item.category === 'thought_level' ||
      item.category === 'effort' ||
      (typeof item.id === 'string' && EFFORT_OPTION_IDS.includes(item.id))
    ) {
      return item
    }
  }
  return null
}

function parseConfigOptionModels(configOptions: unknown): {
  models: AcpDiscoveredModel[]
  currentValue: string | null
} {
  const modelOption = findModelConfigOption(configOptions)
  if (!modelOption) return { models: [], currentValue: null }
  const leaves: FlatLeaf[] = []
  walkOptionLeaves(modelOption.options, null, null, leaves)
  const models: AcpDiscoveredModel[] = []
  const seen = new Set<string>()
  for (const leaf of leaves) {
    const tuple = parseTuple(leaf.value)
    const id = normalizeWireModelId(leaf.value)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const shortName = id.split('/').pop() || id
    const model: AcpDiscoveredModel = {
      id,
      name: leaf.name ?? shortName,
      value: leaf.value
    }
    if (leaf.description) model.description = leaf.description
    const provider = tuple?.[0] ?? leaf.groupKey ?? undefined
    if (provider) model.provider = provider
    if (leaf.groupName) model.group = leaf.groupName
    models.push(model)
  }
  return { models, currentValue: nonEmptyText(modelOption.currentValue) }
}

function parseAvailableModels(modelsField: unknown): AcpDiscoveredModel[] {
  if (!isRecord(modelsField) || !Array.isArray(modelsField.availableModels)) return []
  const models: AcpDiscoveredModel[] = []
  const seen = new Set<string>()
  for (const raw of modelsField.availableModels) {
    if (typeof raw === 'string') {
      const id = raw.trim()
      if (id && !seen.has(id)) {
        seen.add(id)
        models.push({ id, name: id, value: id })
      }
      continue
    }
    if (!isRecord(raw)) continue
    const wireId = nonEmptyText(raw.modelId) ?? nonEmptyText(raw.id) ?? nonEmptyText(raw.value)
    if (!wireId || seen.has(wireId)) continue
    seen.add(wireId)
    const model: AcpDiscoveredModel = {
      id: wireId,
      name: nonEmptyText(raw.name) ?? wireId,
      value: wireId
    }
    const description = nonEmptyText(raw.description)
    if (description) model.description = description
    const provider = nonEmptyText(raw.provider) ?? (wireId.includes('/') ? wireId.split('/')[0] : undefined)
    if (provider) model.provider = provider
    models.push(model)
  }
  return models
}

/**
 * 通用 ACP 模型宣告纯解析（不依赖 DshAcpSession）：
 * 优先 configOptions 里 category/model 或 id=model 的选项（支持分组与 JSON tuple value），
 * 其次回退 session/new 的 models.availableModels + currentModelId；
 * 同时读取会话级 thought_level / effort configOption（有则返回，无则空数组）。
 */
export function parseAcpSessionModelDiscovery(sessionResult: unknown): AcpModelDiscovery {
  const root = isRecord(sessionResult) ? sessionResult : {}
  const configModels = parseConfigOptionModels(root.configOptions)
  const fallbackModels = parseAvailableModels(root.models)
  const models = configModels.models.length > 0 ? configModels.models : fallbackModels

  const modelsRecord = isRecord(root.models) ? root.models : null
  const currentModelId =
    (configModels.currentValue ? normalizeWireModelId(configModels.currentValue) : null) ??
    nonEmptyText(modelsRecord?.currentModelId)

  const effortOption = findEffortConfigOption(root.configOptions)
  const effortLeaves: FlatLeaf[] = []
  if (effortOption) walkOptionLeaves(effortOption.options, null, null, effortLeaves)
  const effortOptions: string[] = []
  for (const leaf of effortLeaves) {
    if (!effortOptions.includes(leaf.value)) effortOptions.push(leaf.value)
  }
  const currentEffort = effortOption ? nonEmptyText(effortOption.currentValue) : null

  return { models, currentModelId, effortOptions, currentEffort }
}
