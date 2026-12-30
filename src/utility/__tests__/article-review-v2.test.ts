import {describe,expect,it} from 'vitest'
import {checkArticleReviewV2} from '../workflow/article-review-v2'
import {articleReviewFixture,GOVUK_INPUTS,GOVUK_EVIDENCE} from './fixtures/article-review-v2'
import {builtinKitCatalog} from '../kits'
const now=Date.parse('2026-12-31T00:00:00Z')
describe('Article v2 technical quality gate (real GOV.UK source, synthetic reviewer)',()=>{
 it('keeps immutable v1 and compiles explicit role v2',()=>{
   expect(builtinKitCatalog().lookup('article-production','1.0.0').status).toBe('ok')
   const v2=builtinKitCatalog().lookup('article-production','2.0.0')
   expect(v2.status).toBe('ok')
   if(v2.status==='ok') expect(v2.summary.available).toBe(true)
 })
 it('supports clean cross-council article, rejects actual contrary scope even with true reviewPassed',()=>{
   expect(checkArticleReviewV2(GOVUK_INPUTS,articleReviewFixture().outputs,now)).toEqual([])
   const bad=articleReviewFixture(true)
   expect(checkArticleReviewV2(GOVUK_INPUTS,{...bad.outputs,reviewPassed:true},now)).not.toEqual([])
 })
 it.each(['sourceId','canonicalUrl','evidenceHash','materialSha256','retrievedAt','jurisdiction','quote','claimText','status','locator','reason'])('rejects corrupted claim %s',(key)=>{
   const {review,outputs}=articleReviewFixture()
   ;(review.claims[2] as Record<string,unknown>)[key]=key==='reason'?'':'fabricated'
   expect(checkArticleReviewV2(GOVUK_INPUTS,{...outputs,sourceReview:JSON.stringify(review)},now)).not.toEqual([])
 })
 it('rejects missing/unknown permissions, stale source, malformed JSON, unsupported body unit, no pass',()=>{
   const {candidate,outputs}=articleReviewFixture()
   for(const evidence of [{...GOVUK_EVIDENCE,permission:'unknown'},{...GOVUK_EVIDENCE,retrievedAt:'2020-01-01'},{...GOVUK_EVIDENCE,materialSha256:''}]){
     expect(checkArticleReviewV2({...GOVUK_INPUTS,sourceEvidence:JSON.stringify([evidence])},outputs,now)).not.toEqual([])
   }
   expect(checkArticleReviewV2(GOVUK_INPUTS,{...outputs,sourceReview:'{bad'},now)).not.toEqual([])
   expect(checkArticleReviewV2(GOVUK_INPUTS,{...outputs,articleCandidate:JSON.stringify({...candidate,bodyMarkdown:candidate.bodyMarkdown+'\n保证录取。'})},now)).not.toEqual([])
   expect(checkArticleReviewV2(GOVUK_INPUTS,{...outputs,reviewPassed:false},now)).not.toEqual([])
 })
})
