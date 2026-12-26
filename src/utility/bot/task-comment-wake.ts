/**
 * V1.5 任务卡评论可达性 §2.2：用户在任务卡上发评论后叫醒管家。
 *
 * - 只有「用户评论」产生事件：source_kind='message'、origin_surface='task'、挂在任务上、
 *   作者是项目负责人（或留空的宿主署名行）；成员留言（MCP 发送）、bot 投影与系统行都不算。
 * - 用既有的 emitManagerDomainEvent 入队（Manager 关闭时同样不入队），重复提交靠
 *   eventId 主键去重，不重复唤醒。
 * - 入队成功后立即 force 处理（人工触发的口径）：CEO 消息与评论都不等后台事件的 10 分钟窗口。
 *   处理失败不抛给调用方：记日志，事件留在表里等下一轮或启动检查（与 runtime.ts 的后台唤醒同一口径）。
 * - 调用点在接口处理函数（utility/index.ts 的 TEAM_SEND 分支）：routeTeamSend 自身保持零管家调用，
 *   接口也不等管家回合结束。
 */
import type { SqlRow } from '../db/store-shared'
import type { AdeStore } from '../db/store'
import { emitManagerDomainEvent } from '../db/manager-event-emit'
import { getManagerSettings } from '../db/manager-policy'
import { managerTaskStateVersion } from './manager-versions'

/** 唤醒立即处理所需的 bot 能力子集；接口层的 bot 上就有这个方法。 */
export interface TaskCommentWakeBot {
  processManagerEvents(projectId: string, drainOptions?: { force?: boolean }): Promise<unknown>
}

/** payload.text 的截断上限；超出截到 2000 字并加「…（已截断）」 */
const WAKE_COMMENT_TEXT_LIMIT = 2000

/** 评论正文超限时截断并标明，事件里不带全文。 */
function wakeCommentText(text: string): string {
  return text.length > WAKE_COMMENT_TEXT_LIMIT
    ? text.slice(0, WAKE_COMMENT_TEXT_LIMIT) + '…（已截断）'
    : text
}

/**
 * 任务卡上的用户评论落库后叫醒管家。返回是否发起了立即处理。
 * 取不到行、不是用户评论、项目没开管家或重复提交时返回 false，不入队。
 */
export async function wakeManagerForTaskComment(
  store: AdeStore,
  bot: TaskCommentWakeBot,
  projectId: string,
  messageId: string
): Promise<boolean> {
  const row = store.db
    .prepare('SELECT * FROM team_messages WHERE id = ? AND project_id = ?')
    .get(messageId, projectId) as SqlRow | undefined
  if (!row) return false
  // 第二道防线（第一道是调用点只挂在界面评论分支上）：只有用户评论唤醒。
  // 作者为空是宿主署名的用户行；成员经 MCP 发的评论 author_member_id 是成员 id，不算。
  const authorMemberId = row.author_member_id == null ? null : String(row.author_member_id)
  const taskId = row.task_id == null ? '' : String(row.task_id)
  if (String(row.source_kind) !== 'message') return false
  if (String(row.origin_surface) !== 'task') return false
  if (!taskId) return false
  if (authorMemberId !== null) {
    const author = store.db
      .prepare("SELECT id FROM team_members WHERE id = ? AND project_id = ? AND kind = 'user'")
      .get(authorMemberId, projectId) as { id?: string } | undefined
    if (!author) return false
  }
  if (!getManagerSettings(store, projectId).enabled) return false

  const task = store.getTask(taskId)
  if (!task || task.projectId !== projectId) return false
  const inserted = emitManagerDomainEvent(store, projectId, {
    eventId: `task_comment_added:${messageId}`,
    type: 'task_comment_added',
    ref: taskId,
    occurredAt: String(row.created_at),
    stateVersion: managerTaskStateVersion(task)
  }, {
    messageId,
    taskId,
    taskTitle: task.title,
    text: wakeCommentText(String(row.body ?? '')),
    mode: String(row.mode),
    synced: row.published_to_project_at != null,
    createdAt: String(row.created_at),
    author: '用户'
  })
  if (!inserted) return false
  try {
    await bot.processManagerEvents(projectId, { force: true })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error(`[manager] 任务评论唤醒失败：${msg}`)
  }
  return true
}
