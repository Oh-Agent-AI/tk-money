import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IPC_CHANNELS } from '../../shared/ipc'
import { MEMBER_PROFILE_LIMITS } from '../../shared/member-contracts'
import { DEFAULT_BOT_INSTRUCTIONS } from '../../shared/bot-profile'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, listTeamMembers, sendTeamMessage } from '../db/team-collaboration'
import {
  editProjectGroup,
  inviteTeamMember,
  listTeamMemberDirectory,
  memberInstructions,
  readProjectGroup
} from '../db/team-member-lifecycle'
import { getMemberAuthorizedTaskIds } from '../db/team-deliveries'
import {
  MemberProfileError,
  createMemberProfileRepository,
  getMemberPromptIdentity
} from '../members/member-profile-repository'
import { createUtilityRuntime } from '../index'
import { seedPassedMemberDeliveryTest } from './helpers/member-delivery-fixtures'

const tempDirs: string[] = []
const cleanups: Array<() => void> = []
let prevDisableAutoDelivery: string | undefined

beforeEach(() => {
  prevDisableAutoDelivery = process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY
  process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY = '1'
})

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { fn() } catch { /* ignore */ }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
  if (prevDisableAutoDelivery === undefined) delete process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY
  else process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY = prevDisableAutoDelivery
})

function makeStore(): { store: AdeStore; projectId: string } {
  const dir = mkdtempSync(join(tmpdir(), 'd5e-b2-member-'))
  tempDirs.push(dir)
  const store = new AdeStore(join(dir, 'store.sqlite'))
  cleanups.push(() => { try { store.close() } catch { /* ignore */ } })
  const projectId = store.createProject({ name: 'Batch2 成员项目', category: '玩具' }).id
  seedPassedMemberDeliveryTest(store, 'cli_codex')
  seedPassedMemberDeliveryTest(store, 'cli_dsh')
  ensureDefaultTeam(store, projectId)
  return { store, projectId }
}

function inviteAgent(store: AdeStore, projectId: string, displayName: string, extra: Record<string, unknown> = {}): string {
  return inviteTeamMember(store, {
    projectId,
    displayName,
    role: 'research',
    responsibility: '行业与竞品调研',
    systemPrompt: '先列事实再给结论。',
    runtimeId: 'cli_codex',
    ...extra
  }).memberId
}

