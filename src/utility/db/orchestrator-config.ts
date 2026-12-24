import type { RuntimeBinding, RuntimeProviderId } from '../../shared/contracts'
import {
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BOT_TAGLINE_MAX_LENGTH,
  DEFAULT_BOT_INSTRUCTIONS,
  DEFAULT_BOT_NAME,
  DEFAULT_BOT_TAGLINE,
  displayManagerName
} from '../../shared/bot-profile'
import { RUNTIME_PROVIDER_IDS } from '../../shared/runtime-descriptors'
import {
  ensureManagerAuthorityProfile,
  readMemberProfileTableRow,
  syncBotProfileProjection,
  upsertMemberProfileFields
} from '../members/member-storage'
import type { AdeStore } from './store'
import { nowIso, withTransaction, type SqlRow } from './store-shared'
import { rowToRuntimeBinding } from './rows'

export const ORCHESTRATOR_CONFIG_POINTER =
  '请使用 PROJECT_ORCHESTRATOR_CONFIG_GET / UPDATE / RESET 修改 Manager 配置。'

export interface OrchestratorConfigView {
  projectId: string
  configVersion: number
  name: string
  tagline: string
  instructions: string
  runtimeId: RuntimeProviderId | null
  modelOverride: string | null
  effort: string | null
  endpointId: string | null
  runtimeScope: 'project' | 'global' | 'unconfigured'
  runtimeConfigured: boolean
  appliesFromNextTurn: boolean
}

export interface OrchestratorConfigUpdateInput {
  projectId: string
  expectedConfigVersion: number
  name?: string
  tagline?: string
  instructions?: string
  runtimeId?: RuntimeProviderId | null
  modelOverride?: string | null
  effort?: string | null
  endpointId?: string | null
  /** true = 删除项目 coordinator 绑定，引擎回到全局默认 */
  clearProjectRuntime?: boolean
  resetProfile?: boolean
}

export interface OrchestratorConfigWriteResult {
  ok: boolean
  conflict: boolean
  config: OrchestratorConfigView
  reason?: string
}

function isUsableManagerRuntime(runtimeId: string): boolean {
  return runtimeId !== 'local_builtin' && runtimeId !== 'cli_mmx'
}

export function runtimeAppliesBindingEndpoint(_runtimeId: string): boolean {
  // 当前各 Runtime 的模型调用都不读取绑定行上的 endpointId。
  // DSH 使用全局 provider baseUrl，不等于这份绑定已经换端点。
  return false
}

export function endpointRejectionReason(runtimeId: string, endpointId: string | null): string | null {
  if (!endpointId) return null
  if (runtimeAppliesBindingEndpoint(runtimeId)) return null
  return `Runtime ${runtimeId} 还不能真正使用绑定 endpoint「${endpointId}」。会话按 endpoint 隔离，不等于模型已经换了端点。`
}

