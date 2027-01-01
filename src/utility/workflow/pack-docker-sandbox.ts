import { createHash, randomUUID } from 'node:crypto'
import { PackExecutionError, type IsolatedInvocation, type IsolatedResult, type ProvenPackSandbox } from './pack-execution'
import { localDockerTransport, type DockerTransport, type LocalDockerPin } from './pack-docker-transport'
import { PACK_PYTHON, PACK_PYTHON_LAUNCHER } from './pack-python-launcher'

const label = 'org.oaw.pack.session'
const maxBytes = 256 * 1024
const controlMs = 2000
const digest = /^[a-f0-9]{64}$/
const imageId = /^sha256:[a-f0-9]{64}$/
const empty = (value: unknown) => value == null || (typeof value === 'object' && !Object.keys(value).length)

export const PACK_DOCKER_RUNTIME = 'oaw-python-docker-v1'
const flags = [
  '--pull=never', '--interactive', '--network=none', '--ipc=none', '--cgroupns=private',
  '--user=65534:65534', '--cap-drop=ALL', '--security-opt=no-new-privileges',
  '--read-only', '--init=false', '--runtime=runc', '--restart=no', '--log-driver=none',
  '--no-healthcheck', '--workdir=/', '--pids-limit=2', '--cpus=0.25', '--ulimit=core=0:0'
]

export function packDockerRuntimeHash(pin: LocalDockerPin): string {
  return createHash('sha256').update(JSON.stringify([
    PACK_DOCKER_RUNTIME, pin.cli, pin.cliSha256, pin.daemonId, pin.engineVersion, pin.runcCommit, pin.containerdCommit, pin.image,
    flags, maxBytes, PACK_PYTHON, PACK_PYTHON_LAUNCHER
  ])).digest('hex')
}

export function createLocalPackDockerSandbox(pin: LocalDockerPin, beforeDispatch?: () => void): ProvenPackSandbox | undefined {
  const transport = localDockerTransport(pin)
  return transport && createPackDockerSandbox(pin, transport, beforeDispatch)
}

