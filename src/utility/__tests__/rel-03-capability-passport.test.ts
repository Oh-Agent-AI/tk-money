import { afterEach, describe, expect, it } from 'vitest'
import {
  createAgentCapabilitySnapshot,
  createAgentDriverCapabilitySnapshot,
  resolveAgentCapability
} from '../../shared/agent-capabilities'
import { genericDocumentExecution, workspaceRuntimeCapability } from '../../shared/execution'
import {
  CODEX_WORKSPACE_ADAPTER_VERSION,
  type RuntimeAdapterObservation
} from '../../shared/runtime-adapter-capability'
import { authorizeWorkspaceTask } from '../../shared/workspace-task-authorization'
import type { ToolSpec } from '../../shared/contracts'
import { CODEX_APP_SERVER_SESSION_ADAPTER_VERSION } from '../agent-session/legacy/codex-app-server-session'
import { driverPermissionBindingFromAcpToolCall, driverPermissionBindingFromCodexApproval } from '../agent-session/permission-binding'
import { resolveSessionCapabilityPassport, sessionSupportsTurnCancel } from '../agent-session/session-capabilities'
import { hostRuntimeAdapterCapabilityOptions } from '../db/runtime-adapter-observations'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { DSH_ACP_SESSION_ADAPTER_VERSION } from '../runtime/dsh-acp-client'
import { getToolSpec } from '../tools/tool-registry'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'

const stores: AdeStore[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
})

function createStore(): AdeStore {
  const store = new AdeStore(':memory:')
  stores.push(store)
  return store
}

