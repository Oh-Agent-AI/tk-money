import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { assembleArticlePackage } from '../acceptance/assemble-article-package'
import { AdeStore } from '../db/store'
import { configurePublishTarget, getPublishTarget } from '../publish/publish-targets'
import { ApprovedPublishDispatcher } from '../publish/approved-dispatch'
import { executeControlledPublish, reconcilePublishOperation } from '../publish/external-effect-service'
import { createFetchPublisherHttp } from '../publish/fetch-http'
import type { PublisherHttp } from '../publish/publisher-registry'

const evidenceHash = createHash('sha256').update('synthetic-source').digest('hex')

function articleInput(taskId: string, body: string) {
  return {
    taskId,
    summary: '合成摘要',
    bodyMarkdown: body,
    categoryKey: '7',
    tags: ['test'],
    locale: 'zh-CN',
    jurisdictions: ['US'],
    sources: [{
      sourceId: 'src-1',
      canonicalUrl: 'https://example.com/public-source',
      retrievedAt: '2026-12-30T00:00:00.000Z',
      evidenceHash,
      permission: 'own' as const
    }],
    attribution: { authorId: 'editorial', editorialDisclosure: '合成测试稿' }
  }
}

class FakeDiscourse implements PublisherHttp {
  posts = 0
  reads = 0
  topics = new Map<string, { title: string; raw: string; username: string; category: string; postId: string }>()
  mode: 'ok' | 'timeout-after-write' | 'http200-no-topic' = 'ok'
  nextId = 10
  searchUnavailable = false
  publicAccess = true
  changedBody = false

  async request(input: { method: string; url: string; headers: Record<string, string>; body?: string; timeoutMs: number }) {
    const url = new URL(input.url)
    if (input.method === 'GET') this.reads += 1
    if (input.method === 'POST' && url.pathname === '/posts.json') {
      this.posts += 1
      const payload = JSON.parse(input.body ?? '{}') as { title: string; raw: string; category: number | string }
      const topicId = String(this.nextId++)
      const postId = String(Number(topicId) + 100)
      this.topics.set(topicId, {
        title: payload.title,
        raw: payload.raw,
        username: input.headers['Api-Username'],
        category: String(payload.category),
        postId
      })
      if (this.mode === 'timeout-after-write') {
        return { status: 0, body: '', timedOut: true }
      }
      if (this.mode === 'http200-no-topic') {
        return { status: 200, body: JSON.stringify({ ok: true }) }
      }
      return { status: 200, body: JSON.stringify({ topic_id: Number(topicId), id: Number(postId) }) }
    }
    const topicMatch = url.pathname.match(/^\/t\/(\d+)\.json$/)
    if (input.method === 'GET' && topicMatch) {
      if (!input.headers['Api-Key'] && !this.publicAccess) return { status: 403, body: '{}' }
      const topic = this.topics.get(topicMatch[1])
      if (!topic) return { status: 404, body: '{}' }
      return {
        status: 200,
        body: JSON.stringify({
          id: Number(topicMatch[1]),
          title: topic.title,
          slug: 'synthetic',
          category_id: Number(topic.category),
          visible: true,
          post_stream: { posts: [{ id: Number(topic.postId), username: topic.username, raw: input.headers['Api-Key'] && url.searchParams.get('include_raw') !== 'true' ? undefined : (this.changedBody ? topic.raw + '追加的未经批准文字' : topic.raw), cooked: topic.title }] }
        })
      }
    }
    if (input.method === 'GET' && url.pathname === '/search.json') {
      if (this.searchUnavailable) return { status: 503, body: '{}' }
      const q = url.searchParams.get('q') ?? ''
      const found = [...this.topics.entries()].find(([, topic]) => topic.raw.includes(q))
      return {
        status: 200,
        body: JSON.stringify({ topics: found ? [{ id: Number(found[0]) }] : [], posts: [] })
      }
    }
    return { status: 404, body: '{}' }
  }
}

