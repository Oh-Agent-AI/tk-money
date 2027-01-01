import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { canonicalJson, digestOf } from '../workflow/canonical'
import { WorkerJournal } from '../trusted-worker/journal'
import { createFixture } from '../trusted-worker/fixture'
import { checkLiveGrant, decode, keyId, proposal, seal, validateGrant, verifyReceipt, type Grant, type Proposal } from '../trusted-worker/protocol'

type RequestArguments = [URL, import('node:http').RequestOptions, (response: import('node:http').IncomingMessage) => void]
const wire = vi.hoisted(() => ({ request: undefined as ((...args: RequestArguments) => unknown) | undefined }))
vi.mock('node:http', async (original) => {
  const http = await original<typeof import('node:http')>()
  return { ...http, request: (...args: RequestArguments) =>
    wire.request ? wire.request(...args) : http.request(...args) }
})

const authority = generateKeyPairSync('ed25519')
const worker = generateKeyPairSync('ed25519')
const fake = generateKeyPairSync('ed25519')
const hash = 'a'.repeat(64)
const now = 1800000000000

function makeProposal(): Proposal {
  return proposal.parse({
    version: 1, scope: 'synthetic-only', audience: 'worker-a', epoch: 1,
    projectId: 'project-a', taskId: 'task-a', taskRevision: hash, operationKey: hash, itemId: 'article',
    pack: { id: 'pack', version: '3.0.0', manifestHash: hash, contentHash: hash },
    kit: { id: 'kit', version: '3.0.0', digest: hash }, planHash: hash, inputDigest: hash, runtimeHash: hash,
    routes: ['creative', 'compliance'].map((role) => ({
      role, id: 'route-' + role, revision: 1, model: 'fixture-' + role, hash,
      protocol: 'openai-chat-text/v1', destination: hash
    })),
    sources: ['one', 'two'].map((artifactId) => ({
      projectId: 'project-a', artifactId, schema: 'test@1', version: 1, sha256: hash,
      acceptedTask: 'capture', successfulRun: 'run'
    })),
    action: 'stage-review-candidate', destination: 'worker-private',
    budget: { spendUsd: 0, calls: 3, outputBytes: 262144, wallMs: 60000 }
  })
}

const binding = makeProposal()
const body: Grant = {
  proposal: binding, issuer: 'authority', owner: 'owner', keyId: keyId(authority.publicKey),
  nonce: randomUUID(), revision: 1, issuedAt: now, notBefore: now, expiresAt: now + 1000, deadline: now + 1000
}
const check = (input: unknown, time = now) => validateGrant(input, authority.publicKey, binding, 'authority', 'owner', time)

describe('R3.3 grant', () => {
  it('accepts only pinned canonical bytes and the grant signature domain', () => {
    const signed = seal('grant', body, authority.privateKey)
    expect(check(decode(Buffer.from(canonicalJson(signed))))).toEqual(signed)
    expect(() => check(seal('receipt', body, authority.privateKey))).toThrow()
    expect(() => check(seal('grant', body, fake.privateKey))).toThrow()
    expect(() => check({ ...signed, body: { ...body, nonce: randomUUID() } })).toThrow()
    expect(() => decode(Buffer.from('{"op":"status","op":"approve"}'))).toThrow()
    expect(() => check({ ...signed, algorithm: 'none' })).toThrow()
  })

  it.each([
    ['project', { projectId: 'foreign' }], ['task', { taskId: 'foreign' }],
    ['task revision', { taskRevision: 'b'.repeat(64) }], ['epoch', { epoch: 2 }], ['audience', { audience: 'other' }],
    ['pack', { pack: { ...binding.pack, contentHash: 'b'.repeat(64) } }],
    ['manifest', { pack: { ...binding.pack, manifestHash: 'b'.repeat(64) } }],
    ['kit', { kit: { ...binding.kit, digest: 'b'.repeat(64) } }],
    ['plan', { planHash: 'b'.repeat(64) }], ['input', { inputDigest: 'b'.repeat(64) }],
    ['runtime', { runtimeHash: 'b'.repeat(64) }], ['action', { action: 'publish' }],
    ['destination', { destination: 'external' }], ['budget', { budget: { ...binding.budget, spendUsd: 1 } }],
    ['route', { routes: [{ ...binding.routes[0], id: 'other' }, binding.routes[1]] }],
    ['route destination', { routes: [{ ...binding.routes[0], destination: 'b'.repeat(64) }, binding.routes[1]] }],
    ['model', { routes: [{ ...binding.routes[0], model: 'other' }, binding.routes[1]] }],
    ['artifact', { sources: [{ ...binding.sources[0], artifactId: 'other' }, binding.sources[1]] }],
    ['artifact version', { sources: [{ ...binding.sources[0], version: 2 }, binding.sources[1]] }],
    ['artifact bytes', { sources: [{ ...binding.sources[0], sha256: 'b'.repeat(64) }, binding.sources[1]] }],
    ['extra endpoint', { endpoint: 'https://fixture.invalid' }], ['extra environment', { env: {} }],
    ['extra path', { path: '/tmp/test' }], ['extra secret', { secret: 'fixture' }]
  ])('rejects signed mismatches and extras for %s', (_label, change) => {
    expect(() => check(seal('grant', { ...body, proposal: { ...binding, ...change } }, authority.privateKey))).toThrow()
  })

  it('denies expired, premature, oversized deadline and wrong key metadata', () => {
    const signed = seal('grant', body, authority.privateKey)
    for (const time of [now - 1, body.expiresAt, NaN]) expect(() => check(signed, time)).toThrow()
    for (const change of [{ deadline: now + 300001 }, { expiresAt: now + 1001 }, { keyId: hash },
      { owner: 'desktop' }, { issuer: 'wrong' }, { revision: 2 }]) {
      expect(() => check(seal('grant', { ...body, ...change }, authority.privateKey))).toThrow()
    }
  })

  it('rechecks signed freshness and revocation after admission', () => {
    const extended = { ...body, expiresAt: now + 5000, deadline: now + 5000 }
    const signed = seal('grant', extended, authority.privateKey)
    const live = seal('lease', { keyId: keyId(authority.publicKey), issuedAt: now, grantDigest: digestOf(signed) }, authority.privateKey)
    let revoked = false
    let lease: unknown = live
    const check = (time: number) => checkLiveGrant((name) => name === 'grant' ? signed : lease, () => revoked,
      authority.publicKey, binding, 'authority', 'owner', time)
    expect(check(now)).toEqual(signed)
    expect(() => check(now + 2500)).toThrow('STALE_AUTHORITY')
    lease = { ...live, body: { ...live.body, issuedAt: now + 2500 } }
    expect(() => check(now + 2500)).toThrow('SIGNATURE')
    lease = live
    revoked = true
    expect(() => check(now + 1)).toThrow('REVOKED')
  })
})