describe('Batch2 · 统一成员投影与公共目录', () => {
  it('memberId 主键、统一 mentionLabel 与 capabilities；公共摘要不含 instructions', () => {
    const { store, projectId } = makeStore()
    const agentId = inviteAgent(store, projectId, '市场研究员')
    const repo = createMemberProfileRepository(store)

    const summaries = repo.listSummaries(projectId)
    expect(summaries.length).toBeGreaterThanOrEqual(3)
    for (const s of summaries) {
      expect(s.memberId).toBeTruthy()
      expect('id' in s).toBe(false)
      expect('instructions' in s).toBe(false)
      expect('systemPrompt' in s).toBe(false)
      expect(s.shortId).toBeTruthy()
      expect(s.mentionLabel).toContain(s.displayName)
      expect(s.mentionLabel).toContain(`#${s.shortId}`)
      expect(s.capabilities).toMatchObject({ canViewProfile: true })
    }

    const userSummary = summaries.find((s) => s.kind === 'user')!
    const managerSummary = summaries.find((s) => s.kind === 'manager')!
    const agentSummary = summaries.find((s) => s.memberId === agentId)!
    expect(userSummary.capabilities.canDeactivate).toBe(false)
    expect(managerSummary.capabilities.canDeactivate).toBe(false)
    expect(agentSummary.capabilities).toMatchObject({
      canEditProfile: true,
      canEditInstructions: true,
      canChangeRuntime: true,
      canStartDirectChat: true,
      canAssignTasks: true,
      canDeactivate: true
    })
    expect(agentSummary.tagline).toBe('行业与竞品调研')
    expect(managerSummary.displayName).toBe('项目管家')
    expect(store.getBotProfile(projectId).name).toBe('项目 Bot')
    expect(managerSummary.tagline).toBe(store.getBotProfile(projectId).tagline)
    expect(managerSummary.mentionLabel).toContain(managerSummary.displayName)
    expect(managerSummary.mentionLabel).toContain(managerSummary.tagline)

    // 既有 MCP / @ 目录保持不含 instructions
    expect(JSON.stringify(listTeamMemberDirectory(store, projectId))).not.toContain('先列事实再给结论')
  })

  it('停用成员 capabilities 关闭编辑/私聊/指派/停用，saveProfile/saveRuntimePreference 均拒绝', () => {
    const { store, projectId } = makeStore()
    const agentId = inviteAgent(store, projectId, '待停用成员')
    store.db.prepare("UPDATE team_members SET status = 'inactive' WHERE id = ?").run(agentId)
    const repo = createMemberProfileRepository(store)

    const summary = repo.listSummaries(projectId).find((s) => s.memberId === agentId)!
    expect(summary.status).toBe('inactive')
    expect(summary.capabilities).toMatchObject({
      canViewProfile: true,
      canEditProfile: false,
      canEditInstructions: false,
      canChangeRuntime: false,
      canStartDirectChat: false,
      canAssignTasks: false,
      canDeactivate: false
    })

    const detail = repo.getDetail(projectId, agentId)!
    expect(() => repo.saveProfile({
      projectId,
      memberId: agentId,
      displayName: '新名字',
      tagline: detail.tagline,
      instructions: detail.instructions,
      expectedRevision: detail.profileRevision
    })).toThrowError(expect.objectContaining({ code: 'MEMBER_INACTIVE' }))

    expect(() => repo.saveRuntimePreference({
      projectId,
      memberId: agentId,
      runtimeId: 'cli_dsh',
      modelOverride: null,
      effort: null
    })).toThrowError(expect.objectContaining({ code: 'MEMBER_INACTIVE' }))
  })

  it('跨项目成员访问拒绝，不泄露其他项目资料', () => {
    const { store, projectId } = makeStore()
    const otherProject = store.createProject({ name: '另一个项目', category: '美妆' }).id
    const otherAgent = inviteAgent(store, otherProject, '外部成员')
    const repo = createMemberProfileRepository(store)
    expect(repo.getDetail(projectId, otherAgent)).toBeNull()
    expect(repo.getDetail(otherProject, otherAgent)?.memberId).toBe(otherAgent)
  })
})

