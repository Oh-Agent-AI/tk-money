import type { MainWorkspaceView, ProjectBoardTab } from '@renderer/store/useUiShellStore'

/**
 * 工作面名称的唯一定义：顶栏面包屑、顶栏下拉菜单、左栏导航都从这里取文案。
 * 同一个功能模块不管从哪个入口进，都叫同一个名字。
 */

/** 管家对话这一面的回落名称：项目没有给 Bot 起名字时使用 */
export const DEFAULT_BOT_NAME = '项目管家'

/** 项目聊天入口的固定名称 */
export const DEFAULT_PROJECT_CHAT_NAME = '项目聊天'

/** 顶栏面包屑与下拉菜单沿用的表情前缀；左栏用线性图标，两边文字部分完全相同 */
export const VIEW_EMOJI: Record<MainWorkspaceView, string> = {
  chat: '💬',
  'project-board': '📋',
  'project-team': '💬',
  'agent-session': '🧪',
  'global-board': '📊',
  'asset-library': '🗂️'
}

/** 项目内的工作面，按左栏与顶栏菜单共用的顺序排列。旧 chat 视图不再作为入口。 */
export const PROJECT_VIEWS: MainWorkspaceView[] = ['project-team', 'project-board']

/** 项目外的全局工作面 */
export const GLOBAL_VIEWS: MainWorkspaceView[] = ['global-board', 'asset-library']

export const GLOBAL_SCOPE_LABEL = '全局总控'

/** 顶栏作用域下拉里的分组标题，与左栏的小节标题是同一句 */
export const PROJECT_SPACE_LABEL = '项目空间'

/** 项目看板的业务页签。 */
export const PROJECT_BOARD_TABS: Array<{ id: ProjectBoardTab; label: string }> = [
  { id: 'board', label: '任务看板' },
  { id: 'delegations', label: '群聊委派' },
  { id: 'okr', label: '目标与考核' },
  { id: 'work-orders', label: '工单' },
  { id: 'inbox', label: '收件箱' },
  { id: 'settings', label: '项目设置' }
]

export function getProjectBoardTabLabel(tab: ProjectBoardTab): string {
  return PROJECT_BOARD_TABS.find((item) => item.id === tab)?.label ?? tab
}

/** 群工作面的回落名称：项目聊天入口固定显示「项目聊天」 */
export const DEFAULT_GROUP_NAME = DEFAULT_PROJECT_CHAT_NAME

/**
 * 解析项目群标题：未设置或仍为系统默认「<项目名> · 工作群」时回落到「项目聊天」。
 * 用户自定义改名后仍返回改后的群名称，供群信息等非导航处使用。
 */
export function resolveGroupNavLabel(
  groupTitle?: string | null,
  projectName?: string | null
): string {
  const trimmed = groupTitle?.trim() ?? ''
  if (!trimmed) return DEFAULT_GROUP_NAME
  const defaultGenerated = projectName?.trim() ? `${projectName.trim()} · 工作群` : null
  if (defaultGenerated && trimmed === defaultGenerated) return DEFAULT_GROUP_NAME
  return trimmed
}

/** 项目聊天与旧 chat 视图都显示「项目聊天」，其余工作面为固定名称 */
export function getViewLabel(
  view: MainWorkspaceView,
  _botName?: string | null,
  _groupName?: string | null
): string {
  switch (view) {
    case 'chat':
    case 'project-team':
      return DEFAULT_PROJECT_CHAT_NAME
    case 'project-board':
      return '项目看板'
    case 'agent-session':
      return 'Agent 会话'
    case 'global-board':
      return '全局看板'
    case 'asset-library':
      return '素材与资料库'
  }
}
