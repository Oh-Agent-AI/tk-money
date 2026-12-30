import { createHash, randomBytes } from 'node:crypto'
import type { AcpMcpHttpServer } from '../runtime/dsh-acp-client'
import { TEAM_MCP_TOOL_DEFINITIONS, type TeamMcpToolName } from './team-tools'
import { ADE_MCP_ACTIONS } from '../../shared/execution-authorization'
import {
  adeBotMcpToolDefinition,
  ADE_BOT_WORKFLOW_TOOL_DEFINITIONS,
  type AdeBotToolName,
  type AdeBotWorkflowToolName
} from './bot-tools'
// 只引类型：避免 credentials → bot-tools → context-tools → credentials 的运行时环
import type { AdeContextToolName } from './context-tools'

/**
 * REL-04: host-issued, short-lived ADE MCP credentials.
 *
 * The token is a bearer credential bound to exactly one host session. The
 * registry stores only its SHA-256 digest; the raw token exists only in the
 * config handed to the session driver (never in logs/audit/events).
 */
export const ADE_MCP_SERVER_NAME = 'tk-money-ade'

export type AdeMcpToolName =
  | 'ade_work_order_read'
  | 'ade_artifact_read'
  | 'ade_delivery_submit'
  | 'ade_workspace_read'
  | 'ade_workspace_write'
  | 'ade_browser_research'
  | 'ade_browser_use'
  | AdeBotToolName
  | AdeBotWorkflowToolName
  | AdeContextToolName
  | TeamMcpToolName

export interface AdeMcpToolDefinition {
  name: AdeMcpToolName
  action: string
  description: string
  inputSchema: Record<string, unknown>
}

