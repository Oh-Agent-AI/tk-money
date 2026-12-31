import { createHash, createHmac } from 'node:crypto'

export const KNOWLEDGE_SYNC_SCOPE = 'knowledge_sync_confirm' as const
export const KNOWLEDGE_SYNC_PATH = '/api/internal/knowledge/sync'
export const KNOWLEDGE_SYNC_PRODUCTION_URL = 'https://aiwojia.net' + KNOWLEDGE_SYNC_PATH
const licenses = ['CC0-1.0', 'CC-BY-4.0', 'OGL-3.0', 'owned', 'explicit-permission'] as const
export type KnowledgeLicense = typeof licenses[number]

export interface EvidenceRecord {
  id: number; revision: number; visibility: 'public'; status: 'approved';
  title: string; body: string; sourceUrl: string; publishedAt: string; reviewedAt: string;
  region: string; license: KnowledgeLicense; approvedBy: string; hash: string;
}
export interface RevocationRecord {
  id: number; revision: number; reason: string; approvedBy: string; reviewedAt: string;
}
export type KnowledgeEvent =
  | { schema: 'aiwojia-kb-v1'; operation: 'approve'; record: EvidenceRecord }
  | { schema: 'aiwojia-kb-v1'; operation: 'revoke'; record: RevocationRecord }
export type KnowledgeReceipt = { result: 'applied' | 'duplicate'; operation: 'approve' | 'revoke'; id: number; revision: number; hash: string }
export const sha256 = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex')
export function evidenceHash(e: Omit<EvidenceRecord, 'hash'> | EvidenceRecord) {
  return sha256(JSON.stringify([e.id,e.revision,e.visibility,e.status,e.title,e.body,e.sourceUrl,e.publishedAt,e.reviewedAt,e.region,e.license,e.approvedBy]))
}
export function eventHash(e: KnowledgeEvent): string {
  const r = e.record
  return e.operation === 'approve'
    ? evidenceHash(e.record)
    : sha256(JSON.stringify([r.id,r.revision,e.record.reason,r.approvedBy,r.reviewedAt]))
}
function fail(reason: string): never { throw new Error('Knowledge sync: ' + reason) }
export function assertPositiveInt(value: unknown, field: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) fail('invalid ' + field)
}
export function assertText(value: unknown, max: number, field: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\u0000')) fail('invalid ' + field)
}
export function assertDate(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10) !== value) fail('invalid ' + field)
}
function sameKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && Object.keys(value).every(k => keys.includes(k)))
}
// Same public citation restrictions as AIwojia b480f911. Citation is not fetched.
export function publicKnowledgeSource(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2000) return false
  try {
    const u = new URL(value), host = u.hostname.toLowerCase()
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && !host.endsWith('.') &&
      host.includes('.') && !/^(localhost|\d+\.|\[)/i.test(host) &&
      !['.local','.internal','.localhost','.home.arpa','.test','.invalid'].some(t => host.endsWith(t))
  } catch { return false }
}
export function validateKnowledgeEvent(value: unknown): KnowledgeEvent {
  if (!sameKeys(value,['schema','operation','record']) || value.schema !== 'aiwojia-kb-v1') fail('invalid event')
  if (value.operation === 'approve') {
    if (!sameKeys(value.record,['id','revision','visibility','status','title','body','sourceUrl','publishedAt','reviewedAt','region','license','approvedBy','hash'])) fail('invalid evidence fields')
    const e = value.record
    assertPositiveInt(e.id,'document id'); assertPositiveInt(e.revision,'revision')
    assertText(e.title,180,'title'); assertText(e.body,12000,'body'); assertText(e.region,80,'region'); assertText(e.approvedBy,80,'editor')
    assertDate(e.publishedAt,'published date'); assertDate(e.reviewedAt,'review date')
    if (e.visibility !== 'public' || e.status !== 'approved' || !licenses.includes(e.license as KnowledgeLicense) ||
        e.reviewedAt < e.publishedAt || !publicKnowledgeSource(e.sourceUrl) || e.hash !== evidenceHash(e as unknown as EvidenceRecord)) fail('invalid approval evidence')
  } else if (value.operation === 'revoke') {
    if (!sameKeys(value.record,['id','revision','reason','approvedBy','reviewedAt'])) fail('invalid revocation fields')
    const e = value.record
    assertPositiveInt(e.id,'document id'); assertPositiveInt(e.revision,'revision')
    assertText(e.reason,500,'reason'); assertText(e.approvedBy,80,'editor'); assertDate(e.reviewedAt,'review date')
  } else fail('invalid operation')
  const bytes = Buffer.byteLength(JSON.stringify(value),'utf8')
  if (bytes > 64*1024) fail('event exceeds 64 KiB')
  return value as unknown as KnowledgeEvent
}
export function knowledgeSignature(secretHex: string, timestamp: string, body: string): string {
  if (!/^[a-f0-9]{64}$/i.test(secretHex) || !/^\d{10}$/.test(timestamp)) fail('invalid signing configuration')
  return createHmac('sha256',Buffer.from(secretHex,'hex'))
    .update('aiwojia-kb-sync-v1\nPOST\n'+KNOWLEDGE_SYNC_PATH+'\n'+timestamp+'\n'+sha256(body)).digest('hex')
}
export function verifyKnowledgeReceipt(value:unknown,event:KnowledgeEvent): KnowledgeReceipt {
  if (!sameKeys(value,['result','operation','id','revision','hash']) || !['applied','duplicate'].includes(String(value.result)) ||
      value.operation !== event.operation || value.id !== event.record.id || value.revision !== event.record.revision ||
      value.hash !== eventHash(event)) fail('invalid receipt')
  return value as unknown as KnowledgeReceipt
}
export function knowledgeEndpoint(localTestEndpoint?: string): string {
  if (!localTestEndpoint) return KNOWLEDGE_SYNC_PRODUCTION_URL
  const url = new URL(localTestEndpoint)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== KNOWLEDGE_SYNC_PATH ||
      url.search || url.hash || url.username || url.password) fail('test destination must be exact loopback route')
  return url.toString()
}
