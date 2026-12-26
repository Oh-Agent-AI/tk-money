/**
 * 管家引擎切换的边界记录（会话上下文注入规格 §6.7，期二后半）。
 *
 * CEO 换掉管家引擎后，新引擎看不到旧引擎的原生会话。期一的交接压缩让旧引擎按八段写一份
 * 摘要（一次真实调用）；期二后半起这段模型调用退役：新原生会话的首回合改带宿主从库里现取
 * 的开场简报（bot/opening-brief.ts，不调模型、不落摘要行）。这里只剩两件事——
 * 检测（同上下文最近一条管家会话换了运行时、没有交接过、带原生会话 id）与
 * manager.engine_handoff 审计边界记录（标明开场简报由宿主生成；幂等键也在里面）。
 * 摘要不是记忆（管家记忆 spec §6.3）：不写 project_memory，不改 MEMORY.md，
 * 需要长期保留的决定仍走 propose_memory。
 */
import type { AgentSession, RuntimeProviderId } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import type { SqlRow } from '../db/store-shared'
import { listSessionMemberBindings } from '../db/team-contexts'
import type { BotTurnSessionPort } from './turn'
import { orchestratorContextKey, type MessageAudience } from '../../shared/orchestrator-audience'

// ==================== 检测（原交接压缩 spec §4.2） ====================

/** 审计里的幂等键是（旧会话 id，目标运行时）：审计被清理后会再交接一次，除此之外不重试 */
const HANDOFF_AUDIT_ACTION = 'manager.engine_handoff'

export interface ManagerHandoffDetection {
  /** 上一任引擎的会话记录（bot / interactive / coordinator、未绑定成员、同上下文的最近一条） */
  session: Pick<AgentSession, 'id' | 'runtimeId' | 'nativeSessionId' | 'status' | 'modelOverride'>
  fromRuntimeId: RuntimeProviderId
}

/**
 * 判定是否需要引擎交接（原交接压缩 spec §4.2）：同上下文最近一条管家会话，运行时不同、
 * 没有交接过（旧会话 id → 目标运行时）、且带原生会话 id 才交接。
 * 没有原生会话 id 时不交接：那台引擎从没跑起来过，没有东西可交。
 */
export function detectManagerEngineHandoff(
  store: AdeStore,
  projectId: string,
  toRuntimeId: string,
  contextKey: string
): ManagerHandoffDetection | null {
  const bindings = listSessionMemberBindings(store, projectId)
  const latest = store
    .listAgentSessions(projectId)
    .find(
      (session) =>
        session.surface === 'bot' &&
        session.purpose === 'interactive' &&
        session.agentRole === 'coordinator' &&
        bindings.get(session.id)?.memberId == null &&
        (bindings.get(session.id)?.contextKey ?? null) === contextKey
    )
  if (!latest) return null
  if (latest.runtimeId === toRuntimeId) return null
  if (hasHandoffAuditRecord(store, projectId, latest.id, toRuntimeId)) return null
  const nativeSessionId = latest.nativeSessionId?.trim() ?? ''
  if (!nativeSessionId) return null
  return {
    session: {
      id: latest.id,
      runtimeId: latest.runtimeId,
      nativeSessionId,
      status: latest.status,
      modelOverride: latest.modelOverride
    },
    fromRuntimeId: latest.runtimeId
  }
}

/** 直接按（项目，动作）查审计并解析 metadata：不用带条数上限的列表扫描 */
function hasHandoffAuditRecord(
  store: AdeStore,
  projectId: string,
  fromSessionId: string,
  toRuntimeId: string
): boolean {
  let rows: SqlRow[]
  try {
    rows = store.db
      .prepare('SELECT metadata_json FROM audit_logs WHERE project_id = ? AND action = ?')
      .all(projectId, HANDOFF_AUDIT_ACTION) as SqlRow[]
  } catch {
    // 审计表读不了按「没交接过」处理：最多多记一次边界，不挡回合
    return false
  }
  return rows.some((row) => {
    try {
      const meta = JSON.parse(String(row.metadata_json ?? '{}')) as {
        fromSessionId?: unknown
        toRuntimeId?: unknown
      }
      return meta.fromSessionId === fromSessionId && meta.toRuntimeId === toRuntimeId
    } catch {
      return false
    }
  })
}

// ==================== 交接入口（§6.7：只剩检测与审计边界） ====================

export interface HandoffManagerEngineInput {
  store: AdeStore
  sessions: BotTurnSessionPort
  projectId: string
  /** 本回合即将打开的运行时 */
  toRuntimeId: string
  /** 本回合受众：上下文键按它取 */
  turnAudience: MessageAudience
}

export interface ManagerEngineHandoffResult {
  fromRuntimeId: string
  toRuntimeId: string
  /** 恒为 host：开场简报由宿主从库里生成，不再有「旧引擎压缩」这条来源 */
  source: 'host'
  /** 恒为 null：不再落 kind = 'summary' 的摘要行（库里已有的行保留不动） */
  botMessageId: null
}

/**
 * 换引擎后的交接边界（§6.7）：检测 → 写 manager.engine_handoff 审计。不调模型、不发任何
 * 请求、不落摘要行——新原生会话首回合的开场简报由回合层按台账现取（opening-brief.ts）。
 * 绝不抛出：审计写不进库只影响边界记录本身，回合照常打开新会话。
 */
export async function handoffManagerEngine(
  input: HandoffManagerEngineInput
): Promise<ManagerEngineHandoffResult | null> {
  try {
    const contextKey = orchestratorContextKey(input.turnAudience)
    const detected = detectManagerEngineHandoff(input.store, input.projectId, input.toRuntimeId, contextKey)
    if (!detected) return null
    const fromSession = detected.session

    // 审计是压缩边界记录，幂等键也在里面：写不进库时下一回合会再记一次（可接受），不挡回合
    input.store.recordActivity({
      projectId: input.projectId,
      actor: 'host',
      action: HANDOFF_AUDIT_ACTION,
      eventType: 'manager_engine_handoff',
      decision: 'allowed',
      reason: `管家引擎切换 ${detected.fromRuntimeId} → ${input.toRuntimeId}（开场简报由宿主从项目记录现取，不再调用旧引擎写摘要）`,
      metadata: {
        trigger: 'engine_switch',
        fromSessionId: fromSession.id,
        fromRuntimeId: detected.fromRuntimeId,
        toRuntimeId: input.toRuntimeId,
        contextKey,
        source: 'host',
        modelUsed: null,
        botMessageId: null
      }
    })

    return {
      fromRuntimeId: detected.fromRuntimeId,
      toRuntimeId: input.toRuntimeId,
      source: 'host',
      botMessageId: null
    }
  } catch {
    // 交接绝不影响回合
    return null
  }
}
