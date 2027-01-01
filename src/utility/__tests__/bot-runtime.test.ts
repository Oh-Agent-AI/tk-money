import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {
  AgentRole,
  AgentRun,
  AgentRunStatus,
  BotMessage,
  CreateTaskInput,
  OkrDraft,
  PlanPreview,
  SkillMeta,
  Task,
  TaskStatus
} from '../../shared/contracts'
import { applyBotAction } from '../bot/actions'
import type { ConversationInterpreter, InterpretResult } from '../bot/conversation'
import { buildAction } from '../bot/messages'
import { computePreFlightIssues } from '../bot/preflight'
import { createBotRuntime } from '../bot/runtime'
import { pickReadyTask } from '../bot/task-selection'
import { runWorkflowLoop, type BotTaskRunner } from '../bot/workflow'
import { previewPlan } from '../coordinator/planner'
import { updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { createOkrRuntime } from '../okr/service'
import { getToolSpec } from '../tools/tool-registry'
import { genericDocumentExecution, videoExecution } from '../../shared/execution'

let tempDir: string

function sha256Of(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-bot-'))
  writeFileSync(join(tempDir, 'clip.mp4'), 'mock-mp4-binary')
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

const MOCK_SKILLS: SkillMeta[] = ['platform-tiktok', 'category-toy'].map((id) => ({
  id,
  name: id,
  description: `Mock skill ${id}`,
  scope: 'custom' as const,
  filePath: `/skills/${id}/SKILL.md`,
  platforms: ['tiktok' as const],
  stages: ['selling' as const],
  content: `# ${id}`
}))

function setupProject(
  store: AdeStore,
  options?: { budgetMonthlyUsd?: number; withAccount?: boolean }
): { projectId: string; accountId: string; skuId: string } {
  const project = store.createProject({
    name: 'Bot 测试项目',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: options?.budgetMonthlyUsd ?? 500
  })
  // 本文件的对话用例全部走经典四意图路径：默认解锁后需显式关闭 Manager（§2.6）
  updateManagerSettings(store, project.id, { enabled: false })
  const account =
    options?.withAccount === false
      ? null
      : store.createAccountTrack({
          projectId: project.id,
          name: 'TK-Selling-01',
          platform: 'tiktok',
          accountKind: 'tiktok_marketing',
          stage: 'selling'
        })
  const sku = store.createSku({ projectId: project.id, code: 'SKU-A', name: '解压玩具', tier: 'S' })
  return { projectId: project.id, accountId: account?.id ?? '', skuId: sku.id }
}

function createTask(
  store: AdeStore,
  projectId: string,
  input: Partial<CreateTaskInput> & { agentRole: AgentRole; title: string }
): Task {
  return store.createTask({ projectId, taskType: 'general', ...input })
}

function setTaskStatus(
  store: AdeStore,
  taskId: string,
  status: TaskStatus,
  extra?: {
    blockedReason?: string
    errorMessage?: string
    outputSummary?: string
    targetArtifactId?: string
  }
): Task {
  store.db
    .prepare(
      `UPDATE tasks
       SET status = ?,
           blocked_reason = COALESCE(?, blocked_reason),
           error_message = COALESCE(?, error_message),
           output_summary = COALESCE(?, output_summary),
           target_artifact_id = COALESCE(?, target_artifact_id),
           updated_at = ?
       WHERE id = ?`
    )
    .run(
      status,
      extra?.blockedReason ?? null,
      extra?.errorMessage ?? null,
      extra?.outputSummary ?? null,
      extra?.targetArtifactId ?? null,
      new Date().toISOString(),
      taskId
    )
  return store.getTask(taskId)!
}

function fakeRun(store: AdeStore, task: Task, status: AgentRunStatus): AgentRun {
  return store.createAgentRun({
    taskId: task.id,
    projectId: task.projectId,
    agentRole: task.agentRole,
    status
  })
}

type FakeBehavior = (args: { store: AdeStore; taskId: string }) => void

function createFakeRunner(behaviors: FakeBehavior[] = []): {
  runner: BotTaskRunner
  taskIds: string[]
} {
  const taskIds: string[] = []
  let call = 0
  const runner: BotTaskRunner = async ({ store, taskId }) => {
    taskIds.push(taskId)
    const behavior: FakeBehavior =
      behaviors[call] ??
      (({ store, taskId }) => {
        setTaskStatus(store, taskId, 'done', { outputSummary: 'fake 完成' })
      })
    call += 1
    behavior({ store, taskId })
    const task = store.getTask(taskId)!
    const runStatus: AgentRunStatus =
      task.status === 'failed' || task.status === 'needs_you' ? 'failed' : 'succeeded'
    return { task, run: fakeRun(store, task, runStatus) }
  }
  return { runner, taskIds }
}

/**
 * 测试用的主 Agent：把固定句子映射到意图，其余一律当下目标。
 * 这只是给用例排脚本，不是关键词判断；真的去调 CLI 的用例在 bot-conversation.test.ts。
 */
const AGENT_SCRIPT: Record<string, Pick<InterpretResult, 'intent'> & Partial<InterpretResult>> = {
  '现在的进度怎么样？': { intent: 'status_question' },
  现在进展如何: { intent: 'status_question' },
  你好: { intent: 'chat', reply: '你好，我是项目 Bot。' },
  谢谢: { intent: 'chat', reply: '不客气。' },
  先暂停: { intent: 'control', control: 'pause' },
  继续执行: { intent: 'control', control: 'resume' },
  恢复执行: { intent: 'control', control: 'resume' }
}

function scriptedResult(text: string): InterpretResult {
  const empty: InterpretResult = {
    intent: 'goal',
    goalText: text,
    reply: null,
    control: null,
    modelUsed: null
  }
  return { ...empty, goalText: null, ...AGENT_SCRIPT[text] }
}

function fakeInterpreter(): ConversationInterpreter {
  return async ({ text }) => scriptedResult(text)
}

/** 给项目绑一个主 Agent：Bot 只经 Agent 理解消息，没绑就只会回复「还没有接入 Agent」 */
function bindTestAgent(store: AdeStore, projectId?: string): void {
  store.setRuntimeBinding({
    agentRole: 'coordinator',
    runtimeId: 'cli_agy',
    ...(projectId ? { projectId } : {})
  })
}

interface MakeRuntimeOptions {
  /** 默认绑定测试用的主 Agent */
  bindAgent?: boolean
  interpret?: ConversationInterpreter
  runTask?: BotTaskRunner
}

function makeRuntime(
  store: AdeStore,
  behaviors: FakeBehavior[] = [],
  options: MakeRuntimeOptions = {}
) {
  const fake = createFakeRunner(behaviors)
  const guardrails = new GuardrailEngine(store, getToolSpec)
  if (options.bindAgent !== false) {
    bindTestAgent(store)
  }
  const bot = createBotRuntime({
    store,
    guardrails,
    dataDir: tempDir,
    getSkills: () => MOCK_SKILLS,
    runTask: options.runTask ?? fake.runner,
    interpretConversation: options.interpret ?? fakeInterpreter(),
    // 用规则计划器的结果冒充主 Agent 制定出的计划，测试不去调 CLI
    planAsync: async (pid, text) => previewPlan(store, MOCK_SKILLS, pid, text)
  })
  return { bot, taskIds: fake.taskIds }
}

/** 发一个目标并等计划卡片出来（主 Agent 制定计划是异步的） */
async function sendGoal(
  bot: ReturnType<typeof makeRuntime>['bot'],
  store: AdeStore,
  projectId: string,
  text: string
): Promise<BotMessage> {
  const created = await bot.send(projectId, text)
  expect(created).toHaveLength(2)
  expect(created[1].kind).toBe('text')
  expect(created[1].text).toContain('正在制定计划')
  await waitUntil(() => bot.status(projectId).state === 'idle')
  const plan = lastMessage(store, projectId)
  expect(plan.kind).toBe('plan')
  return plan
}

function lastMessage(store: AdeStore, projectId: string): BotMessage {
  const messages = store.listBotMessages(projectId)
  expect(messages.length).toBeGreaterThan(0)
  return messages[messages.length - 1]
}

function fakePreview(projectId: string, token: string): PlanPreview {
  return {
    previewToken: token,
    projectId,
    prompt: '测试目标',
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

async function waitUntil(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitUntil timed out')
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('bot conversation goes through the main agent only', () => {
  it('tells the CEO to pick an Agent when none is bound, and calls nothing', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      let interpretCalls = 0
      let planCalls = 0
      const bot = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        getSkills: () => MOCK_SKILLS,
        interpretConversation: async () => {
          interpretCalls += 1
          return scriptedResult('把解压玩具做成爆款')
        },
        planAsync: async () => {
          planCalls += 1
          return fakePreview(projectId, 'plan_should_not_exist')
        }
      })

      const created = await bot.send(projectId, '把解压玩具做成爆款')
      expect(created).toHaveLength(2)
      expect(created[1].kind).toBe('text')
      expect(created[1].text).toBe(
        '尚未配置 Manager 引擎。请先在项目配置中选择可用的 Runtime，再开始回合。'
      )
      expect(created[1].actions).toEqual([])
      expect(created[1].plan).toBeNull()
      expect(created[1].generatedBy).toBeNull()
      expect(bot.status(projectId).pendingPlanPreviewToken).toBeNull()
      expect(store.listTasks(projectId)).toHaveLength(0)
      expect(interpretCalls).toBe(0)
      expect(planCalls).toBe(0)
    } finally {
      store.close()
    }
  })

  it('treats the built-in engine and the MiniMax media runtime as having no Agent', async () => {
    for (const runtimeId of ['local_builtin', 'cli_mmx'] as const) {
      const store = new AdeStore(':memory:')
      try {
        const { projectId } = setupProject(store)
        store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId })
        const { bot } = makeRuntime(store, [], { bindAgent: false })

        const created = await bot.send(projectId, '你好')
        expect(created[1].text).toContain('不能用于推理回合')
        expect(bot.status(projectId).pendingPlanPreviewToken).toBeNull()
      } finally {
        store.close()
      }
    }
  })

  it('leaves the message unhandled when the Agent gives no usable result, and says why', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const { bot } = makeRuntime(store, [], {
        interpret: async () => {
          throw new Error('CLI runtime "cli_agy" timed out after 45000ms')
        }
      })

      const created = await bot.send(projectId, '把解压玩具做成爆款')
      expect(created).toHaveLength(2)
      expect(created[1].kind).toBe('text')
      expect(created[1].text).toBe(
        '「Antigravity」这次没有回应（超时 45 秒），这条消息我没有处理。可以再发一次，或在上方换一个 Agent。'
      )
      expect(created[1].plan).toBeNull()
      expect(created[1].actions).toEqual([])
      expect(bot.status(projectId).pendingPlanPreviewToken).toBeNull()
      expect(store.listTasks(projectId)).toHaveLength(0)
      expect(store.getBotState(projectId)?.paused).toBe(false)
    } finally {
      store.close()
    }
  })

  it('replies to chat with the model reply, attributed, and never creates a plan', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const { bot } = makeRuntime(store)
      for (const [text, reply] of [
        ['你好', '你好，我是项目 Bot。'],
        ['谢谢', '不客气。']
      ] as const) {
        const created = await bot.send(projectId, text)
        expect(created).toHaveLength(2)
        expect(created[1].kind).toBe('text')
        expect(created[1].text).toBe(reply)
        expect(created[1].generatedBy).toBe('Antigravity · 默认模型')
        expect(created[1].plan).toBeNull()
        expect(bot.status(projectId).pendingPlanPreviewToken).toBeNull()
        expect(store.listTasks(projectId)).toHaveLength(0)
      }
    } finally {
      store.close()
    }
  })

  it('pauses through conversation control and resumes once unpaused', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const { bot } = makeRuntime(store)

      const paused = await bot.send(projectId, '先暂停')
      expect(paused[1].kind).toBe('text')
      expect(paused[1].text).toContain('已暂停')
      expect(paused[1].actions.map((a) => a.type)).toEqual(['resume'])
      expect(store.getBotState(projectId)?.paused).toBe(true)

      // 暂停中下目标只会拿到恢复卡片，项目保持暂停
      const whilePaused = await bot.send(projectId, '再做 3 条视频')
      expect(whilePaused[1].text).toContain('已暂停')
      expect(whilePaused[1].actions.map((a) => a.type)).toEqual(['resume'])
      expect(store.getBotState(projectId)?.paused).toBe(true)
      expect(store.listTasks(projectId)).toHaveLength(0)

      // 暂停中问进展仍然出报告
      const report = await bot.send(projectId, '现在进展如何')
      expect(report[1].kind).toBe('report')

      // 暂停中再要求暂停：不重复暂停，仍然给出恢复入口
      const pausedAgain = await bot.send(projectId, '先暂停')
      expect(pausedAgain[1].text).toContain('已经是暂停状态')
      expect(pausedAgain[1].actions.map((a) => a.type)).toEqual(['resume'])
      expect(store.getBotState(projectId)?.paused).toBe(true)

      // 暂停中说一句「继续执行」直接恢复，不必去点卡片
      const resumed = await bot.send(projectId, '继续执行')
      expect(resumed[1].text).toContain('已恢复执行')
      expect(store.getBotState(projectId)?.paused).toBe(false)
      await waitUntil(() => bot.status(projectId).state === 'idle')
    } finally {
      store.close()
    }
  })

  it('执行中只拒新目标：每条消息都经主 Agent 理解，问进展、打招呼、暂停照常处理', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store, { withAccount: false })
      let interpretCalls = 0
      let releaseRun: () => void = () => undefined
      bindTestAgent(store)
      const busyBot = createBotRuntime({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        getSkills: () => MOCK_SKILLS,
        planAsync: async (pid, text) => previewPlan(store, MOCK_SKILLS, pid, text),
        interpretConversation: async ({ text }) => {
          interpretCalls += 1
          return scriptedResult(text)
        },
        // 执行器一直挂着，直到测试放行，保证这一段里项目处于执行中
        runTask: async ({ store: runStore, taskId }) => {
          await new Promise<void>((resolve) => {
            releaseRun = resolve
          })
          setTaskStatus(runStore, taskId, 'done', { outputSummary: 'fake 完成' })
          const task = runStore.getTask(taskId)!
          return { task, run: fakeRun(runStore, task, 'succeeded') }
        }
      })

      await busyBot.send(projectId, '做一轮竞品拆解并规划冷启动')
      await waitUntil(() => busyBot.status(projectId).state === 'idle')
      const planMessage = lastMessage(store, projectId)
      expect(planMessage.kind).toBe('plan')
      await busyBot.act(projectId, planMessage.id, planMessage.actions[0].id)
      await waitUntil(() => busyBot.status(projectId).state === 'running')

      const greeting = await busyBot.send(projectId, '你好')
      expect(greeting[1].text).toBe('你好，我是项目 Bot。')
      const statusReply = await busyBot.send(projectId, '现在进展如何')
      expect(statusReply[1].kind).toBe('report')
      // 没暂停时说「继续」不会谎称已恢复
      const notPaused = await busyBot.send(projectId, '恢复执行')
      expect(notPaused[1].text).toContain('没有暂停')
      const rejected = await busyBot.send(projectId, '再做一个目标')
      expect(rejected[1].text).toContain('当前已有执行中的计划')
      expect(rejected[1].plan).toBeNull()
      // 连同最初那个目标，每条消息都调了一次主 Agent
      expect(interpretCalls).toBe(5)

      // 挡回的话术叫人「先暂停」，所以执行中必须真的能在对话里暂停
      const paused = await busyBot.send(projectId, '先暂停')
      expect(paused[1].text).toContain('已暂停')
      expect(store.getBotState(projectId)?.paused).toBe(true)
      expect(interpretCalls).toBe(6)

      releaseRun()
      // 等执行循环收尾后再关库，否则循环会在已关闭的数据库上写进度
      store.setBotPaused(projectId, false)
      await waitUntil(() => busyBot.status(projectId).state !== 'running')
    } finally {
      store.close()
    }
  })

  it('reads the project state after the Agent returns, not before it is asked', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store, { withAccount: false })
      let releaseInterpret: () => void = () => undefined
      let interpretStarted: () => void = () => undefined
      const started = new Promise<void>((resolve) => {
        interpretStarted = resolve
      })
      const { bot } = makeRuntime(store, [], {
        interpret: async ({ text }) => {
          // 这次调用挂起：等测试把项目暂停之后，主 Agent 才返回「下目标」
          if (text === '再做一轮') {
            interpretStarted()
            await new Promise<void>((resolve) => {
              releaseInterpret = resolve
            })
          }
          return scriptedResult(text)
        }
      })

      const pending = bot.send(projectId, '再做一轮')
      await started
      await bot.pause(projectId)
      releaseInterpret()
      const created = await pending

      expect(created[1].kind).toBe('text')
      expect(created[1].text).toContain('已暂停')
      expect(created[1].actions.map((a) => a.type)).toEqual(['resume'])
      expect(bot.status(projectId).pendingPlanPreviewToken).toBeNull()
      expect(store.listBotMessages(projectId).some((m) => m.kind === 'plan')).toBe(false)
    } finally {
      store.close()
    }
  })
})

