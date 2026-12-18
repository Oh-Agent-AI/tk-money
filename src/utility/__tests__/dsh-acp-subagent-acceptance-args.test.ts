import { createServer } from 'node:http'
import { describe, expect, it } from 'vitest'

// DSH-02 真机验收脚本是独立 .mjs（刻意不 import TK-Money 生产代码），这里用动态
// import() 加载它并只测导出的纯函数（参数解析 + ADE MCP 声明/脱敏）。脚本只在被
// 直接执行时才 auto-run，import 不会启动 DSH。
interface AcpMcpHttpServerShape {
  type: 'http'
  name: string
  url: string
  headers: Array<{ name: string; value: string }>
}

interface AdeToolCallSummary {
  name: string
  isError?: boolean | null
}

interface AdeMcpToolListProbe {
  ok: boolean
  status: number | null
  toolNames: string[]
  error: string | null
}

interface AdeAcceptanceScript {
  ADE_MCP_SERVER_NAME: string
  parseArgs(argv: string[]): Record<string, unknown>
  buildAdeMcpDeclaration(input: { url: string; token: string }): AcpMcpHttpServerShape
  adeMcpServersForRequest(adeMcp: { declaration: AcpMcpHttpServerShape } | null): AcpMcpHttpServerShape[]
  redactAdeMcpUrl(url: string): string
  redactMcpServerForEvidence(server: unknown): Record<string, unknown>
  redactSecrets(value: unknown, secrets: string[], placeholder?: string): unknown
  probeAdeMcpToolList(url: string, token: string, timeoutMs?: number): Promise<AdeMcpToolListProbe>
  collectAdeToolCallAttribution(
    sessions: Array<{ sessionId: string | null; origin?: string; toolCalls: AdeToolCallSummary[] }>
  ): {
    adeToolCallCount: number
    unpinnedCallCount: number
    bySession: Array<{ sessionId: string; origin: string; names: string[]; callCount: number; errorCount: number }>
    transportCallerIdentity: string
    scope: string
    conclusion: string
  }
}

const scriptModuleUrl = new URL('../../../scripts/dsh-acp-subagent-acceptance.mjs', import.meta.url)

async function loadScript(): Promise<AdeAcceptanceScript> {
  return (await import(scriptModuleUrl.href)) as AdeAcceptanceScript
}

