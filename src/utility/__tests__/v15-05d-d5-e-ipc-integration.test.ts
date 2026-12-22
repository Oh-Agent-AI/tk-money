import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IPC_CHANNELS } from '../../shared/ipc'
import type { TeamGroupPage, TeamMemberView, TeamSend } from '../../shared/team-contracts'
import { createUtilityRuntime } from '../index'

const dirs: string[] = []
const closers: Array<() => void> = []

afterEach(() => {
  for (const close of closers.splice(0)) {
    try { close() } catch { /* ignore */ }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'tk-d5e-ipc-'))
  dirs.push(dir)
  const util = createUtilityRuntime({ dbPath: join(dir, 'store.sqlite'), dataDir: dir, skillsDir: join(process.cwd(), 'skills') })
  closers.push(() => util.store.close())
  const projectId = util.store.createProject({ name: 'IPC 集成', category: 'SaaS' }).id
  return { util, projectId }
}

function groupSend(projectId: string, clientRequestId: string, text: string): TeamSend {
  return { projectId, clientRequestId, operationKind: 'message', text, mode: 'discuss' }
}

describe('D5-E 集成：群文本不执行正式决定与成员管理 IPC', () => {
  it('TEAM_SEND 的“可以”/确认词/粘贴 JSON 只留指引，不触发管家或计划确认', async () => {
    const { util, projectId } = setup()
    for (const [index, text] of ['可以', '确认', '{"approve":true}'].entries()) {
      const response = await util.handleRequest({
        id: `send-${index}`,
        method: IPC_CHANNELS.TEAM_SEND,
        params: groupSend(projectId, `req-${index}`, text)
      })
      expect(response.ok).toBe(true)
    }
    expect(Number((util.store.db.prepare('SELECT COUNT(*) AS n FROM bot_messages WHERE project_id = ?').get(projectId) as { n: number }).n)).toBe(0)
    expect(Number((util.store.db.prepare('SELECT COUNT(*) AS n FROM plan_confirmations WHERE project_id = ?').get(projectId) as { n: number }).n)).toBe(0)
    const guidance = Number((util.store.db.prepare(
      "SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ? AND source_kind = 'team_decision_guidance'"
    ).get(projectId) as { n: number }).n)
    expect(guidance).toBe(3)
  })

  it('TEAM_MEMBER_INVITE / DEACTIVATE 走真实 IPC：邀请幂等、停用保留历史', async () => {
    const { util, projectId } = setup()
    const inviteInput = {
      projectId,
      displayName: '小A',
      role: 'research',
      responsibility: '内容调研',
      scope: '只讨论',
      reason: '需要研究支持',
      requestId: 'invite-ipc-1'
    }
    const first = await util.handleRequest({ id: 'inv-1', method: IPC_CHANNELS.TEAM_MEMBER_INVITE, params: inviteInput })
    expect(first.ok).toBe(true)
    const invited = first.result as { memberId: string; disposition: string; shortId: string }
    expect(invited.disposition).toBe('created')
    expect(invited.shortId.length).toBeGreaterThan(0)

    const replay = await util.handleRequest({ id: 'inv-2', method: IPC_CHANNELS.TEAM_MEMBER_INVITE, params: inviteInput })
    expect(replay.ok).toBe(true)
    expect((replay.result as { memberId: string }).memberId).toBe(invited.memberId)

    const deactivated = await util.handleRequest({
      id: 'deact-1',
      method: IPC_CHANNELS.TEAM_MEMBER_DEACTIVATE,
      params: { projectId, memberId: invited.memberId, strategy: 'wait', reason: '工作结束' }
    })
    expect(deactivated.ok).toBe(true)
    expect(deactivated.result).toMatchObject({ memberId: invited.memberId, status: 'inactive' })

    const members = await util.handleRequest({ id: 'members-1', method: IPC_CHANNELS.TEAM_MEMBERS, params: { projectId } })
    expect(members.ok).toBe(true)
    const list = members.result as TeamMemberView[]
    expect(list.find((member) => member.id === invited.memberId)).toMatchObject({ status: 'inactive', displayName: '小A' })

    const pageRes = await util.handleRequest({ id: 'page-1', method: IPC_CHANNELS.TEAM_LIST, params: { projectId } })
    expect(pageRes.ok).toBe(true)
    expect((pageRes.result as TeamGroupPage).welcome).toBeTruthy()
  })
})
