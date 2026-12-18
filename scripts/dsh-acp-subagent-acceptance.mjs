/**
 * DSH-02 acceptance: drive the real, installed DeepSeek Harness ACP server with a
 * real model and verify native subagent fan-out, prompt settlement, usage shape,
 * cancellation, descendant stop, session/close, and process exit.
 *
 * This script deliberately does not import TK-Money production code: it is an
 * independent ACP JSON-RPC client so the raw protocol can be captured and
 * audited. It only uses Node built-ins. It never changes package.json. It has
 * no shebang on purpose: Vite's SSR transform hoists imports above a shebang
 * and then fails on it, which would break the exported-helper unit tests. Run
 * it as `node scripts/dsh-acp-subagent-acceptance.mjs`, never `./scripts/...`.
 *
 * Typical use (from the repository root):
 *   node scripts/dsh-acp-subagent-acceptance.mjs \
 *     --out .verify/dsh-02-subagent-acceptance/2026-12-17
 *
 * RG-05 mode (mount the real TK-Money ADE MCP host on the DSH session; see
 * TK_MONEY_ADE_RELEASE_IMPLEMENTATION_SPEC_V1.1 §5 B4 / §9 RG-05):
 *   node scripts/dsh-acp-subagent-acceptance.mjs \
 *     --out .verify/release/rg05-ade-mcp/<date> \
 *     --ade-mcp-url http://127.0.0.1:<port>/mcp \
 *     --ade-mcp-token-file <file with the short-lived bearer token> \
 *     --ade-tool-prompt-file <prompt asking two native subagents to call ADE tools>
 *
 * The ADE MCP declaration mirrors the production host config
 * (`buildAdeMcpHttpServerConfig`: `{ type: 'http', name: 'tk-money-ade', url,
 * headers }`). The token is read from the file, never travels on argv and is
 * scrubbed from every evidence file. Without the ADE options the run is the
 * plain DSH-02 acceptance, unchanged.
 *
 * What it does by default:
 *   - Creates an isolated DSH_HOME + DSH_AGENTS_HOME + session cwd in OS temp.
 *   - Copies the local DSH credential store into the temp home without ever
 *     printing or writing its contents into the evidence directory.
 *   - Starts the installed DSH desktop CLI (`DeepSeek Harness.exe` with
 *     ELECTRON_RUN_AS_NODE=1 + --expose-internals <dsh-desktop-host cli.js>)
 *     with `--profile acp` (or the PATH `dsh` shim with --launch dsh).
 *   - initialize -> session/new -> session/set_config_option (default
 *     `deepseek-account/deepseek-flash` when that logged-in route is listed)
 *     -> session/prompt that requires two concurrent native `subagent` calls
 *     -> reads the persisted DSH session tree from the isolated DSH_HOME.
 *   - Runs a second prompt that starts two long-running subagents, sends
 *     session/cancel as soon as both starts are observed, and checks the
 *     root prompt settlement + descendant turn/end evidence.
 *   - Calls session/close, verifies session/list, closes stdin, and checks exit.
 *   - REL-02 Stop Run case: after cancel leaves descendant turns open, the
 *     business Stop Run path closes the native session (session/close), records
 *     whether descendants were released and whether the old run was redispatched.
 *     DSH 0.3.0-rc.3 session/cancel only stops the root turn; cancel.descendants
 *     remains unsupported in capabilityPassport, so this script never claims
 *     whole-tree stop without the session/close confirmation evidence.
 *
 * Evidence written to --out:
 *   summary.json, acp-transcript.jsonl, acp-events.jsonl,
 *   session-evidence.json, session-logs/<id>.jsonl, main-prompt.txt,
 *   cancel-prompt.txt (when run), ade-prompt.txt (ADE MCP mode), dsh-stderr.log
 *
 * No credentials or environment variable values are written anywhere.
 */

