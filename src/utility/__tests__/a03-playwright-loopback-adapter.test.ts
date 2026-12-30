import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BROWSER_MAIN_RPC_METHODS, type BrowserGrant, type CreateBrowserGrantRequest } from '../../shared/browser-harness'
import { genericDocumentExecution } from '../../shared/execution'
import { REVIEW_REPORT_SCHEMA } from '../../shared/review-quality'
import { VERIFICATION_EVIDENCE_SCHEMA } from '../../shared/verification-evidence'
import { AdeStore } from '../db/store'
import {
  bindTaskReviewCandidates,
  activeReviewInstanceForRun,
  registerDeliveredTaskReviewReport,
  taskQualityAcceptanceBlockers
} from '../db/task-quality'
import { loadProjectFeatureMapsFromDir, queryProjectFeatureMap } from '../verification/feature-map'
import {
  registerFeatureVerificationReview,
  runPlaywrightFeatureVerification,
  type PlaywrightBrowserLauncher,
  type RunPlaywrightVerificationResult,
  type VerificationPlaywrightBrowser,
  type VerificationPlaywrightContext,
  type VerificationPlaywrightLocator,
  type VerificationPlaywrightPage,
  type VerificationPlaywrightRoute,
  type VerificationPlaywrightWebSocketRoute
} from '../verification/playwright-adapter'
import { setBrowserMainRpcTransportForTest } from '../browser/browser-client'
import { createAuthorizedTaskExecutionAuthorization, revokeTaskExecutionAuthorization, taskProposalDigest } from '../db/task-execution-authorizations'
import { confirmOrder, createWorkOrderProposal, linkTask, submitWorkOrderProposal } from '../db/work-orders'
import { closeWorkerScope, createWorkerScope } from '../db/worker-collaboration'
import { assertExecutorWorkerCollaborationLeaseHeld, beginExecutorWorkerCollaboration } from '../db/worker-collaboration-wiring'
import { captureTaskClaimSnapshot, claimTaskRun } from '../executor/task-claim'
import { executeGenericAgentTask } from '../executor/generic-agent'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { findHostVerificationRunnerReceipt } from '../verification/host-runner-receipt'
import type { HostFeatureVerificationDependencies } from '../verification/host-review'
import { startSyntheticVerificationSite } from '../verification/synthetic-site'

const tempDirs: string[] = []
const stores: AdeStore[] = []

