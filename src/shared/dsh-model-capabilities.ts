import { DEEPSEEK_DEFAULT_BASE_URL, normalizeDshBaseUrl } from './dsh-credentials'

/** All capacities are tokens, not bytes. No guesses for individual model rows. */
export interface DshModelCapability {
  id: string
  contextWindow: number
  maxTokens: number
  headroomTokens: number
  thresholdRatio: number
}

export interface DshModelCapabilities {
  models: DshModelCapability[]
  defaultModel: string | null
}

export const EMPTY_DSH_MODEL_CAPABILITIES: DshModelCapabilities = { models: [], defaultModel: null }

export function validateDshModelCapabilities(raw: unknown): DshModelCapabilities {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('模型配置必须是对象')
  const { models, defaultModel } = raw as DshModelCapabilities
  if (!Array.isArray(models) || models.length > 32) throw new Error('最多配置 32 个模型')
  const ids = new Set<string>()
  const normalized = models.map((model) => {
    if (!model || typeof model !== 'object' || typeof model.id !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(model.id) || ids.has(model.id)) {
      throw new Error('模型 ID 无效或重复（必须与 API 模型 ID 完全匹配）')
    }
    ids.add(model.id)
    const { id, contextWindow, maxTokens, headroomTokens, thresholdRatio } = model
    if (!Number.isSafeInteger(contextWindow) || contextWindow < 4096 || contextWindow > 10_000_000 ||
        !Number.isSafeInteger(maxTokens) || maxTokens < 1 ||
        !Number.isSafeInteger(headroomTokens) || headroomTokens < maxTokens ||
        maxTokens + headroomTokens + 1024 >= contextWindow ||
        !Number.isFinite(thresholdRatio) || thresholdRatio < 0.25 || thresholdRatio > 0.95 ||
        // DSH 0.3.0-rc.3 retains 16% of the message budget by default.
        Math.floor((contextWindow - maxTokens) * 0.16) >= Math.floor(Math.min(contextWindow * thresholdRatio, contextWindow - maxTokens - headroomTokens))) {
      throw new Error(`模型 ${id} 的上下文、输出预算、预留或压缩比例无效`)
    }
    return { id, contextWindow, maxTokens, headroomTokens, thresholdRatio }
  })
  if (!normalized.length) {
    if (defaultModel !== null) throw new Error('未配置模型时默认模型必须为空')
    return { models: [], defaultModel: null }
  }
  if (typeof defaultModel !== 'string' || !ids.has(defaultModel)) throw new Error('请选择已配置的默认模型')
  return { models: normalized, defaultModel }
}

/** Use the bundled DSH's own provider and per-route compaction contract. */
export function buildDshCapabilityPatch(baseUrl: string, raw: unknown): object[] {
  const config = validateDshModelCapabilities(raw)
  if (!config.models.length) return []
  const route = normalizeDshBaseUrl(baseUrl)
  if (!route.ok) throw new Error(route.error)
  const models = config.models
  return [
    { id: 'llm-deepseek', config: {
      baseURL: route.value || DEEPSEEK_DEFAULT_BASE_URL,
      // Unknown wire models must not silently inherit 1M / 256K.
      defaultContextWindow: Math.min(...models.map((m) => m.contextWindow)),
      maxTokens: Math.min(...models.map((m) => m.maxTokens)),
      models: models.map(({ id, contextWindow, maxTokens }) => ({ id, contextWindow, maxTokens, inputModalities: ['text'] }))
    } },
    { id: 'compaction-basic', config: { modelPolicies: models.map((m) => ({
      provider: 'deepseek-official', model: m.id, thresholdRatio: m.thresholdRatio,
      headroomTokens: m.headroomTokens, maxTokens: m.maxTokens
    })) } },
    { id: 'acp', config: { provider: 'deepseek-official', model: config.defaultModel } }
  ]
}
