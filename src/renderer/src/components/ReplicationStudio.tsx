import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clapperboard,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  Link2,
  Loader2,
  Lock,
  MessageSquarePlus,
  PlayCircle,
  RefreshCw,
  Save,
  Sparkles,
  Upload,
  Video
} from 'lucide-react'
import type {
  Asset,
  CloneMode,
  Platform,
  ShotNarrativeRole,
  ShotSlotType,
  StoryboardBlueprint,
  StoryboardShot,
  VisualLock
} from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'

export function toMediaUrl(absPath: string): string {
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

function parseJsonSafe<T>(raw: string | null | undefined): T | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

const ROLE_META: Record<ShotNarrativeRole, { label: string; className: string }> = {
  hook: {
    label: '黄金钩子',
    className: 'bg-warning-surface text-warning-fg border-warning-fg/30'
  },
  pain_point: {
    label: '痛点共鸣',
    className: 'bg-danger-surface text-danger-fg border-danger-fg/30'
  },
  product_demo: {
    label: '产品演示',
    className: 'bg-success-surface text-success-fg border-success-fg/30'
  },
  social_proof: {
    label: '信任背书',
    className: 'bg-info-surface text-info-fg border-info-fg/30'
  },
  cta: {
    label: '行动号召',
    className:
      'bg-violet-500/15 text-violet-300 border-violet-500/30 [.theme-light_&]:bg-violet-50 [.theme-light_&]:text-violet-700 [.theme-light_&]:border-violet-200'
  }
}

const SLOT_TYPE_OPTIONS: { value: ShotSlotType; label: string }[] = [
  { value: 'factory_footage_slot', label: '工厂实拍替换槽 (factory)' },
  { value: 'ai_generated', label: 'AI 视频生成 (ai_gen)' },
  { value: 'image_to_video', label: '图生视频 (img2vid)' }
]

interface AssetMetadata {
  benchmarkId?: string
  engine?: '4a_capcut_script' | 'builtin_ffmpeg'
  jianyingDraftDir?: string | null
  jianyingVerified?: boolean
  warnings?: string[]
  shotsRendered?: number
}

function getOutputLabelBadgeClass(label: string): string {
  if (label.includes('可编辑剪映草稿')) {
    return 'bg-success-surface text-success-fg border-success-fg/30'
  }
  if (label.includes('FFmpeg') || label.includes('成片')) {
    return 'bg-info-surface text-info-fg border-info-fg/30'
  }
  if (label.includes('降级') || label.includes('素材包')) {
    return 'bg-warning-surface text-warning-fg border-warning-fg/30'
  }
  return 'bg-surface text-fg-subtle border-border'
}

export function ReplicationStudio() {
  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const selectedAccountId = useAdeStore((s) => s.selectedAccountId)
  const skus = useAdeStore((s) => s.skus)
  const tasks = useAdeStore((s) => s.tasks)
  const assets = useAdeStore((s) => s.assets)
  const benchmarks = useAdeStore((s) => s.benchmarks)
  const selectedBenchmarkId = useAdeStore((s) => s.selectedBenchmarkId)
  const runtimes = useAdeStore((s) => s.runtimes)
  const lastCloneResult = useAdeStore((s) => s.lastCloneResult)
  const replicationBusy = useAdeStore((s) => s.replicationBusy)
  const analyzingBusy = useAdeStore((s) => s.analyzingBusy)
  const importAsset = useAdeStore((s) => s.importAsset)
  const analyzeBenchmark = useAdeStore((s) => s.analyzeBenchmark)
  const selectBenchmark = useAdeStore((s) => s.selectBenchmark)
  const updateBlueprint = useAdeStore((s) => s.updateBlueprint)
  const runReplication = useAdeStore((s) => s.runReplication)

  const [platform, setPlatform] = useState<Platform>('tiktok')
  const [cloneMode, setCloneMode] = useState<CloneMode>('fast')
  const [selectedSkuId, setSelectedSkuId] = useState<string>('')
  const [linkedTaskId, setLinkedTaskId] = useState<string>('')
  const [importingAssets, setImportingAssets] = useState(false)
  // 导入工厂实拍时同时拷贝一份到项目目录的 assets/（spec §9.2），默认勾上
  const [copyToProject, setCopyToProject] = useState(true)
  const [savingBlueprint, setSavingBlueprint] = useState(false)
  const [rerenderingShotId, setRerenderingShotId] = useState<string | null>(null)
  const [blueprintDraft, setBlueprintDraft] = useState<StoryboardBlueprint | null>(null)
  const [isDirty, setIsDirty] = useState(false)
  const [savedToast, setSavedToast] = useState(false)
  const [failedThumbnails, setFailedThumbnails] = useState<Record<string, boolean>>({})
  const [renderVersion, setRenderVersion] = useState(0)
  const [enableAiMediaGen, setEnableAiMediaGen] = useState(false)

  const previewSectionRef = useRef<HTMLDivElement | null>(null)

  const mmxAvailable = useMemo(
    () => runtimes.some((r) => r.id === 'cli_mmx' && r.available),
    [runtimes]
  )
  const effectiveEnableAiMediaGen = mmxAvailable && enableAiMediaGen

  const selectedBenchmark = useMemo(
    () => benchmarks.find((b) => b.id === selectedBenchmarkId) ?? benchmarks[0] ?? null,
    [benchmarks, selectedBenchmarkId]
  )

  const contentTasks = useMemo(
    () => tasks.filter((t) => t.taskType === 'content' && t.status !== 'cancelled'),
    [tasks]
  )

  // Keep selectedSkuId valid when switching projects
  useEffect(() => {
    if (selectedSkuId && !skus.some((s) => s.id === selectedSkuId)) {
      setSelectedSkuId('')
    }
  }, [skus, selectedSkuId])

  // Keep linkedTaskId valid when switching projects or updating tasks
  useEffect(() => {
    if (linkedTaskId && !contentTasks.some((t) => t.id === linkedTaskId)) {
      setLinkedTaskId('')
    }
  }, [contentTasks, linkedTaskId])

  // Sync local editable blueprint whenever selected benchmark changes
  useEffect(() => {
    if (!selectedBenchmark) {
      setBlueprintDraft(null)
      setIsDirty(false)
      return
    }
    const parsed = parseJsonSafe<StoryboardBlueprint>(selectedBenchmark.blueprintJson)
    setBlueprintDraft(parsed)
    setIsDirty(false)
    setFailedThumbnails({})
  }, [selectedBenchmark?.id, selectedBenchmark?.blueprintJson])

  // Factory bindable assets (raw_footage + product_image)
  const factoryAssets = useMemo(
    () =>
      assets.filter(
        (a) => a.kind === 'raw_footage' || a.kind === 'product_image'
      ),
    [assets]
  )

  const rawFootageCount = useMemo(
    () => assets.filter((a) => a.kind === 'raw_footage').length,
    [assets]
  )

  const productImageCount = useMemo(
    () => assets.filter((a) => a.kind === 'product_image').length,
    [assets]
  )

  const visualLock: VisualLock | null = useMemo(() => {
    if (blueprintDraft?.visualLock) return blueprintDraft.visualLock
    return parseJsonSafe<VisualLock>(selectedBenchmark?.visualLockJson)
  }, [blueprintDraft?.visualLock, selectedBenchmark?.visualLockJson])

  // Determine preview output: prefer matching lastCloneResult, otherwise latest generated_video asset for this benchmark
  const activeOutput = useMemo(() => {
    if (!selectedBenchmark) return null

    if (lastCloneResult && lastCloneResult.benchmarkId === selectedBenchmark.id) {
      return {
        mp4Path: lastCloneResult.mp4Path,
        jianyingDraftDir: lastCloneResult.jianyingDraftDir,
        engine: lastCloneResult.engine,
        warnings: lastCloneResult.warnings,
        shotsRendered: lastCloneResult.shotsRendered,
        versionNo: lastCloneResult.versionNo,
        outputLabel: lastCloneResult.outputLabel,
        jianyingVerified: lastCloneResult.jianyingVerified,
        source: 'latest_run' as const
      }
    }

    const sortByVersionDesc = (a: Asset, b: Asset) => {
      if (b.versionNo !== a.versionNo) return b.versionNo - a.versionNo
      return b.createdAt.localeCompare(a.createdAt)
    }

    const generatedVideos = assets
      .filter((a) => a.kind === 'generated_video')
      .sort(sortByVersionDesc)
    const draftAssets = assets
      .filter((a) => a.kind === 'jianying_draft')
      .sort(sortByVersionDesc)

    const matchingVideo =
      generatedVideos.find((a) => {
        const meta = parseJsonSafe<AssetMetadata>(a.metadataJson)
        return meta?.benchmarkId === selectedBenchmark.id
      }) ?? null

    const matchingDraft =
      draftAssets.find((a) => {
        const meta = parseJsonSafe<AssetMetadata>(a.metadataJson)
        return meta?.benchmarkId === selectedBenchmark.id
      }) ?? null

    if (!matchingVideo && !matchingDraft) return null

    const videoMeta = parseJsonSafe<AssetMetadata>(matchingVideo?.metadataJson)
    const draftMeta = parseJsonSafe<AssetMetadata>(matchingDraft?.metadataJson)
    const resolvedEngine = videoMeta?.engine ?? draftMeta?.engine ?? 'builtin_ffmpeg'
    const resolvedOutputLabel =
      matchingDraft?.outputLabel ??
      matchingVideo?.outputLabel ??
      (resolvedEngine === '4a_capcut_script' ? '可编辑剪映草稿' : 'FFmpeg 成片')
    const resolvedJianyingVerified =
      typeof draftMeta?.jianyingVerified === 'boolean'
        ? draftMeta.jianyingVerified
        : Boolean(
            matchingDraft &&
              matchingDraft.outputLabel?.includes('可编辑剪映草稿') &&
              matchingDraft.verificationStatus === 'verified'
          )

    return {
      mp4Path: matchingVideo?.filePath ?? null,
      jianyingDraftDir:
        videoMeta?.jianyingDraftDir ?? matchingDraft?.filePath ?? null,
      engine: resolvedEngine,
      warnings: videoMeta?.warnings ?? [],
      shotsRendered: videoMeta?.shotsRendered ?? null,
      versionNo: matchingVideo?.versionNo ?? matchingDraft?.versionNo ?? 1,
      outputLabel: resolvedOutputLabel,
      jianyingVerified: resolvedJianyingVerified,
      source: 'asset_history' as const
    }
  }, [selectedBenchmark, lastCloneResult, assets])

  const handleImportBenchmarkVideo = async () => {
    if (!selectedProjectId || analyzingBusy) return
    const picked = await window.ade.dialog.pickFiles({
      title: '选择竞品爆款视频',
      filters: [{ name: 'Videos', extensions: ['mp4', 'mov', 'webm', 'mkv'] }],
      multiSelections: false
    })
    if (!picked || picked.length === 0) return
    const filePath = picked[0]
    await analyzeBenchmark({
      projectId: selectedProjectId,
      platform,
      sourceVideoPath: filePath,
      title: getFileBasename(filePath).replace(/\.[^.]+$/, ''),
      cloneMode
    })
  }

  const handleImportFactoryAssets = async () => {
    if (!selectedProjectId || importingAssets) return
    const picked = await window.ade.dialog.pickFiles({
      title: '选择工厂实拍素材（视频/图片）',
      filters: [
        {
          name: 'Factory Media',
          extensions: ['mp4', 'mov', 'jpg', 'jpeg', 'png', 'webp']
        }
      ],
      multiSelections: true
    })
    if (!picked || picked.length === 0) return

    setImportingAssets(true)
    try {
      for (const filePath of picked) {
        await importAsset({
          projectId: selectedProjectId,
          skuId: selectedSkuId || null,
          kind: detectAssetKind(filePath),
          filePath,
          copyToProject
        })
      }
    } finally {
      setImportingAssets(false)
    }
  }

  const updateShotInDraft = (
    shotId: string,
    patch: Partial<StoryboardShot>,
    persistImmediately = false
  ) => {
    if (!blueprintDraft || !selectedBenchmark) return
    const previousBlueprint = blueprintDraft
    const nextBlueprint: StoryboardBlueprint = {
      ...blueprintDraft,
      shots: blueprintDraft.shots.map((s) =>
        s.shotId === shotId ? { ...s, ...patch } : s
      )
    }
    setBlueprintDraft(nextBlueprint)
    setIsDirty(!persistImmediately)

    if (persistImmediately) {
      void updateBlueprint(selectedBenchmark.id, nextBlueprint).then((updated) => {
        // Persist-first is only "clean" when the write actually landed;
        // otherwise roll the draft back to the last known saved state and
        // keep it dirty so the UI never claims a sync that didn't happen.
        if (!updated) {
          setBlueprintDraft(previousBlueprint)
          setIsDirty(true)
        }
      })
    }
  }

  const handleSaveBlueprint = async () => {
    if (!selectedBenchmark || !blueprintDraft || savingBlueprint) return
    setSavingBlueprint(true)
    try {
      const updated = await updateBlueprint(selectedBenchmark.id, blueprintDraft)
      if (updated) {
        setIsDirty(false)
        setSavedToast(true)
        window.setTimeout(() => setSavedToast(false), 1800)
      }
    } finally {
      setSavingBlueprint(false)
    }
  }

  const handleRerenderShot = async (shotId: string) => {
    if (!selectedProjectId || !selectedBenchmark || !blueprintDraft || replicationBusy) return
    setRerenderingShotId(shotId)
    try {
      // Abort re-render when the draft save fails — rendering with the stale
      // server-side blueprint would silently drop the user's shot edits.
      const saved = await updateBlueprint(selectedBenchmark.id, blueprintDraft)
      if (!saved) {
        return
      }
      setIsDirty(false)
      const res = await runReplication({
        projectId: selectedProjectId,
        benchmarkId: selectedBenchmark.id,
        taskId: linkedTaskId || null,
        skuId: selectedSkuId || null,
        accountTrackId: selectedAccountId ?? null,
        targetShotId: shotId,
        exportTarget: 'both',
        enableAiMediaGen: effectiveEnableAiMediaGen,
        mediaRuntimeId: effectiveEnableAiMediaGen ? 'cli_mmx' : null
      })
      if (res) {
        setRenderVersion((v) => v + 1)
        window.requestAnimationFrame(() => {
          previewSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
        })
      }
    } finally {
      setRerenderingShotId(null)
    }
  }

  const handleRunFullReplication = async () => {
    if (!selectedProjectId || !selectedBenchmark || replicationBusy) return
    if (blueprintDraft && isDirty) {
      await updateBlueprint(selectedBenchmark.id, blueprintDraft)
      setIsDirty(false)
    }
    const res = await runReplication({
      projectId: selectedProjectId,
      benchmarkId: selectedBenchmark.id,
      taskId: linkedTaskId || null,
      skuId: selectedSkuId || null,
      accountTrackId: selectedAccountId ?? null,
      exportTarget: 'both',
      enableAiMediaGen: effectiveEnableAiMediaGen,
      mediaRuntimeId: effectiveEnableAiMediaGen ? 'cli_mmx' : null
    })
    if (res) {
      setRenderVersion((v) => v + 1)
      window.requestAnimationFrame(() => {
        previewSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      })
    }
  }

  const factorySlotCount = useMemo(
    () =>
      blueprintDraft?.shots.filter((s) => s.slotType === 'factory_footage_slot')
        .length ?? 0,
    [blueprintDraft]
  )

  const boundSlotCount = useMemo(
    () => blueprintDraft?.shots.filter((s) => Boolean(s.boundAssetId)).length ?? 0,
    [blueprintDraft]
  )

  if (!selectedProjectId) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-6 text-center bg-background text-fg-muted">
        <Film className="w-10 h-10 mb-3 text-fg-muted" />
        <div className="text-sm font-medium text-foreground mb-1">
          请先选择或创建项目
        </div>
        <p className="text-xs text-fg-subtle max-w-xs leading-relaxed">
          选定项目后即可在爆款复刻工坊中导入竞品爆款视频、绑定工厂实拍素材并双导出成片与剪映草稿。
        </p>
      </div>
    )
  }

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-background text-foreground">
      {/* Top Action Bar */}
      <div className="p-3 border-b border-border bg-panel space-y-2.5 shrink-0">
        {/* Row 1: Mode, Platform, Optional SKU */}
        <div className="flex items-center gap-2 flex-wrap">
          {/* Platform selector */}
          <select
            value={platform}
            onChange={(e) => setPlatform(e.target.value as Platform)}
            className="bg-input border border-border rounded-lg px-2 py-1 text-xs text-foreground focus:outline-none focus:border-border-hover cursor-pointer"
            title="目标平台"
          >
            <option value="tiktok">TikTok</option>
            <option value="youtube_shorts">YouTube Shorts</option>
          </select>

          {/* Fast / Pro mode toggle */}
          <div className="inline-flex rounded-lg bg-surface border border-border p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setCloneMode('fast')}
              className={`px-2 py-0.5 rounded-md transition-colors cursor-pointer ${
                cloneMode === 'fast'
                  ? 'bg-primary text-primary-fg font-medium'
                  : 'text-fg-subtle hover:text-foreground'
              }`}
              title="快复刻模式（默认，适合快速测款）"
            >
              快复刻 Fast
            </button>
            <button
              type="button"
              onClick={() => setCloneMode('pro')}
              className={`px-2 py-0.5 rounded-md transition-colors cursor-pointer ${
                cloneMode === 'pro'
                  ? 'bg-warning-surface text-warning-fg font-semibold'
                  : 'text-fg-subtle hover:text-foreground'
              }`}
              title="S 级精复刻模式（深度分镜与控制）"
            >
              S级精刻 Pro
            </button>
          </div>

          {/* Optional SKU Binding */}
          {skus.length > 0 && (
            <select
              value={selectedSkuId}
              onChange={(e) => setSelectedSkuId(e.target.value)}
              className="flex-1 min-w-[120px] bg-input border border-border rounded-lg px-2 py-1 text-xs text-foreground focus:outline-none focus:border-border-hover cursor-pointer truncate"
              title="绑定素材与复刻产物到指定 SKU（可选）"
            >
              <option value="">不限 SKU（项目通用）</option>
              {skus.map((sku) => (
                <option key={sku.id} value={sku.id}>
                  [{sku.tier}] {sku.code} · {sku.name}
                </option>
              ))}
            </select>
          )}

          {/* Optional Linked Content Task */}
          <div className="flex items-center gap-1.5 flex-1 min-w-[180px]">
            <Link2 className="w-3.5 h-3.5 text-info-fg shrink-0" />
            <select
              aria-label="关联交付任务"
              value={linkedTaskId}
              onChange={(e) => setLinkedTaskId(e.target.value)}
              className={`flex-1 min-w-0 rounded-lg px-2 py-1 text-xs border focus:outline-none cursor-pointer truncate ${
                linkedTaskId
                  ? 'bg-info-surface border-info-fg/40 text-info-fg focus:border-info-fg'
                  : 'bg-input border-border text-foreground focus:border-border-hover'
              }`}
              title="选择内容生产任务，导出后自动生成关联产物版本"
            >
              <option value="" className="bg-popover text-foreground">
                关联交付任务：不关联（可选）
              </option>
              {contentTasks.map((t) => (
                <option key={t.id} value={t.id} className="bg-popover text-foreground">
                  [{t.priority}] {t.title}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Row 2: Action buttons + Factory Asset Counter */}
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            disabled={analyzingBusy}
            onClick={() => void handleImportBenchmarkVideo()}
            className="px-3 py-1.5 rounded-lg bg-primary hover:opacity-90 disabled:opacity-50 text-primary-fg text-xs font-medium flex items-center gap-1.5 transition-opacity cursor-pointer shadow-sm"
          >
            {analyzingBusy ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Clapperboard className="w-3.5 h-3.5" />
            )}
            {analyzingBusy ? '正在 1fps 抽帧拆解...' : '导入竞品爆款视频'}
          </button>

          {/* 导入到项目时的拷贝选项（spec §9.2）：默认勾上，可取消 */}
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

          <button
            type="button"
            disabled={importingAssets}
            onClick={() => void handleImportFactoryAssets()}
            className="px-3 py-1.5 rounded-lg bg-success-surface hover:opacity-90 border border-success-fg/30 disabled:opacity-50 text-success-fg text-xs font-medium flex items-center gap-1.5 transition-opacity cursor-pointer"
          >
            {importingAssets ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Upload className="w-3.5 h-3.5" />
            )}
            导入工厂实拍素材
          </button>

          <div className="ml-auto flex items-center gap-1.5 text-[11px] text-fg-subtle">
            <span
              className="px-2 py-0.5 rounded-md bg-surface border border-border flex items-center gap-1"
              title="已导入的工厂实拍视频素材数量"
            >
              <Video className="w-3 h-3 text-success-fg" />
              实拍 <strong className="text-foreground">{rawFootageCount}</strong>
            </span>
            <span
              className="px-2 py-0.5 rounded-md bg-surface border border-border flex items-center gap-1"
              title="已导入的商品实拍图片素材数量"
            >
              <ImageIcon className="w-3 h-3 text-info-fg" />
              商品图 <strong className="text-foreground">{productImageCount}</strong>
            </span>
          </div>
        </div>
      </div>

      {/* Main Scrollable Studio Body */}
      <div className="flex-1 overflow-y-auto p-3.5 space-y-4">
        {benchmarks.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-card p-8 text-center space-y-2.5">
            <Film className="w-9 h-9 text-fg-muted mx-auto" />
            <div className="text-sm font-medium text-foreground">
              尚未拆解任何竞品爆款视频
            </div>
            <p className="text-xs text-fg-subtle max-w-sm mx-auto leading-relaxed">
              点击上方「导入竞品爆款视频」，系统将自动执行 1fps 关键帧抽帧、生成分镜蓝图与视觉锁（VisualLock），并标记可替换为工厂实拍的镜头槽位。
            </p>
          </div>
        ) : (
          <>
            {/* Benchmark Selector & Visual Lock Summary */}
            <section className="rounded-xl bg-card border border-border p-3.5 space-y-3">
              {/* Benchmark Switcher */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-fg-subtle flex items-center gap-1.5">
                    <Layers className="w-3.5 h-3.5 text-info-fg" />
                    已拆解爆款蓝图 ({benchmarks.length})
                  </span>
                  {selectedBenchmark && (
                    <span className="text-[10px] font-mono text-fg-muted">
                      ID: {selectedBenchmark.id.slice(0, 12)}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-1.5 flex-wrap">
                  {benchmarks.map((b) => {
                    const active = selectedBenchmark?.id === b.id
                    return (
                      <button
                        key={b.id}
                        type="button"
                        onClick={() => selectBenchmark(b.id)}
                        className={`px-2.5 py-1 rounded-lg text-xs border transition-colors flex items-center gap-1.5 max-w-full cursor-pointer ${
                          active
                            ? 'bg-selected border-border-hover text-foreground font-medium'
                            : 'bg-surface border-border text-fg-subtle hover:text-foreground hover:border-border-hover'
                        }`}
                      >
                        <span className="truncate max-w-[180px]">{b.title}</span>
                        <span className="text-[10px] px-1 rounded bg-background text-fg-muted uppercase shrink-0">
                          {b.cloneMode}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* Video Meta Strip */}
              {blueprintDraft && (
                <div className="flex items-center gap-2 flex-wrap pt-2 border-t border-border text-[11px]">
                  <span className="px-2 py-0.5 rounded-md bg-surface border border-border text-fg-subtle font-mono">
                    {blueprintDraft.videoMeta.durationSec.toFixed(1)}s
                  </span>
                  <span className="px-2 py-0.5 rounded-md bg-surface border border-border text-fg-subtle font-mono">
                    {blueprintDraft.videoMeta.width}×{blueprintDraft.videoMeta.height}
                  </span>
                  <span className="px-2 py-0.5 rounded-md bg-surface border border-border text-fg-subtle font-mono">
                    {Number(blueprintDraft.videoMeta.fps.toFixed(1))} fps
                  </span>
                  <span className="px-2 py-0.5 rounded-md bg-surface border border-border text-fg-muted">
                    {blueprintDraft.videoMeta.hasAudio ? '含原声轨' : '无音轨'}
                  </span>
                  <span className="px-2 py-0.5 rounded-md bg-success-surface border border-success-fg/30 text-success-fg ml-auto">
                    实拍槽 {factorySlotCount} · 已绑素材 {boundSlotCount}/{blueprintDraft.shots.length}
                  </span>
                </div>
              )}

              {/* Hook & Pacing Summary */}
              {blueprintDraft && (blueprintDraft.hookSummary || blueprintDraft.pacingNotes) && (
                <div className="rounded-lg bg-surface border border-border p-2.5 space-y-1 text-xs">
                  {blueprintDraft.hookSummary && (
                    <div className="text-fg-subtle leading-relaxed">
                      <span className="text-warning-fg font-medium">前 3 秒钩子：</span>
                      {blueprintDraft.hookSummary}
                    </div>
                  )}
                  {blueprintDraft.pacingNotes && (
                    <div className="text-fg-subtle leading-relaxed">
                      <span className="text-foreground font-medium">节奏笔记：</span>
                      {blueprintDraft.pacingNotes}
                    </div>
                  )}
                </div>
              )}

              {/* Visual Lock Pills */}
              {visualLock && (
                <div className="space-y-2 pt-1">
                  <div className="text-[11px] font-semibold text-foreground flex items-center gap-1.5">
                    <Lock className="w-3 h-3 text-success-fg" />
                    视觉锁约束 (Visual Lock)
                  </div>

                  {visualLock.mustKeep.length > 0 && (
                    <div className="flex items-start gap-1.5 flex-wrap">
                      <span className="text-[10px] font-medium text-success-fg px-1.5 py-0.5 rounded bg-success-surface border border-success-fg/25 shrink-0">
                        保留骨架
                      </span>
                      {visualLock.mustKeep.map((item, idx) => (
                        <span
                          key={`keep-${idx}`}
                          className="text-[11px] px-2 py-0.5 rounded-full bg-success-surface text-success-fg border border-success-fg/30"
                        >
                          {item}
                        </span>
                      ))}
                    </div>
                  )}

                  {visualLock.mustNot.length > 0 && (
                    <div className="flex items-start gap-1.5 flex-wrap">
                      <span className="text-[10px] font-medium text-danger-fg px-1.5 py-0.5 rounded bg-danger-surface border border-danger-fg/25 shrink-0">
                        严禁生成
                      </span>
                      {visualLock.mustNot.map((item, idx) => (
                        <span
                          key={`not-${idx}`}
                          className="text-[11px] px-2 py-0.5 rounded-full bg-danger-surface text-danger-fg border border-danger-fg/30"
                        >
                          {item}
                        </span>
                      ))}
                    </div>
                  )}

                  {visualLock.postOnly.length > 0 && (
                    <div className="flex items-start gap-1.5 flex-wrap">
                      <span className="text-[10px] font-medium text-info-fg px-1.5 py-0.5 rounded bg-info-surface border border-info-fg/25 shrink-0">
                        后期图层
                      </span>
                      {visualLock.postOnly.map((item, idx) => (
                        <span
                          key={`post-${idx}`}
                          className="text-[11px] px-2 py-0.5 rounded-full bg-info-surface text-info-fg border border-info-fg/30"
                        >
                          {item}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* Interactive Storyboard Blueprint Editor */}
            {blueprintDraft ? (
              <section className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5 text-info-fg" />
                    分镜蓝图与槽位替换 ({blueprintDraft.shots.length} 镜)
                  </h3>
                  <button
                    type="button"
                    disabled={savingBlueprint || (!isDirty && !savedToast)}
                    onClick={() => void handleSaveBlueprint()}
                    className={`px-2.5 py-1 rounded-lg text-xs font-medium flex items-center gap-1 transition-colors cursor-pointer ${
                      savedToast
                        ? 'bg-success-surface text-success-fg border border-success-fg/30'
                        : isDirty
                          ? 'bg-primary hover:opacity-90 text-primary-fg'
                          : 'bg-surface border border-border text-fg-muted cursor-default'
                    }`}
                  >
                    {savingBlueprint ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : savedToast ? (
                      <Check className="w-3 h-3" />
                    ) : (
                      <Save className="w-3 h-3" />
                    )}
                    {savedToast ? '已保存蓝图' : isDirty ? '保存修改' : '已同步'}
                  </button>
                </div>

                <div className="space-y-2.5">
                  {blueprintDraft.shots.map((shot) => {
                    const roleMeta = ROLE_META[shot.role]
                    const isFactorySlot = shot.slotType === 'factory_footage_slot'
                    const isThisShotRerendering =
                      replicationBusy && rerenderingShotId === shot.shotId
                    const thumbBroken = Boolean(failedThumbnails[shot.shotId])

                    return (
                      <div
                        key={shot.shotId}
                        className={`rounded-xl p-3 border transition-colors ${
                          isFactorySlot
                            ? 'bg-success-surface border-success-fg/35'
                            : 'bg-card border-border'
                        }`}
                      >
                        <div className="flex gap-3">
                          {/* Left: 1fps Keyframe Thumbnail + Time Range + Role Badge */}
                          <div className="w-[104px] shrink-0 space-y-1.5">
                            <div className="relative w-full aspect-[9/14] rounded-lg overflow-hidden bg-surface border border-border flex items-center justify-center">
                              {shot.keyframePath && !thumbBroken ? (
                                <img
                                  src={toMediaUrl(shot.keyframePath)}
                                  alt={`${shot.shotId} keyframe`}
                                  onError={() =>
                                    setFailedThumbnails((prev) => ({
                                      ...prev,
                                      [shot.shotId]: true
                                    }))
                                  }
                                  className="w-full h-full object-cover"
                                />
                              ) : (
                                <div className="flex flex-col items-center gap-1 text-fg-muted p-2 text-center">
                                  <Film className="w-5 h-5" />
                                  <span className="text-[10px]">无关键帧</span>
                                </div>
                              )}
                              <span className="absolute top-1 left-1 px-1.5 py-0.5 rounded bg-black/75 text-[10px] font-mono font-semibold text-white border border-white/20">
                                {shot.shotId}
                              </span>
                            </div>

                            <div className="text-[10px] font-mono text-fg-subtle text-center bg-card border border-border rounded px-1 py-0.5">
                              {shot.startSec.toFixed(1)}s - {shot.endSec.toFixed(1)}s
                            </div>

                            <div
                              className={`text-[10px] font-medium text-center px-1.5 py-0.5 rounded-md border ${roleMeta.className}`}
                            >
                              {roleMeta.label}
                            </div>
                          </div>

                          {/* Right: Slot Type, Factory Asset Binding, Script, Annotation & Re-render */}
                          <div className="flex-1 min-w-0 space-y-2">
                            {/* Slot Type + Camera/Transition */}
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <select
                                value={shot.slotType}
                                onChange={(e) =>
                                  updateShotInDraft(
                                    shot.shotId,
                                    { slotType: e.target.value as ShotSlotType },
                                    true
                                  )
                                }
                                className={`rounded-lg px-2 py-1 text-xs font-medium border focus:outline-none cursor-pointer ${
                                  isFactorySlot
                                    ? 'bg-success-surface border-success-fg/40 text-success-fg focus:border-success-fg'
                                    : 'bg-input border-border text-foreground focus:border-border-hover'
                                }`}
                              >
                                {SLOT_TYPE_OPTIONS.map((opt) => (
                                  <option
                                    key={opt.value}
                                    value={opt.value}
                                    className="bg-popover text-foreground"
                                  >
                                    {opt.label}
                                  </option>
                                ))}
                              </select>

                              {shot.camera && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-card border border-border text-fg-subtle truncate max-w-[110px]">
                                  {shot.camera}
                                </span>
                              )}
                              {shot.transition && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-card border border-border text-fg-subtle truncate max-w-[90px]">
                                  {shot.transition}
                                </span>
                              )}
                            </div>

                            {/* Visual Description */}
                            {shot.visualDesc && (
                              <p className="text-[11px] text-fg-subtle leading-snug line-clamp-2">
                                {shot.visualDesc}
                              </p>
                            )}

                            {/* Bind Factory Asset Dropdown */}
                            <div className="space-y-1">
                              <label className="text-[10px] text-fg-subtle flex items-center justify-between">
                                <span>绑定工厂实拍/商品素材</span>
                                {shot.boundAssetPath && (
                                  <span className="text-success-fg font-mono truncate max-w-[160px]">
                                    已绑定: {getFileBasename(shot.boundAssetPath)}
                                  </span>
                                )}
                              </label>
                              <select
                                value={shot.boundAssetId ?? ''}
                                onChange={(e) => {
                                  const assetId = e.target.value
                                  const matched =
                                    factoryAssets.find((a) => a.id === assetId) ?? null
                                  updateShotInDraft(
                                    shot.shotId,
                                    {
                                      boundAssetId: matched ? matched.id : null,
                                      boundAssetPath: matched ? matched.filePath : null
                                    },
                                    true
                                  )
                                }}
                                className={`w-full rounded-lg px-2 py-1 text-xs border focus:outline-none cursor-pointer ${
                                  shot.boundAssetId
                                    ? 'bg-input border-success-fg/45 text-success-fg focus:border-success-fg'
                                    : 'bg-input border-border text-foreground focus:border-border-hover'
                                }`}
                              >
                                <option value="" className="bg-popover text-foreground">
                                  {factoryAssets.length === 0
                                    ? '尚未导入工厂实拍素材（默认沿用原片段/自动生成）'
                                    : '— 未绑定（自动使用蓝图默认素材） —'}
                                </option>
                                {factoryAssets.map((asset) => (
                                  <option key={asset.id} value={asset.id} className="bg-popover text-foreground">
                                    {asset.kind === 'raw_footage' ? '[实拍视频] ' : '[商品图] '}
                                    {getFileBasename(asset.filePath)}
                                  </option>
                                ))}
                              </select>
                            </div>

                            {/* Editable Script Line */}
                            <div className="space-y-1">
                              <label className="text-[10px] text-fg-subtle">
                                镜内口播 / 字幕台词
                              </label>
                              <textarea
                                rows={2}
                                value={shot.scriptLine}
                                onChange={(e) =>
                                  updateShotInDraft(shot.shotId, {
                                    scriptLine: e.target.value
                                  })
                                }
                                placeholder="输入该镜头的口播文案或画面字幕..."
                                className="w-full rounded-lg bg-input border border-border focus:border-border-hover px-2 py-1.5 text-xs text-foreground placeholder:text-fg-muted focus:outline-none resize-none leading-relaxed"
                              />
                            </div>

                            {/* Inline Timeline Annotation & Single-Shot Re-render */}
                            <div className="pt-1 border-t border-border space-y-1">
                              <div className="text-[10px] text-fg-subtle flex items-center gap-1">
                                <MessageSquarePlus className="w-3 h-3 text-info-fg" />
                                时间轴批注与局部重做
                              </div>
                              <div className="flex items-center gap-1.5">
                                <input
                                  type="text"
                                  value={shot.annotationNote ?? ''}
                                  onChange={(e) =>
                                    updateShotInDraft(shot.shotId, {
                                      annotationNote: e.target.value || null
                                    })
                                  }
                                  placeholder="批注：如节奏放慢、近景特写、强化卖点..."
                                  className="flex-1 min-w-0 bg-input border border-border focus:border-border-hover rounded-lg px-2 py-1 text-xs text-foreground placeholder:text-fg-muted focus:outline-none"
                                />
                                <button
                                  type="button"
                                  disabled={replicationBusy}
                                  onClick={() => void handleRerenderShot(shot.shotId)}
                                  className="px-2.5 py-1 rounded-lg bg-card hover:bg-primary border border-border hover:border-transparent disabled:opacity-45 text-foreground hover:text-primary-fg text-xs font-medium flex items-center gap-1 transition-colors cursor-pointer shrink-0"
                                  title={`仅重做镜头 ${shot.shotId}`}
                                >
                                  {isThisShotRerendering ? (
                                    <Loader2 className="w-3 h-3 animate-spin" />
                                  ) : (
                                    <RefreshCw className="w-3 h-3" />
                                  )}
                                  仅重做此镜
                                </button>
                              </div>
                            </div>
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </section>
            ) : (
              <div className="rounded-xl border border-dashed border-border p-5 text-center text-xs text-fg-muted">
                当前爆款尚无可用分镜蓝图数据
              </div>
            )}

            {/* Preview Player & Export Result */}
            {activeOutput && (
              <section
                ref={previewSectionRef}
                className="rounded-xl bg-card border border-border p-3.5 space-y-2.5"
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                    <PlayCircle className="w-3.5 h-3.5 text-success-fg" />
                    成片预览与双导出产物
                  </h3>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded bg-info-surface text-info-fg border border-info-fg/30">
                      v{activeOutput.versionNo}
                    </span>
                    <span
                      className={`text-[10px] font-medium px-2 py-0.5 rounded-full border ${getOutputLabelBadgeClass(
                        activeOutput.outputLabel
                      )}`}
                    >
                      {activeOutput.outputLabel}
                    </span>
                    <span
                      className={`text-[10px] font-medium px-2 py-0.5 rounded-full border ${
                        activeOutput.engine === '4a_capcut_script'
                          ? 'bg-success-surface text-success-fg border-success-fg/30'
                          : 'bg-surface text-fg-subtle border-border'
                      }`}
                    >
                      {activeOutput.engine === '4a_capcut_script'
                        ? '4A 剪映双导出引擎'
                        : '内置 FFmpeg 兜底'}
                    </span>
                    {activeOutput.shotsRendered !== null && (
                      <span className="text-[10px] font-mono text-fg-muted">
                        {activeOutput.shotsRendered} 镜
                      </span>
                    )}
                  </div>
                </div>

                {/* Embedded HTML5 Video Player */}
                {activeOutput.mp4Path ? (
                  <div className="rounded-lg overflow-hidden bg-black border border-border flex items-center justify-center">
                    <video
                      key={`${activeOutput.mp4Path}:${renderVersion}`}
                      controls
                      playsInline
                      preload="metadata"
                      src={toMediaUrl(activeOutput.mp4Path)}
                      className="w-full max-h-[300px] object-contain"
                    />
                  </div>
                ) : (
                  <div className="rounded-lg bg-surface border border-dashed border-border p-4 text-center text-xs text-fg-subtle">
                    本次仅导出了剪映草稿，未生成 MP4 成片文件
                  </div>
                )}

                {/* Warnings */}
                {activeOutput.warnings.length > 0 && (
                  <div className="rounded-lg bg-warning-surface border border-warning-fg/30 p-2.5 space-y-1">
                    <div className="text-[11px] font-medium text-warning-fg flex items-center gap-1">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      导出提示 ({activeOutput.warnings.length})
                    </div>
                    <ul className="space-y-0.5 text-[11px] text-warning-fg list-disc list-inside">
                      {activeOutput.warnings.map((w, idx) => (
                        <li key={idx}>{w}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* Open Draft / Reveal MP4 Actions */}
                <div className="flex items-center gap-2 flex-wrap pt-0.5">
                  {activeOutput.jianyingDraftDir && (
                    <button
                      type="button"
                      onClick={() =>
                        void window.ade.shell
                          .openPath(activeOutput.jianyingDraftDir!, true)
                          .catch(() => undefined)
                      }
                      className="flex-1 min-w-[150px] px-3 py-1.5 rounded-lg bg-surface hover:bg-surface-hover border border-border text-foreground text-xs font-medium flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <FolderOpen className="w-3.5 h-3.5 text-warning-fg" />
                      {activeOutput.jianyingVerified
                        ? '打开剪映草稿目录'
                        : '打开降级素材包/草稿目录'}
                    </button>
                  )}
                  {activeOutput.mp4Path && (
                    <button
                      type="button"
                      onClick={() =>
                        void window.ade.shell
                          .openPath(activeOutput.mp4Path!, true)
                          .catch(() => undefined)
                      }
                      className="flex-1 min-w-[150px] px-3 py-1.5 rounded-lg bg-surface hover:bg-surface-hover border border-border text-foreground text-xs font-medium flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <FolderOpen className="w-3.5 h-3.5 text-success-fg" />
                      在文件夹中显示成片
                    </button>
                  )}
                </div>

                {/* Preview Footer: Honest Version, Output Label & JianYing Verification Status */}
                <div className="pt-2 border-t border-border flex items-center justify-between gap-2 flex-wrap text-[11px]">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-mono font-semibold text-info-fg">
                      v{activeOutput.versionNo}
                    </span>
                    <span
                      className={`text-[10px] font-medium px-2 py-0.5 rounded-full border ${getOutputLabelBadgeClass(
                        activeOutput.outputLabel
                      )}`}
                    >
                      {activeOutput.outputLabel}
                    </span>
                  </div>
                  <div
                    className={`flex items-center gap-1 text-[11px] font-medium ${
                      activeOutput.jianyingVerified ? 'text-success-fg' : 'text-warning-fg'
                    }`}
                  >
                    {activeOutput.jianyingVerified ? (
                      <>
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                        <span>剪映草稿结构已核验（可导入编辑）</span>
                      </>
                    ) : (
                      <>
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        <span>草稿未通过真实剪映核验（降级输出）</span>
                      </>
                    )}
                  </div>
                </div>
              </section>
            )}
          </>
        )}
      </div>

      {/* Sticky Primary Export Footer */}
      <div className="px-3.5 py-2.5 border-t border-border bg-panel flex items-center justify-between gap-2 shrink-0 flex-wrap">
        <div className="flex items-center gap-2 text-[11px] text-fg-subtle min-w-0 flex-wrap">
          {selectedBenchmark ? (
            <span className="truncate">
              当前蓝图：<strong className="text-foreground">{selectedBenchmark.title}</strong>
            </span>
          ) : (
            <span>导入竞品视频后即可一键双导出</span>
          )}
          {lastCloneResult && selectedBenchmark?.id === lastCloneResult.benchmarkId && (
            <span className="inline-flex items-center gap-1.5 shrink-0">
              <span className="font-mono font-semibold text-info-fg">
                v{lastCloneResult.versionNo}
              </span>
              <span
                className={`text-[10px] font-medium px-1.5 py-0.5 rounded border ${getOutputLabelBadgeClass(
                  lastCloneResult.outputLabel
                )}`}
              >
                {lastCloneResult.outputLabel}
              </span>
              <span
                className={`text-[10px] ${
                  lastCloneResult.jianyingVerified ? 'text-success-fg' : 'text-warning-fg'
                }`}
              >
                {lastCloneResult.jianyingVerified ? '剪映已核验' : '未核验'}
              </span>
            </span>
          )}
        </div>
        <div className="flex items-center gap-3 flex-wrap shrink-0">
          <label
            className={`inline-flex items-center gap-1.5 text-[11px] select-none px-2.5 py-1.5 rounded-lg border transition-colors ${
              mmxAvailable
                ? effectiveEnableAiMediaGen
                  ? 'bg-fuchsia-500/15 border-fuchsia-500/40 text-fuchsia-300 [.theme-light_&]:bg-fuchsia-50 [.theme-light_&]:text-fuchsia-700 [.theme-light_&]:border-fuchsia-200 cursor-pointer'
                  : 'bg-surface border-border text-fg-subtle hover:border-border-hover cursor-pointer'
                : 'bg-surface/60 border-border text-fg-muted cursor-not-allowed'
            }`}
            title={
              mmxAvailable
                ? '默认关闭（本地零成本 FFmpeg + 工厂实拍兜底）；勾选后将调用 MiniMax mmx 生成非实拍 AI 视频槽位（可能产生外部费用）'
                : '本机未探测到可用的 MiniMax mmx CLI，当前固定使用本地零成本 FFmpeg + 工厂实拍兜底'
            }
          >
            <input
              type="checkbox"
              checked={effectiveEnableAiMediaGen}
              disabled={!mmxAvailable || replicationBusy}
              onChange={(e) => setEnableAiMediaGen(e.target.checked)}
              className="w-3.5 h-3.5 rounded border-border bg-input accent-primary cursor-pointer disabled:cursor-not-allowed"
            />
            <span>
              启用 MiniMax{' '}
              <code className="font-mono text-[10px] text-fuchsia-300 [.theme-light_&]:text-fuchsia-700">
                mmx
              </code>{' '}
              生成 AI 槽位
            </span>
          </label>

          <button
            type="button"
            disabled={!selectedBenchmark || replicationBusy}
            onClick={() => void handleRunFullReplication()}
            className="px-4 py-2 rounded-lg bg-primary hover:opacity-90 disabled:opacity-45 text-primary-fg text-xs font-semibold flex items-center gap-1.5 transition-opacity cursor-pointer shrink-0 shadow-sm"
          >
            {replicationBusy && !rerenderingShotId ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Sparkles className="w-3.5 h-3.5" />
            )}
            {replicationBusy && !rerenderingShotId
              ? '正在双导出渲染...'
              : '生成成片 + 剪映草稿'}
          </button>
        </div>
      </div>
    </div>
  )
}
