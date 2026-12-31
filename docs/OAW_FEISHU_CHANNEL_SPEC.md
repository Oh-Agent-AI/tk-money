# OAW Feishu channel

## Scope and authority

The desktop utility owns Feishu ingress. It delivers an explicitly paired CEO’s text to the same TeamSend → Manager → BotMessage flow used by the project conversation. Manager and ProjectLoop retain their current task and project authority. One account and one CEO mapping are supported. Multiple groups may each bind to a different project, and one CEO DM binds to one selected project. The group audience is team and the DM audience is private. Manager actions use the canonical OAW authority. A paired CEO can submit a version-bound decision for a supported publish review from the private DM. Other approvals use their desktop controls.

Pairing uses local operator configuration, the existing credentials Settings panel, and a host-only diagnostic log. A later desktop increment can replace file editing with a pairing screen reachable from Settings, validate native identifiers against Feishu’s bot identity and selected chat, and require an explicit local confirmation showing the exact project and external recipients. Add project member mappings only after the Manager can handle mapped non-CEO actors without granting CEO task authority.

## Configuration and transport

An absent or disabled `feishu-channel.json` in OAW’s desktop data directory disables the channel. The file is local operator managed and must never be read from a project workspace. Example with placeholders:

```json
{
  "enabled": true,
  "accountId": "my-account",
  "appId": "cli_0000000000000000",
  "tenantKey": "replace",
  "botOpenId": "ou_bot",
  "ceoOpenId": "ou_owner",
  "bindings": [
    { "chatId": "oc_dm", "chatType": "p2p", "projectId": "proj_one" },
    { "chatId": "oc_group", "chatType": "group", "projectId": "proj_one" }
  ]
}
```

In the desktop credentials settings, enter the configured App ID and App Secret. The panel stores the secret in Electron safeStorage under `FEISHU_APP_SECRET:<appId>`. The utility obtains it through its private parent-process RPC. It stays out of project files, diagnostics and Manager prompts. Initial identity and bindings are set at process startup. To revoke immediately, set enabled to false or remove a binding using an atomic file replacement. Every dispatch and send rechecks the current file. Stop cannot retract an API request already in flight. Restart OAW to add or change a binding. Durable pending work is tied to its original account, actor, project and chat.

For a separately authorized deployment, create one tenant-owned custom app with bot ability. In Events & Callbacks select the persistent connection mode and add `im.message.receive_v1` and the `card.action.trigger` callback. Enable permission to receive bot DMs (such as `im:message.p2p_msg:readonly`), receive group mentions (`im:message.group_at_msg:readonly`) and send as the app (`im:message:send_as_bot`). Avoid group-wide history or directory scopes. Install the app in the authorized tenant and add the bot to the selected group. Confirm the scope names and callback availability in that app’s console. There is no public HTTP listener or webhook URL. The official SDK supplies the connection, dispatcher and reconnect. Only the connection owning the configured app secret can invoke the ingress handler. At startup the SDK verifies the active bot’s native open ID via the bot info endpoint. Wrapped and flattened payloads must carry the configured tenant and app identity. A group event requires native mention metadata for the exact bot plus the corresponding placeholder in the text. Display names and user-written @ strings convey no authority.

The transport is an injected SDK port in tests. The desktop loader expects official SDK version 1.76.0, now pinned in the dependency manifest and lockfile. To reproduce the dependency install, use `pnpm add --save-exact @larksuiteoapi/node-sdk@1.76.0` and `pnpm install --frozen-lockfile`, then verify stop, reconnect, dispatcher shape and message API timeouts against the locked version. No live account setup is part of this change.

## Receipts and exposure

SQLite migration 67 (allocated on the ABCD + Discourse tree, check numbering at merge) records provider, account, tenant, event and native message identifiers, the authenticated sender, the canonical chat/project route, the incoming parent ID, stable request ID, canonical message ID and outbound native message ID. Both event and native message IDs independently deduplicate. Rejected known-format deliveries retain a reason without storing their body. The body of accepted messages is transient recovery data and is removed when local processing settles. Canonical TeamSend and BotMessage retain the conversation.