describe('DSH-02 验收脚本的 ADE MCP 参数解析与证据脱敏（导出纯函数）', () => {
  it('keeps the CLI defaults and parses the new ADE MCP flags', async () => {
    const script = await loadScript()
    const defaults = script.parseArgs([])
    expect(defaults.adeMcpUrl).toBeNull()
    expect(defaults.adeMcpTokenFile).toBeNull()
    expect(defaults.adeToolPromptFile).toBeNull()
    expect(defaults.model).toBe('auto')
    expect(defaults.skipCancel).toBe(false)

    const opts = script.parseArgs([
      '--out',
      'out-dir',
      '--ade-mcp-url',
      'http://127.0.0.1:8765/mcp',
      '--ade-mcp-token-file',
      'C:/temp/ade-token.txt',
      '--ade-tool-prompt-file',
      'rg05-prompt.txt',
      '--skip-cancel'
    ])
    expect(opts.out).toBe('out-dir')
    expect(opts.adeMcpUrl).toBe('http://127.0.0.1:8765/mcp')
    expect(opts.adeMcpTokenFile).toBe('C:/temp/ade-token.txt')
    expect(opts.adeToolPromptFile).toBe('rg05-prompt.txt')
    expect(opts.skipCancel).toBe(true)
  })

  it('rejects half-configured or non-http ADE MCP options', async () => {
    const script = await loadScript()
    expect(() => script.parseArgs(['--ade-mcp-url', 'http://127.0.0.1:8765/mcp'])).toThrow(/must be given together/)
    expect(() => script.parseArgs(['--ade-mcp-token-file', 'token.txt'])).toThrow(/must be given together/)
    expect(() =>
      script.parseArgs(['--ade-mcp-url', 'ftp://127.0.0.1/mcp', '--ade-mcp-token-file', 'token.txt'])
    ).toThrow(/http\(s\) URL/)
    expect(() =>
      script.parseArgs(['--ade-mcp-url', 'not-a-url', '--ade-mcp-token-file', 'token.txt'])
    ).toThrow(/http\(s\) URL/)
    expect(() => script.parseArgs(['--ade-tool-prompt-file', 'prompt.txt'])).toThrow(/requires/)
  })

  it('builds the production-shaped http declaration and the session/new payload', async () => {
    const script = await loadScript()
    expect(script.ADE_MCP_SERVER_NAME).toBe('tk-money-ade')
    const declaration = script.buildAdeMcpDeclaration({ url: 'http://127.0.0.1:8765/mcp', token: 'abc123' })
    expect(declaration).toEqual({
      type: 'http',
      name: 'tk-money-ade',
      url: 'http://127.0.0.1:8765/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer abc123' }]
    })
    expect(script.adeMcpServersForRequest(null)).toEqual([])
    expect(script.adeMcpServersForRequest({ declaration })).toEqual([declaration])
  })

  it('redacts the MCP declaration for evidence: header names only, sanitized URL', async () => {
    const script = await loadScript()
    const declaration = script.buildAdeMcpDeclaration({
      url: 'http://127.0.0.1:8765/mcp?tracking=1#frag',
      token: 's3cret-token-value'
    })
    const evidence = script.redactMcpServerForEvidence(declaration)
    expect(evidence).toEqual({
      type: 'http',
      name: 'tk-money-ade',
      url: 'http://127.0.0.1:8765/mcp',
      headerNames: ['Authorization']
    })
    const serialized = JSON.stringify(evidence)
    expect(serialized).not.toContain('s3cret-token-value')
    expect(serialized).not.toContain('Bearer')
    expect(serialized).not.toContain('tracking=1')
    // stdio 声明（本脚本不使用）也只留名字，不留 env 值。
    const stdio = script.redactMcpServerForEvidence({
      type: 'stdio',
      name: 'x',
      command: 'cmd',
      args: ['a'],
      env: [{ name: 'KEY', value: 'VAL' }]
    })
    expect(stdio).toEqual({ type: 'stdio', name: 'x', command: 'cmd', argCount: 1, envNames: ['KEY'] })
  })

  it('redacts secrets from nested evidence values and plain text without mutating the input', async () => {
    const script = await loadScript()
    const secret = 's3cret-token-value'
    const input = { a: ['x ' + secret, { b: 'Bearer ' + secret }], c: 'clean' }
    const redacted = script.redactSecrets(input, [secret], '<ade-token-redacted>') as typeof input
    expect(JSON.stringify(redacted)).not.toContain(secret)
    expect(redacted.a[0]).toBe('x <ade-token-redacted>')
    expect((redacted.a[1] as { b: string }).b).toBe('Bearer <ade-token-redacted>')
    expect(redacted.c).toBe('clean')
    expect(JSON.stringify(input)).toContain(secret)
    expect(script.redactSecrets('plain text', [])).toBe('plain text')
    expect(script.redactSecrets('http://127.0.0.1/mcp', [secret])).toBe('http://127.0.0.1/mcp')
  })

  it('pins ade tool calls to native sessions and records the shared root/tree transport boundary', async () => {
    const script = await loadScript()
    const empty = script.collectAdeToolCallAttribution([])
    expect(empty.adeToolCallCount).toBe(0)
    expect(empty.bySession).toEqual([])
    expect(empty.transportCallerIdentity).toBe('shared')
    expect(empty.scope).toBe('root/tree')
    expect(empty.conclusion).toContain('No ADE tool calls')

    const sessions = [
      {
        sessionId: 'root-1',
        origin: 'root',
        toolCalls: [
          { name: 'subagent' },
          { name: 'ade_work_order_read', isError: null },
          { name: 'ade_work_order_read', isError: false }
        ]
      },
      { sessionId: 'child-1', origin: 'subagent', toolCalls: [{ name: 'ade_work_order_read', isError: false }] },
      { sessionId: 'child-2', origin: 'subagent', toolCalls: [{ name: 'ade_workspace_read', isError: true }] },
      { sessionId: 'child-3', origin: 'subagent', toolCalls: [{ name: 'subagent' }] }
    ]
    const result = script.collectAdeToolCallAttribution(sessions)
    expect(result.adeToolCallCount).toBe(4)
    expect(result.unpinnedCallCount).toBe(0)
    expect(result.bySession).toHaveLength(3)
    expect(result.bySession[0]).toEqual({
      sessionId: 'root-1',
      origin: 'root',
      names: ['ade_work_order_read'],
      callCount: 2,
      errorCount: 0
    })
    expect(result.bySession[2]).toEqual({
      sessionId: 'child-2',
      origin: 'subagent',
      names: ['ade_workspace_read'],
      callCount: 1,
      errorCount: 1
    })
    expect(result.conclusion).toContain('pinned to concrete native sessions')

    // 归属不了的调用按 root/tree 共享信任边界记录，不伪造独立调用者。
    const unpinned = script.collectAdeToolCallAttribution([
      { sessionId: null, origin: 'root', toolCalls: [{ name: 'ade_work_order_read', isError: null }] }
    ])
    expect(unpinned.adeToolCallCount).toBe(1)
    expect(unpinned.unpinnedCallCount).toBe(1)
    expect(unpinned.bySession).toEqual([])
    expect(unpinned.conclusion).toContain('root/tree shared trust boundary')
  })

  it('probes tools/list against the mounted endpoint and reports auth failures honestly', async () => {
    const script = await loadScript()
    const token = 'probe-token'
    const server = createServer((request, response) => {
      request.on('end', () => {
        const auth = request.headers.authorization ?? ''
        response.writeHead(auth === `Bearer ${token}` ? 200 : 401, {
          'Content-Type': 'application/json; charset=utf-8'
        })
        response.end(
          JSON.stringify(
            auth === `Bearer ${token}`
              ? { jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'ade_work_order_read' }, { name: 'ade_workspace_read' }] } }
              : { error: 'invalid_or_expired_credential' }
          )
        )
      }).resume()
    })
    await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening))
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('probe test server did not bind')
      const url = `http://127.0.0.1:${address.port}/mcp`

      const good = await script.probeAdeMcpToolList(url, token)
      expect(good).toEqual({ ok: true, status: 200, toolNames: ['ade_work_order_read', 'ade_workspace_read'], error: null })
      const bad = await script.probeAdeMcpToolList(url, 'wrong-token')
      expect(bad.ok).toBe(false)
      expect(bad.status).toBe(401)
      expect(bad.toolNames).toEqual([])
    } finally {
      await new Promise<void>((closed) => server.close(() => closed()))
    }
  })
})
