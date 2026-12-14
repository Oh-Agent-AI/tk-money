import { readFileSync, statSync } from 'node:fs'
import { z } from 'zod'

const scalar = z.union([z.string(), z.number().finite(), z.boolean(), z.null()])
export const structuredDeliverySchema = z.object({
  schemaVersion: z.literal(1),
  source: z.string().trim().min(1),
  scope: z.string().trim().min(1),
  rows: z.array(z.record(z.string().min(1), scalar)).min(1)
}).strict()

export function parseStructuredDelivery(body: string): z.infer<typeof structuredDeliverySchema> {
  if (Buffer.byteLength(body, 'utf8') > 1024 * 1024) throw new Error('结构化交付超过 1 MiB')
  const data = structuredDeliverySchema.parse(JSON.parse(body))
  const columns = Object.keys(data.rows[0])
  if (!columns.length || data.rows.some((row) =>
    Object.keys(row).length !== columns.length || columns.some((key) => !Object.hasOwn(row, key)))) {
    throw new Error('结构化交付的各行必须使用相同的非空列')
  }
  return data
}

export function readStructuredDelivery(filePath: string): void {
  if (statSync(filePath).size > 1024 * 1024) throw new Error('结构化交付超过 1 MiB')
  parseStructuredDelivery(readFileSync(filePath, 'utf8'))
}