async function setup(dispatchAfterApproval = false, persistent = false) {
  const dir = mkdtempSync(join(tmpdir(), 'ade-a2-'))
  const dbPath = join(dir, 'ade-qa.sqlite')
  const store = new AdeStore(persistent ? dbPath : ':memory:')
  const projectId = store.createProject({ name: 'A2', category: '社区' }).id
  const account = store.createAccountTrack({
    projectId, name: '站 A', platform: 'discourse', accountKind: 'discourse_site', stage: 'warmup'
  })
  const other = store.createAccountTrack({
    projectId, name: '站 B', platform: 'discourse', accountKind: 'discourse_site', stage: 'warmup'
  })
  configurePublishTarget(store, {
    accountTrackId: account.id, connectorId: 'discourse', siteId: 'site-a',
    siteUrl: 'http://127.0.0.1:18080', categoryId: '7', apiUsername: 'publisher_a', dispatchAfterApproval
  })
  configurePublishTarget(store, {
    accountTrackId: other.id, connectorId: 'discourse', siteId: 'site-b',
    siteUrl: 'http://127.0.0.1:18081', categoryId: '8', apiUsername: 'publisher_b'
  })
  const content = store.createTask({
    projectId, title: '文章', taskType: 'general', agentRole: 'coordinator', accountTrackId: account.id
  })
  const asset = await assembleArticlePackage(store, dir, articleInput(content.id, '合成正文用于受控发布验收。'))
  store.reviewTask({ taskId: content.id, decision: 'approve' })
  const publish = store.createTask({
    projectId, title: '发布', taskType: 'publish', agentRole: 'channel_discourse',
    parentTaskId: content.id, accountTrackId: account.id
  })
  store.updateTask({ taskId: publish.id, targetArtifactId: asset.id })
  return {
    dir, dbPath, store, projectId, account, other, content, publish, asset,
    close: () => { store.close(); rmSync(dir, { recursive: true, force: true }) }
  }
}

