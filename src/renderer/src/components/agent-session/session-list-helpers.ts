import type { AgentSessionSummary, RuntimeProviderId } from '@shared/contracts'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { AGENT_SESSION_RUNTIME_OPTIONS } from './runtime-options'

export const RUNTIME_PREFERENCE_KEY = 'tk-money:agent-session:runtime'
export const LIST_EXPANDED_MIN_WIDTH_PX = 960
export const MANAGER_MAIN_SESSION_LABEL = 'Manager 主会话'

export function openManagerMainSession(): void {
  useUiShellStore.getState().setMainView('project-team')
}

export function readPreferredRuntime(): RuntimeProviderId {
  try {
    const saved = window.localStorage.getItem(RUNTIME_PREFERENCE_KEY)
    if (saved && AGENT_SESSION_RUNTIME_OPTIONS.some((option) => option.id === saved)) {
      return saved as RuntimeProviderId
    }
  } catch {
    // 使用默认引擎
  }
  return 'cli_dsh'
}

export function formatSessionTime(iso: string): string {
  const time = new Date(iso).getTime()
  if (!Number.isFinite(time)) return ''
  const minutes = Math.round((Date.now() - time) / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.round(hours / 24)
  if (days < 7) return `${days} 天前`
  const date = new Date(time)
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

export function sessionStateLabel(
  status: AgentSessionSummary['status'],
  resident: boolean
): { label: string; dotClass: string } {
  if (status === 'failed') return { label: '出错', dotClass: 'bg-danger-fg' }
  if (status === 'active') {
    return resident
      ? { label: '在线', dotClass: 'bg-success-fg' }
      : { label: '可继续', dotClass: 'bg-fg-muted' }
  }
  return { label: '已结束', dotClass: 'bg-fg-muted' }
}

export function sessionErrorMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  return text.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '') || '操作失败'
}
