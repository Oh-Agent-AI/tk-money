import { useEffect, useState } from 'react'
import { CheckCircle2, Lock, Trash2 } from 'lucide-react'
import { FeishuSecretSettings } from './settings/FeishuSecretSettings'
import { DEEPSEEK_DEFAULT_BASE_URL, normalizeDshBaseUrl } from '@shared/dsh-credentials'

interface SecretDef {
  key: string
  label: string
  hint: string
}

const KNOWN_SECRETS: SecretDef[] = [
  {
    key: 'DEEPSEEK_API_KEY',
    label: 'DeepSeek API Key',
    hint: '供 TK-Money 内置 / 外置 DSH 的 deepseek-official 路由使用；按下方 Base URL 所在源发送，不写入日志'
  },
  {
    key: 'OPENAI_API_KEY',
    label: 'OpenAI API Key',
    hint: '用于 Coordinator 规划、脚本改写与合规审查'
  },
  {
    key: 'GEMINI_API_KEY',
    label: 'Gemini API Key',
    hint: '用于多模态视频爆款拆解与画面分镜理解'
  },
  {
    key: 'MINIMAX_API_KEY',
    label: 'MiniMax API Key',
    hint: '用于语音配音与视频素材生成桥接'
  },
  {
    key: 'YOUTUBE_API_KEY',
    label: 'YouTube Data API Key',
    hint: '用于 YouTube Shorts 竞品数据与频道统计'
  }
]

