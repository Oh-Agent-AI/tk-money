import { linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkflowKit } from '../../shared/workflow/kit-contract'
import type { PackInstallApproval, PackTool } from '../../shared/workflow/pack-contract'
import { getWorkflowRun } from '../db/workflow-runs'
import { getProjectWorkflowHost, type WorkflowHostDeps } from '../executor/workflow-host'
import { confirmPlan, planRun } from '../workflow/confirmation'
import {
  bindPackModelFormat, bindPackTools, loadPackSkill, type IsolatedInvocation, type IsolatedSession, type ProvenPackSandbox
} from '../workflow/pack-execution'
import { createLocalPackDockerSandbox, PACK_DOCKER_RUNTIME, packDockerRuntimeHash } from '../workflow/pack-docker-sandbox'
import type { LocalDockerPin } from '../workflow/pack-docker-transport'
import { inspectProjectPack, packBytesHash } from '../workflow/pack-manifest'
import { createRunFixture, disposeRunFixture, type RunFixture } from './helpers/workflow-run-fixture'

const version = '1.0.0'
const selection = { id: 'sample', version }
const ref = 'inspect@1.0.0'
const program = 'tools/inspect.bin'
const artifactSchema = 'sample.input@1'
const outputSchema = 'sample.result@1'
const capability = 'tool.run.isolated'
const argv = ['--literal', '; echo synthetic', '$(echo synthetic)', 'two words']
const artifact = Buffer.from('{"count":8}')
const recordSchema = (properties: Record<string, unknown>) => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false
})
const exited = (stdout: string) => ({
  status: 'exited' as const, exitCode: 0, stdout: Buffer.from(stdout), stderrBytes: 0
})

const fixtures: RunFixture[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const fixture of fixtures.splice(0)) disposeRunFixture(fixture)
})

