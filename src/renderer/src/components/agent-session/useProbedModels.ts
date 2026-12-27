import { useEffect, useState } from 'react'
import type { RuntimeProviderId } from '@shared/contracts'
import type { RuntimeModelListView } from '@shared/runtime-models'

/** The host coalesces simultaneous reads and caches the provider result. */
export function useProbedModels(runtimeId: RuntimeProviderId | null) {
  const [view, setView] = useState<RuntimeModelListView | null>(null)
  useEffect(() => {
    let active = true
    setView(null)
    if (!runtimeId || !window.ade?.agentSession?.listRuntimeModels) return
    void window.ade.agentSession.listRuntimeModels(runtimeId).then(
      result => { if (active) setView(result) },
      () => { if (active) setView(null) }
    )
    return () => { active = false }
  }, [runtimeId])
  return view?.runtimeId === runtimeId && view.source === 'probed' ? view.models : undefined
}