describe('bot pre-flight checks', () => {
  it('flags missing SKU material as blocking and unsupported executors as warnings', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const preview = previewPlan(store, MOCK_SKILLS, projectId, '把解压玩具做成爆款')
      const issues = computePreFlightIssues(store, preview)

      expect(issues.some((i) => i.kind === 'material' && i.blocking)).toBe(true)
      expect(issues.some((i) => i.kind === 'runtime' && !i.blocking)).toBe(true)
      expect(issues.some((i) => i.kind === 'budget')).toBe(false)
    } finally {
      store.close()
    }
  })

  it('only warns about missing SKU footage when the declared delivery needs real footage (HC-01)', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const preview = previewPlan(store, MOCK_SKILLS, projectId, '把解压玩具做成爆款')
      const content = preview.items.find((item) => item.taskType === 'content' && item.skuId)!
      expect(content).toBeTruthy()
      const withDelivery = (item: Partial<PlanPreview['items'][number]>): PlanPreview => ({
        ...preview,
        items: [{ ...content, ...item }]
      })

      // 同一 SKU 的纯文案/文档交付不需要实拍，不能因为 taskType=content 与 skuId 就阻断。
      const text = withDelivery({
        title: '法语商品文案',
        deliverable: '法语文案文档',
        agentRole: 'coordinator',
        taskType: 'content',
        execution: genericDocumentExecution()
      })
      expect(computePreFlightIssues(store, text).some((issue) => issue.kind === 'material')).toBe(false)

      // 显式依赖真实画面的视频复刻仍要指出缺少实拍素材，而且保持 blocking 语义。
      const video = withDelivery({
        title: '实拍商品复刻',
        agentRole: 'creative',
        taskType: 'content',
        execution: videoExecution('video_replication')
      })
      const material = computePreFlightIssues(store, video).find((issue) => issue.kind === 'material')
      expect(material?.blocking).toBe(true)
      expect(material?.message).toContain('缺少 SKU')
      expect(material?.message).toContain('实拍素材')

      // 历史无 execution 行仍按原 creative→video_replication 规则保守提示。
      const legacy = withDelivery({
        title: '历史视频任务',
        agentRole: 'creative',
        taskType: 'content',
        execution: undefined
      })
      expect(computePreFlightIssues(store, legacy).some((issue) => issue.kind === 'material')).toBe(true)
    } finally {
      store.close()
    }
  })

  it('flags setup/paused accounts as blocking', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      store.createAccountTrack({
        projectId,
        name: 'TK-Setup-02',
        platform: 'tiktok',
        accountKind: 'tiktok_official',
        stage: 'setup'
      })
      const preview = previewPlan(store, MOCK_SKILLS, projectId, '把解压玩具做成爆款')
      const issues = computePreFlightIssues(store, preview)
      expect(issues.some((i) => i.kind === 'account' && i.blocking)).toBe(true)
    } finally {
      store.close()
    }
  })

  it('blocks the plan when the estimate exceeds the remaining monthly budget', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store, { budgetMonthlyUsd: 1 })
      const preview = previewPlan(store, MOCK_SKILLS, projectId, '把解压玩具做成爆款')
      const issues = computePreFlightIssues(store, preview)
      const budget = issues.find((i) => i.kind === 'budget')
      expect(budget?.blocking).toBe(true)
    } finally {
      store.close()
    }
  })

  it('flags a research task with no reasoning Agent bound as a blocking runtime issue', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const preview = previewPlan(store, MOCK_SKILLS, projectId, '做一轮竞品拆解并规划冷启动')
      expect(preview.items.some((item) => item.taskType === 'research')).toBe(true)

      // 默认绑定是 local_builtin：拆解会停下来等人，必须在确认计划前说清楚
      const blockingRuntime = computePreFlightIssues(store, preview).find(
        (i) => i.kind === 'runtime' && i.blocking
      )
      expect(blockingRuntime?.message).toBe(
        '计划里的竞品拆解需要模型：请先在设置里为「调研」角色绑定可用的 Agent，否则拆解任务会停下来等你。'
      )

      // 媒体运行时 cli_mmx 同样不算「绑了模型」
      store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_mmx' })
      expect(
        computePreFlightIssues(store, preview).some((i) => i.kind === 'runtime' && i.blocking)
      ).toBe(true)

      // 绑上外部推理 CLI 后不再阻塞
      store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_agy' })
      expect(
        computePreFlightIssues(store, preview).some((i) => i.kind === 'runtime' && i.blocking)
      ).toBe(false)
      store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex' })
      expect(
        computePreFlightIssues(store, preview).some((i) => i.kind === 'runtime' && i.blocking)
      ).toBe(false)
    } finally {
      store.close()
    }
  })

  it('budget messages state the plan estimate honestly, with and without recorded spend', () => {
    // 没有真实成本台账：只对比估价与预算，不再声称"本月已花 $0.00"
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store, { budgetMonthlyUsd: 1 })
      const preview = previewPlan(store, MOCK_SKILLS, projectId, '把解压玩具做成爆款')
      const blocking = computePreFlightIssues(store, preview).find(
        (i) => i.kind === 'budget' && i.blocking
      )!
      expect(blocking.message).toBe(
        `计划预估费用 $${preview.totalEstimatedCostUsd.toFixed(2)} 超过项目月预算 $1.00。这是计划里的估价，不是实际费用；请先确认预算。`
      )
    } finally {
      store.close()
    }

    // 单日预算压到估价以下：非阻塞提醒同样只说估价
    const dailyStore = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(dailyStore)
      dailyStore.db
        .prepare('UPDATE projects SET budget_daily_usd = 0.1 WHERE id = ?')
        .run(projectId)
      const preview = previewPlan(dailyStore, MOCK_SKILLS, projectId, '把解压玩具做成爆款')
      const daily = computePreFlightIssues(dailyStore, preview).find(
        (i) => i.kind === 'budget' && !i.blocking
      )!
      expect(daily.message).toBe(
        `计划预估费用 $${preview.totalEstimatedCostUsd.toFixed(2)} 高于单日预算 $0.10。这是计划里的估价，不是实际费用。`
      )
    } finally {
      dailyStore.close()
    }

    // 有真实成本台账：对比估价与扣除已记花费后的剩余预算，并写明估价不是实际费用
    const storeWithCost = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(storeWithCost, { budgetMonthlyUsd: 1 })
      const task = createTask(storeWithCost, projectId, { agentRole: 'creative', title: '已记花费' })
      storeWithCost.recordCost({
        projectId,
        taskId: task.id,
        provider: 'x',
        model: 'y',
        amountUsd: 0.5
      })
      const preview = previewPlan(storeWithCost, MOCK_SKILLS, projectId, '把解压玩具做成爆款')
      const blocking = computePreFlightIssues(storeWithCost, preview).find(
        (i) => i.kind === 'budget' && i.blocking
      )!
      expect(blocking.message).toBe(
        `计划预估费用 $${preview.totalEstimatedCostUsd.toFixed(2)} 超出本月剩余预算 $0.50（月预算 $1.00，本月已记花费 $0.50）。这是计划里的估价，不是实际费用；确认前请先调整预算。`
      )
    } finally {
      storeWithCost.close()
    }
  })
})

