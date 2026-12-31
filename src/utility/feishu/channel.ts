import { resolveFeishuPublishReview } from '../db/approvals'
import { withTransaction } from '../db/store-shared'
import { approvalLifetimeMs, currentPublishReview, digest, newNonce } from './approval'
import { createHash } from 'node:crypto'
import { setTimeout, clearTimeout } from 'node:timers'
import type { TeamReceipt, TeamSend } from '../../shared/team-contracts'
import type { AdeStore } from '../db/store'
import { sameFeishuAccount } from './config'
import type { FeishuConfig } from './config'
import { callbackContext, envelope, messageEvent, nativeId } from './events'
import type { FeishuEventKind } from './events'

export type FeishuReply =
  | { type: 'text'; text: string }
  | { type: 'approval_summary'; count: number; review?: { label: string; approve: string; reject: string } }

export interface FeishuDelivery {
  reply(messageId: string, requestId: string, reply: FeishuReply): Promise<string | null>
}

interface NativeReceipt {
  messageId: string | null
  parentMessageId: string | null
  chatId: string | null
  chatType: string | null
  senderId: string | null
  text?: string
}

interface Receipt {
  seq: number
  project_id: string
  request_id: string
  native_message_id: string | null
  native_chat_id: string
  chat_type: 'p2p' | 'group'
  sender_open_id: string
  event_kind: FeishuEventKind
  parent_message_id: string | null
  pending_text: string
}

export class FeishuChannel {
  private running = false
  private readonly drains = new Map<string, Promise<void>>()
  private lastReceiveAt: number | null = null
  private lastFailure: string | null = null

  constructor(
    private readonly store: AdeStore,
    private readonly config: FeishuConfig,
    private readonly readCurrentConfig: () => FeishuConfig | null,
    private readonly sendTeam: (send: TeamSend) => Promise<TeamReceipt>,
    private readonly delivery: FeishuDelivery,
    private readonly receiptWaitMs = 2_000
  ) {}

  start(): void {
    if (this.running) return
    const db = this.store.db
    db.prepare(`
      UPDATE feishu_approval_challenges SET state = 'revoked' WHERE state = 'issuing'
        AND receipt_seq IN (SELECT seq FROM feishu_channel_receipts
                            WHERE account_id = ? AND app_id = ? AND tenant_key = ?)
    `).run(...this.account())
    db.prepare(`
      UPDATE feishu_manager_results SET delivery_state = 'unknown', text = '' WHERE delivery_state = 'sending'
        AND request_id IN (SELECT request_id FROM feishu_channel_receipts
                           WHERE account_id = ? AND app_id = ? AND tenant_key = ?)
    `).run(...this.account())
    db.prepare(`
      UPDATE feishu_channel_receipts SET delivery_state = 'unknown', reason = 'delivery_interrupted'
      WHERE account_id = ? AND app_id = ? AND tenant_key = ? AND delivery_state = 'sending'
    `).run(...this.account())
    db.prepare(`
      UPDATE feishu_channel_receipts SET state = 'pending'
      WHERE account_id = ? AND app_id = ? AND tenant_key = ? AND state = 'processing'
        AND event_kind = 'card.action.trigger' AND delivery_state = 'none'
    `).run(...this.account())
    // A previous process may have crossed the canonical dispatch boundary.
    // Resume only receipts that have never been claimed.
    db.prepare(`
      UPDATE feishu_channel_receipts SET state = 'unknown', reason = 'processing_interrupted', pending_text = NULL
      WHERE account_id = ? AND app_id = ? AND tenant_key = ? AND state = 'processing'
    `).run(...this.account())
    const pending = db.prepare(`
      SELECT project_id FROM feishu_channel_receipts
      WHERE account_id = ? AND app_id = ? AND tenant_key = ? AND state = 'pending'
      GROUP BY project_id ORDER BY MIN(seq)
    `).all(...this.account()) as Array<{ project_id: string }>
    this.running = true
    for (const row of pending) this.schedule(row.project_id)
    this.reconcile()
  }

  stop(): void {
    this.running = false
  }

  diagnostics() {
    return { running: this.running, lastReceiveAt: this.lastReceiveAt, lastFailure: this.lastFailure }
  }

