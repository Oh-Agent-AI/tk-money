import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { BotMessage, PlanPreview, RuntimeBinding, SkillMeta } from '../../shared/contracts'
import {
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BOT_TAGLINE_MAX_LENGTH,
  DEFAULT_BOT_INSTRUCTIONS,
  DEFAULT_BOT_NAME,
  DEFAULT_BOT_TAGLINE
} from '../../shared/bot-profile'
import {
  buildAgentFailureMessage,
  buildConversationPrompt,
  buildNoAgentMessage,
  buildPlanFailureMessage,
  describeCliFailure,
  interpretWithRuntime,
  REPAIRING_FORMAT_TEXT,
  runtimeDisplayName,
  summarizeCliFailure,
  type ConversationInterpreter
} from '../bot/conversation'
import { genericDocumentExecution } from '../../shared/execution'
import { REPAIRING_FORMAT_TEXT as SHARED_REPAIRING_FORMAT_TEXT } from '../../shared/bot-turn-copy'
import {
  buildConversationContext,
  renderContextAsText
} from '../bot/context'
import { createBotRuntime } from '../bot/runtime'
import { renderMemoryPromptSection, selectMemoryForPrompt } from '../memory/prompt-memory'
import { previewPlan, previewPlanWithRuntime } from '../coordinator/planner'
import { updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { StructuredCliJsonError, type runStructuredCli } from '../runtime/cli-runner'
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
  // 对话理解用例走经典路径：默认解锁后需显式关闭 Manager（§2.6）
  updateManagerSettings(store, project.id, { enabled: false })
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

  it('leaves the message unhandled and names the Agent and the reason when the interpreter fails', async () => {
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
      expect(created).toHaveLength(2)
      expect(created[1].kind).toBe('text')
      expect(created[1].text).toBe(
        '「Codex」这次没有回应（超时 45 秒），这条消息我没有处理。可以再发一次，或在上方换一个 Agent。'
      )
      expect(created[1].generatedBy).toBeNull()
      expect(created[1].actions).toEqual([])
      expect(bot.status(projectId).pendingPlanPreviewToken).toBeNull()
    } finally {
      store.close()
    }
  })

  it('never turns a failed Agent call into a plan', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store, { withAccount: false })
      bindCoordinator(store, projectId)
      let planCalls = 0
      const bot = makeBot(store, {
        interpretConversation: async () => {
          throw new Error('CLI 未安装')
        },
        planAsync: async (pid, prompt) => {
          planCalls += 1
          return fakePreview(pid, prompt)
        }
      })

      const created = await bot.send(projectId, '把解压玩具做成爆款')
      expect(created).toHaveLength(2)
      expect(created[1].kind).toBe('text')
      expect(created[1].text).toContain('这次没有回应（出错：CLI 未安装）')
      expect(planCalls).toBe(0)
      expect(store.listBotMessages(projectId).some((m) => m.kind === 'plan')).toBe(false)
      expect(store.listTasks(projectId)).toHaveLength(0)
      expect(bot.status(projectId).state).toBe('idle')
    } finally {
      store.close()
    }
  })

  it('does not answer with canned copy when the model returns nothing for chat', async () => {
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
      expect(created).toHaveLength(2)
      expect(created[1].kind).toBe('text')
      expect(created[1].text).toBe(
        '「Codex」这次没有回应（出错：没有返回回复内容），这条消息我没有处理。可以再发一次，或在上方换一个 Agent。'
      )
      // 这是系统的说明，不是模型生成的内容
      expect(created[1].generatedBy).toBeNull()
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

  it('accepts replies that omit the nullable keys (measured DSH shape)', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      // 实测（2026-12-18，DSH 账号路由）：第一条闲聊只回 intent + reply，没有 goalText / control 键；
      // nullable 只容许值为 null，键缺失会错杀成「返回的内容不符合约定格式」
      const chat = await interpretWithRuntime(store, projectId, bindingFor(), '你好', {
        dataDir: tempDir,
        cliRunnerOverride: makeFakeCli({ intent: 'chat', reply: '你好，我是「闭环验收管家」。' }, null).fake
      })
      expect(chat.intent).toBe('chat')
      expect(chat.reply).toBe('你好，我是「闭环验收管家」。')
      expect(chat.goalText).toBeNull()
      expect(chat.control).toBeNull()

      const goal = await interpretWithRuntime(store, projectId, bindingFor(), '做 3 条视频', {
        dataDir: tempDir,
        cliRunnerOverride: makeFakeCli({ intent: 'goal', goalText: '整理后的目标' }, null).fake
      })
      expect(goal.intent).toBe('goal')
      expect(goal.goalText).toBe('整理后的目标')
      expect(goal.reply).toBeNull()
    } finally {
      store.close()
    }
  })

  it('keeps goalText for goal, drops reply for status_question, and rejects a control without a command', async () => {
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

      // control 没说是暂停还是继续：等于没有给出结果，调用方会如实告诉 CEO
      await expect(
        interpretWithRuntime(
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
      ).rejects.toThrow('没有说明是暂停还是继续')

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

  it('keeps system failure notices in the recent dialog so the model knows what was not handled', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      store.createBotMessage({
        projectId,
        role: 'user',
        kind: 'text',
        text: '把解压玩具做成爆款',
        audience: 'team',
        conversationKey: `group:${projectId}`
      })
      store.createBotMessage({
        projectId,
        role: 'bot',
        kind: 'text',
        text: buildAgentFailureMessage('cli_codex', new Error('CLI 未安装')),
        audience: 'team',
        conversationKey: `group:${projectId}`
      })

      const ctx = buildConversationContext(store, projectId)
      expect(ctx.recentMessages.map((m) => m.role)).toEqual(['user', 'bot'])
      expect(ctx.recentMessages[1].text).toContain('这次没有回应')
    } finally {
      store.close()
    }
  })
})

