import { buildReviewSegments } from '../../workflow/article-review-segments'
import { articleReviewFixture,GOVUK_INPUTS } from './article-review-v2'
export function segmentFixture(bad=false) {
  const f=articleReviewFixture(bad), segments=buildReviewSegments(GOVUK_INPUTS.sourceMaterial,GOVUK_INPUTS.sourceEvidence)
  const review={...f.review,schemaVersion:3,claims:f.review.claims.map(c=>{
    const {quote,...claim}=c
    const segment=segments.find(s=>s.text.includes(quote))!
    if(!segment)throw Error('fixture source quote unavailable')
    const {text,...ref}=segment
    return {...claim,segmentRefs:[ref]}
  })}
  return {...f,review,outputs:{...f.outputs,sourceReview:JSON.stringify(review)}}
}
