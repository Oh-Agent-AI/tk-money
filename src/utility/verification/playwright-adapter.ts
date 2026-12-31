/**
 * Real Playwright Verification Adapter + D5 Review Wiring (Work Package A).
 *
 * Security & correctness invariants:
 * - Reuses `playwright-core` (dynamic import so environments without browser
 *   binaries fail gracefully to `inconclusive`, NEVER fabricating `pass`).
 * - Enforces strict loopback-only origin isolation (`127.0.0.1` / `::1`) and
 *   aborts any non-same-origin/public network requests via Playwright route interception.
 * - Never executes arbitrary JS, shell commands, or `page.evaluate` from Map data:
 *   only executes a fixed whitelist of declarative Playwright locator actions & assertions.
 * - Creates a fresh ephemeral browser context with cleared cookies and no user
 *   profile; redacts sensitive patterns before saving any DOM snapshot / log / manifest.
 * - Captures real PNG screenshots, sanitized DOM snapshots, and structured assertion
 *   logs with on-disk SHA-256 hashes, candidateRef, and featureMap version + hash.
 *   Standalone diagnostics can also record a local Git HEAD.
 * - Wires directly into existing D5 `review_evidence`, `review_report` (`review-report/v1`),
 *   and `registerTaskReviewReport` while preserving existing independent reviewer
 *   and final Task/Approval signoff authority.
 */

import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  FEATURE_MAP_LIMITS,
  isSafeFeatureMapRoute,
  isSafeFeatureMapSelector,
  type FeatureMapAssertion,
  type FeatureMapCheck,
  type FeatureMapStep,
  type LoadedProjectFeatureMap
} from '../../shared/feature-map'
import {
  REVIEW_EVIDENCE_OUTPUT_KEY,
  REVIEW_REPORT_OUTPUT_KEY,
  REVIEW_REPORT_SCHEMA,
  type ReviewReportCheck,
  type ReviewReportPayload,
  type ReviewVerdict
} from '../../shared/review-quality'
import {
  containsProhibitedCredentialLeak,
  isLoopbackVerificationOrigin,
  isSameLoopbackOrigin,
  sanitizeEvidenceText,
  sanitizeUrlForEvidence,
  VERIFICATION_EVIDENCE_SCHEMA,
  type HostVerificationRunnerReceipt,
  type StaticHtmlHostBinding,
  type VerificationAssertionObservation,
  type VerificationCheckObservation,
  type VerificationEvidenceArtifact,
  type VerificationEvidenceEnvironment,
  type VerificationEvidenceManifest,
  type VerificationExecutionMode,
  type VerificationTargetKind
} from '../../shared/verification-evidence'
import type { Asset } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { withTransaction } from '../db/store-shared'
import {
  listTaskReviewInstances,
  registerTaskReviewReport,
  type TaskReviewInstance
} from '../db/task-quality'
import { fileSha256Sync } from '../acceptance/content-acceptance'
import {
  readPlaywrightVerificationSeal,
  recordHostVerificationRunnerReceipt,
  resolveExpectedProjectCommitSha,
  sealPlaywrightVerificationResult
} from './host-runner-receipt'
import { isKnownSyntheticSiteOrigin } from './synthetic-site'
import { readStaticCandidateEvidence, type StaticCandidateReservation } from './static-candidate-provisioner'

/** Minimal structural subset of Playwright APIs used by the adapter (enables clean testing & strict typing). */
export interface VerificationPlaywrightLocator {
  click(options?: { timeout?: number }): Promise<void>
  fill(value: string, options?: { timeout?: number }): Promise<void>
  selectOption(value: string, options?: { timeout?: number }): Promise<unknown>
  waitFor(options?: { state?: 'visible' | 'hidden'; timeout?: number }): Promise<void>
  isVisible(): Promise<boolean>
  innerText(options?: { timeout?: number }): Promise<string>
  inputValue(options?: { timeout?: number }): Promise<string>
  count(): Promise<number>
}

export interface VerificationPlaywrightPage {
  goto(url: string, options?: { waitUntil?: 'load' | 'domcontentloaded'; timeout?: number }): Promise<unknown>
  reload(options?: { waitUntil?: 'load' | 'domcontentloaded'; timeout?: number }): Promise<unknown>
  url(): string
  locator(selector: string): VerificationPlaywrightLocator
  screenshot(options: { path: string; fullPage?: boolean }): Promise<unknown>
  close(): Promise<void>
}

export interface VerificationPlaywrightRoute {
  request(): { url(): string; resourceType?(): string }
  continue(): Promise<void>
  abort(errorCode?: string): Promise<void>
}

export interface VerificationPlaywrightWebSocketRoute {
  url(): string
  close(options?: { code?: number; reason?: string }): Promise<void> | void
}

export interface VerificationPlaywrightContext {
  route(pattern: string, handler: (route: VerificationPlaywrightRoute) => Promise<void> | void): Promise<void>
  routeWebSocket?(
    pattern: string | RegExp,
    handler: (ws: VerificationPlaywrightWebSocketRoute) => Promise<void> | void
  ): Promise<void>
  clearCookies(): Promise<void>
  newPage(): Promise<VerificationPlaywrightPage>
  close(): Promise<void>
}

export interface VerificationPlaywrightBrowser {
  version(): string
  newContext(options?: {
    viewport?: { width: number; height: number }
    acceptDownloads?: boolean
    serviceWorkers?: 'allow' | 'block'
    javaScriptEnabled?: boolean
  }): Promise<VerificationPlaywrightContext>
  close(): Promise<void>
}

export interface PlaywrightBrowserLaunchResult {
  browser: VerificationPlaywrightBrowser
  browserName: string
  browserVersion: string
}

export type PlaywrightBrowserLauncher = (options: {
  executablePath?: string
  headless?: boolean
}) => Promise<PlaywrightBrowserLaunchResult>

