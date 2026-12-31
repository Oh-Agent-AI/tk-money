import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { extname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parse, type DefaultTreeAdapterMap } from 'parse5'
import { containsProhibitedCredentialLeak, sanitizeEvidenceText, type StaticHtmlHostBinding } from '../../shared/verification-evidence'
import type { AdeStore } from '../db/store'
import type { CandidateVerificationBinding, RunningCandidateProvisioning } from './host-review'

const MAX_BYTES = 1024 * 1024
const TTL_MS = 30 * 60_000
const CSP = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src 'none'; connect-src 'none'; form-action 'none'; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'"

export interface StaticCandidateReservation {
  readonly id: string
  lookup(binding: CandidateVerificationBinding): RunningCandidateProvisioning | null
  close(): Promise<void>
}

const live = new WeakMap<StaticCandidateReservation, {
  server: Server; binding: CandidateVerificationBinding; evidence: StaticHtmlHostBinding; expiresAt: number
}>()

type Node = DefaultTreeAdapterMap['node']
const unsafeTags = new Set(['script','iframe','frame','object','embed','audio','video','source','track','link','base','form','img','svg','math'])
const networkAttrs = new Set(['src','srcset','href','action','formaction','poster','data','background','ping','manifest','cite','xlink:href'])
function rejectActiveOrNetworkMarkup(node: Node): void {
  if ('tagName' in node) {
    if (unsafeTags.has(node.tagName)) fail('静态候选包含主动内容或外部资源元素')
    for (const attr of node.attrs) {
      if (attr.name.startsWith('on') || networkAttrs.has(attr.name) ||
          (node.tagName === 'meta' && attr.name === 'http-equiv') ||
          (attr.name === 'style' && /url\s*\(|@import/i.test(attr.value)))
        fail('静态候选包含导航、网络或可执行属性')
    }
  }
  if ('value' in node && typeof node.value === 'string' && /url\s*\(|@import/i.test(node.value))
    fail('静态候选包含 CSS 外部资源引用')
  if ('content' in node) rejectActiveOrNetworkMarkup(node.content)
  if ('childNodes' in node) for (const child of node.childNodes) rejectActiveOrNetworkMarkup(child)
}

function fail(reason: string): never {
  throw new Error(`FEATURE_VERIFICATION_PROVISIONING_REQUIRED：${reason}`)
}

export function trustedChromiumExecutable(): string | undefined {
  const candidates = process.platform === 'win32' ? [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
  ] : process.platform === 'darwin' ? [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ] : ['/usr/bin/chromium', '/usr/bin/google-chrome']
  return candidates.find(path => existsSync(path))
}

export function readStaticCandidateEvidence(reservation: StaticCandidateReservation): StaticHtmlHostBinding | null {
  const record = live.get(reservation)
  if (!record || !record.server.listening || Date.now() >= record.expiresAt) return null
  return structuredClone(record.evidence)
}

/** Launch/doctor a restricted, single-file candidate, not an arbitrary project process. */
export async function reserveStaticCandidate(store: AdeStore, binding: CandidateVerificationBinding,
  signal: AbortSignal): Promise<StaticCandidateReservation> {
  if (signal.aborted) fail('质检已取消')
  const origin = new URL(binding.origin)
  const port = Number(origin.port)
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' ||
      origin.origin !== binding.origin || !Number.isInteger(port) || port < 1024 || port > 65535) fail('只允许显式非特权 IPv4 环回端口')
  if (binding.artifacts.length !== 1 || binding.artifacts[0]?.artifactId !== binding.candidateArtifactId) fail('此 Kit 只接受一个明确的候选产物')
  const frozen = binding.artifacts[0]
  const asset = store.getAsset(frozen.artifactId)
  if (!binding.targetRunId || !asset || asset.projectId !== binding.projectId || asset.taskId !== binding.targetTaskId ||
      asset.runId !== binding.targetRunId || asset.versionNo !== binding.candidateVersionNo ||
      asset.versionNo !== frozen.versionNo || asset.sha256 !== frozen.sha256 ||
      asset.verificationStatus !== 'verified' || asset.kind !== 'document' ||
      extname(asset.filePath).toLowerCase() !== '.html') fail('候选产物不是精确绑定的已核验 HTML 文档')
  const st = lstatSync(asset.filePath)
  if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > MAX_BYTES) fail('候选 HTML 不是有界真实文件')
  const bytes = readFileSync(asset.filePath)
  if (bytes.length !== st.size || createHash('sha256').update(bytes).digest('hex') !== frozen.sha256.toLowerCase()) fail('候选 HTML 字节与冻结版本不符')
  const html = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  if (!/<(?:!doctype html|html|body)\b/i.test(html) || html.includes('\0') ||
      containsProhibitedCredentialLeak(html) || sanitizeEvidenceText(html, html.length + 1024) !== html ||
      /<script\b|\bon[a-z]+\s*=|javascript\s*:|<meta\b[^>]*http-equiv\s*=\s*["']?refresh/i.test(html)) fail('只允许无脚本、无凭据、非空静态 HTML')
  rejectActiveOrNetworkMarkup(parse(html))
  const id = 'static-' + randomUUID()
  const expiresAt = Date.now() + TTL_MS
  let closed = false
  let closing: Promise<void> | undefined
  const server = createServer((req, res) => {
    if (closed || signal.aborted || Date.now() >= expiresAt || req.headers.host !== origin.host ||
        (req.method !== 'GET' && req.method !== 'HEAD') || req.url !== '/') {
      res.writeHead(404, { 'Cache-Control': 'no-store' }).end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': bytes.length,
      'Content-Security-Policy': CSP, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' })
    res.end(req.method === 'HEAD' ? undefined : bytes)
  })
  server.requestTimeout = 10_000
  const close = (): Promise<void> => {
    if (closing) return closing
    closed = true
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
    live.delete(reservation)
    closing = new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    return closing
  }
  const onAbort = () => { void close() }
  const frozenBinding = structuredClone(binding)
  const reservation: StaticCandidateReservation = {
    id, lookup(current) {
      return readStaticCandidateEvidence(reservation) && isDeepStrictEqual(current, frozenBinding)
        ? { id, binding: structuredClone(frozenBinding), expiresAt: new Date(expiresAt).toISOString() } : null
    }, close
  }
  const timer = setTimeout(onAbort, TTL_MS)
  timer.unref?.()
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => { server.removeListener('listening', onListening); reject(err) }
      const onListening = () => { server.removeListener('error', onError); resolve() }
      server.once('error', onError); server.once('listening', onListening)
      server.listen({ host: '127.0.0.1', port, exclusive: true, signal })
    })
    const address = server.address() as AddressInfo | null
    if (closed || signal.aborted || !server.listening || address?.address !== '127.0.0.1' || address.port !== port) fail('独占监听或运行授权已失效')
    server.on('error', onAbort)
    server.once('close', () => live.delete(reservation))
    const evidence: StaticHtmlHostBinding = {
      projectId: binding.projectId, reviewTaskId: binding.reviewTaskId, runId: binding.reviewRunId,
      instanceId: binding.instanceId, targetTaskId: binding.targetTaskId, targetRunId: binding.targetRunId,
      candidateArtifactId: asset.id, candidateVersionNo: asset.versionNo, candidateSha256: frozen.sha256,
      candidateArtifactsSha256: binding.artifactsSha256, provisioningId: id,
      provisioner: 'single_html_artifact', origin: binding.origin, javascriptEnabled: false
    }
    live.set(reservation, { server, binding: frozenBinding, evidence, expiresAt })
    return reservation
  } catch {
    await close()
    fail('无法取得已授权的独占监听（不复用未知服务）')
  }
}
