import type { FeishuConfig } from './config'

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function nativeId(value: unknown, prefix = ''): string | null {
  return typeof value === 'string' && value.startsWith(prefix) &&
    /^[a-zA-Z0-9_-]{1,160}$/.test(value) && value.length > prefix.length ? value : null
}

export type FeishuEventKind = 'im.message.receive_v1' | 'card.action.trigger'

export function envelope(value: unknown, kind: FeishuEventKind, config: FeishuConfig) {
  const flat = record(value)
  const header = record(flat.header)
  const body = flat.event === undefined ? flat : record(flat.event)
  // SDK versions can flatten both header and event. Require agreement when both are present.
  for (const [key, expected] of [
    ['event_type', kind], ['tenant_key', config.tenantKey], ['app_id', config.appId]
  ] as const) {
    const supplied = [header[key], flat[key], body[key]].filter(item => item !== undefined)
    if ((header[key] === undefined && flat[key] === undefined) || supplied.some(item => item !== expected)) return null
  }
  const eventId = nativeId(header.event_id ?? flat.event_id)
  if (!eventId || [flat.event_id, body.event_id].some(id => id !== undefined && id !== eventId)) return null
  return { eventId, body }
}

export function callbackContext(body: Record<string, unknown>, config: FeishuConfig) {
  const context = record(body.context)
  const operator = record(body.operator)
  const action = record(body.action)
  const value = record(action.value)
  const inMessage = (body.host === undefined || body.host === 'im_message') &&
    !context.url && !context.preview_token && body.delivery_type !== 'url_preview'
  const nonce = inMessage && action.tag === 'button' && Object.keys(value).length === 1 &&
    typeof value.nonce === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(value.nonce) ? value.nonce : null
  return {
    nonce,
    chatId: nativeId(context.open_chat_id, 'oc_'),
    senderId: operator.tenant_key === undefined || operator.tenant_key === config.tenantKey
      ? nativeId(operator.open_id, 'ou_') : null,
    parentMessageId: nativeId(context.open_message_id, 'om_')
  }
}

export function messageEvent(body: Record<string, unknown>, config: FeishuConfig) {
  const sender = record(body.sender)
  const message = record(body.message)
  const messageId = nativeId(message.message_id, 'om_')
  const chatId = nativeId(message.chat_id, 'oc_')
  const senderId = nativeId(record(sender.sender_id).open_id, 'ou_')
  const parentMessageId = nativeId(message.parent_id, 'om_')
  const chatType = message.chat_type === 'p2p' || message.chat_type === 'group' ? message.chat_type : null
  const base = { messageId, chatId, senderId, parentMessageId, chatType }
  if (!messageId || !chatId || !chatType) return { ...base, reason: 'malformed_message' }
  if (sender.sender_type !== 'user' || senderId !== config.ceoOpenId ||
    (sender.tenant_key !== undefined && sender.tenant_key !== config.tenantKey)) {
    return { ...base, reason: 'sender_not_authorized' }
  }
  if (message.message_type !== 'text' || typeof message.content !== 'string' || message.content.length > 24_000) {
    return { ...base, reason: 'unsupported_content' }
  }
  let text: unknown
  try {
    text = record(JSON.parse(message.content)).text
  } catch {
    return { ...base, reason: 'malformed_content' }
  }
  if (typeof text !== 'string' || text.length > 2_000) return { ...base, reason: 'unsupported_content' }
  if (chatType === 'group') {
    const mentions = Array.isArray(message.mentions) ? message.mentions.map(record) : []
    const keys = mentions.filter(item => record(item.id).open_id === config.botOpenId).map(item => item.key)
    const tokens = String(text).split(/(@_user_\d+)(?![\w])/)
    const addressed = tokens.some((token, index) => index % 2 === 1 && keys.includes(token))
    if (!addressed) return { ...base, reason: 'bot_not_mentioned' }
    text = tokens.map((token, index) => index % 2 === 1 && keys.includes(token) ? '' : token).join('')
  }
  const trimmed = String(text).trim()
  return trimmed ? { ...base, chatType, messageId, chatId, senderId, text: trimmed, reason: null } : { ...base, reason: 'empty_text' }
}
