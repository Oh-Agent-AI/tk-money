import { assembleArticlePackage } from '../acceptance/assemble-article-package'
import { configurePublishTarget } from '../publish/publish-targets'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createUtilityRuntime } from '../index'
import { AdeStore } from '../db/store'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import { parseFeishuConfig } from '../feishu/config'
import type { FeishuConfig } from '../feishu/config'
import { FeishuChannel } from '../feishu/channel'
import { createFeishuTransport } from '../feishu/transport'
import type { FeishuSdk } from '../feishu/transport'

const cli = vi.hoisted(() => ({ run: vi.fn(async (_request: { prompt: string }) => ({
  data: { reply: _request.prompt.includes('私有项目内容')
    ? '私有回信 sk-fixture-secret-123'
    : _request.prompt.includes('乙项目询问') ? '乙项目的直接回答' : '管家已回复甲项目' }, modelUsed: 'fixture-model'
})) }))
vi.mock('../runtime/cli-runner', async (importOriginal) => ({
  ...await importOriginal<typeof import('../runtime/cli-runner')>(),
  runStructuredCli: cli.run
}))

const dirs: string[] = []
const stores: AdeStore[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.clearAllMocks()
  vi.unstubAllEnvs()
})

function fixture() {
  vi.stubEnv('ADE_SEED_DEMO', '0')
  vi.stubEnv('ADE_DISABLE_AUTO_TEAM_DELIVERY', '1')
  const dir = mkdtempSync(join(tmpdir(), 'oaw-feishu-'))
  dirs.push(dir)
  const runtime = createUtilityRuntime({ dataDir: dir, skillsDir: join(dir, 'skills') })
  const { store } = runtime
  stores.push(store)
  const projectId = store.createProject({ name: '甲', category: 'test' }).id
  const secondId = store.createProject({ name: '乙', category: 'test' }).id
  const config = parseFeishuConfig({
    enabled: true, accountId: 'sample', appId: 'cli_0000000000000000', tenantKey: 'tenant',
    botOpenId: 'ou_bot', ceoOpenId: 'ou_ceo',
    bindings: [
      { projectId, chatId: 'oc_dm', chatType: 'p2p' },
      { projectId, chatId: 'oc_first', chatType: 'group' },
      { projectId: secondId, chatId: 'oc_second', chatType: 'group' }
    ]
  })
  return { dir, runtime, store, projectId, secondId, config }
}

const messageKind = 'im.message.receive_v1'
const actionKind = 'card.action.trigger'

function event(config: FeishuConfig, suffix: string, chatId = 'oc_first', text = '@_user_1 项目进度如何',
  senderId = config.ceoOpenId) {
  return {
    schema: '2.0',
    header: { app_id: config.appId, tenant_key: config.tenantKey, event_id: `event_${suffix}`, event_type: messageKind },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: senderId } },
      message: { message_id: `om_${suffix}`, parent_id: 'om_parent', chat_id: chatId,
        chat_type: chatId === 'oc_dm' ? 'p2p' : 'group', message_type: 'text',
        content: JSON.stringify({ text }), mentions: [{ key: '@_user_1', id: { open_id: config.botOpenId } }] }
    }
  }
}

function fakeSdk() {
  let handlers: Parameters<InstanceType<FeishuSdk['EventDispatcher']>['register']>[0]
  type ReplyMethod = InstanceType<FeishuSdk['Client']>['im']['message']['reply']
  const reply = vi.fn<ReplyMethod>(async () => ({ code: 0, data: { message_id: 'om_reply' } }))
  const close = vi.fn()
  const sdk: FeishuSdk = {
    Domain: { Feishu: 0 },
    EventDispatcher: class { register(value: typeof handlers) { handlers = value; return this } },
    WSClient: class { async start() {} close = close },
    Client: class {
      async request() { return { code: 0, bot: { open_id: 'ou_bot', activate_status: 2 } } }
      im = { message: { reply } }
    }
  }
  return { sdk, reply, close, receive: (kind: keyof typeof handlers, payload: unknown) => handlers[kind](payload) }
}

