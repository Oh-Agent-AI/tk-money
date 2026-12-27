import { appendFileSync, closeSync, mkdirSync, openSync, readSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import type { EngineFailure, EngineFailureKind, EngineFailureSummary } from '../../shared/engine-failure'
import type { AdeStore } from '../db/store'

/**
 * `EngineFailure` 统一可观测记录（V0.2 P5）：run.log/session.log 单行日志、audit_logs 审计、会话事件 payload。
 * 全部函数对写入/审计失败 fail-open（吞掉异常），绝不覆盖或打断主错误路径；所有输出先脱敏再截断。
 */

export interface EngineFailureLogContext {
  source?: string
  taskId?: string
  sessionId?: string
}

export interface RecordEngineFailureAuditContext {
  projectId?: string | null
  taskId?: string | null
  actor?: string
}

export interface EngineFailureSessionEventPayload {
  kind: 'engine_failure'
  runtime: string | null
  failureKind: EngineFailureKind
  code: string | null
  retryable: boolean
  message: string
}

const LOG_MESSAGE_MAX_CHARS = 400
const AUDIT_REASON_MAX_CHARS = 200

const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /(https?:\/\/)[^\s/@]+@/gi, replacement: '$1***@' },
  { pattern: /([?&](?:key|token|signature|sig|access_token|api_key)=)[^&#\s"']+/gi, replacement: '$1***' },
  // Authorization 头或 JSON 字段（含 "Authorization": "Bearer xxx"）
  {
    pattern: /((?:"|')?authorization(?:"|')?\s*[:=]\s*(?:\\"|"|')?)(?:Bearer\s+)?[^"',\r\n};]+/gi,
    replacement: '$1***'
  },
  // 裸 Bearer token
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, replacement: 'Bearer ***' },
  // JWT（header.payload.signature，常见 eyJ 开头）
  { pattern: /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, replacement: '***jwt***' },
  // OpenAI/Anthropic 风格 API key（sk-...、sk-proj-...、sk-ant-...）
  { pattern: /\bsk-[A-Za-z0-9_-]{3,}/gi, replacement: 'sk-***' },
  // Cookie / Set-Cookie 头（到引号或行尾整段打码）
  {
    pattern: /((?:"|')?(?:set-cookie|cookie)(?:"|')?\s*[:=]\s*(?:\\"|"|'))[^"'\r\n]+/gi,
    replacement: '$1***'
  },
  {
    pattern: /((?:\bset-cookie|\bcookie)\s*[:=]\s*)[^,\r\n;]+/gi,
    replacement: '$1***'
  },
  // api_key / token / secret / password 等 JSON 或 key=value 字段（兼容 JSON 内嵌字符串的 \" 转义引号）
  {
    pattern:
      /((?:"|')?(?:api[_-]?key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|secret)(?:"|')?\s*[:=]\s*(?:\\"|"|')?)[^"',\s\r\n}]+/gi,
    replacement: '$1***'
  }
]

/**
 * 脱敏（先替换密钥模式）并截断（后截断，避免把长密钥切一半留在日志里）。
 */
export function redactRuntimeLog(text: string): string {
  let out = String(text ?? '')
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

export function redactEngineFailureText(text: string, maxChars = LOG_MESSAGE_MAX_CHARS): string {
  let out = redactRuntimeLog(text)
  out = out.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  const limit = Math.max(1, maxChars)
  return out.length > limit ? `${out.slice(0, limit - 1)}…` : out
}

function fieldToken(value: string | null | undefined): string {
  const cleaned = (value ?? '').trim().replace(/\s+/g, '_')
  return cleaned || '-'
}

function failureSource(
  failure: EngineFailure | EngineFailureSummary,
  context?: EngineFailureLogContext
): string {
  const ownSource = 'source' in failure && typeof failure.source === 'string' ? failure.source : undefined
  return context?.source?.trim() || ownSource?.trim() || 'engine'
}

/**
 * 单行格式：`[engine_failure] runtime=... kind=... code=... retryable=... source=... msg=...`
 * 有 taskId/sessionId 时插在 msg 前，保证 msg 自由文本在最后一段。
 */
export function formatEngineFailureLogLine(
  failure: EngineFailure | EngineFailureSummary,
  context?: EngineFailureLogContext
): string {
  const msg = redactEngineFailureText(failure.message ?? '', LOG_MESSAGE_MAX_CHARS)
  const ids = [
    context?.taskId ? `taskId=${fieldToken(context.taskId)}` : null,
    context?.sessionId ? `sessionId=${fieldToken(context.sessionId)}` : null
  ]
    .filter(Boolean)
    .join(' ')
  return [
    '[engine_failure]',
    `runtime=${fieldToken(failure.runtime)}`,
    `kind=${fieldToken(failure.kind)}`,
    `code=${fieldToken(failure.code ?? null)}`,
    `retryable=${failure.retryable ? 'true' : 'false'}`,
    `source=${fieldToken(failureSource(failure, context))}`,
    ids || null,
    `msg=${msg || '-'}`
  ]
    .filter((part): part is string => part !== null)
    .join(' ')
}

/**
 * 审计 decision 选择规则（RecordAuditInput 合法枚举仅 'allowed' | 'blocked' | 'needs_you'）：
 * - cancelled → 'allowed'：用户主动取消本身按预期执行；
 * - rate_limited / timeout → 'needs_you'：临时可重试但本次已失败受阻，需要关注/有界重试或对账，不能写成 allowed；
 * - result_unknown / unknown → 'needs_you'：结果/根因未明，需先核实；
 * - 其余（quota_exhausted / auth_required / engine_unavailable / engine_not_installed / permission_denied /
 *   model_unavailable / schema_incompatible / agent_execution_failed）→ 'blocked'。
 */
const AUDIT_DECISION_BY_KIND: Record<
  EngineFailureKind,
  'allowed' | 'blocked' | 'needs_you'
> = {
  cancelled: 'allowed',
  rate_limited: 'needs_you',
  timeout: 'needs_you',
  result_unknown: 'needs_you',
  unknown: 'needs_you',
  schema_incompatible: 'blocked',
  engine_not_installed: 'blocked',
  engine_unavailable: 'blocked',
  quota_exhausted: 'blocked',
  auth_required: 'blocked',
  permission_denied: 'blocked',
  model_unavailable: 'blocked',
  agent_execution_failed: 'blocked'
}

/**
 * 写入 audit_logs（eventType='engine_failure', action='engine.failure'）。
 * - 无 projectId 或 `store.getProject(projectId)` 不存在 → 静默跳过返回 false；
 * - taskId 只有在 `tasks` 表中真实存在时才写 `task_id` 外键列（否则 `PRAGMA foreign_keys=ON` 会抛 FK 错误），
 *   原始 taskId 始终放进 metadataJson；
 * - 任何 DB 异常吞掉返回 false，不影响主错误路径。
 */
export function recordEngineFailureAudit(
  store: AdeStore,
  failure: EngineFailure | EngineFailureSummary,
  context: RecordEngineFailureAuditContext
): boolean {
  try {
    const projectId = context.projectId?.trim()
    if (!projectId) return false
    const project = store.getProject(projectId)
    if (!project) return false

    let taskIdColumn: string | null = null
    const taskId = context.taskId?.trim() || null
    if (taskId) {
      const row = store.db.prepare('SELECT 1 AS ok FROM tasks WHERE id = ?').get(taskId) as
        | { ok?: number }
        | undefined
      if (row) taskIdColumn = taskId
    }

    const reasonMsg = redactEngineFailureText(failure.message ?? '', AUDIT_REASON_MAX_CHARS)
    store.recordAudit({
      projectId,
      taskId: taskIdColumn,
      actor: context.actor?.trim() || 'engine',
      action: 'engine.failure',
      eventType: 'engine_failure',
      decision: AUDIT_DECISION_BY_KIND[failure.kind] ?? 'blocked',
      reason: `引擎调用失败（${failure.kind}，runtime=${failure.runtime ?? 'unknown'}）：${reasonMsg}`,
      metadataJson: JSON.stringify({
        runtime: failure.runtime,
        kind: failure.kind,
        code: failure.code ?? null,
        retryable: failure.retryable,
        source: failureSource(failure),
        ...(context.taskId ? { taskId: context.taskId } : {})
      })
    })
    return true
  } catch {
    return false
  }
}

/** 若文件已有内容且末尾不是换行，先补换行再写日志行，避免与 stdout 原始 chunk 粘连 */
function buildAppendChunk(logPath: string, line: string): string {
  try {
    if (statSync(logPath).size > 0) {
      const fd = openSync(logPath, 'r')
      try {
        const buf = Buffer.alloc(1)
        readSync(fd, buf, 0, 1, statSync(logPath).size - 1)
        if (buf[0] !== 0x0a) return `\n${line}\n`
      } finally {
        closeSync(fd)
      }
    }
  } catch {
    // 读取末尾失败直接写行
  }
  return `${line}\n`
}

/** 追加一行脱敏日志到 run.log / session.log；logPath 为空或磁盘写入失败均静默忽略 */
export function appendEngineFailureLog(
  logPath: string | undefined,
  failure: EngineFailure | EngineFailureSummary,
  context?: EngineFailureLogContext
): void {
  if (!logPath || !logPath.trim()) return
  try {
    mkdirSync(dirname(logPath), { recursive: true })
    appendFileSync(logPath, buildAppendChunk(logPath, formatEngineFailureLogLine(failure, context)), 'utf-8')
  } catch {
    // 日志失败不影响主流程
  }
}

/**
 * 会话事件 payload（`kind: 'engine_failure'`）。
 * 供主 Agent 写入 `agent_session_events`：SQL 的 `type` 列是自由 TEXT 无 CHECK，但 TS `AgentSessionEventType`
 * 是封闭白名单，建议主 Agent 直接复用既有 `type: 'error'`（本 payload 自带 UI 需要的 `message` 字符串字段，
 * 额外携带 kind/failureKind/code/retryable 结构化字段），避免改 contracts 与迁移。
 */
export function buildEngineFailureSessionEventPayload(
  failure: EngineFailure | EngineFailureSummary
): EngineFailureSessionEventPayload {
  return {
    kind: 'engine_failure',
    runtime: failure.runtime ?? null,
    failureKind: failure.kind,
    code: failure.code ?? null,
    retryable: Boolean(failure.retryable),
    message: redactEngineFailureText(failure.message ?? '', LOG_MESSAGE_MAX_CHARS)
  }
}