export interface RunPlaywrightVerificationInput {
  featureMap: LoadedProjectFeatureMap
  /** Optional subset of checkIds to run (defaults to all checks in featureMap). */
  checkIds?: readonly string[]
  /** Controlled local loopback base URL (must be http://127.0.0.1:<port> or http://[::1]:<port>). */
  baseUrl: string
  /** Output directory where evidence artifacts, manifest, and report are written. */
  outputDir: string
  /** Candidate reference issued by D5 (rcand_...) when running against a task candidate. */
  candidateRef?: string | null
  /**
   * Explicit target kind. Defaults to `'synthetic_fixture'` (fail-closed) and is
   * forced to `'synthetic_fixture'` whenever `baseUrl` matches a known synthetic
   * fixture server so synthetic runs can never masquerade as `app_candidate` PASS.
   */
  targetKind?: VerificationTargetKind
  /** Forbidden caller self-report field; rejected at runtime. Commit SHA is always resolved from `repoRoot`/.git/HEAD. */
  commitSha?: string | null
  /** Optional repository directory used to safely read .git/HEAD. */
  repoRoot?: string | null
  /** Optional explicit Chromium executable path for playwright-core. */
  executablePath?: string
  /** Optional injectable browser launcher for deterministic tests; defaults to real playwright-core chromium. */
  browserLauncher?: PlaywrightBrowserLauncher
  /** Optional hook executed before each check (e.g. reset synthetic site state). */
  beforeEachCheck?: (check: FeatureMapCheck) => Promise<void> | void
  /** Host execution fence. Checked before launch and before each browser action. */
  beforeBrowserAction?: () => Promise<void>
  /** Host-bound static candidate; JavaScript is disabled and injected browser launchers never qualify. */
  staticHostBinding?: StaticHtmlHostBinding
  signal?: AbortSignal
  /** Default timeout per step/assertion (ms, capped by FEATURE_MAP_LIMITS.maxStepTimeoutMs). */
  defaultTimeoutMs?: number
}

export interface RunPlaywrightVerificationResult {
  verdict: ReviewVerdict
  targetKind: VerificationTargetKind
  executionMode: VerificationExecutionMode
  environment: VerificationEvidenceEnvironment
  manifest: VerificationEvidenceManifest
  report: ReviewReportPayload
  evidenceDir: string
  manifestPath: string
  manifestSha256: string
  reportPath: string
  reportSha256: string
}

function usableStaticPng(path: string): boolean {
  const bytes = readFileSync(path)
  return bytes.length > 32 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) &&
    bytes.subarray(12, 16).toString('ascii') === 'IHDR' &&
    bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0
}

function sha256Buffer(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex')
}

function safeFileSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'check'
}

/**
 * Reads the current git HEAD commit SHA purely via node:fs without spawning
 * external git binaries (safe inside strict sandboxes).
 */
export function resolveGitCommitShaSafely(startDir?: string): string | null {
  let cursor = resolve(startDir ?? process.cwd())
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

/**
 * Default real Playwright launcher reusing `playwright-core`.
 * Never fabricates a browser when `playwright-core` or Chromium binary is missing.
 */
export async function launchRealPlaywrightChromium(options: {
  executablePath?: string
  headless?: boolean
}): Promise<PlaywrightBrowserLaunchResult> {
  const pw = await import('playwright-core')
  const browser = await pw.chromium.launch({
    headless: options.headless ?? true,
    ...(options.executablePath ? { executablePath: options.executablePath } : {}),
    args: [
      '--disable-background-networking',
      '--disable-sync',
      '--no-first-run',
      '--metrics-recording-only'
    ]
  })
  return {
    browser: browser as unknown as VerificationPlaywrightBrowser,
    browserName: 'chromium',
    browserVersion: browser.version()
  }
}

function buildLoopbackTargetUrl(origin: string, route: string): string {
  if (!isSafeFeatureMapRoute(route)) {
    throw new Error(`FEATURE_MAP_ROUTE_INVALID：禁止导航到非安全相对路径：${route}`)
  }
  const target = new URL(route, origin)
  if (!isSameLoopbackOrigin(target.toString(), origin)) {
    throw new Error(`FEATURE_MAP_ORIGIN_ESCAPE：导航目标越出环回来源 ${origin}`)
  }
  return target.toString()
}

function assertSameLoopbackPageUrl(
  page: VerificationPlaywrightPage,
  allowedOrigin: string,
  phase: string
): string {
  const currentUrl = page.url()
  if (!isSameLoopbackOrigin(currentUrl, allowedOrigin)) {
    throw new Error(
      `FEATURE_MAP_ORIGIN_ESCAPE：${phase}后页面越出环回来源 ${allowedOrigin}（当前：${sanitizeUrlForEvidence(currentUrl)}）`
    )
  }
  return currentUrl
}

function isWebSocketUrl(rawUrl: string): boolean {
  return /^wss?:/i.test(rawUrl.trim())
}

async function executeDeclarativeStep(
  page: VerificationPlaywrightPage,
  step: FeatureMapStep,
  origin: string,
  defaultTimeoutMs: number
): Promise<void> {
  const timeout = Math.min(
    FEATURE_MAP_LIMITS.maxStepTimeoutMs,
    Math.max(50, step.timeoutMs ?? defaultTimeoutMs)
  )
  switch (step.action) {
    case 'navigate': {
      const targetUrl = buildLoopbackTargetUrl(origin, step.target ?? '/')
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout })
      return
    }
    case 'reload': {
      await page.reload({ waitUntil: 'domcontentloaded', timeout })
      return
    }
    case 'click':
    case 'submit':
    case 'cancel': {
      if (!step.target || !isSafeFeatureMapSelector(step.target)) {
        throw new Error(`FEATURE_MAP_SELECTOR_INVALID：不安全的选择器：${String(step.target ?? '')}`)
      }
      await page.locator(step.target).click({ timeout })
      return
    }
    case 'fill': {
      if (!step.target || !isSafeFeatureMapSelector(step.target)) {
        throw new Error(`FEATURE_MAP_SELECTOR_INVALID：不安全的选择器：${String(step.target ?? '')}`)
      }
      await page.locator(step.target).fill(String(step.value ?? ''), { timeout })
      return
    }
    case 'select': {
      if (!step.target || !isSafeFeatureMapSelector(step.target)) {
        throw new Error(`FEATURE_MAP_SELECTOR_INVALID：不安全的选择器：${String(step.target ?? '')}`)
      }
      await page.locator(step.target).selectOption(String(step.value ?? ''), { timeout })
      return
    }
    case 'wait': {
      if (step.target) {
        if (!isSafeFeatureMapSelector(step.target)) {
          throw new Error(`FEATURE_MAP_SELECTOR_INVALID：不安全的选择器：${step.target}`)
        }
        await page.locator(step.target).waitFor({ state: 'visible', timeout })
      }
      return
    }
    case 'observe': {
      if (step.target) {
        if (!isSafeFeatureMapSelector(step.target)) {
          throw new Error(`FEATURE_MAP_SELECTOR_INVALID：不安全的选择器：${step.target}`)
        }
        await page.locator(step.target).innerText({ timeout })
      } else {
        await page.locator('body').innerText({ timeout })
      }
      return
    }
  }
}

