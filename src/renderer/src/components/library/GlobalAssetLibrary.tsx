import { useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  AlertTriangle,
  Clapperboard,
  FileAudio,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Upload,
  Video,
  X
} from 'lucide-react'
import { platformDisplayLabel } from '@shared/platform-registry'
import type {
  Asset,
  AssetVerificationStatus,
  Benchmark,
  CloneMode,
  Platform,
  Project,
  StoryboardBlueprint
} from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useGlobalPortfolioStore } from '@renderer/store/useGlobalPortfolioStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'

type LibraryCategory =
  | 'all'
  | 'raw_footage'
  | 'product_image'
  | 'benchmarks'
  | 'outputs'

const CATEGORY_TABS: { id: LibraryCategory; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'raw_footage', label: '工厂实拍' },
  { id: 'product_image', label: '商品图' },
  { id: 'benchmarks', label: '竞品与分镜蓝图' },
  { id: 'outputs', label: '成片与剪映草稿' }
]

const ASSET_KIND_LABEL: Record<Asset['kind'], string> = {
  raw_footage: '工厂实拍',
  product_image: '商品图',
  generated_video: '生成成片',
  jianying_draft: '剪映草稿',
  audio: '音频素材',
  document: '文档交付',
  text: '文本交付',
  image: '图片交付',
  structured_data: '结构化数据',
  content_package: '内容包'
}

const VERIFICATION_META: Record<
  AssetVerificationStatus,
  { label: string; className: string }
> = {
  verified: {
    label: '已核验',
    className: 'bg-success-surface text-success-fg border-border'
  },
  pending_verification: {
    label: '待核验',
    className: 'bg-warning-surface text-warning-fg border-border'
  },
  missing_source: {
    label: '源文件缺失',
    className: 'bg-danger-surface text-danger-fg border-border'
  },
  unplayable: {
    label: '不可播放',
    className: 'bg-danger-surface text-danger-fg border-border'
  }
}

function toMediaUrl(absPath: string): string {
  return `ade-media://local?path=${encodeURIComponent(absPath)}`
}

function getFileBasename(filePath: string): string {
  const parts = filePath.split(/[\\/]/)
  return parts[parts.length - 1] || filePath
}

function detectAssetKind(filePath: string): Asset['kind'] {
  const lower = filePath.toLowerCase()
  if (
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg') ||
    lower.endsWith('.png') ||
    lower.endsWith('.webp')
  ) {
    return 'product_image'
  }
  return 'raw_footage'
}

function isRemoteUrl(pathOrUrl: string): boolean {
  return /^https?:\/\//i.test(pathOrUrl.trim())
}

function parseBlueprintSafe(raw: string | null | undefined): StoryboardBlueprint | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as StoryboardBlueprint
  } catch {
    return null
  }
}

