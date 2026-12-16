/**
 * ADE-14 生命周期 Hooks：结构化事实 → 校验（来源 / 项目 / 签名 / 重放 / 目标）→ 候选检查。
 *
 * 安全边界：
 * - 外部输入只经这一个入口进入。先验来源存在、启用、同一项目，再验 HMAC 签名，
 *   再看一次性 replayId 是否已用过；任何一项不过都不产生候选检查。
 * - 通过校验也只是 scheduler_checks 的 candidate：消费前还要过门禁（版本 / 授权 /
 *   依赖 / 预算 / 关闭状态），永远不能直接产生动作、改任务或扣费。
 * - facts 只当数据保存，不会作为指令执行。
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import {
  LIFECYCLE_HOOK_KINDS,
  type LifecycleHookCode,
  type LifecycleHookInput,
  type LifecycleHookKind,
  type LifecycleHookResult
} from '../../shared/scheduler-contracts'
import {
  findLifecycleHookDelivery,
  getLifecycleHookSource,
  recordLifecycleHookDelivery
} from '../db/lifecycle-hooks'
import { requestSchedulerCheck } from '../db/scheduler'
import { getWorkOrder } from '../db/work-orders'
import { withTransaction } from '../db/store-shared'
import type { AdeStore } from '../db/store'

export type LifecycleHookUnsigned = Omit<LifecycleHookInput, 'signature'>

const MAX_FACTS_BYTES = 16_384
const MAX_FACTS_DEPTH = 6

export function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  if (typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map((item) => canonicalJson(item ?? null)).join(',') + ']'
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort()
    return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(record[key])).join(',') + '}'
  }
  return 'null'
}

export function canonicalLifecycleHookPayload(input: LifecycleHookUnsigned): string {
  return canonicalJson({
    sourceId: input.sourceId,
    projectId: input.projectId,
    hookKind: input.hookKind,
    replayId: input.replayId,
    occurredAt: input.occurredAt,
    orderId: input.orderId,
    orderVersion: input.orderVersion,
    purpose: input.purpose,
    observationWindow: { start: input.observationWindow.start, end: input.observationWindow.end },
    facts: input.facts
  })
}

export function signLifecycleHook(secret: string, input: LifecycleHookUnsigned): string {
  return createHmac('sha256', secret).update(canonicalLifecycleHookPayload(input)).digest('hex')
}

export function verifyLifecycleHookSignature(secret: string, input: LifecycleHookInput): boolean {
  if (typeof input.signature !== 'string' || !/^[0-9a-f]{64}$/i.test(input.signature)) return false
  const expected = Buffer.from(signLifecycleHook(secret, input), 'hex')
  const provided = Buffer.from(input.signature, 'hex')
  if (expected.length !== provided.length) return false
  try {
    return timingSafeEqual(expected, provided)
  } catch {
    return false
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function validateFacts(value: unknown, depth: number = 0): string | null {
  if (depth > MAX_FACTS_DEPTH) return 'facts 嵌套过深'
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return null
  if (typeof value === 'number') return Number.isFinite(value) ? null : 'facts 不能含非有限数字'
  if (Array.isArray(value)) {
    for (const item of value) {
      const error = validateFacts(item, depth + 1)
      if (error) return error
    }
    return null
  }
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return 'facts 含禁用键: ' + key
      if (key.length > 200) return 'facts 键过长'
      const error = validateFacts(child, depth + 1)
      if (error) return error
    }
    return null
  }
  return 'facts 只能是 JSON 结构'
}

export interface LifecycleHookShapeResult {
  ok: boolean
  input?: LifecycleHookInput
  reason?: string
}

export function validateLifecycleHookShape(raw: unknown): LifecycleHookShapeResult {
  if (!isPlainObject(raw)) return { ok: false, reason: 'hook 输入必须是对象' }
  const r = raw as Record<string, unknown>
  const required = ['sourceId', 'projectId', 'hookKind', 'replayId', 'occurredAt', 'purpose']
  for (const key of required) {
    if (typeof r[key] !== 'string' || String(r[key]).trim() === '') {
      return { ok: false, reason: 'hook 缺少字段: ' + key }
    }
  }
  if (!(LIFECYCLE_HOOK_KINDS as readonly string[]).includes(String(r.hookKind))) {
    return { ok: false, reason: '未知 hookKind: ' + String(r.hookKind) }
  }
  if (String(r.replayId).length > 200) return { ok: false, reason: 'replayId 过长' }
  if (!Number.isFinite(Date.parse(String(r.occurredAt)))) return { ok: false, reason: 'occurredAt 不是有效时间' }
  const orderId = r.orderId === undefined || r.orderId === null ? null : r.orderId
  if (orderId !== null && (typeof orderId !== 'string' || orderId.trim() === '')) {
    return { ok: false, reason: 'orderId 必须是非空字符串或 null' }
  }
  const orderVersion = r.orderVersion === undefined || r.orderVersion === null ? null : r.orderVersion
  if (orderVersion !== null) {
    if (!Number.isInteger(orderVersion) || Number(orderVersion) < 0) {
      return { ok: false, reason: 'orderVersion 必须是非负整数或 null' }
    }
    if (orderId === null) return { ok: false, reason: '没有工单时不能给 orderVersion' }
  }
  if (orderId !== null && orderVersion === null) {
    return { ok: false, reason: '有工单时必须给 orderVersion（用于消费前复查版本）' }
  }
  const window = r.observationWindow
  if (!isPlainObject(window)) return { ok: false, reason: 'hook 缺少 observationWindow' }
  const start = Date.parse(String(window.start))
  const end = Date.parse(String(window.end))
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return { ok: false, reason: 'observationWindow 需要有效的 start < end' }
  }
  const facts = r.facts === undefined ? {} : r.facts
  if (!isPlainObject(facts)) return { ok: false, reason: 'facts 必须是对象' }
  const factsError = validateFacts(facts)
  if (factsError) return { ok: false, reason: factsError }
  if (Buffer.byteLength(JSON.stringify(facts), 'utf8') > MAX_FACTS_BYTES) {
    return { ok: false, reason: 'facts 超过大小上限' }
  }
  if (typeof r.signature !== 'string' || r.signature.length === 0) {
    return { ok: false, reason: 'hook 缺少 signature' }
  }
  return {
    ok: true,
    input: {
      sourceId: String(r.sourceId).trim(),
      projectId: String(r.projectId).trim(),
      hookKind: String(r.hookKind) as LifecycleHookKind,
      replayId: String(r.replayId),
      occurredAt: new Date(String(r.occurredAt)).toISOString(),
      orderId: orderId === null ? null : String(orderId),
      orderVersion: orderVersion === null ? null : Number(orderVersion),
      purpose: String(r.purpose).trim(),
      observationWindow: { start: new Date(start).toISOString(), end: new Date(end).toISOString() },
      facts: facts as Record<string, unknown>,
      signature: r.signature
    }
  }
}

function payloadHashOf(input: LifecycleHookInput): string {
  return createHash('sha256').update(canonicalLifecycleHookPayload(input)).digest('hex')
}

function payloadJsonOf(input: LifecycleHookInput): string {
  const { signature: _signature, ...rest } = input
  return JSON.stringify(rest)
}

function reject(
  store: AdeStore,
  input: LifecycleHookInput | null,
  code: LifecycleHookCode,
  reason: string,
  options: { sourceId?: string; projectId?: string; recordDelivery?: boolean; at?: string } = {}
): LifecycleHookResult {
  const at = options.at ?? new Date().toISOString()
  if (input && options.recordDelivery && options.sourceId) {
    try {
      recordLifecycleHookDelivery(store, {
        sourceId: options.sourceId,
        projectId: options.projectId ?? input.projectId,
        replayId: input.replayId,
        decision: 'rejected',
        code,
        reason,
        payloadHash: payloadHashOf(input),
        payloadJson: payloadJsonOf(input),
        at
      })
    } catch {
      // 重放等拒绝路径的记录失败不影响拒绝结论。
    }
  }
  const auditProjectId = options.projectId ?? input?.projectId ?? null
  if (auditProjectId && store.getProject(auditProjectId)) {
    store.recordAudit({
      projectId: auditProjectId,
      actor: 'hook',
      action: 'scheduler.hook_rejected',
      eventType: 'lifecycle_hook',
      decision: 'blocked',
      reason: code + ': ' + reason,
      metadataJson: JSON.stringify({
        code,
        sourceId: options.sourceId ?? input?.sourceId ?? null,
        replayId: input?.replayId ?? null,
        hookKind: input?.hookKind ?? null
      })
    })
  }
  return {
    accepted: false,
    code,
    reason,
    checkKey: null,
    check: null,
    deliveryId: null,
    created: false,
    merged: false
  }
}

/**
 * 接收一条外部生命周期 hook。返回 accepted=false 时没有产生候选检查。
 * 输入可以是 unknown（真正的边界处反序列化来的值），这里负责形状校验。
 */
