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
import type { RuntimeSetupView } from '../../../shared/runtime-setup-contracts'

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

async function withCodexMetadataProbe<T>(
  options: ModelProbeOptions,
  run: (client: ProbeJsonRpcClient) => Promise<T>,
  label: string
): Promise<T> {
  const timeoutMs = clampProbeTimeout(options.timeoutMs, CODEX_MODEL_PROBE_DEFAULT_TIMEOUT_MS)
  const resolved = options.commandOverride ?? await toSpawnableCommand(resolveCliCommand('cli_codex'))
  if (!resolved) throw new Error('Codex CLI (codex) is not installed or could not be resolved')
  const handle = spawnProbeProcess({
    command: resolved,
    args: ['app-server', '-c', 'mcp_servers={}', '-c', 'features.apps=false'],
    cwd: options.workDir ?? tmpdir()
  })
  const client = new ProbeJsonRpcClient(handle)
  try {
    return await withProbeTimeout(async () => {
      await client.request('initialize', {
        clientInfo: { name: 'tk-money', version: '1' },
        clientCapabilities: { optOutNotificationMethods: ['turn/diff/updated'] }
      })
      client.notify('initialized')
      return run(client)
    }, timeoutMs, `${label}探测超时（${timeoutMs}ms）`, options.signal)
  } catch (error) {
    client.failAll(error instanceof Error ? error : new Error(String(error)))
    throw error
  } finally {
    try { handle.endStdin() } catch { /* process already exited */ }
    await handle.stop({ eofGraceMs: 600, termGraceMs: 800 })
  }
}

export async function probeCodexModelList(options: ModelProbeOptions = {}): Promise<CodexDiscoveredModel[]> {
  return withCodexMetadataProbe(options, async (client) => {
    const listing = await listCodexModelPages((params) => client.request('model/list', params))
    if (listing.models.length === 0) throw new Error('Codex app-server model/list 未返回任何可用模型')
    return listing.models
  }, 'Codex 模型列表')
}

/** Read-only compatibility path for a locked sidecar without account/read. */
export async function readCodexAccountMetadata(
  options: ModelProbeOptions
): Promise<NonNullable<RuntimeSetupView['accountObservation']>> {
  return withCodexMetadataProbe({ ...options, timeoutMs: options.timeoutMs ?? 11_000 }, async (client) => {
    const result = await client.request('account/read', { refreshToken: false })
    if (!isRecord(result)) throw new Error('Codex account/read 返回格式无效')
    return {
      accountPresent: isRecord(result.account) ? true : result.account === null ? false : null,
      authStatus: result.account === null && result.requiresOpenaiAuth === true ? 'missing' : 'unknown',
      quotaStatus: 'unknown',
      checkedAt: new Date().toISOString()
    }
  }, 'Codex 账户')
}
