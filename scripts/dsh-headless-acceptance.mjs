/**
 * Repeatable DSH Headless ACP acceptance probe (solution phases 0 and 5).
 *
 * Independent ACP JSON-RPC-over-stdio client built only on Node built-ins. It never
 * imports TK-Money production code, never reads .env or credential files, and never
 * mutates the runtime directory. Stdout is a single machine-readable JSON summary;
 * diagnostics go to stderr. Exit code is 0 only when no check failed (skipped
 * scenarios are reported explicitly and never counted as model-turn success).
 *
 * No shebang on purpose: Vitest/Vite hoists imports above a shebang. Run with
 * `node scripts/dsh-headless-acceptance.mjs ...`.
 *
 * Examples:
 *   # No-key handshake + capabilities + cross-process resume + dynamic package trace:
 *   node scripts/dsh-headless-acceptance.mjs --resume --out /tmp/dsh-acc-nokey
 *
 *   # Real model short turn + safe file-read tool turn (key via env name, never logged):
 *   DEEPSEEK_API_KEY=... node scripts/dsh-headless-acceptance.mjs \
 *     --api-key-env DEEPSEEK_API_KEY --prompt "Reply with exactly: DSH_ACCEPTANCE_OK" \
 *     --expect DSH_ACCEPTANCE_OK --tool-turn --resume --out /tmp/dsh-acc-real
 */

import { spawn } from 'node:child_process'
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { randomBytes } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const ACP_PROTOCOL_VERSION = 1
export const SCRIPT_NAME = 'dsh-headless-acceptance'
export const CHECK_ORDER = [
  'version',
  'dump_default_config',
  'acp_initialize',
  'session_new',
  'model_config',
  'model_turn',
  'tool_turn',
  'session_close',
  'session_resume',
  'process_cleanup'
]

const DEFAULT_MODEL_PROMPT =
  'Reply with exactly this token and nothing else: DSH_ACCEPTANCE_OK'
const DEFAULT_MODEL_TOKEN = 'DSH_ACCEPTANCE_OK'
const DEFAULT_TOOL_FILE = 'dsh-acceptance-fixture.txt'
const MAX_AUDIT_STRING = 32_000
const STDERR_TAIL_LIMIT = 16_384
const STDERR_AUDIT_LINES = 200

const ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'NODE_USE_ENV_PROXY',
  'DSH_TELEMETRY_DISABLED'
]

const SENSITIVE_KEY_RE =
  /(^token$|api[_-]?key|authorization|password|passwd|secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|cookie|private[_-]?key|set[_-]?cookie)/i
const GENERIC_KEY_TOKEN_RE = /\bsk-[A-Za-z0-9_-]{20,}\b/g

// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------

export function usage() {
  return [
    `Usage: node scripts/dsh-headless-acceptance.mjs [options]`,
    '',
    'Launch / isolation:',
    '  --runtime-dir <dir>          Staged runtime root (default: <repo>/resources/dsh-runtime)',
    '  --node <path>                Node executable (default: <runtime-dir>/node, else current node)',
    '  --entry <path>               DSH bin.js entry (default: manifest.json entry or node_modules/@deepseek-ai/dsh/lib/bin.js)',
    '  --dsh-cmd <path>             External executable instead of node+entry (still launched with --profile <profile>)',
    '  --profile <name>             DSH profile argument (default: acp; launched as --profile <name>)',
    '  --out <dir>                  Evidence dir (default: <os-tmp>/dsh-headless-acceptance/<timestamp>-<rand>)',
    '  --data-dir <dir>             ADE_DATA_DIR (default: <temp>/ade-data)',
    '  --dsh-home <dir>             DSH_HOME (default: <temp>/dsh-home)',
    '  --agents-home <dir>          DSH_AGENTS_HOME (default: <temp>/agents-home)',
    '  --cwd <dir>                  Existing workspace for session/new (default: fresh temp workspace)',
    '  --keep-temp                  Keep temp DSH_HOME / ADE_DATA_DIR / workspace (never in repo by default)',
    '',
    'Credentials / model (keys are never logged or written to evidence):',
    '  --api-key <key>              API key value (prefer --api-key-env to avoid argv exposure)',
    '  --api-key-env <ENV_NAME>     Read API key from this environment variable name',
    '  --base-url <url>             DEEPSEEK_BASE_URL to inject (default: env DEEPSEEK_BASE_URL)',
    '  --model <value>              Optional session/set_config_option model value or option name',
    '',
    'Scenarios (all model scenarios require an API key; otherwise skipped, never pass):',
    '  --prompt <text>              Run model_turn with this prompt (implies model turn request)',
    '  --model-turn                 Run model_turn with default small prompt',
    '  --expect <text>              Expected substring in assistant text (repeatable)',
    '  --expect-stop-reason <s>     Expected prompt stopReason (default: end_turn)',
    '  --tool-turn                  Run safe fixture-read tool turn in session cwd',
    '  --tool-prompt <text>         Custom tool-turn prompt (implies --tool-turn)',
    '  --tool-file <filename>       Fixture basename in session cwd (default: ' + DEFAULT_TOOL_FILE + ')',
    '  --expect-tool <text>         Expected substring in tool title or kind (repeatable)',
    '  --permission-policy <p>      ACP permission auto-decision: allow | cancel (default: allow)',
    '  --resume                     Verify cross-restart session/resume in a fresh ACP process',
    '  --resume-session-id <id>     Session id for --resume (default: sessionId from session/new)',
    '  --skip-version               Skip --version probe',
    '  --skip-dump-config           Skip --profile <profile> --dump-default-config probe',
    '  --no-package-trace           Disable Node loader-hook dynamic package trace (phase 0)',
    '',
    'Strict timeouts (ms, all bounded):',
    '  --request-timeout-ms <n>     Default JSON-RPC request timeout (default: 30000)',
    '  --init-timeout-ms <n>        initialize timeout, cold start can be slow (default: 120000)',
    '  --session-timeout-ms <n>     session/new and session/resume timeout (default: 60000)',
    '  --prompt-timeout-ms <n>      session/prompt timeout (default: 180000)',
    '  --version-timeout-ms <n>     --version timeout (default: 30000)',
    '  --dump-config-timeout-ms <n> --dump-default-config timeout (default: 60000)',
    '  --exit-timeout-ms <n>        Graceful stdin-close exit wait before SIGTERM (default: 10000)',
    '  --kill-grace-ms <n>          Grace after SIGTERM before SIGKILL (default: 5000)',
    '  --overall-timeout-ms <n>     Whole-run ceiling (default: 900000)',
    '  --quiet                      Suppress stderr progress notes',
    '  -h, --help                   Show help'
  ].join('\n')
}

