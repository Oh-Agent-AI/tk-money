import { FolderArchive, Globe, Package, Plus, Radio, Tag } from 'lucide-react'
import type { AccountStage, AccountTrack, SkuTier } from '@shared/contracts'
import { platformDisplayLabel } from '@shared/platform-registry'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'

const STAGE_OPTIONS: { value: AccountStage; label: string }[] = [
  { value: 'setup', label: '建号 (setup)' },
  { value: 'warmup', label: '养号 (warmup)' },
  { value: 'limited', label: '受限/试点带货 (limited)' },
  { value: 'selling', label: '带货期 (selling)' },
  { value: 'scaling', label: '放量期 (scaling)' },
  { value: 'paused', label: '已暂停 (paused)' }
]

const ACCOUNT_STATUS_DOT: Record<AccountTrack['statusLight'], string> = {
  idle: 'bg-fg-muted',
  running: 'bg-sky-400 animate-pulse',
  needs_you: 'bg-amber-400 animate-pulse',
  error: 'bg-rose-500',
  done: 'bg-emerald-400'
}

const TIER_BADGE: Record<SkuTier, string> = {
  S: 'bg-warning-surface text-warning-fg border-amber-500/35',
  A: 'bg-info-surface text-info-fg border-sky-500/30',
  B: 'bg-surface text-fg-subtle border-border'
}

