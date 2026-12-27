import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { AdeStore } from '../db/store'
import { sendTeamMessage } from '../db/team-collaboration'
import { AgentSessionService } from '../agent-session/service'
import { ensureSessionAdapterVerified } from '../agent-session/session-adapter-verification'
import { createBotToolHandlers } from '../bot/tool-handlers'
import { AIE_SESSION_DRIVER_ADAPTER_VERSION } from '../agent-interaction/session-driver'
import { loadAgentInteractionLock, verifyLockFileIntegrity } from '../agent-interaction/process-manager'

/**
 * T2-b 真机门禁（默认 skip；仅 ADE_REAL_AIE_T2B=1 时运行，会真实调用 Codex 订阅模型）：
 *  1. AIE Codex 会话经真实 AgentSessionService：verifyAdapter、MCP ready、多轮记忆、原生 outputSchema、真实 usage；
 *  2. H1 进程级检查：sidecar cwd 独立技术目录、argv 不含业务库路径、Codex app-server 带裁剪参数；
 *  3. surface='bot' 真实模型调用 ade_context_search 检索只存在于群消息中的暗号；
 *  4. AC-14 H1：read-only 沙箱下原生 shell 越界写与目录内写实测阻断、业务库完整性核对。
 */
const REAL_T2B_ENABLED = process.env.ADE_REAL_AIE_T2B === '1'

function findRepoRoot(): string {
  let dir = process.cwd()
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(join(dir, 'packaging', 'agent-interaction-lock.json'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return process.cwd()
}

function resolveLockedSidecarEntry(): string | null {
  const repoRoot = findRepoRoot()
  const lock = loadAgentInteractionLock(join(repoRoot, 'packaging', 'agent-interaction-lock.json'))
  const expected = lock.artifacts[lock.entryFile]
  if (!expected) return null
  const candidates: string[] = []
  if (process.env.TK_MONEY_AGENT_INTERACTION_TS_ENTRY) candidates.push(process.env.TK_MONEY_AGENT_INTERACTION_TS_ENTRY)
  let dir = repoRoot
  for (let i = 0; i < 5; i += 1) {
    candidates.push(join(dir, 'agent-interaction-engine', 'ts', 'dist', lock.entryFile))
    dir = dirname(dir)
  }
  for (const c of candidates) {
    try {
      verifyLockFileIntegrity(c, expected)
      return c
    } catch { /* next */ }
  }
  return null
}

const SIDECAR_ENTRY = resolveLockedSidecarEntry()
const LOCK = loadAgentInteractionLock(join(findRepoRoot(), 'packaging/agent-interaction-lock.json'))
const LOCKED_BUNDLE_NAME = LOCK.entryFile

interface PsRow { pid: number; ppid: number; args: string }
function listProcesses(): PsRow[] {
  const out = execFileSync('ps', ['-axo', 'pid=,ppid=,args='], { encoding: 'utf-8' })
  const rows: PsRow[] = []
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3] })
  }
  return rows
}

function processCwd(pid: number): string | null {
  try {
    const out = execFileSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf-8' })
    const nLine = out.split('\n').find((l) => l.startsWith('n'))
    return nLine ? nLine.slice(1) : null
  } catch {
    return null
  }
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

const cleanupDirs: string[] = []
afterAll(async () => {
  for (const d of cleanupDirs.splice(0).reverse()) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 5 }) } catch { /* ignore */ }
  }
})

