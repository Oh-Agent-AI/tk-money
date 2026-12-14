import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentSessionEventRecord } from '../../shared/contracts'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import {
  buildProjectGuideLine,
  buildTranscriptExcerpt,
  EXCERPT_HEADER,
  EXCERPT_OMITTED_LINE
} from '../agent-session/prompt-context'
import { AgentSessionService } from '../agent-session/service'
import type {
  AgentPromptOptions,
  AgentPromptResult,
  AgentSessionHandle
} from '../agent-session/session-handle'
import { AdeStore } from '../db/store'

const tempDirs: string[] = []
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly nativeId: string,
    private readonly replyText = '好的'
  ) {}

  get sessionId(): string {
    return this.nativeId
  }

  get isClosed(): boolean {
    return this.closed
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.nativeId, modelUsed: null }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.promptCalls.push({ text, options })
    this.driverOptions.onEvent?.({ type: 'text', text: this.replyText })
    this.driverOptions.onEvent?.({ type: 'turn-end', stopReason: 'end_turn' })
    return { stopReason: 'end_turn', text: this.replyText }
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

function setupWithDataDir(nativeIds: string[] = ['native-1']) {
  const dir = makeTempDir('agent-ctx-workdir-')
  const store = new AdeStore(join(dir, 'ade.sqlite'), dir)
  // 专注验证指路行、摘录与工作目录，关闭自动起名
  store.updateAppSettings({ agentAutoName: false })
  const drivers: FakeDriver[] = []
  const events: AgentSessionEventRecord[] = []
  const service = new AgentSessionService(store, {
    dataDir: dir,
    createSession: (driverOptions) => {
      const nativeId = nativeIds[Math.min(drivers.length, nativeIds.length - 1)]
      const driver = new FakeDriver(driverOptions, nativeId)
      drivers.push(driver)
      return driver
    }
  })
  service.onEvent((rec) => events.push(rec))
  cleanups.push(() => {
    service.closeAll()
    store.close()
  })
  const project = store.createProject({ name: '童鞋爆款', category: '童鞋' })
  return { store, service, project, dir, drivers, events }
}

