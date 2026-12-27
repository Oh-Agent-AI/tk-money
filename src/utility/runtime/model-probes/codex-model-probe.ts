import { tmpdir } from 'node:os'
import { resolveCliCommand, toSpawnableCommand } from '../cli-detector'
import {
  clampProbeTimeout,
  isRecord,
  nonEmptyText,
  ProbeJsonRpcClient,
  spawnProbeProcess,
  withProbeTimeout
} from './probe-process'
import type { ModelProbeOptions } from './types'

export interface CodexDiscoveredModel {
  id: string
  label: string
  description?: string
  isDefault?: boolean
  effortOptions?: string[]
  defaultEffort?: string
  serviceTiers?: string[]
}

const MODEL_PAGE_LIMIT = 100
const MAX_MODEL_PAGES = 20
export const CODEX_MODEL_PROBE_DEFAULT_TIMEOUT_MS = 20_000

function parseEffortIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const item of value) {
    const id =
      nonEmptyText(item) ??
      (isRecord(item) ? nonEmptyText(item.reasoningEffort) ?? nonEmptyText(item.id) : null)
    if (id && !out.includes(id)) out.push(id)
  }
  return out
}

function parseServiceTierIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  for (const item of value) {
    const id = nonEmptyText(item) ?? (isRecord(item) ? nonEmptyText(item.id) : null)
    if (id && !out.includes(id)) out.push(id)
  }
  return out.length > 0 ? out : undefined
}

export function parseCodexModelRow(raw: unknown): CodexDiscoveredModel | null {
  if (!isRecord(raw) || raw.hidden === true) return null
  const id = nonEmptyText(raw.id) ?? nonEmptyText(raw.model)
  if (!id) return null
  const model: CodexDiscoveredModel = {
    id,
    label: nonEmptyText(raw.displayName) ?? id
  }
  const description = nonEmptyText(raw.description)
  if (description) model.description = description
  if (raw.isDefault === true || raw.default === true) model.isDefault = true
  const efforts = parseEffortIds(raw.supportedReasoningEfforts)
  if (efforts) model.effortOptions = efforts
  const defaultEffort = nonEmptyText(raw.defaultReasoningEffort)
  if (defaultEffort) model.defaultEffort = defaultEffort
  const serviceTiers = parseServiceTierIds(raw.serviceTiers)
  if (serviceTiers) model.serviceTiers = serviceTiers
  return model
}

export function parseCodexModelListPage(response: unknown): {
  models: CodexDiscoveredModel[]
  nextCursor: string | null
  malformed: boolean
} {
  if (!isRecord(response)) {
    return { models: [], nextCursor: null, malformed: true }
  }
  const rows = Array.isArray(response.data)
    ? response.data
    : Array.isArray(response.models)
      ? response.models
      : null
  if (!rows) {
    return {
      models: [],
      nextCursor: nonEmptyText(response.nextCursor),
      malformed: true
    }
  }
  const models: CodexDiscoveredModel[] = []
  for (const row of rows) {
    const parsed = parseCodexModelRow(row)
    if (parsed) models.push(parsed)
  }
  return {
    models,
    nextCursor: nonEmptyText(response.nextCursor),
    malformed: false
  }
}

/**
 * 分页拉取 Codex model/list：limit=100、includeHidden=false，最多 maxPages 页（硬上限 20）。
 * 连续游标或游标重复时停止，防异常服务端死循环。
 */
export async function listCodexModelPages(
  request: (params: Record<string, unknown>) => Promise<unknown>,
  options?: { maxPages?: number }
): Promise<{ models: CodexDiscoveredModel[]; complete: boolean }> {
  const maxPages = Math.min(
    MAX_MODEL_PAGES,
    Math.max(1, Math.floor(options?.maxPages ?? MAX_MODEL_PAGES))
  )
  const models: CodexDiscoveredModel[] = []
  const seenIds = new Set<string>()
  const seenCursors = new Set<string>()
  let cursor: string | null = null
  let complete = true

  for (let page = 0; page < maxPages; page += 1) {
    const response = await request({
      limit: MODEL_PAGE_LIMIT,
      includeHidden: false,
      ...(cursor ? { cursor } : {})
    })
    const parsed = parseCodexModelListPage(response)
    if (parsed.malformed) complete = false
    for (const model of parsed.models) {
      if (seenIds.has(model.id)) continue
      seenIds.add(model.id)
      models.push(model)
    }
    const next = parsed.nextCursor
    if (!next) {
      cursor = null
      break
    }
    if (seenCursors.has(next) || next === cursor) {
      cursor = null
      complete = false
      break
    }
    seenCursors.add(next)
    cursor = next
  }

  if (cursor !== null) complete = false
  return { models, complete }
}

/**
 * 独立轻量 Codex app-server 探测：spawn codex app-server → initialize → model/list 分页 →
 * 立即回收进程。不开 thread（model/list 不依赖会话线程），不消耗模型生成额度。
 */
export async function probeCodexModelList(
  options: ModelProbeOptions = {}
): Promise<CodexDiscoveredModel[]> {
  const timeoutMs = clampProbeTimeout(
    options.timeoutMs,
    CODEX_MODEL_PROBE_DEFAULT_TIMEOUT_MS
  )
  const workDir = options.workDir ?? tmpdir()
  const resolved = options.commandOverride
    ? options.commandOverride
    : await toSpawnableCommand(resolveCliCommand('cli_codex'))
  if (!resolved) {
    throw new Error('Codex CLI (codex) is not installed or could not be resolved')
  }

  // 与会话驱动一致地禁用内置 MCP/apps，避免为列模型拉起用户 MCP 服务
  const handle = spawnProbeProcess({
    command: resolved,
    args: ['app-server', '-c', 'mcp_servers={}', '-c', 'features.apps=false'],
    cwd: workDir
  })
  const client = new ProbeJsonRpcClient(handle)
  try {
    return await withProbeTimeout(
      async () => {
        await client.request('initialize', {
          clientInfo: { name: 'tk-money', version: '1' },
          clientCapabilities: { optOutNotificationMethods: ['turn/diff/updated'] }
        })
        client.notify('initialized')
        const listing = await listCodexModelPages((params) =>
          client.request('model/list', params)
        )
        if (listing.models.length === 0) {
          throw new Error('Codex app-server model/list 未返回任何可用模型')
        }
        return listing.models
      },
      timeoutMs,
      `Codex 模型列表探测超时（${timeoutMs}ms 内未完成 model/list）`,
      options.signal
    )
  } catch (error) {
    client.failAll(error instanceof Error ? error : new Error(String(error)))
    throw error
  } finally {
    try {
      handle.endStdin()
    } catch {
      // ignore
    }
    // Codex 退出前会刷新本地 models cache：先给短暂 stdin EOF 宽限再 SIGTERM
    await handle.stop({ eofGraceMs: 600, termGraceMs: 800 })
  }
}
