import { Check, CircleAlert, Cpu, Loader2 } from 'lucide-react'
import type { RuntimeProviderId } from '@shared/contracts'
import type { AgentEffortChoice } from '@shared/agent-model-catalog'
import type { AgentRuntimeOption, RuntimeBadge } from './agent-switcher-helpers'
import { AgentModelField } from './AgentModelField'

export interface AgentSwitcherMenuProps {
  options: AgentRuntimeOption[]
  /** 当前生效（面板内选中）的运行时；没有绑定可用 Agent 时为 null，不显示模型一栏 */
  currentRuntimeId: RuntimeProviderId | null
  /** 当前生效绑定的来源：本项目自设 / 沿用全局；没有绑定时视作沿用全局 */
  scopeBadge: RuntimeBadge
  /** 当前生效绑定是不是本项目自设（决定是否显示「恢复沿用全局默认」） */
  isProjectScoped: boolean
  /** 面板展开方向：默认向下；嵌在输入框底部时向上 */
  menuPlacement?: 'up' | 'down'
  /** 仅当来源是本项目自设时出现，点击恢复沿用全局默认 */
  onRestoreGlobal: () => void
  modelDraft: string
  onModelDraftChange: (value: string) => void
  /** 模型输入失焦 / 回车时保存 */
  onModelCommit: () => void
  onSelectRuntime: (option: AgentRuntimeOption) => void
  onPickSeedModel: (model: string) => void
  /** 当前强度档位（'' = Agent 默认） */
  effortDraft: string
  /** 当前运行时/模型可选的强度档位；为空时不显示这一栏 */
  effortChoices: readonly AgentEffortChoice[]
  onEffortChange: (effort: string) => void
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
  menuPlacement = 'down',
  onRestoreGlobal,
  modelDraft,
  onModelDraftChange,
  onModelCommit,
  onSelectRuntime,
  onPickSeedModel,
  effortDraft,
  effortChoices,
  onEffortChange,
  onOpenBotSettings,
  onOpenGlobalEngines,
  saving,
  detecting,
  error,
  savedNote
}: AgentSwitcherMenuProps) {
  return (
    <div
      role="listbox"
      aria-label="总控 Agent 切换"
      className={`absolute z-30 w-[340px] rounded-xl border border-border bg-popover text-foreground shadow-xl p-3 space-y-2.5 ${
        menuPlacement === 'up' ? 'right-0 bottom-full mb-2' : 'right-0 top-full mt-1.5'
      } ${saving ? 'pointer-events-none opacity-60' : ''}`}
    >
      {/* 标题与说明 */}
      <div className="space-y-0.5">
        <div className="text-xs font-semibold text-foreground flex items-center gap-1.5">
          <Cpu className="w-3.5 h-3.5 text-fg-subtle" />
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
        <p className="text-[11px] text-fg-muted leading-relaxed">
          决定由谁来理解你的话、制定计划。只对本项目生效，对下一条消息生效。
        </p>
      </div>

      {/* 运行时列表：本机探测到的推理类 CLI */}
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
                  ? 'border-border-hover bg-selected text-foreground'
                  : 'border-transparent hover:bg-hover text-fg-subtle hover:text-foreground'
              } ${
                option.available
                  ? 'cursor-pointer'
                  : 'cursor-not-allowed text-fg-muted opacity-65'
              }`}
            >
              <span className="min-w-0 space-y-0.5">
                <span className="flex items-center gap-1.5 text-xs font-medium">
                  <span
                    className={`w-3.5 h-3.5 shrink-0 flex items-center justify-center ${
                      isSelected ? 'text-foreground' : 'text-transparent'
                    }`}
                  >
                    <Check className="w-3.5 h-3.5" />
                  </span>
                  {/* 名字不折行；空间不够时截断的是版本号 */}
                  <span className={`shrink-0 ${isSelected ? 'text-foreground' : ''}`}>
                    {option.name}
                  </span>
                  <span
                    className="min-w-0 truncate text-[10px] font-mono text-fg-muted"
                    title={option.version ?? undefined}
                  >
                    {option.version ?? '未检出版本'}
                  </span>
                </span>
              </span>
              <span className="flex items-center gap-1 shrink-0 pt-0.5">
                {option.badges.map((badge) => (
                  <span
                    key={badge.label}
                    title={badge.title}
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
          <div className="text-[11px] text-fg-muted flex items-center gap-1.5 px-1 pt-0.5">
            <Loader2 className="w-3 h-3 animate-spin" />
            正在探测本机 CLI…
          </div>
        )}
      </div>

      {/* 没选 Agent 时如实提示：Bot 无法回复，先装一个 Agent */}
      {currentRuntimeId === null && (
        <div className="rounded-lg border border-amber-500/35 bg-warning-surface px-2.5 py-1.5 text-[11px] text-warning-fg leading-relaxed">
          还没有选择 Agent，Bot 暂时无法回复。请选一个已安装的 Agent。
        </div>
      )}

      {/* 来源与恢复入口：本项目自设时可以一键回到沿用全局默认 */}
      {isProjectScoped && (
        <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-border">
          <span className="text-[10px] text-fg-muted">来源：本项目自设</span>
          <button
            type="button"
            disabled={saving}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onRestoreGlobal}
            className="text-[11px] text-warning-fg hover:underline decoration-dotted underline-offset-2 transition-colors cursor-pointer disabled:opacity-60"
          >
            恢复沿用全局默认
          </button>
        </div>
      )}

      {/* 模型 + 推理强度：选中 Agent 后才有；都留空=交给该 Agent 自己的默认 */}
      {currentRuntimeId !== null && (
        <div className="pt-2 border-t border-border space-y-2.5">
          <AgentModelField
            inputId="agent-switcher-model"
            currentRuntimeId={currentRuntimeId}
            modelDraft={modelDraft}
            saving={saving}
            onModelDraftChange={onModelDraftChange}
            onModelCommit={onModelCommit}
            onPickSeedModel={onPickSeedModel}
          />

          {effortChoices.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] text-fg-subtle">推理强度</span>
                <span className="text-[10px] text-fg-muted">留空用 Agent 默认</span>
              </div>
              <div className="flex flex-wrap gap-1">
                <button
                  type="button"
                  disabled={saving}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => onEffortChange('')}
                  className={`px-1.5 py-0.5 rounded-md border text-[10px] transition-colors cursor-pointer disabled:cursor-default ${
                    effortDraft === ''
                      ? 'bg-selected border-border-hover text-foreground font-medium'
                      : 'bg-surface border-border text-fg-subtle hover:text-foreground hover:border-border-hover'
                  }`}
                >
                  默认
                </button>
                {effortChoices.map((choice) => (
                  <button
                    key={choice.id}
                    type="button"
                    disabled={saving}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => onEffortChange(choice.id)}
                    className={`px-1.5 py-0.5 rounded-md border text-[10px] transition-colors cursor-pointer disabled:cursor-default ${
                      effortDraft === choice.id
                        ? 'bg-selected border-border-hover text-foreground font-medium'
                        : 'bg-surface border-border text-fg-subtle hover:text-foreground hover:border-border-hover'
                    }`}
                  >
                    {choice.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* 面板内反馈：成功提示 / 失败红色错误行，不静默 */}
      {savedNote && (
        <div className="text-[11px] text-success-fg flex items-start gap-1.5">
          <Check className="w-3.5 h-3.5 shrink-0 mt-px" />
          <span className="min-w-0 break-words">{savedNote}</span>
        </div>
      )}
      {error && (
        <div className="text-[11px] text-danger-fg flex items-start gap-1.5">
          <CircleAlert className="w-3.5 h-3.5 shrink-0 mt-px" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}

      {/* 底部入口：Bot 设置面板 + 全局默认执行引擎 */}
      <div className="pt-1.5 border-t border-border flex items-center justify-between gap-2 flex-wrap">
        <button
          type="button"
          onClick={onOpenBotSettings}
          className="text-[11px] text-fg-subtle hover:text-foreground underline decoration-dotted underline-offset-2 transition-colors cursor-pointer"
        >
          Bot 介绍与 Agent 配置…
        </button>
        <button
          type="button"
          onClick={onOpenGlobalEngines}
          className="text-[11px] text-fg-subtle hover:text-foreground underline decoration-dotted underline-offset-2 transition-colors cursor-pointer"
        >
          全局默认执行引擎…
        </button>
      </div>
    </div>
  )
}
