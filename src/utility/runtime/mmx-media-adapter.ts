import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { resolveCliCommand, toSpawnableCommand, type ResolvedCommand } from './cli-detector'
import {
  captureProcessTreeAsync,
  createAbortError,
  killProcessTree,
  mergeProcessTreeSnapshots,
  startProcessTreeTracker,
  waitForProcessTreeExit,
  type ProcessTreeSnapshot
} from './run-controller'
import {
  attachLocalProcessStopEvidence,
  createStopTimeoutError,
  getLocalProcessStopEvidence
} from '../agent-session/stop-result'

export interface MmxVideoArgsOptions {
  prompt: string
  outPath: string
  firstFramePath?: string | null
  lastFramePath?: string | null
  subjectImagePath?: string | null
  model?: string | null
  pollIntervalSec?: number
  region?: 'cn' | 'global' | null
}

export interface MmxVideoGenerateRequest extends MmxVideoArgsOptions {
  workDir?: string
  logPath: string
  timeoutMs?: number
  signal?: AbortSignal
  commandOverride?: ResolvedCommand
}

export interface MmxSpeechArgsOptions {
  outPath: string
  language?: string | null
  voice?: string | null
  model?: string | null
  format?: 'mp3' | 'wav' | 'flac' | 'pcm' | null
  speed?: number
  subtitles?: boolean
  region?: 'cn' | 'global' | null
}

export interface MmxSpeechSynthesizeRequest extends MmxSpeechArgsOptions {
  text: string
  workDir?: string
  logPath: string
  timeoutMs?: number
  signal?: AbortSignal
  commandOverride?: ResolvedCommand
}

export interface MmxMediaResult {
  outPath: string
  rawOutput: string
  metadata: Record<string, unknown> | null
  durationMs: number
}

const DEFAULT_VIDEO_TIMEOUT_MS = 600_000
const DEFAULT_SPEECH_TIMEOUT_MS = 120_000

function safeAppendLog(logPath: string, chunk: string): void {
  try {
    appendFileSync(logPath, chunk, 'utf-8')
  } catch {
    // Ignore transient log append errors
  }
}

export function buildMmxVideoArgs(opts: MmxVideoArgsOptions): string[] {
  const args: string[] = ['video', 'generate', '--prompt', opts.prompt]

  const model = opts.model?.trim()
  if (model) {
    args.push('--model', model)
  }

  const firstFrame = opts.firstFramePath?.trim()
  if (firstFrame) {
    args.push('--first-frame', firstFrame)
  }

  const lastFrame = opts.lastFramePath?.trim()
  if (lastFrame) {
    args.push('--last-frame', lastFrame)
  }

  const subjectImage = opts.subjectImagePath?.trim()
  if (subjectImage) {
    args.push('--subject-image', subjectImage)
  }

  if (
    typeof opts.pollIntervalSec === 'number' &&
    Number.isFinite(opts.pollIntervalSec) &&
    opts.pollIntervalSec > 0
  ) {
    args.push('--poll-interval', String(Math.floor(opts.pollIntervalSec)))
  }

  args.push('--download', opts.outPath, '--non-interactive', '--output', 'json')

  const region = opts.region?.trim()
  if (region) {
    args.push('--region', region)
  }

  return args
}

export function buildMmxSpeechArgs(opts: MmxSpeechArgsOptions): string[] {
  const args: string[] = ['speech', 'synthesize', '--text-file', '-', '--out', opts.outPath]

  const model = opts.model?.trim()
  if (model) {
    args.push('--model', model)
  }

  const language = opts.language?.trim()
  if (language) {
    args.push('--language', language)
  }

  const voice = opts.voice?.trim()
  if (voice) {
    args.push('--voice', voice)
  }

  const format = opts.format?.trim()
  if (format) {
    args.push('--format', format)
  }

  if (typeof opts.speed === 'number' && Number.isFinite(opts.speed) && opts.speed > 0) {
    args.push('--speed', String(opts.speed))
  }

  if (opts.subtitles) {
    args.push('--subtitles')
  }

  args.push('--non-interactive', '--output', 'json')

  const region = opts.region?.trim()
  if (region) {
    args.push('--region', region)
  }

  return args
}

