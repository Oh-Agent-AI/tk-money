import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, CircleAlert, Cpu, Loader2 } from 'lucide-react'
import type { RuntimeProviderId } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import {
  bindingScopeBadge,
  buildRuntimeOptions,
  findCoordinatorBinding,
  type AgentRuntimeOption
} from '@renderer/components/chat/agent-switcher-helpers'
import { useCoordinatorBindingActions } from '@renderer/components/chat/useCoordinatorBinding'
import { AgentModelField } from '@renderer/components/chat/AgentModelField'

/**
 * Bot 设置面板的「主 Agent」一节：运行时列表 + 模型 + 示例模型。
 * 交互与对话页切换器一致（复用同一套 helpers 与保存逻辑）：
 * 只写当前项目的自设绑定，显示来源标记，可恢复沿用全局默认。
 */
export function BotCoordinatorSection({ projectId }: { projectId: string }) {
  const runtimes = useAdeStore((s) => s.runtimes)
  const runtimeBindings = useAdeStore((s) => s.runtimeBindings)
  const detectingRuntimes = useAdeStore((s) => s.detectingRuntimes)
  const detectRuntimes = useAdeStore((s) => s.detectRuntimes)

  const [savedNote, setSavedNote] = useState<string | null>(null)
  const [modelDraft, setModelDraft] = useState('')
  // 每次挂载最多自动探测一次，避免探测失败后无限重试（同设置页的做法）
  const detectAttemptedRef = useRef(false)

  const binding = useMemo(() => findCoordinatorBinding(runtimeBindings), [runtimeBindings])
  const options = useMemo(() => buildRuntimeOptions(runtimes), [runtimes])
  const currentRuntimeId: RuntimeProviderId = binding?.runtimeId ?? 'local_builtin'
  const scopeBadge = bindingScopeBadge(binding?.scope ?? null)
  const isProjectScoped = binding?.scope === 'project'
  const isBuiltinSelected = currentRuntimeId === 'local_builtin'

  const flashSaved = (note: string): void => {
    setSavedNote(note)
    window.setTimeout(() => {
      setSavedNote((curr) => (curr === note ? null : curr))
    }, 2000)
  }
  const { saving, error, save, restoreGlobal } = useCoordinatorBindingActions(
    projectId,
    flashSaved
  )

  // 挂载时若还没有本机运行时列表，自动探测一次
  useEffect(() => {
    if (detectAttemptedRef.current) return
    if (runtimes.length === 0 && !detectingRuntimes) {
      detectAttemptedRef.current = true
      void detectRuntimes()
    }
  }, [runtimes.length, detectingRuntimes, detectRuntimes])

  // 模型草稿跟随当前生效的绑定；换运行时后回填为空（模型名跨 CLI 不继承）
  useEffect(() => {
    setModelDraft(binding?.modelOverride ?? '')
  }, [binding?.runtimeId, binding?.modelOverride])

  const handleSelectRuntime = (option: AgentRuntimeOption): void => {
    if (saving || !option.available || option.id === currentRuntimeId) return
    void save(option.id, '')
  }

  const handleModelCommit = (): void => {
    if (saving || isBuiltinSelected) return
    if (modelDraft.trim() === (binding?.modelOverride ?? '')) return
    void save(currentRuntimeId, modelDraft)
  }

  const handlePickSeedModel = (model: string): void => {
    if (saving || isBuiltinSelected) return
    void save(currentRuntimeId, model)
  }

  const handleRestoreGlobal = (): void => {
    if (saving || !isProjectScoped) return
    void restoreGlobal()
  }

  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900/40 p-3 space-y-2.5">
      <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
        <Cpu className="w-3.5 h-3.5 text-indigo-400" />
        主 Agent
        <span
          className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full border ${scopeBadge.className}`}
        >
          {scopeBadge.label}
        </span>
      </div>
      <p className="text-[10px] text-slate-500 leading-relaxed">
        驱动这个 Bot 的 Agent 与模型，只对本项目生效，对下一条消息生效；其它项目不受影响。
      </p>

      {/* 运行时列表 */}
      <div className="space-y-1">
        {options.map((option) => {
          const isSelected = option.id === currentRuntimeId
          return (
            <button
              key={option.id}
              type="button"
              aria-pressed={isSelected}
              disabled={saving || (!option.available && !isSelected)}
              title={option.available ? undefined : option.disabledReason}
              onClick={() => handleSelectRuntime(option)}
              className={`w-full rounded-lg border px-2.5 py-1.5 text-left flex items-center justify-between gap-2 transition-colors ${
                isSelected
                  ? 'border-indigo-500/50 bg-indigo-500/10'
                  : 'border-transparent hover:bg-slate-800/70'
              } ${
                option.available
                  ? 'cursor-pointer text-slate-300'
                  : 'cursor-not-allowed text-slate-500 opacity-70'
              }`}
            >
              <span className="flex items-center gap-1.5 text-xs font-medium min-w-0">
                <span
                  className={`w-3.5 h-3.5 shrink-0 flex items-center justify-center ${
                    isSelected ? 'text-indigo-300' : 'text-transparent'
                  }`}
                >
                  <Check className="w-3.5 h-3.5" />
                </span>
                <span className={isSelected ? 'text-indigo-200' : undefined}>{option.name}</span>
                {!option.isBuiltin && (
                  <span className="text-[10px] font-mono text-slate-500">
                    {option.version ?? '未检出版本'}
                  </span>
                )}
              </span>
              <span className="flex items-center gap-1 shrink-0">
                {option.badges.map((badge) => (
                  <span
                    key={badge.label}
                    className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full border ${badge.className}`}
                  >
                    {badge.label}
                  </span>
                ))}
              </span>
            </button>
          )
        })}
        {detectingRuntimes && (
          <div className="text-[11px] text-slate-400 flex items-center gap-1.5 px-1">
            <Loader2 className="w-3 h-3 animate-spin" />
            正在探测本机 CLI…
          </div>
        )}
      </div>

      {/* 来源与恢复全局 */}
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] text-slate-500">
          来源：{isProjectScoped ? '本项目自设' : '沿用全局默认'}
        </span>
        {isProjectScoped && (
          <button
            type="button"
            disabled={saving}
            onClick={handleRestoreGlobal}
            className="text-[11px] text-amber-300 hover:text-amber-200 underline decoration-dotted underline-offset-2 transition-colors cursor-pointer disabled:opacity-60"
          >
            恢复沿用全局默认
          </button>
        )}
      </div>

      {/* 模型一栏：内置规则没有 */}
      {!isBuiltinSelected && (
        <div className="pt-1.5 border-t border-slate-800/80">
          <AgentModelField
            inputId="bot-coordinator-model"
            currentRuntimeId={currentRuntimeId}
            modelDraft={modelDraft}
            saving={saving}
            onModelDraftChange={setModelDraft}
            onModelCommit={handleModelCommit}
            onPickSeedModel={handlePickSeedModel}
          />
        </div>
      )}

      {/* 面板内反馈 */}
      {savedNote && (
        <div className="text-[11px] text-emerald-300 flex items-start gap-1.5">
          <Check className="w-3.5 h-3.5 shrink-0 mt-px" />
          <span className="min-w-0 break-words">{savedNote}</span>
        </div>
      )}
      {error && (
        <div className="text-[11px] text-rose-300 flex items-start gap-1.5">
          <CircleAlert className="w-3.5 h-3.5 shrink-0 mt-px" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}
    </section>
  )
}
