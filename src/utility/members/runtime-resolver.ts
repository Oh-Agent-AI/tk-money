import { AGENT_ROLES, type AgentRole } from '../../shared/contracts'
import {
  RUNTIME_PROVIDER_IDS,
  type RuntimeProviderId
} from '../../shared/runtime-descriptors'
import { isUsableAgentRuntime } from '../../shared/execution'
import type {
  MemberRuntimePreference,
  MemberRuntimeAvailabilityCheck,
  ResolveMemberRuntimeInput,
  ResolvedMemberRuntime,
  RuntimeConfigSnapshot
} from '../../shared/member-contracts'
import type { AdeStore } from '../db/store'
import type { SqlRow } from '../db/store-shared'
import { getCachedRuntimeDetection } from '../runtime/cli-detector'
import { readConfiguredCoordinatorBinding } from '../db/orchestrator-config'

export function defaultMemberRuntimeAvailability(
  runtimeId: string
): { available: boolean; reason: string | null } {
  if (!(RUNTIME_PROVIDER_IDS as readonly string[]).includes(runtimeId) || !isUsableAgentRuntime(runtimeId)) {
    return {
      available: false,
      reason: `Runtime ${runtimeId} 未配置可用的推理 Agent（当前为内置占位或未知运行时）`
    }
  }
  const cached = getCachedRuntimeDetection()
  const probe = cached?.runtimes.find((item) => item.id === runtimeId)
  if (probe && (!probe.available || probe.authStatus === 'missing_auth')) {
    return {
      available: false,
      reason: `Runtime ${runtimeId} 当前不可用：${probe.note || (probe.authStatus === 'missing_auth' ? '缺少登录授权' : '未检测到已安装可执行程序')}`
    }
  }
  return { available: true, reason: null }
}

function normalizeAvailability(
  raw: MemberRuntimeAvailabilityCheck
): { available: boolean; reason: string | null } {
  if (typeof raw === 'boolean') return { available: raw, reason: raw ? null : 'Runtime 当前不可用' }
  return { available: raw.available, reason: raw.reason ?? null }
}

