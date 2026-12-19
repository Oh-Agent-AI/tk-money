import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AcpMcpHttpServer } from '../runtime/dsh-acp-client'
import {
  codexConfigDefinesStdioServer,
  codexHomeDir,
  codexHostMcpStateOf,
  codexHostMcpStatusEntryOf,
  codexHostMcpVerdictOf,
  codexHostToolsThreadConfig,
  codexMcpToolCountOf,
  readCodexConfigToml,
  readCodexHostToolsConflict
} from '../agent-session/codex-host-tools'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

function hostServer(token: string): AcpMcpHttpServer {
  return {
    type: 'http',
    name: 'tk-money-ade',
    url: 'http://127.0.0.1:4545/mcp',
    headers: [{ name: 'Authorization', value: `Bearer ${token}` }]
  }
}

describe('codexHostToolsThreadConfig（thread/start 的线程配置）', () => {
  it('写 mcp_servers.<名字>.url 与 .http_headers，头按名字映射', () => {
    const config = codexHostToolsThreadConfig(hostServer('tok-1'))
    expect(config).toEqual({
      'mcp_servers.tk-money-ade.url': 'http://127.0.0.1:4545/mcp',
      'mcp_servers.tk-money-ade.http_headers': { Authorization: 'Bearer tok-1' }
    })
  })

  it('没有头时只写 url 键', () => {
    const config = codexHostToolsThreadConfig({ ...hostServer('tok'), headers: [] })
    expect(config).toEqual({ 'mcp_servers.tk-money-ade.url': 'http://127.0.0.1:4545/mcp' })
  })
})

describe('codexConfigDefinesStdioServer（同名 stdio 冲突的保守判断）', () => {
  it('同名段 + command、单独段头、点号键、内联表都算冲突', () => {
    // [mcp_servers.tk-money-ade] 段 + command 键
    expect(codexConfigDefinesStdioServer('[mcp_servers.tk-money-ade]\ncommand = "npx"\nargs = ["-y", "x"]\n', 'tk-money-ade')).toBe(true)
    // 只有段头（看不出 url）：保守按 stdio 处理
    expect(codexConfigDefinesStdioServer('[mcp_servers.tk-money-ade]\n', 'tk-money-ade')).toBe(true)
    // 引号段头
    expect(codexConfigDefinesStdioServer('[mcp_servers."tk-money-ade"]\ncommand = "npx"\n', 'tk-money-ade')).toBe(true)
    // 点号键
    expect(codexConfigDefinesStdioServer('mcp_servers.tk-money-ade.command = "npx"\n', 'tk-money-ade')).toBe(true)
    // 内联表
    expect(codexConfigDefinesStdioServer('mcp_servers.tk-money-ade = { command = "npx", args = ["a"] }\n', 'tk-money-ade')).toBe(true)
    // [mcp_servers] 父表下的内联表
    expect(codexConfigDefinesStdioServer('[mcp_servers]\ntk-money-ade = { command = "npx" }\n', 'tk-money-ade')).toBe(true)
    // 数组形式的段头也算
    expect(codexConfigDefinesStdioServer('[[mcp_servers.tk-money-ade]]\ncommand = "npx"\n', 'tk-money-ade')).toBe(true)
  })

  it('同名的 url 服务不算冲突（合并无害，照常挂）', () => {
    expect(codexConfigDefinesStdioServer('mcp_servers.tk-money-ade.url = "http://127.0.0.1:1/mcp"\n', 'tk-money-ade')).toBe(false)
    expect(codexConfigDefinesStdioServer('[mcp_servers.tk-money-ade]\nurl = "http://127.0.0.1:1/mcp"\n', 'tk-money-ade')).toBe(false)
    expect(codexConfigDefinesStdioServer('mcp_servers.tk-money-ade = { url = "http://127.0.0.1:1/mcp" }\n', 'tk-money-ade')).toBe(false)
    expect(codexConfigDefinesStdioServer('[mcp_servers]\ntk-money-ade = { url = "http://127.0.0.1:1/mcp" }\n', 'tk-money-ade')).toBe(false)
  })

  it('没有同名、注释和别的服务都不算冲突', () => {
    expect(codexConfigDefinesStdioServer('', 'tk-money-ade')).toBe(false)
    expect(codexConfigDefinesStdioServer('# mcp_servers.tk-money-ade = { command = "x" }\n', 'tk-money-ade')).toBe(false)
    expect(codexConfigDefinesStdioServer('[mcp_servers.other]\ncommand = "npx"\n', 'tk-money-ade')).toBe(false)
    expect(codexConfigDefinesStdioServer('mcp_servers.other.command = "npx"\n', 'tk-money-ade')).toBe(false)
    // 同名出现在别的表下不算（mcp_test_servers 等）
    expect(codexConfigDefinesStdioServer('[mcp_test_servers.tk-money-ade]\ncommand = "npx"\n', 'tk-money-ade')).toBe(false)
    // 段名前缀不同不算
    expect(codexConfigDefinesStdioServer('[mcp_servers.tk-money-ade-extra]\ncommand = "npx"\n', 'tk-money-ade')).toBe(false)
  })

  it('同一个名字里 command 优先于 url（混合写法保守按冲突处理）', () => {
    expect(
      codexConfigDefinesStdioServer('[mcp_servers.tk-money-ade]\ncommand = "npx"\nurl = "http://127.0.0.1:1/mcp"\n', 'tk-money-ade')
    ).toBe(true)
  })
})

