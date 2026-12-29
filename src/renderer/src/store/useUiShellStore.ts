import { create } from 'zustand'
import { directConversationId, useConversationQuoteStore } from './conversation-quote'

export type ThemeMode = 'dark' | 'light'

export type MainWorkspaceView =
  | 'global-board'
  | 'asset-library'
  | 'chat'
  | 'project-board'
  | 'project-team'
  | 'agent-session'

/** 项目看板内的任务、群聊委派、目标、工单、收件箱与项目设置页签。 */
export type ProjectBoardTab = 'board' | 'delegations' | 'okr' | 'work-orders' | 'inbox' | 'settings'

export interface ChatFocusMessageTarget {
  projectId: string
  messageId: string
  nonce: number
}

export interface AssetFocusTarget {
  projectId: string
  assetId: string
  nonce: number
}

export type InspectorTab = 'browser' | 'assets' | 'bot' | 'blueprint' | 'group'

/** 旧管家私聊视图一律落到项目聊天，避免再打开第二套输入框。 */
export function resolveMainView(view: MainWorkspaceView): MainWorkspaceView {
  if (view === 'chat' || view === 'agent-session') return 'project-team'
  return view
}

export type CreateModalKind = 'project' | 'account' | 'sku' | null

export interface MemberChatTarget {
  workTurnId?: string
  projectId: string
  memberId: string
  displayName: string
  role: string
  runtimeId: string
}

export interface MemberInspectorOptions {
  returnToGroup?: boolean
  section?: string
}

export interface GroupInspectorTarget {
  projectId: string
  memberId: string | null
  view?: 'group' | 'create'
  section?: string | null
  returnToGroup?: boolean
  groupListScrollTop?: number
}

export const UI_SHELL_STORAGE_KEY = 'tk-money:ui-shell:v1'

export const LEFT_SIDEBAR_MIN_WIDTH = 210
export const LEFT_SIDEBAR_MAX_WIDTH = 380
export const LEFT_SIDEBAR_DEFAULT_WIDTH = 244

export const RIGHT_PANEL_MIN_WIDTH = 320
export const RIGHT_PANEL_MAX_WIDTH = 760
export const RIGHT_PANEL_DEFAULT_WIDTH = 380
export const RIGHT_PANEL_WIDE_MIN_WIDTH = 480
export const RIGHT_PANEL_WIDE_DEFAULT_WIDTH = 520

interface PersistedShellPrefs {
  theme: ThemeMode
  leftSidebarOpen: boolean
  leftSidebarWidth: number
  rightPanelWidth: number
  /** 六阶段看板投影（V1.5-01）：默认关闭，关闭后回退四列 */
  boardStages: boolean
  /** 扩展卡片协作行（V1.5-02）：默认关闭，关闭后卡片保持原有行布局 */
  boardCollaboration: boolean
  /** D5-D 只读看板投影：依赖计数、首要原因、输入版本与质检提示；默认关闭 */
  boardD5D: boolean
}

export function clampLeftSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return LEFT_SIDEBAR_DEFAULT_WIDTH
  return Math.round(Math.max(LEFT_SIDEBAR_MIN_WIDTH, Math.min(LEFT_SIDEBAR_MAX_WIDTH, width)))
}

export function clampRightPanelWidth(width: number): number {
  if (!Number.isFinite(width)) return RIGHT_PANEL_DEFAULT_WIDTH
  return Math.round(Math.max(RIGHT_PANEL_MIN_WIDTH, Math.min(RIGHT_PANEL_MAX_WIDTH, width)))
}

export function applyDocumentTheme(theme: ThemeMode): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.classList.remove('theme-dark', 'theme-light')
  root.classList.add(theme === 'light' ? 'theme-light' : 'theme-dark')
}

function readPersistedPrefs(): PersistedShellPrefs {
  const defaults: PersistedShellPrefs = {
    theme: 'dark',
    leftSidebarOpen: true,
    leftSidebarWidth: LEFT_SIDEBAR_DEFAULT_WIDTH,
    rightPanelWidth: RIGHT_PANEL_DEFAULT_WIDTH,
    boardStages: false,
    boardCollaboration: false,
    boardD5D: false
  }
  if (typeof window === 'undefined' || !window.localStorage) {
    return defaults
  }
  try {
    const raw = window.localStorage.getItem(UI_SHELL_STORAGE_KEY)
    if (!raw) return defaults
    const parsed = JSON.parse(raw) as Partial<PersistedShellPrefs>
    return {
      theme: parsed.theme === 'light' ? 'light' : 'dark',
      leftSidebarOpen:
        typeof parsed.leftSidebarOpen === 'boolean' ? parsed.leftSidebarOpen : true,
      leftSidebarWidth:
        typeof parsed.leftSidebarWidth === 'number'
          ? clampLeftSidebarWidth(parsed.leftSidebarWidth)
          : LEFT_SIDEBAR_DEFAULT_WIDTH,
      rightPanelWidth:
        typeof parsed.rightPanelWidth === 'number'
          ? clampRightPanelWidth(parsed.rightPanelWidth)
          : RIGHT_PANEL_DEFAULT_WIDTH,
      boardStages: parsed.boardStages === true,
      boardCollaboration: parsed.boardCollaboration === true,
      boardD5D: parsed.boardD5D === true
    }
  } catch {
    return defaults
  }
}

