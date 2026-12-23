import { useState, type ReactNode } from 'react'
import { METRIC_CSV_TEMPLATE } from '@shared/metric-csv'
import { useOkrStore } from '@renderer/store/useOkrStore'

function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '')
}

export function OkrMetricCsvImport({
  projectId,
  onFeedback
}: {
  projectId: string
  onFeedback: (message: string | null) => void
}): ReactNode {
  const [csvText, setCsvText] = useState('')
  const [fileName, setFileName] = useState<string | undefined>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [report, setReport] = useState<string | null>(null)

  async function importCsv(): Promise<void> {
    setSaving(true)
    setError(null)
    setReport(null)
    try {
      const result = await window.ade.okr.importMetricsCsv({
        projectId,
        csvText,
        fileName,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone
      })
      await useOkrStore.getState().refresh()
      const failed = result.failed.length
      const message =
        failed === 0
          ? `已导入 ${result.imported} 行 CSV 指标。空单元格保持未知，不会记为 0。`
          : `已导入 ${result.imported} 行，${failed} 行失败。失败行未写入。`
      setReport(
        failed === 0
          ? message
          : `${message} ${result.failed.map((item) => `第 ${item.row} 行：${item.message}`).join('；')}`
      )
      onFeedback(message)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <section
      data-testid="okr-metric-csv-import"
      className="rounded-xl border border-border bg-card p-4 space-y-3"
    >
      <div className="space-y-0.5">
        <h3 className="text-xs font-semibold text-foreground">导入 CSV 指标</h3>
        <p className="text-[11px] text-fg-muted leading-relaxed">
          用账号 ID 或账号名称定位。空单元格表示未采集，保持未知。导入来源记为 csv，不会把缺失写成 0，也不会据此认定经营目标达成。
        </p>
      </div>
      <pre className="overflow-x-auto rounded-lg bg-surface px-2 py-1.5 text-[10px] text-fg-subtle">
        {METRIC_CSV_TEMPLATE.trim()}
      </pre>
      <input
        data-testid="okr-metric-csv-file"
        type="file"
        accept=".csv,text/csv"
        onChange={(event) => {
          const file = event.target.files?.[0]
          if (!file) return
          setFileName(file.name)
          void file.text().then(setCsvText)
        }}
        className="block w-full text-[11px] text-fg-subtle"
      />
      <textarea
        data-testid="okr-metric-csv-text"
        value={csvText}
        onChange={(event) => setCsvText(event.target.value)}
        rows={5}
        placeholder="也可以直接粘贴 CSV"
        className="w-full bg-input border border-border rounded-lg px-2.5 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none focus:border-border-hover"
      />
      {error && (
        <p role="alert" className="text-[11px] text-danger-fg">
          {error}
        </p>
      )}
      {report && <p className="text-[11px] text-fg-subtle">{report}</p>}
      <button
        type="button"
        data-testid="okr-metric-csv-submit"
        disabled={saving || csvText.trim() === ''}
        onClick={() => void importCsv()}
        className="rounded-lg bg-primary px-3 py-1.5 text-xs text-primary-fg disabled:opacity-50"
      >
        {saving ? '导入中…' : '导入 CSV'}
      </button>
    </section>
  )
}
