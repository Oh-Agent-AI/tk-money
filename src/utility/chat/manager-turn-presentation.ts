import { classifyEngineFailure } from '../../shared/engine-failure'
import type {
  ChatActivityItem,
  ChatActivityStatus,
  ChatBlock
} from '../../shared/chat/contracts'
import { presentEngineFailure, redactFailureDetail } from '../../shared/chat/engine-failure-copy'
import { CODEX_AUTH_REQUIRED } from '../runtime/codex-auth'

export const MANAGER_FACTS_HEADER = '【本回合宿主记录】'
export const MANAGER_CONFIRM_HEADER = '【需要你确认】'
export const MANAGER_NOTES_HEADER = '【需要说明】'

const BUDGET_HEADER_RE = /^【本回合预算耗尽：(.+)】$/
const ABORT_HEADER_RE = /^【回合中止】(.+)$/

type SectionKind = 'facts' | 'confirm' | 'notes' | 'budget' | 'abort'

interface ManagerSection {
  kind: SectionKind
  headerLine: string
  lines: string[]
}

export interface ManagerPresentationOptions {
  hasApprovalCard?: boolean
}

interface ActivityKindSpec {
  labelId: ChatActivityItem['label']['id']
  appliedId: ChatActivityItem['summary']['id']
}

const ACTIVITY_KIND_MAP: Record<string, ActivityKindSpec> = {
  team_member_invite: {
    labelId: 'chat.activity.memberInvite.label',
    appliedId: 'chat.activity.memberInvite.applied'
  },
  delegate_member_work: {
    labelId: 'chat.activity.delegateWork.label',
    appliedId: 'chat.activity.delegateWork.applied'
  },
  assign_member_work: {
    labelId: 'chat.activity.assignWork.label',
    appliedId: 'chat.activity.assignWork.applied'
  },
  review_delivery: {
    labelId: 'chat.activity.reviewDelivery.label',
    appliedId: 'chat.activity.reviewDelivery.applied'
  },
  request_approval: {
    labelId: 'chat.activity.requestApproval.label',
    appliedId: 'chat.activity.waitingCeo'
  },
  request_decision: {
    labelId: 'chat.activity.requestDecision.label',
    appliedId: 'chat.activity.waitingCeo'
  }
}

function classifyHeaderLine(trimmed: string): { kind: SectionKind } | null {
  if (trimmed === MANAGER_FACTS_HEADER) return { kind: 'facts' }
  if (trimmed === MANAGER_CONFIRM_HEADER) return { kind: 'confirm' }
  if (trimmed === MANAGER_NOTES_HEADER) return { kind: 'notes' }
  if (BUDGET_HEADER_RE.test(trimmed)) return { kind: 'budget' }
  if (ABORT_HEADER_RE.test(trimmed)) return { kind: 'abort' }
  return null
}

function sectionBodyValid(section: ManagerSection): boolean {
  const nonEmpty = section.lines.filter((line) => line.trim().length > 0)
  if (section.kind === 'facts') {
    if (nonEmpty.length === 0) return false
    return nonEmpty.every((line) => /^-\s+\S/.test(line.trim()))
  }
  if (section.kind === 'confirm' || section.kind === 'notes') {
    return nonEmpty.length > 0
  }
  if (section.kind === 'budget') {
    return nonEmpty.every((line) => /^-\s+\S/.test(line.trim()))
  }
  return true
}

function statusForLine(statusPart: string): ChatActivityStatus {
  const compact = statusPart.trim()
  if (compact.startsWith('等你确认') || compact.includes('waiting')) return 'pending'
  if (compact.includes('结束后生效') || compact.startsWith('已生效，等')) return 'pending'
  if (compact.startsWith('已生效') || compact === 'applied') return 'succeeded'
  if (compact.startsWith('未执行') || compact.includes('rejected') || compact.includes('conflict')) {
    return 'failed'
  }
  return 'unknown'
}

