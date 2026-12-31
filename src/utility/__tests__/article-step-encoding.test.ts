import { describe, it, expect } from 'vitest'
import { articleV21TransportOutput, ARTICLE_V21_REVIEW_RESPONSE_FORMAT } from '../workflow/article-step-encoding'
describe('article v2.1 transport encoding (not review acceptance)',()=>{
 it('preserves raw writer text with quotes and linebreaks without asking the model to escape it',()=>{
  const text='标题「入学」\n他说 "quoted words"\n正文'
  expect(JSON.parse(articleV21TransportOutput('draft',text))).toEqual({draft:text})
  expect(JSON.parse(articleV21TransportOutput('extract',text))).toEqual({facts:text})
 })
 it('only serializes semantic objects, leaves negative verdict intact and rejects malformed output',()=>{
  const a={title:'example "quote"',bodyMarkdown:'line\nline'}, r={verdict:'fail',claims:[{status:'insufficient'}]}
  const wire=JSON.parse(articleV21TransportOutput('compliance',JSON.stringify({articleCandidate:a,sourceReview:r,reviewPassed:false})))
  expect(JSON.parse(wire.articleCandidate)).toEqual(a);expect(JSON.parse(wire.sourceReview)).toEqual(r);expect(wire.reviewPassed).toBe(false)
  expect(()=>articleV21TransportOutput('compliance','{bad')).toThrow()
  expect(()=>articleV21TransportOutput('compliance',JSON.stringify({articleCandidate:'{}',sourceReview:r,reviewPassed:true}))).toThrow()
  expect(ARTICLE_V21_REVIEW_RESPONSE_FORMAT.json_schema.schema.properties.articleCandidate).toMatchObject({type:'object'})
 })
})
