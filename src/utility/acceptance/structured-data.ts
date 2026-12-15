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

type StructuredDelivery = ReturnType<typeof parseStructuredDelivery>

export function structuredDeliveryToCsv(data: StructuredDelivery): string {
  const quote = (value: z.infer<typeof scalar>): string => {
    const text = value == null ? '' : String(value)
    // Spreadsheet programs may evaluate a quoted cell as a formula.
    const protectedText = typeof value === 'string' &&
      /^[\s\u200B-\u200D\uFEFF]*[=+@-]|^[\t\r\n]/u.test(text.normalize('NFKC')) ? "'" + text : text
    return '"' + protectedText.replace(/"/g, '""') + '"'
  }
  const columns = Object.keys(data.rows[0])
  const rows = [columns.map(quote).join(','), ...data.rows.map((row) => columns.map((column) => quote(row[column])).join(','))]
  const csv = rows.join('\r\n') + '\r\n'
  if (Buffer.byteLength(csv, 'utf8') > 1024 * 1024) throw new Error('CSV 交付超过 1 MiB')
  return csv
}

export function assertStructuredCsv(csv: string): void {
  if (Buffer.byteLength(csv, 'utf8') > 1024 * 1024) throw new Error('CSV 交付超过 1 MiB')
  let index = 0
  let columns = 0
  let expectedColumns = 0
  let rows = 0
  while (index < csv.length) {
    if (csv[index++] !== '"') throw new Error('CSV 交付单元格格式无效')
    for (;;) {
      const char = csv[index++]
      if (char === undefined) throw new Error('CSV 交付包含未闭合的单元格')
      if (char !== '"') continue
      if (csv[index] !== '"') break
      index++
    }
    columns++
    if (csv[index] === ',') {
      index++
      continue
    }
    if (csv.slice(index, index + 2) !== '\r\n') throw new Error('CSV 交付缺少有效的行结束符')
    index += 2
    if (!expectedColumns) expectedColumns = columns
    if (columns !== expectedColumns) throw new Error('CSV 交付各行列数不一致')
    rows++
    columns = 0
  }
  if (rows < 2 || columns !== 0) throw new Error('CSV 交付必须包含表头和至少一行数据')
}
