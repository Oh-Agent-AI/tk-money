import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = resolve(root, '.tmp-spike-build')
const outFile = resolve(outDir, 'browser-use-spike.cjs')

await build({
  root,
  configFile: false,
  logLevel: 'warn',
  resolve: {
    alias: { '@shared': resolve(root, 'src/shared') }
  },
  build: {
    ssr: resolve(root, 'scripts/browser-use-spike.ts'),
    outDir,
    emptyOutDir: true,
    target: 'node22',
    minify: false,
    sourcemap: 'inline',
    rollupOptions: {
      external: ['electron', 'playwright-core'],
      output: { format: 'cjs', entryFileNames: 'browser-use-spike.cjs' }
    }
  }
})

const electron = resolve(root, 'node_modules/electron/dist/electron.exe')
if (!existsSync(electron)) {
  throw new Error(`Electron executable not found at ${electron}`)
}
if (!existsSync(outFile)) {
  throw new Error(`Spike bundle not found at ${outFile}`)
}

const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const child = spawn(electron, [outFile], { cwd: root, env, stdio: 'inherit' })
const code = await new Promise((resolveExit, reject) => {
  child.once('error', reject)
  child.once('exit', (exitCode, signal) => resolveExit(exitCode ?? (signal ? 1 : 0)))
})
process.exit(Number(code))
