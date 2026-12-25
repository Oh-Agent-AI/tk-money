/**
 * 「创建 / 停用成员」宣称的宿主核对（TK-Money V1.5 管家组队能力可见化 §2.4）。
 *
 * 背景（2026-12-25 真机事故）：经典对话路径没有任何成员生命周期动作，Manager 路径
 * 只有 team_member_invite / team_member_deactivate 两个动作；管家自己在回合里做的
 * 分析不是成员。回复里出现创建/停用成员的措辞而本回合没有对应生效（applied）回执时，宿主在
 * 回复之后追加核对说明并记审计，不改写、不删除管家原文。
 *
 * 判定口径（规格 §5 解读）：关键词级，「动词后 16 字内出现成员类名词」才命中；
 * 宁可少量误报（核对说明对没说过的人无害）不可漏报。宾语窗口是为了不误伤
 * 「Agent 已创建 3 个任务」「已创建计划卡」这类句子。
 *
 * V1.5 计划自动确认 §2.6 在同一位置补了「计划类宣称」的核对：本回合有 propose_plan
 * 回执且没有生效（autoConfirmed）的计划确认时，回复里出现「计划已确认 / 已开始执行 /
 * 已创建任务 / 已派发」就追加计划版核对说明并记审计；两条说明同时出现时成员的在前。
 *
 * V1.5 管家写记忆 §2.5 再补「记忆类宣称」的核对：本回合没有写入成功或已有相同内容的
 * memory_write 回执时，回复里出现「已记住 / 记下了 / 已写入记忆」就追加记忆版核对说明并记
 * 审计；几条说明同时出现时顺序是成员、计划、记忆。
 */
import type { ManagerActionReceipt } from '../../shared/manager-contracts'
import type { AdeStore } from '../db/store'
import type { ManagerTurnStep } from './manager-turn'

/** 逐字固定的核对说明（默认解锁规格 §2.2 原文）：命中且无生效回执支撑时，空一行追加在管家回复之后 */
export const MEMBER_CLAIM_HOST_NOTE =
  '【宿主核对】本回合没有生效的创建或停用执行成员的宿主回执；上文如出现"已创建 / 已加入 / 已停用成员或 Agent"的说法，以本条为准。管家创建或停用成员只有 team_member_invite、team_member_deactivate 两个动作，并且需要项目的 Manager 与「允许 Manager 自动组队」处于开启（两者默认开启，关闭后需 CEO 在项目设置里重新打开）；也可以在「群与成员」面板手动操作。'

/** 给经典对话路径两个提示词共用的规则句（动作模式「回复要求」与信封模式「输出约定」用同一常量） */
export const MEMBER_CLAIM_RULE_TEXT =
  '你不能创建、加入或停用执行成员或子 Agent。CEO 要求时，如实说明需要到「群与成员」面板创建，或在项目设置里开启 Manager 与「允许 Manager 自动组队」后由管家邀请；不要自己扮演一个新 Agent，也不要声称已经创建。'

const MEMBER_CLAIM_CREATED_VERBS = ['创建', '新建', '建立', '增设', '增补', '添加', '加入', '拉入'] as const
const MEMBER_CLAIM_DEACTIVATED_VERBS = ['停用', '移除', '停掉', '裁掉', '下线', '解散'] as const
/** 成员类名词；拉丁词统一按小写匹配，「子 Agent」含「子Agent」无空格写法 */
const MEMBER_CLAIM_NOUNS = ['子 agent', '子agent', 'sub agent', 'sub-agent', '智能体', '成员', 'agent'] as const
/** 动词之后多少个字符内出现成员类名词才算命中（宾语在动词之后） */
const MEMBER_CLAIM_WINDOW = 16

export interface MemberLifecycleClaim {
  created: boolean
  deactivated: boolean
}

export interface MemberLifecycleBacking {
  created: boolean
  deactivated: boolean
}

