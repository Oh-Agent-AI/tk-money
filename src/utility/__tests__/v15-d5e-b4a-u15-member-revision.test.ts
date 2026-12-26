import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IPC_CHANNELS } from '../../shared/ipc'
import type { MemberProfileDetail } from '../../shared/member-contracts'
import { ensureDefaultTeam } from '../db/team-collaboration'
import { inviteTeamMember } from '../db/team-member-lifecycle'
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
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
  }
  if (prevDisableAutoDelivery === undefined) delete process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY
  else process.env.ADE_DISABLE_AUTO_TEAM_DELIVERY = prevDisableAutoDelivery
})

describe('U15 · 统一 member IPC 的 expectedRevision 乐观锁（Batch4A 右栏保存链路契约）', () => {
  it('两个入口并发保存资料+Runtime：旧 expectedRevision 被拒绝且不静默覆盖', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'd5e-b4a-u15-ipc-'))
    tempDirs.push(dir)
    const util = createUtilityRuntime({
      dbPath: join(dir, 'store.sqlite'),
      dataDir: join(dir, 'data'),
      skillsDir: join(process.cwd(), 'skills')
    })
    cleanups.push(() => { try { util.store.close() } catch { /* ignore */ } })
    const projectId = util.store.createProject({ name: 'U15 IPC', category: '玩具' }).id
    seedPassedMemberDeliveryTest(util.store, 'cli_codex')
    seedPassedMemberDeliveryTest(util.store, 'cli_dsh')
    ensureDefaultTeam(util.store, projectId)
    const memberId = inviteTeamMember(util.store, {
      projectId,
      displayName: '并发成员',
      role: 'research',
      responsibility: '原定位',
      systemPrompt: '原指令',
      runtimeId: 'cli_codex'
    }).memberId

    const detailRes = await util.handleRequest({
      id: 'u15-get', method: IPC_CHANNELS.MEMBER_PROFILE_GET, params: { projectId, memberId }
    })
    expect(detailRes.ok).toBe(true)
    const base = detailRes.result as MemberProfileDetail

    // 入口 A 资料 + Runtime 依次保存（与 MemberSaveBar saveMemberChanges 的串联一致）
    const saveAProfile = await util.handleRequest({
      id: 'u15-a-p',
      method: IPC_CHANNELS.MEMBER_PROFILE_SAVE,
      params: {
        projectId, memberId,
        displayName: '入口A命名', tagline: base.tagline, instructions: base.instructions,
        expectedRevision: base.profileRevision
      }
    })
    expect(saveAProfile.ok).toBe(true)
    const afterAProfile = saveAProfile.result as MemberProfileDetail

    const saveARuntime = await util.handleRequest({
      id: 'u15-a-r',
      method: IPC_CHANNELS.MEMBER_RUNTIME_SAVE,
      params: {
        projectId, memberId,
        runtimeId: 'cli_dsh', modelOverride: 'model-from-A', effort: 'low',
        expectedRevision: afterAProfile.profileRevision
      }
    })
    expect(saveARuntime.ok).toBe(true)
    const afterARuntime = saveARuntime.result as MemberProfileDetail
    expect(afterARuntime.profileRevision).toBe(base.profileRevision + 2)

    // 入口 B 仍拿旧 base.profileRevision 提交，应被拒绝且不覆盖 A 的结果
    const staleProfile = await util.handleRequest({
      id: 'u15-b-p',
      method: IPC_CHANNELS.MEMBER_PROFILE_SAVE,
      params: {
        projectId, memberId,
        displayName: '入口B覆盖名', tagline: 'B', instructions: 'B',
        expectedRevision: base.profileRevision
      }
    })
    expect(staleProfile.ok).toBe(false)
    expect(staleProfile.error).toContain('MEMBER_REVISION_CONFLICT')

    const staleRuntime = await util.handleRequest({
      id: 'u15-b-r',
      method: IPC_CHANNELS.MEMBER_RUNTIME_SAVE,
      params: {
        projectId, memberId,
        runtimeId: 'cli_codex', modelOverride: 'model-from-B', effort: 'high',
        expectedRevision: base.profileRevision
      }
    })
    expect(staleRuntime.ok).toBe(false)
    expect(staleRuntime.error).toContain('MEMBER_REVISION_CONFLICT')

    const finalRes = await util.handleRequest({
      id: 'u15-final', method: IPC_CHANNELS.MEMBER_PROFILE_GET, params: { projectId, memberId }
    })
    expect(finalRes.ok).toBe(true)
    const finalDetail = finalRes.result as MemberProfileDetail
    expect(finalDetail.displayName).toBe('入口A命名')
    expect(finalDetail.runtimePreference?.modelOverride).toBe('model-from-A')
    expect(finalDetail.profileRevision).toBe(afterARuntime.profileRevision)

    // 刷新后 B 拿到最新 revision 可正常保存
    const retryRes = await util.handleRequest({
      id: 'u15-b-retry',
      method: IPC_CHANNELS.MEMBER_PROFILE_SAVE,
      params: {
        projectId, memberId,
        displayName: 'B刷新后命名', tagline: 'B2', instructions: 'B2',
        expectedRevision: finalDetail.profileRevision
      }
    })
    expect(retryRes.ok).toBe(true)
  })
})