describe('REL-03 effective capability passport from host evidence', () => {
  it('fails closed without a driver passport and rejects a runtime mismatch', () => {
    const store = createStore()
    expect(resolveSessionCapabilityPassport(store, 'cli_codex', undefined)).toEqual({
      passport: null,
      runtimeMismatch: null,
      hostEvidenceApplied: false
    })
    const wrongRuntime = createAgentDriverCapabilitySnapshot({
      runtimeId: 'cli_dsh',
      adapterVersion: DSH_ACP_SESSION_ADAPTER_VERSION,
      claims: [{ key: 'tools.workspace', state: 'unverified' }]
    })
    const mismatch = resolveSessionCapabilityPassport(store, 'cli_codex', wrongRuntime)
    expect(mismatch.passport).toBeNull()
    expect(mismatch.runtimeMismatch).toContain('不一致')
  })

  it('never promotes a driver self-claim to verified and merges host evidence only for the matching adapterVersion', () => {
    const store = createStore()
    const driverSelfClaim = createAgentCapabilitySnapshot({
      runtimeId: 'cli_codex',
      adapterVersion: CODEX_WORKSPACE_ADAPTER_VERSION,
      claims: [
        { key: 'tools.workspace', state: 'verified', scope: 'allowlist', evidenceRef: 'self:claimed' },
        { key: 'cancel.turn', state: 'unsupported' }
      ]
    })
    const beforeHost = resolveSessionCapabilityPassport(store, 'cli_codex', driverSelfClaim)
    expect(beforeHost.hostEvidenceApplied).toBe(false)
    expect(beforeHost.passport).not.toBeNull()
    expect(resolveAgentCapability(beforeHost.passport, 'tools.workspace')).toMatchObject({
      state: 'unverified',
      verified: false
    })
    expect(resolveAgentCapability(beforeHost.passport, 'cancel.turn').state).toBe('unsupported')

    seedVerifiedCodexObservation(store)
    const withHost = resolveSessionCapabilityPassport(store, 'cli_codex', driverSelfClaim)
    expect(withHost.hostEvidenceApplied).toBe(true)
    expect(resolveAgentCapability(withHost.passport, 'tools.workspace')).toMatchObject({
      state: 'verified',
      verified: true
    })
    expect(resolveAgentCapability(withHost.passport, 'tools.workspace').claim?.evidenceRef).toContain('host:hc16:')
    expect(resolveAgentCapability(withHost.passport, 'cancel.turn').state).toBe('unsupported')

    const appServerPassport = createAgentDriverCapabilitySnapshot({
      runtimeId: 'cli_codex',
      adapterVersion: CODEX_APP_SERVER_SESSION_ADAPTER_VERSION,
      claims: [{ key: 'tools.workspace', state: 'unverified' }]
    })
    const notBorrowed = resolveSessionCapabilityPassport(store, 'cli_codex', appServerPassport)
    expect(notBorrowed.hostEvidenceApplied).toBe(false)
    expect(resolveAgentCapability(notBorrowed.passport, 'tools.workspace').verified).toBe(false)

    const dshPassport = createAgentDriverCapabilitySnapshot({
      runtimeId: 'cli_dsh',
      adapterVersion: DSH_ACP_SESSION_ADAPTER_VERSION,
      claims: [{ key: 'tools.workspace', state: 'unverified' }]
    })
    const dsh = resolveSessionCapabilityPassport(store, 'cli_dsh', dshPassport)
    expect(dsh.hostEvidenceApplied).toBe(false)
    expect(resolveAgentCapability(dsh.passport, 'tools.workspace').verified).toBe(false)
  })

  it('respects an unsupported cancel.turn claim while keeping the mechanical turn-cancel switch compatible', () => {
    expect(sessionSupportsTurnCancel(false, null)).toBe(false)
    expect(sessionSupportsTurnCancel(true, null)).toBe(true)
    const unverifiedCancel = createAgentCapabilitySnapshot({
      runtimeId: 'cli_codex',
      adapterVersion: 'x/v1',
      claims: [{ key: 'cancel.turn', state: 'unverified' }]
    })
    expect(sessionSupportsTurnCancel(true, unverifiedCancel)).toBe(true)
    const unsupportedCancel = createAgentCapabilitySnapshot({
      runtimeId: 'cli_codex',
      adapterVersion: 'x/v1',
      claims: [{ key: 'cancel.turn', state: 'unsupported' }]
    })
    expect(sessionSupportsTurnCancel(true, unsupportedCancel)).toBe(false)
  })

  it('derives workspaceRuntimeCapability admission from the host-verified capability passport', () => {
    const store = createStore()
    const before = workspaceRuntimeCapability('cli_codex', hostRuntimeAdapterCapabilityOptions(store, 'cli_codex'))
    expect(before.supportsWorkspace).toBe(false)
    expect(before.capabilityPassport).toBeUndefined()

    seedVerifiedCodexObservation(store)
    const options = hostRuntimeAdapterCapabilityOptions(store, 'cli_codex')
    const after = workspaceRuntimeCapability('cli_codex', options)
    expect(after.supportsWorkspace).toBe(true)
    expect(after.nativeToolIsolation).toBe('allowlist')
    expect(resolveAgentCapability(after.capabilityPassport, 'tools.workspace').verified).toBe(true)

    const unsupported = workspaceRuntimeCapability('cli_dsh', { hostObservations: [] as RuntimeAdapterObservation[] })
    expect(unsupported.supportsWorkspace).toBe(false)
    expect(unsupported.capabilityPassport).toBeUndefined()
  })
})

