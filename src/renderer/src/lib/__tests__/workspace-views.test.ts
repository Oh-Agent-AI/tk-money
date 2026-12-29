import { describe, expect, it } from 'vitest'
import type { MainWorkspaceView } from '../../store/useUiShellStore'
import {
  DEFAULT_BOT_NAME,
  DEFAULT_GROUP_NAME,
  GLOBAL_VIEWS,
  PROJECT_BOARD_TABS,
  PROJECT_VIEWS,
  VIEW_EMOJI,
  getProjectBoardTabLabel,
  getViewLabel,
  resolveGroupNavLabel
} from '../workspace-views'

describe('workspace view labels', () => {
  it('covers every workspace view exactly once', () => {
    const all = [...PROJECT_VIEWS, ...GLOBAL_VIEWS]
    const everyView: MainWorkspaceView[] = [
      'global-board',
      'asset-library',
      'project-board',
      'project-team'
    ]
    expect(new Set(all)).toEqual(new Set(everyView))
    expect(all).toHaveLength(everyView.length)
    expect(PROJECT_VIEWS).toEqual(['project-team', 'project-board'])
  })

  it('gives every view an emoji prefix and a non-empty name', () => {
    for (const view of [...PROJECT_VIEWS, ...GLOBAL_VIEWS]) {
      expect(VIEW_EMOJI[view]).toBeTruthy()
      expect(getViewLabel(view).trim().length).toBeGreaterThan(0)
    }
  })

  it('names the legacy chat view as project chat', () => {
    expect(getViewLabel('chat', '闭环验收管家')).toBe(DEFAULT_GROUP_NAME)
    expect(getViewLabel('chat', '  项目 Bot  ')).toBe(DEFAULT_GROUP_NAME)
    expect(getViewLabel('chat', '   ')).toBe(DEFAULT_GROUP_NAME)
    expect(getViewLabel('chat', null)).toBe(DEFAULT_GROUP_NAME)
    expect(getViewLabel('chat')).toBe(DEFAULT_GROUP_NAME)
    expect(DEFAULT_BOT_NAME).toBe('项目管家')
  })

  it('keeps the fixed names shared by the top bar menu and the sidebar', () => {
    expect(getViewLabel('project-board')).toBe('项目看板')
    expect(getViewLabel('agent-session')).toBe('Agent 会话')
    expect(getViewLabel('global-board')).toBe('全局看板')
    expect(getViewLabel('asset-library')).toBe('素材与资料库')
  })

  it('names the project board tabs, including the R4 work-order view (settings lives here, not in the sidebar)', () => {
    expect(PROJECT_BOARD_TABS.map((tab) => tab.id)).toEqual([
      'board',
      'delegations',
      'okr',
      'work-orders',
      'inbox',
      'settings'
    ])
    expect(PROJECT_BOARD_TABS.map((tab) => tab.label)).toEqual([
      '任务看板',
      '群聊委派',
      '目标与考核',
      '工单',
      '收件箱',
      '项目设置'
    ])
    expect(getViewLabel('project-team')).toBe(DEFAULT_GROUP_NAME)
    expect(getViewLabel('project-team', null, '东南亚增长作战群')).toBe(DEFAULT_GROUP_NAME)
    expect(resolveGroupNavLabel(null, '东南亚项目')).toBe(DEFAULT_GROUP_NAME)
    expect(resolveGroupNavLabel('东南亚项目 · 工作群', '东南亚项目')).toBe(DEFAULT_GROUP_NAME)
    expect(resolveGroupNavLabel('东南亚增长作战群', '东南亚项目')).toBe('东南亚增长作战群')
    expect(getProjectBoardTabLabel('board')).toBe('任务看板')
    expect(getProjectBoardTabLabel('delegations')).toBe('群聊委派')
    expect(getProjectBoardTabLabel('okr')).toBe('目标与考核')
    expect(getProjectBoardTabLabel('work-orders')).toBe('工单')
    expect(getProjectBoardTabLabel('inbox')).toBe('收件箱')
    expect(getProjectBoardTabLabel('settings')).toBe('项目设置')
  })
})
