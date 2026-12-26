/**
 * 宿主工具（ADE MCP）的中文短标签（spec 管家动作化 §6.5）。
 *
 * 实时回合块里的工具行来自会话事件，各家 Agent 给 MCP 工具调用起的标题不一样
 * （ACP 原样转发 Agent 给的 title，Codex 的 MCP 调用标题就是工具名本身），协议里
 * 没有统一的工具名字段。这里按「标题里出现工具名」匹配出短标签给 CEO 看；
 * 原始标题仍由渲染层保留，悬停可核对。工具名与定义只有 mcp/ 一份，标签只有这里一份。
 */

/** 工具名到短标签；新增宿主工具时同步补一行（一致性测试会盯着） */
export const ADE_TOOL_LABELS: Record<string, string> = {
  ade_goal_propose: '提出目标',
  ade_status_report: '汇报进展',
  ade_execution_pause: '暂停执行',
  ade_execution_resume: '恢复执行',
  ade_project_read: '读取项目',
  ade_work_order_propose: '起草工单',
  ade_metrics_record: '记录指标',
  ade_work_order_read: '读取工单',
  ade_artifact_read: '读取产物',
  ade_workspace_read: '读取文件',
  ade_workspace_write: '写入文件',
  ade_delivery_submit: '提交交付',
  ade_browser_research: '浏览器调研',
  ade_browser_use: '浏览器操作',
  ade_context_search: '检索记录',
  ade_context_read: '读取记录'
}

/** 名字字符：字母与数字（工具名前不允许紧贴；名字后连下划线也不允许紧贴） */
const NAME_CHAR_BEFORE = /[A-Za-z0-9]/
/** 名字后紧贴字母、数字或下划线都算更长的名字（ade_status_report_v2 不算 ade_status_report） */
const NAME_CHAR_AFTER = /[A-Za-z0-9_]/

/** 标题里是否出现这个工具名，且出现处的边界符合「独立名字」的规则 */
function titleContainsToolName(title: string, name: string): boolean {
  let from = 0
  while (from <= title.length - name.length) {
    const at = title.indexOf(name, from)
    if (at < 0) return false
    const before = at > 0 ? title[at - 1] : ''
    const after = title[at + name.length] ?? ''
    if (!NAME_CHAR_BEFORE.test(before) && !NAME_CHAR_AFTER.test(after)) return true
    from = at + 1
  }
  return false
}

/**
 * 从会话事件的标题里找宿主工具名，找到返回短标签，找不到返回 null（渲染层回退显示原始标题）。
 * 匹配规则：工具名在标题里出现，后面不紧跟字母、数字、下划线；前面不紧跟字母或数字
 * （前面是下划线、冒号、空格都可以，所以 mcp__tk-money-ade__ade_status_report 能匹配上）。
 * 多个工具名都匹配时取最长的那个。
 */
export function hostToolLabelOf(event: { title?: string; kind?: string }): string | null {
  const title = event?.title
  if (typeof title !== 'string' || title.length === 0) return null
  let best: string | null = null
  for (const name of Object.keys(ADE_TOOL_LABELS)) {
    if (!titleContainsToolName(title, name)) continue
    if (best === null || name.length > best.length) best = name
  }
  return best === null ? null : ADE_TOOL_LABELS[best]
}