describe('REL-03 driver permission structured bindings', () => {
  it('maps ACP toolCall kind/rawInput to concrete actions and never parses the title', () => {
    expect(driverPermissionBindingFromAcpToolCall(null)).toBeUndefined()
    expect(driverPermissionBindingFromAcpToolCall({ title: 'Read file' })).toBeUndefined()
    expect(driverPermissionBindingFromAcpToolCall({ kind: 'read', rawInput: { path: '/work/proj/a.md' } })).toEqual({
      action: 'file.read',
      paths: ['/work/proj/a.md'],
      protocolKind: 'read'
    })
    expect(driverPermissionBindingFromAcpToolCall({ kind: 'edit', rawInput: JSON.stringify({ file_path: '/work/proj/b.md' }) })).toEqual({
      action: 'file.write',
      paths: ['/work/proj/b.md'],
      protocolKind: 'edit'
    })
    expect(driverPermissionBindingFromAcpToolCall({ kind: 'execute', rawInput: { command: 'ls', cwd: '/work/proj' } })).toEqual({
      action: 'shell.command',
      cwd: '/work/proj',
      protocolKind: 'execute'
    })
    expect(driverPermissionBindingFromAcpToolCall({ kind: 'fetch', rawInput: { url: 'https://example.com/x' } })).toEqual({
      action: 'network',
      origins: ['https://example.com/x'],
      protocolKind: 'fetch'
    })
    expect(driverPermissionBindingFromAcpToolCall({ kind: 'weird' })).toEqual({
      action: 'unknown',
      protocolKind: 'weird'
    })
  })

  it('maps Codex approval methods to concrete actions with paths/cwd', () => {
    expect(driverPermissionBindingFromCodexApproval('item/commandExecution/requestApproval', { command: 'npm test', cwd: '/work/proj' })).toEqual({
      action: 'shell.command',
      cwd: '/work/proj',
      protocolKind: 'item/commandExecution/requestApproval'
    })
    const fileChange = driverPermissionBindingFromCodexApproval('item/fileChange/requestApproval', {
      cwd: '/work/proj',
      changes: { '/work/proj/a.md': { kind: 'update' } }
    })
    expect(fileChange.action).toBe('file.write')
    expect(fileChange.paths).toEqual(['/work/proj/a.md'])
    expect(fileChange.cwd).toBe('/work/proj')
    expect(driverPermissionBindingFromCodexApproval('item/permissions/requestApproval', {}).action).toBe('permission.request')
    expect(driverPermissionBindingFromCodexApproval('item/tool/requestUserInput', {}).action).toBe('user.input')
    expect(driverPermissionBindingFromCodexApproval('mcpServer/elicitation/request', {}).action).toBe('mcp.elicitation')
  })
})

describe('REL-03 GuardrailEngine tool authorization goes through the unified entry', () => {
  it('keeps task-scoped workspace denial reasons and allows covered operations', () => {
    const store = createStore()
    const project = store.createProject({ name: '统一授权测试', category: '解压玩具' })
    const task = store.createTask({
      projectId: project.id,
      title: '统一授权任务',
      agentRole: 'coordinator',
      taskType: 'general',
      execution: { ...genericDocumentExecution([]), runtimeMode: 'workspace', runtimeId: 'cli_codex' }
    })
    const engine = new GuardrailEngine(store, getToolSpec)
    const denied = engine.check({
      projectId: project.id,
      taskId: task.id,
      agentRole: 'coordinator',
      toolName: 'agent_read_input'
    })
    expect(denied.allowed).toBe(false)
    expect(denied.reason).toBe('任务级授权拒绝工具 agent_read_input：缺少有效的任务级工作区授权')

    const outputs = [{ key: 'report', kind: 'document' as const, required: true, acceptanceCriteria: [] }]
    const authorization = authorizeWorkspaceTask({
      projectId: project.id,
      taskId: task.id,
      runId: 'run-x',
      workspaceRoot: 'C:\\work\\proj',
      roleLabel: 'coordinator',
      execution: {
        mode: 'agent',
        executorId: 'generic_agent',
        runtimeMode: 'workspace',
        inputArtifactIds: [],
        expectedOutputs: outputs
      },
      outputs,
      browserGrant: null
    })
    expect(authorization.ok).toBe(true)
    if (!authorization.ok) return
    const allowed = engine.check(
      { projectId: project.id, taskId: task.id, agentRole: 'coordinator', toolName: 'agent_read_input' },
      authorization.authorization
    )
    expect(allowed.allowed).toBe(true)
  })

  it('keeps the legacy role compatibility branch with the exact role-policy wording', () => {
    const store = createStore()
    const project = store.createProject({ name: '旧工具兼容', category: '解压玩具' })
    const tool: ToolSpec = {
      name: 'legacy_tool_x',
      description: 'legacy',
      riskLevel: 'read',
      allowedRoles: ['coordinator'],
      source: 'builtin',
      status: 'implemented'
    }
    const engine = new GuardrailEngine(store, (name) => (name === tool.name ? tool : undefined))
    const denied = engine.check({
      projectId: project.id,
      agentRole: 'research',
      toolName: tool.name
    })
    expect(denied.allowed).toBe(false)
    expect(denied.reason).toBe('角色 research 无权调用工具 legacy_tool_x（仅允许: coordinator）')
    const allowed = engine.check({
      projectId: project.id,
      agentRole: 'coordinator',
      toolName: tool.name
    })
    expect(allowed.allowed).toBe(true)
  })
})
