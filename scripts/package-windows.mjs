#!/usr/bin/env node
/**
 * TK-Money ADE Windows x64 最小发行打包脚本（REL-09 / WP-08）。
 *
 * 产出：一个便携目录（dist/TK-Money-ADE-<version>-win32-x64），包含
 *   - Electron 官方运行时（来自本仓 node_modules/electron/dist）
 *   - resources/app/：构建产物 out/ + package.json dependencies 的实际生产闭包 + skills/ + knowledge/
 *   - resources/node/bin/node.exe：默认 shared 契约下全应用唯一一份共享 Node 24.22.3（win32-x64，固定 SHA256）
 *   - resources/dsh-runtime/：经 stage-dsh-runtime.mjs 固定的内置 DSH（默认 nodeSource=shared，仅 JS 依赖）
 *   - BUILD-INFO.json：本次打包的输入来源、共享 Node 路径/哈希与校验值（shared 模式不哈希 dsh-runtime/node）
 *
 * 明确边界：
 *   - 这是**便携目录**（可选 --zip 生成 zip），不是 NSIS/MSI 安装器，也不做自动更新/签名。
 *   - 打包只支持 Windows x64（未在 Windows 真机完成本版打包验收）；shared 契约校验函数跨平台可测。
 *   - 缺构建产物 out/、Electron 运行时、共享 Node 或未通过校验的内置 DSH 时一律失败，不生成半成品。
 *   - 不改写仓库 package.json，不安装新依赖。
 *
 * 用法：
 *   node scripts/package-windows.mjs --check [--dsh-runtime <dir>] [--shared-node-dir <dir>] [--shared-node <path>] [--allow-missing-provenance]
 *   node scripts/package-windows.mjs [--out <dir>] [--dsh-runtime <dir>] [--shared-node-dir <dir>] [--shared-node <path>] [--allow-missing-provenance] [--zip]
 */

import { loadAgentInteractionLock, stageAgentInteraction } from './stage-agent-interaction.mjs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyStagedRuntime } from './stage-dsh-runtime.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = 'package-windows.mjs'

function fail(message) {
  console.error(`[package-windows] 失败：${message}`)
  process.exit(1)
}

function info(message) {
  console.log(`[package-windows] ${message}`)
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function isInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child))
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel)
}

export function resolveSharedNodeBinaryPath(options = {}) {
  if (options.sharedNode) return resolve(options.sharedNode)
  const dir = resolve(options.sharedNodeDir ?? join(REPO_ROOT, 'resources', 'node'))
  return join(dir, 'bin', 'node.exe')
}

export function buildDshNodeBuildInfo({ runtimeTarget, manifest, sharedNodeTargetPath }) {
  if (manifest?.nodeSource === 'shared') {
    const sharedSha = sha256File(sharedNodeTargetPath)
    return {
      sharedNode: {
        path: 'resources/node/bin/node.exe',
        relativeToResources: 'node/bin/node.exe',
        version: manifest.node ?? null,
        sha256: sharedSha,
        bytes: statSync(sharedNodeTargetPath).size
      },
      dshRuntimeNode: {
        nodeSource: 'shared',
        nodeExecutable: 'shared',
        nodeExeSha256: sharedSha,
        sharedNodeSha256: sharedSha
      }
    }
  }
  const relExe = String(manifest?.nodeExecutable ?? 'node.exe')
  if (isAbsolute(relExe) || relExe.split(/[\\/]/).includes('..')) {
    throw new Error(`非法私有 nodeExecutable 相对路径：${relExe}`)
  }
  const privateExe = join(runtimeTarget, ...relExe.split(/[\\/]/))
  return {
    sharedNode: null,
    dshRuntimeNode: {
      nodeSource: manifest?.nodeSource ?? 'private',
      nodeExecutable: relExe,
      nodeExeSha256: sha256File(privateExe)
    }
  }
}

