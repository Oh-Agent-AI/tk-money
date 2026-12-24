import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, Cpu } from 'lucide-react'
import type { RuntimeProviderId } from '@shared/contracts'
import type { RuntimeModelListView } from '@shared/runtime-models'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { SessionModelField } from './SessionModelField'
import {
  AGENT_SESSION_RUNTIME_OPTIONS,
  resolveSessionModel,
  sessionRuntimeLabel
} from './runtime-options'
import {
  catalogModelChoices,
  resolveRuntimeModelChoices,
  sessionModelHintFromChoices,
  sessionModelLabelFromChoices
} from './runtime-model-choices'

interface SessionRuntimePickerProps {
  runtimeId: RuntimeProviderId
  /** 留空 = 交给这个 Agent 自己的默认模型 */
  model: string
  onRuntimeChange: (runtimeId: RuntimeProviderId) => void
  onModelChange: (model: string) => void
  /** 已经打开的会话：引擎和模型在创建时就定下了，只能看 */
  locked?: boolean
}

/**
 * Agent 会话输入舱右下角的引擎与模型选择器。
 * 外观与项目 Bot 的 AgentSwitcher 一致（同一个输入舱、同一种胶囊、同样向上弹出），
 * 选的是「新会话由谁来回答」，不写项目的 Bot 绑定。
 */
