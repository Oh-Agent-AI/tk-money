import { compilePackSchema } from './pack-schema'
import { sha256Hex } from './canonical'
import { packBytesHash, parsePackJson } from './pack-manifest'

const MAX_RAW_BYTES = 256 * 1024
export type ModelFormatCodec = 'json@1' | 'fenced-json@1'

/**
 * Only the exact, host-selected wire codec may remove an enclosing fence. Preserve
 * raw response and hashes for the caller's receipt, including on rejection. Schema
 * validation supplies no approval; a separate registered validator must check evidence.
 */
export function decodeModelFormat(
  codec: ModelFormatCodec, raw: string, schemaBytes: Buffer
) {
  const rawHash = sha256Hex(raw)
  if (Buffer.byteLength(raw) > MAX_RAW_BYTES) {
    return { ok: false as const, code: 'PACK_MODEL_OUTPUT_LIMIT', evidence: { codec, rawHash, repairs: [] } }
  }
  const fence = codec === 'fenced-json@1' ? /^\s*```json[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$/.exec(raw) : null
  const payload = fence?.[1] ?? raw
  const bytes = Buffer.from(payload)
  const evidence = {
    codec, raw, rawHash, payloadHash: packBytesHash(bytes),
    repairs: fence ? ['removed-enclosing-json-fence'] : []
  }
  try {
    if (codec !== 'json@1' && codec !== 'fenced-json@1') throw new Error('Unknown codec')
    const schema = compilePackSchema(schemaBytes)
    const value = parsePackJson(bytes)
    if (!schema.safeParse(value).success) throw new Error('Schema mismatch')
    return { ok: true as const, value, evidence }
  } catch {
    return { ok: false as const, code: 'PACK_MODEL_OUTPUT_INVALID', evidence }
  }
}
