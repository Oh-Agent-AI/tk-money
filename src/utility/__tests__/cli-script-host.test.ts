import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  pickScriptHost,
  toSpawnableCommand,
  type ResolvedCommand,
  type ScriptHostProbe
} from '../runtime/cli-detector'

const ELECTRON = join('C:', 'app', 'electron.exe')
const SHIM_DIR = join('C:', 'shims')

// 只认识 nodes 里列出的 node.exe：值是 `node --version` 的输出，null 表示跑不起来
function probeWith(
  nodes: Record<string, string | null>,
  overrides: Partial<ScriptHostProbe> = {}
): ScriptHostProbe {
  const table = new Map(Object.entries(nodes).map(([path, version]) => [path.toLowerCase(), version]))
  return {
    platform: 'win32',
    electron: true,
    execPath: ELECTRON,
    nodeMajor: 22,
    pathDirs: [],
    isFile: (filePath) => table.has(filePath.toLowerCase()),
    nodeVersion: async (nodePath) => table.get(nodePath.toLowerCase()) ?? null,
    ...overrides
  }
}

function scriptCommand(): ResolvedCommand {
  return {
    executable: ELECTRON,
    prefixArgs: [join(SHIM_DIR, 'node_modules', 'codex', 'bin', 'codex.js')],
    resolvedPath: join(SHIM_DIR, 'codex.cmd')
  }
}

describe('pickScriptHost', () => {
  it('prefers the node.exe sitting next to the shim over one on PATH', async () => {
    const sibling = join(SHIM_DIR, 'node.exe')
    const onPath = join('C:', 'other', 'node.exe')
    const probe = probeWith(
      { [sibling]: 'v22.1.0', [onPath]: 'v24.0.0' },
      { pathDirs: [join('C:', 'other')] }
    )
    expect(await pickScriptHost(SHIM_DIR, probe)).toBe(sibling)
  })

  it('walks PATH in order when the shim has no sibling node', async () => {
    const first = join('C:', 'first', 'node.exe')
    const second = join('C:', 'second', 'node.exe')
    const probe = probeWith({ [second]: 'v22.19.0', [first]: 'v22.14.0' }, { pathDirs: [join('C:', 'first'), join('C:', 'second')] })
    expect(await pickScriptHost(SHIM_DIR, probe)).toBe(first)
  })

  it('skips a node older than the bundled one and takes the next candidate', async () => {
    const old = join(SHIM_DIR, 'node.exe')
    const usable = join('C:', 'new', 'node.exe')
    const probe = probeWith({ [old]: 'v18.20.4', [usable]: 'v23.11.0' }, { pathDirs: [join('C:', 'new')] })
    expect(await pickScriptHost(SHIM_DIR, probe)).toBe(usable)
  })

  it('returns null when every candidate is missing, too old or broken', async () => {
    const probe = probeWith(
      { [join(SHIM_DIR, 'node.exe')]: 'v16.20.2', [join('C:', 'x', 'node.exe')]: null },
      { pathDirs: [join('C:', 'x'), join('C:', 'empty')] }
    )
    expect(await pickScriptHost(SHIM_DIR, probe)).toBeNull()
  })

  it('never hands back the Electron binary itself', async () => {
    const probe = probeWith({ [ELECTRON]: 'v22.16.0' }, { pathDirs: [join('C:', 'app')] })
    expect(await pickScriptHost(SHIM_DIR, probe)).toBeNull()
  })
})

describe('toSpawnableCommand', () => {
  it('puts a script CLI on the user node when running inside Electron', async () => {
    const node = join('C:', 'nodejs', 'node.exe')
    const probe = probeWith({ [node]: 'v22.19.0' }, { pathDirs: [join('C:', 'nodejs')] })
    const command = scriptCommand()
    const resolved = await toSpawnableCommand(command, probe)
    expect(resolved?.executable).toBe(node)
    expect(resolved?.prefixArgs).toEqual(command.prefixArgs)
    expect(resolved?.resolvedPath).toBe(command.resolvedPath)
    expect(command.executable).toBe(ELECTRON)
  })

  it('keeps Electron node when no usable node is installed', async () => {
    const command = scriptCommand()
    expect(await toSpawnableCommand(command, probeWith({}))).toEqual(command)
  })

  it('leaves native executables alone', async () => {
    const node = join('C:', 'nodejs', 'node.exe')
    const probe = probeWith({ [node]: 'v22.19.0' }, { pathDirs: [join('C:', 'nodejs')] })
    const command: ResolvedCommand = {
      executable: join(SHIM_DIR, 'claude.exe'),
      prefixArgs: [],
      resolvedPath: join(SHIM_DIR, 'claude.exe')
    }
    expect(await toSpawnableCommand(command, probe)).toEqual(command)
  })

  it('leaves commands that ship their own runtime alone', async () => {
    const node = join('C:', 'nodejs', 'node.exe')
    const probe = probeWith({ [node]: 'v22.19.0' }, { pathDirs: [join('C:', 'nodejs')] })
    const command: ResolvedCommand = {
      executable: join('C:', 'DeepSeek Harness.exe'),
      prefixArgs: ['--expose-internals', 'cli.js'],
      resolvedPath: join('C:', 'cli.js'),
      env: { ELECTRON_RUN_AS_NODE: '1' }
    }
    expect(await toSpawnableCommand(command, probe)).toEqual(command)
  })

  it('is a no-op outside Electron: process.execPath is already a real node there', async () => {
    const node = join('C:', 'nodejs', 'node.exe')
    const command = scriptCommand()
    expect(await toSpawnableCommand(command, probeWith({ [node]: 'v22.19.0' }, { electron: false }))).toEqual(command)
  })

  it('is a no-op on other platforms', async () => {
    const command = scriptCommand()
    expect(await toSpawnableCommand(command, probeWith({}, { platform: 'darwin' }))).toEqual(command)
  })

  it('passes a missing command through', async () => {
    expect(await toSpawnableCommand(null, probeWith({}))).toBeNull()
  })
})
