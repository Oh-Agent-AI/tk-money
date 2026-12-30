import { normalizePublishSiteUrl } from './site-url'
import type {
  PublisherAdapter,
  PublisherHttp,
  PublisherIntent,
  PublisherReceipt,
  PublisherValidationResult
} from './publisher-registry'
import { registerPublisher } from './publisher-registry'

export const DISCOURSE_CONNECTOR_ID = 'discourse'
export const DISCOURSE_CONNECTOR_VERSION = '1.0.0'

function operationMarker(operationKey: string): string {
  return `tkm_operation_${operationKey}`
}

function discourseHeaders(targetUsername: string, credential: string): Record<string, string> {
  return {
    'Api-Key': credential,
    'Api-Username': targetUsername,
    'Content-Type': 'application/json',
    Accept: 'application/json'
  }
}

function parseJson(body: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(body) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

async function readTopic(
  intent: PublisherIntent,
  http: PublisherHttp,
  credential: string,
  topicId: string
): Promise<PublisherReceipt> {
  if (!/^[1-9]\d*$/.test(topicId)) return { outcome: 'unknown', detail: '主题 ID 无效' }
  const site = normalizePublishSiteUrl(intent.target.siteUrl)
  const response = await http.request({
    method: 'GET',
    url: `${site}/t/${encodeURIComponent(topicId)}.json`,
    headers: discourseHeaders(intent.target.apiUsername, credential),
    timeoutMs: 15_000
  })
  if (response.timedOut) {
    return { outcome: 'unknown', detail: '读取主题超时' }
  }
  if (response.status !== 200) {
    return { outcome: 'unknown', detail: `读取主题失败 HTTP ${response.status}` }
  }
  const json = parseJson(response.body)
  if (!json) return { outcome: 'unknown', detail: '主题回执不是 JSON' }
  const posts = (json.post_stream as { posts?: Array<Record<string, unknown>> } | undefined)?.posts ?? []
  const first = posts[0]
  const postId = first?.id != null ? String(first.id) : undefined
  const username = typeof first?.username === 'string' ? first.username : undefined
  const categoryId = json.category_id != null ? String(json.category_id) : undefined
  const visible = json.visible !== false && json.deleted_at == null
  const slug = typeof json.slug === 'string' && json.slug ? encodeURIComponent(json.slug) : 'topic'
  const canonicalUrl = `${site}/t/${slug}/${topicId}`
  let raw = typeof first?.raw === 'string' ? first.raw : ''
  const topicTitle = typeof json.title === 'string' ? json.title : ''
  if (!raw && postId) {
    const postResponse = await http.request({
      method: 'GET',
      url: `${site}/posts/${encodeURIComponent(postId)}.json`,
      headers: discourseHeaders(intent.target.apiUsername, credential),
      timeoutMs: 15_000
    })
    if (!postResponse.timedOut && postResponse.status === 200) {
      const postJson = parseJson(postResponse.body)
      if (typeof postJson?.raw === 'string') raw = postJson.raw
    }
  }
  const expectedRaw = articleWithMarker(intent)
  const bodyOk = topicTitle === intent.title &&
    raw.replace(/\r\n/g, '\n').trim() === expectedRaw.replace(/\r\n/g, '\n')
  if (!postId || !username || !categoryId) {
    return { outcome: 'unknown', detail: '主题回执缺少 post_id、作者或类目', externalId: topicId }
  }
  if (username !== intent.target.apiUsername) {
    return {
      outcome: 'rejected',
      externalId: topicId,
      postId,
      canonicalUrl,
      authorUsername: username,
      categoryId,
      detail: `作者 ${username} 与目标账号 ${intent.target.apiUsername} 不一致`
    }
  }
  if (categoryId !== String(intent.target.categoryId)) {
    return {
      outcome: 'rejected',
      externalId: topicId,
      postId,
      canonicalUrl,
      authorUsername: username,
      categoryId,
      detail: `类目 ${categoryId} 与目标类目 ${intent.target.categoryId} 不一致`
    }
  }
  if (!visible) {
    return {
      outcome: 'submitted',
      externalId: topicId,
      postId,
      canonicalUrl,
      authorUsername: username,
      categoryId,
      visible: false,
      detail: '主题尚未公开，不能记为 published'
    }
  }
  if (!bodyOk) {
    return {
      outcome: 'unknown',
      externalId: topicId,
      postId,
      canonicalUrl,
      authorUsername: username,
      categoryId,
      detail: '主题正文与候选稿无法核对'
    }
  }
  const publicResponse = await http.request({
    method: 'GET',
    url: `${site}/t/${topicId}.json`,
    headers: { Accept: 'application/json' },
    timeoutMs: 15_000
  })
  const publicTopic = publicResponse.status === 200 ? parseJson(publicResponse.body) : null
  const publicStream = publicTopic?.post_stream as { posts?: Array<{ id?: unknown }> } | undefined
  if (!publicTopic || String(publicTopic.id) !== topicId || publicTopic.visible === false ||
      publicTopic.deleted_at != null || String(publicTopic.category_id) !== categoryId ||
      !Array.isArray(publicStream?.posts) || String(publicStream.posts[0]?.id) !== postId) {
    return { outcome: 'submitted', externalId: topicId, postId, canonicalUrl,
      authorUsername: username, categoryId, visible: false, authenticatedVerified: true,
      visibility: 'restricted_or_unavailable', verifiedAt: new Date().toISOString(),
      detail: '已认证读取并核对内容；匿名访问未验证（受限或不可用），不能记为公开发布' }
  }
  return {
    outcome: 'published',
    externalId: topicId,
    postId,
    canonicalUrl,
    authorUsername: username,
    categoryId,
    visible: true,
    authenticatedVerified: true,
    visibility: 'public',
    verifiedAt: new Date().toISOString()
  }
}

function articleWithMarker(intent: PublisherIntent): string {
  return `${intent.bodyMarkdown.trim()}\n\n${operationMarker(intent.operationKey)}`
}

async function findTopicByMarker(
  intent: PublisherIntent,
  http: PublisherHttp,
  credential: string
): Promise<string | null> {
  const site = normalizePublishSiteUrl(intent.target.siteUrl)
  const marker = operationMarker(intent.operationKey)
  const query = encodeURIComponent(marker)
  const response = await http.request({
    method: 'GET',
    url: `${site}/search.json?q=${query}`,
    headers: discourseHeaders(intent.target.apiUsername, credential),
    timeoutMs: 15_000
  })
  if (response.timedOut || response.status !== 200) return null
  const json = parseJson(response.body)
  const topics = Array.isArray(json?.topics) ? json.topics as Array<Record<string, unknown>> : []
  const posts = Array.isArray(json?.posts) ? json.posts as Array<Record<string, unknown>> : []
  const topicId = topics[0]?.id ?? posts[0]?.topic_id
  return topicId == null ? null : String(topicId)
}

export const discoursePublisher: PublisherAdapter = {
  id: DISCOURSE_CONNECTOR_ID,
  version: DISCOURSE_CONNECTOR_VERSION,
  capabilities: {
    submitForReview: false,
    publish: true,
    query: true,
    update: false,
    withdraw: false
  },
  async validateTarget(target): Promise<PublisherValidationResult> {
    try {
      normalizePublishSiteUrl(target.siteUrl)
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
    if (!target.categoryId.trim()) return { ok: false, reason: '缺少 Discourse 类目 ID' }
    if (!target.apiUsername.trim()) return { ok: false, reason: '缺少 Discourse API 用户名' }
    if (target.mode === 'auto_publish' || target.autoPublishEnabled) {
      return { ok: false, reason: 'auto_publish 默认关闭，本阶段拒绝自动发布' }
    }
    if (target.mode === 'target_review' || target.targetReviewCapability !== 'verified') {
      if (target.mode === 'target_review') {
        return { ok: false, reason: 'target_review 尚未通过真实待审验收，当前为 unavailable' }
      }
    }
    if (target.mode !== 'review_then_publish') {
      return { ok: false, reason: `不支持的发布策略 ${target.mode}` }
    }
    return { ok: true }
  },
  async publish(intent, http, credential): Promise<PublisherReceipt> {
    const site = normalizePublishSiteUrl(intent.target.siteUrl)
    const raw = articleWithMarker(intent)
    const response = await http.request({
      method: 'POST',
      url: `${site}/posts.json`,
      headers: discourseHeaders(intent.target.apiUsername, credential),
      body: JSON.stringify({
        title: intent.title,
        raw,
        category: Number(intent.target.categoryId) || intent.target.categoryId,
        archetype: 'regular'
      }),
      timeoutMs: 20_000
    })
    if (response.timedOut) {
      return { outcome: 'unknown', transportRef: 'POST /posts.json', detail: '写入后网络超时，须先对账' }
    }
    if (response.status >= 500) {
      return { outcome: 'unknown', transportRef: `HTTP ${response.status}`, detail: '目标站返回服务器错误，须先对账' }
    }
    if (response.status < 200 || response.status >= 300) {
      return {
        outcome: [400, 401, 403, 404, 422].includes(response.status) ? 'failed_before_effect' : 'unknown',
        transportRef: `HTTP ${response.status}`,
        detail: `Discourse 拒绝创建主题：HTTP ${response.status}`
      }
    }
    const json = parseJson(response.body)
    const topicId = json?.topic_id != null ? String(json.topic_id) : ''
    if (!topicId) {
      return { outcome: 'unknown', transportRef: `HTTP ${response.status}`, detail: 'HTTP 成功但未返回 topic_id，须先对账' }
    }
    try {
      return { externalId: topicId, ...await readTopic(intent, http, credential, topicId) }
    } catch {
      return { outcome: 'unknown', externalId: topicId, detail: '创建主题后读取回执失败，须先对账' }
    }
  },
  async query(intent, http, credential, previous): Promise<PublisherReceipt> {
    const found = previous?.externalId ?? await findTopicByMarker(intent, http, credential)
    if (!found) {
      return { outcome: 'unknown', detail: '搜索不可用或未找到操作标识，无法确认是否已发布' }
    }
    return { externalId: found, ...await readTopic(intent, http, credential, found) }
  }
}

registerPublisher(discoursePublisher)
