#!/usr/bin/env node
/**
 * Agent Interaction sidecar 产物 staging 与哈希校验（迁移规格 §7.3 / §7.4 / §18）。
 *
 * 用法：
 *   node scripts/stage-agent-interaction.mjs --from <engine-ts-dist-dir> [--out <dir>] [--lock <path>]
 *   node scripts/stage-agent-interaction.mjs --verify-only [dir] [--lock <path>]
 *
 * 规则：
 * - 只复制普通文件（拒绝 symlink），不从源码构建、不使用 npm file: 或 submodule；
 * - 每个文件写入前后都核对 packaging/agent-interaction-lock.json 中的 sizeBytes 与 sha256；
 * - 输出确定性 manifest.json（无时间戳、无本机绝对路径）。
 */
import { copyFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
export const REPO_ROOT = resolve(dirname(SCRIPT_PATH), '..')
export const DEFAULT_LOCK_PATH = join(REPO_ROOT, 'packaging', 'agent-interaction-lock.json')

export function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

export function loadAgentInteractionLock(lockPath = DEFAULT_LOCK_PATH) {
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  if (!lock || lock.lockVersion !== 1 || !lock.entryFile || !lock.artifacts || typeof lock.artifacts !== 'object') {
    throw new Error(`invalid agent-interaction lock: ${lockPath}`)
  }
  if (!lock.artifacts[lock.entryFile]) {
    throw new Error(`lock entryFile ${lock.entryFile} missing from artifacts`)
  }
  return lock
}

export function verifyStagedAgentInteraction(outDir, lock) {
  if (!existsSync(outDir) || !statSync(outDir).isDirectory()) {
    throw new Error(`staged agent-interaction directory missing: ${outDir}`)
  }
  for (const [name, expected] of Object.entries(lock.artifacts)) {
    const filePath = join(outDir, name)
    if (!existsSync(filePath)) throw new Error(`missing staged artifact: ${name}`)
    const st = lstatSync(filePath)
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`staged artifact must be regular non-symlink file: ${name}`)
    if (st.size !== expected.sizeBytes) throw new Error(`size mismatch for ${name}: got ${st.size}, expected ${expected.sizeBytes}`)
    const actual = sha256Buffer(readFileSync(filePath))
    if (actual !== expected.sha256) throw new Error(`sha256 mismatch for ${name}: got ${actual}, expected ${expected.sha256}`)
  }
  const manifestPath = join(outDir, 'manifest.json')
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (manifest.sourceCommit !== lock.sourceCommit || manifest.version !== lock.version || manifest.protocolVersion !== lock.protocolVersion) {
      throw new Error('staged manifest.json does not match lock metadata')
    }
  }
  return { ok: true, entryFile: join(outDir, lock.entryFile) }
}

function buildManifest(lock) {
  const artifacts = {}
  for (const name of Object.keys(lock.artifacts).sort()) {
    artifacts[name] = {
      sha256: lock.artifacts[name].sha256,
      sizeBytes: lock.artifacts[name].sizeBytes
    }
  }
  return {
    protocolVersion: lock.protocolVersion,
    implementation: lock.implementation,
    version: lock.version,
    sourceCommit: lock.sourceCommit,
    entryFile: lock.entryFile,
    artifacts
  }
}

export function stageAgentInteraction({ fromDir, outDir = join(REPO_ROOT, 'resources', 'agent-interaction'), lock }) {
  if (!fromDir) throw new Error('--from <engine-ts-dist-dir> is required')
  if (!existsSync(fromDir) || !statSync(fromDir).isDirectory()) {
    throw new Error(`source dist directory missing: ${fromDir}`)
  }

  for (const name of Object.keys(lock.artifacts)) {
    const src = join(fromDir, name)
    if (!existsSync(src)) throw new Error(`source artifact missing: ${src}`)
    const st = lstatSync(src)
    if (!st.isFile() || st.isSymbolicLink()) throw new Error(`source artifact must be regular file: ${name}`)
    if (st.size !== lock.artifacts[name].sizeBytes) {
      throw new Error(`source size mismatch for ${name}: refusing to stage unverified artifact`)
    }
    if (sha256Buffer(readFileSync(src)) !== lock.artifacts[name].sha256) {
      throw new Error(`source sha256 mismatch for ${name}: refusing to stage unverified artifact`)
    }
  }

  mkdirSync(outDir, { recursive: true })
  if (lstatSync(outDir).isSymbolicLink()) {
    throw new Error(`refusing to stage into symlink outDir: ${outDir}`)
  }

  for (const [name, expected] of Object.entries(lock.artifacts)) {
    const src = join(fromDir, name)
    const dest = join(outDir, name)
    const tmp = `${dest}.tmp-${process.pid}`
    copyFileSync(src, tmp)
    renameSync(tmp, dest)
    chmodSync(dest, parseInt(expected.mode ?? '0644', 8))
  }

  const sumsPath = join(fromDir, 'SHA256SUMS')
  if (existsSync(sumsPath) && lstatSync(sumsPath).isFile()) {
    const text = readFileSync(sumsPath, 'utf8')
    for (const [name, expected] of Object.entries(lock.artifacts)) {
      const line = text.split(/\r?\n/).find((l) => l.trimEnd().endsWith(`  ${name}`) || l.trimEnd().endsWith(` ${name}`))
      if (line && !line.startsWith(expected.sha256)) {
        throw new Error(`source SHA256SUMS disagrees with lock for ${name}`)
      }
    }
    writeFileSync(join(outDir, 'SHA256SUMS'), text, { mode: 0o644 })
  }

  writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(buildManifest(lock), null, 2)}\n`, { mode: 0o644 })
  return verifyStagedAgentInteraction(outDir, lock)
}

function parseArgs(argv) {
  const opts = { verifyOnly: false, fromDir: null, outDir: null, verifyDir: null, lockPath: DEFAULT_LOCK_PATH }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--verify-only') {
      opts.verifyOnly = true
      if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        opts.verifyDir = argv[i + 1]
        i += 1
      }
    } else if (a === '--from') {
      opts.fromDir = argv[++i]
    } else if (a === '--out') {
      opts.outDir = argv[++i]
    } else if (a === '--lock') {
      opts.lockPath = resolve(argv[++i])
    } else {
      throw new Error(`unknown argument: ${a}`)
    }
  }
  return opts
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  try {
    const opts = parseArgs(process.argv.slice(2))
    const lock = loadAgentInteractionLock(opts.lockPath)
    if (opts.verifyOnly) {
      const dir = resolve(opts.verifyDir ?? opts.outDir ?? join(REPO_ROOT, 'resources', 'agent-interaction'))
      const res = verifyStagedAgentInteraction(dir, lock)
      console.log(JSON.stringify({ ok: true, verifiedDir: dir, entryFile: res.entryFile }))
    } else {
      const outDir = resolve(opts.outDir ?? join(REPO_ROOT, 'resources', 'agent-interaction'))
      const res = stageAgentInteraction({ fromDir: opts.fromDir ? resolve(opts.fromDir) : null, outDir, lock })
      console.log(JSON.stringify({ ok: true, stagedDir: outDir, entryFile: res.entryFile }))
    }
  } catch (err) {
    console.error(`[stage-agent-interaction] ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