function setup(options: {
  run?: IsolatedSession['run']
  stop?: IsolatedSession['stop']
  sandbox?: 'absent' | 'unsupported' | ProvenPackSandbox
  tool?: Partial<PackTool>
  programBytes?: Uint8Array
  artifactBytes?: Uint8Array
  grant?: boolean
} = {}) {
  const fixture = createRunFixture()
  fixtures.push(fixture)
  const { store, projectId, dataDir: projectRoot, artifacts } = fixture
  const candidate = { projectId, artifactId: 'staged', version: 1, schema: artifactSchema, sha256: packBytesHash(artifact) }
  artifacts.put({ ...candidate, byteLength: artifact.length })
  const readArtifact = vi.fn(() => options.artifactBytes ?? artifact)
  const run = vi.fn<IsolatedSession['run']>(options.run ?? (async () => exited('{"status":"pass"}')))
  const stop = vi.fn<IsolatedSession['stop']>(options.stop ?? (async () => true))
  const open = vi.fn(() => options.sandbox === 'unsupported' ? null : { run, stop })
  const sandbox: ProvenPackSandbox | undefined = typeof options.sandbox === 'object' ? options.sandbox : options.sandbox === 'absent' ? undefined : { open }
  const kit: WorkflowKit = {
    id: 'generic-check', version, inputs: { candidate: 'string', note: 'string' },
    steps: [{
      type: 'tool', id: 'check', use: ref, in: { candidate: '$input.candidate', note: '$input.note' },
      out: { status: 'string', pass: 'boolean' }
    }],
    outputs: { status: 'check.status', pass: 'check.pass' },
    acceptance: { required: ['status', 'pass'], mustPass: ['check.pass'] }
  }
  const tool = {
    id: 'inspect', version, kind: 'validator', path: program,
    runtime: 'fixture-runtime', runtimeHash: 'b'.repeat(64), argv,
    timeoutMs: 2000, subject: 'candidate', artifacts: { candidate: artifactSchema }, outputSchema, ...options.tool
  }
  const manifest = {
    ...selection, manifestVersion: 1, hostApi: '1', license: 'synthetic',
    kits: ['kits/example.json'],
    skills: [{ id: 'inspect', version, path: 'skills/inspect/SKILL.md' }],
    schemas: [
      { id: artifactSchema, path: 'schemas/input.schema.json' },
      { id: outputSchema, path: 'schemas/output.schema.json' }
    ],
    tools: [tool], lock: 'lock.json'
  }
  const bytes = options.programBytes ?? Buffer.from('synthetic program bytes')
  const files = {
    [manifest.kits[0]]: Buffer.from(JSON.stringify(kit)),
    [manifest.skills[0].path]: Buffer.from('# Synthetic Skill\n'),
    [manifest.schemas[0].path]: Buffer.from(JSON.stringify(recordSchema({ count: { type: 'integer' } }))),
    [manifest.schemas[1].path]: Buffer.from(JSON.stringify(recordSchema({
      status: { type: 'string', enum: ['pass', 'fail', 'unknown'] }
    }))),
    [program]: Buffer.from(bytes)
  }
  const packDir = join(projectRoot, '.oaw', 'packs', 'sample@1.0.0')
  mkdirSync(packDir, { recursive: true })
  for (const subdir of ['kits', 'schemas', 'tools', 'skills/inspect']) mkdirSync(join(packDir, subdir), { recursive: true })
  for (const [name, body] of Object.entries(files)) writeFileSync(join(packDir, name), body)
  writeFileSync(join(packDir, 'pack.json'), JSON.stringify(manifest))
  writeFileSync(join(packDir, 'lock.json'), JSON.stringify({
    lockVersion: 1, hostApi: '1',
    files: Object.entries(files).map(([path, body]) => ({ path, sha256: packBytesHash(body) }))
  }))
  const pack = inspectProjectPack(projectRoot, selection).snapshot.ref
  const approval = { projectId, pack, approvedBy: 'operator', enabled: true }
  const approvals: PackInstallApproval[] = [approval]
  const packExecution = { projectId, projectRoot, approvals: () => approvals, sandbox, artifacts, readArtifact }
  const deps: WorkflowHostDeps = {
    registry: fixture.registry, dataDir: projectRoot, packExecutionFor: () => packExecution,
    sessions: {} as WorkflowHostDeps['sessions'],
    authorityFor: () => ({ executors: options.grant === false ? [] : [ref], capabilities: [capability] }),
    artifactsFor: () => artifacts
  }
  const host = getProjectWorkflowHost(store, projectId, deps)
  const plan = bindPackTools(packExecution, pack, kit).plan
  const start = (overrides?: Partial<typeof candidate>, packForConfirmation = pack) => {
    const input = { candidate: JSON.stringify({ ...candidate, ...overrides }), note: 'literal \u0024(value)' }
    const items = [{ itemId: 'item', input }]
    return host.coordinator.startRun({
      projectId, requestId: 'synthetic', kit, pack, items,
      confirmed: confirmPlan(planRun({ plan, items, pack: packForConfirmation }))
    }).runId
  }
  const status = async (runId: string) => {
    await host.coordinator.waitUntilQuiescent(runId)
    return host.coordinator.status(runId).items[0]
  }
  return {
    ...host, store, start, status, kit, pack, packDir, packExecution, approve: () => approval, approvals, open,
    run, stop, bytes, candidate, readArtifact, projectRoot, projectId
  }
}