describe('ready-task selection & skipped dependencies', () => {
  it('only picks todo tasks with satisfied dependencies and supported executors', () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const a = createTask(store, projectId, {
        agentRole: 'creative',
        title: 'A 创作'
      })
      const b = createTask(store, projectId, {
        agentRole: 'compliance',
        title: 'B 合规',
        parentTaskId: a.id
      })
      // No dependency yet: A is the only ready task
      expect(pickReadyTask(store, projectId)?.id).toBe(a.id)

      setTaskStatus(store, a.id, 'review')
      expect(pickReadyTask(store, projectId)).toBeNull()

      // Blocked upstream: nothing ready
      setTaskStatus(store, a.id, 'needs_you')
      setTaskStatus(store, b.id, 'todo')
      expect(pickReadyTask(store, projectId)).toBeNull()

      // Unsupported executor roles are never "ready" — they are human gates
      createTask(store, projectId, {
        agentRole: 'channel_tiktok',
        title: 'C 发布'
      })
      setTaskStatus(store, a.id, 'done')
      expect(pickReadyTask(store, projectId)?.id).toBe(b.id)
      setTaskStatus(store, b.id, 'done')
      expect(pickReadyTask(store, projectId)).toBeNull()
    } finally {
      store.close()
    }
  })

  it('leaves branches in todo when their dependency was cancelled (no auto-cancel)', async () => {
    // 蜂群调度 V0.2：上游取消后宿主不再级联取消下游。本文件关闭了管家（setupProject），
    // 所以信号走的是直接给 CEO 发卡这一支；下游本身留在待办，由依赖闸挡住。
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const a = createTask(store, projectId, { agentRole: 'creative', title: 'A' })
      const b = createTask(store, projectId, { agentRole: 'compliance', title: 'B', parentTaskId: a.id })
      const c = createTask(store, projectId, { agentRole: 'research', title: 'C', parentTaskId: b.id })
      setTaskStatus(store, a.id, 'cancelled')
      const { runner, taskIds } = createFakeRunner()

      const result = await runWorkflowLoop({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        projectId,
        runTask: runner,
        isCancelled: () => false,
        failureCounts: new Map()
      })

      expect(taskIds).toEqual([])
      expect(store.getTask(b.id)?.status).toBe('todo')
      expect(store.getTask(c.id)?.status).toBe('todo')
      expect(result.waitingOnHuman).toBe(true)
      const cards = store.listBotMessages(projectId).filter((m) => m.kind === 'needs_you')
      expect(cards.map((card) => card.taskId)).toEqual([b.id])
      expect(cards[0]!.text).toContain('上游已取消')
      expect(cards[0]!.text).toContain('上游「A」已取消')
    } finally {
      store.close()
    }
  })
})

