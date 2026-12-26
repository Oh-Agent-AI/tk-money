import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createBotRuntime } from '../bot/runtime'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, routeTeamSend, sendTeamMessage } from '../db/team-collaboration'
import { listTeamDeliveries, TeamDeliveryEngine } from '../db/team-deliveries'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import { updateManagerSettings } from '../db/manager-policy'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import type { runStructuredCli } from '../runtime/cli-runner'
import {
  buildMemberWorkPrompt,
  createMemberWorkTurn,
  finishMemberWorkTurn,
  getMemberWorkTurn,
  listUnconfirmedMemberWorkTurns,
  memberTurnFinishedEventId,
  replayUnconfirmedMemberWorkTurns
} from '../db/member-work-turns'
import { getManagerEvent } from '../db/manager-events'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v16-loop-'))
  dirs.push(dir)
  const store = new AdeStore(join(dir, 'store.sqlite'))
  const project = store.createProject({ name: '闭环项目', category: '玩具' })
  // 默认解锁后经典路径测试需要显式关闭 Manager（§2.6：夹具显式关闭，断言不动）
  updateManagerSettings(store, project.id, { enabled: false })
  const team = ensureDefaultTeam(store, project.id)
  const invited = inviteTeamMember(store, {
    projectId: project.id,
    displayName: '研究员',
    role: 'research',
    runtimeId: 'cli_codex'
  })
  return { dir, store, project, team, memberId: invited.memberId }
}

