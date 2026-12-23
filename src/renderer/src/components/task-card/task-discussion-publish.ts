import type { ChatMessage } from '@shared/chat/contracts'
import type { TeamMessageView, TeamPage, TeamPublishReferenceInput, TeamReceipt } from '@shared/team-contracts'
import { TEAM_PAGE_SIZE } from '@shared/team-contracts'
import { createDiscussionRequestId } from './task-discussion-controller'
import { hostErrorText } from '../legacy-archive/legacy-private-chat-archive'

export const PUBLISH_TO_PROJECT_LABEL = '公开到项目聊天'

export function canPublishTaskDiscussionMessage(
  view: Pick<TeamMessageView, 'taskId' | 'sourceKind' | 'publishedToProjectAt'> | null | undefined,
  taskId: string
): boolean {
  if (!view) return false
  return view.taskId === taskId && view.sourceKind === 'message' && view.publishedToProjectAt == null
}

export function publishTargetMessageId(message: ChatMessage): string | null {
  if (message.source.kind !== 'team_message') return null
  return message.source.id
}

export function describePublishReceipt(receipt: TeamReceipt): string | null {
  if (receipt.status === 'blocked') {
    return receipt.reasonCode?.trim() || '公开到项目聊天被宿主拒绝'
  }
  return null
}

export async function loadTaskDiscussionMessageIndex(
  list: (input: { projectId: string; taskId: string; cursor?: string | null; limit?: number }) => Promise<TeamPage>,
  projectId: string,
  taskId: string
): Promise<Record<string, TeamMessageView>> {
  const byId: Record<string, TeamMessageView> = {}
  let cursor: string | null = null
  for (let page = 0; page < 40; page += 1) {
    const result = await list({
      projectId,
      taskId,
      cursor,
      limit: TEAM_PAGE_SIZE
    })
    for (const item of result.items) byId[item.id] = item
    if (!result.hasMore || !result.nextCursor) break
    cursor = result.nextCursor
  }
  return byId
}

export async function publishTaskDiscussionMessage(input: {
  projectId: string
  taskId: string
  messageId: string
  publish: (payload: TeamPublishReferenceInput) => Promise<TeamReceipt>
}): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const receipt = await input.publish({
      projectId: input.projectId,
      taskId: input.taskId,
      messageId: input.messageId,
      clientRequestId: createDiscussionRequestId(),
      operationKind: 'publish'
    })
    const failure = describePublishReceipt(receipt)
    if (failure) return { ok: false, error: failure }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: hostErrorText(err, '公开到项目聊天失败') }
  }
}
