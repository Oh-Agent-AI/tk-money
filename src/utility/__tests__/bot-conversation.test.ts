import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { BotMessage, PlanPreview, RuntimeBinding, SkillMeta } from '../../shared/contracts'
import { BOT_FALLBACK_NOTICE_PREFIX } from '../../shared/bot-profile'
import {
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BOT_TAGLINE_MAX_LENGTH,
  DEFAULT_BOT_INSTRUCTIONS,
  DEFAULT_BOT_NAME,
  DEFAULT_BOT_TAGLINE
} from '../../shared/bot-profile'
import {
  buildBuiltinChatReply,
  buildConversationPrompt,
  buildFallbackNotice,
  interpretWithRuntime,
  runtimeDisplayName,
  summarizeCliFailure,
  type ConversationInterpreter
} from '../bot/conversation'
import {
  buildConversationContext,
  renderContextAsText
} from '../bot/context'
import { createBotRuntime } from '../bot/runtime'
import { previewPlan, previewPlanWithRuntime } from '../coordinator/planner'
import { AdeStore } from '../db/store'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import type { runStructuredCli } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'

const MOCK_SKILLS: SkillMeta[] = [
  {
    id: 'platform-tiktok',
    name: 'platform-tiktok',
    description: 'Mock skill',
    scope: 'custom',
    filePath: '/skills/platform-tiktok/SKILL.md',
    platforms: ['tiktok'],
    stages: ['selling'],
    content: '# platform-tiktok'
  }
]

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-bot-conv-'))
})

afterEach(() => {
  // 测试只写 tmpdir 下的临时目录，不触碰真实用户数据目录
  rmSync(tempDir, { recursive: true, force: true })
})

function setupProject(store: AdeStore, options?: { withAccount?: boolean }): {
  projectId: string
  accountId: string
} {
  const project = store.createProject({
    name: '对话测试项目',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  })
  const account =
    options?.withAccount === false
      ? null
      : store.createAccountTrack({
          projectId: project.id,
          name: 'TK-Conv-01',
          platform: 'tiktok',
          accountKind: 'tiktok_marketing',
          stage: 'selling'
        })
  store.createSku({ projectId: project.id, code: 'SKU-C', name: '解压玩具', tier: 'S' })
  return { projectId: project.id, accountId: account?.id ?? '' }
}

function makeBot(
  store: AdeStore,
  overrides?: {
    interpretConversation?: ConversationInterpreter
    planAsync?: (projectId: string, text: string) => Promise<PlanPreview>
  }
) {
  return createBotRuntime({
    store,
    guardrails: new GuardrailEngine(store, getToolSpec),
    dataDir: tempDir,
    getSkills: () => MOCK_SKILLS,
    runTask: () => {
      throw new Error('测试中不应触发执行器')
    },
    planAsync: overrides?.planAsync,
    interpretConversation: overrides?.interpretConversation
  })
}

function lastMessage(store: AdeStore, projectId: string): BotMessage {
  const messages = store.listBotMessages(projectId)
  expect(messages.length).toBeGreaterThan(0)
  return messages[messages.length - 1]
}