function cleanStr(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function charLength(text: string): number {
  return [...text].length
}

export function ensureOrchestratorConfigState(store: AdeStore, projectId: string): number {
  const existing = store.db
    .prepare('SELECT config_version FROM project_orchestrator_config_state WHERE project_id = ?')
    .get(projectId) as { config_version?: number } | undefined
  if (existing?.config_version != null) return Number(existing.config_version)
  const now = nowIso()
  store.db
    .prepare(
      `INSERT OR IGNORE INTO project_orchestrator_config_state (project_id, config_version, updated_at)
       VALUES (?, 1, ?)`
    )
    .run(projectId, now)
  const row = store.db
    .prepare('SELECT config_version FROM project_orchestrator_config_state WHERE project_id = ?')
    .get(projectId) as { config_version?: number } | undefined
  return Number(row?.config_version ?? 1)
}

function bumpConfigVersion(store: AdeStore, projectId: string, now: string): number {
  ensureOrchestratorConfigState(store, projectId)
  store.db
    .prepare(
      `UPDATE project_orchestrator_config_state
          SET config_version = config_version + 1, updated_at = ?
        WHERE project_id = ?`
    )
    .run(now, projectId)
  return ensureOrchestratorConfigState(store, projectId)
}

/** 只读已写入的 coordinator 绑定行：项目覆盖，否则全局默认行。没有行时返回 null，不走 local_builtin 兜底。 */
export function readConfiguredCoordinatorBinding(
  store: AdeStore,
  projectId: string
): RuntimeBinding | null {
  const projectRow = store.db
    .prepare('SELECT * FROM project_runtime_bindings WHERE project_id = ? AND agent_role = ?')
    .get(projectId, 'coordinator') as SqlRow | undefined
  if (projectRow) return { ...rowToRuntimeBinding(projectRow), scope: 'project' }
  const globalRow = store.db
    .prepare('SELECT * FROM runtime_bindings WHERE agent_role = ?')
    .get('coordinator') as SqlRow | undefined
  if (globalRow) return { ...rowToRuntimeBinding(globalRow), scope: 'global' }
  return null
}

export type ManagerRuntimeResolution =
  | { ok: true; binding: RuntimeBinding }
  | { ok: false; reason: string; binding: RuntimeBinding | null }

export function resolveManagerRuntimeBinding(
  store: AdeStore,
  projectId: string
): ManagerRuntimeResolution {
  const binding = readConfiguredCoordinatorBinding(store, projectId)
  if (!binding) {
    return {
      ok: false,
      reason: '尚未配置 Manager 引擎。请先在项目配置中选择可用的 Runtime，再开始回合。',
      binding: null
    }
  }
  if (!isUsableManagerRuntime(binding.runtimeId)) {
    return {
      ok: false,
      reason: `Manager 当前引擎是 ${binding.runtimeId}，不能用于推理回合。请先配置可用的 Runtime。`,
      binding
    }
  }
  return { ok: true, binding }
}

function turnInProgress(store: AdeStore, projectId: string): boolean {
  const event = store.db
    .prepare("SELECT 1 FROM manager_events WHERE project_id = ? AND status = 'processing' LIMIT 1")
    .get(projectId)
  if (event) return true
  const session = store.db
    .prepare(
      `SELECT 1 FROM agent_sessions s
        WHERE s.project_id = ? AND s.surface = 'bot' AND s.status = 'active' AND s.member_id IS NULL
          AND EXISTS (
            SELECT 1 FROM agent_session_events u
             WHERE u.session_id = s.id AND u.type = 'user'
               AND u.seq = (
                 SELECT MAX(u2.seq) FROM agent_session_events u2
                  WHERE u2.session_id = s.id AND u2.type = 'user'
               )
          )
          AND NOT EXISTS (
            SELECT 1 FROM agent_session_events t
             WHERE t.session_id = s.id AND t.type = 'turn-end'
               AND t.seq > (
                 SELECT MAX(u3.seq) FROM agent_session_events u3
                  WHERE u3.session_id = s.id AND u3.type = 'user'
               )
          )
        LIMIT 1`
    )
    .get(projectId)
  return Boolean(session)
}

export function getOrchestratorConfig(store: AdeStore, projectId: string): OrchestratorConfigView {
  if (!store.getProject(projectId)) throw new Error(`Project not found: ${projectId}`)
  const configVersion = ensureOrchestratorConfigState(store, projectId)
  const seeded = ensureManagerAuthorityProfile(store, projectId)
  const binding = readConfiguredCoordinatorBinding(store, projectId)
  return {
    projectId,
    configVersion,
    name: displayManagerName(seeded?.displayName ?? DEFAULT_BOT_NAME),
    tagline: seeded?.tagline ?? DEFAULT_BOT_TAGLINE,
    instructions: seeded?.instructions ?? DEFAULT_BOT_INSTRUCTIONS,
    runtimeId: binding?.runtimeId ?? null,
    modelOverride: binding?.modelOverride ?? null,
    effort: binding?.effort ?? null,
    endpointId: binding?.endpointId ?? null,
    runtimeScope: binding?.scope ?? 'unconfigured',
    runtimeConfigured: Boolean(binding && isUsableManagerRuntime(binding.runtimeId)),
    appliesFromNextTurn: turnInProgress(store, projectId)
  }
}

function validateProfile(input: {
  name: string
  tagline: string
  instructions: string
}): void {
  if (input.name.length === 0) throw new Error('Bot 名字不能为空，请填写 1 到 24 个字符。')
  if (charLength(input.name) > BOT_NAME_MAX_LENGTH) {
    throw new Error(`Bot 名字过长（${charLength(input.name)} 个字符），最多 ${BOT_NAME_MAX_LENGTH} 个字符。`)
  }
  if (/\r|\n/.test(input.name)) throw new Error('Bot 名字不能包含换行，请写成一行。')
  if (charLength(input.tagline) > BOT_TAGLINE_MAX_LENGTH) {
    throw new Error(`一句话定位过长（${charLength(input.tagline)} 个字符），最多 ${BOT_TAGLINE_MAX_LENGTH} 个字符。`)
  }
  if (charLength(input.instructions) > BOT_INSTRUCTIONS_MAX_LENGTH) {
    throw new Error(`工作方式说明过长（${charLength(input.instructions)} 个字符），最多 ${BOT_INSTRUCTIONS_MAX_LENGTH} 个字符。`)
  }
}

function writeProjectCoordinatorBinding(
  store: AdeStore,
  projectId: string,
  runtimeId: string,
  modelOverride: string | null,
  effort: string | null,
  endpointId: string | null,
  now: string
): void {
  store.db
    .prepare(
      `INSERT INTO project_runtime_bindings (
         project_id, agent_role, runtime_id, model_override, effort, endpoint_id, updated_at
       ) VALUES (?, 'coordinator', ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, agent_role) DO UPDATE SET
         runtime_id = excluded.runtime_id,
         model_override = excluded.model_override,
         effort = excluded.effort,
         endpoint_id = excluded.endpoint_id,
         updated_at = excluded.updated_at`
    )
    .run(projectId, runtimeId, modelOverride, effort, endpointId, now)
}

export function updateOrchestratorConfig(
  store: AdeStore,
  input: OrchestratorConfigUpdateInput
): OrchestratorConfigWriteResult {
  return withTransaction(store, () => {
    if (!store.getProject(input.projectId)) throw new Error(`Project not found: ${input.projectId}`)
    const currentVersion = ensureOrchestratorConfigState(store, input.projectId)
    const current = getOrchestratorConfig(store, input.projectId)
    if (input.expectedConfigVersion !== currentVersion) {
      return {
        ok: false,
        conflict: true,
        config: current,
        reason: 'Manager 配置版本冲突，请刷新后重试'
      }
    }

    const now = nowIso()
    const nextName = input.resetProfile
      ? DEFAULT_BOT_NAME
      : (input.name !== undefined ? input.name.trim() : current.name)
    const nextTagline = input.resetProfile
      ? DEFAULT_BOT_TAGLINE
      : (input.tagline !== undefined ? input.tagline.trim() : current.tagline)
    const nextInstructions = input.resetProfile
      ? DEFAULT_BOT_INSTRUCTIONS
      : (input.instructions !== undefined ? input.instructions.trim() : current.instructions)
    validateProfile({ name: nextName, tagline: nextTagline, instructions: nextInstructions })

    const profileChanged =
      nextName !== current.name ||
      nextTagline !== current.tagline ||
      nextInstructions !== current.instructions

    if (profileChanged) {
      const seeded = ensureManagerAuthorityProfile(store, input.projectId)!
      const profileRow = readMemberProfileTableRow(store, input.projectId, seeded.memberId)
      const nextRevision = Number(profileRow?.revision ?? 0) + 1
      store.db
        .prepare('UPDATE team_members SET display_name = ?, updated_at = ? WHERE id = ? AND project_id = ?')
        .run(nextName, now, seeded.memberId, input.projectId)
      upsertMemberProfileFields(store, {
        projectId: input.projectId,
        memberId: seeded.memberId,
        tagline: nextTagline,
        instructions: nextInstructions,
        revision: nextRevision,
        updatedAt: now
      })
      syncBotProfileProjection(store, input.projectId, {
        name: nextName,
        tagline: nextTagline,
        instructions: nextInstructions,
        updatedAt: now
      })
    }

    const engineTouched =
      input.clearProjectRuntime === true ||
      input.runtimeId !== undefined ||
      input.modelOverride !== undefined ||
      input.effort !== undefined ||
      input.endpointId !== undefined

    if (engineTouched) {
      if (input.clearProjectRuntime === true || input.runtimeId === null) {
        store.db
          .prepare("DELETE FROM project_runtime_bindings WHERE project_id = ? AND agent_role = 'coordinator'")
          .run(input.projectId)
      } else {
        const before = readConfiguredCoordinatorBinding(store, input.projectId)
        const runtimeId = (input.runtimeId ?? before?.runtimeId) as RuntimeProviderId | undefined
        if (!runtimeId || !(RUNTIME_PROVIDER_IDS as readonly string[]).includes(runtimeId)) {
          throw new Error(`未知的 Runtime：${String(input.runtimeId)}`)
        }
        const runtimeChanged = !before || before.runtimeId !== runtimeId
        const modelOverride =
          input.modelOverride !== undefined
            ? cleanStr(input.modelOverride)
            : runtimeChanged
              ? null
              : (before?.modelOverride ?? null)
        let effort: string | null
        if (input.effort !== undefined) effort = cleanStr(input.effort)
        else if (runtimeChanged) effort = null
        else effort = before?.effort ?? null
        let endpointId: string | null
        if (input.endpointId !== undefined) endpointId = cleanStr(input.endpointId)
        else if (runtimeChanged) endpointId = null
        else endpointId = before?.endpointId ?? null
        // 只拒绝这次新写入的非空 endpoint。未传 endpoint 时保留已存值，避免改引擎或模型时丢掉。
        if (input.endpointId !== undefined) {
          const endpointError = endpointRejectionReason(runtimeId, endpointId)
          if (endpointError) throw new Error(endpointError)
        }
        writeProjectCoordinatorBinding(
          store,
          input.projectId,
          runtimeId,
          modelOverride,
          effort,
          endpointId,
          now
        )
      }
    }

    bumpConfigVersion(store, input.projectId, now)
    const config = getOrchestratorConfig(store, input.projectId)
    store.recordAudit({
      projectId: input.projectId,
      actor: 'user',
      action: 'orchestrator.config_updated',
      eventType: 'orchestrator_config',
      decision: 'allowed',
      reason: `更新 Manager 配置（版本 ${config.configVersion}）${
        config.appliesFromNextTurn ? '；当前回合跑完后下一回合生效' : ''
      }`,
      metadataJson: JSON.stringify({
        configVersion: config.configVersion,
        runtimeId: config.runtimeId,
        endpointId: config.endpointId,
        appliesFromNextTurn: config.appliesFromNextTurn
      })
    })
    return { ok: true, conflict: false, config }
  })
}

export function resetOrchestratorConfig(
  store: AdeStore,
  projectId: string,
  expectedConfigVersion: number
): OrchestratorConfigWriteResult {
  return updateOrchestratorConfig(store, {
    projectId,
    expectedConfigVersion,
    clearProjectRuntime: true,
    resetProfile: true
  })
}

export function applyCoordinatorProjectBindingWrite(
  store: AdeStore,
  input: {
    projectId: string
    runtimeId: RuntimeProviderId
    modelOverride?: string | null
    effort?: string | null
    endpointId?: string | null
    expectedConfigVersion?: number
  }
): RuntimeBinding {
  if (!store.getProject(input.projectId)) throw new Error(`Project not found: ${input.projectId}`)
  const version =
    input.expectedConfigVersion ?? ensureOrchestratorConfigState(store, input.projectId)
  const result = updateOrchestratorConfig(store, {
    projectId: input.projectId,
    expectedConfigVersion: version,
    runtimeId: input.runtimeId,
    ...(input.modelOverride !== undefined ? { modelOverride: input.modelOverride } : {}),
    ...(input.effort !== undefined ? { effort: input.effort } : {}),
    ...(input.endpointId !== undefined ? { endpointId: input.endpointId } : {})
  })
  if (result.conflict) {
    throw new Error(result.reason ?? 'Manager 配置版本冲突')
  }
  const binding = readConfiguredCoordinatorBinding(store, input.projectId)
  if (!binding) throw new Error('写入 Manager 引擎后未能读回绑定')
  return binding
}

export function applyCoordinatorProjectBindingClear(
  store: AdeStore,
  projectId: string,
  expectedConfigVersion?: number
): RuntimeBinding {
  const project = store.getProject(projectId)
  if (!project) throw new Error(`Project not found: ${projectId}`)
  const before = readConfiguredCoordinatorBinding(store, projectId)
  const version = expectedConfigVersion ?? ensureOrchestratorConfigState(store, projectId)
  const result = updateOrchestratorConfig(store, {
    projectId,
    expectedConfigVersion: version,
    clearProjectRuntime: true
  })
  if (result.conflict) {
    throw new Error(result.reason ?? 'Manager 配置版本冲突')
  }
  const after = readConfiguredCoordinatorBinding(store, projectId)
  if (before?.scope === 'project') {
    store.recordActivity({
      projectId,
      actor: 'ceo',
      action: 'runtime.project_binding_cleared',
      eventType: 'runtime_binding_updated',
      decision: 'allowed',
      reason: `项目「${project.name}」角色 coordinator 恢复沿用全局默认：${after?.runtimeId ?? 'unconfigured'}`,
      before,
      after,
      metadata: {
        projectId,
        agentRole: 'coordinator',
        runtimeId: after?.runtimeId ?? null,
        scope: after?.scope ?? 'global'
      }
    })
  }
  return (
    readConfiguredCoordinatorBinding(store, projectId) ?? {
      agentRole: 'coordinator',
      runtimeId: 'local_builtin',
      modelOverride: null,
      effort: null,
      endpointId: null,
      mediaRuntimeId: null,
      enableAiMediaGen: false,
      scope: 'global',
      updatedAt: nowIso()
    }
  )
}