  /** Called only by the authenticated SDK dispatcher. SQLite admission precedes acknowledgement. */
  receive(kind: FeishuEventKind, payload: unknown): 'admitted' | 'duplicate' | 'rejected' {
    if (!this.running) return 'rejected'
    this.lastReceiveAt = Date.now()
    const event = envelope(payload, kind, this.config)
    if (!event) return 'rejected'
    const { eventId, body } = event
    const requestId = 'feishu:' + createHash('sha256')
      .update(JSON.stringify([...this.account(), eventId])).digest('hex')

    if (kind === 'card.action.trigger') {
      try {
        return this.receiveDecision(eventId, requestId, body)
      } catch {
        this.lastFailure = 'approval_callback_failed'
        return 'rejected'
      }
    }

    const message = messageEvent(body, this.config)
    const initialBinding = this.config.bindings.find(item =>
      item.chatId === message.chatId && item.chatType === message.chatType)
    const projectId = initialBinding?.projectId ?? null
    const reason = message.reason ?? (projectId && this.allowed(projectId, message.chatId, message.chatType, message.senderId)
      ? null : 'binding_inactive')
    if (!this.insert(kind, eventId, requestId, message, projectId, reason)) return 'duplicate'
    if (reason || !projectId) return 'rejected'
    this.schedule(projectId)
    return 'admitted'
  }

  private receiveDecision(eventId: string, requestId: string, body: Record<string, unknown>) {
    const context = callbackContext(body, this.config)
    const route = this.config.bindings.find(item => item.chatType === 'p2p' && item.chatId === context.chatId)
    const projectId = route?.projectId ?? null
    const cardMessageId = context.parentMessageId
    const native = { messageId: null, chatType: 'p2p', chatId: context.chatId,
      parentMessageId: cardMessageId, senderId: context.senderId }
    const { db } = this.store
    if (projectId && context.senderId === this.config.ceoOpenId &&
      !this.allowed(projectId, context.chatId, 'p2p', context.senderId)) this.reconcile()
    const outcome = withTransaction(this.store, () => {
      const authorized = projectId && cardMessageId &&
        this.allowed(projectId, context.chatId, 'p2p', context.senderId)
      if (!this.insert('card.action.trigger', eventId, requestId, native, projectId,
        authorized && context.nonce ? null : 'callback_context_rejected')) return 'duplicate'
      if (!authorized || !context.nonce || !projectId || !cardMessageId) return 'rejected'
      const hash = digest(context.nonce)
      const challenge = db.prepare(`
        SELECT c.receipt_seq, c.approval_id, c.snapshot, c.approve_hash
        FROM feishu_approval_challenges c JOIN feishu_channel_receipts r ON r.seq = c.receipt_seq
        WHERE r.account_id = ? AND r.app_id = ? AND r.tenant_key = ? AND r.project_id = ?
          AND r.native_chat_id = ? AND r.sender_open_id = ? AND r.chat_type = 'p2p'
          AND r.delivery_state = 'sent' AND r.outbound_message_id = c.card_message_id
          AND c.card_message_id = ? AND c.state = 'active' AND c.expires_at > ?
          AND (c.approve_hash = ? OR c.reject_hash = ?)
      `).get(...this.account(), projectId, context.chatId, context.senderId, cardMessageId,
        Date.now(), hash, hash) as { receipt_seq: number; approval_id: string; snapshot: string; approve_hash: string } | undefined
      const reject = () => {
        db.prepare("UPDATE feishu_channel_receipts SET state = 'rejected', reason = 'approval_challenge_rejected' WHERE request_id = ?")
          .run(requestId)
        return 'rejected' as const
      }
      if (!challenge) return reject()
      const current = currentPublishReview(this.store, projectId, challenge.approval_id)
      if (current?.snapshot !== challenge.snapshot) {
        db.prepare("UPDATE feishu_approval_challenges SET state = 'revoked' WHERE receipt_seq = ?").run(challenge.receipt_seq)
        return reject()
      }
      const status = hash === challenge.approve_hash ? 'approved' : 'rejected'
      const consumed = db.prepare(`
        UPDATE feishu_approval_challenges SET state = 'consumed'
        WHERE receipt_seq = ? AND state = 'active' AND expires_at > ?
      `).run(challenge.receipt_seq, Date.now())
      if (consumed.changes !== 1) return reject()
      resolveFeishuPublishReview(this.store, challenge.approval_id, status, {
        accountId: this.config.accountId, appId: this.config.appId, tenantKey: this.config.tenantKey,
        openId: this.config.ceoOpenId, requestId, cardMessageId
      })
      db.prepare('UPDATE feishu_channel_receipts SET canonical_message_id = ?, pending_text = ? WHERE request_id = ?')
        .run(challenge.approval_id, status === 'approved' ? 'OAW 已记录批准。发布仍需另行执行。' : 'OAW 已记录驳回。', requestId)
      return 'admitted' as const
    })
    if (outcome === 'admitted' && projectId) this.schedule(projectId)
    return outcome
  }