describe('workflow loop outcome mapping', () => {
  it('runs ready tasks one at a time and posts progress + final report', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const a = createTask(store, projectId, { agentRole: 'creative', title: '创作任务' })
      const b = createTask(store, projectId, {
        agentRole: 'compliance',
        title: '合规任务',
        parentTaskId: a.id
      })
      const { runner, taskIds } = createFakeRunner()

      const result = await runWorkflowLoop({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        projectId,
        runTask: runner,
        isCancelled: () => false,
        failureCounts: new Map()
      })

      expect(result.completedCount).toBe(2)
      expect(result.waitingOnHuman).toBe(false)
      expect(taskIds).toEqual([a.id, b.id])

      const messages = store.listBotMessages(projectId)
      const progress = messages.filter((m) => m.kind === 'progress')
      expect(progress.map((m) => m.taskId)).toEqual([a.id, b.id])
      expect(lastMessage(store, projectId).kind).toBe('report')
      expect(lastMessage(store, projectId).text).toContain('完成 2 项任务')
    } finally {
      store.close()
    }
  })

  it('posts a needs_you card on failure without auto-retrying', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const a = createTask(store, projectId, { agentRole: 'creative', title: '会失败的任务' })
      const { runner, taskIds } = createFakeRunner([
        ({ store, taskId }) => {
          setTaskStatus(store, taskId, 'failed', { errorMessage: 'CLI 运行时不可用' })
        }
      ])

      const result = await runWorkflowLoop({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        projectId,
        runTask: runner,
        isCancelled: () => false,
        failureCounts: new Map()
      })

      expect(result.waitingOnHuman).toBe(true)
      expect(taskIds).toEqual([a.id])
      expect(store.getTask(a.id)?.status).toBe('failed')

      const card = store.listBotMessages(projectId).find((m) => m.kind === 'needs_you')!
      expect(card.text).toContain('CLI 运行时不可用')
      expect(card.actions.map((x) => x.type)).toEqual([
        'rerun_task',
        'cancel_task',
        'open_task'
      ])
      expect(card.actions.find((x) => x.type === 'rerun_task')?.recommended).toBe(true)
    } finally {
      store.close()
    }
  })

  it('counts a repeated failure of the same task as a task-level failure without stopping the round', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const a = createTask(store, projectId, { agentRole: 'creative', title: '反复失败' })
      const failureCounts = new Map<string, number>([[a.id, 1]])
      const { runner } = createFakeRunner([
        ({ store, taskId }) => {
          setTaskStatus(store, taskId, 'failed', { errorMessage: '再次失败' })
        }
      ])

      const result = await runWorkflowLoop({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        projectId,
        runTask: runner,
        isCancelled: () => false,
        failureCounts
      })

      expect(result.waitingOnHuman).toBe(true)
      // 蜂群调度 V0.2（包 B §5.2）：同一任务再次失败仍是任务级结果——发卡、计数，不再停整轮；
      // 连败熔断只按「连续几个不同的任务失败」算（同一个任务只计一次），下面这条不触发
      expect(failureCounts.get(a.id)).toBe(2)
      const messages = store.listBotMessages(projectId)
      expect(messages.some((m) => m.kind === 'needs_you' && m.text.includes('再次失败'))).toBe(true)
      const report = messages.find((m) => m.kind === 'report')
      expect(report?.text).not.toContain('提前停止')
      expect(report?.text).not.toContain('连续失败')
    } finally {
      store.close()
    }
  })

  it('does not auto-accept review tasks, and advances the downstream task once after a human accepts', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const a = createTask(store, projectId, { agentRole: 'creative', title: '创作（review）' })
      const b = createTask(store, projectId, {
        agentRole: 'compliance',
        title: '合规',
        parentTaskId: a.id
      })
      setTaskStatus(store, a.id, 'review', { outputSummary: '成片已生成' })
      const { runner, taskIds } = createFakeRunner()

      const result = await runWorkflowLoop({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        projectId,
        runTask: runner,
        isCancelled: () => false,
        failureCounts: new Map()
      })

      expect(result.waitingOnHuman).toBe(true)
      expect(store.getTask(a.id)?.status).toBe('review')
      expect(store.getTask(b.id)?.status).toBe('todo')
      expect(taskIds).toEqual([])
      const audit = store.listAuditLogs(projectId, 50)
      expect(audit.some((l) => l.action === 'task.review_approved' && l.actor === 'bot')).toBe(false)
      const card = store.listBotMessages(projectId).find((m) => m.kind === 'needs_you')
      expect(card?.text).toContain('下游任务会等到你验收通过后才继续')

      store.reviewTask({ taskId: a.id, decision: 'approve', actor: 'user', feedback: '通过' })
      const advanced = await runWorkflowLoop({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        projectId,
        runTask: runner,
        isCancelled: () => false,
        failureCounts: new Map()
      })
      expect(advanced.completedCount).toBe(1)
      expect(taskIds).toEqual([b.id])
      expect(store.getTask(b.id)?.status).toBe('done')

      const again = await runWorkflowLoop({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        projectId,
        runTask: runner,
        isCancelled: () => false,
        failureCounts: new Map()
      })
      expect(again.completedCount).toBe(0)
      expect(taskIds).toEqual([b.id])
    } finally {
      store.close()
    }
  })

  it('leaves review tasks without dependents in review and points the human at them', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const a = createTask(store, projectId, { agentRole: 'creative', title: '末端创作' })
      setTaskStatus(store, a.id, 'review')
      const { runner } = createFakeRunner()

      const result = await runWorkflowLoop({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        projectId,
        runTask: runner,
        isCancelled: () => false,
        failureCounts: new Map()
      })

      expect(result.waitingOnHuman).toBe(true)
      expect(store.getTask(a.id)?.status).toBe('review')
      const card = store.listBotMessages(projectId).find((m) => m.kind === 'needs_you')
      expect(card?.actions.map((x) => x.type)).toEqual(['open_task'])
    } finally {
      store.close()
    }
  })

  it('prepares publish gates via requestPublishApproval and waits for the human', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId, accountId } = setupProject(store)
      const a = createTask(store, projectId, { agentRole: 'compliance', title: '合规' })
      const asset = store.createAsset({
        projectId,
        taskId: a.id,
        kind: 'generated_video',
        filePath: join(tempDir, 'clip.mp4'),
        sha256: sha256Of(join(tempDir, 'clip.mp4')),
        verificationStatus: 'verified',
        durationMs: 15000
      })
      setTaskStatus(store, a.id, 'done', { targetArtifactId: asset.id })
      const b = createTask(store, projectId, {
        agentRole: 'channel_tiktok',
        taskType: 'publish',
        title: '发布审批',
        parentTaskId: a.id,
        accountTrackId: accountId
      })
      const { runner } = createFakeRunner()

      const result = await runWorkflowLoop({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        projectId,
        runTask: runner,
        isCancelled: () => false,
        failureCounts: new Map()
      })

      expect(result.waitingOnHuman).toBe(true)
      const gateTask = store.getTask(b.id)!
      expect(gateTask.status).toBe('needs_you')
      expect(gateTask.targetArtifactId).toBe(asset.id)

      const approval = store.listApprovals(projectId).find((x) => x.status === 'pending')
      expect(approval?.kind).toBe('publish_confirm')
      expect(approval?.taskId).toBe(b.id)

      const card = store.listBotMessages(projectId).find((m) => m.kind === 'needs_you')!
      const approve = card.actions.find((x) => x.type === 'approve_publish')
      expect(approve?.recommended).toBe(true)
      expect(approve?.approvalId).toBe(approval!.id)
      expect(card.actions.map((x) => x.type)).toEqual([
        'approve_publish',
        'reject_publish',
        'open_task'
      ])
    } finally {
      store.close()
    }
  })

  it('points out a manual-only task instead of pushing it through a publish approval', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId, accountId } = setupProject(store)
      // 模型写的计划里可能有一条角色没有执行器、又不是发布的任务（例如总控自己的前置检查）
      const manual = createTask(store, projectId, {
        agentRole: 'coordinator',
        title: '前置检查：素材、执行引擎与预算'
      })
      const creative = createTask(store, projectId, {
        agentRole: 'creative',
        title: '创作',
        parentTaskId: manual.id
      })
      createTask(store, projectId, {
        agentRole: 'channel_tiktok',
        taskType: 'publish',
        title: '发布',
        parentTaskId: creative.id,
        accountTrackId: accountId
      })
      const { runner } = createFakeRunner()
      const run = (): ReturnType<typeof runWorkflowLoop> =>
        runWorkflowLoop({
          store,
          guardrails: new GuardrailEngine(store, getToolSpec),
          dataDir: tempDir,
          projectId,
          runTask: runner,
          isCancelled: () => false,
          failureCounts: new Map()
        })

      const result = await run()

      expect(result.waitingOnHuman).toBe(true)
      expect(store.listApprovals(projectId)).toHaveLength(0)
      expect(store.getTask(manual.id)!.status).toBe('todo')
      expect(store.getTask(creative.id)!.status).toBe('todo')
      const cards = store.listBotMessages(projectId).filter((m) => m.kind === 'needs_you')
      expect(cards).toHaveLength(1)
      expect(cards[0].taskId).toBe(manual.id)
      expect(cards[0].text).toContain('角色 协调 尚未接入自动执行器')
      expect(cards[0].text).not.toContain('发布审批')
      expect(cards[0].actions.map((x) => x.type)).toEqual(['open_task', 'cancel_task'])

      // 人工步骤没处理时再推进一轮：不重复发同一张卡，也不去发起发布审批
      await run()
      expect(store.listApprovals(projectId)).toHaveLength(0)
      expect(store.listBotMessages(projectId).filter((m) => m.kind === 'needs_you')).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('posts at most three cards per run and leaves the remaining review pointers for the next round', async () => {
    const store = new AdeStore(':memory:')
    try {
      const { projectId } = setupProject(store)
      const reviews: Task[] = []
      for (let i = 0; i < 4; i += 1) {
        const t = createTask(store, projectId, { agentRole: 'creative', title: `末端任务 ${i}` })
        setTaskStatus(store, t.id, 'review')
        reviews.push(t)
      }
      const { runner } = createFakeRunner()
      const run = (): ReturnType<typeof runWorkflowLoop> =>
        runWorkflowLoop({
          store,
          guardrails: new GuardrailEngine(store, getToolSpec),
          dataDir: tempDir,
          projectId,
          runTask: runner,
          isCancelled: () => false,
          failureCounts: new Map()
        })

      const result = await run()
      expect(result.waitingOnHuman).toBe(true)
      const firstCards = store.listBotMessages(projectId).filter((m) => m.kind === 'needs_you')
      expect(firstCards).toHaveLength(3)
      const withoutCard = reviews.find((t) => !firstCards.some((m) => m.taskId === t.id))
      expect(withoutCard).toBeDefined()
      const report = lastMessage(store, projectId)
      expect(report.kind).toBe('report')
      // 蜂群调度 V0.2（包 B §5.2）：卡额度用完只是不再发卡，不再停整轮
      expect(report.text).not.toContain('暂停自动推进')
      expect(report.text).toContain('本轮有 3 项任务需要你处理')

      // 额度用完的那一项这轮不指引、也不空转：循环照常结束，下一轮再来（沿用既有口径，指引卡不跨轮去重）
      const again = await run()
      expect(again.waitingOnHuman).toBe(true)
      expect(again.completedCount).toBe(0)
    } finally {
      store.close()
    }
  })
})

