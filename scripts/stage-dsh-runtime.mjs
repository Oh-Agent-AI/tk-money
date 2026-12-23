#!/usr/bin/env node
/**
 * TK-Money 内置 DSH 可复现 staging（WP-08 / REL-09）。
 *
 * 目标：只从固定官方来源构建 DSH runtime（默认 resources/dsh-runtime）与共享 Node（默认 resources/node）：
 *   - 官方 Node 24.22.3（Windows x64 官方 zip，校验官方 SHASUMS256 与固定哈希）；
 *     默认 nodeSource=shared，输出到资源级共享目录 <node-out>/bin/node.exe，runtime 内不含私有 Node；
 *     传 --node-mode private 可生成旧的私有 Node 布局（nodeExecutable='node.exe'）；
 *   - 官方 npm 包 @deepseek-ai/dsh@0.3.0-rc.3，依赖由仓库内锁文件固定（npm ci）；
 *   - 生成 manifest.json 与 provenance.json（来源、校验值、实际版本、平台、许可证/notices）。
 *
 * 不依赖、不复制本机已安装的 DeepSeek Harness 桌面版或任何本机 DSH 安装。
 * 暂存安装只支持 Windows x64（D-08：不默认宣布跨平台）；校验函数跨平台，可通过
 * sharedNodeExecutable 或环境变量 ADE_DSH_NODE_EXECUTABLE 校验共享 Node 固定哈希。
 *
 * 用法：
 *   node scripts/stage-dsh-runtime.mjs [--out resources/dsh-runtime] [--node-out resources/node] [--node-mode shared|private]
 *   node scripts/stage-dsh-runtime.mjs --verify-only <dir> [--shared-node <abs-path>] [--allow-missing-provenance]
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { get as httpsGet } from 'node:https'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const PINS = {
  package: '@deepseek-ai/dsh',
  version: '0.3.0-rc.3',
  license: 'MIT',
  enginesNode: '^24.22.3 || >=26.13.1',
  packageIntegrity:
    'sha512-ASBp5S7iLwPiXq4F2ieQm7dxuXJllid2BcKgxkI2kkOUBIZBXbXblhIBP44Oes+Uq/j5189J6/nIPgcXTNPxUA==',
  packageTarball:
    'https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-0.3.0-rc.3.tgz',
  nodeVersion: '24.22.3',
  nodePlatform: 'win32-x64',
  nodeDistBase: 'https://nodejs.org/dist/v24.22.3',
  nodeZipName: 'node-v24.22.3-win-x64.zip',
  nodeZipSha256: 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f',
  nodeExeSha256: '86fc4785327db5f5c7558dc6156c543b433c313e813a222e088086222ab4afa6',
  nodeLicenseName: 'LICENSE'
}

export const NODE_SOURCE_SHARED = 'shared'
export const NODE_SOURCE_PRIVATE = 'private'
export const SHARED_NODE_EXECUTABLE = 'shared'
export const SHARED_NODE_ENV = 'ADE_DSH_NODE_EXECUTABLE'

function fail(message) {
  console.error(`[stage-dsh-runtime] ${message}`)
  process.exit(1)
}

export function sharedNodeExecutableRel(pins = PINS) {
  return String(pins.nodePlatform || '').startsWith('win32') ? 'bin/node.exe' : 'bin/node'
}

export function isSubpath(parent, child) {
  const rel = relative(resolve(parent), resolve(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

export function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function download(url, destPath, redirects = 5) {
  return new Promise((resolvePromise, reject) => {
    const request = httpsGet(url, (response) => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
        response.resume()
        if (redirects <= 0) return reject(new Error(`重定向过多: ${url}`))
        const next = new URL(response.headers.location ?? '', url).toString()
        download(next, destPath, redirects - 1).then(resolvePromise, reject)
        return
      }
      if (response.statusCode !== 200) {
        response.resume()
        return reject(new Error(`下载失败 HTTP ${response.statusCode}: ${url}`))
      }
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () => {
        writeFileSync(destPath, Buffer.concat(chunks))
        resolvePromise(destPath)
      })
    })
    request.on('error', reject)
    request.setTimeout(120_000, () => request.destroy(new Error(`下载超时: ${url}`)))
  })
}

export function parseShasums(text) {
  const map = new Map()
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+(.+)$/.exec(line.trim())
    if (match) map.set(match[2], match[1])
  }
  return map
}

export function validateManifest(manifest, platform = PINS.nodePlatform, pins = PINS) {
  const errors = []
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return ['manifest 顶层必须是对象']
  }
  if (manifest.schemaVersion !== 1) errors.push('schemaVersion 必须为 1')
  if (manifest.package !== pins.package) errors.push(`package 必须为 ${pins.package}`)
  if (manifest.version !== pins.version) errors.push(`version 必须固定为 ${pins.version}`)
  if (manifest.node !== pins.nodeVersion) errors.push(`node 必须固定为 ${pins.nodeVersion}`)
  if (manifest.platform !== platform) errors.push(`platform 必须为 ${platform}`)
  if (typeof manifest.entry !== 'string' || !manifest.entry) errors.push('entry 缺失')
  if (manifest.nodeSource === NODE_SOURCE_SHARED) {
    if (manifest.nodeExecutable !== SHARED_NODE_EXECUTABLE) {
      errors.push(`nodeSource=shared 时 nodeExecutable 必须为 '${SHARED_NODE_EXECUTABLE}'`)
    }
  } else if (manifest.nodeSource !== undefined && manifest.nodeSource !== NODE_SOURCE_PRIVATE) {
    errors.push(`nodeSource 必须为 '${NODE_SOURCE_SHARED}' 或 '${NODE_SOURCE_PRIVATE}'`)
  } else {
    if (typeof manifest.nodeExecutable !== 'string' || !manifest.nodeExecutable) {
      errors.push('nodeExecutable 缺失')
    } else if (manifest.nodeExecutable === SHARED_NODE_EXECUTABLE) {
      errors.push(`nodeExecutable 为 ${SHARED_NODE_EXECUTABLE} 时 nodeSource 必须为 shared`)
    }
  }
  return errors
}

export function insideRoot(root, relativePath) {
  if (!relativePath || relativePath.startsWith('/') || /^[A-Za-z]:/.test(relativePath)) return null
  const full = resolve(root, relativePath)
  const back = relative(root, full)
  if (!back || back.startsWith('..')) return null
  return full
}

export function collectLicenseSummary(nodeModulesDir) {
  const packages = []
  const noLicense = []
  const visitScope = (dir, scope) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      if (entry.name.startsWith('.')) continue
      const full = scope ? join(dir, entry.name) : join(dir, entry.name)
      if (!scope && entry.name.startsWith('@')) {
        visitScope(full, entry.name)
        continue
      }
      const pkgPath = join(full, 'package.json')
      if (!existsSync(pkgPath)) continue
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
        if (!pkg.name || !pkg.version) continue
        const license =
          typeof pkg.license === 'string'
            ? pkg.license
            : typeof pkg.license?.type === 'string'
              ? pkg.license.type
              : Array.isArray(pkg.licenses)
                ? pkg.licenses.map((item) => item?.type).filter(Boolean).join(' OR ')
                : ''
        const record = { name: pkg.name, version: pkg.version, license: license || 'UNSPECIFIED' }
        if (!license) noLicense.push(record)
        packages.push(record)
      } catch {
        // ignore unreadable package metadata; verify step reports missing top package separately
      }
    }
  }
  visitScope(nodeModulesDir, null)
  packages.sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`))
  return { packages, noLicense }
}

export function writeNotices(outDir, licenseSummary, pins = PINS, options = {}) {
  const nodeSource = options.nodeSource ?? NODE_SOURCE_SHARED
  const nodeDesc =
    nodeSource === NODE_SOURCE_SHARED
      ? `共享 Node：${pins.nodeVersion}（${pins.nodePlatform}），由应用资源层统一提供（Resources/node/${sharedNodeExecutableRel(pins)}），不在 dsh-runtime 内；SHA256=${pins.nodeExeSha256}，许可证全文见 licenses/Node-LICENSE.txt`
      : `独立 Node：${pins.nodeVersion}（${pins.nodePlatform}），随本 runtime 私有携带；SHA256=${pins.nodeExeSha256}，许可证全文见 licenses/Node-LICENSE.txt`
  const counts = new Map()
  for (const item of licenseSummary.packages) {
    counts.set(item.license, (counts.get(item.license) ?? 0) + 1)
  }
  mkdirSync(join(outDir, 'licenses'), { recursive: true })
  const lines = [
    '# TK-Money 内置 DSH Runtime 第三方 notices',
    '',
    `固定包：${pins.package}@${pins.version}（${pins.license}）`,
    nodeDesc,
    '',
    '## 许可证汇总',
    '',
    ...[...counts.entries()].sort((a, b) => b[1] - a[1]).map(([license, count]) => `- ${license}: ${count}`),
    '',
    '## 依赖清单',
    '',
    ...licenseSummary.packages.map((item) => `- ${item.name}@${item.version} — ${item.license}`),
    ''
  ]
  writeFileSync(join(outDir, 'THIRD_PARTY_NOTICES.md'), lines.join('\n'), 'utf8')
  const dshLicense = join(outDir, 'node_modules', '@deepseek-ai', 'dsh', 'LICENSE')
  if (existsSync(dshLicense)) {
    copyFileSync(dshLicense, join(outDir, 'licenses', 'DSH-LICENSE.txt'))
  }
}

export function verifyStagedRuntime(dir, options = {}) {
  const pins = options.pins ?? PINS
  const root = resolve(dir)
  const problems = []
  const warnings = []
  const manifestPath = join(root, 'manifest.json')
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    return { ok: false, problems: [`找不到暂存目录：${root}`], warnings, manifest: null, nodeSource: null, nodeExecutablePath: null }
  }
  if (!existsSync(manifestPath)) {
    return { ok: false, problems: [`缺少 manifest：${manifestPath}`], warnings, manifest: null, nodeSource: null, nodeExecutablePath: null }
  }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    return { ok: false, problems: ['manifest 不是合法 JSON'], warnings, manifest: null, nodeSource: null, nodeExecutablePath: null }
  }
  problems.push(...validateManifest(manifest, options.platform ?? pins.nodePlatform, pins))
  const nodeSource = manifest?.nodeSource === NODE_SOURCE_SHARED ? NODE_SOURCE_SHARED : NODE_SOURCE_PRIVATE
  const entry = insideRoot(root, manifest.entry ?? '')
  let nodeExe = null
  if (!entry) problems.push(`entry 无效或越出根目录：${manifest.entry}`)
  else if (!existsSync(entry) || !statSync(entry).isFile()) problems.push(`入口不存在：${entry}`)

  if (nodeSource === NODE_SOURCE_SHARED) {
    if (existsSync(join(root, 'node')) || existsSync(join(root, 'node.exe'))) {
      problems.push('nodeSource=shared 的 runtime 目录内不应包含私有 node/node.exe 文件')
    }
    const sharedCandidate = options.sharedNodeExecutable ?? process.env[SHARED_NODE_ENV]
    if (typeof sharedCandidate !== 'string' || !sharedCandidate.trim()) {
      problems.push(`nodeSource=shared 需要传入 sharedNodeExecutable 或设置环境变量 ${SHARED_NODE_ENV}（绝对路径）`)
    } else if (!isAbsolute(sharedCandidate)) {
      problems.push(`共享 Node 可执行文件路径必须是绝对路径：${sharedCandidate}`)
      nodeExe = sharedCandidate
    } else {
      nodeExe = resolve(sharedCandidate)
      if (!existsSync(nodeExe) || !statSync(nodeExe).isFile()) {
        problems.push(`共享 Node 可执行文件不存在：${nodeExe}`)
      } else {
        const nodeHash = sha256File(nodeExe)
        if (nodeHash !== pins.nodeExeSha256) {
          problems.push(`共享 Node 可执行文件 SHA256 与官方固定值不符：${nodeHash}`)
        }
      }
    }
  } else {
    nodeExe = insideRoot(root, manifest.nodeExecutable ?? '')
    if (!nodeExe) problems.push(`nodeExecutable 无效或越出根目录：${manifest.nodeExecutable}`)
    else if (!existsSync(nodeExe) || !statSync(nodeExe).isFile()) problems.push(`Node 可执行文件不存在：${nodeExe}`)
    else {
      const nodeHash = sha256File(nodeExe)
      if (nodeHash !== pins.nodeExeSha256) {
        problems.push(`Node 可执行文件 SHA256 与官方固定值不符：${nodeHash}`)
      }
    }
  }

  const dshPkgPath = join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  if (!existsSync(dshPkgPath)) {
    problems.push(`缺少 ${pins.package} 安装：${dshPkgPath}`)
  } else {
    try {
      const pkg = JSON.parse(readFileSync(dshPkgPath, 'utf8'))
      if (pkg.version !== pins.version) problems.push(`已安装 DSH 版本不符：${pkg.version}`)
      if (pkg.license !== pins.license) problems.push(`已安装 DSH license 不符：${pkg.license}`)
      if (pkg.engines?.node !== pins.enginesNode) {
        problems.push(`已安装 DSH engines.node 不符：${pkg.engines?.node}`)
      }
    } catch {
      problems.push('DSH package.json 无法解析')
    }
  }
  const provenancePath = join(root, 'provenance.json')
  if (existsSync(provenancePath)) {
    try {
      const provenance = JSON.parse(readFileSync(provenancePath, 'utf8'))
      if (provenance.package !== pins.package || provenance.version !== pins.version) {
        problems.push('provenance.json 的包/版本与固定值不符')
      }
      if (provenance.nodeZipSha256 !== pins.nodeZipSha256) problems.push('provenance.json node zip 哈希不符')
      if (provenance.packageIntegrity !== pins.packageIntegrity) problems.push('provenance.json npm integrity 不符')
      if (provenance.nodeExeSha256 !== pins.nodeExeSha256) problems.push('provenance.json node.exe 哈希不符')
      if (nodeSource === NODE_SOURCE_SHARED && provenance.nodeSource !== undefined && provenance.nodeSource !== NODE_SOURCE_SHARED) {
        problems.push('provenance.json nodeSource 与 manifest shared 模式不一致')
      }
      if (nodeExe && existsSync(nodeExe) && statSync(nodeExe).isFile()) {
        const actual = sha256File(nodeExe)
        if (provenance.nodeExeSha256 !== actual) problems.push('provenance.json 记录与实际 Node 可执行文件哈希不一致')
      }
      if (entry && provenance.entrySha256) {
        const actual = sha256File(entry)
        if (provenance.entrySha256 !== actual) problems.push('provenance.json 记录与实际 entry 哈希不一致')
      }
    } catch {
      problems.push('provenance.json 无法解析')
    }
  } else if (options.allowMissingProvenance) {
    warnings.push('缺少 provenance.json（仅做 manifest/Node/包版本核对；--allow-missing-provenance 已启用）')
  } else {
    problems.push('缺少 provenance.json：无法核对来源与校验值（可先用 stage 生成）')
  }
  const nodeExecutablePath =
    nodeExe && isAbsolute(nodeExe) ? resolve(nodeExe) : null
  return { ok: problems.length === 0, problems, warnings, manifest, nodeSource, nodeExecutablePath }
}

export function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    stdio: options.capture ? 'pipe' : 'inherit',
    encoding: 'utf8',
    shell: process.platform === 'win32' && options.shell === true,
    cwd: options.cwd,
    env: options.env
  })
  if (result.status !== 0) {
    const detail = options.capture ? `\n${result.stdout ?? ''}\n${result.stderr ?? ''}` : ''
    throw new Error(`命令失败 (${result.status}): ${cmd} ${args.join(' ')}${detail}`)
  }
  return result.stdout ?? ''
}

export async function fetchAndExtractOfficialNode(options) {
  const pins = options.pins ?? PINS
  const workDir = options.workDir
  if (!workDir) throw new Error('fetchAndExtractOfficialNode 需要 workDir')
  const shasumsUrl = `${pins.nodeDistBase}/SHASUMS256.txt`
  const shasumsPath = join(workDir, 'SHASUMS256.txt')
  if (options.nodeShasumsPath) {
    copyFileSync(resolve(options.nodeShasumsPath), shasumsPath)
  } else {
    await download(shasumsUrl, shasumsPath)
  }
  const shasums = parseShasums(readFileSync(shasumsPath, 'utf8'))
  if (shasums.get(pins.nodeZipName) !== pins.nodeZipSha256) {
    throw new Error(`官方 SHASUMS256.txt 中 ${pins.nodeZipName} 与固定值不一致`)
  }

  const cacheDir = options.nodeCacheDir ? resolve(options.nodeCacheDir) : null
  if (cacheDir) mkdirSync(cacheDir, { recursive: true })
  const archiveDest = options.nodeArchivePath
    ? resolve(options.nodeArchivePath)
    : cacheDir
      ? join(cacheDir, pins.nodeZipName)
      : join(workDir, pins.nodeZipName)
  const archiveHashOf = (p) => (existsSync(p) && statSync(p).isFile() ? sha256File(p) : null)
  if (options.nodeArchivePath) {
    if (!existsSync(archiveDest)) throw new Error(`指定的本地 Node 归档不存在：${archiveDest}`)
    const hash = archiveHashOf(archiveDest)
    if (hash !== pins.nodeZipSha256) {
      throw new Error(`本地 Node 归档 SHA256 与官方固定值不符（来源校验失败）：${hash}`)
    }
  } else if (archiveHashOf(archiveDest) !== pins.nodeZipSha256) {
    await download(`${pins.nodeDistBase}/${pins.nodeZipName}`, archiveDest)
    const hash = archiveHashOf(archiveDest)
    if (hash !== pins.nodeZipSha256) throw new Error(`下载的 Node 归档 SHA256 不符：${hash}`)
  }
  const archiveHash = sha256File(archiveDest)

  const extractDir = join(workDir, 'node-extract')
  mkdirSync(extractDir, { recursive: true })
  if (archiveDest.endsWith('.zip')) {
    if (process.platform === 'win32') {
      run('tar.exe', ['-xf', archiveDest, '-C', extractDir], { shell: true })
    } else {
      throw new Error('官方 zip 解压只在 Windows staging 中执行')
    }
  } else {
    run(existsSync('/usr/bin/tar') ? '/usr/bin/tar' : 'tar', ['-xzf', archiveDest, '-C', extractDir])
  }
  const platformTag = String(pins.nodePlatform || '').startsWith('win32') ? 'win-x64' : 'darwin-x64'
  const extractedRoot = join(extractDir, `node-v${pins.nodeVersion}-${platformTag}`)
  const isWin = String(pins.nodePlatform || '').startsWith('win32')
  const nodeBinSrc = isWin ? join(extractedRoot, 'node.exe') : join(extractedRoot, 'bin', 'node')
  if (!existsSync(nodeBinSrc) || !statSync(nodeBinSrc).isFile()) {
    throw new Error(`解压后缺少 Node 可执行文件：${nodeBinSrc}`)
  }
  const binHash = sha256File(nodeBinSrc)
  if (binHash !== pins.nodeExeSha256) {
    throw new Error(`解压后的 Node 可执行文件 SHA256 与固定值不符：${binHash}`)
  }
  const licenseSrc = join(extractedRoot, pins.nodeLicenseName ?? 'LICENSE')
  if (!existsSync(licenseSrc)) throw new Error(`官方 Node 归档中缺少 LICENSE：${licenseSrc}`)
  const versionOut = run(nodeBinSrc, ['--version'], { capture: true }).trim()
  if (versionOut !== `v${pins.nodeVersion}`) {
    throw new Error(`解压后 Node 实际版本不符：${versionOut}（期望 v${pins.nodeVersion}）`)
  }
  return { nodeBinSrc, licenseSrc, archivePath: archiveDest, archiveHash, nodeVersion: versionOut, shasumsUrl }
}

export function installOfficialNodeExtract(extracted, options) {
  const pins = options.pins ?? PINS
  const root = resolve(options.rootDir)
  const nodeMode = options.nodeMode ?? NODE_SOURCE_SHARED
  if (![NODE_SOURCE_SHARED, NODE_SOURCE_PRIVATE].includes(nodeMode)) {
    throw new Error(`nodeMode 只能是 shared 或 private：${nodeMode}`)
  }
  mkdirSync(join(root, 'licenses'), { recursive: true })
  copyFileSync(extracted.licenseSrc, join(root, 'licenses', 'Node-LICENSE.txt'))
  const isWin = String(pins.nodePlatform || '').startsWith('win32')
  if (nodeMode === NODE_SOURCE_SHARED) {
    const nodeOut = resolve(options.nodeOutDir)
    if (isSubpath(root, nodeOut) || isSubpath(nodeOut, root)) {
      throw new Error(`--node-out（${nodeOut}）必须与 runtime 目录（${root}）相互独立，不能嵌套`)
    }
    const relExe = sharedNodeExecutableRel(pins)
    const destBin = join(nodeOut, ...relExe.split('/'))
    mkdirSync(dirname(destBin), { recursive: true })
    if (existsSync(destBin)) rmSync(destBin, { force: true })
    copyFileSync(extracted.nodeBinSrc, destBin)
    if (!isWin) chmodSync(destBin, 0o755)
    copyFileSync(extracted.licenseSrc, join(nodeOut, 'LICENSE'))
    writeFileSync(
      join(nodeOut, 'node-provenance.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          nodeSource: NODE_SOURCE_SHARED,
          nodeVersion: pins.nodeVersion,
          platform: pins.nodePlatform,
          executable: relExe,
          nodeDistUrl: `${pins.nodeDistBase}/${pins.nodeZipName}`,
          nodeShasumsUrl: `${pins.nodeDistBase}/SHASUMS256.txt`,
          nodeZipSha256: pins.nodeZipSha256,
          nodeExeSha256: pins.nodeExeSha256,
          licenseFile: 'LICENSE'
        },
        null,
        2
      ) + '\n',
      'utf8'
    )
    return {
      nodeSource: NODE_SOURCE_SHARED,
      manifestNodeExecutable: SHARED_NODE_EXECUTABLE,
      sharedNodeExecutablePath: destBin,
      nodeOutDir: nodeOut
    }
  }
  const privateName = isWin ? 'node.exe' : 'node'
  const destPrivate = join(root, privateName)
  if (existsSync(destPrivate)) rmSync(destPrivate, { force: true })
  copyFileSync(extracted.nodeBinSrc, destPrivate)
  if (!isWin) chmodSync(destPrivate, 0o755)
  return { nodeSource: NODE_SOURCE_PRIVATE, manifestNodeExecutable: privateName, privateNodePath: destPrivate }
}

export function buildRuntimeProvenance({ pins = PINS, lockPath, rootDir, entryAbsPath, licenseSummary, nodeMode }) {
  const provenance = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    package: pins.package,
    version: pins.version,
    license: pins.license,
    enginesNode: pins.enginesNode,
    packageTarball: pins.packageTarball,
    packageIntegrity: pins.packageIntegrity,
    lockSha256: sha256File(lockPath),
    nodeVersion: pins.nodeVersion,
    platform: pins.nodePlatform,
    nodeDistUrl: `${pins.nodeDistBase}/${pins.nodeZipName}`,
    nodeShasumsUrl: `${pins.nodeDistBase}/SHASUMS256.txt`,
    nodeZipSha256: pins.nodeZipSha256,
    nodeExeSha256: pins.nodeExeSha256,
    nodeSource: nodeMode,
    entrySha256: sha256File(entryAbsPath),
    dependencyCount: licenseSummary.packages.length,
    missingLicenseCount: licenseSummary.noLicense.length,
    noticesSha256: sha256File(join(rootDir, 'THIRD_PARTY_NOTICES.md'))
  }
  if (nodeMode === NODE_SOURCE_SHARED) {
    provenance.sharedNode = {
      directoryInResources: 'node',
      executableInNodeDir: sharedNodeExecutableRel(pins),
      sha256: pins.nodeExeSha256,
      version: pins.nodeVersion
    }
  }
  return provenance
}

export async function stageDshRuntimeWindows(outDir, options = {}) {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new Error(
      `当前 staging 只固定并验证 Windows x64（win32-x64）；当前环境 ${process.platform}-${process.arch}。` +
        '其它平台须先固定对应来源/校验值并分别验收（D-08：不默认宣布跨平台）。'
    )
  }
  const root = resolve(REPO_ROOT, outDir)
  const nodeOut = resolve(REPO_ROOT, options.nodeOut ?? 'resources/node')
  const nodeMode = options.nodeMode ?? NODE_SOURCE_SHARED
  if (root === REPO_ROOT || root === nodeOut) throw new Error('非法输出目录组合')
  if (isSubpath(root, nodeOut) || isSubpath(nodeOut, root)) {
    throw new Error(`--node-out（${nodeOut}）不能与 --out（${root}）相互嵌套`)
  }
  const lockPath = join(REPO_ROOT, 'packaging', 'dsh-runtime', 'package-lock.json')
  const pkgTemplatePath = join(REPO_ROOT, 'packaging', 'dsh-runtime', 'package.json')
  if (!existsSync(lockPath) || !existsSync(pkgTemplatePath)) {
    throw new Error('缺少 packaging/dsh-runtime/package-lock.json 或 package.json')
  }
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  const top = lock.packages?.['node_modules/@deepseek-ai/dsh']
  if (
    top?.version !== PINS.version ||
    top?.integrity !== PINS.packageIntegrity ||
    top?.resolved !== PINS.packageTarball
  ) {
    throw new Error('仓库锁文件中的 @deepseek-ai/dsh 版本/integrity/resolved 与固定常量不一致')
  }

  const work = mkdtempSync(join(tmpdir(), 'tk-dsh-stage-'))
  try {
    console.log('[stage-dsh-runtime] 1/5 下载/校验官方 Node 24.22.3 及 SHASUMS256.txt')
    const extracted = await fetchAndExtractOfficialNode({
      pins: PINS,
      workDir: work,
      nodeArchivePath: options.nodeArchive,
      nodeCacheDir: options.nodeCacheDir,
      nodeShasumsPath: options.nodeShasums
    })

    console.log('[stage-dsh-runtime] 2/5 安装共享/私有 Node 可执行文件并核对版本')
    if (existsSync(root)) rmSync(root, { recursive: true, force: true })
    const nodeInstall = installOfficialNodeExtract(extracted, {
      pins: PINS,
      rootDir: root,
      nodeOutDir: nodeOut,
      nodeMode
    })

    console.log('[stage-dsh-runtime] 3/5 通过锁定依赖安装官方 @deepseek-ai/dsh@0.3.0-rc.3（npm ci）')
    writeFileSync(join(root, 'package.json'), readFileSync(pkgTemplatePath, 'utf8'), 'utf8')
    copyFileSync(lockPath, join(root, 'package-lock.json'))
    const npmArgs = ['ci', '--ignore-scripts', '--no-audit', '--no-fund', `--registry=${options.registry ?? 'https://registry.npmjs.org/'}`]
    if (options.preferOffline) npmArgs.push('--prefer-offline')
    if (options.npmCache) npmArgs.push('--cache', resolve(options.npmCache))
    const nodeBinDir = dirname(nodeInstall.sharedNodeExecutablePath ?? nodeInstall.privateNodePath)
    run('npm', npmArgs, {
      cwd: root,
      shell: true,
      env: { ...process.env, PATH: `${nodeBinDir};${process.env.PATH ?? ''}` }
    })

    console.log('[stage-dsh-runtime] 4/5 校验实际版本/平台/许可证并生成 notices')
    const dshPkg = JSON.parse(readFileSync(join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8'))
    if (dshPkg.version !== PINS.version) throw new Error(`安装后的 DSH 版本不符：${dshPkg.version}`)
    if (dshPkg.license !== PINS.license) throw new Error(`安装后的 DSH license 不符：${dshPkg.license}`)
    if (dshPkg.engines?.node !== PINS.enginesNode) throw new Error(`安装后的 DSH engines.node 不符：${dshPkg.engines?.node}`)
    const entryRel = 'node_modules/@deepseek-ai/dsh/lib/bin.js'
    if (!existsSync(join(root, entryRel))) throw new Error(`安装后缺少入口：${entryRel}`)
    const licenseSummary = collectLicenseSummary(join(root, 'node_modules'))
    writeNotices(root, licenseSummary, PINS, { nodeSource: nodeMode })

    console.log('[stage-dsh-runtime] 5/5 写入 manifest.json 与 provenance.json')
    const manifest = {
      schemaVersion: 1,
      package: PINS.package,
      version: PINS.version,
      node: PINS.nodeVersion,
      platform: PINS.nodePlatform,
      entry: entryRel,
      nodeSource: nodeMode,
      nodeExecutable: nodeInstall.manifestNodeExecutable
    }
    writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    const provenance = buildRuntimeProvenance({
      pins: PINS,
      lockPath,
      rootDir: root,
      entryAbsPath: join(root, entryRel),
      licenseSummary,
      nodeMode
    })
    writeFileSync(join(root, 'provenance.json'), JSON.stringify(provenance, null, 2) + '\n', 'utf8')

    const verified = verifyStagedRuntime(root, {
      sharedNodeExecutable: nodeInstall.sharedNodeExecutablePath
    })
    if (!verified.ok) throw new Error(`staging 完成但自检失败：\n${verified.problems.join('\n')}`)
    console.log(`[stage-dsh-runtime] 完成：${root}（nodeSource=${nodeMode}）`)
    console.log(`[stage-dsh-runtime] Node SHA256=${PINS.nodeExeSha256}`)
    console.log(`[stage-dsh-runtime] ${PINS.package}@${PINS.version} 依赖数=${licenseSummary.packages.length} 缺 license=${licenseSummary.noLicense.length}`)
    return { root, nodeOut, nodeMode, sharedNodeExecutablePath: nodeInstall.sharedNodeExecutablePath ?? null }
  } finally {
    try {
      rmSync(work, { recursive: true, force: true })
    } catch {
      // 临时目录清理失败不影响已生成的暂存件
    }
  }
}

function main() {
  const args = process.argv.slice(2)
  const valueOf = (flag) => {
    const idx = args.indexOf(flag)
    if (idx < 0) return undefined
    const val = args[idx + 1]
    if (!val) fail(`${flag} 需要参数`)
    return val
  }
  if (args.includes('--help') || args.includes('-h')) {
    console.log(
      [
        '用法:',
        '  node scripts/stage-dsh-runtime.mjs [--out resources/dsh-runtime] [--node-out resources/node] [--node-mode shared|private]',
        '    [--node-archive <官方归档路径>] [--node-cache-dir <缓存目录>] [--registry <url>] [--prefer-offline]',
        '  node scripts/stage-dsh-runtime.mjs --verify-only <dir> [--shared-node <abs-path>] [--allow-missing-provenance]',
        '说明:',
        '  默认 node-mode=shared：runtime manifest nodeSource="shared"、nodeExecutable="shared"，无私有 Node 文件；',
        '  共享 Node 输出到 --node-out（默认 resources/node/bin/node.exe，macOS 为 bin/node），校验官方 SHASUMS256 与固定哈希。',
        `  校验 shared runtime 需 --shared-node 或环境变量 ${SHARED_NODE_ENV} 提供共享 Node 绝对路径；旧私有 Node manifest 仍向后兼容。`
      ].join('\n')
    )
    return
  }
  const verifyOnly = valueOf('--verify-only')
  if (verifyOnly !== undefined) {
    const result = verifyStagedRuntime(verifyOnly, {
      allowMissingProvenance: args.includes('--allow-missing-provenance'),
      sharedNodeExecutable: valueOf('--shared-node') ? resolve(REPO_ROOT, valueOf('--shared-node')) : undefined
    })
    for (const warning of result.warnings) console.warn(`[stage-dsh-runtime] 警告：${warning}`)
    if (!result.ok) {
      for (const problem of result.problems) console.error(`[stage-dsh-runtime] 失败：${problem}`)
      process.exit(1)
    }
    console.log(
      `[stage-dsh-runtime] 校验通过：${resolve(verifyOnly)}（${PINS.package}@${PINS.version} / Node ${PINS.nodeVersion} / ${PINS.nodePlatform} / ${result.nodeSource}）`
    )
    return
  }
  const options = {
    nodeOut: valueOf('--node-out') ?? 'resources/node',
    nodeMode: valueOf('--node-mode') ?? NODE_SOURCE_SHARED,
    nodeArchive: valueOf('--node-archive'),
    nodeCacheDir: valueOf('--node-cache-dir'),
    nodeShasums: valueOf('--node-shasums'),
    registry: valueOf('--registry'),
    npmCache: valueOf('--npm-cache'),
    preferOffline: args.includes('--prefer-offline')
  }
  const outDir = valueOf('--out') ?? 'resources/dsh-runtime'
  stageDshRuntimeWindows(outDir, options).catch((error) => fail(error instanceof Error ? error.message : String(error)))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
