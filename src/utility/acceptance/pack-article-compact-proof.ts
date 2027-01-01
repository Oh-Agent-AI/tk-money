import { z } from 'zod'
import { buildReviewSegments } from '../workflow/article-review-segments'
import { digestOf, sha256Hex } from '../workflow/canonical'
import { parsePackJson } from '../workflow/pack-manifest'

const hash=z.string().regex(/^[a-f0-9]{64}$/)
const sourceFields=['sourceId','canonicalUrl','evidenceHash','materialSha256','retrievedAt','jurisdiction','locator'] as const
const rubric=['accuracy','scope','currentness','permission','readability','usefulness','duplicateScreening'] as const
const compactClaim=z.object({
  claimText:z.string().min(1),segmentAliases:z.array(z.string()).min(1).max(8),
  status:z.literal('supported'),reason:z.string().min(1)
}).strict()
const compactReview=z.object({
  schemaVersion:z.literal(4),projectionHash:hash,verdict:z.literal('pass'),jurisdiction:z.string(),
  rubric:z.object(Object.fromEntries(rubric.map(key=>[key,z.literal('pass')]))).strict(),
  reasons:z.array(z.string().min(1)).min(1),claims:z.array(compactClaim).min(1)
}).strict()

/** Read-only reconstruction of the admitted 3.1.0 Pack projection. No model
 * data is used as evidence. Matching Python field order also permits checking
 * the exact isolated-index stdout hash (LF, or CRLF in the Windows QA double). */
export function rebuildCompactArticleProjection(material:string,evidenceJson:string){
  const parsed=parsePackJson(Buffer.from(evidenceJson))
  if(!Array.isArray(parsed)||parsed.length!==1||!parsed[0]||typeof parsed[0]!=='object')throw Error('PACK_ARTICLE_COMPACT_SOURCE')
  const source=parsed[0] as Record<string,unknown>
  const segments=buildReviewSegments(material,evidenceJson)
  const refs=segments.map((segment,i)=>({
    alias:'s'+(i+1),startOffset:segment.startOffset,endOffset:segment.endOffset,
    segmentSha256:segment.segmentSha256,segmentId:segment.segmentId
  }))
  const proof={projectionVersion:1,sourceIdentityHash:digestOf(source),materialSha256:source.materialSha256,
    evidenceHash:source.evidenceHash,count:refs.length,refs}
  const projectionHash=digestOf(proof)
  const view={
    evidence:JSON.stringify({sourceId:source.sourceId,canonicalUrl:source.canonicalUrl,retrievedAt:source.retrievedAt,
      jurisdiction:source.jurisdiction,permission:source.permission,projectionHash,segmentCount:refs.length}),
    segments:JSON.stringify(segments.map((segment,i)=>({alias:refs[i]!.alias,text:segment.text}))),
    projectionProof:JSON.stringify({...proof,projectionHash})
  }
  const stdout=JSON.stringify(view)
  const outputHashes=[sha256Hex(stdout+'\n'),sha256Hex(stdout+'\r\n')]
  return {source,segments,refs,projectionHash,view,outputHashes}
}

/** Independently verify raw compact claims against exact original source and
 * require the enriched report to be precisely the host-expanded v3 ABI.
 * This is structural evidence verification; independent review and owner
 * approval still decide facts and publication. */
export function verifyCompactArticleReview(material:string,evidenceJson:string,candidateText:string,reportText:string){
  const projection=rebuildCompactArticleProjection(material,evidenceJson)
  const report=parsePackJson(Buffer.from(reportText)) as Record<string,unknown>
  if(!report||typeof report.modelOriginalReview!=='string')throw Error('PACK_ARTICLE_COMPACT_REPORT')
  const raw=compactReview.parse(parsePackJson(Buffer.from(report.modelOriginalReview)))
  if(raw.projectionHash!==projection.projectionHash||raw.jurisdiction!==projection.source.jurisdiction)throw Error('PACK_ARTICLE_COMPACT_PROJECTION')
  const candidate=z.object({title:z.string(),summary:z.string(),bodyMarkdown:z.string()}).parse(parsePackJson(Buffer.from(candidateText)))
  const units=new Set([candidate.title,candidate.summary,...candidate.bodyMarkdown.split('\n').map(line=>line.trim().replace(/^#+\s*/u,'')).filter(Boolean)])
  if(raw.claims.length!==units.size||new Set(raw.claims.map(c=>c.claimText)).size!==units.size||
      raw.claims.some(c=>!units.has(c.claimText)))throw Error('PACK_ARTICLE_COMPACT_COVERAGE')
  const aliases=new Map(projection.refs.map(({alias,...ref},i)=>[alias,{ref,segment:projection.segments[i]!}]))
  const resolved=raw.claims.map(claim=>{
    if(new Set(claim.segmentAliases).size!==claim.segmentAliases.length)throw Error('PACK_ARTICLE_COMPACT_ALIAS')
    const matches=claim.segmentAliases.map(alias=>{
      const match=aliases.get(alias)
      if(!match)throw Error('PACK_ARTICLE_COMPACT_ALIAS')
      return match
    })
    if(!matches.some(match=>match.segment.text.length>=12))throw Error('PACK_ARTICLE_COMPACT_ALIAS')
    return matches
  })
  const source=Object.fromEntries(sourceFields.map(key=>[key,projection.source[key]]))
  const claims=raw.claims.map((claim,i)=>({
    claimText:claim.claimText,status:claim.status,reason:claim.reason,
    segmentRefs:resolved[i]!.map(match=>match.ref),...source
  }))
  const expected={
    verdict:raw.verdict,jurisdiction:raw.jurisdiction,rubric:raw.rubric,reasons:raw.reasons,schemaVersion:3,
    claims,modelOriginalReview:report.modelOriginalReview,
    hostResolvedEvidence:resolved.map(list=>list.map(match=>match.segment)),compactProjectionHash:projection.projectionHash
  }
  if(digestOf(expected)!==digestOf(report))throw Error('PACK_ARTICLE_COMPACT_EXPANSION')
  return projection
}