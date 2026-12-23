import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

interface AcceptanceCheck {
  name: string
  status: 'pass' | 'fail' | 'skipped'
  reason?: string
  error?: Record<string, unknown>
  detail?: Record<string, any>
}

interface AcceptanceSummary {
  status: 'pass' | 'fail'
  exitCode: number
  counts: { pass: number; fail: number; skipped: number }
  checks: AcceptanceCheck[]
  protocol: Record<string, any> | null
  auth: { apiKeyProvided: boolean; keySource: string | null; baseUrlProvided: boolean }
  isolation: { tempRoot: string; tempCleanedUp: boolean; dshHome: string; dataDir: string }
  artifacts: { summary: string; audit: string }
  error?: Record<string, unknown>
}

interface HeadlessScriptModule {
  ACP_PROTOCOL_VERSION: number
  parseArgs(argv: string[]): Record<string, any>
  sanitizeArgvForLog(argv: string[]): string[]
  redactSecrets(value: unknown, secrets?: string[], placeholder?: string): any
  serializeErrorForSummary(error: unknown, secrets?: string[]): Record<string, unknown>
  resolveApiKey(opts: Record<string, any>, env?: Record<string, string | undefined>): { key: string | null; source: string | null }
  buildChildEnv(baseEnv: Record<string, string>, paths: Record<string, string>, credentials?: Record<string, string>): Record<string, string>
  buildInitializeParams(): Record<string, any>
  resolveRuntimeLaunch(opts: Record<string, any>, repoRoot?: string): Record<string, any>
  resolveModelOptionValue(configOptions: unknown[], requestedModel: string): { configId: string; value: unknown; matched: boolean }
  evaluateModelTurn(input: Record<string, any>): { ok: boolean; failures: string[] }
  evaluateToolTurn(input: Record<string, any>): { ok: boolean; failures: string[] }
  isMethodNotFoundError(error: unknown): boolean
  summarizePackageTrace(traceTexts: Record<string, string>): { uniquePackageCount: number; packages: string[]; byLabel: Record<string, { packageCount: number; packages: string[] }> }
}

const scriptUrl = new URL('../../../scripts/dsh-headless-acceptance.mjs', import.meta.url)
const repoRoot = resolve(dirnameOf(fileURLToPath(import.meta.url)), '..', '..', '..')
const defaultRuntimeDir = join(repoRoot, 'resources', 'dsh-runtime')
const realRuntimeAvailable =
  process.platform === 'darwin' && existsSync(join(defaultRuntimeDir, 'manifest.json'))

function dirnameOf(p: string): string {
  return resolve(p, '..')
}

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

async function loadScript(): Promise<HeadlessScriptModule> {
  return (await import(scriptUrl.href)) as HeadlessScriptModule
}

function runScriptCli(
  args: string[],
  envOverrides: Record<string, string> = {},
  timeoutMs = 120_000
): { exitCode: number | null; stdout: string; stderr: string; summary: AcceptanceSummary; parsedFromStdout: boolean } {
  const res = spawnSync(process.execPath, [fileURLToPath(scriptUrl), ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: {
      PATH: process.env.PATH || '',
      HOME: process.env.HOME || '',
      TMPDIR: process.env.TMPDIR || tmpdir(),
      ...envOverrides
    }
  })
  const stdout = res.stdout || ''
  const stderr = res.stderr || ''
  const parsed = JSON.parse(stdout) as AcceptanceSummary
  return {
    exitCode: res.status,
    stdout,
    stderr,
    summary: parsed,
    parsedFromStdout: true
  }
}

function findCheck(summary: AcceptanceSummary, name: string): AcceptanceCheck {
  const found = summary.checks.find((c) => c.name === name)
  if (!found) throw new Error(`check ${name} missing from summary`)
  return found
}

