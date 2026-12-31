import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { REVIEW_RUBRIC } from '../../workflow/article-review-v2'

// Actual previously authorized GOV.UK browser DOM-derived material; synthetic candidates/reviewer outputs.
export const GOVUK_MATERIAL=readFileSync(join(__dirname,'article-review-v2','govuk-source-material.txt'),'utf8')
export const GOVUK_EVIDENCE={sourceId:'govuk',canonicalUrl:'https://www.gov.uk/schools-admissions/how-to-apply',
  retrievedAt:'2026-12-30T20:58:08.285Z',evidenceHash:'690919924c42e6bddfcf4890845beebe805ad57e19dbdd87589e1b0b77b484e8',
  materialSha256:createHash('sha256').update(GOVUK_MATERIAL).digest('hex'),permission:'public_authorized',jurisdiction:'England',locator:'Moving to another area; OGL v3 except third-party'}
export const GOVUK_INPUTS={sourceMaterial:GOVUK_MATERIAL,sourceEvidence:JSON.stringify([GOVUK_EVIDENCE])}
export function articleReviewFixture(bad=false){
  const title='英格兰跨区正常择校申请'
  const summary='正常跨区申请仍走住家所在 council。'
  const body=bad?'海外申请也必须走目前住家所在 council。':'从国外申请时联系计划居住地 council。'
  const sourceQuote='You apply through your local council even if you’re applying for schools in another council area or you’ve just moved to England.'
  const abroadQuote='If you’re applying from another country, contact the local council in the area where you’re going to live.'
  const claims=[title,summary,body].map((claimText,i)=>({claimText,...GOVUK_EVIDENCE,quote:i===2?abroadQuote:sourceQuote,
    status:bad&&i===2?'contradicted':'supported',reason:bad&&i===2?'原文要求拟居住地，而非现居住地。':'该段明确区分适用申请路径。'}))
  const candidate={title,summary,bodyMarkdown:body,locale:'zh-CN',sourceIds:['govuk'],missingEvidence:[]}
  const review={schemaVersion:2,verdict:bad?'fail':'pass',jurisdiction:'England',rubric:Object.fromEntries(REVIEW_RUBRIC.map(k=>[k,bad&&k==='accuracy'?'fail':'pass'])),reasons:['逐条核对跨区与海外路径，不批准发布。'],claims}
  return {candidate,review,outputs:{articleCandidate:JSON.stringify(candidate),sourceReview:JSON.stringify(review),reviewPassed:!bad}}
}
