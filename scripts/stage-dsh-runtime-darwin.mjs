#!/usr/bin/env node
/**
 * TK-Money 内置 DSH 可复现 staging（macOS x64 / darwin-x64，默认共享 Node 契约）。
 *
 * 与 Windows 版（scripts/stage-dsh-runtime.mjs）共用校验与来源核验逻辑：
 *   - 官方 Node 24.22.3（macOS x64 官方 tar.gz，校验官方 SHASUMS256 与固定哈希）；
 *     默认 node-mode=shared：Node 输出到 --node-out（默认 resources/node/bin/node），
 *     runtime manifest 写 nodeSource='shared'、nodeExecutable='shared'，runtime 内不含私有 Node；
 *     传 --node-mode private 可生成旧的私有 Node 布局（用于旧契约对照）。
 *   - 官方 npm 包 @deepseek-ai/dsh@0.3.0-rc.3，依赖由仓库内锁文件固定（npm ci --ignore-scripts）；
 *   - 生成 manifest.json、provenance.json、THIRD_PARTY_NOTICES.md 与 Node LICENSE。
 *
 * 平台边界沿用 D-08：staging 安装只允许 macOS x64（darwin-x64）；校验函数跨平台，
 * 共享模式需传入 sharedNodeExecutable 或环境变量 ADE_DSH_NODE_EXECUTABLE 指定共享 Node 绝对路径。
 *
 * 用法：
 *   node scripts/stage-dsh-runtime-darwin.mjs [--out resources/dsh-runtime] [--node-out resources/node]
 *     [--node-mode shared|private] [--node-archive <官方 tar.gz 路径>] [--node-cache-dir <dir>] [--registry <url>]
 *   node scripts/stage-dsh-runtime-darwin.mjs --verify-only <dir> [--shared-node <abs-path>] [--allow-missing-provenance]
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  NODE_SOURCE_PRIVATE,
  NODE_SOURCE_SHARED,
  SHARED_NODE_ENV,
  buildRuntimeProvenance,
  collectLicenseSummary,
  fetchAndExtractOfficialNode,
  installOfficialNodeExtract,
  isSubpath,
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
const SCRIPT_PATH = fileURLToPath(import.meta.url)

function fail(message) {
  console.error(`[stage-dsh-runtime-darwin] ${message}`)
  process.exit(1)
}

/** 用 darwin 固定值校验暂存目录（package-darwin.mjs 也复用此入口）；支持 options.sharedNodeExecutable。 */
export function verifyDshRuntimeDarwin(dir, options = {}) {
  return verifyStagedRuntime(dir, { ...options, pins: DARWIN_PINS })
}

export function parseDshStageDarwinArgs(argv) {
  const options = {
    out: 'resources/dsh-runtime',
    nodeOut: 'resources/node',
    nodeMode: NODE_SOURCE_SHARED,
    registry: 'https://registry.npmjs.org/'
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => {
      const value = argv[i + 1]
      if (!value) fail(`${arg} 需要参数`)
      i += 1
      return value
    }
    if (arg === '--out') options.out = next()
    else if (arg === '--node-out') options.nodeOut = next()
    else if (arg === '--node-mode') options.nodeMode = next()
    else if (arg === '--node-archive') options.nodeArchive = next()
    else if (arg === '--node-cache-dir') options.nodeCacheDir = next()
    else if (arg === '--node-shasums') options.nodeShasums = next()
    else if (arg === '--npm-cache') options.npmCache = next()
    else if (arg === '--registry') options.registry = next()
    else if (arg === '--prefer-offline') options.preferOffline = true
    else if (arg === '--verify-only') options.verifyOnly = next()
    else if (arg === '--shared-node') options.sharedNode = next()
    else if (arg === '--allow-missing-provenance') options.allowMissingProvenance = true
    else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          '用法:',
          '  node scripts/stage-dsh-runtime-darwin.mjs [--out resources/dsh-runtime] [--node-out resources/node]',
          '    [--node-mode shared|private] [--node-archive <官方 tar.gz 路径>] [--node-cache-dir <dir>]',
          '    [--npm-cache <dir>] [--prefer-offline] [--registry <url>]',
          '  node scripts/stage-dsh-runtime-darwin.mjs --verify-only <dir> [--shared-node <abs-path>] [--allow-missing-provenance]',
          '说明:',
          '  默认 node-mode=shared：manifest nodeSource="shared"、nodeExecutable="shared"，runtime 内无私有 Node；',
          '  共享 Node 写入 --node-out/bin/node（默认 resources/node/bin/node），并附 LICENSE 与 node-provenance.json。',
          `  shared 模式校验需 --shared-node 或环境变量 ${SHARED_NODE_ENV} 传入共享 Node 绝对路径并核对固定 SHA256。`
        ].join('\n')
      )
      process.exit(0)
    } else {
      fail(`未知参数：${arg}`)
    }
  }
  if (![NODE_SOURCE_SHARED, NODE_SOURCE_PRIVATE].includes(options.nodeMode)) {
    fail(`--node-mode 只能是 shared 或 private：${options.nodeMode}`)
  }
  return options
}

