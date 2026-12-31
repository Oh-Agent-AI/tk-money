/**
 * Host-only verification runner execution receipts and unforgeable in-process
 * runner seals (Work Package A · P0 fail-closed hardening).
 *
 * Security invariants:
 * - Receipts are persisted in SQLite `audit_logs` under actor
 *   `host_verification_runner` and action `verification.host_runner_receipt`.
 *   Ordinary Agent `deliver` tools (`agent_write_delivery` / asset creation)
 *   have no write path to this audit stream.
 * - `runPlaywrightFeatureVerification` seals its returned object in an
 *   in-process WeakMap so `registerFeatureVerificationReview` never trusts
 *   arbitrary caller-constructed JSON or `hostVerified` flags.
 * - Commit SHA is independently resolved from the project's `.git/HEAD`
 *   using `node:fs` without spawning external git binaries.
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  HOST_VERIFICATION_RECEIPT_ACTION,
  HOST_VERIFICATION_RECEIPT_ACTOR,
  HOST_VERIFICATION_RECEIPT_SCHEMA,
  type HostVerificationRunnerReceipt,
  type VerificationExecutionMode,
  type VerificationTargetKind
} from '../../shared/verification-evidence'
import type { AdeStore } from '../db/store'
import { newId, nowIso, type SqlRow } from '../db/store-shared'

export interface PlaywrightRunnerExecutionSeal {
  targetKind: VerificationTargetKind
  executionMode: VerificationExecutionMode
  allowedOrigin: string | null
  issuedAt: string
}

const runnerResultSeals = new WeakMap<object, PlaywrightRunnerExecutionSeal>()

/** Internal host-runner seal attached only by `runPlaywrightFeatureVerification`. */
export function sealPlaywrightVerificationResult(
  result: object,
  seal: PlaywrightRunnerExecutionSeal
): void {
  runnerResultSeals.set(result, { ...seal })
}

/** Reads the unforgeable in-process seal attached by `runPlaywrightFeatureVerification`. */
export function readPlaywrightVerificationSeal(
  result: object
): PlaywrightRunnerExecutionSeal | null {
  return runnerResultSeals.get(result) ?? null
}

/**
 * Safely resolves the current git HEAD commit SHA from `startDir` via `node:fs`
 * without invoking external `git` binaries. Returns `null` when `startDir` is
 * omitted or not inside a git repository.
 */
export function resolveExpectedProjectCommitSha(startDir?: string | null): string | null {
  const trimmed = typeof startDir === 'string' ? startDir.trim() : ''
  if (!trimmed) return null
  let cursor = resolve(trimmed)
  for (let depth = 0; depth < 8; depth += 1) {
    const dotGit = join(cursor, '.git')
    if (existsSync(dotGit)) {
      try {
        const st = statSync(dotGit)
        let gitDir = dotGit
        if (st.isFile()) {
          const pointer = readFileSync(dotGit, 'utf8').trim()
          const match = pointer.match(/^gitdir:\s*(.+)$/i)
          if (!match) return null
          gitDir = resolve(cursor, match[1]!.trim())
        }
        const headPath = join(gitDir, 'HEAD')
        if (!existsSync(headPath)) return null
        const head = readFileSync(headPath, 'utf8').trim()
        if (/^[a-f0-9]{40}$/i.test(head)) return head.toLowerCase()
        const refMatch = head.match(/^ref:\s*(.+)$/i)
        if (!refMatch) return null
        const refName = refMatch[1]!.trim()
        const refPath = join(gitDir, refName)
        if (existsSync(refPath)) {
          const sha = readFileSync(refPath, 'utf8').trim()
          if (/^[a-f0-9]{40}$/i.test(sha)) return sha.toLowerCase()
        }
        const packedRefsPath = join(gitDir, 'packed-refs')
        if (existsSync(packedRefsPath)) {
          const lines = readFileSync(packedRefsPath, 'utf8').split(/\r?\n/)
          for (const line of lines) {
            if (!line || line.startsWith('#') || line.startsWith('^')) continue
            const [sha, ref] = line.trim().split(/\s+/)
            if (ref === refName && sha && /^[a-f0-9]{40}$/i.test(sha)) {
              return sha.toLowerCase()
            }
          }
        }
      } catch {
        return null
      }
      return null
    }
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return null
}

export type RecordHostVerificationReceiptInput = Omit<
  HostVerificationRunnerReceipt,
  'schema' | 'receiptId' | 'issuedAt'
>

/**
 * Persists an unforgeable host verification runner receipt into SQLite
 * `audit_logs` via `store.recordActivity`.
 */
export function recordHostVerificationRunnerReceipt(
  store: AdeStore,
  input: RecordHostVerificationReceiptInput
): HostVerificationRunnerReceipt {
  const receipt: HostVerificationRunnerReceipt = {
    schema: HOST_VERIFICATION_RECEIPT_SCHEMA,
    receiptId: newId('vrcpt'),
    issuedAt: nowIso(),
    ...input
  }

  store.recordActivity({
    projectId: receipt.projectId,
    taskId: receipt.reviewTaskId,
    actor: HOST_VERIFICATION_RECEIPT_ACTOR,
    action: HOST_VERIFICATION_RECEIPT_ACTION,
    eventType: 'verification_runner_receipt',
    decision: 'allowed',
    reason: `宿主 ${receipt.runner} 验证回执（target=${receipt.targetKind}，mode=${receipt.executionMode}，manifest=${receipt.manifestArtifactId}）`,
    after: receipt
  })

  return receipt
}

/**
 * Looks up the latest host-persisted verification runner receipt in SQLite
 * `audit_logs` bound to `(projectId, reviewTaskId, runId, manifestArtifactId)`.
 */
export function findHostVerificationRunnerReceipt(
  store: AdeStore,
  filter: {
    projectId: string
    reviewTaskId: string
    runId: string
    manifestArtifactId: string
  }
): HostVerificationRunnerReceipt | null {
  const rows = store.db
    .prepare(
      `SELECT after_json FROM audit_logs
       WHERE project_id = ? AND task_id = ? AND actor = ? AND action = ? AND decision = 'allowed'
       ORDER BY rowid DESC`
    )
    .all(
      filter.projectId,
      filter.reviewTaskId,
      HOST_VERIFICATION_RECEIPT_ACTOR,
      HOST_VERIFICATION_RECEIPT_ACTION
    ) as SqlRow[]

  for (const row of rows) {
    if (typeof row.after_json !== 'string' || !row.after_json.trim()) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(row.after_json) as unknown
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const receipt = parsed as Partial<HostVerificationRunnerReceipt>
    if (
      receipt.schema === HOST_VERIFICATION_RECEIPT_SCHEMA &&
      receipt.projectId === filter.projectId &&
      receipt.reviewTaskId === filter.reviewTaskId &&
      receipt.runId === filter.runId &&
      receipt.manifestArtifactId === filter.manifestArtifactId
    ) {
      return receipt as HostVerificationRunnerReceipt
    }
  }
  return null
}