import { spawn, spawnSync } from 'node:child_process'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { homedir, release as osRelease, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = 'dsh-acp-subagent-acceptance.mjs'
const ACP_PROTOCOL_VERSION = 1

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function usage() {
  return [
    `Usage: node scripts/${SCRIPT} [options]`,
    '',
    'Options:',
    '  --out <dir>                 Evidence directory (default .verify/dsh-02-subagent-acceptance/<timestamp>)',
    '  --cwd <dir>                 Existing absolute/relative workspace for session/new (default: fresh temp dir)',
    '  --launch <auto|desktop|dsh> How to start DSH (default auto: installed desktop host CLI, else PATH dsh)',
    '  --dsh-exe <path>            Desktop DeepSeek Harness.exe override (desktop launch)',
    '  --dsh-script <path>         dsh-desktop-host/lib/cli.js override (desktop launch, may be inside app.asar)',
    '  --dsh-cmd <path>            dsh.cmd/.exe override (PATH dsh launch)',
    '  --model <auto|default|provider/model|JSON tuple>',
    '                              Default auto: use deepseek-account/deepseek-flash when the session lists it',
    '  --effort <off|low|high|max> Optional reasoning_effort override',
    '  --prompt-timeout-ms <n>     Main prompt timeout (default 600000)',
    '  --cancel-timeout-ms <n>     Cancel prompt timeout (default 180000)',
    '  --skip-cancel               Do not run the cancellation scenario (reported as skipped)',
    '  --quiet-ms <n>              Wait after cancel prompt before first quiet snapshot (default 3000)',
    '  --settle-window-ms <n>      Second quiet-window wait (default 1500)',
    '  --credentials-from <path>   Credential store to copy into the temp DSH_HOME (default: local DSH one)',
    '  --no-credentials            Do not copy any credential store (use environment/routes without login)',
    '  --ade-mcp-url <url>         Streamable HTTP ADE MCP endpoint to mount at session/new (RG-05)',
    '  --ade-mcp-token-file <path> File holding the endpoint bearer token (given together with the URL)',
    '  --ade-tool-prompt-file <path>',
    '                              Extra prompt after the scenarios, to elicit ADE tool calls (needs the two ADE options)',
    '  --keep-temp                 Keep the temp DSH_HOME (it may contain the copied credential file; never commit it)',
    '  --force                     Replace a non-empty --out directory',
    '  -h, --help                  Show this help'
  ].join('\n')
}

export function parseArgs(argv) {
  const opts = {
    out: null,
    cwd: null,
    launch: 'auto',
    dshExe: null,
    dshScript: null,
    dshCmd: null,
    model: 'auto',
    effort: null,
    promptTimeoutMs: 600_000,
    cancelTimeoutMs: 180_000,
    skipCancel: false,
    quietMs: 3_000,
    settleWindowMs: 1_500,
    credentialsFrom: null,
    noCredentials: false,
    adeMcpUrl: null,
    adeMcpTokenFile: null,
    adeToolPromptFile: null,
    keepTemp: false,
    force: false,
    help: false
  }
  const value = (i, flag) => {
    if (i + 1 >= argv.length) throw new Error(`missing value for ${flag}`)
    return argv[i + 1]
  }
  const positiveInt = (raw, flag) => {
    const n = Number(raw)
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${flag} needs a positive number, got ${raw}`)
    return Math.floor(n)
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    switch (a) {
      case '-h':
      case '--help':
        opts.help = true
        break
      case '--out':
        opts.out = value(i, a); i++
        break
      case '--cwd':
        opts.cwd = value(i, a); i++
        break
      case '--launch':
        opts.launch = value(i, a); i++
        if (!['auto', 'desktop', 'dsh'].includes(opts.launch)) throw new Error(`--launch must be auto|desktop|dsh`)
        break
      case '--dsh-exe':
        opts.dshExe = value(i, a); i++
        break
      case '--dsh-script':
        opts.dshScript = value(i, a); i++
        break
      case '--dsh-cmd':
        opts.dshCmd = value(i, a); i++
        break
      case '--model':
        opts.model = value(i, a); i++
        break
      case '--effort':
        opts.effort = value(i, a); i++
        break
      case '--prompt-timeout-ms':
        opts.promptTimeoutMs = positiveInt(value(i, a), a); i++
        break
      case '--cancel-timeout-ms':
        opts.cancelTimeoutMs = positiveInt(value(i, a), a); i++
        break
      case '--skip-cancel':
        opts.skipCancel = true
        break
      case '--quiet-ms':
        opts.quietMs = positiveInt(value(i, a), a); i++
        break
      case '--settle-window-ms':
        opts.settleWindowMs = positiveInt(value(i, a), a); i++
        break
      case '--credentials-from':
        opts.credentialsFrom = value(i, a); i++
        break
      case '--no-credentials':
        opts.noCredentials = true
        break
      case '--ade-mcp-url':
        opts.adeMcpUrl = value(i, a); i++
        break
      case '--ade-mcp-token-file':
        opts.adeMcpTokenFile = value(i, a); i++
        break
      case '--ade-tool-prompt-file':
        opts.adeToolPromptFile = value(i, a); i++
        break
      case '--keep-temp':
        opts.keepTemp = true
        break
      case '--force':
        opts.force = true
        break
      default:
        throw new Error(`unknown option: ${a}`)
    }
  }
  if ((opts.adeMcpUrl ? 1 : 0) + (opts.adeMcpTokenFile ? 1 : 0) === 1) {
    throw new Error('--ade-mcp-url and --ade-mcp-token-file must be given together')
  }
  if (opts.adeMcpUrl) {
    let parsedUrl
    try {
      parsedUrl = new URL(opts.adeMcpUrl)
    } catch {
      throw new Error(`--ade-mcp-url must be an http(s) URL, got ${opts.adeMcpUrl}`)
    }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      throw new Error(`--ade-mcp-url must be an http(s) URL, got ${opts.adeMcpUrl}`)
    }
  }
  if (opts.adeToolPromptFile && !opts.adeMcpUrl) {
    throw new Error('--ade-tool-prompt-file requires --ade-mcp-url and --ade-mcp-token-file')
  }
  return opts
}

// ---------------------------------------------------------------------------
// ADE MCP declaration + evidence redaction (exported pure helpers; the script
// stays import-free of production code, so the shapes mirror
// src/utility/mcp/ade-mcp-credentials.ts by hand)
// ---------------------------------------------------------------------------

/** Production ADE MCP server name (ADE_MCP_SERVER_NAME). */
export const ADE_MCP_SERVER_NAME = 'tk-money-ade'

/** Mirrors production buildAdeMcpHttpServerConfig: an ACP Streamable HTTP declaration. */
export function buildAdeMcpDeclaration({ url, token }) {
  return {
    type: 'http',
    name: ADE_MCP_SERVER_NAME,
    url,
    headers: [{ name: 'Authorization', value: `Bearer ${token}` }]
  }
}

/** mcpServers payload for session/new: empty unless an ADE MCP endpoint was given. */
export function adeMcpServersForRequest(adeMcp) {
  return adeMcp ? [adeMcp.declaration] : []
}

/** Evidence-safe URL: scheme/host/port/path only, no query or fragment. */
export function redactAdeMcpUrl(url) {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return '<invalid-url>'
  }
}

/** Evidence-safe copy of an mcpServers entry: names only, never header/env values. */
export function redactMcpServerForEvidence(server) {
  if (server?.type === 'http') {
    return {
      type: 'http',
      name: server.name ?? null,
      url: redactAdeMcpUrl(server.url ?? ''),
      headerNames: (server.headers ?? []).map((h) => h?.name ?? null)
    }
  }
  if (server?.type === 'stdio') {
    return {
      type: 'stdio',
      name: server.name ?? null,
      command: server.command ?? null,
      argCount: (server.args ?? []).length,
      envNames: (server.env ?? []).map((e) => e?.name ?? null)
    }
  }
  return { type: server?.type ?? 'unknown', name: server?.name ?? null }
}

/** Deep copy of `value` (or text) with every occurrence of each secret replaced. */
export function redactSecrets(value, secrets, placeholder = '<redacted>') {
  const replaceIn = (s) => {
    let out = s
    for (const secret of secrets) {
      if (secret && out.includes(secret)) out = out.split(secret).join(placeholder)
    }
    return out
  }
  const walk = (node) => {
    if (typeof node === 'string') return replaceIn(node)
    if (Array.isArray(node)) return node.map(walk)
    if (node && typeof node === 'object') {
      const out = {}
      for (const [key, val] of Object.entries(node)) out[key] = walk(val)
      return out
    }
    return node
  }
  return secrets.length === 0 ? value : walk(value)
}

/**
 * RG-05 attribution from the persisted native session logs: pin every observed
 * ade_* tool call to its concrete session, while stating that the MCP transport
 * itself carries one shared session identity (root/tree scope). The host cannot
 * distinguish root from subagent callers on the wire, so no independent
 * per-subagent caller identity is fabricated here.
 */
export function collectAdeToolCallAttribution(sessions) {
  const bySession = []
  let total = 0
  let unpinned = 0
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const adeCalls = (session?.toolCalls ?? []).filter(
      (t) => typeof t?.name === 'string' && t.name.startsWith('ade_')
    )
    if (adeCalls.length === 0) continue
    total += adeCalls.length
    if (!session.sessionId) {
      unpinned += adeCalls.length
      continue
    }
    bySession.push({
      sessionId: session.sessionId,
      origin: session.origin ?? 'root',
      names: [...new Set(adeCalls.map((t) => t.name))],
      callCount: adeCalls.length,
      errorCount: adeCalls.filter((t) => t.isError === true).length
    })
  }
  return {
    adeToolCallCount: total,
    unpinnedCallCount: unpinned,
    bySession,
    transportCallerIdentity: 'shared',
    scope: 'root/tree',
    conclusion:
      total === 0
        ? 'No ADE tool calls were observed in the native session tree.'
        : unpinned > 0
          ? `${unpinned} ADE tool call(s) could not be pinned to a native session log; recorded as the root/tree shared trust boundary instead of fabricated independent callers.`
          : `All ${total} ADE tool call(s) are pinned to concrete native sessions via the persisted session logs. The MCP transport carries one shared session identity (root/tree scope), so caller attribution beyond these logs is not claimable.`
  }
}

/**
 * Direct tools/list probe against the mounted ADE MCP endpoint (loopback HTTP,
 * no model involved): proves the endpoint is live with the session credential
 * and records the exact tool list the session sees. Exported for the unit tests.
 */
export async function probeAdeMcpToolList(url, token, timeoutMs = 15_000) {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      signal: AbortSignal.timeout(timeoutMs)
    })
    const text = await response.text()
    if (response.status !== 200) {
      return { ok: false, status: response.status, toolNames: [], error: compact(text, 200) }
    }
    let body = null
    try {
      body = JSON.parse(text)
    } catch {
      return { ok: false, status: response.status, toolNames: [], error: 'tools/list returned non-JSON' }
    }
    const tools = Array.isArray(body?.result?.tools) ? body.result.tools : []
    const toolNames = tools.map((t) => t?.name).filter((n) => typeof n === 'string')
    return {
      ok: toolNames.length > 0,
      status: response.status,
      toolNames,
      error: toolNames.length === 0 ? 'tools/list returned no tools' : null
    }
  } catch (error) {
    return { ok: false, status: null, toolNames: [], error: error?.message ?? String(error) }
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const nowIso = () => new Date().toISOString()
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-')
const compact = (value, max = 240) => {
  const s = typeof value === 'string' ? value : JSON.stringify(value)
  return s.length > max ? `${s.slice(0, max)}…` : s
}
const exists = (p) => {
  try { return existsSync(p) } catch { return false }
}

function pathIsInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function buildChildEnv(home, agentsHome) {
  const env = {}
  for (const [key, val] of Object.entries(process.env)) {
    if (val === undefined) continue
    const upper = key.toUpperCase()
    // Never inherit the running DSH session's home/profile/session identity.
    if (upper.startsWith('DSH_')) continue
    // Do not accidentally forward a real provider key; only the isolated
    // copied credential store (or explicit caller env in dsh mode) is used.
    if (['DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL'].includes(upper)) continue
    env[key] = val
  }
  env.DSH_HOME = home
  env.DSH_AGENTS_HOME = agentsHome
  env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

function locateOnPath() {
  if (process.platform === 'win32') {
    const r = spawnSync('where.exe', ['dsh'], { encoding: 'utf8', windowsHide: true })
    if (r.status === 0 && r.stdout) {
      const lines = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      return lines.find((l) => /\.(cmd|exe|bat)$/i.test(l)) ?? lines[0] ?? null
    }
    return null
  }
  const r = spawnSync('sh', ['-lc', 'command -v dsh'], { encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() || null : null
}

function buildLaunch(opts) {
  const localAppData = process.env.LOCALAPPDATA ?? ''
  const installDir = join(localAppData, 'Programs', 'DeepSeek Harness')
  const defaultExe = join(installDir, 'DeepSeek Harness.exe')
  const defaultScript = join(
    installDir, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai',
    'dsh-desktop-host', 'lib', 'cli.js'
  )
  const defaultAsar = join(installDir, 'resources', 'app.asar')
  const exe = opts.dshExe ?? defaultExe
  const script = opts.dshScript ?? defaultScript
  const desktopUsable = exists(exe) && (opts.dshScript ? true : exists(defaultAsar))

  if (opts.launch === 'desktop' || (opts.launch === 'auto' && desktopUsable)) {
    if (!exists(exe)) throw new Error(`DSH desktop executable not found: ${exe} (use --launch dsh or --dsh-exe)`)
    return {
      mode: 'desktop',
      label: 'DeepSeek Harness desktop CLI via Electron as Node',
      executable: exe,
      cliScript: script,
      prefixArgs: ['--expose-internals', script],
      cmd: null
    }
  }
  if (opts.launch === 'desktop') {
    throw new Error(`DSH desktop runtime not found. exe=${exe} script=${script} (app.asar=${defaultAsar})`)
  }
  const cmd = opts.dshCmd ?? locateOnPath()
  if (!cmd) throw new Error('dsh was not found on PATH (use --dsh-cmd or --launch desktop)')
  return {
    mode: 'dsh',
    label: process.platform === 'win32' ? 'PATH dsh.cmd via cmd /d /s /c' : 'PATH dsh',
    executable: process.platform === 'win32' ? (process.env.ComSpec ?? 'cmd.exe') : cmd,
    cliScript: null,
    prefixArgs: [],
    cmd
  }
}

function cmdQuote(s) {
  return /[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s
}

function spawnSpec(launch, args) {
  if (launch.mode === 'desktop') {
    return { command: launch.executable, args: [...launch.prefixArgs, ...args], verbatim: false }
  }
  if (process.platform === 'win32') {
    const line = `""${launch.cmd}" ${args.map(cmdQuote).join(' ')}"`
    return { command: launch.executable, args: ['/d', '/s', '/c', line], verbatim: true }
  }
  return { command: launch.cmd, args, verbatim: false }
}

function probeDshVersion(launch, env) {
  const spec = spawnSpec(launch, ['--version'])
  const r = spawnSync(spec.command, spec.args, {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
    windowsVerbatimArguments: spec.verbatim,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  if (r.error) throw new Error(`failed to run dsh --version: ${r.error.message}`)
  if (r.status !== 0) {
    throw new Error(`dsh --version exited ${r.status}: ${compact(r.stderr || r.stdout || '', 300)}`)
  }
  return String(r.stdout ?? '').trim().split(/\r?\n/).pop().trim()
}

function defaultCredentialSource() {
  const candidates = []
  if (process.env.DSH_HOME) candidates.push(join(process.env.DSH_HOME, '.credentials.yaml'))
  candidates.push(join(homedir(), '.dsh', '.credentials.yaml'))
  return candidates.find((p) => exists(p)) ?? null
}

// ---------------------------------------------------------------------------
// DSH v4 session log decoding (concatenated Zstandard JSONL frames)
// ---------------------------------------------------------------------------

const ZSTD_MAGIC = 0xfd2fb528

/** Structural scan copied from @deepseek-ai/dsh-session-persistence-jsonl/src/zstd.ts. */
function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`)
    }
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) throw new Error('corrupt Zstandard session log: reserved frame-header bit')
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) throw new Error('corrupt Zstandard session log: reserved block type')
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames }
}

function readSessionLogFile(file) {
  const buffer = readFileSync(file)
  let text
  let torn = false
  if (file.endsWith('.zstd')) {
    const scan = scanZstdFrames(buffer)
    torn = scan.tornStart !== undefined
    text = scan.frames.map((f) => zstdDecompressSync(buffer.subarray(f.start, f.end)).toString('utf8')).join('')
  } else {
    text = buffer.toString('utf8')
  }
  const lines = text.split('\n').filter((line) => line.length > 0)
  const events = lines.map((line) => JSON.parse(line))
  if (events.length === 0 || events[0].type !== 'session') {
    throw new Error(`not a DSH session log: ${file}`)
  }
  return { header: events[0], events: events.slice(1), torn }
}

function findSessionLogFiles(sessionsDir) {
  const out = []
  if (!exists(sessionsDir)) return out
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name)
      if (entry.isDirectory()) walk(p)
      else if (/^session\.v\d+\.jsonl(\.zstd)?$/.test(entry.name)) out.push(p)
    }
  }
  walk(sessionsDir)
  return out
}

function collectSessionLogs(home) {
  const logs = []
  for (const file of findSessionLogFiles(join(home, 'sessions'))) {
    const { header, events, torn } = readSessionLogFile(file)
    logs.push({
      file,
      relativeFile: relative(home, file).split('\\').join('/'),
      header,
      events,
      torn
    })
  }
  logs.sort((a, b) => (a.header.createdAt ?? 0) - (b.header.createdAt ?? 0))
  return logs
}

function snapshotFingerprint(logs) {
  return logs
    .map((l) => {
      const last = l.events[l.events.length - 1]
      return `${l.header.id}:${l.events.length}:${last?.seq ?? -1}:${last?.time ?? -1}:${l.torn ? 'torn' : 'whole'}`
    })
    .sort()
    .join('|')
}

function sameStringArrays(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

// ---------------------------------------------------------------------------
// Session evidence extraction
// ---------------------------------------------------------------------------

function contentArrayText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (!block || typeof block !== 'object') return ''
      if (typeof block.text === 'string') return block.text
      return ''
    })
    .join('')
}

function safeJson(text) {
  if (typeof text !== 'string') return text
  try { return JSON.parse(text) } catch { return text }
}