it('admits through the SDK handler and real utility TeamSend into the canonical project conversation', async () => {
  const { runtime, store, projectId, secondId, config } = fixture()
  for (const id of [projectId, secondId]) {
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_claude', projectId: id })
    allowFreeManagerRuntime(store, id, 'cli_claude')
  }
  const fake = fakeSdk()
  const transport = createFeishuTransport(fake.sdk, config, 'test-fixture', () => {})
  const channel = new FeishuChannel(store, config, () => config, runtime.sendFeishuTeamInput, transport)
  await transport.start((kind, payload) => channel.receive(kind, payload))
  channel.start()
  await fake.receive(messageKind, event(config, 'dm', 'oc_dm', '私有项目内容'))
  const group = event(config, 'group')
  await fake.receive(messageKind, group)
  await fake.receive(messageKind, { ...group, header: { ...group.header, event_id: 'event_retry' } })
  const sameEvent = event(config, 'different_native_id')
  await fake.receive(messageKind, { ...sameEvent, header: group.header })
  await fake.receive(messageKind, event(config, 'replayed_id', 'oc_second').event)
  const other = event(config, 'other', 'oc_second', '@_user_1 乙项目询问')
  await fake.receive(messageKind, { ...other.header, ...other.event })
  expect(fake.reply).not.toHaveBeenCalled()
  await channel.whenIdle()
  const rows = store.db.prepare(`
    SELECT project_id, body, audience FROM team_messages WHERE client_request_id LIKE 'feishu:%' ORDER BY rowid
  `).all()
  expect(rows).toHaveLength(3)
  expect(rows).toEqual(expect.arrayContaining([
    { project_id: projectId, body: '项目进度如何', audience: 'team' },
    { project_id: secondId, body: '乙项目询问', audience: 'team' },
    { project_id: projectId, body: '私有项目内容', audience: 'private' }
  ]))
  expect(store.db.prepare("SELECT project_id, audience FROM bot_messages WHERE role = 'user'").all())
    .toEqual(expect.arrayContaining([{ project_id: projectId, audience: 'private' }, { project_id: secondId, audience: 'team' }]))
  expect(cli.run).toHaveBeenCalled()
  expect(store.db.prepare("SELECT 1 FROM bot_messages WHERE role = 'bot' AND text LIKE '管家已回复%'").get())
    .toBeDefined()
  expect(fake.reply.mock.calls.map(([input]) => input.path.message_id).sort()).toEqual(['om_dm', 'om_group', 'om_other'])
  expect(JSON.stringify(fake.reply.mock.calls)).not.toContain('私有项目内容')
  const outbound = Object.fromEntries(fake.reply.mock.calls.map(([input]) =>
    [input.path.message_id, JSON.parse(input.data.content).text]))
  expect(outbound).toEqual({ om_dm: '私有回信 sk-***', om_group: '管家已回复甲项目', om_other: '乙项目的直接回答' })
  expect(store.db.prepare("SELECT COUNT(*) AS count FROM feishu_manager_results WHERE delivery_state = 'sent'").get())
    .toMatchObject({ count: 3 })
  expect(store.db.prepare("SELECT parent_message_id, sender_open_id, outbound_message_id FROM feishu_channel_receipts WHERE event_id = 'event_group'").get())
    .toMatchObject({ parent_message_id: 'om_parent', sender_open_id: 'ou_ceo', outbound_message_id: 'om_reply' })
  channel.stop()
  transport.stop()
  await fake.receive(messageKind, event(config, 'after_stop'))
  expect(fake.close).toHaveBeenCalledOnce()
  expect(store.db.prepare("SELECT 1 FROM feishu_channel_receipts WHERE event_id = 'event_after_stop'").get()).toBeUndefined()
})

