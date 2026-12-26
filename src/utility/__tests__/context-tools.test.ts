import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, sendTeamMessage } from '../db/team-collaboration'
import { createBotToolHandlers } from '../bot/tool-handlers'
import { renderMemoryPromptSection, selectMemoryForPrompt } from '../memory/prompt-memory'
import { callAdeBotTool, ADE_BOT_TOOL_DEFINITIONS, ADE_BOT_TOOL_NAMES, isAdeBotToolName, validateAdeBotToolArgs } from '../mcp/bot-tools'
import {
  ADE_CONTEXT_TOOL_DEFINITIONS,
  CONTEXT_READ_RECEIPT_CHARS,
  CONTEXT_SEARCH_RECEIPT_CHARS,
  capContextReadOutcome,
  capContextSearchOutcome,
  validateAdeContextToolArgs
} from '../mcp/context-tools'
import { ADE_MCP_ACTIONS } from '../../shared/execution-authorization'
import { adeMcpToolVisibility } from '../mcp/ade-mcp-authorization'
import { searchContext } from '../search/context-query'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-context-tools-'))
  dirs.push(dir)
  const store = new AdeStore(join(dir, 'store.sqlite'))
  const project = store.createProject({ name: '检索工具测试项目', category: '解压玩具' })
  ensureDefaultTeam(store, project.id)
  return { store, project }
}

function panelSessionState() {
  // 面板会话（surface !== 'bot'）：检索工具与其它管家级工具一样不可见
  return {
    session: {
      id: 'ses-panel',
      projectId: 'p1',
      agentRole: 'coordinator',
      surface: 'panel',
      purpose: 'interactive',
      status: 'active',
      contextKey: null,
      runtimeId: 'cli_codex',
      nativeSessionId: null,
      ownerKind: 'legacy',
      ownerRef: 'x'
    },
    activeTurn: { runId: null, aborted: false },
    capabilityPassport: null,
    workspaceRoot: null,
    stopBlocked: false
  }
}

describe('检索工具的登记与可见面（K4 / 同源登记）', () => {
  it('两个工具并入管家级名单：名字、定义、动作 id 同源，isAdeBotToolName 覆盖', () => {
    for (const name of ['ade_context_search', 'ade_context_read']) {
      expect(ADE_BOT_TOOL_NAMES).toContain(name)
      expect(isAdeBotToolName(name)).toBe(true)
      const definition = ADE_BOT_TOOL_DEFINITIONS.find((tool) => tool.name === name)
      expect(definition).toBeTruthy()
      expect(ADE_CONTEXT_TOOL_DEFINITIONS.find((tool) => tool.name === name)).toEqual(definition)
    }
    expect(ADE_BOT_TOOL_DEFINITIONS.find((tool) => tool.name === 'ade_context_search')?.action).toBe(
      ADE_MCP_ACTIONS.botContextSearch
    )
    expect(ADE_BOT_TOOL_DEFINITIONS.find((tool) => tool.name === 'ade_context_read')?.action).toBe(
      ADE_MCP_ACTIONS.botContextRead
    )
    // 工具说明写明「这只是检索所得，不是全部记录」（§6.4）
    expect(ADE_BOT_TOOL_DEFINITIONS.find((tool) => tool.name === 'ade_context_search')?.description).toContain(
      '这只是检索所得'
    )
  })

  it('K4 非 bot 会话调用两个工具被拒，拒绝理由与其它管家级工具一致', () => {
    const contextReason = adeMcpToolVisibility({
      toolName: 'ade_context_search',
      state: panelSessionState() as never,
      botToolsRegistered: true
    })
    const projectReadReason = adeMcpToolVisibility({
      toolName: 'ade_project_read',
      state: panelSessionState() as never,
      botToolsRegistered: true
    })
    expect(contextReason.allowed).toBe(false)
    expect(contextReason.reason).toBe(projectReadReason.reason)
    const readReason = adeMcpToolVisibility({
      toolName: 'ade_context_read',
      state: panelSessionState() as never,
      botToolsRegistered: true
    })
    expect(readReason.allowed).toBe(false)
    expect(readReason.reason).toBe(projectReadReason.reason)
  })

  it('callAdeBotTool 分派到执行器：参数按 schema 收窄后透传', async () => {
    const { store, project } = setup()
    try {
      sendTeamMessage(store, {
        send: { projectId: project.id, clientRequestId: 'ct-dispatch', operationKind: 'message', text: '达人分销的佣金改成百分之十五', mode: 'discuss' }
      })
      const handlers = createBotToolHandlers({
        store,
        turnDeps: {} as Parameters<typeof createBotToolHandlers>[0]['turnDeps']
      })
      const outcome = await callAdeBotTool(handlers, project.id, 'ade_context_search', {
        query: '达人佣金'
      })
      // 「达人」「佣金」在原文里不相邻：全部词命中退到任一词命中（matched 如实标注）
      expect(outcome).toMatchObject({ status: 'searched', matched: 'any', total: 1 })
      const readOutcome = await callAdeBotTool(handlers, project.id, 'ade_context_read', {
        kind: 'team_message',
        refId: (outcome as { items: Array<{ refId: string }> }).items[0]!.refId
      })
      expect(readOutcome).toMatchObject({ status: 'found', author: expect.any(String) })
    } finally {
      store.close()
    }
  })
})

