import { createHash, randomBytes } from 'node:crypto'
import type { AcpMcpHttpServer } from '../runtime/dsh-acp-client'
import { ADE_MCP_ACTIONS } from '../../shared/execution-authorization'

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

export interface AdeMcpToolDefinition {
  name: AdeMcpToolName
  action: string
  description: string
  inputSchema: Record<string, unknown>
}

/** Minimal 3-tool vertical slice for WP-04 (browser tool stays in WP-05). */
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
        }
      },
      required: ['taskId', 'filePath'],
      additionalProperties: false
    }
  }
]

export function adeMcpToolDefinition(name: string): AdeMcpToolDefinition | null {
  return ADE_MCP_TOOL_DEFINITIONS.find((tool) => tool.name === name) ?? null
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

  resolve(token: string, nowMs: number): AdeMcpCredential | null {
    if (typeof token !== 'string' || !token.trim()) return null
    const hash = hashToken(token.trim())
    const record = this.byHash.get(hash)
    if (!record) return null
    if (nowMs >= record.expiresAt) {
      this.removeHash(hash)
      return null
    }
    return record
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
