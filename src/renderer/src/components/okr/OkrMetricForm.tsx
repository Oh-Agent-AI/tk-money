import { useState, type FormEvent } from 'react'
import { Loader2, Upload } from 'lucide-react'
import type { AccountTrack, RecordMetricInput, Sku } from '@shared/contracts'
import { useOkrStore } from '@renderer/store/useOkrStore'
import {
  isoDateToStartIso,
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

/**
 * 平台指标的唯一录入入口：填平台后台的累计值（不是增量），
 * 系统按 KR 口径（最新值求和 / 平均 / 日均 / ROAS）取数评分。
 */
export function OkrMetricForm({ projectId, accounts, skus, saving, onFeedback }: OkrMetricFormProps) {
  const [accountId, setAccountId] = useState('')
  const [skuId, setSkuId] = useState('')
  const [videoId, setVideoId] = useState('')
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
    const clicksVal = parseOptionalNumber(clicks)
    const organicVal = parseOptionalNumber(organicGmv)
    const paidVal = parseOptionalNumber(paidGmv)
    const adSpendVal = parseOptionalNumber(adSpend)
    const all: NumericField[] = [
      followersVal,
      viewsVal,
      completionVal,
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
      setError('至少填写一项数值（填平台后台的累计值）')
      return
    }
    // 走到这里不可能是 'invalid'，把类型收窄成 number | null
    const numOf = (v: NumericField): number | null => (v === 'invalid' ? null : v)
    const capturedAt = isoDateToStartIso(capturedDate)
    const input: RecordMetricInput = {
      projectId,
      accountTrackId: accountId,
      skuId: skuId || null,
      platformVideoId: videoId.trim() || null,
      followers: numOf(followersVal),
      views: numOf(viewsVal),
      completionRate: numOf(completionVal),
      clicks: numOf(clicksVal),
      organicGmvUsd: numOf(organicVal),
      paidGmvUsd: numOf(paidVal),
      adSpendUsd: numOf(adSpendVal),
      ...(capturedAt ? { capturedAt } : {})
    }
    const snapshot = await useOkrStore.getState().recordMetric(input)
    if (snapshot) {
      // 成功后只清空数值字段；账号 / SKU / 视频与采集日期保留，方便连续录入
      setFollowers('')
      setViews('')
      setCompletionRate('')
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
          填平台后台的累计值，不是增量；评分口径由各 KR 的指标设定决定。
        </p>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <label className="space-y-1">
          <span className={FIELD_LABEL_CLASS}>账号（必选）</span>
          <select
            value={accountId}
            onChange={(e) => setAccountId(e.target.value)}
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
            value={skuId}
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

      <label className="block space-y-1">
        <span className={FIELD_LABEL_CLASS}>平台视频 ID（可选）</span>
        <input
          type="text"
          value={videoId}
          onChange={(e) => setVideoId(e.target.value)}
          placeholder="平台后台的内容 ID，用于按视频分组"
          className={INPUT_CLASS}
        />
      </label>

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
          <span className={FIELD_LABEL_CLASS}>采集日期</span>
          <input
            type="date"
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
