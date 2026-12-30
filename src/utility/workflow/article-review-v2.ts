import { createHash } from 'node:crypto'

const SHA256 = /^[a-f0-9]{64}$/i
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
export const REVIEW_RUBRIC = ['accuracy','scope','currentness','permission','readability','usefulness','duplicateScreening'] as const
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const value = (v: unknown): v is string => typeof v === 'string' && !!v.trim()
const parse = (v: unknown): unknown => { try { return typeof v === 'string' ? JSON.parse(v) : null } catch { return null } }
const digest = (s: string): string => createHash('sha256').update(s).digest('hex')
const normal = (s: string): string => s.replace(/\p{P}/gu,'').replace(/\s+/gu,'').toLowerCase()
/** Scope: exact normalized candidate title/body only; no semantic/cross-platform claim. */
export function articleDuplicateKeys(value:unknown): {title:string;body:string}|null {
  const c=parse(value)
  return record(c)&&typeof c.title==='string'&&typeof c.bodyMarkdown==='string'
    ? {title:normal(c.title),body:normal(c.bodyMarkdown)} : null
}
const units = (s: string): string[] => s.split(/\n+/u).map(line => line.trim().replace(/^#+\s*/, '')).filter(Boolean)

/** Technical validation only. This cannot establish semantic entailment or authenticate arbitrary
 * user-supplied source metadata. V2 deliberately requires one frozen source text per article;
 * multi-source provenance needs per-source material bundles. Human acceptance remains canonical. */
export function checkArticleReviewV2(
  inputs: Readonly<Record<string,unknown>>,
  outputs: Readonly<Record<string,unknown>>,
  now = Date.now()
): string[] {
  const errors: string[]=[]
  const sourceMaterial=inputs.sourceMaterial
  const sourceEvidence=parse(inputs.sourceEvidence)
  const candidate=parse(outputs.articleCandidate)
  const review=parse(outputs.sourceReview)
  if (!value(sourceMaterial) || !Array.isArray(sourceEvidence) || sourceEvidence.length !== 1 || !record(sourceEvidence[0])) return ['v2 requires a single frozen source material and evidence record']
  const evidence=sourceEvidence[0]
  const {sourceId,canonicalUrl,evidenceHash,materialSha256,retrievedAt,permission,jurisdiction,locator}=evidence
  if (!value(sourceId) || !value(canonicalUrl) || !value(evidenceHash) || !SHA256.test(evidenceHash) ||
      !value(materialSha256) || materialSha256 !== digest(sourceMaterial) || !value(retrievedAt) ||
      !['public_authorized','licensed','own'].includes(String(permission)) || !value(jurisdiction) || !value(locator)) errors.push('source evidence identity/hash/permission/jurisdiction/locator invalid')
  try { const url=new URL(String(canonicalUrl)); if(url.protocol!=='https:'||url.username||url.password||url.hash) errors.push('source canonical URL invalid') } catch { errors.push('source canonical URL invalid') }
  const time=Date.parse(String(retrievedAt))
  if(!Number.isFinite(time)||time>now||now-time>MAX_AGE_MS) errors.push('source date missing, future or stale (>30 days)')
  if (!record(candidate)||!value(candidate.title)||!value(candidate.summary)||!value(candidate.bodyMarkdown)||
      candidate.locale!=='zh-CN'||!Array.isArray(candidate.sourceIds)||candidate.sourceIds.length!==1||
      candidate.sourceIds[0]!==sourceId||!Array.isArray(candidate.missingEvidence)||candidate.missingEvidence.length!==0) return [...errors, 'candidate malformed, missing evidence or source IDs mismatch']
  if (!record(review)||review.schemaVersion!==2||review.verdict!=='pass'||review.jurisdiction!==jurisdiction||
      !record(review.rubric)||REVIEW_RUBRIC.some(r=>review.rubric && (review.rubric as Record<string,unknown>)[r]!=='pass')||
      !Array.isArray(review.reasons)||!review.reasons.length||!review.reasons.every(value)||
      !Array.isArray(review.claims)||!review.claims.length||review.claims.length>30||outputs.reviewPassed!==true) return [...errors,'review invalid/failed/unknown or required rubric not fully passed']
  const substantiveUnits = [candidate.title,candidate.summary,...units(candidate.bodyMarkdown)]
  const bodyUnits=units(candidate.bodyMarkdown).map(normal)
  if (new Set(bodyUnits).size!==bodyUnits.length) errors.push('identical body unit duplicated')
  const allText=[candidate.title,candidate.summary,candidate.bodyMarkdown].join('\n')
  const covered=new Set<string>()
  for(const claim of review.claims){
    if(!record(claim)||!value(claim.claimText)||!allText.includes(claim.claimText)||
       claim.sourceId!==sourceId||claim.canonicalUrl!==canonicalUrl||claim.evidenceHash!==evidenceHash||
       claim.materialSha256!==materialSha256||claim.retrievedAt!==retrievedAt||claim.jurisdiction!==jurisdiction||
       claim.locator!==locator||!value(claim.quote)||claim.quote.length<12||claim.quote.length>320||
       !sourceMaterial.includes(claim.quote)||claim.status!=='supported'||!value(claim.reason)){
      errors.push('claim text/source/hash/date/jurisdiction/exact quote/verdict invalid'); continue
    }
    covered.add(claim.claimText)
  }
  for (const unit of substantiveUnits) if (!covered.has(unit)) errors.push('unreviewed candidate unit: '+unit.slice(0,48))
  return [...new Set(errors)]
}
