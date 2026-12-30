export function normalizePublishSiteUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new Error('发布目标站点 URL 无效')
  }
  if (url.username || url.password) {
    throw new Error('发布目标站点 URL 不得包含用户名或密码')
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
  if (url.protocol === 'https:') {
    return url.origin
  }
  if (url.protocol === 'http:' && local) {
    return url.origin
  }
  throw new Error('发布目标必须是 HTTPS 站点；仅本地开发允许 http://localhost 或 http://127.0.0.1')
}

export function siteNamespace(siteId: string, siteUrl: string): string {
  return `${siteId.trim()}@${normalizePublishSiteUrl(siteUrl)}`
}

export function assertUrlOnSite(raw: string, siteUrl: string): string {
  const expected = new URL(normalizePublishSiteUrl(siteUrl))
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('发布链接须是目标站点的有效 HTTP(S) 地址')
  }
  if (url.username || url.password) {
    throw new Error('发布链接不得包含用户名或密码')
  }
  if (url.origin !== expected.origin) {
    throw new Error('发布链接与目标站点不一致')
  }
  return url.href
}