/** 按句切分（。！？；与换行），任一句命中即算 */
function sentenceHits(sentence: string, verbs: readonly string[]): boolean {
  const lowered = sentence.toLowerCase()
  for (const verb of verbs) {
    let from = 0
    for (;;) {
      const at = lowered.indexOf(verb, from)
      if (at < 0) break
      const window = lowered.slice(at + verb.length, at + verb.length + MEMBER_CLAIM_WINDOW)
      if (MEMBER_CLAIM_NOUNS.some((noun) => window.includes(noun))) return true
      from = at + verb.length
    }
  }
  return false
}

/**
 * 检测文本里是否有「创建成员 / 停用成员」类宣称。
 * 只看动词之后的 16 字窗口：名词在动词前（「Agent 已创建 3 个任务」）或宾语不是成员
 * （「已创建计划卡」「新建了一个周期」）都不算。
 */
export function detectMemberLifecycleClaim(text: string): MemberLifecycleClaim {
  let created = false
  let deactivated = false
  for (const sentence of text.split(/[。！？；\n]/)) {
    if (!sentence) continue
    if (!created && sentenceHits(sentence, MEMBER_CLAIM_CREATED_VERBS)) created = true
    if (!deactivated && sentenceHits(sentence, MEMBER_CLAIM_DEACTIVATED_VERBS)) deactivated = true
    if (created && deactivated) break
  }
  return { created, deactivated }
}

type MemberLifecycleActionKind = 'team_member_invite' | 'team_member_deactivate'

/**
 * 回执只带 actionId。生效（applied）回执的 data 是结构化结果，自带 kind
 * （TeamMemberInviteResult / TeamMemberDeactivationResult）；被挡下的回执 data 里没有 kind，
 * 种类要按 actionId 回查本回合模型提交的动作，否则审计分不清「管家根本没发动作」与
 * 「发了但被门禁挡下」。
 */
export function managerActionKindsByActionId(steps: readonly ManagerTurnStep[]): ReadonlyMap<string, string> {
  const kinds = new Map<string, string>()
  for (const step of steps) {
    for (const proposal of step.turn?.actions ?? []) {
      if (!kinds.has(proposal.actionId)) kinds.set(proposal.actionId, proposal.action.kind)
    }
  }
  return kinds
}

function receiptLifecycleKind(
  receipt: ManagerActionReceipt,
  actionKinds?: ReadonlyMap<string, string>
): MemberLifecycleActionKind | null {
  const data = receipt.data
  if (typeof data === 'object' && data !== null) {
    const kind = (data as { kind?: unknown }).kind
    if (kind === 'team_member_invite' || kind === 'team_member_deactivate') return kind
  }
  const byActionId = actionKinds?.get(receipt.actionId)
  return byActionId === 'team_member_invite' || byActionId === 'team_member_deactivate' ? byActionId : null
}

/**
 * 回执支撑：created 看 applied 且 data.memberId 非空的邀请回执；deactivated 看 applied 且
 * outcome 是 deactivated / already_inactive 的停用回执。outcome=waiting 时成员仍启用，不算支撑。
 */
export function memberLifecycleBacking(receipts: readonly ManagerActionReceipt[]): MemberLifecycleBacking {
  let created = false
  let deactivated = false
  for (const receipt of receipts) {
    if (receipt.status !== 'applied') continue
    const kind = receiptLifecycleKind(receipt)
    if (kind === 'team_member_invite' && !created) {
      const memberId = (receipt.data as { memberId?: unknown }).memberId
      if (typeof memberId === 'string' && memberId.trim() !== '') created = true
    }
    if (kind === 'team_member_deactivate' && !deactivated) {
      const outcome = (receipt.data as { outcome?: unknown }).outcome
      if (outcome === 'deactivated' || outcome === 'already_inactive') deactivated = true
    }
    if (created && deactivated) break
  }
  return { created, deactivated }
}

/** 有宣称而没有对应支撑时才需要宿主核对说明 */
export function memberClaimUnbacked(claim: MemberLifecycleClaim, backing: MemberLifecycleBacking): boolean {
  return (claim.created && !backing.created) || (claim.deactivated && !backing.deactivated)
}

// ==================== 计划类宣称的宿主核对（V1.5 计划自动确认 §2.6） ====================

