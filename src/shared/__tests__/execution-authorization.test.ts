import { describe, expect, it } from 'vitest'
import { createAgentCapabilitySnapshot } from '../agent-capabilities'
import {
  createInteractiveSessionGrant,
  decideExecutionAuthorization,
  executionAuthorizationGrantState,
  interactiveSessionBinding,
  pathWithinWorkspaceRoot,
  workspaceAuthorizationDecision,
  type ExecutionActionRequest,
  type ExecutionGrant,
  type ExecutionResourceContext
} from '../execution-authorization'
import { authorizeWorkspaceTask } from '../workspace-task-authorization'

function contextOf(overrides: Partial<ExecutionResourceContext> = {}): ExecutionResourceContext {
  return {
    projectId: 'proj-1',
    sessionId: 'sess-1',
    scopeId: 'session:sess-1',
    grantRef: 'grant-1',
    ...overrides
  }
}

function grantOf(overrides: Partial<ExecutionGrant> = {}): ExecutionGrant {
  return {
    grantRef: 'grant-1',
    projectId: 'proj-1',
    sessionId: 'sess-1',
    scopeId: 'session:sess-1',
    status: 'active',
    workspaceRoot: '/work/proj',
    rules: [
      { action: 'file.read', decision: 'allow', workspaceScoped: true },
      {
        action: 'file.write',
        decision: 'allow',
        workspaceScoped: true,
        requiresVerifiedCapability: 'tools.workspace'
      },
      { action: 'shell.command', decision: 'deny', reason: 'shell 明确禁止' },
      { action: 'user.input', decision: 'needs_approval' }
    ],
    ...overrides
  }
}

function decide(
  request: ExecutionActionRequest,
  options: { context?: ExecutionResourceContext; grant?: ExecutionGrant; nowMs?: number; capabilityPassport?: ReturnType<typeof createAgentCapabilitySnapshot> | null } = {}
) {
  return decideExecutionAuthorization({
    context: options.context ?? contextOf(),
    grant: options.grant ?? grantOf(),
    request,
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    ...(options.capabilityPassport !== undefined ? { capabilityPassport: options.capabilityPassport } : {})
  })
}

const verifiedWorkspaceCapability = createAgentCapabilitySnapshot({
  runtimeId: 'cli_codex',
  adapterVersion: 'codex-host-tools-allowlist/v1',
  claims: [
    {
      key: 'tools.workspace',
      state: 'verified',
      scope: 'allowlist',
      evidenceRef: 'host:hc16:cli_codex:codex-host-tools-allowlist/v1:win32:digest:2026-12-16T00:00:00.000Z'
    }
  ]
})

