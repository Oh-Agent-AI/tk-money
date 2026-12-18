#!/usr/bin/env node
/**
 * TK-Money 内置 DSH 可复现 staging（macOS x64 / darwin-x64）。
 *
 * 与 Windows 版（scripts/stage-dsh-runtime.mjs）同构的另一平台实现：
 * 只从固定官方来源构建 resources/dsh-runtime（darwin 变体）：
 *   - 官方 Node 24.22.3（macOS x64 官方 tar.gz，校验官方 SHASUMS256 与固定哈希）；
 *   - 官方 npm 包 @deepseek-ai/dsh@0.3.0-rc.3，依赖由仓库内锁文件固定（npm ci --ignore-scripts）；
 *   - 生成 manifest.json（platform=darwin-x64、nodeExecutable=node）与 provenance.json。
 *
 * 平台边界沿用 D-08：不默认宣布跨平台；本脚本只允许 macOS x64，
 * 与 Windows 版互不替代（Windows 侧暂存件的 manifest platform 为 win32-x64，
 * 运行时按 `${process.platform}-${process.arch}` 严格比对后 fail-closed）。
 *
 * 用法：
 *   node scripts/stage-dsh-runtime-darwin.mjs [--out resources/dsh-runtime] [--registry <npm-registry>]
 *   node scripts/stage-dsh-runtime-darwin.mjs --verify-only <dir> [--allow-missing-provenance]
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  collectLicenseSummary,
  download,
  parseShasums,
  run,
  sha256File,
  verifyStagedRuntime,
  writeNotices
} from './stage-dsh-runtime.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * darwin-x64 固定值。键名与 Windows 版 PINS 保持一致（nodeZipSha256 在此指官方 tar.gz），
 * 以便原样复用 verifyStagedRuntime 的 manifest/provenance 比对。
 * tar.gz 哈希来自官方 SHASUMS256.txt；bin/node 无单文件 SHASUMS 条目，
 * 其哈希从钉定的官方 tar.gz 解出后计算并钉死（解压结果确定）。
 */
export const DARWIN_PINS = {
  package: '@deepseek-ai/dsh',
  version: '0.3.0-rc.3',
  license: 'MIT',
  enginesNode: '^24.22.3 || >=26.13.1',
  packageIntegrity:
    'sha512-ASBp5S7iLwPiXq4F2ieQm7dxuXJllid2BcKgxkI2kkOUBIZBXbXblhIBP44Oes+Uq/j5189J6/nIPgcXTNPxUA==',
  packageTarball:
    'https://registry.npmjs.org/@deepseek-ai/dsh/-/dsh-0.3.0-rc.3.tgz',
  nodeVersion: '24.22.3',
  nodePlatform: 'darwin-x64',
  nodeDistBase: 'https://nodejs.org/dist/v24.22.3',
  nodeZipName: 'node-v24.22.3-darwin-x64.tar.gz',
  nodeZipSha256: '977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7',
  nodeExeSha256: '796184b9a19ed300b1ba7cd0f7e49558fee9fc0f05080bb036025490a5a2edf3',
  nodeLicenseName: 'LICENSE'
}

const ENTRY_REL = 'node_modules/@deepseek-ai/dsh/lib/bin.js'
const SCRIPT = 'stage-dsh-runtime-darwin.mjs'

function fail(message) {
  console.error(`[stage-dsh-runtime-darwin] ${message}`)
  process.exit(1)
}

/** 用 darwin 固定值校验暂存目录（package-darwin.mjs 也复用此入口）。 */
export function verifyDshRuntimeDarwin(dir, options = {}) {
  return verifyStagedRuntime(dir, { ...options, pins: DARWIN_PINS })
}

function parseArgs(argv) {
  const options = { out: 'resources/dsh-runtime', registry: 'https://registry.npmjs.org/' }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--out') {
      const value = argv[i + 1]
      if (!value) fail('--out 需要目录参数')
      options.out = value
      i += 1
    } else if (arg === '--registry') {
      const value = argv[i + 1]
      if (!value) fail('--registry 需要参数')
      options.registry = value
      i += 1
    } else if (arg === '--verify-only') {
      const value = argv[i + 1]
      if (!value) fail('--verify-only 需要目录参数')
      options.verifyOnly = value
      i += 1
    } else if (arg === '--allow-missing-provenance') {
      options.allowMissingProvenance = true
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          '用法:',
          '  node scripts/stage-dsh-runtime-darwin.mjs [--out resources/dsh-runtime] [--registry <npm-registry>]',
          '  node scripts/stage-dsh-runtime-darwin.mjs --verify-only <dir> [--allow-missing-provenance]'
        ].join('\n')
      )
      process.exit(0)
    } else {
      fail(`未知参数：${arg}`)
    }
  }
  return options
}