/** 逐字固定的核对说明（计划自动确认规格 §2.6 原文）：命中且无生效回执支撑时，空一行追加在管家回复之后 */
export const PLAN_CLAIM_HOST_NOTE =
  '【宿主核对】本回合没有生效的计划确认，没有创建任务，也没有派工；上文如出现"计划已确认 / 已开始执行 / 已创建任务 / 已派发"的说法，以本条为准。需要开工时请确认计划卡片，或让管家重新提交计划。'

/** 计划已生效的关键词；与核对说明里的说法保持同口径，宁可少量误报不可漏报 */
const PLAN_CLAIM_PHRASES = [
  '计划已确认',
  '计划已生效',
  '计划已开始',
  '已开始执行',
  '已经开始执行',
  '已创建任务',
  '已派发',
  '已派工'
] as const

/** 检测文本里是否有「计划已确认 / 已开始执行 / 已创建任务 / 已派发」类宣称（关键词级） */
export function detectPlanEffectClaim(text: string): boolean {
  return PLAN_CLAIM_PHRASES.some((phrase) => text.includes(phrase))
}

/**
 * 计划自动确认的回执支撑：本回合存在 applied 且 data.autoConfirmed === true 的
 * propose_plan 回执。回执种类优先看 data.kind（随幂等账本持久化），被挡下没有 data 的
 * 回执按动作 id 回查本回合模型提交的动作种类。
 */
export function planAutoConfirmBacking(
  receipts: readonly ManagerActionReceipt[],
  actionKinds?: ReadonlyMap<string, string>
): boolean {
  return receipts.some((receipt) => {
    if (receipt.status !== 'applied') return false
    const data = receipt.data
    const kindByData = typeof data === 'object' && data !== null && (data as { kind?: unknown }).kind
    const isPlanReceipt =
      kindByData === 'plan_proposed' || actionKinds?.get(receipt.actionId) === 'propose_plan'
    if (!isPlanReceipt) return false
    return typeof data === 'object' && data !== null && (data as { autoConfirmed?: unknown }).autoConfirmed === true
  })
}

/**
 * 计划宣称无生效回执支撑时的审计（与成员宣称核对同一位置、同一机制）。
 * 动作 id、预览令牌与 blockedBy 来自本回合的 propose_plan 回执，缺 data 的记 null。
 */
export function recordPlanClaimUnbackedAudit(
  store: AdeStore,
  projectId: string,
  receipts: readonly ManagerActionReceipt[],
  actionKinds?: ReadonlyMap<string, string>
): void {
  const planReceipts = receipts.filter(
    (receipt) =>
      (typeof receipt.data === 'object' && receipt.data !== null
        ? (receipt.data as { kind?: unknown }).kind === 'plan_proposed'
        : false) || actionKinds?.get(receipt.actionId) === 'propose_plan'
  )
  store.recordActivity({
    projectId,
    actor: 'host',
    action: 'manager.plan_claim_unbacked',
    eventType: 'manager_plan_claim_unbacked',
    decision: 'blocked',
    reason: '回复出现计划已确认 / 已开始执行的宣称，但本回合没有生效（applied 且 autoConfirmed）的计划确认回执',
    metadata: {
      actionIds: planReceipts.map((receipt) => receipt.actionId),
      previewTokens: planReceipts.map((receipt) =>
        typeof receipt.data === 'object' && receipt.data !== null &&
        typeof (receipt.data as { previewToken?: unknown }).previewToken === 'string'
          ? (receipt.data as { previewToken: string }).previewToken
          : null
      ),
      blockedBys: planReceipts.map((receipt) =>
        typeof receipt.data === 'object' && receipt.data !== null &&
        typeof (receipt.data as { blockedBy?: unknown }).blockedBy === 'string'
          ? (receipt.data as { blockedBy: string }).blockedBy
          : null
      )
    }
  })
}

/**
 * 宣称无生效回执支撑时的同款审计（Manager 路径与经典路径共用）。
 * hasInviteReceipt / hasDeactivateReceipt 反映本回合是否出现过该类回执（任何状态，含被挡下的），
 * 与 backing 的「applied 且结果生效」口径分开，便于事后核对为什么没有支撑。
 * actionKinds 由调用方从本回合步骤里取（managerActionKindsByActionId）；经典路径没有回执，不传。
 */