/** Minimal host-authorised ADE MCP tools: WP-04 three tools + WP-05 workspace/browser resources. */
export const ADE_MCP_TOOL_DEFINITIONS: readonly AdeMcpToolDefinition[] = [
  {
    name: 'ade_work_order_read',
    action: ADE_MCP_ACTIONS.workOrderRead,
    description:
      'Read the host-authorized project context, work order objective and acceptance criteria. Scope is bound by the host session; no projectId argument is accepted.',
    inputSchema: {
      type: 'object',
      properties: {
        orderId: {
          type: 'string',
          description: 'Optional work order id inside the bound project. Omit to list project work orders.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'ade_artifact_read',
    action: ADE_MCP_ACTIONS.artifactRead,
    description:
      'Read allowed input / shared artifact metadata (version, kind, hash, host verification status) inside the bound project. Optionally read text content from a workspace file after host path authorization.',
    inputSchema: {
      type: 'object',
      properties: {
        assetId: { type: 'string', description: 'Specific artifact id in the bound project.' },
        taskId: { type: 'string', description: 'List artifacts linked to this task in the bound project.' },
        includeContent: {
          type: 'boolean',
          description: 'Require assetId; read bounded UTF-8 content after host path authorization.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'ade_delivery_submit',
    action: ADE_MCP_ACTIONS.deliverySubmit,
    description:
      'Submit a deliverable / register evidence. The host verifies the real path inside the workspace, computes SHA-256 and version itself, and never trusts self-reported verification status.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task in the bound project that owns the deliverable.' },
        filePath: { type: 'string', description: 'Deliverable path inside the host-authorized workspace root.' },
        kind: { type: 'string', description: 'Optional asset kind (default document).' },
        outputLabel: { type: 'string', description: 'Optional human label.' },
        declaredSha256: {
          type: 'string',
          description: 'Optional caller-declared hash; the host rejects a mismatch with its own computation.'
        },
        evidence: {
          type: 'object',
          description: 'Optional work-order evidence registration routed through the existing host evidence validation.'
        },
        outcome: {
          type: 'string',
          enum: ['failed', 'succeeded', 'waiting_external'],
          description: 'Completion outcome. waiting_external requires pending.waitingOn and does not count as executor failure.'
        },
        pending: {
          type: 'object',
          additionalProperties: false,
          required: ['waitingOn'],
          properties: {
            waitingOn: { type: 'string' },
            checkAfter: { type: 'string' },
            resumeTrigger: { type: 'string' }
          }
        },
        filesModified: { type: 'array', items: { type: 'string' } },
        defects: { type: 'string' }
      },
      required: ['taskId'],
      additionalProperties: false
    }
  },
  {
    name: 'ade_workspace_read',
    action: ADE_MCP_ACTIONS.workspaceRead,
    description:
      'Read a bounded UTF-8 file inside the host-authorized workspace root. Lexical traversal and symlink/junction escapes are rejected; the host computes SHA-256 itself.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path inside the host-authorised workspace root.' },
        maxBytes: {
          type: 'number',
          description: 'Optional bounded read size (default 65536, max 262144 bytes).'
        }
      },
      required: ['path'],
      additionalProperties: false
    }
  },
  {
    name: 'ade_workspace_write',
    action: ADE_MCP_ACTIONS.workspaceWrite,
    description:
      'Write a UTF-8 file inside the host-authorized workspace root. Native task runs must hold the current WorkerScope file_write lease; the host verifies path containment, writes atomically and computes SHA-256.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path inside the host-authorised workspace root.' },
        content: { type: 'string', description: 'Complete UTF-8 content to write (max 1 MiB).' }
      },
      required: ['path', 'content'],
      additionalProperties: false
    }
  },
  {
    name: 'ade_browser_research',
    action: ADE_MCP_ACTIONS.browserResearch,
    description:
      'Controlled read-only browser research through the host BrowserHarness and its per-session Grant/Lease. Supports open, list_tabs, navigate, snapshot, screenshot, attach, release, close. Interaction tools are not exposed; allowed origins come from the persisted task contract.',
    inputSchema: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: ['open', 'list_tabs', 'navigate', 'snapshot', 'screenshot', 'attach', 'release', 'close']
        },
        leaseId: { type: 'string', description: 'Browser Lease id returned by open or attach.' },
        tabId: { type: 'string', description: 'Tab id to attach after list_tabs.' },
        url: { type: 'string', description: 'URL to navigate (origin checked against the task contract).' },
        offset: { type: 'number' },
        maxChars: { type: 'number' },
        expectedRevision: { type: 'string' },
        reason: { type: 'string' }
      },
      required: ['operation'],
      additionalProperties: false
    }
  },
  {
    name: 'ade_browser_use',
    action: ADE_MCP_ACTIONS.botBrowserUse,
    description:
      'Controlled interactive browser use for the project manager, modeled on ZCode Browser Use. Supports open, list_tabs, navigate, snapshot, screenshot, attach, release, close, click, fill, wait. The model only sees host-issued opaque snapshot refs and must pass the snapshot revision; it never passes selectors, CDP, or JavaScript. Allowed origins come only from active project-level browser source authorizations approved by the CEO.',
    inputSchema: {
      type: 'object',
      properties: {
        operation: {
          type: 'string',
          enum: ['open', 'list_tabs', 'navigate', 'snapshot', 'screenshot', 'attach', 'release', 'close', 'click', 'fill', 'wait']
        },
        leaseId: { type: 'string', description: 'Browser Lease id returned by open or attach.' },
        tabId: { type: 'string', description: 'Tab id to attach after list_tabs.' },
        url: { type: 'string', description: 'URL to navigate (origin checked against CEO-approved project sources).' },
        ref: { type: 'string', description: 'Opaque snapshot ref such as bref_... from the latest browser_snapshot.' },
        value: { type: 'string', description: 'Value for fill; bounded by the host.' },
        expectedRevision: { type: 'string', description: 'pageRevision from the latest snapshot.' },
        condition: { type: 'string', enum: ['visible', 'hidden'] },
        timeoutMs: { type: 'number' },
        offset: { type: 'number' },
        maxChars: { type: 'number' },
        reason: { type: 'string' }
      },
      required: ['operation'],
      additionalProperties: false
    }
  }
]

