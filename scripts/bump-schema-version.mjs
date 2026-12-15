#!/usr/bin/env node
/**
 * 新增数据库迁移后，把所有「schema 版本」断言与迁移列表更新到新版本。
 *
 * 用法：node scripts/bump-schema-version.mjs <版本号> <迁移名>
 *   例：node scripts/bump-schema-version.mjs 29 plan_preview_persistence_v29
 *
 * 仓库约定：schema.ts 里每加一个迁移，测试里有十处要跟着改——
 *   - 6 处 `expect(SCHEMA_VERSION).toBe(N)`；
 *   - 1 处从 1 到 N 的连续版本列表（runtime-executor-integration）；
 *   - 2 处 `[版本, '迁移名']` 列表、1 处 `{ version, name }` 列表的最后一项之后追加新迁移。
 * 版本号必须连续：由主责统一分配，不要跳号（见 docs/TK_MONEY_V13_MODEL_ALLOCATION_AND_TASK_PACKS.md）。
 *
 * 只改测试文件，不改 src/utility/db/schema.ts：新迁移本身与 SCHEMA_VERSION 仍需手写。
 * 迁移列表只认「上一版本是最后一项」的写法；列表已是新版本时不会重复追加。
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const version = Number(process.argv[2])
const name = process.argv[3]
if (!Number.isInteger(version) || version < 2 || !name) {
  console.error('用法：node scripts/bump-schema-version.mjs <版本号> <迁移名>')
  process.exit(2)
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (/\.test\.tsx?$/.test(entry.name)) out.push(full)
  }
  return out
}

const root = join(import.meta.dirname, '..')
const allVersions = Array.from({ length: version }, (_, index) => index + 1).join(', ')
const touched = []

for (const file of walk(join(root, 'src'))) {
  const raw = readFileSync(file, 'utf8')
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  let text = raw
  let changes = 0

  text = text.replace(/expect\(SCHEMA_VERSION\)\.toBe\(\d+\)/g, () => {
    changes += 1
    return `expect(SCHEMA_VERSION).toBe(${version})`
  })
  text = text.replace(/expect\(versions\)\.toEqual\(\[[0-9, ]+\]\)/g, () => {
    changes += 1
    return `expect(versions).toEqual([${allVersions}])`
  })
  // [上一版, '上一版迁移名'] 是某个 [版本, 名字] 列表的最后一项：在其后追加新迁移
  const pairLine = new RegExp(String.raw`^([ \t]*)\[${version - 1}, '([a-z0-9_]+)'\](?![,\]])`, 'm')
  text = text.replace(pairLine, (_match, indent, previous) => {
    changes += 1
    return `${indent}[${version - 1}, '${previous}'],\n${indent}[${version}, '${name}']`
  })
  // { version: 上一版, name: '上一版迁移名' } 是某个对象列表的最后一项：在其后追加新迁移
  const objectLine = new RegExp(
    String.raw`^([ \t]*)\{ version: ${version - 1}, name: '([a-z0-9_]+)' \}(?![,\]])`,
    'm'
  )
  text = text.replace(objectLine, (_match, indent, previous) => {
    changes += 1
    return `${indent}{ version: ${version - 1}, name: '${previous}' },\n${indent}{ version: ${version}, name: '${name}' }`
  })

  if (changes === 0 || text === raw) continue
  if (eol === '\r\n') text = text.replace(/\r?\n/g, '\r\n')
  writeFileSync(file, text)
  touched.push(`${relative(root, file)}: ${changes}`)
}

if (touched.length === 0) {
  console.log(`测试已是 v${version}，无需改动。`)
  process.exit(0)
}
console.log(touched.join('\n'))
