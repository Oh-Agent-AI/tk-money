import { randomUUID, createHash } from 'node:crypto'
import {
  accessSync,
  closeSync,
  constants,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isProcessAlive } from './run-controller'

/**
 * 同一 CODEX_HOME 的短命一次性 `cli_codex` spawn 跨进程锁（V0.2 P5，§5 原则 7）。
 *
 * 用途：防多个并发 `codex exec` 同时刷新 OAuth token 造成 refresh_token_reused 竞争。
 * 边界（严格遵守）：
 * - 只锁 `cli_codex` 一次性 spawn（spawn → exit 的短命阶段）；不锁常驻会话（app-server/ACP）、不锁其他引擎；
 * - 非重入：同一调用栈内不要嵌套调用 `withCodexHomeExecLock`（同进程重入会互相等待直至超时）。
 *
 * 锁安全规则：
 * - 原子创建：`fs.openSync(lockPath, 'wx', 0o600)` 写入 `{ pid, token, createdAt }`；
 * - stale 判定以「持有者 PID 确认死亡（ESRCH）」为准；EPERM 视为存活；
 *   存活 PID 的锁绝不因 `staleMs` 到期被强删（防长任务被并发夺锁）；
 *   `staleMs` 仅用于无合法 PID/token 的损坏/半写锁文件按文件 mtime 年龄兜底清理；
 * - 接管 stale 锁前重读文件，仅当原始内容/token 与首次读取一致才 unlink（防误删新持有者刚重建的锁）；
 * - 释放时仅当文件内 token 与本次获取 token 相同才 unlink；
 * - 超时抛 `code = 'CODEX_HOME_LOCK_TIMEOUT'` 的明确错误，绝不无锁裸跑 `task()`，也不永久死等。
 */

export const CODEX_HOME_LOCK_FILE_NAME = '.tk-money-exec.lock'
export const CODEX_HOME_LOCK_TIMEOUT_CODE = 'CODEX_HOME_LOCK_TIMEOUT'

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_STALE_MS = 10 * 60_000
const DEFAULT_POLL_MS = 80

export interface CodexHomeExecLockOptions {
  /** 获取锁的最长等待毫秒数，默认 30_000；超时抛 CODEX_HOME_LOCK_TIMEOUT */
  timeoutMs?: number
  /** 损坏/无合法持有者信息的锁文件按 mtime 判定陈旧的最小年龄，默认 10 分钟；合法锁只在 PID 死亡时回收 */
  staleMs?: number
  /** 轮询基准间隔（毫秒），默认 80，实际带 0~50% 随机抖动减少惊群 */
  pollMs?: number
  /** 锁龄计算时钟（默认 Date.now），便于测试构造旧锁；超时等待始终按真实单调流逝时间计量 */
  now?: () => number
}

export class CodexHomeLockTimeoutError extends Error {
  readonly code = CODEX_HOME_LOCK_TIMEOUT_CODE
  readonly lockPath: string
  readonly waitedMs: number

  constructor(lockPath: string, waitedMs: number, timeoutMs: number) {
    super(
      `同一 CODEX_HOME 的另一个 Codex 一次性调用正在执行，已等待 ${Math.round(waitedMs)}ms` +
        `（上限 ${Math.round(timeoutMs)}ms）仍未获取 CODEX_HOME 执行锁，本次未执行，可稍后重试`
    )
    this.name = 'CodexHomeLockTimeoutError'
    this.code = CODEX_HOME_LOCK_TIMEOUT_CODE
    this.lockPath = lockPath
    this.waitedMs = waitedMs
  }
}

interface LockRecord {
  pid: number
  token: string
  createdAt: number
}

function canonicalHomeDir(codexHomeDir: string): string {
  const resolved = resolve(codexHomeDir)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

function tmpFallbackLockPath(canonicalHome: string): string {
  const hash = createHash('sha256').update(canonicalHome).digest('hex').slice(0, 32)
  return join(tmpdir(), `tk-money-codex-exec-${hash}.lock`)
}

/**
 * 计算指定 CODEX_HOME 的锁文件路径：目录存在且可写时放目录内 `.tk-money-exec.lock`；
 * CODEX_HOME 只读/不可写/不存在时回退到 `os.tmpdir()` 下按 sha256(realpath) 命名的锁文件（不泄漏目录名）。
 * 注意：多进程并发要求同一 CODEX_HOME 的可写性一致，否则会各自选不同路径。
 */
export function resolveCodexHomeExecLockPath(codexHomeDir: string): string {
  const canonical = canonicalHomeDir(codexHomeDir)
  try {
    const st = statSync(canonical)
    if (st.isDirectory()) {
      accessSync(canonical, constants.W_OK)
      return join(canonical, CODEX_HOME_LOCK_FILE_NAME)
    }
  } catch {
    // 目录不可写或不存在 → 回退 tmpdir 锁
  }
  return tmpFallbackLockPath(canonical)
}

function parseLockRecord(raw: string): LockRecord | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object') return null
    const pid = parsed.pid
    const token = parsed.token
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null
    if (typeof token !== 'string' || token.length === 0) return null
    let createdAt = NaN
    if (typeof parsed.createdAt === 'number' && Number.isFinite(parsed.createdAt)) {
      createdAt = parsed.createdAt
    } else if (typeof parsed.createdAt === 'string') {
      createdAt = Date.parse(parsed.createdAt)
    }
    if (!Number.isFinite(createdAt)) return null
    return { pid, token, createdAt }
  } catch {
    return null
  }
}

