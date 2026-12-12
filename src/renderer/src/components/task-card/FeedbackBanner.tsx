import { AlertCircle, AlertTriangle, CheckCircle2, X } from 'lucide-react'
import type { InlineFeedback } from './meta'

function FeedbackContent({ feedback }: { feedback: InlineFeedback }) {
  return (
    <span className="flex items-center gap-1.5 min-w-0">
      {feedback.tone === 'error' ? (
        <AlertCircle className="w-3.5 h-3.5 shrink-0" />
      ) : feedback.tone === 'warning' ? (
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
      ) : (
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
      )}
      <span className="break-words">{feedback.text}</span>
    </span>
  )
}

export function FeedbackBanner({
  feedback,
  onDismiss
}: {
  feedback: InlineFeedback
  onDismiss: () => void
}) {
  return (
    <div
      role={feedback.tone === 'error' ? 'alert' : 'status'}
      className={`px-5 py-2 border-b text-xs flex items-center justify-between gap-2 shrink-0 ${
        feedback.tone === 'error'
          ? 'bg-rose-950/75 border-rose-500/35 text-rose-200'
          : feedback.tone === 'warning'
            ? 'bg-amber-950/70 border-amber-500/35 text-amber-200'
            : 'bg-emerald-950/65 border-emerald-500/35 text-emerald-200'
      }`}
    >
      <FeedbackContent feedback={feedback} />
      <button
        type="button"
        onClick={onDismiss}
        className="p-0.5 rounded hover:bg-white/10 cursor-pointer shrink-0"
        aria-label="关闭提示"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  )
}

export function InlineFeedbackBox({ feedback }: { feedback: InlineFeedback }) {
  return (
    <div
      role={feedback.tone === 'error' ? 'alert' : 'status'}
      className={`rounded-lg px-3 py-2 border text-xs flex items-start gap-1.5 ${
        feedback.tone === 'error'
          ? 'bg-rose-950/65 border-rose-500/40 text-rose-200'
          : feedback.tone === 'warning'
            ? 'bg-amber-950/60 border-amber-500/40 text-amber-200'
            : 'bg-emerald-950/60 border-emerald-500/40 text-emerald-200'
      }`}
    >
      {feedback.tone === 'error' ? (
        <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
      ) : feedback.tone === 'warning' ? (
        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
      ) : (
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
      )}
      <span>{feedback.text}</span>
    </div>
  )
}
