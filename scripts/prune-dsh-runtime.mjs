#!/usr/bin/env node
/**
 * TK-Money 内置 DSH 保守瘦身工具（只对指定副本操作；默认 dry-run，--apply 才落盘）。
 *
 * 阶段对应 docs/TK_MONEY_V1.5_EMBEDDED_DSH_SOLUTION_V1.0.md 阶段 1 / 阶段 2：
 *   --level 1：删除包内 *.map、*.d.ts、包顶层 docs/、node-pty 非当前目标平台 prebuilds。
 *   --level 2：包含 level 1，并叠加显式包名白名单裁剪：
 *              @deepseek-ai/dsh-client-ui-*、@deepseek-ai/dsh-experimental-*、
 *              @deepseek-ai/libreoffice-kit(-*)、sherpa-onnx(-*) / sherpa-onnx-node、
 *              @modelcontextprotocol/server（仅 dsh-cua-mcp 使用）。
 *
 * 安全约束：
 *   - 必须显式指定 --runtime 与 --level；拒绝 symlink 根目录，且永不修改仓库原始 resources/dsh-runtime。
 *   - 不删除/不穿透任何 symlink；不触碰白名单外的非候选包，也不做级联反孤儿删除。
 *   - 白名单候选必须同时通过 lock 校验（package-lock.json 路径/版本/包名一致）和保留包引用核查：
 *     ACP 核心闭包（dsh-base、dsh-acp-app、dsh-acp 及 cordis.patch.yml 插件、依赖与静态/动态字面量 import 闭包）
 *     若在任何保留包的 package.json 依赖、JS import/require、YAML 插件引用或 ACP 模板中引用某候选包，
 *     则保留该候选包并在 prune-report.json 写明证据；无法证明可删的一律保留。
 *   - 绝不删除 dsh-base / dsh-acp* / @agentclientprotocol/* / @modelcontextprotocol/client|core / zod 等核心包。
 *   - --apply 后重新生成 THIRD_PARTY_NOTICES.md 并在 provenance.json 追加 pruneHistory，保持 verify 可用。
 *
 * 用法：
 *   node scripts/prune-dsh-runtime.mjs --runtime <副本目录> --level 1|2 [--platform darwin-x64] [--report <path>]
 *   node scripts/prune-dsh-runtime.mjs --runtime <副本目录> --level 1|2 --apply [--platform darwin-x64] [--report <path>]
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  NODE_SOURCE_SHARED,
  collectLicenseSummary,
  sha256File,
  writeNotices
} from './stage-dsh-runtime.mjs'
import { DARWIN_PINS } from './stage-dsh-runtime-darwin.mjs'
import { PINS as WIN_PINS } from './stage-dsh-runtime.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT_PATH = fileURLToPath(import.meta.url)
const REPORT_FILENAME = 'prune-report.json'

export const LEVEL_2_WHITELIST = [
  { id: 'client-ui', label: '@deepseek-ai/dsh-client-ui-*', test: (n) => /^@deepseek-ai\/dsh-client-ui-[a-z0-9-]+$/.test(n) },
  { id: 'experimental', label: '@deepseek-ai/dsh-experimental-*', test: (n) => /^@deepseek-ai\/dsh-experimental-[a-z0-9-]+$/.test(n) },
  {
    id: 'libreoffice-kit',
    label: '@deepseek-ai/libreoffice-kit 及 @deepseek-ai/libreoffice-kit-*',
    test: (n) => n === '@deepseek-ai/libreoffice-kit' || /^@deepseek-ai\/libreoffice-kit-[a-z0-9-]+$/.test(n)
  },
  {
    id: 'sherpa-onnx',
    label: 'sherpa-onnx-node 及 sherpa-onnx-*',
    test: (n) => n === 'sherpa-onnx-node' || /^sherpa-onnx-[a-z0-9-]+$/.test(n)
  },
  { id: 'mcp-server-cua', label: '@modelcontextprotocol/server（仅 CUA）', test: (n) => n === '@modelcontextprotocol/server' }
]

export const PROTECTED_CORE_PACKAGES = [
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-acp',
  '@deepseek-ai/dsh-acp-app',
  '@agentclientprotocol/sdk',
  '@modelcontextprotocol/client',
  '@modelcontextprotocol/core',
  'zod'
]

const PROTECTED_CORE_PREFIXES = ['@agentclientprotocol/', '@deepseek-ai/dsh-llm']

function matchLevel2Rule(name) {
  if (typeof name !== 'string' || !name) return null
  return LEVEL_2_WHITELIST.find((rule) => rule.test(name)) ?? null
}

function isProtectedCoreName(name) {
  if (PROTECTED_CORE_PACKAGES.includes(name)) return true
  return PROTECTED_CORE_PREFIXES.some((prefix) => name.startsWith(prefix))
}

function toPosix(p) {
  return p.split(sep).join('/')
}

function isStrictlyInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child))
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel)
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 去除 JS 注释（保留字符串/模板字面量内容），避免 JSDoc 中的包名误判为 import。 */
export function stripJsComments(code) {
  let out = ''
  let i = 0
  let quote = null
  while (i < code.length) {
    const c = code[i]
    const n = code[i + 1]
    if (quote) {
      out += c
      if (c === '\\') {
        if (i + 1 < code.length) out += code[i + 1]
        i += 2
        continue
      }
      if (c === quote) quote = null
      i += 1
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c
      out += c
      i += 1
      continue
    }
    if (c === '/' && n === '/') {
      while (i < code.length && code[i] !== '\n') i += 1
      continue
    }
    if (c === '/' && n === '*') {
      i += 2
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    out += c
    i += 1
  }
  return out
}

export function extractLiteralImports(code) {
  const clean = stripJsComments(code)
  const specs = []
  const patterns = [
    /(?:^|[\s;{}()])import\s+(?:[\s\S]*?\s+from\s+)?["']([^"'\n]+)["']/g,
    /(?:^|[\s;{}])export\s+(?:\*|\{[^}]*\})\s+from\s+["']([^"'\n]+)["']/g,
    /\bimport\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/g
  ]
  for (const re of patterns) {
    for (const m of clean.matchAll(re)) specs.push(m[1])
  }
  return specs
}

