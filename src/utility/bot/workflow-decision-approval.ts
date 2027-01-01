/**
 * 05D D4 复审修正 D4-01：工作流审批停靠点的人工确认依据。
 *
 * 工作流停在审批（review 停靠点）时，宿主为这次停靠补一张待确认卡：复用 approvals 表与
 * 「需要你处理」的确认卡（kind = workflow_decision）。卡的负载绑定运行、条目、停靠点（interruptId）、
 * 待审步骤、修订号与候选摘要。要推进审批节点，必须有一张人已经裁决、且绑定与当前停靠一致的卡：
 * - 模型（管家）只能给出 approvalId；它给的 action / digest / note 或「已确认」的声明都不是授权；
 * - 候选摘要只用于身份与版本匹配：宿主拿卡上绑定的摘要与协调器当前的待审候选比对，不从模型取；
 * - 动作取自卡上记录的、人选定的那一个（宿主在人裁决时写入），不从模型取。
 * 这里没有新增权限管理层：卡就是 approvals 里的一行，人的裁决就是 approvals.resolve 留下的记录与审计。
 */
import type { Approval } from '../../shared/contracts'
import type { AdeBotToolHandlers } from '../mcp/bot-tools'
import {
  createApproval,
  getApproval,
  invalidateApproval,
  listApprovals,
  mergeApprovalPayload,
  resolveApproval
} from '../db/approvals'
import type { AdeStore } from '../db/store'
import {
  MANAGER_DECISION_APPROVAL_KIND,
  respondManagerDecision
} from './manager-decisions'
import type { PendingReview } from '../workflow/run'
import { peekLocalWorkflowRunStatus } from '../executor/workflow-host'
import {readWaitingReviewSnapshot} from '../db/workflow-review-snapshots'

export const WORKFLOW_DECISION_APPROVAL_KIND = 'workflow_decision' as const