describe('Pack tool through the existing project workflow host', () => {
  it('stages literal argv and verified bytes and settles a host-owned receipt', async () => {
    const ctx = setup()
    const runId = ctx.start()
    const item = await ctx.status(runId)
    expect(getWorkflowRun(ctx.store, runId)?.confirmed.pack).toEqual(ctx.pack)
    expect(item.outputs).toEqual({ status: 'pass', pass: true })
    expect(ctx.open).toHaveBeenCalledExactlyOnceWith({ id: 'fixture-runtime', sha256: 'b'.repeat(64) })
    const call: IsolatedInvocation = ctx.run.mock.calls[0][0]
    expect(call.argv).toEqual(argv)
    expect(call.env).toEqual({})
    expect(call.limits).toMatchObject({ maxProcesses: 1, wallMs: 2000, outputBytes: 262144 })
    const payload = JSON.parse(Buffer.from(call.stdin).toString())
    expect(payload).toEqual({
      candidate: { ref: ctx.candidate, base64: artifact.toString('base64') }, note: 'literal \u0024(value)'
    })
    expect(ctx.receiptStore.lookup(item.receiptRefs!.check)).toMatchObject({
      status: 'recorded',
      receipt: {
        evidence: {
          pack: ctx.pack, tool: ref, verdict: 'pass', subject: ctx.candidate, inputs: { candidate: ctx.candidate },
          programHash: packBytesHash(Buffer.from(ctx.bytes)), stdinHash: packBytesHash(Buffer.from(call.stdin)),
          outputHash: packBytesHash(Buffer.from('{"status":"pass"}'))
        }
      }
    })
    expect(ctx.start()).toBe(ctx.receiptStore.listIntents()[0].runId)
    expect(ctx.run).toHaveBeenCalledTimes(1)
  })

  it('executes an import-free synthetic WebAssembly guest through byte staging', async () => {
    // (func (export "check") (param i32) (result i32) local.get 0 i32.const 8 i32.eq)
    // This fixture admits only these audited bytes. It is not a CLI sandbox backend.
    const bytes = Buffer.from('0061736d0100000001060160017f017f0302010007090105636865636b00000a0901070020004108460b', 'hex')
    const ctx = setup({ programBytes: bytes, run: async (input) => {
      if (!Buffer.from(input.program).equals(bytes)) throw new Error('Unexpected guest program')
      const module = new WebAssembly.Module(bytes)
      expect(WebAssembly.Module.imports(module)).toEqual([])
      const instance = new WebAssembly.Instance(module)
      const staged = JSON.parse(Buffer.from(input.stdin).toString())
      const { count } = JSON.parse(Buffer.from(staged.candidate.base64, 'base64').toString())
      const check = instance.exports.check as (count: number) => number
      expect(check(count - 1)).toBe(0)
      return exited(JSON.stringify({ status: check(count) === 1 ? 'pass' : 'fail' }))
    } })
    const runId = ctx.start()
    const item = await ctx.status(runId)
    expect(item.outputs).toEqual({ status: 'pass', pass: true })
    const key = item.receiptRefs!.check
    expect(ctx.receiptStore.lookup(key)).toMatchObject({
      status: 'recorded',
      receipt: { evidence: { programHash: packBytesHash(bytes), verdict: 'pass' } }
    })
    if (process.env.OAW_R2_TEST_EVIDENCE === '1') {
      console.info(JSON.stringify({ runId, itemId: item.itemId, artifact: ctx.candidate, outputArtifacts: item.artifactRefs, pack: ctx.pack, key,
        receipt: ctx.receiptStore.lookup(key) }))
    }
  })

  it.each(['absent', 'unsupported'] as const)('fails closed when the sandbox is %s', async (sandbox) => {
    const ctx = setup({ sandbox })
    expect(await ctx.status(ctx.start())).toMatchObject({ state: 'failed', error: 'PACK_SANDBOX_UNAVAILABLE' })
    expect(ctx.run).not.toHaveBeenCalled()
  })

  it('requires separate invocation authority', async () => {
    const ctx = setup({ grant: false })
    expect((await ctx.status(ctx.start())).error).toContain('NOT_GRANTED')
    expect(ctx.open).not.toHaveBeenCalled()
  })

  it('binds the pack to plan confirmation', () => {
    const ctx = setup()
    expect(() => ctx.start(undefined, { ...ctx.pack, contentHash: 'c'.repeat(64) })).toThrow()
    expect(ctx.open).not.toHaveBeenCalled()
  })

  it.each([
    { projectId: 'another-project' }, { sha256: 'b'.repeat(64) }, { version: 2 }, { schema: 'unexpected@1' },
    { artifactId: '../secret' }
  ])('rejects invalid artifact references before obtaining bytes (%o)', async (override) => {
    const ctx = setup()
    expect((await ctx.status(ctx.start(override))).error).toBe('PACK_ARTIFACT_INVALID')
    expect(ctx.readArtifact).not.toHaveBeenCalled()
    expect(ctx.open).not.toHaveBeenCalled()
  })

  it('rejects bytes that do not match the version digest', async () => {
    const ctx = setup({ artifactBytes: Buffer.from('{"count":9}') })
    expect((await ctx.status(ctx.start())).error).toBe('PACK_ARTIFACT_INVALID')
    expect(ctx.readArtifact).toHaveBeenCalledTimes(1)
    expect(ctx.open).not.toHaveBeenCalled()
  })

  it.each(['symlink', 'hardlink', 'content'] as const)('rejects a replaced program (%s)', (kind) => {
    const ctx = setup()
    const tool = join(ctx.packDir, program)
    const other = join(ctx.projectRoot, 'same-bytes')
    writeFileSync(other, ctx.bytes)
    rmSync(tool)
    if (kind === 'hardlink') linkSync(other, tool)
    else if (kind === 'symlink') symlinkSync(other, tool)
    else writeFileSync(tool, 'changed')
    expect(() => ctx.start()).toThrow('PACK_APPROVAL_INVALID')
    expect(ctx.open).not.toHaveBeenCalled()
  })

  it('rejects a manifest path escape before dispatch', () => {
    const ctx = setup()
    const file = join(ctx.packDir, 'pack.json')
    writeFileSync(file, JSON.stringify({
      ...selection, manifestVersion: 1, hostApi: '1', license: 'synthetic',
      kits: ['kits/example.json'], lock: 'lock.json',
      tools: [{ id: 'inspect', version, kind: 'tool', path: 'tools/../local', runtime: 'fixture-runtime',
        runtimeHash: 'b'.repeat(64), argv: [], timeoutMs: 30, outputSchema }]
    }))
    expect(() => inspectProjectPack(ctx.projectRoot, selection)).toThrow()
    expect(ctx.run).not.toHaveBeenCalled()
  })

  it.each([
    '{"status":"pass","pass":true}', '{"status":"unknown","status":"pass"}',
    '{"status":"pass","outputPath":"../../outside"}', '{}', '{"status":true}', 'x'.repeat(262145)
  ])('rejects malformed, undeclared or oversized output', async (stdout) => {
    const ctx = setup({ run: async () => exited(stdout) })
    const item = await ctx.status(ctx.start())
    expect(item.error).toBe(stdout.length > 262144 ? 'PACK_OUTPUT_LIMIT' : 'PACK_OUTPUT_INVALID')
    expect(item.receiptRefs?.check).toBeUndefined()
  })

  it.each([
    { status: 'resource_limit' as const, error: 'PACK_RESOURCE_LIMIT' },
    { status: 'output_limit' as const, error: 'PACK_OUTPUT_LIMIT' }
  ])('handles the adapter budget outcome $status without settling output', async ({ status, error }) => {
    const ctx = setup({ run: async () => ({ status }) })
    const item = await ctx.status(ctx.start())
    expect(item.error).toBe(error)
    expect(item.receiptRefs?.check).toBeUndefined()
  })

  it('refuses a second retry after two exhausted deadlines', async () => {
    const ctx = setup({ tool: { timeoutMs: 30 }, run: () => new Promise(() => {}) })
    const runId = ctx.start()
    expect((await ctx.status(runId)).error).toBe('PACK_TIMEOUT')
    ctx.coordinator.retryItem(runId, 'item')
    expect((await ctx.status(runId)).error).toBe('PACK_TIMEOUT')
    ctx.coordinator.retryItem(runId, 'item')
    expect((await ctx.status(runId)).error).toBe('PACK_TIMEOUT')
    expect(ctx.run).toHaveBeenCalledTimes(2)
    expect(ctx.receiptStore.listIntents()).toHaveLength(1)
  })

  it('keeps unknown validator evidence and withholds a passing result', async () => {
    const ctx = setup({ run: async () => exited('{"status":"unknown"}') })
    const item = await ctx.status(ctx.start())
    expect(ctx.receiptStore.lookup(item.receiptRefs!.check)).toMatchObject({
      status: 'recorded', receipt: { output: { status: 'unknown', pass: false }, evidence: { verdict: 'unknown' } }
    })
    expect(item.state).toBe('needs_review')
  })

  it('withholds the output when pack approval is revoked during the call', async () => {
    const ctx = setup({ run: async () => {
      ctx.approvals.push({ ...ctx.approve(), enabled: false })
      return exited('{"status":"pass"}')
    } })
    expect((await ctx.status(ctx.start())).error).toBe('PACK_APPROVAL_INVALID')
    expect(ctx.run).toHaveBeenCalledTimes(1)
  })

  it('stops on timeout and allows one explicit retry under the same intent key', async () => {
    const ctx = setup({ tool: { timeoutMs: 30 }, run: () => new Promise(() => {}) })
    const runId = ctx.start()
    expect((await ctx.status(runId)).error).toBe('PACK_TIMEOUT')
    expect(ctx.stop).toHaveBeenCalledTimes(1)
    const key = ctx.receiptStore.listIntents()[0].operationKey
    ctx.run.mockImplementationOnce(async () => exited('{"status":"pass"}'))
    ctx.coordinator.retryItem(runId, 'item')
    expect((await ctx.status(runId)).receiptRefs?.check).toBe(key)
    expect(ctx.receiptStore.listIntents()).toHaveLength(1)
    expect(ctx.run).toHaveBeenCalledTimes(2)
  })

  it('cancels in-flight work and discards its result', async () => {
    const ctx = setup({ run: () => new Promise(() => {}) })
    const runId = ctx.start()
    await vi.waitFor(() => expect(ctx.run).toHaveBeenCalledTimes(1))
    ctx.coordinator.cancelRun(runId)
    const item = await ctx.status(runId)
    expect(ctx.run.mock.calls[0][1].aborted).toBe(true)
    expect(ctx.stop).toHaveBeenCalledTimes(1)
    expect(item.receiptRefs?.check).toBeUndefined()
  })

  it('blocks retries when teardown was unconfirmed', async () => {
    const ctx = setup({ tool: { timeoutMs: 30 }, run: () => new Promise(() => {}), stop: async () => false })
    const runId = ctx.start()
    expect((await ctx.status(runId)).error).toBe('PACK_STOP_UNCONFIRMED')
    ctx.coordinator.retryItem(runId, 'item')
    expect((await ctx.status(runId)).unresolvedCalls).toHaveLength(1)
    expect(ctx.run).toHaveBeenCalledTimes(1)
  })

  it('pins the generic model codec to a locked schema and checks live approval', () => {
    const ctx = setup()
    const codec = bindPackModelFormat(ctx.packExecution, ctx.pack, outputSchema, 'json@1')
    expect(codec.decode('{"status":"unknown"}')).toMatchObject({ ok: true, value: { status: 'unknown' } })
    expect(codec.decode('{"status":true}')).toMatchObject({ ok: false })
    const original=codec.promptContract()
    expect(original.schemaSha256).toBe(codec.sha256)
    expect(original.exampleJson).toBeUndefined()
    ctx.approvals.push({ ...ctx.approve(), enabled: false })
    expect(() => codec.promptContract()).toThrow('PACK_APPROVAL_INVALID')
    expect(() => codec.decode('{"status":"pass"}')).toThrow('PACK_APPROVAL_INVALID')
  })

  it('refuses a repacked schema with valid new lock until its exact content receives new approval', () => {
    const ctx=setup()
    const codec=bindPackModelFormat(ctx.packExecution,ctx.pack,outputSchema,'json@1')
    const first=codec.promptContract()
    const path='schemas/output.schema.json'
    const bytes=Buffer.from(JSON.stringify(recordSchema({ differentField:{type:'string'} })))
    writeFileSync(join(ctx.packDir,path),bytes)
    const lockPath=join(ctx.packDir,'lock.json')
    const lock=JSON.parse(readFileSync(lockPath,'utf8'))
    lock.files.find((entry:{path:string})=>entry.path===path).sha256=packBytesHash(bytes)
    writeFileSync(lockPath,JSON.stringify(lock))
    const changed=inspectProjectPack(ctx.projectRoot,selection).snapshot.ref
    expect(changed.contentHash).not.toBe(ctx.pack.contentHash)
    expect(()=>codec.promptContract()).toThrow()
    expect(()=>bindPackModelFormat(ctx.packExecution,changed,outputSchema,'json@1')).toThrow('PACK_APPROVAL_INVALID')
    ctx.approvals.splice(0,ctx.approvals.length,{...ctx.approve(),pack:changed})
    const next=bindPackModelFormat(ctx.packExecution,changed,outputSchema,'json@1').promptContract()
    expect(next.schemaSha256).not.toBe(first.schemaSha256)
    expect(next.exampleJson).toContain('differentField')
    expect(()=>codec.promptContract()).toThrow()
  })
  it('resolves exact approved Skill data and rejects an unknown version', () => {
    const ctx = setup()
    expect(loadPackSkill(ctx.packExecution, ctx.pack, ref)).toEqual({
      pack: ctx.pack, ref, text: '# Synthetic Skill\n', sha256: packBytesHash(Buffer.from('# Synthetic Skill\n'))
    })
    expect(() => loadPackSkill(ctx.packExecution, ctx.pack, 'inspect@2.0.0')).toThrow('PACK_SKILL_UNKNOWN')
  })
})