async function waitUntil(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitUntil timed out')
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function fakePreview(projectId: string, prompt: string): PlanPreview {
  return {
    previewToken: `plan_${Math.random().toString(36).slice(2, 10)}`,
    projectId,
    prompt,
    scope: {},
    summary: 'fake 计划摘要',
    items: [],
    totalEstimatedCostUsd: 0,
    accountStageSnapshot: {},
    warnings: [],
    okrDraft: null,
    createdAt: new Date().toISOString()
  }
}

function bindCoordinator(store: AdeStore, projectId: string, modelOverride = 'gpt-5.5'): void {
  store.setRuntimeBinding({
    agentRole: 'coordinator',
    runtimeId: 'cli_codex',
    modelOverride,
    projectId
  })
}

describe('external agent drives conversation (injected interpreter)', () => {
  it('chat returns the model reply with the generatedBy attribution', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      bindCoordinator(store, projectId)
      const bot = makeBot(store, {
        interpretConversation: async () => ({
          intent: 'chat',
          reply: '你好，我是这个项目的项目经理，有什么目标可以直接交给我。',
          goalText: null,
          control: null,
          modelUsed: 'gpt-5.5'
        })
      })

      const created = await bot.send(projectId, '在吗')
      expect(created).toHaveLength(2)
      expect(created[1].kind).toBe('text')
      expect(created[1].text).toContain('项目经理')
      expect(created[1].generatedBy).toBe('Codex · gpt-5.5')
      expect(bot.status(projectId).pendingPlanPreviewToken).toBeNull()
    } finally {
      store.close()
    }
  })

  it('goal uses the rewritten goal text for the plan path and attributes the plan card', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store, { withAccount: false })
      bindCoordinator(store, projectId)
      const planAsyncPrompts: string[] = []
      const bot = makeBot(store, {
        interpretConversation: async ({ text }) => ({
          intent: 'goal',
          goalText: `整理后的目标：${text}（3 条视频）`,
          reply: null,
          control: null,
          modelUsed: 'gpt-5.5'
        }),
        planAsync: async (_projectId, prompt) => {
          planAsyncPrompts.push(prompt)
          return fakePreview(_projectId, prompt)
        }
      })

      const created = await bot.send(projectId, '做养号视频')
      expect(planAsyncPrompts).toEqual(['整理后的目标：做养号视频（3 条视频）'])
      expect(created[1].text).toContain('正在制定计划')
      expect(created[1].generatedBy).toBeNull()

      await waitUntil(() => bot.status(projectId).state === 'idle')
      const plan = lastMessage(store, projectId)
      expect(plan.kind).toBe('plan')
      // 计划卡片由外部 Agent 制定，带上归属标注
      expect(plan.generatedBy).toBe('Codex · gpt-5.5')
      expect(plan.plan?.prompt).toBe('整理后的目标：做养号视频（3 条视频）')
    } finally {
      store.close()
    }
  })

  it('status questions still get the deterministic report even with an external agent', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      bindCoordinator(store, projectId)
      const bot = makeBot(store, {
        interpretConversation: async () => ({
          intent: 'status_question',
          reply: '模型自说自话的进展',
          goalText: null,
          control: null,
          modelUsed: 'gpt-5.5'
        })
      })

      const created = await bot.send(projectId, '现在进展如何')
      expect(created).toHaveLength(2)
      expect(created[1].kind).toBe('report')
      expect(created[1].text).toContain('项目进度报告')
      expect(created[1].text).not.toContain('模型自说自话的进展')
      expect(created[1].generatedBy).toBeNull()
    } finally {
      store.close()
    }
  })

  it('falls back to built-in rules and posts a notice when the interpreter fails', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      bindCoordinator(store, projectId)
      const bot = makeBot(store, {
        interpretConversation: async () => {
          throw new Error('CLI runtime "cli_codex" timed out after 45000ms')
        }
      })

      const created = await bot.send(projectId, '你好')
      expect(created).toHaveLength(3)
      expect(created[1].kind).toBe('text')
      expect(created[1].text).toContain('项目 Bot')
      expect(created[1].generatedBy).toBeNull()
      expect(created[2].text.startsWith(BOT_FALLBACK_NOTICE_PREFIX)).toBe(true)
      expect(created[2].text).toContain('Codex')
      expect(created[2].text).toContain('超时 45 秒')
      expect(created[2].text).toContain('这一条已按内置规则处理')
    } finally {
      store.close()
    }
  })

  it('goal falls back to the rule planner with a notice when the interpreter fails', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store, { withAccount: false })
      bindCoordinator(store, projectId)
      const bot = makeBot(store, {
        interpretConversation: async () => {
          throw new Error('CLI 未安装')
        }
      })

      const created = await bot.send(projectId, '把解压玩具做成爆款')
      // 内置规则接管：直接用规则计划器出计划卡片，随后补一条说明
      expect(created[1].kind).toBe('plan')
      expect(created[1].plan?.previewToken).toBeTruthy()
      expect(created[2].text.startsWith(BOT_FALLBACK_NOTICE_PREFIX)).toBe(true)
    } finally {
      store.close()
    }
  })

  it('treats an empty model reply on chat as a signal to use the built-in chat copy', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      bindCoordinator(store, projectId)
      const bot = makeBot(store, {
        interpretConversation: async () => ({
          intent: 'chat',
          reply: '   ',
          goalText: null,
          control: null,
          modelUsed: 'gpt-5.5'
        })
      })

      const created = await bot.send(projectId, '你好')
      expect(created[1].kind).toBe('text')
      expect(created[1].text).toContain('项目 Bot')
      expect(created[1].generatedBy).toBe('Codex · gpt-5.5')
    } finally {
      store.close()
    }
  })
})

