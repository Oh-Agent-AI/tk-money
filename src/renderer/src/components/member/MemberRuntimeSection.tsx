import { ModelObservation } from '../settings/ModelObservation'
import type { ModelReadiness } from '@shared/model-readiness'
import { useProbedModels } from '../agent-session/useProbedModels'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Cpu, RotateCcw } from 'lucide-react'
import { getAgentEffortChoices } from '@shared/agent-model-catalog'
import type { MemberRuntimePreference, ProjectMemberKind } from '@shared/member-contracts'
import type { MemberProfileDetail } from '@shared/member-contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import {
  buildRuntimeOptions,
  managerEngineLabel,
  type AgentRuntimeOption
} from '@renderer/components/chat/agent-switcher-helpers'
import { sessionRuntimeLabel } from '@renderer/components/agent-session/runtime-options'
import { AgentModelField } from '@renderer/components/chat/AgentModelField'
import {
  RuntimeEffortButtons,
  RuntimeOptionList
} from '../bot/BotCoordinatorSection'
import { effectiveRuntimeSourceLabel } from './member-profile-helpers'

export function MemberRuntimeSection({
  kind,
  runtimeDraft,
  onChange,
  effectiveRuntimeSource,
  disabled = false,
  saving = false
}: {
  kind: ProjectMemberKind
  runtimeDraft: MemberRuntimePreference
  onChange: (next: MemberRuntimePreference) => void
  effectiveRuntimeSource: MemberProfileDetail['effectiveRuntimeSource']
  disabled?: boolean
  saving?: boolean
}) {
  const runtimes = useAdeStore((s) => s.runtimes)
  const detectingRuntimes = useAdeStore((s) => s.detectingRuntimes)
  const detectRuntimes = useAdeStore((s) => s.detectRuntimes)
  const detectAttemptedRef = useRef(false)

  const options = useMemo(() => buildRuntimeOptions(runtimes), [runtimes])
  const currentRuntimeId = runtimeDraft.runtimeId
  const modelDraft = runtimeDraft.modelOverride ?? ''
  const effortDraft = runtimeDraft.effort ?? ''
  const locked = disabled || saving
  const [testing, setTesting] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [sample, setSample] = useState<{key: string; value?: ModelReadiness; failed?: boolean}>()
  const selected = modelDraft.trim()
  const key = JSON.stringify([currentRuntimeId, selected, runtimeDraft.endpointId])
  useEffect(() => {
    if (!currentRuntimeId || runtimeDraft.endpointId || !window.ade?.runtimes?.getSetup) return
    let alive = true
    const timer = setTimeout(() => {
      void window.ade.runtimes.getSetup(currentRuntimeId, selected || undefined).then(view => {
        if (alive) setSample({ key, value: view.modelReadiness })
      }, () => { if (alive) setSample({key, failed: true}) })
    }, 300)
    return () => { alive = false; clearTimeout(timer) }
  }, [key, currentRuntimeId, selected, runtimeDraft.endpointId, refresh])

  useEffect(() => {
    if (detectAttemptedRef.current) return
    if (runtimes.length === 0 && !detectingRuntimes) {
      detectAttemptedRef.current = true
      void detectRuntimes()
    }
  }, [runtimes.length, detectingRuntimes, detectRuntimes])

  const probed = useProbedModels(currentRuntimeId)
  const effortChoices = useMemo(
    () => (currentRuntimeId === null ? [] : getAgentEffortChoices(currentRuntimeId, modelDraft, probed)),
    [currentRuntimeId, modelDraft, probed]
  )

  const handleSelectRuntime = (option: AgentRuntimeOption): void => {
    if (locked || !option.available || option.id === currentRuntimeId) return
    onChange({
      ...runtimeDraft,
      runtimeId: option.id,
      modelOverride: null,
      effort: null
    })
  }

  const calibrateEffort = (model: string, effort: string): string => {
    if (!currentRuntimeId) return ''
    const allowed = getAgentEffortChoices(currentRuntimeId, model, probed)
    return allowed.some((choice) => choice.id === effort) ? effort : ''
  }

  const handleModelCommit = (): void => {
    if (locked || currentRuntimeId === null) return
    const nextEffort = calibrateEffort(modelDraft, effortDraft)
    if (nextEffort !== effortDraft) {
      onChange({ ...runtimeDraft, effort: nextEffort || null })
    }
  }

  const handlePickSeedModel = (model: string): void => {
    if (locked || currentRuntimeId === null) return
    const nextEffort = calibrateEffort(model, effortDraft)
    onChange({
      ...runtimeDraft,
      modelOverride: model.trim() || null,
      effort: nextEffort || null
    })
  }

  const handleRestoreDefault = (): void => {
    if (locked) return
    onChange({ runtimeId: null, modelOverride: null, effort: null, endpointId: null })
  }

  const isAllDefault =
    currentRuntimeId === null &&
    !modelDraft.trim() &&
    !effortDraft.trim() &&
    !(runtimeDraft.endpointId ?? '').trim()

  return (
    <div className="space-y-3" data-testid="member-runtime-section">
      <p className="text-[10px] text-fg-muted leading-relaxed">
        {kind === 'manager'
          ? '驱动项目管家的推理引擎与模型，只对本项目生效；保存后对新回合生效，不改动正在运行的任务快照。'
          : '该成员默认使用的推理引擎、模型与推理强度；保存后对新会话和新派任务生效，不影响在途任务。'}
      </p>
      {kind === 'manager' && (
        <p data-testid="member-manager-engine" className="text-[11px] text-foreground">
          当前引擎：{managerEngineLabel(currentRuntimeId, sessionRuntimeLabel)}
        </p>
      )}

      <RuntimeOptionList
        options={options}
        currentRuntimeId={currentRuntimeId}
        saving={locked}
        onSelect={handleSelectRuntime}
        detectingRuntimes={detectingRuntimes}
      />

      {currentRuntimeId === null && (
        <div className="rounded-lg border border-warning-fg/30 bg-warning-surface px-2.5 py-1.5 text-[11px] text-warning-fg leading-relaxed">
          当前未单独指定 Runtime（保存恢复默认后将沿用项目角色或全局默认）。也可以直接选择一个已安装引擎。
        </div>
      )}

      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] text-fg-muted">
          配置来源：{effectiveRuntimeSourceLabel(effectiveRuntimeSource)}
          {effectiveRuntimeSource !== 'member' ? '（保存后切换为成员自定义）' : ''}
        </span>
        <button
          type="button"
          data-testid="member-restore-runtime-default"
          disabled={locked || isAllDefault}
          onClick={handleRestoreDefault}
          className="text-[11px] text-warning-fg hover:opacity-80 underline decoration-dotted underline-offset-2 transition-opacity cursor-pointer disabled:opacity-50 disabled:no-underline flex items-center gap-1"
        >
          <RotateCcw className="w-3 h-3" />
          恢复默认配置
        </button>
      </div>

      {currentRuntimeId !== null && (
        <div className="pt-2 border-t border-border space-y-2.5">
          <AgentModelField
            inputId={`member-model-${kind}`}
            currentRuntimeId={currentRuntimeId}
            modelDraft={modelDraft}
            saving={locked}
            onModelDraftChange={(value) =>
              onChange({ ...runtimeDraft, modelOverride: value || null })
            }
            onModelCommit={handleModelCommit}
            onPickSeedModel={handlePickSeedModel}
          />

          {!runtimeDraft.endpointId && (
            <div className="flex flex-wrap gap-2 items-center text-[11px]" aria-live="polite">
              <ModelObservation sample={sample?.key === key ? sample.value : undefined} />
              <button type="button" disabled={testing || locked} className="underline disabled:opacity-50"
                onClick={async () => {
                  if (!window.confirm(`将使用 ${currentRuntimeId} / ${selected || '默认模型'} 执行一次真实交付测试，可能消耗额度或产生费用。继续吗？`)) return
                  setTesting(true)
                  try {
                    const view = await window.ade.runtimes.runRealProbe(currentRuntimeId, selected || undefined)
                    setSample({ key, value: view.modelReadiness })
                  } catch {
                    setSample({ key, failed: true })
                  } finally { setTesting(false) }
                }}>{testing ? '实测中…' : '实测此模型'}</button>
              <button type="button" disabled={testing} onClick={() => setRefresh(n => n + 1)}>刷新状态</button>
              {sample?.key === key && sample.failed && <span className="text-warning-fg">未能确认模型可用，请检查登录和配置</span>}
            </div>
          )}

          <RuntimeEffortButtons
            choices={effortChoices}
            effortDraft={effortDraft}
            saving={locked}
            onChange={(effort) => onChange({ ...runtimeDraft, effort: effort || null })}
          />
        </div>
      )}

      <div className="space-y-1 pt-2 border-t border-border">
        <label
          htmlFor={`member-endpoint-${kind}`}
          className="text-[10px] text-fg-subtle flex items-center gap-1"
        >
          <Cpu className="w-3 h-3 text-fg-muted" />
          连接端点（endpointId）
        </label>
        <input
          id={`member-endpoint-${kind}`}
          data-testid="member-endpoint-input"
          type="text"
          value={runtimeDraft.endpointId ?? ''}
          disabled={locked}
          maxLength={128}
          onChange={(e) => onChange({ ...runtimeDraft, endpointId: e.target.value || null })}
          placeholder="远程 SSH / 本机连接端点 ID（可选）"
          className="w-full rounded-lg bg-input border border-border focus:border-border-hover px-2.5 py-1.5 text-xs font-mono text-foreground placeholder:text-fg-muted focus:outline-none disabled:opacity-60"
        />
        <p className="text-[10px] text-fg-muted leading-relaxed">
          D5-F 远程/本机连接端点预留槽位；留空为 null，由当前执行环境决定连接方式。
        </p>
      </div>
    </div>
  )
}
