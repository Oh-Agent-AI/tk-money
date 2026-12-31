import { createHash } from 'node:crypto'
import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import type { PackIdentity, PackRef, PackSnapshot } from '../../shared/workflow/pack-contract'
import { validateKit, type WorkflowKit } from '../../shared/workflow/kit-contract'
import { digestOf } from './canonical'

const MAX_FILES = 32
const MAX_FILE_BYTES = 256 * 1024
const segment = /^[a-z0-9][a-z0-9._-]*$/
const reserved = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/
const id = z.string().max(64).regex(/^[a-z][a-z0-9-]*$/)
const version = z.string().max(32).regex(/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/)
export const packIdentitySchema = z.object({ id, version })
const sha256 = z.string().regex(/^[a-f0-9]{64}$/)
const path = z.string().max(160).refine((value) =>
  value.split('/').every((part, index, parts) =>
    (segment.test(part) || (part === 'SKILL.md' && index === parts.length - 1)) && !part.endsWith('.') && !reserved.test(part)
  )
)
const kitPath = path.refine((value) => value.startsWith('kits/') && value.endsWith('.json'))
const skillPath = path.refine((value) => value.startsWith('skills/') && value.endsWith('/SKILL.md'))
const schemaPath = path.refine((value) => value.startsWith('schemas/') && value.endsWith('.schema.json'))
const schemaId = z.string().max(96).regex(/^[a-z][a-z0-9.-]*(@[1-9][0-9]*)?$/)
const toolSchema = packIdentitySchema.extend({
  kind: z.enum(['tool', 'validator']),
  path: path.refine((value) => value.startsWith('tools/')),
  runtime: id,
  runtimeHash: sha256.optional(),
  argv: z.array(z.string().max(1024).refine((value) => !value.includes('\0'))).max(32),
  artifacts: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/), schemaId).optional(),
  textArtifacts: z.array(z.string().min(1).max(64)).max(16).optional(),
  valueSubject: z.object({ input: id, output: z.string().min(1).max(64) }).strict().optional(),
  clock: z.literal(true).optional(),
  receipt: z.string().min(1).max(64).optional(),
  contentFingerprints: z.array(z.object({
    sourceOutput: z.string().min(1).max(64),
    field: z.string().min(1).max(64),
    digestPort: z.string().min(1).max(64),
    algorithm: z.literal('strip-punctuation-js-whitespace-lowercase-sha256')
  }).strict()).min(1).max(8).optional(),
  subject: z.string().max(64).optional(),
  outputSchema: schemaId,
  timeoutMs: z.number().int().min(1).max(60_000)
}).strict().refine((tool) => tool.kind === 'validator'
  ? tool.valueSubject
    ? !tool.subject && !Object.hasOwn(tool.artifacts ?? {}, tool.valueSubject.input)
    : !!tool.subject && Object.hasOwn(tool.artifacts ?? {}, tool.subject)
  : !tool.subject && !tool.valueSubject && !tool.contentFingerprints && !tool.receipt)
const manifestSchema = packIdentitySchema.extend({
  manifestVersion: z.literal(1),
  hostApi: z.literal('1'),
  license: z.string().trim().min(1).max(128),
  kits: z.array(kitPath).min(1).max(MAX_FILES),
  skills: z.array(z.object({ id: z.string().max(96).regex(/^[a-z][a-z0-9.-]*$/), version, path: skillPath }).strict()).max(MAX_FILES).optional(),
  schemas: z.array(z.object({ id: z.string().max(96).regex(/^[a-z][a-z0-9.-]*(@[1-9][0-9]*)?$/), path: schemaPath }).strict()).max(MAX_FILES).optional(),
  tools: z.array(toolSchema).max(MAX_FILES).optional(),
  agents: z.array(z.object({ step: id, outputSchema: schemaId, authorInput: id.optional() }).strict()).max(MAX_FILES).optional(),
  data: z.array(path.refine((value) => value.startsWith('data/') && value.endsWith('.json'))).max(MAX_FILES).optional(),
  lock: z.literal('lock.json')
}).strict()
const lockSchema = z.object({
  lockVersion: z.literal(1),
  hostApi: z.literal('1'),
  files: z.array(z.object({ path, sha256 }).strict()).min(1).max(MAX_FILES)
}).strict()

