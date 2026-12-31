import { describe, it, expect } from 'vitest'
import { createHash } from 'node:crypto'
import { isApprovedPublicAddress } from '../executor/govuk-source-adapter'
import { readRemoteSourceConfig, validateRemoteSchoolReceipt } from '../executor/govuk-remote-transport'

import { govukPolicyPurpose, keyForGovukPurpose, govukSourceProfile } from '../executor/govuk-source-profiles'
const raw = Buffer.from('<main>official school admissions guidance</main>')
const now = Date.now()
const valid = {
  version: 1, url: 'https://www.gov.uk/schools-admissions/how-to-apply', status: 200,
  contentType: 'text/html; charset=utf-8', peerAddress: '151.101.0.144',
  dnsAnswers: ['151.101.0.144', '151.101.128.144'], retrievedAt: new Date(now).toISOString(),
  rawBytes: raw.length, rawBase64: raw.toString('base64'), rawSha256: createHash('sha256').update(raw).digest('hex')
}
describe('fixed SSH source receipt', () => {
  it('accepts only complete operator configuration', () => {
    expect(readRemoteSourceConfig({}, isApprovedPublicAddress)).toBeNull()
    expect(() => readRemoteSourceConfig({ ADE_GOVUK_REMOTE_SSH_HOST: '66.63.162.50' }, isApprovedPublicAddress)).toThrow('GOVUK_REMOTE_CONFIG_INVALID')
    expect(() => readRemoteSourceConfig({ ADE_GOVUK_REMOTE_SSH_HOST: '127.0.0.1', ADE_GOVUK_REMOTE_SSH_IDENTITY: '/tmp/key', ADE_GOVUK_REMOTE_SSH_KNOWN_HOSTS: '/tmp/known' }, isApprovedPublicAddress)).toThrow('GOVUK_REMOTE_CONFIG_INVALID')
  })
  it('selects only exact registered purpose and rejects cross-source receipts', () => {
    expect(keyForGovukPurpose(govukPolicyPurpose('childcare'))).toBe('childcare')
    expect(keyForGovukPurpose('official_source_capture:v1 https://evil.invalid/ permission=public_authorized OGL-v3')).toBeUndefined()
    expect(() => validateRemoteSchoolReceipt(JSON.stringify(valid), isApprovedPublicAddress, now, 'childcare')).toThrow()
    expect(validateRemoteSchoolReceipt(JSON.stringify({...valid,url:govukSourceProfile('childcare').url}),isApprovedPublicAddress,now,'childcare').raw).toEqual(raw)
  })
  it('verifies exact URL, status, public peers, timestamp, bytes and hash', () => {
    expect(validateRemoteSchoolReceipt(JSON.stringify(valid), isApprovedPublicAddress, now).raw).toEqual(raw)
    for (const bad of [
      { url: 'https://evil.invalid/' }, { status: 302 }, { peerAddress: '127.0.0.1' },
      { dnsAnswers: ['151.101.0.144', '198.18.0.9'] }, { dnsAnswers: ['151.101.128.144'] },
      { retrievedAt: new Date(now-60001).toISOString() }, { retrievedAt: new Date(now+1).toISOString() },
      { rawSha256: 'a'.repeat(64) }, { rawBytes: raw.length+1 }, { rawBase64: raw.toString('base64')+'=' }
    ]) expect(() => validateRemoteSchoolReceipt(JSON.stringify({ ...valid, ...bad }), isApprovedPublicAddress, now)).toThrow()
  })
})
