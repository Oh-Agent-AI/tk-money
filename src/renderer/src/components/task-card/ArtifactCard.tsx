import { useState } from 'react'
import { Clapperboard, FileWarning, FolderOpen, RefreshCw } from 'lucide-react'
import type { Asset, Task } from '@shared/contracts'
import { toMediaUrl } from '@renderer/components/ReplicationStudio'
import { formatDateTime, getArtifactOutputBadge, getFileBasename, type InlineFeedback } from './meta'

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

  return (
    <div
      className={`rounded-xl p-3 border space-y-2.5 ${
        isMissingOrUnreadable ? 'bg-rose-950/20 border-rose-500/35' : 'bg-slate-950/75 border-slate-800'
      }`}
    >
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-1.5 flex-wrap min-w-0">
          <span className="text-xs font-mono font-semibold text-indigo-300 px-1.5 py-0.5 rounded bg-indigo-500/15 border border-indigo-500/30">
            v{asset.versionNo}
          </span>
          <span className={`text-[10px] font-medium px-2 py-0.5 rounded-full border ${badge.className}`}>
            {badge.label}
          </span>
          {isTarget && (
            <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
              待发布绑定版本
            </span>
          )}
        </div>
        <span className="text-[10px] font-mono text-slate-500 shrink-0">
          {formatDateTime(asset.createdAt)}
        </span>
      </div>

      <div className="flex items-center gap-2 text-[11px] text-slate-400 font-mono flex-wrap">
        <span className="truncate max-w-[320px]" title={asset.filePath}>
          {getFileBasename(asset.filePath)}
        </span>
        {shortHash && <span className="text-slate-500">hash:{shortHash}</span>}
        {asset.durationMs != null && asset.durationMs > 0 && (
          <span className="text-slate-500">{(asset.durationMs / 1000).toFixed(1)}s</span>
        )}
      </div>

      {isMissingOrUnreadable ? (
        <div className="rounded-lg bg-rose-950/60 border border-rose-500/35 p-3 space-y-2">
          <div className="flex items-start gap-2 text-xs text-rose-200">
            <FileWarning className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <div className="space-y-0.5 min-w-0">
              <div className="font-medium">
                {broken
                  ? '视频读取失败，无法内联播放'
                  : asset.verificationStatus === 'missing_source'
                    ? '源文件缺失，无法读取该产物'
                    : '视频文件不可播放或读取失败'}
              </div>
              <div className="text-[11px] font-mono text-rose-300/80 break-all">{asset.filePath}</div>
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
      ) : asset.kind === 'generated_video' ? (
        <div className="rounded-lg overflow-hidden bg-black border border-slate-800">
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
          className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-indigo-600 text-slate-200 hover:text-white text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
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
          className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
        >
          <FolderOpen className="w-3.5 h-3.5 text-amber-300" />
          在文件夹中显示
        </button>
      </div>
    </div>
  )
}

export function ArtifactEmptyState({ onOpenStudio }: { onOpenStudio: () => void }) {
  return (
    <div className="rounded-lg border border-dashed border-slate-800 p-4 text-center space-y-2">
      <div className="text-xs text-slate-400">该任务尚未关联产物版本</div>
      <p className="text-[11px] text-slate-500">
        可在素材工坊中选择本任务作为「关联交付任务」并导出，系统会自动生成独立版本并关联至此。
      </p>
      <button
        type="button"
        onClick={onOpenStudio}
        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-indigo-600 text-slate-200 hover:text-white text-xs font-medium transition-colors cursor-pointer"
      >
        <Clapperboard className="w-3.5 h-3.5" />
        在素材工坊中生产产物
      </button>
    </div>
  )
}
