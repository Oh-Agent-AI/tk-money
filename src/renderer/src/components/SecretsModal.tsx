import { useEffect, useState } from 'react'
import { CheckCircle2, Lock, Trash2 } from 'lucide-react'
import { FeishuSecretSettings } from './settings/FeishuSecretSettings'
import { DEEPSEEK_DEFAULT_BASE_URL, normalizeDshBaseUrl } from '@shared/dsh-credentials'
import { EMPTY_DSH_MODEL_CAPABILITIES, validateDshModelCapabilities, type DshModelCapability, type DshModelCapabilities } from '@shared/dsh-model-capabilities'
import type { DshProviderConfig } from '@shared/ipc'

interface SecretDef {
  key: string
  label: string
  hint: string
}

const KNOWN_SECRETS: SecretDef[] = [
  {
    key: 'DEEPSEEK_API_KEY',
    label: 'DeepSeek API Key',
    hint: '仅供 Oh Agent Work 内置 DSH 的 deepseek-official 路由使用；外置 DSH 使用用户本机配置；按下方 Base URL 所在源发送，不写入日志'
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
  const [providerConfig, setProviderConfig] = useState<DshProviderConfig | null>(null)
  const [modelCapabilities, setModelCapabilities] = useState<DshModelCapabilities>(EMPTY_DSH_MODEL_CAPABILITIES)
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
      setModelCapabilities({ models: config.models ?? [], defaultModel: config.defaultModel ?? null })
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
      const capabilities = validateDshModelCapabilities(modelCapabilities)
      const next = await api.updateProviderConfig({ baseUrl: normalized.value, capabilities })
      setModelCapabilities({ models: next.models, defaultModel: next.defaultModel })
      setProviderConfig(next)
      setBaseUrlDraft(next.baseUrl || next.defaultBaseUrl)
      setBaseUrlNotice('模型配置已保存；请结束运行中的任务并重启应用，使全部 DSH 会话使用新配置。')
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
      const next = await api.updateProviderConfig({ baseUrl: '', capabilities: EMPTY_DSH_MODEL_CAPABILITIES })
      setModelCapabilities(EMPTY_DSH_MODEL_CAPABILITIES)
      setProviderConfig(next)
      setBaseUrlDraft(next.defaultBaseUrl)
      setBaseUrlNotice('已恢复官方地址与原生模型配置；请重启应用。')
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
              默认官方地址，支持兼容端点；API Key 由宿主安全存储。恢复官方地址会清空自定义模型。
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
            {baseUrlBusy ? '保存中…' : '保存配置'}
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

        <div className="border-t border-border pt-3 mt-3 space-y-3" data-testid="dsh-model-capabilities">
          <div>
            <div className="text-xs font-semibold text-foreground">内置 DSH · 模型能力</div>
            <p className="text-[11px] text-fg-muted mt-1">
              新增为 256K/8K 示例模板，并非自动探测，请按服务器实际 Token 上限调整。未配置保留 DSH 原生默认，自定义目录替换当前 API-Key 路由的模型列表。
              地址需为 Messages 兼容根地址（如 http://192.168.3.2:8080，DSH 自动追加 /v1/messages）。
            </p>
          </div>
          {modelCapabilities.models.map((model, index) => (
            <div key={index} className="rounded-lg border border-border p-2.5 space-y-2">
              <div className="flex items-center gap-2">
                <label className="flex-1 text-[11px] text-fg-muted">
                  模型 ID
                  <input aria-label={`模型 ID ${index + 1}`} value={model.id}
                    spellCheck={false} placeholder="qwen4-35b-a3b-compact"
                    className="block w-full bg-input border border-border rounded px-2 py-1 text-xs text-foreground"
                    onChange={e => {
                      const id = e.target.value
                      setModelCapabilities(prev => ({
                        models: prev.models.map((m, i) => i === index ? { ...m, id } : m),
                        defaultModel: prev.defaultModel === model.id ? id : prev.defaultModel
                      }))
                    }} />
                </label>
                <button type="button" aria-label={`移除模型 ${index + 1}`} className="text-danger-fg px-2"
                  onClick={() => setModelCapabilities(prev => {
                    const models = prev.models.filter((_, i) => i !== index)
                    return { models, defaultModel: models.some(m => m.id === prev.defaultModel) ? prev.defaultModel : models[0]?.id ?? null }
                  })}><Trash2 className="w-4 h-4" /></button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {([
                  ['contextWindow', '上下文窗口（Token）', 1],
                  ['maxTokens', '最大输出（Token）', 1],
                  ['headroomTokens', '压缩预留（Token）', 1],
                  ['thresholdRatio', '压缩阈值（0–1）', 0.05]
                ] as const).map(([field, label, step]) => (
                  <label key={field} className="text-[11px] text-fg-muted">{label}
                    <input aria-label={`${label} ${index + 1}`} type="number" step={step}
                      value={Number.isFinite(model[field]) ? model[field] : ''}
                      className="block w-full bg-input border border-border rounded px-2 py-1 text-xs text-foreground"
                      onChange={e => {
                        const value = e.target.valueAsNumber
                        setModelCapabilities(prev => ({
                          ...prev, models: prev.models.map((m, i) => i === index ? { ...m, [field]: value } : m)
                        }))
                      }} />
                  </label>
                ))}
              </div>
            </div>
          ))}
          {modelCapabilities.models.length > 0 && (
            <label className="block text-[11px] text-fg-muted">默认模型
              <select aria-label="DSH 默认模型" value={modelCapabilities.defaultModel ?? ''}
                className="block w-full bg-input border border-border rounded px-2 py-1 text-xs text-foreground"
                onChange={e => setModelCapabilities(prev => ({ ...prev, defaultModel: e.target.value }))}>
                {modelCapabilities.models.map((model, index) => <option key={index} value={model.id}>{model.id || '未填写模型 ID'}</option>)}
              </select>
            </label>
          )}
          <div className="flex gap-2">
            <button type="button" data-testid="dsh-model-add" disabled={modelCapabilities.models.length >= 32}
              className="px-2 py-1 rounded border border-border text-xs"
              onClick={() => {
                const model: DshModelCapability = { id: '', contextWindow: 262144, maxTokens: 8192, headroomTokens: 16384, thresholdRatio: 0.8 }
                setModelCapabilities(prev => ({ models: [...prev.models, model], defaultModel: prev.defaultModel ?? model.id }))
              }}>添加模型</button>
            <button type="button" data-testid="dsh-model-save" disabled={baseUrlBusy || !baseUrlDraft.trim()}
              className="px-2 py-1 rounded bg-primary text-primary-fg text-xs"
              onClick={() => void handleSaveBaseUrl()}>保存地址与模型配置</button>
            <button type="button" className="px-2 py-1 rounded border border-border text-xs"
              onClick={() => setModelCapabilities(EMPTY_DSH_MODEL_CAPABILITIES)}>清空自定义目录</button>
          </div>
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

