import { createPrivateKey, createPublicKey, randomUUID } from 'node:crypto'
import { accessSync, chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync,
  openSync, readFileSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createConnection, createServer, type Server } from 'node:net'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { canonicalJson, digestOf } from '../workflow/canonical'
import { createLocalPackDockerSandbox } from '../workflow/pack-docker-sandbox'
import { readAuthoritySnapshot } from './authority-snapshot'
import { FirstFailure } from './diagnostics'
import { createFixture } from './fixture'
import { WorkerJournal } from './journal'
import { checkLiveGrant, decode, grant, hash, id, keyId, open, positive, proposal, seal, validateGrant,
  verifyReceipt, type Proposal, type Receipt, type Envelope } from './protocol'

const root = '/var/lib/oaw-r33'
const authority = join(root, 'authority')
const worker = join(root, 'worker')
const exchange = join(root, 'exchange')
const ingress = join(root, 'ingress')
const authSocket = join(exchange, 'consume.sock')
const workerSocket = join(ingress, 'client.sock')
const installedPack = '/opt/oaw-r33/article-production@3.0.0'
const configPath = '/etc/oaw-r33/staging.json'
const maxBytes = 32768

const configSchema = z.object({
  mode: z.literal('synthetic-only-v1'), authorityUid: positive, workerUid: positive,
  exchangeGid: positive, ingressGid: positive, issuer: id, owner: id, audience: id, epoch: positive,
  docker: z.object({
    cli: z.enum(['/usr/bin/docker', '/usr/local/bin/docker']), cliSha256: hash, daemonId: id,
    engineVersion: id, runcCommit: id, containerdCommit: id, image: z.string().regex(/^sha256:[a-f0-9]{64}$/)
  }).strict()
}).strict().refine((c) => c.authorityUid !== c.workerUid && c.exchangeGid !== c.ingressGid)
type Config = z.infer<typeof configSchema>

function trustedParents(path: string) {
  if (realpathSync(path) !== path) throw Error('PATH_ALIAS')
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const st = lstatSync(parent)
    if (!st.isDirectory() || st.uid !== 0 || (st.mode & 0o022)) throw Error('PARENT_PERMISSIONS')
    if (parent === '/') break
  }
}

function checkDir(path: string, uid: number, mode: number, gid?: number) {
  trustedParents(path)
  const st = lstatSync(path)
  if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o7777) !== mode ||
      (gid !== undefined && st.gid !== gid)) throw Error('DIRECTORY_PERMISSIONS')
}

function readBounded(path: string, uid: number, mode: number, gid?: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.nlink !== 1 || st.uid !== uid || st.size > maxBytes ||
        (st.mode & 0o7777) !== mode || (gid !== undefined && st.gid !== gid)) throw Error('FILE_PERMISSIONS')
    const buffer = Buffer.alloc(maxBytes + 1)
    const size = readSync(fd, buffer, 0, buffer.length, 0)
    if (size !== st.size) throw Error('FILE_LENGTH')
    return buffer.subarray(0, size)
  } finally { closeSync(fd) }
}

function syncDir(dir: string) {
  const fd = openSync(dir, constants.O_DIRECTORY | constants.O_RDONLY)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function writeAtomic(path: string, value: unknown, mode: number, exclusive = false) {
  const dir = dirname(path)
  const temp = join(dir, '.' + randomUUID())
  const fd = openSync(temp, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, canonicalJson(value))
      chmodSync(temp, mode)
      fsyncSync(fd)
    } finally { closeSync(fd) }
    if (exclusive) {
      linkSync(temp, path)
      unlinkSync(temp)
    } else {
      renameSync(temp, path)
    }
    syncDir(dir)
  } finally { if (existsSync(temp)) unlinkSync(temp) }
}

function processLock(dir: string) {
  const db = new DatabaseSync(join(dir, 'process-lock.sqlite'))
  db.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE')
  return db
}

function startSocket(server: Server, path: string, mode: number) {
  // Call under the process lock. Only the socket owner can write the parent.
  if (existsSync(path)) {
    const st = lstatSync(path)
    if (!st.isSocket() || st.uid !== process.getuid!()) throw Error('SOCKET_PERMISSIONS')
    unlinkSync(path)
  }
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => {
      try {
        chmodSync(path, mode)
        resolve()
      } catch (error) { reject(error) }
    })
  })
}

// One bounded canonical JSON document per connection, delimited by EOF.
function endpoint(handle: (value: unknown) => unknown) {
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.setTimeout(1500, () => socket.destroy())
    socket.on('error', () => socket.destroy())
    let size = 0
    const chunks: Buffer[] = []
    socket.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) socket.destroy()
      else chunks.push(chunk)
    })
    socket.on('end', () => {
      try {
        socket.end(canonicalJson(handle(decode(Buffer.concat(chunks)))))
      } catch {
        socket.end(canonicalJson({ status: 'denied' }))
      }
    })
  })
  server.maxConnections = 16
  return server
}

