#!/usr/bin/env node
/**
 * Legacy 会话驱动隔离区边界守卫（退场 SPEC §6/§8 #1）：
 * - 生产代码（非 .test.ts）不得运行时 import / re-export / 动态 import 隔离区 `agent-session/legacy/`；
 * - 纯类型 `import type { ... }` 或全部具名为 `type` 的 import 允许（过渡期最小耦合，随台账清理归零）；
 * - 生产代码不得 `new CodexAppServerSession(`；
 * - `driver-factory.ts` 不得出现 `CodexAppServerSession` 或 `legacy/` 引用。
 *
 * 由 package.json 的 `check:legacy-boundary` 与 `test` 前置命令调用，任何违规退出码为 1。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(SCRIPT_DIR, '..')
const SRC_DIR = path.join(ROOT, 'src')
const QUARANTINE_PREFIX = path.normalize(path.join(SRC_DIR, 'utility', 'agent-session', 'legacy')) + path.sep

function walkTsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkTsFiles(full, out)
    else if (entry.isFile() && full.endsWith('.ts') && !full.endsWith('.d.ts')) out.push(full)
  }
  return out
}

function isLegacySpec(spec) {
  return spec.includes('agent-session/legacy/') || spec.startsWith('./legacy/') || spec.startsWith('../legacy/')
}

function isTypeOnlyImportClause(clause) {
  const t = clause.trim()
  if (t.startsWith('type ')) return true
  const m = t.match(/^\{([\s\S]*)\}$/)
  if (!m) return false
  return m[1].split(',').every((part) => part.trim() === '' || part.trim().startsWith('type '))
}

const violations = []
const files = walkTsFiles(SRC_DIR)
let typeOnlyAllowedCount = 0

for (const file of files) {
  const normalized = path.normalize(file)
  if (normalized.startsWith(QUARANTINE_PREFIX)) continue
  const isTestFile = normalized.includes(`${path.sep}__tests__${path.sep}`) || normalized.endsWith('.test.ts')
  if (isTestFile) continue

  const rel = path.relative(ROOT, file)
  const content = fs.readFileSync(file, 'utf8')

  // 1. runtime import from ... from '...legacy/...'
  const importRe = /\bimport\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g
  let m
  while ((m = importRe.exec(content)) !== null) {
    if (!isLegacySpec(m[2])) continue
    if (isTypeOnlyImportClause(m[1])) {
      typeOnlyAllowedCount += 1
      continue
    }
    const line = content.slice(0, m.index).split('\n').length
    violations.push(`${rel}:${line} 运行时 import 引用了 legacy 隔离区模块 '${m[2]}'`)
  }

  // 2. export ... from '...legacy/...'
  const exportRe = /\bexport\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g
  while ((m = exportRe.exec(content)) !== null) {
    if (!isLegacySpec(m[2])) continue
    const clause = m[1].trim()
    if (clause.startsWith('type ') || isTypeOnlyImportClause(clause)) {
      typeOnlyAllowedCount += 1
      continue
    }
    const line = content.slice(0, m.index).split('\n').length
    violations.push(`${rel}:${line} re-export 引用了 legacy 隔离区模块 '${m[2]}'`)
  }

  // 3. dynamic import('...legacy/...')
  const dynRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  while ((m = dynRe.exec(content)) !== null) {
    if (!isLegacySpec(m[1])) continue
    const line = content.slice(0, m.index).split('\n').length
    violations.push(`${rel}:${line} 动态 import 引用了 legacy 隔离区模块 '${m[1]}'`)
  }

  // 4. 生产代码不得直接实例化 legacy Codex 会话类
  const newRe = /\bnew\s+CodexAppServerSession\s*\(/g
  while ((m = newRe.exec(content)) !== null) {
    const line = content.slice(0, m.index).split('\n').length
    violations.push(`${rel}:${line} 生产代码直接实例化了 legacy CodexAppServerSession`)
  }

  // 5. driver-factory.ts 零 legacy Codex 标识符与 legacy 目录引用
  if (rel.endsWith(path.join('agent-session', 'driver-factory.ts'))) {
    if (/CodexAppServerSession|legacy\//.test(content)) {
      violations.push(`${rel} driver-factory.ts 不得引用 CodexAppServerSession 或 legacy/ 目录`)
    }
  }
}

if (violations.length > 0) {
  console.error(`[check-legacy-boundary] 发现 ${violations.length} 处边界违规：`)
  for (const v of violations) console.error(`  - ${v}`)
  process.exit(1)
}

console.log(`[check-legacy-boundary] PASS（扫描 ${files.length} 个 ts 文件；隔离区外生产代码 0 运行时 legacy 引用；过渡期 type-only 引用 ${typeOnlyAllowedCount} 处）`)