describe('A2 external effect service', () => {
  it('P02 blocks unauthorized, unapproved, wrong actor and wrong category with zero writes', async () => {
    const f = await setup()
    const http = new FakeDiscourse()
    const deps = { dataDir: f.dir, http, readCredential: () => 'test-key' }
    try {
      await expect(executeControlledPublish(f.store, deps, { taskId: f.publish.id, actor: 'user' }))
        .rejects.toThrow(/needs_you|审批|状态/)
      expect(http.posts).toBe(0)

      const approval = f.store.requestPublishApproval(f.publish.id)
      await expect(executeControlledPublish(f.store, deps, { taskId: f.publish.id, actor: 'user' }))
        .rejects.toThrow(/审批/)
      expect(http.posts).toBe(0)

      expect(() => f.store.resolveApproval(approval.id, 'approved', undefined, 'bot')).toThrow(/用户/)
      f.store.resolveApproval(approval.id, 'approved')
      await expect(executeControlledPublish(f.store, deps, { taskId: f.publish.id, actor: 'agent' }))
        .rejects.toThrow(/Agent/)
      expect(http.posts).toBe(0)

      f.store.resolveApproval(approval.id, 'invalidated', '人工撤权')
      await expect(executeControlledPublish(f.store, deps, { taskId: f.publish.id, actor: 'user' }))
        .rejects.toThrow(/审批|失效|撤/)
      expect(http.posts).toBe(0)
      const renewed = f.store.requestPublishApproval(f.publish.id)
      f.store.resolveApproval(renewed.id, 'approved')

      configurePublishTarget(f.store, {
        accountTrackId: f.account.id, connectorId: 'discourse', siteId: 'site-a',
        siteUrl: 'http://127.0.0.1:18080', categoryId: '99', apiUsername: 'publisher_a'
      })
      await expect(executeControlledPublish(f.store, deps, { taskId: f.publish.id, actor: 'user' }))
        .rejects.toThrow(/类目|目标|审批/)
      expect(http.posts).toBe(0)
    } finally {
      f.close()
    }
  })

  it('P04 concurrent publish, duplicate settle, timeout then reconcile, no duplicate posts', async () => {
    const f = await setup()
    const http = new FakeDiscourse()
    const deps = { dataDir: f.dir, http, readCredential: () => 'test-key', leaseOwner: 'owner-1' }
    try {
      const approval = f.store.requestPublishApproval(f.publish.id)
      f.store.resolveApproval(approval.id, 'approved')

      const first = executeControlledPublish(f.store, deps, { taskId: f.publish.id, actor: 'user' })
      const second = executeControlledPublish(f.store, { ...deps, leaseOwner: 'owner-2' }, { taskId: f.publish.id, actor: 'user' })
      const settled = await Promise.allSettled([first, second])
      const fulfilled = settled.filter((item) => item.status === 'fulfilled')
      expect(fulfilled.length).toBeGreaterThanOrEqual(1)
      expect(http.posts).toBe(1)
      expect(f.store.listPublishRecords(f.projectId)).toHaveLength(1)
      expect(f.store.getTask(f.publish.id)?.status).toBe('done')

      const again = await executeControlledPublish(f.store, deps, { taskId: f.publish.id, actor: 'user' })
      expect(again.record?.platformContentId).toBe(f.store.listPublishRecords(f.projectId)[0].platformContentId)
      expect(http.posts).toBe(1)
    } finally {
      f.close()
    }
  })

  it('marks timeout after write as unknown and reconciles without a second POST', async () => {
    const f = await setup()
    const http = new FakeDiscourse()
    http.mode = 'timeout-after-write'
    const deps = { dataDir: f.dir, http, readCredential: () => 'test-key' }
    try {
      const approval = f.store.requestPublishApproval(f.publish.id)
      f.store.resolveApproval(approval.id, 'approved')
      const unknown = await executeControlledPublish(f.store, deps, { taskId: f.publish.id, actor: 'user' })
      expect(unknown.operation.status).toBe('unknown')
      expect(unknown.record).toBeNull()
      expect(f.store.getTask(f.publish.id)?.status).not.toBe('done')
      expect(http.posts).toBe(1)
      await expect(executeControlledPublish(f.store, deps, { taskId: f.publish.id, actor: 'user' }))
        .rejects.toThrow(/对账/)
      expect(http.posts).toBe(1)
      http.mode = 'ok'
      const reconciled = await reconcilePublishOperation(f.store, deps, {
        operationKey: unknown.operation.operationKey, actor: 'user'
      })
      expect(reconciled.record?.source).toBe('platform_api')
      expect(http.posts).toBe(1)
      expect(f.store.getTask(f.publish.id)?.status).toBe('done')
    } finally {
      f.close()
    }
  })

  it('does not treat HTTP 200 without topic_id as published', async () => {
    const f = await setup()
    const http = new FakeDiscourse()
    http.mode = 'http200-no-topic'
    try {
      const approval = f.store.requestPublishApproval(f.publish.id)
      f.store.resolveApproval(approval.id, 'approved')
      const result = await executeControlledPublish(f.store, {
        dataDir: f.dir, http, readCredential: () => 'test-key'
      }, { taskId: f.publish.id, actor: 'user' })
      expect(result.operation.status).toBe('unknown')
      expect(f.store.listPublishRecords(f.projectId)).toHaveLength(0)
    } finally {
      f.close()
    }
  })

  it('reconciles a crash after write without a second POST', async () => {
    const f = await setup()
    const http = new FakeDiscourse()
    const deps = { dataDir: f.dir, http, readCredential: () => 'test-key' }
    try {
      const approval = f.store.requestPublishApproval(f.publish.id)
      f.store.resolveApproval(approval.id, 'approved')
      http.mode = 'timeout-after-write'
      const unknown = await executeControlledPublish(f.store, deps, { taskId: f.publish.id, actor: 'user' })
      expect(unknown.operation.status).toBe('unknown')
      f.store.db.prepare(
        `UPDATE external_effect_operations SET status = 'publishing', lease_expires_at = ? WHERE operation_key = ?`
      ).run(new Date(Date.now() - 1_000).toISOString(), unknown.operation.operationKey)
      await expect(executeControlledPublish(f.store, deps, { taskId: f.publish.id, actor: 'user' }))
        .rejects.toThrow(/对账/)
      expect(http.posts).toBe(1)
      http.mode = 'ok'
      const reconciled = await reconcilePublishOperation(f.store, deps, {
        operationKey: unknown.operation.operationKey, actor: 'user'
      })
      expect(reconciled.record?.platformContentId).toBeTruthy()
      expect(http.posts).toBe(1)
      expect(f.store.getTask(f.publish.id)?.status).toBe('done')
    } finally {
      f.close()
    }
  })

  it('isolates identical topic ids across site namespaces', async () => {
    const f = await setup()
    try {
      f.store.db.prepare(
        `INSERT INTO publish_records (
          id, project_id, task_id, account_track_id, artifact_id, platform, platform_content_id,
          published_url, source, registered_by, published_at, created_at, connector_id, site_namespace
        ) VALUES ('pub_a', ?, ?, ?, ?, 'discourse', '42', 'http://127.0.0.1:18080/t/x/42', 'platform_api', 'host', ?, ?, 'discourse', 'site-a@http://127.0.0.1:18080')`
      ).run(f.projectId, f.publish.id, f.account.id, f.asset.id, new Date().toISOString(), new Date().toISOString())
      f.store.db.prepare(
        `INSERT INTO publish_records (
          id, project_id, task_id, account_track_id, artifact_id, platform, platform_content_id,
          published_url, source, registered_by, published_at, created_at, connector_id, site_namespace
        ) VALUES ('pub_b', ?, ?, ?, ?, 'discourse', '42', 'http://127.0.0.1:18081/t/x/42', 'platform_api', 'host', ?, ?, 'discourse', 'site-b@http://127.0.0.1:18081')`
      ).run(f.projectId, f.publish.id, f.other.id, f.asset.id, new Date().toISOString(), new Date().toISOString())
      expect(f.store.listPublishRecords(f.projectId)).toHaveLength(2)
    } finally {
      f.close()
    }
  })
})


