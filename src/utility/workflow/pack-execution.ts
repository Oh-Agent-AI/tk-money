import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { PackInstallApproval, PackRef, PackTool } from '../../shared/workflow/pack-contract'
import { type ArtifactRef, type WorkflowKit, isScalarSchema } from '../../shared/workflow/kit-contract'
import { ExecutorRegistry } from '../../shared/workflow/executor-registry'
import { ProjectArtifactStore } from '../../shared/workflow/artifact-scope'
import { digestOf } from './canonical'
import { compileKit, type CompiledStep } from './compile'
import { runOutputChecks } from './output-checks'
import { inspectProjectPack, packBytesHash, parsePackJson } from './pack-manifest'
import { compilePackSchema } from './pack-schema'
import { decodeModelFormat, type ModelFormatCodec } from './format-codec'
import { buildProjectPackCatalog } from './project-pack-catalog'

const MAX_STAGE = 256 * 1024
const STOP_GRACE_MS = 1000
const EMPTY_ENV = Object.freeze({})
const artifactRef = z.object({
  projectId: z.string().min(1).max(256),
  artifactId: z.string().min(1).max(256),
  version: z.number().int().positive().safe(),
  schema: z.string().max(96),
  sha256: z.string().regex(/^[a-f0-9]{64}$/)
}).strict()
const verdict = z.enum(['pass', 'fail', 'unknown'])

export class PackExecutionError extends Error {
  constructor(readonly code: string, readonly retryable = false) {
    super(code)
    this.name = 'PackExecutionError'
  }
}

function reject(code: string): never {
  throw new PackExecutionError(code)
}

export interface IsolatedInvocation {
  readonly program: Uint8Array
  readonly argv: readonly string[]
  readonly stdin: Uint8Array
  readonly env: Readonly<Record<string, never>>
  readonly limits: {
    readonly wallMs: number
    readonly cpuMs: number
    readonly memoryBytes: number
    readonly outputBytes: number
    readonly writableBytes: number
    readonly maxProcesses: 1
  }
}

export type IsolatedResult =
  | { readonly status: 'exited'; readonly exitCode: number; readonly stdout: Uint8Array; readonly stderrBytes: number }
  | { readonly status: 'output_limit' | 'resource_limit' }

export interface IsolatedSession {
  readonly run: (invocation: IsolatedInvocation, signal: AbortSignal) => Promise<IsolatedResult>
  /** True only once the entire execution is dead and its staging resources are reclaimed. */
  readonly stop: () => Promise<boolean>
}

/**
 * Trusted host adapter, never supplied by Pack data. open is a synchronous admission check
 * without dispatch. It must return null unless the exact runtime build can be launched without
 * shell, networking, IPC, inherited env/handles, host storage, or additional processes. The
 * adapter must cap CPU, memory, scratch and combined stdout/stderr before buffering, enforce
 * the deadline independently, and settle run only after teardown. Staging uses owned byte
 * copies and private scratch. Never expose host paths or accept output paths from the guest.
 */
export interface ProvenPackSandbox {
  open(runtime: Readonly<{ id: string; sha256: string }>): IsolatedSession | null
}

export interface PackExecutionDeps {
  readonly projectId: string
  readonly projectRoot: string
  readonly approvals: () => readonly PackInstallApproval[]
  readonly sandbox?: ProvenPackSandbox
  readonly artifacts?: ProjectArtifactStore
  /** Read only from the host's immutable version store, after scope and size checks. */
  readonly readArtifact?: (ref: Readonly<ArtifactRef>, maxBytes: number) => Uint8Array
}

const busy = new WeakSet<ProvenPackSandbox>()
const quarantined = new WeakSet<ProvenPackSandbox>()

async function bounded<T>(work: () => Promise<T>, ms: number, onDeadline: () => never, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancel: (() => void) | undefined
  try {
    const limit = new Promise<never>((_, refuse) => {
      const deadline = () => {
        try { onDeadline() } catch (error) { refuse(error) }
      }
      timer = setTimeout(deadline, ms)
      cancel = () => refuse(new PackExecutionError('PACK_CANCELLED'))
      signal?.addEventListener('abort', cancel, { once: true })
      if (signal?.aborted) cancel()
    })
    return await Promise.race([limit, Promise.resolve().then(() => {
      if (signal?.aborted) reject('PACK_CANCELLED')
      return work()
    })])
  } finally {
    clearTimeout(timer)
    if (cancel) signal?.removeEventListener('abort', cancel)
  }
}

