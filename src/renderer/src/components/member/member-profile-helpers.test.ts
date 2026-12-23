import { describe, expect, it, vi } from 'vitest'
import type {
  MemberProfileDetail,
  SaveMemberProfileInput,
  SaveMemberRuntimePreferenceInput
} from '@shared/member-contracts'
import {
  AGENT_MEMBER_TEMPLATES,
  applyMemberTemplate,
  canSaveMemberChanges,
  draftFromDetail,
  formatMemberSaveError,
  isMemberDraftDirty,
  isRuntimeDraftDirty,
  memberContinuityLabel,
  memberProfileChatAction,
  memberProfileContentEqual,
  memberTemplatesForKind,
  runtimeDraftFromDetail,
  saveMemberChanges,
  validateMemberProfileForm
} from './member-profile-helpers'
import { BOT_PROFILE_TEMPLATES } from '@shared/bot-profile'

function caps(overrides: Partial<MemberProfileDetail['capabilities']> = {}) {
  return {
    canViewProfile: true,
    canEditProfile: true,
    canEditInstructions: true,
    canChangeRuntime: true,
    canStartDirectChat: true,
    canAssignTasks: true,
    canDeactivate: true,
    canManageAgents: false,
    canApprovePlans: false,
    ...overrides
  }
}

function detail(overrides: Partial<MemberProfileDetail> = {}): MemberProfileDetail {
  return {
    memberId: 'm1',
    projectId: 'p1',
    kind: 'agent',
    displayName: '小探',
    role: 'research',
    status: 'active',
    presence: 'online',
    shortId: 'ab12',
    tagline: '调研',
    mentionLabel: '小探',
    capabilities: caps(),
    instructions: '先查事实',
    runtimePreference: {
      runtimeId: 'cli_codex',
      modelOverride: 'gpt-5',
      effort: 'high',
      endpointId: null
    },
    effectiveRuntimeSource: 'member',
    work: { currentTaskIds: ['t1'], recentArtifactRefs: [], continuity: null },
    profileRevision: 5,
    ...overrides
  }
}

describe('MemberProfileFields 共享校验与草稿', () => {
  it('与后端共用 validateMemberProfileDraft：80/120/4000 上限、换行与控制字符', () => {
    expect(validateMemberProfileForm({ displayName: '', tagline: '', instructions: '' }).firstError).toBe('名字不能为空')
    expect(
      validateMemberProfileForm({ displayName: 'a'.repeat(81), tagline: '', instructions: '' }).errors.name
    ).toBeTruthy()
    expect(
      validateMemberProfileForm({ displayName: '好', tagline: 'x'.repeat(121), instructions: '' }).errors.tagline
    ).toBeTruthy()
    expect(
      validateMemberProfileForm({ displayName: '换\n行', tagline: '', instructions: '' }).errors.name
    ).toBeTruthy()
    // emoji 按码点计数（4000 个 emoji 不超限，4001 个超限）
    const okEmoji = validateMemberProfileForm({
      displayName: '好',
      tagline: '',
      instructions: '😀'.repeat(4000)
    })
    expect(okEmoji.ok).toBe(true)
    expect(
      validateMemberProfileForm({ displayName: '好', tagline: '', instructions: '😀'.repeat(4001) }).ok
    ).toBe(false)
  })

  it('dirty 判断忽略首尾空白等价，Runtime 空串与 null 等价', () => {
    const d = detail()
    const baseDraft = draftFromDetail(d)
    expect(isMemberDraftDirty({ ...baseDraft, displayName: ` ${baseDraft.displayName} ` }, baseDraft)).toBe(false)
    expect(isMemberDraftDirty({ ...baseDraft, tagline: '新定位' }, baseDraft)).toBe(true)
    const rt = runtimeDraftFromDetail(d)
    expect(isRuntimeDraftDirty({ ...rt, modelOverride: ' ' }, { ...rt, modelOverride: null })).toBe(false)
  })

  it('模板按身份分发、覆盖前需二次确认，且模板内容全部通过共享校验', () => {
    expect(memberTemplatesForKind('manager')).toBe(BOT_PROFILE_TEMPLATES)
    expect(memberTemplatesForKind('agent')).toBe(AGENT_MEMBER_TEMPLATES)
    expect(memberTemplatesForKind('user')).toHaveLength(0)
    for (const t of [...BOT_PROFILE_TEMPLATES, ...AGENT_MEMBER_TEMPLATES]) {
      expect(validateMemberProfileForm({ displayName: '测试', tagline: t.tagline, instructions: t.instructions }).ok).toBe(true)
    }

    const nonEmpty = { displayName: '小探', tagline: '已有定位', instructions: '已有说明' }
    const first = applyMemberTemplate(nonEmpty, AGENT_MEMBER_TEMPLATES[0]!, null)
    expect(first.applied).toBe(false)
    expect(first.draft).toEqual(nonEmpty)
    const second = applyMemberTemplate(first.draft, AGENT_MEMBER_TEMPLATES[0]!, first.nextArmedId)
    expect(second.applied).toBe(true)
    expect(second.draft.tagline).toBe(AGENT_MEMBER_TEMPLATES[0]!.tagline)
    expect(second.draft.instructions).toBe(AGENT_MEMBER_TEMPLATES[0]!.instructions)
  })
})