describe('Batch2 · Manager 与 Agent 统一资料往返与同源读取', () => {
  it('Manager saveProfile 同步 bot_profiles / team_members / mentionLabel / 群投影 / Prompt 身份', () => {
    const { store, projectId } = makeStore()
    const repo = createMemberProfileRepository(store)
    const before = repo.getDetail(projectId, ensureDefaultTeam(store, projectId).manager.id)!
    expect(before.instructions).toBe(DEFAULT_BOT_INSTRUCTIONS)

    const multiline = '第一行：先核对预算。\n第二行：保留  emoji 🚀 与缩进。\n\n第四段：收尾。'
    const saved = repo.saveProfile({
      projectId,
      memberId: before.memberId,
      displayName: '  航海管家  ',
      tagline: '  统筹增长与风控  ',
      instructions: multiline,
      expectedRevision: before.profileRevision
    })

    expect(saved.displayName).toBe('航海管家')
    expect(saved.tagline).toBe('统筹增长与风控')
    expect(saved.instructions).toBe(multiline.trim())
    expect(saved.profileRevision).toBe(before.profileRevision + 1)
    expect(saved.mentionLabel).toContain('航海管家')
    expect(saved.mentionLabel).toContain('统筹增长与风控')

    expect(store.getBotProfile(projectId)).toMatchObject({
      name: '航海管家',
      tagline: '统筹增长与风控',
      instructions: multiline.trim()
    })
    const managerRow = listTeamMembers(store, projectId).find((m) => m.kind === 'manager')!
    expect(managerRow.displayName).toBe('航海管家')
    expect(repo.listSummaries(projectId).find((m) => m.kind === 'manager')?.displayName).toBe('航海管家')

    const groupMember = readProjectGroup(store, projectId).members.find((m) => m.kind === 'manager')!
    expect(groupMember.displayName).toBe('航海管家')
    expect(groupMember.responsibility).toBe('统筹增长与风控')
    expect(groupMember.mentionLabel).toBe(saved.mentionLabel)

    const identity = getMemberPromptIdentity(store, projectId, before.memberId)
    expect(identity).toEqual({
      memberId: before.memberId,
      kind: 'manager',
      displayName: '航海管家',
      tagline: '统筹增长与风控',
      instructions: multiline.trim()
    })

    // 反向：旧管家配置入口修改后，群成员与 mentionLabel 立即一致
    store.updateBotProfile({ projectId, name: '旧入口管家', tagline: '旧入口定位', instructions: '旧入口指令' })
    const fromOldPath = repo.getDetail(projectId, before.memberId)!
    expect(fromOldPath.displayName).toBe('旧入口管家')
    expect(fromOldPath.tagline).toBe('旧入口定位')
    expect(fromOldPath.instructions).toBe('旧入口指令')
    expect(fromOldPath.mentionLabel).toContain('旧入口管家')
    expect(readProjectGroup(store, projectId).members.find((m) => m.kind === 'manager')?.displayName).toBe('旧入口管家')
  })

  it('Agent saveProfile 往返后 memberInstructions 与 getMemberPromptIdentity 同源，授权任务集合不变', () => {
    const { store, projectId } = makeStore()
    const agentId = inviteAgent(store, projectId, '原研究员')
    store.createTask({ projectId, title: '授权任务', agentRole: 'research', assignee: agentId })
    const before = createMemberProfileRepository(store).getDetail(projectId, agentId)!
    const authorizedBefore = [...getMemberAuthorizedTaskIds(store, projectId, agentId)].sort()

    const repo = createMemberProfileRepository(store)
    const saved = repo.saveProfile({
      projectId,
      memberId: agentId,
      displayName: '高级研究员',
      tagline: '深度竞品拆解',
      instructions: '先查数据源。\n再交叉验证。',
      expectedRevision: before.profileRevision
    })
    expect(saved.displayName).toBe('高级研究员')
    expect(saved.tagline).toBe('深度竞品拆解')
    expect(saved.instructions).toBe('先查数据源。\n再交叉验证。')
    expect(saved.mentionLabel).toContain('高级研究员')
    expect(saved.mentionLabel).toContain('深度竞品拆解')

    const identity = getMemberPromptIdentity(store, projectId, agentId)
    expect(identity.displayName).toBe('高级研究员')
    expect(identity.tagline).toBe('深度竞品拆解')
    expect(identity.instructions).toBe('先查数据源。\n再交叉验证。')
    expect(memberInstructions(store, projectId, agentId)).toContain('先查数据源。\n再交叉验证。')
    expect(memberInstructions(store, projectId, agentId)).toContain('高级研究员')
    const authorizedAfter = [...getMemberAuthorizedTaskIds(store, projectId, agentId)].sort()
    expect(authorizedAfter).toEqual(authorizedBefore)
  })

  it('Manager 与 Agent 共用同一套码点长度、trim 与控制字符校验并返回结构化字段错误', () => {
    const { store, projectId } = makeStore()
    const agentId = inviteAgent(store, projectId, '校验成员')
    const managerId = ensureDefaultTeam(store, projectId).manager.id
    const repo = createMemberProfileRepository(store)

    const invalidCases = [
      { displayName: '   ', tagline: 'ok', instructions: '' },
      { displayName: '两行\n名字', tagline: 'ok', instructions: '' },
      { displayName: '正常名', tagline: '坏\u0007控制符', instructions: '' },
      { displayName: '😀'.repeat(MEMBER_PROFILE_LIMITS.displayName + 1), tagline: '', instructions: '' },
      { displayName: '正常名', tagline: '长'.repeat(MEMBER_PROFILE_LIMITS.tagline + 1), instructions: '' },
      { displayName: '正常名', tagline: '', instructions: '🚀'.repeat(MEMBER_PROFILE_LIMITS.instructions + 1) }
    ]

    for (const memberId of [managerId, agentId]) {
      const current = repo.getDetail(projectId, memberId)!
      for (const c of invalidCases) {
        let caught: unknown
        try {
          repo.saveProfile({ projectId, memberId, ...c, expectedRevision: current.profileRevision })
        } catch (error) {
          caught = error
        }
        expect(caught).toBeInstanceOf(MemberProfileError)
        const err = caught as MemberProfileError
        expect(err.code).toBe('MEMBER_PROFILE_INVALID')
        expect(err.fieldErrors.length).toBeGreaterThan(0)
        // 失败不落库、版本不前进
        expect(repo.getDetail(projectId, memberId)!.profileRevision).toBe(current.profileRevision)
      }
    }

    // 码点上限边界通过（emoji 按码点计而非 UTF-16 code unit）
    const agentCurrent = repo.getDetail(projectId, agentId)!
    const exactBoundary = '😀'.repeat(MEMBER_PROFILE_LIMITS.displayName)
    const boundarySaved = repo.saveProfile({
      projectId,
      memberId: agentId,
      displayName: exactBoundary,
      tagline: '',
      instructions: '',
      expectedRevision: agentCurrent.profileRevision
    })
    expect(boundarySaved.displayName).toBe(exactBoundary)
  })

  it('user 成员不可通过统一资料接口改资料', () => {
    const { store, projectId } = makeStore()
    const userId = ensureDefaultTeam(store, projectId).user.id
    const repo = createMemberProfileRepository(store)
    const current = repo.getDetail(projectId, userId)!
    expect(current.capabilities.canEditProfile).toBe(false)
    expect(() => repo.saveProfile({
      projectId, memberId: userId, displayName: '伪造CEO', tagline: '', instructions: '', expectedRevision: current.profileRevision
    })).toThrowError(expect.objectContaining({ code: 'MEMBER_CAPABILITY_DENIED' }))
  })
})

