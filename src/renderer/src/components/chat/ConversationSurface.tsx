import type { ReactNode } from 'react'
import { ConversationComposer, type ConversationComposerProps } from './ConversationComposer'
import { ConversationErrorBoundary } from './ConversationErrorBoundary'
import {
  ConversationStatusStrip,
  type ConversationStatusTone
} from './ConversationStatusStrip'
import { Transcript, type TranscriptProps } from './Transcript'

export interface ConversationSurfaceStatus {
  tone: ConversationStatusTone
  text: string
  testId: string
  actions?: ReactNode
  onDismiss?: () => void
}

export interface ConversationSurfaceProps {
  header?: ReactNode
  banner?: ReactNode
  transcript: TranscriptProps
  status?: ConversationSurfaceStatus | null
  composer: ConversationComposerProps
}

export function ConversationSurface({
  header,
  banner,
  transcript,
  status,
  composer
}: ConversationSurfaceProps) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="conversation-surface">
      {header}
      {banner}
      <ConversationErrorBoundary>
        <Transcript {...transcript} />
      </ConversationErrorBoundary>
      {status && (
        <div className="shrink-0 px-4 pb-1.5">
          <ConversationStatusStrip
            tone={status.tone}
            text={status.text}
            testId={status.testId}
            actions={status.actions}
            onDismiss={status.onDismiss}
          />
        </div>
      )}
      <div className="shrink-0 px-4 pb-3.5 pt-1.5">
        <ConversationComposer {...composer} />
      </div>
    </div>
  )
}