it.skipIf(process.env.OAW_R21_REAL_DOCKER !== '1')(
  'uses the approved REAL local rootless Docker runtime through the workflow host', async () => {
    const pin: LocalDockerPin = {
      cli: process.env.OAW_R21_DOCKER_CLI as LocalDockerPin['cli'],
      cliSha256: process.env.OAW_R21_CLI_SHA256 ?? '',
      daemonId: process.env.OAW_R21_DAEMON_ID ?? '',
      engineVersion: process.env.OAW_R21_ENGINE_VERSION ?? '',
      runcCommit: process.env.OAW_R21_RUNC_COMMIT ?? '',
      containerdCommit: process.env.OAW_R21_CONTAINERD_COMMIT ?? '',
      image: process.env.OAW_R21_IMAGE_ID ?? ''
    }
    vi.stubEnv('OAW_R21_SYNTHETIC_CANARY', 'synthetic-host-value')
    const sandbox = createLocalPackDockerSandbox(pin)
    if (!sandbox) throw new Error('Approved local Docker transport unavailable')
    const runtime = { id: PACK_DOCKER_RUNTIME, sha256: packDockerRuntimeHash(pin) }
    const ctx = setup({
      sandbox, tool: { runtime: runtime.id, runtimeHash: runtime.sha256, timeoutMs: 12000 },
      programBytes: Buffer.from(`
import ctypes, json, os, socket, sys

def blocked(operation, errors):
    try:
        operation()
    except OSError as error:
        assert error.errno in errors, error.errno
        return
    raise AssertionError('operation was permitted')

payload = json.load(sys.stdin)
assert sys.argv[1:] == ${JSON.stringify(argv)}
assert payload['note'] == 'literal $' + '(value)'
assert os.getuid() == os.getgid() == 65534
assert not os.environ
try:
    assert 'OAW_R21_' not in open('/proc/self/environ', 'rb').read().decode()
except PermissionError as error:
    # A non-dumpable process may deny its own proc environ. The empty Python
    # environment above and host-side inspected image/container env remain mandatory.
    assert error.errno in {1, 13}
status = open('/proc/self/status').read()
assert 'NoNewPrivs:\\t1' in status and 'CapEff:\\t0000000000000000' in status
assert open('/sys/fs/cgroup/pids.max').read().strip() == '2'
assert open('/sys/fs/cgroup/memory.max').read().strip() == '134217728'
assert open('/sys/fs/cgroup/memory.swap.max').read().strip() == '0'
assert open('/sys/fs/cgroup/cpu.max').read().strip().split() == ['25000', '100000']
blocked(lambda: os.fork(), {1})
blocked(lambda: os.kill(1, 9), {1})
blocked(lambda: socket.socket(socket.AF_INET, socket.SOCK_STREAM), {1})
blocked(lambda: socket.socket(socket.AF_UNIX, socket.SOCK_STREAM), {1})
libc = ctypes.CDLL(None, use_errno=True)
assert libc.shmget(0, 4096, 0o1600) == -1 and ctypes.get_errno() == 1
assert all(line.split()[4] != '/dev/shm' for line in open('/proc/self/mountinfo'))
blocked(lambda: open('/oaw-proof', 'wb'), {13, 30})
blocked(lambda: open('/proc/1/mem', 'rb'), {13, 1})
with open('/tmp/synthetic', 'wb', buffering=0) as scratch:
    assert scratch.write(b'x' * 300000) == 262144
    blocked(lambda: scratch.write(b'y' * 4096), {28})
print('{"status":"pass"}', end='')
`)
    })
    const marker = join(ctx.projectRoot, 'pack-docker-host-canary')
    writeFileSync(marker, 'synthetic host marker')
    const check = async (program: string, wallMs = 5000, cancel = false) => {
      const session = sandbox.open(runtime)
      if (!session) throw new Error('Approved runtime admission failed')
      const controller = new AbortController()
      const timer = cancel ? setTimeout(() => controller.abort(), 2000) : undefined
      try {
        return await session.run({
          program: Buffer.from(program), argv: [marker], stdin: Buffer.from([255, 0, 1]), env: {},
          limits: { wallMs, cpuMs: wallMs, memoryBytes: 134217728, outputBytes: 262144, writableBytes: 262144, maxProcesses: 1 }
        }, controller.signal)
      } finally {
        clearTimeout(timer)
        expect(await session.stop()).toBe(true)
      }
    }
    const runId = ctx.start()
    const item = await ctx.status(runId)
    expect(item.outputs).toEqual({ status: 'pass', pass: true })
    const receipt = ctx.receiptStore.lookup(item.receiptRefs!.check)
    expect(receipt).toMatchObject({ status: 'recorded', receipt: { evidence: { runtimeHash: runtime.sha256 } } })
    await expect(check(`
import os, sys
path = sys.argv[1]
assert sys.stdin.buffer.read() == bytes([255, 0, 1])
assert not os.path.exists(path)
try:
    open(path, 'wb')
except OSError:
    pass
else:
    raise AssertionError('host path write succeeded')
`)).resolves.toMatchObject({ status: 'exited', exitCode: 0 })
    expect(readFileSync(marker, 'utf8')).toBe('synthetic host marker')
    await expect(check("import os; os.write(1, b'x' * 300000)")).resolves.toEqual({ status: 'output_limit' })
    await expect(check("data = bytearray(160 * 1024 * 1024)", 15000)).resolves.toEqual({ status: 'resource_limit' })
    await expect(check('import time; time.sleep(120)', 5000)).rejects.toThrow('PACK_TIMEOUT')
    await expect(check('import time; time.sleep(120)', 10000, true)).rejects.toThrow('PACK_CANCELLED')
    console.info(JSON.stringify({ evidence: 'real-docker-synthetic-pack', runId, receipt, runtime }))
  }, 45_000
)
