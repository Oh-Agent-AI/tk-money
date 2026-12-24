import type { RuntimeProviderId } from '@shared/contracts'
import { BOT_PROFILE_TEMPLATES, displayManagerName } from '@shared/bot-profile'
import {
  validateMemberProfileDraft,
  type MemberProfileDraft,
  type MemberProfileDraftValidationResult,
  type MemberProfileDetail,
  type MemberRuntimePreference,
  type ProjectMemberKind,
  type ProjectMemberPresence,
  type SaveMemberProfileInput,
  type SaveMemberRuntimePreferenceInput
} from '@shared/member-contracts'
import { useMemberDirectoryStore } from '@renderer/store/useMemberDirectoryStore'
import type { MemberChatTarget } from '@renderer/store/useUiShellStore'
import { needsTemplateConfirm } from '../bot/bot-profile-helpers'

export interface MemberFieldErrorsView {
  name: string | null
  tagline: string | null
  instructions: string | null
}

export interface MemberTemplateOption {
  id: string
  label: string
  tagline: string
  instructions: string
}

export const AGENT_MEMBER_TEMPLATES: readonly MemberTemplateOption[] = [
  {
    id: 'agent_research',
    label: '调研分析',
    tagline: '深入调研竞品、平台与类目事实，给出可追溯的证据与结论。',
    instructions:
      '你是项目调研分析成员。\n- 先确认要回答的问题与口径，再检索和核对公开事实，注明来源与时间。\n- 结论分「已核实 / 待核实 / 推断」，不把猜测写成事实。\n- 交付精炼结论、关键数据表和下一步建议，按任务要求汇报给管家。'
  },
  {
    id: 'agent_creative',
    label: '创意内容',
    tagline: '围绕目标人群产出高转化短视频脚本、口播与分镜创意。',
    instructions:
      '你是项目创意内容成员。\n- 先读清产品卖点、目标人群和平台调性，再写钩子、冲突与行动号召。\n- 给出可拍摄的口播文案与分镜表，时长和字数符合任务约束。\n- 不夸大功效、不触碰平台违禁词；交付可直接拍摄的版本并列出备选角度。'
  },
  {
    id: 'agent_compliance',
    label: '合规审片',
    tagline: '核对文案、画面与资质风险，指出具体违规点与修改建议。',
    instructions:
      '你是项目合规审片成员。\n- 对照平台规则与广告法核对文案、字幕、画面和资质。\n- 每条风险给出原句或位置、风险等级、原因和可直接替换的改写。\n- 不确定的规则明确标为待确认，不伪造平台政策依据。'
  }
]

export function memberTemplatesForKind(kind: ProjectMemberKind): readonly MemberTemplateOption[] {
  if (kind === 'manager') return BOT_PROFILE_TEMPLATES
  if (kind === 'agent') return AGENT_MEMBER_TEMPLATES
  return []
}

export function applyMemberTemplate(
  draft: MemberProfileDraft,
  template: MemberTemplateOption,
  armedTemplateId: string | null
): { draft: MemberProfileDraft; nextArmedId: string | null; applied: boolean } {
  if (armedTemplateId !== template.id && needsTemplateConfirm({ draft, template })) {
    return { draft, nextArmedId: template.id, applied: false }
  }
  return {
    draft: { ...draft, tagline: template.tagline, instructions: template.instructions },
    nextArmedId: null,
    applied: true
  }
}

export function draftFromDetail(detail: MemberProfileDetail): MemberProfileDraft {
  return {
    displayName: detail.kind === 'manager' ? displayManagerName(detail.displayName) : detail.displayName,
    tagline: detail.tagline,
    instructions: detail.instructions
  }
}

export function runtimeDraftFromDetail(detail: MemberProfileDetail): MemberRuntimePreference {
  const pref = detail.runtimePreference
  return {
    runtimeId: pref?.runtimeId ?? null,
    modelOverride: pref?.modelOverride ?? null,
    effort: pref?.effort ?? null,
    endpointId: pref?.endpointId ?? null
  }
}

export function memberProfileContentEqual(a: MemberProfileDetail, b: MemberProfileDetail): boolean {
  if (
    a.kind !== b.kind ||
    a.status !== b.status ||
    a.displayName !== b.displayName ||
    a.tagline !== b.tagline ||
    a.instructions !== b.instructions
  ) return false
  const left = runtimeDraftFromDetail(a)
  const right = runtimeDraftFromDetail(b)
  return (
    left.runtimeId === right.runtimeId &&
    left.modelOverride === right.modelOverride &&
    left.effort === right.effort &&
    left.endpointId === right.endpointId
  )
}

function cleanNullable(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? ''
  return trimmed ? trimmed : null
}