function parseFactsItem(line: string, index: number): ChatActivityItem | null {
  const trimmed = line.trim()
  const bulletMatch = /^-\s+(.+)$/.exec(trimmed)
  if (!bulletMatch) return null
  const content = bulletMatch[1]!.trim()

  const moreMatch = /^另有\s+(\d+)\s+条未列出$/.exec(content)
  if (moreMatch) {
    const count = Number(moreMatch[1])
    return {
      key: `more-${index}`,
      label: { id: 'chat.activity.generic.label' },
      status: 'pending',
      summary: { id: 'chat.activity.moreNotListed', values: { count } },
      detail: null,
      source: { kind: 'manager_action', id: `unlisted:${index}` }
    }
  }

  const colonIdx = content.indexOf('：')
  const separatorLen = colonIdx >= 0 ? 1 : content.indexOf(':') >= 0 ? 1 : 0
  if (separatorLen === 0 || colonIdx < 0) return null
  const labelPart = content.slice(0, colonIdx).trim()
  const statusPart = content.slice(colonIdx + separatorLen).trim()
  if (!labelPart || !statusPart) return null

  let actionKind = ''
  let targetRef = ''
  if (labelPart.startsWith('动作 ')) {
    targetRef = labelPart.slice('动作 '.length).trim()
  } else {
    const arrowIdx = labelPart.indexOf('→')
    if (arrowIdx >= 0) {
      actionKind = labelPart.slice(0, arrowIdx).trim()
      targetRef = labelPart.slice(arrowIdx + 1).trim()
    } else {
      actionKind = labelPart
    }
  }

  const status = statusForLine(statusPart)
  const spec = actionKind ? ACTIVITY_KIND_MAP[actionKind] : undefined
  const label: ChatActivityItem['label'] = spec
    ? { id: spec.labelId }
    : { id: 'chat.activity.generic.label' }

  let summary: ChatActivityItem['summary']
  if (status === 'unknown') {
    summary = { id: 'chat.activity.status.unknown' }
  } else if (status === 'pending') {
    summary =
      actionKind === 'request_approval' || actionKind === 'request_decision'
        ? { id: 'chat.activity.waitingCeo' }
        : { id: 'chat.activity.status.pending' }
  } else if (status === 'succeeded') {
    summary = spec
      ? { id: spec.appliedId }
      : { id: 'chat.activity.generic.status', values: { action: actionKind || 'unknown' } }
  } else {
    summary = { id: 'chat.activity.status.failed' }
  }

  const actionSourceId =
    targetRef && labelPart.startsWith('动作 ')
      ? targetRef
      : `${actionKind || 'action'}:${targetRef || index}`

  return {
    key: `action-${index}-${actionSourceId}`,
    label,
    status,
    summary,
    detail: redactFailureDetail(trimmed.replace(/^-\s+/, ''), 600) || null,
    source: { kind: 'manager_action', id: actionSourceId }
  }
}

function abortPresentation(headerLine: string, bodyLines: string[]): ChatBlock {
  const match = ABORT_HEADER_RE.exec(headerLine.trim())
  const rawReason = match ? match[1]!.trim() : headerLine
  let code = ''
  let reason = rawReason
  const codeSep = rawReason.indexOf('：')
  if (codeSep > 0 && codeSep <= 64) {
    code = rawReason.slice(0, codeSep).trim()
    reason = rawReason.slice(codeSep + 1).trim()
  }
  let kind = classifyEngineFailure({
    message: reason || rawReason,
    code: code || null,
    source: 'manager_turn'
  }).kind
  if (code === 'MANAGER_COST_NOT_AUTHORIZED' || reason.includes('COST_AUTHORIZATION_REVOKED')) {
    kind = 'permission_denied'
  } else if (headerLine.includes(CODEX_AUTH_REQUIRED)) {
    kind = 'auth_required'
  }

  const detailRaw = [headerLine, ...bodyLines].join('\n')
  return {
    kind: 'failure_notice',
    failure: presentEngineFailure({
      kind,
      code: code || null,
      retryable: kind !== 'result_unknown' && kind !== 'cancelled',
      message: detailRaw
    }),
    diagnosticCollapsedByDefault: true
  }
}

