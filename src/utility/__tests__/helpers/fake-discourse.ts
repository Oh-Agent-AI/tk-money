import type { PublisherHttp } from '../../publish/publisher-registry'

export class FakeDiscourse implements PublisherHttp {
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