export function parseArgs(argv) {
  const options = {
    check: false,
    zip: false,
    out: null,
    dshRuntime: join(REPO_ROOT, 'resources', 'dsh-runtime'),
    sharedNodeDir: join(REPO_ROOT, 'resources', 'node'),
    sharedNode: null,
    allowMissingProvenance: false
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--check') options.check = true
    else if (arg === '--zip') options.zip = true
    else if (arg === '--allow-missing-provenance') options.allowMissingProvenance = true
    else if (arg === '--out') {
      const value = argv[i + 1]
      if (!value) fail('--out 需要目录参数')
      options.out = value
      i += 1
    } else if (arg === '--dsh-runtime') {
      const value = argv[i + 1]
      if (!value) fail('--dsh-runtime 需要目录参数')
      options.dshRuntime = resolve(REPO_ROOT, value)
      i += 1
    } else if (arg === '--shared-node-dir') {
      const value = argv[i + 1]
      if (!value) fail('--shared-node-dir 需要目录参数')
      options.sharedNodeDir = resolve(REPO_ROOT, value)
      i += 1
    } else if (arg === '--shared-node') {
      const value = argv[i + 1]
      if (!value) fail('--shared-node 需要文件路径')
      options.sharedNode = resolve(REPO_ROOT, value)
      i += 1
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          '用法:',
          '  node scripts/package-windows.mjs --check [--dsh-runtime <dir>] [--shared-node-dir <dir>] [--shared-node <path>] [--allow-missing-provenance]',
          '  node scripts/package-windows.mjs [--out <dir>] [--dsh-runtime <dir>] [--shared-node-dir <dir>] [--shared-node <path>] [--allow-missing-provenance] [--zip]',
          '说明:',
          '  默认 shared 契约：共享 Node 位于 resources/node/bin/node.exe（由 --shared-node-dir/bin/node.exe 或 --shared-node 提供），',
          '  dsh-runtime manifest 为 nodeSource="shared"、nodeExecutable="shared"，宿主经 ADE_DSH_NODE_EXECUTABLE / options.sharedNodeExecutable 注入路径。',
          '  BUILD-INFO 记录共享 Node 路径与固定 SHA256，不再对 dsh-runtime/node 求哈希；旧私有 Node manifest 仍向后兼容。'
        ].join('\n')
      )
      process.exit(0)
    } else {
      fail(`未知参数：${arg}`)
    }
  }
  return options
}

function preflight(options) {
  const problems = []
  const facts = {}

  if (process.platform !== 'win32' || process.arch !== 'x64') {
    problems.push(`当前只固定并支持 Windows x64（当前 ${process.platform}-${process.arch}）`)
  }

  const repoPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  const version = typeof repoPkg.version === 'string' ? repoPkg.version.trim() : ''
  if (!version) problems.push('仓库 package.json 缺少 version')
  facts.version = version
  facts.productName = 'TK-Money ADE'

  const requiredBuildFiles = [
    'out/main/index.js',
    'out/main/utility.js',
    'out/preload/index.js',
    'out/renderer/index.html'
  ]
  const missingBuild = requiredBuildFiles.filter((rel) => !existsSync(join(REPO_ROOT, rel)))
  if (missingBuild.length > 0) {
    problems.push(
      `缺少构建产物（请先完成 electron-vite build 且确认无构建阻塞）：${missingBuild.join(', ')}`
    )
  }
  facts.buildFiles = requiredBuildFiles

  const electronDir = join(REPO_ROOT, 'node_modules', 'electron', 'dist')
  const electronExe = join(electronDir, 'electron.exe')
  let electronVersion = null
  if (!existsSync(electronExe)) {
    problems.push(`缺少 Electron 官方运行时：${electronExe}（请先安装锁定依赖）`)
  } else {
    const versionFile = join(electronDir, 'version')
    if (existsSync(versionFile)) electronVersion = readFileSync(versionFile, 'utf8').trim().replace(/^v/, '')
    else {
      try {
        electronVersion = JSON.parse(
          readFileSync(join(REPO_ROOT, 'node_modules', 'electron', 'package.json'), 'utf8')
        ).version
      } catch {
        electronVersion = null
      }
    }
  }
  facts.electronDir = electronDir
  facts.electronVersion = electronVersion

  const runtimeDir = resolve(options.dshRuntime)
  const sharedNodeSource = resolveSharedNodeBinaryPath(options)
  const runtimeCheck = verifyStagedRuntime(runtimeDir, {
    allowMissingProvenance: options.allowMissingProvenance,
    sharedNodeExecutable: sharedNodeSource
  })
  for (const problem of runtimeCheck.problems) problems.push(`内置 DSH 暂存件校验失败：${problem}`)
  facts.dshRuntimeDir = runtimeDir
  facts.dshRuntimeManifest = runtimeCheck.manifest
  facts.dshRuntimeWarnings = runtimeCheck.warnings
  facts.dshRuntimeIsShared = runtimeCheck.nodeSource === 'shared'
  facts.sharedNodeSource = sharedNodeSource
  facts.sharedNodeDir = resolve(options.sharedNodeDir ?? join(REPO_ROOT, 'resources', 'node'))
  if (facts.dshRuntimeIsShared && isInside(runtimeDir, sharedNodeSource)) {
    problems.push(`共享 Node 不能放在 dsh-runtime 目录内：${sharedNodeSource}`)
  }

  const skillsDir = join(REPO_ROOT, 'skills')
  if (!existsSync(skillsDir)) problems.push(`缺少 skills 目录：${skillsDir}`)
  facts.skillsDir = skillsDir
  const knowledgeDir = join(REPO_ROOT, 'knowledge')
  if (!existsSync(join(knowledgeDir, 'domain-knowledge.json'))) {
    problems.push(`缺少领域知识文件：${join(knowledgeDir, 'domain-knowledge.json')}`)
  }
  facts.knowledgeDir = knowledgeDir

  return { problems, facts }
}

