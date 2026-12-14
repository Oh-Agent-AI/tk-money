import { useState, type FormEvent } from 'react'
import { Loader2, Upload } from 'lucide-react'
import type { AccountTrack, MetricValueType, RecordMetricInput, Sku } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useOkrStore } from '@renderer/store/useOkrStore'
import {
  parseOptionalNumber,
  percentInputToRatio,
  todayIsoDate
} from './okr-helpers'

const INPUT_CLASS =
  'w-full bg-input border border-border rounded-lg px-2.5 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none focus:border-border-hover'

const SELECT_CLASS = `${INPUT_CLASS} cursor-pointer`

const FIELD_LABEL_CLASS = 'text-[10px] text-fg-subtle'

type NumericField = number | null | 'invalid'

interface OkrMetricFormProps {
  projectId: string
  accounts: AccountTrack[]
  skus: Sku[]
  saving: boolean
  onFeedback: (message: string | null) => void
}

export function OkrMetricForm({ projectId, accounts, skus, saving, onFeedback }: OkrMetricFormProps) {
  const [accountId, setAccountId] = useState('')
  const [skuId, setSkuId] = useState('')
  const [videoId, setVideoId] = useState('')
  const records = useAdeStore((store) => store.publishRecords)
  const [valueType, setValueType] = useState<MetricValueType>('cumulative')
  const [periodStart, setPeriodStart] = useState('')
  const [periodEnd, setPeriodEnd] = useState('')
  const [completedViews, setCompletedViews] = useState('')
  const [completionViews, setCompletionViews] = useState('')
  const [evidenceRef, setEvidenceRef] = useState('')
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const [followers, setFollowers] = useState('')
  const [views, setViews] = useState('')
  const [completionRate, setCompletionRate] = useState('')
  const [clicks, setClicks] = useState('')
  const [organicGmv, setOrganicGmv] = useState('')
  const [paidGmv, setPaidGmv] = useState('')
  const [adSpend, setAdSpend] = useState('')
  const [capturedDate, setCapturedDate] = useState(todayIsoDate())
  const [error, setError] = useState<string | null>(null)

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!accountId) {
      setError('请选择数据所属的账号')
      return
    }
    const followersVal = parseOptionalNumber(followers)
    const viewsVal = parseOptionalNumber(views)
    const completionVal = percentInputToRatio(completionRate)
    const completedVal = parseOptionalNumber(completedViews)
    const completionViewsVal = parseOptionalNumber(completionViews)
    const clicksVal = parseOptionalNumber(clicks)
    const organicVal = parseOptionalNumber(organicGmv)
    const paidVal = parseOptionalNumber(paidGmv)
    const adSpendVal = parseOptionalNumber(adSpend)
    const all: NumericField[] = [
      followersVal,
      viewsVal,
      completionVal,
      completedVal,
      completionViewsVal,
      clicksVal,
      organicVal,
      paidVal,
      adSpendVal
    ]
    if (all.some((v) => v === 'invalid')) {
      setError('数值字段格式不正确，只接受数字（完播率按百分数填写）')
      return
    }
    if (all.every((v) => v === null)) {
      setError('至少填写一项数值，未知字段留空')
      return
    }
    // 走到这里不可能是 'invalid'，把类型收窄成 number | null
    const numOf = (v: NumericField): number | null => (v === 'invalid' ? null : v)
    const followerValue = numOf(followersVal)
    const completionRateValue = numOf(completionVal)
    const completedValue = numOf(completedVal)
    const completionViewsValue = numOf(completionViewsVal)
    const hasCompletionCounts = completedValue != null || completionViewsValue != null
    if (followerValue != null && valueType !== 'point_in_time') {
      setError('粉丝是账号级时点存量：请把统计口径切换为「时点值」')
      return
    }
    if (followerValue != null && (skuId || videoId.trim())) {
      setError('粉丝是账号级存量，不能绑定 SKU 或平台内容')
      return
    }
    if (completionRateValue != null && !hasCompletionCounts && valueType !== 'point_in_time') {
      setError('直接填写的完播率须选择「时点值」口径；或同时填写完播次数和播放次数')
      return
    }
    if ((completedValue == null) !== (completionViewsValue == null)) {
      setError('完播次数与播放次数须同时填写')
      return
    }
    const input: RecordMetricInput = {
      projectId,
      accountTrackId: accountId,
      skuId: videoId ? null : skuId || null,
      platformVideoId: videoId.trim() || null,
      followers: numOf(followersVal),
      views: numOf(viewsVal),
      completionRate: numOf(completionVal),
      completedViews: numOf(completedVal),
      completionViews: numOf(completionViewsVal),
      clicks: numOf(clicksVal),
      organicGmvUsd: numOf(organicVal),
      paidGmvUsd: numOf(paidVal),
      adSpendUsd: numOf(adSpendVal),
      observedDate: capturedDate,
      timezone,
      valueType,
      evidenceRef: evidenceRef.trim() || undefined,
      ...(valueType === 'period_total' ? { periodStart, periodEnd } : {})
    }
    const snapshot = await useOkrStore.getState().recordMetric(input)
    if (snapshot) {
      // 成功后只清空数值字段；账号 / SKU / 视频与采集日期保留，方便连续录入
      setFollowers('')
      setViews('')
      setCompletionRate('')
      setCompletedViews('')
      setCompletionViews('')
      setClicks('')
      setOrganicGmv('')
      setPaidGmv('')
      setAdSpend('')
      setError(null)
      onFeedback('已记录平台数据，关键结果已按最新快照重新评分')
    } else {
      setError(null)
    }
  }

  return (
    <form
      onSubmit={(e) => void handleSubmit(e)}
      className="rounded-xl border border-border bg-card p-4 space-y-3"
    >
      <div className="space-y-0.5">
        <div className="flex items-center gap-1.5">
          <Upload className="w-3.5 h-3.5 text-info-fg shrink-0" />
          <h3 className="text-xs font-semibold text-foreground">录入平台数据</h3>
        </div>
        <p className="text-[11px] text-fg-muted leading-relaxed">
          只填已观测的数值。留空表示未采集，同一观测补录时只更新已填写的指标。
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <label className="space-y-1">
          <span className={FIELD_LABEL_CLASS}>账号（必选）</span>
          <select
            value={accountId}
            onChange={(e) => { setAccountId(e.target.value); setVideoId('') }}
            className={SELECT_CLASS}
          >
            <option value="">请选择账号</option>
            {accounts.map((acc) => (
              <option key={acc.id} value={acc.id}>
                {acc.name}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1">
          <span className={FIELD_LABEL_CLASS}>SKU（可选）</span>
          <select
            value={videoId ? '' : skuId}
            disabled={Boolean(videoId)}
            onChange={(e) => setSkuId(e.target.value)}
            className={SELECT_CLASS}
          >
            <option value="">不限 SKU</option>
            {skus.map((sku) => (
              <option key={sku.id} value={sku.id}>
                {sku.code} {sku.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <label className="space-y-1">
          <span className={FIELD_LABEL_CLASS}>已登记的平台内容（可选）</span>
          <select value={videoId} onChange={(event) => setVideoId(event.target.value)} className={SELECT_CLASS}>
            <option value="">账号或 SKU 汇总</option>
            {records.filter((record) => record.accountTrackId === accountId).map((record) => (
              <option key={record.id} value={record.platformContentId}>{record.platformContentId}</option>
            ))}
          </select>
        </label>
        <label className="space-y-1">
          <span className={FIELD_LABEL_CLASS}>统计口径</span>
          <select value={valueType} onChange={(event) => setValueType(event.target.value as MetricValueType)} className={SELECT_CLASS}>
            <option value="cumulative">累计计数</option>
            <option value="point_in_time">时点值（如粉丝总数）</option>
            <option value="period_total">周期总量</option>
          </select>
        </label>
        {valueType === 'period_total' && (
          <>
            <label className={FIELD_LABEL_CLASS}>周期起始日<input className={INPUT_CLASS} required type="date" value={periodStart} onChange={(event) => setPeriodStart(event.target.value)} /></label>
            <label className={FIELD_LABEL_CLASS}>周期结束日<input className={INPUT_CLASS} required type="date" value={periodEnd} onChange={(event) => setPeriodEnd(event.target.value)} /></label>
          </>
        )}
        <label className={FIELD_LABEL_CLASS}>来源凭证（可选）<input className={INPUT_CLASS} value={evidenceRef} onChange={(event) => setEvidenceRef(event.target.value)} placeholder="平台导出或截图编号" /></label>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <label className="space-y-1">
          <span className={FIELD_LABEL_CLASS}>粉丝数</span>
          <input
            type="number"
            min={0}
            value={followers}
            onChange={(e) => setFollowers(e.target.value)}
            placeholder="累计粉丝"
            className={INPUT_CLASS}
          />
        </label>
        <label className="space-y-1">
          <span className={FIELD_LABEL_CLASS}>播放量</span>
          <input
            type="number"
            min={0}
            value={views}
            onChange={(e) => setViews(e.target.value)}
            placeholder="累计播放"
            className={INPUT_CLASS}
          />
        </label>
        <label className="space-y-1">
          <span className={FIELD_LABEL_CLASS}>完播率（%）</span>
          <input
            type="number"
            min={0}
            max={100}
            step="any"
            value={completionRate}
            onChange={(e) => setCompletionRate(e.target.value)}
            placeholder="如 30 表示 30%"
            className={INPUT_CLASS}
          />
        </label>
        <label className={FIELD_LABEL_CLASS}>完播次数<input className={INPUT_CLASS} type="number" min={0} value={completedViews} onChange={(event) => setCompletedViews(event.target.value)} /></label>
        <label className={FIELD_LABEL_CLASS}>完播率分母（播放次数）<input className={INPUT_CLASS} type="number" min={0} value={completionViews} onChange={(event) => setCompletionViews(event.target.value)} /></label>
        <label className="space-y-1">
          <span className={FIELD_LABEL_CLASS}>点击</span>
          <input
            type="number"
            min={0}
            value={clicks}
            onChange={(e) => setClicks(e.target.value)}
            placeholder="累计点击"
            className={INPUT_CLASS}
          />
        </label>
        <label className="space-y-1">
          <span className={FIELD_LABEL_CLASS}>自然流 GMV（USD）</span>
          <input
            type="number"
            min={0}
            step="any"
            value={organicGmv}
            onChange={(e) => setOrganicGmv(e.target.value)}
            placeholder="累计金额"
            className={INPUT_CLASS}
          />
        </label>
        <label className="space-y-1">
          <span className={FIELD_LABEL_CLASS}>付费 GMV（USD）</span>
          <input
            type="number"
            min={0}
            step="any"
            value={paidGmv}
            onChange={(e) => setPaidGmv(e.target.value)}
            placeholder="累计金额"
            className={INPUT_CLASS}
          />
        </label>
        <label className="space-y-1">
          <span className={FIELD_LABEL_CLASS}>广告花费（USD）</span>
          <input
            type="number"
            min={0}
            step="any"
            value={adSpend}
            onChange={(e) => setAdSpend(e.target.value)}
            placeholder="累计花费"
            className={INPUT_CLASS}
          />
        </label>
        <label className="space-y-1">
          <span className={FIELD_LABEL_CLASS}>统计日期（{timezone}）</span>
          <input
            type="date"
            required
            value={capturedDate}
            onChange={(e) => setCapturedDate(e.target.value)}
            className={SELECT_CLASS}
          />
        </label>
      </div>

      {accounts.length === 0 && (
        <p className="text-[11px] text-warning-fg">
          还没有账号轨道，先在侧栏添加账号才能录入数据。
        </p>
      )}
      {error && <p className="text-[11px] text-danger-fg">{error}</p>}

      <button
        type="submit"
        disabled={saving || accounts.length === 0 || !accountId}
        className="w-full py-2 rounded-lg bg-primary hover:opacity-90 disabled:bg-surface disabled:text-fg-muted disabled:border disabled:border-border text-primary-fg text-xs font-medium flex items-center justify-center gap-1.5 transition-opacity cursor-pointer disabled:cursor-not-allowed"
      >
        {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
        记录数据
      </button>
    </form>
  )
}
