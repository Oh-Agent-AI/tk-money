import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { AdeStore } from '../db/store'
import { AgentSessionService } from '../agent-session/service'
import { createBotToolHandlers } from '../bot/tool-handlers'
import { loadAgentInteractionLock, verifyLockFileIntegrity } from '../agent-interaction/process-manager'

/**
 * T2-c 切默认门禁补齐真机实测（默认 skip；仅 ADE_REAL_AIE_T2C=1 运行）：
 * 1. 真实模型回合中途宿主 AbortSignal 取消：返回 stopReason='cancelled'，关会话后无该 workDir 的残留 app-server；
 * 2. 宿主 MCP 每调用独立鉴权：同一面板会话真实 token 调普通只读工具可用、调 bot-only 检索工具被宿主拒绝并写拒绝审计，无效 Bearer 返回 HTTP 401。
 */
const REAL_T2C_ENABLED = process.env.ADE_REAL_AIE_T2C === '1'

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
const LOCKED_BUNDLE_NAME = loadAgentInteractionLock(join(findRepoRoot(), 'packaging/agent-interaction-lock.json')).entryFile

function listProcessArgs(): string {
  return execFileSync('ps', ['-axo', 'args='], { encoding: 'utf-8' })
}

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 5 }) } catch { /* ignore */ }
  }
})