export function SessionRuntimePicker({
  runtimeId,
  model,
  onRuntimeChange,
  onModelChange,
  locked = false
}: SessionRuntimePickerProps) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const setShellMenuOpen = useUiShellStore((s) => s.setShellMenuOpen)

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false)
      }
    }
    document.addEventListener('pointerdown', handlePointerDown)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [open])

  // 菜单展开期间屏蔽右栏的原生浏览器视图，否则窄栏时它会把菜单盖住
  useEffect(() => {
    setShellMenuOpen(open)
    return () => setShellMenuOpen(false)
  }, [open, setShellMenuOpen])

  // 模型列表来自宿主：运行时能实测就给实测列表（probed），否则静态目录兜底（catalog）
  const [modelView, setModelView] = useState<RuntimeModelListView | null>(null)
  const [modelViewLoading, setModelViewLoading] = useState(false)
  useEffect(() => {
    if (locked) {
      setModelView(null)
      setModelViewLoading(false)
      return
    }
    let cancelled = false
    setModelView(null)
    setModelViewLoading(true)
    void window.ade.agentSession
      .listRuntimeModels(runtimeId)
      .then((view) => {
        if (!cancelled) setModelView(view)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        const message = err instanceof Error ? err.message : String(err)
        setModelView({
          runtimeId,
          source: 'catalog',
          models: catalogModelChoices(runtimeId),
          error: message
        })
      })
      .finally(() => {
        if (!cancelled) setModelViewLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [runtimeId, locked])

  const resolvedModels = useMemo(
    () => resolveRuntimeModelChoices(modelView, runtimeId),
    [modelView, runtimeId]
  )
  const labelChoices = resolvedModels?.models ?? catalogModelChoices(runtimeId)
  // 留空时只在静态目录兜底模式下展示目录默认名；probed 不替用户自动换模型
  const shownModel = locked
    ? model
    : model.trim().length > 0
      ? model
      : resolvedModels?.source === 'catalog'
        ? (resolveSessionModel(runtimeId, model) ?? '')
        : ''
  const label = `${sessionRuntimeLabel(runtimeId)} · ${sessionModelLabelFromChoices(runtimeId, shownModel, labelChoices)}`
  const pillClass =
    'px-2 py-1 rounded-lg bg-transparent border border-transparent text-[11px] text-fg-subtle flex items-center gap-1.5 min-w-0'

  if (locked) {
    return (
      <div
        className={`${pillClass} cursor-default`}
        title="这个会话的 Agent 和模型在创建时就定下了；要换一个，请新建会话"
        data-testid="session-runtime-picker"
        data-locked="true"
      >
        <Cpu className="w-3.5 h-3.5 text-fg-muted shrink-0" aria-hidden="true" />
        <span className="max-w-[260px] truncate">{label}</span>
      </div>
    )
  }

  return (
    <div ref={rootRef} className="relative flex items-center justify-start min-w-0" data-testid="session-runtime-picker">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        title="新会话由哪个 Agent、哪个模型来回答；发出第一条消息时生效"
        onClick={() => setOpen((v) => !v)}
        className={`${pillClass} hover:bg-hover hover:border-border hover:text-foreground transition-colors cursor-pointer`}
      >
        <Cpu className="w-3.5 h-3.5 text-fg-muted shrink-0" aria-hidden="true" />
        <span className="max-w-[260px] truncate">{label}</span>
        <ChevronDown
          className={`w-3 h-3 text-fg-muted shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
      </button>

      {open && (
        <div
          role="listbox"
          aria-label="会话 Agent 切换"
          className="absolute right-0 bottom-full mb-2 z-30 w-[340px] rounded-xl border border-border bg-popover text-foreground shadow-xl p-3 space-y-2.5"
        >
          <div className="space-y-0.5">
            <div className="text-xs font-semibold text-foreground flex items-center gap-1.5">
              <Cpu className="w-3.5 h-3.5 text-fg-subtle" aria-hidden="true" />
              会话 Agent
            </div>
            <p className="text-[11px] text-fg-muted leading-relaxed">
              决定由谁来回答。只对新会话生效：已有会话的 Agent 和模型在创建时就定下了。
            </p>
          </div>

          <div className="space-y-1">
            {AGENT_SESSION_RUNTIME_OPTIONS.map((option) => {
              const selected = option.id === runtimeId
              return (
                <button
                  key={option.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  title={option.hint}
                  // 阻止输入框失焦，切换统一走点击
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => onRuntimeChange(option.id)}
                  className={`w-full rounded-lg border px-2.5 py-1.5 text-left flex items-start justify-between gap-2 transition-colors cursor-pointer ${
                    selected
                      ? 'border-border-hover bg-selected text-foreground'
                      : 'border-transparent hover:bg-hover text-fg-subtle hover:text-foreground'
                  }`}
                >
                  <span className="min-w-0 space-y-0.5">
                    <span className="flex items-center gap-1.5 text-xs font-medium">
                      <span
                        className={`w-3.5 h-3.5 shrink-0 flex items-center justify-center ${
                          selected ? 'text-foreground' : 'text-transparent'
                        }`}
                      >
                        <Check className="w-3.5 h-3.5" aria-hidden="true" />
                      </span>
                      <span className={`shrink-0 ${selected ? 'text-foreground' : ''}`}>{option.label}</span>
                      <span className="text-[10px] text-fg-muted truncate">{option.mode}</span>
                    </span>
                    <span className="block pl-5 text-[10px] text-fg-muted leading-relaxed">{option.hint}</span>
                  </span>
                </button>
              )
            })}
          </div>

          <div className="pt-2 border-t border-border space-y-2.5">
            {runtimeId === 'cli_zcode' ? (
              <p className="text-[11px] text-fg-muted leading-relaxed">
                ZCode headless 不接受模型参数：模型请在 ZCode 里选好，会话按会话 id 续接。
              </p>
            ) : (
              <SessionModelField
                inputId="session-runtime-model"
                currentRuntimeId={runtimeId}
                modelDraft={model}
                choices={resolvedModels?.models ?? []}
                source={resolvedModels?.source ?? null}
                loading={modelViewLoading}
                error={resolvedModels?.error ?? null}
                saving={false}
                onModelDraftChange={onModelChange}
                onModelCommit={() => undefined}
                onPickSeedModel={onModelChange}
                hint={sessionModelHintFromChoices(runtimeId, resolvedModels)}
              />
            )}
          </div>
        </div>
      )}
    </div>
  )
}