it('blocks a second POST when search cannot determine whether the first write succeeded', async () => {
  const f = await setup()
  const http = new FakeDiscourse()
  const deps = { dataDir: f.dir, http, readCredential: () => 'test-key' }
  const request = { taskId: f.publish.id, actor: 'user' }
  try {
    f.store.resolveApproval(f.store.requestPublishApproval(f.publish.id).id, 'approved')
    http.mode = 'timeout-after-write'
    const first = await executeControlledPublish(f.store, deps, request)
    http.searchUnavailable = true
    const result = await reconcilePublishOperation(f.store, deps, { operationKey: first.operation.operationKey })
    expect(result.operation.status).toBe('unknown')
    await expect(executeControlledPublish(f.store, deps, request)).rejects.toThrow(/对账/)
    expect(http.posts).toBe(1)
  } finally {
    f.close()
  }
})

it('rejects an approval from before the publishing identity changed', async () => {
  const f = await setup()
  const http = new FakeDiscourse()
  const deps = { dataDir: f.dir, http, readCredential: () => 'test-key' }
  try {
    f.store.resolveApproval(f.store.requestPublishApproval(f.publish.id).id, 'approved')
    configurePublishTarget(f.store, {
      accountTrackId: f.account.id, connectorId: 'discourse', siteId: 'site-a',
      siteUrl: 'http://127.0.0.1:18080', categoryId: '7', apiUsername: 'publisher_replaced'
    })
    await expect(executeControlledPublish(f.store, deps, { taskId: f.publish.id })).rejects.toThrow(/发布者/)
    expect(http.posts).toBe(0)
  } finally {
    f.close()
  }
})

it.each(['private topic', 'edited body', 'local settlement failure', 'legacy published receipt'])(
  'settles %s only after the original topic can be verified and recorded',
  async (scenario) => {
    const f = await setup()
    const http = new FakeDiscourse()
    const deps = { dataDir: f.dir, http, readCredential: () => 'test-key' }
    const execute = () => executeControlledPublish(f.store, deps, { taskId: f.publish.id })
    try {
      f.store.resolveApproval(f.store.requestPublishApproval(f.publish.id).id, 'approved')
      http.publicAccess = scenario !== 'private topic'
      http.changedBody = scenario === 'edited body'
      if (scenario === 'local settlement failure' || scenario === 'legacy published receipt') {
        f.store.db.exec(`CREATE TRIGGER fail_settlement BEFORE INSERT ON publish_records
          BEGIN SELECT RAISE(ABORT, 'local settlement failed'); END`)
        await expect(execute()).rejects.toThrow('local settlement failed')
        const current = f.store.db.prepare('SELECT status FROM external_effect_operations').get()
        expect(current).toMatchObject({ status: 'unknown' })
        f.store.db.exec('DROP TRIGGER fail_settlement')
        if (scenario === 'legacy published receipt') {
          f.store.db.exec("UPDATE external_effect_operations SET status = 'published'")
        }
      } else {
        const first = await execute()
        expect(first.operation.status).toBe(scenario === 'private topic' ? 'submitted' : 'unknown')
      }
      expect(f.store.getTask(f.publish.id)?.status).toBe('needs_you')
      expect(f.store.listPublishRecords(f.projectId)).toHaveLength(0)
      const row = f.store.db.prepare('SELECT operation_key FROM external_effect_operations').get() as { operation_key: string }
      http.publicAccess = true
      http.changedBody = false
      http.searchUnavailable = true
      const recovery = await reconcilePublishOperation(f.store, deps, { operationKey: row.operation_key })
      expect(recovery.operation.status).toBe('published')
      expect(recovery.record?.platformContentId).toBe('10')
      expect(f.store.getTask(f.publish.id)?.status).toBe('done')
      expect(http.posts).toBe(1)
      expect(f.store.listPublishRecords(f.projectId)).toHaveLength(1)
    } finally {
      f.close()
    }
  }
)