describe('dsh-headless-acceptance parseArgs and pure helpers', () => {
  it('parses defaults, repeated assertions, and scenario implication flags', async () => {
    const s = await loadScript()
    const defaults = s.parseArgs([])
    expect(defaults.profile).toBe('acp')
    expect(defaults.permissionPolicy).toBe('allow')
    expect(defaults.packageTrace).toBe(true)
    expect(defaults.resume).toBe(false)
    expect(defaults.modelTurn).toBe(false)
    expect(defaults.toolTurn).toBe(false)
    expect(defaults.initTimeoutMs).toBeGreaterThanOrEqual(60_000)

    const opts = s.parseArgs([
      '--out',
      '/tmp/out-a',
      '--prompt',
      'hello model',
      '--expect',
      'A',
      '--expect',
      'B',
      '--tool-prompt',
      'read fixture',
      '--api-key-env',
      'MY_DSH_KEY',
      '--base-url',
      'https://example.invalid/anthropic',
      '--resume',
      '--permission-policy',
      'cancel',
      '--session-timeout-ms',
      '12345',
      '--no-package-trace'
    ])
    expect(opts.out).toBe('/tmp/out-a')
    expect(opts.modelTurn).toBe(true)
    expect(opts.toolTurn).toBe(true)
    expect(opts.expect).toEqual(['A', 'B'])
    expect(opts.apiKeyEnv).toBe('MY_DSH_KEY')
    expect(opts.resume).toBe(true)
    expect(opts.permissionPolicy).toBe('cancel')
    expect(opts.sessionTimeoutMs).toBe(12345)
    expect(opts.packageTrace).toBe(false)
  })

  it('rejects invalid flags, missing values, bad timeouts, and path-traversal tool filenames', async () => {
    const s = await loadScript()
    expect(() => s.parseArgs(['--unknown-flag'])).toThrow(/unknown option/)
    expect(() => s.parseArgs(['--out'])).toThrow(/missing value for --out/)
    expect(() => s.parseArgs(['--session-timeout-ms', '0'])).toThrow(/positive number/)
    expect(() => s.parseArgs(['--permission-policy', 'yolo'])).toThrow(/allow or cancel/)
    expect(() => s.parseArgs(['--tool-file', '../outside.txt'])).toThrow(/plain filename/)
    expect(() => s.parseArgs(['--tool-file', 'sub/dir.txt'])).toThrow(/plain filename/)
  })

  it('redacts secret values and sensitive fields without dropping raw protocol error structure', async () => {
    const s = await loadScript()
    const secret = 'sk-testsecret1234567890ABCDEF'
    const redacted = s.redactSecrets(
      {
        nested: `prefix ${secret} suffix`,
        apiKey: 'short',
        DEEPSEEK_API_KEY: 'another-key',
        env: { FOO_TOKEN: 'abc123', NORMAL: 'val' },
        mcpServers: [{ name: 'mcp', env: [{ name: 'TOKEN', value: 'tokval' }], headers: { Authorization: 'Bearer xyz' } }],
        normal: 42
      },
      [secret]
    )
    expect(redacted.nested).not.toContain(secret)
    expect(redacted.apiKey).toBe('[REDACTED]')
    expect(redacted.DEEPSEEK_API_KEY).toBe('[REDACTED]')
    expect(redacted.env).toEqual({ FOO_TOKEN: '[REDACTED]', NORMAL: '[REDACTED]' })
    expect(redacted.mcpServers[0].env[0].value).toBe('[REDACTED]')
    expect(redacted.mcpServers[0].headers.Authorization).toBe('[REDACTED]')
    expect(redacted.normal).toBe(42)

    const circular: Record<string, unknown> = { label: 'ok' }
    circular.self = circular
    expect((s.redactSecrets(circular, []) as Record<string, unknown>).self).toBe('[CIRCULAR]')

    expect(s.sanitizeArgvForLog(['--api-key', secret, '--api-key=' + secret, '--resume'])).toEqual([
      '--api-key',
      '[REDACTED]',
      '--api-key=[REDACTED]',
      '--resume'
    ])

    const rpcErr = new (await import(scriptUrl.href)).AcpRpcError('session/resume', {
      code: -32000,
      message: `failed with ${secret}`,
      data: { marker: 'keep-me', apiKey: secret }
    })
    const errSummary = s.serializeErrorForSummary(rpcErr, [secret])
    expect(errSummary.code).toBe(-32000)
    expect(errSummary.data).toEqual({ marker: 'keep-me', apiKey: '[REDACTED]' })
    expect(JSON.stringify(errSummary)).not.toContain(secret)
  })

  it('resolves API key precedence without reading files and builds an allowlisted child env', async () => {
    const s = await loadScript()
    expect(s.resolveApiKey({}, { DEEPSEEK_API_KEY: 'env-key' })).toEqual({ key: 'env-key', source: 'env:DEEPSEEK_API_KEY' })
    expect(s.resolveApiKey({ apiKey: 'arg-key' }, { DEEPSEEK_API_KEY: 'env-key' }).key).toBe('arg-key')
    expect(s.resolveApiKey({ apiKeyEnv: 'CUSTOM_KEY' }, { CUSTOM_KEY: 'custom-val' })).toEqual({
      key: 'custom-val',
      source: 'api-key-env:CUSTOM_KEY'
    })
    expect(s.resolveApiKey({ apiKeyEnv: 'MISSING_KEY' }, {}).key).toBeNull()

    const childEnv = s.buildChildEnv(
      {
        PATH: '/usr/bin',
        HOME: '/Users/test',
        NODE_OPTIONS: '--inspect=0.0.0.0:9229',
        OTHER_PROVIDER_KEY: 'leak-me',
        DEEPSEEK_API_KEY: 'ambient-env-key'
      },
      { dshHome: '/tmp/home', agentsHome: '/tmp/agents', dataDir: '/tmp/ade' },
      { apiKey: 'explicit-key' }
    )
    expect(childEnv.PATH).toBe('/usr/bin')
    expect(childEnv.DSH_HOME).toBe('/tmp/home')
    expect(childEnv.DSH_AGENTS_HOME).toBe('/tmp/agents')
    expect(childEnv.ADE_DATA_DIR).toBe('/tmp/ade')
    expect(childEnv.DEEPSEEK_API_KEY).toBe('explicit-key')
    expect(childEnv.NODE_OPTIONS).toBeUndefined()
    expect(childEnv.OTHER_PROVIDER_KEY).toBeUndefined()
    expect(childEnv.ambient).toBeUndefined()

    const noKeyEnv = s.buildChildEnv({ PATH: '/usr/bin', DEEPSEEK_API_KEY: 'ambient' }, { dshHome: '/a', agentsHome: '/b', dataDir: '/c' }, {})
    expect(noKeyEnv.DEEPSEEK_API_KEY).toBeUndefined()
  })

  it('builds ACP v1 initialize params and resolves the --profile acp launch command', async () => {
    const s = await loadScript()
    const init = s.buildInitializeParams()
    expect(s.ACP_PROTOCOL_VERSION).toBe(1)
    expect(init.protocolVersion).toBe(1)
    expect(init.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false })

    const fakeRuntime = makeTempDir('dsh-fake-rt-')
    mkdirSync(join(fakeRuntime, 'custom'), { recursive: true })
    writeFileSync(join(fakeRuntime, 'custom', 'bin.js'), '// fake entry\n')
    writeFileSync(join(fakeRuntime, 'node'), 'not-a-real-node-but-exists\n')
    writeFileSync(
      join(fakeRuntime, 'manifest.json'),
      JSON.stringify({ entry: 'custom/bin.js', version: '0.0.0-fake', package: '@deepseek-ai/dsh', platform: 'darwin-x64' })
    )
    const launch = s.resolveRuntimeLaunch({ runtimeDir: fakeRuntime, profile: 'acp' }, repoRoot)
    expect(launch.entry).toBe(join(fakeRuntime, 'custom', 'bin.js'))
    expect(launch.nodeExecutable).toBe(join(fakeRuntime, 'node'))
    expect(launch.launchArgs).toEqual([join(fakeRuntime, 'custom', 'bin.js'), '--profile', 'acp'])
    expect(launch.manifest.version).toBe('0.0.0-fake')

    const customLaunch = s.resolveRuntimeLaunch({ runtimeDir: fakeRuntime, node: process.execPath }, repoRoot)
    expect(customLaunch.nodeExecutable).toBe(process.execPath)
    expect(s.resolveRuntimeLaunch({ dshCmd: 'dsh' }, repoRoot).command).toBe('dsh')
    expect(() => s.resolveRuntimeLaunch({ runtimeDir: makeTempDir('empty-rt-') }, repoRoot)).toThrow(/DSH entry not found/)
  })

  it('resolves DSH grouped model options and evaluates turn assertions strictly', async () => {
    const s = await loadScript()
    const configOptions = [
      {
        id: 'model',
        category: 'model',
        type: 'select',
        currentValue: '["deepseek-official","deepseek-v4-flash"]',
        options: [
          {
            group: 'deepseek-official',
            name: 'DeepSeek API',
            options: [
              { value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' },
              { value: '["deepseek-official","deepseek-v4-pro"]', name: 'deepseek-v4-pro' }
            ]
          }
        ]
      }
    ]
    const tuple = '["deepseek-official","deepseek-v4-pro"]'
    expect(s.resolveModelOptionValue(configOptions, tuple).value).toBe(tuple)
    expect(s.resolveModelOptionValue(configOptions, 'deepseek-v4-pro').value).toBe(tuple)
    expect(s.resolveModelOptionValue(configOptions, 'deepseek-official/deepseek-v4-pro').value).toBe(tuple)
    expect(s.resolveModelOptionValue(configOptions, 'custom-model').value).toBe('custom-model')

    expect(
      s.evaluateModelTurn({ text: 'DSH_ACCEPTANCE_OK', stopReason: 'end_turn', expectedSubstrings: ['DSH_ACCEPTANCE_OK'] }).ok
    ).toBe(true)
    expect(
      s.evaluateModelTurn({ text: '', stopReason: 'end_turn', expectedSubstrings: [] }).ok
    ).toBe(false)
    expect(
      s.evaluateModelTurn({ text: 'ok', stopReason: 'cancelled', expectedSubstrings: ['ok'] }).ok
    ).toBe(false)

    const toolOk = s.evaluateToolTurn({
      text: 'TOKEN123',
      stopReason: 'end_turn',
      toolCalls: [{ toolCallId: 't1', title: 'Read File', kind: 'read' }],
      expectedSubstrings: ['TOKEN123'],
      expectedTools: ['read']
    })
    expect(toolOk.ok).toBe(true)
    expect(
      s.evaluateToolTurn({ text: 'TOKEN123', stopReason: 'end_turn', toolCalls: [], expectedSubstrings: ['TOKEN123'] }).ok
    ).toBe(false)

    expect(s.isMethodNotFoundError({ code: -32601, message: 'Method not found' })).toBe(true)
    expect(s.isMethodNotFoundError({ code: -32602, message: 'session is already active' })).toBe(false)

    const traced = s.summarizePackageTrace({
      main: '/r/node_modules/@deepseek-ai/dsh/lib/bin.js\n/r/node_modules/zod/lib/index.js\n/r/node_modules/zod/lib/other.js\n',
      resume: '/r/node_modules/@deepseek-ai/dsh/lib/acp.js\n/r/node_modules/js-yaml/index.js\n'
    })
    expect(traced.uniquePackageCount).toBe(3)
    expect(traced.packages).toEqual(['@deepseek-ai/dsh', 'js-yaml', 'zod'])
    expect(traced.byLabel.main.packageCount).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// Fake ACP server integration (fast, local, no network or model)
// ---------------------------------------------------------------------------

function writeFakeRuntime(mode: 'resume-not-found' | 'resume-fail' | 'hang-session-new') {
  const dir = makeTempDir(`dsh-fake-${mode}-`)
  const serverSource = [
    "import { spawn } from 'node:child_process'",
    "import { writeFileSync } from 'node:fs'",
    "import { createInterface } from 'node:readline'",
    "import { fileURLToPath } from 'node:url'",
    `const MODE = ${JSON.stringify(mode)}`,
    "let grandchild = null",
    "if (MODE === 'hang-session-new') {",
    "  grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })",
    "  writeFileSync(fileURLToPath(new URL('./grandchild.pid', import.meta.url)), String(grandchild.pid))",
    "}",
    "process.stdin.on('end', () => process.exit(0))",
    'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })',
    'rl.on(\'line\', (line) => {',
    '  if (!line.trim()) return',
    '  const m = JSON.parse(line)',
    '  if (!m.method) return',
    '  if (m.method === "initialize") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "fake-acp", version: "0" }, agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } }, authMethods: [] } }) + "\\n")',
    '  } else if (m.method === "session/new") {',
    '    if (MODE === "hang-session-new") return',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "fake-sess-1", configOptions: [] } }) + "\\n")',
    '  } else if (m.method === "session/close") {',
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\\n")',
    '  } else if (m.method === "session/resume") {',
    '    if (MODE === "resume-not-found") {',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found: session/resume", data: { marker: "raw-detail-xyz", apiKey: "should-be-redacted" } } }) + "\\n")',
    '    } else {',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "session store corrupted", data: { token: "super-secret-token-9999" } } }) + "\\n")',
    '    }',
    '  }',
    '})',
    ''
  ].join('\n')
  writeFileSync(join(dir, 'fake-bin.js'), serverSource, 'utf8')
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({ entry: 'fake-bin.js', version: 'fake-0', platform: 'darwin-x64' }),
    'utf8'
  )
  return dir
}

