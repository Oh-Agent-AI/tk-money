#!/usr/bin/env node
/**
 * TK-Money 内置 DSH 可复现 staging（WP-08 / REL-09）。
 *
 * 目标：只从固定官方来源构建 resources/dsh-runtime：
 *   - 官方 Node 24.22.3（Windows x64 官方 zip，校验官方 SHASUMS256 与固定哈希）；
 *   - 官方 npm 包 @deepseek-ai/dsh@0.3.0-rc.3，依赖由仓库内锁文件固定（npm ci）；
 *   - 生成 manifest.json 与 provenance.json（来源、校验值、实际版本、平台、许可证/notices）。
 *
 * 不依赖、不复制本机已安装的 DeepSeek Harness 桌面版或任何本机 DSH 安装。
 * 当前只支持 Windows x64（D-08：不默认宣布跨平台；其它平台须分别实现并验收）。
 *
 * 用法：
 *   node scripts/stage-dsh-runtime.mjs [--out resources/dsh-runtime]
 *   node scripts/stage-dsh-runtime.mjs --verify-only resources/dsh-runtime [--allow-missing-provenance]
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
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
import { basename, dirname, join, relative, resolve } from 'node:path'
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

function fail(message) {
  console.error(`[stage-dsh-runtime] ${message}`)
  process.exit(1)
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
  if (typeof manifest.nodeExecutable !== 'string' || !manifest.nodeExecutable) {
    errors.push('nodeExecutable 缺失')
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

export function writeNotices(outDir, licenseSummary, pins = PINS) {
  const counts = new Map()
  for (const item of licenseSummary.packages) {
    counts.set(item.license, (counts.get(item.license) ?? 0) + 1)
  }
  const lines = [
    '# TK-Money 内置 DSH Runtime 第三方 notices',
    '',
    `固定包：${pins.package}@${pins.version}（${pins.license}）`,
    `独立 Node：${pins.nodeVersion}（${pins.nodePlatform}），许可证全文见 licenses/Node-LICENSE.txt`,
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
    return { ok: false, problems: [`找不到暂存目录：${root}`], warnings, manifest: null }
  }
  if (!existsSync(manifestPath)) {
    return { ok: false, problems: [`缺少 manifest：${manifestPath}`], warnings, manifest: null }
  }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    return { ok: false, problems: ['manifest 不是合法 JSON'], warnings, manifest: null }
  }
  problems.push(...validateManifest(manifest, options.platform ?? pins.nodePlatform, pins))
  const entry = insideRoot(root, manifest.entry ?? '')
  const nodeExe = insideRoot(root, manifest.nodeExecutable ?? '')
  if (!entry) problems.push(`entry 无效或越出根目录：${manifest.entry}`)
  else if (!existsSync(entry) || !statSync(entry).isFile()) problems.push(`入口不存在：${entry}`)
  if (!nodeExe) problems.push(`nodeExecutable 无效或越出根目录：${manifest.nodeExecutable}`)
  else if (!existsSync(nodeExe) || !statSync(nodeExe).isFile()) problems.push(`Node 可执行文件不存在：${nodeExe}`)
  else {
    const nodeHash = sha256File(nodeExe)
    if (nodeHash !== pins.nodeExeSha256) {
      problems.push(`Node 可执行文件 SHA256 与官方固定值不符：${nodeHash}`)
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
      if (nodeExe) {
        const actual = sha256File(nodeExe)
        if (provenance.nodeExeSha256 !== actual) problems.push('provenance.json 记录与实际 node.exe 哈希不一致')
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
  return { ok: problems.length === 0, problems, warnings, manifest }
}

export function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    stdio: options.capture ? 'pipe' : 'inherit',
    encoding: 'utf8',
    shell: process.platform === 'win32' && options.shell === true,
    cwd: options.cwd
  })
  if (result.status !== 0) {
    const detail = options.capture ? `\n${result.stdout ?? ''}\n${result.stderr ?? ''}` : ''
    throw new Error(`命令失败 (${result.status}): ${cmd} ${args.join(' ')}${detail}`)
  }
  return result.stdout ?? ''
}

async function stage(outDir) {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    fail(
      `当前 staging 只固定并验证 Windows x64（win32-x64）；当前环境 ${process.platform}-${process.arch}。` +
        '其它平台须先固定对应来源/校验值并分别验收（D-08：不默认宣布跨平台）。'
    )
  }
  const root = resolve(REPO_ROOT, outDir)
  const lockPath = join(REPO_ROOT, 'packaging', 'dsh-runtime', 'package-lock.json')
  const pkgTemplatePath = join(REPO_ROOT, 'packaging', 'dsh-runtime', 'package.json')
  if (!existsSync(lockPath) || !existsSync(pkgTemplatePath)) {
    fail('缺少 packaging/dsh-runtime/package-lock.json 或 package.json')
  }
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  const top = lock.packages?.['node_modules/@deepseek-ai/dsh']
  if (
    top?.version !== PINS.version ||
    top?.integrity !== PINS.packageIntegrity ||
    top?.resolved !== PINS.packageTarball
  ) {
    fail('仓库锁文件中的 @deepseek-ai/dsh 版本/integrity/resolved 与固定常量不一致')
  }

  const work = mkdtempSync(join(tmpdir(), 'tk-dsh-stage-'))
  try {
    console.log('[stage-dsh-runtime] 1/5 下载官方 Node 24.22.3 及 SHASUMS256.txt')
    const shasumsPath = join(work, 'SHASUMS256.txt')
    await download(`${PINS.nodeDistBase}/SHASUMS256.txt`, shasumsPath)
    const shasums = parseShasums(readFileSync(shasumsPath, 'utf8'))
    const zipEntryName = PINS.nodeZipName
    const exeEntryName = 'win-x64/node.exe'
    if (shasums.get(zipEntryName) !== PINS.nodeZipSha256) {
      fail(`官方 SHASUMS256.txt 中 ${zipEntryName} 与固定值不一致`)
    }
    if (shasums.get(exeEntryName) !== PINS.nodeExeSha256) {
      fail(`官方 SHASUMS256.txt 中 ${exeEntryName} 与固定值不一致`)
    }
    const zipPath = join(work, PINS.nodeZipName)
    await download(`${PINS.nodeDistBase}/${PINS.nodeZipName}`, zipPath)
    const zipHash = sha256File(zipPath)
    if (zipHash !== PINS.nodeZipSha256) fail(`下载的 Node zip SHA256 不符：${zipHash}`)

    console.log('[stage-dsh-runtime] 2/5 解压并校验独立 Node 可执行文件')
    mkdirSync(join(work, 'node'), { recursive: true })
    if (process.platform === 'win32') {
      run('tar.exe', ['-xf', zipPath, '-C', join(work, 'node')], { shell: true })
    } else {
      fail('仅支持 Windows 上解压官方 zip')
    }
    const extractedDir = join(work, 'node', `node-v${PINS.nodeVersion}-win-x64`)
    const nodeExeSrc = join(extractedDir, 'node.exe')
    if (!existsSync(nodeExeSrc)) fail(`解压后缺少 node.exe：${nodeExeSrc}`)
    if (sha256File(nodeExeSrc) !== PINS.nodeExeSha256) fail('解压后的 node.exe SHA256 与固定值不符')

    if (existsSync(root)) {
      // 只清理由本脚本管理的暂存根，避免把旧版本文件混进新暂存
      rmSync(root, { recursive: true, force: true })
    }
    mkdirSync(join(root, 'licenses'), { recursive: true })
    copyFileSync(nodeExeSrc, join(root, 'node.exe'))
    const licenseSrc = join(extractedDir, 'LICENSE')
    if (existsSync(licenseSrc)) copyFileSync(licenseSrc, join(root, 'licenses', 'Node-LICENSE.txt'))
    else fail('官方 Node zip 中缺少 LICENSE')
    const nodeVersionOut = run(join(root, 'node.exe'), ['--version'], { capture: true }).trim()
    if (nodeVersionOut !== `v${PINS.nodeVersion}`) {
      fail(`独立 Node 实际版本不符：${nodeVersionOut}`)
    }

    console.log('[stage-dsh-runtime] 3/5 通过锁定依赖安装官方 @deepseek-ai/dsh@0.3.0-rc.3（npm ci）')
    writeFileSync(join(root, 'package.json'), readFileSync(pkgTemplatePath, 'utf8'), 'utf8')
    copyFileSync(lockPath, join(root, 'package-lock.json'))
    run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org/'], {
      cwd: root,
      shell: true
    })

    console.log('[stage-dsh-runtime] 4/5 校验实际版本/平台/许可证并生成 notices')
    const dshPkg = JSON.parse(readFileSync(join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8'))
    if (dshPkg.version !== PINS.version) fail(`安装后的 DSH 版本不符：${dshPkg.version}`)
    if (dshPkg.license !== PINS.license) fail(`安装后的 DSH license 不符：${dshPkg.license}`)
    if (dshPkg.engines?.node !== PINS.enginesNode) fail(`安装后的 DSH engines.node 不符：${dshPkg.engines?.node}`)
    const entryRel = 'node_modules/@deepseek-ai/dsh/lib/bin.js'
    if (!existsSync(join(root, entryRel))) fail(`安装后缺少入口：${entryRel}`)
    const licenseSummary = collectLicenseSummary(join(root, 'node_modules'))
    writeNotices(root, licenseSummary)

    console.log('[stage-dsh-runtime] 5/5 写入 manifest.json 与 provenance.json')
    const manifest = {
      schemaVersion: 1,
      package: PINS.package,
      version: PINS.version,
      node: PINS.nodeVersion,
      platform: PINS.nodePlatform,
      entry: entryRel,
      nodeExecutable: 'node.exe'
    }
    writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    const provenance = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      package: PINS.package,
      version: PINS.version,
      license: PINS.license,
      enginesNode: PINS.enginesNode,
      packageTarball: PINS.packageTarball,
      packageIntegrity: PINS.packageIntegrity,
      lockSha256: sha256File(lockPath),
      nodeVersion: PINS.nodeVersion,
      platform: PINS.nodePlatform,
      nodeDistUrl: `${PINS.nodeDistBase}/${PINS.nodeZipName}`,
      nodeShasumsUrl: `${PINS.nodeDistBase}/SHASUMS256.txt`,
      nodeZipSha256: PINS.nodeZipSha256,
      nodeExeSha256: PINS.nodeExeSha256,
      entrySha256: sha256File(join(root, entryRel)),
      dependencyCount: licenseSummary.packages.length,
      missingLicenseCount: licenseSummary.noLicense.length,
      noticesSha256: sha256File(join(root, 'THIRD_PARTY_NOTICES.md'))
    }
    writeFileSync(join(root, 'provenance.json'), JSON.stringify(provenance, null, 2) + '\n', 'utf8')

    const verified = verifyStagedRuntime(root)
    if (!verified.ok) fail(`staging 完成但自检失败：\n${verified.problems.join('\n')}`)
    console.log(`[stage-dsh-runtime] 完成：${root}`)
    console.log(`[stage-dsh-runtime] node.exe SHA256=${PINS.nodeExeSha256}`)
    console.log(`[stage-dsh-runtime] ${PINS.package}@${PINS.version} 依赖数=${licenseSummary.packages.length} 缺 license=${licenseSummary.noLicense.length}`)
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
  if (args.includes('--help') || args.includes('-h')) {
    console.log(
      [
        '用法:',
        '  node scripts/stage-dsh-runtime.mjs [--out resources/dsh-runtime]',
        '  node scripts/stage-dsh-runtime.mjs --verify-only <dir> [--allow-missing-provenance]'
      ].join('\n')
    )
    return
  }
  const verifyIndex = args.indexOf('--verify-only')
  if (verifyIndex >= 0) {
    const dir = args[verifyIndex + 1]
    if (!dir) fail('--verify-only 需要目录参数')
    const result = verifyStagedRuntime(dir, {
      allowMissingProvenance: args.includes('--allow-missing-provenance')
    })
    for (const warning of result.warnings) console.warn(`[stage-dsh-runtime] 警告：${warning}`)
    if (!result.ok) {
      for (const problem of result.problems) console.error(`[stage-dsh-runtime] 失败：${problem}`)
      process.exit(1)
    }
    console.log(
      `[stage-dsh-runtime] 校验通过：${resolve(dir)}（${PINS.package}@${PINS.version} / Node ${PINS.nodeVersion} / ${PINS.nodePlatform}）`
    )
    return
  }
  const outIndex = args.indexOf('--out')
  const outDir = outIndex >= 0 ? args[outIndex + 1] : 'resources/dsh-runtime'
  if (!outDir) fail('--out 需要目录参数')
  stage(outDir).catch((error) => fail(error instanceof Error ? error.message : String(error)))
}

if (import.meta.url === `file:///${(process.argv[1] ?? '').replace(/\\/g, '/')}` || process.argv[1]?.endsWith('stage-dsh-runtime.mjs')) {
  main()
}