function formatShortDate(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const min = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${min}`
}

type LibraryEntry =
  | {
      entryType: 'asset'
      key: string
      createdAt: string
      project: Project
      asset: Asset
      skuCode: string | null
      skuName: string | null
    }
  | {
      entryType: 'benchmark'
      key: string
      createdAt: string
      project: Project
      benchmark: Benchmark
      blueprint: StoryboardBlueprint | null
    }

/**
 * Global cross-project asset & benchmark blueprint library (`mainView === 'asset-library'`).
 */
export function GlobalAssetLibrary() {
  const projects = useAdeStore((s) => s.projects)
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const liveAssets = useAdeStore((s) => s.assets)
  const liveBenchmarks = useAdeStore((s) => s.benchmarks)
  const liveSkus = useAdeStore((s) => s.skus)
  const analyzingBusy = useAdeStore((s) => s.analyzingBusy)
  const selectProject = useAdeStore((s) => s.selectProject)
  const selectBenchmark = useAdeStore((s) => s.selectBenchmark)
  const importAsset = useAdeStore((s) => s.importAsset)
  const analyzeBenchmark = useAdeStore((s) => s.analyzeBenchmark)

  const byProjectId = useGlobalPortfolioStore((s) => s.byProjectId)
  const portfolioLoading = useGlobalPortfolioStore((s) => s.loading)

  const projectFilter = useUiShellStore((s) => s.assetLibraryProjectFilter)
  const setProjectFilter = useUiShellStore((s) => s.setAssetLibraryProjectFilter)
  const openRightPanel = useUiShellStore((s) => s.openRightPanel)
  const assetFocus = useUiShellStore((s) => s.assetFocus)
  const openProjectBoard = useUiShellStore((s) => s.openProjectBoard)

  useEffect(() => {
    if (!assetFocus) return
    const el = document.querySelector(`[data-asset-id="${assetFocus.assetId}"]`)
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }, [assetFocus, byProjectId, liveAssets])

  const [category, setCategory] = useState<LibraryCategory>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [importingAssets, setImportingAssets] = useState(false)
  // 导入时同时拷贝一份到项目目录的 assets/（spec §9.2），默认勾上
  const [copyToProject, setCopyToProject] = useState(true)
  const [brokenMedia, setBrokenMedia] = useState<Record<string, boolean>>({})

  // Inline collapsible benchmark analyzer form
  const [showAnalyzeForm, setShowAnalyzeForm] = useState(false)
  const [analyzeProjectId, setAnalyzeProjectId] = useState('')
  const [analyzePlatform, setAnalyzePlatform] = useState<Platform>('tiktok')
  const [analyzeMode, setAnalyzeMode] = useState<CloneMode>('fast')
  const [analyzeTitle, setAnalyzeTitle] = useState('')
  const [analyzeHandle, setAnalyzeHandle] = useState('')
  const [analyzeVideoPath, setAnalyzeVideoPath] = useState('')

  useEffect(() => {
    void useGlobalPortfolioStore.getState().refreshAll(projects)
  }, [projects])

  useEffect(() => {
    if (
      projectFilter !== 'all' &&
      projects.length > 0 &&
      !projects.some((p) => p.id === projectFilter)
    ) {
      setProjectFilter('all')
    }
  }, [projectFilter, projects, setProjectFilter])

  const defaultTargetProjectId = useMemo(() => {
    if (projectFilter !== 'all' && projects.some((p) => p.id === projectFilter)) {
      return projectFilter
    }
    if (selectedProjectId && projects.some((p) => p.id === selectedProjectId)) {
      return selectedProjectId
    }
    return projects[0]?.id ?? ''
  }, [projectFilter, selectedProjectId, projects])

  useEffect(() => {
    if (!analyzeProjectId || !projects.some((p) => p.id === analyzeProjectId)) {
      setAnalyzeProjectId(defaultTargetProjectId)
    }
  }, [analyzeProjectId, defaultTargetProjectId, projects])

  const allEntries = useMemo<LibraryEntry[]>(() => {
    const entries: LibraryEntry[] = []

    for (const project of projects) {
      const isSelected = project.id === selectedProjectId
      const cached = byProjectId[project.id]

      const projectAssets = isSelected ? liveAssets : (cached?.assets ?? [])
      const projectBenchmarks = isSelected
        ? liveBenchmarks
        : (cached?.benchmarks ?? [])
      const projectSkus = isSelected ? liveSkus : (cached?.skus ?? [])
      const skuById = new Map(projectSkus.map((s) => [s.id, s]))

      for (const asset of projectAssets) {
        const linkedSku = asset.skuId ? skuById.get(asset.skuId) : undefined
        entries.push({
          entryType: 'asset',
          key: `asset:${asset.id}`,
          createdAt: asset.createdAt,
          project,
          asset,
          skuCode: linkedSku?.code ?? null,
          skuName: linkedSku?.name ?? null
        })
      }

      for (const benchmark of projectBenchmarks) {
        entries.push({
          entryType: 'benchmark',
          key: `benchmark:${benchmark.id}`,
          createdAt: benchmark.createdAt,
          project,
          benchmark,
          blueprint: parseBlueprintSafe(benchmark.blueprintJson)
        })
      }
    }

    return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }, [
    projects,
    selectedProjectId,
    byProjectId,
    liveAssets,
    liveBenchmarks,
    liveSkus
  ])

  const projectAndSearchEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return allEntries.filter((entry) => {
      if (projectFilter !== 'all' && entry.project.id !== projectFilter) {
        return false
      }
      if (!q) return true

      if (entry.entryType === 'asset') {
        const a = entry.asset
        const haystack = [
          getFileBasename(a.filePath),
          a.filePath,
          a.outputLabel ?? '',
          entry.project.name,
          entry.skuCode ?? '',
          entry.skuName ?? ''
        ]
          .join(' ')
          .toLowerCase()
        return haystack.includes(q)
      }

      const bm = entry.benchmark
      const haystack = [
        bm.title,
        bm.accountHandle ?? '',
        bm.sourceUrl,
        entry.blueprint?.hookSummary ?? '',
        entry.project.name
      ]
        .join(' ')
        .toLowerCase()
      return haystack.includes(q)
    })
  }, [allEntries, projectFilter, searchQuery])

  const categoryCounts = useMemo(() => {
    const counts: Record<LibraryCategory, number> = {
      all: projectAndSearchEntries.length,
      raw_footage: 0,
      product_image: 0,
      benchmarks: 0,
      outputs: 0
    }

    for (const entry of projectAndSearchEntries) {
      if (entry.entryType === 'benchmark') {
        counts.benchmarks += 1
      } else if (entry.asset.kind === 'raw_footage') {
        counts.raw_footage += 1
      } else if (entry.asset.kind === 'product_image') {
        counts.product_image += 1
      } else {
        counts.outputs += 1
      }
    }
    return counts
  }, [projectAndSearchEntries])

  const filteredEntries = useMemo(() => {
    if (category === 'all') return projectAndSearchEntries
    return projectAndSearchEntries.filter((entry) => {
      if (category === 'benchmarks') return entry.entryType === 'benchmark'
      if (entry.entryType !== 'asset') return false
      if (category === 'raw_footage') return entry.asset.kind === 'raw_footage'
      if (category === 'product_image') return entry.asset.kind === 'product_image'
      return (
        entry.asset.kind !== 'raw_footage' && entry.asset.kind !== 'product_image'
      )
    })
  }, [projectAndSearchEntries, category])

  const handleImportAssets = async () => {
    if (!defaultTargetProjectId || importingAssets) return
    const picked = await window.ade.dialog.pickFiles({
      title: '选择工厂实拍视频或商品图片',
      filters: [
        {
          name: 'Media Files',
          extensions: ['mp4', 'mov', 'webm', 'mkv', 'jpg', 'jpeg', 'png', 'webp']
        }
      ],
      multiSelections: true
    })
    if (!picked || picked.length === 0) return

    setImportingAssets(true)
    try {
      for (const filePath of picked) {
        await importAsset({
          projectId: defaultTargetProjectId,
          kind: detectAssetKind(filePath),
          filePath,
          copyToProject
        })
      }
      await useGlobalPortfolioStore.getState().refreshAll(projects)
    } finally {
      setImportingAssets(false)
    }
  }

  const handlePickBenchmarkVideo = async () => {
    const picked = await window.ade.dialog.pickFiles({
      title: '选择竞品爆款视频',
      filters: [{ name: 'Videos', extensions: ['mp4', 'mov', 'webm', 'mkv'] }],
      multiSelections: false
    })
    if (!picked || picked.length === 0) return
    const filePath = picked[0]
    setAnalyzeVideoPath(filePath)
    if (!analyzeTitle.trim()) {
      setAnalyzeTitle(getFileBasename(filePath).replace(/\.[^.]+$/, ''))
    }
  }

  const handleSubmitBenchmark = async (e: FormEvent) => {
    e.preventDefault()
    const targetProjectId = analyzeProjectId || defaultTargetProjectId
    if (!targetProjectId || !analyzeVideoPath.trim() || analyzingBusy) return

    if (useAdeStore.getState().selectedProjectId !== targetProjectId) {
      await selectProject(targetProjectId)
    }

    const result = await analyzeBenchmark({
      projectId: targetProjectId,
      platform: analyzePlatform,
      sourceVideoPath: analyzeVideoPath.trim(),
      title:
        analyzeTitle.trim() ||
        getFileBasename(analyzeVideoPath.trim()).replace(/\.[^.]+$/, ''),
      accountHandle: analyzeHandle.trim() || null,
      cloneMode: analyzeMode
    })

    if (result) {
      setAnalyzeVideoPath('')
      setAnalyzeTitle('')
      setAnalyzeHandle('')
      setShowAnalyzeForm(false)
      await useGlobalPortfolioStore.getState().refreshAll(projects)
    }
  }

  const handleOpenBlueprintEditor = (benchmark: Benchmark) => {
    void (async () => {
      if (useAdeStore.getState().selectedProjectId !== benchmark.projectId) {
        await selectProject(benchmark.projectId)
      }
      selectBenchmark(benchmark.id)
      openRightPanel('blueprint')
    })()
  }

  const handleRevealPath = (filePath: string) => {
    void window.ade.shell.openPath(filePath, true).catch(() => undefined)
  }

  return (
    <div className="flex-1 min-h-0 min-w-0 flex flex-col overflow-hidden bg-background text-foreground">
      {/* Header */}
      <div className="px-5 py-3 border-b border-border bg-background flex items-center justify-between gap-3 flex-wrap shrink-0">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Layers className="w-4 h-4 text-fg-subtle shrink-0" aria-hidden="true" />
            <h1 className="text-sm font-semibold text-foreground truncate">
              素材与资料库
            </h1>
            <span className="px-2 py-0.5 rounded-full text-[11px] font-mono bg-surface text-fg-subtle border border-border">
              {allEntries.length} 项资产
            </span>
          </div>
          <p className="text-[11px] text-fg-muted mt-0.5">
            跨项目实拍素材、商品图、竞品分镜蓝图与生成成片统一检索与复用
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap shrink-0">
          <button
            type="button"
            onClick={() => void useGlobalPortfolioStore.getState().refreshAll(projects)}
            disabled={portfolioLoading}
            className="px-2.5 py-1.5 rounded-lg bg-surface hover:bg-surface-hover border border-border text-xs font-medium text-foreground flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${portfolioLoading ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            刷新
          </button>

          {/* 导入到项目时的拷贝选项（spec §9.2）：默认勾上，可取消 */}
          {defaultTargetProjectId && (
            <label
              className="inline-flex items-center gap-1.5 px-1 text-[11px] text-fg-subtle select-none cursor-pointer"
              title="勾选后会把文件拷贝一份到项目目录的 assets/ 下，登记副本路径；不勾只登记原路径"
            >
              <input
                type="checkbox"
                data-testid="asset-copy-to-project"
                checked={copyToProject}
                onChange={(e) => setCopyToProject(e.target.checked)}
                className="w-3.5 h-3.5 rounded border-border bg-input accent-foreground focus:ring-border-hover focus:ring-offset-0 cursor-pointer"
              />
              同时拷贝一份到项目目录
            </label>
          )}

          <button
            type="button"
            disabled={!defaultTargetProjectId || importingAssets}
            onClick={() => void handleImportAssets()}
            title={
              defaultTargetProjectId
                ? '导入实拍视频或商品图到目标项目'
                : '请先创建一个项目'
            }
            className="px-3 py-1.5 rounded-lg bg-surface hover:bg-surface-hover border border-border disabled:opacity-50 text-xs font-medium text-foreground flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            {importingAssets ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Upload className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            + 导入实拍/商品图
          </button>

          <button
            type="button"
            disabled={projects.length === 0}
            onClick={() => setShowAnalyzeForm((v) => !v)}
            className="px-3 py-1.5 rounded-lg bg-primary text-primary-fg hover:opacity-90 disabled:opacity-50 text-xs font-semibold flex items-center gap-1.5 transition-opacity cursor-pointer"
          >
            <Clapperboard className="w-3.5 h-3.5" aria-hidden="true" />
            + 拆解新竞品视频
          </button>
        </div>
      </div>

      {/* Collapsible Benchmark Analyzer Form */}
      {showAnalyzeForm && (
        <form
          onSubmit={(e) => void handleSubmitBenchmark(e)}
          className="px-5 py-3.5 border-b border-border bg-panel space-y-3 shrink-0"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <Sparkles className="w-3.5 h-3.5 text-warning-fg" aria-hidden="true" />
              <span>拆解新竞品爆款视频（生成分镜蓝图与 Visual Lock）</span>
            </div>
            <button
              type="button"
              onClick={() => setShowAnalyzeForm(false)}
              aria-label="收起拆解表单"
              className="p-1 rounded-md text-fg-subtle hover:text-foreground hover:bg-hover cursor-pointer"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-2.5">
            <select
              aria-label="归属项目"
              value={analyzeProjectId}
              onChange={(e) => setAnalyzeProjectId(e.target.value)}
              className="bg-input border border-border rounded-lg px-2.5 py-1.5 text-xs text-foreground focus:outline-none focus:border-border-hover"
            >
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.market})
                </option>
              ))}
            </select>

            <select
              aria-label="竞品来源平台"
              value={analyzePlatform}
              onChange={(e) => setAnalyzePlatform(e.target.value as Platform)}
              className="bg-input border border-border rounded-lg px-2.5 py-1.5 text-xs text-foreground focus:outline-none focus:border-border-hover"
            >
              <option value="tiktok">TikTok</option>
              <option value="youtube_shorts">YouTube Shorts</option>
            </select>

            <select
              aria-label="复刻模式"
              value={analyzeMode}
              onChange={(e) => setAnalyzeMode(e.target.value as CloneMode)}
              className="bg-input border border-border rounded-lg px-2.5 py-1.5 text-xs text-foreground focus:outline-none focus:border-border-hover"
            >
              <option value="fast">快复刻 Fast</option>
              <option value="pro">S级精刻 Pro</option>
            </select>

            <input
              type="text"
              placeholder="竞品账号（可选）如 @rival_shop"
              value={analyzeHandle}
              onChange={(e) => setAnalyzeHandle(e.target.value)}
              className="bg-input border border-border rounded-lg px-2.5 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none focus:border-border-hover"
            />
          </div>

          <div className="flex items-center gap-2.5 flex-wrap">
            <div className="flex-1 min-w-[220px] flex items-center gap-2">
              <input
                type="text"
                placeholder="本地视频路径..."
                value={analyzeVideoPath}
                onChange={(e) => setAnalyzeVideoPath(e.target.value)}
                required
                className="flex-1 min-w-0 bg-input border border-border rounded-lg px-2.5 py-1.5 text-xs text-foreground placeholder:text-fg-muted font-mono focus:outline-none focus:border-border-hover"
              />
              <button
                type="button"
                onClick={() => void handlePickBenchmarkVideo()}
                className="px-2.5 py-1.5 rounded-lg bg-surface hover:bg-surface-hover border border-border text-xs text-foreground shrink-0 cursor-pointer"
              >
                选择本地视频
              </button>
            </div>

            <input
              type="text"
              placeholder="蓝图标题（默认取文件名）"
              value={analyzeTitle}
              onChange={(e) => setAnalyzeTitle(e.target.value)}
              className="w-56 bg-input border border-border rounded-lg px-2.5 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none focus:border-border-hover"
            />

            <button
              type="submit"
              disabled={!analyzeVideoPath.trim() || analyzingBusy}
              className="px-3.5 py-1.5 rounded-lg bg-primary text-primary-fg hover:opacity-90 disabled:opacity-50 text-xs font-semibold flex items-center gap-1.5 cursor-pointer shrink-0"
            >
              {analyzingBusy ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              {analyzingBusy ? '正在抽帧拆解...' : '开始拆解'}
            </button>
          </div>
        </form>
      )}

      {/* Toolbar: Project selector + Category tabs + Search */}
      <div className="px-5 py-2.5 border-b border-border bg-background flex items-center justify-between gap-3 flex-wrap shrink-0">
        <div className="flex items-center gap-2 flex-wrap min-w-0">
          <select
            aria-label="按项目筛选资料"
            value={projectFilter}
            onChange={(e) => setProjectFilter(e.target.value)}
            className="bg-input border border-border focus:border-border-hover rounded-lg px-2.5 py-1.5 text-xs text-foreground focus:outline-none cursor-pointer"
          >
            <option value="all">全部项目</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.market})
              </option>
            ))}
          </select>

          <div
            role="tablist"
            aria-label="资料分类筛选"
            className="flex items-center gap-1 flex-wrap bg-surface border border-border rounded-lg p-0.5"
          >
            {CATEGORY_TABS.map((tab) => {
              const active = category === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setCategory(tab.id)}
                  className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer ${
                    active
                      ? 'bg-selected text-foreground'
                      : 'text-fg-subtle hover:text-foreground'
                  }`}
                >
                  {tab.label} ({categoryCounts[tab.id]})
                </button>
              )
            })}
          </div>
        </div>

        <div className="relative w-64 max-w-full">
          <Search
            className="w-3.5 h-3.5 text-fg-muted absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索文件名、SKU、蓝图标题..."
            className="w-full bg-input border border-border focus:border-border-hover rounded-lg pl-8 pr-3 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none"
          />
        </div>
      </div>

      {/* Responsive Card Grid */}
      <div className="flex-1 min-h-0 overflow-y-auto p-5">
        {filteredEntries.length === 0 ? (
          <div className="h-full min-h-[260px] flex items-center justify-center">
            <div className="max-w-md w-full rounded-2xl border border-dashed border-border bg-panel p-8 text-center space-y-2.5">
              <Film className="w-9 h-9 text-fg-muted mx-auto" aria-hidden="true" />
              <div className="text-xs font-semibold text-foreground">
                暂无匹配的素材或竞品蓝图
              </div>
              <p className="text-[11px] text-fg-muted leading-relaxed">
                你可以导入工厂实拍视频、商品图片，或拆解竞品爆款视频生成可复用的分镜蓝图。
              </p>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
            {filteredEntries.map((entry) => {
              if (entry.entryType === 'benchmark') {
                const { benchmark, blueprint, project } = entry
                const shotCount = blueprint?.shots?.length ?? 0
                const firstKeyframe =
                  blueprint?.shots?.find((s) => Boolean(s.keyframePath))
                    ?.keyframePath ?? null
                const localSource = !isRemoteUrl(benchmark.sourceUrl)
                const thumbBroken = Boolean(brokenMedia[entry.key])

                return (
                  <article
                    key={entry.key}
                    className="rounded-xl border border-border bg-card overflow-hidden flex flex-col hover:border-border-hover transition-colors"
                  >
                    {/* Preview */}
                    <div className="h-36 bg-surface border-b border-border relative flex items-center justify-center overflow-hidden">
                      {firstKeyframe && !thumbBroken ? (
                        <img
                          src={toMediaUrl(firstKeyframe)}
                          alt={benchmark.title}
                          loading="lazy"
                          onError={() =>
                            setBrokenMedia((prev) => ({ ...prev, [entry.key]: true }))
                          }
                          className="w-full h-full object-cover"
                        />
                      ) : localSource && !thumbBroken ? (
                        <video
                          controls
                          playsInline
                          preload="metadata"
                          src={toMediaUrl(benchmark.sourceUrl)}
                          onError={() =>
                            setBrokenMedia((prev) => ({ ...prev, [entry.key]: true }))
                          }
                          className="w-full h-full object-cover bg-black/30"
                        />
                      ) : (
                        <div className="flex flex-col items-center gap-1.5 text-fg-muted px-3 text-center">
                          <Clapperboard className="w-7 h-7" aria-hidden="true" />
                          <span className="text-[11px]">竞品分镜蓝图</span>
                        </div>
                      )}

                      <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-popover/90 text-foreground border border-border uppercase">
                        {platformDisplayLabel(benchmark.platform, 'YT Shorts')} ·{' '}
                        {benchmark.cloneMode}
                      </span>
                    </div>

                    {/* Content */}
                    <div className="p-3 flex-1 flex flex-col justify-between gap-2.5 min-w-0">
                      <div className="space-y-1.5 min-w-0">
                        <div className="flex items-center gap-1 flex-wrap">
                          <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-md bg-selected text-foreground border border-border truncate max-w-[140px]">
                            {project.name}
                          </span>
                          <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-info-surface text-info-fg border border-border font-mono">
                            {shotCount} 镜
                          </span>
                          {blueprint?.videoMeta?.durationSec ? (
                            <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-surface text-fg-subtle border border-border font-mono">
                              {blueprint.videoMeta.durationSec.toFixed(1)}s
                            </span>
                          ) : null}
                        </div>

                        <h3
                          className="text-xs font-semibold text-foreground truncate"
                          title={benchmark.title}
                        >
                          {benchmark.title}
                        </h3>

                        <p className="text-[11px] text-fg-subtle line-clamp-2 leading-relaxed">
                          {blueprint?.hookSummary?.trim() ||
                            (benchmark.accountHandle
                              ? `来源账号：${benchmark.accountHandle}`
                              : '点击下方按钮在右侧检视器微调分镜与替换实拍素材')}
                        </p>
                      </div>

                      <div className="pt-2 border-t border-border flex items-center justify-between gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleOpenBlueprintEditor(benchmark)}
                          className="flex-1 px-2.5 py-1.5 rounded-lg bg-primary text-primary-fg hover:opacity-90 text-[11px] font-semibold truncate transition-opacity cursor-pointer"
                        >
                          🎬 微调分镜与合成
                        </button>
                        {localSource && (
                          <button
                            type="button"
                            onClick={() => handleRevealPath(benchmark.sourceUrl)}
                            title="在文件夹中显示源视频"
                            aria-label="在文件夹中显示源视频"
                            className="p-1.5 rounded-lg bg-surface hover:bg-surface-hover border border-border text-fg-subtle hover:text-foreground transition-colors cursor-pointer shrink-0"
                          >
                            <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                )
              }

              const { asset, project, skuCode } = entry
              const fileName = getFileBasename(asset.filePath)
              const verMeta = VERIFICATION_META[asset.verificationStatus]
              const isMediaBroken = Boolean(brokenMedia[entry.key])
              const isUnavailable =
                asset.verificationStatus === 'missing_source' ||
                asset.verificationStatus === 'unplayable' ||
                isMediaBroken

              const isFocused = assetFocus?.assetId === asset.id

              return (
                <article
                  key={entry.key}
                  data-asset-id={asset.id}
                  className={`rounded-xl border bg-card overflow-hidden flex flex-col transition-colors ${
                    isFocused
                      ? 'border-primary ring-2 ring-primary/40'
                      : 'border-border hover:border-border-hover'
                  }`}
                >
                  {/* Media Preview */}
                  <div className="h-36 bg-surface border-b border-border relative flex items-center justify-center overflow-hidden">
                    {isUnavailable ? (
                      <div className="flex flex-col items-center gap-1.5 text-danger-fg px-3 text-center">
                        <AlertTriangle className="w-6 h-6" aria-hidden="true" />
                        <span className="text-[11px]">
                          {isMediaBroken ? '媒体预览不可用' : verMeta.label}
                        </span>
                      </div>
                    ) : asset.kind === 'product_image' || asset.kind === 'image' ? (
                      <img
                        src={toMediaUrl(asset.filePath)}
                        alt={fileName}
                        loading="lazy"
                        onError={() =>
                          setBrokenMedia((prev) => ({ ...prev, [entry.key]: true }))
                        }
                        className="w-full h-full object-cover"
                      />
                    ) : asset.kind === 'raw_footage' ||
                      asset.kind === 'generated_video' ? (
                      <video
                        controls
                        playsInline
                        preload="metadata"
                        src={toMediaUrl(asset.filePath)}
                        onError={() =>
                          setBrokenMedia((prev) => ({ ...prev, [entry.key]: true }))
                        }
                        className="w-full h-full object-cover bg-black/30"
                      />
                    ) : asset.kind === 'audio' ? (
                      <div className="flex flex-col items-center gap-1.5 text-fg-muted">
                        <FileAudio className="w-7 h-7" aria-hidden="true" />
                        <span className="text-[11px]">音频素材</span>
                      </div>
                    ) : asset.kind === 'document' || asset.kind === 'text' ? (
                      <div className="flex flex-col items-center gap-1.5 text-fg-muted px-3 text-center">
                        <span className="text-[11px]">文本交付，待人工验收</span>
                      </div>
                    ) : asset.kind === 'structured_data' ? (
                      <div className="flex flex-col items-center gap-1.5 text-fg-muted px-3 text-center">
                        <span className="text-[11px]">结构化数据交付</span>
                      </div>
                    ) : asset.kind === 'content_package' ? (
                      <div className="flex flex-col items-center gap-1.5 text-fg-muted px-3 text-center">
                        <span className="text-[11px]">内容包，待人工验收</span>
                      </div>
                    ) : (
                      <div className="flex flex-col items-center gap-1.5 text-fg-muted">
                        <FolderOpen className="w-7 h-7" aria-hidden="true" />
                        <span className="text-[11px]">剪映草稿目录</span>
                      </div>
                    )}

                    <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded-md text-[10px] font-medium bg-popover/90 text-foreground border border-border inline-flex items-center gap-1">
                      {asset.kind === 'product_image' || asset.kind === 'image' ? (
                        <ImageIcon className="w-3 h-3" aria-hidden="true" />
                      ) : asset.kind === 'raw_footage' ||
                        asset.kind === 'generated_video' ? (
                        <Video className="w-3 h-3" aria-hidden="true" />
                      ) : null}
                      {ASSET_KIND_LABEL[asset.kind]}
                    </span>
                  </div>

                  {/* Body */}
                  <div className="p-3 flex-1 flex flex-col justify-between gap-2.5 min-w-0">
                    <div className="space-y-1.5 min-w-0">
                      <div className="flex items-center gap-1 flex-wrap">
                        <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-md bg-selected text-foreground border border-border truncate max-w-[130px]">
                          {project.name}
                        </span>
                        {skuCode && (
                          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-warning-surface text-warning-fg border border-border">
                            {skuCode}
                          </span>
                        )}
                        <span
                          className={`text-[10px] px-1.5 py-0.5 rounded-md border ${verMeta.className}`}
                        >
                          {verMeta.label}
                        </span>
                      </div>

                      <h3
                        className="text-xs font-semibold text-foreground truncate font-mono"
                        title={asset.filePath}
                      >
                        {fileName}
                      </h3>

                      <div className="flex items-center justify-between gap-2 text-[10px] text-fg-muted">
                        <span className="truncate">
                          {asset.outputLabel || `v${asset.versionNo}`}
                        </span>
                        <span className="font-mono shrink-0">
                          {asset.durationMs
                            ? `${(asset.durationMs / 1000).toFixed(1)}s · `
                            : ''}
                          {formatShortDate(asset.createdAt)}
                        </span>
                      </div>
                    </div>

                    <div className="pt-2 border-t border-border flex items-center justify-between gap-2 flex-wrap">
                      <span
                        className="text-[10px] text-fg-muted font-mono truncate flex-1 min-w-0"
                        title={asset.filePath}
                      >
                        {asset.filePath}
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {asset.taskId && (
                          <button
                            type="button"
                            data-testid={`asset-open-task-${asset.id}`}
                            onClick={() => {
                              const open = () => {
                                openProjectBoard('board')
                                useAdeStore.getState().selectTask(asset.taskId!)
                              }
                              if (selectedProjectId === project.id) {
                                open()
                              } else {
                                void selectProject(project.id).then(open)
                              }
                            }}
                            className="px-2 py-1 rounded-md bg-surface hover:bg-surface-hover border border-border text-[11px] text-info-fg inline-flex items-center gap-1 transition-colors cursor-pointer"
                          >
                            查看关联任务
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleRevealPath(asset.filePath)}
                          title="在文件夹中显示"
                          aria-label={`在文件夹中显示 ${fileName}`}
                          className="px-2 py-1 rounded-md bg-surface hover:bg-surface-hover border border-border text-[11px] text-foreground inline-flex items-center gap-1 transition-colors cursor-pointer shrink-0"
                        >
                          <FolderOpen className="w-3 h-3" aria-hidden="true" />
                          打开目录
                        </button>
                      </div>
                    </div>
                  </div>
                </article>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
