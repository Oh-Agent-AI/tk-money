/**
 * Utility <-> Main request/response channel.
 *
 * The Utility process is where the TaskExecutor/Workspace Agent runs, while the
 * BrowserHarness (WebContentsView, Session, grant/lease state) lives in Main.
 * This module is the utility side of that bridge; Main's half is wired in
 * UtilityBridge.onMainRpc.
 */

export interface MainRpcParentPort {
  on(event: 'message', listener: (event: unknown) => void): void
  postMessage(message: unknown): void
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

let parentPort: MainRpcParentPort | null = null
const pending = new Map<string, PendingCall>()
let seq = 0

function unwrapMessageEvent(event: unknown): unknown {
  if (event && typeof event === 'object' && 'data' in event) {
    return (event as { data: unknown }).data
  }
  return event
}

export function attachMainRpcClient(port: MainRpcParentPort): void {
  parentPort = port
  port.on('message', (event) => {
    const payload = unwrapMessageEvent(event) as
      | { type?: unknown; id?: unknown; ok?: unknown; result?: unknown; error?: unknown }
      | undefined
    if (!payload || typeof payload !== 'object' || payload.type !== 'main-rpc-response') return
    if (typeof payload.id !== 'string') return
    const entry = pending.get(payload.id)
    if (!entry) return
    pending.delete(payload.id)
    clearTimeout(entry.timer)
    if (payload.ok === true) entry.resolve(payload.result)
    else entry.reject(new Error(typeof payload.error === 'string' ? payload.error : 'Main RPC failed'))
  })
}

export function isMainRpcAvailable(): boolean {
  return parentPort !== null
}

export function callMainRpc<T = unknown>(method: string, params?: unknown, timeoutMs = 120_000): Promise<T> {
  const port = parentPort
  if (!port) {
    return Promise.reject(new Error('Main RPC is unavailable outside the utility process'))
  }
  const id = `mrpc_${Date.now()}_${++seq}`
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`Main RPC timed out after ${timeoutMs}ms: ${method}`))
    }, timeoutMs)
    pending.set(id, {
      resolve: (value) => resolve(value as T),
      reject,
      timer
    })
    try {
      port.postMessage({ type: 'main-rpc-request', id, method, params })
    } catch (error) {
      clearTimeout(timer)
      pending.delete(id)
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

/** Test helper: fail all in-flight calls and forget the attached port. */
export function resetMainRpcClientForTest(): void {
  for (const [id, entry] of pending.entries()) {
    clearTimeout(entry.timer)
    entry.reject(new Error('Main RPC client reset'))
    pending.delete(id)
  }
  parentPort = null
}