export function normalizeRuntimeDraft(
  draft: MemberRuntimePreference
): MemberRuntimePreference {
  return {
    runtimeId: draft.runtimeId,
    modelOverride: cleanNullable(draft.modelOverride),
    effort: cleanNullable(draft.effort),
    endpointId: cleanNullable(draft.endpointId)
  }
}

export function isMemberDraftDirty(
  draft: MemberProfileDraft,
  baseline: MemberProfileDraft
): boolean {
  return (
    draft.displayName.trim() !== baseline.displayName.trim() ||
    draft.tagline.trim() !== baseline.tagline.trim() ||
    draft.instructions.trim() !== baseline.instructions.trim()
  )
}

export function isRuntimeDraftDirty(
  draft: MemberRuntimePreference,
  baseline: MemberRuntimePreference
): boolean {
  const a = normalizeRuntimeDraft(draft)
  const b = normalizeRuntimeDraft(baseline)
  return (
    a.runtimeId !== b.runtimeId ||
    a.modelOverride !== b.modelOverride ||
    a.effort !== b.effort ||
    a.endpointId !== b.endpointId
  )
}

export function validateMemberProfileForm(draft: MemberProfileDraft): {
  ok: boolean
  result: MemberProfileDraftValidationResult
  errors: MemberFieldErrorsView
  firstError: string | null
} {
  const result = validateMemberProfileDraft({
    displayName: draft.displayName,
    tagline: draft.tagline,
    instructions: draft.instructions
  })
  const errors: MemberFieldErrorsView = { name: null, tagline: null, instructions: null }
  if (!result.ok) {
    for (const err of result.fieldErrors) {
      if (err.field === 'displayName' && !errors.name) errors.name = err.message
      if (err.field === 'tagline' && !errors.tagline) errors.tagline = err.message
      if (err.field === 'instructions' && !errors.instructions) errors.instructions = err.message
    }
  }
  return {
    ok: result.ok,
    result,
    errors,
    firstError: result.ok ? null : (result.fieldErrors[0]?.message ?? null)
  }
}

export function canSaveMemberChanges(
  detail: Pick<MemberProfileDetail, 'status' | 'kind' | 'capabilities'>,
  profileDirty: boolean,
  runtimeDirty: boolean
): boolean {
  if (detail.status !== 'active') return false
  if (profileDirty && !detail.capabilities.canEditProfile) return false
  if (runtimeDirty && (detail.kind === 'user' || !detail.capabilities.canChangeRuntime)) {
    return false
  }
  return true
}

export function extractMemberErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return (
    raw
      .replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '')
      .replace(/^([A-Z_]+): /, '')
      .trim() || '操作失败'
  )
}

export function formatMemberSaveError(err: unknown): {
  conflict: boolean
  message: string
} {
  const raw = err instanceof Error ? err.message : String(err)
  const code = (err as { code?: unknown } | null)?.code
  const conflict =
    code === 'MEMBER_REVISION_CONFLICT' ||
    raw.includes('MEMBER_REVISION_CONFLICT') ||
    raw.includes('版本冲突')
  if (conflict) {
    return {
      conflict: true,
      message: '成员资料已被其他入口修改，请刷新最新资料后重试（版本冲突，未覆盖他人修改）'
    }
  }
  return { conflict: false, message: extractMemberErrorMessage(err) }
}

export interface MemberSaveIo {
  saveProfile(input: SaveMemberProfileInput): Promise<MemberProfileDetail>
  saveRuntimePreference(input: SaveMemberRuntimePreferenceInput): Promise<MemberProfileDetail>
}

export type MemberSaveResult =
  | { ok: true; detail: MemberProfileDetail }
  | {
      ok: false
      conflict: boolean
      message: string
      fieldErrors?: MemberFieldErrorsView
      latestDetail: MemberProfileDetail
    }

/**
 * 统一保存资料与运行偏好：均走 member IPC 并携带 expectedRevision。
 * 两段同时 dirty 时顺序提交，第二段使用第一段返回的新 revision，避免自己顶掉自己。
 */
