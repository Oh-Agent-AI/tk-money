/**
 * Host-side verification of structured `verification-evidence/v1` manifests
 * referenced by D5 `review_evidence` assets when `reviewTarget.featureMap` is
 * explicitly opted in (Work Package A · P0 fail-closed hardening).
 *
 * Guarantees:
 * - Fail-closed: for `runner === 'playwright_loopback'` PASS verdicts/checks,
 *   ONLY accepts evidence backed by a host-persisted execution receipt in
 *   SQLite `audit_logs` (`actor=host_verification_runner`,
 *   `action=verification.host_runner_receipt`) issued by the controlled host
 *   Playwright runner — never trusts model-authored JSON, self-reported
 *   assertions, or any `hostVerified` flag.
 * - Rejects `synthetic_fixture` receipts from masquerading as actual
 *   `app_candidate` PASS verification.
 * - Requires the host provisioning reservation bound to the candidate artifact
 *   bundle. Application receipts carry no inferred Git commit.
 * - Every referenced screenshot / DOM snapshot / assertion log is confined under
 *   the evidence asset's directory (no traversal/symlink escape), non-empty,
 *   sanitized, and matches both the manifest SHA-256 and the host receipt SHA-256.
 * - Strictly checks checkId, step count, assertions, and required evidence kinds
 *   against the pinned Feature Map definition and host receipt.
 */

import { isDeepStrictEqual } from 'node:util'
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import {
  checkRequiresStructuredEvidence,
  FEATURE_MAP_HASH_REGEX,
  type FeatureMapCheck
} from '../../shared/feature-map'
import type {
  ReviewFeatureMapBinding,
  ReviewReportPayload
} from '../../shared/review-quality'
import {
  containsProhibitedCredentialLeak,
  HOST_VERIFICATION_RECEIPT_SCHEMA,
  isLoopbackVerificationOrigin,
  VERIFICATION_EVIDENCE_SCHEMA,
  type HostVerificationRunnerReceipt,
  type VerificationEvidenceArtifact,
  type VerificationEvidenceManifest
} from '../../shared/verification-evidence'
import type { Asset } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { fileSha256Sync } from '../acceptance/content-acceptance'
import { findHostVerificationRunnerReceipt } from './host-runner-receipt'

const MAX_MANIFEST_BYTES = 1024 * 1024
const MAX_TEXT_ARTIFACT_SCAN_BYTES = 512 * 1024

