import type { MemberWorkView } from '../../shared/chat/contracts'
import { redactFailureDetail } from '../../shared/chat/engine-failure-copy'
import type { AdeStore } from '../db/store'

/** CEO 只读工作记录。只取事件类型和时间，避免把宿主提示、推理或工具参数带进聊天。 */
export function readMemberWork(
  store: AdeStore,
  projectId: string,
  memberId: string,
  options: { focusId?: string; limit: number }
): MemberWorkView[] {
  const rows = store.db.prepare(`
    SELECT w.id, w.title, w.status, w.task_id, w.instruction_text, w.result_summary,
           w.blocker_text, w.updated_at, w.session_id
      FROM member_work_turns w
     WHERE w.project_id = ? AND w.member_id = ?
     ORDER BY (w.id = ?) DESC, (w.status IN ('running','queued')) DESC, w.updated_at DESC, w.id DESC
     LIMIT ?
  `).all(projectId, memberId, options.focusId ?? '', options.limit)
  // 旧版问询可能在失败前没有回填 session_id，使用该回合专属的上下文键找回。
  const events = store.db.prepare(`
    SELECT e.type, MAX(e.created_at) AS at FROM agent_session_events e
     WHERE e.session_id = (
       SELECT s.id FROM agent_sessions s
        WHERE s.project_id = ? AND s.member_id = ? AND s.context_key = ?
          AND (? IS NULL OR s.id = ?)
        ORDER BY s.last_active_at DESC LIMIT 1
     ) AND e.type IN ('user','tool','plan','permission','text','error','turn-end')
     GROUP BY e.type ORDER BY MAX(e.seq)
  `)
  return rows.map((row) => ({
    id: String(row.id),
    title: redactFailureDetail(String(row.title), 240),
    taskId: row.task_id == null ? null : String(row.task_id),
    status: row.status as MemberWorkView['status'],
    instruction: redactFailureDetail(String(row.instruction_text ?? ''), 4000),
    result: redactFailureDetail(String(row.result_summary ?? ''), 16000),
    blocker: redactFailureDetail(String(row.blocker_text ?? ''), 800),
    updatedAt: String(row.updated_at),
    activity: events.all(projectId, memberId, `member-work:${row.id}`, row.session_id, row.session_id) as MemberWorkView['activity']
  }))
}
