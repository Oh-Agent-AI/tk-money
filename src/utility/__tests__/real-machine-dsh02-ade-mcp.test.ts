import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { WorkOrderProposalContent } from '../../shared/work-order-contracts'
import { AdeStore } from '../db/store'
import { confirmOrder, createWorkOrderProposal, submitWorkOrderProposal } from '../db/work-orders'
import type { AdeMcpSessionRuntimeState } from '../mcp/ade-mcp-authorization'
import { AdeMcpHost } from '../mcp/ade-mcp-host'

// RG-05 真机证据（默认跳过）：只有显式设置 ADE_REAL_MACHINE_DSH02=1 才会运行。
// 它会启动真实（外置安装的）DSH、调用真实模型并产生费用，因此普通回归一律
// skip，不触碰任何付费服务。验证方式见文件底部的说明。
const REAL_MACHINE_ENABLED = process.env.ADE_REAL_MACHINE_DSH02 === '1'

const scriptPath = fileURLToPath(new URL('../../../scripts/dsh-acp-subagent-acceptance.mjs', import.meta.url))
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))

function orderContent(title: string): WorkOrderProposalContent {
  return {
    title,
    ownerId: 'manager-1',
    planId: null,
    originalRef: { quote: 'RG-05 真机工单目标与验收条件' },
    intent: { summary: '验证原生子代理直接调用 ADE 工具', expectedOutcome: '两个子代理各自读取工单并汇报标题' },
    constraints: [],
    criteria: [
      {
        id: 'report',
        statement: '两个子代理各自直接调用 ade_work_order_read 并汇报工单标题',
        required: true,
        method: '真机验收脚本对照宿主审计',
        scope: '本项目本工单',
        source: '任务交付',
        target: { kind: 'artifact', deliverable: 'rg05-evidence' },
        window: null,
        verifier: 'ceo'
      }
    ],
    deadline: null,
    timezone: null,
    pendingAuthorizations: [],
    notes: null
  }
}

function walkFiles(root: string): string[] {
  const out: string[] = []
  if (!existsSafe(root)) return out
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const p = join(root, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(p))
    else out.push(p)
  }
  return out
}