/** Injected transport is a trusted host port. Pack data never configures it. */
export function createPackDockerSandbox(pin: LocalDockerPin, transport: DockerTransport,
  beforeDispatch?: () => void): ProvenPackSandbox {
  pin = Object.freeze({ ...pin })
  const valid = imageId.test(pin.image) && digest.test(pin.cliSha256) &&
    /^[\w.+-]{7,128}$/.test(pin.runcCommit) && /^[\w.+-]{7,128}$/.test(pin.containerdCommit) &&
    /^[\w:-]{8,128}$/.test(pin.daemonId) && /^\d+\.\d+\.\d+(?:[\w.+-]*)$/.test(pin.engineVersion)
  const hash = packDockerRuntimeHash(pin)
  let quarantined = false
  let active = false

  async function inspect(args: string[], signal: AbortSignal) {
    const reply = await transport(args, { signal, maxOutput: 128 * 1024 })
    if (reply.status !== 'exit' || reply.code !== 0 || reply.stderrBytes) throw new Error('Docker inspection failed')
    return JSON.parse(reply.stdout.toString('utf8'))
  }

  return {
    resolve(id) {
      return valid && !quarantined && id === PACK_DOCKER_RUNTIME ? hash : undefined
    },
    open(runtime) {
      if (!valid || active || quarantined || runtime.id !== PACK_DOCKER_RUNTIME || runtime.sha256 !== hash) return null
      const token = randomUUID()
      const name = 'oaw-pack-' + token
      const cancelled = new AbortController()
      let created = ''
      let used = false
      let finish!: () => void
      const finished = new Promise<void>((resolve) => { finish = resolve })
      let cleanup: Promise<boolean> | undefined

      function owns(value: any): boolean {
        return value?.Id === created && value?.Name === '/' + name && value?.Config?.Labels?.[label] === token
      }

      function remove(): Promise<boolean> {
        return cleanup ??= (async () => {
          if (!created) return true
          try {
            const signal = AbortSignal.timeout(controlMs)
            const actual = await inspect(['container', 'inspect', '--format={{json .}}', created], signal)
            if (!owns(actual)) return false
            const removed = await transport(['container', 'rm', '--force', created], { signal, maxOutput: 1024 })
            return removed.status === 'exit' && removed.code === 0 && !removed.stderrBytes &&
              removed.stdout.toString().trim() === created
          } catch {
            return false
          }
        })().then((ok) => {
          if (!ok) quarantined = true
          active = false
          return ok
        })
      }

      return {
        async run(input, outerSignal) {
          if (used || active || quarantined || cancelled.signal.aborted || !validInput(input)) {
            throw new PackExecutionError('PACK_SANDBOX_UNAVAILABLE')
          }
          used = true
          active = true
          const clock = AbortSignal.timeout(input.limits.wallMs)
          const signal = AbortSignal.any([outerSignal, clock, cancelled.signal])
          let inspecting = true
          let creating = false
          try {
            const daemon = await inspect(['info', '--format={{json .}}'], signal)
            inspecting = false
            if (!approvedDaemon(daemon, pin)) throw new Error('Docker daemon rejected')
            // An unresolved owned container from an earlier process blocks fresh dispatch.
            inspecting = true
            const previous = await transport(['container', 'ls', '--all', '--filter=label=' + label, '--quiet'],
              { signal, maxOutput: 1024 })
            if (previous.status !== 'exit' || previous.code !== 0 || previous.stderrBytes || previous.stdout.length) {
              quarantined = true
              throw new Error('Docker session inventory unconfirmed')
            }
            inspecting = false
            const image = await inspect(['image', 'inspect', '--format={{json .}}', pin.image], signal)
            if (image?.Id !== pin.image || image.Os !== 'linux' || image.Architecture !== 'amd64' ||
                !image.Config || !empty(image.Config.Volumes) || !empty(image.Config.Env)) {
              throw new Error('Docker image rejected')
            }
            const { wallMs, cpuMs, memoryBytes, writableBytes, outputBytes } = input.limits
            const tmpfs = 'rw,noexec,nosuid,nodev,size=' + writableBytes + ',mode=1777'
            const entryArgs = ['-I', '-S', '-B', '-u', '-c', PACK_PYTHON_LAUNCHER, String(wallMs), String(Math.ceil(cpuMs / 1000))]
            const body = Buffer.from(JSON.stringify([
              Buffer.from(input.program).toString('base64'), input.argv, Buffer.from(input.stdin).toString('base64')
            ]))
            if (body.length >= 900000 || signal.aborted) throw new Error('Docker staging rejected')
            const header = Buffer.alloc(4)
            header.writeUInt32BE(body.length)
            const frame = Buffer.concat([header, body])
            beforeDispatch?.()
            inspecting = true
            creating = true
            const reply = await transport(['container', 'create', ...flags,
              '--name=' + name, '--label=' + label + '=' + token,
              '--tmpfs=/tmp:' + tmpfs, '--memory=' + memoryBytes, '--memory-swap=' + memoryBytes,
              '--entrypoint=' + PACK_PYTHON, pin.image, ...entryArgs
            ], { signal, maxOutput: 1024 })
            const id = reply.status === 'exit' ? reply.stdout.toString().trim() : ''
            if (reply.status !== 'exit' || reply.code !== 0 || !digest.test(id)) {
              quarantined = true
              throw new Error('Docker create unconfirmed')
            }
            creating = false
            created = id
            inspecting = false
            if (reply.stderrBytes) throw new Error('Docker create warning')
            const actual = await inspect(['container', 'inspect', '--format={{json .}}', created], signal)
            if (!owns(actual) || !approvedContainer(actual, pin.image, entryArgs, tmpfs, memoryBytes) || signal.aborted) {
              throw new Error('Docker container rejected')
            }

            beforeDispatch?.()
            const attached = await transport(['container', 'start', '--attach', '--interactive', created],
              { signal, input: frame, maxOutput: outputBytes })
            if (attached.status === 'overflow') return { status: 'output_limit' }
            if (attached.status !== 'exit' || signal.aborted) {
              if (!signal.aborted) quarantined = true
              throw new Error('Docker attach unconfirmed')
            }
            inspecting = true
            const ended = await inspect(['container', 'inspect', '--format={{json .}}', created], signal)
            inspecting = false
            if (!owns(ended) || ended.State?.Status !== 'exited' || ended.State.Running !== false ||
                ended.State.Pid !== 0 || ended.State.Error || ended.State.ExitCode !== attached.code) {
              quarantined = true
              throw new Error('Docker exit unconfirmed')
            }
            const result: IsolatedResult = ended.State.OOMKilled || [124, 137, 152].includes(attached.code)
              ? { status: 'resource_limit' }
              : { status: 'exited', exitCode: attached.code, stdout: attached.stdout, stderrBytes: attached.stderrBytes }
            return result
          } catch {
            if (inspecting && (!signal.aborted || created || creating)) quarantined = true
            if (quarantined) throw new PackExecutionError('PACK_STOP_UNCONFIRMED')
            if (outerSignal.aborted || cancelled.signal.aborted) throw new PackExecutionError('PACK_CANCELLED')
            if (clock.aborted) throw new PackExecutionError('PACK_TIMEOUT', true)
            throw new PackExecutionError('PACK_SANDBOX_UNAVAILABLE')
          } finally {
            const removed = await remove()
            finish()
            if (!removed) throw new PackExecutionError('PACK_STOP_UNCONFIRMED')
          }
        },
        async stop() {
          cancelled.abort()
          if (!used) return true
          await finished
          return (await remove()) && !quarantined
        }
      }
    }
  }
}