it('rejects unauthorized traffic and keeps canonical approvals read-only', async () => {
  const { runtime, store, projectId, secondId, config } = fixture()
  const fake = fakeSdk()
  const transport = createFeishuTransport(fake.sdk, config, 'test-fixture', () => {})
  const send = vi.fn(runtime.sendFeishuTeamInput)
  const channel = new FeishuChannel(store, config, () => config, send, transport)
  const approval = store.createApproval({ projectId, kind: 'publish_confirm', title: 'secret package' })
  store.createApproval({ projectId: secondId, kind: 'publish_confirm', title: 'other project' })
  await transport.start((kind, payload) => channel.receive(kind, payload))
  channel.start()
  const wrongApp = event(config, 'wrong_app')
  wrongApp.header.app_id = 'cli_1111111111111111'
  const wrongTenant = event(config, 'wrong_tenant')
  wrongTenant.header.tenant_key = 'other'
  const bot = event(config, 'bot')
  bot.event.sender.sender_type = 'bot'
  const malformed = event(config, 'malformed')
  malformed.event.message.content = '{'
  for (const payload of [wrongApp, wrongTenant, bot, malformed,
    event(config, 'no_mention', 'oc_first', '@Bot hello'),
    event(config, 'wrong_sender', 'oc_first', '@_user_1 hello', 'ou_other'),
    event(config, 'unknown_chat', 'oc_unbound')]) await fake.receive(messageKind, payload)

  for (const [index, invalid] of [
    { actor: 'ou_other' }, { nonce: 'wrong' }, { version: 'stale' },
    { card: 'om_wrong' }, { project: secondId }, { chat: 'oc_second' }
  ].entries()) {
    const payload = { ...event(config, 'cb').header, event_type: actionKind, event_id: `card_${index}`,
      operator: { open_id: invalid.actor ?? 'ou_ceo' },
      context: { open_chat_id: invalid.chat ?? 'oc_dm', open_message_id: invalid.card ?? 'om_card' },
      action: { value: { approvalId: approval.id, ...invalid } } }
    await fake.receive(actionKind, payload)
    await fake.receive(actionKind, payload)
  }
  await fake.receive(messageKind, event(config, 'approve_text', 'oc_dm', '同意'))
  await fake.receive(messageKind, event(config, 'approvals', 'oc_dm', '/approvals'))
  await channel.whenIdle()
  expect(send).not.toHaveBeenCalled()
  expect(store.getApproval(approval.id)?.status).toBe('pending')
  expect(store.db.prepare("SELECT COUNT(*) AS count FROM feishu_channel_receipts WHERE reason = 'callback_context_rejected'").get())
    .toMatchObject({ count: 6 })
  expect(fake.reply).toHaveBeenCalledTimes(2)
  const card = fake.reply.mock.calls.find(([input]) => input.data.msg_type === 'interactive')?.[0]
  expect(card?.path.message_id).toBe('om_approvals')
  expect(card?.data.content).toContain('**1**')
  expect(card?.data.content).not.toContain('secret package')
  channel.stop()
  transport.stop()
})

it('records an unknown delivery when the SDK returns success without a message ID', async () => {
  const { runtime, store, config } = fixture()
  const fake = fakeSdk()
  fake.reply.mockResolvedValueOnce({ code: 0 })
  const transport = createFeishuTransport(fake.sdk, config, 'test-fixture', () => {})
  const channel = new FeishuChannel(store, config, () => config, runtime.sendFeishuTeamInput, transport)
  await transport.start((kind, payload) => channel.receive(kind, payload))
  channel.start()
  await fake.receive(messageKind, event(config, 'no_provider_id', 'oc_dm', '/status'))
  await channel.whenIdle()
  expect(store.db.prepare('SELECT delivery_state, outbound_message_id FROM feishu_channel_receipts').get())
    .toMatchObject({ delivery_state: 'unknown', outbound_message_id: null })
  channel.stop()
  transport.stop()
})

