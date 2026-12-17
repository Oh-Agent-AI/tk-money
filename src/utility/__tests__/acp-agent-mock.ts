import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ResolvedCommand } from '../runtime/cli-detector'

/**
 * ACP 会话测试共用的假 Agent 辅助（dsh-acp / mcode-acp / dsh-session）：
 * 脚本写进临时目录，stdio 上按一行一条 JSON-RPC 应答，经 commandOverride 注入驱动。
 */

const scriptDirs: string[] = []

/** 在临时目录写一个假 Agent 脚本，返回脚本路径；目录由 cleanupAgentDirs 统一删 */
export function makeAgentScript(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'acp-agent-'))
  scriptDirs.push(dir)
  const script = join(dir, 'agent.mjs')
  writeFileSync(script, body, 'utf-8')
  return script
}

export function cleanupAgentDirs(): void {
  for (const dir of scriptDirs.splice(0)) {
    // Windows 上子进程退出可能滞后于 close()（尤其测试超时被中断时），给目录删除足够的重试窗口
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
  }
}

/** 测试注入：跳过 resolveCliCommand，直接用本机 Node 跑脚本 */
export function commandFor(script: string): ResolvedCommand {
  return { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
}

export interface CapturedAcpRequest {
  method: string
  params: Record<string, unknown>
}

/**
 * 假 Agent 脚本片段：把指定方法的完整请求（method + params）按 JSONL 追加到 capturePath。
 * 拼进脚本后，在 `rl.on('line')` 收到 msg 处调用 `__captureRequest(msg)`。
 */
export function captureRequests(
  capturePath: string,
  methods: readonly string[] = ['session/new', 'session/resume']
): string {
  return [
    "import { appendFileSync as __captureAppend } from 'node:fs'",
    `const __capturePath = ${JSON.stringify(capturePath)}`,
    `const __captureMethods = new Set(${JSON.stringify(methods)})`,
    "const __captureRequest = (msg) => { if (__captureMethods.has(msg.method)) __captureAppend(__capturePath, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n') }"
  ].join('\n')
}

/** 读取 captureRequests 写出的 JSONL（按行还原成 { method, params }）；文件不存在时返回 [] */
export function readCapturedRequests(capturePath: string): CapturedAcpRequest[] {
  let text = ''
  try {
    text = readFileSync(capturePath, 'utf-8')
  } catch {
    return []
  }
  return text
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as CapturedAcpRequest)
}

/** ACP 假 Agent 的公共前缀：stdin 一行一条 JSON-RPC，send/chunk 两个应答辅助 */
export const PREAMBLE = `import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
let SESSION_ID = 'sess-1'
const chunk = (text, sessionId = SESSION_ID) => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
`
