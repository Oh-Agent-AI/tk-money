import { describe,it,expect,vi } from 'vitest'
import { deriveGovukSourceMaterial,selectPinnedIpv4,isApprovedPublicAddress,captureGovukSchoolSource,GOVUK_SCHOOL_SOURCE_URL } from '../executor/govuk-source-adapter'
import { createHash } from 'node:crypto'

describe('GOV.UK fixed official source',()=>{
  it.each(['127.0.0.1','169.254.169.254','10.1.2.3','100.64.2.3','192.168.1.1','172.31.1.1','224.1.1.1','::1','::ffff:127.0.0.1','fc00::1','fe80::1','2001:db8::1','2002:7f00:1::1'])('blocks special/private %s',address=>expect(isApprovedPublicAddress(address)).toBe(false))
  it('pins a public IPv4, fails mixed DNS and requires IPv4',()=>{
    expect(selectPinnedIpv4([{address:'8.8.8.8',family:4},{address:'2606:4700::1111',family:6}])).toBe('8.8.8.8')
    expect(()=>selectPinnedIpv4([{address:'8.8.8.8',family:4},{address:'127.0.0.1',family:4}])).toThrow('GOVUK_SOURCE_NONPUBLIC_DNS')
    expect(()=>selectPinnedIpv4([{address:'2606:4700::1111',family:6}])).toThrow('GOVUK_SOURCE_IPV4_REQUIRED')
  })
  it('extracts inert main, no navigation/script/hidden text or body fallback',()=>{
    const source='School places are allocated by published rules. '.repeat(4)
    const html=`<html><body>outer data<main><h1>Official guidance</h1><p>${source}</p><script>attack()</script><nav>nav</nav><div hidden>hidden</div><iframe src="http://localhost"/><p>more</p></main></body></html>`
    const text=deriveGovukSourceMaterial(Buffer.from(html));expect(text).toContain(source.trim());expect(text).not.toMatch(/attack|outer data|hidden|localhost|nav/)
    expect(()=>deriveGovukSourceMaterial(Buffer.from('<body>no main</body>'))).toThrow('GOVUK_SOURCE_MAIN_MISSING')
  })
  it('rejects absent approval before DNS',async()=>{
    const revalidate=vi.fn(async()=>{throw Error('approval revoked')});await expect(captureGovukSchoolSource({signal:new AbortController().signal,revalidate,permissionEvidenceRef:'approved'})).rejects.toThrow('approval revoked');expect(revalidate).toHaveBeenCalledTimes(1)
  })
  it.runIf(process.env.ADE_QA_GOVUK_REAL==='1')('real direct pinned TLS to exact approved public page; no browser/no redirect',async()=>{
    // Explicitly opt-in isolated, approved test only. Production always queries persisted approval.
    const revalidate=vi.fn(async()=>{});const r=await captureGovukSchoolSource({signal:new AbortController().signal,revalidate,permissionEvidenceRef:'isolated CEO approved GOV.UK OGL facts'})
    expect(r.sourceEvidence[0]).toMatchObject({canonicalUrl:GOVUK_SCHOOL_SOURCE_URL,evidenceHash:createHash('sha256').update(r.raw).digest('hex')})
    expect(r.sourceMaterial).toContain('Listing only one school');expect(isApprovedPublicAddress(r.peerAddress)).toBe(true);expect(revalidate).toHaveBeenCalledTimes(3)
    console.info(JSON.stringify({url:GOVUK_SCHOOL_SOURCE_URL,retrievedAt:r.retrievedAt,peerAddress:r.peerAddress,rawBytes:r.raw.length,rawSha256:r.rawSha256,materialSha256:r.materialSha256,chars:r.sourceMaterial.length}))
  },30000)
})