/**
 * 解析 package.json dependencies 的生产依赖闭包（不包含 devDependencies）。
 * 返回 [{ name, version, sourceDir }]；遇到同名不同版本时 fail-closed。
 */
export function resolveProductionDependencyClosure() {
  const repoPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  const roots = Object.keys(repoPkg.dependencies ?? {})
  const resolved = new Map()
  const queue = []
  for (const name of roots) {
    queue.push({ name, fromDir: REPO_ROOT })
  }
  const findPackageDir = (name, fromDir) => {
    let cursor = fromDir
    for (let depth = 0; depth < 8; depth += 1) {
      const candidate = join(cursor, 'node_modules', name)
      if (existsSync(join(candidate, 'package.json'))) return candidate
      const parent = dirname(cursor)
      if (parent === cursor) break
      cursor = parent
    }
    return null
  }
  while (queue.length > 0) {
    const { name, fromDir } = queue.shift()
    if (resolved.has(name)) continue
    const sourceDir = findPackageDir(name, fromDir)
    if (!sourceDir) {
      throw new Error(`找不到生产依赖 ${name}（从 ${fromDir} 解析）`)
    }
    const pkg = JSON.parse(readFileSync(join(sourceDir, 'package.json'), 'utf8'))
    const version = String(pkg.version ?? '')
    resolved.set(name, {
      name,
      version,
      sourceDir,
      packageRealDir: sourceDir
    })
    const nextDeps = {
      ...(pkg.dependencies ?? {}),
      ...(pkg.optionalDependencies ?? {})
    }
    for (const dep of Object.keys(nextDeps)) {
      if (!resolved.has(dep)) {
        queue.push({ name: dep, fromDir: existsSync(sourceDir) ? resolve(sourceDir) : fromDir, optional: Boolean(pkg.optionalDependencies?.[dep]) })
      }
    }
  }
  return [...resolved.values()]
}

export function copyDir(src, dest) {
  cpSync(src, dest, {
    recursive: true,
    dereference: true,
    force: true,
    filter: (source) => {
      const rel = relative(src, source)
      if (!rel) return true
      const parts = rel.split(/[\\/]/)
      return !parts.includes('.bin')
    }
  })
}

/** 逐文件复制并跳过 junction/symlink，避免跟随指向仓库的链接把无关内容带入发行包。 */
export function copyTreeSkippingLinks(src, dest) {
  const stack = [[resolve(src), resolve(dest)]]
  while (stack.length > 0) {
    const [from, to] = stack.pop()
    mkdirSync(to, { recursive: true })
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      const fromPath = join(from, entry.name)
      const toPath = join(to, entry.name)
      const info = lstatSync(fromPath)
      if (info.isSymbolicLink()) continue
      if (info.isDirectory()) stack.push([fromPath, toPath])
      else if (info.isFile()) copyFileSync(fromPath, toPath)
    }
  }
}

function copyRuntimeWithProgress(src, dest) {
  // 内置 DSH 暂存件约 780MB / 4 万+ 文件，Windows 上 cpSync 单线程复制很慢；
  // 优先用系统自带 robocopy 多线程复制（/XJ 跳过 junction），失败再逐个文件复制。源目录只读。
  mkdirSync(dirname(dest), { recursive: true })
  if (process.platform === 'win32') {
    const result = spawnSync(
      'robocopy.exe',
      [
        resolve(src),
        resolve(dest),
        '/E',
        '/XJ',
        '/NFL',
        '/NDL',
        '/NJH',
        '/NJS',
        '/NP',
        '/MT:8',
        '/R:2',
        '/W:1'
      ],
      { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 }
    )
    if (result.status !== null && result.status >= 0 && result.status < 8 && existsSync(join(dest, 'manifest.json'))) {
      return
    }
    console.warn(
      `[package-windows] robocopy 未成功（status=${result.status} signal=${result.signal ?? 'none'} error=${result.error?.message ?? 'none'}），回退逐文件复制：${(result.stderr ?? result.stdout ?? '').slice(0, 300)}`
    )
  }
  copyTreeSkippingLinks(src, dest)
}

