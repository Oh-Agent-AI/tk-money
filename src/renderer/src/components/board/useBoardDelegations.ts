import { useCallback, useEffect, useRef, useState } from 'react'
import type { BoardDelegationOverviewResult } from '@shared/team-contracts'

export interface UseBoardDelegationsState {
  data: BoardDelegationOverviewResult | null
  loading: boolean
  error: string | null
  refresh: () => void
}

function emptyOverview(projectId: string): BoardDelegationOverviewResult {
  return {
    projectId,
    groups: [],
    totalGroups: 0,
    unlinkedInquiryGroups: 0
  }
}

export function useBoardDelegations(
  projectId: string | null,
  options?: { includeClosed?: boolean; limit?: number; refreshKey?: string }
): UseBoardDelegationsState {
  const includeClosed = options?.includeClosed === true
  const limit = options?.limit
  const refreshKey = options?.refreshKey ?? ''
  const [data, setData] = useState<BoardDelegationOverviewResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)
  const requestIdRef = useRef(0)

  const refresh = useCallback(() => {
    setReloadNonce((n) => n + 1)
  }, [])

  // 切换项目立即清空上一项目缓存，避免渲染过期数据。
  useEffect(() => {
    setData(null)
    setError(null)
    setLoading(false)
  }, [projectId])

  useEffect(() => {
    if (!projectId) return
    const api = typeof window !== 'undefined' ? window.ade?.team?.delegationOverview : undefined
    if (!api) {
      setData(emptyOverview(projectId))
      setLoading(false)
      setError(null)
      return
    }
    const reqId = ++requestIdRef.current
    setLoading(true)
    setError(null)
    api({ projectId, includeClosed, limit })
      .then((result) => {
        if (requestIdRef.current !== reqId) return
        setData(result && result.projectId === projectId ? result : emptyOverview(projectId))
      })
      .catch((err: unknown) => {
        if (requestIdRef.current !== reqId) return
        setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (requestIdRef.current !== reqId) return
        setLoading(false)
      })
  }, [projectId, includeClosed, limit, reloadNonce, refreshKey])

  useEffect(() => {
    if (!projectId) return
    const subscribe = typeof window !== 'undefined' ? window.ade?.team?.onChanged : undefined
    if (!subscribe) return
    return subscribe((hint) => {
      if (hint?.projectId === projectId) {
        refresh()
      }
    })
  }, [projectId, refresh])

  return { data, loading, error, refresh }
}