function request(socket: string, value: unknown) {
  return new Promise<unknown>((resolve, reject) => {
    const conn = createConnection(socket)
    let size = 0
    const chunks: Buffer[] = []
    conn.setTimeout(3000, () => conn.destroy(Error('SOCKET_TIMEOUT')))
    conn.on('error', reject)
    conn.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) conn.destroy(Error('MESSAGE_LIMIT'))
      else chunks.push(chunk)
    })
    conn.on('connect', () => conn.end(canonicalJson(value)))
    conn.on('end', () => {
      try { resolve(decode(Buffer.concat(chunks))) } catch (error) { reject(error) }
    })
  })
}

function leaseFor(c: Config, binding: Proposal) {
  const pub = authorityPublic()
  const read = (name: 'grant' | 'lease') =>
    decode(readAuthoritySnapshot(join(exchange, name), c.authorityUid, c.exchangeGid, maxBytes))
  let previous = Date.now()
  const started = performance.now()
  const startTime = previous
  const checkedTime = () => {
    const now = Date.now()
    if (now < previous || Math.abs(now - startTime - (performance.now() - started)) > 1000) throw Error('CLOCK_CHANGED')
    previous = now
    return now
  }
  return () => {
    checkedTime()
    return checkLiveGrant(read, () => existsSync(join(exchange, 'revoked')), pub, binding, c.issuer, c.owner, checkedTime)
  }
}

function publicKey(principal: 'authority' | 'worker') {
  const path = '/etc/oaw-r33/' + principal + '.pub'
  trustedParents(path)
  return createPublicKey(readBounded(path, 0, 0o644))
}

const authorityPublic = () => publicKey('authority')

const consumeRequest = z.object({ op: z.literal('consume'), grantDigest: hash }).strict()
async function runAuthority(c: Config) {
  const lock = processLock(authority)
  const key = createPrivateKey(readBounded(join(authority, 'signing.pem'), c.authorityUid, 0o600))
  const pub = authorityPublic()
  if (keyId(createPublicKey(key)) !== keyId(pub)) throw Error('AUTHORITY_KEY_PIN')
  const grantPath = join(authority, 'grant')
  const consumed = join(authority, 'consumed')
  const revoked = join(exchange, 'revoked')
  let stopping = false
  function currentGrant() {
    if (stopping || existsSync(revoked)) throw Error('REVOKED')
    const input = decode(readBounded(grantPath, c.authorityUid, 0o600))
    const { proposal: binding } = open('grant', grant, input, pub).body
    if (binding.audience !== c.audience || binding.epoch !== c.epoch) throw Error('AUTHORITY_SCOPE')
    return validateGrant(input, pub, binding, c.issuer, c.owner, Date.now())
  }
  const server = endpoint((input) => {
    const { grantDigest } = consumeRequest.parse(input)
    if (digestOf(currentGrant()) !== grantDigest) throw Error('GRANT_MISMATCH')
    writeAtomic(consumed, { grantDigest }, 0o600, true)
    return { status: 'consumed' }
  })
  await startSocket(server, authSocket, 0o660)
  function heartbeat() {
    let signed
    try { signed = currentGrant() } catch { return }
    const grantDigest = digestOf(signed)
    writeAtomic(join(exchange, 'grant'), signed, 0o640)
    writeAtomic(join(exchange, 'lease'), seal('lease', { keyId: keyId(pub), grantDigest, issuedAt: Date.now() }, key), 0o640)
  }
  heartbeat()
  const timer = setInterval(heartbeat, 500)
  process.once('SIGTERM', () => {
    stopping = true
    clearInterval(timer)
    const path = join(exchange, 'lease')
    if (existsSync(path)) unlinkSync(path)
    server.close(() => lock.close())
  })
}

const clientRequest = z.discriminatedUnion('op', [
  z.object({ op: z.literal('proposal') }).strict(),
  z.object({ op: z.literal('submit'), proposal: z.unknown() }).strict(),
  z.object({ op: z.literal('status'), proposalDigest: hash }).strict()
])

