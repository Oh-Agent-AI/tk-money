import { applyLegacyReceiptWording } from './chat-helpers'

/** 围栏代码块的起止标记（``` 或 ~~~）。 */
const FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})/

/** GFM 表格分隔行单元格，例如 ---、:---:、---:。 */
const SEPARATOR_CELL_PATTERN = /^:?-+:?$/

/** 列表项行首，避免把「- 说明 | 备注」误判成旧表格。 */
const LIST_ITEM_PATTERN = /^([-*+•]|\d+[.)])\s/

/** 按行切分并保留原始行尾，便于原样还原。 */
function splitKeepingEol(text: string): { lines: string[]; eols: string[] } {
  const parts = text.split(/(\r?\n)/)
  const lines: string[] = []
  const eols: string[] = []
  for (let index = 0; index < parts.length; index += 2) {
    lines.push(parts[index])
    eols.push(index + 1 < parts.length ? parts[index + 1] : '')
  }
  return { lines, eols }
}

/** 把行与行尾还原成原文。 */
function joinKeepingEol(lines: string[], eols: string[]): string {
  return lines.map((line, index) => line + (eols[index] ?? '')).join('')
}

/** 取围栏标记；不是围栏行时返回 null。 */
function fenceMarker(line: string): string | null {
  const matched = FENCE_PATTERN.exec(line)
  return matched ? matched[1] : null
}

/** 围栏是否闭合（同类标记且长度不短于起始标记）。 */
function closesFence(line: string, open: string): boolean {
  const marker = fenceMarker(line)
  return marker !== null && marker[0] === open[0] && marker.length >= open.length
}

/** 拆出管道表格的单元格。 */
function splitPipeCells(line: string): string[] {
  const trimmed = line.trim()
  const unwrapped = trimmed.replace(/^\|/, '').replace(/\|$/, '')
  return unwrapped.split('|').map((cell) => cell.trim())
}

/** 是否是 GFM 表格分隔行。 */
function isSeparatorRow(line: string): boolean {
  const cells = splitPipeCells(line)
  return cells.length > 0 && cells.every((cell) => SEPARATOR_CELL_PATTERN.test(cell))
}

/** 是否是旧版「管道表格」的行；单个竖线的列表项不算表格。 */
function isPipeTableRow(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return false
  const pipeCount = (trimmed.match(/\|/g) ?? []).length
  if (pipeCount >= 2) return true
  return pipeCount === 1 && !LIST_ITEM_PATTERN.test(trimmed)
}

/** 依据首行列数补一行 GFM 分隔行。 */
function buildSeparatorRow(headerLine: string): string {
  const columns = Math.max(splitPipeCells(headerLine).length, 1)
  return `| ${Array.from({ length: columns }, () => '---').join(' | ')} |`
}

/** 行首「•」项目符号转成 Markdown 的「- 」；围栏代码块内部不改。 */
export function normalizeLegacyBullets(text: string): string {
  const { lines, eols } = splitKeepingEol(text)
  let openFence: string | null = null
  for (let index = 0; index < lines.length; index += 1) {
    const marker = fenceMarker(lines[index])
    if (openFence) {
      if (marker && closesFence(lines[index], openFence)) openFence = null
      continue
    }
    if (marker) {
      openFence = marker
      continue
    }
    lines[index] = lines[index].replace(/^([ \t]*)•[ \t]*/, '$1- ')
  }
  return joinKeepingEol(lines, eols)
}

/** 旧「无分隔行管道表格」补一行 GFM 分隔行；围栏代码块内部不改。 */
export function normalizeLegacyPipeTables(text: string): string {
  const { lines, eols } = splitKeepingEol(text)
  const outLines: string[] = []
  const outEols: string[] = []
  let openFence: string | null = null
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    const marker = fenceMarker(line)
    if (openFence) {
      outLines.push(line)
      outEols.push(eols[index])
      if (marker && closesFence(line, openFence)) openFence = null
      index += 1
      continue
    }
    if (marker) {
      openFence = marker
      outLines.push(line)
      outEols.push(eols[index])
      index += 1
      continue
    }
    if (!isPipeTableRow(line)) {
      outLines.push(line)
      outEols.push(eols[index])
      index += 1
      continue
    }
    // 收集连续的旧表格行
    let cursor = index
    while (
      cursor < lines.length &&
      isPipeTableRow(lines[cursor]) &&
      fenceMarker(lines[cursor]) === null
    ) {
      cursor += 1
    }
    const needsSeparator =
      cursor - index >= 2 &&
      !isSeparatorRow(lines[index + 1]) &&
      splitPipeCells(lines[index]).length >= 2
    for (let row = index; row < cursor; row += 1) {
      outLines.push(lines[row])
      outEols.push(eols[row])
      if (needsSeparator && row === index) {
        outLines.push(buildSeparatorRow(lines[row]))
        outEols.push(eols[row])
      }
    }
    index = cursor
  }
  return joinKeepingEol(outLines, outEols)
}

/** 解析前把历史正文归一化成标准 Markdown：旧回执措辞、旧项目符号、旧管道表格。 */
export function normalizeChatMarkdownText(text: string): string {
  return normalizeLegacyPipeTables(normalizeLegacyBullets(applyLegacyReceiptWording(text)))
}
