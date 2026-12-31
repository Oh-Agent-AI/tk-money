/** Explicit transport codec for article-production 2.1 local chat-completions adapters.
 *  Does not grant review approval or modify the host review gate.
 *  Single-string steps carry raw text; the review model provides JSON objects,
 *  which the host serializes losslessly to the original V2.1 string outputs.
 */
export type ArticleStepRole = 'extract' | 'draft' | 'compliance'
const str = { type: 'string' } as const
const bool = { type: 'boolean' } as const
const int = { type: 'integer' } as const
const array = (items: Record<string,unknown>) => ({type:'array',items})
const object = (properties: Record<string,unknown>) => ({type:'object',properties,required:Object.keys(properties),additionalProperties:false})
const verdict = {type:'string',enum:['pass','fail','unknown']}
const segment = object({segmentId:str,segmentSha256:str,startOffset:int,endOffset:int})
const claim=object({claimText:str,sourceId:str,canonicalUrl:str,evidenceHash:str,materialSha256:str,retrievedAt:str,jurisdiction:str,locator:str,segmentRefs:array(segment),status:{type:'string',enum:['supported','contradicted','insufficient']},reason:str})
const review=object({schemaVersion:{type:'integer',enum:[3]},verdict,jurisdiction:str,rubric:object(Object.fromEntries(['accuracy','scope','currentness','permission','readability','usefulness','duplicateScreening'].map(k=>[k,verdict]))),reasons:array(str),claims:array(claim)})
const candidate=object({title:str,summary:str,bodyMarkdown:str,locale:{type:'string',enum:['zh-CN']},sourceIds:array(str),missingEvidence:array(str)})
export const ARTICLE_V21_REVIEW_RESPONSE_FORMAT={type:'json_schema',json_schema:{name:'article_v21_review_object',strict:true,schema:object({articleCandidate:candidate,sourceReview:review,reviewPassed:bool})}}
const compactClaim=object({claimText:str,segmentIndexes:array(int),status:{type:'string',enum:['supported','contradicted','insufficient']},reason:str})
const compactReview=object({schemaVersion:{type:'integer',enum:[4]},sourceIndexDigest:str,verdict,rubric:object(Object.fromEntries(['accuracy','scope','currentness','permission','readability','usefulness','duplicateScreening'].map(k=>[k,verdict]))),reasons:array(str),claims:array(compactClaim)})
export const ARTICLE_V22_REVIEW_RESPONSE_FORMAT={type:'json_schema',json_schema:{name:'article_v22_review_compact',strict:true,schema:object({articleCandidate:candidate,sourceReview:compactReview,reviewPassed:bool})}}
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v)
export function articleV21TransportOutput(role:ArticleStepRole,raw:string):string{
 if(!raw.trim())throw Error('ARTICLE_TRANSPORT_EMPTY')
 if(role==='extract'||role==='draft') {
  // Preserve plain model content exactly, with no interpretation or synthetic facts.
  return JSON.stringify({[role==='extract'?'facts':'draft']:raw})
 }
 let output:unknown;try{output=JSON.parse(raw)}catch{throw Error('ARTICLE_TRANSPORT_REVIEW_INVALID_JSON')}
 if(!record(output)||Object.keys(output).sort().join(',')!=='articleCandidate,reviewPassed,sourceReview'||!record(output.articleCandidate)||!record(output.sourceReview)||typeof output.reviewPassed!=='boolean')throw Error('ARTICLE_TRANSPORT_REVIEW_INVALID_OBJECT')
 // V2.1 host independently validates every claim, source, segment, exact coverage and rubric.
 return JSON.stringify({articleCandidate:JSON.stringify(output.articleCandidate),sourceReview:JSON.stringify(output.sourceReview),reviewPassed:output.reviewPassed})
}