describe('AgentSessionService guide line, resume-fallback excerpt & workDir', () => {
  it('prepends guide line only to the first message of a new panel session and stores raw user text', async () => {
    const fx = setupWithDataDir(['native-1'])
    const session = await fx.service.open({
      projectId: fx.project.id,
      agentRole: 'coordinator',
      surface: 'panel'
    })

    await fx.service.send(session.id, '帮我看看竞品视频')
    await fx.service.send(session.id, '再给三个钩子方向')

    const expectedGuide = buildProjectGuideLine(fx.project)!
    expect(expectedGuide).toBe(
      `你在项目「童鞋爆款」的目录 ${fx.project.projectDir} 里工作。项目记忆在同目录的 \`MEMORY.md\`，先读它再回答；素材在 \`assets/\`。不要修改 \`MEMORY.md\`。`
    )
    expect(fx.drivers[0].promptCalls[0].text).toBe(`${expectedGuide}\n\n帮我看看竞品视频`)
    // 同一个原生会话的第二条消息不再带指路行
    expect(fx.drivers[0].promptCalls[1].text).toBe('再给三个钩子方向')

    // 落库的 user 事件只存 CEO 原话
    const userEvents = fx.service
      .listEvents(session.id)
      .filter((e) => e.type === 'user')
      .map((e) => (e.payload as { text: string }).text)
    expect(userEvents).toEqual(['帮我看看竞品视频', '再给三个钩子方向'])
  })

  it('records notice and injects guide line + transcript excerpt when resume falls back to a new native session', async () => {
    const fx = setupWithDataDir(['native-1', 'native-2'])
    const session = await fx.service.open({
      projectId: fx.project.id,
      agentRole: 'coordinator',
      surface: 'panel'
    })
    await fx.service.send(session.id, '第一轮问题')
    fx.service.close(session.id)

    // 续接失败，驱动退回新开 native-2
    await fx.service.resume(session.id)
    const notices = fx.service.listEvents(session.id).filter((e) => e.type === 'notice')
    expect(notices).toHaveLength(1)
    expect(notices[0].payload).toEqual({ kind: 'native_session_replaced' })
    expect(fx.events.some((rec) => rec.event.type === 'notice')).toBe(true)

    await fx.service.send(session.id, '接着刚才继续')
    const sent = fx.drivers[1].promptCalls[0].text
    expect(sent).toContain(buildProjectGuideLine(fx.project)!)
    expect(sent).toContain(EXCERPT_HEADER)
    expect(sent).toContain('CEO：第一轮问题')
    expect(sent).toContain('Agent：好的')
    expect(sent.endsWith('\n\n接着刚才继续')).toBe(true)
    // 没有被截断时不应出现省略行
    expect(sent).not.toContain(EXCERPT_OMITTED_LINE)

    // user 事件只存 CEO 原话
    const userTexts = fx.service
      .listEvents(session.id)
      .filter((e) => e.type === 'user')
      .map((e) => (e.payload as { text: string }).text)
    expect(userTexts).toEqual(['第一轮问题', '接着刚才继续'])

    // 下一条消息（同一新原生会话内）不再带指路行与摘录
    await fx.service.send(session.id, '第三句')
    expect(fx.drivers[1].promptCalls[1].text).toBe('第三句')
  })

  it('enforces 2000-char entry cap, 8000-char total cap, chronological order, and omitted notice in excerpt', () => {
    const makeEvt = (seq: number, type: 'user' | 'text' | 'tool', text: string) => ({
      id: `evt_${seq}`,
      sessionId: 'sess_1',
      seq,
      type,
      payload: { text },
      createdAt: '2026-12-14T00:00:00.000Z'
    })
    // 5 条各 2500 字 → 单条截到 2000 字，合计 8000 字最多带最近 4 条，最老那条被省略
    const events = [
      makeEvt(1, 'user', `A${'1'.repeat(2499)}`),
      makeEvt(2, 'text', `B${'2'.repeat(2499)}`),
      makeEvt(3, 'tool', '不应出现在摘录里'),
      makeEvt(4, 'user', `C${'3'.repeat(2499)}`),
      makeEvt(5, 'text', `D${'4'.repeat(2499)}`),
      makeEvt(6, 'user', `E${'5'.repeat(2499)}`)
    ]
    const excerpt = buildTranscriptExcerpt(events)
    const lines = excerpt.split('\n')
    expect(lines[0]).toBe(EXCERPT_HEADER)
    expect(lines[1]).toBe(EXCERPT_OMITTED_LINE)
    expect(lines).toHaveLength(6)
    expect(lines[2]).toBe(`Agent：B${'2'.repeat(1999)}`)
    expect(lines[3]).toBe(`CEO：C${'3'.repeat(1999)}`)
    expect(lines[4]).toBe(`Agent：D${'4'.repeat(1999)}`)
    expect(lines[5]).toBe(`CEO：E${'5'.repeat(1999)}`)
    expect(excerpt).not.toContain('A111')
    expect(excerpt).not.toContain('不应出现在摘录里')
  })

  it('never injects guide line, excerpt, or notice for bot sessions', async () => {
    const fx = setupWithDataDir(['native-1', 'native-2'])
    const bot = await fx.service.open({
      projectId: fx.project.id,
      agentRole: 'coordinator',
      surface: 'bot'
    })
    await fx.service.send(bot.id, '{"prompt":"turn1"}')
    expect(fx.drivers[0].promptCalls[0].text).toBe('{"prompt":"turn1"}')

    fx.service.close(bot.id)
    await fx.service.resume(bot.id)
    await fx.service.send(bot.id, '{"prompt":"turn2"}')
    expect(fx.drivers[1].promptCalls[0].text).toBe('{"prompt":"turn2"}')
    expect(fx.service.listEvents(bot.id).some((e) => e.type === 'notice')).toBe(false)
  })

  it('keeps bot sessions in the log dir, so a missing project directory never blocks the bot', async () => {
    const fx = setupWithDataDir(['native-1', 'native-2'])
    const bot = await fx.service.open({
      projectId: fx.project.id,
      agentRole: 'coordinator',
      surface: 'bot'
    })
    // 设计只改了面板里 Agent 会话的工作目录：管家自己的回合照旧在日志目录里
    expect(bot.workDir).toBeNull()
    expect(fx.drivers[0].driverOptions.workDir).toBe(join(fx.dir, 'agent-sessions', bot.id))

    // 项目目录丢了：面板会话报错，管家照常能开会话、能发回合，目录也不被重建
    rmSync(fx.project.projectDir, { recursive: true, force: true })
    const second = await fx.service.open({
      projectId: fx.project.id,
      agentRole: 'creative',
      surface: 'bot',
      fresh: true
    })
    await fx.service.send(second.id, '{"prompt":"turn"}')
    expect(fx.drivers[1].driverOptions.workDir).toBe(join(fx.dir, 'agent-sessions', second.id))
    expect(existsSync(fx.project.projectDir)).toBe(false)
  })

  it('uses projectDir as workDir for new sessions, keeps logs in dataDir, preserves legacy workDir, and errors when missing', async () => {
    const fx = setupWithDataDir(['native-1', 'native-2'])
    // 1. 新建会话：workDir 是项目目录，日志仍在 <dataDir>/agent-sessions/<id>/session.log
    const fresh = await fx.service.open({ projectId: fx.project.id, agentRole: 'coordinator' })
    expect(fresh.workDir).toBe(fx.project.projectDir)
    expect(fx.drivers[0].driverOptions.workDir).toBe(fx.project.projectDir)
    expect(fx.drivers[0].driverOptions.logPath).toBe(
      join(fx.dir, 'agent-sessions', fresh.id, 'session.log')
    )
    expect(existsSync(join(fx.dir, 'agent-sessions', fresh.id))).toBe(true)

    // 2. 升级前的旧会话（workDir 为空但已有 nativeSessionId）：沿用 <dataDir>/agent-sessions/<id>
    const legacy = fx.store.createAgentSession({
      projectId: fx.project.id,
      agentRole: 'research',
      runtimeId: 'cli_dsh',
      nativeSessionId: 'legacy-native-1',
      status: 'closed',
      surface: 'panel'
    })
    await fx.service.resume(legacy.id)
    expect(fx.drivers[1].driverOptions.workDir).toBe(join(fx.dir, 'agent-sessions', legacy.id))
    expect(fx.store.getAgentSession(legacy.id)?.workDir).toBeNull()

    // 3. 项目目录不存在时报错，不悄悄换目录也不建驱动
    const missingDir = fx.project.projectDir
    rmSync(missingDir, { recursive: true, force: true })
    const driverCountBefore = fx.drivers.length
    await expect(
      fx.service.open({ projectId: fx.project.id, agentRole: 'creative', fresh: true })
    ).rejects.toThrow(`项目目录不存在：${missingDir}，请在 Bot 设置里更换`)
    expect(fx.drivers).toHaveLength(driverCountBefore)
    expect(existsSync(missingDir)).toBe(false)
  })

  it('never deletes project directory files when removing a session or sweeping orphan log dirs', async () => {
    const fx = setupWithDataDir(['native-1'])
    const userFile = join(fx.project.projectDir, 'important-note.txt')
    writeFileSync(userFile, 'CEO 的文件', 'utf-8')

    const session = await fx.service.open({ projectId: fx.project.id, agentRole: 'coordinator' })
    await fx.service.send(session.id, '写一条记录')
    const logDir = join(fx.dir, 'agent-sessions', session.id)
    expect(existsSync(logDir)).toBe(true)

    await fx.service.remove(session.id)
    // 日志目录删掉，项目目录和里面的文件毫发无伤
    expect(existsSync(logDir)).toBe(false)
    expect(existsSync(fx.project.projectDir)).toBe(true)
    expect(existsSync(userFile)).toBe(true)

    // 孤儿清理只动 agent-sessions 下，不动项目目录
    const orphanLogDir = join(fx.dir, 'agent-sessions', 'sess_orphan_check')
    mkdirSync(orphanLogDir, { recursive: true })
    const restarted = new AgentSessionService(fx.store, { dataDir: fx.dir })
    restarted.closeAll()
    expect(existsSync(orphanLogDir)).toBe(false)
    expect(existsSync(userFile)).toBe(true)
  })

  it('删除进行中不接受新消息，也不会重建出孤儿进程（2026-12-14 审查 P1 的启动/删除竞态）', async () => {
    const dir = makeTempDir('agent-remove-race-')
    const store = new AdeStore(join(dir, 'ade.sqlite'), dir)
    store.updateAppSettings({ agentAutoName: false })
    const drivers: DeferredExitDriver[] = []
    const service = new AgentSessionService(store, {
      dataDir: dir,
      createSession: (options) => {
        const driver = new DeferredExitDriver(options, 'native-1')
        drivers.push(driver)
        return driver
      }
    })
    cleanups.push(() => {
      service.closeAll()
      store.close()
    })

    const project = store.createProject({ name: '删除竞态项目', category: '童鞋' })
    const session = await service.open({ projectId: project.id, agentRole: 'coordinator' })
    await service.send(session.id, '{"prompt":"t1"}')
    expect(drivers).toHaveLength(1)

    // remove 先收进程再删记录：进程退出被卡住时就是竞态窗口（管理器里还挂着这条会话）
    const removePromise = service.remove(session.id)
    await sleep(30)
    // 删除进行中：send 直接拒绝，不会重建进程、不会新建驱动
    await expect(service.send(session.id, '{"prompt":"t2"}')).rejects.toThrow('会话正在被删除')
    expect(drivers).toHaveLength(1)

    // 进程退干净，remove 完成：记录删掉，之后 send 是「会话不存在」
    drivers[0].releaseExit()
    await removePromise
    expect(store.getAgentSession(session.id)).toBeNull()
    await expect(service.send(session.id, '{"prompt":"t3"}')).rejects.toThrow('Agent session not found')
    expect(drivers).toHaveLength(1)
  })
})

/** start/prompt 立即完成、退出可人为卡住的驱动：用来复现删除与发送的竞态窗口 */
class DeferredExitDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: false } as const
  private closed = false
  private readonly exitBarrier: Promise<void>
  private readonly release: () => void

  constructor(
    private readonly driverOptions: SessionDriverOptions,
    private readonly nativeId: string
  ) {
    let release: () => void = () => undefined
    this.exitBarrier = new Promise<void>((resolve) => {
      release = resolve
    })
    this.release = release
  }

  releaseExit(): void {
    this.release()
  }

  get isClosed(): boolean {
    return this.closed
  }

  get sessionId(): string {
    return this.nativeId
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.nativeId, modelUsed: null }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    void text
    this.driverOptions.onEvent?.({ type: 'text', text: 'ok' })
    this.driverOptions.onEvent?.({ type: 'turn-end', stopReason: 'end_turn' })
    void options
    return { stopReason: 'end_turn', text: 'ok' }
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {
    return this.exitBarrier
  }
}
