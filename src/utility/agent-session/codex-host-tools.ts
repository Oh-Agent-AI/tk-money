import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AcpMcpHttpServer } from '../runtime/dsh-acp-client'
import { ADE_MCP_SERVER_NAME } from '../mcp/ade-mcp-credentials'
import type { HostMcpAttachState } from './session-handle'

/**
 * Codex 的宿主工具通道（规格「管家动作化与 Agent 通道」§7.2、§7.3）：
 * 宿主签发的 HTTP MCP 声明写进 `thread/start` 的线程配置，只对这条线程可见，
 * 不改用户的 `config.toml`，也不需要文件夹信任。这里放拼配置与判断冲突的纯函数。
 */

/**
 * 线程配置的键形（对齐 Orca `bot-tools-codex.ts` 的点号键写法）：
 * `mcp_servers.<名字>.url` 与 `mcp_servers.<名字>.http_headers`。
 * 点号键是对用户服务器的合并补充，不会整体替换用户的 `mcp_servers`。
 */
export function codexHostToolsThreadConfig(server: AcpMcpHttpServer): Record<string, unknown> {
  const headers: Record<string, string> = {}
  for (const header of server.headers) {
    headers[header.name] = header.value
  }
  const config: Record<string, unknown> = {
    [`mcp_servers.${server.name}.url`]: server.url
  }
  if (Object.keys(headers).length > 0) {
    config[`mcp_servers.${server.name}.http_headers`] = headers
  }
  return config
}

/** 把 TOML 键路径或表头按点切开（引号段先去引号）；只处理驱动要认的形状，不求完整 TOML 解析 */
function splitTomlKeyPath(content: string): string[] {
  const parts: string[] = []
  let current = ''
  let quote: string | null = null
  for (const ch of content) {
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '.') {
      parts.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  parts.push(current.trim())
  return parts.filter((part) => part.length > 0)
}

/**
 * 用户 `config.toml` 里有没有名为 `<name>` 的 stdio 服务（规格 §7.3）：
 * url 服务被合并进用户同名的 stdio 服务后，所有线程都会起不来，所以遇到同名 stdio 就退让不挂。
 *
 * 不新增依赖，保守逐行判断，认得这些形状：
 * - `[mcp_servers.<名字>]` 段（含 `[[...]]` 与引号写法）；
 * - `mcp_servers.<名字>.command = …` 这类点号键；
 * - `mcp_servers.<名字> = { … }` 内联表，以及 `[mcp_servers]` 段下的 `<名字> = { … }`。
 * 同名服务带 `url` 键的按 url 服务处理（合并无害，照常挂）；只有段头或内联表看不出
 * `url` 的按 stdio 处理（保守 = 宁可退让）。读不到文件按「没有冲突」处理，由调用方负责。
 */
export function codexConfigDefinesStdioServer(toml: string, name: string): boolean {
  let nameSeen = false
  let nameHasUrl = false
  let nameHasCommand = false
  let inMcpServersTable = false
  /** 在 `[mcp_servers.<名字>]` 段内：段头出现即算同名，键随后补 url/command 证据 */
  let inSameNameSection = false
  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const section = /^\[{1,2}\s*(.+?)\s*\]{1,2}$/.exec(line)
    if (section) {
      const parts = splitTomlKeyPath(section[1])
      inMcpServersTable = parts[0] === 'mcp_servers' && parts.length === 1
      inSameNameSection = parts[0] === 'mcp_servers' && parts[1] === name
      if (inSameNameSection) nameSeen = true
      continue
    }
    const eq = line.indexOf('=')
    if (eq < 0) continue
    const keyParts = splitTomlKeyPath(line.slice(0, eq))
    if (keyParts[0] === 'mcp_servers' && keyParts[1] === name) {
      nameSeen = true
      if (keyParts.length === 2) {
        // 内联表：url/command 只能从值里认
        const value = line.slice(eq + 1)
        if (/\burl\s*=/.test(value)) nameHasUrl = true
        if (/\bcommand\s*=/.test(value)) nameHasCommand = true
      } else if (keyParts[2] === 'url') {
        nameHasUrl = true
      } else if (keyParts[2] === 'command') {
        nameHasCommand = true
      }
      continue
    }
    if (inSameNameSection && keyParts.length === 1) {
      // 同名段下的直接键
      if (keyParts[0] === 'url') nameHasUrl = true
      if (keyParts[0] === 'command') nameHasCommand = true
      continue
    }
    if (inMcpServersTable && keyParts.length === 1 && keyParts[0] === name) {
      // [mcp_servers] 父表下的内联表
      nameSeen = true
      const value = line.slice(eq + 1)
      if (/\burl\s*=/.test(value)) nameHasUrl = true
      if (/\bcommand\s*=/.test(value)) nameHasCommand = true
    }
  }
  if (!nameSeen) return false
  if (nameHasCommand) return true
  return !nameHasUrl
}

