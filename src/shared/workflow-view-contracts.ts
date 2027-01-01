/**
 * 05D D4：工作流任务详情的只读状态视图（规格 §6「界面最小交付」）。
 *
 * 这是 IPC 面向渲染层的契约：宿主从运行行、条目投影、运行交付表与（本进程在推进时的）
 * 协调器实时状态组装，渲染层只渲染，不自行拼接运行数据。词汇与协调器一致
 * （批次状态、条目状态不另造一套）；`unresolvedCalls` / `drives` 为 null 是「库里的投影，
 * 未知」，不是「没有」——界面必须如实把未知渲染成未知。
 * 可执行动作由宿主按状态投影给出：界面只显示这些动作，点击后宿主再校验一遍
 * （归属、修订、条目、取消与对账规则都在宿主侧重新核对），界面不放行宿主会拒绝的动作。
 * 05D D4 复审修正 D4-01：审批停靠点上的决定由人在确认卡（approvals 里 kind = workflow_decision
 * 的记录）上做出；界面的决定按钮是去裁决那张卡，不给宿主传动作或候选摘要。
 */

import type { TaskStatus } from './contracts'

/** 批次状态词汇与协调器 / 库投影一致（05 规格 §7.1），宿主侧不另造一套。 */
export type WorkflowTaskBatchStatus =
  | 'running'
  | 'paused'
  | 'cancelling'
  | 'needs_review'
  | 'succeeded'
  | 'partial'
  | 'failed'
  | 'cancelled'

/**
 * 条目状态词汇与条目投影一致。
 * 审查 FIX-04：额外增加视图专用的 'missing'（仅出现在任务详情只读视图里）——
 * 表示该条目在冻结清单中声明了、但库中缺少条目行；它与 completed / failed 都明确区分，
 * 保证视图分母始终等于冻结清单条目数，缺失行不会被悄悄漏掉。
 */
export type WorkflowTaskItemState =
  | 'running'
  | 'waiting_review'
  | 'needs_review'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'missing'

export interface WorkflowTaskItemView {
  readonly itemId: string
  readonly state: WorkflowTaskItemState
  /** 本进程推进时未决调用（只有意图没有回执）的笔数；null = 库里的投影，未知。 */
  readonly unresolvedCalls: number | null
  /** 本进程推进时条目线程被推进的次数；null 的含义同 unresolvedCalls。 */
  readonly drives: number | null
  /** 停在审批时等谁决定：待审步骤与可选动作；候选摘要只用于宿主侧的身份与版本匹配。 */
  readonly pendingDecision: {
    readonly stepId: string
    readonly actions: readonly string[]
    readonly candidateDigest: string
    /** 这次停靠点的人工确认卡；null = 宿主还没有为这次停靠补卡（界面上没有可裁决的入口）。 */
    readonly approvalId: string | null
    /** 确认卡的状态：pending = 等人裁决；approved / rejected = 人已裁决；invalidated = 已失效；null = 没有卡。 */
    readonly approvalStatus: 'pending' | 'approved' | 'rejected' | 'invalidated' | 'resolved' | null
  } | null
  /** Read-only preserved waiting packet. Never supplies a decision/asset ID. */
  readonly storedReview?: {
    readonly status:'preserved'|'unavailable'|'invalid'
    readonly canContinue:false
    readonly sha256?:string
    readonly candidateDigest?:string
    readonly revision?:number
    readonly stepId?:string
    readonly outputs?:Readonly<Record<string,unknown>>
    readonly candidate?:unknown
  }
  /** 失败条目的原因；只有本进程推进的运行能看到，库里的投影为 null（原因没留在库里）。 */
  readonly error: string | null
}

/** 运行交付表里已落库（或已登记资产）的候选：D3 的候选与版本按条目与输出键列出。 */
export interface WorkflowTaskCandidateView {
  readonly itemId: string
  readonly outputKey: string
  /** 宿主登记的真实资产；null 表示还没有登记（登记可从落库输出幂等重试）。 */
  readonly assetId: string | null
  readonly assetVersion: number | null
  /** 规范化内容的摘要（与图内产物摘要同一算法）。 */
  readonly sha256: string
}