export function parseArgs(argv) {
  const opts = {
    runtimeDir: null,
    node: null,
    entry: null,
    dshCmd: null,
    profile: 'acp',
    out: null,
    dataDir: null,
    dshHome: null,
    agentsHome: null,
    cwd: null,
    keepTemp: false,
    apiKey: null,
    apiKeyEnv: null,
    baseUrl: null,
    model: null,
    prompt: null,
    modelTurn: false,
    expect: [],
    expectStopReason: 'end_turn',
    toolTurn: false,
    toolPrompt: null,
    toolFile: DEFAULT_TOOL_FILE,
    expectTool: [],
    permissionPolicy: 'allow',
    resume: false,
    resumeSessionId: null,
    skipVersion: false,
    skipDumpConfig: false,
    packageTrace: true,
    requestTimeoutMs: 30_000,
    initTimeoutMs: 120_000,
    sessionTimeoutMs: 60_000,
    promptTimeoutMs: 180_000,
    versionTimeoutMs: 30_000,
    dumpConfigTimeoutMs: 60_000,
    exitTimeoutMs: 10_000,
    killGraceMs: 5_000,
    overallTimeoutMs: 900_000,
    quiet: false,
    help: false
  }
  const value = (i, flag) => {
    if (i >= argv.length) throw new Error(`missing value for ${flag}`)
    return argv[i]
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
      case '--runtime-dir':
        opts.runtimeDir = value(++i, a)
        break
      case '--node':
        opts.node = value(++i, a)
        break
      case '--entry':
        opts.entry = value(++i, a)
        break
      case '--dsh-cmd':
        opts.dshCmd = value(++i, a)
        break
      case '--profile':
        opts.profile = value(++i, a)
        if (!opts.profile.trim()) throw new Error('--profile must be non-empty')
        break
      case '--out':
        opts.out = value(++i, a)
        break
      case '--data-dir':
        opts.dataDir = value(++i, a)
        break
      case '--dsh-home':
        opts.dshHome = value(++i, a)
        break
      case '--agents-home':
        opts.agentsHome = value(++i, a)
        break
      case '--cwd':
        opts.cwd = value(++i, a)
        break
      case '--keep-temp':
        opts.keepTemp = true
        break
      case '--api-key':
        opts.apiKey = value(++i, a)
        break
      case '--api-key-env':
        opts.apiKeyEnv = value(++i, a)
        if (!opts.apiKeyEnv.trim()) throw new Error('--api-key-env must be non-empty')
        break
      case '--base-url':
        opts.baseUrl = value(++i, a)
        break
      case '--model':
        opts.model = value(++i, a)
        break
      case '--prompt':
        opts.prompt = value(++i, a)
        if (!opts.prompt.trim()) throw new Error('--prompt must be non-empty')
        break
      case '--model-turn':
        opts.modelTurn = true
        break
      case '--expect':
        opts.expect.push(value(++i, a))
        break
      case '--expect-stop-reason':
        opts.expectStopReason = value(++i, a)
        break
      case '--tool-turn':
        opts.toolTurn = true
        break
      case '--tool-prompt':
        opts.toolPrompt = value(++i, a)
        if (!opts.toolPrompt.trim()) throw new Error('--tool-prompt must be non-empty')
        break
      case '--tool-file':
        opts.toolFile = value(++i, a)
        break
      case '--expect-tool':
        opts.expectTool.push(value(++i, a))
        break
      case '--permission-policy':
        opts.permissionPolicy = value(++i, a)
        if (opts.permissionPolicy !== 'allow' && opts.permissionPolicy !== 'cancel') {
          throw new Error(`--permission-policy must be allow or cancel, got ${opts.permissionPolicy}`)
        }
        break
      case '--resume':
        opts.resume = true
        break
      case '--resume-session-id':
        opts.resumeSessionId = value(++i, a)
        break
      case '--skip-version':
        opts.skipVersion = true
        break
      case '--skip-dump-config':
        opts.skipDumpConfig = true
        break
      case '--no-package-trace':
        opts.packageTrace = false
        break
      case '--request-timeout-ms':
        opts.requestTimeoutMs = positiveInt(value(++i, a), a)
        break
      case '--init-timeout-ms':
        opts.initTimeoutMs = positiveInt(value(++i, a), a)
        break
      case '--session-timeout-ms':
        opts.sessionTimeoutMs = positiveInt(value(++i, a), a)
        break
      case '--prompt-timeout-ms':
        opts.promptTimeoutMs = positiveInt(value(++i, a), a)
        break
      case '--version-timeout-ms':
        opts.versionTimeoutMs = positiveInt(value(++i, a), a)
        break
      case '--dump-config-timeout-ms':
        opts.dumpConfigTimeoutMs = positiveInt(value(++i, a), a)
        break
      case '--exit-timeout-ms':
        opts.exitTimeoutMs = positiveInt(value(++i, a), a)
        break
      case '--kill-grace-ms':
        opts.killGraceMs = positiveInt(value(++i, a), a)
        break
      case '--overall-timeout-ms':
        opts.overallTimeoutMs = positiveInt(value(++i, a), a)
        break
      case '--quiet':
        opts.quiet = true
        break
      default:
        throw new Error(`unknown option: ${a}`)
    }
  }
  if (opts.toolPrompt) opts.toolTurn = true
  if (opts.prompt) opts.modelTurn = true
  if (opts.toolFile.includes('/') || opts.toolFile.includes('\\') || opts.toolFile === '.' || opts.toolFile === '..' || !opts.toolFile.trim()) {
    throw new Error('--tool-file must be a plain filename inside the session cwd')
  }
  return opts
}

// ---------------------------------------------------------------------------
// Redaction and pure helpers
// ---------------------------------------------------------------------------

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

export function redactSecrets(value, secrets = [], placeholder = '[REDACTED]') {
  const activeSecrets = (secrets || []).filter(
    (s) => typeof s === 'string' && s.length >= 4
  )
  const scrubString = (s) => {
    let out = s
    for (const secret of activeSecrets) {
      if (out.includes(secret)) out = out.split(secret).join(placeholder)
    }
    return out.replace(GENERIC_KEY_TOKEN_RE, placeholder)
  }
  const walk = (node, keyHint, seen) => {
    if (typeof node === 'string') return scrubString(node)
    if (node === null || typeof node !== 'object') return node
    if (seen.has(node)) return '[CIRCULAR]'
    seen.add(node)
    let result
    if (node instanceof Error) {
      result = { name: node.name, message: scrubString(node.message), ...(node.code !== undefined ? { code: node.code } : {}) }
    } else if (Array.isArray(node)) {
      result = node.map((item) => walk(item, undefined, seen))
    } else if (keyHint === 'env' || keyHint === 'envs') {
      if (Array.isArray(node)) {
        result = node
      } else {
        result = {}
        for (const k of Object.keys(node)) result[k] = placeholder
      }
    } else {
      result = {}
      for (const [k, v] of Object.entries(node)) {
        if (SENSITIVE_KEY_RE.test(k)) {
          result[k] = v === undefined || v === null ? v : placeholder
        } else if (k === 'env') {
          if (Array.isArray(v)) {
            result[k] = v.map((entry) =>
              isPlainObject(entry) && 'value' in entry
                ? { ...entry, value: entry.value === undefined || entry.value === null ? entry.value : placeholder }
                : walk(entry, undefined, seen)
            )
          } else if (isPlainObject(v)) {
            const redactedEnv = {}
            for (const envKey of Object.keys(v)) redactedEnv[envKey] = placeholder
            result[k] = redactedEnv
          } else {
            result[k] = placeholder
          }
        } else {
          result[k] = walk(v, k, seen)
        }
      }
    }
    seen.delete(node)
    return result
  }
  return walk(value, undefined, new WeakSet())
}

export function sanitizeArgvForLog(argv) {
  const out = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--api-key') {
      out.push(a, '[REDACTED]')
      i++
    } else if (a.startsWith('--api-key=')) {
      out.push('--api-key=[REDACTED]')
    } else {
      out.push(a)
    }
  }
  return out
}

function truncateStrings(value, maxLen = MAX_AUDIT_STRING) {
  if (typeof value === 'string') {
    return value.length > maxLen ? `${value.slice(0, maxLen)}...[truncated ${value.length - maxLen} chars]` : value
  }
  if (Array.isArray(value)) return value.map((v) => truncateStrings(v, maxLen))
  if (isPlainObject(value)) {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = truncateStrings(v, maxLen)
    return out
  }
  return value
}

export function resolveApiKey(opts, env = process.env) {
  if (opts.apiKey && opts.apiKey.trim()) return { key: opts.apiKey, source: 'api-key-arg' }
  if (opts.apiKeyEnv) {
    const fromNamed = env[opts.apiKeyEnv]
    if (typeof fromNamed === 'string' && fromNamed.trim()) {
      return { key: fromNamed, source: `api-key-env:${opts.apiKeyEnv}` }
    }
    return { key: null, source: `api-key-env:${opts.apiKeyEnv} (empty or unset)` }
  }
  if (typeof env.DEEPSEEK_API_KEY === 'string' && env.DEEPSEEK_API_KEY.trim()) {
    return { key: env.DEEPSEEK_API_KEY, source: 'env:DEEPSEEK_API_KEY' }
  }
  return { key: null, source: null }
}

export function buildChildEnv(baseEnv, paths, credentials = {}) {
  const env = {}
  for (const name of ENV_ALLOWLIST) {
    if (typeof baseEnv[name] === 'string') env[name] = baseEnv[name]
  }
  env.DSH_HOME = paths.dshHome
  env.DSH_AGENTS_HOME = paths.agentsHome
  env.ADE_DATA_DIR = paths.dataDir
  if (credentials.apiKey) env.DEEPSEEK_API_KEY = credentials.apiKey
  if (credentials.baseUrl) env.DEEPSEEK_BASE_URL = credentials.baseUrl
  return env
}

export function buildInitializeParams() {
  return {
    protocolVersion: ACP_PROTOCOL_VERSION,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false
    },
    clientInfo: { name: 'tk-money-dsh-headless-acceptance', version: '1.0.0' }
  }
}

