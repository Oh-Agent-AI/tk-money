import { useEffect, useRef, useSyncExternalStore } from 'react'
import type {
  ConversationPageResult,
  ConversationReadOptions,
  ConversationRef
} from '@shared/chat/contracts'
import {
  ConversationTranscriptController,
  conversationTargetKey,
  type ConversationTranscriptState
} from './conversation-transcript-controller'

export interface UseConversationTranscriptResult extends ConversationTranscriptState {
  reload: () => Promise<ConversationPageResult | null>
  loadMore: () => Promise<void>
}

export function useConversationTranscript(
  conversation: ConversationRef | null,
  options?: ConversationReadOptions,
  readImpl?: (input: { conversation: ConversationRef; options?: ConversationReadOptions }) => Promise<ConversationPageResult>
): UseConversationTranscriptResult {
  const optionsRef = useRef(options)
  optionsRef.current = options
  const readRef = useRef(readImpl)
  readRef.current = readImpl
  const controllerRef = useRef<ConversationTranscriptController | null>(null)
  if (!controllerRef.current) {
    controllerRef.current = new ConversationTranscriptController({
      read: (input) => {
        if (readRef.current) return readRef.current(input)
        return window.ade.conversation.read(input)
      }
    })
  }
  const controller = controllerRef.current
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState)
  const key = conversationTargetKey(conversation, options?.taskFilter, options?.sessionId)
  const serializedBaseOptions = JSON.stringify(
    options
      ? {
          limit: options.limit ?? null,
          latest: options.latest ?? null,
          taskFilter: options.taskFilter ?? null,
          sessionId: options.sessionId ?? null
        }
      : {}
  )

  useEffect(() => {
    controller.resume()
    if (!conversation) {
      controller.clear()
    } else {
      void controller.open(conversation, optionsRef.current ?? {})
    }
  }, [controller, key, serializedBaseOptions])

  useEffect(() => () => controller.dispose(), [controller])

  return {
    ...state,
    reload: () => controller.reload(),
    loadMore: () => controller.loadMore()
  }
}
