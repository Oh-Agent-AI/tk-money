import { Check, CircleAlert, Cpu, Loader2 } from 'lucide-react'
import type { RuntimeProviderId } from '@shared/contracts'
import type { AgentRuntimeOption, RuntimeBadge } from './agent-switcher-helpers'
import { AgentModelField } from './AgentModelField'

export interface AgentSwitcherMenuProps {
  options: AgentRuntimeOption[]
  /** 当前生效（面板内选中）的运行时；内置规则没有模型一栏 */
  currentRuntimeId: RuntimeProviderId
  /** 当前生效绑定的来源：本项目自设 / 沿用全局；没有绑定时视作沿用全局 */
  scopeBadge: RuntimeBadge
  /** 当前生效绑定是不是本项目自设（决定是否显示「恢复沿用全局默认」） */
  isProjectScoped: boolean
  /** 仅当来源是本项目自设时出现，点击恢复沿用全局默认 */
  onRestoreGlobal: () => void
  modelDraft: string
  onModelDraftChange: (value: string) => void
  /** 模型输入失焦 / 回车时保存 */
  onModelCommit: () => void
  onSelectRuntime: (option: AgentRuntimeOption) => void
  onPickSeedModel: (model: string) => void
  /** 打开右栏的 Bot 设置面板（介绍 + 主 Agent 配置） */
  onOpenBotSettings: () => void
  /** 打开设置并停在「执行引擎」页签：改的是所有项目的全局默认 */
  onOpenGlobalEngines: () => void
  saving: boolean
  detecting: boolean
  error: string | null
  /** 面板内的成功反馈（切换 / 恢复全局成功后的简短提示） */
  savedNote: string | null
}

/** 「总控 Agent」弹出面板：运行时列表 + 模型一栏 + 来源标记 + Bot 设置入口 */
export function AgentSwitcherMenu({
  options,
  currentRuntimeId,
  scopeBadge,
  isProjectScoped,
  onRestoreGlobal,
  modelDraft,
  onModelDraftChange,
  onModelCommit,
  onSelectRuntime,
  onPickSeedModel,
  onOpenBotSettings,
  onOpenGlobalEngines,
  saving,
  detecting,
  error,
  savedNote
}: AgentSwitcherMenuProps) {
  const isBuiltinSelected = currentRuntimeId === 'local_builtin'

  return (
    <div
      role="listbox"
      aria-label="总控 Agent 切换"
      className={`absolute right-0 top-full mt-1.5 z-30 w-[320px] rounded-xl border border-slate-700 bg-slate-900 shadow-xl p-3 space-y-2.5 ${
        saving ? 'pointer-events-none opacity-60' : ''
      }`}
    >
      {/* 标题与说明 */}
      <div className="space-y-0.5">
        <div className="text-xs font-semibold text-slate-100 flex items-center gap-1.5">
          <Cpu className="w-3.5 h-3.5 text-indigo-400" />
          总控 Agent
          <span
            className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full border ${scopeBadge.className}`}
            title={
              isProjectScoped
                ? '这份绑定是本项目自己设置的，不影响其他项目'
                : '本项目没有单独设置，沿用设置 → 执行引擎里的全局默认'
            }
          >
            {scopeBadge.label}
          </span>
        </div>
        <p className="text-[11px] text-slate-400 leading-relaxed">
          决定由谁来理解你的话、制定计划。只对本项目生效，对下一条消息生效。
        </p>
      </div>

      {/* 运行时列表：内置规则 + 本机探测到的推理类 CLI */}
      <div className="space-y-1">
        {options.map((option) => {
          const isSelected = option.id === currentRuntimeId
          return (
            <button
              key={option.id}
              type="button"
              role="option"
              aria-selected={isSelected}
              disabled={saving || (!option.available && !isSelected)}
              title={option.available ? undefined : option.disabledReason}
              // 阻止输入框失焦抢先触发模型保存，运行时切换统一走点击保存
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onSelectRuntime(option)}
              className={`w-full rounded-lg border px-2.5 py-1.5 text-left flex items-start justify-between gap-2 transition-colors ${
                isSelected
                  ? 'border-indigo-500/50 bg-indigo-500/10'
                  : 'border-transparent hover:bg-slate-800/70'
              } ${
                option.available
                  ? 'cursor-pointer text-slate-300'
                  : 'cursor-not-allowed text-slate-500 opacity-70'
              }`}
            >
              <span className="min-w-0 space-y-0.5">
                <span className="flex items-center gap-1.5 text-xs font-medium">
                  <span
                    className={`w-3.5 h-3.5 shrink-0 flex items-center justify-center ${
                      isSelected ? 'text-indigo-300' : 'text-transparent'
                    }`}
                  >
                    <Check className="w-3.5 h-3.5" />
                  </span>
                  <span className={isSelected ? 'text-indigo-200' : undefined}>
                    {option.name}
                  </span>
                  {!option.isBuiltin && (
                    <span className="text-[10px] font-mono text-slate-500">
                      {option.version ?? '未检出版本'}
                    </span>
                  )}
                </span>
                {option.isBuiltin && (
                  <span className="block text-[10px] text-slate-500 pl-5">
                    {option.subtitle}
                  </span>
                )}
              </span>
              <span className="flex items-center gap-1 shrink-0 pt-0.5">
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
        {detecting && (
          <div className="text-[11px] text-slate-400 flex items-center gap-1.5 px-1 pt-0.5">
            <Loader2 className="w-3 h-3 animate-spin" />
            正在探测本机 CLI…
          </div>
        )}
      </div>

      {/* 来源与恢复入口：本项目自设时可以一键回到沿用全局默认 */}
      {isProjectScoped && (
        <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-800/80">
          <span className="text-[10px] text-slate-500">来源：本项目自设</span>
          <button
            type="button"
            disabled={saving}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onRestoreGlobal}
            className="text-[11px] text-amber-300 hover:text-amber-200 underline decoration-dotted underline-offset-2 transition-colors cursor-pointer disabled:opacity-60"
          >
            恢复沿用全局默认
          </button>
        </div>
      )}

      {/* 模型一栏：内置规则没有；外部 CLI 可留空用默认模型 */}
      {!isBuiltinSelected && (
        <div className="pt-2 border-t border-slate-800/80">
          <AgentModelField
            inputId="agent-switcher-model"
            currentRuntimeId={currentRuntimeId}
            modelDraft={modelDraft}
            saving={saving}
            onModelDraftChange={onModelDraftChange}
            onModelCommit={onModelCommit}
            onPickSeedModel={onPickSeedModel}
          />
        </div>
      )}

      {/* 面板内反馈：成功提示 / 失败红色错误行，不静默 */}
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

      {/* 底部入口：Bot 设置面板 + 全局默认执行引擎 */}
      <div className="pt-1.5 border-t border-slate-800/80 flex items-center justify-between gap-2 flex-wrap">
        <button
          type="button"
          onClick={onOpenBotSettings}
          className="text-[11px] text-slate-400 hover:text-indigo-300 underline decoration-dotted underline-offset-2 transition-colors cursor-pointer"
        >
          Bot 介绍与 Agent 配置…
        </button>
        <button
          type="button"
          onClick={onOpenGlobalEngines}
          className="text-[11px] text-slate-400 hover:text-indigo-300 underline decoration-dotted underline-offset-2 transition-colors cursor-pointer"
        >
          全局默认执行引擎…
        </button>
      </div>
    </div>
  )
}
