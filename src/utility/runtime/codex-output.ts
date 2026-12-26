/** Codex 严格结构化输出不接受开放对象和可选属性。保留业务契约，交由原有宿主解析器核验。 */
export function requiresPromptSchema(value: unknown): boolean {
  if (typeof value !== 'object' || !value || Array.isArray(value)) return true
  const schema = value as Record<string, unknown>
  const props = schema.properties as Record<string, unknown> | undefined
  if (schema.type === 'object' || props || (Array.isArray(schema.type) && schema.type.includes('object'))) {
    if (schema.additionalProperties !== false || !props) return true
    const required = schema.required
    if (!Array.isArray(required) || Object.keys(props).some(key => !required.includes(key))) return true
    if (Object.values(props).some(requiresPromptSchema)) return true
  }
  if (schema.items && requiresPromptSchema(schema.items)) return true
  if (Array.isArray(schema.anyOf) && schema.anyOf.some(requiresPromptSchema)) return true
  return Boolean(schema.oneOf || schema.allOf || schema.$ref)
}

export function codexContractPrompt(text: string, schema: Record<string, unknown>): string {
  return [text, '', '[OUTPUT CONTRACT]', '只输出符合下列 JSON Schema 的 JSON 对象，不要 Markdown 或额外说明。', JSON.stringify(schema)].join('\n')
}
