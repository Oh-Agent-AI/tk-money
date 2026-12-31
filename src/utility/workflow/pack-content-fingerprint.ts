import type { PackContentFingerprint } from '../../shared/workflow/pack-contract'
import { sha256Hex } from './canonical'
import { parsePackJson } from './pack-manifest'

export const MAX_FINGERPRINT_BYTES = 256 * 1024

export function contentFingerprint(value: unknown, projection: PackContentFingerprint): string | undefined {
  if (typeof value !== 'string' || Buffer.byteLength(value) > MAX_FINGERPRINT_BYTES) return undefined
  try {
    const parsed = parsePackJson(Buffer.from(value))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Object.hasOwn(parsed, projection.field)) {
      return undefined
    }
    const field = (parsed as Record<string, unknown>)[projection.field]
    if (typeof field !== 'string') return undefined
    return sha256Hex(field.replace(/\p{P}/gu, '').replace(/\s+/gu, '').toLowerCase())
  } catch {
    return undefined
  }
}
