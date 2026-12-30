#!/usr/bin/env node
/**
 * 全量测试入口（package.json `pnpm test`）：
 * 0. 前置架构守卫：legacy 隔离边界 + 并行/串行媒体名单完整性；
 * 1. 不带参数：先并行跑主套件（排除串行媒体名单），全部通过后再单独串行跑媒体名单；任一步失败立即非零退出；
 * 2. 带参数（如 `pnpm test src/.../foo.test.ts` 或 `-t pattern`）：直接透传给单次 `vitest run`，便于单文件/单用例调试。
 * 全程不依赖 shell 字符串拼接，Windows 与 POSIX 一致（直接 `process.execPath` 运行 vitest.mjs）。
 */
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { SERIAL_TEST_FILES } from './serial-test-files.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(SCRIPT_DIR, '..')
const require = createRequire(path.join(ROOT, 'package.json'))
const vitestCli = path.join(path.dirname(require.resolve('vitest/package.json')), 'vitest.mjs')

function runNode(args, extraEnv = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, ...extraEnv },
    stdio: 'inherit'
  })
  if (result.error) {
    console.error('[run-tests] 启动子进程失败：', result.error.message)
    return 1
  }
  return typeof result.status === 'number' ? result.status : 1
}

const preLegacy = runNode([path.join(SCRIPT_DIR, 'check-legacy-boundary.mjs')])
if (preLegacy !== 0) process.exit(preLegacy)
const preSplit = runNode([path.join(SCRIPT_DIR, 'check-parallel-test-split.mjs')])
if (preSplit !== 0) process.exit(preSplit)
const preStore = runNode([path.join(SCRIPT_DIR, 'check-ade-store-subscriptions.mjs')])
if (preStore !== 0) process.exit(preStore)
const preTimeouts = runNode([path.join(SCRIPT_DIR, 'check-test-timeouts.mjs')])
if (preTimeouts !== 0) process.exit(preTimeouts)

const userArgs = process.argv.slice(2)
if (userArgs.length > 0) {
  process.exit(runNode([vitestCli, 'run', ...userArgs], { TK_MONEY_TEST_PHASE: 'passthrough' }))
}

const t0 = Date.now()
console.log(`[run-tests] 第 1/2 步：并行主测试套件（排除 ${SERIAL_TEST_FILES.length} 个媒体/ffmpeg 相关文件）`)
const mainCode = runNode([vitestCli, 'run'], { TK_MONEY_TEST_PHASE: 'main' })
if (mainCode !== 0) {
  console.error(`[run-tests] 并行主套件失败（exit ${mainCode}），按 fail-fast 不再执行后续步骤`)
  process.exit(mainCode)
}

const t1 = Date.now()
console.log(`[run-tests] 第 2/2 步：串行媒体/ffmpeg 测试组（${SERIAL_TEST_FILES.length} 个文件，fileParallelism=false）`)
const serialCode = runNode([vitestCli, 'run', ...SERIAL_TEST_FILES], { TK_MONEY_TEST_PHASE: 'serial-media' })
if (serialCode !== 0) process.exit(serialCode)

console.log(`[run-tests] 全部通过：主套件 ${((t1 - t0) / 1000).toFixed(1)}s + 串行媒体组 ${((Date.now() - t1) / 1000).toFixed(1)}s = 总墙钟 ${((Date.now() - t0) / 1000).toFixed(1)}s`)