export function resolveRuntimeLaunch(opts, repoRoot = defaultRepoRoot()) {
  const runtimeDir = resolve(opts.runtimeDir || join(repoRoot, 'resources', 'dsh-runtime'))
  let manifest = null
  const manifestPath = join(runtimeDir, 'manifest.json')
  if (existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    } catch (error) {
      throw new Error(`invalid runtime manifest ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const entry = opts.entry
    ? resolve(opts.entry)
    : join(runtimeDir, manifest?.entry || 'node_modules/@deepseek-ai/dsh/lib/bin.js')
  if (opts.dshCmd) {
    return {
      mode: 'command',
      command: opts.dshCmd.includes('/') || opts.dshCmd.includes('\\') ? resolve(opts.dshCmd) : opts.dshCmd,
      nodeExecutable: null,
      entry,
      runtimeDir,
      profile: opts.profile,
      launchArgs: [opts.profile],
      fullArgs: ['--profile', opts.profile],
      manifest
    }
  }
  if (!existsSync(entry)) {
    throw new Error(`DSH entry not found: ${entry} (use --runtime-dir or --entry to point at a staged runtime)`)
  }
  const bundledNode = join(runtimeDir, 'node')
  const nodeExecutable = opts.node
    ? resolve(opts.node)
    : existsSync(bundledNode)
      ? bundledNode
      : process.execPath
  if (!existsSync(nodeExecutable)) {
    throw new Error(`Node executable not found: ${nodeExecutable}`)
  }
  return {
    mode: 'node-entry',
    command: nodeExecutable,
    nodeExecutable,
    entry,
    runtimeDir,
    profile: opts.profile,
    launchArgs: [entry, '--profile', opts.profile],
    fullArgs: ['--profile', opts.profile],
    manifest
  }
}

function flattenOptions(options, groupName = null, out = []) {
  if (!Array.isArray(options)) return out
  for (const item of options) {
    if (!isPlainObject(item)) continue
    const labelGroup = typeof item.group === 'string' ? item.group : groupName
    if (Array.isArray(item.options)) {
      flattenOptions(item.options, labelGroup || (typeof item.name === 'string' ? item.name : null), out)
    } else {
      out.push({ ...item, resolvedGroup: labelGroup })
    }
  }
  return out
}

export function resolveModelOptionValue(configOptions, requestedModel) {
  const list = Array.isArray(configOptions) ? configOptions : []
  const modelOption =
    list.find((o) => isPlainObject(o) && o.category === 'model') ||
    list.find((o) => isPlainObject(o) && o.id === 'model') ||
    null
  if (!modelOption) return { configId: 'model', value: requestedModel, matched: false }
  const configId = typeof modelOption.id === 'string' ? modelOption.id : 'model'
  const flat = flattenOptions(modelOption.options)
  const slashIdx = requestedModel.indexOf('/')
  const providerPart = slashIdx > 0 ? requestedModel.slice(0, slashIdx) : null
  const modelPart = slashIdx > 0 ? requestedModel.slice(slashIdx + 1) : requestedModel
  const exactValue = flat.find((o) => o.value === requestedModel)
  const exactName = flat.find((o) => o.name === requestedModel || o.value === modelPart)
  const groupMatch = providerPart
    ? flat.find(
        (o) =>
          (o.resolvedGroup === providerPart || (typeof o.group === 'string' && o.group === providerPart)) &&
          (o.name === modelPart || o.value === modelPart)
      )
    : null
  const chosen = exactValue || groupMatch || exactName
  return { configId, value: chosen ? chosen.value : requestedModel, matched: Boolean(chosen) }
}

export function evaluateModelTurn({ text, stopReason, expectedSubstrings = [], expectedStopReason = 'end_turn' }) {
  const failures = []
  if (stopReason !== expectedStopReason) {
    failures.push(`expected stopReason ${expectedStopReason}, got ${String(stopReason)}`)
  }
  if (typeof text !== 'string' || text.trim().length === 0) {
    failures.push('assistant text is empty')
  }
  for (const expected of expectedSubstrings) {
    if (!text || !text.includes(expected)) {
      failures.push(`assistant text does not contain expected substring ${JSON.stringify(expected)}`)
    }
  }
  return { ok: failures.length === 0, failures }
}

export function evaluateToolTurn({
  text,
  stopReason,
  toolCalls = [],
  expectedSubstrings = [],
  expectedTools = [],
  expectedStopReason = 'end_turn',
  requireToolCall = true
}) {
  const base = evaluateModelTurn({ text, stopReason, expectedSubstrings, expectedStopReason })
  const failures = [...base.failures]
  if (requireToolCall && toolCalls.length === 0) {
    failures.push('no tool_call updates observed during tool turn')
  }
  for (const expected of expectedTools) {
    const needle = expected.toLowerCase()
    const found = toolCalls.some(
      (t) =>
        (typeof t.title === 'string' && t.title.toLowerCase().includes(needle)) ||
        (typeof t.kind === 'string' && t.kind.toLowerCase().includes(needle))
    )
    if (!found) failures.push(`no tool_call matched expected tool substring ${JSON.stringify(expected)}`)
  }
  return { ok: failures.length === 0, failures }
}

export function isMethodNotFoundError(error) {
  if (!error) return false
  if (error.code === -32601) return true
  return /method not found|method .* not supported|not supported by .* client/i.test(String(error.message || ''))
}

export function summarizePackageTrace(traceTexts) {
  const byLabel = {}
  for (const [label, text] of Object.entries(traceTexts)) {
    const packages = new Set()
    const lines = String(text || '').split('\n')
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (!line) continue
      const m = line.match(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//)
      if (m) packages.add(m[1])
    }
    byLabel[label] = { packageCount: packages.size, packages: [...packages].sort() }
  }
  const union = new Set()
  for (const v of Object.values(byLabel)) for (const p of v.packages) union.add(p)
  return { uniquePackageCount: union.size, packages: [...union].sort(), byLabel }
}

function defaultRepoRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..')
}

// ---------------------------------------------------------------------------
// Audit JSONL writer
// ---------------------------------------------------------------------------

export function createAuditLogger(filePath, secrets = []) {
  const stream = createWriteStream(filePath, { flags: 'a', encoding: 'utf8' })
  let closed = false
  const pendingSecrets = secrets
  return {
    filePath,
    setSecrets(next) {
      pendingSecrets.splice(0, pendingSecrets.length, ...(next || []))
    },
    log(event, data = {}) {
      if (closed) return
      const record = {
        ts: new Date().toISOString(),
        event,
        ...(redactSecrets(truncateStrings(data), pendingSecrets) ?? {})
      }
      try {
        stream.write(JSON.stringify(record) + '\n')
      } catch {
        // Audit write failure must not crash JSON-RPC parsing, but never swallow silently.
        process.stderr.write(`[${SCRIPT_NAME}] failed to write audit event ${event}\n`)
      }
    },
    close() {
      if (closed) return Promise.resolve()
      closed = true
      return new Promise((resolve) => stream.end(() => resolve()))
    }
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC stdio client
// ---------------------------------------------------------------------------

export class AcpRpcError extends Error {
  constructor(method, rpcError, rawMessage) {
    const code = rpcError && rpcError.code !== undefined ? rpcError.code : 'RPC_ERROR'
    const msg = rpcError && typeof rpcError.message === 'string' ? rpcError.message : 'ACP request failed'
    super(`${method}: ${msg} (${code})`)
    this.name = 'AcpRpcError'
    this.method = method
    this.code = code
    this.rawError = rpcError && typeof rpcError === 'object' ? rpcError : { code, message: msg }
    this.rawMessage = rawMessage
  }
}

export class AcpRequestTimeoutError extends Error {
  constructor(method, timeoutMs) {
    super(`${method} timed out after ${timeoutMs}ms`)
    this.name = 'AcpRequestTimeoutError'
    this.method = method
    this.code = 'TIMEOUT'
    this.timeoutMs = timeoutMs
    this.rawError = null
  }
}

export function serializeErrorForSummary(error, secrets = []) {
  if (error instanceof AcpRpcError) {
    return redactSecrets({ code: error.code, ...error.rawError }, secrets)
  }
  if (error && typeof error === 'object') {
    const out = {
      code: error.code ?? 'ERROR',
      message: error.message ? String(error.message) : String(error)
    }
    if (error.timeoutMs !== undefined) out.timeoutMs = error.timeoutMs
    if (error.data !== undefined) out.data = error.data
    if (error.exitCode !== undefined) out.exitCode = error.exitCode
    if (error.signalCode !== undefined) out.signalCode = error.signalCode
    return redactSecrets(out, secrets)
  }
  return { code: 'ERROR', message: String(error) }
}

class AcpStdioClient {
  constructor({ child, label, audit, secrets, permissionPolicy, defaultTimeoutMs }) {
    this.child = child
    this.label = label
    this.audit = audit
    this.secrets = secrets
    this.permissionPolicy = permissionPolicy
    this.defaultTimeoutMs = defaultTimeoutMs
    this.nextId = 1
    this.pending = new Map()
    this.exited = false
    this.exitInfo = null
    this.stopping = false
    this.permissionRequests = []
    this.resetTurn()
    this.sessionUpdateCounts = {}

    this.rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    this.rl.on('line', (line) => this.handleLine(line))
    child.stderr.setEncoding('utf8')
    this.stderrTail = ''
    this.stderrLineCount = 0
    this.stderrBuf = ''
    child.stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_LIMIT)
      this.stderrBuf += chunk
      let idx
      while ((idx = this.stderrBuf.indexOf('\n')) >= 0) {
        const line = this.stderrBuf.slice(0, idx)
        this.stderrBuf = this.stderrBuf.slice(idx + 1)
        if (this.stderrLineCount < STDERR_AUDIT_LINES) {
          this.stderrLineCount++
          this.audit.log('stderr', { label: this.label, line })
        }
      }
    })
    child.on('exit', (code, signal) => {
      this.exited = true
      this.exitInfo = { code, signal }
      this.audit.log('process_exit', { label: this.label, pid: child.pid, code, signal })
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer)
        entry.reject(
          Object.assign(
            new Error(`${this.label} exited (code=${code}, signal=${signal}) while waiting for ${entry.method}`),
            { code: 'PROCESS_EXIT', method: entry.method, exitCode: code, signalCode: signal }
          )
        )
      }
      this.pending.clear()
    })
    child.stdin.on('error', (err) => {
      this.audit.log('stdin_error', { label: this.label, message: String(err?.message || err) })
    })
  }

  resetTurn() {
    this.textParts = []
    this.thoughtParts = []
    this.toolCalls = new Map()
    this.turnUsageUpdates = []
  }

  snapshotTurn() {
    return {
      text: this.textParts.join(''),
      thoughtChars: this.thoughtParts.reduce((n, s) => n + s.length, 0),
      toolCalls: [...this.toolCalls.values()],
      usageUpdates: this.turnUsageUpdates
    }
  }

  handleLine(line) {
    if (!line.trim()) return
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      this.audit.log('stdout_non_json', { label: this.label, line: line.slice(0, 2000) })
      return
    }
    if (msg.method && msg.id !== undefined && msg.id !== null) {
      this.handleServerRequest(msg)
      return
    }
    if (msg.id !== undefined && msg.id !== null) {
      const entry = this.pending.get(Number(msg.id)) ?? this.pending.get(msg.id)
      if (!entry) {
        this.audit.log('rpc_late_or_unknown_response', { label: this.label, message: msg })
        return
      }
      clearTimeout(entry.timer)
      this.pending.delete(entry.key)
      this.audit.log('rpc_in', { label: this.label, id: msg.id, result: msg.result, error: msg.error })
      if (msg.error) entry.reject(new AcpRpcError(entry.method, msg.error, msg))
      else entry.resolve(msg.result)
      return
    }
    if (msg.method === 'session/update') {
      const params = msg.params || {}
      if (!params.sessionId || !this.activeSessionId || params.sessionId === this.activeSessionId) {
        this.trackUpdate(params.update)
      }
    }
    this.audit.log('rpc_notify', { label: this.label, message: msg })
  }

  trackUpdate(update) {
    if (!update || typeof update !== 'object') return
    const kind = update.sessionUpdate || 'unknown'
    this.sessionUpdateCounts[kind] = (this.sessionUpdateCounts[kind] || 0) + 1
    if (kind === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
      this.textParts.push(update.content.text)
    } else if (kind === 'agent_thought_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
      this.thoughtParts.push(update.content.text)
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      const id = typeof update.toolCallId === 'string' ? update.toolCallId : `unknown-${this.toolCalls.size}`
      const prev = this.toolCalls.get(id) || {}
      this.toolCalls.set(id, {
        toolCallId: id,
        title: update.title ?? prev.title ?? null,
        kind: update.kind ?? prev.kind ?? null,
        status: update.status ?? prev.status ?? null,
        ...(update.rawInput !== undefined ? { rawInput: redactSecrets(update.rawInput, this.secrets) } : prev.rawInput !== undefined ? { rawInput: prev.rawInput } : {}),
        ...(update.rawOutput !== undefined ? { rawOutput: redactSecrets(update.rawOutput, this.secrets) } : prev.rawOutput !== undefined ? { rawOutput: prev.rawOutput } : {})
      })
    } else if (kind === 'usage_update') {
      this.turnUsageUpdates.push(redactSecrets(update, this.secrets))
    }
  }

  handleServerRequest(msg) {
    if (msg.method === 'session/request_permission') {
      const params = msg.params || {}
      const options = Array.isArray(params.options) ? params.options : []
      let outcome
      let chosenOptionId = null
      if (this.permissionPolicy === 'allow' && options.length > 0) {
        const allowOpt =
          options.find((o) => typeof o?.kind === 'string' && o.kind.startsWith('allow')) || options[0]
        chosenOptionId = allowOpt.optionId
        outcome = { outcome: 'selected', optionId: chosenOptionId }
      } else {
        outcome = { outcome: 'cancelled' }
      }
      const record = {
        sessionId: params.sessionId,
        toolCall: params.toolCall
          ? {
              title: params.toolCall.title,
              kind: params.toolCall.kind,
              status: params.toolCall.status
            }
          : null,
        decision: this.permissionPolicy === 'allow' ? 'allow' : 'cancel',
        optionId: chosenOptionId
      }
      this.permissionRequests.push(redactSecrets(record, this.secrets))
      this.audit.log('permission_decision', { label: this.label, id: msg.id, ...record })
      this.sendRaw({ jsonrpc: '2.0', id: msg.id, result: { outcome } })
      return
    }
    this.audit.log('server_request_rejected', { label: this.label, method: msg.method })
    this.sendRaw({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: `Client method not supported: ${msg.method}` }
    })
  }

  sendRaw(obj) {
    if (this.child.stdin.writable) {
      this.child.stdin.write(JSON.stringify(obj) + '\n')
    }
  }

  request(method, params, timeoutMs = this.defaultTimeoutMs) {
    if (this.exited) {
      return Promise.reject(
        Object.assign(new Error(`${this.label} is already exited`), { code: 'PROCESS_EXIT', exitCode: this.exitInfo?.code })
      )
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const key = id
      const timer = setTimeout(() => {
        if (this.pending.delete(key)) {
          this.audit.log('rpc_timeout', { label: this.label, id, method, timeoutMs })
          reject(new AcpRequestTimeoutError(method, timeoutMs))
        }
      }, timeoutMs)
      timer.unref()
      this.pending.set(key, { method, resolve, reject, timer, key })
      this.audit.log('rpc_out', { label: this.label, id, method, params })
      try {
        this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(key)
        reject(err)
      }
    })
  }

  dispose() {
    try {
      this.rl.close()
    } catch {
      // ignore close errors during teardown
    }
  }
}

// ---------------------------------------------------------------------------
// Process spawning, package trace hook, and bounded cleanup
// ---------------------------------------------------------------------------

function writeTraceHookFiles(hookDir, label, traceFilePath) {
  mkdirSync(hookDir, { recursive: true })
  const hooksPath = join(hookDir, `hooks-${label}.mjs`)
  const registerPath = join(hookDir, `register-${label}.mjs`)
  writeFileSync(
    hooksPath,
    [
      "import { appendFileSync } from 'node:fs'",
      `const traceFile = ${JSON.stringify(traceFilePath)}`,
      'const batch = []',
      'function flush() {',
      '  if (batch.length === 0) return',
      '  const chunk = batch.splice(0, batch.length).join("\\n") + "\\n"',
      '  try { appendFileSync(traceFile, chunk) } catch {}',
      '}',
      'const timer = setInterval(flush, 250)',
      'if (typeof timer.unref === "function") timer.unref()',
      'process.on("exit", flush)',
      'export async function load(url, context, nextLoad) {',
      '  try {',
      '    if (url.startsWith("file:")) batch.push(decodeURIComponent(new URL(url).pathname))',
      '    if (batch.length >= 200) flush()',
      '  } catch {}',
      '  return nextLoad(url, context)',
      '}',
      ''
    ].join('\n'),
    'utf8'
  )
  writeFileSync(
    registerPath,
    `import { register } from 'node:module'\nregister('./${basename(hooksPath)}', import.meta.url)\n`,
    'utf8'
  )
  return registerPath
}

function isPidAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

function signalTree(child, signal) {
  const pid = child.pid
  const results = []
  if (pid) {
    if (process.platform !== 'win32') {
      try {
        process.kill(-pid, signal)
        results.push({ target: 'process-group', signal, ok: true })
      } catch (err) {
        if (err?.code !== 'ESRCH') results.push({ target: 'process-group', signal, ok: false, error: String(err?.message || err) })
      }
    }
    try {
      const ok = child.kill(signal)
      results.push({ target: 'child', signal, ok })
    } catch (err) {
      results.push({ target: 'child', signal, ok: false, error: String(err?.message || err) })
    }
  }
  return results
}

function waitForChildExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ exited: true, code: child.exitCode, signal: child.signalCode })
  }
  return new Promise((resolve) => {
    let done = false
    const finish = (val) => {
      if (done) return
      done = true
      clearTimeout(timer)
      child.off('exit', onExit)
      resolve(val)
    }
    const onExit = (code, signal) => finish({ exited: true, code, signal })
    const timer = setTimeout(
      () => finish({ exited: child.exitCode !== null || child.signalCode !== null, code: child.exitCode, signal: child.signalCode }),
      timeoutMs
    )
    timer.unref()
    child.on('exit', onExit)
  })
}

function isGroupAlive(pgid) {
  if (process.platform === 'win32' || !pgid) return false
  try {
    process.kill(-pgid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function shutdownProcessTree(child, client, { exitTimeoutMs, killGraceMs, audit }) {
  const t0 = Date.now()
  const pid = child.pid
  const signals = []
  const leaderAlive = () => child.exitCode === null && child.signalCode === null
  const anyAlive = () => leaderAlive() || isGroupAlive(pid)

  if (leaderAlive()) {
    try {
      child.stdin.end()
    } catch {
      // already closed
    }
    await waitForChildExit(child, exitTimeoutMs)
  }
  if (anyAlive()) {
    audit?.log('process_tree_signal', { pid, signal: 'SIGTERM' })
    signals.push(...signalTree(child, 'SIGTERM'))
    const deadline = Date.now() + killGraceMs
    while (Date.now() < deadline && anyAlive()) {
      await sleep(50)
    }
    await waitForChildExit(child, 0)
  }
  if (anyAlive()) {
    audit?.log('process_tree_signal', { pid, signal: 'SIGKILL' })
    signals.push(...signalTree(child, 'SIGKILL'))
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && anyAlive()) {
      await sleep(50)
    }
  }
  client?.dispose()
  return {
    pid,
    exited: !leaderAlive(),
    exitCode: child.exitCode,
    signalCode: child.signalCode,
    closedStdinFirst: true,
    signals,
    durationMs: Date.now() - t0,
    pidStillAlive: isPidAlive(pid),
    groupStillAlive: isGroupAlive(pid)
  }
}

function runOneShotCommand({
  command,
  args,
  cwd,
  env,
  timeoutMs,
  label,
  audit,
  secrets
}) {
  const t0 = Date.now()
  audit.log('process_spawn', {
    label,
    commandBasename: basename(command),
    args: args.map((a) => (a.endsWith('.js') || a.endsWith('.mjs') ? basename(a) : a)),
    envKeys: Object.keys(env).sort()
  })
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32'
      })
    } catch (error) {
      resolve({ label, ok: false, error: serializeErrorForSummary(error, secrets), durationMs: Date.now() - t0 })
      return
    }
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    activeChildren.add(child)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d) => {
      if (stdout.length < 2_000_000) stdout += d
    })
    child.stderr.on('data', (d) => {
      if (stderr.length < 512_000) stderr += d
    })
    const finish = async (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      activeChildren.delete(child)
      resolve(result)
    }
    const timer = setTimeout(async () => {
      timedOut = true
      audit.log('process_timeout', { label, pid: child.pid, timeoutMs })
      const cleanup = await shutdownProcessTree(child, null, { exitTimeoutMs: 0, killGraceMs: 500, audit })
      await finish({
        label,
        ok: false,
        timedOut: true,
        stdout: redactSecrets(stdout.slice(-64_000), secrets),
        stderrTail: redactSecrets(stderr.slice(-STDERR_TAIL_LIMIT), secrets),
        error: { code: 'TIMEOUT', message: `${label} timed out after ${timeoutMs}ms`, timeoutMs },
        cleanup,
        durationMs: Date.now() - t0
      })
    }, timeoutMs)
    child.on('error', async (error) => {
      await finish({
        label,
        ok: false,
        error: serializeErrorForSummary(error, secrets),
        stderrTail: redactSecrets(stderr.slice(-STDERR_TAIL_LIMIT), secrets),
        durationMs: Date.now() - t0
      })
    })
    child.on('exit', (code, signal) => {
      audit.log('process_exit', { label, pid: child.pid, code, signal })
      // Allow trailing stdout data event to flush on next tick.
      setImmediate(() => {
        void finish({
          label,
          pid: child.pid,
          ok: !timedOut && code === 0,
          exitCode: code,
          signal,
          stdout: redactSecrets(stdout.trim(), secrets),
          stdoutBytes: Buffer.byteLength(stdout),
          stderrTail: redactSecrets(stderr.slice(-STDERR_TAIL_LIMIT), secrets),
          durationMs: Date.now() - t0
        })
      })
    })
  })
}

const activeChildren = new Set()

function killAllActiveChildrenSync() {
  for (const child of activeChildren) {
    signalTree(child, 'SIGKILL')
  }
}

// ---------------------------------------------------------------------------
// Acceptance orchestration
// ---------------------------------------------------------------------------

function makeSkipped(name, reason, extra = {}) {
  return { name, status: 'skipped', durationMs: 0, reason, ...extra }
}

function timestampSlug() {
  return new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(3).toString('hex')
}

export async function runAcceptance(rawOpts, deps = {}) {
  const opts = { ...rawOpts }
  const repoRoot = deps.repoRoot || defaultRepoRoot()
  const baseEnv = deps.env || process.env
  const startedAtMs = Date.now()
  const secrets = []
  const checkMap = new Map()

  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-headless-acc-'))
  let outDir = null
  let audit = null
  let overallTimer = null
  let summaryWritten = false
  const cleanupRecords = []
  const spawnedProcesses = []
  let fixtureFileToRemove = null

  const paths = {
    tempRoot,
    dataDir: opts.dataDir ? resolve(opts.dataDir) : join(tempRoot, 'ade-data'),
    dshHome: opts.dshHome ? resolve(opts.dshHome) : join(tempRoot, 'dsh-home'),
    agentsHome: opts.agentsHome ? resolve(opts.agentsHome) : join(tempRoot, 'agents-home'),
    cwd: opts.cwd ? resolve(opts.cwd) : join(tempRoot, 'workspace')
  }
  const hookDir = join(tempRoot, 'loader-hooks')
  const rawTraceDir = join(tempRoot, 'package-traces-raw')

  const resolveKey = () => resolveApiKey(opts, baseEnv)
  const apiKeyInfo = resolveKey()
  if (apiKeyInfo.key) secrets.push(apiKeyInfo.key)
  const baseUrl = opts.baseUrl || baseEnv.DEEPSEEK_BASE_URL || null

  try {
    for (const dir of [paths.dataDir, paths.dshHome, paths.agentsHome, paths.cwd]) {
      mkdirSync(dir, { recursive: true })
    }
    outDir = opts.out
      ? resolve(opts.out)
      : join(tmpdir(), 'dsh-headless-acceptance', timestampSlug())
    mkdirSync(outDir, { recursive: true })

    if (opts.cwd && !statSync(paths.cwd).isDirectory()) {
      throw new Error(`--cwd is not a directory: ${paths.cwd}`)
    }

    audit = createAuditLogger(join(outDir, 'audit.jsonl'), secrets)
    const log = (msg) => {
      if (!opts.quiet) process.stderr.write(`[${SCRIPT_NAME}] ${msg}\n`)
    }

    audit.log('run_start', {
      script: SCRIPT_NAME,
      argv: sanitizeArgvForLog(process.argv.slice(2)),
      isolation: { dataDir: paths.dataDir, dshHome: paths.dshHome, agentsHome: paths.agentsHome, cwd: paths.cwd },
      auth: { apiKeyProvided: Boolean(apiKeyInfo.key), keySource: apiKeyInfo.source, baseUrlProvided: Boolean(baseUrl) },
      options: { ...opts, apiKey: opts.apiKey ? '[REDACTED]' : null }
    })

    const launch = resolveRuntimeLaunch(opts, repoRoot)
    const traceFiles = new Map()
    const traceArgsFor = (label) => {
      if (!opts.packageTrace || launch.mode !== 'node-entry') return []
      const tracePath = join(rawTraceDir, `${label}.txt`)
      mkdirSync(rawTraceDir, { recursive: true })
      traceFiles.set(label, tracePath)
      const registerFile = writeTraceHookFiles(hookDir, label, tracePath)
      // Node's ESM loader requires file:// URLs for absolute paths on Windows (`C:\` parses as a scheme).
      const importSpecifier = process.platform === 'win32' ? pathToFileURL(registerFile).href : registerFile
      return ['--import', importSpecifier]
    }

    const childEnv = buildChildEnv(baseEnv, paths, { apiKey: apiKeyInfo.key, baseUrl })

    let overallTimedOut = false
    const overallGuard = new Promise((_, reject) => {
      overallTimer = setTimeout(() => {
        overallTimedOut = true
        audit?.log('overall_timeout', { overallTimeoutMs: opts.overallTimeoutMs })
        killAllActiveChildrenSync()
        reject(
          Object.assign(new Error(`overall acceptance timeout after ${opts.overallTimeoutMs}ms`), {
            code: 'OVERALL_TIMEOUT'
          })
        )
      }, opts.overallTimeoutMs)
    })

    const body = async () => {
      // 1. --version
      if (opts.skipVersion) {
        checkMap.set('version', makeSkipped('version', 'skipped by --skip-version'))
      } else {
        const r = await runOneShotCommand({
          command: launch.command,
          args:
            launch.mode === 'node-entry'
              ? [...traceArgsFor('version'), launch.entry, '--version']
              : ['--version'],
          cwd: paths.cwd,
          env: childEnv,
          timeoutMs: opts.versionTimeoutMs,
          label: 'version',
          audit,
          secrets
        })
        cleanupRecords.push({ label: 'version', pid: r.pid ?? null, exited: true })
        checkMap.set('version', {
          name: 'version',
          status: r.ok && r.stdout ? 'pass' : 'fail',
          durationMs: r.durationMs,
          ...(r.ok && r.stdout ? {} : { reason: r.timedOut ? 'version timeout' : 'non-zero exit or empty version output' }),
          detail: {
            version: r.ok ? String(r.stdout).trim() : null,
            exitCode: r.exitCode ?? null,
            signal: r.signal ?? null,
            stdoutBytes: r.stdoutBytes ?? 0,
            stderrTail: r.stderrTail || null
          },
          ...(r.error ? { error: r.error } : {})
        })
      }

      // 2. --profile <profile> --dump-default-config
      if (opts.skipDumpConfig) {
        checkMap.set('dump_default_config', makeSkipped('dump_default_config', 'skipped by --skip-dump-config'))
      } else {
        const args =
          launch.mode === 'node-entry'
            ? [...traceArgsFor('dump-default-config'), launch.entry, '--profile', launch.profile, '--dump-default-config']
            : [...launch.fullArgs, '--dump-default-config']
        const r = await runOneShotCommand({
          command: launch.command,
          args,
          cwd: paths.cwd,
          env: childEnv,
          timeoutMs: opts.dumpConfigTimeoutMs,
          label: 'dump-default-config',
          audit,
          secrets
        })
        cleanupRecords.push({ label: 'dump-default-config', pid: r.pid ?? null, exited: true })
        if (r.ok && r.stdout) {
          writeFileSync(join(outDir, 'default-config.txt'), String(r.stdout) + '\n', 'utf8')
        }
        checkMap.set('dump_default_config', {
          name: 'dump_default_config',
          status: r.ok && r.stdout ? 'pass' : 'fail',
          durationMs: r.durationMs,
          ...(r.ok && r.stdout ? {} : { reason: r.timedOut ? 'dump-default-config timeout' : 'non-zero exit or empty output' }),
          detail: {
            exitCode: r.exitCode ?? null,
            stdoutBytes: r.stdoutBytes ?? 0,
            savedTo: r.ok && r.stdout ? join(outDir, 'default-config.txt') : null,
            stderrTail: r.stderrTail || null
          },
          ...(r.error ? { error: r.error } : {})
        })
      }

      // Shared ACP session state
      let client1 = null
      let child1 = null
      let sessionId = null
      let initResult1 = null
      let sessionCloseAttempted = false
      let skipCloseBecauseBusy = false

      const spawnAcp = (label) => {
        const args =
          launch.mode === 'node-entry'
            ? [...traceArgsFor(label), launch.entry, '--profile', launch.profile]
            : [...launch.fullArgs]
        audit.log('acp_launch', {
          label,
          command: launch.mode === 'node-entry' ? [basename(launch.command), basename(launch.entry), ...launch.fullArgs] : [launch.command, ...args],
          envKeys: Object.keys(childEnv).sort()
        })
        const child = spawn(launch.command, args, {
          cwd: paths.cwd,
          env: childEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: process.platform !== 'win32'
        })
        activeChildren.add(child)
        spawnedProcesses.push(child)
        const client = new AcpStdioClient({
          child,
          label,
          audit,
          secrets,
          permissionPolicy: opts.permissionPolicy,
          defaultTimeoutMs: opts.requestTimeoutMs
        })
        return { child, client }
      }

      const shutdownAcp = async ({ child, client }, label) => {
        const rec = await shutdownProcessTree(child, client, {
          exitTimeoutMs: opts.exitTimeoutMs,
          killGraceMs: opts.killGraceMs,
          audit
        })
        activeChildren.delete(child)
        const entry = { label, ...rec, stderrTail: redactSecrets(client.stderrTail || '', secrets) }
        cleanupRecords.push(entry)
        return entry
      }

      const openSessionOrSkip = (name, reason) =>
        checkMap.set(name, makeSkipped(name, reason))

      // 3 + 4. initialize and session/new on process 1
      const s1 = spawnAcp('acp-main')
      child1 = s1.child
      client1 = s1.client
      const initT0 = Date.now()
      try {
        initResult1 = await client1.request('initialize', buildInitializeParams(), opts.initTimeoutMs)
        const hasVersion = typeof initResult1?.protocolVersion === 'number'
        checkMap.set('acp_initialize', {
          name: 'acp_initialize',
          status: hasVersion ? 'pass' : 'fail',
          durationMs: Date.now() - initT0,
          ...(!hasVersion ? { reason: 'initialize result missing numeric protocolVersion' } : {}),
          detail: {
            protocolVersion: initResult1?.protocolVersion ?? null,
            agentInfo: redactSecrets(initResult1?.agentInfo ?? null, secrets),
            agentCapabilities: redactSecrets(initResult1?.agentCapabilities ?? null, secrets),
            authMethods: redactSecrets(initResult1?.authMethods ?? [], secrets)
          }
        })
      } catch (error) {
        checkMap.set('acp_initialize', {
          name: 'acp_initialize',
          status: 'fail',
          durationMs: Date.now() - initT0,
          reason: 'initialize request failed',
          error: serializeErrorForSummary(error, secrets)
        })
      }

      if (checkMap.get('acp_initialize').status === 'pass') {
        const newT0 = Date.now()
        try {
          const res = await client1.request('session/new', { cwd: paths.cwd, mcpServers: [] }, opts.sessionTimeoutMs)
          sessionId = typeof res?.sessionId === 'string' && res.sessionId ? res.sessionId : null
          client1.activeSessionId = sessionId
          checkMap.set('session_new', {
            name: 'session_new',
            status: sessionId ? 'pass' : 'fail',
            durationMs: Date.now() - newT0,
            ...(sessionId ? {} : { reason: 'session/new result did not include a non-empty sessionId' }),
            detail: {
              sessionId,
              configOptions: redactSecrets(res?.configOptions ?? [], secrets),
              models: redactSecrets(res?.models ?? null, secrets),
              modes: redactSecrets(res?.modes ?? null, secrets)
            }
          })
        } catch (error) {
          checkMap.set('session_new', {
            name: 'session_new',
            status: 'fail',
            durationMs: Date.now() - newT0,
            reason: 'session/new request failed',
            error: serializeErrorForSummary(error, secrets)
          })
        }
      } else {
        openSessionOrSkip('session_new', 'acp_initialize did not pass')
      }

      const sessionReady = checkMap.get('session_new')?.status === 'pass'

      // 5. Optional model config selection
      if (!opts.model) {
        checkMap.set('model_config', makeSkipped('model_config', 'no --model requested'))
      } else if (!sessionReady) {
        checkMap.set('model_config', makeSkipped('model_config', 'session_new did not pass'))
      } else {
        const mcT0 = Date.now()
        const modelRes = checkMap.get('session_new').detail.configOptions
        const resolved = resolveModelOptionValue(modelRes, opts.model)
        try {
          const setResult = await client1.request(
            'session/set_config_option',
            { sessionId, configId: resolved.configId, value: resolved.value },
            opts.requestTimeoutMs
          )
          checkMap.set('model_config', {
            name: 'model_config',
            status: 'pass',
            durationMs: Date.now() - mcT0,
            detail: { requested: opts.model, ...resolved, result: redactSecrets(setResult, secrets) }
          })
        } catch (error) {
          checkMap.set('model_config', {
            name: 'model_config',
            status: 'fail',
            durationMs: Date.now() - mcT0,
            reason: 'session/set_config_option failed',
            detail: { requested: opts.model, ...resolved },
            error: serializeErrorForSummary(error, secrets)
          })
        }
      }

      // 6. Optional model turn (never attempted or passed without a real API key)
      if (!opts.modelTurn) {
        checkMap.set('model_turn', makeSkipped('model_turn', 'not requested (use --prompt or --model-turn)'))
      } else if (!apiKeyInfo.key) {
        checkMap.set(
          'model_turn',
          makeSkipped('model_turn', 'missing API key; model turn not attempted and cannot be marked pass', {
            apiKeyProvided: false
          })
        )
      } else if (!sessionReady) {
        checkMap.set('model_turn', makeSkipped('model_turn', 'session_new did not pass'))
      } else {
        const promptText = opts.prompt || DEFAULT_MODEL_PROMPT
        const expected = opts.expect.length > 0 ? opts.expect : opts.prompt ? [] : [DEFAULT_MODEL_TOKEN]
        const mtT0 = Date.now()
        client1.resetTurn()
        try {
          const promptRes = await client1.request(
            'session/prompt',
            { sessionId, prompt: [{ type: 'text', text: promptText }] },
            opts.promptTimeoutMs
          )
          const turn = client1.snapshotTurn()
          const verdict = evaluateModelTurn({
            text: turn.text,
            stopReason: promptRes?.stopReason,
            expectedSubstrings: expected,
            expectedStopReason: opts.expectStopReason
          })
          checkMap.set('model_turn', {
            name: 'model_turn',
            status: verdict.ok ? 'pass' : 'fail',
            durationMs: Date.now() - mtT0,
            ...(verdict.ok ? {} : { reason: verdict.failures.join('; ') }),
            detail: {
              prompt: promptText,
              stopReason: promptRes?.stopReason ?? null,
              text: turn.text,
              expectedSubstrings: expected,
              expectedStopReason: opts.expectStopReason,
              usage: promptRes?.usage ?? null,
              contextUsageUpdates: turn.usageUpdates,
              failures: verdict.failures
            }
          })
        } catch (error) {
          skipCloseBecauseBusy = error?.code === 'TIMEOUT'
          const turn = client1.snapshotTurn()
          checkMap.set('model_turn', {
            name: 'model_turn',
            status: 'fail',
            durationMs: Date.now() - mtT0,
            reason: 'session/prompt failed or timed out',
            detail: { prompt: promptText, partialText: turn.text },
            error: serializeErrorForSummary(error, secrets)
          })
        }
      }

      // 7. Optional basic tool turn
      if (!opts.toolTurn) {
        checkMap.set('tool_turn', makeSkipped('tool_turn', 'not requested (use --tool-turn or --tool-prompt)'))
      } else if (!apiKeyInfo.key) {
        checkMap.set(
          'tool_turn',
          makeSkipped('tool_turn', 'missing API key; tool turn not attempted and cannot be marked pass', {
            apiKeyProvided: false
          })
        )
      } else if (!sessionReady) {
        checkMap.set('tool_turn', makeSkipped('tool_turn', 'session_new did not pass'))
      } else {
        const ttT0 = Date.now()
        const fixtureToken = `DSH_TOOL_${randomBytes(5).toString('hex').toUpperCase()}`
        const fixturePath = join(paths.cwd, opts.toolFile)
        writeFileSync(fixturePath, `DSH_TOOL_FIXTURE_TOKEN: ${fixtureToken}\n`, 'utf8')
        if (!paths.cwd.startsWith(tempRoot)) fixtureFileToRemove = fixturePath
        const toolPrompt =
          opts.toolPrompt ||
          `Read the file ${opts.toolFile} in the current working directory using your file reading tool, then reply with the exact token value after "DSH_TOOL_FIXTURE_TOKEN:" and nothing else.`
        const expected = opts.expect.length > 0 ? opts.expect : [fixtureToken]
        client1.resetTurn()
        try {
          const promptRes = await client1.request(
            'session/prompt',
            { sessionId, prompt: [{ type: 'text', text: toolPrompt }] },
            opts.promptTimeoutMs
          )
          const turn = client1.snapshotTurn()
          const verdict = evaluateToolTurn({
            text: turn.text,
            stopReason: promptRes?.stopReason,
            toolCalls: turn.toolCalls,
            expectedSubstrings: expected,
            expectedTools: opts.expectTool,
            expectedStopReason: opts.expectStopReason,
            requireToolCall: true
          })
          checkMap.set('tool_turn', {
            name: 'tool_turn',
            status: verdict.ok ? 'pass' : 'fail',
            durationMs: Date.now() - ttT0,
            ...(verdict.ok ? {} : { reason: verdict.failures.join('; ') }),
            detail: {
              prompt: toolPrompt,
              stopReason: promptRes?.stopReason ?? null,
              text: turn.text,
              toolCallCount: turn.toolCalls.length,
              toolCalls: turn.toolCalls.slice(0, 30),
              expectedSubstrings: expected,
              expectedTools: opts.expectTool,
              permissionRequests: client1.permissionRequests,
              usage: promptRes?.usage ?? null,
              failures: verdict.failures
            }
          })
        } catch (error) {
          skipCloseBecauseBusy = error?.code === 'TIMEOUT'
          const turn = client1.snapshotTurn()
          checkMap.set('tool_turn', {
            name: 'tool_turn',
            status: 'fail',
            durationMs: Date.now() - ttT0,
            reason: 'tool session/prompt failed or timed out',
            detail: { prompt: toolPrompt, partialText: turn.text, toolCallCount: turn.toolCalls.length },
            error: serializeErrorForSummary(error, secrets)
          })
        }
      }

      // 8. session/close on process 1
      if (!sessionReady) {
        checkMap.set('session_close', makeSkipped('session_close', 'session_new did not pass'))
      } else if (skipCloseBecauseBusy) {
        checkMap.set('session_close', makeSkipped('session_close', 'a prompt timed out; session may still be busy and will be terminated by process cleanup'))
      } else if (client1.exited) {
        checkMap.set('session_close', makeSkipped('session_close', 'ACP process already exited'))
      } else {
        const closeCapable =
          initResult1?.agentCapabilities?.sessionCapabilities === undefined ||
          Boolean(initResult1?.agentCapabilities?.sessionCapabilities?.close)
        const scT0 = Date.now()
        try {
          const closeRes = await client1.request('session/close', { sessionId }, opts.requestTimeoutMs)
          sessionCloseAttempted = true
          checkMap.set('session_close', {
            name: 'session_close',
            status: 'pass',
            durationMs: Date.now() - scT0,
            detail: { capabilityAdvertised: closeCapable, result: redactSecrets(closeRes ?? {}, secrets) }
          })
        } catch (error) {
          if (error instanceof AcpRpcError && isMethodNotFoundError(error)) {
            checkMap.set('session_close', {
              name: 'session_close',
              status: 'skipped',
              durationMs: Date.now() - scT0,
              reason: 'protocol method not supported (raw error preserved)',
              protocolUnsupported: true,
              error: serializeErrorForSummary(error, secrets)
            })
          } else {
            checkMap.set('session_close', {
              name: 'session_close',
              status: 'fail',
              durationMs: Date.now() - scT0,
              reason: 'session/close failed',
              error: serializeErrorForSummary(error, secrets)
            })
          }
        }
      }

      // Shut down process 1 before cross-restart resume so session is not active in two processes.
      log('stopping primary ACP process')
      const mainCleanup = await shutdownAcp({ child: child1, client: client1 }, 'acp-main')
      log(`primary ACP process exited=${mainCleanup.exited}`)

      // 9. Cross-restart session/resume in a fresh ACP process
      if (!opts.resume && !opts.resumeSessionId) {
        checkMap.set('session_resume', makeSkipped('session_resume', 'not requested (use --resume)'))
      } else if (!sessionId && !opts.resumeSessionId) {
        checkMap.set('session_resume', makeSkipped('session_resume', 'no sessionId available from session/new and no --resume-session-id given'))
      } else {
        const targetId = opts.resumeSessionId || sessionId
        const resumeT0 = Date.now()
        let s2 = null
        try {
          s2 = spawnAcp('acp-resume')
          const rInit = await s2.client.request('initialize', buildInitializeParams(), opts.initTimeoutMs)
          try {
            const resumeRes = await s2.client.request(
              'session/resume',
              { sessionId: targetId, cwd: paths.cwd, mcpServers: [] },
              opts.sessionTimeoutMs
            )
            const returnedId = resumeRes && typeof resumeRes.sessionId === 'string' ? resumeRes.sessionId : null
            const idOk = !returnedId || returnedId === targetId
            checkMap.set('session_resume', {
              name: 'session_resume',
              status: idOk ? 'pass' : 'fail',
              durationMs: Date.now() - resumeT0,
              ...(idOk ? {} : { reason: `session/resume returned mismatched sessionId ${returnedId}` }),
              detail: {
                requestedSessionId: targetId,
                returnedSessionId: returnedId,
                resumedAcrossProcesses: mainCleanup.exited,
                protocolVersion: rInit?.protocolVersion ?? null,
                configOptions: redactSecrets(resumeRes?.configOptions ?? null, secrets),
                rawResultKeys: resumeRes && typeof resumeRes === 'object' ? Object.keys(resumeRes) : []
              }
            })
          } catch (error) {
            if (error instanceof AcpRpcError && isMethodNotFoundError(error)) {
              checkMap.set('session_resume', {
                name: 'session_resume',
                status: 'skipped',
                durationMs: Date.now() - resumeT0,
                reason: 'session/resume method not supported by runtime (raw error preserved)',
                protocolUnsupported: true,
                error: serializeErrorForSummary(error, secrets)
              })
            } else {
              checkMap.set('session_resume', {
                name: 'session_resume',
                status: 'fail',
                durationMs: Date.now() - resumeT0,
                reason: 'session/resume failed (no silent fallback to session/new)',
                detail: { requestedSessionId: targetId, resumedAcrossProcesses: mainCleanup.exited },
                error: serializeErrorForSummary(error, secrets)
              })
            }
          }
          if (!s2.client.exited) {
            try {
              await s2.client.request('session/close', { sessionId: targetId }, Math.min(opts.requestTimeoutMs, 10_000))
            } catch (closeErr) {
              audit.log('resume_session_close_best_effort_failed', { message: String(closeErr?.message || closeErr) })
            }
          }
        } catch (error) {
          checkMap.set('session_resume', {
            name: 'session_resume',
            status: 'fail',
            durationMs: Date.now() - resumeT0,
            reason: 'fresh ACP process failed initialize before session/resume',
            detail: { requestedSessionId: targetId },
            error: serializeErrorForSummary(error, secrets)
          })
        } finally {
          if (s2) await shutdownAcp(s2, 'acp-resume')
        }
      }
    }

    try {
      await Promise.race([body(), overallGuard])
    } catch (error) {
      for (const name of CHECK_ORDER) {
        if (!checkMap.has(name)) {
          checkMap.set(
            name,
            makeSkipped(name, overallTimedOut ? 'overall timeout reached' : `aborted by fatal error: ${error?.message || error}`)
          )
        }
      }
      checkMap.set('run_fatal_error', {
        name: 'run_fatal_error',
        status: 'fail',
        durationMs: Date.now() - startedAtMs,
        error: serializeErrorForSummary(error, secrets)
      })
    } finally {
      clearTimeout(overallTimer)
      // Ensure no lingering children survive even if a scenario threw unexpectedly.
      for (const child of spawnedProcesses) {
        if (child.exitCode === null && child.signalCode === null) {
          const rec = await shutdownProcessTree(child, null, {
            exitTimeoutMs: 0,
            killGraceMs: Math.min(opts.killGraceMs, 2000),
            audit
          })
          activeChildren.delete(child)
          cleanupRecords.push({ label: 'emergency-cleanup', ...rec })
        }
      }
      for (const child of spawnedProcesses) activeChildren.delete(child)

      if (fixtureFileToRemove && !opts.keepTemp) {
        try {
          unlinkSync(fixtureFileToRemove)
        } catch {
          // already gone
        }
      }

      // Aggregate dynamic package trace before temp removal.
      let packageTraceSummary = { enabled: Boolean(opts.packageTrace), uniquePackageCount: 0, packages: [], byLabel: {} }
      const traceTexts = {}
      for (const [label, filePath] of traceFiles) {
        if (existsSync(filePath)) {
          try {
            traceTexts[label] = readFileSync(filePath, 'utf8')
          } catch {
            traceTexts[label] = ''
          }
        }
      }
      packageTraceSummary = summarizePackageTrace(traceTexts)
      packageTraceSummary.enabled = Boolean(opts.packageTrace)
      if (opts.packageTrace) {
        writeFileSync(
          join(outDir, 'package-trace.json'),
          JSON.stringify(packageTraceSummary, null, 2) + '\n',
          'utf8'
        )
      }

      const processRecords = cleanupRecords
        .filter((r) => r.pid !== null && r.pid !== undefined)
        .map((r) => ({
          label: r.label,
          pid: r.pid,
          exited: r.exited !== false,
          exitCode: r.exitCode ?? null,
          signalCode: r.signalCode ?? null,
          signals: r.signals ?? [],
          pidStillAlive: isPidAlive(r.pid),
          groupStillAlive: isGroupAlive(r.pid)
        }))
      const processCleanupOk =
        cleanupRecords.length > 0 &&
        processRecords.every((p) => p.exited && !p.pidStillAlive && !p.groupStillAlive)
      checkMap.set('process_cleanup', {
        name: 'process_cleanup',
        status: processCleanupOk ? 'pass' : 'fail',
        durationMs: 0,
        ...(processCleanupOk ? {} : { reason: 'one or more spawned processes or process groups are still alive' }),
        detail: { processes: processRecords }
      })

      const checks = [
        ...CHECK_ORDER.filter((name) => checkMap.has(name)).map((name) => checkMap.get(name)),
        ...[...checkMap.keys()].filter((k) => !CHECK_ORDER.includes(k)).map((k) => checkMap.get(k))
      ]
      const counts = { pass: 0, fail: 0, skipped: 0 }
      for (const c of checks) counts[c.status] = (counts[c.status] || 0) + 1

      let tempCleanedUp = false
      if (!opts.keepTemp) {
        try {
          rmSync(tempRoot, { recursive: true, force: true })
          tempCleanedUp = !existsSync(tempRoot)
        } catch {
          tempCleanedUp = false
        }
      }

      audit.log('cleanup_done', { tempRoot, tempCleanedUp, counts, processCleanupOk })
      await audit.close()

      const sessionCheck = checks.find((c) => c.name === 'session_new')
      const initCheck = checks.find((c) => c.name === 'acp_initialize')
      const status = counts.fail === 0 ? 'pass' : 'fail'
      const summary = {
        schemaVersion: 1,
        script: SCRIPT_NAME,
        specRef: 'docs/TK_MONEY_V1.5_EMBEDDED_DSH_SOLUTION_V1.0.md (phase 0, phase 5)',
        startedAt: new Date(startedAtMs).toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAtMs,
        status,
        exitCode: status === 'pass' ? 0 : 1,
        counts,
        runtime: {
          mode: launch.mode,
          command: launch.mode === 'node-entry' ? launch.command : launch.command,
          entry: launch.entry,
          profile: launch.profile,
          launchArgs: launch.mode === 'node-entry' ? [launch.entry, '--profile', launch.profile] : ['--profile', launch.profile],
          runtimeDir: launch.runtimeDir,
          manifest: launch.manifest
            ? { package: launch.manifest.package ?? null, version: launch.manifest.version ?? null, platform: launch.manifest.platform ?? null, node: launch.manifest.node ?? null }
            : null,
          platform: process.platform,
          arch: process.arch
        },
        auth: {
          apiKeyProvided: Boolean(apiKeyInfo.key),
          keySource: apiKeyInfo.source,
          baseUrlProvided: Boolean(baseUrl)
        },
        isolation: {
          tempRoot,
          dataDir: paths.dataDir,
          dshHome: paths.dshHome,
          agentsHome: paths.agentsHome,
          cwd: paths.cwd,
          keepTemp: opts.keepTemp,
          tempCleanedUp
        },
        protocol: initCheck?.detail
          ? {
              protocolVersion: initCheck.detail.protocolVersion,
              agentInfo: initCheck.detail.agentInfo,
              agentCapabilities: initCheck.detail.agentCapabilities,
              authMethods: initCheck.detail.authMethods
            }
          : null,
        session: {
          sessionId: sessionCheck?.detail?.sessionId ?? null,
          resumeRequested: Boolean(opts.resume || opts.resumeSessionId)
        },
        packageTrace: {
          enabled: packageTraceSummary.enabled,
          uniquePackageCount: packageTraceSummary.uniquePackageCount,
          file: opts.packageTrace ? join(outDir, 'package-trace.json') : null
        },
        checks,
        artifacts: {
          summary: join(outDir, 'summary.json'),
          audit: join(outDir, 'audit.jsonl'),
          defaultConfig: existsSync(join(outDir, 'default-config.txt')) ? join(outDir, 'default-config.txt') : null,
          packageTrace: opts.packageTrace ? join(outDir, 'package-trace.json') : null
        }
      }
      writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8')
      summaryWritten = true
      process.stdout.write(JSON.stringify(summary, null, 2) + '\n')
      return { summary, exitCode: summary.exitCode }
    }
  } catch (fatalError) {
    killAllActiveChildrenSync()
    for (const child of [...activeChildren]) {
      try {
        await waitForChildExit(child, 2000)
      } catch {
        // ignore
      }
      activeChildren.delete(child)
    }
    let tempCleanedUp = false
    if (!opts.keepTemp) {
      try {
        rmSync(tempRoot, { recursive: true, force: true })
        tempCleanedUp = !existsSync(tempRoot)
      } catch {
        tempCleanedUp = false
      }
    }
    if (audit) await audit.close()
    let fatalSummary = null
    if (!summaryWritten) {
      fatalSummary = {
        schemaVersion: 1,
        script: SCRIPT_NAME,
        startedAt: new Date(startedAtMs).toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAtMs,
        status: 'fail',
        exitCode: 1,
        error: serializeErrorForSummary(fatalError, secrets),
        isolation: { tempRoot, tempCleanedUp }
      }
      try {
        const targetDir = opts.out
          ? resolve(opts.out)
          : join(tmpdir(), 'dsh-headless-acceptance', timestampSlug())
        mkdirSync(targetDir, { recursive: true })
        writeFileSync(join(targetDir, 'summary.json'), JSON.stringify(fatalSummary, null, 2) + '\n', 'utf8')
        fatalSummary.artifacts = { summary: join(targetDir, 'summary.json') }
      } catch {
        // still emit JSON summary on stdout
      }
      process.stdout.write(JSON.stringify(fatalSummary, null, 2) + '\n')
    }
    return { summary: fatalSummary, exitCode: 1 }
  }
}

// ---------------------------------------------------------------------------
// Entry point (only when executed directly, never on Vitest import)
// ---------------------------------------------------------------------------

const isDirectRun = (() => {
  try {
    return Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
})()

if (isDirectRun) {
  const cleanupAndExit = (code) => {
    killAllActiveChildrenSync()
    process.exit(code)
  }
  process.on('SIGINT', () => cleanupAndExit(130))
  process.on('SIGTERM', () => cleanupAndExit(143))
  process.on('exit', killAllActiveChildrenSync)

  let parsed
  try {
    parsed = parseArgs(process.argv.slice(2))
  } catch (err) {
    process.stderr.write(`[${SCRIPT_NAME}] argument error: ${err instanceof Error ? err.message : String(err)}\n`)
    process.stderr.write(`Run with --help for usage.\n`)
    process.exit(2)
  }
  if (parsed.help) {
    process.stdout.write(usage() + '\n')
    process.exit(0)
  }
  runAcceptance(parsed)
    .then((res) => {
      process.exit(res.exitCode)
    })
    .catch((err) => {
      process.stderr.write(`[${SCRIPT_NAME}] fatal: ${err instanceof Error ? err.stack || err.message : String(err)}\n`)
      process.exit(1)
    })
}