describe('bot runtime send / act / status / pause', () => {
  let store: AdeStore
  let bot: ReturnType<typeof makeRuntime>['bot']

  beforeEach(() => {
    store = new AdeStore(':memory:')
    bot = makeRuntime(store).bot
  })

  afterEach(() => {
    store.close()
  })

  it('answers status questions with a deterministic report', async () => {
    const { projectId } = setupProject(store)
    const created = await bot.send(projectId, '现在的进度怎么样？')
    expect(created).toHaveLength(2)
    expect(created[0].role).toBe('user')
    expect(created[1].kind).toBe('report')
    expect(created[1].text).toContain('项目进度报告')
    // 没有真实成本台账：花费行如实说没有数据，不能显示成今日 $0.00 / 本月 $0.00
    expect(created[1].text).toContain('- 花费：暂无真实用量数据（系统不把计划估价记成花费）')
    expect(created[1].text).not.toContain('今日 $')

    const messages = bot.listMessages(projectId)
    expect(messages.map((m) => m.id)).toEqual(created.map((m) => m.id))
  })

  it('shows real spend once cost entries exist, and omits $0.00 for runs without cost', async () => {
    const { projectId } = setupProject(store)
    const paidTask = createTask(store, projectId, { agentRole: 'creative', title: '花过钱的任务' })
    store.recordCost({ projectId, taskId: paidTask.id, provider: 'x', model: 'y', amountUsd: 1.25 })
    const paidRun = fakeRun(store, paidTask, 'succeeded')
    store.updateAgentRun(paidRun.id, { costUsd: 1.25, summary: '拆解完成' })

    const created = await bot.send(projectId, '现在的进度怎么样？')
    expect(created[1].text).toContain('- 花费：今日 $1.25 / 本月 $1.25')
    expect(created[1].text).not.toContain('暂无真实用量数据')
    // 有花费记录的运行才显示金额
    expect(created[1].text).toContain('（$1.25）')

    // 没记下花费的运行不再显示 $0.00
    const freeTask = createTask(store, projectId, { agentRole: 'research', title: '没花钱的任务' })
    fakeRun(store, freeTask, 'succeeded')
    const again = await bot.send(projectId, '现在的进度怎么样？')
    expect(again[1].text).not.toContain('（$0.00）')
    expect(again[1].text).toContain('（$1.25）')
  })

  it('returns a plan message for a goal and stores the pending token', async () => {
    const { projectId } = setupProject(store)
    const planMessage = await sendGoal(bot, store, projectId, '把解压玩具做成爆款')
    expect(planMessage.kind).toBe('plan')
    expect(planMessage.plan?.previewToken).toBeTruthy()
    expect(planMessage.preFlight.some((i) => i.kind === 'material' && i.blocking)).toBe(true)
    expect(planMessage.actions).toHaveLength(1)
    expect(planMessage.actions[0].type).toBe('confirm_plan')
    expect(planMessage.actions[0].label).toBe('确认并开始执行')
    expect(planMessage.actions[0].recommended).toBe(true)

    const status = bot.status(projectId)
    expect(status.pendingPlanPreviewToken).toBe(planMessage.plan?.previewToken)
    expect(status.lastMessageId).toBe(planMessage.id)
  })

  function makeCliPlannedBot(planAsync: () => Promise<PlanPreview>) {
    return createBotRuntime({
      store,
      guardrails: new GuardrailEngine(store, getToolSpec),
      dataDir: tempDir,
      getSkills: () => MOCK_SKILLS,
      runTask: createFakeRunner().runner,
      planAsync,
      // 注入理解函数：外部 Agent 判定为下目标，避免测试真的去调 CLI
      interpretConversation: async ({ text }) => ({
        intent: 'goal',
        goalText: text,
        reply: null,
        control: null,
        modelUsed: null
      })
    })
  }

  it('reports planning while a CLI-backed plan is in flight and holds off new goals', async () => {
    const { projectId } = setupProject(store, { withAccount: false })
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_agy' })
    let resolvePlan: (preview: PlanPreview) => void = () => undefined
    const cliBot = makeCliPlannedBot(
      () =>
        new Promise<PlanPreview>((resolve) => {
          resolvePlan = resolve
        })
    )

    const created = await cliBot.send(projectId, '把解压玩具做成爆款')
    expect(created.map((m) => m.role)).toEqual(['user', 'bot'])
    expect(created[1].kind).toBe('text')
    expect(created[1].text).toContain('正在制定计划')
    expect(cliBot.status(projectId).state).toBe('planning')

    const second = await cliBot.send(projectId, '再做一个目标')
    expect(second[1].text).toContain('还在制定中')

    resolvePlan(previewPlan(store, MOCK_SKILLS, projectId, '把解压玩具做成爆款'))
    await waitUntil(() => cliBot.status(projectId).state === 'idle')
    const plan = lastMessage(store, projectId)
    expect(plan.kind).toBe('plan')
    expect(cliBot.status(projectId).pendingPlanPreviewToken).toBe(plan.plan?.previewToken)
  })

  it('returns to idle with a failure notice and no plan card when Agent planning fails', async () => {
    const { projectId } = setupProject(store, { withAccount: false })
    const cliBot = makeCliPlannedBot(async () => {
      throw new Error('CLI 启动失败')
    })

    await cliBot.send(projectId, '把解压玩具做成爆款')
    expect(cliBot.status(projectId).state).toBe('planning')

    await waitUntil(() => cliBot.status(projectId).state === 'idle')
    // 不降级成模板计划：回复里说明原因，对话里没有计划卡片
    expect(lastMessage(store, projectId).text).toBe(
      '计划制定失败：出错：CLI 启动失败。可以点击「重试规划」，或在聊天右上角「配置」中切换管家引擎。'
    )
    expect(store.listBotMessages(projectId).some((m) => m.kind === 'plan')).toBe(false)
    expect(cliBot.status(projectId).pendingPlanPreviewToken).toBeNull()
    const failed = lastMessage(store, projectId)
    expect(failed.actions.find((a) => a.type === 'regenerate_plan')).toMatchObject({
      label: '重试规划',
      prompt: '把解压玩具做成爆款'
    })
    expect(readdirSync(join(tempDir, 'bot-plan-diagnostics', projectId)).length).toBe(1)
  })

  it('confirms a plan, creates tasks and runs the workflow in the background', async () => {
    const { projectId } = setupProject(store, { withAccount: false })
    const planMessage = await sendGoal(bot, store, projectId, '做一轮竞品拆解并规划冷启动')
    const actionId = planMessage.actions[0].id

    const acted = await bot.act(projectId, planMessage.id, actionId)
    // 计划附带 OKR 草案且没有进行中的目标：确认后额外回复一条"目标已锁定"
    expect(acted).toHaveLength(2)
    expect(acted[0].kind).toBe('text')
    expect(acted[0].text).toContain('计划已确认')
    expect(acted[1].text).toContain('本周期目标已锁定')
    expect(store.listTasks(projectId)).toHaveLength(1)
    expect(bot.status(projectId).pendingPlanPreviewToken).toBeNull()

    await waitUntil(() => bot.status(projectId).state === 'idle')
    const messages = bot.listMessages(projectId)
    expect(messages.some((m) => m.kind === 'progress')).toBe(true)
    expect(lastMessage(store, projectId).kind).toBe('report')
    expect(bot.status(projectId).state).toBe('idle')
  })

  it('falls back to a needs_you card when the plan token has expired', async () => {
    const { projectId } = setupProject(store)
    const message = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'plan',
      text: '过期计划',
      plan: fakePreview(projectId, 'plan_expired_token'),
      actions: [buildAction({ type: 'confirm_plan', label: '确认并开始执行', recommended: true })]
    })
    store.setBotPendingPlanToken(projectId, 'plan_expired_token')

    const acted = await bot.act(projectId, message.id, message.actions[0].id)
    expect(acted).toHaveLength(1)
    expect(acted[0].kind).toBe('needs_you')
    expect(acted[0].text).toContain('计划已过期')
    expect(bot.status(projectId).pendingPlanPreviewToken).toBeNull()
  })

  it('refuses to act twice on the same message', async () => {
    const { projectId } = setupProject(store, { withAccount: false })
    const planMessage = await sendGoal(bot, store, projectId, '规划冷启动')
    await bot.act(projectId, planMessage.id, planMessage.actions[0].id)
    await expect(
      bot.act(projectId, planMessage.id, planMessage.actions[0].id)
    ).rejects.toThrow('已执行过')
  })

  it('remembers acted cards across runtime restarts', async () => {
    const { projectId } = setupProject(store)
    const a = createTask(store, projectId, { agentRole: 'creative', title: 'A' })
    const message = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'needs_you',
      text: '任务需要你处理',
      taskId: a.id,
      actions: [buildAction({ type: 'cancel_task', label: '跳过这项任务', taskId: a.id })]
    })

    await bot.act(projectId, message.id, message.actions[0].id)
    const actedAt = store.getBotMessage(message.id)?.actedAt
    expect(actedAt).toBeTruthy()
    await waitUntil(() => bot.status(projectId).state === 'idle')

    // 重启后是一个没有任何内存状态的 Bot：旧卡片不能被再执行一次
    const restarted = makeRuntime(store).bot
    await expect(restarted.act(projectId, message.id, message.actions[0].id)).rejects.toThrow(
      '已执行过'
    )
    expect(restarted.listMessages(projectId).find((m) => m.id === message.id)?.actedAt).toBe(
      actedAt
    )
  })

  it('refuses unknown actions and unknown messages', async () => {
    const { projectId } = setupProject(store)
    const created = await bot.send(projectId, '现在的进度怎么样？')
    const report = created[1]
    await expect(bot.act(projectId, report.id, 'act_not_exist')).rejects.toThrow(
      '不存在该操作'
    )
    await expect(
      bot.act(projectId, 'msg_not_exist', 'act_also_not_exist')
    ).rejects.toThrow('消息不存在')
  })

  it('rerun_task moves the task back to todo and restarts the workflow', async () => {
    const { projectId } = setupProject(store)
    const a = createTask(store, projectId, { agentRole: 'creative', title: '待重跑任务' })
    setTaskStatus(store, a.id, 'needs_you', { blockedReason: '缺少竞品视频' })
    const message = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'needs_you',
      text: '任务需要你处理',
      taskId: a.id,
      actions: [
        buildAction({ type: 'rerun_task', label: '素材已补齐，继续执行', recommended: true, taskId: a.id })
      ]
    })

    const acted = await bot.act(projectId, message.id, message.actions[0].id, '素材已放好')
    expect(acted).toEqual([])

    await waitUntil(() => store.getTask(a.id)?.status === 'done' && bot.status(projectId).state !== 'running')
    expect(bot.status(projectId).state).toBe('idle')

    const audit = store.listAuditLogs(projectId, 50)
    expect(
      audit.some(
        (l) => l.action === 'task.transition' && l.actor === 'bot' && l.reason?.includes('CEO 指示重跑')
      )
    ).toBe(true)
  })

  it('cancel_task cancels only the named task and leaves the tasks depending on it in todo', async () => {
    const { projectId } = setupProject(store)
    const a = createTask(store, projectId, { agentRole: 'creative', title: 'A' })
    const b = createTask(store, projectId, { agentRole: 'compliance', title: 'B', parentTaskId: a.id })
    const c = createTask(store, projectId, { agentRole: 'research', title: 'C', parentTaskId: b.id })
    const message = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'needs_you',
      text: '任务需要你处理',
      taskId: a.id,
      actions: [buildAction({ type: 'cancel_task', label: '跳过这项任务', taskId: a.id })]
    })

    const acted = await bot.act(projectId, message.id, message.actions[0].id, '先不做这个 SKU')
    expect(acted).toEqual([])
    expect(store.getTask(a.id)?.status).toBe('cancelled')
    // 蜂群调度 V0.2：CEO 卡上的取消只取消点名的任务，单依赖链上的后代留在待办（由依赖闸挡住）
    expect(store.getTask(b.id)?.status).toBe('todo')
    expect(store.getTask(c.id)?.status).toBe('todo')
    const audit = store.listAuditLogs(projectId, 50)
    expect(audit.filter((l) => l.action === 'task.transition' && l.actor === 'bot')).toHaveLength(1)

    // 收尾汇报要如实说明有任务在等前置条件，不能说成“全部完成”
    await waitUntil(() => bot.status(projectId).state !== 'running')
    expect(bot.status(projectId).state).toBe('waiting')
    const cards = store
      .listBotMessages(projectId)
      .filter((m) => m.kind === 'needs_you' && m.taskId === b.id)
    expect(cards.some((card) => card.text.includes('上游已取消'))).toBe(true)
    const report = lastMessage(store, projectId)
    expect(report.kind).toBe('report')
    expect(report.text).toContain('等待前置条件')
    expect(report.text).not.toContain('全部完成')
  })

  it('tells the human what confirm adjusted for the latest account stage', async () => {
    const { projectId, accountId } = setupProject(store)
    const planMessage = await sendGoal(bot, store, projectId, '给解压玩具做挂车带货短视频')
    store.updateAccountStage(accountId, 'warmup', '风控降级回养号')

    const acted = await bot.act(projectId, planMessage.id, planMessage.actions[0].id)
    // 计划附带了 OKR 草案：确认后先说明目标已锁定，再说明按账号阶段做的调整
    expect(acted).toHaveLength(3)
    expect(acted[1].text).toContain('本周期目标已锁定')
    expect(acted[2].kind).toBe('text')
    expect(acted[2].text).toContain('做了调整')
    expect(acted[2].text).toContain('已拦截挂车发布任务')
    expect(store.listTasks(projectId).some((t) => t.taskType === 'publish')).toBe(false)

    await waitUntil(() => bot.status(projectId).state === 'idle')
  })

  it('approve_publish resolves the approval and tells the human to register the content id', async () => {
    const { projectId, accountId } = setupProject(store)
    const task = createTask(store, projectId, {
      agentRole: 'channel_tiktok',
      title: '发布任务',
      accountTrackId: accountId,
      taskType: 'publish'
    })
    const asset = store.createAsset({
      projectId,
      taskId: task.id,
      kind: 'generated_video',
      filePath: join(tempDir, 'clip.mp4'),
      sha256: sha256Of(join(tempDir, 'clip.mp4')),
      verificationStatus: 'verified',
      durationMs: 15000
    })
    store.updateTask({ taskId: task.id, targetArtifactId: asset.id })
    const approval = store.requestPublishApproval(task.id, 'bot')

    const message = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'needs_you',
      text: '等待发布审批',
      taskId: task.id,
      actions: [
        buildAction({
          type: 'approve_publish',
          label: '批准发布',
          recommended: true,
          approvalId: approval.id
        })
      ]
    })

    const acted = await bot.act(projectId, message.id, message.actions[0].id, '通过')
    expect(acted).toHaveLength(1)
    expect(acted[0].kind).toBe('text')
    expect(acted[0].text).toContain('平台发布')
    expect(acted[0].actions[0].type).toBe('open_task')
    expect(store.getApproval(approval.id)?.status).toBe('approved')

    const audit = store.listAuditLogs(projectId, 50)
    expect(audit.some((l) => l.action === 'approval.approved')).toBe(true)
  })

  it('reject_publish records the note and refuses missing approvals', async () => {
    const { projectId, accountId } = setupProject(store)
    const task = createTask(store, projectId, {
      agentRole: 'channel_tiktok',
      title: '发布任务',
      accountTrackId: accountId,
      taskType: 'publish'
    })
    const asset = store.createAsset({
      projectId,
      taskId: task.id,
      kind: 'generated_video',
      filePath: join(tempDir, 'clip.mp4'),
      sha256: sha256Of(join(tempDir, 'clip.mp4')),
      verificationStatus: 'verified',
      durationMs: 15000
    })
    store.updateTask({ taskId: task.id, targetArtifactId: asset.id })
    const approval = store.requestPublishApproval(task.id, 'bot')

    const message = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'needs_you',
      text: '等待发布审批',
      taskId: task.id,
      actions: [buildAction({ type: 'reject_publish', label: '驳回', approvalId: approval.id })]
    })

    const acted = await bot.act(projectId, message.id, message.actions[0].id, '文案需要重写')
    expect(acted[0].text).toContain('文案需要重写')
    expect(store.getApproval(approval.id)?.status).toBe('rejected')

    const missingMessage = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'needs_you',
      text: '等待发布审批',
      taskId: task.id,
      actions: [buildAction({ type: 'approve_publish', label: '批准发布', approvalId: 'appr_missing' })]
    })
    await expect(
      bot.act(projectId, missingMessage.id, missingMessage.actions[0].id)
    ).rejects.toThrow('审批单不存在')
  })

  it('publish actions cannot approve a workflow decision or another project approval',async()=>{
    const {projectId}=setupProject(store)
    const workflow=store.createApproval({projectId,kind:'workflow_decision',title:'Historical review',payloadJson:'{}'})
    const other=store.createProject({name:'Different project',category:'test'})
    const foreign=store.createApproval({projectId:other.id,kind:'publish_confirm',title:'Other approval'})
    for(const approval of [workflow,foreign]){
      const message=store.createBotMessage({projectId,role:'bot',kind:'needs_you',text:'Invalid approval action',
        actions:[buildAction({type:'approve_publish',label:'批准发布',approvalId:approval.id})]})
      await expect(bot.act(projectId,message.id,message.actions[0].id)).rejects.toThrow(/当前项目的发布审批/)
      expect(store.getApproval(approval.id)?.status).toBe('pending')
    }
  })

  it('resumes after pause and posts a resume reply', async () => {
    const { projectId } = setupProject(store)
    store.setBotPaused(projectId, true)

    // 暂停中下目标只会拿到带「恢复执行」按钮的卡片
    const pausedSend = await bot.send(projectId, '把解压玩具做成爆款')
    expect(pausedSend[1].kind).toBe('text')
    expect(pausedSend[1].text).toContain('已暂停')
    expect(pausedSend[1].actions.map((a) => a.type)).toEqual(['resume'])
    expect(store.listTasks(projectId)).toHaveLength(0)

    const resumed = await bot.act(projectId, pausedSend[1].id, pausedSend[1].actions[0].id)
    expect(resumed[0].text).toContain('已恢复')
    expect(store.getBotState(projectId)?.paused).toBe(false)
    await waitUntil(() => bot.status(projectId).state === 'idle')
    expect(bot.status(projectId).state).toBe('idle')
  })

  it('pause cancels the run, marks the project paused and posts a resume action', async () => {
    const { projectId } = setupProject(store, { withAccount: false })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const blockedRunner: BotTaskRunner = async ({ store: s, taskId }) => {
      await gate
      const task = setTaskStatus(s, taskId, 'done', { outputSummary: 'slow 完成' })
      return { task, run: fakeRun(s, task, 'succeeded') }
    }
    const botLocal = makeRuntime(store, [], { runTask: blockedRunner }).bot

    const planMessage = await sendGoal(botLocal, store, projectId, '规划冷启动')
    await botLocal.act(projectId, planMessage.id, planMessage.actions[0].id)
    await waitUntil(() => botLocal.status(projectId).state === 'running')

    const paused = await botLocal.pause(projectId)
    expect(paused.state).toBe('paused')
    expect(store.getBotState(projectId)?.paused).toBe(true)

    const pauseCard = lastMessage(store, projectId)
    expect(pauseCard.kind).toBe('text')
    expect(pauseCard.actions.map((a) => a.type)).toEqual(['resume'])

    // While paused, new goals get the resume reply instead of a plan
    const whilePaused = await botLocal.send(projectId, '新的目标')
    expect(whilePaused[1].text).toContain('已暂停')

    release()
    await waitUntil(() => !botLocal.status(projectId).activeTaskId)
    await expect(botLocal.act(projectId, pauseCard.id, pauseCard.actions[0].id)).resolves.toBeTruthy()
    expect(store.getBotState(projectId)?.paused).toBe(false)
  })

  it('refuses open_task actions on the backend', async () => {
    const { projectId } = setupProject(store)
    const message = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'needs_you',
      text: '查看任务',
      actions: [buildAction({ type: 'open_task', label: '查看任务', taskId: 'task_x' })]
    })
    await expect(bot.act(projectId, message.id, message.actions[0].id)).rejects.toThrow(
      '界面本地处理'
    )
  })

  it('keeps messages ordered by createdAt ascending and supports limits', async () => {
    const { projectId } = setupProject(store, { withAccount: false })
    await bot.send(projectId, '现在的进度怎么样？')
    await sendGoal(bot, store, projectId, '规划冷启动')

    // 下目标多一条「正在制定计划」的即时回复，计划卡片随后才到
    const all = bot.listMessages(projectId)
    expect(all.map((m) => m.kind)).toEqual(['text', 'report', 'text', 'text', 'plan'])
    expect(all.map((m) => m.role)).toEqual(['user', 'bot', 'user', 'bot', 'bot'])
    const times = all.map((m) => m.createdAt)
    expect([...times].sort()).toEqual(times)

    const limited = bot.listMessages(projectId, 2)
    expect(limited.map((m) => m.kind)).toEqual(['text', 'plan'])
  })

  it('exposes applyBotAction refusals for missing tasks', async () => {
    const { projectId } = setupProject(store)
    const message = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'needs_you',
      text: '任务需要你处理',
      actions: [
        buildAction({ type: 'rerun_task', label: '继续执行', taskId: 'task_missing' })
      ]
    })
    const guardrails = new GuardrailEngine(store, getToolSpec)
    const { runner } = createFakeRunner()
    await expect(
      applyBotAction(
        {
          store,
          guardrails,
          dataDir: tempDir,
          runTask: runner,
          startWorkflow: () => undefined,
          resetTaskFailures: () => undefined
        },
        { projectId, message, action: message.actions[0] }
      )
    ).rejects.toThrow('任务不存在')
  })
})

