import { readFileSync } from 'node:fs'
import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Project, RuntimeInfo } from '@shared/contracts'
import type {
  MemberProfileDetail,
  MemberSummary,
  ProjectMemberKind
} from '@shared/member-contracts'
import { MainCanvas } from '../../App'
import { LeftSidebar } from '../LeftSidebar'
import { RightPanel } from '../right-panel/RightPanel'
import { BotSettingsPanel } from '../bot/BotSettingsPanel'
import { ProjectGroupPanel } from '../board/ProjectGroupInfo'
import { PROJECT_BOARD_TABS } from '../../lib/workspace-views'
import { useAdeStore } from '../../store/useAdeStore'
import { useBotStore } from '../../store/useBotStore'
import { useTeamStore } from '../../store/useTeamStore'
import { useUiShellStore } from '../../store/useUiShellStore'
import { useMemberDirectoryStore } from '../../store/useMemberDirectoryStore'
import { MemberProfilePanel, MemberSaveBar } from './MemberProfilePanel'

const syncedStores = [
  useUiShellStore,
  useAdeStore,
  useMemberDirectoryStore,
  useTeamStore,
  useBotStore
] as const
const originalInitials = syncedStores.map((store) => ({ ...store.getInitialState() }))

function renderWithStores(element: ReactElement): string {
  for (const store of syncedStores) {
    Object.assign(store.getInitialState(), store.getState())
  }
  return renderToStaticMarkup(element)
}

function restoreInitials(): void {
  for (let i = 0; i < syncedStores.length; i += 1) {
    const initial = syncedStores[i]!.getInitialState() as unknown as Record<string, unknown>
    for (const key of Object.keys(initial)) {
      if (!(key in originalInitials[i]!)) delete initial[key]
    }
    Object.assign(initial, originalInitials[i])
  }
}

function makeCaps(kind: ProjectMemberKind) {
  if (kind === 'user') {
    return {
      canViewProfile: true,
      canEditProfile: false,
      canEditInstructions: false,
      canChangeRuntime: false,
      canStartDirectChat: false,
      canAssignTasks: false,
      canDeactivate: false,
      canManageAgents: true,
      canApprovePlans: true
    }
  }
  return {
    canViewProfile: true,
    canEditProfile: true,
    canEditInstructions: true,
    canChangeRuntime: true,
    canStartDirectChat: true,
    canAssignTasks: true,
    canDeactivate: kind === 'agent',
    canManageAgents: kind === 'manager',
    canApprovePlans: false
  }
}

function makeDetail(overrides: Partial<MemberProfileDetail> = {}): MemberProfileDetail {
  return {
    memberId: 'm-agent',
    projectId: 'p1',
    kind: 'agent',
    displayName: '阿策',
    role: 'research',
    status: 'active',
    presence: 'online',
    shortId: 'a102',
    tagline: '竞品调研',
    mentionLabel: '阿策',
    capabilities: makeCaps(overrides.kind ?? 'agent'),
    instructions: 'AGENT_A_INSTRUCTIONS_先列证据',
    runtimePreference: {
      runtimeId: 'cli_dsh',
      modelOverride: 'deepseek-chat',
      effort: null,
      endpointId: null
    },
    effectiveRuntimeSource: 'member',
    work: {
      currentTaskIds: ['task-1'],
      recentArtifactRefs: ['artifact:report-1'],
      continuity: 'evidence_only'
    },
    profileRevision: 3,
    ...overrides
  }
}

function makeRuntime(overrides: Partial<RuntimeInfo> = {}): RuntimeInfo {
  return {
    id: 'cli_dsh',
    label: 'DSH',
    category: 'brain',
    available: true,
    version: '0.9.0',
    resolvedPath: '/bin/dsh',
    supportsNativeVideo: false,
    supportsStructuredSchema: true,
    supportsMediaGen: false,
    supportsCancel: true,
    authStatus: 'ready',
    note: '',
    ...overrides
  }
}

const managerDetail = makeDetail({
  memberId: 'm-manager',
  kind: 'manager',
  displayName: '首席管家',
  role: 'coordinator',
  shortId: 'm001',
  tagline: '管家定位',
  instructions: 'MANAGER_INSTRUCTIONS_统筹经营',
  work: null
})

const agentBDetail = makeDetail({
  memberId: 'm-agent-b',
  displayName: '阿策B',
  instructions: 'AGENT_B_UNIQUE_INSTRUCTIONS'
})

const userDetail = makeDetail({
  memberId: 'm-user',
  kind: 'user',
  displayName: 'CEO',
  capabilities: makeCaps('user')
})

