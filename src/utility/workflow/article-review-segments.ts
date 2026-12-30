import { createHash } from 'node:crypto'
import { digestOf } from './canonical'

const MAX_SOURCE_LENGTH=64*1024
const MAX_SEGMENTS=256
const MAX_SEGMENT_LENGTH=1000
const sha=(text:string):string=>createHash('sha256').update(text).digest('hex')
type Dict=Record<string,unknown>
const obj=(v:unknown):v is Dict=>v!==null&&typeof v==='object'&&!Array.isArray(v)
export interface ReviewSegment {
  segmentId:string
  segmentSha256:string
  /** JavaScript UTF-16 offsets into the unmodified frozen material; end-exclusive. */
  startOffset:number
  endOffset:number
  text:string
}

/** Pure host-built index. No decode/normalize/rewrite; IDs are scoped to exact source metadata,
 * material bytes and paragraph boundaries. Text lengths are bounded; fail closed, no truncation. */
export function buildReviewSegments(material:unknown,evidenceJson:unknown):ReviewSegment[] {
  if(typeof material!=='string'||!material.trim()||material.length>MAX_SOURCE_LENGTH||typeof evidenceJson!=='string')throw Error('review source missing or above supported limit')
  let evidence:unknown
  try{evidence=JSON.parse(evidenceJson)}catch{throw Error('review source evidence JSON invalid')}
  if(!Array.isArray(evidence)||evidence.length!==1||!obj(evidence[0]))throw Error('review requires one source evidence record')
  const e=evidence[0]
  const materialHash=sha(material)
  if(e.materialSha256!==materialHash||typeof e.sourceId!=='string'||!e.sourceId||typeof e.canonicalUrl!=='string'||!e.canonicalUrl||
     typeof e.evidenceHash!=='string'||!/^[a-f0-9]{64}$/i.test(e.evidenceHash)||typeof e.retrievedAt!=='string'||typeof e.jurisdiction!=='string')throw Error('review source identity/hash invalid')
  const identity=digestOf({sourceId:e.sourceId,canonicalUrl:e.canonicalUrl,rawSha:e.evidenceHash,materialHash,retrievedAt:e.retrievedAt,jurisdiction:e.jurisdiction,permission:e.permission,locator:e.locator})
  const result:ReviewSegment[]=[]
  // Non-empty physical lines (equivalent to one DOM-derived paragraph in the source).
  // Long lines split into non-overlapping chunks with no surrogate pair split.
  for(const match of material.matchAll(/[^\r\n]+/gu)){
    if(!match[0].trim())continue
    const base=match.index!
    for(let start=0;start<match[0].length;){
      let end=Math.min(match[0].length,start+MAX_SEGMENT_LENGTH)
      if(end<match[0].length&&/[\uD800-\uDBFF]/u.test(match[0][end-1]!))end--
      const text=match[0].slice(start,end),startOffset=base+start,endOffset=base+end
      if(text.trim()){
        const segmentSha256=sha(text)
        result.push({segmentId:'seg-'+digestOf({identity,startOffset,endOffset,segmentSha256}),segmentSha256,startOffset,endOffset,text})
      }
      start=end
      if(result.length>MAX_SEGMENTS)throw Error('review source segment count above supported limit')
    }
  }
  if(!result.length)throw Error('no usable segments')
  return result
}

export function resolveReviewSegment(segments:readonly ReviewSegment[],ref:unknown):ReviewSegment {
  if(!obj(ref)||Object.keys(ref).some(k=>!['segmentId','segmentSha256','startOffset','endOffset'].includes(k)))throw Error('reference must contain ID/hash/exact whole segment offsets only')
  const found=segments.find(s=>s.segmentId===ref.segmentId)
  if(!found||found.segmentSha256!==ref.segmentSha256||found.startOffset!==ref.startOffset||found.endOffset!==ref.endOffset)throw Error('unknown/foreign/stale segment ID or mismatched hash/offset')
  return found
}

/** Model report remains embedded verbatim in host output; host resolves only immutable refs.
 * Any claimed raw quote is rejected rather than treating the model as evidence source. */
export function resolveArticleSegmentReview(material:unknown,evidence:unknown,rawReview:string):string {
  const segments=buildReviewSegments(material,evidence)
  let model:unknown
  try{model=JSON.parse(rawReview)}catch{throw Error('review JSON malformed')}
  if(!obj(model)||model.schemaVersion!==3||!Array.isArray(model.claims)||model.claims.length<1||model.claims.length>30||
     'modelOriginalReview' in model||'hostResolvedEvidence' in model)throw Error('review schema or host-owned field invalid')
  const claims=model.claims.map(claim=>{
    if(!obj(claim)||'quote' in claim||'hostQuote' in claim||!Array.isArray(claim.segmentRefs)||claim.segmentRefs.length<1||claim.segmentRefs.length>8)throw Error('model quote or missing segment reference')
    const resolved=claim.segmentRefs.map(ref=>resolveReviewSegment(segments,ref))
    if(new Set(resolved.map(s=>s.segmentId)).size!==resolved.length)throw Error('duplicate segment reference')
    return resolved
  })
  return JSON.stringify({...model,modelOriginalReview:rawReview,hostResolvedEvidence:claims})
}

/** Recompute from frozen original, compare exact host-owned enriched output. Then feed an exact
 * representative quote per claim to the unchanged 2.0 technical gate. 2.1 accepts references,
 * never free model quotes; all refs above have been validated, all host quotes are source bytes. */
export function adaptSegmentReviewForV2(inputs:Readonly<Dict>,outputs:Readonly<Dict>):Readonly<Dict> {
  if(typeof outputs.sourceReview!=='string')throw Error('review output missing')
  const enriched:unknown=JSON.parse(outputs.sourceReview)
  if(!obj(enriched)||typeof enriched.modelOriginalReview!=='string')throw Error('host-resolved review missing original')
  const reconstructed=resolveArticleSegmentReview(inputs.sourceMaterial,inputs.sourceEvidence,enriched.modelOriginalReview)
  if(reconstructed!==outputs.sourceReview)throw Error('host-resolved review has changed')
  const claims=(enriched.claims as Dict[]).map((claim,i)=>{
    const segments=(enriched.hostResolvedEvidence as ReviewSegment[][])[i]!
    // Segment quote is a host-chosen exact substring, never user/model-specified arbitrary span.
    const segment=segments.find(s=>s.text.length>=12)
    if(!segment)throw Error('all cited segments too short to establish evidence')
    return {...claim,quote:segment.text.slice(0,320)}
  })
  const projected={...enriched,schemaVersion:2,claims}
  return {...outputs,sourceReview:JSON.stringify(projected)}
}
