import { describe,expect,it } from 'vitest'
import { buildReviewSegments,resolveReviewSegment,resolveArticleSegmentReview,adaptSegmentReviewForV2 } from '../workflow/article-review-segments'
import { checkArticleReviewV2 } from '../workflow/article-review-v2'
import { articleReviewFixture,GOVUK_INPUTS,GOVUK_EVIDENCE,GOVUK_MATERIAL } from './fixtures/article-review-v2'
import { createHash } from 'node:crypto'
const now=Date.parse('2026-12-31T00:00:00Z')
import { segmentFixture } from './fixtures/article-review-segments'
describe('2.1 immutable host segment references',()=>{
  it('stable IDs bind full source version and exact unmodified UTF-16 ranges',()=>{
    const segments=buildReviewSegments(GOVUK_MATERIAL,GOVUK_INPUTS.sourceEvidence)
    expect(segments).toEqual(buildReviewSegments(GOVUK_MATERIAL,GOVUK_INPUTS.sourceEvidence))
    for(const s of segments){
      expect(GOVUK_MATERIAL.slice(s.startOffset,s.endOffset)).toBe(s.text)
      expect(createHash('sha256').update(s.text).digest('hex')).toBe(s.segmentSha256)
    }
    const foreign=buildReviewSegments(GOVUK_MATERIAL,JSON.stringify([{...GOVUK_EVIDENCE,canonicalUrl:'https://example.test/other'}]))
    expect(foreign[0]!.segmentId).not.toBe(segments[0]!.segmentId)
    const old=buildReviewSegments(GOVUK_MATERIAL,JSON.stringify([{...GOVUK_EVIDENCE,retrievedAt:'2026-12-29T20:58:08.285Z'}]))
    expect(old[0]!.segmentId).not.toBe(segments[0]!.segmentId)
  })
  it('exact host-resolved review passes unchanged v2 gate; raw model review preserved; contradicted rejected',()=>{
    const f=segmentFixture()
    const resolved=resolveArticleSegmentReview(GOVUK_MATERIAL,GOVUK_INPUTS.sourceEvidence,f.outputs.sourceReview)
    const report=JSON.parse(resolved)
    expect(report.modelOriginalReview).toBe(f.outputs.sourceReview)
    expect(report.hostResolvedEvidence[2][0].text).toContain('If you’re applying from another country')
    const output=adaptSegmentReviewForV2(GOVUK_INPUTS,{...f.outputs,sourceReview:resolved})
    expect(checkArticleReviewV2(GOVUK_INPUTS,output,now)).toEqual([])
    const bad=segmentFixture(true),badResolved=resolveArticleSegmentReview(GOVUK_MATERIAL,GOVUK_INPUTS.sourceEvidence,bad.outputs.sourceReview)
    expect(checkArticleReviewV2(GOVUK_INPUTS,adaptSegmentReviewForV2(GOVUK_INPUTS,{...bad.outputs,sourceReview:badResolved,reviewPassed:true}),now)).not.toEqual([])
  })
  it.each(['segmentId','segmentSha256','startOffset','endOffset'] as const)('rejects forged %s',(key)=>{
    const f=segmentFixture()
    ;(f.review.claims[0]!.segmentRefs[0] as Record<string,unknown>)[key]=key.endsWith('Offset')?-1:'forged'
    expect(()=>resolveArticleSegmentReview(GOVUK_MATERIAL,GOVUK_INPUTS.sourceEvidence,JSON.stringify(f.review))).toThrow()
  })
  it('rejects foreign/old ID, source hash mismatch, cross-segment ranges and no ref/free quote',()=>{
    const segments=buildReviewSegments(GOVUK_MATERIAL,GOVUK_INPUTS.sourceEvidence)
    const {text,...ref}=segments[0]!
    const foreign=buildReviewSegments(GOVUK_MATERIAL,JSON.stringify([{...GOVUK_EVIDENCE,sourceId:'different'}]))
    const old=buildReviewSegments(GOVUK_MATERIAL,JSON.stringify([{...GOVUK_EVIDENCE,retrievedAt:'2026-12-29T20:58:08.285Z'}]))
    expect(()=>resolveReviewSegment(segments,{...ref,segmentId:foreign[0]!.segmentId})).toThrow()
    expect(()=>resolveReviewSegment(segments,{...ref,segmentId:old[0]!.segmentId})).toThrow()
    expect(()=>resolveReviewSegment(segments,{...ref,endOffset:segments[1]!.endOffset})).toThrow()
    expect(()=>buildReviewSegments(GOVUK_MATERIAL+' changed',GOVUK_INPUTS.sourceEvidence)).toThrow()
    const noRef=segmentFixture();noRef.review.claims[0]!.segmentRefs=[]
    expect(()=>resolveArticleSegmentReview(GOVUK_MATERIAL,GOVUK_INPUTS.sourceEvidence,JSON.stringify(noRef.review))).toThrow()
    const fakeQuote=segmentFixture();(fakeQuote.review.claims[0] as Record<string,unknown>).quote='fake'
    expect(()=>resolveArticleSegmentReview(GOVUK_MATERIAL,GOVUK_INPUTS.sourceEvidence,JSON.stringify(fakeQuote.review))).toThrow()
  })
  it('rejects tampered host-enriched report even if refs still match, and raw model host-field injection',()=>{
    const f=segmentFixture()
    const resolved=resolveArticleSegmentReview(GOVUK_MATERIAL,GOVUK_INPUTS.sourceEvidence,f.outputs.sourceReview)
    const changed=JSON.parse(resolved);changed.hostResolvedEvidence[0][0].text='fake'
    expect(()=>adaptSegmentReviewForV2(GOVUK_INPUTS,{...f.outputs,sourceReview:JSON.stringify(changed)})).toThrow()
    expect(()=>resolveArticleSegmentReview(GOVUK_MATERIAL,GOVUK_INPUTS.sourceEvidence,JSON.stringify({...f.review,hostResolvedEvidence:[]}))).toThrow()
  })
})
