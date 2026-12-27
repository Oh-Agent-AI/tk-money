import { useProbedModels } from '../agent-session/useProbedModels'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Bot, ChevronDown } from 'lucide-react'
import type { RuntimeProviderId } from '@shared/contracts'
import { getAgentEffortChoices } from '@shared/agent-model-catalog'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import {
  bindingScopeBadge,
  buildRuntimeOptions,
  findCoordinatorBinding,
  formatSwitcherLabel,
  isUsableAgentRuntime,
  type AgentRuntimeOption
} from './agent-switcher-helpers'
import { useCoordinatorBindingActions } from './useCoordinatorBinding'
import { AgentSwitcherMenu } from './AgentSwitcherMenu'

/** 运行时列表的保鲜期：超过就认为过期，面板打开时重新探测（只做 --version 类检查） */
const RUNTIME_LIST_STALE_MS = 60_000

/**
 * 对话页的总控 Agent 切换器：触发按钮显示「总控：Agent · 模型」+ 来源标记，
 * 弹出面板切换的是**当前项目**实际生效的运行时与模型（不动全局默认），对下一条消息生效。
 *
 * placement='bar'：窄条，贴在消息区上方（旧位置）；
 * placement='composer'：嵌进悬浮输入框底栏，面板向上展开。
 */