describe('interpretWithRuntime postprocessing (cliRunnerOverride)', () => {
  function makeFakeCli(data: unknown, modelUsed: string | null) {
    const prompts: string[] = []
    const fake: typeof runStructuredCli = async (req) => {
      prompts.push(req.prompt)
      return {
        data: req.zodSchema.parse(data),
        rawOutput: '',
        modelUsed,
        durationMs: 1
      }
    }
    return { fake, prompts }
  }

  function bindingFor(): RuntimeBinding {
    return {
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      modelOverride: null,
      mediaRuntimeId: null,
      enableAiMediaGen: false,
      scope: 'project',
      updatedAt: new Date().toISOString()
    }
  }

  it('truncates a long chat reply to 500 characters and keeps the model name', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const { fake } = makeFakeCli({ intent: 'chat', reply: '长'.repeat(600), goalText: null, control: null }, 'gemini-3')
      const result = await interpretWithRuntime(store, projectId, bindingFor(), '你好', {
        dataDir: tempDir,
        cliRunnerOverride: fake
      })
      expect(result.intent).toBe('chat')
      expect([...(result.reply ?? '')].length).toBe(500)
      expect((result.reply ?? '').endsWith('…')).toBe(true)
      expect(result.modelUsed).toBe('gemini-3')
    } finally {
      store.close()
    }
  })

  it('keeps goalText for goal, drops reply for status_question, and only accepts pause/resume', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)

      const goal = await interpretWithRuntime(
        store,
        projectId,
        bindingFor(),
        '原话目标',
        {
          dataDir: tempDir,
          cliRunnerOverride: makeFakeCli(
            { intent: 'goal', reply: '不用这句', goalText: '整理后的目标', control: null },
            null
          ).fake
        }
      )
      expect(goal.intent).toBe('goal')
      expect(goal.goalText).toBe('整理后的目标')
      expect(goal.reply).toBeNull()
      // 模型没给模型名时回落到绑定里的 override（这里为 null）
      expect(goal.modelUsed).toBeNull()

      const status = await interpretWithRuntime(
        store,
        projectId,
        bindingFor(),
        '进展如何',
        {
          dataDir: tempDir,
          cliRunnerOverride: makeFakeCli(
            { intent: 'status_question', reply: '编造的进展', goalText: null, control: null },
            null
          ).fake
        }
      )
      expect(status.intent).toBe('status_question')
      expect(status.reply).toBeNull()
      expect(status.goalText).toBeNull()

      const control = await interpretWithRuntime(
        store,
        projectId,
        bindingFor(),
        '暂停一下',
        {
          dataDir: tempDir,
          cliRunnerOverride: makeFakeCli(
            { intent: 'control', reply: null, goalText: null, control: 'pause' },
            null
          ).fake
        }
      )
      expect(control.intent).toBe('control')
      expect(control.control).toBe('pause')

      // control 没带有效指令时降级为闲聊，不会误停项目
      const brokenControl = await interpretWithRuntime(
        store,
        projectId,
        bindingFor(),
        '停一下吧',
        {
          dataDir: tempDir,
          cliRunnerOverride: makeFakeCli(
            { intent: 'control', reply: '好的', goalText: null, control: null },
            null
          ).fake
        }
      )
      expect(brokenControl.intent).toBe('chat')
      expect(brokenControl.control).toBeNull()

      // goalText 缺失时用 CEO 原话
      const goalNoText = await interpretWithRuntime(
        store,
        projectId,
        bindingFor(),
        '原话目标',
        {
          dataDir: tempDir,
          cliRunnerOverride: makeFakeCli(
            { intent: 'goal', reply: null, goalText: null, control: null },
            null
          ).fake
        }
      )
      expect(goalNoText.goalText).toBe('原话目标')
    } finally {
      store.close()
    }
  })

  it('builds the conversation prompt with platform rules before the working style', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const ctx = buildConversationContext(store, projectId)
      const prompt = buildConversationPrompt(
        renderContextAsText(ctx),
        ctx.profile.name,
        ctx.profile.instructions,
        '你好'
      )
      const platformIdx = prompt.indexOf('【平台规则')
      const styleIdx = prompt.indexOf('【项目经理的工作方式】')
      expect(platformIdx).toBe(0)
      expect(styleIdx).toBeGreaterThan(platformIdx)
      expect(prompt.indexOf('冲突时以平台规则为准')).toBeGreaterThan(platformIdx)
      expect(prompt).toContain(DEFAULT_BOT_INSTRUCTIONS.split('\n')[0])
      expect(prompt).toContain('【CEO 这条消息】你好')
      expect(prompt).toContain('对话测试项目')
    } finally {
      store.close()
    }
  })

  it('leaves fallback notices out of the recent dialog so the model does not copy them', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      store.createBotMessage({ projectId, role: 'user', kind: 'text', text: '你好' })
      store.createBotMessage({
        projectId,
        role: 'bot',
        kind: 'text',
        text: `${BOT_FALLBACK_NOTICE_PREFIX}Codex（超时 45 秒）。这一条已按内置规则处理。`
      })
      store.createBotMessage({ projectId, role: 'bot', kind: 'text', text: '你好，我是项目 Bot' })

      const ctx = buildConversationContext(store, projectId)
      expect(ctx.recentMessages.map((m) => m.text)).toEqual(['你好', '你好，我是项目 Bot'])
    } finally {
      store.close()
    }
  })
})