it('recovers pending ingress after reopen and suppresses in-flight replies after revocation', async () => {
  const { dir, store, config, projectId } = fixture()
  const delivery = { reply: vi.fn(async () => null) }
  const noSend = vi.fn(async () => { throw new Error('stopped before sending') })
  const first = new FeishuChannel(store, config, () => config, noSend, delivery)
  first.start()
  expect(first.receive(messageKind, event(config, 'saved'))).toBe('admitted')
  expect(first.receive(messageKind, event(config, 'interrupted'))).toBe('admitted')
  store.db.prepare("UPDATE feishu_channel_receipts SET state = 'processing' WHERE event_id = 'event_interrupted'").run()
  first.stop()
  await first.whenIdle()
  expect(noSend).not.toHaveBeenCalled()
  stores.splice(stores.indexOf(store), 1)
  store.close()

  const reopened = new AdeStore(join(dir, 'ade.sqlite'), dir)
  stores.push(reopened)
  let current: FeishuConfig | null = config
  const send = vi.fn(async () => ({ messageId: 'canonical', status: 'stored' as const, seq: 1, deliveryIds: [] }))
  const resumed = new FeishuChannel(reopened, config, () => current, send, delivery)
  resumed.start()
  expect(resumed.receive(messageKind, event(config, 'saved'))).toBe('duplicate')
  await resumed.whenIdle()
  expect(send).toHaveBeenCalledOnce()
  expect(reopened.db.prepare('SELECT state, delivery_state, pending_text FROM feishu_channel_receipts ORDER BY seq').all())
    .toEqual([
      { state: 'processed', delivery_state: 'unknown', pending_text: null },
      { state: 'unknown', delivery_state: 'none', pending_text: null }
    ])
  send.mockImplementationOnce(async () => {
    current = null
    return { messageId: 'canonical', status: 'stored', seq: 2, deliveryIds: [] }
  })
  expect(resumed.receive(messageKind, event(config, 'before_revoke'))).toBe('admitted')
  await resumed.whenIdle()
  expect(resumed.receive(messageKind, event(config, 'after_revoke'))).toBe('rejected')
  expect(delivery.reply).toHaveBeenCalledOnce()
  expect(reopened.db.prepare("SELECT project_id, state, delivery_state FROM feishu_channel_receipts WHERE event_id = 'event_before_revoke'").get())
    .toMatchObject({ project_id: projectId, state: 'processed', delivery_state: 'suppressed' })
  resumed.stop()
})


it('adds Feishu receipts to a v67 database and preserves canonical project data and receipts on reopen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oaw-feishu-v68-'))
  dirs.push(dir)
  const path = join(dir, 'legacy.sqlite')
  const legacy = new AdeStore(path)
  const project = legacy.createProject({ name: '旧项目', category: 'test' })
  legacy.db.exec('DROP TABLE feishu_approval_challenges; DROP TABLE feishu_manager_results; DROP TABLE feishu_channel_receipts; ALTER TABLE publish_targets DROP COLUMN dispatch_after_approval; DELETE FROM schema_migrations WHERE version >= 68')
  legacy.close()

  const upgraded = new AdeStore(path)
  expect(upgraded.getProject(project.id)?.name).toBe('旧项目')
  expect(upgraded.db.prepare('SELECT name FROM schema_migrations WHERE version = 68').get())
    .toMatchObject({ name: 'feishu_channel_v68' })
  upgraded.db.exec(`
    INSERT INTO feishu_channel_receipts (account_id, app_id, tenant_key, event_id, event_kind, request_id, state)
    VALUES ('acct', 'app', 'tenant', 'event', 'message', 'request', 'rejected');
    DROP TABLE feishu_approval_challenges;
    DROP TABLE feishu_manager_results;
  `)
  upgraded.close()

  const backupPath = path + '.before-feishu-channel-v68.sqlite'
  expect(existsSync(backupPath)).toBe(true)
  const backup = new DatabaseSync(backupPath, { readOnly: true })
  try {
    expect(backup.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()).toMatchObject({ version: 67 })
  } finally {
    backup.close()
  }

  const reopened = new AdeStore(path)
  stores.push(reopened)
  expect(reopened.db.prepare("SELECT state FROM feishu_channel_receipts WHERE request_id = 'request'").get())
    .toMatchObject({ state: 'rejected' })
  expect(reopened.db.prepare('SELECT COUNT(*) AS count FROM feishu_approval_challenges').get()).toMatchObject({ count: 0 })
  expect(reopened.db.prepare('SELECT COUNT(*) AS count FROM feishu_manager_results').get()).toMatchObject({ count: 0 })
})


