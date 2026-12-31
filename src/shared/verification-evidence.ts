/**
 * Structured Verification Evidence Manifest — shared contracts and sanitization
 * helpers (Work Package A).
 *
 * Pure module (no Node built-ins, no Zod) so shared/renderer/utility can all
 * import types and redaction rules cleanly.
 */

import type { FeatureMapEvidenceKind, FeatureMapRunnerKind } from './feature-map'

export const VERIFICATION_EVIDENCE_SCHEMA = 'verification-evidence/v1' as const
export const HOST_VERIFICATION_RECEIPT_SCHEMA = 'host-verification-receipt/v1' as const
export const HOST_VERIFICATION_RECEIPT_ACTION = 'verification.host_runner_receipt' as const
export const HOST_VERIFICATION_RECEIPT_ACTOR = 'host_verification_runner' as const

export type VerificationTargetKind = 'app_candidate' | 'synthetic_fixture'
export type VerificationExecutionMode = 'real_playwright' | 'injected_launcher'

export interface VerificationEvidenceArtifact {
  id: string
  kind: FeatureMapEvidenceKind
  /** Relative POSIX path inside the evidence bundle directory (no '..' or absolute escape). */
  relativePath: string
  sha256: string
  bytes: number
  mimeType: string
  sanitized: boolean
  checkId?: string
  description?: string
}

export interface VerificationAssertionObservation {
  kind: string
  description: string
  passed: boolean
  expected?: string | number | boolean | null
  actual?: string | number | boolean | null
}

export interface VerificationCheckObservation {
  checkId: string
  status: 'pass' | 'fail' | 'inconclusive'
  runner: FeatureMapRunnerKind
  entryUrl: string
  finalUrl: string | null
  startedAt: string
  finishedAt: string
  durationMs: number
  stepsExecuted: number
  assertions: VerificationAssertionObservation[]
  artifactIds: string[]
  error?: string
}

export interface VerificationEvidenceEnvironment {
  ok: boolean
  runner: FeatureMapRunnerKind
  browserAvailable: boolean
  browserName: string | null
  browserVersion: string | null
  loopbackOnly: boolean
  allowedOrigin: string | null
  blockedExternalRequests: string[]
  cookiesCleared: boolean
  reason?: string
}

export interface StaticHtmlHostBinding {
  projectId: string
  reviewTaskId: string
  runId: string
  instanceId: string
  targetTaskId: string
  targetRunId: string | null
  candidateArtifactId: string
  candidateVersionNo: number
  candidateSha256: string
  candidateArtifactsSha256: string
  provisioningId: string
  provisioner: 'single_html_artifact'
  origin: string
  javascriptEnabled: false
}

export interface VerificationOutputBinding {
  artifactId: string
  versionNo: number
  sha256: string
}

export interface VerificationEvidenceManifest {
  schema: typeof VERIFICATION_EVIDENCE_SCHEMA
  generatedAt: string
  checkDefinitionId: string
  checkDefinitionVersion: string
  checkDefinitionHash: string
  sourcePath?: string
  candidateRef: string | null
  commitSha: string | null
  targetKind?: VerificationTargetKind
  staticHostBinding?: StaticHtmlHostBinding
  environment: VerificationEvidenceEnvironment
  checks: VerificationCheckObservation[]
  artifacts: VerificationEvidenceArtifact[]
  sanitized: boolean
}

/**
 * Host-persisted runner execution receipt stored in SQLite `audit_logs`
 * (cannot be forged via ordinary Agent `deliver` tools).
 */