function packageNameOfSpecifier(spec) {
  if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:') || spec.startsWith('file:') || spec.startsWith('#')) {
    return null
  }
  const parts = spec.split('/')
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

function measurePath(target) {
  let lst
  try {
    lst = lstatSync(target)
  } catch {
    return { bytes: 0, files: 0 }
  }
  if (lst.isSymbolicLink()) return { bytes: lst.size, files: 1 }
  if (!lst.isDirectory()) return { bytes: lst.size, files: 1 }
  let bytes = 0
  let files = 0
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const full = join(target, entry.name)
    if (entry.isSymbolicLink()) {
      try {
        const sl = lstatSync(full)
        bytes += sl.size
        files += 1
      } catch {
        // ignore broken links
      }
    } else if (entry.isDirectory()) {
      const sub = measurePath(full)
      bytes += sub.bytes
      files += sub.files
    } else if (entry.isFile()) {
      bytes += lstatSync(full).size
      files += 1
    }
  }
  return { bytes, files }
}

function measureRuntimeTree(root) {
  let bytes = 0
  let files = 0
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (dir === root && entry.name === REPORT_FILENAME) continue
      const full = join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        try {
          const sl = lstatSync(full)
          bytes += sl.size
          files += 1
        } catch {
          // ignore
        }
      } else if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        bytes += lstatSync(full).size
        files += 1
      }
    }
  }
  walk(root)
  return { bytes, files }
}