describe('runtime binding resolution (project override > global > builtin)', () => {
  it('resolves the project override first and falls back to the global default', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId: projectA } = setupProject(store)
      const { projectId: projectB } = setupProject(store)

      // 全局默认把 creative 指到 cli_agy
      store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_agy', modelOverride: 'agy-x' })
      // 项目 A 自设覆盖为 cli_gemini
      store.setRuntimeBinding({
        agentRole: 'creative',
        runtimeId: 'cli_gemini',
        modelOverride: 'gemini-3-pro',
        projectId: projectA
      })

      const inProjectA = store.getRuntimeBinding('creative', projectA)
      expect(inProjectA.runtimeId).toBe('cli_gemini')
      expect(inProjectA.modelOverride).toBe('gemini-3-pro')
      expect(inProjectA.scope).toBe('project')

      const inProjectB = store.getRuntimeBinding('creative', projectB)
      expect(inProjectB.runtimeId).toBe('cli_agy')
      expect(inProjectB.scope).toBe('global')

      const globalBinding = store.getRuntimeBinding('creative')
      expect(globalBinding.runtimeId).toBe('cli_agy')
      expect(globalBinding.scope).toBe('global')

      // 没有任何绑定的角色回落到内置兜底，scope 仍是 global
      const fallback = store.getRuntimeBinding('compliance', projectA)
      expect(fallback.runtimeId).toBe('local_builtin')
      expect(fallback.scope).toBe('global')
    } finally {
      store.close()
    }
  })

  it('clearProjectRuntimeBinding returns to the global default and audits the change', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_claude' })
      store.setRuntimeBinding({
        agentRole: 'coordinator',
        runtimeId: 'cli_codex',
        modelOverride: 'gpt-5.5',
        projectId
      })

      const afterClear = store.clearProjectRuntimeBinding(projectId, 'coordinator')
      expect(afterClear.runtimeId).toBe('cli_claude')
      expect(afterClear.scope).toBe('global')
      expect(store.getRuntimeBinding('coordinator', projectId).scope).toBe('global')

      // 清除动作写入审计活动（actor 为 ceo）
      const logs = store.listAuditLogs(projectId, 50)
      expect(
        logs.some((l) => l.action === 'runtime.project_binding_cleared' && l.actor === 'ceo')
      ).toBe(true)

      // 项目不存在时给出明确错误
      expect(() => store.clearProjectRuntimeBinding('proj_missing', 'coordinator')).toThrow(
        'Project not found'
      )
    } finally {
      store.close()
    }
  })

  it('listRuntimeBindings marks scopes differently with and without a project', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_agy' })
      store.setRuntimeBinding({
        agentRole: 'research',
        runtimeId: 'cli_claude',
        projectId
      })

      const globalList = store.listRuntimeBindings()
      expect(globalList).toHaveLength(4)
      expect(globalList.every((b) => b.scope === 'global')).toBe(true)
      expect(globalList.find((b) => b.agentRole === 'research')?.runtimeId).toBe('cli_agy')

      const projectList = store.listRuntimeBindings(projectId)
      expect(projectList).toHaveLength(4)
      const research = projectList.find((b) => b.agentRole === 'research')!
      expect(research.runtimeId).toBe('cli_claude')
      expect(research.scope).toBe('project')
      const coordinator = projectList.find((b) => b.agentRole === 'coordinator')!
      expect(coordinator.runtimeId).toBe('local_builtin')
      expect(coordinator.scope).toBe('global')

      // 项目不存在时不能静默返回全局，直接报错
      expect(() => store.setRuntimeBinding({
        agentRole: 'coordinator',
        runtimeId: 'cli_codex',
        projectId: 'proj_missing'
      })).toThrow('Project not found')
    } finally {
      store.close()
    }
  })

  it('task executor reads the binding with the task project (call site)', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store, { withAccount: false })
      store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_agy' })
      store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_gemini', projectId })

      const task = store.createTask({
        projectId,
        taskType: 'content',
        agentRole: 'creative',
        title: '看绑定解析的创作任务'
      })

      const calls: Array<{ role: string; projectId?: string }> = []
      const original = store.getRuntimeBinding.bind(store)
      ;(store as unknown as { getRuntimeBinding: typeof original }).getRuntimeBinding = (
        role,
        pid
      ) => {
        calls.push({ role, projectId: pid })
        return original(role, pid)
      }

      // 缺 benchmark 的创作任务会进 needs_you，不会真的调 CLI，但绑定已在前面读取
      const { run } = await runTaskExecutor({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        taskId: task.id
      })
      expect(run.status).toBe('failed')
      expect(calls.some((c) => c.role === 'creative' && c.projectId === projectId)).toBe(true)
    } finally {
      store.close()
    }
  })
})

