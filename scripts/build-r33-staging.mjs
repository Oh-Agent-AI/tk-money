#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { chmodSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const [destination, ...extra] = process.argv.slice(2)
if (!destination || extra.length) {
  console.error('Usage: build-r33-staging.mjs OUTPUT.cjs')
  process.exit(2)
}
const root = fileURLToPath(new URL('../', import.meta.url))
const require = createRequire(import.meta.url)
const resolveVite = createRequire(require.resolve('vite'))
const esbuild = resolveVite.resolve('esbuild/bin/esbuild')
const out = resolve(destination)
const build = spawnSync(esbuild, [
  'src/utility/trusted-worker/service.ts', '--bundle', '--platform=node', '--target=node24', '--format=cjs',
  '--banner:js=#!/usr/bin/env node', '--tsconfig=tsconfig.node.json', '--outfile=' + out
], { cwd: root, stdio: 'inherit' })
if (build.error) throw build.error
if (build.status !== 0) process.exit(build.status ?? 1)
chmodSync(out, 0o755)