function fail(message: string): never {
  throw new Error(message)
}

function decode(bytes: Buffer): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

export function parsePackJson(bytes: Buffer): unknown {
  const text = decode(bytes)
  const parsed: unknown = JSON.parse(text)
  // JSON.parse validates syntax but silently replaces duplicate keys. Check decoded
  // keys independently so a repeated verdict or evidence field cannot win by order.
  const scopes: Set<string>[] = []
  for (const [token, key] of text.matchAll(/("(?:[^"\\]|\\.)*")\s*(?=:)|"(?:[^"\\]|\\.)*"|[{}]/g)) {
    if (key) {
      const names = scopes.at(-1)!
      const name = JSON.parse(key) as string
      if (names.has(name)) fail('Pack JSON contains a duplicate property')
      names.add(name)
    } else if (token === '{') scopes.push(new Set())
    else if (token === '}') scopes.pop()
  }
  const pending: Array<[unknown, number]> = [[parsed, 0]]
  while (pending.length) {
    const [value, depth] = pending.pop()!
    if (depth > 32) fail('Pack JSON nesting exceeds limit')
    if (value === null || typeof value !== 'object') continue
    for (const [key, child] of Object.entries(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        fail('Pack JSON contains a reserved property')
      }
      pending.push([child, depth + 1])
    }
  }
  return parsed
}

export function packBytesHash(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function checkedPath(root: string, parts: readonly string[]): string {
  let current = root
  for (const [index, part] of parts.entries()) {
    current = join(current, part)
    const stat = lstatSync(current)
    if (stat.isSymbolicLink() || (index < parts.length - 1 && !stat.isDirectory())) {
      fail('Pack path contains a link or a non-directory ancestor')
    }
  }
  if (realpathSync.native(current) !== current) fail('Pack path does not match its canonical spelling')
  return current
}

/** Installation is a host operation on a stable, operator-controlled project directory. */
function readPackFile(root: string, parts: readonly string[]): Buffer {
  return readBoundedRegularFile(root, parts, MAX_FILE_BYTES)
}

/** Read a host-selected file from a canonical root without following links. */
export function readBoundedRegularFile(root: string, parts: readonly string[], maxBytes: number): Buffer {
  const filename = checkedPath(root, parts)
  const before = lstatSync(filename)
  if (!before.isFile() || before.nlink !== 1 || before.size > maxBytes) {
    fail('Pack file is not a bounded regular file with a single link')
  }
  const fd = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino) {
      fail('Pack file changed before reading')
    }
    if (opened.size > maxBytes) fail('Pack file exceeds size limit')
    const buffer = Buffer.alloc(opened.size + 1)
    let length = 0
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null)
      if (count === 0) break
      length += count
    }
    const after = fstatSync(fd)
    const current = lstatSync(checkedPath(root, parts))
    if (length !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs ||
        after.ctimeMs !== opened.ctimeMs || current.dev !== opened.dev || current.ino !== opened.ino ||
        current.nlink !== 1) {
      fail('Pack file changed while reading')
    }
    return buffer.subarray(0, length)
  } finally {
    closeSync(fd)
  }
}

export interface PackInspection {
  readonly snapshot: PackSnapshot
  readonly kits: readonly WorkflowKit[]
  readonly readAsset: (path: string) => Buffer
}