async function evaluateDeclarativeAssertion(
  page: VerificationPlaywrightPage,
  assertion: FeatureMapAssertion,
  defaultTimeoutMs: number
): Promise<VerificationAssertionObservation> {
  const timeout = Math.min(FEATURE_MAP_LIMITS.maxStepTimeoutMs, Math.max(50, defaultTimeoutMs))
  const target = assertion.target
  if (target !== undefined && !isSafeFeatureMapSelector(target)) {
    return {
      kind: assertion.kind,
      description: assertion.description,
      passed: false,
      expected: assertion.expected ?? null,
      actual: 'INVALID_SELECTOR'
    }
  }

  try {
    switch (assertion.kind) {
      case 'text_visible': {
        const expected = String(assertion.expected ?? '')
        const text = sanitizeEvidenceText(
          await page.locator(target ?? 'body').innerText({ timeout }),
          16 * 1024
        )
        const passed = expected.length > 0 && text.includes(expected)
        return {
          kind: assertion.kind,
          description: assertion.description,
          passed,
          expected,
          actual: text.slice(0, 300)
        }
      }
      case 'text_absent': {
        const expected = String(assertion.expected ?? '')
        const text = sanitizeEvidenceText(
          await page.locator(target ?? 'body').innerText({ timeout }),
          16 * 1024
        )
        const passed = expected.length > 0 && !text.includes(expected)
        return {
          kind: assertion.kind,
          description: assertion.description,
          passed,
          expected: `not:${expected}`,
          actual: text.slice(0, 300)
        }
      }
      case 'element_visible': {
        if (!target) {
          return { kind: assertion.kind, description: assertion.description, passed: false, expected: true, actual: 'MISSING_TARGET' }
        }
        const visible = await page.locator(target).isVisible()
        return { kind: assertion.kind, description: assertion.description, passed: visible, expected: true, actual: visible }
      }
      case 'element_hidden': {
        if (!target) {
          return { kind: assertion.kind, description: assertion.description, passed: false, expected: false, actual: 'MISSING_TARGET' }
        }
        const visible = await page.locator(target).isVisible()
        return { kind: assertion.kind, description: assertion.description, passed: !visible, expected: false, actual: visible }
      }
      case 'url_path': {
        const expected = String(assertion.expected ?? '')
        const currentPathname = new URL(page.url()).pathname
        return {
          kind: assertion.kind,
          description: assertion.description,
          passed: currentPathname === expected,
          expected,
          actual: currentPathname
        }
      }
      case 'value_equals': {
        if (!target) {
          return { kind: assertion.kind, description: assertion.description, passed: false, expected: assertion.expected ?? null, actual: 'MISSING_TARGET' }
        }
        const actual = sanitizeEvidenceText(await page.locator(target).inputValue({ timeout }), 500)
        const expected = String(assertion.expected ?? '')
        return { kind: assertion.kind, description: assertion.description, passed: actual === expected, expected, actual }
      }
      case 'count_equals': {
        if (!target) {
          return { kind: assertion.kind, description: assertion.description, passed: false, expected: assertion.expected ?? null, actual: 'MISSING_TARGET' }
        }
        const count = await page.locator(target).count()
        const expected = Number(assertion.expected)
        return { kind: assertion.kind, description: assertion.description, passed: count === expected, expected, actual: count }
      }
      case 'persisted_after_reload': {
        await page.reload({ waitUntil: 'domcontentloaded', timeout })
        const expected = String(assertion.expected ?? '')
        const text = sanitizeEvidenceText(
          await page.locator(target ?? 'body').innerText({ timeout }),
          16 * 1024
        )
        const passed = expected.length > 0 ? text.includes(expected) : text.trim().length > 0
        return {
          kind: assertion.kind,
          description: assertion.description,
          passed,
          expected: expected || '(non-empty)',
          actual: text.slice(0, 300)
        }
      }
      case 'state_label': {
        if (!target) {
          return { kind: assertion.kind, description: assertion.description, passed: false, expected: assertion.expected ?? null, actual: 'MISSING_TARGET' }
        }
        const expected = String(assertion.expected ?? '')
        const actual = sanitizeEvidenceText(await page.locator(target).innerText({ timeout }), 500).trim()
        const passed = expected.length > 0 && actual.includes(expected)
        return { kind: assertion.kind, description: assertion.description, passed, expected, actual }
      }
      case 'custom_observation': {
        const text = sanitizeEvidenceText(
          await page.locator(target ?? 'body').innerText({ timeout }),
          4096
        ).trim()
        const expected = assertion.expected !== undefined ? String(assertion.expected) : null
        const passed = expected ? text.includes(expected) : text.length > 0
        return {
          kind: assertion.kind,
          description: assertion.description,
          passed,
          expected: expected ?? '(observed)',
          actual: text.slice(0, 300)
        }
      }
    }
  } catch (err) {
    return {
      kind: assertion.kind,
      description: assertion.description,
      passed: false,
      expected: assertion.expected ?? null,
      actual: sanitizeEvidenceText(err instanceof Error ? err.message : String(err), 300)
    }
  }
}

function deriveVerdict(checks: readonly ReviewReportCheck[]): ReviewVerdict {
  if (checks.some((c) => c.result === 'fail')) return 'changes_required'
  if (checks.some((c) => c.result === 'inconclusive')) return 'inconclusive'
  return 'pass'
}

/**
 * Executes a validated Project Feature Map against a controlled local loopback
 * synthetic site using real Playwright (or reports `inconclusive` honestly if
 * real browser / loopback environment is unavailable).
 */