function tryParseJsonRecord(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

async function runMmxCommand(opts: {
  label: string
  mmxArgs: string[]
  outPath: string
  logPath: string
  workDir?: string
  stdinText?: string | null
  timeoutMs: number
  signal?: AbortSignal
  commandOverride?: ResolvedCommand
}): Promise<MmxMediaResult> {
  const startedAt = Date.now()

  if (opts.signal?.aborted) {
    const existingEvidence = getLocalProcessStopEvidence(opts.signal)
    if (!existingEvidence || existingEvidence.started === false || existingEvidence.processExited) {
      attachLocalProcessStopEvidence(opts.signal, {
        started: false,
        processExited: true,
        paidRequestInFlight: false,
        detail: `MiniMax ${opts.label} 在启动子进程前已收到取消请求，没有残留进程或付费请求`
      })
    }
    throw createAbortError(`MiniMax ${opts.label} run aborted before start`)
  }

  const resolved =
    opts.commandOverride ?? (await toSpawnableCommand(resolveCliCommand('cli_mmx')))
  if (!resolved) {
    throw new Error('MiniMax CLI (cli_mmx) is not installed or could not be resolved')
  }

  mkdirSync(dirname(opts.outPath), { recursive: true })
  mkdirSync(dirname(opts.logPath), { recursive: true })
  const cwd = opts.workDir ?? dirname(opts.outPath)
  mkdirSync(cwd, { recursive: true })

  const fullArgs = [...resolved.prefixArgs, ...opts.mmxArgs]
  safeAppendLog(
    opts.logPath,
    `[${new Date().toISOString()}] [start] runtime=cli_mmx op=${opts.label} exec=${resolved.executable} timeoutMs=${opts.timeoutMs}\n`
  )

  const env: NodeJS.ProcessEnv = { ...process.env }
  if (process.versions.electron && resolved.executable === process.execPath) {
    env.ELECTRON_RUN_AS_NODE = '1'
  }

  const useStdin = typeof opts.stdinText === 'string'

  const { stdout, stderr, exitCode, exitSignal } = await new Promise<{
    stdout: string
    stderr: string
    exitCode: number | null
    exitSignal: NodeJS.Signals | null
  }>((resolveRun, rejectRun) => {
    let stdoutBuf = ''
    let stderrBuf = ''
    let aborted = false
    let timedOut = false
    let settled = false
    let killFallbackTimer: NodeJS.Timeout | null = null
    let treeSnapshot: ProcessTreeSnapshot | null = null
    let postKillCapture: Promise<ProcessTreeSnapshot> | null = null

    const child = spawn(resolved.executable, fullArgs, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: [useStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      env
    })
    attachLocalProcessStopEvidence(opts.signal, {
      started: true,
      processExited: false,
      paidRequestInFlight: true,
      detail: `MiniMax ${opts.label} 子进程已启动，付费媒体请求可能仍在途`
    })
    // spawn 后就在后台持续拍进程树快照（非阻塞）；同步触发终止时直接复用最近快照，不再同步枚举
    const treeTracker = child.pid ? startProcessTreeTracker(child.pid) : null

    const cleanup = () => {
      clearTimeout(timeoutTimer)
      if (killFallbackTimer) clearTimeout(killFallbackTimer)
      treeTracker?.stop()
      opts.signal?.removeEventListener('abort', onAbort)
    }

    const settleReject = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      rejectRun(err)
    }

    const settleResolve = (val: {
      stdout: string
      stderr: string
      exitCode: number | null
      exitSignal: NodeJS.Signals | null
    }) => {
      if (settled) return
      settled = true
      cleanup()
      resolveRun(val)
    }

    const attachKillEvidence = async (waitMs: number, timedOutByTimer: boolean): Promise<boolean> => {
      // 终止后补拍一张快照（非阻塞），与终止前的最近快照合并去重后再确认整棵树退出；
      // 补拍在自身超时内没完成时合并不出完整快照，按「无法确认」处理（fail-closed）
      const recapture = postKillCapture ? await postKillCapture : null
      const snapshot = mergeProcessTreeSnapshots(treeSnapshot, recapture)
      const treeExited = snapshot ? await waitForProcessTreeExit(snapshot, waitMs) : false
      attachLocalProcessStopEvidence(opts.signal, {
        started: true,
        processExited: treeExited,
        paidRequestInFlight: true,
        ...(treeExited ? {} : { timedOut: true }),
        detail: treeExited
          ? `MiniMax ${opts.label} 进程树已确认退出，但付费媒体请求结果仍未知，保持待核实`
          : timedOutByTimer
            ? `MiniMax ${opts.label} 超时后仍未确认整棵进程树退出`
            : `MiniMax ${opts.label} 子进程已关闭但仍有后代进程存活，且付费媒体请求可能仍在途`
      })
      return treeExited
    }

    const triggerKillWithFallback = (reasonErr: Error) => {
      if (child.pid) {
        // 终止立即执行，不等快照：先用后台已拍好的最近快照（还没有就只留根 PID 占位，fail-closed）
        if (!treeSnapshot) {
          treeSnapshot = treeTracker?.snapshot() ?? {
            rootPid: child.pid,
            pids: [child.pid],
            complete: false
          }
        }
        treeTracker?.stop()
        killProcessTree(child.pid)
        // 杀完再补拍一张：Windows 上父进程退出后后代的 ParentProcessId 仍指向原父 PID，按根向下仍能找全
        postKillCapture ??= captureProcessTreeAsync(child.pid)
      } else {
        try {
          child.kill()
        } catch {
          // already exited
        }
      }
      if (!killFallbackTimer) {
        killFallbackTimer = setTimeout(() => {
          void (async () => {
            await attachKillEvidence(500, true)
            settleReject(reasonErr)
          })()
        }, 2_500)
        killFallbackTimer.unref()
      }
    }

    const onAbort = () => {
      if (aborted || settled) return
      aborted = true
      safeAppendLog(
        opts.logPath,
        `\n[${new Date().toISOString()}] [cancelled] Abort signal received; terminating mmx process tree\n`
      )
      triggerKillWithFallback(createAbortError(`MiniMax ${opts.label} cancelled`))
    }

    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort()
      } else {
        opts.signal.addEventListener('abort', onAbort, { once: true })
      }
    }

    const timeoutTimer = setTimeout(() => {
      if (timedOut || aborted || settled) return
      timedOut = true
      safeAppendLog(
        opts.logPath,
        `\n[${new Date().toISOString()}] [timeout] Exceeded ${opts.timeoutMs}ms; terminating mmx process tree\n`
      )
      triggerKillWithFallback(
        createStopTimeoutError(`MiniMax ${opts.label} timed out after ${opts.timeoutMs}ms`)
      )
    }, opts.timeoutMs)
    timeoutTimer.unref()

    if (useStdin && child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE if child exits early
      })
      child.stdin.write(opts.stdinText!, 'utf-8')
      child.stdin.end()
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
      stdoutBuf += text
      safeAppendLog(opts.logPath, text)
    })

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
      stderrBuf += text
      safeAppendLog(opts.logPath, text)
    })

    child.on('error', (err) => {
      safeAppendLog(opts.logPath, `\n[${new Date().toISOString()}] [spawn-error] ${err.message}\n`)
      settleReject(aborted ? createAbortError(`MiniMax ${opts.label} cancelled`) : err)
    })

    child.on('close', (code, sig) => {
      if (aborted || timedOut) {
        const reasonErr = aborted
          ? createAbortError(`MiniMax ${opts.label} cancelled`)
          : createStopTimeoutError(`MiniMax ${opts.label} timed out after ${opts.timeoutMs}ms`)
        void (async () => {
          await attachKillEvidence(2_000, timedOut)
          settleReject(reasonErr)
        })()
        return
      }
      // 正常 close 只代表直属子进程关闭；不凭 close 宣称整棵进程树退出。
      attachLocalProcessStopEvidence(opts.signal, {
        started: true,
        processExited: false,
        paidRequestInFlight: false,
        detail: `MiniMax ${opts.label} 子进程已关闭（code=${code ?? 'null'} signal=${sig ?? 'null'}），尚未核实整棵进程树退出`
      })
      settleResolve({
        stdout: stdoutBuf,
        stderr: stderrBuf,
        exitCode: code,
        exitSignal: sig
      })
    })
  })

  if (exitCode !== 0) {
    const detail = (stderr.trim() || stdout.trim() || `signal=${exitSignal ?? 'none'}`).slice(-800)
    safeAppendLog(
      opts.logPath,
      `\n[${new Date().toISOString()}] [failed] exitCode=${exitCode ?? 'null'} signal=${exitSignal ?? 'null'}\n`
    )
    throw new Error(`MiniMax ${opts.label} exited with code ${exitCode ?? 'null'}: ${detail}`)
  }

  if (!existsSync(opts.outPath)) {
    safeAppendLog(
      opts.logPath,
      `\n[${new Date().toISOString()}] [missing-output] Expected output not found at ${opts.outPath}\n`
    )
    throw new Error(`MiniMax ${opts.label} completed but output file was not created: ${opts.outPath}`)
  }

  const durationMs = Date.now() - startedAt
  safeAppendLog(
    opts.logPath,
    `\n[${new Date().toISOString()}] [done] op=${opts.label} out=${opts.outPath} durationMs=${durationMs}\n`
  )

  return {
    outPath: opts.outPath,
    rawOutput: stdout,
    metadata: tryParseJsonRecord(stdout),
    durationMs
  }
}