function makeTempDir(prefix = 'ade-a03-pw-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

afterEach(() => {
  vi.unstubAllEnvs()
  setBrowserMainRpcTransportForTest(null)
  for (const store of stores.splice(0)) store.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * Deterministic loopback Playwright adapter driver that executes real HTTP
 * requests against the live controlled synthetic site on 127.0.0.1, enforces
 * route interception, and emits real PNG screenshot files.
 * Keeps tests deterministic even when headless Chromium is absent on CI/Mac.
 */
function createLoopbackSyntheticBrowserLauncher(options: {
  injectExternalAttempt?: string
  injectWebSocketAttempt?: string
  injectRedirectUrl?: string
  injectSensitiveText?: string
} = {}): {
  launcher: PlaywrightBrowserLauncher
  cookiesClearedCount: () => number
  lastContextOptions: () => { viewport?: { width: number; height: number }; acceptDownloads?: boolean; serviceWorkers?: 'allow' | 'block' } | undefined
  closedWebSockets: () => string[]
} {
  let clearedCount = 0
  let capturedContextOptions: { viewport?: { width: number; height: number }; acceptDownloads?: boolean; serviceWorkers?: 'allow' | 'block' } | undefined
  const closedWsUrls: string[] = []

  const launcher: PlaywrightBrowserLauncher = async () => {
    const browser: VerificationPlaywrightBrowser = {
      version: () => '135.0.0-loopback-fixture',
      close: async () => undefined,
      newContext: async (ctxOptions) => {
        capturedContextOptions = ctxOptions
        let routeHandler: ((route: VerificationPlaywrightRoute) => Promise<void> | void) | null = null
        let wsRouteHandler: ((ws: VerificationPlaywrightWebSocketRoute) => Promise<void> | void) | null = null

        const checkRoute = async (reqUrl: string, resourceType = 'fetch'): Promise<boolean> => {
          if (!routeHandler) return true
          let allowed = false
          await routeHandler({
            request: () => ({ url: () => reqUrl, resourceType: () => resourceType }),
            continue: async () => { allowed = true },
            abort: async () => { allowed = false }
          })
          return allowed
        }

        const attemptWebSocket = async (wsUrl: string): Promise<void> => {
          if (wsRouteHandler) {
            await wsRouteHandler({
              url: () => wsUrl,
              close: async () => {
                closedWsUrls.push(wsUrl)
              }
            })
          } else {
            await checkRoute(wsUrl, 'websocket')
          }
        }

        const context: VerificationPlaywrightContext = {
          route: async (_pattern, handler) => {
            routeHandler = handler
          },
          routeWebSocket: async (_pattern, handler) => {
            wsRouteHandler = handler
          },
          clearCookies: async () => {
            clearedCount += 1
          },
          close: async () => undefined,
          newPage: async () => {
            let currentUrl = 'about:blank'
            let currentHtml = ''
            const formValues: Record<string, string> = {
              '#item-name': '',
              '#quantity': '1',
              '#note': ''
            }
            let formErrorText = ''
            let formErrorVisible = false
            let orderStatusText = ''
            let orderStatusVisible = false

            const fetchPage = async (url: string) => {
              if (options.injectExternalAttempt) {
                await checkRoute(options.injectExternalAttempt)
              }
              if (options.injectWebSocketAttempt) {
                await attemptWebSocket(options.injectWebSocketAttempt)
              }
              const ok = await checkRoute(url)
              if (!ok) throw new Error(`Blocked non-loopback request: ${url}`)
              const res = await fetch(url)
              currentUrl = options.injectRedirectUrl ?? url
              currentHtml = await res.text()
              if (new URL(url).pathname === '/orders/new') {
                formValues['#item-name'] = ''
                formValues['#quantity'] = '1'
                formValues['#note'] = ''
                formErrorText = ''
                formErrorVisible = false
                orderStatusText = ''
                orderStatusVisible = false
              }
            }

            const stripTags = (html: string) => html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()

            const makeLocator = (selector: string): VerificationPlaywrightLocator => ({
              click: async () => {
                if (selector === '#cancel-btn') {
                  formValues['#item-name'] = ''
                  formValues['#quantity'] = '1'
                  formValues['#note'] = ''
                  formErrorText = ''
                  formErrorVisible = false
                  orderStatusText = 'Draft cancelled'
                  orderStatusVisible = true
                  return
                }
                if (selector === '#submit-btn') {
                  const apiUrl = new URL('/api/orders', currentUrl).toString()
                  const ok = await checkRoute(apiUrl)
                  if (!ok) throw new Error(`Blocked request: ${apiUrl}`)
                  const res = await fetch(apiUrl, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({
                      item: formValues['#item-name'] ?? '',
                      quantity: Number(formValues['#quantity'] ?? '0'),
                      note: formValues['#note'] ?? ''
                    })
                  })
                  const data = (await res.json()) as { error?: string; order?: { item: string; quantity: number } }
                  if (!res.ok) {
                    formErrorText = data.error ?? 'Validation failed'
                    formErrorVisible = true
                    orderStatusText = ''
                    orderStatusVisible = false
                  } else {
                    formErrorText = ''
                    formErrorVisible = false
                    orderStatusText = currentHtml.includes('Submitted without validation')
                      ? 'Submitted without validation'
                      : `Created: ${data.order?.item ?? ''} x${data.order?.quantity ?? 0}`
                    orderStatusVisible = true
                  }
                }
              },
              fill: async (value: string) => {
                formValues[selector] = value
              },
              selectOption: async (value: string) => {
                formValues[selector] = value
              },
              waitFor: async () => {
                if (selector === '#form-error' && !formErrorVisible) {
                  throw new Error('#form-error is not visible')
                }
                if (selector === '#order-status' && !orderStatusVisible) {
                  throw new Error('#order-status is not visible')
                }
              },
              isVisible: async () => {
                if (selector === '#form-error') return formErrorVisible
                if (selector === '#order-status') return orderStatusVisible
                return currentHtml.includes(selector.replace(/^#/, 'id="'))
              },
              innerText: async () => {
                const suffix = options.injectSensitiveText ? ` ${options.injectSensitiveText}` : ''
                if (selector === '#form-error') return formErrorText
                if (selector === '#order-status') return orderStatusText
                if (selector === '#orders-list') {
                  const match = currentHtml.match(/<ul id="orders-list">([\s\S]*?)<\/ul>/)
                  return match ? stripTags(match[1]!) : ''
                }
                if (selector === '#empty-orders') {
                  const match = currentHtml.match(/<p id="empty-orders">([\s\S]*?)<\/p>/)
                  return match ? stripTags(match[1]!) : ''
                }
                return `${stripTags(currentHtml)} ${formErrorText} ${orderStatusText}${suffix}`.trim()
              },
              inputValue: async () => formValues[selector] ?? '',
              count: async () => {
                if (selector === '.order-item') {
                  return (currentHtml.match(/class="order-item"/g) ?? []).length
                }
                return 1
              }
            })

            const page: VerificationPlaywrightPage = {
              goto: async (url) => { await fetchPage(url) },
              reload: async () => { await fetchPage(currentUrl) },
              url: () => currentUrl,
              locator: makeLocator,
              screenshot: async ({ path }) => {
                const png = Buffer.concat([
                  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
                  Buffer.from(`loopback-shot:${currentUrl}:${Date.now()}`)
                ])
                writeFileSync(path, png)
              },
              close: async () => undefined
            }
            return page
          }
        }
        return context
      }
    }
    return { browser, browserName: 'chromium', browserVersion: browser.version() }
  }

  return {
    launcher,
    cookiesClearedCount: () => clearedCount,
    lastContextOptions: () => capturedContextOptions,
    closedWebSockets: () => [...closedWsUrls]
  }
}

describe('Work Package A · 受控 Loopback Playwright 验证适配器与 D5 接线', () => {
  async function ordinaryReviewFixture(origin: string, extraOrigin?: string) {
    vi.stubEnv('ADE_BROWSER_RESEARCH_ALLOW_PRIVATE', '1')
    const dataDir = makeTempDir()
    const projectDir = makeTempDir()
    const runWorkDir = makeTempDir()
    const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
    stores.push(store)
    const project = store.createProject({ name: 'D5 candidate', category: 'SaaS', projectDir })
    const example = JSON.parse(readFileSync(resolve('docs/examples/verification/features/orders-loopback-smoke.json'), 'utf8'))
    const [sampleCheck] = example.checks
    mkdirSync(join(projectDir, 'verification', 'features'), { recursive: true })
    writeFileSync(join(projectDir, 'verification', 'features', 'candidate.json'), JSON.stringify({
      ...example,
      checks: [{
        ...sampleCheck,
        entry: { ...sampleCheck.entry, route: '/' },
        steps: [{ action: 'observe', target: 'body' }],
        assertions: [{ kind: 'text_visible', target: 'body', expected: 'Candidate build', description: 'Candidate content' }]
      }]
    }))
    const queried = queryProjectFeatureMap(store, project.id, { mapId: example.mapId })
    const target = store.createTask({
      projectId: project.id, taskType: 'general', agentRole: 'coordinator',
      title: 'Build', execution: genericDocumentExecution()
    })
    const reviewer = store.createTask({
      projectId: project.id, taskType: 'general', agentRole: 'coordinator', title: 'Independent review',
      execution: {
        ...genericDocumentExecution(), runtimeMode: 'workspace',
        expectedOutputs: [
          { key: 'review_report', kind: 'structured_data', required: true, acceptanceCriteria: ['Report'] },
          { key: 'review_evidence', kind: 'document', required: true, acceptanceCriteria: ['Evidence'] }
        ],
        browserResearch: { allowInteractionTest: true, allowedOrigins: extraOrigin ? [origin, extraOrigin] : [origin] }
      },
      reviewTarget: { targetTaskId: target.id, required: true, independentReviewer: true, ...queried.reviewTargetBinding! }
    })
    const producerRun = store.createAgentRun({ taskId: target.id, projectId: project.id, runtimeId: 'cli_codex', status: 'succeeded' })
    const candidatePath = join(runWorkDir, 'candidate.html')
    const candidateBody = '<html><body>Candidate build</body></html>'
    writeFileSync(candidatePath, candidateBody)
    const candidate = store.createAsset({
      projectId: project.id, taskId: target.id, runId: producerRun.id, kind: 'document',
      filePath: candidatePath, sha256: sha(candidateBody), verificationStatus: 'verified'
    })
    store.updateAgentRun(producerRun.id, { artifactIds: [candidate.id] })
    store.db.prepare("UPDATE tasks SET status = 'review', target_artifact_id = ? WHERE id = ?").run(candidate.id, target.id)
    const order = createWorkOrderProposal(store, {
      projectId: project.id,
      content: {
        title: 'App candidate review', ownerId: 'manager', planId: null,
        originalRef: { quote: 'Verify the shipped artifact' },
        intent: { summary: 'Candidate review', expectedOutcome: 'Independent review evidence' },
        constraints: [],
        criteria: [{
          id: 'report', statement: 'Submit evidence', required: true, method: 'Local browser',
          scope: 'Candidate origin', source: 'Candidate artifact',
          target: { kind: 'artifact', deliverable: 'report.json' }, window: null, verifier: 'ceo'
        }],
        deadline: null, timezone: null, pendingAuthorizations: [], notes: null
      }
    })
    const submitted = submitWorkOrderProposal(store, {
      proposalId: order.proposal.id, expectedRevision: order.order.revision
    })
    confirmOrder(store, {
      proposalId: order.proposal.id, expectedRevision: submitted.order.revision, requestId: 'confirm-review-order'
    })
    for (const item of [target, reviewer]) {
      linkTask(store, { taskId: item.id, orderId: order.order.id, purpose: 'direct', criterionIds: ['report'] })
    }
    const producerScope = createWorkerScope(store, {
      orderId: order.order.id, taskId: target.id, runId: producerRun.id,
      workerId: 'producer', workspaceDir: makeTempDir()
    })
    closeWorkerScope(store, { scopeId: producerScope.id, status: 'completed' })
    bindTaskReviewCandidates(store, target.id)
    const ready = store.getTask(reviewer.id)!
    const { task, fence: run } = claimTaskRun(store, {
      task: ready, snapshot: captureTaskClaimSnapshot(store, ready), actor: ready.agentRole,
      reason: 'Claim D5 review', run: { projectId: project.id, runtimeId: 'cli_codex' }
    })
    const scopeStart = beginExecutorWorkerCollaboration(store, { task, run, workspaceDir: runWorkDir })
    if (scopeStart.kind !== 'started') throw new Error('Expected a D5 WorkerScope')
    const { collaboration } = scopeStart
    const instance = activeReviewInstanceForRun(store, task.id, run.id)!
    const controller = new AbortController()
    let grant: BrowserGrant | undefined
    const transport = vi.fn(async (method: string, params?: unknown) => {
      if (method === BROWSER_MAIN_RPC_METHODS.CREATE_GRANT) {
        const request = params as CreateBrowserGrantRequest
        grant = {
          ...request, id: 'grant', kind: 'research', sessionId: 'browser-session',
          allowedCapabilities: request.allowedCapabilities!, expiresAt: new Date(Date.now() + 60_000).toISOString(),
          policyVersion: 'test'
        }
        return grant
      }
      if (method === BROWSER_MAIN_RPC_METHODS.REQUIRE_GRANT && grant) return grant
      if (method === BROWSER_MAIN_RPC_METHODS.REVOKE_GRANT) return
      throw new Error('BROWSER_GRANT_REVOKED')
    })
    setBrowserMainRpcTransportForTest(transport)
    const cliRunner = vi.fn(async () => { throw new Error('Unexpected model call') })
    const execute = (featureVerification?: HostFeatureVerificationDependencies) => executeGenericAgentTask({
      store, task, run, runWorkDir, signal: controller.signal, cliRunner, logPath: join(runWorkDir, 'run.log'),
      execution: task.execution!, binding: { ...store.getRuntimeBinding(task.agentRole, project.id), runtimeId: 'cli_codex' },
      guardrails: new GuardrailEngine(store, getToolSpec),
      pauseForGuardrail: () => { throw new Error('Unexpected guardrail pause') },
      collaborationGuard: {
        browserWorker: {
          scopeId: collaboration.scope.id, workerId: collaboration.scope.workerId,
          collaborationScopeId: collaboration.scope.orderId, orderId: collaboration.scope.orderId
        },
        beforeStep: () => undefined,
        beforeCommit: () => assertExecutorWorkerCollaborationLeaseHeld(store, collaboration, Date.now())
      },
      featureVerification
    })
    const provision: HostFeatureVerificationDependencies['lookupRunningCandidate'] = (binding) => ({
      id: 'candidate-reservation', binding, expiresAt: new Date(Date.now() + 60_000).toISOString()
    })
    return { store, project, target, task, run, instance, candidate, candidatePath, runWorkDir,
      controller, cliRunner, execute, transport, provision, getGrant: () => grant, dropGrant: () => { grant = undefined } }
  }

  it('runs an ordinary D5 review with an attested artifact and the exact live grant, then keeps canonical signoff', async () => {
    let candidatePath: string
    const app = createServer((_req, res) => res.end(readFileSync(candidatePath)))
    await new Promise<void>((resolveListen) => app.listen(0, '127.0.0.1', resolveListen))
    const origin = `http://127.0.0.1:${(app.address() as AddressInfo).port}`
    try {
      const fx = await ordinaryReviewFixture(origin)
      candidatePath = fx.candidatePath
      fx.store.savePlanConfirmation('test-confirmed-plan', fx.project.id, [fx.task.id])
      const { launcher } = createLoopbackSyntheticBrowserLauncher()
      let sealedResult: RunPlaywrightVerificationResult | undefined
      const result = await fx.execute({
        lookupRunningCandidate: (binding) => {
          expect(binding).toMatchObject({ origin, candidateRef: fx.instance.candidateRef, artifacts: [
            { artifactId: fx.candidate.id, sha256: fx.candidate.sha256 }
          ] })
          return fx.provision(binding)
        },
        run: async (input) => {
          expect(input).toMatchObject({ baseUrl: origin, targetKind: 'app_candidate', candidateRef: fx.instance.candidateRef })
          const verification = await runPlaywrightFeatureVerification({ ...input, browserLauncher: launcher })
          expect(verification.verdict).toBe('pass')
          expect(verification.manifest.schema).toBe(VERIFICATION_EVIDENCE_SCHEMA)
          expect(verification.report.schema).toBe(REVIEW_REPORT_SCHEMA)
          expect(verification.manifest.commitSha).toBeNull()
          for (const art of verification.manifest.artifacts) {
            expect(existsSync(join(verification.evidenceDir, art.relativePath))).toBe(true)
          }
          expect(() => registerFeatureVerificationReview(fx.store, {
            reviewTaskId: fx.task.id, runId: fx.run.id, verification: { ...verification }
          })).toThrow(/REVIEW_REPORT_EVIDENCE_INVALID/)
          expect(() => registerFeatureVerificationReview(fx.store, {
            reviewTaskId: fx.task.id, runId: fx.run.id, verification
          })).toThrow(/供给凭证/)
          sealedResult = verification
          return verification
        }
      })
      expect(fx.cliRunner).not.toHaveBeenCalled()
      expect(result.task.status).toBe('review')
      expect(result.run.artifactIds).toHaveLength(2)
      const report = registerDeliveredTaskReviewReport(fx.store, fx.task.id)!
      expect(report.verdict).toBe('pass')
      const receipt = findHostVerificationRunnerReceipt(fx.store, {
        projectId: fx.project.id, reviewTaskId: fx.task.id, runId: fx.run.id,
        manifestArtifactId: report.evidence![0]!.artifactId
      })
      expect(receipt?.candidateProvisioningId).toBe('candidate-reservation')
      expect(() => registerFeatureVerificationReview(fx.store, {
        reviewTaskId: fx.task.id, runId: fx.run.id, verification: sealedResult!,
        provisioning: { id: 'candidate-reservation', instanceId: fx.instance.id, origin }
      })).toThrow(/REVIEW_REPORT_ALREADY_REGISTERED/)
      await expect(fx.execute()).rejects.toThrow(/REVIEW_TARGET_STALE/)
      expect(fx.store.listTaskArtifacts(fx.task.id)).toHaveLength(2)
      expect(fx.store.reviewTask({ taskId: fx.task.id, decision: 'approve', actor: 'user' }).status).toBe('done')
      expect(taskQualityAcceptanceBlockers(fx.store, fx.target.id, undefined, { verifyFiles: true })).toEqual([])
      expect(fx.store.reviewTask({
        taskId: fx.target.id, decision: 'approve', actor: 'user', candidateArtifactId: fx.candidate.id
      }).status).toBe('done')
    } finally {
      await new Promise<void>((resolveClose) => app.close(() => resolveClose()))
    }
  })

  it.each([
    'unconfirmed', 'disabled', 'multiple origins', 'unproven', 'wrong source', 'wrong instance', 'stale proof',
    'changed artifact', 'wrong grant', 'wrong account', 'revoked approval'
  ])('fails closed before browser launch with %s', async (scenario) => {
    const fx = await ordinaryReviewFixture('http://127.0.0.1:41000',
      scenario === 'multiple origins' ? 'http://127.0.0.1:41001' : undefined)
    if (scenario !== 'unconfirmed') fx.store.savePlanConfirmation('confirmed', fx.project.id, [fx.task.id])
    if (scenario === 'disabled') vi.stubEnv('ADE_BROWSER_RESEARCH_ALLOW_PRIVATE', '0')
    if (scenario === 'changed artifact') writeFileSync(fx.candidatePath, 'stale artifact')
    if (scenario === 'revoked approval') {
      const authorization = createAuthorizedTaskExecutionAuthorization(fx.store, {
        projectId: fx.project.id, taskId: fx.task.id, proposalHash: taskProposalDigest(fx.task),
        expectedVersion: 1, grantedBy: 'ceo'
      })
      revokeTaskExecutionAuthorization(fx.store, { authorizationId: authorization.id })
    }
    const run = vi.fn(async () => { throw new Error('Unexpected browser invocation') })
    const deps: HostFeatureVerificationDependencies = {
      run,
      lookupRunningCandidate: (binding) => {
        const grant = fx.getGrant()
        if (grant && scenario === 'wrong grant') grant.runId = 'wrong-run'
        if (grant && scenario === 'wrong account') grant.accountTrackId = 'wrong-account'
        if (scenario === 'wrong source') binding.definition.sourcePath = 'verification/features/other.json'
        if (scenario === 'wrong instance') binding.instanceId = 'different-review-instance'
        const proof = fx.provision(binding)!
        if (scenario === 'stale proof') proof.expiresAt = '2000-01-01T00:00:00Z'
        return proof
      }
    }
    await expect(fx.execute(scenario === 'unproven' ? undefined : deps)).rejects.toThrow(/AUTH_REQUIRED|PROVISIONING_REQUIRED|REVIEW_TARGET_STALE/)
    expect(run).not.toHaveBeenCalled()
    expect(fx.cliRunner).not.toHaveBeenCalled()
    if (!['wrong grant', 'wrong account'].includes(scenario)) expect(fx.transport).not.toHaveBeenCalled()
    expect(fx.store.listTaskArtifacts(fx.task.id)).toEqual([])
  })

  it.each(['cancelled', 'grant revoked'])('drops a late sealed result when %s and rejects simultaneous entry', async (scenario) => {
    const fx = await ordinaryReviewFixture('http://127.0.0.1:41000')
    fx.store.savePlanConfirmation('confirmed', fx.project.id, [fx.task.id])
    await expect(fx.execute({
      lookupRunningCandidate: fx.provision,
      run: async (input) => {
        await expect(fx.execute()).rejects.toThrow(/REVIEW_REPORT_ALREADY_REGISTERED/)
        const verification = await runPlaywrightFeatureVerification({
          ...input, browserLauncher: async () => { throw new Error('Browser unavailable') }
        })
        if (scenario === 'cancelled') fx.controller.abort()
        else fx.dropGrant()
        return verification
      }
    })).rejects.toThrow(/cancelled|BROWSER_GRANT_REVOKED/)
    expect(fx.store.listTaskArtifacts(fx.task.id)).toEqual([])
    expect(readdirSync(fx.runWorkDir).filter((name) => name.startsWith('feature-verification-'))).toEqual([])
  })

  it('refuses a known synthetic fixture even when the host seam offers a reservation', async () => {
    const site = await startSyntheticVerificationSite()
    try {
      const fx = await ordinaryReviewFixture(site.baseUrl)
      fx.store.savePlanConfirmation('confirmed', fx.project.id, [fx.task.id])
      await expect(fx.execute({ lookupRunningCandidate: fx.provision })).rejects.toThrow(/PROVISIONING_REQUIRED/)
      expect(fx.transport).not.toHaveBeenCalled()
    } finally {
      await site.close()
    }
  })

  it('缺真实浏览器或非 loopback 地址时诚实返回 inconclusive，绝不伪造 pass', async () => {
    const exampleRoot = resolve(process.cwd(), 'docs/examples')
    const featureMap = loadProjectFeatureMapsFromDir(exampleRoot).maps.find((m) => m.mapId === 'orders-loopback-smoke')!
    const outDir1 = makeTempDir('ade-a03-nobrowser-')
    const outDir2 = makeTempDir('ade-a03-publicurl-')

    // 1. Missing real Chromium binary
    const missingBrowser = await runPlaywrightFeatureVerification({
      featureMap,
      baseUrl: 'http://127.0.0.1:45555',
      outputDir: outDir1,
      candidateRef: 'rcand_missing_browser',
      browserLauncher: async () => {
        throw new Error("Executable doesn't exist at /nonexistent/chromium")
      }
    })
    expect(missingBrowser.verdict).toBe('inconclusive')
    expect(missingBrowser.environment.ok).toBe(false)
    expect(missingBrowser.environment.browserAvailable).toBe(false)
    expect(missingBrowser.report.checks.every((c) => c.result === 'inconclusive')).toBe(true)

    // 2. Non-loopback public URL refused before launching browser
    let launched = false
    const publicTarget = await runPlaywrightFeatureVerification({
      featureMap,
      baseUrl: 'https://example.com',
      outputDir: outDir2,
      candidateRef: 'rcand_public',
      browserLauncher: async () => {
        launched = true
        throw new Error('should never launch')
      }
    })
    expect(launched).toBe(false)
    expect(publicTarget.verdict).toBe('inconclusive')
    expect(publicTarget.environment.ok).toBe(false)
    expect(publicTarget.environment.blockedExternalRequests).toContain('https://example.com/')
  })

  it('合成站点故障注入（brokenValidation）触发真实 changes_required 并阻断签收', async () => {
    const exampleRoot = resolve(process.cwd(), 'docs/examples')
    const featureMap = loadProjectFeatureMapsFromDir(exampleRoot).maps.find((m) => m.mapId === 'orders-loopback-smoke')!
    const outDir = makeTempDir('ade-a03-fault-')
    const site = await startSyntheticVerificationSite({ brokenValidation: true })
    try {
      const { launcher } = createLoopbackSyntheticBrowserLauncher()
      const res = await runPlaywrightFeatureVerification({
        featureMap,
        checkIds: ['validation-error-handling'],
        baseUrl: site.baseUrl,
        outputDir: outDir,
        candidateRef: 'rcand_fault',
        browserLauncher: launcher,
        beforeEachCheck: () => site.reset()
      })
      expect(res.verdict).toBe('changes_required')
      expect(res.report.checks[0]?.result).toBe('fail')
      expect(res.report.findings?.length).toBeGreaterThan(0)
    } finally {
      await site.close()
    }
  })

  it('P0 负例：外部请求/WebSocket 阻断、跨源重定向、页面真实凭证泄漏与 caller commitSha 自报均严格拒绝 PASS', async () => {
    const exampleRoot = resolve(process.cwd(), 'docs/examples')
    const featureMap = loadProjectFeatureMapsFromDir(exampleRoot).maps.find((m) => m.mapId === 'orders-loopback-smoke')!
    const site = await startSyntheticVerificationSite()
    try {
      // 1. Caller self-reported commitSha is strictly rejected
      const selfReportDir = makeTempDir('ade-a03-selfsha-')
      await expect(
        runPlaywrightFeatureVerification({
          featureMap,
          checkIds: ['entry-and-create-persist'],
          baseUrl: site.baseUrl,
          outputDir: selfReportDir,
          candidateRef: 'rcand_selfsha',
          commitSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
          browserLauncher: createLoopbackSyntheticBrowserLauncher().launcher
        })
      ).rejects.toThrow(/VERIFICATION_COMMIT_SHA_SELF_REPORT_FORBIDDEN/)

      // 2. External HTTP + WebSocket requests are blocked, redacted, and CANNOT PASS
      const extDir = makeTempDir('ade-a03-ext-')
      const extDriver = createLoopbackSyntheticBrowserLauncher({
        injectExternalAttempt: 'https://public.example.com/tracker.js?token=secret123',
        injectWebSocketAttempt: 'wss://ws.example.com/live?auth=wssecret999'
      })
      const extRes = await runPlaywrightFeatureVerification({
        featureMap,
        checkIds: ['entry-and-create-persist'],
        baseUrl: site.baseUrl,
        outputDir: extDir,
        candidateRef: 'rcand_ext',
        browserLauncher: extDriver.launcher,
        beforeEachCheck: () => site.reset()
      })
      expect(extDriver.lastContextOptions()?.serviceWorkers).toBe('block')
      expect(extDriver.closedWebSockets().length).toBeGreaterThan(0)
      expect(extRes.environment.ok).toBe(false)
      expect(extRes.verdict).toBe('changes_required')
      expect(extRes.environment.blockedExternalRequests.some((u) => u.includes('public.example.com') && !u.includes('secret123'))).toBe(true)
      expect(extRes.environment.blockedExternalRequests.some((u) => u.includes('ws.example.com') && !u.includes('wssecret999'))).toBe(true)
      expect(extRes.manifest.artifacts.filter((a) => a.kind === 'screenshot')).toEqual([])

      // 3. Cross-origin redirect is caught step-by-step and CANNOT PASS
      const redirDir = makeTempDir('ade-a03-redir-')
      const redirDriver = createLoopbackSyntheticBrowserLauncher({
        injectRedirectUrl: 'https://evil.example.com/login'
      })
      const redirRes = await runPlaywrightFeatureVerification({
        featureMap,
        checkIds: ['entry-and-create-persist'],
        baseUrl: site.baseUrl,
        outputDir: redirDir,
        candidateRef: 'rcand_redir',
        browserLauncher: redirDriver.launcher,
        beforeEachCheck: () => site.reset()
      })
      expect(redirRes.verdict).toBe('changes_required')
      expect(redirRes.manifest.checks[0]?.error).toMatch(/FEATURE_MAP_ORIGIN_ESCAPE/)
      expect(redirRes.manifest.artifacts.filter((a) => a.kind === 'screenshot')).toEqual([])

      // 4. P0 real credential / PII leak on page: DOM is redacted, auto-screenshot is REFUSED (never falsely marked sanitized), and CANNOT PASS
      const credDir = makeTempDir('ade-a03-cred-')
      const credDriver = createLoopbackSyntheticBrowserLauncher({
        injectSensitiveText: 'user@example.com Authorization: Bearer supersecrettoken12345 Cookie: sid=prod_cookie_val sk-live1234567890abcdef'
      })
      const credRes = await runPlaywrightFeatureVerification({
        featureMap,
        checkIds: ['entry-and-create-persist'],
        baseUrl: site.baseUrl,
        outputDir: credDir,
        candidateRef: 'rcand_cred',
        browserLauncher: credDriver.launcher,
        beforeEachCheck: () => site.reset()
      })
      expect(credRes.verdict).toBe('changes_required')
      expect(credRes.manifest.checks[0]?.error).toMatch(/SENSITIVE_DATA_DETECTED/)
      expect(credRes.manifest.artifacts.filter((a) => a.kind === 'screenshot')).toEqual([])
      const domArtifact = credRes.manifest.artifacts.find((a) => a.kind === 'dom_snapshot')!
      const domText = readFileSync(join(credDir, domArtifact.relativePath), 'utf8')
      expect(domText).not.toContain('user@example.com')
      expect(domText).not.toContain('supersecrettoken12345')
      expect(domText).not.toContain('prod_cookie_val')
      expect(domText).not.toContain('sk-live1234567890abcdef')
      expect(domText).toContain('[REDACTED')
    } finally {
      await site.close()
    }
  })
})