describe('bot runtime OKR wiring', () => {
  let store: AdeStore
  let bot: ReturnType<typeof makeRuntime>['bot']

  beforeEach(() => {
    store = new AdeStore(':memory:')
    bot = makeRuntime(store).bot
  })

  afterEach(() => {
    store.close()
  })

  function okrDraftForTest(): OkrDraft {
    return {
      objectiveTitle: '复盘测试周期',
      cycleDays: 30,
      keyResults: [
        {
          title: '发布条数',
          metric: { kind: 'publish_count' },
          direction: 'higher',
          baseline: 0,
          target: 10,
          unit: '条',
          dataSource: '发布登记记录',
          weight: 1
        }
      ]
    }
  }

  it('计划附带 OKR 草案，确认计划创建一次目标；已有目标时不再附带', async () => {
    const { projectId } = setupProject(store, { withAccount: false })

    const planMessage = await sendGoal(bot, store, projectId, '规划新一轮目标')
    const draft = planMessage.plan?.okrDraft ?? null
    expect(draft).not.toBeNull()
    expect(draft!.keyResults.length).toBeGreaterThanOrEqual(3)
    expect(draft!.keyResults.every((kr) => kr.dataSource.trim() !== '')).toBe(true)

    await bot.act(projectId, planMessage.id, planMessage.actions[0].id)
    const objective = store.getActiveObjective(projectId)
    expect(objective).not.toBeNull()
    expect(objective!.source).toBe('bot_draft')
    expect(objective!.title).toBe(draft!.objectiveTitle)
    expect(store.listKeyResults(objective!.id)).toHaveLength(draft!.keyResults.length)
    expect(store.listBotMessages(projectId).some((m) => m.text.includes('本周期目标已锁定'))).toBe(true)

    // 已有进行中的目标：计划不再附草案，确认后也不会重复创建
    await waitUntil(() => bot.status(projectId).state === 'idle')
    const second = await sendGoal(bot, store, projectId, '再来一个新目标')
    expect(second.plan?.okrDraft ?? null).toBeNull()
    await bot.act(projectId, second.id, second.actions[0].id)
    const objectiveCount = Number(
      (store.db.prepare('SELECT COUNT(*) AS c FROM objectives').get() as Record<string, unknown>).c
    )
    expect(objectiveCount).toBe(1)
    expect(
      store.listBotMessages(projectId).filter((m) => m.text.includes('本周期目标已锁定'))
    ).toHaveLength(1)
  })

  it('approve_retro / reject_retro 通过复盘卡片处理，且一张卡片只能处理一次', async () => {
    const { projectId } = setupProject(store, { withAccount: false })
    const okr = createOkrRuntime({ store })
    const objective = okr.setObjective(projectId, okrDraftForTest(), 'ceo')
    const retro = okr.closeCycle(objective.id)

    const card = store.listBotMessages(projectId).find((m) => m.kind === 'retro')!
    expect(card.retrospectiveId).toBe(retro.id)
    const approve = card.actions.find((a) => a.type === 'approve_retro')!
    expect(approve.recommended).toBe(true)

    const acted = await bot.act(projectId, card.id, approve.id)
    expect(acted[0].text).toContain('项目记忆')
    expect(store.getRetrospective(retro.id)?.reviewStatus).toBe('approved')
    expect(store.listProjectMemory(projectId)).toHaveLength(retro.report.lessons.length)

    // 复盘卡片沿用"一条消息只能处理一次"的既有机制
    await expect(bot.act(projectId, card.id, approve.id)).rejects.toThrow('已执行过')

    // 重新生成复盘后退回：备注落库
    const retro2 = okr.closeCycle(objective.id)
    const cards = store.listBotMessages(projectId).filter((m) => m.kind === 'retro')
    const card2 = cards[cards.length - 1]
    const reject = card2.actions.find((a) => a.type === 'reject_retro')!
    const acted2 = await bot.act(projectId, card2.id, reject.id, '归因粒度不够')
    expect(acted2[0].text).toContain('已记录你的意见')
    expect(store.getRetrospective(retro2.id)?.reviewStatus).toBe('rejected')
    expect(store.getRetrospective(retro2.id)?.reviewNote).toBe('归因粒度不够')

    // 缺 retrospectiveId 的复盘卡片报错
    const broken = store.createBotMessage({
      projectId,
      role: 'bot',
      kind: 'retro',
      text: '坏卡片',
      actions: [buildAction({ type: 'approve_retro', label: '确认复盘' })]
    })
    await expect(bot.act(projectId, broken.id, broken.actions[0].id)).rejects.toThrow('不包含复盘报告')
  })
})