export interface WorkflowDecisionApprovalPayload {
  readonly v: 1
  readonly runId: string
  readonly itemId: string
  readonly stepId: string
  /** 停靠点标识：同一条目在同一步骤再次停靠是新的停靠（新的确认），不沿用旧卡。 */
  readonly interruptId: string
  readonly revision: number
  readonly candidateDigest: string
  readonly actions: readonly string[]
  /** 人裁决时选定的动作，宿主写入。 */
  readonly decidedAction?: string
  /** 最近一次转达的结果，宿主写入：界面与管家据此如实显示「已裁决、有没有应用」。 */
  readonly relay?: {
    readonly status: 'accepted' | 'duplicate' | 'rejected' | 'error'
    readonly reason: string | null
    readonly at: string
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** 只认形状完整的负载：残缺的卡不当作确认依据。 */
export function parseWorkflowDecisionApproval(
  approval: Approval | null | undefined
): WorkflowDecisionApprovalPayload | null {
  if (!approval || approval.kind !== WORKFLOW_DECISION_APPROVAL_KIND) return null
  let raw: unknown
  try {
    raw = JSON.parse(approval.payloadJson) as unknown
  } catch {
    return null
  }
  if (!isRecord(raw) || raw.v !== 1) return null
  const { runId, itemId, stepId, interruptId, revision, candidateDigest, actions } = raw
  if (
    typeof runId !== 'string' ||
    typeof itemId !== 'string' ||
    typeof stepId !== 'string' ||
    typeof interruptId !== 'string' ||
    typeof revision !== 'number' ||
    typeof candidateDigest !== 'string' ||
    !Array.isArray(actions) ||
    !actions.every((action) => typeof action === 'string')
  ) {
    return null
  }
  const relay = isRecord(raw.relay) && typeof raw.relay.status === 'string' ? (raw.relay as unknown as WorkflowDecisionApprovalPayload['relay']) : undefined
  return {
    v: 1,
    runId,
    itemId,
    stepId,
    interruptId,
    revision,
    candidateDigest,
    actions: actions as string[],
    ...(typeof raw.decidedAction === 'string' ? { decidedAction: raw.decidedAction } : {}),
    ...(relay ? { relay } : {})
  }
}

/** 这次停靠点上的确认卡（按运行、条目与停靠点找，任何状态都算）；没有就返回 null。 */
export function workflowDecisionApprovalOfDock(
  store: AdeStore,
  projectId: string,
  runId: string,
  itemId: string,
  pending: Pick<PendingReview, 'interruptId'>
): Approval | null {
  return (
    listApprovals(store, projectId).find((approval) => {
      const payload = parseWorkflowDecisionApproval(approval)
      return (
        payload !== null &&
        payload.runId === runId &&
        payload.itemId === itemId &&
        payload.interruptId === pending.interruptId
      )
    }) ?? null
  )
}

export interface WorkflowDecisionDockInput {
  readonly projectId: string
  readonly task: { readonly id: string; readonly title: string }
  readonly run: { readonly id: string; readonly kitId: string; readonly kitVersion: string }
  readonly itemId: string
  readonly pending: PendingReview
}

/**
 * 给一次审批停靠补确认卡：同一次停靠只补一张（按运行、条目与停靠点去重），已有的原样返回。
 * 运行在本进程推进、协调器看得到待审停靠时才补得上——只在库里的运行给不出停靠点与候选摘要。
 */
export function ensureWorkflowDecisionApproval(store: AdeStore, dock: WorkflowDecisionDockInput): Approval {
  const existing = workflowDecisionApprovalOfDock(
    store,
    dock.projectId,
    dock.run.id,
    dock.itemId,
    dock.pending
  )
  if (existing) return existing
  const payload: WorkflowDecisionApprovalPayload = {
    v: 1,
    runId: dock.run.id,
    itemId: dock.itemId,
    stepId: dock.pending.stepId,
    interruptId: dock.pending.interruptId,
    revision: dock.pending.revision,
    candidateDigest: dock.pending.candidateDigest,
    actions: [...dock.pending.actions]
  }
  return createApproval(store, {
    projectId: dock.projectId,
    taskId: dock.task.id,
    kind: WORKFLOW_DECISION_APPROVAL_KIND,
    title: `工作流审批：任务「${dock.task.title}」的条目 ${dock.itemId} 等你决定`,
    detail:
      `Kit ${dock.run.kitId}@${dock.run.kitVersion}，修订 ${dock.pending.revision}，停在步骤 ${dock.pending.stepId}。` +
      `可选动作：${dock.pending.actions.join(' / ')}。候选摘要 ${dock.pending.candidateDigest.slice(0, 12)}。` +
      '你裁决之后由宿主把决定应用到运行；管家只能转达你的决定，不能替你决定。',
    payloadJson: JSON.stringify(payload)
  })
}

/** 停靠点上的确认卡给人看的状态：没有卡（还没有人确认的入口）、待人裁决、已裁决、已失效。 */
export interface WorkflowDecisionConfirmationView {
  readonly approvalId: string | null
  readonly approvalStatus: Approval['status'] | null
}

export function workflowDecisionConfirmationView(
  store: AdeStore,
  projectId: string,
  runId: string,
  itemId: string,
  pending: PendingReview
): WorkflowDecisionConfirmationView {
  return workflowDecisionConfirmationOf(
    workflowDecisionApprovalOfDock(store, projectId, runId, itemId, pending)
  )
}

export function workflowDecisionConfirmationOf(
  approval: Approval | null | undefined
): WorkflowDecisionConfirmationView {
  return approval
    ? { approvalId: approval.id, approvalStatus: approval.status }
    : { approvalId: null, approvalStatus: null }
}

function dockApprovalKey(runId: string, itemId: string, interruptId: string): string {
  return `${runId}\n${itemId}\n${interruptId}`
}

/**
 * 审查 FIX-06：一次审批快照按停靠点建索引，返回按 (runId, itemId, interruptId) 的 O(1) 只读查询。
 * 首次真正查询停靠时才读取/索引一次项目审批（没有待审条目时零审批读取）；
 * 同一停靠有多张卡时取快照中第一张，与 listApprovals(...).find(...) 的顺序语义一致。
 */
export function createWorkflowDecisionConfirmationLookup(
  store: AdeStore,
  projectId: string,
  approvalsSnapshot?: readonly Approval[]
): (runId: string, itemId: string, pending: Pick<PendingReview, 'interruptId'>) => WorkflowDecisionConfirmationView {
  let index: ReadonlyMap<string, Approval> | null = null
  return (runId, itemId, pending) => {
    if (!index) {
      const map = new Map<string, Approval>()
      for (const approval of approvalsSnapshot ?? listApprovals(store, projectId)) {
        const payload = parseWorkflowDecisionApproval(approval)
        if (!payload) continue
        const key = dockApprovalKey(payload.runId, payload.itemId, payload.interruptId)
        if (!map.has(key)) map.set(key, approval)
      }
      index = map
    }
    return workflowDecisionConfirmationOf(index.get(dockApprovalKey(runId, itemId, pending.interruptId)))
  }
}

export type WorkflowDecisionConfirmation =
  | {
      readonly ok: true
      readonly approval: Approval
      readonly payload: WorkflowDecisionApprovalPayload
      /** 转达给协调器的动作：卡上记录的、人选定的那一个。 */
      readonly action: string
    }
  | {
      readonly ok: false
      readonly code:
        | 'human_confirmation_unverified'
        | 'human_confirmation_pending'
        | 'human_confirmation_invalidated'
        | 'stale_candidate'
      readonly reason: string
    }

/** 查无与不匹配是同一句话：调用方拿不到别的项目、别的运行的任何状态（含存在与否）。 */
const UNVERIFIED_REASON =
  '没有可以转达的人工确认：确认卡不存在于当前项目，或不是这次运行的这个条目的工作流审批卡。人确认之前审批节点不会推进。'

/**
 * 核对一张确认卡能不能用来推进这个条目的审批节点。动作与候选摘要都取自卡（人裁决时宿主写入），
 * 与协调器当前的待审停靠逐项比对；pending 为 null（运行不在本进程推进、条目没有在等）时停靠比对
 * 留给协调器，它自己会拒绝。
 */
export function verifyWorkflowDecisionConfirmation(
  store: AdeStore,
  projectId: string,
  run: { readonly id: string },
  itemId: string,
  approvalId: string,
  pending: PendingReview | null
): WorkflowDecisionConfirmation {
  const approval = approvalId ? getApproval(store, approvalId) : null
  const payload = parseWorkflowDecisionApproval(approval)
  if (
    !approval ||
    !payload ||
    approval.projectId !== projectId ||
    payload.runId !== run.id ||
    payload.itemId !== itemId
  ) {
    return { ok: false, code: 'human_confirmation_unverified', reason: UNVERIFIED_REASON }
  }
  if (approval.status === 'pending') {
    return {
      ok: false,
      code: 'human_confirmation_pending',
      reason: `人还没有裁决确认卡 ${approval.id}（${approval.title}）。请在「需要你处理」或任务详情里批准或驳回，之后才能转达。`
    }
  }
  if (approval.status === 'invalidated') {
    return {
      ok: false,
      code: 'human_confirmation_invalidated',
      reason: `确认卡 ${approval.id} 已失效（${approval.invalidatedReason ?? '绑定内容已变更'}），不能用它推进审批。`
    }
  }
  if (!payload.decidedAction || !payload.actions.includes(payload.decidedAction)) {
    return { ok: false, code: 'human_confirmation_unverified', reason: UNVERIFIED_REASON }
  }
  // 旧候选：卡绑定的是另一次停靠——停靠点、步骤、修订、候选摘要任何一个对不上都不重放
  if (
    pending &&
    (pending.interruptId !== payload.interruptId ||
      pending.stepId !== payload.stepId ||
      pending.revision !== payload.revision ||
      pending.candidateDigest !== payload.candidateDigest ||
      !pending.actions.includes(payload.decidedAction))
  ) {
    return {
      ok: false,
      code: 'stale_candidate',
      reason: `确认卡 ${approval.id} 绑定的是另一次停靠（步骤 ${payload.stepId}，修订 ${payload.revision}），与当前候选不一致；人看的是旧候选，不能重放到新候选。`
    }
  }
  return { ok: true, approval, payload, action: payload.decidedAction }
}

/** 记下这次转达的结果（写在卡上，界面与状态查询都能看到）。 */
export function recordWorkflowDecisionRelay(
  store: AdeStore,
  approvalId: string,
  relay: NonNullable<WorkflowDecisionApprovalPayload['relay']>
): void {
  mergeApprovalPayload(store, approvalId, { relay })
}

/**
 * 让这次运行上不再等人的确认卡失效：运行已经结束（liveDocks 为 null，一律失效），或者卡绑定的停靠点
 * 已经不是当前这一次。只动还在等人的卡；人已经裁决过的卡是记录，不改写。返回失效的张数。
 */
/**
 * 审查 FIX-06：取消任务与停靠点变化共用同一套「作废待裁决工作流审批 + 统一审计」实现。
 * 两者的选择范围（按 taskId 还是按 runId+停靠点存活集合）由调用方通过 shouldInvalidate 传入保留；
 * 只动还在等人的卡，已裁决记录不改写；审计统一带运行、条目、步骤、候选摘要与审批 ID。
 */
export function invalidateMatchingWorkflowDecisionApprovals(
  store: AdeStore,
  input: {
    readonly projectId: string
    readonly reason: string
    readonly actor: string
    readonly shouldInvalidate: (approval: Approval, payload: WorkflowDecisionApprovalPayload) => boolean
    readonly approvals?: readonly Approval[]
  }
): number {
  let count = 0
  for (const approval of input.approvals ?? listApprovals(store, input.projectId)) {
    if (approval.status !== 'pending') continue
    const payload = parseWorkflowDecisionApproval(approval)
    if (!payload || approval.projectId !== input.projectId) continue
    if (!input.shouldInvalidate(approval, payload)) continue
    if (!invalidateApproval(store, approval.id, input.reason)) continue
    store.recordActivity({
      projectId: input.projectId,
      taskId: approval.taskId,
      actor: input.actor,
      action: 'workflow.decision_approval_invalidated',
      eventType: 'workflow_decision_approval_invalidated',
      decision: 'blocked',
      reason: input.reason,
      metadata: {
        approvalId: approval.id,
        runId: payload.runId,
        itemId: payload.itemId,
        stepId: payload.stepId,
        candidateDigest: payload.candidateDigest
      }
    })
    count += 1
  }
  return count
}

export function invalidateWorkflowDecisionApprovals(
  store: AdeStore,
  projectId: string,
  runId: string,
  liveDocks: ReadonlyArray<{ readonly itemId: string; readonly pending: PendingReview }> | null,
  reason: string
): number {
  return invalidateMatchingWorkflowDecisionApprovals(store, {
    projectId,
    reason,
    actor: 'bot',
    shouldInvalidate: (_approval, payload) => {
      if (payload.runId !== runId) return false
      const stillWaiting = liveDocks?.some(
        (dock) => dock.itemId === payload.itemId && dock.pending.interruptId === payload.interruptId
      )
      return !stillWaiting
    }
  })
}

export interface ApprovalResolveDeps {
  readonly store: AdeStore
  /**
   * 工作流审批裁决后把人的决定应用到运行：与管家工具同一个宿主执行器。
   * 没有装配 Workflow 依赖时为 null——裁决照常记录，只是不应用（之后由管家转达或如实说明）。
   */
  readonly workflowHandlers: Pick<AdeBotToolHandlers, 'workflowDecision'> | null
}

export interface ApprovalResolveInput {
  readonly approvalId: string
  readonly status: 'approved' | 'rejected' | 'invalidated' | 'resolved'
  readonly note?: string
  /** 工作流审批：人选的动作，必须是停靠点给出的动作之一。 */
  readonly action?: string
}

/**
 * 人裁决一张审批卡。工作流审批卡先核对人选的动作：给了 action 就必须是停靠点给出的动作之一
 * （approve 记为批准，其余记为驳回，状态由动作推出）；没给就按状态推（批准 = approve，驳回 = reject），
 * 推不出来时拒绝并说明可选动作。裁决记录（状态与人的审计）落库之后，立刻把人的决定应用到运行，
 * 结果写回卡上。其它种类的审批卡走原路径。
 */
export async function resolveApprovalRequest(deps: ApprovalResolveDeps, input: ApprovalResolveInput): Promise<Approval> {
  const { store } = deps
  const existing = getApproval(store, input.approvalId)
  if (!existing) throw new Error(`Approval not found: ${input.approvalId}`)
  if (existing.kind === MANAGER_DECISION_APPROVAL_KIND) {
    if (input.status === 'invalidated') {
      throw new Error('管家决策不能撤销：请直接选择一个选项')
    }
    const optionKey = input.action?.trim()
    if (!optionKey) {
      throw new Error('管家决策必须指定要选择的选项（action），不能只传批准或驳回')
    }
    return respondManagerDecision(store, {
      approvalId: existing.id,
      optionKey,
      note: input.note,
      actor: 'ceo'
    }).approval
  }
  if (input.status === 'resolved') {
    throw new Error('只有管家决策卡可以使用 resolved 裁决')
  }
  const payload = parseWorkflowDecisionApproval(existing)
  if (!payload) {
    if(existing.kind===WORKFLOW_DECISION_APPROVAL_KIND)throw Error('工作流审批卡绑定无效，不记录裁决。')
    return resolveApproval(store, input.approvalId, input.status, input.note)
  }
  if (input.status === 'invalidated') {
    throw new Error('工作流审批卡不能撤销：请直接批准或驳回；要停止运行请取消运行。')
  }
  const apply = async (): Promise<Approval> => {
    if (deps.workflowHandlers) {
      try {
        await deps.workflowHandlers.workflowDecision(existing.projectId, {
          runId: payload.runId,
          itemId: payload.itemId,
          approvalId: existing.id
        })
      } catch (error) {
        // 执行器抛出：裁决已经记录在案，应用失败如实写在卡上，不吞掉
        recordWorkflowDecisionRelay(store, existing.id, {
          status: 'error',
          reason: error instanceof Error ? error.message : String(error),
          at: new Date().toISOString()
        })
      }
    }
    return getApproval(store, existing.id)!
  }
  if (existing.status !== 'pending') {
    // 已裁决过：resolveApproval 对同一裁决幂等、对改判抛错——裁决不动，只把同一个决定再应用一次
    resolveApproval(store, existing.id, input.status, input.note)
    return apply()
  }
  const chosen = input.action?.trim() || undefined
  const action = chosen ?? (input.status === 'approved' ? 'approve' : 'reject')
  if (!payload.actions.includes(action)) {
    throw new Error(`这个审批的可选动作是 ${payload.actions.join(' / ')}，请从中选择（任务详情里有对应的按钮）。`)
  }
  const status = chosen ? (chosen === 'approve' ? 'approved' : 'rejected') : input.status
  if (chosen && input.status !== status) {
    throw new Error(`动作 ${chosen} 与裁决 ${input.status} 不一致：approve 是批准，其余动作是驳回。`)
  }
  // A persisted snapshot is explicitly not a live approval dock. Refuse to
  // record a new human decision in a process that cannot apply it (including
  // a concurrent reader of another still-running instance).
  const live=peekLocalWorkflowRunStatus(store,existing.projectId,payload.runId)
  const dock=live?.items.find(item=>item.itemId===payload.itemId)?.pendingReview
  if(!dock||live?.cancelled||dock.stepId!==payload.stepId||dock.revision!==payload.revision||
    dock.interruptId!==payload.interruptId||dock.candidateDigest!==payload.candidateDigest)
    throw Error('当前实例不能继续此待审运行：历史快照只供查看，不记录批准或重跑。')
  const preserved=readWaitingReviewSnapshot(store,existing.projectId,payload.runId,payload.itemId)
  if(preserved.status!=='preserved'||preserved.packet.pending.interruptId!==dock.interruptId||
    preserved.packet.pending.candidateDigest!==dock.candidateDigest||preserved.packet.pending.revision!==dock.revision)
    throw Error('待审快照无法核验，不记录审批。')
  const resolved = resolveApproval(store, existing.id, status, input.note)
  mergeApprovalPayload(store, resolved.id, { decidedAction: action })
  return apply()
}