function existsSafe(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

/** 证据目录里任何一个文件都不得出现令牌。 */
function evidenceContainsSecret(root: string, secret: string): boolean {
  return walkFiles(root).some((file) => readFileSync(file, 'utf8').includes(secret))
}

describe('RG-05 真机 DSH-02 + ADE MCP 验收', () => {
  it.skipIf(!REAL_MACHINE_ENABLED)(
    '把真实 AdeMcpHost 挂到外置 DSH 会话上，收集原生子代理各自直接调用 ADE 工具的证据',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'rg05-ade-mcp-'))
      const workDir = join(dir, 'work')
      const evidenceDir = join(dir, 'evidence')
      const tokenFile = join(dir, 'ade-mcp-token.txt')
      mkdirSync(workDir, { recursive: true })
      const store = new AdeStore(':memory:')
      store.updateAppSettings({ agentAutoName: false })
      let hostSessionId: string | null = null
      const host = new AdeMcpHost({
        store,
        // 与 AgentSessionService 的 getSessionState 同形（service.ts）：验收运行期间
        // 保持一个未中断的活动回合，让交互式项目/会话授权覆盖 mcp.ade.work_order.read。
        getSessionState: (sessionId) => {
          const session = store.getAgentSession(sessionId)
          if (!session || sessionId !== hostSessionId) return null
          const state: AdeMcpSessionRuntimeState = {
            session,
            activeTurn: { runId: null, aborted: false },
            capabilityPassport: null,
            workspaceRoot: workDir,
            stopBlocked: false
          }
          return state
        }
      })
      try {
        const project = store.createProject({
          name: 'RG-05 真机 ADE MCP',
          category: '解压玩具',
          budgetDailyUsd: 50,
          budgetMonthlyUsd: 500,
          projectDir: workDir
        })
        const hostSession = store.createAgentSession({
          projectId: project.id,
          agentRole: 'coordinator',
          runtimeId: 'cli_dsh',
          status: 'active',
          surface: 'panel',
          purpose: 'interactive'
        })
        hostSessionId = hostSession.id
        const created = createWorkOrderProposal(store, { projectId: project.id, content: orderContent('RG-05 真机工单') })
        const submitted = submitWorkOrderProposal(store, {
          proposalId: created.proposal.id,
          expectedRevision: created.order.revision
        })
        confirmOrder(store, {
          proposalId: created.proposal.id,
          expectedRevision: submitted.order.revision,
          requestId: 'rg05-confirm-real-machine'
        })

        // 生产同形：宿主签发短期 Bearer 凭据（issueSessionConfig → buildAdeMcpHttpServerConfig）。
        const config = await host.issueSessionConfig(hostSession.id)
        const authHeader = config.headers.find((h) => h.name.toLowerCase() === 'authorization')
        expect(authHeader?.value.startsWith('Bearer ')).toBe(true)
        const token = authHeader!.value.slice('Bearer '.length)
        // 凭据只进临时文件（不进命令行、不进证据目录），运行结束即删。
        writeFileSync(tokenFile, token, 'utf8')

        const nonceA = `RG05-A-${randomBytes(4).toString('hex').toUpperCase()}`
        const nonceB = `RG05-B-${randomBytes(4).toString('hex').toUpperCase()}`
        const toolPrompt = [
          '这是 RG-05 只读真机验收回合。请严格按以下要求执行：',
          '',
          '1. 使用原生 `subagent` 工具（不要用 subagent_fork 或其他方式代替），在同一条 assistant 消息中同时发起两个子 Agent 委派，`name` 分别为 `ade-alpha` 和 `ade-beta`，不要等 ade-alpha 返回再启动 ade-beta。',
          '2. 两个子 Agent 各自必须直接调用 MCP 工具 `ade_work_order_read`（不带参数）读取本项目的工单列表，各自最终回答里必须有一行标记，格式为 “标记:读到的第一张工单标题”：',
          `   - ade-alpha 的回答包含一行：${nonceA}:<工单标题>`,
          `   - ade-beta 的回答包含一行：${nonceB}:<工单标题>`,
          '3. 两个子 Agent 只允许调用 `ade_work_order_read` 这一个工具；不得读写文件、不得执行命令、不得访问网络、不得调用其他任何工具。',
          '4. 你必须等待并收集两个子 Agent 的返回结果，然后把两行标记原样列在你的最终答复中，不要自己代读工单。'
        ].join('\n')
        const promptFile = join(dir, 'rg05-prompt.txt')
        writeFileSync(promptFile, toolPrompt + '\n', 'utf8')

        const exitCode = await new Promise<number>((resolveExit, rejectSpawn) => {
          const child = spawn(
            process.execPath,
            [
              scriptPath,
              '--out',
              evidenceDir,
              '--ade-mcp-url',
              config.url,
              '--ade-mcp-token-file',
              tokenFile,
              '--ade-tool-prompt-file',
              promptFile,
              // RG-05 不需要取消场景：少跑一个长回合，减少费用与时长。
              '--skip-cancel'
            ],
            { cwd: repoRoot, stdio: 'inherit', windowsHide: true }
          )
          child.once('error', rejectSpawn)
          child.once('exit', (code) => resolveExit(code ?? -1))
        })

        let summary: any = null
        try {
          summary = JSON.parse(readFileSync(join(evidenceDir, 'summary.json'), 'utf8'))
        } catch {
          // 证据缺失时让下面的断言直接失败并带上原因
        }
        const failureContext = `verdict=${summary?.verdict} failedChecks=${JSON.stringify(summary?.failedChecks ?? [])} errors=${JSON.stringify(summary?.errors ?? [])}`
        expect(exitCode, failureContext).toBe(0)
        expect(summary?.verdict, failureContext).toBe('pass')

        // ADE MCP 挂载与工具列表证据。
        expect(summary.adeMcp?.mountedInSessionNew).toBe(true)
        expect(summary.adeMcp?.toolListProbe?.ok).toBe(true)
        expect(summary.adeMcp?.toolListProbe?.toolNames).toContain('ade_work_order_read')
        expect(JSON.stringify(summary.adeMcp)).not.toContain(token)

        // RG-05 归属：调用按原生会话日志钉到具体会话；传输层身份按 root/tree
        // 共享信任边界记录，不伪造独立调用者。
        const attribution = summary.adeMcp?.attribution
        expect(attribution?.transportCallerIdentity).toBe('shared')
        expect(attribution?.scope).toBe('root/tree')
        expect(attribution?.unpinnedCallCount).toBe(0)
        const subagentSessions = (attribution?.bySession ?? []).filter(
          (s: { origin: string }) => s.origin === 'subagent'
        )
        expect(
          subagentSessions.length,
          `adeCallAttribution=${JSON.stringify(attribution)}`
        ).toBeGreaterThanOrEqual(2)

        // 宿主侧对照：授权审计至少两次放行工单读取（根/子代理共用同一会话凭据，
        // 宿主在传输层无法区分调用者，因此只对总数对照，不伪造归属）。
        const audits = store
          .listAuditLogs(project.id, 500)
          .filter((log) => log.eventType === 'execution_authorization')
        const allowedReads = audits.filter(
          (log) => log.decision === 'allowed' && (log.metadataJson ?? '').includes('mcp.ade.work_order.read')
        )
        expect(allowedReads.length, `hostAuditAllowedReads=${allowedReads.length}`).toBeGreaterThanOrEqual(2)
        expect(JSON.stringify(audits)).not.toContain(token)

        // 证据目录（summary/transcript/session logs 全部文件）不得出现令牌。
        expect(evidenceContainsSecret(evidenceDir, token)).toBe(false)
      } finally {
        if (hostSessionId) host.revokeSession(hostSessionId)
        host.close()
        rmSync(tokenFile, { force: true })
        store.close()
        rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
      }
    },
    1_800_000
  )
})
