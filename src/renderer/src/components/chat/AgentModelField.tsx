import type { RuntimeProviderId } from '@shared/contracts'
import { getSeedModelSuggestions } from './agent-switcher-helpers'

/**
 * 「模型」一栏：输入框 + 示例模型点选。对话页切换面板与 Bot 设置面板的主 Agent
 * 共用这一块（交互与文案保持一致）：留空用默认模型，示例仅供点选、不校验。
 */
export function AgentModelField({
  inputId,
  currentRuntimeId,
  modelDraft,
  saving,
  onModelDraftChange,
  onModelCommit,
  onPickSeedModel
}: {
  inputId: string
  currentRuntimeId: RuntimeProviderId
  modelDraft: string
  saving: boolean
  onModelDraftChange: (value: string) => void
  onModelCommit: () => void
  onPickSeedModel: (model: string) => void
}) {
  const seedModels = getSeedModelSuggestions(currentRuntimeId)
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={inputId} className="text-[10px] text-slate-400">
          模型
        </label>
        <span className="text-[10px] text-slate-500">留空用默认模型</span>
      </div>
      <input
        id={inputId}
        type="text"
        value={modelDraft}
        disabled={saving}
        onChange={(e) => onModelDraftChange(e.target.value)}
        onBlur={onModelCommit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            onModelCommit()
          }
        }}
        placeholder="留空使用 CLI 默认模型"
        className="w-full rounded-lg bg-slate-950 border border-slate-800 focus:border-indigo-500 px-2.5 py-1.5 text-xs font-mono text-slate-100 placeholder:text-slate-600 focus:outline-none disabled:opacity-60"
      />
      {seedModels.length > 0 ? (
        <div className="space-y-1">
          <div className="flex flex-wrap gap-1">
            {seedModels.map((model) => (
              <button
                key={model}
                type="button"
                disabled={saving}
                // 阻止输入框失焦抢先触发模型保存，示例点选统一走点击保存
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onPickSeedModel(model)}
                className={`px-1.5 py-0.5 rounded border text-[10px] font-mono transition-colors cursor-pointer ${
                  modelDraft.trim() === model
                    ? 'bg-indigo-500/15 border-indigo-500/40 text-indigo-200'
                    : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-600'
                } disabled:cursor-default`}
              >
                {model}
              </button>
            ))}
          </div>
          <p className="text-[10px] text-slate-500 leading-relaxed">
            以上为常用示例，仅供点选；模型是否有效由 CLI 决定。
          </p>
        </div>
      ) : (
        <p className="text-[10px] text-slate-500 leading-relaxed">
          该 Agent 没有内置示例模型，留空即用它的默认模型。
        </p>
      )}
    </div>
  )
}