function comparablePath(value: string): string {
  const normalized = resolve(value)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function pathWithinRealRoot(root: string, candidate: string): boolean {
  const r = comparablePath(root)
  const c = comparablePath(candidate)
  if (r === c) return true
  const rel = relative(r, c)
  if (!rel || rel === '.') return true
  if (isAbsolute(rel)) return false
  return rel !== '..' && !rel.startsWith('..' + sep) && !rel.startsWith('../')
}

function isSafeRelativeEvidencePath(relPath: string): boolean {
  const trimmed = relPath.trim()
  if (!trimmed || trimmed.length > 256) return false
  if (trimmed.includes('\0') || trimmed.includes('\\') || trimmed.startsWith('/') || /^[a-zA-Z]:/.test(trimmed)) {
    return false
  }
  const segments = trimmed.split('/')
  return segments.every((segment) => Boolean(segment) && segment !== '.' && segment !== '..')
}

function normalizeCommitSha(value: string | null | undefined): string | null {
  if (value == null) return null
  const trimmed = String(value).trim().toLowerCase()
  return trimmed.length > 0 ? trimmed : null
}

function parseManifestFromEvidenceAsset(evidenceAsset: Asset): VerificationEvidenceManifest | null {
  let size: number
  try {
    size = statSync(evidenceAsset.filePath).size
  } catch {
    throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：质检证据 ${evidenceAsset.id} 不可读取`)
  }
  if (size <= 0) {
    throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：质检证据 ${evidenceAsset.id} 为空文件`)
  }
  if (size > MAX_MANIFEST_BYTES) {
    throw new Error(`REVIEW_REPORT_EVIDENCE_TOO_LARGE：质检证据 ${evidenceAsset.id} 超过 ${MAX_MANIFEST_BYTES} 字节上限`)
  }
  const raw = readFileSync(evidenceAsset.filePath, 'utf8')
  if (containsProhibitedCredentialLeak(raw)) {
    throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：质检证据 ${evidenceAsset.id} 包含未脱敏凭据或 Cookie，拒绝登记`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  if (record.schema !== VERIFICATION_EVIDENCE_SCHEMA) return null
  return parsed as VerificationEvidenceManifest
}

function verifyEvidenceArtifactFile(
  evidenceRootDir: string,
  artifact: VerificationEvidenceArtifact
): void {
  if (!artifact || typeof artifact !== 'object') {
    throw new Error('REVIEW_REPORT_EVIDENCE_INVALID：证据清单包含非法产物项')
  }
  if (!artifact.id?.trim() || !artifact.kind?.trim() || !isSafeRelativeEvidencePath(artifact.relativePath)) {
    throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：证据产物路径不合法或存在越界：${String(artifact.relativePath ?? '')}`)
  }
  if (!FEATURE_MAP_HASH_REGEX.test(String(artifact.sha256 ?? ''))) {
    throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：证据产物 ${artifact.id} 缺少合法 64 位 SHA-256 摘要`)
  }
  if (typeof artifact.bytes !== 'number' || !Number.isInteger(artifact.bytes) || artifact.bytes <= 0) {
    throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：证据产物 ${artifact.id} 大小非法（不可为空）`)
  }
  if (artifact.sanitized !== true) {
    throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：证据产物 ${artifact.id} 未标记脱敏（sanitized=true）`)
  }

  let realRoot: string
  try {
    realRoot = realpathSync.native(evidenceRootDir)
  } catch {
    throw new Error('REVIEW_REPORT_EVIDENCE_INVALID：无法解析证据根目录')
  }
  const fullPath = resolve(realRoot, artifact.relativePath)
  if (!pathWithinRealRoot(realRoot, fullPath)) {
    throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：证据产物 ${artifact.relativePath} 越出证据目录`)
  }
  let lstat
  try {
    lstat = lstatSync(fullPath)
  } catch {
    throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：证据产物文件缺失：${artifact.relativePath}`)
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：证据产物 ${artifact.relativePath} 必须是普通文件且禁止符号链接`)
  }
  let realFile: string
  try {
    realFile = realpathSync.native(fullPath)
  } catch {
    throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：无法解析证据产物真实路径：${artifact.relativePath}`)
  }
  if (!pathWithinRealRoot(realRoot, realFile)) {
    throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：证据产物 ${artifact.relativePath} 真实路径越出证据目录`)
  }
  if (lstat.size <= 0 || lstat.size !== artifact.bytes) {
    throw new Error(
      `REVIEW_REPORT_EVIDENCE_INVALID：证据产物 ${artifact.relativePath} 大小不符（登记 ${artifact.bytes}，实际 ${lstat.size}）`
    )
  }
  const actualSha = fileSha256Sync(realFile)
  if (actualSha !== artifact.sha256.trim().toLowerCase()) {
    throw new Error(
      `REVIEW_REPORT_EVIDENCE_INVALID：证据产物 ${artifact.relativePath} 文件哈希不符（登记 ${artifact.sha256}，实际 ${actualSha}）`
    )
  }
  const isTextArtifact =
    artifact.mimeType.startsWith('text/') ||
    artifact.mimeType === 'application/json' ||
    artifact.kind === 'dom_snapshot' ||
    artifact.kind === 'assertion_log' ||
    artifact.kind === 'network_summary' ||
    artifact.kind === 'observation_note'
  if (isTextArtifact && lstat.size <= MAX_TEXT_ARTIFACT_SCAN_BYTES) {
    const content = readFileSync(realFile, 'utf8')
    if (containsProhibitedCredentialLeak(content)) {
      throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：证据产物 ${artifact.relativePath} 包含未脱敏 Cookie/凭据`)
    }
  }
}

function verifyPlaywrightHostReceipt(input: {
  receipt: HostVerificationRunnerReceipt
  store: AdeStore
  projectId: string
  reviewTaskId: string
  runId: string
  reviewerSessionId: string | null
  binding: ReviewFeatureMapBinding
  candidateRef: string
  candidateArtifactsSha256: string
  spec: FeatureMapCheck
  manifest: VerificationEvidenceManifest
  evidenceAsset: Asset
  reportCommitSha: string | null
}): void {
  const {
    receipt,
    projectId,
    reviewTaskId,
    runId,
    reviewerSessionId,
    binding,
    candidateRef,
    candidateArtifactsSha256,
    spec,
    manifest,
    evidenceAsset,
    reportCommitSha
  } = input

  if (receipt.schema !== HOST_VERIFICATION_RECEIPT_SCHEMA) {
    throw new Error('REVIEW_REPORT_EVIDENCE_INVALID：宿主验证回执 schema 非法')
  }
  if (receipt.targetKind !== 'app_candidate') {
    throw new Error(
      `REVIEW_REPORT_EVIDENCE_INVALID：检查项 ${spec.id} 的宿主回执类型为 ${receipt.targetKind}，禁止用合成夹具（synthetic_fixture）证据冒充实际 app candidate 的 PASS 验收`
    )
  }
  if (receipt.projectId !== projectId || receipt.reviewTaskId !== reviewTaskId || receipt.runId !== runId) {
    throw new Error(
      `REVIEW_REPORT_EVIDENCE_INVALID：宿主验证回执归属（project/task/run）与当前质检运行不一致`
    )
  }
  if (reviewerSessionId && receipt.reviewerSessionId && receipt.reviewerSessionId !== reviewerSessionId) {
    throw new Error(
      'REVIEW_REPORT_EVIDENCE_INVALID：宿主验证回执绑定的 reviewerSessionId 与当前质检会话不一致'
    )
  }
  if (receipt.candidateRef !== candidateRef) {
    throw new Error(
      `REVIEW_TARGET_STALE：宿主验证回执的候选引用（${receipt.candidateRef}）与当前候选（${candidateRef}）不一致`
    )
  }
  if (!candidateArtifactsSha256 || receipt.candidateArtifactsSha256 !== candidateArtifactsSha256) {
    throw new Error(
      'REVIEW_TARGET_STALE：宿主验证回执的候选产物内容摘要（candidateArtifactsSha256）与当前候选不一致'
    )
  }
  if (
    receipt.checkDefinitionId !== binding.mapId ||
    receipt.checkDefinitionVersion !== binding.version ||
    receipt.checkDefinitionHash.trim().toLowerCase() !== binding.definitionHash.trim().toLowerCase()
  ) {
    throw new Error(
      'REVIEW_TARGET_STALE：宿主验证回执的功能映射 ID/版本/哈希与当前绑定定义不一致'
    )
  }
  if (receipt.manifestArtifactId !== evidenceAsset.id) {
    throw new Error('REVIEW_REPORT_EVIDENCE_INVALID：宿主验证回执与当前证据清单 Artifact ID 不一致')
  }
  const actualManifestSha = fileSha256Sync(evidenceAsset.filePath)
  if (
    receipt.manifestSha256.trim().toLowerCase() !== evidenceAsset.sha256.trim().toLowerCase() ||
    receipt.manifestSha256.trim().toLowerCase() !== actualManifestSha
  ) {
    throw new Error('REVIEW_REPORT_EVIDENCE_INVALID：证据清单哈希与宿主验证回执登记值不一致')
  }

  if (!receipt.candidateProvisioningId?.trim() || reportCommitSha !== null ||
      manifest.commitSha !== null || receipt.commitSha !== null) {
    throw new Error('REVIEW_REPORT_EVIDENCE_INVALID：缺少运行候选的宿主供给凭证或包含未经证明的 commitSha')
  }

  // Environment verification against host receipt
  const rEnv = receipt.environment
  const mEnv = manifest.environment
  if (
    rEnv.ok !== true ||
    rEnv.runner !== 'playwright_loopback' ||
    rEnv.browserAvailable !== true ||
    !rEnv.browserName?.trim() ||
    !rEnv.browserVersion?.trim() ||
    rEnv.loopbackOnly !== true ||
    rEnv.cookiesCleared !== true ||
    !rEnv.allowedOrigin ||
    !isLoopbackVerificationOrigin(rEnv.allowedOrigin)
  ) {
    throw new Error(
      `REVIEW_REPORT_EVIDENCE_INVALID：宿主验证回执环境未满足真实 loopback Playwright 执行条件，检查项 ${spec.id} 禁止 PASS`
    )
  }
  if (
    mEnv.ok !== rEnv.ok ||
    mEnv.runner !== rEnv.runner ||
    mEnv.browserAvailable !== rEnv.browserAvailable ||
    mEnv.browserName !== rEnv.browserName ||
    mEnv.browserVersion !== rEnv.browserVersion ||
    mEnv.loopbackOnly !== rEnv.loopbackOnly ||
    mEnv.allowedOrigin !== rEnv.allowedOrigin ||
    mEnv.cookiesCleared !== rEnv.cookiesCleared
  ) {
    throw new Error(
      `REVIEW_REPORT_EVIDENCE_INVALID：证据清单环境字段与宿主验证回执不一致，检查项 ${spec.id} 禁止 PASS`
    )
  }

  // Strict per-check alignment between FeatureMapCheck spec, host receipt, and manifest
  if (!receipt.checkIds.includes(spec.id)) {
    throw new Error(
      `REVIEW_REPORT_EVIDENCE_INVALID：宿主验证回执未包含检查项 ${spec.id}`
    )
  }
  const receiptCheck = receipt.checks.find((item) => item.checkId === spec.id)
  const manifestCheck = manifest.checks.find((item) => item.checkId === spec.id)
  if (!receiptCheck || receiptCheck.status !== 'pass' || receiptCheck.runner !== 'playwright_loopback') {
    throw new Error(
      `REVIEW_REPORT_EVIDENCE_INVALID：宿主验证回执中检查项 ${spec.id} 未记录真实 playwright_loopback 通过状态`
    )
  }
  if (!manifestCheck || manifestCheck.status !== 'pass') {
    throw new Error(
      `REVIEW_REPORT_EVIDENCE_INVALID：证据清单中检查项 ${spec.id} 未记录通过状态`
    )
  }
  if (receiptCheck.stepsExecuted !== spec.steps.length || manifestCheck.stepsExecuted !== receiptCheck.stepsExecuted) {
    throw new Error(
      `REVIEW_REPORT_EVIDENCE_INVALID：检查项 ${spec.id} 实际执行步数（回执=${receiptCheck.stepsExecuted}，清单=${manifestCheck.stepsExecuted}）与功能映射声明（${spec.steps.length}）不一致`
    )
  }
  if (
    !Array.isArray(receiptCheck.assertions) ||
    receiptCheck.assertions.length === 0 ||
    receiptCheck.assertions.length !== spec.assertions.length ||
    receiptCheck.assertions.some((a) => a.passed !== true)
  ) {
    throw new Error(
      `REVIEW_REPORT_EVIDENCE_INVALID：宿主验证回执中检查项 ${spec.id} 断言数量或结果与功能映射定义不匹配`
    )
  }
  if (
    !Array.isArray(manifestCheck.assertions) ||
    manifestCheck.assertions.length !== receiptCheck.assertions.length
  ) {
    throw new Error(
      `REVIEW_REPORT_EVIDENCE_INVALID：证据清单中检查项 ${spec.id} 断言数量与宿主验证回执不一致`
    )
  }
  for (let i = 0; i < spec.assertions.length; i += 1) {
    const specAssertion = spec.assertions[i]!
    const receiptAssertion = receiptCheck.assertions[i]!
    const manifestAssertion = manifestCheck.assertions[i]!
    if (
      receiptAssertion.kind !== specAssertion.kind ||
      receiptAssertion.description !== specAssertion.description ||
      receiptAssertion.passed !== true ||
      manifestAssertion.kind !== receiptAssertion.kind ||
      manifestAssertion.description !== receiptAssertion.description ||
      manifestAssertion.passed !== true
    ) {
      throw new Error(
        `REVIEW_REPORT_EVIDENCE_INVALID：检查项 ${spec.id} 第 ${i + 1} 条断言（${specAssertion.kind}）与宿主回执或功能映射不一致`
      )
    }
  }

  // Strict artifact hash & kind alignment between host receipt, manifest, and spec requirements
  const manifestArtifactById = new Map(manifest.artifacts.map((art) => [art.id, art]))
  const receiptArtifactById = new Map(receipt.artifacts.map((art) => [art.id, art]))
  const verifiedCheckArtifacts: VerificationEvidenceArtifact[] = []
  for (const artId of receiptCheck.artifactIds) {
    const receiptArt = receiptArtifactById.get(artId)
    const manifestArt = manifestArtifactById.get(artId)
    if (!receiptArt || !manifestArt) {
      throw new Error(
        `REVIEW_REPORT_EVIDENCE_INVALID：检查项 ${spec.id} 引用的证据产物 ${artId} 在宿主回执或证据清单中缺失`
      )
    }
    if (
      receiptArt.kind !== manifestArt.kind ||
      receiptArt.relativePath !== manifestArt.relativePath ||
      receiptArt.sha256.trim().toLowerCase() !== manifestArt.sha256.trim().toLowerCase() ||
      receiptArt.bytes !== manifestArt.bytes ||
      receiptArt.sanitized !== true ||
      manifestArt.sanitized !== true
    ) {
      throw new Error(
        `REVIEW_REPORT_EVIDENCE_INVALID：检查项 ${spec.id} 证据产物 ${artId} 的类型/路径/大小/哈希与宿主回执不一致`
      )
    }
    verifiedCheckArtifacts.push(receiptArt)
  }
  for (const req of spec.evidenceRequirements) {
    if (!req.required || req.kind === 'evidence_manifest') continue
    if (!verifiedCheckArtifacts.some((art) => art.kind === req.kind)) {
      throw new Error(
        `REVIEW_REPORT_EVIDENCE_INVALID：检查项 ${spec.id} 缺少宿主回执核验通过的 ${req.kind} 证据文件`
      )
    }
  }
}

export interface VerifyFeatureMapReportInput {
  store: AdeStore
  projectId: string
  reviewTaskId: string
  runId: string
  reviewerSessionId?: string | null
  payload: ReviewReportPayload
  binding: ReviewFeatureMapBinding
  matchedChecks: readonly FeatureMapCheck[]
  candidateRef: string
  candidateArtifactsSha256: string
  evidenceAssetsByRef: ReadonlyMap<string, Asset>
  staticCandidate?: {
    instanceId: string; targetTaskId: string; targetRunId: string | null
    artifactId: string; versionNo: number; sha256: string; report: Asset
  }
}

/**
 * Validates all opt-in Project Feature Map invariants on a review-report/v1
 * payload and its referenced `review_evidence` asset(s).
 * Called at BOTH report registration and final signoff.
 */
export function verifyFeatureMapReviewReport(input: VerifyFeatureMapReportInput): void {
  const {
    store,
    projectId,
    reviewTaskId,
    runId,
    reviewerSessionId = null,
    payload,
    binding,
    matchedChecks,
    candidateRef,
    candidateArtifactsSha256,
    evidenceAssetsByRef
  } = input

  // 1. Report must explicitly bind the exact checkDefinitionId, version, hash, and candidateRef.
  const def = payload.definitionBinding
  if (!def || typeof def !== 'object') {
    throw new Error(
      'REVIEW_REPORT_INVALID：绑定 Project Feature Map 时，review_report 必须携带 definitionBinding（定义 ID/版本/哈希与候选引用）'
    )
  }
  if (def.checkDefinitionId !== binding.mapId) {
    throw new Error(
      `REVIEW_TARGET_STALE：报告定义 ID（${def.checkDefinitionId}）与绑定映射（${binding.mapId}）不一致`
    )
  }
  if (def.checkDefinitionVersion !== binding.version) {
    throw new Error(
      `REVIEW_TARGET_STALE：报告映射版本（${def.checkDefinitionVersion}）与绑定版本（${binding.version}）不一致，旧映射报告不可复用`
    )
  }
  if (String(def.checkDefinitionHash ?? '').trim().toLowerCase() !== binding.definitionHash.trim().toLowerCase()) {
    throw new Error(
      'REVIEW_TARGET_STALE：报告映射哈希与当前绑定定义哈希不一致，旧映射报告不可复用'
    )
  }
  if (!def.candidateRef || def.candidateRef !== candidateRef) {
    throw new Error(
      `REVIEW_TARGET_STALE：报告候选引用（${def.candidateRef ?? '缺失'}）与当前候选（${candidateRef}）不一致`
    )
  }

  // 2. Environment truthfulness gate: never allow pass when environment or browser is unavailable.
  const hasPassCheck = payload.checks.some((check) => check.result === 'pass')
  if (payload.environment) {
    if (payload.environment.ok === false && (payload.verdict === 'pass' || hasPassCheck)) {
      throw new Error(
        'REVIEW_REPORT_CONTRADICTORY：验证环境未满足（environment.ok=false），禁止报告 pass；请返回 inconclusive 或 changes_required'
      )
    }
    if (payload.environment.browserAvailable === false && (payload.verdict === 'pass' || hasPassCheck)) {
      throw new Error(
        'REVIEW_REPORT_CONTRADICTORY：缺少真实浏览器（browserAvailable=false），禁止伪造 pass；请返回 inconclusive'
      )
    }
  }

  const checkSpecById = new Map(matchedChecks.map((check) => [check.id, check]))
  const structuredRequiredChecks = matchedChecks.filter(checkRequiresStructuredEvidence)
  const anyPlaywrightCheck = matchedChecks.some((check) => check.runner === 'playwright_loopback')

  // Inspect all referenced evidence assets for structured verification-evidence/v1 manifests.
  const manifestsByRef = new Map<string, { manifest: VerificationEvidenceManifest; asset: Asset }>()
  for (const [ref, asset] of evidenceAssetsByRef.entries()) {
    const manifest = parseManifestFromEvidenceAsset(asset)
    if (manifest) {
      manifestsByRef.set(ref, { manifest, asset })
    }
  }

  // If a manifest is present, always verify its definition/candidate bindings and artifact hashes.
  for (const { manifest, asset } of manifestsByRef.values()) {
    if (
      manifest.checkDefinitionId !== binding.mapId ||
      manifest.checkDefinitionVersion !== binding.version ||
      String(manifest.checkDefinitionHash ?? '').trim().toLowerCase() !== binding.definitionHash.trim().toLowerCase()
    ) {
      throw new Error('REVIEW_TARGET_STALE：验证证据清单的功能映射 ID/版本/哈希与当前绑定定义不一致')
    }
    if (manifest.candidateRef !== candidateRef) {
      throw new Error('REVIEW_TARGET_STALE：验证证据清单的候选引用与当前候选不一致')
    }
    if (manifest.sanitized !== true) {
      throw new Error('REVIEW_REPORT_EVIDENCE_INVALID：验证证据清单未通过脱敏标记校验（sanitized 必须为 true）')
    }
    if (!manifest.environment || typeof manifest.environment !== 'object') {
      throw new Error('REVIEW_REPORT_EVIDENCE_INVALID：验证证据清单缺少 environment 字段')
    }
    if (!Array.isArray(manifest.checks) || !Array.isArray(manifest.artifacts)) {
      throw new Error('REVIEW_REPORT_EVIDENCE_INVALID：验证证据清单缺少 checks 或 artifacts 数组')
    }
    const evidenceDir = dirname(asset.filePath)
    for (const artifact of manifest.artifacts) {
      verifyEvidenceArtifactFile(evidenceDir, artifact)
    }
  }

  // 3. Enforce structured real evidence, environment, and unforgeable host runner receipt when passing.
  if (payload.verdict === 'pass' || hasPassCheck) {
    if (anyPlaywrightCheck) {
      if (!payload.environment || payload.environment.ok !== true || payload.environment.browserAvailable !== true) {
        throw new Error(
          'REVIEW_REPORT_CONTRADICTORY：Playwright 浏览器验证项通过时必须具备真实的 environment.ok=true 与 browserAvailable=true'
        )
      }
      if (payload.environment.loopbackOnly !== true) {
        throw new Error(
          'REVIEW_REPORT_CONTRADICTORY：Playwright 验证必须声明 loopbackOnly=true 隔离环境'
        )
      }
    }

    const reportCommitSha = normalizeCommitSha(def.commitSha)

    for (const check of payload.checks) {
      if (check.result !== 'pass') continue
      const spec = checkSpecById.get(check.id)
      if (!spec) continue
      const needsStructured = checkRequiresStructuredEvidence(spec)
      if (!needsStructured && manifestsByRef.size === 0) {
        // Non-browser / observation-only feature map check: ensure referenced evidence is non-empty text
        const hasRealObservation = check.evidenceRefs.some((ref) => {
          const asset = evidenceAssetsByRef.get(ref)
          if (!asset) return false
          try {
            const text = readFileSync(asset.filePath, 'utf8').trim()
            return text.length > 0 && !containsProhibitedCredentialLeak(text)
          } catch {
            return false
          }
        })
        if (!hasRealObservation) {
          throw new Error(`REVIEW_REPORT_EVIDENCE_INVALID：检查项 ${check.id} 缺少真实非空观察证据，不可 pass`)
        }
        continue
      }

      // Structured / browser-backed check MUST have a verified verification-evidence/v1 manifest!
      const matchedEntry = check.evidenceRefs
        .map((ref) => manifestsByRef.get(ref))
        .find((item): item is { manifest: VerificationEvidenceManifest; asset: Asset } => Boolean(item))
      if (!matchedEntry) {
        throw new Error(
          `REVIEW_REPORT_EVIDENCE_INVALID：检查项 ${check.id} 要求结构化验证证据清单（${VERIFICATION_EVIDENCE_SCHEMA}），无证据不可 pass`
        )
      }
      const { manifest, asset: evidenceAsset } = matchedEntry
      if (manifest.environment.ok !== true) {
        throw new Error(
          `REVIEW_REPORT_CONTRADICTORY：证据清单环境未就绪（${manifest.environment.reason ?? 'environment.ok=false'}），检查项 ${check.id} 不可 pass`
        )
      }
      if (spec.runner === 'playwright_loopback') {
        if (
          manifest.environment.browserAvailable !== true ||
          !manifest.environment.browserName?.trim() ||
          !manifest.environment.browserVersion?.trim()
        ) {
          throw new Error(
            `REVIEW_REPORT_EVIDENCE_INVALID：检查项 ${check.id} 缺少真实 Playwright 浏览器版本信息，不可伪造 pass`
          )
        }
        if (manifest.environment.loopbackOnly !== true || manifest.environment.cookiesCleared !== true) {
          throw new Error(
            `REVIEW_REPORT_EVIDENCE_INVALID：检查项 ${check.id} 缺少 loopback 隔离与 Cookie 清理证明，不可 pass`
          )
        }

        // FAIL CLOSED: require unforgeable host-persisted runner receipt in SQLite audit_logs.
        const receipt = findHostVerificationRunnerReceipt(store, {
          projectId,
          reviewTaskId,
          runId,
          manifestArtifactId: evidenceAsset.id
        })
        if (!receipt) {
          throw new Error(
            `REVIEW_REPORT_EVIDENCE_INVALID：检查项 ${check.id} 缺少受控宿主真实 Playwright Runner 登记回执（拒绝 Agent 自造证据通过），请返回 inconclusive 并保留测试待办`
          )
        }

        if (input.staticCandidate) {
          const c = input.staticCandidate
          const staticBinding = manifest.staticHostBinding
          if (!staticBinding || receipt.executionMode !== 'real_playwright' ||
              !isDeepStrictEqual(staticBinding, receipt.staticHostBinding) ||
              staticBinding.projectId !== projectId || staticBinding.reviewTaskId !== reviewTaskId ||
              staticBinding.runId !== runId || staticBinding.instanceId !== c.instanceId ||
              staticBinding.targetTaskId !== c.targetTaskId || staticBinding.targetRunId !== c.targetRunId ||
              staticBinding.candidateArtifactId !== c.artifactId || staticBinding.candidateVersionNo !== c.versionNo ||
              staticBinding.candidateSha256 !== c.sha256 || staticBinding.candidateArtifactsSha256 !== candidateArtifactsSha256 ||
              staticBinding.provisioner !== 'single_html_artifact' || staticBinding.javascriptEnabled !== false ||
              staticBinding.provisioningId !== receipt.candidateProvisioningId ||
              staticBinding.origin !== receipt.environment.allowedOrigin ||
              !isDeepStrictEqual(receipt.outputBindings, {
                manifest: { artifactId: evidenceAsset.id, versionNo: evidenceAsset.versionNo, sha256: evidenceAsset.sha256 },
                report: { artifactId: c.report.id, versionNo: c.report.versionNo, sha256: c.report.sha256 }
              })) throw new Error('REVIEW_REPORT_EVIDENCE_INVALID：静态 Kit 需要精确候选输入、真实宿主供给、浏览器及报告/证据输出版本绑定')
        }
        verifyPlaywrightHostReceipt({
          receipt,
          store,
          projectId,
          reviewTaskId,
          runId,
          reviewerSessionId,
          binding,
          candidateRef,
          candidateArtifactsSha256,
          spec,
          manifest,
          evidenceAsset,
          reportCommitSha
        })
        continue
      }

      // Non-playwright structured check
      const checkObs = manifest.checks.find((item) => item.checkId === check.id)
      if (!checkObs || checkObs.status !== 'pass') {
        throw new Error(
          `REVIEW_REPORT_EVIDENCE_INVALID：证据清单中检查项 ${check.id} 未记录通过状态，不可 pass`
        )
      }
      if (!Array.isArray(checkObs.assertions) || checkObs.assertions.length === 0 || checkObs.assertions.some((a) => !a.passed)) {
        throw new Error(
          `REVIEW_REPORT_EVIDENCE_INVALID：证据清单中检查项 ${check.id} 缺少全部通过的真实断言记录，不可 pass`
        )
      }

      const artifactMap = new Map(manifest.artifacts.map((art) => [art.id, art]))
      const checkArtifacts = [
        ...checkObs.artifactIds.map((id) => artifactMap.get(id)).filter((a): a is VerificationEvidenceArtifact => Boolean(a)),
        ...manifest.artifacts.filter((art) => art.checkId === check.id)
      ]
      for (const req of spec.evidenceRequirements) {
        if (!req.required || req.kind === 'evidence_manifest') continue
        if (!checkArtifacts.some((art) => art.kind === req.kind)) {
          throw new Error(
            `REVIEW_REPORT_EVIDENCE_INVALID：检查项 ${check.id} 缺少必需的 ${req.kind} 证据文件，不可 pass`
          )
        }
      }
    }
  } else if (structuredRequiredChecks.length > 0 && manifestsByRef.size > 0) {
    // Non-pass verdicts (inconclusive / changes_required) are allowed without a PASS host receipt;
    // their manifest bindings & file hashes were already verified above.
  }
}