async function stage(outDir, options) {
  if (process.platform !== 'darwin' || process.arch !== 'x64') {
    fail(
      `当前 staging 只固定并验证 macOS x64（darwin-x64）；当前环境 ${process.platform}-${process.arch}。` +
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
  // 与 Windows 版一致：锁文件顶层的 dsh 条目必须与固定常量一致
  const top = lock.packages?.['node_modules/@deepseek-ai/dsh']
  if (
    top?.version !== DARWIN_PINS.version ||
    top?.integrity !== DARWIN_PINS.packageIntegrity ||
    top?.resolved !== DARWIN_PINS.packageTarball
  ) {
    fail('仓库锁文件中的 @deepseek-ai/dsh 版本/integrity/resolved 与固定常量不一致')
  }

  const work = mkdtempSync(join(tmpdir(), 'tk-dsh-stage-darwin-'))
  try {
    console.log('[stage-dsh-runtime-darwin] 1/5 下载官方 Node 24.22.3 (macOS x64) 及 SHASUMS256.txt')
    const shasumsPath = join(work, 'SHASUMS256.txt')
    await download(`${DARWIN_PINS.nodeDistBase}/SHASUMS256.txt`, shasumsPath)
    const shasums = parseShasums(readFileSync(shasumsPath, 'utf8'))
    const tarballEntryName = DARWIN_PINS.nodeZipName
    if (shasums.get(tarballEntryName) !== DARWIN_PINS.nodeZipSha256) {
      fail(`官方 SHASUMS256.txt 中 ${tarballEntryName} 与固定值不一致`)
    }
    const tarballPath = join(work, DARWIN_PINS.nodeZipName)
    await download(`${DARWIN_PINS.nodeDistBase}/${DARWIN_PINS.nodeZipName}`, tarballPath)
    const tarballHash = sha256File(tarballPath)
    if (tarballHash !== DARWIN_PINS.nodeZipSha256) fail(`下载的 Node tar.gz SHA256 不符：${tarballHash}`)

    console.log('[stage-dsh-runtime-darwin] 2/5 解压并校验独立 Node 可执行文件')
    const extractDir = join(work, 'node')
    mkdirSync(extractDir, { recursive: true })
    run('/usr/bin/tar', ['-xzf', tarballPath, '-C', extractDir])
    const extractedDir = join(extractDir, `node-v${DARWIN_PINS.nodeVersion}-darwin-x64`)
    const nodeBinSrc = join(extractedDir, 'bin', 'node')
    if (!existsSync(nodeBinSrc) || !statSync(nodeBinSrc).isFile()) {
      fail(`解压后缺少 bin/node：${nodeBinSrc}`)
    }
    if (sha256File(nodeBinSrc) !== DARWIN_PINS.nodeExeSha256) fail('解压后的 bin/node SHA256 与固定值不符')

    if (existsSync(root)) {
      // 只清理由本脚本管理的暂存根，避免把旧版本文件混进新暂存
      rmSync(root, { recursive: true, force: true })
    }
    mkdirSync(join(root, 'licenses'), { recursive: true })
    copyFileSync(nodeBinSrc, join(root, 'node'))
    // tar 解包保留执行位；显式再设一次，避免异常环境丢失
    run('/bin/chmod', ['755', join(root, 'node')])
    const licenseSrc = join(extractedDir, DARWIN_PINS.nodeLicenseName)
    if (existsSync(licenseSrc)) copyFileSync(licenseSrc, join(root, 'licenses', 'Node-LICENSE.txt'))
    else fail('官方 Node tar.gz 中缺少 LICENSE')
    const nodeVersionOut = run(join(root, 'node'), ['--version'], { capture: true }).trim()
    if (nodeVersionOut !== `v${DARWIN_PINS.nodeVersion}`) {
      fail(`独立 Node 实际版本不符：${nodeVersionOut}`)
    }

    console.log('[stage-dsh-runtime-darwin] 3/5 通过锁定依赖安装官方 @deepseek-ai/dsh@0.3.0-rc.3（npm ci --ignore-scripts）')
    writeFileSync(join(root, 'package.json'), readFileSync(pkgTemplatePath, 'utf8'), 'utf8')
    copyFileSync(lockPath, join(root, 'package-lock.json'))
    run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', `--registry=${options.registry}`], {
      cwd: root
    })

    console.log('[stage-dsh-runtime-darwin] 4/5 校验实际版本/平台/许可证并生成 notices')
    const dshPkgPath = join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
    const dshPkg = JSON.parse(readFileSync(dshPkgPath, 'utf8'))
    if (dshPkg.version !== DARWIN_PINS.version) fail(`安装后的 DSH 版本不符：${dshPkg.version}`)
    if (dshPkg.license !== DARWIN_PINS.license) fail(`安装后的 DSH license 不符：${dshPkg.license}`)
    if (dshPkg.engines?.node !== DARWIN_PINS.enginesNode) fail(`安装后的 DSH engines.node 不符：${dshPkg.engines?.node}`)
    if (!existsSync(join(root, ENTRY_REL))) fail(`安装后缺少入口：${ENTRY_REL}`)
    const licenseSummary = collectLicenseSummary(join(root, 'node_modules'))
    writeNotices(root, licenseSummary, DARWIN_PINS)

    console.log('[stage-dsh-runtime-darwin] 5/5 写入 manifest.json 与 provenance.json')
    const manifest = {
      schemaVersion: 1,
      package: DARWIN_PINS.package,
      version: DARWIN_PINS.version,
      node: DARWIN_PINS.nodeVersion,
      platform: DARWIN_PINS.nodePlatform,
      entry: ENTRY_REL,
      nodeExecutable: 'node'
    }
    writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    const provenance = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      package: DARWIN_PINS.package,
      version: DARWIN_PINS.version,
      license: DARWIN_PINS.license,
      enginesNode: DARWIN_PINS.enginesNode,
      packageTarball: DARWIN_PINS.packageTarball,
      packageIntegrity: DARWIN_PINS.packageIntegrity,
      lockSha256: sha256File(lockPath),
      nodeVersion: DARWIN_PINS.nodeVersion,
      platform: DARWIN_PINS.nodePlatform,
      nodeDistUrl: `${DARWIN_PINS.nodeDistBase}/${DARWIN_PINS.nodeZipName}`,
      nodeShasumsUrl: `${DARWIN_PINS.nodeDistBase}/SHASUMS256.txt`,
      nodeZipSha256: DARWIN_PINS.nodeZipSha256,
      nodeExeSha256: DARWIN_PINS.nodeExeSha256,
      entrySha256: sha256File(join(root, ENTRY_REL)),
      dependencyCount: licenseSummary.packages.length,
      missingLicenseCount: licenseSummary.noLicense.length,
      noticesSha256: sha256File(join(root, 'THIRD_PARTY_NOTICES.md'))
    }
    writeFileSync(join(root, 'provenance.json'), JSON.stringify(provenance, null, 2) + '\n', 'utf8')

    const verified = verifyDshRuntimeDarwin(root)
    if (!verified.ok) fail(`staging 完成但自检失败：\n${verified.problems.join('\n')}`)
    console.log(`[stage-dsh-runtime-darwin] 完成：${root}`)
    console.log(`[stage-dsh-runtime-darwin] bin/node SHA256=${DARWIN_PINS.nodeExeSha256}`)
    console.log(
      `[stage-dsh-runtime-darwin] ${DARWIN_PINS.package}@${DARWIN_PINS.version} 依赖数=${licenseSummary.packages.length} 缺 license=${licenseSummary.noLicense.length}`
    )
  } finally {
    try {
      rmSync(work, { recursive: true, force: true })
    } catch {
      // 临时目录清理失败不影响已生成的暂存件
    }
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.verifyOnly) {
    const result = verifyDshRuntimeDarwin(options.verifyOnly, {
      allowMissingProvenance: options.allowMissingProvenance
    })
    for (const warning of result.warnings) console.warn(`[stage-dsh-runtime-darwin] 警告：${warning}`)
    if (!result.ok) {
      for (const problem of result.problems) console.error(`[stage-dsh-runtime-darwin] 失败：${problem}`)
      process.exit(1)
    }
    console.log(
      `[stage-dsh-runtime-darwin] 校验通过：${resolve(options.verifyOnly)}（${DARWIN_PINS.package}@${DARWIN_PINS.version} / Node ${DARWIN_PINS.nodeVersion} / ${DARWIN_PINS.nodePlatform}）`
    )
    return
  }
  stage(options.out, options).catch((error) => fail(error instanceof Error ? error.message : String(error)))
}

if (process.argv[1]?.endsWith(SCRIPT)) {
  main()
}
