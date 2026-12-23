import type { ReactNode } from 'react'
import {
  Bot,
  Clapperboard,
  Globe,
  Maximize2,
  Minimize2,
  Package,
  PanelRightClose,
  Users
} from 'lucide-react'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useUiShellStore, type InspectorTab } from '@renderer/store/useUiShellStore'
import { BrowserWorkspaceView } from '@renderer/components/BrowserWorkspaceView'
import { ReplicationStudio } from '@renderer/components/ReplicationStudio'
import { BotSettingsPanel } from '@renderer/components/bot/BotSettingsPanel'
import { ProjectGroupPanel } from '@renderer/components/board/ProjectGroupInfo'
import { MemberProfilePanel } from '@renderer/components/member/MemberProfilePanel'
import { ProjectAssetsPanel } from './ProjectAssetsPanel'

export function GroupMemberInspector({ projectId }: { projectId: string }) {
  const groupInspector = useUiShellStore((s) => s.groupInspector)
  const openMemberInspector = useUiShellStore((s) => s.openMemberInspector)
  const openGroupCreateAgent = useUiShellStore((s) => s.openGroupCreateAgent)
  const backToGroupInfo = useUiShellStore((s) => s.backToGroupInfo)

  const current = groupInspector?.projectId === projectId ? groupInspector : null

  if (current?.memberId) {
    return (
      <MemberProfilePanel
        key={`${projectId}:${current.memberId}`}
        projectId={projectId}
        memberId={current.memberId}
        section={current.section ?? null}
        onBack={current.returnToGroup !== false ? backToGroupInfo : undefined}
      />
    )
  }

  return (
    <ProjectGroupPanel
      key={projectId}
      projectId={projectId}
      target={null}
      view={current?.view === 'create' ? 'create' : 'group'}
      onSelectMember={(memberId) =>
        openMemberInspector(projectId, memberId, { returnToGroup: true })
      }
      onCreateAgent={() => openGroupCreateAgent(projectId)}
      onBack={backToGroupInfo}
    />
  )
}

export interface RightPanelProps {
  nativeViewSuppressed?: boolean
  windowControls?: ReactNode
}

const BASE_TABS: { id: InspectorTab; label: string; icon: typeof Globe }[] = [
  { id: 'browser', label: '浏览器', icon: Globe },
  { id: 'assets', label: '选品与资产', icon: Package }
]

const GROUP_TAB: { id: InspectorTab; label: string; icon: typeof Globe } = {
  id: 'group', label: '群与成员', icon: Users
}

const BLUEPRINT_TAB: { id: InspectorTab; label: string; icon: typeof Globe } = {
  id: 'blueprint',
  label: '蓝图微调',
  icon: Clapperboard
}

export function RightPanel({
  nativeViewSuppressed = false,
  windowControls
}: RightPanelProps) {
  const rightPanelOpen = useUiShellStore((s) => s.rightPanelOpen)
  const rightPanelTab = useUiShellStore((s) => s.rightPanelTab)
  const rightPanelWidth = useUiShellStore((s) => s.rightPanelWidth)
  const rightPanelExpanded = useUiShellStore((s) => s.rightPanelExpanded)
  const openRightPanel = useUiShellStore((s) => s.openRightPanel)
  const toggleRightPanelExpanded = useUiShellStore((s) => s.toggleRightPanelExpanded)

  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const benchmarks = useAdeStore((s) => s.benchmarks)
  const settingsOpen = useAdeStore((s) => s.settingsOpen)
  const closeRightPanel = useAdeStore((s) => s.closeRightPanel)

  if (!rightPanelOpen) return null

  const tabs = [...BASE_TABS]
  if (selectedProjectId || rightPanelTab === 'group') tabs.push(GROUP_TAB)
  if (rightPanelTab === 'blueprint' || benchmarks.length > 0) tabs.push(BLUEPRINT_TAB)
  const activeTab = rightPanelTab === 'bot' ? 'group' : rightPanelTab

  return (
    <aside
      style={rightPanelExpanded ? undefined : { width: `${rightPanelWidth}px` }}
      className={`${
        rightPanelExpanded ? 'flex-1 w-full min-w-0' : 'max-w-[65vw] shrink-0'
      } h-full flex flex-col bg-background border-l border-border text-foreground select-none`}
    >
      {/* Top 38px Tab Bar */}
      <div className="h-[38px] border-b border-border bg-background px-2 flex items-center justify-between gap-1 shrink-0 app-drag">
        <nav
          aria-label="右栏工具切换"
          className="flex items-center gap-0.5 min-w-0 overflow-x-auto app-no-drag"
        >
          {tabs.map(({ id, label, icon: Icon }) => {
            const active = activeTab === id
            return (
              <button
                key={id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => {
                  if (id === 'group' && selectedProjectId) {
                    useUiShellStore.getState().openGroupInspector(selectedProjectId)
                  } else openRightPanel(id)
                }}
                className={`py-1 rounded-md text-xs font-medium flex items-center transition-colors cursor-pointer shrink-0 ${
                  tabs.length > 3 ? 'px-1.5 gap-1' : 'px-2 gap-1.5'
                } ${
                  active
                    ? 'bg-selected text-foreground'
                    : 'text-fg-subtle hover:text-foreground hover:bg-hover'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>{label}</span>
              </button>
            )
          })}
        </nav>

        <div className="flex items-center gap-1 shrink-0 app-no-drag">
          <button
            type="button"
            onClick={toggleRightPanelExpanded}
            title={rightPanelExpanded ? '还原副屏宽度' : '铺满主工作区'}
            aria-label={rightPanelExpanded ? '还原副屏宽度' : '铺满主工作区'}
            className="p-1.5 rounded-md text-fg-subtle hover:text-foreground hover:bg-hover transition-colors cursor-pointer"
          >
            {rightPanelExpanded ? (
              <Minimize2 className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <Maximize2 className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            onClick={closeRightPanel}
            title="收起右侧面板"
            aria-label="收起右侧面板"
            className="p-1.5 rounded-md text-fg-subtle hover:text-foreground hover:bg-hover transition-colors cursor-pointer"
          >
            <PanelRightClose className="w-3.5 h-3.5" aria-hidden="true" />
          </button>

          {windowControls}
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 min-h-0 flex flex-col">
        {rightPanelTab === 'assets' ? (
          <ProjectAssetsPanel />
        ) : rightPanelTab === 'bot' ? (
          <BotSettingsPanel />
        ) : rightPanelTab === 'group' ? (
          selectedProjectId
            ? <GroupMemberInspector projectId={selectedProjectId} />
            : <p className="p-4 text-xs text-fg-muted">请先选择项目</p>
        ) : rightPanelTab === 'blueprint' ? (
          <ReplicationStudio />
        ) : (
          <BrowserWorkspaceView nativeViewSuppressed={nativeViewSuppressed || settingsOpen} />
        )}
      </div>
    </aside>
  )
}
