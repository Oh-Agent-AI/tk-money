import { afterEach, describe, expect, it } from 'vitest'
import { AdeStore } from '../db/store'
import { listBoardDelegationOverview } from '../db/board-delegations'
import {
  addObligationLink,
  ensureObligationForSourceMessage,
  markObligationSatisfied
} from '../db/manager-obligations'
import { createMemberWorkTurn, finishMemberWorkTurn } from '../db/member-work-turns'
import { recordManagerActionApplied } from '../db/manager-state'
import { ensureDefaultTeam, sendTeamMessage } from '../db/team-collaboration'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import type { ManagerActionEnvelope } from '../../shared/manager-contracts'

const stores: AdeStore[] = []

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // ignore closed store
    }
  }
})

function setupProject(name: string) {
  const store = new AdeStore(':memory:')
  stores.push(store)
  const project = store.createProject({ name, category: 'toys' })
  ensureDefaultTeam(store, project.id)
  return { store, projectId: project.id }
}

function makeAgentMember(store: AdeStore, projectId: string, displayName: string, role: string, requestId: string) {
  const res = inviteTeamMember(store, {
    projectId,
    displayName,
    role,
    runtimeId: 'cli_codex',
    separateIdentity: true,
    parallelReason: '测试用独立成员',
    requestId
  })
  return res.memberId
}

function recordDelegateAction(
  store: AdeStore,
  projectId: string,
  actionId: string,
  payload: {
    memberId: string
    sourceMessageId: string
    instruction: string
    expectedResult: string
    taskId?: string
    retryOfTurnId?: string
    independentInquiry?: boolean
  }
) {
  const envelope: ManagerActionEnvelope = {
    projectId,
    actionId,
    targetRef: payload.taskId ?? payload.memberId,
    expectedVersion: 0,
    reason: 'test delegation',
    action: {
      kind: 'delegate_member_work',
      payload
    }
  }
  recordManagerActionApplied(store, projectId, envelope, {
    actionId,
    status: 'applied',
    reason: 'ok'
  })
}