describe('bot profile storage and validation', () => {
  it('writes defaults on first read and keeps them stable afterwards', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const first = store.getBotProfile(projectId)
      expect(first.name).toBe(DEFAULT_BOT_NAME)
      expect(first.tagline).toBe(DEFAULT_BOT_TAGLINE)
      expect(first.instructions).toBe(DEFAULT_BOT_INSTRUCTIONS)
      expect(first.updatedAt).toBeTruthy()

      const row = store.db
        .prepare('SELECT * FROM bot_profiles WHERE project_id = ?')
        .get(projectId) as Record<string, unknown>
      expect(row).toBeTruthy()

      const second = store.getBotProfile(projectId)
      expect(second).toEqual(first)

      // 未配置过的项目各自有各自的默认介绍；不存在的项目直接报错
      const { projectId: other } = setupProject(store)
      expect(store.getBotProfile(other).name).toBe(DEFAULT_BOT_NAME)
      expect(() => store.getBotProfile('proj_missing')).toThrow('Project not found')
    } finally {
      store.close()
    }
  })

  it('rejects invalid updates with clear messages and persists valid ones', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      store.getBotProfile(projectId)

      expect(() =>
        store.updateBotProfile({ projectId, name: '超'.repeat(BOT_NAME_MAX_LENGTH + 1) })
      ).toThrow(/最多 24 个字符/)
      expect(() =>
        store.updateBotProfile({ projectId, name: '两\n行名字' })
      ).toThrow(/换行/)
      expect(() => store.updateBotProfile({ projectId, name: '   ' })).toThrow(/不能为空/)
      expect(() =>
        store.updateBotProfile({ projectId, tagline: '长'.repeat(BOT_TAGLINE_MAX_LENGTH + 1) })
      ).toThrow(/最多 80 个字符/)
      expect(() =>
        store.updateBotProfile({
          projectId,
          instructions: '长'.repeat(BOT_INSTRUCTIONS_MAX_LENGTH + 1)
        })
      ).toThrow(/最多 2000 个字符/)

      // 非法更新不落库
      expect(store.getBotProfile(projectId).name).toBe(DEFAULT_BOT_NAME)

      const updated = store.updateBotProfile({
        projectId,
        name: '  玩具经理  ',
        tagline: '  盯住爆款链路  ',
        instructions: '先检查素材，再出计划。'
      })
      expect(updated.name).toBe('玩具经理')
      expect(updated.tagline).toBe('盯住爆款链路')
      expect(updated.instructions).toBe('先检查素材，再出计划。')
      expect(store.getBotProfile(projectId)).toEqual(updated)

      // 部分更新：只改一个字段，其余保持
      const partial = store.updateBotProfile({ projectId, tagline: '新定位' })
      expect(partial.name).toBe('玩具经理')
      expect(partial.instructions).toBe('先检查素材，再出计划。')
    } finally {
      store.close()
    }
  })
})

