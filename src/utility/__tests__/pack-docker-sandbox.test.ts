import { describe, expect, it } from 'vitest'
import { createPackDockerSandbox, PACK_DOCKER_RUNTIME, packDockerRuntimeHash } from '../workflow/pack-docker-sandbox'
import type { DockerReply, DockerTransport } from '../workflow/pack-docker-transport'

const pin = {
  cli: '/usr/bin/docker' as const, cliSha256: 'a'.repeat(64), daemonId: 'fixture-daemon',
  engineVersion: '28.5.0', runcCommit: 'fixture-runc', containerdCommit: 'fixture-containerd', image: 'sha256:' + 'b'.repeat(64)
}
const id = 'c'.repeat(64)
const ok = (data: string | object, code = 0): DockerReply => ({
  status: 'exit', code, stdout: Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)), stderrBytes: 0
})
const input = {
  program: Buffer.from([0, 255, 4]), stdin: Buffer.from([255, 0, 1]), argv: ['a b', '$(literal)', '\n'],
  env: {}, limits: { wallMs: 3000, cpuMs: 3000, memoryBytes: 134217728, writableBytes: 262144,
    outputBytes: 262144, maxProcesses: 1 as const }
}

function fixture(mode?: 'inventory' | 'daemon' | 'mount' | 'create' | 'remove' | 'overflow' | 'owner' | 'cancel' | 'exit') {
  const calls: string[][] = []
  let container: any
  const transport: DockerTransport = async (args, options) => {
    calls.push([...args])
    if (args[0] === 'info') return ok({
      ID: pin.daemonId, ServerVersion: pin.engineVersion, OSType: 'linux', Architecture: 'x86_64',
      RuncCommit: { ID: pin.runcCommit }, ContainerdCommit: { ID: pin.containerdCommit },
      CgroupVersion: '2', CgroupDriver: 'systemd', MemoryLimit: true, SwapLimit: mode !== 'daemon',
      CpuCfsPeriod: true, CpuCfsQuota: true, PidsLimit: true,
      SecurityOptions: ['name=rootless', 'name=seccomp,profile=builtin']
    })
    if (args[1] === 'ls') return ok(mode === 'inventory' ? 'unresolved' : '')
    if (args[0] === 'image') return ok({ Id: pin.image, Os: 'linux', Architecture: 'amd64', Config: {} })
    if (args[1] === 'create') {
      if (mode === 'create') return { status: 'unknown' }
      const name = args.find((arg) => arg.startsWith('--name='))!.slice(7)
      expect(name).toMatch(/^oaw-pack-[\da-f-]{36}$/)
      expect(args).toEqual(expect.arrayContaining([
        '--pull=never', '--ipc=none', '--network=none', '--log-driver=none', '--cap-drop=ALL',
        '--security-opt=no-new-privileges', '--pids-limit=2', '--read-only'
      ]))
      expect(options.input).toBeUndefined()
      const path = '/usr/local/bin/python3'
      const entryArgs = args.slice(args.indexOf(pin.image) + 1)
      container = {
        Id: id, Name: '/' + name, Image: pin.image, Path: path, Args: entryArgs,
        Config: { Image: pin.image, User: '65534:65534', WorkingDir: '/', OpenStdin: true, Tty: false,
          Healthcheck: { Test: ['NONE'] }, Entrypoint: [path], Cmd: entryArgs,
          Labels: { 'org.oaw.pack.session': mode === 'owner' ? 'other' : name.slice(9) } },
        Mounts: mode === 'mount' ? [{ Source: '/host' }] : [],
        State: { Status: 'created', Running: false, Pid: 0 },
        HostConfig: {
          NetworkMode: 'none', IpcMode: 'none', CgroupnsMode: 'private', PidMode: '', UTSMode: '', UsernsMode: '',
          Runtime: 'runc', PublishAllPorts: false, Privileged: false, ReadonlyRootfs: true, Init: false,
          AutoRemove: false, RestartPolicy: { Name: 'no' }, LogConfig: { Type: 'none' }, CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges'], PidsLimit: 2, NanoCpus: 250000000, Memory: 134217728,
          MemorySwap: 134217728, Ulimits: [{ Name: 'core', Soft: 0, Hard: 0 }],
          Tmpfs: { '/tmp': 'rw,noexec,nosuid,nodev,size=262144,mode=1777' }
        }
      }
      return ok(id)
    }
    expect(args.at(-1)).toBe(id)
    if (args[1] === 'inspect') return ok(container)
    if (args[1] === 'rm') {
      expect(args).toEqual(['container', 'rm', '--force', id])
      return mode === 'remove' ? { status: 'unknown' } : ok(id)
    }
    expect(args).toEqual(['container', 'start', '--attach', '--interactive', id])
    expect(options.maxOutput).toBe(262144)
    expect(options.input!.readUInt32BE()).toBe(options.input!.length - 4)
    expect(JSON.parse(options.input!.subarray(4).toString())).toEqual([
      input.program.toString('base64'), input.argv, input.stdin.toString('base64')
    ])
    if (mode === 'overflow') return { status: 'overflow' }
    if (mode === 'cancel') {
      if (!options.signal.aborted) await new Promise<void>((resolve) => options.signal.addEventListener('abort', () => resolve(), { once: true }))
      return { status: 'unknown' }
    }
    container.State = { Status: 'exited', Running: false, Pid: 0, ExitCode: mode === 'exit' ? 1 : 0 }
    return ok('{"status":"pass"}')
  }
  const sandbox = createPackDockerSandbox(pin, transport)
  const runtime = { id: PACK_DOCKER_RUNTIME, sha256: packDockerRuntimeHash(pin) }
  return { calls, sandbox, runtime, open: () => sandbox.open(runtime)! }
}

