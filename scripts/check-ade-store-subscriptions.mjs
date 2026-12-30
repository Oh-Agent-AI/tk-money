#!/usr/bin/env node
/**
 * 禁止 renderer 对 useAdeStore 做全对象订阅（无 selector 的 useAdeStore()）。
 * 全对象订阅会在任意 store 字段变化时重渲染整棵组件树。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(SCRIPT_DIR, '..')
const RENDERER_DIR = path.join(ROOT, 'src', 'renderer')

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name) && !/\.test\.[cm]?[jt]sx?$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

const violations = []
for (const file of walk(RENDERER_DIR)) {
  const text = fs.readFileSync(file, 'utf8')
  const rel = path.relative(ROOT, file).split(path.sep).join('/')
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (!/\buseAdeStore\s*\(/.test(line)) continue
    if (/\buseAdeStore\s*\(\s*\)/.test(line)) {
      violations.push(`${rel}:${i + 1} 全对象订阅 useAdeStore()`)
      continue
    }
    // 跨行解构：`} = useAdeStore()` 已覆盖；`useAdeStore(` 后下一非空不是 selector 也算
    if (/\buseAdeStore\s*\(\s*$/.test(line)) {
      const next = lines.slice(i + 1).find((item) => item.trim() !== '')
      if (next && !/^\s*(\(|[A-Za-z_$]|state|store|s\b)/.test(next) && !next.includes('=>')) {
        violations.push(`${rel}:${i + 1} 全对象订阅 useAdeStore(`)
      }
    }
  }
}

if (violations.length > 0) {
  console.error(violations.join('\n'))
  process.exit(1)
}
console.log('[check-ade-store-subscriptions] PASS: renderer 没有 useAdeStore 全对象订阅')