describe('working style enters the CLI planner prompt after the hard constraints', () => {
  it('injects the profile instructions between the hard constraints and the context lists', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store, { withAccount: false })
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      store.updateBotProfile({
        projectId,
        name: '玩具经理',
        instructions: '先列实拍清单，再给计划；发布前必须过合规审片。'
      })

      const prompts: string[] = []
      const fake: typeof runStructuredCli = async (req) => {
        prompts.push(req.prompt)
        return {
          data: req.zodSchema.parse({
            summary: 'fake 计划',
            items: [
              {
                key: 'research_1',
                title: '竞品拆解',
                deliverable: '拆解报告',
                description: '拆一条竞品',
                taskType: 'research',
                agentRole: 'research',
                accountTrackId: null,
                skuId: null,
                skills: [],
                estimatedCostUsd: 0,
                requiresHumanConfirm: false,
                humanConfirmNote: null,
                dependsOnKey: null
              }
            ]
          }),
          rawOutput: '',
          modelUsed: 'gpt-5.5',
          durationMs: 1
        }
      }

      const preview = await previewPlanWithRuntime(
        store,
        MOCK_SKILLS,
        projectId,
        '把解压玩具做成爆款',
        undefined,
        tempDir,
        fake
      )
      expect(preview.items).toHaveLength(1)

      const prompt = prompts[0]
      const constraintIdx = prompt.indexOf('【硬约束】')
      const styleIdx = prompt.indexOf('【项目经理的工作方式】')
      expect(constraintIdx).toBeGreaterThan(-1)
      expect(styleIdx).toBeGreaterThan(constraintIdx)
      expect(prompt).toContain('（与上述硬约束冲突时以硬约束为准）')
      expect(prompt).toContain('先列实拍清单，再给计划；发布前必须过合规审片。')
      // 工作方式说明在上下文列表之前
      expect(styleIdx).toBeLessThan(prompt.indexOf('允许的活跃账号列表'))

      // 规则计划器不受介绍影响：不用 CLI 也能出计划
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'local_builtin' })
      const rulePreview = previewPlan(store, MOCK_SKILLS, projectId, '把解压玩具做成爆款')
      expect(rulePreview.items.length).toBeGreaterThan(0)
    } finally {
      store.close()
    }
  })
})

