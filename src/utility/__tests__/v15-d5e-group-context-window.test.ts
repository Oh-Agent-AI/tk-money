import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createBotRuntime } from '../bot/runtime'
import { updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, routeTeamSend, sendTeamMessage } from '../db/team-collaboration'
import { getTeamContext } from '../db/team-contexts'
import { TeamDeliveryEngine } from '../db/team-deliveries'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import { createWorkerScope, revokeWorkerArtifactShare, shareWorkerArtifact } from '../db/worker-collaboration'
import { confirmOrder, createWorkOrderProposal, linkTask, submitWorkOrderProposal } from '../db/work-orders'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { seedPassedMemberDeliveryTest } from './helpers/member-delivery-fixtures'

const tempDirs: string[] = []
const stores: AdeStore[] = []

afterEach(() => {
  for (const s of stores.splice(0).reverse()) {
    try {
      s.close()
    } catch {
      // ignore
    }
  }
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'tk-d5e-group-ctx-'))
  tempDirs.push(dir)
  const store = new AdeStore(join(dir, 'ade.sqlite'))
  stores.push(store)
  const project = store.createProject({ name: '群上下文测试项目', category: 'SaaS' })
  seedPassedMemberDeliveryTest(store, 'cli_codex')
  // 经典对话路径用例：默认解锁后需显式关闭 Manager（§2.6）
  updateManagerSettings(store, project.id, { enabled: false })
  const team = ensureDefaultTeam(store, project.id)
  const invited = inviteTeamMember(
    store,
    {
      projectId: project.id,
      displayName: '研究Agent',
      role: 'research',
      runtimeId: 'cli_codex',
      mode: 'work',
      requestId: 'invite-research-ctx'
    },
    { actor: 'user', origin: 'manual' }
  )
  return { dir, store, project, team, agentId: invited.memberId }
}