describe('统一保存状态机与 expectedRevision', () => {
  it('仅资料变更只调 saveProfile 并携带当前 profileRevision', async () => {
    const d = detail({ profileRevision: 5 })
    const saveProfile = vi.fn(async (input: SaveMemberProfileInput) => {
      expect(input.expectedRevision).toBe(5)
      return { ...d, displayName: '新名字', profileRevision: 6 }
    })
    const saveRuntimePreference = vi.fn()
    const result = await saveMemberChanges({
      detail: d,
      draft: { ...draftFromDetail(d), displayName: '新名字' },
      runtimeDraft: runtimeDraftFromDetail(d),
      io: { saveProfile, saveRuntimePreference }
    })
    expect(result.ok).toBe(true)
    expect(saveProfile).toHaveBeenCalledTimes(1)
    expect(saveRuntimePreference).not.toHaveBeenCalled()
  })

  it('资料 + Runtime 同时变更时顺序提交，第二段使用第一段返回的新 revision', async () => {
    const d = detail({ profileRevision: 10 })
    const afterProfile = { ...d, displayName: '新名', profileRevision: 11 }
    const afterRuntime: MemberProfileDetail = {
      ...afterProfile,
      runtimePreference: { runtimeId: 'cli_dsh', modelOverride: 'm2', effort: 'low', endpointId: 'ep-1' },
      profileRevision: 12
    }
    const calls: string[] = []
    const saveProfile = vi.fn(async (input: SaveMemberProfileInput) => {
      calls.push(`profile:${input.expectedRevision}`)
      return afterProfile
    })
    const saveRuntimePreference = vi.fn(async (input: SaveMemberRuntimePreferenceInput) => {
      calls.push(`runtime:${input.expectedRevision}`)
      expect(input.endpointId).toBe('ep-1')
      return afterRuntime
    })
    const result = await saveMemberChanges({
      detail: d,
      draft: { ...draftFromDetail(d), displayName: '新名' },
      runtimeDraft: { runtimeId: 'cli_dsh', modelOverride: 'm2', effort: 'low', endpointId: 'ep-1' },
      io: { saveProfile, saveRuntimePreference }
    })
    expect(calls).toEqual(['profile:10', 'runtime:11'])
    expect(result.ok && result.detail.profileRevision).toBe(12)
  })

  it('仅 Runtime 变更跳过 saveProfile，恢复默认传 runtimeId: null', async () => {
    const d = detail({ profileRevision: 2 })
    const saveProfile = vi.fn()
    const saveRuntimePreference = vi.fn(async (input: SaveMemberRuntimePreferenceInput) => {
      expect(input.runtimeId).toBeNull()
      expect(input.expectedRevision).toBe(2)
      return { ...d, profileRevision: 3, runtimePreference: null, effectiveRuntimeSource: 'global_default' as const }
    })
    const result = await saveMemberChanges({
      detail: d,
      draft: draftFromDetail(d),
      runtimeDraft: { runtimeId: null, modelOverride: null, effort: null, endpointId: null },
      io: { saveProfile, saveRuntimePreference }
    })
    expect(result.ok).toBe(true)
    expect(saveProfile).not.toHaveBeenCalled()
  })

  it('停用成员或 user / 权限不足时不发 IPC', async () => {
    const inactive = detail({ status: 'inactive' })
    expect(canSaveMemberChanges(inactive, true, false)).toBe(false)
    const user = detail({ kind: 'user', capabilities: caps({ canEditProfile: false, canChangeRuntime: false }) })
    expect(canSaveMemberChanges(user, false, true)).toBe(false)
    const saveProfile = vi.fn()
    const result = await saveMemberChanges({
      detail: inactive,
      draft: { ...draftFromDetail(inactive), displayName: '改名' },
      runtimeDraft: runtimeDraftFromDetail(inactive),
      io: { saveProfile, saveRuntimePreference: vi.fn() }
    })
    expect(result.ok).toBe(false)
    expect(saveProfile).not.toHaveBeenCalled()
  })
})