describe('检索工具的参数校验', () => {
  it('空 query、超长 query、未知 kind、多余键都拒绝且只拒绝这一次；两条校验路径同源', () => {
    const empty = validateAdeContextToolArgs('ade_context_search', { query: '   ' })
    expect(empty.ok).toBe(false)
    if (!empty.ok) expect(empty.problems[0]!.message).toContain('不能为空')

    const oversized = validateAdeContextToolArgs('ade_context_search', { query: '长'.repeat(201) })
    expect(oversized.ok).toBe(false)
    if (!oversized.ok) expect(oversized.problems[0]!.message).toContain('200')

    const badKind = validateAdeContextToolArgs('ade_context_read', { kind: 'everything', refId: 'x' })
    expect(badKind.ok).toBe(false)
    if (!badKind.ok) expect(badKind.problems.some((p) => p.path === 'kind')).toBe(true)

    const extra = validateAdeContextToolArgs('ade_context_search', { query: '玩具', projectId: 'p1' })
    expect(extra.ok).toBe(false)

    expect(validateAdeContextToolArgs('ade_context_search', { query: '玩具', limit: 10 })).toEqual({
      ok: true,
      args: { query: '玩具', limit: 10 }
    })

    // 宿主入口（validateAdeBotToolArgs）与工具自己的校验同源
    const viaBot = validateAdeBotToolArgs('ade_context_read', { kind: 'everything', refId: 'x' })
    expect(viaBot).toEqual(badKind)
  })
})

describe('超窗提示行（§6.6）', () => {
  it('记忆超出上限时在记忆段末提示未列出条数并指向检索工具；没有超窗时不加行', () => {
    const { store, project } = setup()
    try {
      // 30 条是 PROJECT_MEMORY_LIMITS.count；造 33 条把 3 条挤出提示词
      for (let i = 0; i < 33; i += 1) {
        store.createProjectMemory({ projectId: project.id, content: `第 ${i} 条要记住的经营事实`, source: 'ceo' })
      }
      const entries = selectMemoryForPrompt(store.listProjectMemory(project.id))
      const rendered = renderMemoryPromptSection(entries)
      const omitted = entries.filter((entry) => !entry.inPrompt).length
      expect(omitted).toBe(3)
      expect(rendered).toContain('另有 3 条记忆未列出，用 ade_context_search 查。')
      // 提示行在记忆段末（最后一行）
      expect(rendered.trim().endsWith('另有 3 条记忆未列出，用 ade_context_search 查。')).toBe(true)

      const fewEntries = selectMemoryForPrompt([
        { id: 'm1', projectId: project.id, content: '只有一条', source: 'ceo', sourceRetrospectiveId: null, approvedContentHash: null, createdAt: '2026-12-26T00:00:00.000Z' }
      ])
      expect(renderMemoryPromptSection(fewEntries)).not.toContain('ade_context_search')
    } finally {
      store.close()
    }
  })
})