function sectionToBlocks(section: ManagerSection): ChatBlock[] | null {
  if (section.kind === 'facts') {
    const items = section.lines
      .filter((line) => line.trim().length > 0)
      .map((line, index) => parseFactsItem(line, index))
    if (items.some((item) => item === null)) return null
    const validItems = items.filter((item): item is ChatActivityItem => item !== null)
    if (validItems.length === 0) return null
    return [{
      kind: 'activity_group',
      title: { id: 'chat.activity.groupTitle' },
      items: validItems,
      collapsedByDefault: true
    }]
  }
  if (section.kind === 'confirm' || section.kind === 'notes') {
    const body = section.lines.join('\n').trim()
    return body ? [{ kind: 'text', text: body, format: 'markdown' }] : null
  }
  if (section.kind === 'budget') {
    const openItems = section.lines.join('\n').trim()
    const blocks: ChatBlock[] = [{
      kind: 'failure_notice',
      failure: {
        ...presentEngineFailure({
          kind: 'unknown',
          message: `${section.headerLine}\n${openItems}`.trim()
        }),
        title: { id: 'chat.budget.turnExhausted.title' },
        summary: { id: 'chat.budget.turnExhausted.summary' },
        nextAction: { id: 'chat.budget.turnExhausted.nextAction' }
      },
      diagnosticCollapsedByDefault: true
    }]
    if (openItems) {
      blocks.push({ kind: 'text', text: openItems, format: 'markdown' })
    }
    return blocks
  }
  if (section.kind === 'abort') {
    return [abortPresentation(section.headerLine, section.lines)]
  }
  return null
}

/**
 * 仅拆分宿主固定标题段落；任一固定段落结构不完整即整条回退为原始 text，绝不丢内容或产空消息。
 * 调用方必须只对管家 bot 消息（或管家本人 team bot 投影）使用，普通用户 Markdown 不走这里。
 */
export function projectManagerTextBlocks(
  text: string,
  options: ManagerPresentationOptions = {}
): ChatBlock[] {
  void options
  if (!text) return [{ kind: 'status', text: '' }]
  if (!text.includes('【')) return [{ kind: 'text', text, format: 'markdown' }]

  const lines = text.split(/\r?\n/)
  const sections: ManagerSection[] = []
  let leadLines: string[] = []
  let current: ManagerSection | null = null
  let inFence = false
  let foundHeader = false

  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence
      if (current) current.lines.push(line)
      else leadLines.push(line)
      continue
    }
    const header = inFence ? null : classifyHeaderLine(trimmed)
    if (header) {
      if (current) sections.push(current)
      current = { kind: header.kind, headerLine: trimmed, lines: [] }
      foundHeader = true
      continue
    }
    if (current) current.lines.push(line)
    else leadLines.push(line)
  }
  if (current) sections.push(current)

  const leadText = leadLines.join('\n').trim()
  if (!foundHeader || !leadText || sections.length === 0) {
    return [{ kind: 'text', text, format: 'markdown' }]
  }
  if (sections.some((section) => !sectionBodyValid(section))) {
    return [{ kind: 'text', text, format: 'markdown' }]
  }

  const blocks: ChatBlock[] = [{ kind: 'text', text: leadText, format: 'markdown' }]
  for (const section of sections) {
    const projected = sectionToBlocks(section)
    if (!projected) {
      return [{ kind: 'text', text, format: 'markdown' }]
    }
    blocks.push(...projected)
  }
  return blocks.length > 0 ? blocks : [{ kind: 'text', text, format: 'markdown' }]
}