describe('REL-03 unified execution authorization decision', () => {
  it('allows file.read inside the host workspace and denies paths that escape it', () => {
    const inside = decide({ kind: 'driver_permission', action: 'file.read', resources: { paths: ['/work/proj/docs/a.md'] } })
    expect(inside).toMatchObject({ decision: 'allow', allowed: true, code: 'allowed' })

    const relative = decide({ kind: 'driver_permission', action: 'file.read', resources: { paths: ['docs/./a.md'] } })
    expect(relative.allowed).toBe(true)

    const outside = decide({ kind: 'driver_permission', action: 'file.read', resources: { paths: ['/work/other/a.md'] } })
    expect(outside).toMatchObject({ decision: 'deny', allowed: false, code: 'scope_outside' })
    expect(outside.reason).toContain('路径越出当前授权范围')

    const traversal = decide({ kind: 'driver_permission', action: 'file.read', resources: { paths: ['/work/proj/../other/a.md'] } })
    expect(traversal).toMatchObject({ decision: 'deny', code: 'scope_outside' })

    const missingPath = decide({ kind: 'driver_permission', action: 'file.read' })
    expect(missingPath).toMatchObject({ decision: 'needs_approval', requiresApproval: true, code: 'needs_approval' })
  })

  it('handles Windows drive paths, case-normalized segments and non-workspace roots conservatively', () => {
    const root = 'C:\\work\\proj'
    expect(pathWithinWorkspaceRoot(root, 'C:\\work\\proj\\a\\b.txt')).toBe(true)
    expect(pathWithinWorkspaceRoot(root, 'c:\\work\\proj\\a.txt')).toBe(true)
    expect(pathWithinWorkspaceRoot(root, 'C:\\work\\proj\\..\\secret.txt')).toBe(false)
    expect(pathWithinWorkspaceRoot(root, 'D:\\work\\proj\\a.txt')).toBe(false)
    expect(pathWithinWorkspaceRoot(root, 'a.txt')).toBe(true)
    expect(pathWithinWorkspaceRoot('', 'a.txt')).toBe(false)
    expect(pathWithinWorkspaceRoot('/work/proj', '/work/projx/a.txt')).toBe(false)

    const winGrant = grantOf({ workspaceRoot: root })
    const ok = decide(
      { kind: 'driver_permission', action: 'file.read', resources: { paths: ['C:\\work\\proj\\a.txt'] } },
      { grant: winGrant }
    )
    expect(ok.allowed).toBe(true)
    const bad = decide(
      { kind: 'driver_permission', action: 'file.read', resources: { paths: ['C:\\work\\proj\\..\\a.txt'] } },
      { grant: winGrant }
    )
    expect(bad).toMatchObject({ decision: 'deny', code: 'scope_outside' })
  })

  it('never auto-allows unknown actions, needs_approval rules or explicit deny rules', () => {
    const unknown = decide({ kind: 'driver_permission', action: 'unknown' })
    expect(unknown).toMatchObject({ decision: 'needs_approval', code: 'needs_approval' })
    const unlisted = decide({ kind: 'driver_permission', action: 'browser.download' })
    expect(unlisted).toMatchObject({ decision: 'needs_approval', code: 'needs_approval' })
    const approval = decide({ kind: 'driver_permission', action: 'user.input' })
    expect(approval).toMatchObject({ decision: 'needs_approval', approvalKind: 'driver_permission' })
    const denied = decide({ kind: 'driver_permission', action: 'shell.command', resources: { cwd: '/work/proj' } })
    expect(denied).toMatchObject({ decision: 'deny', code: 'forbidden' })
    expect(denied.reason).toContain('shell 明确禁止')
    const blank = decide({ kind: 'driver_permission', action: '   ' })
    expect(blank).toMatchObject({ decision: 'needs_approval' })
  })

  it('rejects missing, mismatched, cross-project, revoked, expired and fence/worker/lease mismatches', () => {
    expect(executionAuthorizationGrantState(null, grantOf())).toMatchObject({ code: 'context_invalid' })
    expect(executionAuthorizationGrantState({ ...contextOf(), projectId: '' }, grantOf())).toMatchObject({ code: 'context_invalid' })
    expect(decide({ kind: 'driver_permission', action: 'file.read', resources: { paths: ['/work/proj/a'] } }, { context: contextOf({ grantRef: 'other' }) })).toMatchObject({ code: 'grant_mismatch' })
    expect(decide({ kind: 'driver_permission', action: 'file.read', resources: { paths: ['/work/proj/a'] } }, { context: contextOf({ projectId: 'proj-2' }) })).toMatchObject({ decision: 'deny', code: 'cross_project' })
    expect(decide({ kind: 'driver_permission', action: 'file.read', resources: { paths: ['/work/proj/a'] } }, { context: contextOf({ scopeId: 'session:other' }) })).toMatchObject({ code: 'grant_mismatch' })
    expect(decide({ kind: 'driver_permission', action: 'file.read', resources: { paths: ['/work/proj/a'] } }, { context: contextOf({ sessionId: 'sess-2' }) })).toMatchObject({ code: 'grant_mismatch' })
    expect(decide({ kind: 'driver_permission', action: 'file.read', resources: { paths: ['/work/proj/a'] } }, { context: contextOf({ runId: 'run-1' }) })).toMatchObject({ code: 'grant_mismatch' })
    expect(decide({ kind: 'driver_permission', action: 'file.read', resources: { paths: ['/work/proj/a'] } }, { grant: grantOf({ status: 'revoked', revokedReason: '已撤销' }) })).toMatchObject({ decision: 'deny', code: 'revoked', reason: '已撤销' })
    expect(decide({ kind: 'driver_permission', action: 'file.read', resources: { paths: ['/work/proj/a'] } }, { grant: grantOf({ status: 'expired' }) })).toMatchObject({ code: 'expired' })
    expect(
      decide(
        { kind: 'driver_permission', action: 'file.read', resources: { paths: ['/work/proj/a'] } },
        { grant: grantOf({ expiresAt: '2026-01-01T00:00:00.000Z' }), nowMs: Date.parse('2026-02-01T00:00:00.000Z') }
      )
    ).toMatchObject({ code: 'expired' })
    const fenceGrant = grantOf({ fence: 3 })
    expect(
      decide(
        { kind: 'driver_permission', action: 'file.read', resources: { paths: ['/work/proj/a'] } },
        { context: contextOf({ leaseFence: 2 }), grant: fenceGrant }
      )
    ).toMatchObject({ code: 'fence_stale' })
    expect(
      decide(
        { kind: 'driver_permission', action: 'file.read', resources: { paths: ['/work/proj/a'] } },
        { context: contextOf({ leaseFence: undefined }), grant: fenceGrant }
      )
    ).toMatchObject({ code: 'fence_stale' })
    expect(
      decide(
        { kind: 'driver_permission', action: 'file.read', resources: { paths: ['/work/proj/a'] }, fence: 2 },
        { context: contextOf({ leaseFence: 3 }), grant: fenceGrant }
      )
    ).toMatchObject({ code: 'fence_stale' })
    expect(
      decide(
        { kind: 'driver_permission', action: 'file.read', resources: { paths: ['/work/proj/a'] } },
        { context: contextOf({ leaseFence: 3, workerId: 'worker-old', leaseExpiresAt: '2026-01-01T00:00:00.000Z' }), grant: grantOf({ fence: 3, workerId: 'worker-new' }), nowMs: Date.parse('2026-02-01T00:00:00.000Z') }
      )
    ).toMatchObject({ code: 'fence_stale' })
  })

  it('requires a host-verified capability for guarded actions and denies business runs when unverified', () => {
    const write = { kind: 'driver_permission' as const, action: 'file.write', resources: { paths: ['/work/proj/out.md'] } }
    const unverified = decide(write, { capabilityPassport: null })
    expect(unverified).toMatchObject({ decision: 'needs_approval', code: 'capability_unverified' })
    expect(unverified.reason).toContain('tools.workspace')

    // Simulates a hostile/buggy driver handing over a raw verified claim;
    // the host resolution must still downgrade it.
    const driverSelfClaimed = createAgentCapabilitySnapshot({
      runtimeId: 'cli_codex',
      adapterVersion: 'codex-app-server-session/v1',
      claims: [
        { key: 'tools.workspace', state: 'verified', scope: 'allowlist', evidenceRef: 'self:claimed' }
      ]
    })
    expect(decide(write, { capabilityPassport: driverSelfClaimed })).toMatchObject({ decision: 'needs_approval', code: 'capability_unverified' })

    const verified = decide(write, { capabilityPassport: verifiedWorkspaceCapability })
    expect(verified).toMatchObject({ decision: 'allow', allowed: true })

    const businessContext = contextOf({ runId: 'run-1', taskId: 'task-1', scopeId: 'run:run-1', grantRef: 'run:run-1', sessionId: 'sess-1' })
    const businessGrant = grantOf({
      grantRef: 'run:run-1',
      runId: 'run-1',
      taskId: 'task-1',
      scopeId: 'run:run-1'
    })
    expect(decide(write, { context: businessContext, grant: businessGrant, capabilityPassport: null })).toMatchObject({ decision: 'deny', code: 'capability_unverified' })
  })

  it('treats purpose/surface labels as audit-only and uses the explicit interactive session grant', () => {
    const sessionGrant = createInteractiveSessionGrant({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      workspaceRoot: '/work/proj',
      labels: { purpose: 'interactive', surface: 'bot' }
    })
    expect(sessionGrant.taskId).toBeUndefined()
    expect(sessionGrant.runId).toBeUndefined()
    const binding = interactiveSessionBinding({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      workspaceRoot: '/work/proj',
      labels: { purpose: 'interactive', surface: 'bot' }
    })
    const read = decideExecutionAuthorization({
      context: binding.context,
      grant: binding.grant,
      request: { kind: 'driver_permission', action: 'file.read', resources: { paths: ['/work/proj/a.md'] } }
    })
    expect(read.allowed).toBe(true)
    const write = decideExecutionAuthorization({
      context: binding.context,
      grant: binding.grant,
      request: { kind: 'driver_permission', action: 'file.write', resources: { paths: ['/work/proj/a.md'] } }
    })
    expect(write).toMatchObject({ decision: 'needs_approval', code: 'capability_unverified' })
    const network = decideExecutionAuthorization({
      context: binding.context,
      grant: binding.grant,
      request: { kind: 'driver_permission', action: 'network', resources: { origins: ['https://example.com'] } }
    })
    expect(network).toMatchObject({ decision: 'needs_approval', code: 'needs_approval' })
  })

  it('routes HC-06 task-scoped workspace tools through the unified grant and keeps workspace denial reasons', () => {
    const outputs = [{ key: 'report', kind: 'document' as const, required: true, acceptanceCriteria: [] }]
    const result = authorizeWorkspaceTask({
      projectId: 'proj-1',
      taskId: 'task-1',
      runId: 'run-1',
      workspaceRoot: '/work/proj',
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
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const allowed = workspaceAuthorizationDecision(result.authorization, {
      projectId: 'proj-1',
      taskId: 'task-1',
      runId: 'run-1',
      toolId: 'agent_read_input'
    })
    expect(allowed.allowed).toBe(true)
    const crossProject = workspaceAuthorizationDecision(result.authorization, {
      projectId: 'proj-2',
      taskId: 'task-1',
      runId: 'run-1',
      toolId: 'agent_read_input'
    })
    expect(crossProject).toMatchObject({ decision: 'deny', code: 'cross_project' })
    expect(crossProject.reason).toContain('项目不匹配')
    const missing = workspaceAuthorizationDecision(undefined, {
      projectId: 'proj-1',
      taskId: 'task-1',
      toolId: 'agent_read_input'
    })
    expect(missing).toMatchObject({ decision: 'deny', code: 'workspace_denied', reason: '缺少有效的任务级工作区授权' })
    const wrongOp = workspaceAuthorizationDecision(result.authorization, {
      projectId: 'proj-1',
      taskId: 'task-1',
      runId: 'run-1',
      toolId: 'browser_navigate'
    })
    expect(wrongOp).toMatchObject({ decision: 'deny', code: 'workspace_denied' })
    expect(wrongOp.reason).toContain('任务授权未包含操作')
  })

  it('keeps the legacy role policy as an explicit compatibility branch', () => {
    const denied = decide({
      kind: 'legacy_tool',
      action: 'legacy_tool_x',
      legacyToolPolicy: { toolName: 'legacy_tool_x', allowedRoles: ['coordinator'], agentRole: 'research' }
    })
    expect(denied).toMatchObject({ decision: 'deny', code: 'legacy_role_denied' })
    expect(denied.reason).toBe('角色 research 无权调用工具 legacy_tool_x（仅允许: coordinator）')
    const allowed = decide({
      kind: 'legacy_tool',
      action: 'legacy_tool_x',
      legacyToolPolicy: { toolName: 'legacy_tool_x', allowedRoles: ['coordinator'], agentRole: 'coordinator' }
    })
    expect(allowed).toMatchObject({ decision: 'allow', code: 'legacy_role_allowed' })
  })
})