describe('Batch2 · U15 expectedRevision 乐观锁', () => {
  it('两个入口并发编辑同一资料：旧 expectedRevision 被拒绝且不覆盖新值', () => {
    const { store, projectId } = makeStore()
    const agentId = inviteAgent(store, projectId, '并发成员')
    const repoA = createMemberProfileRepository(store)
    const repoB = createMemberProfileRepository(store)

    const viewA = repoA.getDetail(projectId, agentId)!
    const viewB = repoB.getDetail(projectId, agentId)!
    expect(viewA.profileRevision).toBe(viewB.profileRevision)

    const first = repoA.saveProfile({
      projectId, memberId: agentId, displayName: 'A 的名字', tagline: 'A 的定位', instructions: 'A 的指令',
      expectedRevision: viewA.profileRevision
    })
    expect(first.profileRevision).toBe(viewA.profileRevision + 1)

    let conflict: unknown
    try {
      repoB.saveProfile({
        projectId, memberId: agentId, displayName: 'B 的过期名字', tagline: 'B 的定位', instructions: 'B 的指令',
        expectedRevision: viewB.profileRevision
      })
    } catch (error) {
      conflict = error
    }
    expect(conflict).toBeInstanceOf(MemberProfileError)
    expect((conflict as MemberProfileError).code).toBe('MEMBER_REVISION_CONFLICT')
    expect((conflict as MemberProfileError).message).toMatch(/刷新|冲突|过期/)
    expect((conflict as MemberProfileError).actualRevision).toBe(first.profileRevision)
    expect(repoB.getDetail(projectId, agentId)).toMatchObject({
      displayName: 'A 的名字', tagline: 'A 的定位', instructions: 'A 的指令', profileRevision: first.profileRevision
    })

    // 运行偏好同样受 expectedRevision 保护
    const prefSaved = repoB.saveRuntimePreference({
      projectId, memberId: agentId, runtimeId: 'cli_dsh', modelOverride: 'model-x', effort: 'high', endpointId: null,
      expectedRevision: first.profileRevision
    })
    expect(prefSaved.profileRevision).toBe(first.profileRevision + 1)
    expect(() => repoA.saveProfile({
      projectId, memberId: agentId, displayName: 'A 再次覆盖', tagline: '', instructions: '', expectedRevision: first.profileRevision
    })).toThrowError(expect.objectContaining({ code: 'MEMBER_REVISION_CONFLICT' }))

    // 旧路径写入同样推进版本，统一入口旧草稿不会静默覆盖
    const freshBeforeLegacy = repoA.getDetail(projectId, agentId)!
    editLegacyGroupProfile(store, projectId, agentId)
    expect(repoA.getDetail(projectId, agentId)!.profileRevision).toBeGreaterThan(freshBeforeLegacy.profileRevision)
  })
})

