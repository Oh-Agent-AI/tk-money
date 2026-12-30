import { useEffect, useState } from 'react'
import { Clapperboard, FileWarning, FolderArchive, FolderOpen, RefreshCw } from 'lucide-react'
import type { Asset, ContentPackageManifest, Task } from '@shared/contracts'
import { isArticleManifest } from './article-manifest'
import { toMediaUrl } from '@renderer/components/ReplicationStudio'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { formatDateTime, getArtifactOutputBadge, getFileBasename, type InlineFeedback } from './meta'

function ContentPackagePreview({ assetId }: { assetId: string }) {
  const assets = useAdeStore((state) => state.assets)
  const [manifest, setManifest] = useState<ContentPackageManifest | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    window.ade.tasks.readContentPackage(assetId).then(
      (value) => { if (current) setManifest(value) },
      (reason: unknown) => { if (current) setError(reason instanceof Error ? reason.message : String(reason)) }
    )
    return () => { current = false }
  }, [assetId])

  if (error) return <p role="alert" className="text-xs text-danger-fg">{error}</p>
  if (!manifest) return <p className="text-xs text-fg-muted">正在读取内容包…</p>
  if (isArticleManifest(manifest)) {
    return (
      <div className="space-y-2 text-xs text-foreground">
        <p className="font-medium break-words">{manifest.title}</p>
        <p className="text-fg-muted break-words">{manifest.summary}</p>
        <p className="whitespace-pre-wrap break-words">{manifest.bodyMarkdown}</p>
        <p>类目 {manifest.categoryKey} · {manifest.locale} · 核验 {manifest.checkedAt}</p>
        {manifest.tags.length > 0 && <p>{manifest.tags.join(' ')}</p>}
        <div>
          <p className="text-fg-subtle">来源</p>
          {manifest.sources.map((source) => (
            <p key={source.sourceId} className="break-all">
              {source.sourceId} · {source.canonicalUrl} · {source.permission} · {source.retrievedAt}
            </p>
          ))}
        </div>
        <p className="text-fg-subtle">{manifest.attribution.editorialDisclosure}</p>
      </div>
    )
  }
  return (
    <div className="space-y-2 text-xs text-foreground">
      <p className="whitespace-pre-wrap break-words">{manifest.body}</p>
      {manifest.destinationUrl && <p className="break-all">{manifest.destinationUrl}</p>}
      {manifest.hashtags.length > 0 && <p>{manifest.hashtags.join(' ')}</p>}
      {manifest.media.map((ref, index) => {
        const media = assets.find((item) => item.id === ref.assetId)
        if (!media) return <p key={ref.assetId}>素材 {index + 1} · v{ref.version}</p>
        return manifest.type === 'short_video'
          ? <video key={ref.assetId} controls playsInline preload="metadata" className="max-h-60 w-full"
              src={toMediaUrl(media.filePath)} />
          : <img key={ref.assetId} loading="lazy" className="max-h-60 object-contain"
              src={toMediaUrl(media.filePath)} alt={media.outputLabel || `图文素材 ${index + 1}`} />
      })}
    </div>
  )
}

