import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import type { FeishuDelivery, FeishuReply } from './channel'
import type { FeishuConfig } from './config'
import type { FeishuEventKind } from './events'

type Handler = (payload: unknown) => Promise<unknown>
type Settings = Record<string, unknown>
type Dispatcher = { register(handlers: Record<FeishuEventKind, Handler>): Dispatcher }
type Socket = {
  start(options: { eventDispatcher: Dispatcher }): Promise<void>
  close(options: { force: boolean }): void
}
export interface FeishuSdk {
  Domain: { Feishu: unknown }
  EventDispatcher: new (options: Settings) => Dispatcher
  WSClient: new (options: Settings) => Socket
  Client: new (options: Settings) => {
    request(input: { method: 'GET'; url: string }): Promise<{
      code?: number; bot?: { open_id?: string; activate_status?: number }
      data?: { bot?: { open_id?: string; activate_status?: number } }
    }>
    im: { message: { reply(input: {
      path: { message_id: string }
      data: { msg_type: string; content: string; uuid: string }
    }): Promise<{ code?: number; data?: { message_id?: string } }> } }
  }
}

export const FEISHU_SDK_VERSION = '1.76.0'

export function loadFeishuSdk(): FeishuSdk {
  const hostRequire = createRequire(__filename)
  const name = '@larksuiteoapi/node-sdk'
  try {
    if (hostRequire(name + '/package.json').version !== FEISHU_SDK_VERSION) {
      throw new Error('wrong SDK version')
    }
    return hostRequire(name) as FeishuSdk
  } catch {
    throw new Error('FEISHU_SDK_UNAVAILABLE_OR_WRONG_VERSION')
  }
}

function encodeReply(reply: FeishuReply): { msg_type: string; content: string } {
  if (reply.type === 'text') return { msg_type: 'text', content: JSON.stringify({ text: reply.text }) }
  if (reply.review) return {
    msg_type: 'interactive',
    content: JSON.stringify({
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: 'OAW 发布审核' } },
      body: { elements: [
        { tag: 'markdown', content: `当前项目有 **${reply.count}** 项待确认事项。\n${reply.review.label}\n请先在 OAW 核对此版本。批准仅记录审核决定，发布另行执行。其它事项请到 OAW 查看。` },
        { tag: 'column_set', columns: [
          { label: '批准', nonce: reply.review.approve, type: 'primary' },
          { label: '驳回', nonce: reply.review.reject, type: 'danger' }
        ].map(({ label, nonce, type }) => ({
          tag: 'column', width: 'weighted', weight: 1, elements: [{
            tag: 'button', type, text: { tag: 'plain_text', content: label },
            behaviors: [{ type: 'callback', value: { nonce } }]
          }]
        })) }
      ] }
    })
  }
  return {
    msg_type: 'interactive',
    content: JSON.stringify({
      header: { title: { tag: 'plain_text', content: 'OAW 待确认事项' } },
      elements: [{ tag: 'markdown', content: `当前项目有 **${reply.count}** 项待确认事项。请打开 OAW 完成确认。` }]
    })
  }
}

export function createFeishuTransport(sdk: FeishuSdk, config: FeishuConfig, appSecret: string,
  onState: (state: string) => void): FeishuDelivery & {
    start(receive: (kind: FeishuEventKind, payload: unknown) => unknown, beforeListen?: () => void): Promise<void>
    stop(): void
  } {
  // SDK logging can contain HTTP errors, credentials or event data.
  const quiet = () => undefined
  const logger = { error: quiet, warn: quiet, info: quiet, debug: quiet, trace: quiet }
  const settings = { appId: config.appId, appSecret, domain: sdk.Domain.Feishu, logger }
  const api = new sdk.Client(settings)
  let active = false
  const ws = new sdk.WSClient({
    ...settings, autoReconnect: true, handshakeTimeoutMs: 10_000, wsConfig: { pingTimeout: 10 },
    onReady: () => { if (active) onState('online') },
    onReconnecting: () => { if (active) onState('reconnecting') },
    onReconnected: () => { if (active) onState('online') },
    onError: () => { if (active) onState('connection_failed') }
  })

  return {
    async start(receive, beforeListen) {
      onState('verifying_bot')
      const result = await withDeadline(api.request({ method: 'GET', url: '/open-apis/bot/v3/info' }))
      const bot = result?.bot ?? result?.data?.bot
      if (result?.code !== 0 || bot?.open_id !== config.botOpenId || bot?.activate_status !== 2) {
        throw new Error('FEISHU_BOT_IDENTITY_UNVERIFIED')
      }
      active = true
      beforeListen?.()
      onState('connecting')
      await ws.start({ eventDispatcher: new sdk.EventDispatcher({ logger }).register({
        'im.message.receive_v1': async payload => {
          if (active) receive('im.message.receive_v1', payload)
        },
        'card.action.trigger': async payload => {
          const outcome = active ? receive('card.action.trigger', payload) : 'rejected'
          return outcome === 'admitted'
            ? { toast: { type: 'success', content: 'OAW 已记录裁决。' } }
            : { toast: { type: 'info', content: '请在 OAW 核对当前审批状态。' } }
        }
      }) })
    },
    stop() {
      if (!active) return
      active = false
      ws.close({ force: true })
      onState('stopped')
    },
    async reply(messageId, requestId, reply) {
      if (!active) return null
      const uuid = createHash('sha256').update(requestId).digest('hex').slice(0, 48)
      // Feishu's uuid deduplicates at the API. Timeout is still an unknown receipt.
      const result = await withDeadline(api.im.message.reply({
        path: { message_id: messageId }, data: { ...encodeReply(reply), uuid }
      }))
      return result?.code === 0 ? result.data?.message_id ?? null : null
    }
  }
}

async function withDeadline<T>(request: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      request,
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 15_000) })
    ])
  } finally {
    clearTimeout(timer)
  }
}
