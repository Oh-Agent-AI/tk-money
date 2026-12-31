import { useProbedModels } from '../agent-session/useProbedModels'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { Check, ChevronDown, Cpu } from 'lucide-react'
import type { RuntimeProviderId } from '@shared/contracts'
import { filterAgentModelChoices, getAgentModelChoices } from '@shared/agent-model-catalog'

/**
 * 「模型」一栏：可搜索的模型选择器 + 自由输入。
 * 对话页切换面板与 Bot 设置面板的主 Agent 共用这一块：
 * - 留空 = 交给 CLI 自己的默认模型（DSH 例外：宿主先试目录里的默认模型，它自己的默认路由要 API Key）；
 * - 优先读取引擎返回的模型，静态目录兜底，点选即明确指定；
 * - 目录里没有的模型仍可直接输入（原样传给 CLI --model）。
 */
export function AgentModelField({
  inputId,
  currentRuntimeId,
  modelDraft,
  saving,
  onModelDraftChange,
  onModelCommit,
  onPickSeedModel,
  hint
}: {
  inputId: string
  currentRuntimeId: RuntimeProviderId
  modelDraft: string
  saving: boolean
  onModelDraftChange: (value: string) => void
  onModelCommit: () => void
  onPickSeedModel: (model: string) => void
  /** 底部说明的自定义版本：调用方对「留空」的解释和内置文案不同时传（如会话选择器把留空当目录默认模型） */
  hint?: ReactNode
}) {
  const probed = useProbedModels(currentRuntimeId)
  const choices = probed ?? getAgentModelChoices(currentRuntimeId)
  const [open, setOpen] = useState(false)
  const [highlighted, setHighlighted] = useState(-1)
  const rootRef = useRef<HTMLDivElement | null>(null)

  const query = modelDraft.trim()
  const filtered = useMemo(() => filterAgentModelChoices(choices, query), [choices, query])
  const exactMatch = choices.some((choice) => choice.id === query)

  // 搜索词变化后旧的高亮行可能不存在了，重置到「无高亮」
  useEffect(() => {
    setHighlighted(-1)
  }, [query])

  // 点击外部关闭列表；输入框失焦本身仍走 onModelCommit 保存
  useEffect(() => {
    if (!open) return
    const handleMouseDown = (e: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', handleMouseDown)
    return () => document.removeEventListener('mousedown', handleMouseDown)
  }, [open])

  const commitDraft = (): void => {
    setOpen(false)
    onModelCommit()
  }

  const pickModel = (model: string): void => {
    setOpen(false)
    // 已经保存成同一个值就不重复落盘
    if (model === (modelDraft.trim() || '')) return
    onPickSeedModel(model)
  }

  // 键盘在「默认模型 + 目录项 + 自定义项」之间移动
  const optionCount = filtered.length
  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setOpen(true)
      setHighlighted((curr) => (optionCount === 0 ? -1 : (curr + 1) % optionCount))
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setOpen(true)
      setHighlighted((curr) =>
        optionCount === 0 ? -1 : (curr - 1 + optionCount) % optionCount
      )
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      if (open && highlighted >= 0 && filtered[highlighted]) {
        const target = filtered[highlighted]
        pickModel(target.doNotPassAsFlag ? '' : target.id)
      } else {
        commitDraft()
      }
      return
    }
    if (e.key === 'Escape') {
      setOpen(false)
    }
  }

  const showCustomRow = query.length > 0 && !exactMatch

  /** 一行模型：label 为主，id 与描述为辅 */
  const renderChoice = (
    modelId: string,
    label: string,
    description: string | undefined,
    selected: boolean,
    active: boolean,
    targetValue?: string
  ): ReactNode => (
    <button
      key={modelId}
      type="button"
      role="option"
      aria-selected={selected}
      disabled={saving}
      // 阻止输入框失焦抢先保存，点选统一走 onPickSeedModel
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => pickModel(targetValue ?? modelId)}
      className={`w-full text-left px-2 py-1.5 rounded-md flex items-start gap-1.5 transition-colors cursor-pointer disabled:cursor-default ${
        selected
          ? 'bg-selected text-foreground font-medium'
          : active
            ? 'bg-hover text-foreground'
            : 'text-fg-subtle hover:bg-hover hover:text-foreground'
      }`}
    >
      <span
        className={`w-3.5 h-3.5 shrink-0 mt-0.5 flex items-center justify-center ${
          selected ? 'text-foreground' : 'text-transparent'
        }`}
      >
        <Check className="w-3.5 h-3.5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="text-xs font-medium truncate">{label}</span>
          <span className="text-[10px] font-mono text-fg-muted truncate">{modelId}</span>
        </span>
        {description && (
          <span className="block text-[10px] text-fg-muted leading-relaxed">{description}</span>
        )}
      </span>
    </button>
  )

  return (
    <div ref={rootRef} className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={inputId} className="text-[10px] text-fg-subtle">
          模型
        </label>
        <span className="text-[10px] text-fg-muted">
          {choices.length > 0 ? `${choices.length} 个可选 · 留空用默认` : '留空用默认模型'}
        </span>
      </div>

      <div className="relative">
        <Cpu className="w-3.5 h-3.5 text-fg-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          id={inputId}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={`${inputId}-listbox`}
          aria-autocomplete="list"
          autoComplete="off"
          value={modelDraft}
          disabled={saving}
          onChange={(e) => {
            onModelDraftChange(e.target.value)
            setOpen(true)
          }}
          onFocus={() => setOpen(true)}
          onBlur={commitDraft}
          onKeyDown={handleKeyDown}
          placeholder={choices.length > 0 ? '搜索或输入模型，留空用默认' : '输入模型名，留空用默认'}
          className="w-full rounded-lg bg-input border border-border focus:border-border-hover pl-7 pr-7 py-1.5 text-xs font-mono text-foreground placeholder:text-fg-muted focus:outline-none disabled:opacity-60"
        />
        <button
          type="button"
          tabIndex={-1}
          disabled={saving}
          aria-label={open ? '收起模型列表' : '展开模型列表'}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setOpen((v) => !v)}
          className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded text-fg-muted hover:text-foreground cursor-pointer disabled:cursor-default"
        >
          <ChevronDown className={`w-3.5 h-3.5 transition-transform ${open ? 'rotate-180' : ''}`} />
        </button>
      </div>

      {open && (
        <div
          id={`${inputId}-listbox`}
          role="listbox"
          aria-label="可选模型"
          className="max-h-56 overflow-y-auto rounded-lg border border-border bg-popover p-1 space-y-0.5 shadow-lg"
        >
          {!query && (
            <button
              type="button"
              role="option"
              aria-selected={!modelDraft.trim()}
              disabled={saving}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pickModel('')}
              className={`w-full text-left px-2 py-1.5 rounded-md flex items-center gap-1.5 text-xs transition-colors cursor-pointer ${
                !modelDraft.trim()
                  ? 'bg-selected text-foreground font-medium'
                  : 'text-fg-subtle hover:bg-hover hover:text-foreground'
              }`}
            >
              <span
                className={`w-3.5 h-3.5 flex items-center justify-center ${
                  !modelDraft.trim() ? 'text-foreground' : 'text-transparent'
                }`}
              >
                <Check className="w-3.5 h-3.5" />
              </span>
              默认模型（留空）
            </button>
          )}

          {filtered.map((choice, index) =>
            renderChoice(
              choice.id,
              choice.label,
              choice.description,
              choice.id === query,
              index === highlighted,
              choice.doNotPassAsFlag ? '' : choice.id
            )
          )}

          {showCustomRow && (
            <button
              type="button"
              role="option"
              aria-selected={false}
              disabled={saving}
              onMouseDown={(e) => e.preventDefault()}
              onClick={commitDraft}
              className="w-full text-left px-2 py-1.5 rounded-md flex items-center gap-1.5 text-xs text-warning-fg hover:bg-hover transition-colors cursor-pointer"
            >
              <span className="w-3.5 h-3.5 shrink-0" />
              <span className="min-w-0">
                按原样使用 <span className="font-mono">{query}</span>
              </span>
            </button>
          )}

          {filtered.length === 0 && !showCustomRow && (
            <div className="px-2 py-2 text-[11px] text-fg-muted">
              {choices.length === 0
                ? '该 Agent 没有内置模型列表，直接输入模型名即可。'
                : '没有匹配的模型，可直接按原样输入。'}
            </div>
          )}
        </div>
      )}

      <p className="text-[10px] text-fg-muted leading-relaxed">
        {hint ?? (probed ? '模型列表由当前引擎提供，留空使用默认模型。' : undefined) ??
          (currentRuntimeId === 'cli_dsh_external'
            ? '外置 DSH 使用本机配置和登录；留空使用其实际默认模型，不读取内置 DSH 的密钥。'
            : currentRuntimeId === 'cli_dsh'
            ? `留空用默认模型「${choices.find((choice) => choice.isDefault)?.label ?? 'API Key 路由'}」（API Key 路由，可在密钥设置里配置 Base URL）；需要账号路由时选 deepseek-account/…，也可手填 provider/model。`
            : currentRuntimeId === 'cli_mcode'
              ? 'MiniMax Code 用 provider/model 写模型（如 minimax/M2）；留空使用它的默认模型。'
              : currentRuntimeId === 'cli_zcode'
                ? 'ZCode 的 headless 模式不接受模型参数；此处留空即可，模型请在 ZCode 内切换。'
                : choices.length > 0
                  ? '列表来自 Orca 的静态模型目录；点选后会把模型 id 原样传给该 CLI，是否有效由 CLI 决定。'
                  : '该 Agent 的模型由账号或 CLI 决定，可留空使用它的默认模型。')}
      </p>
    </div>
  )
}