describe('D5D 权限/停用规则、私聊动作与连续性文案', () => {
  it('识别 Electron 包装后的版本冲突错误', () => {
    const err = new Error(
      "Error invoking remote method 'ade:member:saveProfile': Error: MEMBER_REVISION_CONFLICT: 成员资料已被其他入口修改"
    )
    expect(formatMemberSaveError(err)).toMatchObject({ conflict: true })
    expect(formatMemberSaveError(new Error('普通网络错误'))).toMatchObject({
      conflict: false,
      message: '普通网络错误'
    })
  })

  it('Manager 回到项目聊天、Agent 恢复 direct 私聊、停用/负责人无发消息入口', () => {
    const mgr = detail({ kind: 'manager', capabilities: caps({ canDeactivate: false, canStartDirectChat: false }) })
    expect(memberProfileChatAction('p1', mgr)).toEqual({ kind: 'bot_chat' })
    const agent = detail({ kind: 'agent' })
    expect(memberProfileChatAction('p1', agent)).toEqual({
      kind: 'agent_direct',
      target: {
        projectId: 'p1',
        memberId: 'm1',
        displayName: '小探',
        role: 'research',
        runtimeId: 'cli_codex'
      }
    })
    expect(memberProfileChatAction('p1', { ...agent, status: 'inactive' })).toBeNull()
    expect(memberProfileChatAction('p1', detail({ kind: 'user' }))).toBeNull()
    expect(
      memberProfileChatAction('p1', detail({ capabilities: caps({ canStartDirectChat: false }) }))
    ).toBeNull()
  })

  it('同版本但全局引擎变化仍被识别为内容变化，非编辑字段变化不触发刷新', () => {
    const before = detail({ profileRevision: 3 })
    expect(memberProfileContentEqual(before, { ...before })).toBe(true)
    expect(memberProfileContentEqual(before, { ...before, presence: 'busy' })).toBe(true)
    expect(memberProfileContentEqual(before, {
      ...before,
      runtimePreference: { ...before.runtimePreference!, runtimeId: 'cli_dsh', modelOverride: null }
    })).toBe(false)
    expect(memberProfileContentEqual(before, { ...before, tagline: '新的定位' })).toBe(false)
  })

  it('会话连续性诚实展示：null / evidence_only 绝不伪装成已续接', () => {
    expect(memberContinuityLabel(null)).toBe('暂无会话续接记录')
    expect(memberContinuityLabel('evidence_only')).toContain('未续接')
    expect(memberContinuityLabel('rebuilt')).toContain('重建')
    expect(memberContinuityLabel('resumed')).toContain('resumed')
  })
})