export async function generateVideoWithMmx(req: MmxVideoGenerateRequest): Promise<MmxMediaResult> {
  const mmxArgs = buildMmxVideoArgs({
    prompt: req.prompt,
    outPath: req.outPath,
    firstFramePath: req.firstFramePath,
    lastFramePath: req.lastFramePath,
    subjectImagePath: req.subjectImagePath,
    model: req.model,
    pollIntervalSec: req.pollIntervalSec,
    region: req.region
  })

  return await runMmxCommand({
    label: 'video.generate',
    mmxArgs,
    outPath: req.outPath,
    logPath: req.logPath,
    workDir: req.workDir,
    stdinText: null,
    timeoutMs: req.timeoutMs ?? DEFAULT_VIDEO_TIMEOUT_MS,
    signal: req.signal,
    commandOverride: req.commandOverride
  })
}

export async function synthesizeSpeechWithMmx(
  req: MmxSpeechSynthesizeRequest
): Promise<MmxMediaResult> {
  const mmxArgs = buildMmxSpeechArgs({
    outPath: req.outPath,
    language: req.language,
    voice: req.voice,
    model: req.model,
    format: req.format,
    speed: req.speed,
    subtitles: req.subtitles,
    region: req.region
  })

  return await runMmxCommand({
    label: 'speech.synthesize',
    mmxArgs,
    outPath: req.outPath,
    logPath: req.logPath,
    workDir: req.workDir,
    stdinText: req.text,
    timeoutMs: req.timeoutMs ?? DEFAULT_SPEECH_TIMEOUT_MS,
    signal: req.signal,
    commandOverride: req.commandOverride
  })
}
