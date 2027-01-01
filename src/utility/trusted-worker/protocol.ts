import { createHash, sign, verify, type KeyObject } from 'node:crypto'
import { z } from 'zod'
import { canonicalJson, digestOf } from '../workflow/canonical'

export const hash = z.string().regex(/^[a-f0-9]{64}$/)
export const id = z.string().regex(/^[a-zA-Z0-9_.:@-]{1,128}$/)
export const positive = z.number().int().positive().safe()
const ms = positive
const roles = ['creative', 'compliance'] as const
const route = <T extends typeof roles[number]>(role: T) => z.object({
  role: z.literal(role), id, revision: positive, model: id, hash,
  protocol: z.literal('openai-chat-text/v1'), destination: hash
}).strict()

export const proposal = z.object({
  version: z.literal(1), scope: z.literal('synthetic-only'), audience: id, epoch: positive,
  projectId: id, taskId: id, taskRevision: hash, operationKey: hash, itemId: z.literal('article'),
  pack: z.object({ id, version: id, manifestHash: hash, contentHash: hash }).strict(),
  kit: z.object({ id, version: id, digest: hash }).strict(),
  planHash: hash, inputDigest: hash, runtimeHash: hash,
  routes: z.tuple([route('creative'), route('compliance')]),
  sources: z.array(z.object({
    projectId: id, artifactId: id, schema: id, version: positive, sha256: hash,
    acceptedTask: id, successfulRun: id
  }).strict()).length(2),
  action: z.literal('stage-review-candidate'), destination: z.literal('worker-private'),
  budget: z.object({
    spendUsd: z.literal(0), calls: z.literal(3), outputBytes: z.literal(262144), wallMs: z.literal(60000)
  }).strict()
}).strict().refine((p) => p.sources.every((s) => s.projectId === p.projectId))
export type Proposal = z.infer<typeof proposal>

export const grant = z.object({
  issuer: id, owner: id, keyId: hash, revision: z.literal(1), nonce: z.string().uuid(),
  issuedAt: ms, notBefore: ms, expiresAt: ms, deadline: ms, proposal
}).strict()
export type Grant = z.infer<typeof grant>

export const lease = z.object({ keyId: hash, grantDigest: hash, issuedAt: ms }).strict()
export const receipt = z.object({
  keyId: hash, grantDigest: hash, binding: proposal, fence: positive, sequence: positive,
  previous: hash.nullable(), at: ms, runId: id.nullable(), attempt: z.literal(1),
  outcome: z.enum(['dispatching', 'review_candidate', 'unknown']),
  outputDigest: hash.nullable(), usage: z.literal('unknown'),
  workflowReceipts: z.array(z.object({ node: id, operationKey: z.string().min(1).max(768), digest: hash }).strict()).max(16)
}).strict().superRefine((r, ctx) => {
  const candidate = r.outcome === 'review_candidate'
  if (candidate !== Boolean(r.outputDigest && r.runId && r.workflowReceipts.length) ||
      (!candidate && (r.outputDigest !== null || r.workflowReceipts.length)) ||
      (r.outcome === 'dispatching' ? r.sequence !== 1 || r.previous !== null || r.runId !== null
        : r.sequence !== 2 || r.previous === null)) {
    ctx.addIssue({ code: 'custom', message: 'Invalid receipt transition' })
  }
})
export type Receipt = z.infer<typeof receipt>

type Domain = 'proposal' | 'grant' | 'lease' | 'receipt'
export type Envelope<T> = { body: T; signature: string }
const signature = z.string().regex(/^[a-f0-9]{128}$/)
const signedBytes = (domain: Domain, body: unknown) => Buffer.from('oaw/r33/' + domain + '/1\0' + canonicalJson(body))
export function seal<T>(domain: Domain, body: T, key: KeyObject): Envelope<T> {
  if (key.asymmetricKeyType !== 'ed25519') throw Error('KEY_TYPE')
  return { body, signature: sign(null, signedBytes(domain, body), key).toString('hex') }
}

export function open<T>(domain: Domain, schema: z.ZodType<T>, input: unknown, key: KeyObject): Envelope<T> {
  const value = z.object({ body: schema, signature }).strict().parse(input) as Envelope<T>
  if (key.asymmetricKeyType !== 'ed25519' ||
      !verify(null, signedBytes(domain, value.body), key, Buffer.from(value.signature, 'hex'))) throw Error('SIGNATURE')
  return value
}

export function decode(bytes: Buffer): unknown {
  if (bytes.length > 32768) throw Error('MESSAGE_LIMIT')
  const input = JSON.parse(bytes.toString('utf8'))
  // Require the wire bytes themselves to be canonical. This also rejects duplicate object keys.
  if (!bytes.equals(Buffer.from(canonicalJson(input)))) throw Error('CANONICAL_REQUIRED')
  return input
}

export const keyId = (publicKey: KeyObject) =>
  createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex')

export class GrantCheckError extends Error {
  constructor(readonly reason: 'expired' | 'scope_or_time' | 'lease_mismatch') {
    super(reason === 'lease_mismatch' ? 'STALE_AUTHORITY' : 'GRANT_SCOPE_OR_TIME')
  }
}

export function validateGrant(
  input: unknown, key: KeyObject, binding: Proposal, issuer: string, owner: string, now: number
) {
  const envelope = open('grant', grant, input, key)
  const g = envelope.body
  if (g.keyId !== keyId(key) || g.issuer !== issuer || g.owner !== owner || digestOf(g.proposal) !== digestOf(binding)) {
    throw new GrantCheckError('scope_or_time')
  }
  if (!Number.isSafeInteger(now) || g.issuedAt > g.notBefore || now < g.notBefore || now >= g.expiresAt ||
      g.expiresAt > g.deadline || g.deadline - g.issuedAt > 300000) {
    throw new GrantCheckError(Number.isSafeInteger(now) && now >= g.expiresAt ? 'expired' : 'scope_or_time')
  }
  return envelope
}

export function checkLiveGrant(
  read: (name: 'grant' | 'lease') => unknown, revoked: () => boolean,
  key: KeyObject, binding: Proposal, issuer: string, owner: string, checkedTime: () => number
) {
  if (revoked()) throw Error('REVOKED')
  const grantSnapshot = read('grant')
  const leaseSnapshot = read('lease')
  if (revoked()) throw Error('REVOKED')
  const now = checkedTime()
  const signed = validateGrant(grantSnapshot, key, binding, issuer, owner, now)
  const current = open('lease', lease, leaseSnapshot, key).body
  if (current.keyId !== keyId(key) || current.grantDigest !== digestOf(signed)) {
    throw new GrantCheckError('lease_mismatch')
  }
  if (current.issuedAt < signed.body.issuedAt || current.issuedAt > now ||
      now - current.issuedAt >= 2500) throw Error('STALE_AUTHORITY')
  return signed
}

export function verifyReceipt(
  input: unknown, key: KeyObject, binding: Proposal, grantDigest: string,
  previous: Envelope<Receipt> | null
) {
  const envelope = open('receipt', receipt, input, key)
  const r = envelope.body
  if (r.keyId !== keyId(key) || digestOf(r.binding) !== digestOf(binding) || r.grantDigest !== grantDigest ||
      r.sequence !== (previous?.body.sequence ?? 0) + 1 || r.previous !== (previous ? digestOf(previous) : null) ||
      (previous && (previous.body.outcome !== 'dispatching' || previous.body.fence !== r.fence ||
        r.at < previous.body.at))) throw Error('RECEIPT_CORRELATION')
  return envelope
}
