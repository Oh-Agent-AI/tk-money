import { findPendingResumeAction } from '@renderer/lib/manager-settings-helpers'
import { useBotStore } from '@renderer/store/useBotStore'
import { BotActionButton } from './BotActionButton'

/**
 * 复用现有「恢复执行」消息动作（resumeAction → bot.act）的按钮。
 * 不新增恢复语义；没有待用的恢复动作时不显示，由对话里的原卡片承担入口。
 */
export function BotResumeActionButton({ projectId }: { projectId: string }) {
  const messages = useBotStore((s) => s.messages)
  const actedMessageIds = useBotStore((s) => s.actedMessageIds)
  const acting = useBotStore((s) => s.acting)
  const pending = findPendingResumeAction(messages, actedMessageIds)
  if (!pending) return null
  return (
    <div data-testid="bot-resume-action">
      <BotActionButton
        action={pending.action}
        disabled={acting}
        onClick={() =>
          void useBotStore.getState().act(projectId, pending.messageId, pending.action.id)
        }
      />
    </div>
  )
}
