#!/usr/bin/env node
/**
 * TK-Money ADE macOS x64 最小发行打包脚本（与 scripts/package-windows.mjs 同构的另一平台实现）。
 *
 * 产出（dist/TK-Money-ADE-<version>-darwin-x64/）：
 *   - TK-Money-ADE.app：由本仓 node_modules/electron/dist 的官方 Electron.app 组装
 *     （Contents/Resources/app/：构建产物 out/ + 生产依赖闭包 + skills + knowledge + package.json；
 *      Contents/Resources/node/bin/node：全应用唯一一份官方 Node 24.22.3（darwin-x64，固定 SHA256 校验）；
 *      Contents/Resources/dsh-runtime/：经 stage-dsh-runtime-darwin.mjs 固定的内置 DSH（默认仅 JS 依赖，nodeSource=shared，
 *      可由 prune-dsh-runtime.mjs 瘦身后通过 --dsh-runtime 指定副本））
 *   - BUILD-INFO.json：本次打包的输入来源、共享 Node 路径/哈希、校验值与签名方式
 *   - 可选 --zip（ditto 保留执行位/symlink）与 --dmg（hdiutil UDZO，含 /Applications 拖装链接）
 *
 * 明确边界：
 *   - 只允许 macOS x64（darwin-x64）；其它平台需先固定来源并单独验收（D-08）。
 *   - 仅 ad-hoc 签名（codesign -），无 Developer ID 签名/公证/自动更新/卸载器；
 *     本机构建运行不受 Gatekeeper 拦截，分发给他人时需右键打开或 `xattr -cr`。
 *     主可执行文件的指定要求（DR）固定为 identifier "ai.ohagent.work"（不随 cdhash 变化），
 *     这样钥匙串「始终允许」授权可跨重打包保留；代价是 ACL 只按 bundle id 认程序，
 *     本机同标识的 ad-hoc 程序可无提示读取该条目（无 Developer ID 时的折中）。
 *   - 缺构建产物 out/、Electron.app、共享 Node 或 未通过校验的内置 DSH 时一律失败，不生成半成品。
 *     shared 模式下 BUILD-INFO 只对共享 Node（Contents/Resources/node/bin/node）求哈希，绝不对 dsh-runtime/node 求哈希；
 *     旧私有 Node runtime（无 nodeSource=shared）仍按旧路径兼容校验与打包。
 *   - 不改写仓库 package.json，不安装新依赖；宿主只复制 package.json dependencies 的实际生产闭包。
 *
 * 用法：
 *   node scripts/package-darwin.mjs --check [--dsh-runtime <dir>] [--shared-node-dir <dir>] [--shared-node <path>] [--allow-missing-provenance]
 *   node scripts/package-darwin.mjs [--out <dir>] [--dsh-runtime <dir>] [--shared-node-dir <dir>] [--shared-node <path>] [--allow-missing-provenance] [--zip] [--dmg]
 */
import { loadAgentInteractionLock, stageAgentInteraction } from './stage-agent-interaction.mjs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyDshRuntimeDarwin } from './stage-dsh-runtime-darwin.mjs'
import { copyDir, copyTreeSkippingLinks, resolveProductionDependencyClosure } from './package-windows.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = 'package-darwin.mjs'
const EXE_NAME = 'TK-Money-ADE'
const APP_NAME = 'TK-Money-ADE.app'
const DISPLAY_NAME = 'TK-Money ADE'
// 产品签名标识（反向域名，对应产品网站 work.ohagent.ai，品牌 Oh Agent Work）
const BUNDLE_ID = 'ai.ohagent.work'
const PLIST_BUDDY = '/usr/libexec/PlistBuddy'
const DITTO = '/usr/bin/ditto'
const CODESIGN = '/usr/bin/codesign'
const HDIUTIL = '/usr/bin/hdiutil'

function fail(message) {
  console.error(`[package-darwin] 失败：${message}`)
  process.exit(1)
}

function info(message) {
  console.log(`[package-darwin] ${message}`)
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
  return join(dir, 'bin', 'node')
}