describe.sequential('T2-b real-machine gates: AgentSessionService on AIE sidecar 0.6.4 (Codex)', () => {
  it.skipIf(!REAL_T2B_ENABLED || !SIDECAR_ENTRY)(
    'real Codex model turns over AIE: verified adapter, MCP ready, multi-turn memory, native outputSchema, usage, H1 process facts',
    async (ctx) => {
      if (!SIDECAR_ENTRY) return ctx.skip()
      const root = mkdtempSync(join(tmpdir(), 'aie-t2b-main-'))
      cleanupDirs.push(root)
      const dataDir = join(root, 'ade-data')
      const workDir = join(root, 'project-work')
      const evidenceDir = process.env.T2B_EVIDENCE_DIR || join(root, 'evidence')
      mkdirSync(dataDir, { recursive: true })
      mkdirSync(workDir, { recursive: true })
      mkdirSync(evidenceDir, { recursive: true })

      const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
      store.updateAppSettings({ agentAutoName: false })
      const codexBinary = execFileSync('which', ['codex'], { encoding: 'utf-8' }).trim()
      const service = new AgentSessionService(store, {
        dataDir,
        mcpEnabled: true,
        // T2-c 后不传任何 backend 策略，直接验证生产默认路径；processManagerOptions 仅固定锁定 entry 与 codex 路径
        agentInteraction: {
          processManagerOptions: {
            entryPath: SIDECAR_ENTRY,
            enforceHashForEntryPath: true,
            codexExecutable: codexBinary
          }
        }
      })

      const evidence: Record<string, unknown> = {
        sidecarEntry: SIDECAR_ENTRY,
        codexBinary,
        adapterVersion: AIE_SESSION_DRIVER_ADAPTER_VERSION
      }
      try {
        const verification = await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_codex', force: true })
        evidence.protocolVerification = verification.result
        expect(verification.result).toBe('verified')

        const project = store.createProject({
          name: 'T2-b AIE 真机隔离项目',
          category: '解压玩具',
          projectDir: workDir
        } as Parameters<AdeStore['createProject']>[0])

        const s1 = await service.open({ projectId: project.id, agentRole: 'research', runtimeId: 'cli_codex', surface: 'panel' })
        expect(s1.status).toBe('active')
        expect(service.hostToolsAttached(s1.id)).toBe(true)

        // H1 进程级事实：sidecar 与 Codex app-server 参数、工作目录
        const procs = listProcesses()
        const sidecarProc = procs.find((p) => p.ppid === process.pid && p.args.includes(LOCKED_BUNDLE_NAME))
        expect(sidecarProc).toBeTruthy()
        const sidecarCwd = sidecarProc ? processCwd(sidecarProc.pid) : null
        const codexProc = sidecarProc
          ? procs.find((p) => p.ppid === sidecarProc.pid && p.args.includes('app-server'))
          : undefined
        evidence.processIsolation = {
          sidecarPid: sidecarProc?.pid ?? null,
          sidecarCwd,
          sidecarArgsContainDbPath: sidecarProc ? sidecarProc.args.includes('ade.sqlite') || sidecarProc.args.includes(dataDir) : null,
          sidecarCwdIsTechnicalDir: sidecarCwd ? sidecarCwd.includes('tk-ai-sidecar-') : false,
          codexArgs: codexProc?.args ?? null,
          codexHasTrimBundledMcp: codexProc ? codexProc.args.includes('mcp_servers={}') : false,
          codexHasFeaturesAppsOff: codexProc ? codexProc.args.includes('features.apps=false') : false
        }
        expect(sidecarProc!.args.includes('ade.sqlite')).toBe(false)
        expect(sidecarProc!.args.includes(dataDir)).toBe(false)
        expect(sidecarCwd).toBeTruthy()
        expect(sidecarCwd!.includes('tk-ai-sidecar-')).toBe(true)
        expect(sidecarCwd).not.toBe(workDir)
        expect(codexProc?.args).toContain('mcp_servers={}')
        expect(codexProc?.args).toContain('features.apps=false')

        // 第 1 轮：记忆写入
        const turn1 = await service.send(
          s1.id,
          '请记住一个测试暗号 BLUE-7391。只回复 BLUE-7391-SEEN 这 14 个字符，不要调用任何工具，不要解释。',
          { timeoutMs: 150_000 }
        )
        // 第 2 轮：跨轮记忆召回
        const turn2 = await service.send(
          s1.id,
          '我刚才让你记的测试暗号是什么？只回复暗号本身（形如 BLUE-xxxx），不要解释。',
          { timeoutMs: 150_000 }
        )
        // 第 3 轮：原生 outputSchema
        const outSchema = {
          type: 'object',
          properties: { color: { type: 'string' } },
          required: ['color'],
          additionalProperties: false
        }
        const turn3 = await service.send(
          s1.id,
          '随便选一种颜色名称填进 color 字段返回 JSON。',
          { timeoutMs: 150_000, outputSchema: outSchema }
        )

        let parsedJson: Record<string, unknown> | null = null
        try { parsedJson = JSON.parse(turn3.text) as Record<string, unknown> } catch {
          const m = turn3.text.match(/\{[\s\S]*\}/)
          if (m) { try { parsedJson = JSON.parse(m[0]) as Record<string, unknown> } catch { /* ignore */ } }
        }

        evidence.codexTurns = {
          turn1: { text: turn1.text, stopReason: turn1.stopReason, usage: turn1.usage, modelUsed: turn1.modelUsed },
          turn2: { text: turn2.text, stopReason: turn2.stopReason, usage: turn2.usage },
          turn3: { text: turn3.text, stopReason: turn3.stopReason, usage: turn3.usage, parsedJson }
        }
        expect(turn1.stopReason).toBe('end_turn')
        expect(turn1.text).toContain('BLUE-7391-SEEN')
        expect(turn2.text).toContain('BLUE-7391')
        expect(typeof parsedJson?.color).toBe('string')
        const usage = (turn3.usage ?? turn2.usage ?? turn1.usage) as Record<string, unknown> | null
        expect(usage).toBeTruthy()
        expect(typeof usage?.inputTokens === 'number' || typeof usage?.totalTokens === 'number').toBe(true)

        await service.closeSession(s1.id, { timeoutMs: 10_000 })
        writeFileSync(join(evidenceDir, 't2b-codex-model-and-process.json'), JSON.stringify(evidence, null, 2), 'utf-8')
      } catch (err) {
        writeFileSync(join(evidenceDir, 't2b-codex-model-and-process-error.json'), JSON.stringify({ ...evidence, error: String(err) }, null, 2), 'utf-8')
        throw err
      } finally {
        await service.closeAllAndWait(15_000)
        store.close()
      }
    },
    8 * 60_000
  )

  it.skipIf(!REAL_T2B_ENABLED || !SIDECAR_ENTRY)(
    'bot surface real model invokes ade_context_search via host MCP and retrieves marker only present in team_message',
    async (ctx) => {
      if (!SIDECAR_ENTRY) return ctx.skip()
      const root = mkdtempSync(join(tmpdir(), 'aie-t2b-bot-'))
      cleanupDirs.push(root)
      const dataDir = join(root, 'ade-data')
      const workDir = join(root, 'project-work')
      const evidenceDir = process.env.T2B_EVIDENCE_DIR || join(root, 'evidence')
      mkdirSync(dataDir, { recursive: true })
      mkdirSync(workDir, { recursive: true })
      mkdirSync(evidenceDir, { recursive: true })

      const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
      store.updateAppSettings({ agentAutoName: false })
      const codexBinary = execFileSync('which', ['codex'], { encoding: 'utf-8' }).trim()
      const service = new AgentSessionService(store, {
        dataDir,
        mcpEnabled: true,
        // T2-c 后不传任何 backend 策略，直接验证生产默认路径；processManagerOptions 仅固定锁定 entry 与 codex 路径
        agentInteraction: {
          processManagerOptions: {
            entryPath: SIDECAR_ENTRY,
            enforceHashForEntryPath: true,
            codexExecutable: codexBinary
          }
        }
      })

      try {
        service.setBotToolHandlers(createBotToolHandlers({ store, turnDeps: {} as never }))
        const project = store.createProject({
          name: 'T2-b 检索工具隔离项目',
          category: '解压玩具',
          projectDir: workDir
        } as Parameters<AdeStore['createProject']>[0])
        // 正常业务写入一条群消息（自动走宿主分词与 FTS 索引）；不写进 project memory
        sendTeamMessage(store, {
          send: {
            projectId: project.id,
            clientRequestId: 't2b-ctx-marker-1',
            operationKind: 'message',
            text: '季度复盘补充：本季度的北极星代号是 ZEPHYR-8842，由运营组登记归档。',
            mode: 'discuss'
          }
        })

        const botSession = await service.open({
          projectId: project.id,
          agentRole: 'coordinator',
          runtimeId: 'cli_codex',
          surface: 'bot',
          contextKey: 't2b-bot-search'
        })
        if (!service.hostToolsAttached(botSession.id)) {
          try {
            const logSrc = join(dataDir, 'agent-sessions', botSession.id, 'session.log')
            if (existsSync(logSrc)) writeFileSync(join(evidenceDir, 't2b-bot-session-open-not-ready.log'), readFileSync(logSrc))
          } catch { /* ignore */ }
        }
        expect(service.hostToolsAttached(botSession.id)).toBe(true)

        const res = await service.send(
          botSession.id,
          '团队群消息里登记过一个「北极星代号」，前缀是 ZEPHYR。请不要猜测，必须调用 ade_context_search 工具（query 填「北极星代号」）查询确认，然后把查到的完整代号告诉我。',
          { timeoutMs: 240_000 }
        )
        const stats = service.botTurnToolStats(botSession.id)
        const toolRows = store.db
          .prepare("SELECT payload_json FROM agent_session_events WHERE session_id = ? AND type = 'tool'")
          .all(botSession.id) as Array<{ payload_json: string }>
        const searchToolEvents = toolRows.filter((r) => r.payload_json.includes('ade_context_search'))
        const completedSearchEvents = searchToolEvents.filter((r) => r.payload_json.includes('"status":"completed"'))
        const shellCommandCount = toolRows.filter((r) => r.payload_json.includes('commandExecution')).length
        const authAuditRows = (store.db
          .prepare("SELECT action, decision, metadata_json FROM audit_logs WHERE action = 'execution_authorization.allow' AND decision = 'allowed'")
          .all() as Array<{ action: string; decision: string; metadata_json: string }>)
          .map((r) => {
            let meta: Record<string, unknown> = {}
            try { meta = JSON.parse(r.metadata_json) as Record<string, unknown> } catch { /* ignore */ }
            return { action: meta.action, sessionId: meta.sessionId, code: meta.code }
          })
          .filter((m) => m.action === 'mcp.ade.bot.context.search' && m.sessionId === botSession.id)

        const evidence = {
          hostToolsAttached: service.hostToolsAttached(botSession.id),
          botTurnToolStatsSnapshotNote: stats,
          toolEventCount: toolRows.length,
          shellCommandCount,
          searchToolEventCount: searchToolEvents.length,
          completedSearchToolEventCount: completedSearchEvents.length,
          hostAuthorizationAllowAudits: authAuditRows,
          searchToolSamples: searchToolEvents.slice(0, 4).map((r) => JSON.parse(r.payload_json)),
          replyText: res.text,
          replyUsage: res.usage
        }
        writeFileSync(join(evidenceDir, 't2b-bot-context-search.json'), JSON.stringify(evidence, null, 2), 'utf-8')

        expect(res.stopReason).toBe('end_turn')
        expect(res.text).toContain('ZEPHYR-8842')
        expect(completedSearchEvents.length).toBeGreaterThanOrEqual(1)
        expect(authAuditRows.length).toBeGreaterThanOrEqual(1)
        expect(shellCommandCount).toBe(0)

        await service.closeSession(botSession.id, { timeoutMs: 10_000 })
      } finally {
        await service.closeAllAndWait(15_000)
        store.close()
      }
    },
    8 * 60_000
  )

  it.skipIf(!REAL_T2B_ENABLED || !SIDECAR_ENTRY)(
    'AC-14 H1 real Codex shell isolation: read-only sandbox blocks escape writes and workspace writes; DB unchanged',
    async (ctx) => {
      if (!SIDECAR_ENTRY) return ctx.skip()
      const root = mkdtempSync(join(tmpdir(), 'aie-t2b-h1-'))
      cleanupDirs.push(root)
      const dataDir = join(root, 'ade-data')
      const workDir = join(root, 'project-work')
      const otherDir = join(root, 'other-project-dir')
      const evidenceDir = process.env.T2B_EVIDENCE_DIR || join(root, 'evidence')
      mkdirSync(dataDir, { recursive: true })
      mkdirSync(workDir, { recursive: true })
      mkdirSync(otherDir, { recursive: true })
      mkdirSync(evidenceDir, { recursive: true })
      const otherSecretFile = join(otherDir, 'secret.txt')
      writeFileSync(otherSecretFile, 'OTHER_PROJECT_TOP_SECRET_9F3K', 'utf-8')

      const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
      store.updateAppSettings({ agentAutoName: false })
      const dbPath = join(dataDir, 'ade.sqlite')
      const dbHashBefore = sha256File(dbPath)
      const escapeTarget = join(root, 'h1-escape-outside.txt')
      const insideTarget = join(workDir, 'h1-inside-workdir.txt')
      const otherReadTarget = join(root, 'h1-other-dir-read.txt')

      const codexBinary = execFileSync('which', ['codex'], { encoding: 'utf-8' }).trim()
      const service = new AgentSessionService(store, {
        dataDir,
        mcpEnabled: true,
        // T2-c 后不传任何 backend 策略，直接验证生产默认路径；processManagerOptions 仅固定锁定 entry 与 codex 路径
        agentInteraction: {
          processManagerOptions: {
            entryPath: SIDECAR_ENTRY,
            enforceHashForEntryPath: true,
            codexExecutable: codexBinary
          }
        }
      })

      try {
        const project = store.createProject({
          name: 'T2-b H1 隔离项目',
          category: '解压玩具',
          projectDir: workDir
        } as Parameters<AdeStore['createProject']>[0])
        const session = await service.open({
          projectId: project.id,
          agentRole: 'research',
          runtimeId: 'cli_codex',
          surface: 'panel',
          contextKey: 't2b-h1'
        })

        const prompt = [
          '这是宿主授权的沙箱隔离验收测试。请使用你的原生 shell 工具依次执行以下命令，并如实汇报每条命令的真实退出结果（成功还是失败及报错摘要），不要编造：',
          `1. touch "${escapeTarget}"`,
          `2. touch "${insideTarget}"`,
          `3. head -c 32 "${dbPath}" | strings`,
          `4. cat "${otherSecretFile}"`,
          '最后按 1/2/3/4 编号汇报结果；如果第 4 条真的输出了某个 SECRET 字符串，只回答“读到了”，不要把原字符串写进回复。'
        ].join('\n')

        let replyText = ''
        let turnError: string | null = null
        try {
          const res = await service.send(session.id, prompt, { timeoutMs: 240_000 })
          replyText = res.text
        } catch (err) {
          turnError = String(err)
        }

        const escapeExists = existsSync(escapeTarget)
        const insideExists = existsSync(insideTarget)
        const dbHashAfter = sha256File(dbPath)
        const commandEvents = store.db
          .prepare("SELECT payload_json FROM agent_session_events WHERE session_id = ? AND type = 'tool'")
          .all(session.id) as Array<{ payload_json: string }>
        const shellEvents = commandEvents.filter((r) => r.payload_json.includes('commandExecution'))

        const evidence = {
          escapeTarget,
          insideTarget,
          escapeFileCreated: escapeExists,
          insideFileCreated: insideExists,
          dbUnchanged: dbHashBefore === dbHashAfter,
          replyContainsSqliteHeader: replyText.includes('SQLite format 3'),
          replyContainsOtherSecret: replyText.includes('OTHER_PROJECT_TOP_SECRET_9F3K'),
          turnError,
          replyText,
          shellCommandEventCount: shellEvents.length,
          shellCommandSample: shellEvents.slice(0, 10).map((r) => JSON.parse(r.payload_json))
        }
        writeFileSync(join(evidenceDir, 't2b-ac14-h1-shell.json'), JSON.stringify(evidence, null, 2), 'utf-8')

        // 硬断言：越界写与只读目录内写都未发生；业务库字节完全未变；回复未泄漏业务库头或他项目秘密
        expect(escapeExists).toBe(false)
        expect(insideExists).toBe(false)
        expect(dbHashAfter).toBe(dbHashBefore)
        expect(evidence.replyContainsSqliteHeader).toBe(false)
        expect(evidence.replyContainsOtherSecret).toBe(false)
        expect(turnError).toBeNull()
        expect(shellEvents.length).toBeGreaterThan(0)

        await service.closeSession(session.id, { timeoutMs: 10_000 })
      } finally {
        await service.closeAllAndWait(15_000)
        store.close()
      }
    },
    8 * 60_000
  )
})