describe('R3.3 journal', () => {
  it('claims once under concurrent connections and permanently reconciles an interrupted dispatch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'r33-'))
    const db = join(dir, 'journal')
    const grantDigest = digestOf(seal('grant', body, authority.privateKey))
    let journal = new WorkerJournal(db, worker.privateKey)
    const peer = new WorkerJournal(db, worker.privateKey)
    try {
      const fence = journal.claim(binding, body.nonce, grantDigest)!
      expect(peer.claim(binding, body.nonce, grantDigest)).toBeUndefined()
      expect(() => peer.claim(binding, randomUUID(), hash)).toThrow('CONFLICT')
      expect(() => peer.claim({ ...binding, operationKey: 'b'.repeat(64) }, body.nonce, grantDigest)).toThrow()
      expect(() => peer.finish(binding.operationKey, fence + 1)).toThrow('STALE_FENCE')
      journal.linkRun(binding.operationKey, fence, 'synthetic-run')
      journal.close()
      journal = new WorkerJournal(db, worker.privateKey)
      journal.reconcile()
      journal.reconcile()
      const [first, terminal] = journal.status(binding)
      expect(terminal.body).toMatchObject({ outcome: 'unknown', fence, runId: 'synthetic-run', outputDigest: null })
      expect(verifyReceipt(first, worker.publicKey, binding, grantDigest, null)).toEqual(first)
      expect(verifyReceipt(terminal, worker.publicKey, binding, grantDigest, first)).toEqual(terminal)
      expect(journal.claim(binding, body.nonce, grantDigest)).toBeUndefined()
      expect(() => journal.finish(binding.operationKey, fence)).toThrow('STALE_FENCE')
      expect(() => verifyReceipt(terminal, worker.publicKey, binding, grantDigest, null)).toThrow()
      expect(() => verifyReceipt(terminal, worker.publicKey, { ...binding, projectId: 'foreign' }, grantDigest, first)).toThrow()
      expect(() => verifyReceipt(terminal, authority.publicKey, binding, grantDigest, first)).toThrow()
      expect(() => verifyReceipt({ ...terminal, body: { ...terminal.body, runId: 'forged' } },
        worker.publicKey, binding, grantDigest, first)).toThrow()
    } finally {
      journal.close()
      peer.close()
      rmSync(dir, { force: true, recursive: true })
    }
  })
})