function validInput(input: IsolatedInvocation): boolean {
  const l = input.limits
  return input.program.byteLength <= maxBytes && input.stdin.byteLength <= maxBytes &&
    input.argv.length <= 32 && input.argv.every((arg) => typeof arg === 'string' && arg.length <= 1024 && !arg.includes('\0')) &&
    empty(input.env) && l.maxProcesses === 1 &&
    Number.isInteger(l.wallMs) && l.wallMs >= 1000 && l.wallMs <= 60_000 && l.cpuMs === l.wallMs &&
    Number.isInteger(l.memoryBytes) && l.memoryBytes >= 16 * 1024 * 1024 && l.memoryBytes <= 128 * 1024 * 1024 &&
    Number.isInteger(l.outputBytes) && l.outputBytes > 0 && l.outputBytes <= maxBytes &&
    Number.isInteger(l.writableBytes) && l.writableBytes > 0 && l.writableBytes <= maxBytes && l.writableBytes % 4096 === 0
}

function approvedDaemon(info: any, pin: LocalDockerPin): boolean {
  const security = info?.SecurityOptions
  return info?.ID === pin.daemonId && info.ServerVersion === pin.engineVersion &&
    info.RuncCommit?.ID === pin.runcCommit && info.ContainerdCommit?.ID === pin.containerdCommit &&
    info.OSType === 'linux' && info.Architecture === 'x86_64' && info.CgroupVersion === '2' &&
    info.CgroupDriver === 'systemd' && info.MemoryLimit === true && info.SwapLimit === true &&
    info.CpuCfsPeriod === true && info.CpuCfsQuota === true && info.PidsLimit === true &&
    Array.isArray(security) && security.includes('name=rootless') && security.includes('name=seccomp,profile=builtin')
}

function approvedContainer(actual: any, image: string, args: string[], tmpfs: string, memory: number): boolean {
  const h = actual.HostConfig
  const c = actual.Config
  const expectedEnv = ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin']
  return actual.Image === image && actual.State?.Status === 'created' && actual.State.Running === false &&
    actual.State.Pid === 0 && !actual.State.Error && actual.Path === PACK_PYTHON &&
    JSON.stringify(actual.Args) === JSON.stringify(args) &&
    c.Image === image && c.User === '65534:65534' && c.WorkingDir === '/' && c.OpenStdin === true && c.Tty === false &&
    JSON.stringify(c.Entrypoint) === JSON.stringify([PACK_PYTHON]) && JSON.stringify(c.Cmd) === JSON.stringify(args) &&
    (empty(c.Env) || JSON.stringify(c.Env) === JSON.stringify(expectedEnv)) &&
    empty(c.Volumes) && c.Healthcheck?.Test?.length === 1 && c.Healthcheck.Test[0] === 'NONE' &&
    (empty(actual.Mounts) || (
      actual.Mounts?.length === 1 && actual.Mounts[0].Type === 'tmpfs' &&
      !actual.Mounts[0].Source && actual.Mounts[0].Destination === '/tmp'
    )) && empty(h.Binds) && empty(h.Mounts) && empty(h.VolumesFrom) && empty(h.Devices) &&
    empty(h.DeviceRequests) && empty(h.DeviceCgroupRules) && empty(h.GroupAdd) && empty(h.Links) &&
    empty(h.PortBindings) && empty(h.ExtraHosts) && empty(h.Sysctls) &&
    h.NetworkMode === 'none' && h.IpcMode === 'none' && h.CgroupnsMode === 'private' &&
    h.PidMode === '' && h.UTSMode === '' && h.UsernsMode === '' && h.Runtime === 'runc' &&
    h.PublishAllPorts === false && h.Privileged === false && h.ReadonlyRootfs === true && h.Init === false &&
    h.AutoRemove === false && h.RestartPolicy?.Name === 'no' && h.LogConfig?.Type === 'none' &&
    empty(h.CapAdd) && JSON.stringify(h.CapDrop) === '["ALL"]' &&
    h.SecurityOpt?.length === 1 && ['no-new-privileges', 'no-new-privileges:true'].includes(h.SecurityOpt[0]) &&
    h.PidsLimit === 2 && h.NanoCpus === 250_000_000 && h.Memory === memory && h.MemorySwap === memory &&
    h.Ulimits?.length === 1 && h.Ulimits[0].Name === 'core' && h.Ulimits[0].Hard === 0 && h.Ulimits[0].Soft === 0 &&
    Object.keys(h.Tmpfs ?? {}).length === 1 && h.Tmpfs['/tmp'] === tmpfs
}