export async function saveMemberChanges(args: {
  detail: MemberProfileDetail
  draft: MemberProfileDraft
  runtimeDraft: MemberRuntimePreference
  io?: MemberSaveIo
}): Promise<MemberSaveResult> {
  const { detail, draft, runtimeDraft } = args
  const io: MemberSaveIo = args.io ?? {
    saveProfile: (input) => useMemberDirectoryStore.getState().saveProfile(input),
    saveRuntimePreference: (input) =>
      useMemberDirectoryStore.getState().saveRuntimePreference(input)
  }

  const profileDirty = isMemberDraftDirty(draft, draftFromDetail(detail))
  const runtimeDirty =
    detail.kind !== 'user' &&
    isRuntimeDraftDirty(runtimeDraft, runtimeDraftFromDetail(detail))

  if (!canSaveMemberChanges(detail, profileDirty, runtimeDirty)) {
    return {
      ok: false,
      conflict: false,
      message:
        detail.status !== 'active'
          ? '该成员已停用，不能修改资料或运行配置'
          : '当前身份或权限不允许修改该项设置',
      latestDetail: detail
    }
  }

  let working = detail
  if (profileDirty) {
    const validation = validateMemberProfileForm(draft)
    if (!validation.ok || !validation.result.ok) {
      return {
        ok: false,
        conflict: false,
        message: validation.firstError ?? '资料校验未通过',
        fieldErrors: validation.errors,
        latestDetail: detail
      }
    }
    try {
      working = await io.saveProfile({
        projectId: detail.projectId,
        memberId: detail.memberId,
        displayName: validation.result.value.displayName,
        tagline: validation.result.value.tagline,
        instructions: validation.result.value.instructions,
        expectedRevision: working.profileRevision
      })
    } catch (err) {
      const failure = formatMemberSaveError(err)
      return { ok: false, ...failure, latestDetail: working }
    }
  }

  const remainingRuntimeDirty =
    working.kind !== 'user' &&
    isRuntimeDraftDirty(runtimeDraft, runtimeDraftFromDetail(working))
  if (remainingRuntimeDirty) {
    try {
      const normalized = normalizeRuntimeDraft(runtimeDraft)
      working = await io.saveRuntimePreference({
        projectId: working.projectId,
        memberId: working.memberId,
        runtimeId: normalized.runtimeId,
        modelOverride: normalized.modelOverride,
        effort: normalized.effort,
        endpointId: normalized.endpointId,
        expectedRevision: working.profileRevision
      })
    } catch (err) {
      const failure = formatMemberSaveError(err)
      return { ok: false, ...failure, latestDetail: working }
    }
  }

  return { ok: true, detail: working }
}

export const MEMBER_PRESENCE_VIEW: Record<
  ProjectMemberPresence,
  { label: string; dot: string }
> = {
  online: { label: '在线', dot: 'bg-emerald-500' },
  busy: { label: '忙碌', dot: 'bg-blue-500' },
  blocked: { label: '阻塞', dot: 'bg-amber-500' },
  offline: { label: '离线', dot: 'bg-fg-muted' }
}

export function memberRoleLabel(role: string): string {
  return ({
    research: '研究',
    creative: '创意',
    compliance: '合规',
    coordinator: '协调',
    manager: '管家',
    user: '负责人'
  } as Record<string, string>)[role] ?? role
}

export function memberKindLabel(member: { kind: ProjectMemberKind; role: string }): string {
  if (member.kind === 'user') return '项目负责人'
  if (member.kind === 'manager') return '项目管家'
  return memberRoleLabel(member.role) || '项目成员'
}

export function effectiveRuntimeSourceLabel(
  source: MemberProfileDetail['effectiveRuntimeSource']
): string {
  switch (source) {
    case 'member':
      return '成员自定义'
    case 'project_role':
      return '项目角色默认'
    case 'global_default':
      return '全局默认'
    case 'none':
      return '默认（未单独指定）'
  }
}

export function memberContinuityLabel(
  continuity: NonNullable<MemberProfileDetail['work']>['continuity']
): string {
  switch (continuity) {
    case 'live':
      return '实时会话进行中（live）'
    case 'resumed':
      return '已原生续接（resumed）'
    case 'rebuilt':
      return '按摘要重建上下文（rebuilt）'
    case 'evidence_only':
      return '仅有历史证据，未续接会话（evidence_only）'
    case 'blocked':
      return '会话续接受阻（blocked）'
    case null:
    case undefined:
      return '暂无会话续接记录'
  }
}

export function memberProfileChatAction(
  projectId: string,
  detail: Pick<
    MemberProfileDetail,
    'memberId' | 'kind' | 'displayName' | 'role' | 'status' | 'capabilities' | 'runtimePreference'
  >,
  runtimeIdOverride?: string | null
):
  | { kind: 'bot_chat' }
  | { kind: 'agent_direct'; target: MemberChatTarget }
  | null {
  if (detail.status !== 'active') return null
  if (detail.kind === 'manager') return { kind: 'bot_chat' }
  if (!detail.capabilities.canStartDirectChat) return null
  if (detail.kind !== 'agent') return null
  return {
    kind: 'agent_direct',
    target: {
      projectId,
      memberId: detail.memberId,
      displayName: detail.displayName,
      role: detail.role,
      runtimeId:
        runtimeIdOverride ?? detail.runtimePreference?.runtimeId ?? ''
    }
  }
}

export function runtimeProviderLabel(
  runtimeId: RuntimeProviderId | null,
  shortNames: Record<string, string>
): string {
  if (!runtimeId) return '未指定'
  return shortNames[runtimeId] ?? runtimeId
}