export function adeMcpToolDefinition(name: string): AdeMcpToolDefinition | null {
  return (
    ADE_MCP_TOOL_DEFINITIONS.find((tool) => tool.name === name) ??
    TEAM_MCP_TOOL_DEFINITIONS.find((tool) => tool.name === name) ??
    // 管家级工具（spec 管家动作化 §6.1）与 Workflow 管家工具（05D D4）定义都在 bot-tools.ts；
    // 这里只做统一查找，可见范围与授权仍由宿主 MCP 服务按会话与开关裁决。
    adeBotMcpToolDefinition(name) ??
    adeBotWorkflowMcpToolDefinition(name)
  )
}

/** Workflow 管家工具的定义查找（05D D4）；没登记过这个名字返回 null。 */
function adeBotWorkflowMcpToolDefinition(name: string): AdeMcpToolDefinition | null {
  return ADE_BOT_WORKFLOW_TOOL_DEFINITIONS.find((tool) => tool.name === name) ?? null
}

export interface AdeMcpCredential {
  sessionId: string
  issuedAt: number
  expiresAt: number
}

export interface IssuedAdeMcpCredential extends AdeMcpCredential {
  token: string
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export class AdeMcpCredentialStore {
  private readonly byHash = new Map<string, AdeMcpCredential>()
  private readonly bySession = new Map<string, string>()

  issue(sessionId: string, ttlMs: number, nowMs: number): IssuedAdeMcpCredential {
    if (!sessionId.trim()) throw new Error('ADE MCP 凭据必须绑定会话')
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error('ADE MCP 凭据有效期必须为正数')
    // New/resume replaces the old credential: stale tokens stop working.
    this.revokeSession(sessionId)
    const token = randomBytes(32).toString('hex')
    const hash = hashToken(token)
    const record: AdeMcpCredential = {
      sessionId,
      issuedAt: nowMs,
      expiresAt: nowMs + ttlMs
    }
    this.byHash.set(hash, record)
    this.bySession.set(sessionId, hash)
    return { ...record, token }
  }

  /**
   * Resolve a bearer token. With `renew`, a still-valid credential slides forward on
   * use: its expiry moves to now + ttlMs, never beyond issuedAt + maxLifetimeMs. A long
   * active turn keeps its access, while an idle or leaked token still dies within one
   * TTL of its last use and always by the hard limit.
   */
  resolve(
    token: string,
    nowMs: number,
    renew?: { ttlMs: number; maxLifetimeMs: number }
  ): AdeMcpCredential | null {
    if (typeof token !== 'string' || !token.trim()) return null
    const hash = hashToken(token.trim())
    const record = this.byHash.get(hash)
    if (!record) return null
    if (nowMs >= record.expiresAt) {
      this.removeHash(hash)
      return null
    }
    if (renew) {
      const next = Math.min(nowMs + renew.ttlMs, record.issuedAt + renew.maxLifetimeMs)
      if (next > record.expiresAt) record.expiresAt = next
    }
    return record
  }

  /** 审查修正：只读会话当前凭据（不移除、不续期），供活驱动的令牌轮换判断使用。 */
  peek(sessionId: string): AdeMcpCredential | null {
    const hash = this.bySession.get(sessionId)
    if (!hash) return null
    return this.byHash.get(hash) ?? null
  }

  revokeSession(sessionId: string): boolean {
    const hash = this.bySession.get(sessionId)
    if (!hash) return false
    return this.removeHash(hash)
  }

  revokeAll(): void {
    this.byHash.clear()
    this.bySession.clear()
  }

  private removeHash(hash: string): boolean {
    const record = this.byHash.get(hash)
    if (!record) return false
    this.byHash.delete(hash)
    if (this.bySession.get(record.sessionId) === hash) {
      this.bySession.delete(record.sessionId)
    }
    return true
  }
}

export function buildAdeMcpHttpServerConfig(input: {
  port: number
  token: string
}): AcpMcpHttpServer {
  return {
    type: 'http',
    name: ADE_MCP_SERVER_NAME,
    url: `http://127.0.0.1:${input.port}/mcp`,
    headers: [{ name: 'Authorization', value: `Bearer ${input.token}` }]
  }
}
