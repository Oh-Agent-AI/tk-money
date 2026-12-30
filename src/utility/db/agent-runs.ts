import type {
  AgentRole,
  AgentRun,
  AgentRunStatus,
  RuntimeBinding,
  SetRuntimeBindingInput
} from '../../shared/contracts'
import {
  type CreateAgentRunInput,
  type UpdateAgentRunInput,
  newId,
  nowIso,
  withTransaction,
  type SqlRow
} from './store-shared'
import {
  CONFIGURABLE_RUNTIME_ROLES,
  defaultRuntimeBinding,
  rowToAgentRun,
  rowToRuntimeBinding
} from './rows'
import type { AdeStore } from './store'
import {
  applyCoordinatorProjectBindingClear,
  applyCoordinatorProjectBindingWrite,
  endpointRejectionReason
} from './orchestrator-config'

// ==================== Agent Runs ====================

export function createAgentRun(store: AdeStore, input: CreateAgentRunInput): AgentRun {
  const task = store.getTask(input.taskId)
  if (!task) {
    throw new Error(`Task not found: ${input.taskId}`)
  }

  const id = newId('run')
  const now = nowIso()
  const status: AgentRunStatus = input.status ?? 'queued'
  const startedAt = input.startedAt ?? now
  const finishedAt =
    input.finishedAt !== undefined
      ? input.finishedAt
      : status === 'succeeded' || status === 'failed' || status === 'cancelled'
        ? now
        : null

  return withTransaction(store, () => {
    store.db
      .prepare(
        `INSERT INTO agent_runs (
          id, task_id, project_id, agent_role, runtime_id, model_used, log_path,
          triggered_by, status, input_version, summary, artifact_ids_json, error_message,
          cost_usd, retry_of_run_id, started_at, finished_at, stop_blocked_reason, stop_blocked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        task.id,
        input.projectId ?? task.projectId,
        input.agentRole ?? task.agentRole,
        input.runtimeId ?? 'local_builtin',
        input.modelUsed ?? null,
        input.logPath ?? null,
        input.triggeredBy ?? 'user',
        status,
        input.inputVersion ?? null,
        input.summary ?? null,
        JSON.stringify(input.artifactIds ?? []),
        input.errorMessage ?? null,
        input.costUsd ?? null,
        input.retryOfRunId ?? null,
        startedAt,
        finishedAt,
        input.stopBlockedReason ?? null,
        input.stopBlockedAt ?? null
      )

    if (input.retryOfRunId) {
      store.db
        .prepare('UPDATE tasks SET retry_count = retry_count + 1, updated_at = ? WHERE id = ?')
        .run(now, task.id)
    }

    const created = getAgentRun(store, id)!
    store.recordActivity({
      projectId: created.projectId,
      accountTrackId: task.accountTrackId,
      taskId: task.id,
      actor: created.triggeredBy,
      action: 'agent_run.created',
      eventType: 'agent_run_created',
      decision: 'allowed',
      reason: input.retryOfRunId
        ? `重试 Agent 执行 (${created.agentRole}, runtime=${created.runtimeId}, retryOf=${input.retryOfRunId})`
        : `发起 Agent 执行 (${created.agentRole}, runtime=${created.runtimeId})`,
      after: {
        runId: created.id,
        status: created.status,
        runtimeId: created.runtimeId,
        retryOfRunId: created.retryOfRunId
      }
    })

    return created
  })
}

export function persistLaunchReceipt(
  store: AdeStore,
  runId: string,
  receipt: { requested: unknown; effective: unknown } | null
): void {
  if (!receipt) {
    store.db
      .prepare('UPDATE agent_runs SET launch_requested_json = NULL, launch_effective_json = NULL WHERE id = ?')
      .run(runId)
    return
  }
  store.db
    .prepare('UPDATE agent_runs SET launch_requested_json = ?, launch_effective_json = ? WHERE id = ?')
    .run(JSON.stringify(receipt.requested), JSON.stringify(receipt.effective), runId)
}

export function updateAgentRun(store: AdeStore, runId: string, patch: UpdateAgentRunInput): AgentRun {
  const existing = getAgentRun(store, runId)
  if (!existing) {
    throw new Error(`AgentRun not found: ${runId}`)
  }

  const now = nowIso()
  const nextRuntimeId = patch.runtimeId !== undefined ? patch.runtimeId : existing.runtimeId
  const nextModelUsed = patch.modelUsed !== undefined ? patch.modelUsed : existing.modelUsed
  const nextLogPath = patch.logPath !== undefined ? patch.logPath : existing.logPath
  const nextStatus = patch.status ?? existing.status
  const nextInputVersion =
    patch.inputVersion !== undefined ? patch.inputVersion : existing.inputVersion
  const nextSummary = patch.summary !== undefined ? patch.summary : existing.summary
  const nextArtifactIds =
    patch.artifactIds !== undefined ? patch.artifactIds : existing.artifactIds
  const nextErrorMessage =
    patch.errorMessage !== undefined ? patch.errorMessage : existing.errorMessage
  const nextCostUsd = patch.costUsd !== undefined ? patch.costUsd : existing.costUsd
  const nextStopBlockedReason =
    patch.stopBlockedReason !== undefined ? patch.stopBlockedReason : (existing.stopBlockedReason ?? null)
  const nextStopBlockedAt =
    patch.stopBlockedAt !== undefined ? patch.stopBlockedAt : (existing.stopBlockedAt ?? null)
  const isTerminal =
    nextStatus === 'succeeded' || nextStatus === 'failed' || nextStatus === 'cancelled'
  const nextFinishedAt =
    patch.finishedAt !== undefined
      ? patch.finishedAt
      : isTerminal
        ? existing.finishedAt ?? now
        : existing.finishedAt

  return withTransaction(store, () => {
    store.db
      .prepare(
        `UPDATE agent_runs
         SET runtime_id = ?,
             model_used = ?,
             log_path = ?,
             status = ?,
             input_version = ?,
             prompt_references_json = ?,
             summary = ?,
             artifact_ids_json = ?,
             error_message = ?,
             cost_usd = ?,
             finished_at = ?,
             stop_blocked_reason = ?,
             stop_blocked_at = ?
         WHERE id = ?`
      )
      .run(
        nextRuntimeId,
        nextModelUsed,
        nextLogPath,
        nextStatus,
        nextInputVersion,
        JSON.stringify(patch.promptReferences ?? existing.promptReferences ?? []),
        nextSummary,
        JSON.stringify(nextArtifactIds),
        nextErrorMessage,
        nextCostUsd,
        nextFinishedAt,
        nextStopBlockedReason,
        nextStopBlockedAt,
        runId
      )

    const updated = getAgentRun(store, runId)!
    if (nextStatus !== existing.status) {
      const task = store.getTask(updated.taskId)
      store.recordActivity({
        projectId: updated.projectId,
        accountTrackId: task?.accountTrackId ?? null,
        taskId: updated.taskId,
        actor: updated.agentRole,
        action: `agent_run.${updated.status}`,
        eventType: 'agent_run_status_changed',
        decision: updated.status === 'failed' ? 'blocked' : 'allowed',
        reason:
          updated.errorMessage ??
          updated.summary ??
          `执行记录 ${updated.id} 状态变更为 ${updated.status}`,
        before: { status: existing.status },
        after: {
          status: updated.status,
          runtimeId: updated.runtimeId,
          modelUsed: updated.modelUsed,
          artifactIds: updated.artifactIds,
          costUsd: updated.costUsd
        }
      })
    }

    return updated
  })
}

export function listAgentRuns(store: AdeStore, taskId: string): AgentRun[] {
  const rows = store.db
    .prepare('SELECT * FROM agent_runs WHERE task_id = ? ORDER BY started_at DESC, rowid DESC')
    .all(taskId) as SqlRow[]
  return rows.map(rowToAgentRun)
}

export function getAgentRun(store: AdeStore, runId: string): AgentRun | null {
  const row = store.db
    .prepare('SELECT * FROM agent_runs WHERE id = ?')
    .get(runId) as SqlRow | undefined
  return row ? rowToAgentRun(row) : null
}


export function listStopBlockedAgentRuns(
  store: AdeStore,
  filter: { taskId?: string; runId?: string } = {}
): AgentRun[] {
  const clauses: string[] = ['stop_blocked_reason IS NOT NULL']
  const params: string[] = []
  if (filter.taskId !== undefined) {
    clauses.push('task_id = ?')
    params.push(filter.taskId)
  }
  if (filter.runId !== undefined) {
    clauses.push('id = ?')
    params.push(filter.runId)
  }
  const rows = store.db
    .prepare('SELECT * FROM agent_runs WHERE ' + clauses.join(' AND ') + ' ORDER BY started_at DESC, rowid DESC')
    .all(...params) as SqlRow[]
  return rows.map(rowToAgentRun)
}

export function hasUnresolvedStopBlockedRun(store: AdeStore, taskId: string): boolean {
  const row = store.db
    .prepare("SELECT 1 AS present FROM agent_runs WHERE task_id = ? AND stop_blocked_reason IS NOT NULL LIMIT 1")
    .get(taskId) as SqlRow | undefined
  return Boolean(row)
}

export function getTaskStopBlockReason(store: AdeStore, taskId: string): string | null {
  const row = store.db
    .prepare(
      "SELECT stop_blocked_reason FROM agent_runs WHERE task_id = ? AND stop_blocked_reason IS NOT NULL ORDER BY started_at DESC, rowid DESC LIMIT 1"
    )
    .get(taskId) as SqlRow | undefined
  return row ? String(row.stop_blocked_reason) : null
}

/** 持久化停止阻断事实到 AgentRun（先阻断后请求停止；不依赖可编辑的 Task 状态/提示文案）。 */
export function setAgentRunStopBlock(
  store: AdeStore,
  runId: string,
  reason: string,
  now: string = nowIso()
): AgentRun {
  const existing = getAgentRun(store, runId)
  if (!existing) throw new Error(`AgentRun not found: ${runId}`)
  store.db
    .prepare(
      'UPDATE agent_runs SET stop_blocked_reason = ?, stop_blocked_at = COALESCE(stop_blocked_at, ?) WHERE id = ?'
    )
    .run(reason, now, runId)
  return getAgentRun(store, runId)!
}

export function clearAgentRunStopBlock(store: AdeStore, runId: string): AgentRun | null {
  const existing = getAgentRun(store, runId)
  if (!existing) return null
  store.db
    .prepare('UPDATE agent_runs SET stop_blocked_reason = NULL, stop_blocked_at = NULL WHERE id = ?')
    .run(runId)
  return getAgentRun(store, runId)
}

// ==================== Runtime Bindings ====================
//
// 解析顺序（spec §5.2）：项目自设 > 全局默认 > 内置兜底。
// runtime_bindings 是全局默认表；project_runtime_bindings 是按项目的覆盖表。

export function getRuntimeBinding(
  store: AdeStore,
  agentRole: AgentRole,
  projectId?: string
): RuntimeBinding {
  if (projectId) {
    const override = store.db
      .prepare(
        'SELECT * FROM project_runtime_bindings WHERE project_id = ? AND agent_role = ?'
      )
      .get(projectId, agentRole) as SqlRow | undefined
    if (override) {
      return { ...rowToRuntimeBinding(override), scope: 'project' }
    }
  }
  const row = store.db
    .prepare('SELECT * FROM runtime_bindings WHERE agent_role = ?')
    .get(agentRole) as SqlRow | undefined
  return row ? { ...rowToRuntimeBinding(row), scope: 'global' } : defaultRuntimeBinding(agentRole)
}

export function listRuntimeBindings(store: AdeStore, projectId?: string): RuntimeBinding[] {
  const rows = store.db.prepare('SELECT * FROM runtime_bindings').all() as SqlRow[]
  const storedByRole = new Map<AgentRole, RuntimeBinding>()
  for (const row of rows) {
    const binding = rowToRuntimeBinding(row)
    storedByRole.set(binding.agentRole, binding)
  }

  const result: RuntimeBinding[] = CONFIGURABLE_RUNTIME_ROLES.map(
    (role) => storedByRole.get(role) ?? defaultRuntimeBinding(role)
  )
  for (const [role, binding] of storedByRole.entries()) {
    if (!CONFIGURABLE_RUNTIME_ROLES.includes(role)) {
      result.push(binding)
    }
  }

  if (!projectId) {
    return result
  }

  // 带项目：返回该项目实际生效的绑定（项目覆盖优先，未覆盖的角色沿用全局默认）
  const overrides = store.db
    .prepare('SELECT * FROM project_runtime_bindings WHERE project_id = ?')
    .all(projectId) as SqlRow[]
  const overrideByRole = new Map<AgentRole, RuntimeBinding>()
  for (const row of overrides) {
    const binding = { ...rowToRuntimeBinding(row), scope: 'project' as const }
    overrideByRole.set(binding.agentRole, binding)
  }
  return result.map((binding) => overrideByRole.get(binding.agentRole) ?? binding)
}

export function setRuntimeBinding(store: AdeStore, input: SetRuntimeBindingInput): RuntimeBinding {
  const now = nowIso()
  const modelOverride =
    typeof input.modelOverride === 'string' && input.modelOverride.trim().length > 0
      ? input.modelOverride.trim()
      : null
  const mediaRuntimeId = input.mediaRuntimeId ?? null
  const enableAiMediaGen = Boolean(input.enableAiMediaGen)

  /**
   * effort 的三种写法：
   * - undefined：保留现有档位；但换了运行时就不该继承（不同 CLI 档位不通用），清空；
   * - '' / null：显式使用该 Agent 的默认档位；
   * - 其他：写入选中的档位。
   */
  const resolveEffort = (before: RuntimeBinding): string | null => {
    if (input.effort === undefined) {
      return before.runtimeId === input.runtimeId ? (before.effort ?? null) : null
    }
    const trimmed = typeof input.effort === 'string' ? input.effort.trim() : ''
    return trimmed.length > 0 ? trimmed : null
  }

  const resolveEndpoint = (before: RuntimeBinding): string | null => {
    if (input.endpointId === undefined) {
      return before.runtimeId === input.runtimeId ? (before.endpointId ?? null) : null
    }
    const trimmed = typeof input.endpointId === 'string' ? input.endpointId.trim() : ''
    return trimmed.length > 0 ? trimmed : null
  }

  if (input.projectId) {
    if (input.agentRole === 'coordinator') {
      const endpointError = endpointRejectionReason(
        input.runtimeId,
        input.endpointId === undefined
          ? null
          : (typeof input.endpointId === 'string' && input.endpointId.trim() ? input.endpointId.trim() : null)
      )
      // 更换 Runtime 且未传新 endpoint 时由 writer 清空；这里只拦显式非空 endpoint。
      if (input.endpointId !== undefined && endpointError) throw new Error(endpointError)
      return applyCoordinatorProjectBindingWrite(store, {
        projectId: input.projectId,
        runtimeId: input.runtimeId,
        modelOverride,
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        ...(input.endpointId !== undefined ? { endpointId: input.endpointId } : {})
      })
    }
    // 项目自设：必须指向已存在的项目，写入或更新覆盖行
    return withTransaction(store, () => {
      const project = store.getProject(input.projectId!)
      if (!project) {
        throw new Error(`Project not found: ${input.projectId}`)
      }
      const before = store.getRuntimeBinding(input.agentRole, project.id)
      const effort = resolveEffort(before)
      const endpointId = resolveEndpoint(before)
      const endpointError = endpointRejectionReason(input.runtimeId, endpointId)
      if (endpointError) throw new Error(endpointError)
      store.db
        .prepare(
          `INSERT INTO project_runtime_bindings (
            project_id, agent_role, runtime_id, model_override, effort, endpoint_id, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(project_id, agent_role) DO UPDATE SET
            runtime_id = excluded.runtime_id,
            model_override = excluded.model_override,
            effort = excluded.effort,
            endpoint_id = excluded.endpoint_id,
            updated_at = excluded.updated_at`
        )
        .run(project.id, input.agentRole, input.runtimeId, modelOverride, effort, endpointId, now)

      const updated = store.getRuntimeBinding(input.agentRole, project.id)
      store.recordActivity({
        projectId: project.id,
        actor: 'ceo',
        action: 'runtime.project_binding_updated',
        eventType: 'runtime_binding_updated',
        decision: 'allowed',
        reason: `项目「${project.name}」自设角色 ${updated.agentRole} 执行引擎：${updated.runtimeId}${
          updated.modelOverride ? ` (${updated.modelOverride})` : ''
        }${updated.effort ? ` · effort=${updated.effort}` : ''}（此前：${before.runtimeId}${
          before.scope === 'project' ? '，项目自设' : '，全局默认'
        }）`,
        before,
        after: updated,
        metadata: {
          projectId: project.id,
          agentRole: updated.agentRole,
          runtimeId: updated.runtimeId,
          modelOverride: updated.modelOverride,
          effort: updated.effort,
          scope: updated.scope
        }
      })
      return updated
    })
  }

  const before = store.getRuntimeBinding(input.agentRole)
  const effort = resolveEffort(before)
  const endpointId = resolveEndpoint(before)
  const endpointError = endpointRejectionReason(input.runtimeId, endpointId)
  if (endpointError) throw new Error(endpointError)

  return withTransaction(store, () => {
    store.db
      .prepare(
        `INSERT INTO runtime_bindings (
          agent_role, runtime_id, model_override, effort, endpoint_id, media_runtime_id, enable_ai_media_gen, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(agent_role) DO UPDATE SET
          runtime_id = excluded.runtime_id,
          model_override = excluded.model_override,
          effort = excluded.effort,
          endpoint_id = excluded.endpoint_id,
          media_runtime_id = excluded.media_runtime_id,
          enable_ai_media_gen = excluded.enable_ai_media_gen,
          updated_at = excluded.updated_at`
      )
      .run(
        input.agentRole,
        input.runtimeId,
        modelOverride,
        effort,
        endpointId,
        mediaRuntimeId,
        enableAiMediaGen ? 1 : 0,
        now
      )

    const updated = store.getRuntimeBinding(input.agentRole)
    store.recordActivity({
      actor: 'user',
      action: 'runtime.binding_updated',
      eventType: 'runtime_binding_updated',
      decision: 'allowed',
      reason: `更新角色 ${updated.agentRole} 执行引擎绑定：${updated.runtimeId}${
        updated.modelOverride ? ` (${updated.modelOverride})` : ''
      }${updated.effort ? ` · effort=${updated.effort}` : ''}${
        updated.enableAiMediaGen && updated.mediaRuntimeId
          ? ` + AI媒体(${updated.mediaRuntimeId})`
          : ''
      }`,
      before,
      after: updated,
      metadata: {
        agentRole: updated.agentRole,
        runtimeId: updated.runtimeId,
        modelOverride: updated.modelOverride,
        effort: updated.effort,
        mediaRuntimeId: updated.mediaRuntimeId,
        enableAiMediaGen: updated.enableAiMediaGen
      }
    })

    return updated
  })
}

/** 删除某项目的执行引擎覆盖，回到沿用全局默认；返回删除后实际生效的绑定 */
export function clearProjectRuntimeBinding(
  store: AdeStore,
  projectId: string,
  agentRole: AgentRole
): RuntimeBinding {
  if (agentRole === 'coordinator') {
    return applyCoordinatorProjectBindingClear(store, projectId)
  }
  return withTransaction(store, () => {
    const project = store.getProject(projectId)
    if (!project) {
      throw new Error(`Project not found: ${projectId}`)
    }
    const before = store.getRuntimeBinding(agentRole, projectId)
    store.db
      .prepare('DELETE FROM project_runtime_bindings WHERE project_id = ? AND agent_role = ?')
      .run(projectId, agentRole)
    const after = store.getRuntimeBinding(agentRole, projectId)

    if (before.scope === 'project') {
      store.recordActivity({
        projectId,
        actor: 'ceo',
        action: 'runtime.project_binding_cleared',
        eventType: 'runtime_binding_updated',
        decision: 'allowed',
        reason: `项目「${project.name}」角色 ${agentRole} 恢复沿用全局默认：${after.runtimeId}`,
        before,
        after,
        metadata: {
          projectId,
          agentRole,
          runtimeId: after.runtimeId,
          scope: after.scope
        }
      })
    }
    return after
  })
}
