import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { RuntimeBinding } from '../../shared/contracts'
import type { PackContentFingerprint, PackInstallApproval, PackRef, PackTool } from '../../shared/workflow/pack-contract'
import { type ArtifactRef, type WorkflowKit, isScalarSchema } from '../../shared/workflow/kit-contract'
import { ExecutorRegistry } from '../../shared/workflow/executor-registry'
import { ProjectArtifactStore } from '../../shared/workflow/artifact-scope'
import { digestOf } from './canonical'
import { contentFingerprint } from './pack-content-fingerprint'
import { compileKit, type CompiledStep } from './compile'
import { runOutputChecks } from './output-checks'
import { inspectProjectPack, packBytesHash, parsePackJson } from './pack-manifest'
import { compilePackSchema, packSchemaPrompt } from './pack-schema'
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
  /** Resolve a portable runtime name to the operator-approved local build without dispatch. */
  resolve?(id: string): string | undefined
  open(runtime: Readonly<{ id: string; sha256: string }>): IsolatedSession | null
}

export interface PackExecutionDeps {
  readonly projectId: string
  readonly projectRoot: string
  readonly approvals: () => readonly PackInstallApproval[]
  readonly confirmationFor?: (ref: PackRef, kit: WorkflowKit, taskId: string | null) => string
  readonly readRegisteredArtifact?: (ref: Readonly<ArtifactRef>, maxBytes: number) => Uint8Array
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

/** Exact Kit lookup for the host entrance, using the same installed approval as compilation. */
export function loadPackKit(deps: PackExecutionDeps, ref: PackRef, identity: Pick<WorkflowKit, 'id' | 'version'>) {
  const kit = loadApproved(deps, ref).kits.find(({ id, version }) => id === identity.id && version === identity.version)
  if (!kit) reject('PACK_KIT_INVALID')
  return kit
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
  const prompt = (() => {
    try { return packSchemaPrompt(bytes) } catch { reject('PACK_SCHEMA_INVALID') }
  })()
  return Object.freeze({
    pack: ref, schemaId, sha256: packBytesHash(bytes), codec,
    promptContract() {
      const current = loadApproved(deps, ref)
      if (packBytesHash(current.readAsset(schema.path)) !== prompt.schemaSha256) reject('PACK_SCHEMA_CHANGED')
      return prompt
    },
    decode(raw: string) {
      loadApproved(deps, ref)
      return decodeModelFormat(codec, raw, bytes)
    }
  })
}

function exactKeys(actual: object, expected: object): boolean {
  return Object.keys(actual).length === Object.keys(expected).length &&
    Object.keys(expected).every((key) => Object.hasOwn(actual, key))
}

/** Freeze one approved Kit selection for the existing coordinator. This registry has no builtin fallback. */
export function bindPackTools(deps: PackExecutionDeps, selection: PackRef, kit: WorkflowKit, reviewerBinding?: RuntimeBinding, taskId: string | null = null) {
  const ref = Object.freeze({ ...selection })
  const pack = loadApproved(deps, ref)
  if (!pack.kits.some((candidate) => isDeepStrictEqual(candidate, kit))) reject('PACK_KIT_INVALID')
  const registry = new ExecutorRegistry<{
    step: CompiledStep
    signal: AbortSignal
    beforeDispatch: () => void
    provenance: Readonly<Record<string, unknown>>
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
  const runtimeHashes = new Map<string, string>()
  const agents = new Map(pack.snapshot.manifest.agents?.map((agent) => [agent.step, agent]))
  const skillRefs = new Set(pack.snapshot.manifest.skills?.map(({ id, version }) => `${id}@${version}`))
  const agentPorts = new Map<string, string>()
  const fingerprints = new Map<string, PackContentFingerprint>()
  const sealedOutputs = new Map<string, string>()
  const types = new Map(Object.entries(kit.inputs).map(([port, type]) => [`$input.${port}`, type]))
  for (const step of kit.steps) {
    for (const [port, type] of Object.entries(step.out)) types.set(`${step.id}.${port}`, type)
  }
  for (const step of kit.steps) {
    if (step.type === 'review') continue
    if (step.type === 'agent') {
      const agent = agents.get(step.id)
      const author = agent?.authorInput ? step.in[agent.authorInput] : undefined
      const writer = kit.steps.find((candidate) => candidate.id === author?.split('.')[0])
      if (!agent || !step.skills?.length || step.skills.some((skill) => !skillRefs.has(skill)) ||
          !step.requires?.includes('agent_session_execution') || Object.values(step.out).some((type) => !isScalarSchema(type)) ||
          (step.reviewerRole ? writer?.type !== 'agent' || !!writer.reviewerRole : !!agent.authorInput)) {
        reject('PACK_AGENT_INVALID')
      }
      if (author) {
        if (reviewerBinding?.scope !== 'project' || reviewerBinding.agentRole !== step.reviewerRole ||
            !reviewerBinding.modelOverride?.trim()) reject('PACK_REVIEWER_BINDING_REQUIRED')
        agentPorts.set(step.id, author)
      }
      continue
    }
    if (step.type !== 'tool') reject('PACK_STEP_UNAVAILABLE')
    const tool = tools.get(step.use)
    if (!tool) reject('PACK_TOOL_UNKNOWN')
    const runtimeHash = tool.runtimeHash ?? deps.sandbox?.resolve?.(tool.runtime)
    if (!runtimeHash || !/^[a-f0-9]{64}$/.test(runtimeHash)) reject('PACK_SANDBOX_UNAVAILABLE')
    runtimeHashes.set(step.use, runtimeHash)
    if (tool.valueSubject) {
      const { input, output } = tool.valueSubject
      const source = step.in[input]
      const published = Object.entries(kit.outputs).find(([, port]) => port === `${step.id}.${output}`)?.[0]
      if (!source || types.get(source) !== 'string' || step.out[output] !== 'string' || !published ||
          !kit.acceptance.required.includes(published) || !kit.acceptance.mustPass.includes(`${step.id}.pass`)) {
        reject('PACK_SUBJECT_INVALID')
      }
      sealedOutputs.set(published, step.id)
    }
    if (tool.receipt && (!tool.valueSubject || step.out[tool.receipt] !== 'string' ||
        !Object.entries(kit.outputs).some(([name, source]) => source === `${step.id}.${tool.receipt}` &&
          kit.acceptance.required.includes(name)))) reject('PACK_RECEIPT_PORT_INVALID')
    for (const projection of tool.contentFingerprints ?? []) {
      const { digestPort, sourceOutput } = projection
      const names = Object.keys(kit.outputs).filter((name) => kit.outputs[name] === `${step.id}.${digestPort}`)
      const [name] = names
      if (names.length !== 1 || step.out[digestPort] !== 'string' || !tool.valueSubject ||
          digestPort === tool.valueSubject.output || digestPort === tool.receipt || digestPort === 'status' ||
          sealedOutputs.get(sourceOutput) !== step.id || !kit.acceptance.required.includes(name) ||
          fingerprints.has(name)) {
        reject('PACK_UNIQUE_OUTPUT_INVALID')
      }
      fingerprints.set(name, projection)
    }
    if (Object.keys(step.in).some((key) => key.length > 64) ||
        Object.keys(step.out).some((key) => key.length > 64) ||
        Object.keys(tool.artifacts ?? {}).some((key) => !Object.hasOwn(step.in, key) || key === 'constructor') ||
        Object.values(step.out).some((type) => !isScalarSchema(type)) ||
        (tool.kind === 'validator' && (step.out.pass !== 'boolean' || step.out.status !== 'string' ||
          (!tool.subject && !tool.valueSubject)))) reject('PACK_PORT_INVALID')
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
    }, (input: Record<string, unknown>, { step, signal, beforeDispatch, provenance }) =>
      invokeTool(tool, step, input, signal, beforeDispatch, provenance))
  }
  const compiled = compileKit(kit, registry)
  if (!compiled.ok) reject('PACK_KIT_INVALID')
  const hostApprovalHash = deps.confirmationFor?.(ref, kit, taskId)
  // Include the deterministic host prompt-template version and exact per-step
  // schema contract in plan confirmation. Old approved plans cannot silently
  // acquire the new prompt; do not change existing operation/idempotency keys.
  const agentPrompts = kit.steps.filter(step => step.type === 'agent').map(step => {
    const definition = agents.get(step.id)!
    return { stepId: step.id, schemaId: definition.outputSchema,
      prompt: bindPackModelFormat(deps, ref, definition.outputSchema, 'fenced-json@1').promptContract() }
  })
  const planApprovalHash = agentPrompts.length ? digestOf({ authority: hostApprovalHash ?? null, agentPrompts }) : hostApprovalHash
  const assertApproved = () => {
    loadApproved(deps, ref)
    if (deps.confirmationFor?.(ref, kit, taskId) !== hostApprovalHash) reject('PACK_HOST_APPROVAL_CHANGED')
  }
  async function invokeTool(
    tool: PackTool, step: CompiledStep, input: Record<string, unknown>, signal: AbortSignal,
    beforeDispatch: () => void, provenance: Readonly<Record<string, unknown>>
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
    const runtimeHash = runtimeHashes.get(step.use!)!
    if (!tool.runtimeHash && sandbox.resolve?.(tool.runtime) !== runtimeHash) reject('PACK_RUNTIME_CHANGED')
    const program = pack.readAsset(tool.path)
    const programHash = packBytesHash(program)
    beforeDispatch()
    if (signal.aborted) reject('PACK_CANCELLED')
    let session: IsolatedSession | null
    try { session = sandbox.open({ id: tool.runtime, sha256: runtimeHash }) }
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
    const valueSubject = tool.valueSubject
    const valueHash = valueSubject ? digestOf(input[valueSubject.input]) : undefined
    if (valueSubject && digestOf(output[valueSubject.output]) !== valueHash) reject('PACK_SUBJECT_INVALID')
    if (output.pass === true && valueSubject) {
      for (const projection of tool.contentFingerprints ?? []) {
        const fingerprint = contentFingerprint(output[valueSubject.output], projection)
        if (fingerprint === undefined) reject('PACK_FINGERPRINT_INVALID')
        output[projection.digestPort] = fingerprint
      }
    }
    const evidence = {
      pack: ref, tool: step.use, kind: tool.kind, runtime: tool.runtime, runtimeHash,
      programHash, stdinHash: staged.hash, outputHash: packBytesHash(bytes),
      outputSchema: tool.outputSchema, inputs: staged.refs,
      ...(tool.kind === 'validator' ? { verdict: output.status } : {}),
      ...(tool.subject ? { subject: staged.refs[tool.subject] } : {}),
      ...(valueHash ? { valueHash } : {})
    }
    if (tool.receipt) {
      output[tool.receipt] = JSON.stringify({ ...provenance, evidence, ports: Object.fromEntries(
        Object.entries(output).filter(([port]) => port !== tool.receipt).map(([port, value]) => [port, digestOf(value)])
      ) })
    }
    return { output, evidence }
  }
  return {
    plan: {
      ...compiled.plan,
      ...(planApprovalHash ? { packHostApprovalHash: planApprovalHash } : {}),
      packRuntimeHashes: Object.fromEntries(runtimeHashes),
      ...(reviewerBinding ? { packReviewerHash: digestOf(reviewerBinding) } : {}),
      requiredCapabilities: [...new Set([...compiled.plan.requiredCapabilities, ...(tools.size ? ['tool.run.isolated'] : [])])].sort()
    },
    fingerprints,
    sealedOutputs,
    agent(step: CompiledStep) {
      const definition = agents.get(step.id)
      if (!definition) reject('PACK_AGENT_INVALID')
      return {
        authorPort: agentPorts.get(step.id),
        skills: (step.skills ?? []).map((skill) => loadPackSkill(deps, ref, skill)),
        format: bindPackModelFormat(deps, ref, definition.outputSchema, 'fenced-json@1')
      }
    },
    assertApproved,
    invoke(step: CompiledStep, input: Record<string, unknown>, signal: AbortSignal, beforeDispatch: () => void,
      provenance: Readonly<Record<string, unknown>> = {}) {
      return registry.invoke<Awaited<ReturnType<typeof invokeTool>>>(step.use ?? '', input, { step, signal, beforeDispatch, provenance })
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
      if (ref.projectId !== deps.projectId || ref.schema !== schema) reject('PACK_ARTIFACT_INVALID')
      let source: Uint8Array
      if (deps.readRegisteredArtifact) {
        source = deps.readRegisteredArtifact(ref, remaining)
      } else {
        if (deps.artifacts?.projectId !== deps.projectId || !deps.readArtifact) reject('PACK_ARTIFACT_INVALID')
        const access = deps.artifacts.read(ref)
        if (access.status !== 'ok' || access.record.byteLength > remaining) reject('PACK_ARTIFACT_INVALID')
        source = deps.readArtifact(ref, remaining)
        if (source.byteLength !== access.record.byteLength) reject('PACK_ARTIFACT_INVALID')
      }
      if (!(source instanceof Uint8Array) || source.byteLength > remaining) reject('PACK_ARTIFACT_INVALID')
      const bytes = Buffer.from(source)
      if (packBytesHash(bytes) !== ref.sha256) reject('PACK_ARTIFACT_INVALID')
      const payload = tool.textArtifacts?.includes(key)
        ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
        : parsePackJson(bytes)
      schemas.get(schema)!.parse(payload)
      remaining -= bytes.length
      values[key] = { ref, base64: bytes.toString('base64') }
      refs[key] = ref
    } catch {
      reject('PACK_ARTIFACT_INVALID')
    }
  }
  const bytes = Buffer.from(JSON.stringify(tool.clock ? { inputs: values, nowMs: Date.now() } : values))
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
    if (tool.receipt) {
      if (Object.hasOwn(output, tool.receipt)) reject('PACK_OUTPUT_INVALID')
      output[tool.receipt] = ''
    }
    for (const { digestPort } of tool.contentFingerprints ?? []) {
      if (Object.hasOwn(output, digestPort)) reject('PACK_OUTPUT_INVALID')
      output[digestPort] = ''
    }
    if (!exactKeys(output, ports) || Object.entries(ports).some(([key, type]) =>
      !runOutputChecks([`scalar.${type}`], output[key], { inputs: {} }).passed)) reject('PACK_OUTPUT_INVALID')
    return output
  } catch {
    reject('PACK_OUTPUT_INVALID')
  }
}