describe('codexHostMcpStateOf（mcpServer/* 通知的状态映射，解析从宽）', () => {
  it('就绪/失败/进行中的常见取值都能归一；cancelled 按 failed 处理（2026-12-19 实测）', () => {
    expect(codexHostMcpStateOf('ready')).toBe('ready')
    expect(codexHostMcpStateOf('connected')).toBe('ready')
    expect(codexHostMcpStateOf(' Running ')).toBe('ready')
    expect(codexHostMcpStateOf('failed')).toBe('failed')
    expect(codexHostMcpStateOf('cancelled')).toBe('failed')
    expect(codexHostMcpStateOf('disconnected')).toBe('failed')
    expect(codexHostMcpStateOf('starting')).toBe('pending')
    expect(codexHostMcpStateOf('connecting')).toBe('pending')
  })

  it('认不出的值返回 null（调用方保持原状，不猜）', () => {
    expect(codexHostMcpStateOf('weird-state')).toBeNull()
    expect(codexHostMcpStateOf('')).toBeNull()
    expect(codexHostMcpStateOf(42)).toBeNull()
    expect(codexHostMcpStateOf(null)).toBeNull()
    expect(codexHostMcpStateOf(undefined)).toBeNull()
  })
})

describe('codexMcpToolCountOf / codexHostMcpStatusEntryOf / codexHostMcpVerdictOf（mcpServerStatus/list）', () => {
  const answer = (entry: unknown): unknown => ({ data: [entry], nextCursor: null })

  it('tools 是以工具名为键的对象或数组都能数出工具数（两种形状都收）', () => {
    expect(codexMcpToolCountOf({ probe_tool: { name: 'probe_tool' }, other: { name: 'other' } })).toBe(2)
    expect(codexMcpToolCountOf([{ name: 'a' }, { name: 'b' }, { name: 'c' }])).toBe(3)
    expect(codexMcpToolCountOf({})).toBe(0)
    expect(codexMcpToolCountOf([])).toBe(0)
    expect(codexMcpToolCountOf(undefined)).toBe(0)
    expect(codexMcpToolCountOf('nope')).toBe(0)
  })

  it('按名字找条目，runtimeStatus/tools/toolsError 宽松读取', () => {
    const entry = codexHostMcpStatusEntryOf(
      answer({ name: 'tk-money-ade', runtimeStatus: 'connected', tools: { t: {} } }),
      'tk-money-ade'
    )
    expect(entry).toMatchObject({ name: 'tk-money-ade', runtimeStatus: 'connected' })
    expect(codexMcpToolCountOf(entry!.tools)).toBe(1)
    // 没有这个名字、data 缺失或应答不是对象都返回 null
    expect(codexHostMcpStatusEntryOf(answer({ name: 'other', runtimeStatus: 'connected' }), 'tk-money-ade')).toBeNull()
    expect(codexHostMcpStatusEntryOf({ data: 'nope' }, 'tk-money-ade')).toBeNull()
    expect(codexHostMcpStatusEntryOf(null, 'tk-money-ade')).toBeNull()
  })

  it('connected 且有工具才 ready；failed 或带 toolsError 判 failed；starting 没有定论', () => {
    expect(codexHostMcpVerdictOf({ name: 'x', runtimeStatus: 'connected', tools: { t: {} }, toolsError: null })).toBe('ready')
    expect(codexHostMcpVerdictOf({ name: 'x', runtimeStatus: 'failed', tools: [], toolsError: null })).toBe('failed')
    expect(codexHostMcpVerdictOf({ name: 'x', runtimeStatus: 'connected', tools: {}, toolsError: 'boom' })).toBe('failed')
    expect(codexHostMcpVerdictOf({ name: 'x', runtimeStatus: 'starting', tools: [], toolsError: null })).toBeNull()
    // connected 但一个工具都没有：不算 ready，继续等
    expect(codexHostMcpVerdictOf({ name: 'x', runtimeStatus: 'connected', tools: {}, toolsError: null })).toBeNull()
    expect(codexHostMcpVerdictOf(null)).toBeNull()
  })
})

describe('readCodexHostToolsConflict（读不到文件按没有冲突处理）', () => {
  it('CODEX_HOME 指向的 config.toml 生效；文件缺失返回 false', () => {
    const home = mkdtempSync(join(tmpdir(), 'codex-home-'))
    tempDirs.push(home)
    expect(readCodexHostToolsConflict(home)).toBe(false)
    expect(readCodexConfigToml(join(home, 'not-exist'))).toBeNull()

    writeFileSync(join(home, 'config.toml'), '[mcp_servers.tk-money-ade]\ncommand = "npx"\n', 'utf-8')
    expect(readCodexHostToolsConflict(home)).toBe(true)

    const clean = mkdtempSync(join(tmpdir(), 'codex-home-clean-'))
    tempDirs.push(clean)
    writeFileSync(join(clean, 'config.toml'), '[mcp_servers.other]\ncommand = "npx"\n', 'utf-8')
    expect(readCodexHostToolsConflict(clean)).toBe(false)
  })

  it('codexHomeDir 读 CODEX_HOME，缺省回 home 目录下的 .codex', () => {
    expect(codexHomeDir({ CODEX_HOME: 'D:/codex-home' })).toBe('D:/codex-home')
    expect(codexHomeDir({ CODEX_HOME: '  ' })).toBe(join(codexHomeDir({})))
  })
})
