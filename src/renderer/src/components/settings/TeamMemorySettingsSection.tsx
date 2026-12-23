import { useEffect, useState } from 'react'
import { Brain, Loader2 } from 'lucide-react'
import type { TeamMemorySettingsView } from '@shared/ipc'
import type { TeamMemorySettings } from '@shared/team-memory-contracts'

export function TeamMemorySettingsSection({ projectId }: { projectId: string }) {
  const [view, setView] = useState<TeamMemorySettingsView | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    if (typeof window === 'undefined' || typeof window.ade?.team?.getMemorySettings !== 'function') {
      return
    }
    setLoading(true)
    setError(null)
    void window.ade.team
      .getMemorySettings(projectId)
      .then((res) => {
        if (active) setView(res)
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [projectId])

  const update = async (patch: { workMemoryEnabled?: boolean; settings?: Partial<TeamMemorySettings> }) => {
    if (typeof window === 'undefined' || typeof window.ade?.team?.updateMemorySettings !== 'function') {
      return
    }
    setSaving(true)
    setError(null)
    try {
      const next = await window.ade.team.updateMemorySettings({ projectId, ...patch })
      setView(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <section
      data-testid="team-memory-settings-section"
      className="rounded-2xl border border-border bg-card p-4 space-y-3"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Brain className="w-4 h-4 text-info-fg" />
          <h2 className="text-sm font-semibold text-foreground">项目工作记忆与团队记忆</h2>
        </div>
        {(loading || saving) && (
          <span className="inline-flex items-center gap-1 text-[11px] text-fg-muted">
            <Loader2 className="w-3 h-3 animate-spin" />
            {saving ? '保存中…' : '加载中…'}
          </span>
        )}
      </div>

      <p className="text-[11px] text-fg-subtle leading-relaxed">
        控制长期交互会话原生持久化与团队记忆提炼开关。额外模型提炼与后台合并默认关闭；关闭“读取已学记忆”不影响正式计划、决策与任务事实。
      </p>

      {error && (
        <p role="alert" className="text-[11px] text-danger-fg bg-danger-surface border border-danger-fg/30 rounded-lg px-2.5 py-1.5">
          {error}
        </p>
      )}

      {view && (
        <div className="space-y-2 text-xs">
          <label className="flex items-start gap-2 cursor-pointer">
            <input
              type="checkbox"
              data-testid="team-memory-work-enabled"
              checked={view.workMemoryEnabled}
              disabled={saving}
              onChange={(e) => void update({ workMemoryEnabled: e.target.checked })}
              className="mt-0.5 accent-info-fg cursor-pointer"
            />
            <span>
              <span className="font-medium text-foreground">开启项目工作记忆（原生会话持久化）</span>
              <span className="block text-[11px] text-fg-muted">
                允许已验证的交互式会话跨重启持久化原生线程；临时任务 Run 与独立质检仍保持隔离。
              </span>
            </span>
          </label>

          <label className="flex items-start gap-2 cursor-pointer">
            <input
              type="checkbox"
              data-testid="team-memory-use-learned"
              checked={view.settings.useLearnedMemory}
              disabled={saving}
              onChange={(e) => void update({ settings: { useLearnedMemory: e.target.checked } })}
              className="mt-0.5 accent-info-fg cursor-pointer"
            />
            <span>
              <span className="font-medium text-foreground">读取已学团队记忆</span>
              <span className="block text-[11px] text-fg-muted">
                在上下文装配时附加已验证摘要与复盘经验；关闭后仅保留正式目标、约束与事实。
              </span>
            </span>
          </label>

          <label className="flex items-start gap-2 cursor-pointer">
            <input
              type="checkbox"
              data-testid="team-memory-generate-learned"
              checked={view.settings.generateLearnedMemory}
              disabled={saving}
              onChange={(e) => void update({ settings: { generateLearnedMemory: e.target.checked } })}
              className="mt-0.5 accent-info-fg cursor-pointer"
            />
            <span>
              <span className="font-medium text-foreground">允许额外模型提炼记忆（默认关闭）</span>
              <span className="block text-[11px] text-fg-muted">
                开启后仍需通过项目费用授权与每日上限门禁，未授权前不产生额外模型调用。
              </span>
            </span>
          </label>

          <label className="flex items-start gap-2 cursor-pointer">
            <input
              type="checkbox"
              data-testid="team-memory-background-consolidation"
              checked={view.settings.backgroundConsolidation}
              disabled={saving}
              onChange={(e) => void update({ settings: { backgroundConsolidation: e.target.checked } })}
              className="mt-0.5 accent-info-fg cursor-pointer"
            />
            <span>
              <span className="font-medium text-foreground">允许后台合并整理（默认关闭）</span>
              <span className="block text-[11px] text-fg-muted">
                在空闲窗口合并同主题旧摘要，保留来源引用与遗忘墓碑。
              </span>
            </span>
          </label>

          <label className="flex items-start gap-2 cursor-pointer">
            <input
              type="checkbox"
              data-testid="team-memory-paused"
              checked={view.settings.paused}
              disabled={saving}
              onChange={(e) => void update({ settings: { paused: e.target.checked } })}
              className="mt-0.5 accent-info-fg cursor-pointer"
            />
            <span>
              <span className="font-medium text-foreground">暂停团队记忆提炼</span>
              <span className="block text-[11px] text-fg-muted">
                暂停期间不再发起新的提炼任务，仅保留正式业务事实同步。
              </span>
            </span>
          </label>
        </div>
      )}
    </section>
  )
}