/** Static preview for a host-selected pack. No file discovery or loading executable code. */
export function inspectProjectPack(
  projectRoot: string,
  selection: PackIdentity,
  approved?: PackRef
): PackInspection {
  const { id, version } = packIdentitySchema.parse(selection)
  if (!isAbsolute(projectRoot)) fail('Pack requires an absolute host project root')
  const root = realpathSync.native(projectRoot)
  const directory = ['.oaw', 'packs', `${id}@${version}`]
  const read = (file: string): Buffer => readPackFile(root, [...directory, ...file.split('/')])
  const manifestBytes = read('pack.json')
  const manifest = manifestSchema.parse(parsePackJson(manifestBytes))
  if (manifest.id !== id || manifest.version !== version) fail('Pack directory and manifest identities differ')

  const lockBytes = read(manifest.lock)
  const manifestHash = packBytesHash(manifestBytes)
  const lockHash = packBytesHash(lockBytes)
  const ref = { id, version, manifestHash, contentHash: digestOf({ manifestHash, lockHash }) }
  if (approved && (approved.id !== id || approved.version !== version ||
      approved.manifestHash !== manifestHash || approved.contentHash !== ref.contentHash)) {
    fail('Pack bytes differ from the approved snapshot')
  }
  const lock = lockSchema.parse(parsePackJson(lockBytes))
  const skills = manifest.skills ?? []
  const schemas = manifest.schemas ?? []
  const tools = manifest.tools ?? []
  const schemaIds = new Set(schemas.map(({ id }) => id))
  const declared = [...(manifest.data ?? []), ...manifest.kits, ...skills.map((skill) => skill.path), ...schemas.map((schema) => schema.path), ...new Set(tools.map((tool) => tool.path))]
  const paths = new Set(declared)
  const hashes = new Map(lock.files.map((file) => [file.path, file.sha256]))
  if (paths.size !== declared.length || hashes.size !== lock.files.length ||
      hashes.size !== paths.size || declared.some((file) => !hashes.has(file)) ||
      new Set(skills.map((skill) => `${skill.id}@${skill.version}`)).size !== skills.length ||
      schemaIds.size !== schemas.length ||
      new Set(manifest.agents?.map((agent) => agent.step)).size !== (manifest.agents?.length ?? 0) ||
      manifest.agents?.some((agent) => !schemaIds.has(agent.outputSchema)) ||
      new Set(tools.map((tool) => `${tool.id}@${tool.version}`)).size !== tools.length ||
      tools.some((tool) => !schemaIds.has(tool.outputSchema) ||
        Object.values(tool.artifacts ?? {}).some((schema) => !schemaIds.has(schema)) ||
        tool.textArtifacts?.some((port) => !Object.hasOwn(tool.artifacts ?? {}, port)))) {
    fail('Pack lock must cover each declared file exactly once with unique asset identities')
  }

  const assets = new Map<string, Buffer>()
  const readLocked = (file: string): Buffer => {
    const bytes = read(file)
    if (packBytesHash(bytes) !== hashes.get(file)) fail(`Pack lock hash mismatch for ${file}`)
    assets.set(file, bytes)
    return bytes
  }
  const kits = manifest.kits.map((file) => {
    const kit = parsePackJson(readLocked(file))
    packIdentitySchema.parse(kit)
    const issue = validateKit(kit)[0]
    if (issue) fail(`Pack Kit ${file} failed validation at ${issue.path || 'root'} (${issue.code})`)
    return kit as WorkflowKit
  })
  for (const skill of skills) decode(readLocked(skill.path))
  for (const schema of schemas) {
    const value = parsePackJson(readLocked(schema.path))
    if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('Pack schema must be a JSON object')
  }

  for (const file of manifest.data ?? []) parsePackJson(readLocked(file))
  for (const tool of tools) readLocked(tool.path)
  return {
    snapshot: { ref, lockHash, manifest, files: lock.files },
    kits,
    readAsset(file) {
      const bytes = assets.get(file)
      if (!bytes) fail('Pack asset is not locked')
      return Buffer.from(bytes)
    }
  }
}