export function buildDshNodeBuildInfo({
  runtimeTarget,
  manifest,
  sharedNodeTargetPath,
  appSharedNodeRelativePath = 'Contents/Resources/node/bin/node',
  resourcesSharedNodeRelativePath = 'node/bin/node'
}) {
  if (manifest?.nodeSource === 'shared') {
    const sharedSha = sha256File(sharedNodeTargetPath)
    return {
      sharedNode: {
        path: appSharedNodeRelativePath,
        relativeToResources: resourcesSharedNodeRelativePath,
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
  const relExe = String(manifest?.nodeExecutable ?? 'node')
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
    dmg: false,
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
    else if (arg === '--dmg') options.dmg = true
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
          '  node scripts/package-darwin.mjs --check [--dsh-runtime <dir>] [--shared-node-dir <dir>] [--shared-node <path>] [--allow-missing-provenance]',
          '  node scripts/package-darwin.mjs [--out <dir>] [--dsh-runtime <dir>] [--shared-node-dir <dir>] [--shared-node <path>] [--allow-missing-provenance] [--zip] [--dmg]',
          '说明:',
          '  默认 shared 契约：全应用唯一一份 Node 写入 Contents/Resources/node/bin/node（由 --shared-node-dir/bin/node 或 --shared-node 提供），',
          '  dsh-runtime 只含 JS 依赖与 manifest（nodeSource=shared, nodeExecutable=shared）；BUILD-INFO 记录共享 Node 路径与 SHA256，不哈希 dsh-runtime/node。',
          '  --dsh-runtime 可指向经 prune-dsh-runtime.mjs 瘦身的副本目录；校验共享 Node 时固定 SHA256 必须匹配官方 darwin-x64 Node 24.22.3。'
        ].join('\n')
      )
      process.exit(0)
    } else {
      fail(`未知参数：${arg}`)
    }
  }
  return options
}

function runTool(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    stdio: options.capture ? 'pipe' : 'inherit',
    encoding: 'utf8',
    cwd: options.cwd
  })
  if (options.allowFailure) return result
  if (result.status !== 0) {
    const detail = options.capture ? `\n${result.stdout ?? ''}\n${result.stderr ?? ''}` : ''
    fail(`命令失败 (${result.status}): ${cmd} ${args.join(' ')}${detail}`)
  }
  return result
}

