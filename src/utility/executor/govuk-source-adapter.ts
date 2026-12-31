import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { request } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { parse, type DefaultTreeAdapterMap } from 'parse5'
import type { SourceEvidence } from '../../shared/contracts'
import { readRemoteSourceConfig, fetchRemoteSchoolSource, validateRemoteSchoolReceipt } from './govuk-remote-transport'

/** Deliberately fixed public, official source. No user/model URL, redirect, login, proxy or arbitrary HTTP tool. */
import { govukSourceProfile, govukPolicyPurpose, type GovukSourceKey } from './govuk-source-profiles'
export const GOVUK_SCHOOL_SOURCE_URL = govukSourceProfile('school').url
export const GOVUK_SCHOOL_POLICY_PURPOSE = govukPolicyPurpose('school')
const HOST = 'www.gov.uk'
const MAX_BYTES = 1024 * 1024
const MAX_MAIN_CHARS = 12000
const MAX_MS = 20_000
const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex')
const blocked4 = new BlockList()
for (const [addr, bits] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]] as const) blocked4.addSubnet(addr,bits,'ipv4')
const global6 = new BlockList(); global6.addSubnet('2000::',3,'ipv6')
const blocked6 = new BlockList()
for (const [addr,bits] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]] as const) blocked6.addSubnet(addr,bits,'ipv6')
export function isApprovedPublicAddress(address: string): boolean {
  const kind = isIP(address)
  return kind === 4 ? !blocked4.check(address,'ipv4') : kind === 6 && global6.check(address,'ipv6') && !blocked6.check(address,'ipv6')
}
export function selectPinnedIpv4(addresses: readonly {address:string;family:number}[]): string {
  if (!addresses.length || addresses.some(a => isIP(a.address) !== a.family || !isApprovedPublicAddress(a.address))) throw Error('GOVUK_SOURCE_NONPUBLIC_DNS')
  const ipv4=addresses.find(a=>a.family===4)?.address
  if (!ipv4) throw Error('GOVUK_SOURCE_IPV4_REQUIRED')
  return ipv4
}
type Node = DefaultTreeAdapterMap['node']
function children(n: Node): Node[] { return 'childNodes' in n ? n.childNodes : [] }
function main(n: Node): Node | undefined { if ('tagName' in n && n.tagName==='main')return n;for(const c of children(n)){const hit=main(c);if(hit)return hit};return undefined }
const SKIP = new Set(['script','style','noscript','iframe','svg','nav','form','button','input','template'])
const BLOCK = new Set(['p','div','section','article','li','h1','h2','h3','h4','h5','h6','br','ul','ol','table','tr','td'])
function text(n: Node): string {
  if ('value' in n && n.nodeName==='#text')return n.value
  if ('tagName' in n && (SKIP.has(n.tagName) || n.attrs.some(a=>a.name==='hidden'||(a.name==='aria-hidden'&&a.value==='true'))))return ''
  const value=children(n).map(text).join('')
  return 'tagName' in n && BLOCK.has(n.tagName) ? `\n${value}\n` : value
}
export function deriveGovukSourceMaterial(body: Buffer): string {
  const html=new TextDecoder('utf-8',{fatal:true}).decode(body)
  const selected=main(parse(html)); if(!selected)throw Error('GOVUK_SOURCE_MAIN_MISSING')
  const material=text(selected).replace(/[^\S\n]+/g,' ').replace(/ *\n */g,'\n').replace(/\n{3,}/g,'\n\n').trim()
  if(material.length<100||material.length>MAX_MAIN_CHARS)throw Error('GOVUK_SOURCE_MAIN_SIZE')
  return material
}