async function publishReview(fx: ReturnType<typeof fixture>) {
  const { store, projectId, dir } = fx
  const account = store.createAccountTrack({
    projectId, name: '站 A', platform: 'discourse', accountKind: 'discourse_site', stage: 'warmup'
  })
  configurePublishTarget(store, {
    accountTrackId: account.id, connectorId: 'discourse', siteId: 'site-a',
    siteUrl: 'http://127.0.0.1:18080', categoryId: '7', apiUsername: 'publisher_a'
  })
  const content = store.createTask({
    projectId, title: '文章', taskType: 'general', agentRole: 'coordinator', accountTrackId: account.id
  })
  const asset = await assembleArticlePackage(store, dir, {
    taskId: content.id, summary: '合成摘要', bodyMarkdown: '合成正文，供本地审批测试。', categoryKey: '7',
    tags: ['test'], locale: 'zh-CN', jurisdictions: ['US'],
    sources: [{ sourceId: 'src-1', canonicalUrl: 'https://example.com/public-source',
      retrievedAt: '2026-12-30T00:00:00.000Z', evidenceHash: 'a'.repeat(64), permission: 'own' }],
    attribution: { authorId: 'editorial', editorialDisclosure: '合成测试稿' }
  })
  store.reviewTask({ taskId: content.id, decision: 'approve' })
  const task = store.createTask({
    projectId, title: '发布', taskType: 'publish', agentRole: 'channel_discourse',
    parentTaskId: content.id, accountTrackId: account.id
  })
  store.updateTask({ taskId: task.id, targetArtifactId: asset.id })
  return store.requestPublishApproval(task.id)
}

function cardClick(config: FeishuConfig, suffix: string, nonce: string, overrides: {
  actor?: string; chat?: string; card?: string | null; tenant?: string; app?: string
} = {}) {
  const { actor = config.ceoOpenId, chat = 'oc_dm', card = 'om_reply',
    tenant = config.tenantKey, app = config.appId } = overrides
  return {
    header: { app_id: app, tenant_key: tenant, event_type: actionKind, event_id: `click_${suffix}` },
    event: { host: 'im_message', operator: { open_id: actor, tenant_key: tenant }, context: { open_chat_id: chat, open_message_id: card },
      action: { tag: 'button', value: { nonce } } }
  }
}

function cardNonces(fake: ReturnType<typeof fakeSdk>) {
  const sent = fake.reply.mock.calls.filter(([input]) => input.data.msg_type === 'interactive').at(-1)?.[0]
  const card = JSON.parse(sent!.data.content)
  return card.body.elements[1].columns.map((column: { elements: Array<{ behaviors: Array<{ value: { nonce: string } }> }> }) =>
    column.elements[0].behaviors[0].value.nonce) as [string, string]
}

