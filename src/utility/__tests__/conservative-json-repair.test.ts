import { describe,it,expect } from 'vitest'
import { repairModelJson } from '../runtime/conservative-json-repair'
import { validateCompactReviewWire } from '../workflow/article-review-wire-schema'
import { compactReviewIndex,resolveCompactArticleReview,adaptCompactReviewForV2 } from '../workflow/article-review-compact'
import { buildReviewSegments } from '../workflow/article-review-segments'
import { checkArticleReviewV2 } from '../workflow/article-review-v2'
import { GOVUK_INPUTS,GOVUK_MATERIAL } from './fixtures/article-review-v2'
import { segmentFixture } from './fixtures/article-review-segments'
function replay(raw:string,edits:ReturnType<typeof repairModelJson>['edits']){
  for(const e of [...edits].sort((a,b)=>b.offset-a.offset))raw=raw.slice(0,e.offset)+e.insert+raw.slice(e.offset+e.deleteCount)
  return raw
}
describe('bounded syntax-only model JSON repair',()=>{
 it.each([
   ['{"a":1,}',{a:1},'trailing_comma'],
   ['{"a":1 "b":false}',{a:1,b:false},'missing_comma'],
   ['{"a":[1 2 3]}',{a:[1,2,3]},'missing_comma'],
   ['{"a":[{"b":true}{"c":null}]}',{a:[{b:true},{c:null}]},'missing_comma'],
   ['{"a":"a\nb\tc"}',{a:'a\nb\tc'},'literal_control'],
   ['\uFEFF{"e":false}',{e:false},'bom'],
   ['```json\n{"e":false}\n```',{e:false},'single_code_fence']
 ])('repairs complete values %s while retaining auditable byte edits',(raw,expected,kind)=>{
   const r=repairModelJson(raw as string);expect(r.value).toEqual(expected);expect(r.edits.some(e=>e.kind===kind)).toBe(true)
   expect(replay(raw as string,r.edits)).toBe(r.text);expect(r.originalSha256).not.toBe(r.repairedSha256)
 })
 it('does not modify valid quoted punctuation, backslashes, escaped quotes, Unicode, or booleans',()=>{
   const raw=JSON.stringify({a:'literal , } ] "quote" \\ text 中文 😄',reviewPassed:false})
   const r=repairModelJson(raw);expect(r.text).toBe(raw);expect(r.edits).toEqual([]);expect(r.value).toEqual(JSON.parse(raw));expect(r.originalSha256).toBe(r.repairedSha256)
 })
 it.each(['{"a":','{"a":[1,2','{"a":"unfinished','{"a":1 "b"}','{"a" 1}','{"a":1,,}','{"a":01}','{"a":NaN}','{"a":truefalse}','{"a":1e999}','{"a":"a\\q"}','{"a":"a"b"}','{"a":1,"a":2}','{"a":1,"\\u0061":2}','{"__proto__":{}}','before {"a":1}','{"a":1} after','{"a":1} {"a":2}','```json\n{"a":1}', '42', '["a""b"]','{"a":1\n"b":','{"a":"x\u0000"}'])('rejects ambiguous/truncated/unsafe input %s',raw=>expect(()=>repairModelJson(raw)).toThrow())
 it('bounds edit count, bytes and nesting',()=>{
   expect(()=>repairModelJson('{"a":['+Array.from({length:20},()=>'1').join(' ')+']}')).toThrow('EDIT_LIMIT')
   expect(()=>repairModelJson('{"a":"'+ 'x'.repeat(130*1024)+'"}')).toThrow('SIZE')
   expect(()=>repairModelJson('['.repeat(60)+']'.repeat(60))).toThrow('DEPTH')
 })
 it('repair cannot fabricate required fields or change negative review decisions',()=>{
   const result=repairModelJson('{"reviewPassed":false,}')
   expect(result.value).toEqual({reviewPassed:false})
   expect(()=>validateCompactReviewWire(result.value)).toThrow()
   expect(()=>validateCompactReviewWire({reviewPassed:'true',articleCandidate:{},sourceReview:{}})).toThrow()
 })
 it('repairs a missing delimiter in a full compact report, then original evidence gate still rejects unsupported claim',()=>{
   for(const bad of [false,true]){
     const f=segmentFixture(bad),segments=buildReviewSegments(GOVUK_MATERIAL,GOVUK_INPUTS.sourceEvidence)
     const review={schemaVersion:4,sourceIndexDigest:compactReviewIndex(GOVUK_MATERIAL,GOVUK_INPUTS.sourceEvidence).sourceIndexDigest,verdict:f.review.verdict,rubric:f.review.rubric,reasons:f.review.reasons,claims:f.review.claims.map(c=>({claimText:c.claimText,segmentIndexes:c.segmentRefs.map(r=>segments.findIndex(s=>s.segmentId===r.segmentId)+1),status:c.status,reason:c.reason}))}
     const original=JSON.stringify({articleCandidate:JSON.parse(f.outputs.articleCandidate),sourceReview:review,reviewPassed:f.outputs.reviewPassed})
     const damaged=original.replace(',"sourceReview"','\n"sourceReview"')
     const repaired=repairModelJson(damaged);expect(repaired.text).toBe(original.replace(',"sourceReview"',',\n"sourceReview"'))
     const wire=validateCompactReviewWire(repaired.value)
     const resolved=resolveCompactArticleReview(GOVUK_MATERIAL,GOVUK_INPUTS.sourceEvidence,wire.sourceReview,wire.articleCandidate)
     const errors=checkArticleReviewV2(GOVUK_INPUTS,adaptCompactReviewForV2(GOVUK_INPUTS,{...wire,sourceReview:resolved}),Date.parse('2026-12-31T00:00:00Z'))
     expect(errors.length===0).toBe(!bad)
   }
 })
})
