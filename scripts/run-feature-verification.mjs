#!/usr/bin/env node
/**
 * Runnable entrypoint for controlled local loopback Project Feature Map
 * verification with Playwright (`playwright-core`).
 *
 * Example:
 *   node scripts/run-feature-verification.mjs \
 *     --synthetic \
 *     --project-dir docs/examples \
 *     --map-id orders-loopback-smoke \
 *     --output-dir /tmp/tk-money-feature-verify
 */
import { spawn } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = resolve(root, '.tmp-feature-verify-build')
const outFile = resolve(outDir, 'cli-entry.cjs')

try {
  await build({
    root,
    configFile: false,
    logLevel: 'warn',
    resolve: {
      alias: { '@shared': resolve(root, 'src/shared') }
    },
    build: {
      ssr: resolve(root, 'src/utility/verification/cli-entry.ts'),
      outDir,
      emptyOutDir: true,
      target: 'node22',
      minify: false,
      sourcemap: 'inline',
      rollupOptions: {
        external: ['electron', 'playwright-core'],
        output: { format: 'cjs', entryFileNames: 'cli-entry.cjs' }
      }
    }
  })

  if (!existsSync(outFile)) {
    throw new Error(`Verification CLI bundle not found at ${outFile}`)
  }

  const child = spawn(process.execPath, [outFile, ...process.argv.slice(2)], {
    cwd: root,
    env: process.env,
    stdio: 'inherit'
  })
  const code = await new Promise((resolveExit, reject) => {
    child.once('error', reject)
    child.once('exit', (exitCode, signal) => resolveExit(exitCode ?? (signal ? 1 : 0)))
  })
  process.exitCode = Number(code)
} finally {
  rmSync(outDir, { recursive: true, force: true })
}