describe.sequential('T2-c real-machine supplementary gates on default AIE cli_codex path', () => {
  it.skipIf(!REAL_T2C_ENABLED || !SIDECAR_ENTRY)(
    'host signal abort mid-turn returns cancelled and closeSession leaves no app-server for session workDir',
    async (ctx) => {
      if (!SIDECAR_ENTRY) return ctx.skip()
      const root = mkdtempSync(join(tmpdir(), 'aie-t2c-cancel-'))
      dirs.push(root)
      const dataDir = join(root, 'ade-data')
      const workDir = join(root, 'project-work')
      const evidenceDir = process.env.T2C_EVIDENCE_DIR || join(root, 'evidence')
      mkdirSync(dataDir, { recursive: true })
      mkdirSync(workDir, { recursive: true })
      mkdirSync(evidenceDir, { recursive: true })

      const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
      store.updateAppSettings({ agentAutoName: false })
      const codexBinary = execFileSync('which', ['codex'], { encoding: 'utf-8' }).trim()
      const service = new AgentSessionService(store, {
        dataDir,
        mcpEnabled: true,
        // 不传 runtimeBackends：验证业务默认 AIE 路径
        agentInteraction: {
          processManagerOptions: { entryPath: SIDECAR_ENTRY, enforceHashForEntryPath: true, codexExecutable: codexBinary }
        }
      })

      try {
        const project = store.createProject({
          name: 'T2-c 取消隔离项目',
          category: '解压玩具',
          projectDir: workDir
        } as Parameters<AdeStore['createProject']>[0])
        const session = await service.open({ projectId: project.id, agentRole: 'research', runtimeId: 'cli_codex', surface: 'panel' })

        const controller = new AbortController()
        const t0 = Date.now()
        let sawTextDelta = false
        const timer = setTimeout(() => controller.abort(), 4_000)
        const res = await service.send(
          session.id,
          '请从 1 数到 1000，每个数字单独一行，中间不要停、不要解释，一直数到 1000 为止。',
          { timeoutMs: 120_000, signal: controller.signal, onEvent: (ev) => { if (ev.type === 'text') sawTextDelta = true } }
        ).finally(() => clearTimeout(timer))
        const elapsedMs = Date.now() - t0

        const closeRes = await service.closeSession(session.id, { timeoutMs: 12_000 })
        await service.closeAllAndWait(12_000)
        // 等子进程树退出信号生效后核对无带该唯一 workDir 的 app-server 残留
        await new Promise((r) => setTimeout(r, 1_500))
        const remainingWithWorkDir = listProcessArgs().split('\n').filter((line) => line.includes(workDir) && line.includes('app-server'))

        const turnEndRows = store.db
          .prepare("SELECT payload_json FROM agent_session_events WHERE session_id = ? AND type = 'turn-end'")
          .all(session.id) as Array<{ payload_json: string }>

        const evidence = {
          sidecarBundle: LOCKED_BUNDLE_NAME,
          workDir,
          elapsedMs,
          sawTextDelta,
          stopReason: res.stopReason,
          textChars: res.text.length,
          closeOutcome: closeRes.outcome,
          closeConfirmed: closeRes.confirmed,
          turnEndEvents: turnEndRows.map((r) => JSON.parse(r.payload_json)),
          remainingAppServerProcessesWithWorkDir: remainingWithWorkDir.length
        }
        writeFileSync(join(evidenceDir, 't2c-cancel-stop.json'), JSON.stringify(evidence, null, 2), 'utf-8')

        expect(controller.signal.aborted).toBe(true)
        expect(res.stopReason).toBe('cancelled')
        expect(remainingWithWorkDir).toEqual([])
      } finally {
        await service.closeAllAndWait(15_000)
        store.close()
      }
    },
    6 * 60_000
  )

  it.skipIf(!REAL_T2C_ENABLED || !SIDECAR_ENTRY)(
    'host HTTP MCP per-call authorization: same panel token allowed for read tool, denied for bot-only tool with blocked audit, 401 for bad token',
    async (ctx) => {
      if (!SIDECAR_ENTRY) return ctx.skip()
      const root = mkdtempSync(join(tmpdir(), 'aie-t2c-mcpauth-'))
      dirs.push(root)
      const dataDir = join(root, 'ade-data')
      const workDir = join(root, 'project-work')
      const evidenceDir = process.env.T2C_EVIDENCE_DIR || join(root, 'evidence')
      mkdirSync(dataDir, { recursive: true })
      mkdirSync(workDir, { recursive: true })
      mkdirSync(evidenceDir, { recursive: true })

      const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
      store.updateAppSettings({ agentAutoName: false })
      const codexBinary = execFileSync('which', ['codex'], { encoding: 'utf-8' }).trim()
      const service = new AgentSessionService(store, {
        dataDir,
        mcpEnabled: true,
        agentInteraction: {
          processManagerOptions: { entryPath: SIDECAR_ENTRY, enforceHashForEntryPath: true, codexExecutable: codexBinary }
        }
      })

      try {
        service.setBotToolHandlers(createBotToolHandlers({ store, turnDeps: {} as never }))
        const project = store.createProject({
          name: 'T2-c MCP 鉴权隔离项目',
          category: '解压玩具',
          projectDir: workDir
        } as Parameters<AdeStore['createProject']>[0])
        // 只 open 会话（不发 prompt，零模型 token）以建立真实会话行与授权上下文；MCP 配置另行签发给同一业务会话 id
        const panelSession = await service.open({ projectId: project.id, agentRole: 'coordinator', runtimeId: 'cli_codex', surface: 'panel' })

        const adeMcp = (service as unknown as { adeMcp: { issueSessionConfig(id: string): Promise<{ url: string; headers?: Array<{ name: string; value: string }> }> } }).adeMcp
        const issued = await adeMcp.issueSessionConfig(panelSession.id)
        const url = issued.url
        const authHeader = issued.headers?.find((h) => h.name.toLowerCase() === 'authorization')?.value ?? ''
        expect(authHeader.startsWith('Bearer ')).toBe(true)

        async function callMcp(headers: Record<string, string>, name: string, args: Record<string, unknown>, id: number) {
          const resp = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
          })
          const text = await resp.text()
          let body: Record<string, unknown> | null = null
          try { body = text ? JSON.parse(text) as Record<string, unknown> : null } catch { /* ignore */ }
          return { status: resp.status, body, rawLen: text.length }
        }

        const bearer = { Authorization: authHeader }
        // H2：MCP 工具只允许在活动模型回合内调用（回合外统一 revoked）。
        // 因此先发起一个慢速真实模型回合，再轮询直到宿主观测到活动回合门禁打开，然后在回合存活期内并发验证每次调用独立裁决。
        const slowTurn = service.send(
          panelSession.id,
          '请慢慢从 1 数到 800，每个数字单独一行，不要跳过，不要提前结束。',
          { timeoutMs: 120_000 }
        )
        const slowSettled = slowTurn.then(
          (r) => ({ ok: true as const, r }),
          (e: unknown) => ({ ok: false as const, e })
        )
        let allowedReadTool = await callMcp(bearer, 'ade_work_order_read', {}, 100)
        const pollStart = Date.now()
        while (
          (extractText(allowedReadTool.body).includes('当前会话没有活动回合') || !allowedReadTool.body?.result) &&
          Date.now() - pollStart < 30_000
        ) {
          await new Promise((r) => setTimeout(r, 400))
          allowedReadTool = await callMcp(bearer, 'ade_work_order_read', {}, 100 + Math.floor((Date.now() - pollStart) / 400))
        }
        const deniedBotTool = await callMcp(bearer, 'ade_context_search', { query: '北极星' }, 201)
        const badTokenResp = await callMcp({ Authorization: 'Bearer totally-invalid-token-t2c' }, 'ade_work_order_read', {}, 202)
        await service.closeSession(panelSession.id, { timeoutMs: 12_000 })
        const slowResult = await slowSettled

        const blockedAuditCount = (store.db
          .prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE decision = 'blocked' AND metadata_json LIKE ?")
          .get('%"action":"mcp.ade.bot.context.search"%') as { n: number }).n

        function extractText(body: Record<string, unknown> | null): string {
          const r = body?.result as { content?: Array<{ text?: string }> } | undefined
          return r?.content?.map((c) => c.text ?? '').join('') ?? ''
        }

        const evidence = {
          panelSessionId: panelSession.id,
          botOnlyCallHttpStatus: deniedBotTool.status,
          botOnlyCallResultSnippet: extractText(deniedBotTool.body).slice(0, 400),
          botOnlyIsError: Boolean((deniedBotTool.body?.result as { isError?: boolean } | undefined)?.isError),
          readToolCallHttpStatus: allowedReadTool.status,
          readToolIsError: Boolean((allowedReadTool.body?.result as { isError?: boolean } | undefined)?.isError),
          readToolResultSnippet: extractText(allowedReadTool.body).slice(0, 200),
          badTokenHttpStatus: badTokenResp.status,
          slowTurnSettled: slowResult.ok ? { stopReason: slowResult.r.stopReason } : { error: String(slowResult.e) },
          blockedAuditCountForContextSearch: blockedAuditCount
        }
        writeFileSync(join(evidenceDir, 't2c-mcp-per-call-authz.json'), JSON.stringify(evidence, null, 2), 'utf-8')

        expect(deniedBotTool.status).toBe(200)
        expect(evidence.botOnlyIsError).toBe(true)
        expect(evidence.botOnlyCallResultSnippet).toContain('authorization_denied')
        expect(blockedAuditCount).toBeGreaterThanOrEqual(1)

        expect(allowedReadTool.status).toBe(200)
        expect(extractText(allowedReadTool.body)).not.toContain('authorization_denied')
        expect(badTokenResp.status).toBe(401)

      } finally {
        await service.closeAllAndWait(15_000)
        store.close()
      }
    },
    4 * 60_000
  )
})
