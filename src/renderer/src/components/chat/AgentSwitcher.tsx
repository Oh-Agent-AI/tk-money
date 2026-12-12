import { useEffect, useMemo, useRef, useState } from 'react'
import { Bot, ChevronDown } from 'lucide-react'
import type { RuntimeProviderId } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import {
  bindingScopeBadge,
  buildRuntimeOptions,
  findCoordinatorBinding,
  formatSwitcherLabel,
  type AgentRuntimeOption
} from './agent-switcher-helpers'
import { useCoordinatorBindingActions } from './useCoordinatorBinding'
import { AgentSwitcherMenu } from './AgentSwitcherMenu'

/**
 * 对话页的总控 Agent 切换器：触发按钮显示「总控：Agent · 模型」+ 来源标记，
 * 弹出面板切换的是**当前项目**实际生效的运行时与模型（不动全局默认），对下一条消息生效。
 */
export function AgentSwitcher() {
  const runtimes = useAdeStore((s) => s.runtimes)
  const runtimeBindings = useAdeStore((s) => s.runtimeBindings)
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const detectingRuntimes = useAdeStore((s) => s.detectingRuntimes)
  const detectRuntimes = useAdeStore((s) => s.detectRuntimes)
  const setPrimaryView = useAdeStore((s) => s.setPrimaryView)
  const openSettings = useAdeStore((s) => s.openSettings)

  const [open, setOpen] = useState(false)
  const [savedNote, setSavedNote] = useState<string | null>(null)
  const [modelDraft, setModelDraft] = useState('')

  const rootRef = useRef<HTMLDivElement | null>(null)
  // 每次打开面板最多自动探测一次，避免探测失败后无限重试（同设置页的做法）
  const detectAttemptedRef = useRef(false)

  const binding = useMemo(() => findCoordinatorBinding(runtimeBindings), [runtimeBindings])
  const options = useMemo(() => buildRuntimeOptions(runtimes), [runtimes])
  const runtimeInfoById = useMemo(
    () => new Map(runtimes.map((rt) => [rt.id, rt])),
    [runtimes]
  )
  const currentRuntimeId: RuntimeProviderId = binding?.runtimeId ?? 'local_builtin'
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

  // 面板打开时若还没有本机运行时列表，自动探测一次
  useEffect(() => {
    if (!open) {
      detectAttemptedRef.current = false
      return
    }
    if (detectAttemptedRef.current) return
    if (runtimes.length === 0 && !detectingRuntimes) {
      detectAttemptedRef.current = true
      void detectRuntimes()
    }
  }, [open, runtimes.length, detectingRuntimes, detectRuntimes])

  // 模型草稿跟随「当前生效的绑定」：打开面板或切换运行时后回填，输入过程中不覆盖
  useEffect(() => {
    setModelDraft(binding?.modelOverride ?? '')
  }, [open, binding?.runtimeId, binding?.modelOverride])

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

  // 运行时切换即时保存；模型名是各 CLI 私有的，跨 CLI 不继承，置回默认模型
  const handleSelectRuntime = (option: AgentRuntimeOption): void => {
    if (saving || !option.available || option.id === currentRuntimeId) return
    void save(option.id, '')
  }

  // 模型输入失焦 / 回车时保存；无变化不落盘
  const handleModelCommit = (): void => {
    if (saving || currentRuntimeId === 'local_builtin') return
    if (modelDraft.trim() === (binding?.modelOverride ?? '')) return
    void save(currentRuntimeId, modelDraft)
  }

  const handlePickSeedModel = (model: string): void => {
    if (saving || currentRuntimeId === 'local_builtin') return
    void save(currentRuntimeId, model)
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
    runtimeInfo: runtimeInfoById.get(currentRuntimeId) ?? null
  })

  return (
    <div
      ref={rootRef}
      className="relative shrink-0 flex items-center justify-end px-4 py-1 border-b border-slate-800/60 bg-slate-950/60"
    >
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        title="驱动本项目 Bot 的 Agent 和模型，只对本项目生效，切换对下一条消息生效"
        onClick={() => setOpen((v) => !v)}
        className="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 hover:border-slate-600 text-[11px] text-slate-300 flex items-center gap-1.5 transition-colors cursor-pointer"
      >
        <Bot className="w-3.5 h-3.5 text-slate-400 shrink-0" />
        <span className="max-w-[280px] truncate">{label}</span>
        <span
          className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full border shrink-0 ${scopeBadge.className}`}
        >
          {scopeBadge.label}
        </span>
        <ChevronDown
          className={`w-3 h-3 text-slate-500 shrink-0 transition-transform ${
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
          onRestoreGlobal={handleRestoreGlobal}
          modelDraft={modelDraft}
          onModelDraftChange={setModelDraft}
          onModelCommit={handleModelCommit}
          onSelectRuntime={handleSelectRuntime}
          onPickSeedModel={handlePickSeedModel}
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
