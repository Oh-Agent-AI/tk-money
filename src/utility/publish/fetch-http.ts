import type { PublisherHttp } from './publisher-registry'

export function createFetchPublisherHttp(): PublisherHttp {
  return {
    async request(input) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), input.timeoutMs)
      try {
        const response = await fetch(input.url, {
          method: input.method,
          redirect: 'error',
          headers: input.headers,
          body: input.body,
          signal: controller.signal
        })
        const body = await response.text()
        return { status: response.status, body }
      } catch (error) {
        const timedOut = error instanceof Error && (error.name === 'AbortError' || /aborted|timeout/i.test(error.message))
        if (timedOut) {
          return { status: 0, body: '', timedOut: true }
        }
        throw error
      } finally {
        clearTimeout(timer)
      }
    }
  }
}