function writePersistedPrefs(prefs: PersistedShellPrefs): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  try {
    window.localStorage.setItem(UI_SHELL_STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    // Ignore storage quota / sandbox errors
  }
}

export interface UiShellState {
  theme: ThemeMode
  mainView: MainWorkspaceView
  leftSidebarOpen: boolean
  leftSidebarWidth: number
  rightPanelOpen: boolean
  rightPanelTab: InspectorTab
  groupInspector: GroupInspectorTarget | null
  rightPanelWidth: number
  rightPanelExpanded: boolean
  needsYouOpen: boolean
  activeCreateModal: CreateModalKind
  isResizingSplit: boolean
  agentMenuOpen: boolean
  /** 顶栏面包屑下拉菜单是否展开：右栏浏览器铺满主区时，菜单会被原生视图盖住，需借它屏蔽原生视图 */
  shellMenuOpen: boolean
  assetLibraryProjectFilter: string
  memberChat: MemberChatTarget | null
  chatFocusMessage: ChatFocusMessageTarget | null
  assetFocus: AssetFocusTarget | null
  projectBoardTab: ProjectBoardTab
  boardStages: boolean
  boardCollaboration: boolean
  boardD5D: boolean

  setTheme: (theme: ThemeMode) => void
  toggleTheme: () => void
  setMainView: (view: MainWorkspaceView) => void
  setProjectBoardTab: (tab: ProjectBoardTab) => void
  /** 打开项目看板并停在指定页签；不传则沿用上次的页签 */
  openProjectBoard: (tab?: ProjectBoardTab) => void
  setLeftSidebarOpen: (open: boolean) => void
  toggleLeftSidebar: () => void
  setLeftSidebarWidth: (width: number) => void
  openRightPanel: (tab: InspectorTab) => void
  openGroupInspector: (projectId: string, memberId?: string) => void
  openMemberInspector: (
    projectId: string,
    memberId: string,
    options?: MemberInspectorOptions
  ) => void
  openGroupCreateAgent: (projectId: string) => void
  backToGroupInfo: () => void
  setGroupInspectorScrollTop: (scrollTop: number) => void
  closeRightPanel: () => void
  toggleRightPanel: () => void
  setRightPanelWidth: (width: number) => void
  setRightPanelExpanded: (expanded: boolean) => void
  toggleRightPanelExpanded: () => void
  setNeedsYouOpen: (open: boolean) => void
  toggleNeedsYouOpen: () => void
  openCreateModal: (kind: CreateModalKind) => void
  setResizingSplit: (resizing: boolean) => void
  setAgentMenuOpen: (open: boolean) => void
  setShellMenuOpen: (open: boolean) => void
  setAssetLibraryProjectFilter: (projectIdOrAll: string) => void
  openMemberChat: (target: MemberChatTarget) => void
  openChatMessage: (projectId: string, messageId: string) => void
  clearChatFocusMessage: () => void
  openAssetInLibrary: (projectId: string, assetId: string) => void
  clearAssetFocus: () => void
  closeMemberFollowUp: () => void
  clearMemberChat: () => void
  setBoardStages: (enabled: boolean) => void
  setBoardCollaboration: (enabled: boolean) => void
  setBoardD5D: (enabled: boolean) => void
  resetForTests: () => void
}

const initialPrefs = readPersistedPrefs()
applyDocumentTheme(initialPrefs.theme)