export function ProjectAssetsPanel() {
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const accounts = useAdeStore((s) => s.accounts)
  const selectedAccountId = useAdeStore((s) => s.selectedAccountId)
  const skus = useAdeStore((s) => s.skus)
  const assets = useAdeStore((s) => s.assets)
  const benchmarks = useAdeStore((s) => s.benchmarks)
  const selectAccount = useAdeStore((s) => s.selectAccount)
  const updateAccountStage = useAdeStore((s) => s.updateAccountStage)

  const openCreateModal = useUiShellStore((s) => s.openCreateModal)
  const openRightPanel = useUiShellStore((s) => s.openRightPanel)
  const setMainView = useUiShellStore((s) => s.setMainView)
  const setAssetLibraryProjectFilter = useUiShellStore((s) => s.setAssetLibraryProjectFilter)

  if (!selectedProjectId) {
    return (
      <div className="flex-1 min-h-0 flex items-center justify-center p-6 text-xs text-fg-muted">
        请先在左侧选择或创建一个项目。
      </div>
    )
  }

  const handleOpenAccountBrowser = (accountId: string) => {
    void selectAccount(accountId)
    openRightPanel('browser')
  }

  const handleOpenAssetLibrary = () => {
    setAssetLibraryProjectFilter(selectedProjectId)
    setMainView('asset-library')
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-5 bg-background text-foreground">
      {/* Account Tracks */}
      <section className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Radio className="w-3.5 h-3.5 text-success-fg" />
            <h3 className="text-xs font-semibold text-foreground">账号轨道</h3>
            <span className="text-[11px] font-mono text-fg-muted">{accounts.length}</span>
          </div>
          <button
            type="button"
            onClick={() => openCreateModal('account')}
            className="px-2 py-1 rounded-lg bg-surface hover:bg-hover border border-border text-xs text-foreground flex items-center gap-1 transition-colors cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            添加账号
          </button>
        </div>

        {accounts.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-surface p-4 text-center space-y-2">
            <p className="text-xs text-fg-muted">
              暂无账号轨道，添加独立沙盒账号后即可开始养号与带货。
            </p>
            <button
              type="button"
              onClick={() => openCreateModal('account')}
              className="px-3 py-1.5 rounded-lg bg-primary text-primary-fg text-xs font-medium hover:opacity-90 transition-opacity cursor-pointer"
            >
              + 添加账号
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            {accounts.map((acc) => {
              const selected = acc.id === selectedAccountId
              const progressPct =
                acc.objectiveTarget > 0
                  ? Math.min(100, Math.round((acc.objectiveCurrent / acc.objectiveTarget) * 100))
                  : 0

              return (
                <div
                  key={acc.id}
                  className={`rounded-xl border p-3 space-y-2.5 transition-colors ${
                    selected
                      ? 'bg-card border-border-hover'
                      : 'bg-card border-border'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${ACCOUNT_STATUS_DOT[acc.statusLight]}`}
                      />
                      <span className="text-xs font-semibold text-foreground truncate">
                        {acc.name}
                      </span>
                      <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-surface border border-border text-fg-subtle shrink-0">
                        {platformDisplayLabel(acc.platform, 'YT Shorts')}
                      </span>
                    </div>

                    <select
                      aria-label={`${acc.name} 运营阶段`}
                      value={acc.stage}
                      onChange={(e) =>
                        void updateAccountStage(acc.id, e.target.value as AccountStage)
                      }
                      className="rounded-lg bg-input border border-border hover:border-border-hover px-2 py-1 text-[11px] text-foreground focus:outline-none cursor-pointer"
                    >
                      {STAGE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Objective Progress */}
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="text-fg-subtle truncate">{acc.objectiveTitle}</span>
                      <span className="font-mono text-foreground shrink-0">
                        {acc.objectiveCurrent}/{acc.objectiveTarget} {acc.objectiveUnit}
                      </span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-surface overflow-hidden">
                      <div
                        className="h-full rounded-full bg-primary transition-all"
                        style={{ width: `${progressPct}%` }}
                      />
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-0.5">
                    <span className="text-[11px] text-fg-muted font-mono truncate">
                      {acc.proxyUrl ? `代理: ${acc.proxyUrl}` : '直连网络'}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleOpenAccountBrowser(acc.id)}
                      className="px-2.5 py-1 rounded-lg bg-surface hover:bg-hover border border-border text-xs text-foreground flex items-center gap-1.5 transition-colors cursor-pointer shrink-0"
                    >
                      <Globe className="w-3.5 h-3.5" />
                      打开沙盒浏览器
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* SKU Pool */}
      <section className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Tag className="w-3.5 h-3.5 text-warning-fg" />
            <h3 className="text-xs font-semibold text-foreground">SKU 选品池</h3>
            <span className="text-[11px] font-mono text-fg-muted">{skus.length}</span>
          </div>
          <button
            type="button"
            onClick={() => openCreateModal('sku')}
            className="px-2 py-1 rounded-lg bg-surface hover:bg-hover border border-border text-xs text-foreground flex items-center gap-1 transition-colors cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            添加 SKU
          </button>
        </div>

        {skus.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-surface p-4 text-center space-y-2">
            <p className="text-xs text-fg-muted">
              暂无主推 SKU，添加商品后便于管家与创意 Agent 匹配卖点与预算。
            </p>
            <button
              type="button"
              onClick={() => openCreateModal('sku')}
              className="px-3 py-1.5 rounded-lg bg-primary text-primary-fg text-xs font-medium hover:opacity-90 transition-opacity cursor-pointer"
            >
              + 添加 SKU
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            {skus.map((sku) => (
              <div
                key={sku.id}
                className="rounded-xl border border-border bg-card px-3 py-2.5 flex items-center justify-between gap-3"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      className={`text-[10px] font-bold px-1.5 py-0.2 rounded-md border shrink-0 ${
                        TIER_BADGE[sku.tier]
                      }`}
                    >
                      {sku.tier}
                    </span>
                    <span className="text-xs font-semibold text-foreground truncate">
                      {sku.name}
                    </span>
                  </div>
                  <div className="text-[11px] font-mono text-fg-muted">
                    {sku.code} · 日预算 ${sku.budgetDailyUsd}
                  </div>
                </div>

                <div className="text-right shrink-0">
                  <div className="text-xs font-semibold font-mono text-success-fg">
                    {Math.round(sku.grossMarginRate * 100)}%
                  </div>
                  <div className="text-[10px] text-fg-muted">毛利率</div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Material Shortcut */}
      <section className="space-y-2">
        <div className="flex items-center gap-1.5">
          <Package className="w-3.5 h-3.5 text-info-fg" />
          <h3 className="text-xs font-semibold text-foreground">素材与竞品蓝图</h3>
        </div>
        <div className="rounded-xl border border-border bg-card p-3 flex items-center justify-between gap-3 flex-wrap">
          <div className="min-w-0 space-y-0.5">
            <div className="text-xs font-medium text-foreground">
              已导入 {assets.length} 个素材 · {benchmarks.length} 份竞品蓝图
            </div>
            <p className="text-[11px] text-fg-muted">
              在全局素材与资料库中统一筛选、导入实拍或复用竞品分镜蓝图。
            </p>
          </div>
          <button
            type="button"
            onClick={handleOpenAssetLibrary}
            className="px-3 py-1.5 rounded-lg bg-primary text-primary-fg text-xs font-medium hover:opacity-90 flex items-center gap-1.5 transition-opacity cursor-pointer shrink-0"
          >
            <FolderArchive className="w-3.5 h-3.5" />
            在素材与资料库中查看
          </button>
        </div>
      </section>
    </div>
  )
}
