import { useEffect, useState } from 'react'
import { CircleAlert, MessagesSquare } from 'lucide-react'
import type { AppSettings } from '@shared/contracts'
import { DEFAULT_APP_SETTINGS } from '@shared/contracts'

function extractErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

type AgentSessionSettingsKey = keyof AppSettings

const AGENT_SESSION_TOGGLES: {
  key: AgentSessionSettingsKey
  testId: string
  label: string
}[] = [
  { key: 'agentAutoName', testId: 'setting-agent-auto-name', label: '让 Agent 给新会话起标题' },
  {
    key: 'botSummarize',
    testId: 'setting-bot-summarize',
    label: '换会话前让 Agent 整理这段对话'
  }
]

/**
 * 设置 → 执行引擎 → 「Agent 会话」一节（spec §6.5 / §8.2 / §5.4）：
 * 两个开关，默认都开；打开设置时用 settings.get 读，切换时 settings.update。
 */
export function AgentSessionSettingsSection() {
  // 读取完成前按默认值显示（两个开关默认都开）
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void window.ade.settings
      .get()
      .then((loaded) => {
        if (!cancelled) setSettings(loaded)
      })
      .catch((err) => {
        if (!cancelled) setError(extractErrorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [])

  const handleToggle = async (key: AgentSessionSettingsKey, checked: boolean): Promise<void> => {
    setError(null)
    // 先按预期值显示，保存成功后以服务端返回为准；失败时读回真实值
    setSettings((prev) => ({ ...prev, [key]: checked }))
    const patch: Partial<AppSettings> =
      key === 'agentAutoName' ? { agentAutoName: checked } : { botSummarize: checked }
    try {
      const next = await window.ade.settings.update(patch)
      setSettings(next)
    } catch (err) {
      setError(extractErrorMessage(err))
      try {
        setSettings(await window.ade.settings.get())
      } catch {
        // 读不回来就保留当前显示，错误行已经说明了原因
      }
    }
  }

  return (
    <section className="space-y-3">
      <div>
        <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
          <MessagesSquare className="w-3.5 h-3.5 text-info-fg" />
          Agent 会话
        </h3>
        <p className="text-[11px] text-fg-muted mt-0.5">
          引擎自带标题就用引擎的（如 MiniMax Code，只读一次接口），其余会话用第一条消息当标题，
          不再单独问一次模型。换会话前的整理只在真的走到换会话线时做，只对常驻会话生效。两个开关默认都开。
        </p>
      </div>
      <div className="rounded-xl bg-surface border border-border p-3.5 space-y-2.5">
        {AGENT_SESSION_TOGGLES.map(({ key, testId, label }) => (
          <label
            key={key}
            className="flex items-center gap-2 text-xs text-foreground select-none cursor-pointer"
          >
            <input
              type="checkbox"
              data-testid={testId}
              checked={settings[key]}
              onChange={(e) => void handleToggle(key, e.target.checked)}
              className="w-3.5 h-3.5 rounded border-border bg-input accent-foreground focus:ring-border-hover focus:ring-offset-0 cursor-pointer"
            />
            <span>{label}</span>
          </label>
        ))}
        {error && (
          <p className="text-[11px] text-danger-fg flex items-start gap-1.5">
            <CircleAlert className="w-3 h-3 shrink-0 mt-px" />
            <span className="min-w-0 break-words">{error}</span>
          </p>
        )}
      </div>
    </section>
  )
}