it('authorizes one canonical review after SQLite reopen and replies to the original card exactly once', async () => {
  const fx = fixture()
  const { store, dir, config } = fx
  const approval = await publishReview(fx)
  const fake = fakeSdk()
  const send = vi.fn(fx.runtime.sendFeishuTeamInput)
  const initial = createFeishuTransport(fake.sdk, config, 'fixture', () => {})
  let channel = new FeishuChannel(store, config, () => config, send, initial)
  await initial.start((kind, payload) => channel.receive(kind, payload))
  channel.start()
  await fake.receive(messageKind, event(config, 'issue', 'oc_dm', '/approvals'))
  await channel.whenIdle()
  const [approve, reject] = cardNonces(fake)
  expect(approve).toMatch(/^[a-zA-Z0-9_-]{43}$/)
  expect(reject).not.toBe(approve)
  expect(store.db.prepare('SELECT * FROM feishu_approval_challenges').get()).toMatchObject({
    state: 'active', card_message_id: 'om_reply', approval_id: approval.id
  })
  channel.stop()
  initial.stop()
  stores.splice(stores.indexOf(store), 1)
  store.close()
  const reopened = new AdeStore(join(dir, 'ade.sqlite'), dir)
  stores.push(reopened)
  const transport = createFeishuTransport(fake.sdk, config, 'fixture', () => {})
  channel = new FeishuChannel(reopened, config, () => config, send, transport)
  await transport.start((kind, payload) => channel.receive(kind, payload))
  channel.start()
  for (const [i, bad] of [
    { actor: 'ou_other' }, { chat: 'oc_first' }, { card: 'om_issue' }, { card: null }, { tenant: 'wrong' },
    { app: 'cli_1111111111111111' }
  ].entries()) {
    await fake.receive(actionKind, cardClick(config, `bad_${i}`, approve, bad))
  }
  expect(reopened.getApproval(approval.id)?.status).toBe('pending')
  const clicked = cardClick(config, 'valid', approve)
  await Promise.all([fake.receive(actionKind, clicked), fake.receive(actionKind, clicked)])
  await fake.receive(actionKind, cardClick(config, 'new_event_same_nonce', approve))
  await fake.receive(actionKind, cardClick(config, 'opposite_button', reject))
  await channel.whenIdle()
  expect(reopened.getApproval(approval.id)?.status).toBe('approved')
  const audit = reopened.db.prepare("SELECT actor, metadata_json FROM audit_logs WHERE action = 'approval.approved'").all()
    .filter(row => JSON.parse(String(row.metadata_json)).approvalId === approval.id)
  expect(audit).toHaveLength(1)
  expect(audit[0].actor).toBe('feishu:sample:ou_ceo')
  expect(JSON.parse(String(audit[0].metadata_json)).feishu).toMatchObject({ openId: 'ou_ceo', cardMessageId: 'om_reply' })
  expect(reopened.db.prepare('SELECT COUNT(*) AS count FROM publish_records').get()).toMatchObject({ count: 0 })
  expect(reopened.db.prepare("SELECT state, canonical_message_id, delivery_state FROM feishu_channel_receipts WHERE event_id = 'click_valid'").get())
    .toMatchObject({ state: 'processed', canonical_message_id: approval.id, delivery_state: 'sent' })
  expect(fake.reply.mock.calls.map(([input]) => input.path.message_id)).toEqual(['om_issue', 'om_reply'])
  expect(fake.reply.mock.calls.at(-1)?.[0].data.content).toContain('已记录批准')
  expect(send).not.toHaveBeenCalled()
  channel.stop()
  transport.stop()
})

it.each(['missing_delivery', 'false_delivery', 'expired', 'revoked', 'rebound_project', 'changed_snapshot', 'changed_target', 'resolved', 'reject'] as const)(
  'enforces current challenge authority for %s', async scenario => {
    const fx = fixture()
    const { config, store, runtime } = fx
    const approval = await publishReview(fx)
    const fake = fakeSdk()
    if (scenario === 'missing_delivery') fake.reply.mockResolvedValueOnce({ code: 0 })
    if (scenario === 'false_delivery') fake.reply.mockResolvedValueOnce({ code: 1, data: { message_id: 'om_reply' } })
    const transport = createFeishuTransport(fake.sdk, config, 'fixture', () => {})
    let current: FeishuConfig | null = config
    const channel = new FeishuChannel(store, config, () => current, runtime.sendFeishuTeamInput, transport)
    await transport.start((kind, payload) => channel.receive(kind, payload))
    channel.start()
    await fake.receive(messageKind, event(config, 'issue', 'oc_dm', '/approvals'))
    await channel.whenIdle()
    const [, reject] = cardNonces(fake)
    if (scenario === 'expired') store.db.exec('UPDATE feishu_approval_challenges SET expires_at = 0')
    if (scenario === 'revoked') {
      current = null
      channel.reconcile()
      current = config
    }
    if (scenario === 'rebound_project') {
      current = { ...config, bindings: config.bindings.map(binding =>
        binding.chatType === 'p2p' ? { ...binding, projectId: fx.secondId } : binding) }
    }
    if (scenario === 'changed_snapshot') {
      const payload = { ...JSON.parse(approval.payloadJson), changed: true }
      store.db.prepare('UPDATE approvals SET payload_json = ? WHERE id = ?').run(JSON.stringify(payload), approval.id)
    }
    if (scenario === 'changed_target') store.db.exec("UPDATE publish_targets SET category_id = '8'")
    if (scenario === 'resolved') store.resolveApproval(approval.id, 'approved')
    await fake.receive(actionKind, cardClick(config, scenario, reject))
    await channel.whenIdle()
    expect(store.getApproval(approval.id)?.status).toBe(scenario === 'reject' ? 'rejected' :
      scenario === 'resolved' ? 'approved' : 'pending')
    expect(fake.reply).toHaveBeenCalledTimes(scenario === 'reject' ? 2 : 1)
    channel.stop()
    transport.stop()
  }
)