/** 只沿 node_modules 目录遍历包目录，记录所有已安装包（含嵌套 node_modules）。 */
function scanInstalledPackages(root) {
  const packages = []
  const byDir = new Map()

  const recordPkgDir = (dir) => {
    const st = lstatSync(dir)
    const pjPath = join(dir, 'package.json')
    let pkg = null
    if (existsSync(pjPath)) {
      try {
        pkg = JSON.parse(readFileSync(pjPath, 'utf8'))
      } catch {
        pkg = null
      }
    }
    if (pkg && typeof pkg.name === 'string' && pkg.name) {
      const rec = {
        dir: resolve(dir),
        relDir: toPosix(relative(root, dir)),
        name: pkg.name,
        version: typeof pkg.version === 'string' ? pkg.version : null,
        pkg,
        isSymlink: st.isSymbolicLink()
      }
      packages.push(rec)
      byDir.set(rec.dir, rec)
      if (!rec.isSymlink) {
        const nested = join(dir, 'node_modules')
        if (existsSync(nested) && statSync(nested).isDirectory()) visitNodeModules(nested)
      }
    }
  }

  const visitScope = (scopeDir) => {
    for (const entry of readdirSync(scopeDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const full = join(scopeDir, entry.name)
      try {
        if (lstatSync(full).isSymbolicLink() || entry.isDirectory()) recordPkgDir(full)
      } catch {
        // ignore unreadable entry
      }
    }
  }

  const visitNodeModules = (nmDir) => {
    let entries
    try {
      entries = readdirSync(nmDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = join(nmDir, entry.name)
      try {
        if (entry.name.startsWith('@') && entry.isDirectory()) visitScope(full)
        else if (entry.isDirectory() || lstatSync(full).isSymbolicLink()) recordPkgDir(full)
      } catch {
        // ignore unreadable entry
      }
    }
  }

  const topNm = join(root, 'node_modules')
  if (existsSync(topNm)) visitNodeModules(topNm)
  packages.sort((a, b) => a.relDir.localeCompare(b.relDir))
  return { packages, byDir }
}

function resolveInstalledPackageDir(depName, fromPkgDir, runtimeRoot) {
  let cursor = resolve(fromPkgDir)
  const root = resolve(runtimeRoot)
  while (isStrictlyInside(root, cursor) || cursor === root) {
    const cand = join(cursor, 'node_modules', depName)
    if (existsSync(join(cand, 'package.json'))) return resolve(cand)
    if (cursor === root) break
    const next = dirname(cursor)
    if (next === cursor) break
    cursor = next
  }
  const top = join(root, 'node_modules', depName)
  return existsSync(join(top, 'package.json')) ? resolve(top) : null
}

function findOwningPackageDir(fileAbs, root) {
  let cursor = dirname(fileAbs)
  while (isStrictlyInside(root, cursor)) {
    if (existsSync(join(cursor, 'package.json'))) return cursor
    cursor = dirname(cursor)
  }
  return root
}

function readAcpTemplateBundles(root) {
  const candidates = [
    join(root, 'node_modules', '@deepseek-ai', 'dsh-official-bundles', 'lib', 'index.js')
  ]
  for (const file of candidates) {
    if (!existsSync(file)) continue
    try {
      const txt = readFileSync(file, 'utf8')
      const m = /\bacp\s*:\s*\{\s*bundles\s*:\s*\[([^\]]*)\]/.exec(txt)
      if (m) {
        return [...m[1].matchAll(/["']([^"']+)["']/g)].map((x) => x[1])
      }
    } catch {
      // fallback below
    }
  }
  return null
}

function parsePluginNamesFromYaml(text) {
  const names = new Set()
  for (const m of text.matchAll(/name\s*:\s*['"]?(@?[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)?)['"]?/g)) {
    names.add(m[1])
  }
  return names
}

function scanPackageDepAndPatchRefs(pkgDir) {
  const pjPath = join(pkgDir, 'package.json')
  const pj = existsSync(pjPath) ? JSON.parse(readFileSync(pjPath, 'utf8')) : {}
  const depRefs = []
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const dep of Object.keys(pj[field] || {})) depRefs.push({ field, dep })
  }
  const pluginNames = new Set()
  const yamlTexts = []
  const patchRel = pj.dsh?.bundle?.patch
  const ymlPaths = []
  if (patchRel && typeof patchRel === 'string') ymlPaths.push(resolve(pkgDir, patchRel))
  for (const f of readdirSync(pkgDir)) {
    if (/\.ya?ml$/.test(f)) ymlPaths.push(join(pkgDir, f))
  }
  for (const ymlPath of [...new Set(ymlPaths)]) {
    if (!ymlPath.startsWith(pkgDir) || !existsSync(ymlPath)) continue
    try {
      const text = readFileSync(ymlPath, 'utf8')
      yamlTexts.push({ file: ymlPath, text })
      for (const n of parsePluginNamesFromYaml(text)) pluginNames.add(n)
    } catch {
      // ignore unreadable yaml
    }
  }
  return { pj, depRefs, pluginNames: [...pluginNames], yamlTexts }
}

function resolvePackageExportFile(pkgDir, subpath) {
  const pjPath = join(pkgDir, 'package.json')
  if (!existsSync(pjPath)) return null
  const pj = JSON.parse(readFileSync(pjPath, 'utf8'))
  const pickDefault = (value) => {
    if (!value) return null
    if (typeof value === 'string') return value
    if (typeof value === 'object') {
      for (const key of ['node', 'import', 'default', 'require']) {
        if (value[key]) {
          const r = pickDefault(value[key])
          if (r) return r
        }
      }
    }
    return null
  }
  let rel = null
  if (pj.exports && typeof pj.exports === 'object') {
    if (subpath in pj.exports) rel = pickDefault(pj.exports[subpath])
    else {
      for (const [k, v] of Object.entries(pj.exports)) {
        if (k.includes('*')) {
          const pre = k.split('*')[0]
          const post = k.split('*')[1] || ''
          if (subpath.startsWith(pre) && subpath.endsWith(post)) {
            const target = pickDefault(v)
            if (target) {
              rel = target.replace('*', subpath.slice(pre.length, subpath.length - post.length))
              break
            }
          }
        }
      }
    }
  }
  if (!rel) rel = subpath === '.' ? pj.main || './index.js' : subpath
  const rootDir = resolve(pkgDir)
  let full = resolve(rootDir, rel)
  if (full !== rootDir && !isStrictlyInside(rootDir, full)) return null
  for (const c of [full, `${full}.js`, `${full}.mjs`, `${full}.cjs`, join(full, 'index.js')]) {
    if (existsSync(c) && statSync(c).isFile()) return c
  }
  return null
}

function resolveLocalModuleFile(spec, fromFile) {
  const base = resolve(dirname(fromFile), spec)
  for (const c of [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, join(base, 'index.js')]) {
    if (existsSync(c) && statSync(c).isFile()) return c
  }
  return null
}

function resolveSubpathInPackage(depDir, specPkgName, spec) {
  const sub = spec === specPkgName ? '.' : './' + spec.slice(specPkgName.length + 1)
  return resolvePackageExportFile(depDir, sub)
}

/** 从入口文件集合出发追踪宿主 JS 模块图（不扫描未被宿主入口引用的浏览器 client.js / 静态资源）。 */
function collectHostModuleGraph(root, seedFiles, shared = null) {
  const seenFiles = shared?.seenFiles ?? new Set()
  const queue = [...seedFiles].filter((f) => !seenFiles.has(f))
  const candidateImports = shared?.candidateImports ?? []
  const importedNonCandidateNames = shared?.importedNonCandidateSet ?? new Set()

  while (queue.length) {
    const file = queue.shift()
    if (seenFiles.has(file)) continue
    seenFiles.add(file)
    let txt
    try {
      txt = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const spec of extractLiteralImports(txt)) {
      if (spec.startsWith('.') || spec.startsWith('/')) {
        const local = resolveLocalModuleFile(spec, file)
        if (local && isStrictlyInside(root, local) && !seenFiles.has(local)) queue.push(local)
        continue
      }
      const pkgName = packageNameOfSpecifier(spec)
      if (!pkgName) continue
      if (matchLevel2Rule(pkgName)) {
        candidateImports.push({ pkgName, spec, fromFile: toPosix(relative(root, file)) })
        continue
      }
      importedNonCandidateNames.add(pkgName)
      const depDir = resolveInstalledPackageDir(pkgName, dirname(file), root)
      if (depDir) {
        const targetFile = resolveSubpathInPackage(depDir, pkgName, spec)
        if (targetFile && !seenFiles.has(targetFile)) queue.push(targetFile)
      }
    }
  }
  return { files: [...seenFiles], candidateImports, importedNonCandidateSet: importedNonCandidateNames, importedNonCandidateNames: [...importedNonCandidateNames] }
}

export function planDshRuntimePrune(options = {}) {
  const runtimeInput = options.runtimeDir
  if (!runtimeInput) throw new Error('必须显式指定 runtimeDir（--runtime）')
  const root = resolve(runtimeInput)
  const level = Number(options.level)
  if (![1, 2].includes(level)) throw new Error('--level 必须为 1 或 2')
  const platform = options.platform || `${process.platform}-${process.arch}`

  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`找不到 runtime 目录：${root}`)
  const manifestPath = join(root, 'manifest.json')
  if (!existsSync(manifestPath)) throw new Error(`缺少 manifest.json，拒绝操作非 runtime 目录：${root}`)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const entryRel = manifest.entry || 'node_modules/@deepseek-ai/dsh/lib/bin.js'

  const { packages, byDir } = scanInstalledPackages(root)
  const nameIndex = new Map()
  for (const p of packages) {
    if (!nameIndex.has(p.name)) nameIndex.set(p.name, [])
    nameIndex.get(p.name).push(p)
  }

  let lockPackages = null
  const lockPath = join(root, 'package-lock.json')
  if (existsSync(lockPath)) {
    try {
      const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
      if (lock && lock.packages && typeof lock.packages === 'object') lockPackages = lock.packages
    } catch {
      lockPackages = null
    }
  }

  const acpTemplateBundles = readAcpTemplateBundles(root) ?? ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app']
  const anchorNames = [...new Set([...acpTemplateBundles, '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app', '@deepseek-ai/dsh-acp'])]
  const templateCandidateNames = anchorNames.filter((n) => matchLevel2Rule(n) && !isProtectedCoreName(n))

  // 1) 非候选包依赖闭包：核心 ACP bundle 的 package.json 依赖 + cordis.patch.yml 插件闭包（不沿候选包扩散）
  const retainedDirs = new Map()
  const metaByDir = new Map()
  const queue = []
  const enqueueRetainedDir = (dir, isRootCli = false) => {
    if (!dir || retainedDirs.has(dir)) return
    const rec = byDir.get(dir)
    const name = rec?.name ?? null
    if (name && matchLevel2Rule(name) && !isProtectedCoreName(name)) return
    retainedDirs.set(dir, { rec, isRootCli })
    queue.push(dir)
  }

  for (const anchor of anchorNames) {
    const dir = resolveInstalledPackageDir(anchor, root, root)
    if (dir) enqueueRetainedDir(dir, false)
  }
  const entryAbs = join(root, entryRel)
  const cliPkgDir = existsSync(entryAbs)
    ? findOwningPackageDir(entryAbs, root)
    : resolveInstalledPackageDir(manifest.package ?? '@deepseek-ai/dsh', root, root)
  if (cliPkgDir && cliPkgDir !== root) enqueueRetainedDir(cliPkgDir, true)

  while (queue.length) {
    const dir = queue.shift()
    const meta = scanPackageDepAndPatchRefs(dir)
    metaByDir.set(dir, meta)
    if (retainedDirs.get(dir)?.isRootCli) continue
    for (const n of [...meta.depRefs.map((d) => d.dep), ...meta.pluginNames]) {
      const pkgName = n.startsWith('@') ? n.split('/').slice(0, 2).join('/') : n.split('/')[0]
      if (!pkgName || matchLevel2Rule(pkgName)) continue
      const depDir = resolveInstalledPackageDir(pkgName, dir, root)
      if (depDir) enqueueRetainedDir(depDir, false)
    }
  }

  // 2) 宿主 JS 模块图：CLI 入口 + 各保留包的包入口 + patch 中插件入口，追踪 import/require
  const seedFiles = new Set()
  if (existsSync(entryAbs)) seedFiles.add(entryAbs)
  const retainedNonCandidateList = [...retainedDirs.entries()]
    .map(([dir, m]) => ({ dir, name: m.rec?.name ?? '@deepseek-ai/dsh', rec: m.rec, isRootCli: m.isRootCli }))
    .sort((a, b) => a.dir.localeCompare(b.dir))

  for (const item of retainedNonCandidateList) {
    if (item.isRootCli) continue
    const mainEntry = resolvePackageExportFile(item.dir, '.')
    if (mainEntry) seedFiles.add(mainEntry)
    for (const pluginSpec of metaByDir.get(item.dir)?.pluginNames ?? []) {
      const pluginPkg = packageNameOfSpecifier(pluginSpec) ?? pluginSpec
      if (matchLevel2Rule(pluginPkg)) continue
      const target = resolveSubpathInPackage(item.dir, item.name, pluginSpec)
      if (target) seedFiles.add(target)
    }
  }

  const candidateBlockersByName = new Map()
  const addBlocker = (name, reason) => {
    if (!candidateBlockersByName.has(name)) candidateBlockersByName.set(name, [])
    if (!candidateBlockersByName.get(name).includes(reason)) candidateBlockersByName.get(name).push(reason)
  }
  for (const name of templateCandidateNames) {
    addBlocker(name, `acp-template-bundle: ACP profile 模板声明的 bundle (${name})`)
  }

  const graphState = { seenFiles: new Set(), candidateImports: [], importedNonCandidateSet: new Set() }
  collectHostModuleGraph(root, [...seedFiles], graphState)
  for (const imp of graphState.candidateImports) {
    addBlocker(imp.pkgName, `import: ${imp.fromFile} 导入 ${imp.spec}`)
  }
  // 宿主模块图中 import 到的非候选包也视为保留包，并展开其依赖闭包与入口 import 核查（共享已读文件集合）
  const extraQueue = [...graphState.importedNonCandidateSet]
  const processedExtra = new Set()
  const recordedBlockerCount = { n: graphState.candidateImports.length }
  while (extraQueue.length) {
    const pkgName = extraQueue.shift()
    if (!pkgName || matchLevel2Rule(pkgName) || processedExtra.has(pkgName)) continue
    processedExtra.add(pkgName)
    const dir = resolveInstalledPackageDir(pkgName, root, root)
    if (!dir) continue
    if (!retainedDirs.has(dir)) {
      retainedDirs.set(dir, { rec: byDir.get(dir), isRootCli: false })
      retainedNonCandidateList.push({ dir, name: byDir.get(dir)?.name ?? pkgName, rec: byDir.get(dir), isRootCli: false })
      const meta = scanPackageDepAndPatchRefs(dir)
      metaByDir.set(dir, meta)
      for (const d of meta.depRefs.map((x) => x.dep)) extraQueue.push(d)
      for (const p of meta.pluginNames) extraQueue.push(packageNameOfSpecifier(p) ?? p)
      const entryFile = resolvePackageExportFile(dir, '.')
      if (entryFile) collectHostModuleGraph(root, [entryFile], graphState)
      for (const n of graphState.importedNonCandidateSet) extraQueue.push(n)
      for (const imp of graphState.candidateImports.slice(recordedBlockerCount.n)) {
        addBlocker(imp.pkgName, `import: ${imp.fromFile} 导入 ${imp.spec}`)
      }
      recordedBlockerCount.n = graphState.candidateImports.length
    }
  }

  for (const item of retainedNonCandidateList) {
    const meta = metaByDir.get(item.dir)
    if (!meta) continue
    if (!item.isRootCli) {
      for (const { field, dep } of meta.depRefs) {
        if (matchLevel2Rule(dep)) {
          addBlocker(dep, `dependency-declared: ${item.name} 的 package.json ${field} 声明依赖 ${dep}`)
        }
      }
    }
    for (const { file, text } of meta.yamlTexts) {
      const foundNames = new Set()
      for (const m of text.matchAll(/@deepseek-ai\/(?:dsh-client-ui-[a-z0-9-]+|dsh-experimental-[a-z0-9-]+|libreoffice-kit[a-z0-9-]*)|sherpa-onnx[a-z0-9-]*|@modelcontextprotocol\/server/g)) {
        foundNames.add(m[0])
      }
      for (const name of foundNames) {
        const bounded = new RegExp(`(^|[^a-zA-Z0-9_/-])${escapeRegExp(name)}(?![a-zA-Z0-9_-])`, 'm')
        if (bounded.test(text)) {
          addBlocker(name, `yaml-reference: ${item.name} 的 ${toPosix(relative(item.dir, file))} 引用 ${name}`)
        }
      }
    }
  }
  retainedNonCandidateList.sort((a, b) => a.dir.localeCompare(b.dir))

  const candidatePackages = level >= 2 ? packages.filter((p) => matchLevel2Rule(p.name)) : []
  const removedLevel2Dirs = new Set()
  const level2Removed = []
  const level2Kept = []

  for (const cand of candidatePackages) {
    const reasons = []
    const rule = matchLevel2Rule(cand.name)
    const lockKey = cand.relDir
    const lockEntry = lockPackages ? lockPackages[lockKey] : null
    const lockVerified = Boolean(
      lockEntry &&
        lockEntry.version === cand.version &&
        lockKey.endsWith(`node_modules/${cand.name}`)
    )
    if (isProtectedCoreName(cand.name)) reasons.push('protected-core: 核心保护包禁止删除')
    if (cand.isSymlink) reasons.push('symlink-package: 包目录是 symlink，不触碰')
    if (!lockPackages) reasons.push('lock-unavailable: package-lock.json 缺失或不可解析，无法从 lock 校验')
    else if (!lockVerified) reasons.push(`lock-mismatch: ${lockKey} 在 package-lock.json 中不存在或版本不符`)
    const refReasons = candidateBlockersByName.get(cand.name) ?? []
    for (const r of refReasons) reasons.push(r)

    const size = measurePath(cand.dir)
    if (reasons.length === 0) {
      removedLevel2Dirs.add(cand.dir)
      level2Removed.push({
        name: cand.name,
        version: cand.version,
        path: cand.relDir,
        rule: rule.id,
        bytes: size.bytes,
        files: size.files,
        lockVerified
      })
    } else {
      level2Kept.push({
        name: cand.name,
        version: cand.version,
        path: cand.relDir,
        rule: rule.id,
        bytes: size.bytes,
        files: size.files,
        lockVerified,
        reasons
      })
    }
  }

  // Level 1：目录级删除项先收集（docs/ 与 node-pty 非当前平台 prebuilds），跳过已删包内部，避免重复计字节
  const dirRemovals = []
  const coveredByDir = (absPath) => {
    for (const d of removedLevel2Dirs) if (isStrictlyInside(d, absPath) || d === absPath) return true
    for (const d of dirRemovals) if (isStrictlyInside(d.path, absPath) || d.path === absPath) return true
    return false
  }

  if (level >= 1) {
    for (const pkg of packages) {
      if (coveredByDir(pkg.dir)) continue
      const docsDir = join(pkg.dir, 'docs')
      if (existsSync(docsDir) && lstatSync(docsDir).isDirectory()) {
        const size = measurePath(docsDir)
        dirRemovals.push({
          path: docsDir,
          relPath: toPosix(relative(root, docsDir)),
          kind: 'package-docs',
          rule: 'top-level-docs',
          bytes: size.bytes,
          files: size.files
        })
      }
      if (pkg.name === 'node-pty') {
        const prebuilds = join(pkg.dir, 'prebuilds')
        if (existsSync(prebuilds) && lstatSync(prebuilds).isDirectory()) {
          for (const entry of readdirSync(prebuilds, { withFileTypes: true })) {
            const full = join(prebuilds, entry.name)
            if (entry.isDirectory() && !entry.isSymbolicLink() && entry.name !== platform) {
              const size = measurePath(full)
              dirRemovals.push({
                path: full,
                relPath: toPosix(relative(root, full)),
                kind: 'node-pty-prebuild',
                rule: 'node-pty-noncurrent-prebuild',
                platform: entry.name,
                targetPlatform: platform,
                bytes: size.bytes,
                files: size.files
              })
            }
          }
        }
      }
    }
  }

  // 单文件删除项（.map / .d.ts），跳过所有目录级删除项内部
  const fileRemovals = []
  if (level >= 1) {
    const walkFiles = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (dir === root && entry.name === REPORT_FILENAME) continue
        if (entry.isSymbolicLink()) continue
        const full = join(dir, entry.name)
        if (coveredByDir(full)) continue
        if (entry.isDirectory()) {
          walkFiles(full)
        } else if (entry.isFile()) {
          const isMap = entry.name.endsWith('.map')
          const isDts = entry.name.endsWith('.d.ts')
          if (isMap || isDts) {
            fileRemovals.push({
              path: full,
              relPath: toPosix(relative(root, full)),
              kind: isMap ? 'source-map' : 'typescript-declaration',
              rule: isMap ? 'source-map' : 'typescript-declaration',
              bytes: lstatSync(full).size,
              files: 1
            })
          }
        }
      }
    }
    walkFiles(root)
  }

  const allRemovals = [
    ...level2Removed.map((r) => ({ ...r, absPath: join(root, r.path), kind: 'whitelist-package', isPackage: true })),
    ...dirRemovals.map((r) => ({ ...r, absPath: r.path, isPackage: false })),
    ...fileRemovals.map((r) => ({ ...r, absPath: r.path, isPackage: false }))
  ]
  for (const r of allRemovals) {
    if (!isStrictlyInside(root, r.absPath)) throw new Error(`拒绝删除 runtime 外路径：${r.absPath}`)
  }

  const removedBytes = allRemovals.reduce((sum, r) => sum + r.bytes, 0)
  const removedFiles = allRemovals.reduce((sum, r) => sum + r.files, 0)
  const before = measureRuntimeTree(root)

  const summarizeRule = (items) => ({
    count: items.length,
    bytes: items.reduce((s, x) => s + x.bytes, 0),
    files: items.reduce((s, x) => s + x.files, 0)
  })

  const retainedSet = new Set()
  for (const p of packages) {
    if (!removedLevel2Dirs.has(p.dir)) retainedSet.add(`${p.name}@${p.version ?? 'unknown'}`)
  }
  const retainedPackageList = [...retainedSet].sort().map((key) => {
    const idx = key.lastIndexOf('@')
    return { name: key.slice(0, idx), version: key.slice(idx + 1) }
  })

  const coreCheck = PROTECTED_CORE_PACKAGES.map((name) => ({
    name,
    presentBefore: nameIndex.has(name),
    retainedAfter: packages.some((p) => p.name === name && !removedLevel2Dirs.has(p.dir))
  }))

  const report = {
    schemaVersion: 1,
    mode: options.apply ? 'apply' : 'dry-run',
    level,
    platform,
    runtimeDir: root,
    nodeSource: manifest.nodeSource ?? 'private',
    generatedAt: new Date().toISOString(),
    sizes: {
      beforeBytes: before.bytes,
      beforeFiles: before.files,
      afterBytes: before.bytes - removedBytes,
      afterFiles: before.files - removedFiles,
      projected: !options.apply,
      deletedItemsBytes: removedBytes,
      deletedItemsFiles: removedFiles,
      netSavedBytes: removedBytes
    },
    level1:
      level >= 1
        ? {
            sourceMaps: summarizeRule(fileRemovals.filter((r) => r.kind === 'source-map')),
            typeDeclarations: summarizeRule(fileRemovals.filter((r) => r.kind === 'typescript-declaration')),
            topLevelDocs: summarizeRule(dirRemovals.filter((r) => r.kind === 'package-docs')),
            nodePtyNonCurrentPrebuilds: summarizeRule(dirRemovals.filter((r) => r.kind === 'node-pty-prebuild')),
            removedPaths: [
              ...dirRemovals.map((d) => d.relPath),
              ...fileRemovals.map((f) => f.relPath)
            ]
          }
        : null,
    level2:
      level >= 2
        ? {
            whitelist: LEVEL_2_WHITELIST.map((r) => r.label),
            lockFileChecked: Boolean(lockPackages),
            rootCliDependencyCatalogExempt:
              '根包 @deepseek-ai/dsh 的 package.json dependencies 含可选 UI/实验 bundle 目录声明；仅豁免该根包的 dependencies 列表，其 JS import 与 YAML 引用仍纳入阻断核查。',
            acpTemplateBundles,
            retainedNonCandidatePackageCount: retainedNonCandidateList.length,
            candidatePackageDirsFound: candidatePackages.length,
            removedPackageCount: level2Removed.length,
            keptCandidatePackageCount: level2Kept.length,
            removedBytes: level2Removed.reduce((s, r) => s + r.bytes, 0),
            removedPackages: level2Removed.map(({ absPath, ...rest }) => rest),
            keptPackages: level2Kept
          }
        : null,
    protectedCoreCheck: coreCheck,
    retainedPackageCount: retainedPackageList.length,
    retainedPackages: retainedPackageList
  }

  return { report, removals: allRemovals }
}