  /** Sweep only durable, exact request results and revoke cards when their route is removed. */
  reconcile(): void {
    if (!this.running) return
    const { db } = this.store
    db.prepare(`
      UPDATE feishu_approval_challenges SET state = 'revoked' WHERE state = 'active' AND expires_at <= ?
    `).run(Date.now())
    const cards = db.prepare(`
      SELECT r.* FROM feishu_approval_challenges c JOIN feishu_channel_receipts r ON r.seq = c.receipt_seq
      WHERE r.account_id = ? AND r.app_id = ? AND r.tenant_key = ? AND c.state = 'active'
    `).all(...this.account()) as unknown as Receipt[]
    for (const row of cards) {
      if (!this.allowed(row.project_id, row.native_chat_id, 'p2p', row.sender_open_id)) {
        db.prepare("UPDATE feishu_approval_challenges SET state = 'revoked' WHERE receipt_seq = ?").run(row.seq)
      }
    }
    const results = db.prepare(`
      SELECT DISTINCT r.project_id FROM feishu_manager_results m
      JOIN feishu_channel_receipts r ON r.request_id = m.request_id
      WHERE r.account_id = ? AND r.app_id = ? AND r.tenant_key = ?
        AND r.state IN ('processed', 'unknown') AND m.delivery_state = 'none'
    `).all(...this.account()) as Array<{ project_id: string }>
    for (const row of results) this.schedule(row.project_id)
  }

  async whenIdle(): Promise<void> {
    while (this.drains.size) await Promise.all(this.drains.values())
  }

  private account(): [string, string, string] {
    return [this.config.accountId, this.config.appId, this.config.tenantKey]
  }

  private allowed(projectId: string, chatId: string | null, chatType: string | null, senderId: string | null): boolean {
    if (!this.running || senderId !== this.config.ceoOpenId) return false
    try {
      const config = this.readCurrentConfig()
      const project = this.store.getProject(projectId)
      return Boolean(config?.enabled && sameFeishuAccount(config, this.config) &&
        project?.status === 'active' && !project.isDemo &&
        config.bindings.some(item => item.projectId === projectId && item.chatId === chatId && item.chatType === chatType))
    } catch {
      this.lastFailure = 'binding_check_failed'
      return false
    }
  }

  private insert(kind: FeishuEventKind, eventId: string, requestId: string,
    message: NativeReceipt, projectId: string | null, reason: string | null): boolean {
    return this.store.db.prepare(`
      INSERT INTO feishu_channel_receipts (account_id, app_id, tenant_key, event_id, event_kind,
        native_message_id, parent_message_id, native_chat_id, chat_type, sender_open_id, project_id,
        request_id, pending_text, state, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING
    `).run(...this.account(), eventId, kind, message.messageId ?? null,
      message.parentMessageId ?? null, message.chatId ?? null, message.chatType ?? null,
      message.senderId ?? null, projectId, requestId, reason ? null : message.text ?? null,
      reason ? 'rejected' : 'pending', reason).changes === 1
  }

  private schedule(projectId: string): void {
    if (this.drains.has(projectId)) return
    // Keep the WS acknowledgement independent from Manager and outbound I/O.
    const work = new Promise<void>(resolve => setImmediate(resolve))
      .then(() => this.drain(projectId))
      .catch(() => { this.lastFailure = 'receipt_processing_failed' })
      .finally(() => { this.drains.delete(projectId) })
    this.drains.set(projectId, work)
  }

  private async drain(projectId: string): Promise<void> {
    const results = this.store.db.prepare(`
      SELECT r.* FROM feishu_channel_receipts r JOIN feishu_manager_results m ON m.request_id = r.request_id
      WHERE r.account_id = ? AND r.app_id = ? AND r.tenant_key = ? AND r.project_id = ?
        AND r.state IN ('processed', 'unknown') AND m.delivery_state = 'none' ORDER BY r.seq
    `).all(...this.account(), projectId) as unknown as Receipt[]
    for (const row of results) await this.deliverResult(row)
    const next = this.store.db.prepare(`
      SELECT * FROM feishu_channel_receipts WHERE account_id = ? AND app_id = ? AND tenant_key = ?
        AND project_id = ? AND state = 'pending' ORDER BY seq LIMIT 1
    `)
    while (this.running) {
      const row = next.get(...this.account(), projectId) as Receipt | undefined
      if (!row) return
      await this.process(row)
    }
  }