function loadApproved(deps: PackExecutionDeps, ref: PackRef) {
  const entries = buildProjectPackCatalog({ ...deps, approvals: deps.approvals() })
  const entry = entries.find((item) => item.status === 'installed' && digestOf(item.snapshot.ref) === digestOf(ref))
  if (!entry) reject('PACK_APPROVAL_INVALID')
  try {
    return inspectProjectPack(deps.projectRoot, ref, ref)
  } catch {
    reject('PACK_ASSET_INVALID')
  }
}

/** Resolves exact protected Skill text as data for a host-owned session prompt. */
export function loadPackSkill(deps: PackExecutionDeps, ref: PackRef, skillRef: string) {
  const pack = loadApproved(deps, ref)
  const skill = pack.snapshot.manifest.skills?.find(({ id, version }) => `${id}@${version}` === skillRef)
  if (!skill) reject('PACK_SKILL_UNKNOWN')
  const bytes = pack.readAsset(skill.path)
  return { pack: pack.snapshot.ref, ref: skillRef, sha256: packBytesHash(bytes), text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
}

/** Bind a wire format to the exact approved schema, independently of runtime selection. */
export function bindPackModelFormat(deps: PackExecutionDeps, selection: PackRef, schemaId: string, codec: ModelFormatCodec) {
  const ref = Object.freeze({ ...selection })
  const pack = loadApproved(deps, ref)
  const schema = pack.snapshot.manifest.schemas?.find(({ id }) => id === schemaId)
  if (!schema) reject('PACK_SCHEMA_UNKNOWN')
  const bytes = pack.readAsset(schema.path)
  try { compilePackSchema(bytes) } catch { reject('PACK_SCHEMA_INVALID') }
  return {
    pack: ref, schemaId, sha256: packBytesHash(bytes), codec,
    decode(raw: string) {
      loadApproved(deps, ref)
      return decodeModelFormat(codec, raw, bytes)
    }
  }
}

function exactKeys(actual: object, expected: object): boolean {
  return Object.keys(actual).length === Object.keys(expected).length &&
    Object.keys(expected).every((key) => Object.hasOwn(actual, key))
}

/** Freeze one approved Kit selection for the existing coordinator. This registry has no builtin fallback. */
export function bindPackTools(deps: PackExecutionDeps, selection: PackRef, kit: WorkflowKit) {
  const ref = Object.freeze({ ...selection })
  const pack = loadApproved(deps, ref)
  if (!pack.kits.some((candidate) => isDeepStrictEqual(candidate, kit))) reject('PACK_KIT_INVALID')
  const registry = new ExecutorRegistry<{
    step: CompiledStep
    signal: AbortSignal
    beforeDispatch: () => void
  }>()
  const tools = new Map(pack.snapshot.manifest.tools?.map((tool) => [`${tool.id}@${tool.version}`, tool]))
  const schemas = new Map<string, ReturnType<typeof compilePackSchema>>()
  try {
    for (const { id, path } of pack.snapshot.manifest.schemas ?? []) {
      schemas.set(id, compilePackSchema(pack.readAsset(path)))
    }
  } catch {
    reject('PACK_SCHEMA_INVALID')
  }
  const types = new Map(Object.entries(kit.inputs).map(([port, type]) => [`$input.${port}`, type]))
  for (const step of kit.steps) {
    for (const [port, type] of Object.entries(step.out)) types.set(`${step.id}.${port}`, type)
  }
  for (const step of kit.steps) {
    if (step.type === 'review') continue
    if (step.type !== 'tool') reject('PACK_STEP_UNAVAILABLE')
    const tool = tools.get(step.use)
    if (!tool) reject('PACK_TOOL_UNKNOWN')
    if (Object.keys(step.in).some((key) => key.length > 64) ||
        Object.keys(step.out).some((key) => key.length > 64) ||
        Object.keys(tool.artifacts ?? {}).some((key) => !Object.hasOwn(step.in, key) || key === 'constructor') ||
        Object.values(step.out).some((type) => !isScalarSchema(type)) ||
        (tool.kind === 'validator' && (step.out.pass !== 'boolean' || step.out.status !== 'string' ||
          !tool.subject))) reject('PACK_PORT_INVALID')
    const inputs = Object.fromEntries(Object.entries(step.in).map(([key, source]) => {
      const type = types.get(source)
      if (!type || !isScalarSchema(type) || (Object.hasOwn(tool.artifacts ?? {}, key) && type !== 'string')) {
        reject('PACK_PORT_INVALID')
      }
      return [key, type]
    }))
    const existing = registry.lookup(step.use)
    if (existing.status === 'ok') {
      if (digestOf(inputs) !== digestOf(existing.descriptor.inputs) ||
          digestOf(existing.descriptor.outputs) !== digestOf(step.out)) reject('PACK_PORT_INVALID')
      continue
    }
    registry.register({
      id: tool.id, version: tool.version, effect: 'pure', replay: 'safe',
      capabilities: ['tool.run.isolated'],
      inputs,
      outputs: step.out
    }, (input: Record<string, unknown>, { step, signal, beforeDispatch }) =>
      invokeTool(tool, step, input, signal, beforeDispatch))
  }
  const compiled = compileKit(kit, registry)
  if (!compiled.ok) reject('PACK_KIT_INVALID')
  const assertApproved = () => { loadApproved(deps, ref) }
  async function invokeTool(
    tool: PackTool, step: CompiledStep, input: Record<string, unknown>, signal: AbortSignal,
    beforeDispatch: () => void
  ) {
    assertApproved()
    const entry = registry.lookup(step.use ?? '')
    if (entry.status !== 'ok' || !exactKeys(input, entry.descriptor.inputs) ||
        Object.entries(entry.descriptor.inputs).some(([key, type]) =>
          !runOutputChecks([`scalar.${type}`], input[key], { inputs: {} }).passed)) reject('PACK_INPUT_INVALID')
    const sandbox = deps.sandbox
    if (!sandbox || quarantined.has(sandbox)) reject('PACK_SANDBOX_UNAVAILABLE')
    if (busy.has(sandbox)) throw new PackExecutionError('PACK_SANDBOX_BUSY', true)
    const staged = stageInputs(deps, tool, input, schemas)
    const program = pack.readAsset(tool.path)
    const programHash = packBytesHash(program)
    beforeDispatch()
    if (signal.aborted) reject('PACK_CANCELLED')
    let session: IsolatedSession | null
    try { session = sandbox.open({ id: tool.runtime, sha256: tool.runtimeHash }) }
    catch { reject('PACK_SANDBOX_UNAVAILABLE') }
    if (!session) reject('PACK_SANDBOX_UNAVAILABLE')
    busy.add(sandbox)
    const controller = new AbortController()
    const invocation: IsolatedInvocation = {
      program, argv: [...tool.argv], stdin: staged.bytes, env: EMPTY_ENV,
      limits: {
        wallMs: tool.timeoutMs, cpuMs: tool.timeoutMs, memoryBytes: 128 * 1024 * 1024,
        outputBytes: MAX_STAGE, writableBytes: MAX_STAGE, maxProcesses: 1
      }
    }
    let result: IsolatedResult
    try {
      result = await bounded(() => {
        beforeDispatch()
        return session.run(invocation, controller.signal)
      }, tool.timeoutMs, () => reject('PACK_TIMEOUT'), signal)
    } catch (error) {
      controller.abort()
      const stopped = await bounded(() => session.stop(), STOP_GRACE_MS, () => reject('PACK_STOP_UNCONFIRMED'))
        .catch(() => false)
      if (stopped !== true) {
        quarantined.add(sandbox)
        reject('PACK_STOP_UNCONFIRMED')
      }
      if (error instanceof PackExecutionError) {
        throw new PackExecutionError(error.code, error.code === 'PACK_TIMEOUT')
      }
      reject('PACK_SANDBOX_FAILED')
    } finally {
      busy.delete(sandbox)
    }
    beforeDispatch()
    assertApproved()
    if (!result || typeof result !== 'object') reject('PACK_SANDBOX_FAILED')
    if (result.status === 'output_limit') reject('PACK_OUTPUT_LIMIT')
    if (result.status === 'resource_limit') reject('PACK_RESOURCE_LIMIT')
    if (result.status !== 'exited' || result.exitCode !== 0) reject('PACK_TOOL_EXIT')
    if (!(result.stdout instanceof Uint8Array) || !Number.isSafeInteger(result.stderrBytes) ||
        result.stderrBytes < 0 || result.stdout.byteLength + result.stderrBytes > MAX_STAGE) reject('PACK_OUTPUT_LIMIT')
    const bytes = Buffer.from(result.stdout)
    const output = decodeOutput(bytes, tool, schemas.get(tool.outputSchema)!, step.outputs)
    return {
      output,
      evidence: {
        pack: ref, tool: step.use, kind: tool.kind, runtime: tool.runtime, runtimeHash: tool.runtimeHash,
        programHash, stdinHash: staged.hash, outputHash: packBytesHash(bytes),
        outputSchema: tool.outputSchema, inputs: staged.refs,
        ...(tool.kind === 'validator' ? { verdict: output.status, subject: staged.refs[tool.subject!] } : {})
      }
    }
  }
  return {
    plan: { ...compiled.plan, requiredCapabilities: ['tool.run.isolated'] },
    assertApproved,
    invoke(step: CompiledStep, input: Record<string, unknown>, signal: AbortSignal, beforeDispatch: () => void) {
      return registry.invoke<Awaited<ReturnType<typeof invokeTool>>>(step.use ?? '', input, { step, signal, beforeDispatch })
    }
  }
}

function stageInputs(
  deps: PackExecutionDeps, tool: PackTool, input: Record<string, unknown>,
  schemas: ReadonlyMap<string, z.ZodTypeAny>
) {
  const values = Object.create(null) as Record<string, unknown>
  const refs = Object.create(null) as Record<string, ArtifactRef>
  let remaining = MAX_STAGE
  for (const [key, value] of Object.entries(input)) {
    const schema = tool.artifacts?.[key]
    if (!schema || !Object.hasOwn(tool.artifacts!, key)) {
      if (typeof value === 'string') remaining -= Buffer.byteLength(value)
      if (remaining < 0 || !scalarInput(value)) reject('PACK_INPUT_INVALID')
      values[key] = value
      continue
    }
    try {
      if (typeof value !== 'string' || Buffer.byteLength(value) > 4096) reject('PACK_ARTIFACT_INVALID')
      const ref = Object.freeze(artifactRef.parse(parsePackJson(Buffer.from(value))))
      if (ref.projectId !== deps.projectId || ref.schema !== schema ||
          deps.artifacts?.projectId !== deps.projectId || !deps.readArtifact) reject('PACK_ARTIFACT_INVALID')
      const access = deps.artifacts.read(ref)
      if (access.status !== 'ok' || access.record.byteLength > remaining) reject('PACK_ARTIFACT_INVALID')
      const source = deps.readArtifact(ref, remaining)
      if (!(source instanceof Uint8Array) || source.byteLength > remaining ||
          source.byteLength !== access.record.byteLength) reject('PACK_ARTIFACT_INVALID')
      const bytes = Buffer.from(source)
      if (packBytesHash(bytes) !== ref.sha256) reject('PACK_ARTIFACT_INVALID')
      schemas.get(schema)!.parse(parsePackJson(bytes))
      remaining -= bytes.length
      values[key] = { ref, base64: bytes.toString('base64') }
      refs[key] = ref
    } catch {
      reject('PACK_ARTIFACT_INVALID')
    }
  }
  const bytes = Buffer.from(JSON.stringify(values))
  if (bytes.length > MAX_STAGE) reject('PACK_INPUT_INVALID')
  return { bytes, hash: packBytesHash(bytes), refs }
}

function scalarInput(value: unknown): boolean {
  return typeof value === 'boolean' || typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
}

function decodeOutput(bytes: Buffer, tool: PackTool, schema: z.ZodTypeAny, ports: Readonly<Record<string, string>>) {
  try {
    const parsed = parsePackJson(bytes)
    schema.parse(parsed)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) reject('PACK_OUTPUT_INVALID')
    const output = { ...parsed } as Record<string, unknown>
    if (tool.kind === 'validator') {
      if (Object.hasOwn(output, 'pass')) reject('PACK_OUTPUT_INVALID')
      output.pass = verdict.parse(output.status) === 'pass'
    }
    if (!exactKeys(output, ports) || Object.entries(ports).some(([key, type]) =>
      !runOutputChecks([`scalar.${type}`], output[key], { inputs: {} }).passed)) reject('PACK_OUTPUT_INVALID')
    return output
  } catch {
    reject('PACK_OUTPUT_INVALID')
  }
}