SDK handlers return after SQLite admission. Pending work drains in project order across DM and group. Unclaimed pending work resumes with its original canonical idempotency key. An interrupted claim is recorded as unknown and requires local reconciliation. An uncertain result returned by TeamSend produces a fixed reconciliation receipt. Outbound sends are replies to the original native message, never a project-wide broadcast. A delivery is sent only when Feishu returns a native message ID. In-flight delivery on restart becomes unknown. Unknown sends require reconciliation and are never blindly retried.

The host projects the direct plain-text reply from the canonical CEO request path. It requires the exact Feishu request, project, TeamSend source, Manager message, and canonical reply pointer. Group delivery requires the exact team audience on both canonical rows and a published project projection. The paired DM requires the exact private audience. The exporter uses host redaction and a 2,000-character cap. It excludes structured output and obvious diagnostics. Generated cards, tool output, action facts, control or unknown audiences, history, and host-generated fallback messages stay in OAW. Manager replies can include ordinary discussion of the project using the canonical audience-filtered context.

When a Manager request takes more than two seconds after dispatch, Feishu gets a waiting receipt. If a direct response subsequently becomes available, its SQLite outbox row follows up in the original thread with a separate provider idempotency key. Ready rows survive restart and the desktop sweeps them periodically. Interrupted ingress with no canonical result remains unknown. The host resumes unclaimed entries and sends any exact result already recorded. Interrupted or unconfirmed outbound requests remain unknown for reconciliation. One paired DM maps to one project. Groups remain mention-gated and accept only the paired CEO's messages.

## Approval callback gate

In the paired DM, `/approvals` reports the canonical project pending count and offers buttons for the newest eligible review it finds among the 20 most recent pending publish confirmations. Eligibility requires a currently accepted content package and a configured review-then-publish target. The card shows an OAW approval reference, package version, and a snapshot fingerprint and directs the CEO to review the actual content in OAW. Every other kind is read-only. `/status` reports the bound project's task count.

The channel persists two random button challenges as hashes, tied to a single 10-minute decision grant. The grant inherits the account, tenant, app, project, CEO open ID and DM from the issuing receipt and captures the complete approval payload, package version/hash and target snapshot. It is activated only after the reply API confirms a native card message ID and the binding is still active. A callback must arrive via the SDK with the matching identity, button nonce and original native chat and card IDs. The host rechecks the live mapping and current pending package review. Expiry, an observed binding removal, false delivery, or a snapshot mismatch revoke or disable the grant. Consumption, the canonical approval update, actor audit and callback receipt commit together. Duplicate callbacks and the other button cannot apply a second decision. A successful callback posts a receipt referencing the original card.

This decision updates the canonical review state. A separate publish action still requires canonical execution authorization, current version checks, target/account checks and the external-effect ledger. The Feishu callback has no publish adapter or publisher connection. Plain-text affirmations have no approval authority.

## Verification and follow-up

Offline tests exercise the fake SDK dispatcher, SQLite migration 67, actual TeamSend and utility runtime, and a deterministic Manager model boundary. They cover exact response correlation, audience isolation, waiting and follow-up receipts, deduplication, callback context, review state, one-time decisions, revocation, failed delivery and restart. SDK 1.76.0 is pinned and locked; the actual module loading smoke and frozen installation passed on the 4090 build host. Keep desktop Feishu configuration absent during verification.

```sh
pnpm add --save-exact @larksuiteoapi/node-sdk@1.76.0
pnpm install --frozen-lockfile
pnpm test src/utility/__tests__/feishu-channel.test.ts src/utility/__tests__/db-migration-v66.test.ts src/utility/__tests__/publish-a2-external-effect.test.ts
pnpm run typecheck
pnpm run build
pnpm test
```

The local pairing UI, more approval kinds, native quote mapping, and provider-side delivery reconciliation remain future work.

Separately authorize a sandbox tenant smoke test before enabling any production account. Future headless ownership needs a single leased consumer with access to encrypted secrets and the canonical host, and the same channel boundary can later host WeChat or Telegram after provider-specific identity and callback review.

References: [OpenClaw Feishu transport](https://github.com/openclaw/openclaw/blob/main/extensions/feishu/src/monitor.transport.ts), [Feishu interactive cards](https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/quick-start), [official Node SDK](https://github.com/larksuite/node-sdk), [ZCode pinned group-collaboration reference](https://github.com/zai-org/ZCode/blob/82a618d43999f50b22115cfba5d602ec2c6b9e8b/docs/bots-feishu-group-collaboration.md).
