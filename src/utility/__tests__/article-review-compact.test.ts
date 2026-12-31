import { describe,it,expect } from 'vitest'
import { compactReviewIndex,resolveCompactArticleReview,adaptCompactReviewForV2 } from '../workflow/article-review-compact'
import { buildReviewSegments } from '../workflow/article-review-segments'
import { checkArticleReviewV2 } from '../workflow/article-review-v2'
import { GOVUK_INPUTS,GOVUK_EVIDENCE,GOVUK_MATERIAL } from './fixtures/article-review-v2'
import { segmentFixture } from './fixtures/article-review-segments'
const now=Date.parse('2026-12-31T00:00:00Z')
function fixture(bad=false){
 const f=segmentFixture(bad), segments=buildReviewSegments(GOVUK_MATERIAL,GOVUK_INPUTS.sourceEvidence),index=compactReviewIndex(GOVUK_MATERIAL,GOVUK_INPUTS.sourceEvidence)
 const review={schemaVersion:4,sourceIndexDigest:index.sourceIndexDigest,verdict:f.review.verdict,rubric:f.review.rubric,reasons:f.review.reasons,claims:f.review.claims.map(c=>({
   claimText:c.claimText,segmentIndexes:c.segmentRefs.map(r=>segments.findIndex(s=>s.segmentId===r.segmentId)+1),status:c.status,reason:c.reason
 }))}
 return {...f,compact:review}
}
function resolve(f:ReturnType<typeof fixture>){
 return resolveCompactArticleReview(GOVUK_MATERIAL,GOVUK_INPUTS.sourceEvidence,JSON.stringify(f.compact),f.outputs.articleCandidate)
}
describe('2.2 compact immutable index with unchanged article quality gate',()=>{
 it('preserves full immutable source refs, original compact semantic report and candidate binding',()=>{
  const f=fixture(),resolved=resolve(f),enriched=JSON.parse(resolved)
  expect(enriched.compactOriginalReview).toBe(JSON.stringify(f.compact))
  expect(enriched.hostResolvedEvidence[0][0].segmentSha256).toBeTruthy()
  expect(checkArticleReviewV2(GOVUK_INPUTS,adaptCompactReviewForV2(GOVUK_INPUTS,{...f.outputs,sourceReview:resolved}),now)).toEqual([])
  const bad=fixture(true),badResult=resolve(bad)
  expect(checkArticleReviewV2(GOVUK_INPUTS,adaptCompactReviewForV2(GOVUK_INPUTS,{...bad.outputs,sourceReview:badResult,reviewPassed:true}),now)).not.toEqual([])
 })
 it('rejects foreign/stale index, out-of-range/duplicate/empty refs, and model-supplied host metadata',()=>{
  const f=fixture()
  const old=JSON.stringify([{...GOVUK_EVIDENCE,retrievedAt:'2026-12-29T20:58:08.285Z'}])
  expect(compactReviewIndex(GOVUK_MATERIAL,old).sourceIndexDigest).not.toBe(f.compact.sourceIndexDigest)
  expect(()=>resolveCompactArticleReview(GOVUK_MATERIAL,old,JSON.stringify(f.compact),f.outputs.articleCandidate)).toThrow()
  for(const refs of [[],[0],[999],[1,1],[1.5]]){
   const mutated=fixture();mutated.compact.claims[0]!.segmentIndexes=refs;expect(()=>resolve(mutated)).toThrow()
  }
  const extra=fixture();(extra.compact.claims[0] as Record<string,unknown>).quote='fake';expect(()=>resolve(extra)).toThrow()
 })
 it('rejects tampered candidate or evidence and preserves missing claim coverage checks',()=>{
  const f=fixture(),resolved=resolve(f),tampered=JSON.parse(resolved);tampered.hostResolvedEvidence[0][0].text='fake'
  expect(()=>adaptCompactReviewForV2(GOVUK_INPUTS,{...f.outputs,sourceReview:JSON.stringify(tampered)})).toThrow()
  expect(()=>adaptCompactReviewForV2(GOVUK_INPUTS,{...f.outputs,sourceReview:resolved,articleCandidate:f.outputs.articleCandidate+' '})).toThrow()
  const missing=fixture();missing.compact.claims.pop();const missingResult=resolve(missing)
  expect(checkArticleReviewV2(GOVUK_INPUTS,adaptCompactReviewForV2(GOVUK_INPUTS,{...missing.outputs,sourceReview:missingResult}),now)).not.toEqual([])
 })
})
