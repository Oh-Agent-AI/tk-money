import { beforeEach, describe, expect, it } from 'vitest'
import {
  LEFT_SIDEBAR_MAX_WIDTH,
  LEFT_SIDEBAR_MIN_WIDTH,
  RIGHT_PANEL_DEFAULT_WIDTH,
  RIGHT_PANEL_MAX_WIDTH,
  RIGHT_PANEL_MIN_WIDTH,
  RIGHT_PANEL_WIDE_DEFAULT_WIDTH,
  useUiShellStore
} from './useUiShellStore'

describe('useUiShellStore', () => {
  beforeEach(() => {
    useUiShellStore.getState().resetForTests()
  })

  it('toggles between dark and light themes cleanly', () => {
    expect(useUiShellStore.getState().theme).toBe('dark')
    useUiShellStore.getState().toggleTheme()
    expect(useUiShellStore.getState().theme).toBe('light')
    useUiShellStore.getState().toggleTheme()
    expect(useUiShellStore.getState().theme).toBe('dark')
  })

  it('clamps left sidebar and right panel resize widths within safe bounds', () => {
    useUiShellStore.getState().setLeftSidebarWidth(100)
    expect(useUiShellStore.getState().leftSidebarWidth).toBe(LEFT_SIDEBAR_MIN_WIDTH)

    useUiShellStore.getState().setLeftSidebarWidth(900)
    expect(useUiShellStore.getState().leftSidebarWidth).toBe(LEFT_SIDEBAR_MAX_WIDTH)

    useUiShellStore.getState().setRightPanelWidth(180)
    expect(useUiShellStore.getState().rightPanelWidth).toBe(RIGHT_PANEL_MIN_WIDTH)

    useUiShellStore.getState().setRightPanelWidth(1200)
    expect(useUiShellStore.getState().rightPanelWidth).toBe(RIGHT_PANEL_MAX_WIDTH)
  })

  it('auto-widens right panel to 520px when opening browser or blueprint from a narrow width', () => {
    expect(useUiShellStore.getState().rightPanelWidth).toBe(RIGHT_PANEL_DEFAULT_WIDTH)
    useUiShellStore.getState().openRightPanel('assets')
    expect(useUiShellStore.getState().rightPanelWidth).toBe(RIGHT_PANEL_DEFAULT_WIDTH)

    useUiShellStore.getState().openRightPanel('browser')
    expect(useUiShellStore.getState().rightPanelOpen).toBe(true)
    expect(useUiShellStore.getState().rightPanelTab).toBe('browser')
    expect(useUiShellStore.getState().rightPanelWidth).toBe(RIGHT_PANEL_WIDE_DEFAULT_WIDTH)
  })

  it('defaults to project chat and remaps the legacy chat view', () => {
    expect(useUiShellStore.getState().mainView).toBe('project-team')
    useUiShellStore.getState().setMainView('chat')
    expect(useUiShellStore.getState().mainView).toBe('project-team')
    useUiShellStore.setState({ mainView: 'chat' })
    expect(useUiShellStore.getState().mainView).toBe('chat')
    useUiShellStore.getState().resetForTests()
    expect(useUiShellStore.getState().mainView).toBe('project-team')
  })

  it('closes needs-you drawer and exits full-view side pane when switching main view', () => {
    useUiShellStore.getState().setNeedsYouOpen(true)
    useUiShellStore.getState().setRightPanelExpanded(true)
    useUiShellStore.getState().setMainView('global-board')

    expect(useUiShellStore.getState().mainView).toBe('global-board')
    expect(useUiShellStore.getState().needsYouOpen).toBe(false)
    expect(useUiShellStore.getState().rightPanelExpanded).toBe(false)
  })

  it('opens the project board on the requested tab and otherwise keeps the last tab', () => {
    expect(useUiShellStore.getState().projectBoardTab).toBe('board')

    // 目标与考核并进了看板：旧入口落到它的页签上
    useUiShellStore.getState().openProjectBoard('okr')
    expect(useUiShellStore.getState().mainView).toBe('project-board')
    expect(useUiShellStore.getState().projectBoardTab).toBe('okr')

    // 再从左栏进看板：沿用上次停留的页签
    useUiShellStore.getState().setMainView('chat')
    useUiShellStore.getState().openProjectBoard()
    expect(useUiShellStore.getState().mainView).toBe('project-board')
    expect(useUiShellStore.getState().projectBoardTab).toBe('okr')

    useUiShellStore.getState().setProjectBoardTab('board')
    expect(useUiShellStore.getState().projectBoardTab).toBe('board')
    useUiShellStore.getState().setMainView('project-team')
    expect(useUiShellStore.getState().mainView).toBe('project-team')
    expect(useUiShellStore.getState().projectBoardTab).toBe('board')
  })

  it('supports delegations tab and bidirectional chat/asset focus actions', () => {
    useUiShellStore.getState().openProjectBoard('delegations')
    expect(useUiShellStore.getState().mainView).toBe('project-board')
    expect(useUiShellStore.getState().projectBoardTab).toBe('delegations')

    useUiShellStore.getState().openChatMessage('proj-1', 'tmsg-123')
    expect(useUiShellStore.getState().mainView).toBe('project-team')
    expect(useUiShellStore.getState().chatFocusMessage).toMatchObject({
      projectId: 'proj-1',
      messageId: 'tmsg-123'
    })
    useUiShellStore.getState().clearChatFocusMessage()
    expect(useUiShellStore.getState().chatFocusMessage).toBeNull()

    useUiShellStore.getState().openAssetInLibrary('proj-1', 'ast-456')
    expect(useUiShellStore.getState().mainView).toBe('asset-library')
    expect(useUiShellStore.getState().assetLibraryProjectFilter).toBe('proj-1')
    expect(useUiShellStore.getState().assetFocus).toMatchObject({
      projectId: 'proj-1',
      assetId: 'ast-456'
    })

    useUiShellStore.getState().resetForTests()
    expect(useUiShellStore.getState().chatFocusMessage).toBeNull()
    expect(useUiShellStore.getState().assetFocus).toBeNull()
    expect(useUiShellStore.getState().projectBoardTab).toBe('board')
  })
})