async function runWorker(c: Config) {
  // Reject known rootful socket access even though the transport pins a different socket.
  for (const path of ['/run/docker.sock', '/var/run/docker.sock']) {
    let allowed = false
    try { accessSync(path, constants.W_OK); allowed = true } catch { /* unavailable */ }
    if (allowed) throw Error('ROOTFUL_SOCKET_ACCESS')
  }
  let beforeDocker: () => void = () => { throw Error('GRANT_REQUIRED') }
  const sandbox = createLocalPackDockerSandbox(c.docker, () => beforeDocker())
  if (!sandbox) throw Error('STAGING_SANDBOX_UNAVAILABLE')
  const lock = processLock(worker)
  const key = createPrivateKey(readBounded(join(worker, 'signing.pem'), c.workerUid, 0o600))
  const pub = authorityPublic()
  const workerKeyId = keyId(createPublicKey(key))
  if (key.asymmetricKeyType !== 'ed25519' || workerKeyId === keyId(pub) ||
      workerKeyId !== keyId(publicKey('worker'))) throw Error('WORKER_KEY_PIN')
  checkDir(installedPack, 0, 0o755)
  const fixture = createFixture(worker, installedPack, sandbox, c.audience, c.epoch)
  const journal = new WorkerJournal(join(worker, 'journal.sqlite'), key)
  journal.reconcile()
  await startSocket(fixture.responder, fixture.socket, 0o600)
  const binding = fixture.binding
  const proposalDigest = digestOf(binding)
  const pending = join(worker, 'proposal')
  let busy = false
  let stopping = false
  function status() {
    const receipts = journal.status(binding)
    return {
      status: receipts.at(-1)?.body.outcome ?? (existsSync(pending) ? 'awaiting_authority' : 'awaiting_proposal'),
      production: 'unsupported', proposalDigest, receipts
    }
  }
  const server = endpoint((input) => {
    const req = clientRequest.parse(input)
    if (req.op === 'proposal') return seal('proposal', binding, key)
    if (req.op === 'status') {
      if (req.proposalDigest !== proposalDigest) throw Error('FOREIGN_PROPOSAL')
    } else {
      if (digestOf(proposal.parse(req.proposal)) !== proposalDigest) throw Error('FOREIGN_PROPOSAL')
      if (!existsSync(pending)) writeAtomic(pending, binding, 0o600, true)
    }
    return status()
  })
  await startSocket(server, workerSocket, 0o660)

  async function dispatch() {
    if (busy || stopping || !existsSync(pending) || journal.status(binding).length) return
    if (digestOf(proposal.parse(decode(readBounded(pending, c.workerUid, 0o600)))) !== proposalDigest) throw Error('PENDING_CONFLICT')
    const getGrant = leaseFor(c, binding)
    let signed
    try { signed = getGrant() } catch { return }
    const grantDigest = digestOf(signed)
    const fence = journal.claim(binding, signed.body.nonce, grantDigest)
    if (fence === undefined) return
    busy = true
    const failure = new FirstFailure()
    const live = () => {
      try {
        if (stopping || digestOf(getGrant()) !== grantDigest) throw Error('AUTHORITY_CHANGED')
      } catch (error) {
        failure.policy(error)
        throw error
      }
    }
    try {
      try {
        const result = await request(authSocket, { op: 'consume', grantDigest })
        if (canonicalJson(result) !== '{"status":"consumed"}') throw Error('CONSUMPTION_UNCONFIRMED')
      } catch (error) {
        failure.consumption()
        throw error
      }
      live()
      beforeDocker = () => fixture.check()
      const output = await fixture.execute(live, (runId) => {
        try { journal.linkRun(binding.operationKey, fence, runId) } catch (error) {
          failure.runLink()
          throw error
        }
      }, failure)
      live()
      journal.finish(binding.operationKey, fence, output)
    } catch {
      journal.finish(binding.operationKey, fence)
      console.error(failure.unknownLine())
    } finally {
      beforeDocker = () => { throw Error('GRANT_REQUIRED') }
      busy = false
    }
  }
  const timer = setInterval(() => { void dispatch().catch(() => {
    clearInterval(timer)
    process.exit(1)
  }) }, 200)
  process.once('SIGTERM', () => {
    clearInterval(timer)
    stopping = true
    fixture.cancel()
    server.close()
    const drain = setInterval(() => {
      if (busy) return
      clearInterval(drain)
      fixture.responder.close()
      fixture.close()
      journal.close()
      lock.close()
    }, 100)
  })
}

function stdin() {
  const chunks: Buffer[] = []
  let size = 0
  return (async () => {
    for await (const chunk of process.stdin) {
      size += chunk.length
      if (size > maxBytes) throw Error('MESSAGE_LIMIT')
      chunks.push(chunk)
    }
    return decode(Buffer.concat(chunks))
  })()
}