export async function runPlaywrightFeatureVerification(
  input: RunPlaywrightVerificationInput
): Promise<RunPlaywrightVerificationResult> {
  const { featureMap, outputDir } = input
  const defaultTimeoutMs = Math.min(
    FEATURE_MAP_LIMITS.maxStepTimeoutMs,
    Math.max(200, input.defaultTimeoutMs ?? 5_000)
  )
  mkdirSync(outputDir, { recursive: true })
  const evidenceFilesDir = join(outputDir, 'evidence')
  mkdirSync(evidenceFilesDir, { recursive: true })

  const requestedIds = input.checkIds && input.checkIds.length > 0
    ? [...input.checkIds]
    : featureMap.checks.map((c) => c.id)
  const checkById = new Map(featureMap.checks.map((c) => [c.id, c]))
  const selectedChecks: FeatureMapCheck[] = []
  for (const id of requestedIds) {
    const found = checkById.get(id)
    if (!found) {
      throw new Error(`FEATURE_MAP_CHECK_NOT_FOUND：功能映射 ${featureMap.mapId} 不含检查项 ${id}`)
    }
    selectedChecks.push(found)
  }

  if (input.commitSha !== undefined) {
    throw new Error(
      'VERIFICATION_COMMIT_SHA_SELF_REPORT_FORBIDDEN：禁止调用方自报 commitSha，必须由宿主从 repoRoot/.git/HEAD 独立核验'
    )
  }
  const commitSha = resolveExpectedProjectCommitSha(input.repoRoot)
  const candidateRef = input.candidateRef ?? null
  const executionMode: VerificationExecutionMode = input.browserLauncher
    ? 'injected_launcher'
    : 'real_playwright'
  const effectiveTargetKind: VerificationTargetKind = isKnownSyntheticSiteOrigin(input.baseUrl)
    ? 'synthetic_fixture'
    : (input.targetKind ?? 'synthetic_fixture')

  // Enforce strict loopback-only origin before launching any browser.
  if (!isLoopbackVerificationOrigin(input.baseUrl)) {
    const reason = `拒绝非 loopback 验证目标（仅允许 http://127.0.0.1:<port> 或 http://[::1]:<port>）：${sanitizeUrlForEvidence(input.baseUrl)}`
    const environment: VerificationEvidenceEnvironment = {
      ok: false,
      runner: 'playwright_loopback',
      browserAvailable: false,
      browserName: null,
      browserVersion: null,
      loopbackOnly: true,
      allowedOrigin: null,
      blockedExternalRequests: [sanitizeUrlForEvidence(input.baseUrl)],
      cookiesCleared: true,
      reason
    }
    return writeInconclusiveOutputs({
      featureMap,
      selectedChecks,
      outputDir,
      candidateRef,
      commitSha,
      targetKind: effectiveTargetKind,
      executionMode,
      environment,
      reason,
      staticHostBinding: input.staticHostBinding
    })
  }

  const allowedOrigin = new URL(input.baseUrl).origin
  if (input.staticHostBinding && (input.browserLauncher || input.staticHostBinding.origin !== allowedOrigin ||
      input.staticHostBinding.javascriptEnabled !== false || effectiveTargetKind !== 'app_candidate'))
    throw new Error('REVIEW_REPORT_EVIDENCE_INVALID：静态宿主验证要求真实浏览器、环回来源与禁用 JS')
  const launcher = input.browserLauncher ?? launchRealPlaywrightChromium
  await input.beforeBrowserAction?.()

  let launched: PlaywrightBrowserLaunchResult
  try {
    launched = await launcher({ executablePath: input.executablePath, headless: true })
  } catch (err) {
    const reason = sanitizeEvidenceText(
      `真实 Playwright 浏览器不可用，禁止伪造通过：${err instanceof Error ? err.message : String(err)}`,
      500
    )
    const environment: VerificationEvidenceEnvironment = {
      ok: false,
      runner: 'playwright_loopback',
      browserAvailable: false,
      browserName: null,
      browserVersion: null,
      loopbackOnly: true,
      allowedOrigin,
      blockedExternalRequests: [],
      cookiesCleared: true,
      reason
    }
    return writeInconclusiveOutputs({
      featureMap,
      selectedChecks,
      outputDir,
      candidateRef,
      commitSha,
      targetKind: effectiveTargetKind,
      executionMode,
      environment,
      reason,
      staticHostBinding: input.staticHostBinding
    })
  }

  const blockedExternalRequests: string[] = []
  const checkObservations: VerificationCheckObservation[] = []
  const artifacts: VerificationEvidenceArtifact[] = []
  const findings: NonNullable<ReviewReportPayload['findings']> = []

  let context: VerificationPlaywrightContext | undefined
  let closingBrowser: Promise<void> | undefined
  const closeBrowser = () => closingBrowser ??= launched.browser.close().catch(() => undefined)
  const onAbort = () => { void closeBrowser() }
  input.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    await input.beforeBrowserAction?.()
    context = await launched.browser.newContext({
      viewport: { width: 1280, height: 720 },
      acceptDownloads: false,
      serviceWorkers: 'block',
      ...(input.staticHostBinding ? { javaScriptEnabled: false } : {})
    })
    await context.clearCookies()
    await context.route('**/*', async (route) => {
      const req = route.request()
      const reqUrl = req.url()
      const resourceType = typeof req.resourceType === 'function' ? req.resourceType() : ''
      if (resourceType === 'websocket' || isWebSocketUrl(reqUrl) || !isSameLoopbackOrigin(reqUrl, allowedOrigin)) {
        blockedExternalRequests.push(sanitizeUrlForEvidence(reqUrl))
        await route.abort('blockedbyclient')
        return
      }
      try {
        await input.beforeBrowserAction?.()
      } catch {
        await route.abort('blockedbyclient')
        return
      }
      await route.continue()
    })
    if (typeof context.routeWebSocket === 'function') {
      await context.routeWebSocket(/.*/, async (ws) => {
        blockedExternalRequests.push(sanitizeUrlForEvidence(ws.url()))
        await ws.close({ code: 1008, reason: 'blockedbyclient' })
      })
    }

    for (const check of selectedChecks) {
      if (input.beforeBrowserAction && check.runner !== 'playwright_loopback') {
        const now = new Date().toISOString()
        checkObservations.push({
          checkId: check.id, runner: check.runner ?? 'manual_or_agent', status: 'inconclusive',
          entryUrl: buildLoopbackTargetUrl(allowedOrigin, check.entry.route), finalUrl: null,
          startedAt: now, finishedAt: now, durationMs: 0, stepsExecuted: 0,
          assertions: [], artifactIds: [], error: '需要独立人工检查'
        })
        continue
      }
      if (input.beforeEachCheck) {
        await input.beforeEachCheck(check)
      }
      await context.clearCookies()
      const page = await context.newPage()
      const startedAtMs = Date.now()
      const startedAt = new Date(startedAtMs).toISOString()
      const entryUrl = buildLoopbackTargetUrl(allowedOrigin, check.entry.route)
      const checkArtifactIds: string[] = []
      const assertions: VerificationAssertionObservation[] = []
      const blockedBeforeCheck = blockedExternalRequests.length
      let stepsExecuted = 0
      let stepError: string | undefined

      try {
        await input.beforeBrowserAction?.()
        await page.goto(entryUrl, { waitUntil: 'domcontentloaded', timeout: defaultTimeoutMs })
        assertSameLoopbackPageUrl(page, allowedOrigin, 'entry')
        for (const step of check.steps) {
          await input.beforeBrowserAction?.()
          await executeDeclarativeStep(page, step, allowedOrigin, defaultTimeoutMs)
          assertSameLoopbackPageUrl(page, allowedOrigin, `step:${step.action}`)
          stepsExecuted += 1
        }
        for (const assertion of check.assertions) {
          await input.beforeBrowserAction?.()
          const observed = await evaluateDeclarativeAssertion(page, assertion, defaultTimeoutMs)
          assertSameLoopbackPageUrl(page, allowedOrigin, `assertion:${assertion.kind}`)
          assertions.push(observed)
        }
      } catch (err) {
        stepError = sanitizeEvidenceText(err instanceof Error ? err.message : String(err), 500)
      }

      // A denied fence must stop the run even if it interrupted a check.
      await input.beforeBrowserAction?.()
      const rawFinalUrl = (() => {
        try {
          return page.url()
        } catch {
          return null
        }
      })()
      const finalUrl = rawFinalUrl !== null ? sanitizeUrlForEvidence(rawFinalUrl) : null
      const pageOriginOk = rawFinalUrl !== null && isSameLoopbackOrigin(rawFinalUrl, allowedOrigin)
      const checkBlockedRequests = blockedExternalRequests.slice(blockedBeforeCheck)

      // Read DOM text before screenshot so we can detect sensitive data and refuse unsanitized screenshots.
      const safeId = safeFileSegment(check.id)
      let rawDomText = ''
      let domReadOk = false
      try {
        rawDomText = await page.locator('body').innerText({ timeout: defaultTimeoutMs })
        domReadOk = true
      } catch {
        rawDomText = ''
        domReadOk = false
      }
      const domText = domReadOk ? sanitizeEvidenceText(rawDomText, 32 * 1024) : '(DOM text unavailable)'
      const normalizedRawFinalUrl = (() => {
        if (rawFinalUrl === null) return null
        try {
          return new URL(rawFinalUrl).toString()
        } catch {
          return rawFinalUrl
        }
      })()
      const urlHasSensitiveData = normalizedRawFinalUrl !== null && finalUrl !== normalizedRawFinalUrl
      const domHasSensitiveData =
        domReadOk &&
        (containsProhibitedCredentialLeak(rawDomText) ||
          sanitizeEvidenceText(rawDomText, rawDomText.length + 1024) !== rawDomText.replace(/\0/g, ''))
      const pageHasSensitiveData = urlHasSensitiveData || domHasSensitiveData

      const appendCheckError = (msg: string) => {
        stepError = stepError ? `${stepError}; ${msg}` : msg
      }
      if (checkBlockedRequests.length > 0) {
        appendCheckError(
          `EXTERNAL_REQUEST_BLOCKED：检测到越界外部或 WebSocket 请求并已阻断（${checkBlockedRequests.slice(0, 3).join(', ')}），禁止 PASS`
        )
      }
      if (!pageOriginOk) {
        appendCheckError(
          `FEATURE_MAP_ORIGIN_ESCAPE：最终页面 URL 越出环回来源 ${allowedOrigin}（${finalUrl ?? 'unknown'}）`
        )
      }
      if (pageHasSensitiveData) {
        appendCheckError('SENSITIVE_DATA_DETECTED：页面或 URL 含敏感凭证/隐私数据，已拒绝自动截图并禁止 PASS')
      } else if (!domReadOk) {
        appendCheckError('DOM_SNAPSHOT_UNAVAILABLE：无法读取页面 DOM 核验无敏感数据，已拒绝自动截图并禁止 PASS')
      }

      // Capture real screenshot evidence (PNG) ONLY when page is verified same-origin, clean of sensitive data,
      // and triggered zero blocked external/WebSocket requests. Never mark unsanitized pixels as sanitized.
      const canCaptureSanitizedScreenshot =
        pageOriginOk && domReadOk && !pageHasSensitiveData && checkBlockedRequests.length === 0
      if (canCaptureSanitizedScreenshot) {
        const screenshotRel = `evidence/${safeId}.png`
        const screenshotAbs = join(outputDir, screenshotRel)
        try {
          await page.screenshot({ path: screenshotAbs, fullPage: true })
          if (existsSync(screenshotAbs) && statSync(screenshotAbs).size > 0 &&
                (!input.staticHostBinding || usableStaticPng(screenshotAbs))) {
            const artId = `ev_shot_${safeId}`
            artifacts.push({
              id: artId,
              kind: 'screenshot',
              relativePath: screenshotRel,
              sha256: fileSha256Sync(screenshotAbs),
              bytes: statSync(screenshotAbs).size,
              mimeType: 'image/png',
              sanitized: true,
              checkId: check.id,
              description: `Playwright screenshot for ${check.id}`
            })
            checkArtifactIds.push(artId)
          }
        } catch (err) {
          const msg = sanitizeEvidenceText(err instanceof Error ? err.message : String(err), 300)
          appendCheckError(`screenshot failed: ${msg}`)
        }
      }

      if (check.evidenceRequirements.some(req => req.kind === 'screenshot' && req.required) &&
          !artifacts.some(art => art.checkId === check.id && art.kind === 'screenshot')) {
        appendCheckError('required screenshot missing, empty or invalid')
      }

      // Capture sanitized DOM text snapshot
      const domRel = `evidence/${safeId}-dom.txt`
      const domAbs = join(outputDir, domRel)
      const domPayload = `URL: ${finalUrl ?? entryUrl}\nCheck: ${check.id}\n\n${domText}\n`
      writeFileSync(domAbs, domPayload, 'utf8')
      const domArtId = `ev_dom_${safeId}`
      artifacts.push({
        id: domArtId,
        kind: 'dom_snapshot',
        relativePath: domRel,
        sha256: fileSha256Sync(domAbs),
        bytes: statSync(domAbs).size,
        mimeType: 'text/plain',
        sanitized: true,
        checkId: check.id,
        description: `Sanitized DOM snapshot for ${check.id}`
      })
      checkArtifactIds.push(domArtId)

      const passedAll = !stepError && assertions.length > 0 && assertions.every((a) => a.passed)
      const status: VerificationCheckObservation['status'] = passedAll ? 'pass' : 'fail'

      // Capture structured assertion log
      const logRel = `evidence/${safeId}-assertions.json`
      const logAbs = join(outputDir, logRel)
      const logPayload = JSON.stringify(
        {
          checkId: check.id,
          status,
          entryUrl,
          finalUrl,
          stepsExecuted,
          ...(stepError ? { error: stepError } : {}),
          assertions
        },
        null,
        2
      )
      writeFileSync(logAbs, `${logPayload}\n`, 'utf8')
      const logArtId = `ev_log_${safeId}`
      artifacts.push({
        id: logArtId,
        kind: 'assertion_log',
        relativePath: logRel,
        sha256: fileSha256Sync(logAbs),
        bytes: statSync(logAbs).size,
        mimeType: 'application/json',
        sanitized: true,
        checkId: check.id,
        description: `Sanitized assertion log for ${check.id}`
      })
      checkArtifactIds.push(logArtId)

      if (status === 'fail') {
        const failedDescriptions = assertions.filter((a) => !a.passed).map((a) => a.description)
        findings.push({
          severity: 'high',
          checkId: check.id,
          description: stepError
            ? `检查 ${check.id} 执行异常：${stepError}`
            : `检查 ${check.id} 断言失败：${failedDescriptions.join('；') || '未通过'}`
        })
      }

      const finishedAtMs = Date.now()
      checkObservations.push({
        checkId: check.id,
        status,
        runner: check.runner ?? 'playwright_loopback',
        entryUrl,
        finalUrl,
        startedAt,
        finishedAt: new Date(finishedAtMs).toISOString(),
        durationMs: Math.max(0, finishedAtMs - startedAtMs),
        stepsExecuted,
        assertions,
        artifactIds: checkArtifactIds,
        ...(stepError ? { error: stepError } : {})
      })

      await page.close()
    }
  } finally {
    input.signal?.removeEventListener('abort', onAbort)
    await context?.close().catch(() => undefined)
    await closeBrowser()
  }

  const environmentOk = blockedExternalRequests.length === 0
  const environment: VerificationEvidenceEnvironment = {
    ok: environmentOk,
    runner: 'playwright_loopback',
    browserAvailable: true,
    browserName: launched.browserName,
    browserVersion: launched.browserVersion,
    loopbackOnly: true,
    allowedOrigin,
    blockedExternalRequests,
    cookiesCleared: true,
    ...(!environmentOk
      ? { reason: `检测到 ${blockedExternalRequests.length} 次越界外部或 WebSocket 请求并已阻断，禁止 PASS` }
      : {})
  }

  const manifest: VerificationEvidenceManifest = {
    schema: VERIFICATION_EVIDENCE_SCHEMA,
    generatedAt: new Date().toISOString(),
    checkDefinitionId: featureMap.mapId,
    checkDefinitionVersion: featureMap.version,
    checkDefinitionHash: featureMap.definitionHash,
    sourcePath: featureMap.sourcePath,
    candidateRef,
    commitSha,
    targetKind: effectiveTargetKind,
    ...(input.staticHostBinding ? { staticHostBinding: input.staticHostBinding } : {}),
    environment,
    checks: checkObservations,
    artifacts,
    sanitized: true
  }

  const reportChecks: ReviewReportCheck[] = checkObservations.map((obs) => ({
    id: obs.checkId,
    result: obs.status,
    evidenceRefs: [REVIEW_EVIDENCE_OUTPUT_KEY]
  }))
  const derivedVerdict = deriveVerdict(reportChecks)
  const verdict: ReviewVerdict = !environment.ok && derivedVerdict === 'pass'
    ? 'changes_required'
    : derivedVerdict

  const report: ReviewReportPayload = {
    schema: REVIEW_REPORT_SCHEMA,
    verdict,
    checks: reportChecks,
    ...(findings.length > 0 ? { findings } : {}),
    definitionBinding: {
      checkDefinitionId: featureMap.mapId,
      checkDefinitionVersion: featureMap.version,
      checkDefinitionHash: featureMap.definitionHash,
      sourcePath: featureMap.sourcePath,
      ...(candidateRef ? { candidateRef } : {}),
      commitSha
    },
    environment: {
      ok: environment.ok,
      runner: environment.runner,
      browserAvailable: environment.browserAvailable,
      loopbackOnly: environment.loopbackOnly,
      ...(environment.reason ? { reason: environment.reason } : {})
    }
  }

  const manifestPath = join(outputDir, 'review_evidence.json')
  const manifestBody = `${JSON.stringify(manifest, null, 2)}\n`
  writeFileSync(manifestPath, manifestBody, 'utf8')
  const manifestSha256 = sha256Buffer(manifestBody)

  const reportPath = join(outputDir, 'review_report.json')
  const reportBody = `${JSON.stringify(report, null, 2)}\n`
  writeFileSync(reportPath, reportBody, 'utf8')
  const reportSha256 = sha256Buffer(reportBody)

  const result: RunPlaywrightVerificationResult = {
    verdict,
    targetKind: effectiveTargetKind,
    executionMode,
    environment,
    manifest,
    report,
    evidenceDir: outputDir,
    manifestPath,
    manifestSha256,
    reportPath,
    reportSha256
  }
  sealPlaywrightVerificationResult(result, {
    targetKind: effectiveTargetKind,
    executionMode,
    allowedOrigin,
    issuedAt: manifest.generatedAt
  })
  return result
}

