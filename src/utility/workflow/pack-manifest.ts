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
const identity = z.object({ id, version })
const sha256 = z.string().regex(/^[a-f0-9]{64}$/)
const path = z.string().max(160).refine((value) =>
  value.split('/').every((part, index, parts) =>
    (segment.test(part) || (part === 'SKILL.md' && index === parts.length - 1)) && !part.endsWith('.') && !reserved.test(part)
  )
)
const kitPath = path.refine((value) => value.startsWith('kits/') && value.endsWith('.json'))
const skillPath = path.refine((value) => value.startsWith('skills/') && value.endsWith('/SKILL.md'))
const schemaPath = path.refine((value) => value.startsWith('schemas/') && value.endsWith('.schema.json'))
const manifestSchema = identity.extend({
  manifestVersion: z.literal(1),
  hostApi: z.literal('1'),
  license: z.string().trim().min(1).max(128),
  kits: z.array(kitPath).min(1).max(MAX_FILES),
  skills: z.array(z.object({ id: z.string().max(96).regex(/^[a-z][a-z0-9.-]*$/), version, path: skillPath }).strict()).max(MAX_FILES).optional(),
  schemas: z.array(z.object({ id: z.string().max(96).regex(/^[a-z][a-z0-9.-]*(@[1-9][0-9]*)?$/), path: schemaPath }).strict()).max(MAX_FILES).optional(),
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

function parseJson(bytes: Buffer): unknown {
  const parsed: unknown = JSON.parse(decode(bytes))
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

function hash(bytes: Buffer): string {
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
  const filename = checkedPath(root, parts)
  const before = lstatSync(filename)
  if (!before.isFile() || before.nlink !== 1 || before.size > MAX_FILE_BYTES) {
    fail('Pack file is not a bounded regular file with a single link')
  }
  const fd = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino) {
      fail('Pack file changed before reading')
    }
    if (opened.size > MAX_FILE_BYTES) fail('Pack file exceeds size limit')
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
}

/** Static preview for a host-selected pack. No file discovery or loading executable code. */
export function inspectProjectPack(
  projectRoot: string,
  selection: PackIdentity,
  approved?: PackRef
): PackInspection {
  const { id, version } = identity.parse(selection)
  if (!isAbsolute(projectRoot)) fail('Pack requires an absolute host project root')
  const root = realpathSync.native(projectRoot)
  const directory = ['.oaw', 'packs', `${id}@${version}`]
  const read = (file: string): Buffer => readPackFile(root, [...directory, ...file.split('/')])
  const manifestBytes = read('pack.json')
  const manifest = manifestSchema.parse(parseJson(manifestBytes))
  if (manifest.id !== id || manifest.version !== version) fail('Pack directory and manifest identities differ')

  const lockBytes = read(manifest.lock)
  const manifestHash = hash(manifestBytes)
  const lockHash = hash(lockBytes)
  const ref = { id, version, manifestHash, contentHash: digestOf({ manifestHash, lockHash }) }
  if (approved && (approved.id !== id || approved.version !== version ||
      approved.manifestHash !== manifestHash || approved.contentHash !== ref.contentHash)) {
    fail('Pack bytes differ from the approved snapshot')
  }
  const lock = lockSchema.parse(parseJson(lockBytes))
  const skills = manifest.skills ?? []
  const schemas = manifest.schemas ?? []
  const declared = [...manifest.kits, ...skills.map((skill) => skill.path), ...schemas.map((schema) => schema.path)]
  const paths = new Set(declared)
  const hashes = new Map(lock.files.map((file) => [file.path, file.sha256]))
  if (paths.size !== declared.length || hashes.size !== lock.files.length ||
      hashes.size !== paths.size || declared.some((file) => !hashes.has(file)) ||
      new Set(skills.map((skill) => `${skill.id}@${skill.version}`)).size !== skills.length ||
      new Set(schemas.map((schema) => schema.id)).size !== schemas.length) {
    fail('Pack lock must cover each declared file exactly once with unique asset identities')
  }

  const readLocked = (file: string): Buffer => {
    const bytes = read(file)
    if (hash(bytes) !== hashes.get(file)) fail(`Pack lock hash mismatch for ${file}`)
    return bytes
  }
  const kits = manifest.kits.map((file) => {
    const kit = parseJson(readLocked(file))
    identity.parse(kit)
    const issue = validateKit(kit)[0]
    if (issue) fail(`Pack Kit ${file} failed validation at ${issue.path || 'root'} (${issue.code})`)
    return kit as WorkflowKit
  })
  for (const skill of skills) decode(readLocked(skill.path))
  for (const schema of schemas) {
    const value = parseJson(readLocked(schema.path))
    if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('Pack schema must be a JSON object')
  }

  return { snapshot: { ref, lockHash, manifest, files: lock.files }, kits }
}