let savedAde: {
  selectedProjectId: string | null
  runtimes: RuntimeInfo[]
  tasks: unknown
  projects: Project[]
}
let savedWindow: unknown

beforeEach(() => {
  savedAde = {
    selectedProjectId: useAdeStore.getState().selectedProjectId,
    runtimes: useAdeStore.getState().runtimes,
    tasks: useAdeStore.getState().tasks,
    projects: useAdeStore.getState().projects
  }
  savedWindow = (globalThis as { window?: unknown }).window

  useUiShellStore.getState().resetForTests()
  useMemberDirectoryStore.getState().resetForTests()
  useTeamStore.setState({
    projectId: 'p1',
    groupTitle: '测试项目群',
    members: [],
    messages: [],
    initialized: true,
    loading: false
  })

  const project = {
    id: 'p1',
    name: '测试项目',
    market: '美区',
    category: '玩具',
    projectDir: '/tmp/p1',
    productionBudgetConfirmed: false,
    budgetDailyUsd: 0
  } as unknown as Project

  useAdeStore.setState({
    selectedProjectId: 'p1',
    projects: [project],
    runtimes: [
      makeRuntime({ id: 'cli_dsh', available: true }),
      makeRuntime({ id: 'cli_codex', label: 'Codex', available: false, version: null })
    ],
    tasks: [
      {
        id: 'task-1',
        projectId: 'p1',
        title: '竞品拆解任务',
        status: 'running'
      }
    ] as never
  })

  ;(globalThis as { window?: unknown }).window = {
    localStorage: undefined,
    ade: {
      bot: { listMessages: async () => [], status: async () => null },
      team: { onChanged: () => () => {} }
    }
  }

  const details = [managerDetail, makeDetail(), agentBDetail, userDetail]
  useMemberDirectoryStore.setState({
    summariesByProject: {
      p1: details.map((d) => {
        const summary = { ...d } as Record<string, unknown>
        delete summary.instructions
        return summary as unknown as MemberSummary
      })
    }
  })
  for (const d of details) {
    useMemberDirectoryStore.getState().applyProfileDetail(d)
  }
})

afterEach(() => {
  useMemberDirectoryStore.getState().resetForTests()
  useUiShellStore.getState().resetForTests()
  useAdeStore.setState(savedAde as never)
  restoreInitials()
  if (savedWindow === undefined) {
    delete (globalThis as { window?: unknown }).window
  } else {
    ;(globalThis as { window?: unknown }).window = savedWindow
  }
})

describe('MemberProfilePanel 五段式与完整能力保留', () => {
  it('Manager / Agent / user 共用五段结构，Runtime 列表徽标、模型搜索、effort、模板与端点齐全', () => {
    const html = renderWithStores(
      createElement(MemberProfilePanel, { projectId: 'p1', memberId: 'm-agent' })
    )
    expect(html).toContain('data-member-id="m-agent"')
    expect(html).toContain('data-testid="member-section-identity"')
    expect(html).toContain('data-testid="member-section-profile"')
    expect(html).toContain('data-testid="member-section-runtime"')
    expect(html).toContain('data-testid="member-section-work"')
    expect(html).toContain('data-testid="member-section-capabilities"')
    expect(html).toContain('data-testid="member-save-bar"')

    expect(html).toContain('已安装')
    expect(html).toContain('未安装')
    expect(html).toContain('role="combobox"')
    expect(html).toContain('推理强度')
    expect(html).toContain('调研分析')
    expect(html).toContain('data-testid="member-endpoint-input"')
    expect(html).toContain('data-testid="member-restore-runtime-default"')
    expect(html).toContain('AGENT_A_INSTRUCTIONS_先列证据')
    expect(html).toContain('竞品拆解任务')
    expect(html).toContain('仅有历史证据，未续接会话（evidence_only）')
    expect(html).toContain('data-testid="member-assign-task-link"')
    expect(html).toContain('data-testid="member-deactivate-button"')
    expect(html).toContain('data-testid="member-chat-action"')
    expect(html).toContain('data-testid="member-session-associations"')
    expect(html).toContain('只读关联 Agent 会话')

    const managerHtml = renderWithStores(
      createElement(MemberProfilePanel, { projectId: 'p1', memberId: 'm-manager' })
    )
    expect(managerHtml).toContain('通用项目经理')
    expect(managerHtml).toContain('data-testid="member-manager-engine"')
    expect(managerHtml).toContain('data-testid="member-link-manager-policy"')
    expect(managerHtml).toContain('data-testid="member-link-project-directory-memory"')
    expect(managerHtml).toContain('data-testid="member-link-global-engine"')
    expect(managerHtml).toContain('data-testid="member-save-bar"')
    expect(managerHtml).not.toContain('data-testid="member-deactivate-button"')
    expect(managerHtml).not.toContain('data-testid="member-session-associations"')
  })

  it('保留停用规则：停用成员只读、禁发消息；user 不显示 Runtime 表单与保存栏', () => {
    useMemberDirectoryStore.getState().applyProfileDetail(
      makeDetail({
        memberId: 'm-inactive',
        status: 'inactive',
        presence: 'offline',
        capabilities: {
          ...makeCaps('agent'),
          canEditProfile: false,
          canEditInstructions: false,
          canChangeRuntime: false,
          canStartDirectChat: false,
          canAssignTasks: false,
          canDeactivate: false
        }
      })
    )
    const inactiveHtml = renderWithStores(
      createElement(MemberProfilePanel, { projectId: 'p1', memberId: 'm-inactive' })
    )
    expect(inactiveHtml).toContain('已停用')
    expect(inactiveHtml).not.toContain('data-testid="member-chat-action"')
    expect(inactiveHtml).toContain('disabled')
    expect(inactiveHtml).not.toContain('data-testid="member-deactivate-button"')

    const userHtml = renderWithStores(
      createElement(MemberProfilePanel, { projectId: 'p1', memberId: 'm-user' })
    )
    expect(userHtml).toContain('项目负责人不使用执行引擎偏好')
    expect(userHtml).not.toContain('data-testid="member-save-bar"')
    expect(userHtml).not.toContain('data-testid="member-chat-action"')
  })
})

