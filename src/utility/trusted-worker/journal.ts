import { createPublicKey, type KeyObject } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { canonicalJson, digestOf } from '../workflow/canonical'
import { keyId, seal, verifyReceipt, type Proposal, type Receipt, type Envelope } from './protocol'

type Result = { node: string; operationKey: string; record: unknown }
type Completion = { runId: string; outputs: unknown; workflowRecords: Result[] }
const receiptDigests = (records: Result[]) => records.map(({ node, operationKey, record }) =>
  ({ node, operationKey, digest: digestOf(record) }))
export class WorkerJournal {
  private readonly db: DatabaseSync
  constructor(path: string, private readonly key: KeyObject) {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS claims (
        fence INTEGER PRIMARY KEY AUTOINCREMENT, operation TEXT UNIQUE NOT NULL, nonce TEXT UNIQUE NOT NULL,
        grant_digest TEXT NOT NULL, binding TEXT NOT NULL, first TEXT NOT NULL, terminal TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS candidate_evidence (
        fence INTEGER PRIMARY KEY REFERENCES claims(fence), evidence TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS run_links (
        fence INTEGER PRIMARY KEY REFERENCES claims(fence), run_id TEXT NOT NULL
      ) STRICT;
    `)
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private chain(operation: string) {
    const row = this.db.prepare('SELECT * FROM claims WHERE operation = ?').get(operation)
    if (!row) return
    const binding = JSON.parse(String(row.binding)) as Proposal
    const grantDigest = String(row.grant_digest)
    const pub = createPublicKey(this.key)
    const first = verifyReceipt(JSON.parse(String(row.first)), pub, binding, grantDigest, null)
    if (first.body.fence !== row.fence || binding.operationKey !== operation) throw Error('JOURNAL_CORRELATION')
    const terminal = row.terminal === null ? null :
      verifyReceipt(JSON.parse(String(row.terminal)), pub, binding, grantDigest, first)
    if (terminal?.body.outcome === 'review_candidate') {
      const evidence = this.db.prepare('SELECT evidence FROM candidate_evidence WHERE fence = ?').get(first.body.fence)
      const value = JSON.parse(String(evidence?.evidence)) as Completion
      if (value.runId !== terminal.body.runId || digestOf(value.outputs) !== terminal.body.outputDigest ||
          digestOf(receiptDigests(value.workflowRecords)) !== digestOf(terminal.body.workflowReceipts)) throw Error('JOURNAL_EVIDENCE')
    }
    return { binding, grantDigest, first, terminal }
  }

  status(binding: Proposal) {
    const chain = this.chain(binding.operationKey)
    if (!chain) return []
    if (digestOf(binding) !== digestOf(chain.binding)) throw Error('CONFLICT')
    return chain.terminal ? [chain.first, chain.terminal] : [chain.first]
  }

  claim(binding: Proposal, nonce: string, grantDigest: string) {
    return this.transaction(() => {
      const current = this.chain(binding.operationKey)
      if (current) {
        if (current.grantDigest !== grantDigest || digestOf(binding) !== digestOf(current.binding)) throw Error('CONFLICT')
        return undefined
      }
      const inserted = this.db.prepare(
        "INSERT INTO claims(operation,nonce,grant_digest,binding,first) VALUES (?,?,?,?,'')"
      ).run(binding.operationKey, nonce, grantDigest, canonicalJson(binding))
      const first = seal('receipt', {
        keyId: keyId(createPublicKey(this.key)), binding, grantDigest, fence: Number(inserted.lastInsertRowid),
        sequence: 1, previous: null, at: Date.now(), runId: null, attempt: 1, outcome: 'dispatching',
        outputDigest: null, usage: 'unknown', workflowReceipts: []
      } satisfies Receipt, this.key)
      this.db.prepare('UPDATE claims SET first = ? WHERE fence = ?').run(canonicalJson(first), first.body.fence)
      return first.body.fence
    })
  }

  linkRun(operation: string, fence: number, runId: string) {
    this.transaction(() => {
      const chain = this.chain(operation)
      if (!chain || chain.first.body.fence !== fence || chain.terminal) throw Error('STALE_FENCE')
      this.db.prepare('INSERT INTO run_links VALUES (?, ?)').run(fence, runId)
    })
  }

  finish(operation: string, fence: number, completion?: Completion) {
    this.transaction(() => {
      const chain = this.chain(operation)
      if (!chain || chain.first.body.fence !== fence || chain.terminal) throw Error('STALE_FENCE')
      const linked = this.db.prepare('SELECT run_id FROM run_links WHERE fence = ?').get(fence)
      const runId = linked ? String(linked.run_id) : null
      if (completion && completion.runId !== runId) throw Error('RUN_CORRELATION')
      const terminal: Envelope<Receipt> = seal('receipt', {
        ...chain.first.body, sequence: 2, previous: digestOf(chain.first),
        at: Math.max(Date.now(), chain.first.body.at),
        outcome: completion ? 'review_candidate' : 'unknown',
        runId,
        outputDigest: completion ? digestOf(completion.outputs) : null,
        workflowReceipts: completion ? receiptDigests(completion.workflowRecords) : []
      }, this.key)
      verifyReceipt(terminal, createPublicKey(this.key), chain.binding, chain.grantDigest, chain.first)
      if (completion) {
        const evidence = canonicalJson(completion)
        if (Buffer.byteLength(evidence) > 1024 * 1024) throw Error('JOURNAL_EVIDENCE_LIMIT')
        this.db.prepare('INSERT INTO candidate_evidence VALUES (?, ?)').run(fence, evidence)
      }
      this.db.prepare('UPDATE claims SET terminal = ? WHERE fence = ?').run(canonicalJson(terminal), fence)
    })
  }

  // Called only under the worker's exclusive process lock.
  reconcile() {
    for (const row of this.db.prepare('SELECT operation, fence FROM claims WHERE terminal IS NULL').all()) {
      this.finish(String(row.operation), Number(row.fence))
    }
  }

  close() { this.db.close() }
}