it('separates the waiting receipt from the later canonical Manager text and deduplicates both', async () => {
  const { runtime, store, projectId, config } = fixture()
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_claude', projectId })
  allowFreeManagerRuntime(store, projectId, 'cli_claude')
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  cli.run.mockImplementationOnce(async () => {
    await waiting
    return { data: { reply: '当前请求的回复' }, modelUsed: 'fixture-model' }
  })
  const fake = fakeSdk()
  const transport = createFeishuTransport(fake.sdk, config, 'fixture', () => {})
  const channel = new FeishuChannel(store, config, () => config, runtime.sendFeishuTeamInput, transport, 0)
  await transport.start((kind, payload) => channel.receive(kind, payload))
  channel.start()
  const incoming = event(config, 'slow', 'oc_dm', '等待模型')
  await fake.receive(messageKind, incoming)
  try {
    await vi.waitFor(() => expect(fake.reply).toHaveBeenCalledOnce())
    expect(fake.reply.mock.calls[0][0].data.content).toContain('正在等待')
    await fake.receive(messageKind, incoming)
  } finally {
    release()
    await channel.whenIdle()
    channel.stop()
    transport.stop()
  }
  const calls = fake.reply.mock.calls.map(([input]) => input)
  expect(calls.map(input => input.path.message_id)).toEqual(['om_slow', 'om_slow'])
  expect(calls[1].data.content).toContain('当前请求的回复')
  expect(calls[0].data.uuid).not.toBe(calls[1].data.uuid)
})

it('recovers a ready canonical follow-up after the channel stops before delivery', async () => {
  const { runtime, store, config, projectId, dir } = fixture()
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_claude', projectId })
  allowFreeManagerRuntime(store, projectId, 'cli_claude')
  const delivery = { reply: vi.fn(async () => 'om_followup') }
  const first = new FeishuChannel(store, config, () => config, async input => {
    const receipt = await runtime.sendFeishuTeamInput(input)
    first.stop()
    return receipt
  }, delivery)
  first.start()
  first.receive(messageKind, event(config, 'recover_result', 'oc_dm', '需要管家回复'))
  await first.whenIdle()
  expect(store.db.prepare('SELECT delivery_state FROM feishu_manager_results').get()).toMatchObject({ delivery_state: 'none' })
  stores.splice(stores.indexOf(store), 1)
  store.close()
  const reopened = new AdeStore(join(dir, 'ade.sqlite'), dir)
  stores.push(reopened)
  const send = vi.fn(runtime.sendFeishuTeamInput)
  const resumed = new FeishuChannel(reopened, config, () => config, send, delivery)
  resumed.start()
  await resumed.whenIdle()
  resumed.reconcile()
  await resumed.whenIdle()
  expect(send).not.toHaveBeenCalled()
  expect(delivery.reply).toHaveBeenCalledWith('om_recover_result', expect.stringMatching(/:manager$/),
    { type: 'text', text: '管家已回复甲项目' })
  expect(reopened.db.prepare('SELECT delivery_state, outbound_message_id FROM feishu_manager_results').get())
    .toMatchObject({ delivery_state: 'sent', outbound_message_id: 'om_followup' })
  resumed.stop()
})