it('refuses redirects in the publishing HTTP transport', async () => {
  const fetchOnce = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('redirect rejected'))
  vi.stubGlobal('fetch', fetchOnce)
  try {
    const http = createFetchPublisherHttp()
    await expect(http.request({
      method: 'POST', url: 'https://discourse.example/posts.json',
      headers: { 'Api-Key': 'test-key' }, body: '{}', timeoutMs: 1000
    })).rejects.toThrow('redirect rejected')
    expect(fetchOnce).toHaveBeenCalledExactlyOnceWith(
      'https://discourse.example/posts.json', expect.objectContaining({ redirect: 'error' })
    )
  } finally {
    vi.unstubAllGlobals()
  }
})


describe('approved host-only dispatcher', () => {
  it('rejects stale config edits and keeps exact target identity when only enabling approved dispatch', async () => {
    const f = await setup()
    try {
      const old = getPublishTarget(f.store, f.account.id)!
      const input = { accountTrackId: old.accountTrackId, connectorId: old.connectorId,
        siteId: old.siteId, siteUrl: old.siteUrl, categoryId: old.categoryId, apiUsername: old.apiUsername }
      const current = configurePublishTarget(f.store, { ...input, dispatchAfterApproval: true, expectedPolicyVersion: old.policyVersion })
      expect(current).toMatchObject({ siteId: old.siteId, siteUrl: old.siteUrl, categoryId: old.categoryId,
        apiUsername: old.apiUsername, dispatchAfterApproval: true, autoPublishEnabled: false })
      expect(current.policyVersion).not.toBe(old.policyVersion)
      expect(() => configurePublishTarget(f.store, { ...input, siteUrl: 'http://127.0.0.1:65534',
        dispatchAfterApproval: false, expectedPolicyVersion: old.policyVersion })).toThrow(/配置已变更/)
      expect(getPublishTarget(f.store, f.account.id)).toEqual(current)
      expect(() => configurePublishTarget(f.store, { ...input, expectedPolicyVersion: null })).toThrow(/配置已变更/)
    } finally { f.close() }
  })

  it('defaults to manual; an approval alone does not authorize host execution', async () => {
    const f = await setup()
    const http = new FakeDiscourse()
    const deps = { dataDir: f.dir, http, readCredential: () => 'test-key' }
    try {
      const approval = f.store.requestPublishApproval(f.publish.id)
      f.store.resolveApproval(approval.id, 'approved')
      await new ApprovedPublishDispatcher(f.store, deps).wake(f.projectId)
      expect(http.posts).toBe(0)
      await expect(executeControlledPublish(f.store, deps, { taskId: f.publish.id, actor: 'host' })).rejects.toThrow(/未开启/)
    } finally { f.close() }
  })

  it('requires explicit exact approval, then host dispatches once across concurrent wake and restart', async () => {
    const f = await setup(true)
    const http = new FakeDiscourse()
    const deps = { dataDir: f.dir, http, readCredential: () => 'test-key' }
    const completed = vi.fn()
    try {
      const host = new ApprovedPublishDispatcher(f.store, deps, completed)
      await host.wake(f.projectId)
      const approval = f.store.requestPublishApproval(f.publish.id)
      await host.wake(f.projectId)
      expect(http.posts).toBe(0)
      f.store.resolveApproval(approval.id, 'approved')
      await host.wake('unrelated-project')
      expect(http.posts).toBe(0)
      await Promise.all([host.wake(f.projectId), host.wake(f.projectId), new ApprovedPublishDispatcher(f.store, deps).wake()])
      expect(http.posts).toBe(1)
      expect(f.store.listPublishRecords(f.projectId)).toHaveLength(1)
      expect(f.store.getTask(f.publish.id)?.status).toBe('done')
      await new ApprovedPublishDispatcher(f.store, deps).wake()
      expect(http.posts).toBe(1)
      expect(completed.mock.calls.length).toBeLessThanOrEqual(1)
    } finally { f.close() }
  })

  it.each(['revoked', 'target changed', 'disabled', 'cancelled'])('blocks %s before any write', async (scenario) => {
    const f = await setup(true)
    const http = new FakeDiscourse()
    const deps = { dataDir: f.dir, http, readCredential: () => 'test-key' }
    try {
      const approval = f.store.requestPublishApproval(f.publish.id)
      f.store.resolveApproval(approval.id, 'approved')
      if (scenario === 'revoked') f.store.resolveApproval(approval.id, 'invalidated')
      if (scenario === 'cancelled') f.store.db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(f.publish.id)
      if (scenario === 'target changed' || scenario === 'disabled') {
        configurePublishTarget(f.store, {
          accountTrackId: f.account.id, connectorId: 'discourse', siteId: 'site-a',
          siteUrl: 'http://127.0.0.1:18080', categoryId: scenario === 'target changed' ? '99' : '7',
          apiUsername: 'publisher_a', dispatchAfterApproval: scenario !== 'disabled'
        })
      }
      await new ApprovedPublishDispatcher(f.store, deps).wake()
      expect(http.posts).toBe(0)
    } finally { f.close() }
  })

  it('restart reconciles timeout after write, never resends; private verified readback stays submitted', async () => {
    const f = await setup(true)
    const http = new FakeDiscourse()
    http.mode = 'timeout-after-write'
    const deps = { dataDir: f.dir, http, readCredential: () => 'test-key' }
    try {
      const approval = f.store.requestPublishApproval(f.publish.id)
      f.store.resolveApproval(approval.id, 'approved')
      await new ApprovedPublishDispatcher(f.store, deps).wake()
      expect(http.posts).toBe(1)
      expect(f.store.getTask(f.publish.id)?.status).not.toBe('done')
      http.mode = 'ok'
      http.publicAccess = false
      await new ApprovedPublishDispatcher(f.store, deps).wake()
      expect(http.posts).toBe(1)
      const row = f.store.db.prepare('SELECT status, receipt_json FROM external_effect_operations WHERE task_id = ?').get(f.publish.id) as { status: string; receipt_json: string }
      expect(row.status).toBe('submitted')
      expect(JSON.parse(row.receipt_json)).toMatchObject({
        authenticatedVerified: true, visibility: 'restricted_or_unavailable', externalId: '10', postId: '110',
        authorUsername: 'publisher_a', categoryId: '7'
      })
      expect(f.store.listPublishRecords(f.projectId)).toHaveLength(0)
      expect(f.store.getTask(f.publish.id)?.status).not.toBe('done')
      const reads = http.reads
      await new ApprovedPublishDispatcher(f.store, deps).wake()
      expect(http.posts).toBe(1)
      expect(http.reads).toBe(reads)
    } finally { f.close() }
  })

  it('reopens a durable DB and recovers an approved publish without duplicate POST', async () => {
    const f = await setup(true, true)
    const http = new FakeDiscourse()
    const deps = { dataDir: f.dir, http, readCredential: () => 'test-key' }
    const approval = f.store.requestPublishApproval(f.publish.id)
    f.store.resolveApproval(approval.id, 'approved')
    f.store.close()
    let reopened = new AdeStore(f.dbPath)
    try {
      await new ApprovedPublishDispatcher(reopened, deps).wake()
      expect(http.posts).toBe(1)
      expect(reopened.getTask(f.publish.id)?.status).toBe('done')
      reopened.close()
      reopened = new AdeStore(f.dbPath)
      await new ApprovedPublishDispatcher(reopened, deps).wake()
      expect(http.posts).toBe(1)
      expect(reopened.listPublishRecords(f.projectId)).toHaveLength(1)
    } finally { reopened.close(); rmSync(f.dir, { recursive: true, force: true }) }
  })
})
