import type { AdeRendererApi } from '../shared/ipc'

declare global {
  interface Window {
    ade: AdeRendererApi
  }
}

export {}