export interface HostVerificationRunnerReceipt {
  schema: typeof HOST_VERIFICATION_RECEIPT_SCHEMA
  receiptId: string
  issuedAt: string
  projectId: string
  reviewTaskId: string
  runId: string
  reviewerSessionId: string | null
  candidateRef: string
  candidateArtifactsSha256: string
  /** Host reservation for the running artifact bundle, with no inferred Git revision. */
  candidateProvisioningId?: string
  staticHostBinding?: StaticHtmlHostBinding
  outputBindings?: { manifest: VerificationOutputBinding; report: VerificationOutputBinding }
  commitSha: string | null
  targetKind: VerificationTargetKind
  executionMode: VerificationExecutionMode
  runner: FeatureMapRunnerKind
  checkDefinitionId: string
  checkDefinitionVersion: string
  checkDefinitionHash: string
  checkIds: string[]
  manifestArtifactId: string
  manifestSha256: string
  environment: VerificationEvidenceEnvironment
  checks: VerificationCheckObservation[]
  artifacts: VerificationEvidenceArtifact[]
}

/** Strict loopback origin checker for controlled local synthetic test sites. */
export function isLoopbackVerificationOrigin(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:') return false
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host !== '127.0.0.1' && host !== '::1') return false
  const port = Number(parsed.port)
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

export function isSameLoopbackOrigin(requestUrl: string, allowedOrigin: string): boolean {
  if (!isLoopbackVerificationOrigin(allowedOrigin)) return false
  let parsed: URL
  try {
    parsed = new URL(requestUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:') return false
  return parsed.origin === allowedOrigin
}

const SENSITIVE_TEXT_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  // Bearer / Basic / API tokens
  { pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, replacement: '$1 [REDACTED]' },
  { pattern: /\b(sk|pk|ghp|gho|xoxb|xoxp|AIza)[A-Za-z0-9_-]{12,}/g, replacement: '[REDACTED_TOKEN]' },
  // Cookie / Set-Cookie headers or inline cookie dumps
  { pattern: /((?:set-)?cookie\s*[:=]\s*)[^\r\n;]{1,500}/gi, replacement: '$1[REDACTED_COOKIE]' },
  { pattern: /(authorization\s*[:=]\s*)[^\r\n]{1,500}/gi, replacement: '$1[REDACTED_AUTH]' },
  // Email addresses (PII)
  { pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replacement: '[REDACTED_EMAIL]' },
  // Phone-like sequences (10-15 digits with optional separators)
  { pattern: /(?<!\d)(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{3}\)?[\s.-]?)\d{3,4}[\s.-]?\d{4}(?!\d)/g, replacement: '[REDACTED_PHONE]' }
]

/** Redacts production cookies, auth headers, tokens, emails, and phone PII from evidence text. */
export function sanitizeEvidenceText(raw: string, maxChars = 64 * 1024): string {
  let clean = String(raw ?? '').replace(/\0/g, '')
  for (const { pattern, replacement } of SENSITIVE_TEXT_PATTERNS) {
    clean = clean.replace(pattern, replacement)
  }
  if (clean.length > maxChars) {
    return `${clean.slice(0, maxChars)}\n[TRUNCATED:${clean.length - maxChars}]`
  }
  return clean
}

export function sanitizeUrlForEvidence(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    parsed.username = ''
    parsed.password = ''
    if (parsed.search) {
      const sanitizedParams = new URLSearchParams()
      for (const [key, value] of parsed.searchParams.entries()) {
        if (/token|key|secret|auth|cookie|session|pass|email|phone/i.test(key)) {
          sanitizedParams.set(key, '[REDACTED]')
        } else {
          sanitizedParams.set(key, sanitizeEvidenceText(value, 256))
        }
      }
      parsed.search = sanitizedParams.toString()
    }
    return parsed.toString()
  } catch {
    return sanitizeEvidenceText(rawUrl, 512)
  }
}

/** Rejects raw unsanitized cookie/credential dumps in verified evidence manifests. */
export function containsProhibitedCredentialLeak(text: string): boolean {
  if (/set-cookie\s*:(?!\s*\[REDACTED)\s*\S/i.test(text)) return true
  if (/\bcookie\s*:(?!\s*\[REDACTED)\s*\S{4,}/i.test(text)) return true
  if (/authorization\s*:\s*bearer\s+(?!\s*\[REDACTED)[A-Za-z0-9._~+/=-]{8,}/i.test(text)) return true
  return false
}