function cleanStr(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function toPreference(snapshot: RuntimeConfigSnapshot): MemberRuntimePreference {
  return {
    runtimeId: cleanStr(snapshot.runtimeId) as RuntimeProviderId | null,
    modelOverride: cleanStr(snapshot.modelOverride),
    effort: cleanStr(snapshot.effort),
    endpointId: cleanStr(snapshot.endpointId)
  }
}

/**
 * §7.3 全局 5 级 Runtime 解析：
 * 1 已创建 Run/Session 快照 > 2 任务显式指定 > 3 成员偏好（Manager 对应 coordinator 项目绑定）
 * > 4 项目角色绑定（project_runtime_bindings） > 5 全局默认配置。
 * 一旦某级给出非空 runtimeId 即选定该级；该级不可用只标记阻塞原因，绝不向下静默切流。
 */
export function resolveMemberRuntime(input: ResolveMemberRuntimeInput): ResolvedMemberRuntime {
  const candidates: Array<{
    priority: 1 | 2 | 3 | 4 | 5
    source: ResolvedMemberRuntime['source']
    effectiveRuntimeSource: ResolvedMemberRuntime['effectiveRuntimeSource']
    snapshot: RuntimeConfigSnapshot | null | undefined
    isSnapshot: boolean
  }> = [
    { priority: 1, source: 'run_session_snapshot', effectiveRuntimeSource: 'member', snapshot: input.snapshot, isSnapshot: true },
    { priority: 2, source: 'task_explicit', effectiveRuntimeSource: 'member', snapshot: input.taskExplicit, isSnapshot: false },
    { priority: 3, source: 'member_preference', effectiveRuntimeSource: 'member', snapshot: input.memberPreference ?? null, isSnapshot: false },
    { priority: 4, source: 'project_role', effectiveRuntimeSource: 'project_role', snapshot: input.projectRoleBinding, isSnapshot: false },
    { priority: 5, source: 'global_default', effectiveRuntimeSource: 'global_default', snapshot: input.globalDefault, isSnapshot: false }
  ]

  for (const candidate of candidates) {
    const runtimeId = cleanStr(candidate.snapshot?.runtimeId)
    if (!runtimeId || !candidate.snapshot) continue
    const pref = toPreference(candidate.snapshot)
    const availability = input.isRuntimeAvailable
      ? normalizeAvailability(input.isRuntimeAvailable(runtimeId))
      : defaultMemberRuntimeAvailability(runtimeId)
    return {
      ...pref,
      nativeSessionId: candidate.isSnapshot ? cleanStr(candidate.snapshot.nativeSessionId) : null,
      source: candidate.source,
      priority: candidate.priority,
      effectiveRuntimeSource: candidate.effectiveRuntimeSource,
      available: availability.available,
      reasonCode: availability.available ? null : 'RUNTIME_UNAVAILABLE',
      reason: availability.available ? null : (availability.reason ?? `Runtime ${runtimeId} 当前不可用`)
    }
  }

  return {
    runtimeId: null,
    modelOverride: null,
    effort: null,
    endpointId: null,
    nativeSessionId: null,
    source: 'none',
    priority: 0,
    effectiveRuntimeSource: 'none',
    available: false,
    reasonCode: 'RUNTIME_NOT_CONFIGURED',
    reason: '未配置可用 Runtime'
  }
}

export interface ResolveMemberRuntimeForMemberInput {
  projectId: string
  memberId: string
  snapshot?: RuntimeConfigSnapshot | null
  taskExplicit?: RuntimeConfigSnapshot | null
  isRuntimeAvailable?: (runtimeId: string) => MemberRuntimeAvailabilityCheck
}

function readProjectBindingRow(
  store: AdeStore,
  projectId: string,
  agentRole: string
): RuntimeConfigSnapshot | null {
  const row = store.db
    .prepare('SELECT runtime_id, model_override, effort FROM project_runtime_bindings WHERE project_id = ? AND agent_role = ?')
    .get(projectId, agentRole) as SqlRow | undefined
  if (!row) return null
  return {
    runtimeId: cleanStr(row.runtime_id),
    modelOverride: cleanStr(row.model_override),
    effort: cleanStr(row.effort)
  }
}

function readTableRuntimePreference(
  store: AdeStore,
  projectId: string,
  memberId: string
): MemberRuntimePreference | null {
  const row = store.db
    .prepare('SELECT runtime_id, model_override, effort, endpoint_id FROM team_member_runtime_prefs WHERE project_id = ? AND member_id = ?')
    .get(projectId, memberId) as SqlRow | undefined
  if (!row) return null
  const runtimeId = cleanStr(row.runtime_id) as RuntimeProviderId | null
  const modelOverride = cleanStr(row.model_override)
  const effort = cleanStr(row.effort)
  const endpointId = cleanStr(row.endpoint_id)
  if (!runtimeId && !modelOverride && !effort && !endpointId) return null
  return { runtimeId, modelOverride, effort, endpointId }
}

/** 从数据库装配第 3、4、5 级候选（第 3 级唯一读取 team_member_runtime_prefs）；第 1、2 级由调用方传入。 */
export function resolveMemberRuntimeForMember(
  store: AdeStore,
  input: ResolveMemberRuntimeForMemberInput
): ResolvedMemberRuntime {
  const row = store.db
    .prepare('SELECT kind, role, runtime_binding_ref FROM team_members WHERE id = ? AND project_id = ?')
    .get(input.memberId, input.projectId) as
    | { kind?: string; role?: string; runtime_binding_ref?: string | null }
    | undefined
  if (!row) {
    return resolveMemberRuntime({
      isRuntimeAvailable: input.isRuntimeAvailable
    })
  }
  const kind = String(row.kind ?? 'agent')
  const role = String(row.role ?? '')
  const roleKey: AgentRole = (AGENT_ROLES as readonly string[]).includes(role)
    ? (role as AgentRole)
    : 'coordinator'

  if (kind === 'manager') {
    const configured = readConfiguredCoordinatorBinding(store, input.projectId)
    const snapshot: RuntimeConfigSnapshot | null = configured
      ? {
          runtimeId: configured.runtimeId,
          modelOverride: configured.modelOverride,
          effort: configured.effort ?? null,
          endpointId: configured.endpointId ?? null
        }
      : null
    return resolveMemberRuntime({
      snapshot: input.snapshot ?? null,
      taskExplicit: input.taskExplicit ?? null,
      memberPreference: null,
      projectRoleBinding: snapshot,
      globalDefault: null,
      isRuntimeAvailable: input.isRuntimeAvailable
    })
  }

  const hasPrefTable = Boolean(
    store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'team_member_runtime_prefs'").get()
  )
  let memberPreference: MemberRuntimePreference | null = null
  if (hasPrefTable) {
    const prefRowExists = Boolean(
      store.db
        .prepare('SELECT 1 FROM team_member_runtime_prefs WHERE project_id = ? AND member_id = ?')
        .get(input.projectId, input.memberId)
    )
    memberPreference = readTableRuntimePreference(store, input.projectId, input.memberId)
    if (!prefRowExists) {
      if (kind === 'manager') {
        const coordinatorProject = readProjectBindingRow(store, input.projectId, 'coordinator')
        if (coordinatorProject?.runtimeId) {
          memberPreference = {
            runtimeId: coordinatorProject.runtimeId as RuntimeProviderId,
            modelOverride: coordinatorProject.modelOverride ?? null,
            effort: coordinatorProject.effort ?? null,
            endpointId: null
          }
        }
      } else {
        const bindingRef = cleanStr(row.runtime_binding_ref)
        if (bindingRef && (RUNTIME_PROVIDER_IDS as readonly string[]).includes(bindingRef)) {
          memberPreference = { runtimeId: bindingRef as RuntimeProviderId, modelOverride: null, effort: null, endpointId: null }
        }
      }
    }
  } else if (kind === 'manager') {
    const coordinatorProject = readProjectBindingRow(store, input.projectId, 'coordinator')
    if (coordinatorProject?.runtimeId) {
      memberPreference = {
        runtimeId: coordinatorProject.runtimeId as RuntimeProviderId,
        modelOverride: coordinatorProject.modelOverride ?? null,
        effort: coordinatorProject.effort ?? null,
        endpointId: null
      }
    }
  } else {
    const bindingRef = cleanStr(row.runtime_binding_ref)
    const legacyRefRuntime = bindingRef && (RUNTIME_PROVIDER_IDS as readonly string[]).includes(bindingRef)
      ? (bindingRef as RuntimeProviderId)
      : null
    if (legacyRefRuntime) memberPreference = { runtimeId: legacyRefRuntime, modelOverride: null, effort: null, endpointId: null }
  }

  const projectRoleRow = readProjectBindingRow(store, input.projectId, roleKey)
  const globalBinding = store.getRuntimeBinding(roleKey, input.projectId)
  const globalDefault: RuntimeConfigSnapshot = {
    runtimeId: globalBinding.runtimeId,
    modelOverride: globalBinding.modelOverride,
    effort: globalBinding.effort ?? null
  }

  return resolveMemberRuntime({
    snapshot: input.snapshot ?? null,
    taskExplicit: input.taskExplicit ?? null,
    memberPreference,
    projectRoleBinding: projectRoleRow,
    globalDefault,
    isRuntimeAvailable: input.isRuntimeAvailable
  })
}
