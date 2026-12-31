import { callMainRpc } from '../browser/main-rpc'
import type { AdeStore } from '../db/store'
import type { TeamReceipt, TeamSend } from '../../shared/team-contracts'
import { FeishuChannel } from './channel'
import { FEISHU_SECRET_RPC, readFeishuConfig, sameFeishuAccount } from './config'
import { createFeishuTransport, loadFeishuSdk } from './transport'

export async function startDesktopFeishu(store: AdeStore, dataDir: string,
  sendTeam: (send: TeamSend) => Promise<TeamReceipt>): Promise<void> {
  const read = () => readFeishuConfig(dataDir)
  const config = read()
  if (!config) return
  const sdk = loadFeishuSdk()
  const secret = await callMainRpc<string | null>(FEISHU_SECRET_RPC, { appId: config.appId }, 10_000)
  if (!secret) throw new Error('FEISHU_SECRET_UNAVAILABLE')
  const current = read()
  if (!current || !sameFeishuAccount(current, config)) return

  let state = 'offline'
  const transport = createFeishuTransport(sdk, config, secret, value => { state = value })
  const channel = new FeishuChannel(store, config, read, sendTeam, transport)
  try {
    await transport.start((kind, payload) => channel.receive(kind, payload), () => {
      const verified = read()
      if (!verified || !sameFeishuAccount(verified, config)) throw new Error('FEISHU_BINDING_CHANGED')
      channel.start()
    })
  } catch {
    channel.stop()
    transport.stop()
    throw new Error('FEISHU_TRANSPORT_START_FAILED')
  }
  let last = ''
  const monitor = setInterval(() => {
    let allowed = false
    try {
      const next = read()
      allowed = Boolean(next && sameFeishuAccount(next, config) && config.bindings.some(original =>
        next.bindings.some(binding => binding.chatId === original.chatId &&
          binding.chatType === original.chatType && binding.projectId === original.projectId)))
    } catch { /* Invalid local config fails closed. */ }
    channel.reconcile()
    if (!allowed) stop()
    const summary = JSON.stringify({ state, ...channel.diagnostics() })
    if (last !== summary) console.info('[feishu]', summary)
    last = summary
  }, 2_000)
  monitor.unref()

  function stop(): void {
    channel.stop()
    transport.stop()
    clearInterval(monitor)
    process.removeListener('exit', stop)
  }
  process.once('exit', stop)
}