describe('PEU-01 board delegation read-only projection', () => {
  it('excludes pure Q&A obligations with no member turns and no linked tasks', () => {
    const { store, projectId } = setupProject('纯问答过滤测试')
    const sent = sendTeamMessage(store, {
      send: {
        projectId,
        operationKind: 'message',
        text: '今天有哪些任务？',
        clientRequestId: 'req-qa-1',
        audience: 'team'
      }
    })
    ensureObligationForSourceMessage(store, {
      projectId,
      sourceMessageId: sent.messageId,
      initialState: 'answered'
    })

    const result = listBoardDelegationOverview(store, { projectId })
    expect(result.groups).toEqual([])
    expect(result.totalGroups).toBe(0)
    expect(result.unlinkedInquiryGroups).toBe(0)
  })

  it('chains an S9-like failed inquiry and substitute retry with reply preview', () => {
    const { store, projectId } = setupProject('S9 重试链测试')
    const writerA = makeAgentMember(store, projectId, '文案写手', 'copywriter', 'inv-a')
    const writerB = makeAgentMember(store, projectId, '文案写手（替补）', 'copywriter', 'inv-b')

    const source = sendTeamMessage(store, {
      send: {
        projectId,
        operationKind: 'message',
        text: '@文案写手 请给我个文案',
        clientRequestId: 'req-s9-1',
        audience: 'team'
      }
    })
    const obligation = ensureObligationForSourceMessage(store, {
      projectId,
      sourceMessageId: source.messageId,
      initialState: 'in_progress'
    })

    recordDelegateAction(store, projectId, 'act-1', {
      memberId: writerA,
      sourceMessageId: source.messageId,
      instruction: '写一个文案',
      expectedResult: '一条可直接使用的文案'
    })
    const turn1 = createMemberWorkTurn(store, {
      projectId,
      memberId: writerA,
      managerActionId: 'act-1',
      kind: 'inquiry',
      title: '写一个文案',
      instructionText: '写一个文案',
      sourceMessageId: source.messageId,
      expectedResult: '一条可直接使用的文案',
      replyToConversation: true,
      obligationId: obligation.id
    })
    addObligationLink(store, { projectId, obligationId: obligation.id, linkKind: 'member_turn', linkRef: turn1.id })
    finishMemberWorkTurn(store, turn1.id, {
      status: 'failed',
      blockerText: '模型不可用'
    })

    recordDelegateAction(store, projectId, 'act-2', {
      memberId: writerB,
      sourceMessageId: source.messageId,
      instruction: '接手写一个文案',
      expectedResult: '一条可直接使用的文案',
      retryOfTurnId: turn1.id
    })
    const turn2 = createMemberWorkTurn(store, {
      projectId,
      memberId: writerB,
      managerActionId: 'act-2',
      kind: 'inquiry',
      title: '接手写一个文案',
      instructionText: '接手写一个文案',
      sourceMessageId: source.messageId,
      expectedResult: '一条可直接使用的文案',
      replyToConversation: true,
      obligationId: obligation.id
    })
    addObligationLink(store, { projectId, obligationId: obligation.id, linkKind: 'member_turn', linkRef: turn2.id })
    finishMemberWorkTurn(store, turn2.id, {
      status: 'succeeded',
      resultSummary: '三秒捏走焦虑，桌面解压神器，点击带回家！'
    })
    markObligationSatisfied(store, obligation.id)

    const result = listBoardDelegationOverview(store, { projectId })
    expect(result.totalGroups).toBe(1)
    expect(result.unlinkedInquiryGroups).toBe(1)
    const group = result.groups[0]!
    expect(group.sourceMessageId).toBe(source.messageId)
    expect(group.state).toBe('satisfied')
    expect(group.linkedTasks).toEqual([])
    expect(group.hasUnlinkedInquiry).toBe(true)
    expect(group.attemptChains).toHaveLength(1)
    expect(group.attemptChains[0]).toHaveLength(2)
    expect(group.attemptChains[0]![0]).toMatchObject({
      turnId: turn1.id,
      memberName: '文案写手',
      status: 'failed',
      blockerText: '模型不可用'
    })
    expect(group.attemptChains[0]![1]).toMatchObject({
      turnId: turn2.id,
      memberName: '文案写手（替补）',
      status: 'succeeded',
      retryOfTurnId: turn1.id,
      hasResult: true
    })
    expect(group.attemptChains[0]![1]!.replyMessageId).toBeTruthy()
    expect(group.attemptChains[0]![1]!.replyPreview).toContain('桌面解压神器')
  })

  it('keeps parallel/independent inquiries as separate chains', () => {
    const { store, projectId } = setupProject('并行问询测试')
    const memberA = makeAgentMember(store, projectId, '研究员A', 'research', 'inv-pa')
    const memberB = makeAgentMember(store, projectId, '研究员B', 'research', 'inv-pb')

    const source = sendTeamMessage(store, {
      send: {
        projectId,
        operationKind: 'message',
        text: '同时调研两个方向',
        clientRequestId: 'req-par-1',
        audience: 'team'
      }
    })
    const obligation = ensureObligationForSourceMessage(store, {
      projectId,
      sourceMessageId: source.messageId,
      initialState: 'in_progress'
    })

    recordDelegateAction(store, projectId, 'act-p1', {
      memberId: memberA,
      sourceMessageId: source.messageId,
      instruction: '调研方向A',
      expectedResult: '方向A要点'
    })
    const turnA = createMemberWorkTurn(store, {
      projectId,
      memberId: memberA,
      managerActionId: 'act-p1',
      kind: 'inquiry',
      title: '调研方向A',
      instructionText: '调研方向A',
      sourceMessageId: source.messageId,
      obligationId: obligation.id
    })
    finishMemberWorkTurn(store, turnA.id, { status: 'failed', blockerText: '超时' })

    recordDelegateAction(store, projectId, 'act-p2', {
      memberId: memberB,
      sourceMessageId: source.messageId,
      instruction: '调研方向B',
      expectedResult: '方向B要点',
      independentInquiry: true
    })
    const turnB = createMemberWorkTurn(store, {
      projectId,
      memberId: memberB,
      managerActionId: 'act-p2',
      kind: 'inquiry',
      title: '调研方向B',
      instructionText: '调研方向B',
      sourceMessageId: source.messageId,
      obligationId: obligation.id
    })
    finishMemberWorkTurn(store, turnB.id, { status: 'succeeded', resultSummary: '方向B完成' })

    const result = listBoardDelegationOverview(store, { projectId })
    expect(result.groups).toHaveLength(1)
    expect(result.groups[0]!.attemptChains).toHaveLength(2)
    expect(result.groups[0]!.attemptChains[0]![0]!.turnId).toBe(turnA.id)
    expect(result.groups[0]!.attemptChains[1]![0]!.turnId).toBe(turnB.id)
    expect(result.groups[0]!.attemptChains[1]![0]!.independentInquiry).toBe(true)
  })

  it('groups task-linked turns by taskId and respects audience and project isolation', () => {
    const { store, projectId } = setupProject('任务与隔离测试')
    const other = store.createProject({ name: '其他项目', category: 'other' })
    ensureDefaultTeam(store, other.id)
    const worker = makeAgentMember(store, projectId, '执行员', 'creative', 'inv-w')
    const otherWorker = makeAgentMember(store, other.id, '外部员', 'creative', 'inv-ow')

    const task = store.createTask({
      projectId,
      title: '撰写推广文案文档',
      agentRole: 'creative',
      taskType: 'content'
    })
    const taskMsg = sendTeamMessage(store, {
      send: {
        projectId,
        operationKind: 'message',
        text: '请产出推广文案文档',
        clientRequestId: 'req-task-1',
        audience: 'team'
      }
    })
    const taskObligation = ensureObligationForSourceMessage(store, {
      projectId,
      sourceMessageId: taskMsg.messageId,
      initialState: 'in_progress'
    })
    addObligationLink(store, {
      projectId,
      obligationId: taskObligation.id,
      linkKind: 'task',
      linkRef: task.id
    })
    recordDelegateAction(store, projectId, 'act-t1', {
      memberId: worker,
      sourceMessageId: taskMsg.messageId,
      taskId: task.id,
      instruction: '写推广文案文档',
      expectedResult: '一份 Markdown 文档'
    })
    const taskTurn = createMemberWorkTurn(store, {
      projectId,
      memberId: worker,
      managerActionId: 'act-t1',
      kind: 'task',
      taskId: task.id,
      title: task.title,
      instructionText: '写推广文案文档',
      sourceMessageId: taskMsg.messageId,
      obligationId: taskObligation.id
    })

    const privateMsg = sendTeamMessage(store, {
      send: {
        projectId,
        operationKind: 'message',
        text: '私密问询内容',
        clientRequestId: 'req-priv-1',
        audience: 'private'
      }
    })
    const privateObligation = ensureObligationForSourceMessage(store, {
      projectId,
      sourceMessageId: privateMsg.messageId,
      initialState: 'in_progress'
    })
    createMemberWorkTurn(store, {
      projectId,
      memberId: worker,
      managerActionId: 'act-priv-1',
      kind: 'inquiry',
      title: '私密问询',
      instructionText: '私密问询',
      sourceMessageId: privateMsg.messageId,
      obligationId: privateObligation.id
    })

    const otherMsg = sendTeamMessage(store, {
      send: {
        projectId: other.id,
        operationKind: 'message',
        text: '其他项目消息',
        clientRequestId: 'req-other-1',
        audience: 'team'
      }
    })
    const otherObligation = ensureObligationForSourceMessage(store, {
      projectId: other.id,
      sourceMessageId: otherMsg.messageId,
      initialState: 'in_progress'
    })
    createMemberWorkTurn(store, {
      projectId: other.id,
      memberId: otherWorker,
      managerActionId: 'act-other-1',
      kind: 'inquiry',
      title: '外部问询',
      instructionText: '外部问询',
      sourceMessageId: otherMsg.messageId,
      obligationId: otherObligation.id
    })

    const teamOnly = listBoardDelegationOverview(store, { projectId, maxAudience: 'team' })
    expect(teamOnly.totalGroups).toBe(1)
    expect(teamOnly.unlinkedInquiryGroups).toBe(0)
    expect(teamOnly.groups[0]!.linkedTasks).toHaveLength(1)
    expect(teamOnly.groups[0]!.linkedTasks[0]!.taskId).toBe(task.id)
    expect(teamOnly.groups[0]!.attemptChains[0]![0]!.turnId).toBe(taskTurn.id)

    const fullView = listBoardDelegationOverview(store, { projectId, maxAudience: 'private' })
    expect(fullView.totalGroups).toBe(2)
    expect(fullView.unlinkedInquiryGroups).toBe(1)
    expect(fullView.groups.some((g) => g.audience === 'private')).toBe(true)
    store.db.prepare("UPDATE team_messages SET visibility='task', task_id=?, published_to_project_at=NULL WHERE id=?")
      .run(task.id, teamOnly.groups[0]!.sourceMessageId)
    expect(listBoardDelegationOverview(store, { projectId, maxAudience: 'team' }).totalGroups).toBe(0)
    expect(fullView.groups.every((g) => g.sourceMessageId !== otherMsg.messageId)).toBe(true)
  })
})
