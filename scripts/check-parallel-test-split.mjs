#!/usr/bin/env node
/**
 * 并行主套件与串行媒体套件拆分的完整性守卫：
 * 1. 所有提到 ffmpeg / ffprobe / libx264 的 *.test.ts 文件必须在 scripts/serial-test-files.mjs 名单中；
 * 2. 名单里的路径必须真实存在、无重复。
 * 防止以后新增 ffmpeg 测试忘记加名单，被带进并行主套件重新引发 x264 线程争抢。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SERIAL_TEST_FILES } from './serial-test-files.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(SCRIPT_DIR, '..')
const SRC_DIR = path.join(ROOT, 'src')

function toPosix(p) {
  return p.split(path.sep).join('/')
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (entry.isFile() && full.endsWith('.test.ts')) out.push(toPosix(path.relative(ROOT, full)))
  }
  return out
}

const serialSet = new Set(SERIAL_TEST_FILES)
const problems = []

if (serialSet.size !== SERIAL_TEST_FILES.length) {
  problems.push('serial-test-files.mjs 名单存在重复条目')
}
for (const rel of SERIAL_TEST_FILES) {
  if (!fs.existsSync(path.join(ROOT, rel))) problems.push(`名单中的文件不存在：${rel}`)
}

const allTests = walk(SRC_DIR)
const mediaRelated = allTests.filter((rel) => /ffmpeg|ffprobe|libx264/i.test(fs.readFileSync(path.join(ROOT, rel), 'utf8')))
const missing = mediaRelated.filter((rel) => !serialSet.has(rel))
if (missing.length > 0) {
  problems.push(
    `以下测试文件提到 ffmpeg/ffprobe/libx264 但未列入串行名单，请加入 scripts/serial-test-files.mjs：\n  - ${missing.join('\n  - ')}`
  )
}

if (problems.length > 0) {
  console.error('[check-parallel-test-split] 并行/串行拆分校验失败：')
  for (const p of problems) console.error(`  - ${p}`)
  process.exit(1)
}

console.log(`[check-parallel-test-split] PASS（并行主套件 ${allTests.length - SERIAL_TEST_FILES.length} 个文件；串行媒体名单 ${SERIAL_TEST_FILES.length} 个文件，完整覆盖 ${mediaRelated.length} 个 ffmpeg/ffprobe/libx264 相关文件）`)