  private async deliverResult(row: Receipt): Promise<boolean> {
    if (!this.running) return false
    const { db } = this.store
    const result = db.prepare(`
      SELECT m.text, m.canonical_message_id FROM feishu_manager_results m
      JOIN bot_messages b ON b.id = m.bot_message_id AND b.project_id = ? AND b.audience = ?
      JOIN team_messages u ON u.id = m.canonical_message_id AND u.project_id = b.project_id
        AND u.client_request_id = m.request_id AND u.source_kind = 'message' AND u.audience = b.audience
      JOIN team_messages p ON p.source_kind = 'bot_message' AND p.source_id = b.id
        AND p.project_id = b.project_id AND p.reply_to_id = u.id AND p.audience = b.audience
      WHERE (b.audience = 'private' AND p.visibility = 'restricted'
        OR b.audience = 'team' AND p.visibility = 'project' AND p.published_to_project_at IS NOT NULL) AND m.request_id = ? AND m.delivery_state = 'none' AND b.kind = 'text' AND b.role = 'bot'
    `).get(row.project_id, row.chat_type === 'p2p' ? 'private' : 'team', row.request_id) as
      { text: string; canonical_message_id: string } | undefined
    const update = db.prepare("UPDATE feishu_manager_results SET delivery_state = ?, outbound_message_id = ?, text = '' WHERE request_id = ?")
    if (!result || !row.native_message_id || !this.allowed(row.project_id, row.native_chat_id, row.chat_type, row.sender_open_id)) {
      db.prepare("UPDATE feishu_manager_results SET delivery_state = 'suppressed', text = '' WHERE request_id = ? AND delivery_state = 'none'")
        .run(row.request_id)
      return false
    }
    const claimed = db.prepare("UPDATE feishu_manager_results SET delivery_state = 'sending' WHERE request_id = ? AND delivery_state = 'none'")
      .run(row.request_id)
    if (claimed.changes !== 1) return false
    db.prepare('UPDATE feishu_channel_receipts SET canonical_message_id = ? WHERE seq = ?')
      .run(result.canonical_message_id, row.seq)
    const id = await this.sendReply(row.native_message_id, row.request_id + ':manager', { type: 'text', text: result.text })
    update.run(id ? 'sent' : 'unknown', id, row.request_id)
    // If this was the only outbound message, keep the primary receipt useful as well.
    db.prepare("UPDATE feishu_channel_receipts SET delivery_state = ?, outbound_message_id = ? WHERE seq = ? AND delivery_state = 'none'")
      .run(id ? 'sent' : 'unknown', id, row.seq)
    return true
  }