describe('interpretWithRuntime 一次性调用路径的格式修复（spec 5.3 / 5.4）', () => {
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

  const replyIssue: z.ZodIssue = {
    code: 'invalid_type',
    expected: 'string',
    received: 'number',
    path: ['reply'],
    message: 'Expected string, received number'
  }
  const intentIssue: z.ZodIssue = {
    code: 'invalid_enum_value',
    options: ['chat', 'goal', 'status_question', 'control'],
    received: 'bogus',
    path: ['intent'],
    message: "Invalid enum value. Expected 'chat' | 'goal' | 'status_question' | 'control', received 'bogus'"
  }

  it('第一次不合格 → 带着不合格项与原输出再调一次 → 第二次合格，结果带修复标记', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const onRepairStart = vi.fn()
      const prompts: string[] = []
      const logPaths: string[] = []
      const workDirs: string[] = []
      let calls = 0
      const fake: typeof runStructuredCli = async (req) => {
        prompts.push(req.prompt)
        logPaths.push(req.logPath)
        workDirs.push(req.workDir)
        calls += 1
        if (calls === 1) {
          const err = new z.ZodError([replyIssue])
          Object.assign(err, { rawOutput: '{"intent":"chat","reply":42}' })
          throw err
        }
        return {
          data: req.zodSchema.parse({ intent: 'chat', reply: '修复后的回复' }),
          rawOutput: '{"intent":"chat","reply":"修复后的回复"}',
          modelUsed: null,
          durationMs: 1
        }
      }
      const result = await interpretWithRuntime(store, projectId, bindingFor(), '你好', {
        dataDir: tempDir,
        cliRunnerOverride: fake,
        onRepairStart
      })
      expect(result.intent).toBe('chat')
      expect(result.reply).toBe('修复后的回复')
      expect(result.repair).toMatchObject({ attempts: 2 })
      expect(result.repair?.issues[0]).toMatchObject({ path: 'reply' })
      expect(calls).toBe(2)
      expect(onRepairStart).toHaveBeenCalledTimes(1)
      // 修复提示 = 原提示词 + 不合格字段与原因 + 上一次的原文 + 只返回修正后的 JSON
      expect(prompts[1].startsWith(prompts[0])).toBe(true)
      expect(prompts[1]).toContain('你上一次的回复程序读不了')
      expect(prompts[1]).toContain('reply')
      expect(prompts[1]).toContain('{"intent":"chat","reply":42}')
      expect(prompts[1]).toContain('只返回一个合法的 JSON 对象，不要 Markdown 代码块')
      // 工作目录 join(workDir, 'repair')，日志另起一个文件
      expect(workDirs[1]).toBe(join(workDirs[0], 'repair'))
      expect(logPaths[1]).not.toBe(logPaths[0])
      expect(logPaths[1]).toContain('repair')
    } finally {
      store.close()
    }
  })

  it('两次都不合格才报错：错误带字段与修复标记，文案含字段名和「让它改了一次仍不对」', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      let calls = 0
      const fake: typeof runStructuredCli = async (req) => {
        req.prompt.length // 保持与真实调用同样的入参形状
        calls += 1
        const err = new z.ZodError([calls === 1 ? replyIssue : intentIssue])
        Object.assign(err, { rawOutput: calls === 1 ? '{"intent":"chat","reply":42}' : '{"intent":"bogus"}' })
        throw err
      }
      const err = await interpretWithRuntime(store, projectId, bindingFor(), '你好', {
        dataDir: tempDir,
        cliRunnerOverride: fake
      }).catch((caught: unknown) => caught)
      expect(err).toBeInstanceOf(Error)
      const failure = err as Error & { repairedOnce?: boolean }
      expect(failure.repairedOnce).toBe(true)
      expect(describeCliFailure(failure)).toBe(
        '返回的内容里 intent 一项不合格，让它改了一次仍不对'
      )
      expect(calls).toBe(2)
    } finally {
      store.close()
    }
  })

  it('要闲聊却没有回复也会修一次：第二次给出回复，修复记录定位到 reply', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const prompts: string[] = []
      let calls = 0
      const fake: typeof runStructuredCli = async (req) => {
        prompts.push(req.prompt)
        calls += 1
        const good = calls === 1 ? { intent: 'chat' } : { intent: 'chat', reply: '补上的回复' }
        return {
          data: req.zodSchema.parse(good),
          rawOutput: JSON.stringify(good),
          modelUsed: null,
          durationMs: 1
        }
      }
      const result = await interpretWithRuntime(store, projectId, bindingFor(), '你好', {
        dataDir: tempDir,
        cliRunnerOverride: fake
      })
      expect(result.reply).toBe('补上的回复')
      expect(result.repair).toMatchObject({ attempts: 2 })
      expect(result.repair?.issues[0]).toMatchObject({ path: 'reply' })
      expect(calls).toBe(2)
      expect(prompts[1]).toContain('reply')
    } finally {
      store.close()
    }
  })

  it('超时不触发修复：只有一次调用', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      let calls = 0
      const failing: typeof runStructuredCli = async () => {
        calls += 1
        throw new Error('CLI runtime "cli_codex" timed out after 45000ms')
      }
      await expect(
        interpretWithRuntime(store, projectId, bindingFor(), '你好', {
          dataDir: tempDir,
          cliRunnerOverride: failing
        })
      ).rejects.toThrow('timed out')
      expect(calls).toBe(1)
    } finally {
      store.close()
    }
  })

  it('失败文案说出第一处不合格的字段；取不出 JSON 说不是 JSON；界面状态文案只留常量', () => {
    expect(
      describeCliFailure(new z.ZodError([{ ...replyIssue, path: ['goalText'] }]))
    ).toBe('返回的内容里 goalText 一项不合格')
    expect(describeCliFailure(new z.ZodError([]))).toBe('返回的内容不符合约定格式')
    expect(describeCliFailure(new StructuredCliJsonError('Failed to extract valid JSON'))).toBe(
      '返回的内容不是 JSON'
    )
    // 常量住在共享模块 bot-turn-copy.ts，conversation.ts 只是再导出：两边必须同一份
    expect(REPAIRING_FORMAT_TEXT).toBe(SHARED_REPAIRING_FORMAT_TEXT)
    expect(REPAIRING_FORMAT_TEXT).toBe('正在让 Agent 修正格式')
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

  it('persists effort, keeps it across model changes, and drops it when the runtime changes', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)

      store.setRuntimeBinding({
        agentRole: 'coordinator',
        runtimeId: 'cli_codex',
        modelOverride: 'gpt-5.5',
        effort: 'high',
        projectId
      })
      const scoped = store.getRuntimeBinding('coordinator', projectId)
      expect(scoped.effort).toBe('high')
      expect(scoped.scope).toBe('project')

      // 同运行时就改模型：不传 effort 视为保留
      store.setRuntimeBinding({
        agentRole: 'coordinator',
        runtimeId: 'cli_codex',
        modelOverride: 'gpt-5.6-sol',
        projectId
      })
      expect(store.getRuntimeBinding('coordinator', projectId).effort).toBe('high')

      // 换运行时且不传 effort：不同 CLI 档位不通用，必须清空
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_claude', projectId })
      expect(store.getRuntimeBinding('coordinator', projectId).effort).toBeNull()

      // 全局默认同样支持 effort
      store.setRuntimeBinding({
        agentRole: 'creative',
        runtimeId: 'cli_claude',
        effort: 'max'
      })
      expect(store.getRuntimeBinding('creative').effort).toBe('max')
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
                dependsOnKey: null,
                execution: { mode: 'agent', executorId: 'video_research', runtimeId: null, inputArtifactIds: [], expectedOutputs: [{ key: 'blueprint', kind: 'structured_data', required: true, acceptanceCriteria: [] }] }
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

      // 规则计划器只作为参考基线交给 Agent，本身不受介绍影响
      const rulePreview = previewPlan(store, MOCK_SKILLS, projectId, '把解压玩具做成爆款')
      expect(rulePreview.items.length).toBeGreaterThan(0)
    } finally {
      store.close()
    }
  })

  it('REL-06：提案里需要原生会话的任务绑定了 resumable CLI（cli_zcode）时，规划器预检也触发它的适配器验证', async () => {
    // 预检只在宿主策略为 when_verified 时进行
    const previousPolicy = process.env.ADE_NATIVE_SESSION_HOST_SELECTION
    process.env.ADE_NATIVE_SESSION_HOST_SELECTION = 'when_verified'
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store, { withAccount: false })
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_zcode' })
      const fake: typeof runStructuredCli = async (req) => ({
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
              dependsOnKey: null,
              // 有界的工具预算：这份契约需要原生会话
              execution: {
                ...genericDocumentExecution(),
                maxToolTurns: 4
              }
            }
          ]
        }),
        rawOutput: '',
        modelUsed: 'fake-model',
        durationMs: 1
      })
      const verified: string[] = []
      const sessions = {
        sessionAdapterFingerprint: (runtimeId: string) =>
          runtimeId === 'cli_zcode'
            ? { runtime: 'cli_zcode', adapterVersion: 'zcode-app-server-session/v1', os: 'darwin', configDigest: 'digest-zcode' }
            : null,
        verifyAdapter: async (runtimeId: string) => {
          verified.push(runtimeId)
          throw new Error('探测由宿主替身接管：这里只关心它有没有被触发')
        }
      } as unknown as Parameters<typeof previewPlanWithRuntime>[7]

      // 探测失败：预览被拒，原因如实说明缺的是宿主验证记录（失败即拒，不回退到别的执行路径）
      await expect(
        previewPlanWithRuntime(store, MOCK_SKILLS, projectId, '把解压玩具做成爆款', undefined, tempDir, fake, sessions)
      ).rejects.toThrow(/RUNTIME_UNAVAILABLE.*cli_zcode 没有宿主已验证的 native_session 能力记录/)
      // 只认常驻驱动的旧过滤会漏掉 cli_zcode：它的验证记录永远只能靠别处写入
      expect(verified).toEqual(['cli_zcode'])
    } finally {
      if (previousPolicy === undefined) delete process.env.ADE_NATIVE_SESSION_HOST_SELECTION
      else process.env.ADE_NATIVE_SESSION_HOST_SELECTION = previousPolicy
      store.close()
    }
  })

  it('refuses to plan without a usable Agent and does not downgrade when the Agent fails', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store, { withAccount: false })
      const failing: typeof runStructuredCli = async () => {
        throw new Error('CLI runtime "cli_codex" exited with code 1: login required')
      }
      const plan = () =>
        previewPlanWithRuntime(
          store,
          MOCK_SKILLS,
          projectId,
          '把解压玩具做成爆款',
          undefined,
          tempDir,
          failing
        )

      // 没有可用的主 Agent：不出计划，也不会落到规则计划器
      await expect(plan()).rejects.toThrow('Bot 没有接入可用的 Agent')
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_mmx' })
      await expect(plan()).rejects.toThrow('Bot 没有接入可用的 Agent')

      // 主 Agent 制定失败：原样抛出，不降级成模板计划
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      await expect(plan()).rejects.toThrow('exited with code 1')
      expect(buildPlanFailureMessage(new Error('CLI runtime "cli_codex" exited with code 1: login required'))).toBe(
        '计划制定失败：出错：login required。可以点击「重试规划」，或在聊天右上角「配置」中切换管家引擎。'
      )
      expect(
        buildPlanFailureMessage(new Error('CLI runtime "cli_codex" timed out after 180000ms'))
      ).toBe('计划制定失败：超时 180 秒。可以点击「重试规划」，或在聊天右上角「配置」中切换管家引擎。')

      // Agent 返回的计划不合法：给 CEO 看一句人话，而不是 zod 的报错
      const malformed: typeof runStructuredCli = async (req) => {
        return {
          data: req.zodSchema.parse({ summary: '只有摘要，没有任务' }),
          rawOutput: '',
          modelUsed: null,
          durationMs: 1
        }
      }
      await expect(
        previewPlanWithRuntime(
          store,
          MOCK_SKILLS,
          projectId,
          '把解压玩具做成爆款',
          undefined,
          tempDir,
          malformed
        )
      ).rejects.toThrow('Agent 返回的计划格式不合法')
    } finally {
      store.close()
    }
  })

  it('injects project memory into the planner prompt with the same section as the chat prompt (2026-12-14 review P1)', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store, { withAccount: false })
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      store.createProjectMemory({
        projectId,
        content: '口播一律用真人声，不用 AI 声音',
        source: 'ceo',
        createdAt: '2026-12-14T10:00:00.000Z'
      })
      store.createProjectMemory({
        projectId,
        content: '完播率优先于点赞数',
        source: 'retro',
        createdAt: '2026-12-14T09:00:00.000Z'
      })
      // 超出提示词上限的旧条目不进计划
      for (let i = 1; i <= 40; i++) {
        store.createProjectMemory({
          projectId,
          content: `旧经验${i}`,
          source: 'retro',
          createdAt: `2026-12-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`
        })
      }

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
                dependsOnKey: null,
                execution: { mode: 'agent', executorId: 'video_research', runtimeId: null, inputArtifactIds: [], expectedOutputs: [{ key: 'blueprint', kind: 'structured_data', required: true, acceptanceCriteria: [] }] }
              }
            ]
          }),
          rawOutput: '',
          modelUsed: 'gpt-5.5',
          durationMs: 1
        }
      }
      await previewPlanWithRuntime(store, MOCK_SKILLS, projectId, '安排下周内容', undefined, tempDir, fake)
      expect(prompts).toHaveLength(1)
      const prompt = prompts[0]
      // 与对话提示词同一段记忆渲染
      expect(prompt).toContain('【CEO 交代和复盘确认的事】')
      expect(prompt).toContain('- （CEO 交代，')
      expect(prompt).toContain('口播一律用真人声，不用 AI 声音')
      expect(prompt).toContain('- （复盘记忆（待确认），')
      // 位置：硬约束与工作方式之后，允许账号列表之前
      const memoryIdx = prompt.indexOf('【CEO 交代和复盘确认的事】')
      expect(memoryIdx).toBeGreaterThan(prompt.indexOf('【硬约束】'))
      expect(memoryIdx).toBeLessThan(prompt.indexOf('允许的活跃账号列表'))
      // 记忆这一段在对话与计划里逐字相同：都用 renderMemoryPromptSection 独立渲染比对
      const chatText = renderContextAsText(
        buildConversationContext(store, projectId, { recent: 'none' })
      )
      const memoryBlock = renderMemoryPromptSection(
        selectMemoryForPrompt(store.listProjectMemory(projectId)),
        { store }
      )
      expect(prompt).toContain(memoryBlock)
      expect(chatText).toContain(memoryBlock)
    } finally {
      store.close()
    }
  })
})

