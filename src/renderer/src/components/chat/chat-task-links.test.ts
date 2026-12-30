import { describe, expect, it } from 'vitest'
import type { BotMessage, Task } from '@shared/contracts'
import type { ChatMessage } from '@shared/chat/contracts'
import { extractLinkedTasksForMessage } from './chat-task-links'

function makeTask(id: string, title: string, status: Task['status'] = 'done'): Task {
  return {
    id,
    projectId: 'p1',
    title,
    status,
    agentRole: 'research',
    taskType: 'general',
    priority: 'P1',
    deliverable: '简报',
    description: '',
    skills: [],
    estimatedCostUsd: 0,
    actualCostUsd: 0,
    retryCount: 0,
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    accountTrackId: null,
    skuId: null,
    parentTaskId: null,
    stepCursor: null,
    outputSummary: null,
    errorMessage: null,
    benchmarkId: null,
    sprintId: null,
    addedInSprint: false,
    assignee: 'research',
    blockedReason: null,
    acceptanceCriteria: [],
    reviewFeedback: null,
    publishCopy: null,
    targetArtifactId: null,
    isDemo: false,
    startedAt: null,
    completedAt: null,
    execution: null,
    executionContractError: null
  } as unknown as Task
}

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'm1',
    projectId: 'p1',
    seq: 1,
    createdAt: '2026-12-30T00:00:00.000Z',
    author: { kind: 'manager', memberId: 'mgr', displayName: '项目管家' },
    source: { kind: 'bot_message', id: 'bot_1' },
    mode: 'notice',
    visibility: 'project',
    taskId: null,
    replyToId: null,
    mentionIds: [],
    blocks: [{ kind: 'text', text: '复盘简报已通过验收。', format: 'markdown' }],
    ...overrides
  } as ChatMessage
}

function makeBot(overrides: Partial<BotMessage> = {}): BotMessage {
  return {
    id: 'bot_1',
    projectId: 'p1',
    role: 'bot',
    kind: 'text',
    text: '复盘简报已通过验收。',
    actions: [],
    actedAt: null,
    actedActionId: null,
    taskId: null,
    runId: null,
    createdAt: '2026-12-30T00:00:00.000Z',
    ...overrides
  } as BotMessage
}

describe('extractLinkedTasksForMessage', () => {
  const t1 = makeTask('task_4fc442a1a2aa', '首周冷启动数据复盘与放量行动简报', 'done')
  const t2 = makeTask('task_5c0abe819e7b', '双渠道文案合规红线审查与放行清单', 'review')

  it('从 sourceBot.actions 的 open_task 提取可点击任务胶囊并附带实时状态', () => {
    const chips = extractLinkedTasksForMessage({
      message: makeMessage(),
      sourceBot: makeBot({
        actions: [
          { id: 'a1', type: 'open_task', label: t1.title, recommended: false, taskId: t1.id, approvalId: null },
          { id: 'a2', type: 'open_task', label: t2.title, recommended: false, taskId: t2.id, approvalId: null }
        ]
      }),
      tasks: [t1, t2],
      structuredOnly: false,
      plainText: '复盘简报已通过验收。'
    })
    expect(chips).toEqual([
      { taskId: t1.id, title: t1.title, status: 'done', agentRole: 'research' },
      { taskId: t2.id, title: t2.title, status: 'review', agentRole: 'research' }
    ])
  })

  it('兼容历史消息正文中的 task_xxx 标识并去重，且排除当前抽屉所属任务', () => {
    const chips = extractLinkedTasksForMessage({
      message: makeMessage({ taskId: t1.id }),
      sourceBot: makeBot(),
      tasks: [t1, t2],
      currentTaskId: t1.id,
      structuredOnly: false,
      plainText: `task_review_ready:${t1.id} 已完成，同时关联 ${t2.id} 与不存在的 task_999999999999`
    })
    expect(chips).toEqual([
      { taskId: t2.id, title: t2.title, status: 'review', agentRole: 'research' }
    ])
  })

  it('用户消息与结构化卡片不重复渲染任务胶囊', () => {
    expect(
      extractLinkedTasksForMessage({
        message: makeMessage({ author: { kind: 'user', memberId: 'u1', displayName: 'CEO', canInspectProfile: false } }),
        sourceBot: null,
        tasks: [t1],
        structuredOnly: false,
        plainText: t1.id
      })
    ).toEqual([])
    expect(
      extractLinkedTasksForMessage({
        message: makeMessage(),
        sourceBot: makeBot({ kind: 'progress', taskId: t1.id }),
        tasks: [t1],
        structuredOnly: false,
        plainText: t1.id
      })
    ).toEqual([])
  })
})
