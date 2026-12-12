import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@renderer/index.css'
import { ensureAdeBridge } from '@renderer/lib/ensure-ade-bridge'
import { App } from '@renderer/App'

const bridgeReady = ensureAdeBridge()

const rootEl = document.getElementById('root')
if (rootEl && bridgeReady) {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>
  )
}
