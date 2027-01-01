import { realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import type { ArticleCandidateManifest, Asset, Task } from '../../shared/contracts'
import { parseWorkflowDecisionApproval } from '../bot/workflow-decision-approval'
import { getPublishTarget } from '../publish/publish-targets'
import type { AdeStore } from '../db/store'
import { workflowAcceptanceRejectionReason } from '../db/task-lifecycle'
import { getTaskUnresolvedStopBlockReason } from '../db/stop-block-guard'
import { getWorkflowRun, listWorkflowItemOutputs } from '../db/workflow-runs'
import { deriveGovukSourceMaterial, isApprovedPublicAddress } from '../executor/govuk-source-adapter'
import { govukSourceProfile, keyForGovukPurpose } from '../executor/govuk-source-profiles'
import { requireGovukTaskPolicy } from '../executor/govuk-source-task'
import { canonicalJson, digestOf, sha256Hex } from '../workflow/canonical'
import { packBytesHash, readBoundedRegularFile } from '../workflow/pack-manifest'
import type { ReceiptStore } from '../workflow/receipts'
import { acceptedArtifactRejectionReason } from './accepted-artifact'
import { buildArticlePackage } from './content-package'
import { verifyCompactArticleReview } from './pack-article-compact-proof'

export const PACK_ARTICLE_ASSEMBLED = 'article.pack_assembled'
const MAX_OUTPUT = 256 * 1024
// Audited, immutable Pack editions only. Installation and exact plan approval
// still occur in the host; this bridge grants neither execution nor publication.
const supportedPacks = {
  '3.0.0': {
    manifestHash: 'afe9fedaafededa27021449acd11113e7f58c7a193b5cb9ad7513d471e70df42',
    contentHash: '9feef95bac429b1ba1aa296e140c812f1b4554a93d4d9a83724149a50281468c'
  },
  '3.1.0': {
    manifestHash: 'c57632b8c3027b1850588902ed90fb85772c22d977944ebeec122d1af08313a7',
    contentHash: '17f874a14dbdf59b7642cbdba1e1af6c4f2d4ff105b10509b192259ca9f1b6f9'
  },
  '3.2.0': {
    manifestHash: '9ad4be0c155025562cc4f3a517df7e6a09f0726dc1732135d520146bb92b5644',
    contentHash: 'd190cb7f5915861bced03c2c081f7541724c82705f36dc8c5b2c76c47f0d94d5'
  }
} as const
const compactPrograms = {
  '3.1.0':'1a105d9c2db47946669a966d303642a31e4ef319fd9f602129ea2c44993ba7ae',
  '3.2.0':'c81a5cd90bba847b24baee9b0515e5d62100889fd92f29b4f174c6583fcc4eb0'
} as const
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const ref = z.object({
  projectId: z.string(), artifactId: z.string(), version: z.number().int().positive(),
  sha256: hash, schema: z.string()
}).strict()
const inputs = z.object({ material: ref, evidence: ref }).strict()
const captureMetadata = z.object({
  outputKey: z.string(), executorId: z.literal('govuk_source_capture'),
  source: z.literal('pinned_https_official_source'), url: z.string(),
  policyId: z.string(), policyRevision: z.number(), rawPath: z.string(),
  rawSha256: hash, retrievedAt: z.string(), peerAddress: z.string(),
  transport: z.enum(['local_https', 'remote_ssh'])
})
const sourceRecord = z.object({
  sourceId: z.literal('govuk'), canonicalUrl: z.string(), retrievedAt: z.string(),
  evidenceHash: hash, materialSha256: hash, jurisdiction: z.string(),
  permission: z.literal('public_authorized'), locator: z.string().min(1), freshness: z.string().optional()
}).strict()

export const packArticleSelection = z.object({
  taskId: z.string().min(1), runId: z.string().min(1), candidateAssetId: z.string().min(1),
  candidateVersion: z.number().int().positive(),
  accountTrackId: z.string().min(1), targetId: z.string().min(1),
  policyVersion: z.string().min(1), categoryId: z.string().min(1)
}).strict()
export type PackArticleSelection = z.infer<typeof packArticleSelection>

function requireEvidence(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(`PACK_ARTICLE_EVIDENCE: ${reason}`)
}

function latestOwnerArtifactReview(store: AdeStore, task: Task, assets: readonly Asset[]) {
  const row = store.db.prepare(
    `SELECT id, actor, action, after_json FROM audit_logs WHERE project_id = ? AND task_id = ?
      AND action IN ('task.review_approved', 'task.review_rejected')
      ORDER BY created_at DESC, rowid DESC LIMIT 1`
  ).get(task.projectId, task.id)
  const ids = row && JSON.parse(String(row.after_json)).verifiedArtifactIds
  requireEvidence(task.status === 'done' && row?.actor === 'user' && row.action === 'task.review_approved' &&
    Array.isArray(ids) && assets.every(asset => ids.includes(asset.id)), 'current owner artifact review required')
  return String(row.id)
}

function readExact(path: string, expectedHash: string, limit = MAX_OUTPUT): Buffer {
  const bytes = readBoundedRegularFile(realpathSync.native(dirname(path)), [basename(path)], limit)
  requireEvidence(packBytesHash(bytes) === expectedHash, 'artifact bytes changed')
  return bytes
}

function readCapture(store: AdeStore, projectId: string, input: z.infer<typeof inputs>) {
  const readOutput = (key: keyof typeof input) => {
    const ref = input[key]
    const outputKey = key === 'material' ? 'sourceMaterial' : 'sourceEvidence'
    const asset = store.getAsset(ref.artifactId)
    requireEvidence(asset?.taskId && asset.runId && asset.kind === 'text' && asset.verificationStatus === 'verified' &&
      asset.versionNo === ref.version && asset.sha256 === ref.sha256 && ref.projectId === projectId &&
      ref.schema === `article.${key}@1` && !acceptedArtifactRejectionReason(store, projectId, asset),
    'capture asset identity or acceptance mismatch')
    const metadata = captureMetadata.parse(JSON.parse(asset.metadataJson))
    requireEvidence(metadata.outputKey === outputKey, 'capture output key mismatch')
    return { asset, metadata }
  }
  const material = readOutput('material')
  const evidence = readOutput('evidence')
  const assets = [material, evidence]
  const task = store.getTask(material.asset.taskId!)!
  const run = store.getAgentRun(material.asset.runId!)
  const meta = material.metadata
  const { outputKey: _materialKey, ...materialProvenance } = meta
  const { outputKey: _evidenceKey, ...evidenceProvenance } = evidence.metadata
  requireEvidence(task.execution?.executorId === 'govuk_source_capture' && task.taskType === 'research' &&
    task.agentRole === 'research' && !task.accountTrackId && !task.skuId && task.targetArtifactId === material.asset.id &&
    !getTaskUnresolvedStopBlockReason(store, task) && run?.taskId === task.id && run.projectId === projectId &&
    run.status === 'succeeded' && run.logPath && run.runtimeId === 'local_builtin' && store.listAgentRuns(task.id)[0]?.id === run.id &&
    evidence.asset.taskId === task.id && evidence.asset.runId === run.id &&
    assets.every(({ asset }) => run.artifactIds.includes(asset.id)) &&
    digestOf(materialProvenance) === digestOf(evidenceProvenance), 'capture run provenance mismatch')
  const reviewId = latestOwnerArtifactReview(store, task, assets.map(({ asset }) => asset))
  const policy = requireGovukTaskPolicy(store, task)
  const profile = govukSourceProfile(keyForGovukPurpose(policy.purpose)!)
  const captureDir = join(dirname(run.logPath), 'official-source')
  requireEvidence(material.asset.filePath === join(captureDir, 'sourceMaterial.txt') &&
    evidence.asset.filePath === join(captureDir, 'sourceEvidence.json') &&
    meta.rawPath === join(captureDir, 'source-response.html') &&
    realpathSync.native(captureDir) === join(realpathSync.native(dirname(run.logPath)), 'official-source'),
  'capture file layout mismatch')
  const materialBytes = readExact(material.asset.filePath, material.asset.sha256)
  const evidenceBytes = readExact(evidence.asset.filePath, evidence.asset.sha256)
  const [{ materialSha256, jurisdiction, ...source }] = z.tuple([sourceRecord]).parse(JSON.parse(evidenceBytes.toString('utf8')))
  const raw = readExact(meta.rawPath, meta.rawSha256, 1024 * 1024)
  const captureInputHash = sha256Hex(JSON.stringify({
    policyId: policy.id, revision: policy.revision, url: profile.url, rawSha256: meta.rawSha256, retrievedAt: meta.retrievedAt
  }))
  requireEvidence(meta.policyId === policy.id && meta.policyRevision === policy.revision &&
    meta.url === profile.url && source.canonicalUrl === profile.url && jurisdiction === profile.jurisdiction &&
    source.retrievedAt === meta.retrievedAt && Date.parse(source.retrievedAt) >= Date.parse(policy.decidedAt ?? '') &&
    Date.parse(source.retrievedAt) < Date.parse(policy.expiresAt) && Date.parse(source.retrievedAt) <= Date.now() &&
    source.evidenceHash === meta.rawSha256 && materialSha256 === material.asset.sha256 &&
    source.locator.includes(`permission evidence ${policy.evidenceRef}`) && isApprovedPublicAddress(meta.peerAddress) &&
    run.inputVersion === captureInputHash && assets.every(({ asset }) => asset.inputHash === captureInputHash) &&
    Buffer.from(deriveGovukSourceMaterial(raw)).equals(materialBytes), 'capture bytes or source permission mismatch')
  return { source, jurisdiction, material: materialBytes.toString("utf8"), evidenceJson: evidenceBytes.toString("utf8"), proof: { reviewId, runId: run.id, policy, input, meta } }
}

const qualityReceipt = z.object({
  projectId: z.string(), runId: z.string(), itemId: z.string(), revision: z.number(),
  operationKey: z.string(),
  ports: z.object({ candidate: hash, report: hash, pass: hash }),
  evidence: z.object({
    tool: z.enum(['article-gate@3.0.0','article-gate@3.1.0','article-gate@3.2.0']), verdict: z.literal('pass'), pack: z.unknown(),
    inputs, valueHash: hash, programHash: hash.optional()
  }),
  upstream: z.object({
    review: z.object({ key: z.string(), evidence: z.object({
      authorReceipt: z.string(), session: z.object({ role: z.literal('compliance') })
    }) }),
    draft: z.object({ key: z.string() })
  })
})
const articleCandidate = z.object({
  title: z.string(), summary: z.string().max(2_000), bodyMarkdown: z.string().max(100_000),
  locale: z.literal('zh-CN'), sourceIds: z.tuple([z.literal('govuk')]), missingEvidence: z.tuple([])
}).strict()

export function readPackArticle(store: AdeStore, projectId: string, selection: PackArticleSelection, receipts?: ReceiptStore) {
  const task = store.getTask(selection.taskId)
  const run = getWorkflowRun(store, selection.runId)
  const pack = run?.confirmed.pack
  const version = run?.kitVersion
  const edition = version === '3.0.0' || version === '3.1.0' || version === '3.2.0' ? supportedPacks[version] : undefined
  const compact = version === '3.1.0' || version === '3.2.0'
  requireEvidence(task?.projectId === projectId && task.execution?.executorId === 'workflow_kit' &&
    !getTaskUnresolvedStopBlockReason(store, task) && task.targetArtifactId === selection.candidateAssetId &&
    run?.projectId === projectId && run.taskId === task.id &&
    store.listWorkflowRuns({ taskId: task.id }).at(-1)?.id === run.id && !run.cancelRequestedAt &&
    run.kitId === 'article-production' && edition &&
    pack?.id === run.kitId && pack.version === version &&
    pack.manifestHash === edition.manifestHash && pack.contentHash === edition.contentHash &&
    run.items.length === 1 &&
    !workflowAcceptanceRejectionReason(store, task), 'current successful article Pack task and run required')
  requireEvidence(task.status === 'done', 'current owner artifact review required')
  const item = run.items[0]!
  if(version==='3.2.0')requireEvidence(run.confirmed.sections.inputs===digestOf(run.items.map(({itemId,input})=>({itemId,input}))) &&
    run.confirmed.planHash===digestOf(run.confirmed.sections),'confirmed editorial input digest mismatch')
  const rows = listWorkflowItemOutputs(store, run.id)
  const assets: Asset[] = []
  const output = (key: string) => {
    const row = rows.find(row => row.itemId === item.itemId && row.outputKey === key)
    const asset = row?.assetId ? store.getAsset(row.assetId) : null
    requireEvidence(row?.revision === run.revision && row.portSchema === 'string' && asset?.taskId === task.id &&
      asset.projectId === projectId && asset.kind === 'text' && asset.versionNo === row.assetVersion &&
      Buffer.byteLength(row.valueJson) === row.byteLength && row.byteLength <= MAX_OUTPUT &&
      sha256Hex(row.valueJson) === row.sha256 && !acceptedArtifactRejectionReason(store, projectId, asset),
    `registered ${key} output mismatch`)
    const meta = JSON.parse(asset.metadataJson)
    requireEvidence(meta.executorId === 'workflow_kit' && meta.workflowRunId === run.id &&
      meta.itemId === item.itemId && meta.revision === run.revision && meta.outputKey === key &&
      meta.outputKind === asset.kind && meta.outputSchema === row.portSchema && meta.outputDigest === row.sha256,
    `registered ${key} provenance mismatch`)
    const value: unknown = JSON.parse(row.valueJson)
    requireEvidence(typeof value === 'string' && canonicalJson(value) === row.valueJson &&
      readExact(asset.filePath, asset.sha256, MAX_OUTPUT + 1).equals(Buffer.from(value + '\n')),
    `exact ${key} output bytes required`)
    assets.push(asset)
    return { row, value, asset }
  }
  const candidate = output('articleCandidate')
  const report = output('sourceReview')
  const sealed = output('qualityReceipt')
  const reviewId = latestOwnerArtifactReview(store, task, assets)
  requireEvidence(candidate.asset.id === selection.candidateAssetId && candidate.asset.versionNo === selection.candidateVersion,
    'selected candidate version mismatch')
  const receipt = qualityReceipt.parse(JSON.parse(sealed.value))
  requireEvidence(receipt.projectId === projectId && receipt.runId === run.id && receipt.itemId === item.itemId &&
    receipt.revision === run.revision && receipt.evidence.tool === 'article-gate@' + version &&
    digestOf(receipt.evidence.pack) === digestOf(pack) &&
    receipt.evidence.valueHash === candidate.row.sha256 && receipt.ports.candidate === candidate.row.sha256 &&
    receipt.ports.report === report.row.sha256 && receipt.ports.pass === digestOf(true) &&
    receipt.upstream.review.evidence.authorReceipt === receipt.upstream.draft.key &&
    receipt.upstream.review.key !== receipt.upstream.draft.key &&
    digestOf(receipt.evidence.inputs) === digestOf({
      material: JSON.parse(String(item.input.sourceMaterial)), evidence: JSON.parse(String(item.input.sourceEvidence))
    }), 'checked Pack receipt mismatch')
  if (receipts) {
    const gate = receipts.lookup(receipt.operationKey)
    const reviewer = receipts.lookup(receipt.upstream.review.key)
    const author = receipts.lookup(receipt.upstream.draft.key)
    const sameItem = (intent: { projectId: string; runId: string; itemId: string }) =>
      intent.projectId === projectId && intent.runId === run.id && intent.itemId === item.itemId
    requireEvidence(gate.status === 'recorded' && sameItem(gate.intent) && gate.intent.stepId === 'gate' &&
      gate.intent.executorKey === 'article-gate@' + version &&
      (gate.receipt.output as { receipt?: unknown }).receipt === sealed.value &&
      reviewer.status === 'recorded' && sameItem(reviewer.intent) && reviewer.intent.stepId === 'review' &&
      (reviewer.receipt.output as { candidate?: unknown }).candidate === candidate.value &&
      (reviewer.receipt.output as { report?: unknown }).report === JSON.parse(report.value).modelOriginalReview &&
      author.status === 'recorded' && sameItem(author.intent) && author.intent.stepId === 'draft' &&
      (!compact || digestOf(JSON.parse((author.receipt.output as { draft: string }).draft)) === digestOf(JSON.parse(candidate.value))),
    'live host checker and reviewer receipts required')
  }

  const decisions = store.listApprovals(projectId).filter(approval => {
    if (approval.taskId !== task.id) return false
    const decision = parseWorkflowDecisionApproval(approval)
    return decision?.runId === run.id && decision.itemId === item.itemId &&
      decision.stepId === 'accept' && decision.revision === run.revision
  })
  const approval = decisions[0]
  const decision = approval && parseWorkflowDecisionApproval(approval)
  requireEvidence(decisions.length === 1 && approval?.status === 'approved' && decision?.decidedAction === 'approve' &&
    decision.candidateDigest === sealed.row.sha256 && ['accepted', 'duplicate'].includes(decision.relay?.status ?? ''),
  'owner approval of the exact workflow receipt required')
  const ownerDecision = store.db.prepare(
    `SELECT id FROM audit_logs WHERE project_id = ? AND task_id = ? AND actor = 'user'
      AND action = 'approval.approved' AND json_extract(metadata_json, '$.approvalId') = ? LIMIT 1`
  ).get(projectId, task.id, approval.id)
  requireEvidence(ownerDecision, 'workflow approval has no owner audit')
  const capture = readCapture(store, projectId, receipt.evidence.inputs)
  let compactProjectionHash: string | undefined
  if (compact) {
    const compactProgramHash=compactPrograms[version]
    const editorialScope=version==='3.2.0'?item.input.editorialScope:undefined
    requireEvidence(version!=='3.2.0'||typeof editorialScope==='string','confirmed editorial scope required')
    const reconstructed=verifyCompactArticleReview(capture.material,capture.evidenceJson,candidate.value,report.value,editorialScope as string|undefined)
    compactProjectionHash=reconstructed.projectionHash
    // Persisted quality receipt binds the exact original source/index. The
    // at-assembly live receipt checks below also prove the independent author,
    // reviewer and compact-index execution, never a caller-supplied proof.
    const rawUpstream=JSON.parse(sealed.value).upstream as Record<string, {key:string;evidence?:Record<string,unknown>}>
    const steps=['index','extract','facts-check','draft','review']
    requireEvidence(rawUpstream && Object.keys(rawUpstream).length===steps.length &&
      steps.every(step=>typeof rawUpstream[step]?.key==='string') &&
      new Set(steps.map(step=>rawUpstream[step]!.key)).size===steps.length &&
      receipt.evidence.programHash===compactProgramHash,'compact gate exact execution set mismatch')
    for(const [step,tool] of [['index','article-index@'+version],['facts-check','article-facts-check@'+version]] as const){
      const evidence=rawUpstream[step]!.evidence
      requireEvidence(evidence?.tool===tool && evidence.programHash===compactProgramHash &&
        digestOf(evidence.pack)===digestOf(pack) && digestOf(evidence.inputs)===digestOf(receipt.evidence.inputs),
      'compact source/tool proof mismatch')
    }
    const indexEvidence=rawUpstream.index!.evidence!
    requireEvidence(typeof indexEvidence.outputHash==='string' &&
      reconstructed.outputHashes.includes(indexEvidence.outputHash),'compact projection output hash mismatch')
    const authorSession=rawUpstream.draft!.evidence?.session as {role?:unknown;sessionId?:unknown;nativeSessionId?:unknown}|undefined
    const reviewerSession=rawUpstream.review!.evidence?.session as typeof authorSession
    requireEvidence(authorSession?.role==='creative' && reviewerSession?.role==='compliance' &&
      typeof authorSession.sessionId==='string' && typeof reviewerSession.sessionId==='string' &&
      authorSession.sessionId!==reviewerSession.sessionId &&
      typeof authorSession.nativeSessionId==='string' && typeof reviewerSession.nativeSessionId==='string' &&
      authorSession.nativeSessionId!==reviewerSession.nativeSessionId &&
      digestOf(rawUpstream.draft!.evidence?.pack)===digestOf(pack) &&
      digestOf(rawUpstream.review!.evidence?.pack)===digestOf(pack),'compact independent review session mismatch')
    if(receipts){
      const expectedKeys = new Set([receipt.operationKey, ...steps.map(step => rawUpstream[step]!.key)])
      const actualIntents = receipts.listIntents().filter(intent => intent.projectId===projectId &&
        intent.runId===run.id && intent.itemId===item.itemId)
      requireEvidence(actualIntents.length===expectedKeys.size &&
        actualIntents.every(intent=>expectedKeys.has(intent.operationKey)), 'compact unexpected execution intent')
      for(const step of steps){
        const expected=rawUpstream[step]!
        const live=receipts.lookup(expected.key)
        requireEvidence(live.status==='recorded' && live.intent.projectId===projectId && live.intent.runId===run.id &&
          live.intent.itemId===item.itemId && live.intent.stepId===step &&
          digestOf(live.receipt.evidence)===digestOf(expected.evidence),'compact live upstream receipt mismatch')
        if(step==='index')requireEvidence(live.intent.executorKey==='article-index@'+version &&
          digestOf(live.receipt.output)===digestOf(reconstructed.view),'compact live projection bytes mismatch')
        if(step==='facts-check')requireEvidence(live.intent.executorKey==='article-facts-check@'+version,'compact live facts check mismatch')
      }
    }
  }
  const account = store.getAccountTrack(selection.accountTrackId)
  const target = getPublishTarget(store, selection.accountTrackId)
  requireEvidence(account?.projectId === projectId && account.platform === 'discourse' && account.capabilities.canPublish &&
    (!task.accountTrackId || task.accountTrackId === account.id) && target?.projectId === projectId &&
    target.id === selection.targetId && target.policyVersion === selection.policyVersion &&
    target.categoryId === selection.categoryId && target.mode === 'review_then_publish' && !target.autoPublishEnabled,
  'explicit current Discourse destination required')
  const { title, summary, bodyMarkdown, locale } = articleCandidate.parse(JSON.parse(candidate.value))
  const manifest = buildArticlePackage({
    title, summary, bodyMarkdown, locale, categoryKey: target.categoryId, tags: [],
    jurisdictions: [capture.jurisdiction], sources: [capture.source], checkedAt: sealed.row.createdAt,
    attribution: { authorId: 'article-production@' + version, editorialDisclosure: 'AI-assisted article with independent compliance check and owner review.' }
  })
  requireEvidence(manifest.title === title && manifest.summary === summary && manifest.bodyMarkdown === bodyMarkdown,
    'package would change the checked article')
  const proof = digestOf({
    selection, reviewId, approvalId: approval.id, decisionAuditId: ownerDecision.id, candidate: candidate.row.sha256,
    report: report.row.sha256, receipt: sealed.row.sha256,
    assets: assets.map(({ id, versionNo, sha256 }) => ({ id, versionNo, sha256 })),
    capture: capture.proof, target, contentHash: manifest.contentHash,
    ...(compactProjectionHash === undefined ? {} : { compactProjectionHash })
  })
  return { manifest, proof }
}

const packArticleAssemblyRecord = z.object({
  selection: packArticleSelection, proof: hash, assetId: z.string(), version: z.number(), fileHash: hash
}).strict()

export function getPackArticleAssembly(store: AdeStore, projectId: string, producerId: string) {
  const row = store.db.prepare(
    `SELECT after_json FROM audit_logs WHERE project_id = ? AND task_id = ?
       AND actor = 'host' AND action = ? ORDER BY rowid DESC LIMIT 1`
  ).get(projectId, producerId, PACK_ARTICLE_ASSEMBLED)
  return row ? packArticleAssemblyRecord.parse(JSON.parse(String(row.after_json))) : null
}

/** Recheck the original assembly on the existing publish approval and dispatch path. */
export function assertPackArticlePackage(
  store: AdeStore, producer: Task, asset: Asset, manifest: ArticleCandidateManifest, accountId: string
): void {
  const record = getPackArticleAssembly(store, producer.projectId, producer.id)
  if (!record) {
    let fromPack = false
    try { fromPack = JSON.parse(asset.metadataJson || '{}')?.source === 'article_pack' } catch { /* legacy metadata */ }
    if (!fromPack) return
    throw new Error('PACK_ARTICLE_PACKAGE_STALE: missing host assembly record')
  }
  const { selection } = record
  const current = readPackArticle(store, producer.projectId, selection)
  if (record.proof !== current.proof || record.assetId !== asset.id || record.version !== asset.versionNo ||
      record.fileHash !== asset.sha256 || current.manifest.contentHash !== manifest.contentHash ||
      producer.inputRefs?.length !== 1 || producer.inputRefs[0] !== selection.candidateAssetId ||
      producer.accountTrackId !== accountId ||
      selection.accountTrackId !== accountId) {
    throw new Error('PACK_ARTICLE_PACKAGE_STALE: package, source, owner review or destination changed')
  }
}
