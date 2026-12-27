import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, ReactNode } from 'react'
import { Check, ChevronDown, Cpu } from 'lucide-react'
import type { RuntimeProviderId } from '@shared/contracts'
import {
  filterSessionModelChoices,
  type RuntimeModelSource,
  type SessionModelChoice
} from './runtime-model-choices'

export interface SessionModelFieldProps {
  inputId: string
  currentRuntimeId: RuntimeProviderId
  modelDraft: string
  choices: readonly SessionModelChoice[]
  /** null = 还在读取运行时列表 */
  source: RuntimeModelSource | null
  loading?: boolean
  /** 宿主返回的探测失败原因；非空时在模型栏附近显示，不静默兜底 */
  error?: string | null
  hint?: ReactNode
  saving?: boolean
  /** 测试/SSR 用：初始就展开列表 */
  initialOpen?: boolean
  onModelDraftChange: (value: string) => void
  onModelCommit: () => void
  onPickSeedModel: (model: string) => void
}

/**
 * Agent 会话面板的模型栏：列表来自宿主 listRuntimeModels 的投影。
 * probed = 运行时实测列表；catalog = 静态目录兜底；自由输入始终保留；
 * 未选择时不会自动换成列表里的其它模型。
 */
export function SessionModelField({
  inputId,
  modelDraft,
  choices,
  source,
  loading = false,
  error = null,
  hint,
  saving = false,
  initialOpen = false,
  onModelDraftChange,
  onModelCommit,
  onPickSeedModel
}: SessionModelFieldProps) {
  const [open, setOpen] = useState(initialOpen)
  const [highlighted, setHighlighted] = useState(-1)
  const rootRef = useRef<HTMLDivElement | null>(null)

  const query = modelDraft.trim()
  const filtered = useMemo(() => filterSessionModelChoices(choices, query), [choices, query])
  const exactMatch = choices.some((choice) => choice.id === query)

  useEffect(() => {
    setHighlighted(-1)
  }, [query])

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
    if (model === (modelDraft.trim() || '')) return
    onPickSeedModel(model)
  }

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
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => pickModel(targetValue ?? modelId)}
      className={
        'w-full text-left px-2 py-1.5 rounded-md flex items-start gap-1.5 transition-colors cursor-pointer disabled:cursor-default ' +
        (selected
          ? 'bg-selected text-foreground font-medium'
          : active
            ? 'bg-hover text-foreground'
            : 'text-fg-subtle hover:bg-hover hover:text-foreground')
      }
    >
      <span
        className={
          'w-3.5 h-3.5 shrink-0 mt-0.5 flex items-center justify-center ' +
          (selected ? 'text-foreground' : 'text-transparent')
        }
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

  const countText = loading
    ? '正在读取运行时模型…'
    : source === 'probed'
      ? choices.length > 0
        ? choices.length + ' 个实测可选 · 留空用默认'
        : '运行时未返回模型 · 留空用默认'
      : choices.length > 0
        ? choices.length + ' 个可选 · 留空用默认'
        : '留空用默认模型'

  return (
    <div
      ref={rootRef}
      className="space-y-1.5"
      data-testid="session-model-field"
      data-model-source={source ?? 'loading'}
    >
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={inputId} className="text-[10px] text-fg-subtle">
          模型
        </label>
        <span data-testid="session-model-count" className="text-[10px] text-fg-muted">
          {countText}
        </span>
      </div>

      {error && (
        <p
          role="alert"
          data-testid="session-model-error"
          className="text-[10px] text-warning-fg leading-relaxed"
        >
          无法读取运行时模型列表：{error}
          {source === 'catalog' ? '（当前显示的是静态目录兜底列表）' : ''}
        </p>
      )}

      {loading && (
        <p data-testid="session-model-loading" className="text-[10px] text-fg-muted leading-relaxed">
          正在读取运行时模型列表…
        </p>
      )}

      <div className="relative">
        <Cpu className="w-3.5 h-3.5 text-fg-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          id={inputId}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={inputId + '-listbox'}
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
          <ChevronDown
            className={'w-3.5 h-3.5 transition-transform ' + (open ? 'rotate-180' : '')}
          />
        </button>
      </div>

      {open && (
        <div
          id={inputId + '-listbox'}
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
              className={
                'w-full text-left px-2 py-1.5 rounded-md flex items-center gap-1.5 text-xs transition-colors cursor-pointer ' +
                (!modelDraft.trim()
                  ? 'bg-selected text-foreground font-medium'
                  : 'text-fg-subtle hover:bg-hover hover:text-foreground')
              }
            >
              <span
                className={
                  'w-3.5 h-3.5 flex items-center justify-center ' +
                  (!modelDraft.trim() ? 'text-foreground' : 'text-transparent')
                }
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
              {loading
                ? '正在读取运行时模型列表…'
                : choices.length === 0
                  ? '该 Agent 暂时没有可用模型列表，直接输入模型名即可。'
                  : '没有匹配的模型，可直接按原样输入。'}
            </div>
          )}
        </div>
      )}

      <p className="text-[10px] text-fg-muted leading-relaxed">
        {hint ?? '留空用默认模型；也可以手填 provider/model。'}
      </p>
    </div>
  )
}