/**
 * 当前可执行的动作。界面按这份清单渲染按钮：
 * - cancel：批次还没到终态（取消是幂等的控制意图）；
 * - retry：条目失败、运行在本进程推进且没有结果不明的调用（对账规则在宿主）；
 * - decision：条目停在审批、本进程推进、且这次停靠已经有等人的确认卡（点击 = 人去裁决那张卡）。
 * 只存在于库里的运行（重启后、别的进程登记的）只有 cancel 与查询，不给出重试与决定。
 */
export type WorkflowTaskActionView =
  | { readonly kind: 'cancel'; readonly runId: string; readonly label: string }
  | { readonly kind: 'retry'; readonly runId: string; readonly itemId: string; readonly label: string }
  | {
      readonly kind: 'decision'
      readonly runId: string
      readonly itemId: string
      readonly action: string
      /** 这次停靠的确认卡：决定在它上面做，宿主从卡上取动作与候选摘要。 */
      readonly approvalId: string
      readonly label: string
    }

export interface WorkflowTaskStatusView {
  readonly taskId: string
  /** 任务所属的项目（取自任务行）：界面按它筛掉别的项目的会话状态推送。 */
  readonly projectId: string
  readonly runId: string
  readonly requestId: string
  readonly kitId: string
  readonly kitVersion: string
  /** 当前修订：重试 / 派生之后的修订号在这里。 */
  readonly revision: number
  readonly batchStatus: WorkflowTaskBatchStatus
  readonly cancelled: boolean
  /** memory = 本进程正在推进（实时）；stored = 库里的投影（未决调用与推进次数未知）。 */
  readonly source: 'memory' | 'stored'
  /** 冻结清单的每个条目一项（长度 === declaredCount）；库中缺行的条目 state 为 'missing'。 */
  readonly items: readonly WorkflowTaskItemView[]
  /** 分母 = 冻结清单声明的条目数（run.items.length），不是可见落库行数。 */
  readonly declaredCount: number
  /** 库中实际落库的条目行数。 */
  readonly storedCount: number
  /** 冻结清单与库中条目的数量与标识集合完全一致（无缺失、无清单外 ID、无重复行）。 */
  readonly coverageOk: boolean
  /** 冻结清单里有、库里没有记录的条目 ID。 */
  readonly missingItemIds: readonly string[]
  /** 库里有但不在冻结清单里的条目 ID，或重复出现的条目 ID。 */
  readonly extraItemIds: readonly string[]
  /** 任务当前生命周期状态（与任务行一致）。 */
  readonly taskStatus: TaskStatus
  /** 产物候选区的验收阶段：决定标题是待验收、已签收、已退回还是尚未进入验收。 */
  readonly candidateStage: 'pending_review' | 'accepted' | 'returned' | 'not_in_review'
  readonly completedCount: number
  readonly failedCount: number
  /** 阻塞项 = 停在审批与缺必需产物的条目数（不含 missing，缺失项由 missingItemIds 单独列出）。 */
  readonly blockedCount: number
  readonly candidates: readonly WorkflowTaskCandidateView[]
  readonly availableActions: readonly WorkflowTaskActionView[]
}

/**
 * 界面动作的入参。runId / itemId / revision 必须取自状态视图，宿主按任务归属重新解析 projectId，
 * 先核对运行登记在这个任务名下、修订一致、条目在清单里（05D D4 复审修正 D4-02），再按同一批
 * 规则校验一遍；界面传来的字段不被当作项目身份。
 * decision 只转达人已经在确认卡上做出的决定（approvalId）；决定本身在审批卡（approvals.resolve）上做。
 */
export type WorkflowTaskActionInput =
  | { readonly kind: 'cancel'; readonly taskId: string; readonly runId: string; readonly revision: number }
  | {
      readonly kind: 'retry'
      readonly taskId: string
      readonly runId: string
      readonly itemId: string
      readonly revision: number
    }
  | {
      readonly kind: 'decision'
      readonly taskId: string
      readonly runId: string
      readonly itemId: string
      readonly approvalId: string
      readonly revision: number
    }