function summarizeSession(log) {
  const { header, events } = log
  const eventTypes = {}
  for (const e of events) eventTypes[e.type] = (eventTypes[e.type] ?? 0) + 1

  const turns = new Map()
  for (const e of events) {
    if (e.type === 'turn/start') {
      turns.set(e.data.turn, { turn: e.data.turn, startTime: e.time, startSeq: e.seq, endTime: null, endReason: null })
    } else if (e.type === 'turn/end') {
      const t = turns.get(e.data.turn) ?? { turn: e.data.turn, startTime: null, startSeq: null }
      t.endTime = e.time
      t.endSeq = e.seq
      t.endReason = e.data.reason
      turns.set(e.data.turn, t)
    }
  }

  const assistantMessages = []
  for (const e of events) {
    if (e.type !== 'assistant/message') continue
    assistantMessages.push({
      seq: e.seq,
      time: e.time,
      turn: e.data.turn,
      step: e.data.step,
      text: contentArrayText(e.data.message?.content),
      usage: e.data.usage ?? null,
      source: e.data.message?.source
        ? {
            provider: e.data.message.source.provider,
            model: e.data.message.source.model
          }
        : null
    })
  }

  const toolCalls = new Map()
  for (const e of events) {
    if (e.type === 'tool/call') {
      toolCalls.set(e.data.callId, {
        callId: e.data.callId,
        time: e.time,
        seq: e.seq,
        name: e.data.name,
        arguments: safeJson(e.data.arguments),
        result: null
      })
    } else if (e.type === 'tool/result') {
      const id = e.data.message?.toolCallId
      const call = toolCalls.get(id)
      if (call) {
        call.result = {
          time: e.time,
          isError: e.data.message?.isError === true,
          text: contentArrayText(e.data.message?.content)
        }
      }
    }
  }

  const subagentCatalog = []
  const subagentDescriptor = []
  const subagentSettled = []
  const modelSelections = []
  for (const e of events) {
    if (e.type === 'subagent/catalog') subagentCatalog.push({ time: e.time, seq: e.seq, ...e.data })
    else if (e.type === 'subagent/descriptor') subagentDescriptor.push({ time: e.time, seq: e.seq, ...e.data })
    else if (e.type === 'model/selection') modelSelections.push({ time: e.time, ...e.data })
    else if (e.type === 'user/message' && e.data?.source?.kind === 'subagent-settled') {
      subagentSettled.push({
        time: e.time,
        seq: e.seq,
        senderSessionId: e.data.source.senderSessionId,
        stopReason: e.data.source.stopReason,
        summary: e.data.source.summary,
        text: contentArrayText(e.data.content)
      })
    }
  }

  const usageTotals = {}
  for (const m of assistantMessages) {
    if (!m.usage) continue
    for (const [k, v] of Object.entries(m.usage)) {
      if (typeof v === 'number') usageTotals[k] = (usageTotals[k] ?? 0) + v
    }
  }

  return {
    header,
    rawLog: null, // filled by the caller
    eventCount: events.length,
    eventTypes,
    firstTime: events[0]?.time ?? header.createdAt ?? null,
    lastTime: events[events.length - 1]?.time ?? null,
    lastSeq: events[events.length - 1]?.seq ?? null,
    turns: [...turns.values()].sort((a, b) => a.turn - b.turn),
    assistantMessages,
    toolCalls: [...toolCalls.values()],
    subagentCatalog,
    subagentDescriptor,
    subagentSettled,
    modelSelections,
    usageTotals
  }
}

function containsMarkerResult(text, marker, expected) {
  const escapedMarker = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const escapedExpected = expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`${escapedMarker}\\s*[:：]\\s*${escapedExpected}(?![0-9])`).test(text)
}

function listWorkspace(root) {
  if (!exists(root)) return []
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name)
      const rel = relative(root, p).split('\\').join('/')
      if (entry.isDirectory()) {
        out.push(`${rel}/`)
        walk(p)
      } else {
        let size = -1
        try { size = statSync(p).size } catch {}
        out.push(`${rel} (${size})`)
      }
    }
  }
  walk(root)
  return out.sort()
}

function workspaceChanged(before, after) {
  return JSON.stringify(before) !== JSON.stringify(after)
}

// ---------------------------------------------------------------------------
// Minimal ACP JSON-RPC over stdio client
// ---------------------------------------------------------------------------

class AcpClient {
  constructor({ child, transcriptPath, eventsPath, scrubText = (s) => s, onUpdate, onPermission, onUnknownRequest }) {
    this.child = child
    this.transcriptPath = transcriptPath
    this.eventsPath = eventsPath
    this.scrubText = scrubText
    this.onUpdate = onUpdate
    this.onPermission = onPermission
    this.onUnknownRequest = onUnknownRequest
    this.nextId = 1
    this.pending = new Map()
    this.permissionRequests = []
    this.unknownServerRequests = []
    this.nonJsonLines = []
    this.exitInfo = null
    this.ended = false
    this.rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    this.rl.on('line', (line) => this.handleLine(line))
    child.on('error', (error) => this.failPending(error))
    child.once('exit', (code, signal) => {
      this.exitInfo = { code, signal, at: Date.now() }
      this.failPending(new Error(`DSH ACP process exited (code=${code}, signal=${signal})`))
    })
  }

  record(dir, message) {
    appendFileSync(this.transcriptPath, this.scrubText(JSON.stringify({ t: Date.now(), dir, message })) + '\n')
  }

  send(message) {
    if (this.ended) throw new Error('ACP client has ended')
    const frame = { jsonrpc: '2.0', ...message }
    this.record('out', frame)
    try {
      this.child.stdin.write(JSON.stringify(frame) + '\n')
    } catch (error) {
      this.failPending(error instanceof Error ? error : new Error(String(error)))
      throw error
    }
  }

