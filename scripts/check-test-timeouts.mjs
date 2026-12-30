#!/usr/bin/env node
/**
 * 禁止测试里无保护的真实 setTimeout 长等待。
 * 长等待：sleep 形态且延迟 >= 2000ms。
 * 视为有保护：文件启用 fake timers；或该 timer 带 clearTimeout / abort 截止；
 * 或出现在字符串里（子进程脚本）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(SCRIPT_DIR, '..')
const SRC_DIR = path.join(ROOT, 'src')
const LONG_MS = 2000

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (entry.isFile() && /\.test\.[cm]?[jt]sx?$/.test(entry.name)) out.push(full)
  }
  return out
}

function parseDelay(raw) {
  const text = raw.replace(/_/g, '')
  if (!/^\d+$/.test(text)) return null
  return Number(text)
}

function isInsideString(line, index) {
  const before = line.slice(0, index)
  const singles = (before.match(/'/g) ?? []).length
  const doubles = (before.match(/"/g) ?? []).length
  const templates = (before.match(/`/g) ?? []).length
  return singles % 2 === 1 || doubles % 2 === 1 || templates % 2 === 1
}

const violations = []
for (const file of walk(SRC_DIR)) {
  const text = fs.readFileSync(file, 'utf8')
  const rel = path.relative(ROOT, file).split(path.sep).join('/')
  if (/\buseFakeTimers\b/.test(text)) continue
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const match = line.match(/\bsetTimeout\s*\(\s*[^,]+,\s*([0-9_]+)\s*\)/)
    if (!match) continue
    if (isInsideString(line, match.index ?? 0)) continue
    const delay = parseDelay(match[1])
    if (delay == null || delay < LONG_MS) continue
    const window = lines.slice(Math.max(0, i - 3), Math.min(lines.length, i + 6)).join('\n')
    const guarded =
      /\bclearTimeout\b/.test(window) ||
      /\babort\s*\(/.test(window) ||
      /\bAbortController\b/.test(window) ||
      /\.unref\s*\(/.test(window)
    const sleepLike = /new Promise\s*\(/.test(window) || /await\s+/.test(line)
    if (sleepLike && !guarded) {
      violations.push(`${rel}:${i + 1} 无保护的真实 setTimeout 长等待 ${delay}ms`)
    }
  }
}

if (violations.length > 0) {
  console.error(violations.join('\n'))
  process.exit(1)
}
console.log('[check-test-timeouts] PASS: 测试中没有无保护的真实 setTimeout 长等待')
