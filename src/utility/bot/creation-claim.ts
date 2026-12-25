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