function preflight(options) {
  const problems = []
  const facts = {}

  if (process.platform !== 'darwin' || process.arch !== 'x64') {
    problems.push(`当前只固定并支持 macOS x64（当前 ${process.platform}-${process.arch}）`)
  }

  const repoPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  const version = typeof repoPkg.version === 'string' ? repoPkg.version.trim() : ''
  if (!version) problems.push('仓库 package.json 缺少 version')
  facts.version = version
  facts.productName = DISPLAY_NAME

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

  const electronApp = join(REPO_ROOT, 'node_modules', 'electron', 'dist', 'Electron.app')
  const electronBin = join(electronApp, 'Contents', 'MacOS', 'Electron')
  let electronVersion = null
  if (!existsSync(electronBin)) {
    problems.push(`缺少 Electron.app 或其可执行文件：${electronApp}（请先安装锁定依赖）`)
  } else {
    const versionFile = join(REPO_ROOT, 'node_modules', 'electron', 'dist', 'version')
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
  facts.electronApp = electronApp
  facts.electronVersion = electronVersion

  for (const tool of [PLIST_BUDDY, DITTO, CODESIGN, HDIUTIL]) {
    if (!existsSync(tool)) problems.push(`缺少 macOS 系统工具：${tool}`)
  }

  const runtimeDir = resolve(options.dshRuntime)
  const sharedNodeSource = resolveSharedNodeBinaryPath(options)
  const runtimeCheck = verifyDshRuntimeDarwin(runtimeDir, {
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

/** PlistBuddy 设值：键已存在用 Set，不存在用 Add。 */
function setPlistKey(plistPath, key, value) {
  const setResult = runTool(PLIST_BUDDY, ['-c', `Set :${key} ${value}`, plistPath], {
    capture: true,
    allowFailure: true
  })
  if (setResult.status === 0) return
  runTool(PLIST_BUDDY, ['-c', `Add :${key} string ${value}`, plistPath], { capture: true })
}

function readPlistKey(plistPath, key) {
  const result = runTool(PLIST_BUDDY, ['-c', `Print :${key}`, plistPath], {
    capture: true,
    allowFailure: true
  })
  return result.status === 0 ? String(result.stdout ?? '').trim() : null
}

/** Electron.app 内 Frameworks 含 symlink，必须用 ditto 复制以保留链接结构。 */
function copyElectronApp(src, dest) {
  mkdirSync(dirname(dest), { recursive: true })
  runTool(DITTO, [resolve(src), resolve(dest)])
}

/** 内置 DSH 暂存件用 ditto 复制（保留执行位），源目录只读。 */
function copyRuntime(src, dest) {
  mkdirSync(dirname(dest), { recursive: true })
  runTool(DITTO, [resolve(src), resolve(dest)])
}

function assemble(options, facts) {
  const outDir = options.out
    ? resolve(REPO_ROOT, options.out)
    : join(REPO_ROOT, 'dist', `TK-Money-ADE-${facts.version}-darwin-x64`)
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
  const appPath = join(outDir, APP_NAME)
  const contentsDir = join(appPath, 'Contents')
  const resourcesDir = join(contentsDir, 'Resources')

  info('1/6 复制官方 Electron.app（ditto 保留 Frameworks symlink）')
  copyElectronApp(facts.electronApp, appPath)
  const electronBin = join(contentsDir, 'MacOS', 'Electron')
  if (!existsSync(electronBin)) fail(`Electron.app 内缺少可执行文件：${electronBin}`)
  if (existsSync(join(contentsDir, 'MacOS', EXE_NAME))) rmSync(join(contentsDir, 'MacOS', EXE_NAME), { force: true })
  renameSync(electronBin, join(contentsDir, 'MacOS', EXE_NAME))

  info('2/6 更新 Info.plist（名称/标识/可执行文件/版本）')
  const plistPath = join(contentsDir, 'Info.plist')
  setPlistKey(plistPath, 'CFBundleName', DISPLAY_NAME)
  setPlistKey(plistPath, 'CFBundleDisplayName', DISPLAY_NAME)
  setPlistKey(plistPath, 'CFBundleExecutable', EXE_NAME)
  setPlistKey(plistPath, 'CFBundleIdentifier', BUNDLE_ID)
  setPlistKey(plistPath, 'CFBundleVersion', facts.version)
  setPlistKey(plistPath, 'CFBundleShortVersionString', facts.version)

  info('3/6 写入 Resources/app（构建产物 + 生产依赖 + skills + knowledge）')
  const defaultAppAsar = join(resourcesDir, 'default_app.asar')
  if (existsSync(defaultAppAsar)) rmSync(defaultAppAsar, { force: true })
  const agentInteraction = loadAgentInteractionLock()
  const stagedEngine = stageAgentInteraction({
    fromDir: join(REPO_ROOT, 'resources', 'agent-interaction'),
    outDir: join(resourcesDir, 'agent-interaction'),
    lock: agentInteraction
  })
  const appDir = join(resourcesDir, 'app')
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

  info('4/6 复制共享 Node 与 Resources/dsh-runtime 并核对')
  const sharedNodeTarget = join(resourcesDir, 'node', 'bin', 'node')
  if (facts.dshRuntimeIsShared) {
    mkdirSync(dirname(sharedNodeTarget), { recursive: true })
    copyFileSync(facts.sharedNodeSource, sharedNodeTarget)
    chmodSync(sharedNodeTarget, 0o755)
    const nodeLicenseSrc = join(facts.sharedNodeDir, 'LICENSE')
    if (existsSync(nodeLicenseSrc)) copyFileSync(nodeLicenseSrc, join(resourcesDir, 'node', 'LICENSE'))
    const nodeProvSrc = join(facts.sharedNodeDir, 'node-provenance.json')
    if (existsSync(nodeProvSrc)) copyFileSync(nodeProvSrc, join(resourcesDir, 'node', 'node-provenance.json'))
  }
  const runtimeTarget = join(resourcesDir, 'dsh-runtime')
  copyRuntime(facts.dshRuntimeDir, runtimeTarget)
  const copiedRuntime = verifyDshRuntimeDarwin(runtimeTarget, {
    allowMissingProvenance: options.allowMissingProvenance,
    sharedNodeExecutable: facts.dshRuntimeIsShared ? sharedNodeTarget : undefined
  })
  if (!copiedRuntime.ok) {
    fail(`复制后的内置 DSH 校验失败：\n${copiedRuntime.problems.join('\n')}`)
  }
  if (copiedRuntime.nodeSource === 'shared' && (existsSync(join(runtimeTarget, 'node')) || existsSync(join(runtimeTarget, 'node.exe')))) {
    fail('shared runtime 内出现了私有 node 文件，拒绝打包')
  }

  info(`5/6 ad-hoc 签名（codesign -；DR 固定为 identifier "${BUNDLE_ID}"；无 Developer ID 与公证）`)
  // 先递归签嵌套代码（保留各自 identifier），再单独重签主程序并写入稳定 DR：
  // 默认 ad-hoc 的 DR 是 cdhash，每次重打包都变，钥匙串 item 的「始终允许」
  // 会随之失效（safeStorage 每次解密弹登录密码）。
  runTool(CODESIGN, ['--force', '--deep', '--sign', '-', appPath])
  runTool(CODESIGN, [
    '--force',
    '--sign',
    '-',
    '--identifier',
    BUNDLE_ID,
    '--requirements',
    `=designated => identifier "${BUNDLE_ID}"`,
    appPath
  ])
  runTool(CODESIGN, ['--verify', '--deep', '--strict', appPath])

  info('6/6 写入 BUILD-INFO.json')
  const manifestSha = sha256File(join(runtimeTarget, 'manifest.json'))
  const provenancePath = join(runtimeTarget, 'provenance.json')
  const nodeBuildInfo = buildDshNodeBuildInfo({
    runtimeTarget,
    manifest: copiedRuntime.manifest,
    sharedNodeTargetPath: sharedNodeTarget,
    appSharedNodeRelativePath: 'Contents/Resources/node/bin/node',
    resourcesSharedNodeRelativePath: 'node/bin/node'
  })
  const buildInfo = {
    agentInteraction,
    schemaVersion: 1,
    artifactKind: 'darwin-x64-portable-app-bundle',
    installer: false,
    note: '最小便携发行（.app 便携目录，可 --zip/--dmg 生成归档）；仅 ad-hoc 签名、无 Developer ID/公证/自动更新；分发给他人需右键打开或 xattr -cr。干净 macOS 机器验收另计。默认共享一份 Node 24.22.3（Contents/Resources/node/bin/node），宿主通过 ADE_DSH_NODE_EXECUTABLE 或 options.sharedNodeExecutable 注入 DSH。',
    packagedAt: new Date().toISOString(),
    packageName: repoPkg.name,
    version: repoPkg.version,
    platform: process.platform,
    arch: process.arch,
    executable: APP_NAME,
    bundleIdentifier: BUNDLE_ID,
    electronVersion: facts.electronVersion,
    signing: {
      strategy: 'ad-hoc',
      identity: '-',
      designatedRequirement: `identifier "${BUNDLE_ID}"`,
      notarized: false
    },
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

  // 打包后自检：关键路径存在、plist 字段一致、签名有效
  const expected = [
    stagedEngine.entryFile,
    join(dirname(stagedEngine.entryFile), 'manifest.json'),
    join(contentsDir, 'MacOS', EXE_NAME),
    join(resourcesDir, 'app', 'out', 'main', 'index.js'),
    join(resourcesDir, 'app', 'out', 'main', 'utility.js'),
    join(resourcesDir, 'app', 'skills'),
    join(resourcesDir, 'app', 'knowledge', 'domain-knowledge.json'),
    join(runtimeTarget, 'manifest.json'),
    join(outDir, 'BUILD-INFO.json'),
    ...(copiedRuntime.nodeSource === 'shared' ? [sharedNodeTarget] : [])
  ]
  const missing = expected.filter((file) => !existsSync(file))
  if (missing.length > 0) fail(`打包自检失败，缺少：${missing.join(', ')}`)
  const exeMode = statSync(join(contentsDir, 'MacOS', EXE_NAME)).mode & 0o111
  if (!exeMode) fail(`可执行文件缺少执行位：${join(contentsDir, 'MacOS', EXE_NAME)}`)
  if (copiedRuntime.nodeSource === 'shared') {
    if (!(statSync(sharedNodeTarget).mode & 0o111)) fail(`共享 Node 缺少执行位：${sharedNodeTarget}`)
    const countedNodeBins = [sharedNodeTarget].filter((p) => existsSync(p))
    if (countedNodeBins.length !== 1 || sha256File(sharedNodeTarget) !== nodeBuildInfo.sharedNode.sha256) {
      fail('共享 Node 自检哈希不一致')
    }
  }
  const plistChecks = [
    ['CFBundleExecutable', EXE_NAME],
    ['CFBundleIdentifier', BUNDLE_ID],
    ['CFBundleName', DISPLAY_NAME]
  ]
  for (const [key, want] of plistChecks) {
    const got = readPlistKey(plistPath, key)
    if (got !== want) fail(`Info.plist ${key} 回读不符：${got}（期望 ${want}）`)
  }

  let zipPath = null
  if (options.zip) {
    info('打包 zip（ditto -c -k，保留执行位/symlink/资源分支）')
    zipPath = `${outDir}.zip`
    if (existsSync(zipPath)) rmSync(zipPath, { force: true })
    runTool(DITTO, ['-c', '-k', '--sequesterRsrc', '--keepParent', outDir, zipPath])
  }

  let dmgPath = null
  if (options.dmg) {
    info('打包 dmg（hdiutil UDZO，含 /Applications 拖装链接）')
    dmgPath = `${outDir}.dmg`
    if (existsSync(dmgPath)) rmSync(dmgPath, { force: true })
    const applicationsLink = join(outDir, 'Applications')
    if (existsSync(applicationsLink)) rmSync(applicationsLink, { force: true })
    runTool('/bin/ln', ['-s', '/Applications', applicationsLink])
    runTool(HDIUTIL, ['create', '-volname', DISPLAY_NAME, '-srcfolder', outDir, '-ov', '-format', 'UDZO', dmgPath], {
      capture: true
    })
    // dmg 已生成；移除临时链接，保持磁盘上的便携目录与 zip 内容一致
    rmSync(applicationsLink, { force: true })
  }

  info(`完成：${outDir}${zipPath ? `（zip: ${zipPath}）` : ''}${dmgPath ? `（dmg: ${dmgPath}）` : ''}`)
  if (facts.dshRuntimeWarnings?.length) {
    for (const warning of facts.dshRuntimeWarnings) info(`警告：${warning}`)
  }
  return { outDir, zipPath, dmgPath }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const { problems, facts } = preflight(options)
  for (const warning of facts.dshRuntimeWarnings ?? []) {
    console.warn(`[package-darwin] 警告：${warning}`)
  }
  if (options.check) {
    if (problems.length > 0) {
      for (const problem of problems) console.error(`[package-darwin] 预检失败：${problem}`)
      process.exit(1)
    }
    info(
      `预检通过：Electron ${facts.electronVersion ?? '未知'}；内置 DSH ${facts.dshRuntimeManifest?.package}@${facts.dshRuntimeManifest?.version}（Node ${facts.dshRuntimeManifest?.node} / ${facts.dshRuntimeManifest?.platform} / ${facts.dshRuntimeIsShared ? `shared ${facts.sharedNodeSource}` : 'private runtime 内 Node'}）`
    )
    return
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(`[package-darwin] 预检失败：${problem}`)
    process.exit(1)
  }
  assemble(options, facts)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
