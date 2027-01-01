import { z } from 'zod'
import { packBytesHash, parsePackJson } from './pack-manifest'
import { canonicalJson } from './canonical'

const name = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/)
const scalar = z.union([z.string(), z.boolean(), z.number().finite(), z.null()])

/** Closed JSON Schema subset. No references, regexes, coercion, defaults or transforms. */
export function compilePackSchema(bytes: Buffer): z.ZodTypeAny {
  if (bytes.length > 256 * 1024) throw new Error('Schema size limit')
  function compile(value: unknown): z.ZodTypeAny {
    const { type } = z.object({ type: z.enum(['object', 'array', 'string', 'integer', 'number', 'boolean', 'null']) }).parse(value)
    if (type === 'object') {
      const { properties, required } = z.object({
        type: z.literal(type),
        properties: z.record(name, z.unknown()),
        required: z.array(name),
        additionalProperties: z.literal(false)
      }).strict().parse(value)
      const keys = Object.keys(properties)
      const requiredKeys = new Set(required)
      if (keys.length > 64 || required.length !== requiredKeys.size ||
          required.some((key) => !Object.hasOwn(properties, key))) throw new Error('Invalid required properties')
      return z.object(Object.fromEntries(keys.map((key) => {
        const field = compile(properties[key])
        return [key, requiredKeys.has(key) ? field : field.optional()]
      }))).strict()
    }
    if (type === 'array') {
      const { items, maxItems } = z.object({
        type: z.literal(type), items: z.unknown(), maxItems: z.number().int().min(0).max(1024)
      }).strict().parse(value)
      return z.array(compile(items)).max(maxItems)
    }
    const { enum: allowed } = z.object({ type: z.literal(type), enum: z.array(scalar).min(1).max(64).optional() })
      .strict().parse(value)
    const base: z.ZodType<z.infer<typeof scalar>> = {
      string: z.string(), integer: z.number().int().safe(), number: z.number().finite(),
      boolean: z.boolean(), null: z.null()
    }[type]
    if (allowed?.some((item) => !base.safeParse(item).success)) throw new Error('Invalid enum value')
    return allowed ? base.refine((item) => allowed.includes(item)) : base
  }
  return compile(parsePackJson(bytes))
}

export const PACK_SCHEMA_PROMPT_VERSION = 'pack-schema-prompt@1'

/** Host-owned prompt contract from locked, compiled schema bytes. Illustrate only
 * simple unconstrained string objects, without selecting enum/numeric/boolean
 * values that may imply real decisions. Complex contracts get schema only. */
export function packSchemaPrompt(bytes: Buffer) {
  const validator = compilePackSchema(bytes)
  const schema = parsePackJson(bytes) as {
    type: string; properties?: Record<string, {type: string; enum?: unknown}>; required?: string[]
  }
  const schemaJson = canonicalJson(schema)
  let exampleJson: string | undefined
  if (schema.type === 'object' && schema.properties && schema.required &&
      schema.required.length > 0 && Object.keys(schema.properties).length <= 16 &&
      Object.values(schema.properties).every(field => field.type === 'string' && field.enum === undefined)) {
    const example = Object.fromEntries(schema.required.map(key => [key, '<replace with the requested grounded string; example only>']))
    if (validator.safeParse(example).success) exampleJson = canonicalJson(example)
  }
  return Object.freeze({
    version: PACK_SCHEMA_PROMPT_VERSION,
    schemaSha256: packBytesHash(bytes),
    schemaJson,
    ...(exampleJson === undefined ? {} : { exampleJson })
  })
}