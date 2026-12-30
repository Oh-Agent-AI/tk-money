import type {
  BrowserGrant,
  BrowserCapability,
  BrowserToolEnvelope,
  BrowserToolName,
  CreateBrowserGrantRequest
} from '../../shared/browser-harness'
import { BROWSER_ALL_TOOL_NAMES, BROWSER_MAIN_RPC_METHODS } from '../../shared/browser-harness'
import { callMainRpc, isMainRpcAvailable } from './main-rpc'

type MainRpcTransport = (method: string, params?: unknown) => Promise<unknown>

/**
 * Test seam: tests can answer host RPC calls without a live Main process.
 * Production always uses the Utility <-> Main message channel.
 */
let transportOverride: MainRpcTransport | null = null

export function setBrowserMainRpcTransportForTest(transport: MainRpcTransport | null): void {
  transportOverride = transport
}

async function rpc<T>(method: string, params?: unknown): Promise<T> {
  if (transportOverride) return (await transportOverride(method, params)) as T
  if (!isMainRpcAvailable()) {
    throw new Error('BROWSER_HARNESS_UNAVAILABLE：Main 进程浏览器通道不可用')
  }
  return callMainRpc<T>(method, params)
}

export async function createBrowserResearchGrant(
  input: CreateBrowserGrantRequest
): Promise<BrowserGrant> {
  return rpc<BrowserGrant>(BROWSER_MAIN_RPC_METHODS.CREATE_GRANT, input)
}

export async function revokeBrowserGrant(grantId: string, reason: string): Promise<void> {
  await rpc(BROWSER_MAIN_RPC_METHODS.REVOKE_GRANT, { grantId, reason })
}

export function requireBrowserResearchGrant(grantId: string): Promise<BrowserGrant> {
  return rpc<BrowserGrant>(BROWSER_MAIN_RPC_METHODS.REQUIRE_GRANT, { grantId })
}

/** Host-only: close the WorkOrder-scoped Context and revoke all its Grants. */
export async function closeBrowserContext(input: {
  projectId: string
  contextScopeId: string
  reason?: string
}): Promise<{ contextId: string; closed: boolean; closedTabs: number; revokedGrantIds: string[] }> {
  return rpc(BROWSER_MAIN_RPC_METHODS.CLOSE_CONTEXT, input)
}

export async function callBrowserTool(
  tool: BrowserToolName,
  args: Record<string, unknown>
): Promise<BrowserToolEnvelope> {
  try {
    return await rpc<BrowserToolEnvelope>(BROWSER_MAIN_RPC_METHODS.TOOL, { tool, args })
  } catch (error) {
    return {
      ok: false,
      code: 'BROWSER_HARNESS_UNAVAILABLE',
      message: error instanceof Error ? error.message : String(error),
      remediation: '浏览器宿主通道不可用；可转人工处理或重新规划为不使用浏览器的任务'
    }
  }
}

export interface BrowserWorkspaceBridge {
  grantId: string
  allowedOrigins: string[]
  allowedCapabilities: BrowserCapability[]
  /** Host-verified WorkerScope id; injected into internal browser tool args only. */
  workerScopeId?: string
  call: (tool: BrowserToolName, args: Record<string, unknown>) => Promise<BrowserToolEnvelope>
}

export function createBrowserWorkspaceBridge(
  grant: Pick<BrowserGrant, 'id' | 'allowedOrigins' | 'allowedCapabilities'>,
  workerScopeId?: string
): BrowserWorkspaceBridge {
  return {
    grantId: grant.id,
    allowedOrigins: [...grant.allowedOrigins],
    allowedCapabilities: [...grant.allowedCapabilities],
    ...(workerScopeId ? { workerScopeId } : {}),
    call: (tool, args) =>
      callBrowserTool(tool, {
        ...args,
        ...(tool === 'browser_open' || tool === 'browser_attach' || tool === 'browser_list_tabs'
          ? { grantId: grant.id }
          : {}),
        ...(workerScopeId ? { workerScopeId } : {})
      })
  }
}

export function isBrowserToolName(value: string): value is BrowserToolName {
  return (BROWSER_ALL_TOOL_NAMES as readonly string[]).includes(value)
}