async function main() {
  const [command, arg, extra] = process.argv.slice(2)
  if (command === 'help' && !arg) {
    console.log('oaw-r33 authority | worker | inspect | approve DIGEST | revoke | proposal | submit | status DIGEST')
    return
  }
  if (command === 'inspect' && !arg && !extra) {
    const binding = open('proposal', proposal, await stdin(), publicKey('worker')).body
    console.log(JSON.stringify({ production: 'unsupported', proposalDigest: digestOf(binding), proposal: binding }, null, 2))
    return
  }
  if (extra) throw Error('ARGUMENTS')
  if (['proposal', 'submit', 'status'].includes(command)) {
    if (command !== 'status' && arg) throw Error('ARGUMENTS')
    const payload = command === 'submit' ? {
      op: command, proposal: open('proposal', proposal, await stdin(), publicKey('worker')).body
    }
      : command === 'status' ? { op: command, proposalDigest: hash.parse(arg) } : { op: command }
    const result = await request(workerSocket, payload)
    if (command === 'proposal') {
      process.stdout.write(canonicalJson(open('proposal', proposal, result, publicKey('worker'))))
      return
    }
    if (command === 'status' || command === 'submit') {
      const envelope = z.object({
        status: z.enum(['awaiting_proposal', 'awaiting_authority', 'dispatching', 'review_candidate', 'unknown']),
        production: z.literal('unsupported'), proposalDigest: hash, receipts: z.array(z.unknown()).max(2)
      }).strict().parse(result)
      const expected = command === 'status' ? arg : digestOf('proposal' in payload ? payload.proposal : null)
      if (expected !== envelope.proposalDigest) throw Error('STATUS_CORRELATION')
      let previous: Envelope<Receipt> | null = null
      if (envelope.receipts.length) {
        const first = z.object({ body: z.object({ binding: proposal, grantDigest: hash }).passthrough() })
          .passthrough().parse(envelope.receipts[0]).body
        if (digestOf(first.binding) !== expected) throw Error('STATUS_CORRELATION')
        const pub = publicKey('worker')
        for (const receipt of envelope.receipts) previous = verifyReceipt(receipt, pub, first.binding, first.grantDigest, previous)
      }
      if (previous ? envelope.status !== previous.body.outcome :
          envelope.status !== 'awaiting_proposal' && envelope.status !== 'awaiting_authority') throw Error('STATUS_CORRELATION')
    }
    console.log(canonicalJson(result))
    return
  }
  if (process.platform !== 'linux' || process.arch !== 'x64' || !process.getuid || !process.getuid()) throw Error('LINUX_NONROOT_REQUIRED')
  if (command !== 'approve' && arg) throw Error('ARGUMENTS')
  process.umask(0o077)
  trustedParents(configPath)
  const c = configSchema.parse(JSON.parse(readBounded(configPath, 0, 0o644).toString('utf8')))
  checkDir(exchange, c.authorityUid, 0o2750, c.exchangeGid)
  if (command === 'worker' && process.getuid() === c.workerUid) {
    checkDir(worker, c.workerUid, 0o700)
    checkDir(ingress, c.workerUid, 0o2750, c.ingressGid)
    await runWorker(c)
    return
  }
  if (process.getuid() !== c.authorityUid) throw Error('AUTHORITY_PRINCIPAL_REQUIRED')
  checkDir(authority, c.authorityUid, 0o700)
  if (command === 'authority') {
    await runAuthority(c)
  } else if (command === 'revoke') {
    const path = join(exchange, 'revoked')
    if (!existsSync(path)) writeAtomic(path, { epoch: c.epoch }, 0o640, true)
  } else if (command === 'approve') {
    const binding = open('proposal', proposal, await stdin(), publicKey('worker')).body
    if (digestOf(binding) !== hash.parse(arg) || binding.epoch !== c.epoch || binding.audience !== c.audience ||
        existsSync(join(exchange, 'revoked'))) throw Error('CEREMONY_SCOPE')
    const key = createPrivateKey(readBounded(join(authority, 'signing.pem'), c.authorityUid, 0o600))
    const pub = authorityPublic()
    if (keyId(createPublicKey(key)) !== keyId(pub)) throw Error('AUTHORITY_KEY_PIN')
    const now = Date.now()
    const signed = seal('grant', {
      keyId: keyId(pub), issuer: c.issuer, owner: c.owner, nonce: randomUUID(), revision: 1,
      issuedAt: now, notBefore: now, expiresAt: now + 240000, deadline: now + 240000, proposal: binding
    }, key)
    writeAtomic(join(authority, 'grant'), signed, 0o600, true)
    console.log(canonicalJson({ status: 'approved', proposalDigest: arg }))
  } else {
    throw Error('ARGUMENTS')
  }
}

void main().catch(() => { console.error('R33_DISABLED_OR_DENIED'); process.exitCode = 1 })