describe('U16 · 项目群保持独立 mainView=project-team，不嵌回看板页签', () => {
  it('PROJECT_BOARD_TABS 不含工作群；项目群独立渲染且无看板页签栏；左栏入口进 project-team', () => {
    expect(PROJECT_BOARD_TABS.map((t) => t.id)).toEqual([
      'board',
      'delegations',
      'okr',
      'work-orders',
      'inbox',
      'settings'
    ])

    const sidebarHtml = renderWithStores(createElement(LeftSidebar))
    expect(sidebarHtml).toContain('data-testid="nav-project-group"')
    expect(sidebarHtml).toContain('项目聊天')
    expect(sidebarHtml).not.toContain('data-testid="nav-project-manager"')

    useUiShellStore.getState().setMainView('project-team')
    expect(useUiShellStore.getState().mainView).toBe('project-team')

    const teamHtml = renderWithStores(
      createElement(MainCanvas, { view: useUiShellStore.getState().mainView })
    )
    expect(teamHtml).toContain('data-testid="project-team-chat"')
    expect(teamHtml).not.toContain('aria-label="项目看板页签"')
    expect(teamHtml).not.toContain('data-testid="project-board-tab-work-orders"')

    useAdeStore.setState({ tasks: [] })
    const boardHtml = renderWithStores(
      createElement(MainCanvas, { view: 'project-board' })
    )
    expect(boardHtml).toContain('data-testid="project-board-tab-board"')
    expect(boardHtml).toContain('data-testid="project-board-tab-work-orders"')
  })
})

