import { Clapperboard, Film } from 'lucide-react'
import type { Asset, Task } from '@shared/contracts'
import type { InlineFeedback } from './meta'
import { ArtifactCard, ArtifactEmptyState } from './ArtifactCard'

export function ArtifactVersionList({
  task,
  linkedArtifacts,
  onOpenStudio,
  onFeedback
}: {
  task: Task
  linkedArtifacts: Asset[]
  onOpenStudio: (asset?: Asset) => void
  onFeedback: (feedback: InlineFeedback) => void
}) {
  return (
    <div className="rounded-xl bg-slate-900/55 border border-slate-800 p-3 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-xs font-semibold text-slate-100 flex items-center gap-1.5">
          <Film className="w-3.5 h-3.5 text-fuchsia-400" />
          产物版本 ({linkedArtifacts.length})
        </h4>
        <button
          type="button"
          onClick={() => onOpenStudio()}
          className="text-[11px] text-indigo-300 hover:text-indigo-200 flex items-center gap-1 cursor-pointer"
        >
          <Clapperboard className="w-3.5 h-3.5" />
          前往素材工坊
        </button>
      </div>

      {linkedArtifacts.length === 0 ? (
        <ArtifactEmptyState onOpenStudio={onOpenStudio} />
      ) : (
        <div className="space-y-3">
          {linkedArtifacts.map((asset) => (
            <ArtifactCard
              key={asset.id}
              task={task}
              asset={asset}
              onOpenStudio={onOpenStudio}
              onFeedback={onFeedback}
            />
          ))}
        </div>
      )}
    </div>
  )
}
