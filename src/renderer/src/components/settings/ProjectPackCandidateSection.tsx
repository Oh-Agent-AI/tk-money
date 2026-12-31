import { useState } from 'react'
import type { PackCandidateStatus } from '@shared/workflow/pack-contract'

export function ProjectPackCandidateSection({ projectId }: { projectId: string }) {
  const [id, setId] = useState('')
  const [version, setVersion] = useState('')
  const [result, setResult] = useState<PackCandidateStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)

  async function inspect() {
    setBusy(true)
    setResult(null)
    setError(false)
    try {
      setResult(await window.ade.projects.packCandidateStatus({ projectId, id, version }))
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="rounded-xl border border-border bg-card p-3.5 space-y-2">
      <h3 className="text-xs font-semibold text-foreground">Pack 候选</h3>
      <form onSubmit={(event) => { event.preventDefault(); void inspect() }}>
        <fieldset disabled={busy} className="flex flex-wrap items-end gap-2 text-[11px]">
          <label className="grid gap-1">
            Pack ID
            <input className="rounded border border-border bg-surface px-2 py-1" value={id} required
              maxLength={64}
              onChange={(event) => { setId(event.target.value); setResult(null); setError(false) }} />
          </label>
          <label className="grid gap-1">
            版本
            <input className="rounded border border-border bg-surface px-2 py-1" value={version} required maxLength={32}
              onChange={(event) => { setVersion(event.target.value); setResult(null); setError(false) }} />
          </label>
          <button type="submit" className="rounded border border-border px-2 py-1 disabled:opacity-60">
            {busy ? '检查中…' : '检查候选'}
          </button>
        </fieldset>
      </form>
      <div role="status" className="text-[11px] text-fg-muted">
        {error && '检查失败，请核对 Pack ID 和版本（例如 1.0.0）。'}
        {result && (result.candidate ? (
          <>
            <p>候选已校验，执行需要独立的所有者授权和受信 Linux 工作节点。</p>
            <p className="break-all font-mono">Manifest SHA-256 {result.candidate.manifestHash}</p>
            <p className="break-all font-mono">Pack 内容摘要 {result.candidate.contentHash}</p>
          </>
        ) : '无法校验此项目中的指定候选。')}
      </div>
    </section>
  )
}