function cleanDanglingSymlinks(root) {
  const removed = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        if (!existsSync(full)) {
          removed.push({ path: toPosix(relative(root, full)), target: (() => { try { return readlinkSync(full) } catch { return null } })() })
          rmSync(full, { force: true })
        }
      } else if (entry.isDirectory()) {
        walk(full)
      }
    }
  }
  walk(root)
  return removed.sort((a, b) => a.path.localeCompare(b.path))
}

function removeEmptyScopeDirs(root) {
  const cleanNodeModules = (nmDir) => {
    if (!existsSync(nmDir)) return
    for (const entry of readdirSync(nmDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const full = join(nmDir, entry.name)
      if (entry.name.startsWith('@')) {
        if (readdirSync(full).length === 0) rmdirSync(full)
      } else {
        const nested = join(full, 'node_modules')
        if (existsSync(nested)) cleanNodeModules(nested)
      }
    }
  }
  cleanNodeModules(join(root, 'node_modules'))
}

export function pruneDshRuntime(options = {}) {
  const root = resolve(options.runtimeDir)
  if (options.apply) {
    const lst = lstatSync(root)
    if (lst.isSymbolicLink()) throw new Error(`拒绝 --apply 到 symlink runtime 目录：${root}`)
    const originalPath = join(REPO_ROOT, 'resources', 'dsh-runtime')
    if (existsSync(originalPath)) {
      const realRoot = realpathSync(root)
      const realOriginal = realpathSync(originalPath)
      if (realRoot === realOriginal) {
        throw new Error(`拒绝修改仓库原始 resources/dsh-runtime（请复制到临时目录后再 --apply）：${realOriginal}`)
      }
    }
  }

  const { report, removals } = planDshRuntimePrune(options)
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'))
  const entryAbs = resolve(root, manifest.entry)

  if (options.apply) {
    for (const item of removals) {
      rmSync(item.absPath, { recursive: true, force: true })
    }
    removeEmptyScopeDirs(root)
    report.cleanup = { removedDanglingSymlinks: cleanDanglingSymlinks(root) }
    if (!existsSync(entryAbs)) {
      throw new Error(`裁剪后 DSH 入口丢失（fail-closed）：${entryAbs}`)
    }
    for (const core of report.protectedCoreCheck) {
      if (core.presentBefore && !core.retainedAfter) {
        throw new Error(`裁剪后核心保护包丢失：${core.name}`)
      }
    }

    const pins = manifest.platform === 'darwin-x64' ? DARWIN_PINS : WIN_PINS
    const nodeSource = manifest.nodeSource === NODE_SOURCE_SHARED ? NODE_SOURCE_SHARED : 'private'
    const summary = collectLicenseSummary(join(root, 'node_modules'))
    writeNotices(root, summary, pins, { nodeSource })

    const provenancePath = join(root, 'provenance.json')
    if (existsSync(provenancePath)) {
      try {
        const provenance = JSON.parse(readFileSync(provenancePath, 'utf8'))
        provenance.dependencyCount = summary.packages.length
        provenance.missingLicenseCount = summary.noLicense.length
        provenance.noticesSha256 = sha256File(join(root, 'THIRD_PARTY_NOTICES.md'))
        const historyEntry = {
          level: report.level,
          appliedAt: report.generatedAt,
          removedItemsBytes: report.sizes.deletedItemsBytes,
          removedItemsFiles: report.sizes.deletedItemsFiles,
          removedWhitelistPackageCount: report.level2?.removedPackageCount ?? 0,
          platform: report.platform
        }
        provenance.pruneHistory = Array.isArray(provenance.pruneHistory)
          ? [...provenance.pruneHistory, historyEntry]
          : [historyEntry]
        writeFileSync(provenancePath, JSON.stringify(provenance, null, 2) + '\n', 'utf8')
      } catch {
        report.warnings = [...(report.warnings ?? []), 'provenance.json 更新失败（原文件不可解析）']
      }
    }

    const after = measureRuntimeTree(root)
    report.sizes.afterBytes = after.bytes
    report.sizes.afterFiles = after.files
    report.sizes.projected = false
    report.sizes.netSavedBytes = report.sizes.beforeBytes - after.bytes
  }

  const reportPath = options.reportPath ? resolve(options.reportPath) : join(root, REPORT_FILENAME)
  mkdirSync(dirname(reportPath), { recursive: true })
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
  return { report, reportPath }
}

function parseCliArgs(argv) {
  const options = { apply: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => {
      const v = argv[i + 1]
      if (!v) throw new Error(`${arg} 需要参数`)
      i += 1
      return v
    }
    if (arg === '--runtime') options.runtimeDir = next()
    else if (arg === '--level') options.level = next()
    else if (arg === '--platform') options.platform = next()
    else if (arg === '--report') options.reportPath = next()
    else if (arg === '--apply') options.apply = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`未知参数：${arg}`)
  }
  return options
}