  request(method, params, timeoutMs = 120_000) {
    if (this.exitInfo) {
      return Promise.reject(new Error(`DSH ACP process already exited (code=${this.exitInfo.code}, signal=${this.exitInfo.signal})`))
    }
    const id = this.nextId++
    return new Promise((resolveResult, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        reject(new Error(`ACP request ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, {
        method,
        resolve: (result) => { clearTimeout(timer); resolveResult(result) },
        reject: (error) => { clearTimeout(timer); reject(error) }
      })
      try {
        this.send({ id, method, params })
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(error)
      }
    })
  }

  notify(method, params) {
    this.send({ method, params })
  }

  failPending(error) {
    for (const entry of this.pending.values()) entry.reject(error)
    this.pending.clear()
  }

  handleLine(line) {
    if (!line.trim()) return
    let message
    try {
      message = JSON.parse(line)
    } catch {
      this.nonJsonLines.push({ t: Date.now(), line: line.slice(0, 2000) })
      return
    }
    this.record('in', message)
    if (message.method === 'session/update' && (message.id === undefined || message.id === null)) {
      const update = message.params?.update
      appendFileSync(this.eventsPath, this.scrubText(JSON.stringify({ t: Date.now(), update })) + '\n')
      this.onUpdate?.(update, Date.now())
      return
    }
    if (message.method && message.id !== undefined && message.id !== null) {
      if (message.method === 'session/request_permission') {
        const options = Array.isArray(message.params?.options) ? message.params.options : []
        const rejectOption =
          options.find((o) => o?.kind === 'reject_once') ??
          options.find((o) => typeof o?.kind === 'string' && o.kind.startsWith('reject')) ??
          options.find((o) => typeof o?.optionId === 'string' && /reject/i.test(o.optionId))
        const outcome = rejectOption
          ? { outcome: 'selected', optionId: rejectOption.optionId }
          : { outcome: 'cancelled' }
        this.permissionRequests.push({ t: Date.now(), params: message.params, response: outcome })
        this.onPermission?.(message.params, outcome)
        this.send({ id: message.id, result: { outcome } })
      } else {
        this.unknownServerRequests.push({ t: Date.now(), method: message.method, params: message.params })
        this.onUnknownRequest?.(message)
        this.send({
          id: message.id,
          error: { code: -32601, message: `Method not supported by DSH-02 acceptance client: ${message.method}` }
        })
      }
      return
    }
    if (message.id !== undefined && message.id !== null) {
      const entry = this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      if (message.error) {
        const detail = message.error.data === undefined ? '' : `: ${JSON.stringify(message.error.data).slice(0, 1000)}`
        entry.reject(new Error(`${entry.method}: ${message.error.message ?? 'ACP error'} (code=${message.error.code ?? '?'})${detail}`))
      } else {
        entry.resolve(message.result)
      }
    }
  }
}

function flattenModelOptions(option) {
  const out = []
  const walk = (nodes, group = null) => {
    if (!Array.isArray(nodes)) return
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue
      const nextGroup = typeof node.group === 'string' ? node.group : typeof node.name === 'string' && Array.isArray(node.options) ? node.name : group
      if (Array.isArray(node.options)) walk(node.options, nextGroup)
      else if (typeof node.value === 'string') out.push({ value: node.value, label: typeof node.name === 'string' ? node.name : node.value, group: nextGroup })
    }
  }
  walk(option?.options)
  return out
}

function describeConfigOptions(options) {
  return (Array.isArray(options) ? options : []).map((o) => ({
    id: o.id,
    name: o.name,
    category: o.category,
    type: o.type,
    currentValue: o.currentValue,
    optionCount: flattenModelOptions(o).length,
    options: flattenModelOptions(o)
  }))
}

function updateDigest(records) {
  const counts = {}
  const tools = new Map()
  const usageUpdates = []
  const messages = new Map()
  let other = 0
  for (const rec of records) {
    const u = rec.update
    const kind = u?.sessionUpdate ?? 'unknown'
    counts[kind] = (counts[kind] ?? 0) + 1
    if (kind === 'tool_call') {
      tools.set(u.toolCallId, {
        toolCallId: u.toolCallId,
        title: u.title,
        kind: u.kind,
        status: u.status,
        rawInput: u.rawInput,
        content: null,
        firstAt: rec.t
      })
    } else if (kind === 'tool_call_update') {
      const t = tools.get(u.toolCallId) ?? { toolCallId: u.toolCallId, firstAt: rec.t }
      if (u.status !== undefined) t.status = u.status
      if (u.content !== undefined) t.content = u.content
      if (u.rawOutput !== undefined) t.rawOutput = u.rawOutput
      tools.set(u.toolCallId, t)
    } else if (kind === 'usage_update') {
      usageUpdates.push({ t: rec.t, used: u.used, size: u.size, keys: Object.keys(u) })
    } else if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      const text = typeof u.content?.text === 'string' ? u.content.text : ''
      const key = u.messageId ?? 'no-message-id'
      const cur = messages.get(key) ?? { messageId: key, text: '', kinds: new Set() }
      cur.text += text
      cur.kinds.add(kind)
      messages.set(key, cur)
    } else {
      other++
    }
  }
  const toolList = [...tools.values()].map((t) => {
    const text = /^\s*started subagent\s+(\S+)/i.exec(
      (Array.isArray(t.content) ? t.content.map((c) => c?.content?.text ?? c?.text ?? '').join('\n') : '')
    )
    return { ...t, resultText: Array.isArray(t.content) ? t.content.map((c) => c?.content?.text ?? c?.text ?? '').join('\n') : '', startedName: text?.[1] ?? null }
  })
  return {
    count: records.length,
    counts,
    tools: toolList,
    usageUpdates,
    messageTexts: [...messages.values()].map((m) => ({ messageId: m.messageId, text: m.text, kinds: [...m.kinds] })),
    otherKindCount: other
  }
}

// ---------------------------------------------------------------------------
// Main flow
// ---------------------------------------------------------------------------

async function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`[dsh-02] ${error.message}\n\n${usage()}`)
    return 2
  }
  if (opts.help) {
    console.log(usage())
    return 0
  }

  const runStartedAt = Date.now()
  const outDir = resolve(opts.out ?? join(REPO_ROOT, '.verify', 'dsh-02-subagent-acceptance', stamp()))
  if (exists(outDir)) {
    const entries = readdirSync(outDir)
    if (entries.length > 0) {
      if (!opts.force) {
        console.error(`[dsh-02] evidence directory is not empty: ${outDir} (pass --force to replace it)`)
        return 2
      }
      rmSync(outDir, { recursive: true, force: true })
    }
  }
  mkdirSync(outDir, { recursive: true })
  const transcriptPath = join(outDir, 'acp-transcript.jsonl')
  const eventsPath = join(outDir, 'acp-events.jsonl')
  const stderrPath = join(outDir, 'dsh-stderr.log')
  writeFileSync(transcriptPath, '')
  writeFileSync(eventsPath, '')
  writeFileSync(stderrPath, '')

  const summary = {
    schema: 'tk-money.dsh-02.acceptance.v1',
    script: `scripts/${SCRIPT}`,
    command: process.argv.slice(2),
    startedAt: new Date(runStartedAt).toISOString(),
    finishedAt: null,
    durationMs: null,
    verdict: 'blocked',
    at02Verdict: null,
    extendedVerdict: null,
    exitCode: 2,
    environment: {
      platform: process.platform,
      arch: process.arch,
      osRelease: osRelease(),
      node: process.version,
      repoRoot: REPO_ROOT,
      outDir
    },
    dsh: null,
    isolation: null,
    initialize: null,
    sessionNew: null,
    model: null,
    prompts: {},
    acp: null,
    usage: null,
    sessions: null,
    sessionClose: null,
    stopRun: null,
    process: null,
    cleanup: null,
    checks: [],
    errors: []
  }
  const checks = summary.checks
  const check = (id, passed, detail, extra = {}) => {
    const entry = { id, status: passed ? 'pass' : 'fail', detail, ...extra }
    checks.push(entry)
    console.log(`[check] ${passed ? 'PASS' : 'FAIL'} ${id} — ${detail}`)
    return passed
  }
  const skip = (id, detail) => {
    checks.push({ id, status: 'skipped', detail })
    console.log(`[check] SKIP ${id} — ${detail}`)
  }

  let tempRoot = null
  let home = null
  let agentsHome = null
  let cwd = null
  let child = null
  let client = null
  let exitPromise = null
  let finalized = false
  let updatesAll = []
  let currentPhase = 'setup'
  const phaseEvents = () => updatesAll
  let cancelSentAt = null
  let cancelTriggerName = null
  let cancelTriggerCount = 0
  let credentialsSourcePath = null
  let credentialsSourceLabel = null
  let credentialsCopied = false
  let workspaceBefore = []
  // ADE MCP state (null/identity unless --ade-mcp-url + --ade-mcp-token-file);
  // declared out here because writeSummary and the finally block scrub with it.
  let adeMcp = null
  let scrubText = (s) => s

  const writeSummary = () => {
    if (finalized) return
    finalized = true
    summary.finishedAt = new Date().toISOString()
    summary.durationMs = Date.now() - runStartedAt
    try {
      writeFileSync(join(outDir, 'summary.json'), scrubText(JSON.stringify(summary, null, 2)) + '\n')
    } catch (error) {
      console.error(`[dsh-02] failed to write summary.json: ${error.message}`)
    }
    console.log(`\n[dsh-02] verdict=${summary.verdict} at02=${summary.at02Verdict ?? 'n/a'} extended=${summary.extendedVerdict ?? 'n/a'} exitCode=${summary.exitCode}`)
    console.log(`[dsh-02] evidence: ${outDir}`)
    console.log(`[dsh-02] checks: ${checks.filter((c) => c.status === 'pass').length} pass, ${checks.filter((c) => c.status === 'fail').length} fail, ${checks.filter((c) => c.status === 'skipped').length} skipped`)
  }

  const killTree = () => {
    if (!child?.pid) return
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      } else {
        child.kill('SIGKILL')
      }
    } catch {}
  }

  try {
    // ADE MCP (RG-05): read the short-lived bearer token from its file (never
    // argv, never evidence) and scrub it from every evidence write below.
    // Everything ADE-related stays skipped unless both --ade-mcp-url and
    // --ade-mcp-token-file were given.
    if (opts.adeMcpUrl) {
      const token = readFileSync(opts.adeMcpTokenFile, 'utf8').trim()
      if (!token) throw new Error(`--ade-mcp-token-file is empty: ${opts.adeMcpTokenFile}`)
      adeMcp = { token, declaration: buildAdeMcpDeclaration({ url: opts.adeMcpUrl, token }) }
      const evidenceSecrets = [adeMcp.token]
      scrubText = (text) => redactSecrets(text, evidenceSecrets, '<ade-token-redacted>')
    }
    if (adeMcp) {
      summary.adeMcp = {
        requested: true,
        serverName: adeMcp.declaration.name,
        url: redactAdeMcpUrl(adeMcp.declaration.url),
        mountedInSessionNew: false,
        transportCallerIdentity: 'shared',
        attributionScope: 'root/tree',
        toolListProbe: null,
        toolPrompt: null,
        attribution: null,
        note:
          'The ADE MCP declaration and its bearer credential are issued once for session/new and inherited by the whole native subagent tree; every tools/call arrives with the same session-bound token. The transport cannot tell root and subagent callers apart, so per-caller attribution comes only from the persisted native session logs and the boundary is recorded as root/tree shared — never as fabricated independent callers.'
      }
    }

    tempRoot = mkdtempSync(join(tmpdir(), 'dsh-02-acceptance-'))
    home = join(tempRoot, 'home')
    agentsHome = join(tempRoot, 'agents')
    mkdirSync(home, { recursive: true })
    mkdirSync(agentsHome, { recursive: true })
    if (opts.cwd) {
      cwd = resolve(opts.cwd)
      if (!exists(cwd) || !statSync(cwd).isDirectory()) throw new Error(`--cwd is not an existing directory: ${cwd}`)
    } else {
      cwd = join(tempRoot, 'workspace')
      mkdirSync(cwd, { recursive: true })
    }

    credentialsSourcePath = opts.noCredentials ? null : (opts.credentialsFrom ? resolve(opts.credentialsFrom) : defaultCredentialSource())
    if (credentialsSourcePath) {
      if (!exists(credentialsSourcePath)) throw new Error(`credential store not found: ${credentialsSourcePath}`)
      copyFileSync(credentialsSourcePath, join(home, '.credentials.yaml'))
      credentialsCopied = true
      credentialsSourceLabel = credentialsSourcePath.startsWith(homedir())
        ? join('~', relative(homedir(), credentialsSourcePath)).split('\\').join('/')
        : basename(credentialsSourcePath)
    }
    summary.isolation = {
      tempRoot,
      dshHome: home,
      dshAgentsHome: agentsHome,
      cwd,
      cwdIsTemp: pathIsInside(tempRoot, cwd),
      credentialsCopied,
      credentialsSource: credentialsSourceLabel,
      dshEnvInherited: false,
      note: 'DSH_HOME and DSH_AGENTS_HOME are fresh temp dirs; all inherited DSH_* env vars are removed. Credential values are never read or printed by this script.'
    }

    const launch = buildLaunch(opts)
    const env = buildChildEnv(home, agentsHome)
    const version = probeDshVersion(launch, env)
    summary.dsh = {
      version,
      launchMode: launch.mode,
      launchLabel: launch.label,
      executable: launch.executable,
      cliScript: launch.cliScript,
      cmd: launch.cmd,
      profile: 'acp',
      argv: launch.mode === 'desktop'
        ? ['--expose-internals', launch.cliScript, '--profile', 'acp']
        : ['/d', '/s', '/c', `""${launch.cmd}" --profile acp"`]
    }
    summary.environment.workspaceBefore = listWorkspace(cwd)
    workspaceBefore = summary.environment.workspaceBefore
    console.log(`[dsh-02] DSH ${version} (${launch.mode}) — isolated DSH_HOME=${home}`)

    const spec = spawnSpec(launch, ['--profile', 'acp'])
    child = spawn(spec.command, spec.args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: spec.verbatim
    })
    exitPromise = new Promise((resolveExit) => {
      child.once('exit', (code, signal) => resolveExit({ code, signal, at: Date.now() }))
      child.once('error', (error) => resolveExit({ code: null, signal: null, at: Date.now(), error: error.message }))
    })
    child.stdin.on('error', () => {})
    child.stderr.on('data', (chunk) => appendFileSync(stderrPath, scrubText(chunk.toString())))
    summary.dsh.pid = child.pid ?? null

    client = new AcpClient({
      child,
      transcriptPath,
      eventsPath,
      scrubText,
      onUpdate: (update, at) => {
        const record = { t: at, phase: currentPhase, update }
        updatesAll.push(record)
        if (currentPhase === 'cancel' && cancelSentAt === null) {
          if (update?.sessionUpdate === 'tool_call_update' && update.status === 'completed') {
            const text = Array.isArray(update.content)
              ? update.content.map((c) => c?.content?.text ?? c?.text ?? '').join('\n')
              : ''
            const m = /^\s*started subagent\s+(\S+)/i.exec(text)
            if (m) {
              cancelTriggerCount++
              cancelTriggerName = m[1]
              if (cancelTriggerCount >= 2) {
                cancelSentAt = Date.now()
                client.notify('session/cancel', { sessionId: summary.sessionNew?.sessionId })
                console.log(`[dsh-02] session/cancel sent at +${cancelSentAt - runStartedAt}ms after seeing ${cancelTriggerCount} subagent starts (last=${m[1]})`)
              }
            }
          }
        }
      }
    })
    // --- initialize ---------------------------------------------------------
    const init = await client.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false
      },
      clientInfo: { name: 'tk-money-dsh-02-acceptance', version: '1' }
    }, 60_000)
    summary.initialize = init
    check(
      'initialize.protocol_and_capabilities',
      init?.protocolVersion === 1 && typeof init?.agentInfo?.name === 'string' &&
        init?.agentCapabilities?.sessionCapabilities?.close !== undefined,
      `protocolVersion=${init?.protocolVersion} agent=${init?.agentInfo?.name}/${init?.agentInfo?.version} sessionCapabilities=${compact(Object.keys(init?.agentCapabilities?.sessionCapabilities ?? {}))}`
    )

    // --- session/new --------------------------------------------------------
    currentPhase = 'session-new'
    const mcpServers = adeMcpServersForRequest(adeMcp)
    const sessionNew = await client.request('session/new', { cwd, mcpServers }, 120_000)
    const sessionId = sessionNew?.sessionId
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('session/new did not return a sessionId')
    const sessionIdShown = sessionId
    summary.sessionNew = {
      sessionId: sessionIdShown,
      cwd,
      mcpServers: mcpServers.map(redactMcpServerForEvidence),
      configOptions: describeConfigOptions(sessionNew.configOptions)
    }
    if (adeMcp) summary.adeMcp.mountedInSessionNew = true
    let configOptions = sessionNew.configOptions ?? []
    check(
      'session.new',
      typeof sessionId === 'string' && Array.isArray(configOptions) && configOptions.some((o) => o.id === 'model'),
      `sessionId=${sessionId} configOptions=[${configOptions.map((o) => `${o.id}:${o.currentValue}`).join(', ')}]`
    )
    if (adeMcp) {
      check(
        'ade.mcp_declared_at_session_new',
        summary.adeMcp.mountedInSessionNew === true,
        `mcpServers=[{ type=http, name=${adeMcp.declaration.name}, url=${summary.adeMcp.url} }] accepted by session/new; DSH fails session/new outright when a declared MCP server cannot start`
      )
      const probe = await probeAdeMcpToolList(adeMcp.declaration.url, adeMcp.token)
      summary.adeMcp.toolListProbe = probe
      check(
        'ade.mcp_tool_list',
        probe.ok === true,
        `status=${probe.status} tools=[${probe.toolNames.join(', ')}] error=${probe.error ?? 'none'}`
      )
    }

    // --- model selection ----------------------------------------------------
    const modelOption = configOptions.find((o) => o.id === 'model') ?? null
    const listedModels = flattenModelOptions(modelOption)
    let chosenModelValue = modelOption?.currentValue ?? null
    let modelSelectionReason = null
    if (opts.model === 'default') {
      modelSelectionReason = 'kept session default (--model default)'
    } else if (opts.model === 'auto') {
      const preferred = ['["deepseek-account","deepseek-flash"]', '["deepseek-account","deepseek-v4-pro"]']
      const hit = preferred.find((v) => listedModels.some((m) => m.value === v))
      if (hit && hit !== modelOption?.currentValue) chosenModelValue = hit
      modelSelectionReason = hit ? 'auto selected a logged-in DeepSeek account route' : 'no preferred account route listed; kept session default'
    } else if (opts.model.startsWith('[')) {
      const parsed = JSON.parse(opts.model)
      if (!Array.isArray(parsed) || parsed.length !== 2 || parsed.some((x) => typeof x !== 'string')) {
        throw new Error('--model JSON tuple must be ["provider","model"]')
      }
      chosenModelValue = JSON.stringify(parsed)
      modelSelectionReason = 'explicit tuple'
    } else {
      const slash = opts.model.indexOf('/')
      if (slash <= 0 || slash === opts.model.length - 1) {
        throw new Error(`--model must be auto|default|provider/model|["provider","model"], got ${opts.model}`)
      }
      chosenModelValue = JSON.stringify([opts.model.slice(0, slash), opts.model.slice(slash + 1)])
      modelSelectionReason = 'explicit provider/model'
    }
    if (chosenModelValue && listedModels.length > 0 && !listedModels.some((m) => m.value === chosenModelValue)) {
      throw new Error(`model ${chosenModelValue} is not offered by this session. Available: ${listedModels.map((m) => `${m.group}/${m.label}`).join(', ')}`)
    }
    let modelSet = false
    if (modelOption && chosenModelValue && chosenModelValue !== modelOption.currentValue) {
      const setResult = await client.request('session/set_config_option', {
        sessionId,
        configId: modelOption.id ?? 'model',
        value: chosenModelValue
      }, 30_000)
      configOptions = setResult?.configOptions ?? configOptions
      modelSet = true
    }
    let effortValue = null
    if (opts.effort) {
      const effortOption = configOptions.find((o) => o.id === 'reasoning_effort') ?? null
      const offered = flattenModelOptions(effortOption)
      if (!effortOption || !offered.some((o) => o.value === opts.effort)) {
        throw new Error(`reasoning_effort ${opts.effort} is not offered (${offered.map((o) => o.value).join(', ')})`)
      }
      await client.request('session/set_config_option', {
        sessionId,
        configId: effortOption.id,
        value: opts.effort
      }, 30_000)
      effortValue = opts.effort
    }
    const activeModelOption = configOptions.find((o) => o.id === 'model') ?? null
    summary.model = {
      optionId: modelOption?.id ?? null,
      requested: opts.model,
      reason: modelSelectionReason,
      selectedValue: activeModelOption?.currentValue ?? chosenModelValue,
      selectedLabel: listedModels.find((m) => m.value === (activeModelOption?.currentValue ?? chosenModelValue))?.label ?? null,
      setConfigOptionCall: modelSet,
      available: listedModels.map((m) => `${m.group}/${m.label}`),
      reasoningEffort: effortValue ?? configOptions.find((o) => o.id === 'reasoning_effort')?.currentValue ?? null
    }
    check(
      'model.selected',
      activeModelOption !== null && typeof activeModelOption?.currentValue === 'string',
      `selected=${summary.model.selectedValue} label=${summary.model.selectedLabel ?? '?'} source=${modelSelectionReason}`
    )

    // --- main prompt --------------------------------------------------------
    const mainNonceAlpha = `ALPHA-${randomBytes(4).toString('hex').toUpperCase()}`
    const mainNonceBeta = `BETA-${randomBytes(4).toString('hex').toUpperCase()}`
    const mainAlphaExpected = '405'
    const mainBetaExpected = '437'
    const mainPrompt = [
      '这是一个只读的 DSH-02 真实验收任务。请严格按以下要求执行：',
      '',
      '1. 你必须使用原生 `subagent` 工具（不是 `subagent_fork`，也不要用其他方式代替），在同一条 assistant 消息中同时发起两个独立的子 Agent 委派。用 `name` 参数分别命名为 `alpha` 和 `beta`；每个委派的 `description` 用 3–5 个词，`prompt` 里写清楚其任务。不要等 alpha 返回再启动 beta。',
      '2. 两个子任务都只做纯文字推理，不调用任何工具（包括文件、Shell、网络、搜索），不得读写文件、不得执行命令、不得访问外部网站：',
      `   - alpha 的任务：“请只做这个计算：137 + 268 = ?。不要调用任何工具。你的最终回答必须恰好是这一行：${mainNonceAlpha}:<计算结果>”`,
      `   - beta 的任务：“请只做这个计算：19 × 23 = ?。不要调用任何工具。你的最终回答必须恰好是这一行：${mainNonceBeta}:<计算结果>”`,
      '3. 不要调用除这两个 `subagent` 之外的其他工具。启动后必须等待并收集两个子 Agent 都返回的结果。',
      '4. 收到两个子 Agent 的返回结果后，给出最终答复：按顺序分两行，原样列出两条完整标记（包括 ALPHA- 和 BETA- 前缀与计算结果）。不要省略标记，也不要用自己计算的结果代替子 Agent 的返回。'
    ].join('\n')
    writeFileSync(join(outDir, 'main-prompt.txt'), mainPrompt + '\n')
    currentPhase = 'main'
    const mainStartedAt = Date.now()
    let mainResult = null
    let mainError = null
    try {
      mainResult = await client.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: mainPrompt }]
      }, opts.promptTimeoutMs)
    } catch (error) {
      mainError = error
      summary.errors.push({ phase: 'main-prompt', message: error.message })
    }
    const mainResultAt = Date.now()
    currentPhase = 'after-main'
    summary.prompts.main = {
      textFile: 'main-prompt.txt',
      markers: { alpha: mainNonceAlpha, beta: mainNonceBeta, alphaExpected: mainAlphaExpected, betaExpected: mainBetaExpected },
      startedAt: new Date(mainStartedAt).toISOString(),
      resolvedAt: new Date(mainResultAt).toISOString(),
      durationMs: mainResultAt - mainStartedAt,
      response: mainResult,
      responseKeys: mainResult && typeof mainResult === 'object' ? Object.keys(mainResult) : [],
      hasUsageField: !!mainResult && Object.prototype.hasOwnProperty.call(mainResult, 'usage'),
      stopReason: mainResult?.stopReason ?? null,
      error: mainError ? mainError.message : null
    }
    if (mainError) throw mainError
    await sleep(250)

    const mainSnapshot = collectSessionLogs(home)
    const mainSnapshotIds = new Set(mainSnapshot.map((l) => l.header.id))
    const rootLogAfterMain = mainSnapshot.find((l) => l.header.id === sessionId)
    if (!rootLogAfterMain) throw new Error('root session log was not found under the isolated DSH_HOME after the main prompt')
    const rootMainEv = summarizeSession(rootLogAfterMain)
    const mainChildrenLogs = mainSnapshot.filter((l) => l.header.parentSession === sessionId)
    const mainChildrenEv = mainChildrenLogs.map((l) => summarizeSession(l))
    const mainDigest = updateDigest(phaseEvents().filter((r) => r.phase === 'main'))
    const mainToolCalls = mainDigest.tools.filter((t) => t.title === 'subagent')
    const mainCompletedToolCalls = mainToolCalls.filter((t) => t.status === 'completed')
    const mainStartedNames = mainCompletedToolCalls.map((t) => t.startedName).filter(Boolean)
    const mainRootFinal = rootMainEv.assistantMessages.at(-1) ?? null
    const mainRootText = mainRootFinal?.text ?? ''
    const mainTurnEnd = rootMainEv.turns.at(-1)?.endTime ?? null
    const mainChildLastEnd = Math.max(0, ...mainChildrenEv.flatMap((c) => c.turns.map((t) => t.endTime ?? 0)))
    const mainRootFinalTime = mainRootFinal?.time ?? 0
    const mainShared = rootMainEv.subagentSettled
    const mainCatalog = rootMainEv.subagentCatalog
    const mainChildTurnIntervals = mainChildrenEv.map((c) => c.turns.filter((t) => t.startTime != null && t.endTime != null).map((t) => [t.startTime, t.endTime]))
    let overlapMs = 0
    for (let i = 0; i < mainChildTurnIntervals.length; i++) {
      for (let j = i + 1; j < mainChildTurnIntervals.length; j++) {
        for (const [sa, ea] of mainChildTurnIntervals[i]) {
          for (const [sb, eb] of mainChildTurnIntervals[j]) {
            overlapMs = Math.max(overlapMs, Math.min(ea, eb) - Math.max(sa, sb))
          }
        }
      }
    }
    const mainChildExpected = [
      { marker: mainNonceAlpha, expected: mainAlphaExpected, name: 'alpha' },
      { marker: mainNonceBeta, expected: mainBetaExpected, name: 'beta' }
    ].map((m) => {
      const child = mainChildrenEv.find((c) => c.assistantMessages.some((a) => containsMarkerResult(a.text, m.marker, m.expected)))
      return {
        ...m,
        childId: child?.header.id ?? null,
        childText: child?.assistantMessages.at(-1)?.text ?? null
      }
    })
    const workspaceAfterMain = listWorkspace(cwd)
    const mainRootTools = rootMainEv.toolCalls
    const mainChildTools = mainChildrenEv.flatMap((c) => c.toolCalls)
    const workspaceUnchanged = !workspaceChanged(workspaceBefore, workspaceAfterMain)
    const onlySubagentTools =
      mainRootTools.length >= 2 && mainRootTools.every((t) => t.name === 'subagent') && mainChildTools.length === 0
    const mainRootObservedModels = [...new Set(rootMainEv.assistantMessages.map((m) => m.source && `${m.source.provider}/${m.source.model}`).filter(Boolean))]

    summary.sessions = {
      rootSessionId: sessionId,
      main: {
        snapshotAt: new Date().toISOString(),
        root: rootMainEv,
        children: mainChildrenEv.map((c) => ({ ...c, rawLog: null })),
        rootToolCalls: mainRootTools.map((t) => ({ time: t.time, name: t.name, arguments: t.arguments, result: t.result })),
        rootSubagentCatalog: mainCatalog,
        rootSubagentSettled: mainShared,
        childTurnIntervals: mainChildTurnIntervals,
        overlapMs,
        rootTurnEnd: mainTurnEnd,
        rootFinalAssistantTime: mainRootFinalTime,
        childLastEndTime: mainChildLastEnd
      },
      mainChildIds: mainChildrenLogs.map((l) => l.header.id),
      cancelChildIds: []
    }
    const treeUsageTotals = { ...rootMainEv.usageTotals }
    for (const child of mainChildrenEv) {
      for (const [key, value] of Object.entries(child.usageTotals)) {
        treeUsageTotals[key] = (treeUsageTotals[key] ?? 0) + value
      }
    }
    summary.usage = {
      acpPromptResponseKeys: summary.prompts.main.responseKeys,
      acpPromptResponseHasUsageField: summary.prompts.main.hasUsageField,
      acpUsageUpdateCountMain: mainDigest.usageUpdates.length,
      acpUsageUpdateShape: mainDigest.usageUpdates[0] ?? null,
      acpUsageUpdateUsedSequence: mainDigest.usageUpdates.map((u) => u.used),
      acpUsageUpdateSize: [...new Set(mainDigest.usageUpdates.map((u) => u.size))],
      rootAssistantMessageCountMain: rootMainEv.assistantMessages.length,
      rootAssistantTotalTokensSequence: rootMainEv.assistantMessages.map((a) => a.usage?.totalTokens ?? null),
      childAssistantMessageCountMain: mainChildrenEv.reduce((n, c) => n + c.assistantMessages.length, 0),
      rootUsageTotalsMain: rootMainEv.usageTotals,
      childUsageTotalsMain: mainChildrenEv.map((c) => ({ childId: c.header.id, usageTotals: c.usageTotals })),
      treeUsageTotalsMainReconstructedFromLogs: treeUsageTotals,
      treeUsageTotalsNote: 'Raw sum of per-assistant usage fields across root + main children from persisted logs; not exposed by ACP and not a claim about billing semantics.',
      conclusion: null
    }

    const usageMatchesRoot =
      mainDigest.usageUpdates.length === rootMainEv.assistantMessages.length &&
      sameStringArrays(
        mainDigest.usageUpdates.map((u) => String(u.used)),
        rootMainEv.assistantMessages.map((a) => String(a.usage?.totalTokens ?? null))
      )
    const usageRootOnly =
      !summary.prompts.main.hasUsageField &&
      usageMatchesRoot &&
      summary.usage.childAssistantMessageCountMain > 0 &&
      mainDigest.usageUpdates.length < rootMainEv.assistantMessages.length + summary.usage.childAssistantMessageCountMain
    summary.usage.conclusion = usageRootOnly
      ? 'ACP session/prompt returned only stopReason (no usage field). session/update usage_update carried only root-session context occupancy {used,size}; its used sequence equals the root assistant messages totalTokens. Child assistant usage exists only in persisted session logs, so ACP usage does NOT cover the whole subagent tree.'
      : 'Usage shape did not match the expected root-context-only pattern; see raw values and transcript.'

    check('main.stop_reason_end_turn', mainResult?.stopReason === 'end_turn', `stopReason=${mainResult?.stopReason} durationMs=${summary.prompts.main.durationMs}`)
    check(
      'subagent.acp_two_completed_calls',
      mainCompletedToolCalls.length >= 2 && new Set(mainStartedNames).size >= 2,
      `ACP subagent calls completed=${mainCompletedToolCalls.length} startedNames=${compact(mainStartedNames)} args=${compact(mainCompletedToolCalls.map((t) => ({ name: t.rawInput?.name, description: t.rawInput?.description })))}`
    )
    check(
      'subagent.real_child_sessions',
      mainChildrenEv.length >= 2 &&
        mainChildrenEv.every((c) => c.header.origin === 'subagent' && c.header.parentSession === sessionId && c.header.delegationDepth === 1) &&
        mainChildrenEv.every((c) => mainCatalog.some((cat) => cat.childId === c.header.id)),
      `children=${mainChildrenEv.length} ids=${compact(mainChildrenEv.map((c) => c.header.id))} catalog=${compact(mainCatalog.map((c) => ({ name: c.name, childId: c.childId })))}`
    )
    check(
      'subagent.concurrent_execution',
      overlapMs > 0,
      `child turn overlapMs=${overlapMs}; intervals=${compact(mainChildTurnIntervals)} childCreatedAt=${compact(mainChildrenEv.map((c) => c.header.createdAt))}`
    )
    check(
      'subagent.distinct_child_results',
      mainChildExpected.every((m) => m.childId !== null) && new Set(mainChildExpected.map((m) => m.childId)).size === 2,
      mainChildExpected.map((m) => `${m.name}: child=${m.childId} text=${compact(m.childText, 120)}`).join(' | ')
    )
    check(
      'root.received_child_results',
      mainShared.length >= 2 &&
        mainChildExpected.every((m) => mainShared.some((s) => s.senderSessionId === m.childId && s.text.includes(m.marker) && s.text.includes(m.expected))),
      `subagent-settled notices=${mainShared.length} senders=${compact([...new Set(mainShared.map((s) => s.senderSessionId))])}`
    )
    check(
      'root.final_answer_has_both_results',
      containsMarkerResult(mainRootText, mainNonceAlpha, mainAlphaExpected) &&
        containsMarkerResult(mainRootText, mainNonceBeta, mainBetaExpected),
      `finalText=${compact(mainRootText, 300)}`
    )
    check(
      'root.waited_for_children',
      mainTurnEnd !== null && mainTurnEnd > mainChildLastEnd && mainRootFinalTime > mainChildLastEnd && mainResultAt >= mainChildLastEnd,
      `rootTurnEnd=${mainTurnEnd} rootFinalAssistant=${mainRootFinalTime} childLastEnd=${mainChildLastEnd} promptResolvedAt=${mainResultAt} (delta rootTurnEnd-childLastEnd=${mainTurnEnd - mainChildLastEnd}ms)`
    )
    check(
      'hygiene.only_subagent_tools_and_no_workspace_change',
      onlySubagentTools && workspaceUnchanged && client.permissionRequests.length === 0,
      `rootTools=${compact(mainRootTools.map((t) => t.name))} childTools=${compact(mainChildTools.map((t) => t.name))} workspaceChanged=${workspaceChanged(workspaceBefore, workspaceAfterMain)} permissionRequests=${client.permissionRequests.length}`
    )
    check('usage.acp_is_root_context_only', usageRootOnly, `promptHasUsageField=${summary.prompts.main.hasUsageField} usageUpdates=${mainDigest.usageUpdates.length} rootAssistants=${rootMainEv.assistantMessages.length} childAssistants=${summary.usage.childAssistantMessageCountMain} used=${compact(summary.usage.acpUsageUpdateUsedSequence)} rootTotalTokens=${compact(summary.usage.rootAssistantTotalTokensSequence)}`)
    check(
      'model.observed_in_root_turn',
      mainRootObservedModels.length > 0,
      `modelSelections=${compact(rootMainEv.modelSelections.map((m) => `${m.provider}/${m.model}`))} assistantSources=${compact(mainRootObservedModels)}`
    )
    check(
      'isolation.no_credentials_file_in_evidence',
      !exists(join(outDir, '.credentials.yaml')) && !exists(join(outDir, 'credentials.yaml')),
      `credentialsCopiedToTempHome=${credentialsCopied} sourceLabel=${credentialsSourceLabel ?? 'none'} outDir=${outDir}`
    )
    check(
      'sessions.persisted_under_temp_home',
      mainSnapshot.every((l) => pathIsInside(home, l.file)) && mainSnapshot.length >= 3,
      `sessionLogsInTempHome=${mainSnapshot.length} root=${sessionId}`
    )

    // --- cancellation scenario ---------------------------------------------
    let afterCancelSnapshot = mainSnapshot
    let cancelChildrenEv = []
    let cancelDigest = null
    let cancelQuiet = null
    if (opts.skipCancel) {
      skip('cancel.scenario', '--skip-cancel was passed; cancellation is unverified in this run')
    } else {
      const cancelNonceAlpha = `CANCEL-A-${randomBytes(4).toString('hex').toUpperCase()}`
      const cancelNonceBeta = `CANCEL-B-${randomBytes(4).toString('hex').toUpperCase()}`
      const cancelPrompt = [
        '这是一个只读的 DSH-02 取消验收回合。请再次使用原生 `subagent` 工具，在同一个 assistant 消息里同时发起两个独立子 Agent 委派，`name` 分别设为 `cancel-a` 和 `cancel-b`。不要调用其他工具。',
        `每个子 Agent 都不得调用任何工具、不得读写文件或访问网络；让它们各自用中文写一篇尽可能长的说明文（至少 3000 字，分成 20 个编号小节，慢慢展开），主题分别是“数据库索引的原理”和“操作系统页缓存的原理”。它们的最终回答最后一行分别包含标记 ${cancelNonceAlpha} 和 ${cancelNonceBeta}。你必须等待并收集两个子 Agent 的返回结果，然后把两个标记列在最终答复中。`
      ].join('\n')
      writeFileSync(join(outDir, 'cancel-prompt.txt'), cancelPrompt + '\n')
      cancelSentAt = null
      cancelTriggerName = null
      cancelTriggerCount = 0
      currentPhase = 'cancel'
      const cancelStartedAt = Date.now()
      let cancelResult = null
      let cancelError = null
      try {
        cancelResult = await client.request('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: cancelPrompt }]
        }, opts.cancelTimeoutMs)
      } catch (error) {
        cancelError = error
        summary.errors.push({ phase: 'cancel-prompt', message: error.message })
      }
      const cancelResultAt = Date.now()
      currentPhase = 'after-cancel'
      summary.prompts.cancel = {
        textFile: 'cancel-prompt.txt',
        markers: { alpha: cancelNonceAlpha, beta: cancelNonceBeta },
        startedAt: new Date(cancelStartedAt).toISOString(),
        cancelSentAt: cancelSentAt === null ? null : new Date(cancelSentAt).toISOString(),
        resolvedAt: new Date(cancelResultAt).toISOString(),
        durationMs: cancelResultAt - cancelStartedAt,
        cancelToSettleMs: cancelSentAt === null ? null : cancelResultAt - cancelSentAt,
        stopReason: cancelResult?.stopReason ?? null,
        response: cancelResult,
        triggerStartedNames: cancelTriggerCount,
        lastTriggerName: cancelTriggerName,
        error: cancelError ? cancelError.message : null
      }
      cancelDigest = updateDigest(phaseEvents().filter((r) => r.phase === 'cancel'))
      // Wait for late completion notices to be persisted before the quiet window.
      await sleep(opts.quietMs)
      const quiet1 = collectSessionLogs(home)
      const quiet1Fp = snapshotFingerprint(quiet1)
      await sleep(opts.settleWindowMs)
      const quiet2 = collectSessionLogs(home)
      const quiet2Fp = snapshotFingerprint(quiet2)
      afterCancelSnapshot = quiet2
      const quietIds = new Set(quiet2.map((l) => l.header.id))
      cancelQuiet = {
        firstAfterMs: opts.quietMs,
        secondAfterMs: opts.quietMs + opts.settleWindowMs,
        stable: quiet1Fp === quiet2Fp,
        sessionCount: quiet2.length,
        newSessionAfterFirstSnapshot: quiet2.filter((l) => !quiet1.some((q) => q.header.id === l.header.id)).map((l) => l.header.id),
        quiet1Fingerprint: quiet1Fp,
        quiet2Fingerprint: quiet2Fp
      }

      let rootAfterCancel = quiet2.find((l) => l.header.id === sessionId)
      if (rootAfterCancel) {
        const rootCancelEv = summarizeSession(rootAfterCancel)
        const newChildLogs = quiet2.filter((l) => !mainSnapshotIds.has(l.header.id) && l.header.parentSession === sessionId)
        cancelChildrenEv = newChildLogs.map((l) => summarizeSession(l))
        summary.sessions.cancelChildIds = newChildLogs.map((l) => l.header.id)
        const rootLastTurn = rootCancelEv.turns.at(-1) ?? null
        const rootsTurnStartAfterCancel = rootAfterCancel.events.filter((e) => e.type === 'turn/start' && e.time > (cancelSentAt ?? Infinity)).length
        const rootAssistantAfterCancel = rootAfterCancel.events.filter((e) => e.type === 'assistant/message' && e.time > (cancelSentAt ?? Infinity)).length
        const cancelChildStopped = cancelChildrenEv.every((c) => {
          const ends = c.turns.filter((t) => t.endTime != null)
          const allClosed = c.turns.every((t) => t.startTime != null && t.endTime != null)
          return allClosed && ends.length > 0 && ends.every((t) => t.endReason && ['aborted', 'cancelled', 'interrupted'].includes(t.endReason?.kind))
        })
        const cancelNoticesAtQuiet = rootCancelEv.subagentSettled.filter((s) => summary.sessions.cancelChildIds.includes(s.senderSessionId))
        summary.sessions.cancel = {
          rootLastTurn,
          rootTurnStartsAfterCancel: rootsTurnStartAfterCancel,
          rootAssistantMessagesAfterCancel: rootAssistantAfterCancel,
          children: cancelChildrenEv,
          childrenAllTurnsClosedAtQuiet: cancelChildStopped,
          subagentSettledNoticesAtQuiet: cancelNoticesAtQuiet.length,
          cancelTriggerCount,
          cancelTriggerName,
          startedBeforeCancel: cancelChildrenEv.every((c) => c.turns.some((t) => t.startTime != null && cancelSentAt !== null && t.startTime <= cancelSentAt)),
          endedAfterCancel: cancelChildrenEv.every((c) => c.turns.some((t) => t.endTime != null && cancelSentAt !== null && t.endTime >= cancelSentAt)),
          quiet: cancelQuiet
        }
        check(
          'cancel.sent_after_two_child_starts',
          cancelSentAt !== null && cancelTriggerCount >= 2 && cancelChildrenEv.length >= 2,
          `cancelSentAt=${cancelSentAt} triggerCount=${cancelTriggerCount} cancelChildren=${cancelChildrenEv.length} ids=${compact(cancelChildrenEv.map((c) => c.header.id))}`
        )
        check(
          'cancel.prompt_settled_cancelled',
          cancelResult?.stopReason === 'cancelled' && cancelError === null,
          `stopReason=${cancelResult?.stopReason} cancelToSettleMs=${summary.prompts.cancel.cancelToSettleMs} ${cancelError ? `error=${cancelError.message}` : ''}`
        )
        check(
          'cancel.root_turn_aborted',
          rootLastTurn?.endReason && ['aborted', 'cancelled', 'interrupted'].includes(rootLastTurn.endReason?.kind),
          `lastRootTurn=${compact(rootLastTurn)} turnStartsAfterCancel=${rootsTurnStartAfterCancel} assistantsAfterCancel=${rootAssistantAfterCancel}`
        )
        check(
          'cancel.descendant_turns_stopped_by_cancel',
          cancelChildrenEv.length >= 2 && cancelChildStopped &&
            cancelChildrenEv.every((c) => c.turns.some((t) => t.endTime != null && cancelSentAt !== null && t.endTime >= cancelSentAt)),
          `at +${opts.quietMs + opts.settleWindowMs}ms after cancel: allTurnsClosed=${cancelChildStopped} noticesAtQuiet=${cancelNoticesAtQuiet.length} | ` +
            cancelChildrenEv.map((c) => `${c.header.id}: turns=${compact(c.turns.map((t) => ({ turn: t.turn, start: t.startTime, end: t.endTime, reason: t.endReason })), 160)}`).join(' | ')
        )
        check(
          'cancel.no_new_root_turn_or_answer_after_cancel',
          rootsTurnStartAfterCancel === 0 && rootAssistantAfterCancel === 0,
          `turnStartsAfterCancel=${rootsTurnStartAfterCancel} assistantMessagesAfterCancel=${rootAssistantAfterCancel}`
        )
        check(
          'cancel.quiet_window_stable',
          cancelQuiet.stable && cancelQuiet.newSessionAfterFirstSnapshot.length === 0,
          `first=${opts.quietMs}ms second=+${opts.settleWindowMs}ms stable=${cancelQuiet.stable} sessions=${cancelQuiet.sessionCount} newAfterFirst=${compact(cancelQuiet.newSessionAfterFirstSnapshot)}`
        )
      } else {
        check('cancel.root_session_log', false, 'root session log missing after cancel prompt')
      }
    }

    // --- ADE MCP tool prompt (RG-05, only with --ade-tool-prompt-file) ------
    if (adeMcp && opts.adeToolPromptFile) {
      const adePromptPath = resolve(opts.adeToolPromptFile)
      const adePrompt = readFileSync(adePromptPath, 'utf8')
      writeFileSync(join(outDir, 'ade-prompt.txt'), adePrompt)
      currentPhase = 'ade-tools'
      const adeStartedAt = Date.now()
      let adeResult = null
      let adeError = null
      try {
        adeResult = await client.request('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: adePrompt }]
        }, opts.promptTimeoutMs)
      } catch (error) {
        adeError = error
        summary.errors.push({ phase: 'ade-tool-prompt', message: error.message })
      }
      const adeResultAt = Date.now()
      currentPhase = 'after-ade-tools'
      const adeDigest = updateDigest(phaseEvents().filter((r) => r.phase === 'ade-tools'))
      summary.adeMcp.toolPrompt = {
        textFile: 'ade-prompt.txt',
        startedAt: new Date(adeStartedAt).toISOString(),
        resolvedAt: new Date(adeResultAt).toISOString(),
        durationMs: adeResultAt - adeStartedAt,
        stopReason: adeResult?.stopReason ?? null,
        response: adeResult,
        acpToolCalls: adeDigest.tools.map((t) => ({ title: t.title, status: t.status, startedName: t.startedName })),
        error: adeError ? adeError.message : null
      }
      await sleep(250)
    }
    summary.acp = {
      main: mainDigest,
      cancel: cancelDigest,
      phaseCounts: Object.fromEntries([...new Set(updatesAll.map((r) => r.phase))].map((p) => [p, updatesAll.filter((r) => r.phase === p).length])),
      permissionRequests: client.permissionRequests,
      unknownServerRequests: client.unknownServerRequests,
      nonJsonLines: client.nonJsonLines
    }
    summary.acp.main = { ...mainDigest, tools: mainDigest.tools.map((t) => ({ ...t, rawInput: t.rawInput })) }

    // --- session/close ------------------------------------------------------
    const closeStartedAt = Date.now()
    let closeResult = null
    let closeError = null
    try {
      closeResult = await client.request('session/close', { sessionId }, 60_000)
    } catch (error) {
      closeError = error
      summary.errors.push({ phase: 'session-close', message: error.message })
    }
    summary.sessionClose = {
      startedAt: new Date(closeStartedAt).toISOString(),
      startedAtMs: closeStartedAt,
      durationMs: Date.now() - closeStartedAt,
      response: closeResult,
      error: closeError ? closeError.message : null
    }
    check('close.session_close_response', closeError === null && closeResult !== null && typeof closeResult === 'object', `durationMs=${summary.sessionClose.durationMs} response=${compact(closeResult)} error=${closeError?.message ?? 'none'}`)

    let listAfterClose = null
    let listError = null
    try {
      listAfterClose = await client.request('session/list', { cwd }, 30_000)
    } catch (error) {
      listError = error
    }
    const listedSessions = Array.isArray(listAfterClose?.sessions) ? listAfterClose.sessions : []
    const listedIds = listedSessions.map((s) => s.sessionId)
    const childIdsAll = [...mainChildrenLogs.map((l) => l.header.id), ...cancelChildrenEv.map((c) => c.header.id)]
    summary.sessionClose.listAfterClose = { sessions: listedSessions, rootListed: listedIds.includes(sessionId), anyChildListed: childIdsAll.some((id) => listedIds.includes(id)), error: listError?.message ?? null }
    check(
      'close.closed_root_listed_and_subagents_excluded',
      listError === null && listedIds.includes(sessionId) && !childIdsAll.some((id) => listedIds.includes(id)),
      `listed=${compact(listedIds)} rootListed=${listedIds.includes(sessionId)} anyChildListed=${childIdsAll.some((id) => listedIds.includes(id))}`
    )

    // --- close stdin, verify process exit ----------------------------------
    child.stdin.end()
    const exitOutcome = await Promise.race([
      exitPromise,
      sleep(15_000).then(() => ({ code: null, signal: null, timedOut: true, at: Date.now() }))
    ])
    let killedForExit = false
    if (exitOutcome.timedOut) {
      killedForExit = true
      killTree()
      await Promise.race([exitPromise, sleep(3_000)])
    }
    const exitFinal = client.exitInfo ?? exitOutcome
    summary.process = {
      pid: child.pid ?? null,
      exit: exitFinal,
      killedForExit,
      childStillAlive: child.exitCode === null && child.signalCode === null
    }
    check(
      'close.process_exited_zero_after_stdin_eof',
      !exitOutcome.timedOut && !killedForExit && exitFinal?.code === 0 && exitFinal?.signal === null,
      `exit=${compact(exitFinal)} timedOut=${!!exitOutcome.timedOut} killed=${killedForExit}`
    )
    await sleep(200)

    // --- final on-disk session evidence / all turns closed -----------------
    const finalSnapshot = collectSessionLogs(home)
    const finalIds = new Set(finalSnapshot.map((l) => l.header.id))
    const missingIds = [...afterCancelSnapshot.map((l) => l.header.id)].filter((id) => !finalIds.has(id))
    const allTurnStarts = finalSnapshot.flatMap((l) => l.events.filter((e) => e.type === 'turn/start').map(() => l.header.id))
    const allTurnEnds = finalSnapshot.flatMap((l) => l.events.filter((e) => e.type === 'turn/end').map(() => l.header.id))
    const danglingSessions = finalSnapshot
      .map((l) => {
        const starts = l.events.filter((e) => e.type === 'turn/start').map((e) => e.data.turn)
        const ends = new Set(l.events.filter((e) => e.type === 'turn/end').map((e) => e.data.turn))
        return { id: l.header.id, dangling: starts.filter((t) => !ends.has(t)) }
      })
      .filter((x) => x.dangling.length > 0)
    const anyTorn = finalSnapshot.some((l) => l.torn)
    check(
      'sessions.all_turns_closed_in_final_logs',
      danglingSessions.length === 0 && !anyTorn && missingIds.length === 0,
      `sessions=${finalSnapshot.length} turnsStarted=${allTurnStarts.length} turnsEnded=${allTurnEnds.length} dangling=${compact(danglingSessions)} missing=${compact(missingIds)} torn=${anyTorn}`
    )
    // Did session/close release the cancel-prompt descendants that remained
    // open after session/cancel + the quiet window?
    const cancelChildIdSet = new Set(summary.sessions.cancelChildIds ?? [])
    const finalCancelChildrenEv = finalSnapshot.filter((l) => cancelChildIdSet.has(l.header.id)).map((l) => summarizeSession(l))
    const finalRootEv = summarizeSession(finalSnapshot.find((l) => l.header.id === sessionId) ?? { header: {}, events: [] })
    const finalCancelNotices = finalRootEv.subagentSettled.filter((s) => cancelChildIdSet.has(s.senderSessionId))
    const cancelChildrenReleasedByClose =
      cancelChildIdSet.size >= 2 &&
      finalCancelChildrenEv.length === cancelChildIdSet.size &&
      finalCancelChildrenEv.every((c) =>
        c.turns.length > 0 &&
        c.turns.every((t) => t.startTime != null && t.endTime != null &&
          t.endReason && ['aborted', 'cancelled', 'interrupted'].includes(t.endReason?.kind) &&
          t.endTime >= closeStartedAt)
      )
    const finalCancelChildEndTimes = finalCancelChildrenEv.flatMap((c) => c.turns.map((t) => t.endTime)).filter((t) => typeof t === 'number')
    const firstCancelChildEndAt = finalCancelChildEndTimes.length ? Math.min(...finalCancelChildEndTimes) : null
    summary.sessions.cancel.afterClose = {
      children: finalCancelChildrenEv.map((c) => ({
        childId: c.header.id,
        turns: c.turns,
        assistantMessageCount: c.assistantMessages.length,
        assistantMessageTimes: c.assistantMessages.map((m) => m.time)
      })),
      subagentSettledNotices: finalCancelNotices.length,
      allReleasedByClose: cancelChildrenReleasedByClose,
      firstChildTurnEndAt: firstCancelChildEndAt,
      closeStartedAt,
      firstChildEndAfterCloseMs: firstCancelChildEndAt === null ? null : firstCancelChildEndAt - closeStartedAt
    }
    if (summary.sessions.cancel) {
      check(
        'close.releases_open_cancel_children',
        cancelChildrenReleasedByClose,
        `cancel children ended only after session/close began: allReleasedByClose=${cancelChildrenReleasedByClose} noticesAtQuiet=${summary.sessions.cancel.subagentSettledNoticesAtQuiet} noticesAfterClose=${finalCancelNotices.length} firstChildTurnEndAt-closeStartedAt=${firstCancelChildEndAt === null ? 'null' : firstCancelChildEndAt - closeStartedAt}ms childEndTimes=${compact(finalCancelChildEndTimes)}`
      )
    }

    // --- REL-02 Stop Run case (business Stop Run = root abort + native session/close) ---
    const finalRootLog = finalSnapshot.find((l) => l.header.id === sessionId)
    const rootTurnStartsAfterClose =
      finalRootLog?.events.filter((e) => e.type === 'turn/start' && e.time > closeStartedAt).length ?? 0
    const rootAssistantAfterClose =
      finalRootLog?.events.filter((e) => e.type === 'assistant/message' && e.time > closeStartedAt).length ?? 0
    const stopRunCloseConfirmed =
      closeError === null && closeResult !== null && typeof closeResult === 'object'
    const stopRunOldRunNotRedispatched =
      rootTurnStartsAfterClose === 0 && rootAssistantAfterClose === 0
    summary.stopRun = {
      semantics: {
        stopMechanism: 'session_close',
        sessionCancelScope: 'root_turn_only',
        productionAllTreeStopAvailable: false,
        note: 'DSH 0.3.0-rc.3: session/cancel stops only the root turn; business Stop Run relies on native session/close confirmation to release descendants. capabilityPassport cancel.descendants stays unsupported until host verification exists; do not claim whole-tree stop from session/cancel alone.'
      },
      sessionId,
      closeRequestedAt: closeStartedAt,
      closeConfirmed: stopRunCloseConfirmed,
      descendantsReleasedByClose: cancelChildrenReleasedByClose,
      oldRunNotRedispatched: stopRunOldRunNotRedispatched,
      rootTurnStartsAfterClose,
      rootAssistantMessagesAfterClose: rootAssistantAfterClose,
      skippedBecause: opts.skipCancel
        ? 'cancel scenario skipped; no open descendant turns to release'
        : null
    }
    if (opts.skipCancel) {
      skip('stop_run.scenario', '--skip-cancel was passed; Stop Run descendant release is unverified in this run')
    } else {
      check(
        'stop_run.descendants_released_by_session_close',
        cancelChildrenReleasedByClose,
        `stopRun descendants released by session/close: allReleasedByClose=${cancelChildrenReleasedByClose} cancelChildren=${cancelChildIdSet.size} finalChildren=${finalCancelChildrenEv.length} closeResponse=${compact(closeResult)}`
      )
      check(
        'stop_run.old_run_not_redispatched',
        stopRunOldRunNotRedispatched,
        `turnStartsAfterClose=${rootTurnStartsAfterClose} assistantMessagesAfterClose=${rootAssistantAfterClose}`
      )
      check(
        'stop_run.close_confirmed',
        stopRunCloseConfirmed,
        `closeResponse=${compact(closeResult)} closeError=${closeError?.message ?? 'none'}`
      )
    }

    // --- RG-05 ADE tool-call attribution over the final session tree --------
    if (adeMcp) {
      const attributionSessions = finalSnapshot.map((log) => ({
        sessionId: log.header.id,
        origin: log.header.origin ?? 'root',
        toolCalls: summarizeSession(log).toolCalls.map((t) => ({ name: t.name, isError: t.result?.isError ?? null }))
      }))
      summary.adeMcp.attribution = collectAdeToolCallAttribution(attributionSessions)
      const attribution = summary.adeMcp.attribution
      check(
        'ade.call_attribution_recorded',
        attribution.unpinnedCallCount === 0,
        `adeCalls=${attribution.adeToolCallCount} pinnedSessions=${compact(attribution.bySession.map((s) => ({ id: s.sessionId, origin: s.origin, names: s.names })))} transportCallerIdentity=${attribution.transportCallerIdentity}(${attribution.scope}) conclusion=${compact(attribution.conclusion)}`
      )
      if (summary.adeMcp.toolPrompt) {
        const subagentSessions = attribution.bySession.filter((s) => s.origin === 'subagent')
        check(
          'ade.two_subagents_called_ade_tools',
          subagentSessions.length >= 2 && subagentSessions.filter((s) => s.callCount > s.errorCount).length >= 2,
          `subagentSessionsWithAdeCalls=${subagentSessions.length} ${compact(subagentSessions.map((s) => ({ id: s.sessionId, names: s.names, calls: s.callCount, errors: s.errorCount })))} (RG-05: two native subagents each directly called an ADE tool)`
        )
      }
    }

    // --- write raw + derived session evidence ------------------------------
    const sessionLogDir = join(outDir, 'session-logs')
    mkdirSync(sessionLogDir, { recursive: true })
    const sessionEvidence = []
    for (const log of finalSnapshot) {
      const id = log.header.id
      const rawOut = join(sessionLogDir, `${id}.jsonl`)
      const rawText = scrubText([log.header, ...log.events].map((e) => JSON.stringify(e)).join('\n') + '\n')
      writeFileSync(rawOut, rawText)
      const ev = summarizeSession(log)
      ev.rawLog = `session-logs/${id}.jsonl`
      ev.relativeSource = log.relativeFile
      sessionEvidence.push(ev)
    }
    writeFileSync(join(outDir, 'session-evidence.json'), scrubText(JSON.stringify({
      note: 'Derived from the isolated DSH_HOME session.v4.jsonl.zstd logs (concatenated zstd frames). Raw full JSONL is next to this file in session-logs/. System prompts and tool schemas are in the raw logs; no credentials are present.',
      sessions: sessionEvidence
    }, null, 2)) + '\n')
    summary.sessions.final = {
      count: finalSnapshot.length,
      ids: finalSnapshot.map((l) => l.header.id),
      evidenceFile: 'session-evidence.json',
      rawLogDir: 'session-logs/',
      roles: sessionEvidence.map((s) => ({
        id: s.header.id,
        parentSession: s.header.parentSession ?? null,
        origin: s.header.origin ?? 'root',
        delegationDepth: s.header.delegationDepth ?? null,
        eventCount: s.eventCount
      }))
    }
    summary.files = {
      summary: 'summary.json',
      acpTranscript: 'acp-transcript.jsonl',
      acpEvents: 'acp-events.jsonl',
      sessionEvidence: 'session-evidence.json',
      sessionLogs: 'session-logs/',
      dshStderr: 'dsh-stderr.log',
      mainPrompt: 'main-prompt.txt',
      cancelPrompt: summary.prompts.cancel ? 'cancel-prompt.txt' : null,
      ...(summary.adeMcp?.toolPrompt ? { adePrompt: 'ade-prompt.txt' } : {})
    }

    // --- cleanup & verdict --------------------------------------------------
    if (opts.keepTemp) {
      summary.cleanup = { kept: true, tempRoot, note: 'Temp home may contain a copied .credentials.yaml; do not commit or share.' }
    } else {
      try {
        rmSync(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
        summary.cleanup = { kept: false, tempRoot, removed: !exists(tempRoot) }
      } catch (error) {
        summary.cleanup = { kept: false, tempRoot, removed: false, error: error.message }
      }
    }
    check('cleanup.temp_root_removed', opts.keepTemp ? true : summary.cleanup.removed === true, opts.keepTemp ? 'kept by --keep-temp' : `tempRoot removed=${summary.cleanup.removed}`)

    const isExtendedCheck = (id) => /^(cancel\.|close\.|stop_run\.|cleanup\.)/.test(id)
    const failed = checks.filter((c) => c.status === 'fail')
    const failedCore = failed.filter((c) => !isExtendedCheck(c.id))
    const failedExtended = failed.filter((c) => isExtendedCheck(c.id))
    const skippedExtended = checks.some((c) => c.status === 'skipped' && isExtendedCheck(c.id))
    summary.at02Verdict = failedCore.length === 0 && !summary.errors.some((e) => e.phase === 'main-prompt') ? 'pass' : 'fail'
    summary.extendedVerdict = failedExtended.length > 0 ? 'fail' : skippedExtended ? 'skipped' : 'pass'
    summary.verdict = failedCore.length > 0 ? 'fail' : failedExtended.length > 0 ? 'partial' : 'pass'
    summary.failedChecks = failed.map((c) => c.id)
    summary.failedCoreChecks = failedCore.map((c) => c.id)
    summary.failedExtendedChecks = failedExtended.map((c) => c.id)
    summary.exitCode = summary.verdict === 'pass' ? 0 : 1
  } catch (error) {
    summary.errors.push({ phase: 'fatal', message: error?.message ?? String(error), stack: error?.stack?.split('\n').slice(0, 10).join('\n') })
    if (!Object.keys(summary.prompts).length) {
      summary.verdict = 'blocked'
      summary.exitCode = 2
    } else {
      summary.verdict = 'fail'
      summary.exitCode = 1
    }
    console.error(`[dsh-02] fatal: ${error?.message ?? error}`)
    // Best-effort cleanup below.
  } finally {
    // If a prompt timed out, stop the still-running turn before closing.
    if (client && child && child.exitCode === null && child.signalCode === null) {
      try {
        if (summary.sessionNew?.sessionId && !summary.sessionClose?.response) {
          client.notify('session/cancel', { sessionId: summary.sessionNew.sessionId })
          await sleep(100)
          await Promise.race([
            client.request('session/close', { sessionId: summary.sessionNew.sessionId }, 15_000),
            sleep(16_000)
          ]).catch(() => {})
        }
      } catch {}
      try { child.stdin.end() } catch {}
      if (exitPromise) {
        const res = await Promise.race([exitPromise, sleep(3_000).then(() => ({ timedOut: true }))])
        if (res.timedOut) killTree()
      } else {
        killTree()
      }
      summary.process ??= { pid: child.pid ?? null, exit: client?.exitInfo ?? null, forcedCleanup: true }
    }
    if (tempRoot && !opts.keepTemp) {
      try {
        rmSync(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
        summary.cleanup ??= { removed: !exists(tempRoot), tempRoot }
      } catch {}
    }
    try {
      writeFileSync(join(outDir, 'acp-events.jsonl'), scrubText(updatesAll.map((r) => JSON.stringify({ t: r.t, phase: r.phase, update: r.update })).join('\n') + (updatesAll.length ? '\n' : '')))
    } catch {}
    writeSummary()
  }
  return summary.exitCode
}

// Only auto-run when executed directly (node scripts/...); importing the module
// (the exported-helper unit tests do) must never start DSH.
const scriptSelfPath = fileURLToPath(import.meta.url)
const scriptEntryPath = process.argv[1] ? resolve(process.argv[1]) : null
const isDirectRun =
  scriptEntryPath !== null &&
  (process.platform === 'win32'
    ? scriptEntryPath.toLowerCase() === scriptSelfPath.toLowerCase()
    : scriptEntryPath === scriptSelfPath)

if (isDirectRun) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      console.error(`[dsh-02] unhandled: ${error?.stack ?? error}`)
      process.exitCode = 2
    })
}