function editLegacyGroupProfile(store: AdeStore, projectId: string, memberId: string): void {
  editProjectGroup(store, {
    kind: 'agent', projectId, memberId, displayName: '旧群设置改名', responsibility: '旧定位', systemPrompt: '旧提示'
  })
}

describe('Batch2 · saveRuntimePreference 与 Manager coordinator 同源', () => {
  it('Manager 运行偏好与 project_runtime_bindings(coordinator) 同源读写', () => {
    const { store, projectId } = makeStore()
    const repo = createMemberProfileRepository(store)
    const managerId = ensureDefaultTeam(store, projectId).manager.id

    const beforeRuntime = repo.getDetail(projectId, managerId)!
    const saved = repo.saveRuntimePreference({
      projectId, memberId: managerId, runtimeId: 'cli_codex', modelOverride: 'gpt-test-1', effort: 'high', endpointId: null,
      expectedRevision: beforeRuntime.profileRevision
    })
    expect(saved.runtimePreference).toMatchObject({ runtimeId: 'cli_codex', modelOverride: 'gpt-test-1', effort: 'high' })
    expect(saved.effectiveRuntimeSource).toBe('project_role')
    expect(store.getRuntimeBinding('coordinator', projectId)).toMatchObject({
      runtimeId: 'cli_codex', modelOverride: 'gpt-test-1', effort: 'high', scope: 'project'
    })

    // 反向：旧 coordinator 设置入口修改后，Manager 成员详情同步读到
    store.setRuntimeBinding({ projectId, agentRole: 'coordinator', runtimeId: 'cli_dsh', modelOverride: 'm2', effort: 'medium' })
    const synced = repo.getDetail(projectId, managerId)!
    expect(synced.runtimePreference).toMatchObject({ runtimeId: 'cli_dsh', modelOverride: 'm2', effort: 'medium' })

    // 恢复默认：清除项目 coordinator 覆盖
    const cleared = repo.saveRuntimePreference({
      projectId, memberId: managerId, runtimeId: null, modelOverride: null, effort: null, endpointId: null,
      expectedRevision: synced.profileRevision
    })
    expect(store.getRuntimeBinding('coordinator', projectId).scope).not.toBe('project')
    expect(cleared.runtimePreference?.runtimeId ?? null).toBeNull()
  })

  it('Agent 运行偏好保存 runtimeId/modelOverride/effort/endpointId，非法 runtimeId 拒绝', () => {
    const { store, projectId } = makeStore()
    const agentId = inviteAgent(store, projectId, '运行偏好成员')
    const repo = createMemberProfileRepository(store)
    const detail = repo.getDetail(projectId, agentId)!

    const saved = repo.saveRuntimePreference({
      projectId, memberId: agentId, runtimeId: 'cli_dsh', modelOverride: ' custom-model ', effort: 'low', endpointId: 'ep-1',
      expectedRevision: detail.profileRevision
    })
    expect(saved.runtimePreference).toEqual({
      runtimeId: 'cli_dsh', modelOverride: 'custom-model', effort: 'low', endpointId: 'ep-1'
    })
    expect(saved.effectiveRuntimeSource).toBe('member')

    expect(() => repo.saveRuntimePreference({
      projectId, memberId: agentId, runtimeId: 'not-a-runtime' as never, modelOverride: null, effort: null
    })).toThrowError(expect.objectContaining({ code: 'MEMBER_RUNTIME_INVALID' }))
  })
})