function main() {
  let options
  try {
    options = parseCliArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`[prune-dsh-runtime] ${error.message}`)
    process.exit(1)
  }
  if (options.help) {
    console.log(
      [
        '用法:',
        '  node scripts/prune-dsh-runtime.mjs --runtime <副本目录> --level 1|2 [--platform <platform-arch>] [--report <path>] [--apply]',
        '说明:',
        '  --level 1  删除 *.map、*.d.ts、包顶层 docs/、node-pty 非当前平台 prebuilds。',
        '  --level 2  包含 level 1，并叠加显式白名单包裁剪（client-ui / experimental / libreoffice-kit / sherpa-onnx / @modelcontextprotocol/server），',
        '             逐包做 lock 与 ACP 保留闭包引用核查；无法证明可删的包保留并在 prune-report.json 记录原因。',
        '  默认 dry-run（不改包文件，输出报告并给出预计体积）；加 --apply 才真正修改指定副本并重新生成 notices/provenance 摘要。',
        '  永不触碰 symlink runtime 或仓库原始 resources/dsh-runtime。'
      ].join('\n')
    )
    return
  }
  try {
    if (!options.runtimeDir) throw new Error('缺少必需参数 --runtime <目录>')
    if (!options.level) throw new Error('缺少必需参数 --level 1|2')
    const { report, reportPath } = pruneDshRuntime(options)
    console.log(
      `[prune-dsh-runtime] mode=${report.mode} level=${report.level} 删除项字节=${report.sizes.deletedItemsBytes} ` +
        `before=${report.sizes.beforeBytes} after=${report.sizes.afterBytes} (projected=${report.sizes.projected})`
    )
    if (report.level2) {
      console.log(
        `[prune-dsh-runtime] level2 白名单包删除=${report.level2.removedPackageCount} 保留=${report.level2.keptCandidatePackageCount}（详见 keptPackages.reasons）`
      )
    }
    console.log(`[prune-dsh-runtime] 报告：${reportPath}`)
  } catch (error) {
    console.error(`[prune-dsh-runtime] 失败：${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  main()
}
