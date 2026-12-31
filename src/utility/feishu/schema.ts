import type { DatabaseSync } from 'node:sqlite'

export function migrateFeishuChannel(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS feishu_channel_receipts (
      seq INTEGER PRIMARY KEY,
      provider TEXT NOT NULL DEFAULT 'feishu' CHECK (provider = 'feishu'),
      account_id TEXT NOT NULL,
      app_id TEXT NOT NULL,
      tenant_key TEXT NOT NULL,
      event_id TEXT NOT NULL,
      event_kind TEXT NOT NULL,
      native_message_id TEXT,
      parent_message_id TEXT,
      native_chat_id TEXT,
      chat_type TEXT,
      sender_open_id TEXT,
      project_id TEXT,
      request_id TEXT NOT NULL UNIQUE,
      pending_text TEXT,
      state TEXT NOT NULL CHECK (state IN ('pending', 'processing', 'processed', 'rejected', 'unknown')),
      reason TEXT,
      canonical_message_id TEXT,
      delivery_state TEXT NOT NULL DEFAULT 'none' CHECK (delivery_state IN ('none', 'sending', 'sent', 'unknown', 'suppressed')),
      outbound_message_id TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (provider, account_id, tenant_key, event_id),
      UNIQUE (provider, account_id, tenant_key, native_message_id)
    );
    CREATE INDEX IF NOT EXISTS feishu_channel_pending
      ON feishu_channel_receipts (account_id, app_id, tenant_key, state, seq);
    CREATE TABLE IF NOT EXISTS feishu_manager_results (
      request_id TEXT PRIMARY KEY,
      canonical_message_id TEXT NOT NULL,
      bot_message_id TEXT NOT NULL,
      text TEXT NOT NULL,
      delivery_state TEXT NOT NULL DEFAULT 'none',
      outbound_message_id TEXT
    );
    CREATE TABLE IF NOT EXISTS feishu_approval_challenges (
      receipt_seq INTEGER PRIMARY KEY REFERENCES feishu_channel_receipts(seq) ON DELETE CASCADE,
      approval_id TEXT NOT NULL,
      snapshot TEXT NOT NULL,
      approve_hash TEXT NOT NULL UNIQUE,
      reject_hash TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL,
      card_message_id TEXT,
      state TEXT NOT NULL CHECK (state IN ('issuing', 'active', 'consumed', 'revoked'))
    );
  `)
}
