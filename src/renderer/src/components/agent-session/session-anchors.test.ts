import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it } from 'vitest'
import type { AgentSessionSummary } from '@shared/contracts'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { SessionListSidebar } from './SessionListSidebar'
import { MANAGER_MAIN_SESSION_LABEL, openManagerMainSession } from './session-list-helpers'

function session(id: string, title: string): AgentSessionSummary {
  return {
    id,
    projectId: 'p1',
    title,
    status: 'active',
    runtimeId: 'cli_dsh',
    lastActiveAt: '2026-12-23T00:00:00.000Z',
    resident: true
  } as AgentSessionSummary
}

beforeEach(() => {
  useUiShellStore.getState().resetForTests()
  useUiShellStore.getState().setMainView('agent-session')
})

describe('Agent 会话列表 Manager 主会话锚点', () => {
  it('展开列表顶部固定「Manager 主会话」，其下才是 Agent 会话；点击回到项目聊天', () => {
    const html = renderToStaticMarkup(
      createElement(SessionListSidebar, {
        sessions: [session('s1', '调研会话')],
        selectedId: 's1',
        listOpen: true,
        confirmDeleteId: null,
        isSessionBusy: () => false,
        onListOpenChange: () => undefined,
        onNew: () => undefined,
        onSelect: () => undefined,
        onConfirmDeleteChange: () => undefined,
        onDelete: () => undefined,
        onOpenLegacyArchive: () => undefined,
        managerName: '项目主持',
        managerEngineLabel: 'Codex'
      })
    )
    const managerAt = html.indexOf('项目主持')
    const sessionAt = html.indexOf('调研会话')
    expect(managerAt).toBeGreaterThan(-1)
    expect(sessionAt).toBeGreaterThan(managerAt)
    expect(html).toContain('data-testid="manager-session-engine"')
    expect(html).toContain('Codex')
    expect(html).toContain('data-testid="legacy-archive-open"')
    expect(html).not.toContain('聊天消息输入')

    openManagerMainSession()
    expect(useUiShellStore.getState().mainView).toBe('project-team')
    expect(useUiShellStore.getState().memberChat).toBeNull()
  })

  it('收起列表仍保留 Manager 主会话入口', () => {
    const html = renderToStaticMarkup(
      createElement(SessionListSidebar, {
        sessions: [],
        selectedId: null,
        listOpen: false,
        confirmDeleteId: null,
        isSessionBusy: () => false,
        onListOpenChange: () => undefined,
        onNew: () => undefined,
        onSelect: () => undefined,
        onConfirmDeleteChange: () => undefined,
        onDelete: () => undefined
      })
    )
    expect(html).toContain(`aria-label="${MANAGER_MAIN_SESSION_LABEL}"`)
  })
})