function localFixture(onChecked?: (count: number) => void) {
  const dir = realpathSync.native(mkdtempSync('/tmp/r33-'))
  let checks = 0
  const fixture = createFixture(dir, join(process.cwd(), 'packs/article-production@3.0.0'), {
    resolve: () => hash,
    open: () => ({
      async run(input) {
        const result = spawnSync('python3', ['-I', '-B', '-c', Buffer.from(input.program).toString(), ...input.argv], {
          input: input.stdin, timeout: input.limits.wallMs, maxBuffer: input.limits.outputBytes
        })
        if (result.error || result.status === null) throw Error('TEST_CHECKER')
        onChecked?.(++checks)
        return { status: 'exited', stdout: result.stdout, exitCode: result.status, stderrBytes: result.stderr.length }
      }, stop: async () => true
    })
  }, 'fixture', 1)
  return { dir, fixture, dispose() {
    fixture.responder.close()
    fixture.close()
    rmSync(dir, { force: true, recursive: true })
  } }
}

function connectInProcess(fixture: ReturnType<typeof createFixture>, falseOutput: boolean) {
  wire.request = (url, options, receive) => {
    expect(url.pathname).toBe('/v1/chat/completions')
    expect(options.socketPath).toBe(fixture.socket)
    const client = new EventEmitter()
    return Object.assign(client, {
      destroy() { client.emit('close') },
      end(body: Buffer) {
        const request = Object.assign(Readable.from([body]), { method: options.method, url: url.pathname, headers: options.headers })
        let statusCode: number
        let headers: Record<string, string>
        fixture.responder.emit('request', request, {
          writeHead(status: number, fields: Record<string, string> = {}) {
            statusCode = status
            headers = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k.toLowerCase(), v]))
            return this
          },
          end(body = '') {
            if (falseOutput && body.includes('r33-synthetic-3')) {
              const reply = JSON.parse(body)
              const output = JSON.parse(reply.choices[0].message.content)
              const review = JSON.parse(output.report)
              review.claims = []
              output.report = JSON.stringify(review)
              reply.choices[0].message.content = JSON.stringify(output)
              body = JSON.stringify(reply)
            }
            const response = Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers, complete: true })
            receive(response as unknown as import('node:http').IncomingMessage)
            response.once('end', () => client.emit('close'))
          }
        })
      }
    })
  }
}

it.each(['review', 'revoked-at-output', 'false-output'])('runs the R3.1 graph through the restricted provider (%s)', async (mode) => {
  let revoked = false
  const { dir, fixture, dispose } = localFixture((count) => { if (mode === 'revoked-at-output' && count === 2) revoked = true })
  connectInProcess(fixture, mode === 'false-output')
  try {
    const result = fixture.execute(() => { if (revoked) throw Error('REVOKED') })
    if (mode === 'review') {
      const completion = await result
      expect(completion.workflowRecords.map((r) => r.node)).toEqual(['index', 'extract', 'draft', 'review', 'gate'])
      const path = join(dir, 'journal')
      const fixtureBinding = fixture.binding
      const journal = new WorkerJournal(path, worker.privateKey)
      const fence = journal.claim(fixtureBinding, body.nonce, hash)!
      journal.linkRun(fixtureBinding.operationKey, fence, completion.runId)
      journal.finish(fixtureBinding.operationKey, fence, completion)
      journal.close()
      const restarted = new WorkerJournal(path, worker.privateKey)
      try {
        restarted.reconcile()
        const terminal = restarted.status(fixtureBinding)[1].body
        expect(terminal).toMatchObject({ outcome: 'review_candidate', outputDigest: digestOf(completion.outputs) })
        expect(restarted.claim(fixtureBinding, body.nonce, hash)).toBeUndefined()
        const tamper = new DatabaseSync(path)
        tamper.prepare('UPDATE candidate_evidence SET evidence = ? WHERE fence = ?').run(
          canonicalJson({ ...completion, outputs: { forged: true } }), fence)
        tamper.close()
        expect(() => restarted.status(fixtureBinding)).toThrow('JOURNAL_EVIDENCE')
      } finally {
        restarted.close()
      }
    } else if (mode === 'revoked-at-output') {
      await expect(result).rejects.toThrow('REVOKED')
      expect(revoked).toBe(true)
    } else {
      await expect(result).rejects.toThrow('FIXTURE_OUTPUT')
    }
  } finally {
    wire.request = undefined
    dispose()
  }
}, 20000)

it.skipIf(process.env.OAW_R33_TEST_UNIX !== '1')('runs R3.1 with an actual Unix provider socket and local checker test double', async () => {
  const { fixture, dispose } = localFixture()
  try {
    await new Promise<void>((resolve, reject) => {
      fixture.responder.once('error', reject)
      fixture.responder.listen(fixture.socket, resolve)
    })
    expect(lstatSync(fixture.socket).isSocket()).toBe(true)
    const result = await fixture.execute(() => undefined)
    expect(result.workflowRecords.map((r) => r.node)).toEqual(['index', 'extract', 'draft', 'review', 'gate'])
    expect(result.outputs).toMatchObject({ reviewPassed: true })
  } finally {
    dispose()
  }
}, 20000)
