import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { assembleArticlePackage } from '../acceptance/assemble-article-package'
import { AdeStore } from '../db/store'
import { setPublishCredential, discourseCredentialRef } from '../publish/credential-store'
import { executeControlledPublish } from '../publish/external-effect-service'
import { configurePublishTarget } from '../publish/publish-targets'

const seedPath = process.env.DISCOURSE_LIVE_SEED
const evidenceHash = createHash('sha256').update('synthetic-source').digest('hex')

type Seed = {
  site: string
  category_a: number
  category_b: number
  publisher_a: { username: string; api_key: string }
  publisher_b: { username: string; api_key: string }
}

function articleInput(taskId: string, title: string, body: string, categoryKey: string) {
  return {
    taskId,
    title,
    summary: '合成摘要，仅用于本地 Discourse 验收。',
    bodyMarkdown: body,
    categoryKey,
    tags: ['synthetic'],
    locale: 'zh-CN',
    jurisdictions: ['US'],
    sources: [{
      sourceId: 'src-1',
      canonicalUrl: 'https://example.com/public-source',
      retrievedAt: '2026-12-30T00:00:00.000Z',
      evidenceHash,
      permission: 'own' as const
    }],
    attribution: { authorId: 'editorial', editorialDisclosure: '合成测试稿，非真实用户署名。' }
  }
}

