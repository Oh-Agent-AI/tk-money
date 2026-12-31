import { digestOf } from './canonical'
import { buildReviewSegments, resolveArticleSegmentReview, adaptSegmentReviewForV2 } from './article-review-segments'

type Dict=Record<string,unknown>
const obj=(v:unknown):v is Dict=>!!v&&typeof v==='object'&&!Array.isArray(v)
const exact=(o:Dict, keys:string[])=>Object.keys(o).sort().join(',')===[...keys].sort().join(',')
/** The display index is scoped to the full immutable source identity and per-segment hashes.
 * The model picks compact 1-based refs only; the host retains, resolves and revalidates all
 * original SHA/offset/source metadata before applying the unchanged V2 hard gate.
 */
export function compactReviewIndex(material:unknown,evidence:unknown) {
 const segments=buildReviewSegments(material,evidence)
 return {sourceIndexDigest:digestOf(segments.map(s=>({segmentId:s.segmentId,segmentSha256:s.segmentSha256,startOffset:s.startOffset,endOffset:s.endOffset}))),paragraphs:segments.map((s,i)=>({index:i+1,text:s.text}))}
}
export function resolveCompactArticleReview(material:unknown,evidence:unknown,rawReview:string,candidate:unknown):string {
 if(typeof candidate!=='string'||typeof evidence!=='string')throw Error('compact source/candidate missing')
 const segments=buildReviewSegments(material,evidence)
 const index=compactReviewIndex(material,evidence)
 const records:unknown=JSON.parse(evidence)
 if(!Array.isArray(records)||records.length!==1||!obj(records[0]))throw Error('compact evidence invalid')
 const e=records[0]
 let raw:unknown
 try{raw=JSON.parse(rawReview)}catch{throw Error('compact review JSON invalid')}
 if(!obj(raw)||!exact(raw,['schemaVersion','sourceIndexDigest','verdict','rubric','reasons','claims'])||raw.schemaVersion!==4||raw.sourceIndexDigest!==index.sourceIndexDigest||
   !Array.isArray(raw.claims)||raw.claims.length<1||raw.claims.length>30)throw Error('compact index/schema mismatch')
 const claims=raw.claims.map(c=>{
   if(!obj(c)||!exact(c,['claimText','segmentIndexes','status','reason'])||typeof c.claimText!=='string'||!c.claimText.trim()||
     !Array.isArray(c.segmentIndexes)||c.segmentIndexes.length<1||c.segmentIndexes.length>8||
     c.segmentIndexes.some(i=>!Number.isSafeInteger(i)||i<1||i>segments.length)||new Set(c.segmentIndexes).size!==c.segmentIndexes.length)throw Error('compact claim/reference invalid')
   return {claimText:c.claimText,sourceId:e.sourceId,canonicalUrl:e.canonicalUrl,evidenceHash:e.evidenceHash,materialSha256:e.materialSha256,retrievedAt:e.retrievedAt,jurisdiction:e.jurisdiction,locator:e.locator,
       segmentRefs:c.segmentIndexes.map(i=>{const s=segments[i-1]!;return {segmentId:s.segmentId,segmentSha256:s.segmentSha256,startOffset:s.startOffset,endOffset:s.endOffset}}),status:c.status,reason:c.reason}
 })
 const expanded=JSON.stringify({schemaVersion:3,verdict:raw.verdict,jurisdiction:e.jurisdiction,rubric:raw.rubric,reasons:raw.reasons,claims})
 const resolved=JSON.parse(resolveArticleSegmentReview(material,evidence,expanded))
 return JSON.stringify({...resolved,compactOriginalReview:rawReview,compactCandidateDigest:digestOf(candidate)})
}
export function adaptCompactReviewForV2(inputs:Readonly<Dict>,outputs:Readonly<Dict>):Readonly<Dict>{
 if(typeof outputs.sourceReview!=='string')throw Error('compact output missing')
 const enriched:unknown=JSON.parse(outputs.sourceReview)
 if(!obj(enriched)||typeof enriched.compactOriginalReview!=='string')throw Error('compact original missing')
 const reconstructed=resolveCompactArticleReview(inputs.sourceMaterial,inputs.sourceEvidence,enriched.compactOriginalReview,outputs.articleCandidate)
 if(reconstructed!==outputs.sourceReview)throw Error('compact receipt/source/candidate changed')
 const {compactOriginalReview:_raw,compactCandidateDigest:_candidate,...segmentReview}=enriched
 return adaptSegmentReviewForV2(inputs,{...outputs,sourceReview:JSON.stringify(segmentReview)})
}