/** 读取后再次核对原始内容/token 一致才删除，防误删新持有者刚重建的锁 */
function removeLockIfUnchanged(lockPath: string, expectedRaw: string, expectedToken: string | null): boolean {
  try {
    const currentRaw = readFileSync(lockPath, 'utf-8')
    if (currentRaw !== expectedRaw) return false
    if (expectedToken !== null) {
      const current = parseLockRecord(currentRaw)
      if (!current || current.token !== expectedToken) return false
    }
    unlinkSync(lockPath)
    return true
  } catch {
    return false
  }
}

function isStaleLock(lockPath: string, raw: string, staleMs: number, nowMs: number): boolean {
  const record = parseLockRecord(raw)
  if (record) {
    // PID 存活（含 EPERM）一律视为活跃锁，绝不按时间过期直接 unlink；PID 死亡（ESRCH）即可接管
    return !isProcessAlive(record.pid)
  }
  // 半写/损坏锁文件：只有文件本身足够老（staleMs）才允许清理，避免误删刚 open('wx') 还没写完的锁
  try {
    const age = Math.max(0, nowMs - statSync(lockPath).mtimeMs)
    return age > staleMs
  } catch {
    return false
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function withCodexHomeExecLock<T>(
  codexHomeDir: string,
  task: () => Promise<T>,
  options: CodexHomeExecLockOptions = {}
): Promise<T> {
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const staleMs = Math.max(1, options.staleMs ?? DEFAULT_STALE_MS)
  const pollMs = Math.max(5, options.pollMs ?? DEFAULT_POLL_MS)
  const now = options.now ?? Date.now

  const canonical = canonicalHomeDir(codexHomeDir)
  let lockPath = resolveCodexHomeExecLockPath(canonical)
  const tmpFallback = tmpFallbackLockPath(canonical)
  const token = randomUUID()

  const startRealMs = Date.now()
  const deadlineRealMs = startRealMs + timeoutMs

  const tryAcquireOnce = (): { payload: string } | null => {
    let fd: number | null = null
    try {
      fd = openSync(lockPath, 'wx', 0o600)
      const payload = JSON.stringify({ pid: process.pid, token, createdAt: now() })
      writeFileSync(fd, payload, 'utf-8')
      closeSync(fd)
      fd = null
      return { payload }
    } catch (error) {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          // ignore
        }
        // 仅当文件仍由本次 token 持有（或尚为空）时清理半写文件，绝不误删他人重建的锁
        try {
          const raw = readFileSync(lockPath, 'utf-8')
          const parsed = parseLockRecord(raw)
          if (raw === '' || parsed?.token === token) unlinkSync(lockPath)
        } catch {
          // ignore
        }
      }
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code === 'EACCES' || code === 'EROFS') {
        if (lockPath !== tmpFallback) {
          lockPath = tmpFallback
          return null
        }
      }
      if (code === 'EEXIST') return null
      throw error
    }
  }

  for (;;) {
    const acquired = tryAcquireOnce()
    if (acquired) {
      try {
        return await task()
      } finally {
        removeLockIfUnchanged(lockPath, acquired.payload, token)
      }
    }

    // 未获取到锁：检查是否能安全接管 stale 锁
    let staleRemoved = false
    try {
      const raw = readFileSync(lockPath, 'utf-8')
      if (isStaleLock(lockPath, raw, staleMs, now())) {
        const parsed = parseLockRecord(raw)
        staleRemoved = removeLockIfUnchanged(lockPath, raw, parsed ? parsed.token : null)
      }
    } catch (staleCheckErr) {
      if ((staleCheckErr as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
        // 读取失败按仍被占用处理，走下方超时判断
      }
    }
    if (staleRemoved) continue

    const nowReal = Date.now()
    if (nowReal >= deadlineRealMs) {
      throw new CodexHomeLockTimeoutError(lockPath, nowReal - startRealMs, timeoutMs)
    }
    const jitter = Math.floor(Math.random() * pollMs * 0.5)
    await sleep(Math.min(pollMs + jitter, Math.max(1, deadlineRealMs - nowReal)))
  }
}
