import { z } from 'zod'
const verdict=z.enum(['pass','fail','unknown'])
const rubric=z.object({accuracy:verdict,scope:verdict,currentness:verdict,permission:verdict,readability:verdict,usefulness:verdict,duplicateScreening:verdict}).strict()
const claim=z.object({claimText:z.string().min(1),segmentIndexes:z.array(z.number().int().positive()).min(1).max(8),status:z.enum(['supported','contradicted','insufficient']),reason:z.string().min(1)}).strict()
const candidate=z.object({title:z.string().min(1),summary:z.string().min(1),bodyMarkdown:z.string().min(1),locale:z.literal('zh-CN'),sourceIds:z.array(z.string().min(1)).length(1),missingEvidence:z.array(z.string())}).strict()
const review=z.object({schemaVersion:z.literal(4),sourceIndexDigest:z.string().regex(/^[a-f0-9]{64}$/i),verdict,rubric,reasons:z.array(z.string().min(1)).min(1),claims:z.array(claim).min(1).max(30)}).strict()
const wire=z.object({articleCandidate:z.union([candidate,z.string()]),sourceReview:z.union([review,z.string()]),reviewPassed:z.boolean()}).strict()
/** Strict validation, no defaults, coercion, insertion or inferred facts.
 * Preserve pre-existing string ports; normalize semantic object ports losslessly.
 */
export function validateCompactReviewWire(input:unknown):{articleCandidate:string;sourceReview:string;reviewPassed:boolean}{
 const r=wire.parse(input)
 const c=typeof r.articleCandidate==='string'?r.articleCandidate:JSON.stringify(r.articleCandidate)
 const v=typeof r.sourceReview==='string'?r.sourceReview:JSON.stringify(r.sourceReview)
 candidate.parse(JSON.parse(c));review.parse(JSON.parse(v))
 return {articleCandidate:c,sourceReview:v,reviewPassed:r.reviewPassed}
}