export function SecretsSettingsContent({ standalone = false }: { standalone?: boolean }) {
  const [storedMap, setStoredMap] = useState<Record<string, boolean>>({})
  const [draftValues, setDraftValues] = useState<Record<string, string>>({})
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [providerConfig, setProviderConfig] = useState<{
    baseUrl: string
    defaultBaseUrl: string
  } | null>(null)
  const [baseUrlDraft, setBaseUrlDraft] = useState(DEEPSEEK_DEFAULT_BASE_URL)
  const [baseUrlBusy, setBaseUrlBusy] = useState(false)
  const [baseUrlError, setBaseUrlError] = useState<string | null>(null)
  const [baseUrlNotice, setBaseUrlNotice] = useState<string | null>(null)

  const loadProviderConfig = async () => {
    const api = window.ade?.dsh
    if (!api) return
    try {
      const config = await api.getProviderConfig()
      setProviderConfig(config)
      setBaseUrlDraft(config.baseUrl || config.defaultBaseUrl)
      setBaseUrlError(null)
    } catch (err) {
      setBaseUrlError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSaveBaseUrl = async () => {
    const api = window.ade?.dsh
    if (!api) return
    const normalized = normalizeDshBaseUrl(baseUrlDraft)
    if (!normalized.ok) {
      setBaseUrlError(normalized.error)
      setBaseUrlNotice(null)
      return
    }
    setBaseUrlBusy(true)
    setBaseUrlError(null)
    setBaseUrlNotice(null)
    try {
      const next = await api.updateProviderConfig({ baseUrl: normalized.value })
      setProviderConfig(next)
      setBaseUrlDraft(next.baseUrl || next.defaultBaseUrl)
      setBaseUrlNotice(next.baseUrl ? '已保存自定义 Base URL' : '已恢复官方默认 Base URL')
    } catch (err) {
      setBaseUrlError(err instanceof Error ? err.message : String(err))
    } finally {
      setBaseUrlBusy(false)
    }
  }

  const handleResetBaseUrl = async () => {
    const api = window.ade?.dsh
    if (!api) return
    setBaseUrlBusy(true)
    setBaseUrlError(null)
    setBaseUrlNotice(null)
    try {
      const next = await api.updateProviderConfig({ baseUrl: '' })
      setProviderConfig(next)
      setBaseUrlDraft(next.defaultBaseUrl)
      setBaseUrlNotice('已恢复官方默认 Base URL')
    } catch (err) {
      setBaseUrlError(err instanceof Error ? err.message : String(err))
    } finally {
      setBaseUrlBusy(false)
    }
  }

  const refreshStatus = async () => {
    const entries = await Promise.all(
      KNOWN_SECRETS.map(async (def) => {
        const exists = await window.ade.secrets.has(def.key).catch(() => false)
        return [def.key, exists] as const
      })
    )
    setStoredMap(Object.fromEntries(entries))
  }

  useEffect(() => {
    setFeedback(null)
    setDraftValues({})
    void refreshStatus()
    void loadProviderConfig()
  }, [])

  const handleSave = async (key: string) => {
    const value = (draftValues[key] ?? '').trim()
    if (!value) return
    setBusyKey(key)
    setFeedback(null)
    try {
      await window.ade.secrets.set(key, value)
      setDraftValues((prev) => ({ ...prev, [key]: '' }))
      await refreshStatus()
      setFeedback(`${key} 已通过系统 safeStorage 加密保存`)
    } finally {
      setBusyKey(null)
    }
  }

  const handleDelete = async (key: string) => {
    setBusyKey(key)
    setFeedback(null)
    try {
      await window.ade.secrets.delete(key)
      await refreshStatus()
      setFeedback(`${key} 已移除`)
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <div
      className={
        standalone ? 'p-5 space-y-3.5 max-h-[70vh] overflow-y-auto' : 'p-5 space-y-3.5'
      }
    >
      <FeishuSecretSettings />
      {feedback && (
        <div className="px-3 py-2 rounded-lg bg-success-surface border border-success-fg/30 text-success-fg text-xs flex items-center gap-1.5">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          {feedback}
        </div>
      )}

      <div
        data-testid="dsh-base-url-card"
        className="rounded-xl p-3.5 bg-surface border border-border space-y-2"
      >
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="text-xs font-semibold text-foreground flex items-center gap-2">
              DeepSeek API Base URL
              <span className="text-[10px] font-mono text-fg-muted">DEEPSEEK_BASE_URL</span>
            </div>
            <div className="text-[11px] text-fg-muted mt-0.5">
              默认使用官方地址；可改成第三方兼容端点。API Key 会按此地址所在源注入 DSH，留空或恢复默认即可回到官方地址。
            </div>
          </div>
          <span className="text-[11px] px-2 py-0.5 rounded-full bg-surface text-fg-subtle border border-border shrink-0">
            {providerConfig?.baseUrl ? '自定义' : '官方默认'}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <input
            data-testid="dsh-base-url-input"
            type="text"
            spellCheck={false}
            autoComplete="off"
            value={baseUrlDraft}
            onChange={(e) => setBaseUrlDraft(e.target.value)}
            placeholder={providerConfig?.defaultBaseUrl ?? DEEPSEEK_DEFAULT_BASE_URL}
            className="flex-1 bg-input border border-border focus:border-border-hover rounded-lg px-3 py-1.5 text-xs text-foreground placeholder:text-fg-muted font-mono focus:outline-none"
          />
          <button
            type="button"
            data-testid="dsh-base-url-save"
            disabled={baseUrlBusy || !baseUrlDraft.trim()}
            onClick={() => void handleSaveBaseUrl()}
            className="px-3 py-1.5 rounded-lg bg-primary text-primary-fg hover:opacity-90 disabled:bg-surface disabled:text-fg-muted disabled:cursor-not-allowed text-xs font-medium transition-opacity cursor-pointer shrink-0"
          >
            {baseUrlBusy ? '保存中…' : '保存地址'}
          </button>
          {providerConfig?.baseUrl && (
            <button
              type="button"
              data-testid="dsh-base-url-reset"
              disabled={baseUrlBusy}
              onClick={() => void handleResetBaseUrl()}
              className="px-2.5 py-1.5 rounded-lg bg-card border border-border hover:bg-hover text-xs text-fg-subtle hover:text-foreground disabled:opacity-60 cursor-pointer shrink-0"
            >
              恢复官方
            </button>
          )}
        </div>

        {baseUrlError && (
          <p role="alert" className="text-[11px] text-danger-fg break-words">
            {baseUrlError}
          </p>
        )}
        {baseUrlNotice && (
          <p role="status" className="text-[11px] text-success-fg">
            {baseUrlNotice}
          </p>
        )}
      </div>

      {KNOWN_SECRETS.map((def) => {
        const isStored = Boolean(storedMap[def.key])
        const draft = draftValues[def.key] ?? ''
        const busy = busyKey === def.key

        return (
          <div
            key={def.key}
            className="rounded-xl p-3.5 bg-surface border border-border space-y-2"
          >
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-xs font-semibold text-foreground flex items-center gap-2">
                  {def.label}
                  <span className="text-[10px] font-mono text-fg-muted">
                    {def.key}
                  </span>
                </div>
                <div className="text-[11px] text-fg-muted mt-0.5">
                  {def.hint}
                </div>
              </div>
              {isStored ? (
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-success-surface text-success-fg border border-success-fg/30 flex items-center gap-1 shrink-0">
                  <Lock className="w-3 h-3" />
                  已加密存储
                </span>
              ) : (
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-surface text-fg-subtle shrink-0">
                  未配置
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              <input
                type="password"
                autoComplete="off"
                value={draft}
                onChange={(e) =>
                  setDraftValues((prev) => ({
                    ...prev,
                    [def.key]: e.target.value
                  }))
                }
                placeholder={isStored ? '输入新密钥以覆盖保存...' : '粘贴 API 密钥...'}
                className="flex-1 bg-input border border-border focus:border-border-hover rounded-lg px-3 py-1.5 text-xs text-foreground placeholder:text-fg-muted font-mono focus:outline-none"
              />
              <button
                type="button"
                disabled={busy || !draft.trim()}
                onClick={() => void handleSave(def.key)}
                className="px-3 py-1.5 rounded-lg bg-primary text-primary-fg hover:opacity-90 disabled:bg-surface disabled:text-fg-muted disabled:cursor-not-allowed text-xs font-medium transition-opacity cursor-pointer shrink-0"
              >
                保存
              </button>
              {isStored && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleDelete(def.key)}
                  className="p-1.5 rounded-lg bg-card border border-border hover:bg-danger-surface text-fg-subtle hover:text-danger-fg transition-colors cursor-pointer shrink-0"
                  title="删除密钥"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}