describe('Batch2 · 统一成员 IPC 链路', () => {
  it('member.getDetail/list/saveProfile/saveRuntimePreference 与 team.messageMemberReceipts 经 utility IPC 可用且冲突可读', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'd5e-b2-ipc-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'ipc.sqlite')
    const seed = new AdeStore(dbPath)
    const projectId = seed.createProject({ name: 'IPC 成员项目', category: '玩具' }).id
    seedPassedMemberDeliveryTest(seed, 'cli_dsh')
    const agentId = inviteAgent(seed, projectId, 'IPC 成员')
    seed.close()

    const util = createUtilityRuntime({ dbPath, dataDir: join(dir, 'data'), skillsDir: join(process.cwd(), 'skills') })
    cleanups.push(() => { try { util.store.close() } catch { /* ignore */ } })

    const listRes = await util.handleRequest({
      id: 'm1', method: IPC_CHANNELS.MEMBER_PROFILE_LIST, params: { projectId }
    })
    expect(listRes.ok).toBe(true)
    const summaries = listRes.result as Array<Record<string, unknown>>
    expect(summaries.length).toBeGreaterThanOrEqual(3)
    expect(summaries.every((s) => !('instructions' in s) && typeof s.memberId === 'string')).toBe(true)

    const detailRes = await util.handleRequest({
      id: 'm2', method: IPC_CHANNELS.MEMBER_PROFILE_GET, params: { projectId, memberId: agentId }
    })
    expect(detailRes.ok).toBe(true)
    const detail = detailRes.result as { profileRevision: number; instructions: string }
    expect(detail.instructions).toBe('先列事实再给结论。')

    const saveRes = await util.handleRequest({
      id: 'm3',
      method: IPC_CHANNELS.MEMBER_PROFILE_SAVE,
      params: {
        projectId, memberId: agentId, displayName: 'IPC 新名', tagline: 'IPC 定位', instructions: 'IPC 指令',
        expectedRevision: detail.profileRevision
      }
    })
    expect(saveRes.ok).toBe(true)
    expect(saveRes.result).toMatchObject({ displayName: 'IPC 新名', profileRevision: detail.profileRevision + 1 })

    const conflictRes = await util.handleRequest({
      id: 'm4',
      method: IPC_CHANNELS.MEMBER_PROFILE_SAVE,
      params: {
        projectId, memberId: agentId, displayName: '过期名', tagline: '', instructions: '', expectedRevision: detail.profileRevision
      }
    })
    expect(conflictRes.ok).toBe(false)
    expect(conflictRes.error).toContain('MEMBER_REVISION_CONFLICT')

    const prefRes = await util.handleRequest({
      id: 'm5',
      method: IPC_CHANNELS.MEMBER_RUNTIME_SAVE,
      params: { projectId, memberId: agentId, runtimeId: 'cli_dsh', modelOverride: 'ipc-model', effort: 'medium' }
    })
    expect(prefRes.ok).toBe(true)
    expect(prefRes.result).toMatchObject({
      runtimePreference: { runtimeId: 'cli_dsh', modelOverride: 'ipc-model', effort: 'medium' }
    })

    const sent = sendTeamMessage(util.store, {
      send: { projectId, clientRequestId: 'ipc-receipt-msg', operationKind: 'message', text: '请回复', mentionIds: [agentId], requestReply: true }
    })
    const receiptsRes = await util.handleRequest({
      id: 'm6', method: IPC_CHANNELS.TEAM_MESSAGE_MEMBER_RECEIPTS, params: { projectId, messageId: sent.messageId }
    })
    expect(receiptsRes.ok).toBe(true)
    expect(receiptsRes.result).toMatchObject([{ memberId: agentId, route: 'team_delivery' }])
  })
})
