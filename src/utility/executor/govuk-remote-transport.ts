import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { isAbsolute } from 'node:path'

export const REMOTE_MAX_RAW = 1024 * 1024
const MAX_RESPONSE = Math.ceil(REMOTE_MAX_RAW * 4 / 3) + 8192
import { govukSourceProfile, type GovukSourceKey } from './govuk-source-profiles'
export type RemoteSourceConfig = { host: string; identityFile: string; knownHostsFile: string }

/** Operator-owned device environment only. The model, task and renderer cannot supply transport parameters. */
export function readRemoteSourceConfig(env: NodeJS.ProcessEnv, publicIp: (value: string) => boolean): RemoteSourceConfig | null {
  const host = env.ADE_GOVUK_REMOTE_SSH_HOST
  const identityFile = env.ADE_GOVUK_REMOTE_SSH_IDENTITY
  const knownHostsFile = env.ADE_GOVUK_REMOTE_SSH_KNOWN_HOSTS
  if (!host && !identityFile && !knownHostsFile) return null
  if (!host || !identityFile || !knownHostsFile || isIP(host) !== 4 || !publicIp(host) || !isAbsolute(identityFile) || !isAbsolute(knownHostsFile)) {
    throw Error('GOVUK_REMOTE_CONFIG_INVALID')
  }
  return { host, identityFile, knownHostsFile }
}

/** Treat remote output as untrusted data, despite the pinned SSH server identity. */
export function validateRemoteSchoolReceipt(input: string, publicIp: (value: string) => boolean, now = Date.now(), sourceKey: GovukSourceKey = 'school') {
  if (Buffer.byteLength(input) > MAX_RESPONSE) throw Error('GOVUK_REMOTE_RESPONSE_SIZE')
  const x: unknown = JSON.parse(input)
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw Error('GOVUK_REMOTE_RECEIPT_INVALID')
  const r = x as Record<string, unknown>
  const retrievedAt = typeof r.retrievedAt === 'string' ? Date.parse(r.retrievedAt) : NaN
  if (r.version !== 1 || r.url !== govukSourceProfile(sourceKey).url || r.status !== 200 ||
      typeof r.contentType !== 'string' || !/^text\/html(?:\s*;|$)/i.test(r.contentType) ||
      typeof r.peerAddress !== 'string' || isIP(r.peerAddress) !== 4 || !publicIp(r.peerAddress) ||
      !Array.isArray(r.dnsAnswers) || !r.dnsAnswers.length || r.dnsAnswers.length > 32 ||
      !r.dnsAnswers.every(a => typeof a === 'string' && publicIp(a)) || !r.dnsAnswers.includes(r.peerAddress) ||
      !Number.isFinite(retrievedAt) || retrievedAt > now || retrievedAt < now - 60_000 ||
      typeof r.rawBase64 !== 'string' || r.rawBase64.length > Math.ceil(REMOTE_MAX_RAW * 4 / 3) + 4 ||
      typeof r.rawBytes !== 'number' || !Number.isSafeInteger(r.rawBytes) || r.rawBytes < 1 || r.rawBytes > REMOTE_MAX_RAW ||
      typeof r.rawSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(r.rawSha256)) throw Error('GOVUK_REMOTE_RECEIPT_INVALID')
  const raw = Buffer.from(r.rawBase64, 'base64')
  if (raw.length !== r.rawBytes || raw.toString('base64') !== r.rawBase64 ||
      createHash('sha256').update(raw).digest('hex') !== r.rawSha256) throw Error('GOVUK_REMOTE_BODY_HASH_MISMATCH')
  return { raw, peerAddress: r.peerAddress, retrievedAt: r.retrievedAt as string }
}

/** One fixed, forced-command SSH request. No root credential, shell, port forwarding, or arbitrary URL. */
export function fetchRemoteSchoolSource(config: RemoteSourceConfig, signal: AbortSignal, sourceKey: GovukSourceKey = 'school'): Promise<string> {
  if (signal.aborted) return Promise.reject(Error('GOVUK_SOURCE_CANCELLED'))
  const command = govukSourceProfile(sourceKey).command
  const binary = process.platform === 'win32' ? 'C:\\Windows\\System32\\OpenSSH\\ssh.exe' : '/usr/bin/ssh'
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ['-F', 'none', '-T', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
      '-o', 'StrictHostKeyChecking=yes', '-o', 'GlobalKnownHostsFile=none', '-o', 'HostKeyAlgorithms=ssh-ed25519',
      '-o', 'UserKnownHostsFile=' + config.knownHostsFile, '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=5',
      '-o', 'ServerAliveCountMax=2', '-o', 'ClearAllForwardings=yes', '-o', 'PasswordAuthentication=no',
      '-o', 'KbdInteractiveAuthentication=no', '-i', config.identityFile, 'wl-source@' + config.host, command],
    { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let done = false, bytes = 0
    const chunks: Buffer[] = []
    const end = (err?: Error) => {
      if (done) return
      done = true
      clearTimeout(timer); signal.removeEventListener('abort', abort)
      if (err) { child.kill(); reject(err) } else resolve(Buffer.concat(chunks).toString('utf8'))
    }
    const abort = () => end(Error('GOVUK_SOURCE_CANCELLED'))
    const timer = setTimeout(() => end(Error('GOVUK_REMOTE_TIMEOUT')), 30_000)
    child.stdout.on('data', (b: Buffer) => {
      bytes += b.length
      if (bytes > MAX_RESPONSE) end(Error('GOVUK_REMOTE_RESPONSE_SIZE'))
      else chunks.push(b)
    })
    child.stderr.on('data', () => { /* drain only; external output is not executable or logged */ })
    child.on('error', () => end(Error('GOVUK_REMOTE_TRANSPORT_FAILED')))
    child.on('close', code => code === 0 ? end() : end(Error('GOVUK_REMOTE_EXECUTION_FAILED')))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
}