function writeInconclusiveOutputs(input: {
  featureMap: LoadedProjectFeatureMap
  selectedChecks: readonly FeatureMapCheck[]
  outputDir: string
  candidateRef: string | null
  commitSha: string | null
  targetKind: VerificationTargetKind
  executionMode: VerificationExecutionMode
  environment: VerificationEvidenceEnvironment
  reason: string
  staticHostBinding?: StaticHtmlHostBinding
}): RunPlaywrightVerificationResult {
  const now = new Date().toISOString()
  const checks: VerificationCheckObservation[] = input.selectedChecks.map((check) => ({
    checkId: check.id,
    status: 'inconclusive',
    runner: check.runner ?? 'playwright_loopback',
    entryUrl: check.entry.route,
    finalUrl: null,
    startedAt: now,
    finishedAt: now,
    durationMs: 0,
    stepsExecuted: 0,
    assertions: [],
    artifactIds: [],
    error: input.reason
  }))

  const manifest: VerificationEvidenceManifest = {
    schema: VERIFICATION_EVIDENCE_SCHEMA,
    generatedAt: now,
    checkDefinitionId: input.featureMap.mapId,
    checkDefinitionVersion: input.featureMap.version,
    checkDefinitionHash: input.featureMap.definitionHash,
    sourcePath: input.featureMap.sourcePath,
    candidateRef: input.candidateRef,
    commitSha: input.commitSha,
    targetKind: input.targetKind,
    ...(input.staticHostBinding ? { staticHostBinding: input.staticHostBinding } : {}),
    environment: input.environment,
    checks,
    artifacts: [],
    sanitized: true
  }

  const reportChecks: ReviewReportCheck[] = input.selectedChecks.map((check) => ({
    id: check.id,
    result: 'inconclusive',
    evidenceRefs: [REVIEW_EVIDENCE_OUTPUT_KEY]
  }))

  const report: ReviewReportPayload = {
    schema: REVIEW_REPORT_SCHEMA,
    verdict: 'inconclusive',
    checks: reportChecks,
    findings: [{ severity: 'medium', description: input.reason }],
    definitionBinding: {
      checkDefinitionId: input.featureMap.mapId,
      checkDefinitionVersion: input.featureMap.version,
      checkDefinitionHash: input.featureMap.definitionHash,
      sourcePath: input.featureMap.sourcePath,
      ...(input.candidateRef ? { candidateRef: input.candidateRef } : {}),
      commitSha: input.commitSha
    },
    environment: {
      ok: false,
      runner: input.environment.runner,
      browserAvailable: false,
      loopbackOnly: true,
      reason: input.reason
    }
  }

  const manifestPath = join(input.outputDir, 'review_evidence.json')
  const manifestBody = `${JSON.stringify(manifest, null, 2)}\n`
  writeFileSync(manifestPath, manifestBody, 'utf8')
  const manifestSha256 = sha256Buffer(manifestBody)

  const reportPath = join(input.outputDir, 'review_report.json')
  const reportBody = `${JSON.stringify(report, null, 2)}\n`
  writeFileSync(reportPath, reportBody, 'utf8')
  const reportSha256 = sha256Buffer(reportBody)

  const result: RunPlaywrightVerificationResult = {
    verdict: 'inconclusive',
    targetKind: input.targetKind,
    executionMode: input.executionMode,
    environment: input.environment,
    manifest,
    report,
    evidenceDir: input.outputDir,
    manifestPath,
    manifestSha256,
    reportPath,
    reportSha256
  }
  sealPlaywrightVerificationResult(result, {
    targetKind: input.targetKind,
    executionMode: input.executionMode,
    allowedOrigin: input.environment.allowedOrigin,
    issuedAt: now
  })
  return result
}