describe('回执上限（J8）', () => {
  it('搜索回执不超过 6,000 字符；溢出时从尾部裁条并置 hasMore', () => {
    const { store, project } = setup()
    try {
      const filler = '达人合作进展记录，包含寄样、报价、档期与返稿的完整流水，特意写长以撑爆回执上限。'.repeat(4)
      for (let i = 0; i < 30; i += 1) {
        sendTeamMessage(store, {
          send: { projectId: project.id, clientRequestId: `cap-${i}`, operationKind: 'message', text: `${filler}第 ${i} 条`, mode: 'discuss' }
        })
      }
      const result = searchContext(store, {
        projectId: project.id,
        query: '达人',
        limit: 20
      })
      const capped = capContextSearchOutcome(result)
      // 信封（tool + requestId）算在内也要在 6,000 字符以内
      const envelope = JSON.stringify({ tool: 'ade_context_search', requestId: 'req_' + 'x'.repeat(48), ...capped })
      expect(envelope.length).toBeLessThanOrEqual(6_000)
      expect(CONTEXT_SEARCH_RECEIPT_CHARS).toBeLessThanOrEqual(5_800)
      if (result.items.length > capped.items.length) {
        expect(capped.hasMore).toBe(true)
        expect(capped.truncatedByLimit).toBe(true)
      }
    } finally {
      store.close()
    }
  })

  it('取回回执不超过 8,000 字符，正文截短后给 nextOffset 与说明', () => {
    const longText = '解压玩具的库存与物流记录。'.repeat(1200)
    const outcome = capContextReadOutcome({
      status: 'found',
      kind: 'memory',
      refId: 'mem_x',
      author: 'CEO 交代',
      at: '2026-12-26T00:00:00.000Z',
      taskId: null,
      source: 'ceo',
      approvalStatus: null,
      recordStatus: null,
      text: longText,
      offset: 0,
      nextOffset: null,
      totalChars: longText.length
    })
    const envelope = JSON.stringify({ tool: 'ade_context_read', requestId: 'req_' + 'x'.repeat(48), ...outcome })
    expect(envelope.length).toBeLessThanOrEqual(8_000)
    expect(CONTEXT_READ_RECEIPT_CHARS).toBeLessThanOrEqual(7_800)
    expect(outcome.nextOffset).not.toBeNull()
    expect(outcome.note).toContain('nextOffset')
    // 正文页本身 ≤ 8,000 字：不触cap的短结果原样保留
    const small = capContextReadOutcome({
      status: 'found',
      kind: 'memory',
      refId: 'mem_y',
      author: 'CEO 交代',
      at: '2026-12-26T00:00:00.000Z',
      taskId: null,
      source: 'ceo',
      approvalStatus: null,
      recordStatus: null,
      text: '短记忆',
      offset: 0,
      nextOffset: null,
      totalChars: 3
    })
    expect(small.text).toBe('短记忆')
    expect(small.note).toBeUndefined()
  })

  it('取回裁剪按字留满：一页 8,000 字的正文只裁掉放不下的那一点，nextOffset 接在留下的字后面', () => {
    const page = Array.from({ length: 8_000 }, (_, i) => '解压玩具库存物流'[i % 8]).join('')
    const outcome = capContextReadOutcome({
      status: 'found',
      kind: 'memory',
      refId: 'mem_long',
      author: 'CEO 交代',
      at: '2026-12-26T00:00:00.000Z',
      taskId: null,
      source: 'ceo',
      approvalStatus: null,
      recordStatus: null,
      text: page,
      offset: 8_000,
      nextOffset: 16_000,
      totalChars: 20_000
    })
    const envelope = JSON.stringify({ tool: 'ade_context_read', requestId: 'req_' + 'x'.repeat(48), ...outcome })
    expect(envelope.length).toBeLessThanOrEqual(8_000)
    // 对半砍只会剩 4,000 字；按字留满应接近 7,800 的回执上限
    const kept = Array.from(outcome.text!).length
    expect(kept).toBeGreaterThanOrEqual(7_000)
    expect(outcome.nextOffset).toBe(8_000 + kept)
    expect(outcome.totalChars).toBe(20_000)
    expect(outcome.note).toContain('nextOffset')
    // 接着读不重不漏：从 nextOffset 取的那一页正好接上
    expect(outcome.nextOffset).toBeLessThan(16_000)
  })
})
