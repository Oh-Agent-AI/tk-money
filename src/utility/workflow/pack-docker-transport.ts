import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'

export type DockerReply =
  | { status: 'exit'; code: number; stdout: Buffer; stderrBytes: number }
  | { status: 'overflow' | 'unknown' }

export type DockerTransport = (
  args: readonly string[], options: { signal: AbortSignal; maxOutput: number; input?: Buffer }
) => Promise<DockerReply>

export interface LocalDockerPin {
  readonly cli: '/usr/bin/docker' | '/usr/local/bin/docker'
  readonly cliSha256: string
  readonly daemonId: string
  readonly engineVersion: string
  readonly runcCommit: string
  readonly containerdCommit: string
  readonly image: string
}

export function localDockerTransport(pin: LocalDockerPin): DockerTransport | undefined {
  if (process.platform !== 'linux' || process.arch !== 'x64' ||
      !process.getuid || process.getuid() === 0 ||
      !['/usr/bin/docker', '/usr/local/bin/docker'].includes(pin.cli)) return
  const uid = process.getuid()
  const cli = pin.cli
  const socketDir = '/run/user/' + uid
  const socket = socketDir + '/docker.sock'
  try {
    if (realpathSync(cli) !== cli || realpathSync(socket) !== socket) return
    for (let parent = dirname(cli); parent !== '/'; parent = dirname(parent)) {
      const stat = lstatSync(parent)
      if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o022)) return
    }
    const binary = lstatSync(cli)
    const dir = lstatSync(socketDir)
    const endpoint = lstatSync(socket)
    if (!binary.isFile() || binary.uid !== 0 || (binary.mode & 0o022) ||
        binary.size > 128 * 1024 * 1024 ||
        createHash('sha256').update(readFileSync(cli)).digest('hex') !== pin.cliSha256 ||
        !dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077) ||
        !endpoint.isSocket() || endpoint.uid !== uid || (endpoint.mode & 0o006)) return
    for (const parent of ['/run', '/run/user']) {
      const stat = lstatSync(parent)
      if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o022)) return
    }
  } catch {
    return
  }

  return (args, { input, maxOutput, signal }) => new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    if (signal.aborted) { resolve({ status: 'unknown' }); return }
    try {
      child = spawn(cli, ['--config=/proc/self/fd', '--host=unix://' + socket, ...args], {
        cwd: '/', env: { HOME: '/dev/null', PATH: '/usr/bin:/bin' }, shell: false,
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch {
      resolve({ status: 'unknown' })
      return
    }
    const chunks: Buffer[] = []
    let remaining = maxOutput
    let stderrBytes = 0
    let failure: 'overflow' | 'unknown' | undefined
    const stop = (status: typeof failure) => {
      failure ??= status
      child.kill('SIGKILL')
    }
    const abort = () => stop('unknown')
    const collect = (chunk: Buffer, stderr: boolean) => {
      if (failure) return
      remaining -= chunk.length
      if (remaining < 0) { stop('overflow'); return }
      if (stderr) stderrBytes += chunk.length
      else chunks.push(chunk)
    }
    signal.addEventListener('abort', abort, { once: true })
    child.stdout!.on('data', (chunk: Buffer) => collect(chunk, false))
    child.stderr!.on('data', (chunk: Buffer) => collect(chunk, true))
    child.stdin!.on('error', () => stop('unknown'))
    child.on('error', () => stop('unknown'))
    child.on('close', (code) => {
      signal.removeEventListener('abort', abort)
      resolve(failure ? { status: failure } : code === null ? { status: 'unknown' }
        : { status: 'exit', code, stdout: Buffer.concat(chunks), stderrBytes })
    })
    child.stdin!.end(input)
  })
}