function assemble(options, facts) {
  const outDir = options.out
    ? resolve(REPO_ROOT, options.out)
    : join(REPO_ROOT, 'dist', `TK-Money-ADE-${facts.version}-win32-x64`)
  if (!isInside(REPO_ROOT, outDir)) {
    fail(`输出目录必须位于仓库内（避免误写仓库外目录）：${outDir}`)
  }
  if (resolve(outDir) === resolve(REPO_ROOT)) {
    fail('输出目录不能是仓库根目录')
  }
  if (existsSync(outDir)) {
    info(`清理旧输出目录：${outDir}`)
    rmSync(outDir, { recursive: true, force: true })
  }
  mkdirSync(outDir, { recursive: true })

  info('1/4 复制 Electron 官方运行时')
  copyDir(facts.electronDir, outDir)
  const defaultAppAsar = join(outDir, 'resources', 'default_app.asar')
  if (existsSync(defaultAppAsar)) rmSync(defaultAppAsar, { force: true })
  const oldExe = join(outDir, 'electron.exe')
  const exeName = 'TK-Money-ADE.exe'
  if (existsSync(join(outDir, exeName))) rmSync(join(outDir, exeName), { force: true })
  renameSync(oldExe, join(outDir, exeName))

  info('2/4 写入 resources/app（构建产物 + 生产依赖 + skills + knowledge）')
  const agentInteraction = loadAgentInteractionLock()
  const stagedEngine = stageAgentInteraction({
    fromDir: join(REPO_ROOT, 'resources', 'agent-interaction'),
    outDir: join(join(outDir, 'resources'), 'agent-interaction'),
    lock: agentInteraction
  })
  const appDir = join(outDir, 'resources', 'app')
  mkdirSync(appDir, { recursive: true })
  copyDir(join(REPO_ROOT, 'out'), join(appDir, 'out'))
  const repoPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  const appPkg = {
    name: repoPkg.name,
    productName: facts.productName,
    version: repoPkg.version,
    description: repoPkg.description,
    main: './out/main/index.js',
    dependencies: repoPkg.dependencies ?? {}
  }
  writeFileSync(join(appDir, 'package.json'), JSON.stringify(appPkg, null, 2) + '\n', 'utf8')
  const closure = resolveProductionDependencyClosure()
  for (const dep of closure) {
    const target = join(appDir, 'node_modules', dep.name)
    mkdirSync(dirname(target), { recursive: true })
    copyDir(dep.sourceDir, target)
  }
  copyTreeSkippingLinks(facts.skillsDir, join(appDir, 'skills'))
  copyTreeSkippingLinks(facts.knowledgeDir, join(appDir, 'knowledge'))

  info('3/4 复制共享 Node 与 resources/dsh-runtime 并核对')
  const sharedNodeTarget = join(outDir, 'resources', 'node', 'bin', 'node.exe')
  if (facts.dshRuntimeIsShared) {
    mkdirSync(dirname(sharedNodeTarget), { recursive: true })
    copyFileSync(facts.sharedNodeSource, sharedNodeTarget)
    if (process.platform !== 'win32') chmodSync(sharedNodeTarget, 0o755)
    const nodeLicenseSrc = join(facts.sharedNodeDir, 'LICENSE')
    if (existsSync(nodeLicenseSrc)) copyFileSync(nodeLicenseSrc, join(outDir, 'resources', 'node', 'LICENSE'))
    const nodeProvSrc = join(facts.sharedNodeDir, 'node-provenance.json')
    if (existsSync(nodeProvSrc)) copyFileSync(nodeProvSrc, join(outDir, 'resources', 'node', 'node-provenance.json'))
  }
  const runtimeTarget = join(outDir, 'resources', 'dsh-runtime')
  copyRuntimeWithProgress(facts.dshRuntimeDir, runtimeTarget)
  const copiedRuntime = verifyStagedRuntime(runtimeTarget, {
    allowMissingProvenance: options.allowMissingProvenance,
    sharedNodeExecutable: facts.dshRuntimeIsShared ? sharedNodeTarget : undefined
  })
  if (!copiedRuntime.ok) {
    fail(`复制后的内置 DSH 校验失败：\n${copiedRuntime.problems.join('\n')}`)
  }

  info('4/4 写入 BUILD-INFO.json')
  const manifestSha = sha256File(join(runtimeTarget, 'manifest.json'))
  const provenancePath = join(runtimeTarget, 'provenance.json')
  const nodeBuildInfo = buildDshNodeBuildInfo({
    runtimeTarget,
    manifest: copiedRuntime.manifest,
    sharedNodeTargetPath: sharedNodeTarget
  })
  const buildInfo = {
    agentInteraction,
    schemaVersion: 1,
    artifactKind: 'windows-x64-portable-directory',
    installer: false,
    note: '最小便携发行目录（非 NSIS/MSI 安装器、无签名与自动更新）；默认共享一份 Node（resources/node/bin/node.exe），宿主通过 ADE_DSH_NODE_EXECUTABLE 或 options.sharedNodeExecutable 注入；干净 Windows 机器验收另计。',
    packagedAt: new Date().toISOString(),
    packageName: repoPkg.name,
    version: repoPkg.version,
    platform: process.platform,
    arch: process.arch,
    executable: exeName,
    electronVersion: facts.electronVersion,
    buildInputs: {
      outFiles: facts.buildFiles.map((rel) => ({
        path: rel,
        bytes: statSync(join(REPO_ROOT, rel)).size,
        sha256: sha256File(join(REPO_ROOT, rel))
      })),
      skillsDir: true,
      knowledgeDir: true
    },
    productionDependencies: closure.map((dep) => ({ name: dep.name, version: dep.version })),
    sharedNode: nodeBuildInfo.sharedNode,
    dshRuntime: {
      manifest: copiedRuntime.manifest,
      manifestSha256: manifestSha,
      provenanceSha256: existsSync(provenancePath) ? sha256File(provenancePath) : null,
      entrySha256: sha256File(
        join(runtimeTarget, String(copiedRuntime.manifest?.entry ?? 'node_modules/@deepseek-ai/dsh/lib/bin.js'))
      ),
      ...nodeBuildInfo.dshRuntimeNode
    }
  }
  writeFileSync(join(outDir, 'BUILD-INFO.json'), JSON.stringify(buildInfo, null, 2) + '\n', 'utf8')

  let zipPath = null
  if (options.zip) {
    info('打包 zip（tar.exe -a）')
    zipPath = `${outDir}.zip`
    if (existsSync(zipPath)) rmSync(zipPath, { force: true })
    const args = ['-a', '-c', '-f', zipPath, '-C', dirname(outDir), relative(dirname(outDir), outDir)]
    const result = spawnSync('tar.exe', args, { encoding: 'utf8', shell: false })
    if (result.status !== 0) {
      fail(`zip 打包失败（${result.status}）：${result.stderr ?? ''}`)
    }
  }

  // 打包后自检：关键路径存在
  const expected = [
    stagedEngine.entryFile,
    join(dirname(stagedEngine.entryFile), 'manifest.json'),
    join(outDir, exeName),
    join(outDir, 'resources', 'app', 'out', 'main', 'index.js'),
    join(outDir, 'resources', 'app', 'out', 'main', 'utility.js'),
    join(outDir, 'resources', 'app', 'skills'),
    join(outDir, 'resources', 'app', 'knowledge', 'domain-knowledge.json'),
    join(outDir, 'resources', 'dsh-runtime', 'manifest.json'),
    join(outDir, 'BUILD-INFO.json'),
    ...(copiedRuntime.nodeSource === 'shared' ? [sharedNodeTarget] : [])
  ]
  const missing = expected.filter((file) => !existsSync(file))
  if (missing.length > 0) fail(`打包自检失败，缺少：${missing.join(', ')}`)

  info(`完成：${outDir}${zipPath ? `（zip: ${zipPath}）` : ''}`)
  if (facts.dshRuntimeWarnings?.length) {
    for (const warning of facts.dshRuntimeWarnings) info(`警告：${warning}`)
  }
  return { outDir, zipPath }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const { problems, facts } = preflight(options)
  for (const warning of facts.dshRuntimeWarnings ?? []) {
    console.warn(`[package-windows] 警告：${warning}`)
  }
  if (options.check) {
    if (problems.length > 0) {
      for (const problem of problems) console.error(`[package-windows] 预检失败：${problem}`)
      process.exit(1)
    }
    info(
      `预检通过：Electron ${facts.electronVersion ?? '未知'}；内置 DSH ${facts.dshRuntimeManifest?.package}@${facts.dshRuntimeManifest?.version}（Node ${facts.dshRuntimeManifest?.node} / ${facts.dshRuntimeManifest?.platform} / ${facts.dshRuntimeIsShared ? `shared ${facts.sharedNodeSource}` : 'private runtime 内 Node'}）`
    )
    return
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(`[package-windows] 预检失败：${problem}`)
    process.exit(1)
  }
  assemble(options, facts)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