async function publishOnce(seed: Seed, account: 'a' | 'b', title: string, body: string) {
  const dir = mkdtempSync(join(tmpdir(), 'ade-a2-live-'))
  const store = new AdeStore(':memory:')
  const publisher = account === 'a' ? seed.publisher_a : seed.publisher_b
  const categoryId = String(account === 'a' ? seed.category_a : seed.category_b)
  try {
    const projectId = store.createProject({ name: `live-${account}`, category: '社区' }).id
    const track = store.createAccountTrack({
      projectId, name: `站 ${account}`, platform: 'discourse', accountKind: 'discourse_site', stage: 'warmup'
    })
    configurePublishTarget(store, {
      accountTrackId: track.id,
      connectorId: 'discourse',
      siteId: `site-${account}`,
      siteUrl: seed.site,
      categoryId,
      apiUsername: publisher.username
    })
    setPublishCredential(dir, discourseCredentialRef(track.id), publisher.api_key)
    const content = store.createTask({
      projectId, title, taskType: 'general', agentRole: 'coordinator', accountTrackId: track.id
    })
    const asset = await assembleArticlePackage(store, dir, articleInput(content.id, title, body, categoryId))
    store.reviewTask({ taskId: content.id, decision: 'approve', actor: 'user' })
    const publish = store.createTask({
      projectId, title: `发布 ${title}`, taskType: 'publish', agentRole: 'channel_discourse',
      parentTaskId: content.id, accountTrackId: track.id
    })
    store.updateTask({ taskId: publish.id, targetArtifactId: asset.id })
    const approval = store.requestPublishApproval(publish.id)
    store.resolveApproval(approval.id, 'approved', undefined, 'user')
    const result = await executeControlledPublish(store, { dataDir: dir }, { taskId: publish.id, actor: 'user' })
    return { store, dir, projectId, publish, result, close: () => { store.close(); rmSync(dir, { recursive: true, force: true }) } }
  } catch (error) {
    store.close()
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}

describe.skipIf(!seedPath)('A2 live local Discourse', () => {
  it('P03 publishes a synthetic article and verifies topic, post, author, category and URL before sign-off', async () => {
    const seed = JSON.parse(readFileSync(seedPath!, 'utf8')) as Seed
    const stamp = Date.now()
    const title = `TKM A2 live ${stamp}`
    const body = `合成正文用于本地 Discourse 验收 ${stamp}。来源为自有测试材料。`
    const live = await publishOnce(seed, 'a', title, body)
    try {
      expect(live.result.operation.lastError ?? live.result.operation.status).toBe('published')
      expect(live.result.operation.status).toBe('published')
      expect(live.result.record?.source).toBe('platform_api')
      expect(live.result.record?.platformContentId).toMatch(/^\d+$/)
      expect(live.result.record?.postId).toMatch(/^\d+$/)
      expect(live.result.record?.publishedUrl).toMatch(new RegExp(`^${seed.site}/t/.+/${live.result.record?.platformContentId}$`))
      expect(live.store.getTask(live.publish.id)?.status).toBe('done')

      const topic = await fetch(`${seed.site}/t/${live.result.record!.platformContentId}.json`, {
        headers: {
          'Api-Key': seed.publisher_a.api_key,
          'Api-Username': seed.publisher_a.username,
          Accept: 'application/json'
        }
      })
      expect(topic.status).toBe(200)
      const json = await topic.json() as {
        category_id: number
        visible: boolean
        post_stream: { posts: Array<{ id: number; username: string; raw: string }> }
      }
      expect(String(json.category_id)).toBe(String(seed.category_a))
      expect(json.visible).toBe(true)
      expect(json.post_stream.posts[0]?.username).toBe(seed.publisher_a.username)
      expect(String(json.post_stream.posts[0]?.id)).toBe(live.result.record?.postId)
      const post = await fetch(`${seed.site}/posts/${live.result.record!.postId}.json`, {
        headers: {
          'Api-Key': seed.publisher_a.api_key,
          'Api-Username': seed.publisher_a.username,
          Accept: 'application/json'
        }
      })
      expect(post.status).toBe(200)
      const postJson = await post.json() as { raw?: string; cooked?: string }
      expect(`${postJson.raw ?? ''} ${postJson.cooked ?? ''}`).toContain(body.slice(0, 40))
      console.log(JSON.stringify({
        topicId: live.result.record?.platformContentId,
        postId: live.result.record?.postId,
        url: live.result.record?.publishedUrl,
        author: json.post_stream.posts[0]?.username,
        categoryId: json.category_id,
        visible: json.visible
      }))
    } finally {
      live.close()
    }
  }, 60_000)

  it('isolates two local accounts and categories and rejects a cross-category write', async () => {
    const seed = JSON.parse(readFileSync(seedPath!, 'utf8')) as Seed
    const stamp = Date.now()
    const liveB = await publishOnce(seed, 'b', `TKM A2 live B ${stamp}`, `站点 B 合成正文 ${stamp}。`)
    try {
      expect(liveB.result.record?.platformContentId).toMatch(/^\d+$/)
      const topic = await fetch(`${seed.site}/t/${liveB.result.record!.platformContentId}.json`, {
        headers: {
          'Api-Key': seed.publisher_b.api_key,
          'Api-Username': seed.publisher_b.username,
          Accept: 'application/json'
        }
      })
      const json = await topic.json() as { category_id: number; post_stream: { posts: Array<{ username: string }> } }
      expect(String(json.category_id)).toBe(String(seed.category_b))
      expect(json.post_stream.posts[0]?.username).toBe(seed.publisher_b.username)
    } finally {
      liveB.close()
    }

    const denied = await fetch(`${seed.site}/posts.json`, {
      method: 'POST',
      headers: {
        'Api-Key': seed.publisher_a.api_key,
        'Api-Username': seed.publisher_a.username,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({
        title: `cross category denied ${stamp}`,
        raw: 'publisher_a must not write category B',
        category: seed.category_b,
        archetype: 'regular'
      })
    })
    expect(denied.status).toBe(403)
  }, 60_000)

  it('P04 concurrent live publishes create only one Discourse topic', async () => {
    const seed = JSON.parse(readFileSync(seedPath!, 'utf8')) as Seed
    const stamp = Date.now()
    const title = `TKM A2 live concurrent ${stamp}`
    const dir = mkdtempSync(join(tmpdir(), 'ade-a2-live-p04-'))
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: 'live-p04', category: '社区' }).id
      const track = store.createAccountTrack({
        projectId, name: '站 A', platform: 'discourse', accountKind: 'discourse_site', stage: 'warmup'
      })
      configurePublishTarget(store, {
        accountTrackId: track.id, connectorId: 'discourse', siteId: 'site-a',
        siteUrl: seed.site, categoryId: String(seed.category_a), apiUsername: seed.publisher_a.username
      })
      setPublishCredential(dir, discourseCredentialRef(track.id), seed.publisher_a.api_key)
      const content = store.createTask({
        projectId, title, taskType: 'general', agentRole: 'coordinator', accountTrackId: track.id
      })
      const asset = await assembleArticlePackage(store, dir, articleInput(content.id, title, `并发合成正文 ${stamp}。`, String(seed.category_a)))
      store.reviewTask({ taskId: content.id, decision: 'approve', actor: 'user' })
      const publish = store.createTask({
        projectId, title: `发布 ${title}`, taskType: 'publish', agentRole: 'channel_discourse',
        parentTaskId: content.id, accountTrackId: track.id
      })
      store.updateTask({ taskId: publish.id, targetArtifactId: asset.id })
      const approval = store.requestPublishApproval(publish.id)
      store.resolveApproval(approval.id, 'approved', undefined, 'user')
      const settled = await Promise.allSettled([
        executeControlledPublish(store, { dataDir: dir, leaseOwner: 'live-1' }, { taskId: publish.id, actor: 'user' }),
        executeControlledPublish(store, { dataDir: dir, leaseOwner: 'live-2' }, { taskId: publish.id, actor: 'user' })
      ])
      expect(settled.some((item) => item.status === 'fulfilled')).toBe(true)
      expect(store.listPublishRecords(projectId)).toHaveLength(1)
      const search = await fetch(`${seed.site}/search.json?q=${encodeURIComponent(title)}`, {
        headers: {
          'Api-Key': seed.publisher_a.api_key,
          'Api-Username': seed.publisher_a.username,
          Accept: 'application/json'
        }
      })
      const found = await search.json() as { topics?: Array<{ id: number; title: string }> }
      const matches = (found.topics ?? []).filter((topic) => topic.title === title)
      expect(matches).toHaveLength(1)
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})