describe('attribution labels and system messages', () => {
  it('formats the generatedBy label with the runtime name map', () => {
    expect(runtimeDisplayName('cli_codex', 'gpt-5.5')).toBe('Codex · gpt-5.5')
    expect(runtimeDisplayName('cli_codex', null)).toBe('Codex · 默认模型')
    expect(runtimeDisplayName('cli_claude', null)).toBe('Claude · 默认模型')
    expect(runtimeDisplayName('cli_gemini', 'gemini-3')).toBe('Gemini · gemini-3')
    expect(runtimeDisplayName('cli_agy', null)).toBe('Antigravity · 默认模型')
    expect(runtimeDisplayName('cli_mmx', null)).toBe('MiniMax · 默认模型')
  })

  it('builds the no-Agent and failure messages with the bot or agent name and a clear reason', () => {
    expect(buildNoAgentMessage('闭环验收管家')).toBe(
      '「闭环验收管家」尚未配置 AI 引擎，暂时无法理解消息。请点击右下角引擎选择器或前往成员资料完成配置。'
    )

    const timeoutMessage = buildAgentFailureMessage(
      'cli_codex',
      new Error('CLI runtime "cli_codex" timed out after 45000ms')
    )
    expect(timeoutMessage).toBe(
      '「Codex」这次没有回应（超时 45 秒），这条消息我没有处理。可以再发一次，或在上方换一个 Agent。'
    )
    expect(
      buildAgentFailureMessage('cli_claude', new Error('CLI runtime "cli_claude" is not installed or could not be resolved'))
    ).toContain('（本机找不到这个 Agent，可能没有安装）')
    // zod 的报错是一大段 JSON，不直接给 CEO 看
    expect(buildAgentFailureMessage('cli_codex', new z.ZodError([]))).toContain(
      '（返回的内容不符合约定格式）'
    )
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

    const message = buildAgentFailureMessage('cli_codex', new Error(liveOutput))
    expect(message).toContain(
      "这次没有回应（出错：The 'no-such-model-xyz' model is not supported when using Codex with a ChatGPT account）"
    )
    expect(message).not.toContain('WARNING')
    expect(message).not.toContain('ask a human for approval')
    expect(describeCliFailure('登录失效')).toBe('出错：登录失效')
  })

  it('falls back to the most cause-like line when the CLI output has no error events', () => {
    expect(summarizeCliFailure('CLI runtime "cli_gemini" exited with code 1: quota exceeded for today')).toBe(
      'quota exceeded for today'
    )
    expect(summarizeCliFailure('something broke')).toBe('something broke')
    expect(summarizeCliFailure('CLI runtime "cli_agy" exited with code 1: ')).toBe('')
  })
})
