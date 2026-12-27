/**
 * REL-03: map driver permission protocol payloads to concrete, host-checkable
 * action/resource bindings. Titles are never parsed as authorization evidence;
 * only structured protocol fields (kind / paths / cwd / command) are mapped,
 * and those resource hints are still compared against the host-bound grant.
 */

import type { DriverPermissionActionBinding } from '../../shared/execution-authorization'
import type { CodexApprovalMethod } from './legacy/codex-app-server-protocol'

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function collectStringPaths(raw: unknown): string[] {
  const record = asRecord(raw)
  if (!record) return []
  const out = new Set<string>()
  const add = (value: unknown): void => {
    if (typeof value === 'string' && value.trim()) out.add(value.trim())
  }
  for (const key of ['path', 'file_path', 'filePath', 'target_file', 'targetFile', 'absolute_path', 'absolutePath']) {
    add(record[key])
  }
  for (const key of ['paths', 'files']) {
    const list = record[key]
    if (Array.isArray(list)) {
      for (const item of list) add(item)
    }
  }
  const locations = record.locations
  if (Array.isArray(locations)) {
    for (const item of locations) {
      const loc = asRecord(item)
      if (!loc) continue
      add(loc.path)
      add(loc.filePath)
      add(loc.file_path)
    }
  }
  return [...out]
}

function acpActionForKind(kind: string | null): string {
  switch ((kind ?? '').toLowerCase()) {
    case 'read':
    case 'read_file':
    case 'search':
      return 'file.read'
    case 'edit':
    case 'write':
    case 'write_file':
    case 'delete':
    case 'create':
    case 'move':
      return 'file.write'
    case 'execute':
    case 'bash':
    case 'terminal':
    case 'command':
      return 'shell.command'
    case 'fetch':
    case 'web':
    case 'http':
    case 'network':
      return 'network'
    default:
      return 'unknown'
  }
}

/** Map ACP session/request_permission toolCall fields into a concrete binding. */
export function driverPermissionBindingFromAcpToolCall(
  toolCall: Record<string, unknown> | null
): DriverPermissionActionBinding | undefined {
  if (!toolCall) return undefined
  const protocolKind = typeof toolCall.kind === 'string' ? toolCall.kind : undefined
  let rawInput: unknown = toolCall.rawInput
  if (typeof rawInput === 'string') {
    try {
      rawInput = JSON.parse(rawInput) as unknown
    } catch {
      rawInput = undefined
    }
  }
  const rawRecord = asRecord(rawInput)
  const paths = collectStringPaths(rawRecord)
  const locations = collectStringPaths(toolCall)
  for (const path of locations) {
    if (!paths.includes(path)) paths.push(path)
  }
  const cwd =
    rawRecord && typeof rawRecord.cwd === 'string' && rawRecord.cwd.trim()
      ? rawRecord.cwd.trim()
      : undefined
  const origins: string[] = []
  if (rawRecord) {
    for (const key of ['origin', 'url', 'target']) {
      const value = rawRecord[key]
      if (typeof value === 'string' && /^https?:\/\//i.test(value.trim())) origins.push(value.trim())
    }
  }
  if (!protocolKind && paths.length === 0 && !cwd && origins.length === 0) return undefined
  return {
    action: acpActionForKind(protocolKind ?? null),
    ...(paths.length > 0 ? { paths } : {}),
    ...(cwd ? { cwd } : {}),
    ...(origins.length > 0 ? { origins } : {}),
    ...(protocolKind ? { protocolKind } : {})
  }
}

/** Map Codex app-server approval requests into a concrete binding. */
export function driverPermissionBindingFromCodexApproval(
  method: CodexApprovalMethod,
  params: Record<string, unknown> | null
): DriverPermissionActionBinding {
  switch (method) {
    case 'item/commandExecution/requestApproval':
      return {
        action: 'shell.command',
        ...(params && typeof params.cwd === 'string' && params.cwd.trim() ? { cwd: params.cwd.trim() } : {}),
        protocolKind: method
      }
    case 'item/fileChange/requestApproval': {
      const paths: string[] = []
      const changes = asRecord(params?.changes)
      if (changes) {
        for (const key of Object.keys(changes)) {
          if (key.trim()) paths.push(key.trim())
        }
      }
      const direct = collectStringPaths(params)
      for (const path of direct) {
        if (!paths.includes(path)) paths.push(path)
      }
      return {
        action: 'file.write',
        ...(paths.length > 0 ? { paths } : {}),
        ...(params && typeof params.cwd === 'string' && params.cwd.trim() ? { cwd: params.cwd.trim() } : {}),
        protocolKind: method
      }
    }
    case 'item/permissions/requestApproval':
      return { action: 'permission.request', protocolKind: method }
    case 'item/tool/requestUserInput':
      return { action: 'user.input', protocolKind: method }
    case 'mcpServer/elicitation/request':
      return { action: 'mcp.elicitation', protocolKind: method }
    default:
      return { action: 'unknown', protocolKind: method }
  }
}