describe('Docker Pack sandbox with synthetic command transport', () => {
  it('admits exact runtime and returns data only after owned removal', async () => {
    const ctx = fixture()
    expect(ctx.sandbox.open({ ...ctx.runtime, sha256: '0'.repeat(64) })).toBeNull()
    expect(ctx.calls).toHaveLength(0)
    await expect(ctx.open().run(input, new AbortController().signal)).resolves.toEqual({
      status: 'exited', exitCode: 0, stdout: Buffer.from('{"status":"pass"}'), stderrBytes: 0
    })
    expect(ctx.calls.map((call) => call.slice(0, 2).join(' '))).toEqual([
      'info --format={{json .}}', 'container ls', 'image inspect', 'container create', 'container inspect',
      'container start', 'container inspect', 'container inspect', 'container rm'
    ])
  })

  it.each(['inventory', 'daemon', 'mount', 'create', 'owner'] as const)('blocks dispatch on %s', async (mode) => {
    const ctx = fixture(mode)
    const unknown = mode === 'inventory' || mode === 'create' || mode === 'owner'
    await expect(ctx.open().run(input, new AbortController().signal))
      .rejects.toThrow(unknown ? 'PACK_STOP_UNCONFIRMED' : 'PACK_SANDBOX_UNAVAILABLE')
    expect(ctx.calls.some((call) => call[1] === 'start')).toBe(false)
    expect(ctx.calls.some((call) => call[1] === 'rm')).toBe(mode === 'mount')
    if (unknown) expect(ctx.open()).toBeNull()
  })

  it.each(['remove', 'exit'] as const)('quarantines uncertain %s', async (mode) => {
    const ctx = fixture(mode)
    const session = ctx.open()
    await expect(session.run(input, new AbortController().signal)).rejects.toThrow('PACK_STOP_UNCONFIRMED')
    expect(await session.stop()).toBe(false)
    expect(ctx.open()).toBeNull()
  })

  it('cleans up on output overflow', async () => {
    const ctx = fixture('overflow')
    await expect(ctx.open().run(input, new AbortController().signal)).resolves.toEqual({ status: 'output_limit' })
    expect(ctx.calls.at(-1)?.[1]).toBe('rm')
  })

  it('enforces a wall deadline and confirms teardown', async () => {
    const ctx = fixture('cancel')
    const session = ctx.open()
    await expect(session.run({
      ...input, limits: { ...input.limits, wallMs: 1000, cpuMs: 1000 }
    }, new AbortController().signal)).rejects.toThrow('PACK_TIMEOUT')
    expect(await session.stop()).toBe(true)
    expect(ctx.calls.at(-1)?.[1]).toBe('rm')
  })

  it('cancels attached execution and settles only after teardown', async () => {
    const ctx = fixture('cancel')
    const session = ctx.open()
    const abort = new AbortController()
    const run = expect(session.run(input, abort.signal)).rejects.toThrow('PACK_CANCELLED')
    await new Promise((resolve) => setImmediate(resolve))
    expect(ctx.calls.at(-1)?.[1]).toBe('start')
    abort.abort()
    await run
    expect(await session.stop()).toBe(true)
    expect(ctx.calls.at(-1)?.[1]).toBe('rm')
  })
})