describe('dsh-headless-acceptance failure, timeout, and error-preservation semantics (fake ACP)', () => {
  it('reports session/resume -32601 as skipped with raw error preserved and redacted secrets', () => {
    const fakeDir = writeFakeRuntime('resume-not-found')
    const out = join(makeTempDir('dsh-out-'), 'evidence')
    const r = runScriptCli([
      '--runtime-dir', fakeDir,
      '--node', process.execPath,
      '--skip-version',
      '--skip-dump-config',
      '--resume',
      '--out', out,
      '--quiet'
    ])
    expect(r.exitCode).toBe(0)
    expect(r.summary.status).toBe('pass')
    expect(findCheck(r.summary, 'acp_initialize').status).toBe('pass')
    expect(findCheck(r.summary, 'session_new').status).toBe('pass')
    const resume = findCheck(r.summary, 'session_resume')
    expect(resume.status).toBe('skipped')
    expect(resume.error).toMatchObject({
      code: -32601,
      message: 'Method not found: session/resume'
    })
    expect(resume.error?.data).toEqual({ marker: 'raw-detail-xyz', apiKey: '[REDACTED]' })
    expect(r.summary.isolation.tempCleanedUp).toBe(true)
  })

  it('fails non-support resume errors with exit code 1 and never leaks secret strings into summary or audit', () => {
    const fakeDir = writeFakeRuntime('resume-fail')
    const out = join(makeTempDir('dsh-out-'), 'evidence')
    const secret = 'super-secret-token-9999'
    const ambientKey = 'sk-ambient-fake-key-1234567890abcdef'
    const r = runScriptCli([
      '--runtime-dir', fakeDir,
      '--node', process.execPath,
      '--skip-version',
      '--skip-dump-config',
      '--resume',
      '--out', out,
      '--quiet'
    ], { DEEPSEEK_API_KEY: ambientKey })
    // Ambient DEEPSEEK_API_KEY is forwarded to the child env, but no model/tool prompt was
    // requested, so no model call happens; it also verifies secret scrubbing end-to-end.
    expect(r.exitCode).toBe(1)
    expect(r.summary.status).toBe('fail')
    const resume = findCheck(r.summary, 'session_resume')
    expect(resume.status).toBe('fail')
    expect(resume.error).toMatchObject({ code: -32000, message: 'session store corrupted' })
    expect(resume.error?.data).toEqual({ token: '[REDACTED]' })
    expect(JSON.stringify(r.summary)).not.toContain(secret)
    expect(JSON.stringify(r.summary)).not.toContain(ambientKey)
    const auditText = readFileSync(r.summary.artifacts.audit, 'utf8')
    expect(auditText).not.toContain(secret)
    expect(auditText).not.toContain(ambientKey)
    expect(r.summary.auth.apiKeyProvided).toBe(true)
  })

  it('enforces strict request timeout, fails the check, and kills the whole process tree including grandchildren', { timeout: 20_000 }, async () => {
    const fakeDir = writeFakeRuntime('hang-session-new')
    const out = join(makeTempDir('dsh-out-'), 'evidence')
    const t0 = Date.now()
    const r = runScriptCli([
      '--runtime-dir', fakeDir,
      '--node', process.execPath,
      '--skip-version',
      '--skip-dump-config',
      '--resume',
      '--session-timeout-ms', '1200',
      '--request-timeout-ms', '1000',
      '--exit-timeout-ms', '400',
      '--kill-grace-ms', '300',
      '--out', out,
      '--quiet'
    ], {}, 30_000)
    const elapsed = Date.now() - t0
    expect(elapsed).toBeLessThan(20_000)
    expect(r.exitCode).toBe(1)
    expect(r.summary.status).toBe('fail')
    expect(findCheck(r.summary, 'acp_initialize').status).toBe('pass')
    const sessionNew = findCheck(r.summary, 'session_new')
    expect(sessionNew.status).toBe('fail')
    expect(sessionNew.error).toMatchObject({ code: 'TIMEOUT', timeoutMs: 1200 })
    expect(findCheck(r.summary, 'session_resume').status).toBe('skipped')
    expect(findCheck(r.summary, 'process_cleanup').status).toBe('pass')
    expect(findCheck(r.summary, 'process_cleanup').detail?.processes.every((p: { exited: boolean }) => p.exited)).toBe(true)

    const grandchildPid = Number(readFileSync(join(fakeDir, 'grandchild.pid'), 'utf8').trim())
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true)
    let alive = true
    for (let i = 0; i < 30; i++) {
      try {
        process.kill(grandchildPid, 0)
      } catch {
        alive = false
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(alive).toBe(false)
  })

  it('fails with exit code 1 and machine-readable summary when runtime entry does not exist', () => {
    const out = join(makeTempDir('dsh-out-'), 'evidence')
    const r = runScriptCli([
      '--entry', '/nonexistent/path/to/dsh/bin.js',
      '--out', out,
      '--quiet'
    ])
    expect(r.exitCode).toBe(1)
    expect(r.summary.status).toBe('fail')
    expect(r.summary.error).toBeTruthy()
    expect(JSON.stringify(r.summary.error)).toMatch(/DSH entry not found/)
  })
})

// ---------------------------------------------------------------------------
// Real staged DSH runtime (no API key required; never claims model pass)
// ---------------------------------------------------------------------------

describe.runIf(realRuntimeAvailable)('dsh-headless-acceptance against staged DSH runtime (no API key)', () => {
  it('completes --version, dump-default-config, initialize, session/new, close and cross-process resume while skipping model turns', () => {
    const out = join(makeTempDir('dsh-real-out-'), 'evidence')
    const manifest = JSON.parse(readFileSync(join(defaultRuntimeDir, 'manifest.json'), 'utf8'))
    const r = runScriptCli(
      ['--resume', '--prompt', 'this prompt must NOT run without an API key', '--tool-turn', '--out', out, '--quiet'],
      { DEEPSEEK_API_KEY: '', DEEPSEEK_BASE_URL: '' },
      180_000
    )
    expect(r.exitCode).toBe(0)
    expect(r.summary.status).toBe('pass')
    expect(r.summary.auth.apiKeyProvided).toBe(false)
    expect(findCheck(r.summary, 'version').status).toBe('pass')
    expect(findCheck(r.summary, 'version').detail?.version).toBe(manifest.version)
    expect(findCheck(r.summary, 'dump_default_config').status).toBe('pass')
    expect(findCheck(r.summary, 'acp_initialize').status).toBe('pass')
    expect(r.summary.protocol?.protocolVersion).toBe(1)
    expect(r.summary.protocol?.agentInfo?.name).toBe('deepseek-harness-acp')
    expect(findCheck(r.summary, 'session_new').status).toBe('pass')
    expect(findCheck(r.summary, 'session_close').status).toBe('pass')
    expect(findCheck(r.summary, 'session_resume').status).toBe('pass')
    expect(findCheck(r.summary, 'process_cleanup').status).toBe('pass')

    const modelTurn = findCheck(r.summary, 'model_turn')
    const toolTurn = findCheck(r.summary, 'tool_turn')
    expect(modelTurn.status).toBe('skipped')
    expect(modelTurn.reason).toMatch(/missing API key/i)
    expect(toolTurn.status).toBe('skipped')
    expect(toolTurn.reason).toMatch(/missing API key/i)

    expect(r.summary.isolation.tempCleanedUp).toBe(true)
    expect(existsSync(r.summary.isolation.dshHome)).toBe(false)
    expect(existsSync(r.summary.isolation.dataDir)).toBe(false)
    expect(readFileSync(r.summary.artifacts.summary, 'utf8').trim()).toBe(r.stdout.trim())
    expect(existsSync(join(out, 'package-trace.json'))).toBe(true)
  }, 200_000)
})
