#!/usr/bin/env node
/**
 * 按改动文件选出受影响的定向单测。
 *
 * 用法：
 *   pnpm test:targets src/utility/scheduler/service.ts
 *   node scripts/test-targets.mjs --run src/utility/bot/manager-runtime.ts
 *
 * 规则：
 * 1. 改动文件本身若是 *.test.ts，直接入选；
 * 2. 沿 import 图反向收集依赖该文件的测试；
 * 3. 目录映射兜底：同目录或约定测试文件名。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(SCRIPT_DIR, '..')
const SRC_DIR = path.join(ROOT, 'src')

function toPosix(p) {
  return p.split(path.sep).join('/')
}

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name)) out.push(full)
  }
  return out
}

function resolveImport(fromFile, specifier) {
  if (!specifier.startsWith('.') && !specifier.startsWith('@shared/') && !specifier.startsWith('@renderer/')) {
    return null
  }
  let base
  if (specifier.startsWith('@shared/')) base = path.join(SRC_DIR, 'shared', specifier.slice('@shared/'.length))
  else if (specifier.startsWith('@renderer/')) base = path.join(SRC_DIR, 'renderer', 'src', specifier.slice('@renderer/'.length))
  else base = path.resolve(path.dirname(fromFile), specifier)
  const candidates = [
    base,
    base + '.ts',
    base + '.tsx',
    base + '.js',
    base + '.mjs',
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx')
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return path.resolve(candidate)
  }
  return null
}

function collectImports(file) {
  const text = fs.readFileSync(file, 'utf8')
  const specs = new Set()
  const patterns = [
    /\bfrom\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g
  ]
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) specs.add(match[1])
  }
  const resolved = []
  for (const specifier of specs) {
    const target = resolveImport(file, specifier)
    if (target) resolved.push(target)
  }
  return resolved
}

function buildReverseGraph(files) {
  const reverse = new Map()
  for (const file of files) reverse.set(file, new Set())
  for (const file of files) {
    for (const dep of collectImports(file)) {
      if (!reverse.has(dep)) reverse.set(dep, new Set())
      reverse.get(dep).add(file)
    }
  }
  return reverse
}

/** 入口与仓储枢纽：除非它们本身被改动，否则不沿反向边继续扩散。 */
const HUB_STOP = new Set([
  path.resolve(ROOT, 'src/utility/index.ts'),
  path.resolve(ROOT, 'src/main/index.ts'),
  path.resolve(ROOT, 'src/preload/index.ts'),
  path.resolve(ROOT, 'src/utility/db/store.ts'),
  path.resolve(ROOT, 'src/utility/db/schema.ts'),
  path.resolve(ROOT, 'src/utility/bot/runtime.ts')
])

function dependentsOf(reverse, start) {
  const seen = new Set()
  const stack = [start]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const next of reverse.get(current) ?? []) {
      if (seen.has(next)) continue
      seen.add(next)
      if (next !== start && HUB_STOP.has(next)) continue
      stack.push(next)
    }
  }
  return seen
}

const DIRECTORY_HINTS = [
  { prefix: 'src/utility/scheduler/', tests: ['src/utility/__tests__/r4-m4-scheduler-hooks.test.ts', 'src/utility/__tests__/opt-1a-scheduler-precheck.test.ts'] },
  { prefix: 'src/utility/db/scheduler.ts', tests: ['src/utility/__tests__/r4-m4-scheduler-hooks.test.ts', 'src/utility/__tests__/opt-1a-scheduler-precheck.test.ts'] },
  { prefix: 'src/shared/scheduler-contracts.ts', tests: ['src/utility/__tests__/r4-m4-scheduler-hooks.test.ts', 'src/utility/__tests__/opt-1a-scheduler-precheck.test.ts'] },
  { prefix: 'src/utility/skills/management-skill-registry.ts', tests: ['src/utility/__tests__/management-skills.test.ts', 'src/utility/__tests__/opt-1b-management-skill-ondemand.test.ts'] },
  { prefix: 'src/utility/bot/manager-runtime.ts', tests: ['src/utility/__tests__/bot-manager-runtime.test.ts', 'src/utility/__tests__/management-skills.test.ts', 'src/utility/__tests__/opt-1b-management-skill-ondemand.test.ts'] },
  { prefix: 'src/utility/db/schema.ts', tests: [] }
]

function migrationTests() {
  const dir = path.join(ROOT, 'src/utility/__tests__')
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir)
    .filter((name) => /^db-migration-v\d+\.test\.ts$/.test(name))
    .map((name) => `src/utility/__tests__/${name}`)
}

function directoryMappedTests(rel) {
  const hits = new Set()
  for (const hint of DIRECTORY_HINTS) {
    if (rel === hint.prefix || rel.startsWith(hint.prefix)) {
      for (const test of hint.tests) hits.add(test)
      if (hint.prefix === 'src/utility/db/schema.ts') {
        for (const test of migrationTests()) hits.add(test)
      }
    }
  }
  const base = path.basename(rel).replace(/\.[cm]?[jt]sx?$/, '')
  const dir = path.dirname(rel)
  const guesses = [
    path.join(dir, `${base}.test.ts`),
    path.join(dir, '__tests__', `${base}.test.ts`),
    path.join('src/utility/__tests__', `${base}.test.ts`),
    path.join('src/renderer/src', dir.replace(/^src\/renderer\/src\/?/, ''), `${base}.test.ts`)
  ]
  for (const guess of guesses) {
    const abs = path.join(ROOT, guess)
    if (fs.existsSync(abs)) hits.add(toPosix(guess))
  }
  return hits
}

export function selectTestTargets(changedFiles) {
  const allFiles = walk(SRC_DIR)
  const reverse = buildReverseGraph(allFiles)
  const selected = new Set()
  for (const input of changedFiles) {
    const abs = path.resolve(ROOT, input)
    const rel = toPosix(path.relative(ROOT, abs))
    if (rel.endsWith('.test.ts') && fs.existsSync(abs)) {
      selected.add(rel)
      continue
    }
    if (fs.existsSync(abs)) {
      for (const dep of dependentsOf(reverse, abs)) {
        const depRel = toPosix(path.relative(ROOT, dep))
        if (depRel.endsWith('.test.ts')) selected.add(depRel)
      }
    }
    for (const mapped of directoryMappedTests(rel)) selected.add(mapped)
  }
  return [...selected].sort()
}

function main() {
  const args = process.argv.slice(2)
  const run = args.includes('--run')
  const files = args.filter((arg) => arg !== '--run')
  if (files.length === 0) {
    console.error('用法：pnpm test:targets <file...>')
    process.exit(2)
  }
  const targets = selectTestTargets(files)
  if (targets.length === 0) {
    console.error('[test-targets] 没有命中任何测试文件')
    process.exit(1)
  }
  for (const target of targets) console.log(target)
  if (!run) return
  const require = createRequire(path.join(ROOT, 'package.json'))
  const vitestCli = path.join(path.dirname(require.resolve('vitest/package.json')), 'vitest.mjs')
  const result = spawnSync(process.execPath, [vitestCli, 'run', ...targets], {
    cwd: ROOT,
    stdio: 'inherit'
  })
  process.exit(typeof result.status === 'number' ? result.status : 1)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