export function ingestLifecycleHook(
  store: AdeStore,
  raw: unknown,
  options: { now?: string } = {}
): LifecycleHookResult {
  const at = options.now ?? new Date().toISOString()
  const shape = validateLifecycleHookShape(raw)
  if (!shape.ok || !shape.input) {
    return reject(store, null, 'HOOK_INPUT_INVALID', shape.reason ?? 'hook 输入无效', { at })
  }
  const input = shape.input
  const source = getLifecycleHookSource(store, input.sourceId)
  if (!source) {
    return reject(store, input, 'HOOK_SOURCE_UNKNOWN', 'hook 来源不存在', { at })
  }
  if (source.projectId !== input.projectId) {
    return reject(store, input, 'HOOK_PROJECT_MISMATCH', 'hook 来源不属于该项目', {
      sourceId: source.id,
      projectId: source.projectId,
      recordDelivery: true,
      at
    })
  }
  if (!source.enabled) {
    return reject(store, input, 'HOOK_SOURCE_DISABLED', 'hook 来源已停用', {
      sourceId: source.id,
      projectId: source.projectId,
      recordDelivery: true,
      at
    })
  }
  if (!verifyLifecycleHookSignature(source.secret, input)) {
    return reject(store, input, 'HOOK_SIGNATURE_INVALID', 'hook 签名无效（伪造或篡改）', {
      sourceId: source.id,
      projectId: source.projectId,
      recordDelivery: true,
      at
    })
  }
  const existingDelivery = findLifecycleHookDelivery(store, source.id, input.replayId)
  if (existingDelivery) {
    return reject(store, input, 'HOOK_REPLAYED', 'replayId 已使用过，重放输入被拒绝', {
      sourceId: source.id,
      projectId: source.projectId,
      at
    })
  }
  if (input.orderId !== null) {
    const order = getWorkOrder(store, input.orderId)
    if (!order || order.projectId !== input.projectId) {
      return reject(store, input, 'HOOK_TARGET_MISMATCH', 'hook 指向的工单不存在或不属于该项目', {
        sourceId: source.id,
        projectId: source.projectId,
        recordDelivery: true,
        at
      })
    }
  }
  const payloadHash = payloadHashOf(input)
  const payloadJson = payloadJsonOf(input)
  try {
    return withTransaction(store, (): LifecycleHookResult => {
      const request = requestSchedulerCheck(store, {
        projectId: input.projectId,
        orderId: input.orderId,
        orderVersion: input.orderVersion ?? 0,
        purpose: input.purpose,
        windowStart: input.observationWindow.start,
        windowEnd: input.observationWindow.end,
        ruleVersion: 0,
        scheduleId: null,
        requiredScopes: ['manager.event.enqueue'],
        missedCount: 0,
        sources: [
          {
            kind: 'lifecycle_hook',
            sourceId: source.id,
            at: input.occurredAt,
            hookKind: input.hookKind,
            replayId: input.replayId
          }
        ],
        at
      })
      const delivery = recordLifecycleHookDelivery(store, {
        sourceId: source.id,
        projectId: source.projectId,
        replayId: input.replayId,
        decision: 'accepted',
        code: 'HOOK_ACCEPTED',
        reason: '来源、项目、签名、重放与目标校验通过，只产生候选检查',
        payloadHash,
        payloadJson,
        checkKey: request.check.checkKey,
        at
      })
      store.recordAudit({
        projectId: source.projectId,
        actor: 'hook',
        action: 'scheduler.hook_accepted',
        eventType: 'lifecycle_hook',
        decision: 'allowed',
        reason: 'hook → 候选检查 ' + request.check.checkKey,
        metadataJson: JSON.stringify({
          sourceId: source.id,
          replayId: input.replayId,
          hookKind: input.hookKind,
          checkKey: request.check.checkKey,
          created: request.created,
          merged: request.merged,
          deliveryId: delivery.id
        })
      })
      return {
        accepted: true,
        code: 'HOOK_ACCEPTED',
        reason: '只产生候选检查，消费前还需过门禁',
        checkKey: request.check.checkKey,
        check: request.check,
        deliveryId: delivery.id,
        created: request.created,
        merged: request.merged
      }
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return reject(store, input, 'HOOK_INPUT_INVALID', '写入候选检查失败: ' + message, {
      sourceId: source.id,
      projectId: source.projectId,
      at
    })
  }
}

export const ingestLifecycleHookEvent = ingestLifecycleHook