  private async process(row: Receipt): Promise<void> {
    const { db } = this.store
    const active = () => this.allowed(row.project_id, row.native_chat_id, row.chat_type, row.sender_open_id)
    const finish = (state: string, reason: string | null, canonicalMessageId: string | null = null) =>
      db.prepare(`
        UPDATE feishu_channel_receipts SET state = ?, reason = ?, pending_text = NULL, canonical_message_id = COALESCE(?, canonical_message_id)
        WHERE seq = ?
      `).run(state, reason, canonicalMessageId, row.seq)

    const claim = db.prepare("UPDATE feishu_channel_receipts SET state = 'processing' WHERE seq = ? AND state = 'pending'")
      .run(row.seq)
    if (claim.changes !== 1) return
    if (!active()) {
      finish('rejected', 'binding_inactive')
      return
    }
    if (row.event_kind === 'card.action.trigger') {
      await this.deliver(row, { type: 'text', text: row.pending_text }, active)
      finish('processed', null)
      return
    }
    let reply: FeishuReply = { type: 'text', text: 'OAW 已接收消息。此处暂无可转发的管家回复。' }
    let queuedReceipt = false
    let receipt: TeamReceipt | undefined
    try {
      if (row.chat_type === 'p2p' && row.pending_text === '/approvals') {
        const count = db.prepare("SELECT COUNT(*) AS count FROM approvals WHERE project_id = ? AND status = 'pending'")
          .get(row.project_id) as { count: number }
        const ids = db.prepare(`
          SELECT id FROM approvals WHERE project_id = ? AND status = 'pending' AND kind = 'publish_confirm'
          ORDER BY rowid DESC LIMIT 20
        `).all(row.project_id) as Array<{ id: string }>
        reply = { type: 'approval_summary', count: count.count }
        for (const { id } of ids) {
          const review = currentPublishReview(this.store, row.project_id, id)
          if (!review) continue
          const approve = newNonce()
          const reject = newNonce()
          db.prepare(`
            INSERT INTO feishu_approval_challenges
              (receipt_seq, approval_id, snapshot, approve_hash, reject_hash, expires_at, state)
            VALUES (?, ?, ?, ?, ?, ?, 'issuing')
          `).run(row.seq, id, review.snapshot, digest(approve), digest(reject), Date.now() + approvalLifetimeMs)
          reply.review = { label: review.label, approve, reject }
          break
        }
      } else if (row.chat_type === 'p2p' && row.pending_text === '/status') {
        const tasks = db.prepare('SELECT COUNT(*) AS count FROM tasks WHERE project_id = ?')
          .get(row.project_id) as { count: number }
        reply = { type: 'text', text: `OAW 已绑定项目共有 ${tasks.count} 项任务。请在 OAW 查看任务详情。` }
      } else if (/^(同意|批准|拒绝|驳回|approve|reject|yes|no)[。.!！]?$/i.test(row.pending_text)) {
        finish('rejected', 'approval_requires_desktop')
        await this.deliver(row, { type: 'text', text: '请在 OAW 审批卡中完成确认。' }, active)
        return
      } else {
        const completion = this.sendTeam({
          projectId: row.project_id, clientRequestId: row.request_id, text: row.pending_text,
          operationKind: 'message', audience: row.chat_type === 'p2p' ? 'private' : 'team'
        })
        let cancelWait: (() => void) | undefined
        try {
          receipt = await Promise.race([completion, new Promise<undefined>(resolve => {
            const timeout = setTimeout(resolve, this.receiptWaitMs)
            cancelWait = () => clearTimeout(timeout)
          })])
        } finally {
          cancelWait?.()
        }
        if (!receipt) {
          queuedReceipt = true
          await this.deliver(row, { type: 'text', text: 'OAW 已接收，正在等待管家处理。' }, active)
          receipt = await completion
        }
      }
    } catch {
      this.lastFailure = 'canonical_send_unknown'
      finish('unknown', 'canonical_send_unknown')
      if (!queuedReceipt) await this.deliver(row, { type: 'text', text: 'OAW 未能确认处理结果，请在桌面端核对。' }, active)
      return
    }
    if (receipt?.status === 'blocked') {
      finish('rejected', 'canonical_send_blocked')
      reply = { type: 'text', text: 'OAW 暂无法处理这条消息。请在桌面端查看。' }
    } else if (receipt?.sendState === 'uncertain') {
      finish('unknown', 'canonical_send_unknown', receipt.messageId)
      reply = { type: 'text', text: 'OAW 未能确认处理结果，请在桌面端核对。' }
    } else {
      finish('processed', null, receipt?.messageId)
    }
    if (receipt && receipt.status !== 'blocked' && receipt.sendState !== 'uncertain' && await this.deliverResult(row)) return
    if (!queuedReceipt) {
      if (receipt?.status === 'queued') reply = { type: 'text', text: 'OAW 已将消息排队，正在等待管家处理。' }
      await this.deliver(row, reply, active)
    }
  }

  private async deliver(row: Receipt, reply: FeishuReply, active: () => boolean): Promise<void> {
    const update = this.store.db.prepare(`
      UPDATE feishu_channel_receipts SET delivery_state = ?, outbound_message_id = ? WHERE seq = ?
    `)
    const card = reply.type === 'approval_summary' && Boolean(reply.review)
    const canSend = active()
    if (canSend) update.run('sending', null, row.seq)
    const parent = row.event_kind === 'card.action.trigger' ? row.parent_message_id : row.native_message_id
    const id = canSend && parent ? await this.sendReply(parent, row.request_id, reply) : null
    withTransaction(this.store, () => {
      update.run(id ? 'sent' : canSend ? 'unknown' : 'suppressed', id, row.seq)
      if (card) {
        this.store.db.prepare(`
          UPDATE feishu_approval_challenges SET state = ?, card_message_id = ?
          WHERE receipt_seq = ? AND state = 'issuing'
        `).run(id && active() ? 'active' : 'revoked', id, row.seq)
      }
    })
  }

  private async sendReply(parent: string, requestId: string, reply: FeishuReply): Promise<string | null> {
    try {
      const id = nativeId(await this.delivery.reply(parent, requestId, reply), 'om_')
      if (id) return id
    } catch {
      // The provider may have accepted the request before the connection failed.
    }
    this.lastFailure = 'delivery_unknown'
    return null
  }
}
