import { describe, expect, it } from 'vitest'
import { ADE_TOOL_LABELS, hostToolLabelOf } from '../ade-tool-labels'

describe('ADE_TOOL_LABELS', () => {
  it('每个工具名都有非空短标签', () => {
    for (const [name, label] of Object.entries(ADE_TOOL_LABELS)) {
      expect(name.startsWith('ade_')).toBe(true)
      expect(label.length).toBeGreaterThan(0)
    }
  })
})

describe('hostToolLabelOf', () => {
  it('裸工具名直接命中（Codex 的 MCP 调用标题就是工具名）', () => {
    expect(hostToolLabelOf({ title: 'ade_status_report', kind: 'mcpToolCall' })).toBe('汇报进展')
    expect(hostToolLabelOf({ title: 'ade_goal_propose' })).toBe('提出目标')
    expect(hostToolLabelOf({ title: 'ade_browser_research' })).toBe('浏览器调研')
  })

  it('ACP 风格的 mcp 前缀标题能匹配（前面是下划线、冒号、空格都行）', () => {
    expect(hostToolLabelOf({ title: 'mcp__tk-money-ade__ade_status_report' })).toBe('汇报进展')
    expect(hostToolLabelOf({ title: '工具调用：ade_project_read' })).toBe('读取项目')
    expect(hostToolLabelOf({ title: 'ade_workspace_read (running)' })).toBe('读取文件')
  })

  it('后缀更长的名字不算命中（ade_status_report_v2 不算 ade_status_report）', () => {
    expect(hostToolLabelOf({ title: 'ade_status_report_v2' })).toBeNull()
    expect(hostToolLabelOf({ title: 'mcp__x__ade_goal_propose_draft' })).toBeNull()
  })

  it('前面紧跟字母或数字的不算命中', () => {
    expect(hostToolLabelOf({ title: 'xade_status_report' })).toBeNull()
    expect(hostToolLabelOf({ title: '2ade_goal_propose' })).toBeNull()
  })

  it('多个工具名都匹配时取最长的那个', () => {
    // ade_workspace_read（18 字符）比 ade_status_report（17 字符）长，取更长的那个的标签
    expect(hostToolLabelOf({ title: 'ade_status_report + ade_workspace_read' })).toBe('读取文件')
    // 换个顺序结论不变：规则与出现顺序无关
    expect(hostToolLabelOf({ title: 'ade_workspace_read + ade_status_report' })).toBe('读取文件')
  })

  it('认不出的标题返回 null', () => {
    expect(hostToolLabelOf({ title: 'Ran command: npm run build', kind: 'execution' })).toBeNull()
    expect(hostToolLabelOf({ title: '读取文件' })).toBeNull()
    expect(hostToolLabelOf({})).toBeNull()
    expect(hostToolLabelOf({ title: '' })).toBeNull()
  })
})