export async function stageDshRuntimeDarwin(outDir, options = {}) {
  if (process.platform !== 'darwin' || process.arch !== 'x64') {
    throw new Error(
      `当前 staging 只固定并验证 macOS x64（darwin-x64）；当前环境 ${process.platform}-${process.arch}。` +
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
    top?.version !== DARWIN_PINS.version ||
    top?.integrity !== DARWIN_PINS.packageIntegrity ||
    top?.resolved !== DARWIN_PINS.packageTarball
  ) {
    throw new Error('仓库锁文件中的 @deepseek-ai/dsh 版本/integrity/resolved 与固定常量不一致')
  }

  const work = mkdtempSync(join(tmpdir(), 'tk-dsh-stage-darwin-'))
  try {
    console.log('[stage-dsh-runtime-darwin] 1/5 下载/校验官方 Node 24.22.3 (macOS x64) 及 SHASUMS256.txt')
    const extracted = await fetchAndExtractOfficialNode({
      pins: DARWIN_PINS,
      workDir: work,
      nodeArchivePath: options.nodeArchive,
      nodeCacheDir: options.nodeCacheDir,
      nodeShasumsPath: options.nodeShasums
    })

    console.log(`[stage-dsh-runtime-darwin] 2/5 安装 ${nodeMode} Node 24.22.3 到目标位置并核对版本/哈希`)
    if (existsSync(root)) {
      rmSync(root, { recursive: true, force: true })
    }
    const nodeInstall = installOfficialNodeExtract(extracted, {
      pins: DARWIN_PINS,
      rootDir: root,
      nodeOutDir: nodeOut,
      nodeMode
    })

    console.log('[stage-dsh-runtime-darwin] 3/5 通过锁定依赖安装官方 @deepseek-ai/dsh@0.3.0-rc.3（npm ci --ignore-scripts）')
    writeFileSync(join(root, 'package.json'), readFileSync(pkgTemplatePath, 'utf8'), 'utf8')
    copyFileSync(lockPath, join(root, 'package-lock.json'))
    const npmArgs = [
      'ci',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      `--registry=${options.registry ?? 'https://registry.npmjs.org/'}`
    ]
    if (options.preferOffline) npmArgs.push('--prefer-offline')
    if (options.npmCache) npmArgs.push('--cache', resolve(options.npmCache))
    const nodeBinDir = dirname(nodeInstall.sharedNodeExecutablePath ?? nodeInstall.privateNodePath)
    run('npm', npmArgs, {
      cwd: root,
      env: { ...process.env, PATH: `${nodeBinDir}:${process.env.PATH ?? ''}` }
    })

    console.log('[stage-dsh-runtime-darwin] 4/5 校验实际版本/平台/许可证并生成 notices')
    const dshPkgPath = join(root, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
    const dshPkg = JSON.parse(readFileSync(dshPkgPath, 'utf8'))
    if (dshPkg.version !== DARWIN_PINS.version) throw new Error(`安装后的 DSH 版本不符：${dshPkg.version}`)
    if (dshPkg.license !== DARWIN_PINS.license) throw new Error(`安装后的 DSH license 不符：${dshPkg.license}`)
    if (dshPkg.engines?.node !== DARWIN_PINS.enginesNode) throw new Error(`安装后的 DSH engines.node 不符：${dshPkg.engines?.node}`)
    if (!existsSync(join(root, ENTRY_REL))) throw new Error(`安装后缺少入口：${ENTRY_REL}`)
    const licenseSummary = collectLicenseSummary(join(root, 'node_modules'))
    writeNotices(root, licenseSummary, DARWIN_PINS, { nodeSource: nodeMode })

    console.log('[stage-dsh-runtime-darwin] 5/5 写入 manifest.json 与 provenance.json')
    const manifest = {
      schemaVersion: 1,
      package: DARWIN_PINS.package,
      version: DARWIN_PINS.version,
      node: DARWIN_PINS.nodeVersion,
      platform: DARWIN_PINS.nodePlatform,
      entry: ENTRY_REL,
      nodeSource: nodeMode,
      nodeExecutable: nodeInstall.manifestNodeExecutable
    }
    writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    const provenance = buildRuntimeProvenance({
      pins: DARWIN_PINS,
      lockPath,
      rootDir: root,
      entryAbsPath: join(root, ENTRY_REL),
      licenseSummary,
      nodeMode
    })
    writeFileSync(join(root, 'provenance.json'), JSON.stringify(provenance, null, 2) + '\n', 'utf8')

    const verified = verifyDshRuntimeDarwin(root, {
      sharedNodeExecutable: nodeInstall.sharedNodeExecutablePath
    })
    if (!verified.ok) throw new Error(`staging 完成但自检失败：\n${verified.problems.join('\n')}`)
    console.log(`[stage-dsh-runtime-darwin] 完成：${root}（nodeSource=${nodeMode}）`)
    if (nodeInstall.sharedNodeExecutablePath) {
      console.log(`[stage-dsh-runtime-darwin] 共享 Node：${nodeInstall.sharedNodeExecutablePath} SHA256=${DARWIN_PINS.nodeExeSha256}`)
    } else {
      console.log(`[stage-dsh-runtime-darwin] 私有 Node：${nodeInstall.privateNodePath} SHA256=${DARWIN_PINS.nodeExeSha256}`)
    }
    console.log(
      `[stage-dsh-runtime-darwin] ${DARWIN_PINS.package}@${DARWIN_PINS.version} 依赖数=${licenseSummary.packages.length} 缺 license=${licenseSummary.noLicense.length}`
    )
    return {
      root,
      nodeOut: nodeInstall.nodeOutDir ?? null,
      nodeMode,
      sharedNodeExecutablePath: nodeInstall.sharedNodeExecutablePath ?? null,
      privateNodePath: nodeInstall.privateNodePath ?? null
    }
  } finally {
    try {
      rmSync(work, { recursive: true, force: true })
    } catch {
      // 临时目录清理失败不影响已生成的暂存件
    }
  }
}

function main() {
  const options = parseDshStageDarwinArgs(process.argv.slice(2))
  if (options.verifyOnly) {
    const result = verifyDshRuntimeDarwin(options.verifyOnly, {
      allowMissingProvenance: options.allowMissingProvenance,
      sharedNodeExecutable: options.sharedNode ? resolve(REPO_ROOT, options.sharedNode) : undefined
    })
    for (const warning of result.warnings) console.warn(`[stage-dsh-runtime-darwin] 警告：${warning}`)
    if (!result.ok) {
      for (const problem of result.problems) console.error(`[stage-dsh-runtime-darwin] 失败：${problem}`)
      process.exit(1)
    }
    console.log(
      `[stage-dsh-runtime-darwin] 校验通过：${resolve(options.verifyOnly)}（${DARWIN_PINS.package}@${DARWIN_PINS.version} / Node ${DARWIN_PINS.nodeVersion} / ${DARWIN_PINS.nodePlatform} / ${result.nodeSource}）`
    )
    return
  }
  stageDshRuntimeDarwin(options.out, options).catch((error) => fail(error instanceof Error ? error.message : String(error)))
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  main()
}