describe('D5-E 群聊上下文组装（保尾优先 + 未读@知会 + 管家最近窗口 + 撤权隔离）', () => {
  it('长群聊截断时优先保留紧邻当前的最近 2~3 轮（尾部 6 条）+ 早期未读 @ 知会，并带发言人与 @ 署名', async () => {
    const { store, project, agentId } = setup()

    sendTeamMessage(store, {
      send: {
        projectId: project.id,
        clientRequestId: 'msg-0',
        operationKind: 'message',
        text: '早期开场闲聊-0'
      }
    })
    sendTeamMessage(store, {
      send: {
        projectId: project.id,
        clientRequestId: 'msg-fyi',
        operationKind: 'message',
        text: '同步一个关键约束：优先看东南亚 TikTok 客单价',
        mentionIds: [agentId],
        requestReply: false
      }
    })
    for (let i = 1; i <= 15; i += 1) {
      sendTeamMessage(store, {
        send: {
          projectId: project.id,
          clientRequestId: `msg-mid-${i}`,
          operationKind: 'message',
          text: `中间讨论条目-${i}`
        }
      })
    }
    const ask = sendTeamMessage(store, {
      send: {
        projectId: project.id,
        clientRequestId: 'msg-ask-now',
        operationKind: 'message',
        text: '按上面最近几条讨论帮我整理结论',
        mentionIds: [agentId],
        requestReply: true
      }
    })

    const prompts: string[] = []
    const engine = new TeamDeliveryEngine(store, {
      driver: {
        async dispatch(input) {
          prompts.push(input.prompt)
          return { turnRef: 'turn-tail-1', replyText: '已整理完毕' }
        }
      }
    })
    await engine.pump(project.id)

    expect(prompts).toHaveLength(1)
    const prompt = prompts[0]!
    expect(prompt).not.toContain('<team-context')
    expect(prompt).toContain('按上面最近几条讨论帮我整理结论')
    for (let i = 10; i <= 15; i += 1) {
      expect(prompt).not.toContain(`中间讨论条目-${i}`)
    }
    expect(prompt).not.toContain('同步一个关键约束：优先看东南亚 TikTok 客单价')
    expect(prompt).not.toContain('早期开场闲聊-0')
    const askSeq = Number(
      (store.db
        .prepare('SELECT MAX(change_seq) AS m FROM team_changes WHERE project_id = ? AND message_id = ?')
        .get(project.id, ask.messageId) as { m: number }).m
    )
    expect(getTeamContext(store, project.id, agentId, 'default')!.lastAppliedChangeSeq).toBeLessThan(askSeq)
  })

  it('热续接时只传上次已读游标之后的新增群聊，不重复塞入已消费的旧消息', async () => {
    const { store, project, agentId } = setup()

    sendTeamMessage(store, {
      send: {
        projectId: project.id,
        clientRequestId: 'round1-bg',
        operationKind: 'message',
        text: '第一轮前置背景消息'
      }
    })
    sendTeamMessage(store, {
      send: {
        projectId: project.id,
        clientRequestId: 'round1-ask',
        operationKind: 'message',
        text: '第一轮请回复',
        mentionIds: [agentId],
        requestReply: true
      }
    })

    const prompts: string[] = []
    const engine = new TeamDeliveryEngine(store, {
      driver: {
        async dispatch(input) {
          prompts.push(input.prompt)
          return { turnRef: `turn-${prompts.length}`, replyText: `第${prompts.length}轮回复` }
        }
      }
    })
    await engine.pump(project.id)
    expect(prompts[0]).toContain('第一轮请回复')
    expect(prompts[0]).not.toContain('第一轮前置背景消息')

    sendTeamMessage(store, {
      send: {
        projectId: project.id,
        clientRequestId: 'round2-bg',
        operationKind: 'message',
        text: '第二轮新增补充信息'
      }
    })
    sendTeamMessage(store, {
      send: {
        projectId: project.id,
        clientRequestId: 'round2-ask',
        operationKind: 'message',
        text: '第二轮请继续分析',
        mentionIds: [agentId],
        requestReply: true
      }
    })
    await engine.pump(project.id)

    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('第二轮请继续分析')
    expect(prompts[1]).not.toContain('第二轮新增补充信息')
    expect(prompts[1]).not.toContain('第一轮前置背景消息')
  })

  it('管家群路由自动带入最近 2~3 轮可见群消息（覆盖用户与 Agent 刚聊完的轮次），且已撤权产物消息绝不进入上下文', async () => {
    const { dir, store, project, agentId } = setup()
    store.setRuntimeBinding({
      projectId: project.id,
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      modelOverride: null
    })

    const askAgent = sendTeamMessage(store, {
      send: {
        projectId: project.id,
        clientRequestId: 'user-ask-agent-1',
        operationKind: 'message',
        text: '请先分析一下主力竞品的定价区间',
        mentionIds: [agentId],
        requestReply: true
      }
    })
    expect(askAgent.status).toBe('queued')

    const engine = new TeamDeliveryEngine(store, {
      driver: {
        dispatch: async () => ({
          turnRef: 'turn-research-for-mgr',
          adeSessionId: 'sess-research-for-mgr',
          replyText: '竞品调研结论：A 品牌主力定价 $19.9，转化率最高。',
          sessionMode: 'fresh'
        })
      }
    })
    await engine.pump(project.id)

    const task = store.createTask({
      projectId: project.id,
      title: '受限素材任务',
      taskType: 'general',
      agentRole: 'research'
    })
    const targetTask = store.createTask({
      projectId: project.id,
      title: '下游消费任务',
      taskType: 'general',
      agentRole: 'creative'
    })
    // 私密任务内讨论（未公开到群）也不得进入管家最近群聊上下文
    sendTeamMessage(store, {
      send: {
        projectId: project.id,
        taskId: task.id,
        clientRequestId: 'private-task-msg',
        operationKind: 'message',
        text: '私密任务讨论：仅任务内可见',
        publishToProject: false
      }
    })
    const createdOrder = createWorkOrderProposal(store, {
      projectId: project.id,
      content: {
        title: '受限工单',
        ownerId: 'manager-1',
        planId: null,
        originalRef: { quote: '受限工单原文' },
        intent: { summary: '受限工单摘要', expectedOutcome: '报告' },
        constraints: [],
        criteria: [{
          id: 'c1',
          statement: '交付报告',
          required: true,
          method: '研究',
          scope: '本工单',
          source: '任务交付',
          target: { kind: 'artifact', deliverable: 'report.md' },
          window: null,
          verifier: 'ceo'
        }],
        deadline: null,
        timezone: null,
        pendingAuthorizations: [],
        notes: null
      }
    })
    const submittedOrder = submitWorkOrderProposal(store, {
      proposalId: createdOrder.proposal.id,
      expectedRevision: createdOrder.order.revision
    })
    confirmOrder(store, {
      proposalId: createdOrder.proposal.id,
      expectedRevision: submittedOrder.order.revision,
      requestId: 'confirm-ctx-order'
    })
    linkTask(store, {
      taskId: task.id,
      orderId: createdOrder.order.id,
      purpose: 'exploration',
      question: '调研',
      stopCondition: '完成'
    })
    linkTask(store, {
      taskId: targetTask.id,
      orderId: createdOrder.order.id,
      purpose: 'exploration',
      question: '消费',
      stopCondition: '完成'
    })
    const scope = createWorkerScope(store, {
      orderId: createdOrder.order.id,
      taskId: task.id,
      workerId: agentId,
      workspaceDir: dir
    })
    const asset = store.createAsset({
      projectId: project.id,
      taskId: task.id,
      kind: 'document',
      filePath: join(dir, 'secret.md'),
      sha256: 'a'.repeat(64)
    })
    store.db
      .prepare("UPDATE tasks SET status = 'done', target_artifact_id = ? WHERE id = ?")
      .run(asset.id, task.id)
    const { share } = shareWorkerArtifact(store, {
      sourceScopeId: scope.id,
      artifactId: asset.id,
      targetTaskId: targetTask.id
    })
    sendTeamMessage(store, {
      send: {
        projectId: project.id,
        clientRequestId: 'revoked-share-msg',
        operationKind: 'message',
        text: '机密底价信息：不得在撤权后泄露',
        artifactRefs: [{ artifactId: asset.id, versionNo: asset.versionNo, sha256: asset.sha256 ?? 'a'.repeat(64), shareId: share.id }]
      }
    })
    revokeWorkerArtifactShare(store, { shareId: share.id, actor: 'user', reason: '测试撤权' })

    const capturedManagerPrompts: string[] = []
    const bot = createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: dir,
      getSkills: () => [],
      interpretConversation: async ({ text }) => {
        capturedManagerPrompts.push(text)
        return {
          intent: 'chat',
          reply: '收到，按研究Agent结论推进。',
          goalText: null,
          control: null,
          modelUsed: 'mock-model'
        }
      }
    })

    const receipt = await routeTeamSend(store, bot, {
      projectId: project.id,
      clientRequestId: 'user-to-manager-1',
      operationKind: 'message',
      text: '按刚才研究Agent的结论安排下一步'
    })
    expect(receipt.status).toBe('stored')
    expect(capturedManagerPrompts).toHaveLength(1)
    expect(capturedManagerPrompts[0]).toContain('最近群聊上下文')
    expect(capturedManagerPrompts[0]).toContain('→ @研究Agent')
    expect(capturedManagerPrompts[0]).toContain('请先分析一下主力竞品的定价区间')
    expect(capturedManagerPrompts[0]).toContain('[研究Agent]')
    expect(capturedManagerPrompts[0]).toContain('竞品调研结论：A 品牌主力定价 $19.9')
    expect(capturedManagerPrompts[0]).not.toContain('私密任务讨论：仅任务内可见')
    expect(capturedManagerPrompts[0]).not.toContain('机密底价信息：不得在撤权后泄露')
  })
})
