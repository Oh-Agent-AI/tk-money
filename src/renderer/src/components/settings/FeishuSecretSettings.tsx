import { useState } from 'react'

export function FeishuSecretSettings() {
  const [appId, setAppId] = useState('')
  const [secret, setSecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const valid = /^cli_[0-9a-f]{16}$/i.test(appId) && /^[!-~]{1,512}$/.test(secret)

  async function save(): Promise<void> {
    if (!valid || busy) return
    setBusy(true)
    setStatus('')
    try {
      await window.ade.secrets.set(`FEISHU_APP_SECRET:${appId}`, secret)
      setSecret('')
      setStatus('已加密保存。重启 OAW 后读取飞书配置。')
    } catch {
      setStatus('保存失败。请核对本地飞书配置中的 App ID 和系统钥匙串。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="space-y-2 rounded-lg border border-border p-3 text-xs"
      onSubmit={event => { event.preventDefault(); void save() }}
    >
      <h3 className="font-semibold">飞书应用密钥</h3>
      <p className="text-fg-muted">先在 OAW 数据目录中设置 feishu-channel.json 和项目绑定。</p>
      <label className="flex flex-wrap items-center gap-2">
        App ID
        <input className="rounded border border-border bg-surface px-2 py-1" value={appId}
          autoComplete="off" maxLength={20} onChange={event => setAppId(event.target.value)} />
      </label>
      <label className="flex flex-wrap items-center gap-2">
        App Secret
        <input className="rounded border border-border bg-surface px-2 py-1" type="password" value={secret}
          autoComplete="new-password" maxLength={512} onChange={event => setSecret(event.target.value)} />
      </label>
      <button className="rounded border border-border bg-surface px-2 py-1 disabled:opacity-50"
        type="submit" disabled={busy || !valid}>保存密钥</button>
      {status && <p role="status">{status}</p>}
    </form>
  )
}