export function ArtifactCard({
  task,
  asset,
  onOpenStudio,
  onFeedback
}: {
  task: Task
  asset: Asset
  onOpenStudio: (asset?: Asset) => void
  onFeedback: (feedback: InlineFeedback) => void
}) {
  const [broken, setBroken] = useState(false)
  const badge = getArtifactOutputBadge(asset)
  const isMissingOrUnreadable =
    asset.verificationStatus === 'missing_source' ||
    asset.verificationStatus === 'unplayable' ||
    broken
  const isTarget = task.targetArtifactId === asset.id
  const shortHash = (asset.inputHash || asset.sha256 || '').slice(0, 10)
  const canSubmitCandidate =
    !isMissingOrUnreadable &&
    (asset.kind === 'document' || asset.kind === 'text') &&
    task.taskType !== 'publish' &&
    task.execution?.executorId !== 'workflow_kit' &&
    ['todo', 'needs_you', 'failed', 'review'].includes(task.status) &&
    !(isTarget && task.status === 'review')

  return (
    <div
      className={`rounded-xl p-3 border space-y-2.5 ${
        isMissingOrUnreadable ? 'bg-danger-surface border-danger-fg/30' : 'bg-surface border-border'
      }`}
    >
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-1.5 flex-wrap min-w-0">
          <span className="text-xs font-mono font-semibold text-info-fg px-1.5 py-0.5 rounded-md bg-info-surface border border-info-fg/30">
            v{asset.versionNo}
          </span>
          <span className={`text-[10px] font-medium px-2 py-0.5 rounded-full border ${badge.className}`}>
            {badge.label}
          </span>
          {isTarget && (
            <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-md bg-success-surface text-success-fg border border-success-fg/30">
              待发布绑定版本
            </span>
          )}
        </div>
        <span className="text-[10px] font-mono text-fg-muted shrink-0">
          {formatDateTime(asset.createdAt)}
        </span>
      </div>

      <div className="flex items-center gap-2 text-[11px] text-fg-muted font-mono flex-wrap">
        <span className="truncate max-w-[320px]" title={asset.filePath}>
          {getFileBasename(asset.filePath)}
        </span>
        {shortHash && <span className="text-fg-muted">hash:{shortHash}</span>}
        {asset.durationMs != null && asset.durationMs > 0 && (
          <span className="text-fg-muted">{(asset.durationMs / 1000).toFixed(1)}s</span>
        )}
      </div>

      {isMissingOrUnreadable ? (
        <div className="rounded-lg bg-danger-surface border border-danger-fg/30 p-3 space-y-2">
          <div className="flex items-start gap-2 text-xs text-danger-fg">
            <FileWarning className="w-4 h-4 text-danger-fg shrink-0 mt-0.5" />
            <div className="space-y-0.5 min-w-0">
              <div className="font-medium">
                {broken
                  ? '视频读取失败，无法内联播放'
                  : asset.verificationStatus === 'missing_source'
                    ? '源文件缺失，无法读取该产物'
                    : '视频文件不可播放或读取失败'}
              </div>
              <div className="text-[11px] font-mono text-danger-fg break-all">{asset.filePath}</div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onOpenStudio(asset)}
            className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            前往素材工坊重新导出
          </button>
        </div>
      ) : asset.kind === 'content_package' ? (
        <ContentPackagePreview key={asset.id} assetId={asset.id} />
      ) : asset.kind === 'document' || asset.kind === 'text' ? (
        <p className="text-xs text-fg-subtle leading-relaxed">
          文本交付已写入受管文件，待人工验收。这不是视频成片。
        </p>
      ) : asset.kind === 'generated_video' ? (
        <div className="rounded-lg overflow-hidden bg-black border border-border">
          <video
            controls
            playsInline
            preload="metadata"
            src={toMediaUrl(asset.filePath)}
            onError={() => setBroken(true)}
            className="w-full max-h-[240px] object-contain"
          />
        </div>
      ) : null}

      <div className="flex items-center gap-2 flex-wrap pt-0.5">
        <button
          type="button"
          onClick={() => onOpenStudio(asset)}
          className="px-2.5 py-1.5 rounded-lg bg-card border border-border hover:bg-hover text-fg-subtle hover:text-foreground text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
        >
          <Clapperboard className="w-3.5 h-3.5" />
          在素材工坊中打开
        </button>
        <button
          type="button"
          onClick={() =>
            void window.ade.shell
              .openPath(asset.filePath, true)
              .catch(() => {
                onFeedback({
                  tone: 'error',
                  text: `无法在文件夹中打开路径：${asset.filePath}`
                })
              })
          }
          className="px-2.5 py-1.5 rounded-lg bg-card border border-border hover:bg-hover text-fg-subtle hover:text-foreground text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
        >
          <FolderOpen className="w-3.5 h-3.5 text-warning-fg" />
          在文件夹中显示
        </button>
        {canSubmitCandidate && (
          <button
            type="button"
            data-testid={`artifact-submit-review-${asset.id}`}
            onClick={() => {
              void window.ade.tasks
                .submitCandidate({
                  projectId: task.projectId,
                  taskId: task.id,
                  assetId: asset.id,
                  actor: 'user'
                })
                .then(async (result) => {
                  await useAdeStore.getState().loadProjectData(task.projectId)
                  onFeedback({
                    tone: 'success',
                    text: `已将 v${result.asset.versionNo} 提交至待验收`
                  })
                })
                .catch((err: unknown) => {
                  onFeedback({
                    tone: 'error',
                    text: err instanceof Error ? err.message : String(err)
                  })
                })
            }}
            className="px-2.5 py-1.5 rounded-lg bg-primary text-primary-fg hover:opacity-90 text-xs font-medium cursor-pointer"
          >
            提交验收
          </button>
        )}
        <button
          type="button"
          data-testid={`artifact-open-library-${asset.id}`}
          onClick={() => {
            useAdeStore.getState().selectTask(null)
            useUiShellStore.getState().openAssetInLibrary(task.projectId, asset.id)
          }}
          className="px-2.5 py-1.5 rounded-lg bg-card border border-border hover:bg-hover text-fg-subtle hover:text-foreground text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
        >
          <FolderArchive className="w-3.5 h-3.5 text-info-fg" />
          在素材库查看
        </button>
      </div>
    </div>
  )
}

export function ArtifactEmptyState(_props: { onOpenStudio: () => void }) {
  return (
    <div className="rounded-lg border border-dashed border-border p-4 text-center space-y-2">
      <div className="text-xs text-fg-subtle">该任务尚未关联产物版本</div>
      <p className="text-[11px] text-fg-muted">
        可点击右上角「前往素材工坊」，选择本任务作为「关联交付任务」并导出，系统会自动生成独立版本并关联至此。
      </p>
    </div>
  )
}