export interface RegisterFeatureVerificationReviewInput {
  reviewTaskId: string
  runId: string
  verification: RunPlaywrightVerificationResult
  /** Only the ordinary host review path supplies the live provisioning reservation. */
  provisioning?: { id: string; instanceId: string; origin: string }
  staticReservation?: StaticCandidateReservation
}

export interface RegisterFeatureVerificationReviewResult {
  evidenceAsset: Asset
  reportAsset: Asset
  instance: TaskReviewInstance
  receipt: HostVerificationRunnerReceipt
}

/**
 * Direct D5 bridge: verifies the unforgeable in-process runner seal, registers
 * the adapter's real `review_evidence` manifest and `review_report`
 * (`review-report/v1`) as Run output assets on `AdeStore`, persists an
 * unforgeable host runner receipt in SQLite `audit_logs`, and invokes
 * `registerTaskReviewReport`. Final signoff stays with the existing Task /
 * Approval / independent reviewer gates.
 */
export function registerFeatureVerificationReview(
  store: AdeStore,
  input: RegisterFeatureVerificationReviewInput
): RegisterFeatureVerificationReviewResult {
  return withTransaction(store, () => {
    const reviewer = store.getTask(input.reviewTaskId)
    if (!reviewer) {
      throw new Error(`REVIEW_TASK_NOT_FOUND：质检任务不存在：${input.reviewTaskId}`)
    }
    const { verification } = input
    const seal = readPlaywrightVerificationSeal(verification)
    if (!seal) {
      throw new Error(
        'REVIEW_REPORT_EVIDENCE_INVALID：仅接受受控宿主 runPlaywrightFeatureVerification 产出的未伪造验证结果'
      )
    }
    const activeInstance = listTaskReviewInstances(store, {
      reviewTaskId: reviewer.id,
      activeOnly: true
    }).find((inst) => inst.reviewerRunId === input.runId)
    if (!activeInstance) {
      throw new Error('REVIEW_TARGET_STALE：当前质检任务与运行未绑定有效候选实例，无法登记宿主验证回执')
    }
    if (activeInstance.reportArtifactId !== null) {
      throw new Error(
        `REVIEW_REPORT_ALREADY_REGISTERED：当前质检实例已登记正式报告（${activeInstance.reportArtifactId}），禁止重复登记或重复生成产物`
      )
    }
    const existingRunReviewAssets = store
      .listTaskArtifacts(reviewer.id)
      .filter((asset) => {
        if (asset.runId !== input.runId) return false
        try {
          const key = (JSON.parse(asset.metadataJson) as { outputKey?: unknown }).outputKey
          return key === REVIEW_REPORT_OUTPUT_KEY || key === REVIEW_EVIDENCE_OUTPUT_KEY
        } catch {
          return false
        }
      })
    if (existingRunReviewAssets.length > 0) {
      throw new Error(
        'REVIEW_REPORT_ALREADY_REGISTERED：当前质检 Run 已存在验证证据或质检报告产物，禁止重复登记或重复生成产物'
      )
    }
    if (verification.manifest.candidateRef !== activeInstance.candidateRef) {
      throw new Error(
        `REVIEW_TARGET_STALE：宿主验证结果的候选引用（${verification.manifest.candidateRef ?? '缺失'}）与当前有效候选（${activeInstance.candidateRef}）不一致`
      )
    }
    const provisioning = input.provisioning
    if (!provisioning?.id || provisioning.instanceId !== activeInstance.id ||
        provisioning.origin !== seal.allowedOrigin || seal.targetKind !== 'app_candidate' ||
        verification.manifest.commitSha !== null || verification.report.definitionBinding?.commitSha !== null) {
      throw new Error('REVIEW_REPORT_EVIDENCE_INVALID：宿主验证需要绑定当前运行候选的实际供给凭证')
    }
    const staticBinding = input.staticReservation ? readStaticCandidateEvidence(input.staticReservation) : null
    if (verification.manifest.staticHostBinding || input.staticReservation) {
      if (!staticBinding || !isDeepStrictEqual(verification.manifest.staticHostBinding, staticBinding) ||
          seal.executionMode !== 'real_playwright' || staticBinding.projectId !== reviewer.projectId ||
          staticBinding.reviewTaskId !== reviewer.id || staticBinding.runId !== input.runId ||
          staticBinding.instanceId !== activeInstance.id || staticBinding.provisioningId !== provisioning.id ||
          staticBinding.candidateArtifactsSha256 !== activeInstance.artifactsSha256)
        throw new Error('REVIEW_REPORT_EVIDENCE_INVALID：静态宿主凭证不属于当前真实运行')
    }
    const sourcePath = reviewer.reviewTarget?.featureMap?.sourcePath
    if (!sourcePath || verification.manifest.sourcePath !== sourcePath ||
        verification.report.definitionBinding?.sourcePath !== sourcePath) {
      throw new Error('REVIEW_TARGET_STALE：宿主验证结果的功能映射来源与当前绑定不一致')
    }

    const evidenceAsset = store.createAsset({
      projectId: reviewer.projectId,
      taskId: reviewer.id,
      runId: input.runId,
      versionNo: store.getNextAssetVersion(reviewer.id),
      kind: 'document',
      filePath: verification.manifestPath,
      sha256: verification.manifestSha256,
      verificationStatus: 'verified',
      outputLabel: 'Playwright 验证证据清单',
      metadataJson: JSON.stringify({
        outputKey: REVIEW_EVIDENCE_OUTPUT_KEY,
        outputKind: 'document',
        evidenceSchema: VERIFICATION_EVIDENCE_SCHEMA,
        checkDefinitionId: verification.manifest.checkDefinitionId,
        checkDefinitionVersion: verification.manifest.checkDefinitionVersion,
        checkDefinitionHash: verification.manifest.checkDefinitionHash,
        candidateRef: verification.manifest.candidateRef,
        commitSha: verification.manifest.commitSha,
        targetKind: seal.targetKind
      })
    })

    // Resolve evidenceRefs to the real registered evidenceAsset.id in report payload & file
    const boundReport: ReviewReportPayload = {
      ...verification.report,
      checks: verification.report.checks.map((check) => ({
        ...check,
        evidenceRefs: [evidenceAsset.id]
      }))
    }
    const boundReportBody = `${JSON.stringify(boundReport, null, 2)}\n`
    writeFileSync(verification.reportPath, boundReportBody, 'utf8')
    const boundReportSha256 = sha256Buffer(boundReportBody)

    const reportAsset = store.createAsset({
      projectId: reviewer.projectId,
      taskId: reviewer.id,
      runId: input.runId,
      versionNo: store.getNextAssetVersion(reviewer.id),
      kind: 'structured_data',
      filePath: verification.reportPath,
      sha256: boundReportSha256,
      verificationStatus: 'verified',
      outputLabel: '独立功能映射质检报告',
      metadataJson: JSON.stringify({
        outputKey: REVIEW_REPORT_OUTPUT_KEY,
        outputKind: 'structured_data',
        reviewReport: boundReport
      })
    })

    const run = store.getAgentRun(input.runId)
    if (run) {
      const mergedArtifactIds = [...new Set([...run.artifactIds, evidenceAsset.id, reportAsset.id])]
      store.updateAgentRun(run.id, { artifactIds: mergedArtifactIds })
    }

    // Persist unforgeable host execution receipt in SQLite audit_logs BEFORE registration gate.
    const receipt = recordHostVerificationRunnerReceipt(store, {
      projectId: reviewer.projectId,
      reviewTaskId: reviewer.id,
      runId: input.runId,
      reviewerSessionId: activeInstance.reviewerSessionId,
      candidateRef: activeInstance.candidateRef,
      candidateArtifactsSha256: activeInstance.artifactsSha256,
      candidateProvisioningId: provisioning.id,
      ...(staticBinding ? { staticHostBinding: staticBinding, outputBindings: {
        manifest: { artifactId: evidenceAsset.id, versionNo: evidenceAsset.versionNo, sha256: evidenceAsset.sha256 },
        report: { artifactId: reportAsset.id, versionNo: reportAsset.versionNo, sha256: reportAsset.sha256 }
      } } : {}),
      commitSha: verification.manifest.commitSha,
      targetKind: seal.targetKind,
      executionMode: seal.executionMode,
      runner: verification.environment.runner,
      checkDefinitionId: verification.manifest.checkDefinitionId,
      checkDefinitionVersion: verification.manifest.checkDefinitionVersion,
      checkDefinitionHash: verification.manifest.checkDefinitionHash,
      checkIds: verification.manifest.checks.map((c) => c.checkId),
      manifestArtifactId: evidenceAsset.id,
      manifestSha256: verification.manifestSha256,
      environment: verification.environment,
      checks: verification.manifest.checks,
      artifacts: verification.manifest.artifacts
    })

    const instance = registerTaskReviewReport(store, {
      reviewTaskId: reviewer.id,
      runId: input.runId,
      reportArtifactId: reportAsset.id
    })

    return { evidenceAsset, reportAsset, instance, receipt }
  })
}
