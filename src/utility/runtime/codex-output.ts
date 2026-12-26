const NATIVE_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'anyOf',
  'enum',
  'description',
  'title'
])

const NATIVE_TYPES = new Set(['object', 'string', 'number', 'integer', 'boolean', 'array', 'null'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isScalarEnum(enumValue: unknown, type: string): boolean {
  if (!Array.isArray(enumValue) || enumValue.length === 0) return false
  return enumValue.every((item) => {
    if (type === 'string') return typeof item === 'string'
    if (type === 'number') return typeof item === 'number' && Number.isFinite(item)
    if (type === 'integer') return Number.isInteger(item)
    if (type === 'boolean') return typeof item === 'boolean'
    return false
  })
}

function isNativeNode(value: unknown, allowNullType: boolean): boolean {
  if (!isRecord(value)) return false
  if (!Object.keys(value).every((key) => NATIVE_KEYWORDS.has(key))) return false
  if ('description' in value && typeof value.description !== 'string') return false
  if ('title' in value && typeof value.title !== 'string') return false

  if ('anyOf' in value) {
    if (
      'type' in value ||
      'properties' in value ||
      'required' in value ||
      'additionalProperties' in value ||
      'items' in value ||
      'enum' in value
    ) {
      return false
    }
    return (
      Array.isArray(value.anyOf) &&
      value.anyOf.length > 0 &&
      value.anyOf.every((branch) => isNativeNode(branch, true))
    )
  }

  if (typeof value.type !== 'string' || !NATIVE_TYPES.has(value.type)) return false
  if (value.type === 'null' && !allowNullType) return false

  if (
    value.type !== 'object' &&
    ('properties' in value || 'required' in value || 'additionalProperties' in value)
  ) {
    return false
  }
  if (value.type !== 'array' && 'items' in value) return false
  if ('enum' in value && !isScalarEnum(value.enum, value.type)) return false

  if (value.type === 'object') {
    if (value.additionalProperties !== false || !isRecord(value.properties)) return false
    const propKeys = Object.keys(value.properties)
    if (propKeys.length === 0) return false
    if (!Array.isArray(value.required) || !value.required.every((key) => typeof key === 'string')) {
      return false
    }
    const required = new Set(value.required)
    if (
      required.size !== value.required.length ||
      required.size !== propKeys.length ||
      !propKeys.every((key) => required.has(key))
    ) {
      return false
    }
    return Object.values(value.properties).every((prop) => isNativeNode(prop, false))
  }

  if (value.type === 'array') {
    return value.items !== undefined && isNativeNode(value.items, false)
  }

  return true
}

/**
 * Codex 原生严格 schema 白名单判定（true = 走 Prompt 契约，false = 走原生 --output-schema / outputSchema）。
 * 仅放行：根 type:'object' 且全属性必填（required 与 properties 精确同集、无重复）、additionalProperties:false；
 * 嵌套对象同一规则；数组必有递归兼容的 items；anyOf 非空且分支兼容（{type:'null'} 仅允许作 anyOf 分支）；
 * 标量 enum（与 type 匹配的 string/number/integer/boolean 非空数组）；注解仅 description/title。
 * default、const、format、min/max、pattern、oneOf/allOf/$ref/not/if 及一切未列关键字一律 fail-safe 走 Prompt。
 * 空 properties:{} 也走 Prompt：Codex 对无字段对象的严格契约支持不稳，且原生 schema 无约束收益。
 */
export function requiresPromptSchema(value: unknown): boolean {
  if (!isRecord(value) || value.type !== 'object') return true
  return !isNativeNode(value, false)
}

export function codexContractPrompt(text: string, schema: Record<string, unknown>): string {
  return [text, '', '[OUTPUT CONTRACT]', '只输出符合下列 JSON Schema 的 JSON 对象，不要 Markdown 或额外说明。', JSON.stringify(schema)].join('\n')
}