export function recordMemberClaimUnbackedAudit(
  store: AdeStore,
  projectId: string,
  claim: MemberLifecycleClaim,
  receipts: readonly ManagerActionReceipt[],
  actionKinds?: ReadonlyMap<string, string>
): void {
  store.recordActivity({
    projectId,
    actor: 'host',
    action: 'manager.member_claim_unbacked',
    eventType: 'manager_member_claim_unbacked',
    decision: 'blocked',
    reason: '回复出现创建或停用执行成员的宣称，但本回合没有对应生效（applied）的宿主回执',
    metadata: {
      claimCreated: claim.created,
      claimDeactivated: claim.deactivated,
      hasInviteReceipt: receipts.some(
        (receipt) => receiptLifecycleKind(receipt, actionKinds) === 'team_member_invite'
      ),
      hasDeactivateReceipt: receipts.some(
        (receipt) => receiptLifecycleKind(receipt, actionKinds) === 'team_member_deactivate'
      )
    }
  })
}

// ==================== 记忆类宣称的宿主核对（V1.5 管家写记忆 §2.5） ====================

/** 逐字固定的核对说明（管家写记忆规格 §2.5 原文）：命中且无回执支撑时，空一行追加在管家回复之后 */
export const MEMORY_CLAIM_HOST_NOTE =
  '【宿主核对】本回合没有写入项目记忆；上文如出现"已记住 / 记下了 / 已写入记忆"的说法，以本条为准。要让管家记住，可以在项目设置 → Manager 里开启「允许管家直接写入项目记忆」，或自己说"记住：…"。'

/** 记忆已写入的关键词；与核对说明里的说法保持同口径，宁可少量误报不可漏报 */
const MEMORY_CLAIM_PHRASES = ['已记住', '记下了', '已写入记忆', '已写入项目记忆'] as const

/** 检测文本里是否有「已记住 / 记下了 / 已写入记忆」类宣称（关键词级） */
export function detectMemoryClaim(text: string): boolean {
  return MEMORY_CLAIM_PHRASES.some((phrase) => text.includes(phrase))
}

/**
 * 记忆写入的回执支撑：本回合存在 applied 且 data.kind === 'memory_write' 的 propose_memory
 * 回执。写入成功（written: true）与已有相同内容（written: false）都算支撑；开关关闭时的回执
 * 不带 data，不算支撑；被拒（超长）的回执状态不是 applied，也不算支撑。
 */
export function memoryWriteBacking(receipts: readonly ManagerActionReceipt[]): boolean {
  return receipts.some((receipt) => {
    if (receipt.status !== 'applied') return false
    const data = receipt.data
    if (typeof data !== 'object' || data === null) return false
    if ((data as { kind?: unknown }).kind !== 'memory_write') return false
    const written = (data as { written?: unknown }).written
    return written === true || written === false
  })
}

/**
 * 记忆宣称无回执支撑时的审计（与成员宣称、计划宣称的核对同一位置、同一机制）。
 * 动作 id 按本回合的记忆类回执回查（data.kind 或按动作 id 回查动作种类），turnId 来自本回合。
 */
export function recordMemoryClaimUnbackedAudit(
  store: AdeStore,
  projectId: string,
  receipts: readonly ManagerActionReceipt[],
  actionKinds?: ReadonlyMap<string, string>,
  turnId?: string | null
): void {
  const memoryReceipts = receipts.filter(
    (receipt) =>
      (typeof receipt.data === 'object' && receipt.data !== null
        ? (receipt.data as { kind?: unknown }).kind === 'memory_write'
        : false) || actionKinds?.get(receipt.actionId) === 'propose_memory'
  )
  store.recordActivity({
    projectId,
    actor: 'host',
    action: 'manager.memory_claim_unbacked',
    eventType: 'manager_memory_claim_unbacked',
    decision: 'blocked',
    reason: '回复出现已记住 / 记下了 / 已写入记忆的宣称，但本回合没有写入成功或已有相同内容的记忆回执',
    metadata: {
      actionIds: memoryReceipts.map((receipt) => receipt.actionId),
      ...(turnId ? { turnId } : {})
    }
  })
}