export const useUiShellStore = create<UiShellState>((set, get) => {
  const persistCurrent = (overrides?: Partial<PersistedShellPrefs>) => {
    const s = get()
    writePersistedPrefs({
      theme: overrides?.theme ?? s.theme,
      leftSidebarOpen: overrides?.leftSidebarOpen ?? s.leftSidebarOpen,
      leftSidebarWidth: overrides?.leftSidebarWidth ?? s.leftSidebarWidth,
      rightPanelWidth: overrides?.rightPanelWidth ?? s.rightPanelWidth,
      boardStages: overrides?.boardStages ?? s.boardStages,
      boardCollaboration: overrides?.boardCollaboration ?? s.boardCollaboration,
      boardD5D: overrides?.boardD5D ?? s.boardD5D
    })
  }

  return {
    theme: initialPrefs.theme,
    mainView: 'project-team',
    leftSidebarOpen: initialPrefs.leftSidebarOpen,
    leftSidebarWidth: initialPrefs.leftSidebarWidth,
    rightPanelOpen: false,
    rightPanelTab: 'assets',
    groupInspector: null,
    rightPanelWidth: initialPrefs.rightPanelWidth,
    rightPanelExpanded: false,
    needsYouOpen: false,
    activeCreateModal: null,
    isResizingSplit: false,
    agentMenuOpen: false,
    shellMenuOpen: false,
    assetLibraryProjectFilter: 'all',
    memberChat: null,
    chatFocusMessage: null,
    assetFocus: null,
    projectBoardTab: 'board',
    boardStages: initialPrefs.boardStages,
    boardCollaboration: initialPrefs.boardCollaboration,
    boardD5D: initialPrefs.boardD5D,

    setTheme: (theme) => {
      applyDocumentTheme(theme)
      set({ theme })
      persistCurrent({ theme })
    },

    toggleTheme: () => {
      const next: ThemeMode = get().theme === 'dark' ? 'light' : 'dark'
      get().setTheme(next)
    },

    setMainView: (view) =>
      set({
        mainView: resolveMainView(view),
        memberChat: null,
        needsYouOpen: false,
        // Exit full-view side pane if user explicitly switches main canvas view
        rightPanelExpanded: false
      }),

    setProjectBoardTab: (tab) => set({ projectBoardTab: tab }),

    openProjectBoard: (tab) => {
      get().setMainView('project-board')
      if (tab) set({ projectBoardTab: tab })
    },

    setLeftSidebarOpen: (open) => {
      set({ leftSidebarOpen: open })
      persistCurrent({ leftSidebarOpen: open })
    },

    toggleLeftSidebar: () => {
      const next = !get().leftSidebarOpen
      get().setLeftSidebarOpen(next)
    },

    setLeftSidebarWidth: (width) => {
      const clamped = clampLeftSidebarWidth(width)
      set({ leftSidebarWidth: clamped })
      persistCurrent({ leftSidebarWidth: clamped })
    },

    openRightPanel: (tab) => {
      const currentWidth = get().rightPanelWidth
      const needsWider =
        (tab === 'browser' || tab === 'blueprint') && currentWidth < RIGHT_PANEL_WIDE_MIN_WIDTH
      const nextWidth = needsWider ? RIGHT_PANEL_WIDE_DEFAULT_WIDTH : currentWidth
      set({
        rightPanelOpen: true,
        rightPanelTab: tab,
        rightPanelWidth: nextWidth
      })
      if (needsWider) {
        persistCurrent({ rightPanelWidth: nextWidth })
      }
    },

    openGroupInspector: (projectId, memberId) => {
      if (memberId) {
        get().openMemberInspector(projectId, memberId)
        return
      }
      set({
        rightPanelOpen: true,
        rightPanelTab: 'group',
        rightPanelExpanded: false,
        groupInspector: {
          projectId,
          memberId: null,
          view: 'group',
          section: null,
          returnToGroup: true,
          groupListScrollTop: 0
        }
      })
    },

    openMemberInspector: (projectId, memberId, options) => {
      if (!projectId || !memberId) return
      const current = get().groupInspector
      const sameProject = current?.projectId === projectId
      const nextReturnToGroup =
        options?.returnToGroup ??
        (sameProject && current?.memberId ? current.returnToGroup : undefined) ??
        true
      set({
        rightPanelOpen: true,
        rightPanelTab: 'group',
        groupInspector: {
          projectId,
          memberId,
          view: 'group',
          section: options?.section ?? (sameProject && current?.memberId === memberId ? current.section : null) ?? null,
          returnToGroup: nextReturnToGroup,
          groupListScrollTop: sameProject ? current?.groupListScrollTop ?? 0 : 0
        }
      })
    },

    openGroupCreateAgent: (projectId) => {
      if (!projectId) return
      const current = get().groupInspector
      const sameProject = current?.projectId === projectId
      set({
        rightPanelOpen: true,
        rightPanelTab: 'group',
        groupInspector: {
          projectId,
          memberId: null,
          view: 'create',
          section: null,
          returnToGroup: true,
          groupListScrollTop: sameProject ? current?.groupListScrollTop ?? 0 : 0
        }
      })
    },

    backToGroupInfo: () => {
      const current = get().groupInspector
      if (!current) return
      set({
        rightPanelOpen: true,
        rightPanelTab: 'group',
        groupInspector: {
          projectId: current.projectId,
          memberId: null,
          view: 'group',
          section: null,
          returnToGroup: true,
          groupListScrollTop: current.groupListScrollTop ?? 0
        }
      })
    },

    setGroupInspectorScrollTop: (scrollTop) =>
      set((s) => {
        if (!s.groupInspector || s.groupInspector.groupListScrollTop === scrollTop) return s
        return {
          groupInspector: { ...s.groupInspector, groupListScrollTop: scrollTop }
        }
      }),

    closeRightPanel: () =>
      set({
        rightPanelOpen: false,
        rightPanelExpanded: false
      }),

    toggleRightPanel: () => {
      if (get().rightPanelOpen) {
        get().closeRightPanel()
      } else {
        get().openRightPanel(get().rightPanelTab)
      }
    },

    setRightPanelWidth: (width) => {
      const clamped = clampRightPanelWidth(width)
      set({ rightPanelWidth: clamped })
      persistCurrent({ rightPanelWidth: clamped })
    },

    setRightPanelExpanded: (expanded) => set({ rightPanelExpanded: expanded }),

    toggleRightPanelExpanded: () =>
      set((s) => ({
        rightPanelOpen: true,
        rightPanelExpanded: !s.rightPanelExpanded
      })),

    setNeedsYouOpen: (open) => set({ needsYouOpen: open }),

    toggleNeedsYouOpen: () => set((s) => ({ needsYouOpen: !s.needsYouOpen })),

    openCreateModal: (kind) => set({ activeCreateModal: kind }),

    setResizingSplit: (resizing) => set({ isResizingSplit: resizing }),

    setAgentMenuOpen: (open) => set({ agentMenuOpen: open }),

    setShellMenuOpen: (open) => set({ shellMenuOpen: open }),

    setAssetLibraryProjectFilter: (projectIdOrAll) =>
      set({ assetLibraryProjectFilter: projectIdOrAll }),

    openMemberChat: (target) => {
      useConversationQuoteStore
        .getState()
        .clear(directConversationId(target.projectId, target.memberId))
      set({
        mainView: 'project-team',
        needsYouOpen: false,
        rightPanelExpanded: false,
        memberChat: { ...target }
      })
    },

    openChatMessage: (projectId, messageId) => {
      if (!projectId || !messageId) return
      set({
        mainView: 'project-team',
        memberChat: null,
        needsYouOpen: false,
        rightPanelExpanded: false,
        chatFocusMessage: { projectId, messageId, nonce: Date.now() }
      })
    },

    clearChatFocusMessage: () => set({ chatFocusMessage: null }),

    openAssetInLibrary: (projectId, assetId) => {
      if (!projectId || !assetId) return
      set({
        assetLibraryProjectFilter: projectId,
        mainView: 'asset-library',
        memberChat: null,
        needsYouOpen: false,
        rightPanelExpanded: false,
        assetFocus: { projectId, assetId, nonce: Date.now() }
      })
    },

    clearAssetFocus: () => set({ assetFocus: null }),

    closeMemberFollowUp: () =>
      set({
        mainView: 'project-team',
        memberChat: null,
        needsYouOpen: false,
        rightPanelExpanded: false
      }),

    clearMemberChat: () => set({ memberChat: null }),

    setBoardStages: (enabled) => {
      set({ boardStages: enabled })
      persistCurrent({ boardStages: enabled })
    },

    setBoardCollaboration: (enabled) => {
      set({ boardCollaboration: enabled })
      persistCurrent({ boardCollaboration: enabled })
    },

    setBoardD5D: (enabled) => {
      set({ boardD5D: enabled })
      persistCurrent({ boardD5D: enabled })
    },

    resetForTests: () => {
      applyDocumentTheme('dark')
      set({
        theme: 'dark',
        mainView: 'project-team',
        leftSidebarOpen: true,
        leftSidebarWidth: LEFT_SIDEBAR_DEFAULT_WIDTH,
        rightPanelOpen: false,
        rightPanelTab: 'assets',
        groupInspector: null,
        rightPanelWidth: RIGHT_PANEL_DEFAULT_WIDTH,
        rightPanelExpanded: false,
        needsYouOpen: false,
        activeCreateModal: null,
        isResizingSplit: false,
        agentMenuOpen: false,
        shellMenuOpen: false,
        assetLibraryProjectFilter: 'all',
        memberChat: null,
        chatFocusMessage: null,
        assetFocus: null,
        projectBoardTab: 'board',
        boardStages: false,
        boardCollaboration: false,
        boardD5D: false
      })
    }
  }
})

/** 聊天头像、@、列表行等外部入口统一调用的成员资料右栏 action。 */
export function openMemberInspector(
  projectId: string,
  memberId: string,
  options?: MemberInspectorOptions
): void {
  useUiShellStore.getState().openMemberInspector(projectId, memberId, options)
}
