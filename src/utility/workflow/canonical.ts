/**
 * 稳定序列化与摘要（Workflow Kit V0.1 §5.3、§5.6）。
 *
 * planHash、operationKey 的请求摘要与产物摘要都要跨进程、跨时间可复算：
 * 对象键排序后序列化，数组保持原序，摘要统一用 sha256。纯函数，不依赖运行状态。
 */
import { createHash } from 'node:crypto'

/** 键排序的稳定 JSON 序列化；undefined 属性不写入，数组元素保持原顺序。 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value))
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalValue(item))
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      const item = record[key]
      if (item !== undefined) result[key] = canonicalValue(item)
    }
    return result
  }
  return value
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** 值的内容摘要：同值必同摘要，异值基本不同摘要。 */
export function digestOf(value: unknown): string {
  return sha256Hex(canonicalJson(value))
}