describe('attribution labels and fallback notices', () => {
  it('formats the generatedBy label with the runtime name map', () => {
    expect(runtimeDisplayName('cli_codex', 'gpt-5.5')).toBe('Codex · gpt-5.5')
    expect(runtimeDisplayName('cli_codex', null)).toBe('Codex · 默认模型')
    expect(runtimeDisplayName('cli_claude', null)).toBe('Claude · 默认模型')
    expect(runtimeDisplayName('cli_gemini', 'gemini-3')).toBe('Gemini · gemini-3')
    expect(runtimeDisplayName('cli_agy', null)).toBe('Antigravity · 默认模型')
    expect(runtimeDisplayName('cli_mmx', null)).toBe('MiniMax · 默认模型')
    expect(runtimeDisplayName('local_builtin', null)).toBe('内置规则 · 默认模型')
  })

  it('builds the fallback notice with a clear reason', () => {
    const timeoutNotice = buildFallbackNotice(
      'cli_codex',
      new Error('CLI runtime "cli_codex" timed out after 45000ms')
    )
    expect(timeoutNotice.startsWith(BOT_FALLBACK_NOTICE_PREFIX)).toBe(true)
    expect(timeoutNotice).toContain('Codex')
    expect(timeoutNotice).toContain('超时 45 秒')
    expect(timeoutNotice).toContain('这一条已按内置规则处理')

    const errorNotice = buildFallbackNotice('cli_claude', new Error('登录失效'))
    expect(errorNotice.startsWith(BOT_FALLBACK_NOTICE_PREFIX)).toBe(true)
    expect(errorNotice).toContain('Claude')
    expect(errorNotice).toContain('登录失效')
  })

  it('names the real cause from the CLI output instead of its routine warning header', () => {
    // 真机抓到的 Codex 失败输出：开头是每次都会打印的例行警告，原因在后面的 error 事件里
    const liveOutput = [
      'CLI runtime "cli_codex" exited with code 1: WARNING: This thread is configured to ask a human for approval. `codex exec` runs non-interactively and immediately rejects approval requests it receives.',
      "- To review requests yourself, run this turn from the TUI.",
      '- To disable approval prompts for this and future turns, pass `--config \'approval_policy="never"\'` to `codex exec resume`.',
      '{"type":"thread.started","thread_id":"01a26988"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Model metadata for `no-such-model-xyz` not found."}}',
      '{"type":"turn.started"}',
      '{"type":"error","message":"The \'no-such-model-xyz\' model is not supported when using Codex with a ChatGPT account."}',
      '{"type":"turn.failed","error":{"message":"The \'no-such-model-xyz\' model is not supported when using Codex with a ChatGPT account."}}'
    ].join('\n')

    const notice = buildFallbackNotice('cli_codex', new Error(liveOutput))
    expect(notice).toContain(
      "出错：The 'no-such-model-xyz' model is not supported when using Codex with a ChatGPT account）"
    )
    expect(notice).not.toContain('WARNING')
    expect(notice).not.toContain('ask a human for approval')
  })

  it('falls back to the most cause-like line when the CLI output has no error events', () => {
    expect(summarizeCliFailure('CLI runtime "cli_gemini" exited with code 1: quota exceeded for today')).toBe(
      'quota exceeded for today'
    )
    expect(summarizeCliFailure('something broke')).toBe('something broke')
    expect(summarizeCliFailure('CLI runtime "cli_agy" exited with code 1: ')).toBe('')
  })

  it('keeps the built-in chat copy pointing at goals and progress questions', () => {
    const reply = buildBuiltinChatReply('玩具经理', '你好')
    expect(reply).toContain('玩具经理')
    expect(reply).toContain('目标')
    const shortReply = buildBuiltinChatReply('玩具经理', '嗯')
    expect(shortReply).toContain('玩具经理')
    expect(shortReply).toContain('你想达成什么结果')
  })
})