describe('R4 · Project Loop 调度接收回执', () => {
  it('空闲项目同步返回已接收；同一轮尚未结束时第二个请求复用正在运行的循环', async () => {
    const store = new AdeStore(':memory:')
    const { projectId } = setupProject(store, { withAccount: false })
    const { bot } = makeRuntime(store)
    try {
      expect(bot.requestWorkflowScheduling(projectId)).toEqual({ accepted: true, alreadyRunning: false, blockedReason: null })
      expect(bot.requestWorkflowScheduling(projectId)).toEqual({ accepted: true, alreadyRunning: true, blockedReason: null })
    } finally {
      await new Promise<void>((resolve) => setImmediate(resolve))
      store.close()
    }
  })
})


describe('R5 · 暂停与取消期间的调度门禁', () => {
  it('持久化暂停和循环取消都拒绝自动唤醒，并返回可操作原因', async () => {
    const store = new AdeStore(':memory:')
    const { projectId } = setupProject(store, { withAccount: false })
    const { bot } = makeRuntime(store)
    try {
      store.setBotPaused(projectId, true)
      expect(bot.requestWorkflowScheduling(projectId)).toMatchObject({
        accepted: false,
        blockedReason: expect.stringContaining('项目已暂停')
      })

      store.setBotPaused(projectId, false)
      expect(bot.requestWorkflowScheduling(projectId)).toMatchObject({ accepted: true, blockedReason: null })
      bot.pause(projectId)
      expect(bot.requestWorkflowScheduling(projectId).blockedReason).toContain('项目已暂停')
      store.setBotPaused(projectId, false)
      expect(bot.requestWorkflowScheduling(projectId)).toMatchObject({
        accepted: false,
        blockedReason: expect.stringContaining('正在停止')
      })
    } finally {
      await new Promise<void>((resolve) => setImmediate(resolve))
      store.close()
    }
  })
})