export function AgentSwitcher({ placement = 'bar' }: { placement?: 'bar' | 'composer' }) {
  const runtimes = useAdeStore((s) => s.runtimes)
  const runtimeBindings = useAdeStore((s) => s.runtimeBindings)
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const detectingRuntimes = useAdeStore((s) => s.detectingRuntimes)
  const runtimesDetectedAt = useAdeStore((s) => s.runtimesDetectedAt)
  const detectRuntimes = useAdeStore((s) => s.detectRuntimes)
  const setPrimaryView = useAdeStore((s) => s.setPrimaryView)
  const openSettings = useAdeStore((s) => s.openSettings)

  const [open, setOpen] = useState(false)
  const [savedNote, setSavedNote] = useState<string | null>(null)
  const [modelDraft, setModelDraft] = useState('')
  const [effortDraft, setEffortDraft] = useState('')

  const rootRef = useRef<HTMLDivElement | null>(null)
  // 每次打开面板最多自动探测一次，避免探测失败后无限重试（同设置页的做法）
  const detectAttemptedRef = useRef(false)

  // 同步菜单开关状态到 UI Shell Store，保证打开期间自动隐藏原生浏览器视图
  useEffect(() => {
    useUiShellStore.getState().setAgentMenuOpen(open)
    return () => {
      useUiShellStore.getState().setAgentMenuOpen(false)
    }
  }, [open])

  const binding = useMemo(() => findCoordinatorBinding(runtimeBindings), [runtimeBindings])
  const options = useMemo(() => buildRuntimeOptions(runtimes), [runtimes])
  const runtimeInfoById = useMemo(
    () => new Map(runtimes.map((rt) => [rt.id, rt])),
    [runtimes]
  )
  // 当前生效的运行时：没有绑定可用 Agent 时为 null（Bot 无法回复，界面要给出琥珀色提示）
  const hasAgent = binding !== null && isUsableAgentRuntime(binding.runtimeId)
  const currentRuntimeId: RuntimeProviderId | null = hasAgent ? binding.runtimeId : null
  const scopeBadge = bindingScopeBadge(binding?.scope ?? null)

  const flashSaved = (note: string): void => {
    setSavedNote(note)
    window.setTimeout(() => {
      setSavedNote((curr) => (curr === note ? null : curr))
    }, 2000)
  }
  // 保存 / 恢复全局共用同一套逻辑（见 Bot 设置面板），quiet 保存、面板内反馈
  const { saving, error, save, restoreGlobal } = useCoordinatorBindingActions(
    selectedProjectId,
    flashSaved
  )

  // 面板打开时刷新过期列表：没有列表、或上次探测超过一分钟都重新探测。
  // 探测只跑 --version 类检查（绝不触发真实模型调用），所以重探是廉价且安全的。
  useEffect(() => {
    if (!open) {
      detectAttemptedRef.current = false
      return
    }
    if (detectAttemptedRef.current || detectingRuntimes) return
    const isStale =
      runtimes.length === 0 ||
      runtimesDetectedAt === null ||
      Date.now() - runtimesDetectedAt > RUNTIME_LIST_STALE_MS
    if (isStale) {
      detectAttemptedRef.current = true
      void detectRuntimes()
    }
  }, [open, runtimes.length, runtimesDetectedAt, detectingRuntimes, detectRuntimes])

  // 模型/强度草稿跟随「当前生效的绑定」：打开面板或切换运行时后回填，输入过程中不覆盖
  useEffect(() => {
    setModelDraft(binding?.modelOverride ?? '')
    setEffortDraft(binding?.effort ?? '')
  }, [open, binding?.runtimeId, binding?.modelOverride, binding?.effort])

  // 当前运行时（+ 已选模型）可用的强度档位；模型换了上限可能变低，见 commitModel
  const probed = useProbedModels(open ? currentRuntimeId : null)
  const effortChoices = useMemo(
    () =>
      currentRuntimeId === null ? [] : getAgentEffortChoices(currentRuntimeId, modelDraft, probed),
    [currentRuntimeId, modelDraft, probed]
  )

  // 点击面板外部或按 Esc 关闭；卸载时移除监听
  useEffect(() => {
    if (!open) return
    const handleMouseDown = (e: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', handleMouseDown)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handleMouseDown)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [open])

  // 运行时切换即时保存；模型名和强度都是各 CLI 私有的，跨 CLI 不继承，置回默认
  const handleSelectRuntime = (option: AgentRuntimeOption): void => {
    if (saving || !option.available || option.id === currentRuntimeId) return
    void save(option.id, '', null)
  }

  /**
   * 保存模型时顺带校准强度：
   * 新模型不支持当前档位（如 Claude Haiku），就退回默认，避免把无效参数传给 CLI。
   */
  const commitModel = (model: string): void => {
    if (saving || currentRuntimeId === null) return
    const allowed = getAgentEffortChoices(currentRuntimeId, model, probed)
    const nextEffort = allowed.some((choice) => choice.id === effortDraft) ? effortDraft : ''
    void save(currentRuntimeId, model, nextEffort || null)
  }

  // 模型输入失焦 / 回车时保存；无变化不落盘；没选中 Agent 时没有模型一栏
  const handleModelCommit = (): void => {
    if (saving || currentRuntimeId === null) return
    if (modelDraft.trim() === (binding?.modelOverride ?? '')) return
    commitModel(modelDraft)
  }

  const handlePickSeedModel = (model: string): void => {
    if (saving || currentRuntimeId === null) return
    commitModel(model)
  }

  const handleEffortChange = (effort: string): void => {
    if (saving || currentRuntimeId === null) return
    if (effort === (binding?.effort ?? '')) return
    setEffortDraft(effort)
    void save(currentRuntimeId, modelDraft, effort || null)
  }

  const handleRestoreGlobal = (): void => {
    if (saving || binding?.scope !== 'project') return
    void restoreGlobal()
  }

  const handleOpenBotSettings = (): void => {
    setOpen(false)
    setPrimaryView('bot')
  }

  const handleOpenGlobalEngines = (): void => {
    setOpen(false)
    openSettings('engine')
  }

  const label = formatSwitcherLabel({
    binding: binding
      ? { runtimeId: binding.runtimeId, modelOverride: binding.modelOverride }
      : null,
    runtimeInfo: currentRuntimeId ? runtimeInfoById.get(currentRuntimeId) ?? null : null
  })

  return (
    <div
      ref={rootRef}
      className={
        placement === 'composer'
          ? 'relative flex items-center justify-start min-w-0'
          : 'relative shrink-0 flex items-center justify-end px-4 py-1 border-b border-border bg-background'
      }
    >
      <button
        type="button"
        data-testid="team-manager-engine-switcher"
        aria-haspopup="listbox"
        aria-expanded={open}
        title="驱动本项目 Bot 的 Agent 和模型，只对本项目生效，切换对下一条消息生效"
        onClick={() => setOpen((v) => !v)}
        className={
          placement === 'composer'
            ? 'px-2 py-1 rounded-lg bg-transparent hover:bg-hover border border-transparent hover:border-border text-[11px] text-fg-subtle hover:text-foreground flex items-center gap-1.5 transition-colors cursor-pointer min-w-0'
            : 'px-2.5 py-1 rounded-lg bg-surface hover:bg-hover border border-border hover:border-border-hover text-[11px] text-foreground flex items-center gap-1.5 transition-colors cursor-pointer'
        }
      >
        <Bot className="w-3.5 h-3.5 text-fg-muted shrink-0" />
        {/* 没选 Agent 时用琥珀色提醒：这个状态下 Bot 无法回复 */}
        <span className={`max-w-[260px] truncate ${hasAgent ? '' : 'text-warning-fg'}`}>
          {label}
        </span>
        <span
          className={`text-[10px] font-medium px-1.5 py-0.2 rounded-full border shrink-0 ${scopeBadge.className}`}
        >
          {scopeBadge.label}
        </span>
        <ChevronDown
          className={`w-3 h-3 text-fg-muted shrink-0 transition-transform ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {open && (
        <AgentSwitcherMenu
          options={options}
          currentRuntimeId={currentRuntimeId}
          scopeBadge={scopeBadge}
          isProjectScoped={binding?.scope === 'project'}
          menuPlacement={placement === 'composer' ? 'up' : 'down'}
          onRestoreGlobal={handleRestoreGlobal}
          modelDraft={modelDraft}
          onModelDraftChange={setModelDraft}
          onModelCommit={handleModelCommit}
          onSelectRuntime={handleSelectRuntime}
          onPickSeedModel={handlePickSeedModel}
          effortDraft={effortDraft}
          effortChoices={effortChoices}
          onEffortChange={handleEffortChange}
          onOpenBotSettings={handleOpenBotSettings}
          onOpenGlobalEngines={handleOpenGlobalEngines}
          saving={saving}
          detecting={detectingRuntimes}
          error={error}
          savedNote={savedNote}
        />
      )}
    </div>
  )
}