/** Revalidate active scoped approval before DNS, before connecting, and after byte capture. */
export async function captureGovukSchoolSource(input:{ signal:AbortSignal; revalidate:()=>Promise<void>; permissionEvidenceRef:string; sourceKey?:GovukSourceKey }):Promise<{sourceMaterial:string;sourceEvidence:SourceEvidence[];raw:Buffer;rawSha256:string;materialSha256:string;peerAddress:string;retrievedAt:string;transport?:'local_https'|'remote_ssh'}> {
  const profile = govukSourceProfile(input.sourceKey)
  const check=async()=>{if(input.signal.aborted)throw Error('GOVUK_SOURCE_CANCELLED'); await input.revalidate(); if(input.signal.aborted)throw Error('GOVUK_SOURCE_CANCELLED')}
  if (!input.permissionEvidenceRef) throw Error('GOVUK_SOURCE_POLICY_REQUIRED')
  await check()
  const remote = readRemoteSourceConfig(process.env, isApprovedPublicAddress)
  if (remote) {
    await check()
    const receipt = validateRemoteSchoolReceipt(await fetchRemoteSchoolSource(remote, input.signal, input.sourceKey), isApprovedPublicAddress, Date.now(), input.sourceKey)
    await check()
    const sourceMaterial = deriveGovukSourceMaterial(receipt.raw)
    const rawSha256 = sha(receipt.raw), materialSha256 = sha(sourceMaterial)
    return { ...receipt, transport: 'remote_ssh', sourceMaterial, rawSha256, materialSha256, sourceEvidence: [{ sourceId: 'govuk', canonicalUrl: profile.url, retrievedAt: receipt.retrievedAt, evidenceHash: rawSha256, materialSha256, jurisdiction: profile.jurisdiction, permission: 'public_authorized', locator: `Official HTTPS GET (pinned SSH collector and DNS-pinned TLS, inert local parse5 main; no browser), permission evidence ${input.permissionEvidenceRef}` }] }
  }
  const start=Date.now()
  let deadline:ReturnType<typeof setTimeout>|undefined
  let abortLookup: (()=>void)|undefined
  let addresses:Awaited<ReturnType<typeof lookup>>|Array<{address:string;family:number}>
  try {
    addresses=await Promise.race([lookup(HOST,{all:true}),new Promise<never>((_,reject)=>{ deadline=setTimeout(()=>reject(Error('GOVUK_SOURCE_DNS_TIMEOUT')),MAX_MS); abortLookup=()=>reject(Error('GOVUK_SOURCE_CANCELLED'));input.signal.addEventListener('abort',abortLookup,{once:true});if(input.signal.aborted)abortLookup() })])
  } finally {if(deadline)clearTimeout(deadline);if(abortLookup)input.signal.removeEventListener('abort',abortLookup)}
  if(!Array.isArray(addresses))throw Error('GOVUK_SOURCE_DNS_INVALID')
  const peerAddress=selectPinnedIpv4(addresses)
  await check()
  const remaining=MAX_MS-(Date.now()-start); if(remaining<=0)throw Error('GOVUK_SOURCE_TIMEOUT')
  const raw=await new Promise<Buffer>((resolve,reject)=>{
    let settled=false
    let timer:ReturnType<typeof setTimeout>|undefined
    const finish=(error:Error|null,bytes?:Buffer)=>{if(settled)return;settled=true;if(timer)clearTimeout(timer);input.signal.removeEventListener('abort',abort);if(error)reject(error);else resolve(bytes!)}
    const req=request(profile.url,{method:'GET',agent:false, family:4, servername:HOST, rejectUnauthorized:true,
      lookup:(hostname,_options,cb)=>{if(hostname!==HOST){cb(Error('GOVUK_SOURCE_LOOKUP_HOST') as NodeJS.ErrnoException,'',4);return};cb(null,peerAddress,4)},
      headers:{'Accept':'text/html','Accept-Encoding':'identity','User-Agent':'Oh-Agent-Work official source reader'}},res=>{
      if(res.socket.remoteAddress!==peerAddress||res.statusCode!==200||!/^text\/html(?:\s*;|$)/i.test(String(res.headers['content-type']??''))||!['','identity'].includes(String(res.headers['content-encoding']??''))){res.destroy();req.destroy();finish(Error('GOVUK_SOURCE_RESPONSE_REJECTED'));return}
      const chunks:Buffer[]=[];let total=0
      res.on('data',(data:Buffer)=>{total+=data.length;if(total>MAX_BYTES){res.destroy();req.destroy();finish(Error('GOVUK_SOURCE_SIZE_LIMIT'));return};chunks.push(data)})
      res.on('error',e=>finish(e));res.on('aborted',()=>finish(Error('GOVUK_SOURCE_BODY_ABORTED')));res.on('end',()=>finish(null,Buffer.concat(chunks)))
    })
    const abort=()=>{req.destroy();finish(Error('GOVUK_SOURCE_CANCELLED'))}
    req.on('error',e=>finish(e));req.on('socket',socket=>socket.once('secureConnect',()=>{if(socket.remoteAddress!==peerAddress){req.destroy();finish(Error('GOVUK_SOURCE_PEER_MISMATCH'))}}))
    timer=setTimeout(()=>{req.destroy();finish(Error('GOVUK_SOURCE_TIMEOUT'))},remaining)
    input.signal.addEventListener('abort',abort,{once:true}); if(input.signal.aborted){abort();return};req.end()
  })
  const retrievedAt=new Date().toISOString(); await check()
  const sourceMaterial=deriveGovukSourceMaterial(raw)
  const rawSha256=sha(raw), materialSha256=sha(sourceMaterial)
  return {sourceMaterial,sourceEvidence:[{sourceId:'govuk',canonicalUrl:profile.url,retrievedAt,evidenceHash:rawSha256,materialSha256,jurisdiction:profile.jurisdiction,permission:'public_authorized',locator:`Official HTTPS GET (DNS-pinned TLS, inert parse5 main; no browser), permission evidence ${input.permissionEvidenceRef}`}],raw,rawSha256,materialSha256,peerAddress,retrievedAt,transport:'local_https'}
}