describe('V1.6 Manager 派发与完成确认', () => {
  it('用户 @成员 的默认发言进入管家，不再创建群投递', async () => {
    const { store, project, memberId } = setup()
    let calls = 0
    const receipt = await routeTeamSend(store, {
      send: async () => {
        calls += 1
        return []
      },
      sendIdempotent: async () => {
        calls += 1
        return { sendState: 'completed', messages: [] }
      }
    }, {
      projectId: project.id,
      clientRequestId: 'v16-mention',
      operationKind: 'message',
      text: '请研究员看一下',
      mentionIds: [memberId],
      requestReply: true
    })
    expect(calls).toBe(1)
    expect(receipt.deliveryIds).toEqual([])
    expect(listTeamDeliveries(store, { projectId: project.id })).toHaveLength(0)
    store.close()
  })

  it('当前消息的选择器 mentionIds 进入管家提示词，且仍不创建成员投递', async () => {
    const { dir, store, project, memberId } = setup()
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: project.id })
    const captured: string[] = []
    const bot = createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: dir,
      getSkills: () => [],
      interpretConversation: async ({ text }) => {
        captured.push(text)
        return {
          intent: 'chat',
          reply: '收到，先由管家判断。',
          goalText: null,
          control: null,
          modelUsed: 'mock-model'
        }
      }
    })
    const receipt = await routeTeamSend(store, bot, {
      projectId: project.id,
      clientRequestId: 'v16-mention-prompt',
      operationKind: 'message',
      text: '请研究员看一下排期',
      mentionIds: [memberId],
      requestReply: true
    })
    expect(receipt.deliveryIds).toEqual([])
    expect(listTeamDeliveries(store, { projectId: project.id })).toHaveLength(0)
    expect(captured).toHaveLength(1)
    expect(captured[0]).toContain('这条消息指定的成员')
    expect(captured[0]).toContain('【这条消息指定的成员（用户点名，优先派给他）】')
    expect(captured[0]).toContain('先查这个成员与它的引擎；它能工作就由你委派给它；确实不能工作时，在授权范围内换人、补新成员或自己处理，并在回复里说明变化，不要默默换人。')
    expect(captured[0]).not.toContain('仅供参考，不构成直接投递')
    expect(captured[0]).toContain('研究员')
    expect(captured[0]).toContain(memberId)
    expect(captured[0]).toContain('请研究员看一下排期')
    store.close()
  })

  it('Manager 开启后，当前点名成员进入 Manager 回合提示词', async () => {
    const { dir, store, project, memberId } = setup()
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: project.id })
    allowFreeManagerRuntime(store, project.id, 'cli_codex')
    updateManagerSettings(store, project.id, { enabled: true })
    const prompts: string[] = []
    const bot = createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: dir,
      getSkills: () => [],
      cliRunnerOverride: (async (request: { prompt: string }) => {
        prompts.push(request.prompt)
        return { data: { reply: '已看到用户点名的成员。', questions: [], actions: [], warnings: [] }, modelUsed: 'test-model' }
      }) as unknown as typeof runStructuredCli
    })
    const receipt = await routeTeamSend(store, bot, {
      projectId: project.id,
      clientRequestId: 'v16-mention-manager-turn',
      operationKind: 'message',
      text: '请研究员核对标题',
      mentionIds: [memberId],
      requestReply: true
    })
    expect(receipt.deliveryIds).toEqual([])
    expect(listTeamDeliveries(store, { projectId: project.id })).toHaveLength(0)
    expect(prompts.length).toBeGreaterThan(0)
    expect(prompts[0]).toContain('【CEO 这条消息】')
    expect(prompts[0]).toContain('这条消息指定的成员')
    expect(prompts[0]).toContain('【这条消息指定的成员（用户点名，优先派给他）】')
    expect(prompts[0]).toContain('先查这个成员与它的引擎；它能工作就由你委派给它；确实不能工作时，在授权范围内换人、补新成员或自己处理，并在回复里说明变化，不要默默换人。')
    expect(prompts[0]).not.toContain('仅供参考，不构成直接投递')
    expect(prompts[0]).toContain('研究员')
    expect(prompts[0]).toContain(memberId)
    store.close()
  })

  it('成员提示词只含本条定向消息，不含群聊窗口和私密正文', async () => {
    const { store, project, memberId } = setup()
    sendTeamMessage(store, {
      send: { projectId: project.id, clientRequestId: 'secret', operationKind: 'message', text: 'PRIVATE_SHOULD_NOT_ENTER', audience: 'private' }
    })
    sendTeamMessage(store, {
      send: {
        projectId: project.id,
        clientRequestId: 'ask',
        operationKind: 'message',
        text: '只回答这个问题',
        mentionIds: [memberId],
        requestReply: true
      }
    })
    const prompts: string[] = []
    const engine = new TeamDeliveryEngine(store, {
      driver: {
        async dispatch(input) {
          prompts.push(input.prompt)
          return { turnRef: 't1', replyText: '已回答' }
        }
      }
    })
    await engine.pump(project.id)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('只回答这个问题')
    expect(prompts[0]).not.toContain('<team-context')
    expect(prompts[0]).not.toContain('PRIVATE_SHOULD_NOT_ENTER')
    store.close()
  })

  it('问询提示词声明不能执行、发布或花费', () => {
    const prompt = buildMemberWorkPrompt({
      projectName: '闭环项目',
      kind: 'inquiry',
      title: '先问一句',
      instructionText: '只要口头判断，不要改文件'
    })
    expect(prompt).toContain('只要口头判断，不要改文件')
    expect(prompt).toContain('不能借这次提示词改工作区、发布、花费')
    expect(prompt).toContain('发布、花费、未授权来源仍由宿主拦截')
    expect(prompt).not.toContain('<team-context')
  })

  it('Manager 关闭时完成记录落库并标明尚未确认，开启后按同一 eventId 补投且不重复', () => {
    const { store, project, memberId } = setup()
    // 默认解锁后「关闭」是显式存值才有的行为（§2.6：夹具显式关闭，断言不动）
    updateManagerSettings(store, project.id, { enabled: false })
    const turn = createMemberWorkTurn(store, {
      projectId: project.id,
      memberId,
      managerActionId: 'act-inquiry-1',
      kind: 'inquiry',
      title: '核对标题',
      instructionText: '只回答是否可行'
    })
    const finished = finishMemberWorkTurn(store, turn.id, {
      status: 'succeeded',
      resultSummary: '可行'
    })
    expect(finished.confirmationStatus).toBe('unconfirmed_manager_off')
    expect(getManagerEvent(store, memberTurnFinishedEventId(turn.id))).toBeNull()
    const notice = store.db.prepare(`SELECT body FROM team_messages WHERE source_kind = 'member_work_turn'`).get() as { body: string }
    expect(notice.body).toContain('尚未经 Manager 确认')

    const again = finishMemberWorkTurn(store, turn.id, { status: 'succeeded', resultSummary: '可行' })
    expect(again.finishedAt).toBe(finished.finishedAt)

    updateManagerSettings(store, project.id, { enabled: true })
    expect(replayUnconfirmedMemberWorkTurns(store, project.id)).toBe(1)
    expect(replayUnconfirmedMemberWorkTurns(store, project.id)).toBe(0)
    expect(getManagerEvent(store, memberTurnFinishedEventId(turn.id))?.type).toBe('member_turn_finished')
    expect(listUnconfirmedMemberWorkTurns(store, project.id)).toHaveLength(1)
    expect(getMemberWorkTurn(store, turn.id)?.confirmationStatus).toBe('pending_manager')
    store.close()
  })
})
