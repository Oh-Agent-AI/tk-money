import { describe, expect, it } from 'vitest'
import { ADE_MCP_TOOL_DEFINITIONS } from '../mcp/ade-mcp-credentials'
import { ADE_BOT_TOOL_DEFINITIONS } from '../mcp/bot-tools'
import { ADE_TOOL_LABELS } from '../../shared/ade-tool-labels'

// 同源校验：宿主 MCP 的两份工具定义（任务级 + 管家级）里的每个工具都要有中文标签，
// 标签表里也不允许出现定义之外的工具名。以后加工具忘了加标签，这个文件会失败。
describe('宿主工具标签与工具定义同源（spec 管家动作化 §6.5）', () => {
  it('ADE_MCP_TOOL_DEFINITIONS 与 ADE_BOT_TOOL_DEFINITIONS 的每个工具都有标签', () => {
    const defined = [
      ...ADE_MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
      ...ADE_BOT_TOOL_DEFINITIONS.map((tool) => tool.name)
    ]
    for (const name of defined) {
      expect(ADE_TOOL_LABELS[name], `工具 ${name} 缺少中文标签`).toBeTruthy()
    }
  })

  it('标签表里没有两份工具定义之外的工具名', () => {
    const defined = new Set<string>([
      ...ADE_MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
      ...ADE_BOT_TOOL_DEFINITIONS.map((tool) => tool.name)
    ])
    for (const name of Object.keys(ADE_TOOL_LABELS)) {
      expect(defined.has(name), `标签表里的 ${name} 不在工具定义里`).toBe(true)
    }
  })

  it('两份定义合起来的工具数与标签表一致', () => {
    const defined = new Set<string>([
      ...ADE_MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
      ...ADE_BOT_TOOL_DEFINITIONS.map((tool) => tool.name)
    ])
    expect(defined.size).toBe(ADE_MCP_TOOL_DEFINITIONS.length + ADE_BOT_TOOL_DEFINITIONS.length)
    expect(Object.keys(ADE_TOOL_LABELS)).toHaveLength(defined.size)
  })
})