describe('U17 · 右栏群信息稳定、返回恢复滚动、切换成员不串草稿', () => {
  it('群信息滚动后进入资料再返回：group tab 始终存在且激活、滚动位置保留', () => {
    useUiShellStore.getState().openGroupInspector('p1')
    useUiShellStore.getState().setGroupInspectorScrollTop(460)

    const groupHtml = renderWithStores(createElement(RightPanel))
    expect(groupHtml).toContain('群信息')
    expect(groupHtml).toContain('data-testid="group-member-list"')

    useUiShellStore.getState().openMemberInspector('p1', 'm-agent', { returnToGroup: true })
    expect(useUiShellStore.getState().rightPanelTab).toBe('group')
    expect(useUiShellStore.getState().groupInspector?.memberId).toBe('m-agent')
    expect(useUiShellStore.getState().groupInspector?.groupListScrollTop).toBe(460)

    const profileHtml = renderWithStores(createElement(RightPanel))
    expect(profileHtml).toContain('data-testid="member-profile-panel"')
    expect(profileHtml).toContain('data-member-id="m-agent"')
    expect(profileHtml).toContain('data-testid="member-profile-back"')
    expect(profileHtml).toMatch(
      /<button[^>]*aria-current="page"[^>]*>[\s\S]*?群与成员<\/span><\/button>/
    )

    useUiShellStore.getState().backToGroupInfo()
    const backState = useUiShellStore.getState()
    expect(backState.rightPanelTab).toBe('group')
    expect(backState.groupInspector?.memberId).toBeNull()
    expect(backState.groupInspector?.groupListScrollTop).toBe(460)
    expect(renderWithStores(createElement(RightPanel))).toContain('data-testid="group-member-list"')
  })

  it('切换成员不串未保存草稿；旧 ProjectTeamChatPanel 入口 openGroupInspector(projectId, memberId) 也进入统一资料页', () => {
    useUiShellStore.getState().openGroupInspector('p1', 'm-agent')
    const aHtml = renderWithStores(createElement(RightPanel))
    expect(aHtml).toContain('data-member-id="m-agent"')
    expect(aHtml).toContain('AGENT_A_INSTRUCTIONS_先列证据')

    useUiShellStore.getState().openMemberInspector('p1', 'm-agent-b')
    const bHtml = renderWithStores(createElement(RightPanel))
    expect(bHtml).toContain('data-member-id="m-agent-b"')
    expect(bHtml).toContain('AGENT_B_UNIQUE_INSTRUCTIONS')
    expect(bHtml).not.toContain('AGENT_A_INSTRUCTIONS_先列证据')

    // 项目群「管家配置」旧入口 openRightPanel('bot') 变为深链接渲染同一面板
    useUiShellStore.getState().openRightPanel('bot')
    const botTabHtml = renderWithStores(createElement(RightPanel))
    expect(botTabHtml).toContain('data-testid="member-profile-panel"')
    expect(botTabHtml).toContain('data-member-id="m-manager"')
    expect(botTabHtml).toContain('群与成员')
    expect(botTabHtml).not.toContain('data-testid="project-directory-row"')
  })

  it('BotSettingsPanel 与直接传 target.memberId 的 ProjectGroupPanel 都复用 MemberProfilePanel', () => {
    const botHtml = renderWithStores(createElement(BotSettingsPanel))
    expect(botHtml).toContain('data-testid="member-profile-panel"')
    expect(botHtml).toContain('data-member-id="m-manager"')
    expect(botHtml).not.toContain('data-testid="project-directory-row"')

    const legacyTargetHtml = renderWithStores(
      createElement(ProjectGroupPanel, {
        projectId: 'p1',
        target: { memberId: 'm-agent-b' }
      })
    )
    expect(legacyTargetHtml).toContain('data-testid="member-profile-panel"')
    expect(legacyTargetHtml).toContain('AGENT_B_UNIQUE_INSTRUCTIONS')
  })
})

describe('U15 · MemberSaveBar 版本冲突反馈', () => {
  it('旧 expectedRevision 冲突时显示 role=alert、刷新最新资料按钮并禁止重复提交旧草稿', () => {
    const html = renderToStaticMarkup(
      createElement(MemberSaveBar, {
        dirty: true,
        saving: false,
        canEdit: true,
        error: '成员资料已被其他入口修改，请刷新最新资料后重试（版本冲突，未覆盖他人修改）',
        conflict: true,
        onSave: () => {},
        onReloadLatest: () => {}
      })
    )
    expect(html).toContain('role="alert"')
    expect(html).toContain('版本冲突')
    expect(html).toContain('data-testid="member-reload-latest"')
    expect(html).toMatch(/data-testid="member-save-button"[^>]*disabled/)
  })
})

describe('Batch4A 防退化守卫', () => {
  it('ProjectGroupInfo 无自有 setInterval 轮询、无 FormData 成员草稿二次读取、无跳转旧 bot 表单分支', () => {
    const source = readFileSync(
      new URL('../board/ProjectGroupInfo.tsx', import.meta.url),
      'utf8'
    )
    expect(source).not.toContain('setInterval')
    expect(source).not.toContain('new FormData(')
    expect(source).not.toContain("openRightPanel('bot')")
  })

  it('MemberProfileFields 无隐藏 displayName input，member 组件不自行读取 FormData', () => {
    const fieldsSource = readFileSync(
      new URL('./MemberProfileFields.tsx', import.meta.url),
      'utf8'
    )
    expect(fieldsSource).not.toContain('type="hidden"')
    expect(fieldsSource).not.toContain('FormData')
    const panelSource = readFileSync(
      new URL('./MemberProfilePanel.tsx', import.meta.url),
      'utf8'
    )
    expect(panelSource).not.toContain('new FormData(')
    expect(panelSource).toContain('saveMemberChanges')
    const helpersSource = readFileSync(
      new URL('./member-profile-helpers.ts', import.meta.url),
      'utf8'
    )
    expect(helpersSource).toContain('expectedRevision')
  })
})