/** 用户 Codex 配置目录：`CODEX_HOME`，默认 `~/.codex` */
export function codexHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CODEX_HOME?.trim()
  return configured || join(homedir(), '.codex')
}

/** 读 `config.toml`；读不到（文件不存在等）返回 null，按「没有冲突」处理 */
export function readCodexConfigToml(codexHome: string): string | null {
  try {
    return readFileSync(join(codexHome, 'config.toml'), 'utf-8')
  } catch {
    return null
  }
}

/**
 * 宿主挂载前查同名冲突：用户 Codex 配置里有名为 `tk-money-ade` 的 stdio 服务时返回 true。
 * 配置读不到或没写这个名字时返回 false，照常挂。
 */
export function readCodexHostToolsConflict(codexHome: string = codexHomeDir()): boolean {
  const toml = readCodexConfigToml(codexHome)
  if (toml === null) return false
  return codexConfigDefinesStdioServer(toml, ADE_MCP_SERVER_NAME)
}

/**
 * `mcpServer/*` 通知的状态映射（2026-12-19 真机实测 `mcpServer/startupStatus/updated`，
 * params.status 是 'starting' | 'ready' | 'failed' | 'cancelled'；cancelled 按 failed 处理。
 * 其它常见同义取值一并收，认不出的返回 null，调用方保持原状，不猜。
 */
export function codexHostMcpStateOf(raw: unknown): HostMcpAttachState | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim().toLowerCase()
  if (['ready', 'connected', 'started', 'running', 'available', 'ok'].includes(value)) return 'ready'
  if (['failed', 'cancelled', 'error', 'crashed', 'disconnected', 'unhealthy'].includes(value)) return 'failed'
  if (['pending', 'starting', 'connecting', 'initializing'].includes(value)) return 'pending'
  return null
}

/**
 * `mcpServerStatus/list` 里 `tools` 的工具数。2026-12-19 真机实测是以工具名为键的对象
 * （`{ probe_tool: { name, description, inputSchema } }`），导出的 schema 写的是数组——两种都收。
 */
export function codexMcpToolCountOf(tools: unknown): number {
  if (Array.isArray(tools)) return tools.length
  if (tools && typeof tools === 'object') return Object.keys(tools).length
  return 0
}

export interface CodexMcpServerStatusEntry {
  name: string
  runtimeStatus: string | null
  tools: unknown
  toolsError: string | null
}

/** 从 `mcpServerStatus/list` 的应答（`{ data: [...] }`）里找目标服务的条目；找不到返回 null */
export function codexHostMcpStatusEntryOf(answer: unknown, name: string): CodexMcpServerStatusEntry | null {
  const data = asRecord(answer)?.data
  if (!Array.isArray(data)) return null
  for (const raw of data) {
    const entry = asRecord(raw)
    if (entry && entry.name === name) {
      return {
        name,
        runtimeStatus: typeof entry.runtimeStatus === 'string' ? entry.runtimeStatus : null,
        tools: entry.tools,
        toolsError: typeof entry.toolsError === 'string' && entry.toolsError.trim() ? entry.toolsError : null
      }
    }
  }
  return null
}

/**
 * 启动后不发提示词的核实（规格 §7.2）：connected 且至少有一个工具才算 ready；
 * runtimeStatus failed 或带 toolsError 算 failed；还在 starting / 没有定论返回 null（继续等）。
 */
export function codexHostMcpVerdictOf(
  entry: CodexMcpServerStatusEntry | null
): HostMcpAttachState | null {
  if (!entry) return null
  if (entry.runtimeStatus === 'connected' && codexMcpToolCountOf(entry.tools) > 0) return 'ready'
  if (entry.runtimeStatus === 'failed' || entry.toolsError) return 'failed'
  return null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}
