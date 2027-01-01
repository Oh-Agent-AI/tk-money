import { createHash } from 'node:crypto'
import { z } from 'zod'
import { publicKnowledgeSource } from './knowledge-sync-protocol'
export const NORMALIZER = 'knowledge-nfc-lines-v1'
const sha = z.string().regex(/^[a-f0-9]{64}$/)
const nonEmpty = (n:number) => z.string().min(1).max(n).refine(v => v.trim() === v && !v.includes('\0'))
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v => Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0,10) === v)
export const knowledgeSourceSchema = z.object({
 sourceVersionId:nonEmpty(96),canonicalUrl:nonEmpty(2000).refine(publicKnowledgeSource),title:nonEmpty(180),publisher:nonEmpty(160),
 publishedAt:date,checkedAt:date,reviewDueAt:date,effectiveUntil:z.union([date,z.literal('')]),region:nonEmpty(80),
 license:z.enum(['CC0-1.0','CC-BY-4.0','OGL-3.0','owned','explicit-permission']),attribution:nonEmpty(400),authorizationId:nonEmpty(96),
 text:z.string().min(1).max(65536).refine(v=>!v.includes('\0'))
}).strict()
const factSchema=z.object({text:nonEmpty(1000),segmentId:nonEmpty(96),startUtf16:z.number().int().nonnegative().safe(),endUtf16:z.number().int().positive().safe(),quoteHash:sha,
 kind:z.enum(['fact','condition','exception'])}).strict()
export const knowledgeCandidateSchema=z.object({schemaVersion:z.literal(1),sourceVersionId:nonEmpty(96),materialHash:sha,normalizedHash:sha,
 facts:z.array(factSchema).min(1).max(24),qa:z.array(z.object({question:nonEmpty(240),answerFactIndex:z.number().int().nonnegative().safe()}).strict()).min(1).max(12),
 tags:z.array(nonEmpty(40)).max(12)}).strict()
export type KnowledgeSource = z.infer<typeof knowledgeSourceSchema>
export type KnowledgeCandidate = z.infer<typeof knowledgeCandidateSchema>
export const sha256Text=(v:string)=>createHash('sha256').update(v,'utf8').digest('hex')
export function indexKnowledgeSource(bytes:Buffer,nowDate:string,allowExpired=false){
 if(bytes.length>128*1024)throw Error('Knowledge source too large')
 const source=knowledgeSourceSchema.parse(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)))
 if(source.publishedAt>source.checkedAt||source.checkedAt>nowDate||source.reviewDueAt<source.checkedAt||
 (source.effectiveUntil&&source.effectiveUntil<=source.checkedAt)||(!allowExpired&&(nowDate>source.reviewDueAt||source.effectiveUntil&&nowDate>=source.effectiveUntil)))throw Error('Knowledge source dates expired or invalid')
 const text=source.text.replace(/\r\n?/g,'\n').normalize('NFC').trim()
 if(!text)throw Error('Empty knowledge source')
 const normalizedHash=sha256Text(text), materialHash=createHash('sha256').update(bytes).digest('hex')
 const segments:{id:string;text:string;utf16Length:number;sha256:string}[]=[]
 for(const line of text.split('\n')){
  if(!line.trim())continue
  let start=0
  while(start<line.length){
   let end=Math.min(start+800,line.length)
   const prev=line.charCodeAt(end-1)
   if(end<line.length&&prev>=0xd800&&prev<=0xdbff)end--
   const part=line.slice(start,end)
   if(part.trim())segments.push({id:'s'+segments.length,text:part,utf16Length:part.length,sha256:sha256Text(part)})
   start=end
  }
 }
 if(!segments.length||segments.length>128)throw Error('Knowledge segment count')
 return {source,materialHash,normalizedHash,segments,normalizerVersion:NORMALIZER}
}
/** Stage is extractive: every factual unit (including conditions and exceptions) must equal exact source text.
 * The model cannot write the public body or reviewer identity; host derives the only public projection. */
export function verifyKnowledgeCandidate(raw:unknown,bytes:Buffer,nowDate:string,allowExpired=false){
 const c=knowledgeCandidateSchema.parse(raw), indexed=indexKnowledgeSource(bytes,nowDate,allowExpired),s=indexed.source
 if(c.sourceVersionId!==s.sourceVersionId||c.materialHash!==indexed.materialHash||c.normalizedHash!==indexed.normalizedHash)throw Error('Knowledge candidate source binding mismatch')
 const seen=new Set<string>()
 for(const f of c.facts){
  const seg=indexed.segments.find(g=>g.id===f.segmentId)
  if(!seg||f.endUtf16<=f.startUtf16||f.endUtf16>seg.text.length)throw Error('Knowledge evidence range invalid')
  const quote=seg.text.slice(f.startUtf16,f.endUtf16)
  if(f.text!==quote||sha256Text(quote)!==f.quoteHash||seen.has(f.text)||/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/.test(quote))throw Error('Knowledge evidence altered/duplicate')
  seen.add(f.text)
 }
 for(const qa of c.qa)if(qa.answerFactIndex>=c.facts.length)throw Error('Knowledge QA unsupported')
 const body=[s.region,...c.facts.map(f=>f.text),s.publisher,s.attribution,s.canonicalUrl].join('\n')
 if(body.length>12000)throw Error('Knowledge public projection too large')
 return {candidate:c,source:s,body,materialHash:indexed.materialHash,normalizedHash:indexed.normalizedHash}
}
