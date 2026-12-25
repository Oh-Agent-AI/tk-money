import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ConversationInterpreter } from '../bot/conversation'
import { createBotRuntime } from '../bot/runtime'
import { updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'

// ==================== 「记住：」前缀命令（spec 6.4） ====================
//
// 代码按前缀执行，不调模型、不做语义判断。全部用注入的假理解函数，
// 验证的是「记住了什么、回了什么、有没有交给 Agent」。

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-bot-remember-'))
})

afterEach(() => {
  // 测试只写 tmpdir 下的临时目录，不触碰真实用户数据目录
  rmSync(tempDir, { recursive: true, force: true })
})

function setupProject(store: AdeStore): string {
  const project = store.createProject({
    name: '记忆测试项目',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  })
  // 「记住：」是经典路径命令：默认解锁后需显式关闭 Manager（§2.6）
  updateManagerSettings(store, project.id, { enabled: false })
  return project.id
}

function makeBot(
  store: AdeStore,
  options?: { bindAgent?: boolean; interpret?: ConversationInterpreter }
) {
  const bindAgent = options?.bindAgent ?? true
  if (bindAgent) {
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_agy' })
  }
  let interpretCalls = 0
  const interpret: ConversationInterpreter =
    options?.interpret ??
    (async () => {
      interpretCalls += 1
      return { intent: 'chat', reply: '好的', goalText: null, control: null, modelUsed: null }
    })
  const bot = createBotRuntime({
    store,
    guardrails: new GuardrailEngine(store, getToolSpec),
    dataDir: tempDir,
    getSkills: () => [],
    runTask: () => {
      throw new Error('测试中不应触发执行器')
    },
    interpretConversation: interpret
  })
  return { bot, interpretCalls: () => interpretCalls }
}

function memories(store: AdeStore, projectId: string) {
  return store.listProjectMemory(projectId)
}

describe('「记住：」存为 CEO 记忆', () => {
  it('全角冒号：原样存一条 ceo 记忆，回「已记住」，不交给 Agent', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = setupProject(store)
      const { bot, interpretCalls } = makeBot(store)

      const created = await bot.send(projectId, '记住：这个客户不要用 AI 口播')
      expect(created).toHaveLength(2)
      expect(created[1].kind).toBe('text')
      expect(created[1].text).toBe('已记住')

      const list = memories(store, projectId)
      expect(list).toHaveLength(1)
      expect(list[0].source).toBe('ceo')
      expect(list[0].content).toBe('这个客户不要用 AI 口播')
      expect(interpretCalls()).toBe(0)
    } finally {
      store.close()
    }
  })

  it('半角冒号同样生效', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = setupProject(store)
      const { bot } = makeBot(store)

      const created = await bot.send(projectId, '记住:预算上限 80 美元一天')
      expect(created[1].text).toBe('已记住')
      expect(memories(store, projectId)[0].content).toBe('预算上限 80 美元一天')
    } finally {
      store.close()
    }
  })

  it('正好 200 字能保存；开头有空白也认', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = setupProject(store)
      const { bot } = makeBot(store)

      const content = '记'.repeat(200)
      const created = await bot.send(projectId, `  记住：${content}`)
      expect(created[1].text).toBe('已记住')
      expect(memories(store, projectId)[0].content).toBe(content)
    } finally {
      store.close()
    }
  })

  it('暂停中也接受：不经过会话，不用等正在进行的回合', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = setupProject(store)
      const { bot } = makeBot(store)
      store.setBotPaused(projectId, true)

      const created = await bot.send(projectId, '记住：暂停期间也要记事')
      expect(created[1].text).toBe('已记住')
      expect(memories(store, projectId)).toHaveLength(1)
    } finally {
      store.close()
    }
  })
})

describe('「记住：」不保存的情形', () => {
  it('冒号后面是空的：回「要记住的内容是空的」，不保存', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = setupProject(store)
      const { bot, interpretCalls } = makeBot(store)

      for (const text of ['记住：', '记住：   ']) {
        const created = await bot.send(projectId, text)
        expect(created[1].text).toBe('要记住的内容是空的')
      }
      expect(memories(store, projectId)).toHaveLength(0)
      expect(interpretCalls()).toBe(0)
    } finally {
      store.close()
    }
  })

  it('超过 200 字：回「太长了…」，不保存、不截断', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = setupProject(store)
      const { bot, interpretCalls } = makeBot(store)

      const content = '记'.repeat(201)
      const created = await bot.send(projectId, `记住：${content}`)
      expect(created[1].text).toBe('太长了，没有保存（一条记忆最多 200 字）')
      // 不截断：库里什么都没有
      expect(memories(store, projectId)).toHaveLength(0)
      expect(interpretCalls()).toBe(0)
    } finally {
      store.close()
    }
  })

  it('没有可用的 Agent 时和别的消息一样只回「还没有接入 Agent」，不保存', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = setupProject(store)
      const { bot, interpretCalls } = makeBot(store, { bindAgent: false })

      const created = await bot.send(projectId, '记住：没有 Agent 时不生效')
      expect(created[1].text).toContain('尚未配置 Manager 引擎')
      expect(memories(store, projectId)).toHaveLength(0)
      expect(interpretCalls()).toBe(0)
    } finally {
      store.close()
    }
  })

  it('开头不是「记住：」的消息照常交给 Agent 理解，不存记忆', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = setupProject(store)
      const { bot, interpretCalls } = makeBot(store)

      const created = await bot.send(projectId, '请记住：这句话是普通消息')
      expect(created[1].text).toBe('好的')
      expect(memories(store, projectId)).toHaveLength(0)
      expect(interpretCalls()).toBe(1)
    } finally {
      store.close()
    }
  })
})
