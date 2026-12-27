import { requiresPromptSchema } from '../runtime/codex-output'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  detectInstalledRuntimes,
  resolveCliCommand,
  resolveWindowsNpmShim,
  testRuntimeConnectivity,
  toSpawnableCommand,
  type ResolvedCommand,
  type TestRuntimeConnectivityOptions
} from '../runtime/cli-detector'
import {
  StructuredCliJsonError,
  StructuredCliNotStartedError,
  buildCliInvocation,
  checkCodexWorkspaceIsolation,
  getRuntimeRealRuns,
  probeCodexWorkspaceToolIsolation,
  readRunLogTail,
  resetRuntimeRealRunsForTests,
  runStructuredCli,
  type StructuredCliRequest,
  type StructuredCliResult
} from '../runtime/cli-runner'
import {
  buildMmxSpeechArgs,
  buildMmxVideoArgs,
  generateVideoWithMmx,
  synthesizeSpeechWithMmx
} from '../runtime/mmx-media-adapter'
import {
  cancelActiveRun,
  isRunActive,
  registerActiveRun,
  unregisterActiveRun
} from '../runtime/run-controller'
import {
  buildLocalProcessStopResult,
  classifyAgentRunStop,
  getLocalProcessStopEvidence
} from '../agent-session/stop-result'

describe('CLI Runtime & MiniMax Media Adapter', () => {
  let tempRoot: string

  beforeAll(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'tk-money-cli-rt-'))
  })

  afterAll(() => {
    if (tempRoot && existsSync(tempRoot)) {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  // 真实验证记录（2026-12-12，本机实测）：
  // - agy 1.5.29：真实推理跑通（--input-format/--output-format stream-json，stdin 传 NDJSON 用户事件）。
  //   旧形态（--print + 后续 flags）被真实 CLI 拒绝：--print 是必带值开关，会把下一个参数当提示词。
  // - codex 0.175.0 / claude 2.1.234：真实推理跑通，沿用既有形态，断言保持不变。
  // - gemini 0.9.0：本机已安装但未登录（真实输出「Code Assist login required」），形态未实测，
  //   断言只覆盖既有构造形态，不代表已验证。
  describe('buildCliInvocation (args matched to real-verified CLI forms where noted)', () => {
    const baseSchemaPath = 'C:\\runs\\run_1\\schema.json'
    const baseSchemaCompact = '{"type":"object","properties":{"summary":{"type":"string"}}}'
    const baseOutputPath = 'C:\\runs\\run_1\\output.json'
    const baseWorkDir = 'C:\\runs\\run_1'

    it('builds cli_agy invocation with stream-json stdin protocol, --mode plan --sandbox, --json-schema, --add-dir, and --model (real-verified on agy 1.5.29)', () => {
      const resolved: ResolvedCommand = {
        executable: 'C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.exe',
        prefixArgs: [],
        resolvedPath: 'C:\\Users\\demo\\AppData\\Local\\agy\\bin\\agy.exe'
      }

      const inv = buildCliInvocation({
        runtimeId: 'cli_agy',
        resolved,
        schemaFilePath: baseSchemaPath,
        schemaJsonCompact: baseSchemaCompact,
        outputFilePath: baseOutputPath,
        workDir: baseWorkDir,
        addDirs: ['C:\\assets\\media1', 'C:\\assets\\media2'],
        modelOverride: 'gemini-3-pro',
        timeoutSec: 180
      })

      expect(inv.executable).toBe(resolved.executable)
      expect(inv.outputFilePath).toBeNull()
      expect(inv.args).toEqual([
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--json-schema',
        baseSchemaPath,
        '--mode',
        'plan',
        '--sandbox',
        '--settings',
        '{"permissions":{"deny":["command(*)"]}}',
        '--print-timeout',
        '180s',
        '--add-dir',
        'C:\\assets\\media1',
        '--add-dir',
        'C:\\assets\\media2',
        '--model',
        'gemini-3-pro'
      ])
      // 旧形态已废弃：--print 会吞掉下一个参数当提示词（真实报错见上）
      expect(inv.args).not.toContain('--print')
      expect(inv.args).not.toContain('--yolo')
      expect(inv.args).not.toContain('--dangerously-skip-permissions')
    })

    it('Codex 开放对象及嵌套可选字段走提示词契约，保留只读沙箱和输出文件', () => {
      const schema = { type: 'object', additionalProperties: false, required: ['actions'],
        properties: { actions: { type: 'array', items: { type: 'object' } } } }
      expect(requiresPromptSchema(schema)).toBe(true)
      const nested = { type: 'object', additionalProperties: false, properties: { key: { type: 'string' } }, required: [] }
      const items = { type: 'array', items: nested }
      expect(requiresPromptSchema(items)).toBe(true)
      expect(requiresPromptSchema({ ...nested, required: ['key'] })).toBe(false)
      const inv = buildCliInvocation({
        runtimeId: 'cli_codex', resolved: { executable: 'codex', prefixArgs: [], resolvedPath: '/bin/codex' },
        schemaFilePath: baseSchemaPath, schemaJsonCompact: JSON.stringify(schema),
        codexPromptSchema: requiresPromptSchema(schema), outputFilePath: baseOutputPath,
        workDir: baseWorkDir, timeoutSec: 120
      })
      expect(inv.args).not.toContain('--output-schema')
      expect(inv.args).toEqual(expect.arrayContaining(['--sandbox', 'read-only', '-o', baseOutputPath, '--json']))
    })

    it('builds cli_codex invocation with --sandbox read-only, --output-schema, -o, -i images, and stdin dash', () => {
      const resolved: ResolvedCommand = {
        executable: process.execPath,
        prefixArgs: ['C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js'],
        resolvedPath: 'C:\\npm\\codex.cmd'
      }

      const inv = buildCliInvocation({
        runtimeId: 'cli_codex',
        resolved,
        schemaFilePath: baseSchemaPath,
        schemaJsonCompact: baseSchemaCompact,
        outputFilePath: baseOutputPath,
        workDir: baseWorkDir,
        imagePaths: ['C:\\frames\\f1.jpg', 'C:\\frames\\f2.jpg'],
        modelOverride: 'o4-mini',
        timeoutSec: 120
      })

      expect(inv.executable).toBe(process.execPath)
      expect(inv.outputFilePath).toBe(baseOutputPath)
      expect(inv.args).toEqual([
        'C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js',
        'exec',
        '--skip-git-repo-check',
        '--sandbox',
        'read-only',
        '--ephemeral',
        '-C',
        baseWorkDir,
        '--output-schema',
        baseSchemaPath,
        '-o',
        baseOutputPath,
        '--json',
        '-i',
        'C:\\frames\\f1.jpg',
        '-i',
        'C:\\frames\\f2.jpg',
        '--model',
        'o4-mini',
        '-'
      ])
      expect(inv.args[inv.args.length - 1]).toBe('-')
      expect(inv.args).not.toContain('--dangerously-bypass-approvals-and-sandbox')
    })

    it('disables native tools and connectors for a Codex host-tool turn', () => {
      const inv = buildCliInvocation({
        runtimeId: 'cli_codex',
        resolved: { executable: 'codex', prefixArgs: [], resolvedPath: '/bin/codex' },
        schemaFilePath: baseSchemaPath,
        schemaJsonCompact: baseSchemaCompact,
        outputFilePath: baseOutputPath,
        workDir: baseWorkDir,
        hostToolsOnly: true,
        timeoutSec: 20
      })
      expect(inv.args).toEqual(expect.arrayContaining([
        '--ignore-user-config', '--ignore-rules', '--ephemeral', 'read-only',
        'shell_tool', 'unified_exec', 'apps', 'plugins', 'browser_use', 'image_generation',
        'computer_use', 'browser_use_external', 'browser_use_full_cdp_access',
        'unified_exec_tty', 'code_mode_host',
        'web_search="disabled"', 'approval_policy="never"', 'mcp_servers={}'
      ]))
      expect(inv.args).not.toContain('--add-dir')
      expect(inv.args).not.toContain('--dangerously-bypass-approvals-and-sandbox')
    })

    it('maps effort to codex config key and claude --effort, and omits it when unset', () => {
      const codexResolved: ResolvedCommand = {
        executable: 'codex',
        prefixArgs: [],
        resolvedPath: 'codex'
      }
      const base = {
        resolved: codexResolved,
        schemaFilePath: baseSchemaPath,
        schemaJsonCompact: baseSchemaCompact,
        outputFilePath: baseOutputPath,
        workDir: baseWorkDir,
        timeoutSec: 120
      } as const

      const codex = buildCliInvocation({ ...base, runtimeId: 'cli_codex', effort: 'high' })
      expect(codex.args.join(' ')).toContain('-c model_reasoning_effort=high')

      const codexDefault = buildCliInvocation({ ...base, runtimeId: 'cli_codex' })
      expect(codexDefault.args.join(' ')).not.toContain('model_reasoning_effort')

      const claude = buildCliInvocation({
        ...base,
        resolved: { executable: 'claude', prefixArgs: [], resolvedPath: 'claude' },
        runtimeId: 'cli_claude',
        effort: 'max'
      })
      expect(claude.args.join(' ')).toContain('--effort max')
    })

    it('builds mcode headless exec and zcode -p invocations', () => {
      const resolved: ResolvedCommand = {
        executable: 'stub',
        prefixArgs: [],
        resolvedPath: 'stub'
      }
      const base = {
        resolved,
        schemaFilePath: baseSchemaPath,
        schemaJsonCompact: baseSchemaCompact,
        outputFilePath: baseOutputPath,
        workDir: baseWorkDir,
        timeoutSec: 120
      } as const

      const mcode = buildCliInvocation({
        ...base,
        runtimeId: 'cli_mcode',
        prompt: 'do the task',
        modelOverride: 'minimax/M2',
        effort: 'high',
        imagePaths: ['C:\\frames\\f1.jpg']
      })
      expect(mcode.args).toEqual(
        expect.arrayContaining([
          'exec',
          '--input',
          '-',
          '--output-format',
          'json',
          '--output-schema',
          baseSchemaPath,
          '-o',
          baseOutputPath,
          '--permission',
          'smart',
          '--file',
          'C:\\frames\\f1.jpg',
          '--model',
          'minimax/M2',
          '--effort',
          'high'
        ])
      )
      expect(mcode.outputFilePath).toBe(baseOutputPath)

      const zcode = buildCliInvocation({
        ...base,
        runtimeId: 'cli_zcode',
        prompt: 'hello world'
      })
      expect(zcode.args).toEqual(
        expect.arrayContaining([
          '-p',
          'hello world',
          '--json',
          '--mode',
          'plan',
          '--no-color',
          '--cwd',
          baseWorkDir
        ])
      )
      // zcode 默认权限是 yolo，必须显式降到 plan
      expect(zcode.args.join(' ')).not.toContain('yolo')
    })

    it('builds cli_claude invocation with --permission-mode plan, --tools "", --no-session-persistence, and compact --json-schema', () => {
      const resolved: ResolvedCommand = {
        executable: 'C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe',
        prefixArgs: [],
        resolvedPath: 'C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe'
      }

      const inv = buildCliInvocation({
        runtimeId: 'cli_claude',
        resolved,
        schemaFilePath: baseSchemaPath,
        schemaJsonCompact: baseSchemaCompact,
        outputFilePath: baseOutputPath,
        workDir: baseWorkDir,
        modelOverride: 'claude-sonnet-4-6',
        timeoutSec: 180
      })

      expect(inv.executable).toBe(resolved.executable)
      expect(inv.outputFilePath).toBeNull()
      expect(inv.args).toEqual([
        '-p',
        '--output-format',
        'json',
        '--json-schema',
        baseSchemaCompact,
        '--no-session-persistence',
        '--permission-mode',
        'plan',
        '--tools',
        '',
        '--model',
        'claude-sonnet-4-6'
      ])
      expect(inv.args).not.toContain('--dangerously-skip-permissions')
    })

    it('enables controlled Read tool + --add-dir for cli_claude when imagePaths/addDirs are provided', () => {
      const resolved: ResolvedCommand = {
        executable: 'C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe',
        prefixArgs: [],
        resolvedPath: 'C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe'
      }

      const inv = buildCliInvocation({
        runtimeId: 'cli_claude',
        resolved,
        schemaFilePath: baseSchemaPath,
        schemaJsonCompact: baseSchemaCompact,
        outputFilePath: baseOutputPath,
        workDir: baseWorkDir,
        addDirs: ['C:\\runs\\run_1\\frames'],
        imagePaths: ['C:\\runs\\run_1\\frames\\f1.jpg', 'C:\\runs\\run_1\\frames\\f2.jpg'],
        modelOverride: null,
        timeoutSec: 180
      })

      const args = inv.args
      expect(args).toContain('--tools')
      expect(args[args.indexOf('--tools') + 1]).toBe('Read')
      const addDirIndexes = args.reduce<number[]>((acc, a, i) => {
        if (a === '--add-dir') acc.push(i)
        return acc
      }, [])
      expect(addDirIndexes.length).toBeGreaterThan(0)
      const addDirValues = addDirIndexes.map((i) => args[i + 1])
      expect(addDirValues).toContain('C:\\runs\\run_1\\frames')
      // imagePaths never leak as bare positional args; only via --add-dir + prompt
      expect(args).not.toContain('C:\\runs\\run_1\\frames\\f1.jpg')
    })

    it('builds cli_gemini invocation with -o json, --approval-mode default, and optional -m', () => {
      const resolved: ResolvedCommand = {
        executable: process.execPath,
        prefixArgs: ['C:\\npm\\node_modules\\@google\\gemini-cli\\dist\\index.js'],
        resolvedPath: 'C:\\npm\\gemini.ps1'
      }

      const inv = buildCliInvocation({
        runtimeId: 'cli_gemini',
        resolved,
        schemaFilePath: baseSchemaPath,
        schemaJsonCompact: baseSchemaCompact,
        outputFilePath: baseOutputPath,
        workDir: baseWorkDir,
        modelOverride: 'gemini-2.5-pro',
        timeoutSec: 90
      })

      expect(inv.executable).toBe(process.execPath)
      expect(inv.outputFilePath).toBeNull()
      expect(inv.args).toEqual([
        'C:\\npm\\node_modules\\@google\\gemini-cli\\dist\\index.js',
        '-o',
        'json',
        '--approval-mode',
        'default',
        '-m',
        'gemini-2.5-pro'
      ])
      expect(inv.args).not.toContain('--yolo')
    })
  })

  describe('resolveWindowsNpmShim', () => {
    it('parses npm .ps1 and .cmd shims for .js/.mjs entrypoints and native .exe binaries without shell', () => {
      const npmDir = join(tempRoot, 'fake-npm')
      const codexEntry = join(npmDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
      const mmxEntry = join(npmDir, 'node_modules', 'mmx-cli', 'dist', 'mmx.mjs')
      const claudeExe = join(npmDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
      const localNodeExe = join(npmDir, 'node.exe')

      mkdirSync(join(npmDir, 'node_modules', '@openai', 'codex', 'bin'), { recursive: true })
      mkdirSync(join(npmDir, 'node_modules', 'mmx-cli', 'dist'), { recursive: true })
      mkdirSync(join(npmDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin'), {
        recursive: true
      })

      writeFileSync(codexEntry, 'console.log("codex")', 'utf-8')
      writeFileSync(mmxEntry, 'console.log("mmx")', 'utf-8')
      writeFileSync(claudeExe, 'MZ-FAKE-EXE', 'utf-8')
      writeFileSync(localNodeExe, 'MZ-FAKE-NODE', 'utf-8')

      // Real npm codex.cmd format
      const codexCmd = join(npmDir, 'codex.cmd')
      writeFileSync(
        codexCmd,
        [
          '@ECHO off',
          'GOTO start',
          ':find_dp0',
          'SET dp0=%~dp0',
          'EXIT /b',
          ':start',
          'SETLOCAL',
          'CALL :find_dp0',
          'IF EXIST "%dp0%\\node.exe" (',
          '  SET "_prog=%dp0%\\node.exe"',
          ') ELSE (',
          '  SET "_prog=node"',
          ')',
          'endLocal & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*'
        ].join('\r\n'),
        'utf-8'
      )

      // Real npm codex.ps1 format
      const codexPs1 = join(npmDir, 'codex.ps1')
      writeFileSync(
        codexPs1,
        [
          '#!/usr/bin/env pwsh',
          '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
          '$exe=".exe"',
          'if (Test-Path "$basedir/node$exe") {',
          '  & "$basedir/node$exe"  "$basedir/node_modules/@openai/codex/bin/codex.js" $args',
          '} else {',
          '  & "node$exe"  "$basedir/node_modules/@openai/codex/bin/codex.js" $args',
          '}'
        ].join('\n'),
        'utf-8'
      )

      // Real npm mmx.ps1 (.mjs entrypoint)
      const mmxPs1 = join(npmDir, 'mmx.ps1')
      writeFileSync(
        mmxPs1,
        [
          '#!/usr/bin/env pwsh',
          '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
          '& "node$exe"  "$basedir/node_modules/mmx-cli/dist/mmx.mjs" $args'
        ].join('\n'),
        'utf-8'
      )

      // Real npm claude.cmd and claude.ps1 (native .exe inside node_modules)
      const claudeCmd = join(npmDir, 'claude.cmd')
      writeFileSync(
        claudeCmd,
        [
          '@ECHO off',
          'SET dp0=%~dp0',
          '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*'
        ].join('\r\n'),
        'utf-8'
      )

      const claudePs1 = join(npmDir, 'claude.ps1')
      writeFileSync(
        claudePs1,
        [
          '#!/usr/bin/env pwsh',
          '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
          '& "$basedir/node_modules/@anthropic-ai/claude-code/bin/claude.exe"   $args'
        ].join('\n'),
        'utf-8'
      )

      // Broken shim pointing to missing script
      const brokenPs1 = join(npmDir, 'broken.ps1')
      writeFileSync(
        brokenPs1,
        '& "$basedir/node$exe" "$basedir/node_modules/does-not-exist/cli.js" $args',
        'utf-8'
      )

      const resCodexCmd = resolveWindowsNpmShim(codexCmd)
      expect(resCodexCmd).toEqual({
        executable: process.execPath,
        prefixArgs: [resolve(codexEntry)],
        resolvedPath: resolve(codexCmd)
      })

      const resCodexPs1 = resolveWindowsNpmShim(codexPs1)
      expect(resCodexPs1).toEqual({
        executable: process.execPath,
        prefixArgs: [resolve(codexEntry)],
        resolvedPath: resolve(codexPs1)
      })

      const resMmxPs1 = resolveWindowsNpmShim(mmxPs1)
      expect(resMmxPs1).toEqual({
        executable: process.execPath,
        prefixArgs: [resolve(mmxEntry)],
        resolvedPath: resolve(mmxPs1)
      })

      const resClaudeCmd = resolveWindowsNpmShim(claudeCmd)
      expect(resClaudeCmd).toEqual({
        executable: resolve(claudeExe),
        prefixArgs: [],
        resolvedPath: resolve(claudeExe)
      })

      const resClaudePs1 = resolveWindowsNpmShim(claudePs1)
      expect(resClaudePs1).toEqual({
        executable: resolve(claudeExe),
        prefixArgs: [],
        resolvedPath: resolve(claudeExe)
      })

      const resDirectExe = resolveWindowsNpmShim(claudeExe)
      expect(resDirectExe).toEqual({
        executable: resolve(claudeExe),
        prefixArgs: [],
        resolvedPath: resolve(claudeExe)
      })

      expect(resolveWindowsNpmShim(brokenPs1)).toBeNull()
      expect(resolveWindowsNpmShim(join(npmDir, 'nonexistent.cmd'))).toBeNull()
    })
  })

  describe('run-controller active run registry', () => {
    it('registers, tracks, cancels, and unregisters active runs cleanly', () => {
      const runId = 'run_ctrl_test_1'
      expect(isRunActive(runId)).toBe(false)
      expect(cancelActiveRun(runId)).toBe(false)

      const controller = registerActiveRun(runId)
      expect(isRunActive(runId)).toBe(true)
      expect(controller.signal.aborted).toBe(false)

      expect(cancelActiveRun(runId)).toBe(true)
      expect(controller.signal.aborted).toBe(true)
      expect(isRunActive(runId)).toBe(false)
      expect(cancelActiveRun(runId)).toBe(false)

      const runId2 = 'run_ctrl_test_2'
      registerActiveRun(runId2)
      expect(isRunActive(runId2)).toBe(true)
      unregisterActiveRun(runId2)
      expect(isRunActive(runId2)).toBe(false)
    })
  })

  describe('runStructuredCli end-to-end execution, Zod validation & cancellation', () => {
    const OutputSchema = z.object({
      hook: z.string().min(1),
      score: z.number().int().min(0).max(100),
      echoPromptSnippet: z.string()
    })

    const OutputJsonSchema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        hook: { type: 'string' },
        score: { type: 'integer' },
        echoPromptSnippet: { type: 'string' }
      },
      required: ['hook', 'score', 'echoPromptSnippet']
    }

    it('executes codex-style script, passes shell-unsafe prompt via stdin, validates with Zod, and writes real run log', async () => {
      const workDir = join(tempRoot, 'e2e-codex-ok')
      const logPath = join(workDir, 'logs', 'run.log')
      const mockScript = join(tempRoot, 'mock-codex-ok.cjs')

      writeFileSync(
        mockScript,
        `
const fs = require('node:fs');
const args = process.argv.slice(2);
const outIdx = args.indexOf('-o');
const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (prompt += c));
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'session.started', model: 'codex-test-mini' }));
  console.log(JSON.stringify({ type: 'progress', message: 'analyzing prompt' }));
  const payload = {
    hook: '3-second unboxing squeeze',
    score: 94,
    echoPromptSnippet: prompt.slice(0, 80)
  };
  if (outFile) {
    fs.writeFileSync(outFile, JSON.stringify(payload), 'utf8');
  }
});
`,
        'utf-8'
      )

      const trickyPrompt = 'Analyze $(calc) & | > "quoted" \'single\' prompt for TikTok SEA!'
      const res = await runStructuredCli({
        runtimeId: 'cli_codex',
        prompt: trickyPrompt,
        jsonSchema: OutputJsonSchema,
        zodSchema: OutputSchema,
        workDir,
        logPath,
        commandOverride: {
          executable: process.execPath,
          prefixArgs: [mockScript],
          resolvedPath: mockScript
        }
      })

      expect(res.data).toEqual({
        hook: '3-second unboxing squeeze',
        score: 94,
        echoPromptSnippet: trickyPrompt
      })
      expect(res.modelUsed).toBe('codex-test-mini')
      expect(res.durationMs).toBeGreaterThanOrEqual(0)
      expect(existsSync(join(workDir, '.host', 'schema.json'))).toBe(true)
      expect(existsSync(join(workDir, '.host', 'output.json'))).toBe(true)
      expect(existsSync(join(workDir, 'schema.json'))).toBe(false)
      expect(existsSync(logPath)).toBe(true)

      const logTail = readRunLogTail(logPath)
      expect(logTail).toContain('[start] runtime=cli_codex')
      expect(logTail).toContain('analyzing prompt')
      expect(logTail).toContain('[done] runtime=cli_codex')
    })

    it('injects paired ZCode provider config env for one-shot structured calls', async () => {
      const workDir = join(tempRoot, 'e2e-zcode-provider-env')
      const logPath = join(workDir, 'run.log')
      const builtinPath = join(tempRoot, 'fake-zcode-builtin.json')
      const envOut = join(tempRoot, 'zcode-spawn-env.json')
      const mockScript = join(tempRoot, 'mock-zcode-provider-env.cjs')
      writeFileSync(builtinPath, '{"schemaVersion":1}', 'utf-8')
      writeFileSync(
        mockScript,
        `
process.stdin.resume();
process.stdin.on('end', () => {
  require('node:fs').writeFileSync(process.env.ENV_OUT, JSON.stringify({
    builtin: process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ?? null,
    personal: process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ?? null
  }), 'utf8');
  console.log(JSON.stringify({
    result: { hook: 'zcode provider hook', score: 90, echoPromptSnippet: 'ok' }
  }));
});
`,
        'utf-8'
      )
      const previousBuiltin = process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE
      const previousPersonal = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE
      const previousTransport = process.env.ADE_ZCODE_TRANSPORT
      process.env.ADE_ZCODE_TRANSPORT = 'cli'
      process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtinPath
      delete process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE
      try {
        const res = await runStructuredCli({
          runtimeId: 'cli_zcode',
          prompt: 'Analyze project progress',
          jsonSchema: OutputJsonSchema,
          zodSchema: OutputSchema,
          workDir,
          logPath,
          commandOverride: {
            executable: process.execPath,
            prefixArgs: [mockScript],
            resolvedPath: mockScript,
            env: { ENV_OUT: envOut }
          }
        })
        expect(res.data.hook).toBe('zcode provider hook')
        const spawnedEnv = JSON.parse(readFileSync(envOut, 'utf-8')) as {
          builtin: string | null
          personal: string | null
        }
        expect(spawnedEnv.builtin).toBe(builtinPath)
        expect(spawnedEnv.personal).toBe(join(workDir, 'zcode-provider-config.json'))
        const personal = JSON.parse(readFileSync(spawnedEnv.personal!, 'utf-8')) as {
          config?: { defaultModelSelection?: { modelId?: string } }
        }
        expect(personal.config?.defaultModelSelection?.modelId).toBe('GLM-5.4')
      } finally {
        if (previousTransport === undefined) delete process.env.ADE_ZCODE_TRANSPORT
        else process.env.ADE_ZCODE_TRANSPORT = previousTransport
        if (previousBuiltin === undefined) delete process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE
        else process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = previousBuiltin
        if (previousPersonal === undefined) delete process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE
        else process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = previousPersonal
      }
    })

    it('adds an actionable login hint when ZCode has no usable model selection', async () => {
      const workDir = join(tempRoot, 'e2e-zcode-model-missing')
      const mockScript = join(tempRoot, 'mock-zcode-model-missing.cjs')
      writeFileSync(
        mockScript,
        `process.stderr.write('Error: Select a model before sending a message\\n'); process.exit(1);\n`,
        'utf-8'
      )
      const previousTransport = process.env.ADE_ZCODE_TRANSPORT
      process.env.ADE_ZCODE_TRANSPORT = 'cli'
      let error: unknown
      try {
        error = await runStructuredCli({
          runtimeId: 'cli_zcode',
          prompt: 'Analyze project progress',
          jsonSchema: OutputJsonSchema,
          zodSchema: OutputSchema,
          workDir,
          logPath: join(workDir, 'run.log'),
          commandOverride: {
            executable: process.execPath,
            prefixArgs: [mockScript],
            resolvedPath: mockScript
          }
        }).catch((err) => err)
      } finally {
        if (previousTransport === undefined) delete process.env.ADE_ZCODE_TRANSPORT
        else process.env.ADE_ZCODE_TRANSPORT = previousTransport
      }
      expect(error).toBeInstanceOf(StructuredCliNotStartedError)
      expect((error as Error).message).toContain('zcode login bigmodel')
    })

    it('uses the ZCode app-server protocol for structured calls by default', async () => {
      const workDir = join(tempRoot, 'e2e-zcode-app-server')
      const mockScript = join(tempRoot, 'mock-zcode-app-server.cjs')
      writeFileSync(
        mockScript,
        `
let buffer = '';
function send(message) { process.stdout.write(JSON.stringify(message) + '\\n'); }
function handle(message) {
  if (message.method === 'session/create') {
    send({ id: 'server-pref', method: 'session/requestRuntimePreferences', params: { sessionId: 'sess-app' } });
    send({ id: message.id, result: {
      session: { sessionId: 'sess-app' },
      settings: { model: { available: [{ modelId: 'GLM-5.4' }] } }
    } });
    return;
  }
  if (message.method === 'session/send') {
    send({ id: message.id, result: { accepted: true, sessionId: message.params.sessionId } });
    send({ method: 'computer-use/operation-event', params: { kind: 'turn-completed', turnId: 'turn-app' } });
    return;
  }
  if (message.method === 'session/setModel' || message.method === 'session/setThoughtLevel') {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === 'session/messages') {
    send({ id: message.id, result: { messages: [{ role: 'assistant', content: [{
      type: 'text', text: '{"hook":"app-server hook","score":93,"echoPromptSnippet":"ok"}'
    }] }] } });
    return;
  }
  if (message.method === 'session/close') {
    send({ id: message.id, result: { closed: true } });
    process.exit(0);
  }
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
`,
        'utf-8'
      )
      const previousTransport = process.env.ADE_ZCODE_TRANSPORT
      delete process.env.ADE_ZCODE_TRANSPORT
      try {
        const res = await runStructuredCli({
          runtimeId: 'cli_zcode',
          prompt: 'Analyze project progress',
          jsonSchema: OutputJsonSchema,
          zodSchema: OutputSchema,
          workDir,
          logPath: join(workDir, 'run.log'),
          commandOverride: {
            executable: process.execPath,
            prefixArgs: [mockScript],
            resolvedPath: mockScript
          }
        })
        expect(res.data).toEqual({
          hook: 'app-server hook',
          score: 93,
          echoPromptSnippet: 'ok'
        })
        expect(res.modelUsed).toBe('GLM-5.4')
      } finally {
        if (previousTransport === undefined) delete process.env.ADE_ZCODE_TRANSPORT
        else process.env.ADE_ZCODE_TRANSPORT = previousTransport
      }
    })

    it('parses real agy stream-json events (agy 1.5.29), claude structured_output, and fenced gemini response', async () => {
      // 1. cli_agy 真实事件协议（agy 1.5.29 实测）：stdin 是 NDJSON 用户事件
      //    （{"event":"user","message":{"content":…}}），stdout 事件流以 event 字段区分
      //    （init / step_update / result），结构化结果在 result.structured_output；
      //    response 是多轮拼接文本（如 "{"ok": true}\n{"ok":true}"），不能直接当 payload。
      const agyScript = join(tempRoot, 'mock-agy.cjs')
      writeFileSync(
        agyScript,
        `
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  const userEvent = JSON.parse(raw.trim().split(/\\r?\\n/)[0]);
  const content = userEvent.message.content;
  console.log(JSON.stringify({ event: 'init', conversation_id: 'c1', init: { cwd: '.', tools: [], permission_mode: 'request-review', model: 'gemini-3-pro' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 0, state: 'DONE', step_type: 'user_input' } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '{"ok": true}' } }));
  console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '{"ok": true}\\n{"ok":true}', structured_output: { hook: 'agy native mp4 hook', score: 97, echoPromptSnippet: content.slice(0, 80) } } }));
});
`,
        'utf-8'
      )
      const agyRes = await runStructuredCli({
        runtimeId: 'cli_agy',
        prompt: 'Watch video',
        jsonSchema: OutputJsonSchema,
        zodSchema: OutputSchema,
        workDir: join(tempRoot, 'e2e-agy'),
        logPath: join(tempRoot, 'e2e-agy', 'run.log'),
        commandOverride: { executable: process.execPath, prefixArgs: [agyScript], resolvedPath: agyScript }
      })
      expect(agyRes.data.hook).toBe('agy native mp4 hook')
      expect(agyRes.modelUsed).toBe('gemini-3-pro')

      // 2. cli_claude structured_output
      const claudeScript = join(tempRoot, 'mock-claude.cjs')
      writeFileSync(
        claudeScript,
        `
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    modelUsage: { 'claude-sonnet-4-6': { inputTokens: 100 } },
    structured_output: { hook: 'claude hook', score: 91, echoPromptSnippet: 'ok' }
  }));
});
`,
        'utf-8'
      )
      const claudeRes = await runStructuredCli({
        runtimeId: 'cli_claude',
        prompt: 'Draft hook',
        jsonSchema: OutputJsonSchema,
        zodSchema: OutputSchema,
        workDir: join(tempRoot, 'e2e-claude'),
        logPath: join(tempRoot, 'e2e-claude', 'run.log'),
        commandOverride: {
          executable: process.execPath,
          prefixArgs: [claudeScript],
          resolvedPath: claudeScript
        }
      })
      expect(claudeRes.data.hook).toBe('claude hook')
      expect(claudeRes.modelUsed).toBe('claude-sonnet-4-6')

      // 3. cli_gemini fenced JSON inside { response }
      const geminiScript = join(tempRoot, 'mock-gemini.cjs')
      writeFileSync(
        geminiScript,
        `
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({
    response: 'Here is your plan:\\n\`\`\`json\\n{"hook":"gemini hook","score":88,"echoPromptSnippet":"ok"}\\n\`\`\`',
    stats: { models: { 'gemini-2.5-pro': { tokens: 50 } } }
  }));
});
`,
        'utf-8'
      )
      const geminiRes = await runStructuredCli({
        runtimeId: 'cli_gemini',
        prompt: 'Draft hook',
        jsonSchema: OutputJsonSchema,
        zodSchema: OutputSchema,
        workDir: join(tempRoot, 'e2e-gemini'),
        logPath: join(tempRoot, 'e2e-gemini', 'run.log'),
        commandOverride: {
          executable: process.execPath,
          prefixArgs: [geminiScript],
          resolvedPath: geminiScript
        }
      })
      expect(geminiRes.data.hook).toBe('gemini hook')
      expect(geminiRes.modelUsed).toBe('gemini-2.5-pro')
    })

    it('rejects cleanly when CLI output violates the Zod schema and records schema error in log', async () => {
      const workDir = join(tempRoot, 'e2e-zod-fail')
      const logPath = join(workDir, 'run.log')
      const badScript = join(tempRoot, 'mock-bad-schema.cjs')

      writeFileSync(
        badScript,
        `
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({
    type: 'result',
    is_error: false,
    structured_output: { hook: '', score: 'not-a-number' }
  }));
});
`,
        'utf-8'
      )

      await expect(
        runStructuredCli({
          runtimeId: 'cli_claude',
          prompt: 'Produce bad schema',
          jsonSchema: OutputJsonSchema,
          zodSchema: OutputSchema,
          workDir,
          logPath,
          commandOverride: {
            executable: process.execPath,
            prefixArgs: [badScript],
            resolvedPath: badScript
          }
        })
      ).rejects.toThrow()

      const logTail = readRunLogTail(logPath)
      expect(logTail).toContain('[schema-error]')
    })

    it('attaches bounded rawOutput and Zod issues to structured output validation errors', async () => {
      const workDir = join(tempRoot, 'e2e-diagnostics-zod')
      const badScript = join(tempRoot, 'mock-diag-zod.cjs')
      writeFileSync(
        badScript,
        [
          'process.stdin.resume();',
          "process.stdin.on('end', () => {",
          "  console.log(JSON.stringify({",
          "    type: 'result', is_error: false, model: 'diag-model',",
          "    structured_output: { hook: '', score: 'not-a-number', pad: 'x'.repeat(20000) }",
          '  }));',
          '});'
        ].join('\n'),
        'utf-8'
      )
      let caught: unknown
      try {
        await runStructuredCli({
          runtimeId: 'cli_claude',
          prompt: 'Produce bad schema',
          jsonSchema: OutputJsonSchema,
          zodSchema: OutputSchema,
          workDir,
          logPath: join(workDir, 'run.log'),
          commandOverride: { executable: process.execPath, prefixArgs: [badScript], resolvedPath: badScript }
        })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(z.ZodError)
      const diagnostics = caught as Error & {
        rawOutput: string
        rawOutputTruncated: boolean
        issues: Array<{ path: Array<string | number> }>
      }
      expect(diagnostics.rawOutput).toHaveLength(12_000)
      expect(diagnostics.rawOutputTruncated).toBe(true)
      expect(diagnostics.issues.some((issue) => issue.path.includes('hook'))).toBe(true)
    })

    it('attaches bounded rawOutput and invalid_json issues to JSON parse failures', async () => {
      const workDir = join(tempRoot, 'e2e-diagnostics-json')
      const badJsonScript = join(tempRoot, 'mock-diag-json.cjs')
      writeFileSync(
        badJsonScript,
        "process.stdin.resume(); process.stdin.on('end', () => { console.log('not-json ' + 'z'.repeat(20000)); });",
        'utf-8'
      )
      let caught: unknown
      try {
        await runStructuredCli({
          runtimeId: 'cli_claude',
          prompt: 'Produce invalid JSON',
          jsonSchema: OutputJsonSchema,
          zodSchema: OutputSchema,
          workDir,
          logPath: join(workDir, 'run.log'),
          commandOverride: { executable: process.execPath, prefixArgs: [badJsonScript], resolvedPath: badJsonScript }
        })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(StructuredCliJsonError)
      const diagnostics = caught as Error & {
        rawOutput: string
        rawOutputTruncated: boolean
        issues: Array<{ code?: string }>
      }
      expect(diagnostics.rawOutput).toHaveLength(12_000)
      expect(diagnostics.rawOutputTruncated).toBe(true)
      expect(diagnostics.issues).toContainEqual(expect.objectContaining({ code: 'invalid_json' }))
    })

    it('probes actual model-visible tools from the resolved Codex CLI rather than trusting argv', async () => {
      const dirtyProbeScript = join(tempRoot, 'mock-codex-probe-dirty.cjs')
      writeFileSync(
        dirtyProbeScript,
        "console.log(JSON.stringify([{ type: 'additional_tools', tools: [{ type: 'function', name: 'computer_use' }, { type: 'custom', name: 'exec' }] }]));",
        'utf-8'
      )
      const dirtyResolved = {
        executable: process.execPath, prefixArgs: [dirtyProbeScript], resolvedPath: dirtyProbeScript
      }
      const dirty = await probeCodexWorkspaceToolIsolation({
        resolved: dirtyResolved,
        workDir: join(tempRoot, 'probe-dirty')
      })
      expect(dirty.tools).toEqual(['custom:exec', 'function:computer_use'])
      const dirtyCheck = await checkCodexWorkspaceIsolation({
        commandOverride: dirtyResolved,
        workDir: join(tempRoot, 'probe-dirty-check')
      })
      expect(dirtyCheck).toMatchObject({ ok: false, tools: ['custom:exec', 'function:computer_use'] })

      const cleanProbeScript = join(tempRoot, 'mock-codex-probe-clean.cjs')
      writeFileSync(
        cleanProbeScript,
        "console.log(JSON.stringify([{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'no tools' }] }]));",
        'utf-8'
      )
      const clean = await probeCodexWorkspaceToolIsolation({
        resolved: { executable: process.execPath, prefixArgs: [cleanProbeScript], resolvedPath: cleanProbeScript },
        workDir: join(tempRoot, 'probe-clean')
      })
      expect(clean.tools).toEqual([])
      const cleanCheck = await checkCodexWorkspaceIsolation({
        commandOverride: { executable: process.execPath, prefixArgs: [cleanProbeScript], resolvedPath: cleanProbeScript },
        workDir: join(tempRoot, 'probe-clean-check')
      })
      expect(cleanCheck).toEqual({ ok: true, tools: [], reason: null })
    })

    it('fails closed when Codex still exposes native tools, and blocks native tool events during a run', async () => {
      const dirtyScript = join(tempRoot, 'mock-codex-host-dirty.cjs')
      writeFileSync(
        dirtyScript,
        [
          'const args = process.argv.slice(2);',
          "if (args.includes('debug') && args.includes('prompt-input')) {",
          "  console.log(JSON.stringify([{ type: 'additional_tools', tools: [{ type: 'custom', name: 'exec' }] }]));",
          '  process.exit(0);',
          '}',
          "console.error('model must not be invoked after a failed isolation probe');",
          'process.exit(7);'
        ].join('\n'),
        'utf-8'
      )
      const dirtyWorkDir = join(tempRoot, 'host-tools-dirty')
      await expect(runStructuredCli({
        runtimeId: 'cli_codex',
        prompt: 'must be blocked',
        jsonSchema: OutputJsonSchema,
        zodSchema: OutputSchema,
        workDir: dirtyWorkDir,
        logPath: join(dirtyWorkDir, 'run.log'),
        hostToolsOnly: true,
        commandOverride: { executable: process.execPath, prefixArgs: [dirtyScript], resolvedPath: dirtyScript }
      })).rejects.toMatchObject({ code: 'WORKSPACE_TOOL_ISOLATION_UNAVAILABLE' })

      const eventScript = join(tempRoot, 'mock-codex-host-event.cjs')
      writeFileSync(
        eventScript,
        [
          'const args = process.argv.slice(2);',
          "if (args.includes('debug') && args.includes('prompt-input')) {",
          "  console.log(JSON.stringify([{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'no tools' }] }]));",
          '  process.exit(0);',
          '}',
          "process.stdin.resume();",
          "process.stdin.on('end', () => {",
          "  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: '{}' } }));",
          "  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'item_2', type: 'command_execution', command: 'whoami' } }));",
          '});'
        ].join('\n'),
        'utf-8'
      )
      const eventWorkDir = join(tempRoot, 'host-tools-event')
      let caught: unknown
      try {
        await runStructuredCli({
          runtimeId: 'cli_codex',
          prompt: 'try to run a native tool',
          jsonSchema: OutputJsonSchema,
          zodSchema: OutputSchema,
          workDir: eventWorkDir,
          logPath: join(eventWorkDir, 'run.log'),
          hostToolsOnly: true,
          commandOverride: { executable: process.execPath, prefixArgs: [eventScript], resolvedPath: eventScript }
        })
      } catch (error) {
        caught = error
      }
      expect(caught).toMatchObject({
        code: 'WORKSPACE_NATIVE_TOOL_BLOCKED',
        toolNames: ['command_execution']
      })
      expect(readRunLogTail(join(eventWorkDir, 'run.log'))).toContain('[tool-isolation-blocked]')
    })

    it('Codex 额度错误优先于 stderr 中的启动警告', async () => {
      const script = join(tempRoot, 'codex-quota.cjs')
      writeFileSync(script, `
        process.stdin.resume()
        console.error("WARNING: approval policy")
        console.log(JSON.stringify({type:'turn.failed',error:{message:"You’ve hit your usage limit. Try again later."}}))
        process.exitCode = 1
      `)
      await expect(runStructuredCli({
        runtimeId: 'cli_codex', prompt: 'test', jsonSchema: OutputJsonSchema, zodSchema: OutputSchema,
        commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script },
        workDir: join(tempRoot, 'quota'), logPath: join(tempRoot, 'quota.log')
      })).rejects.toThrow('Codex 账号额度已用完')
    })

    it('旧开关被移除时仅重做隔离探测，仍拒绝可见工具', async () => {
      const script = join(tempRoot, 'codex-removed-flag.cjs')
      writeFileSync(script, `
        if (process.argv.includes('incremental_tools_legacy_gcp')) {
          console.error('Error: Unknown feature flag: incremental_tools_legacy_gcp')
          process.exitCode = 1
        } else {
          console.log(JSON.stringify([{type:'function',name:'exec'}]))
        }
      `)
      const check = await checkCodexWorkspaceIsolation({
        commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script },
        workDir: join(tempRoot, 'probe-removed-flag')
      })
      expect(check).toMatchObject({ ok: false, tools: ['function:exec'] })
    })

    it('verifies the installed Codex CLI exposes no model-visible tools under the host-only flags', async () => {
      const raw = resolveCliCommand('cli_codex')
      if (!raw) return
      const resolved = await toSpawnableCommand(raw)
      if (!resolved) return
      const probe = await probeCodexWorkspaceToolIsolation({
        resolved,
        workDir: join(tempRoot, 'real-codex-tool-probe'),
        timeoutMs: 30_000
      })
      expect(probe.tools).toEqual([])
    }, 45_000)

    it('throws with the event error message when real agy result status is ERROR despite exit code 0', async () => {
      // 实测：agy 的 stream-json 输入解码失败/推理失败时进程仍以 exit 0 结束，
      // 失败信息在 result 事件 status:"ERROR" + error 字段里，解析层必须判失败。
      const agyErrScript = join(tempRoot, 'mock-agy-error.cjs')
      writeFileSync(
        agyErrScript,
        `
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'c2', init: {} }));
  console.log(JSON.stringify({ event: 'result', result: { status: 'ERROR', response: '', error: 'failed to decode stream input: invalid character' } }));
});
`,
        'utf-8'
      )

      await expect(
        runStructuredCli({
          runtimeId: 'cli_agy',
          prompt: 'bad input',
          jsonSchema: OutputJsonSchema,
          zodSchema: OutputSchema,
          workDir: join(tempRoot, 'e2e-agy-error'),
          logPath: join(tempRoot, 'e2e-agy-error', 'run.log'),
          commandOverride: {
            executable: process.execPath,
            prefixArgs: [agyErrScript],
            resolvedPath: agyErrScript
          }
        })
      ).rejects.toThrow('failed to decode stream input')
    })

    it('aborts a long-running child process cleanly with AbortError when cancelled via AbortController', async () => {
      const workDir = join(tempRoot, 'e2e-cancel')
      const logPath = join(workDir, 'run.log')
      const slowScript = join(tempRoot, 'mock-slow.cjs')

      writeFileSync(
        slowScript,
        `
console.log('started-long-job');
const timer = setInterval(() => {
  console.log('tick');
}, 5000);
process.on('exit', () => clearInterval(timer));
`,
        'utf-8'
      )

      const runId = 'run_cancel_e2e'
      const controller = registerActiveRun(runId)
      const startedAt = Date.now()

      const promise = runStructuredCli({
        runtimeId: 'cli_agy',
        prompt: 'Long task',
        jsonSchema: OutputJsonSchema,
        zodSchema: OutputSchema,
        workDir,
        logPath,
        timeoutMs: 30_000,
        signal: controller.signal,
        commandOverride: {
          executable: process.execPath,
          prefixArgs: [slowScript],
          resolvedPath: slowScript
        }
      })

      setTimeout(() => {
        cancelActiveRun(runId)
      }, 200)

      await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
      expect(Date.now() - startedAt).toBeLessThan(8_000)
      expect(isRunActive(runId)).toBe(false)

      const logTail = readRunLogTail(logPath)
      expect(logTail).toContain('[cancelled]')

      const evidence = getLocalProcessStopEvidence(controller.signal)
      expect(evidence).toMatchObject({ started: true, processExited: true })
      const stopResult = buildLocalProcessStopResult('run_cancel_e2e', evidence)
      expect(stopResult.mechanism).not.toBe('local_close')
      expect(stopResult.processExited).toBe(true)
      expect(classifyAgentRunStop(stopResult)).toBe('isolated')
    })

    it('records not-started evidence and never fabricates local_close when the signal is already aborted', async () => {
      const preAborted = new AbortController()
      preAborted.abort()
      const workDir = join(tempRoot, 'e2e-pre-aborted')
      const logPath = join(workDir, 'run.log')
      const marker = join(tempRoot, 'pre-aborted-should-not-run.txt')
      const markerScript = join(tempRoot, 'mock-marker.cjs')
      writeFileSync(
        markerScript,
        "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ", 'ran');",
        'utf-8'
      )
      let caught: unknown
      try {
        await runStructuredCli({
          runtimeId: 'cli_codex',
          prompt: 'pre-aborted',
          jsonSchema: OutputJsonSchema,
          zodSchema: OutputSchema,
          workDir,
          logPath,
          signal: preAborted.signal,
          commandOverride: {
            executable: process.execPath,
            prefixArgs: [markerScript],
            resolvedPath: markerScript
          }
        })
      } catch (error) {
        caught = error
      }
      expect(caught).toMatchObject({ name: 'AbortError' })
      expect(existsSync(marker)).toBe(false)

      const evidence = getLocalProcessStopEvidence(preAborted.signal)
      expect(evidence).toMatchObject({ started: false, processExited: true })
      expect(evidence?.detail ?? '').toContain('启动子进程前')
      const stopResult = buildLocalProcessStopResult('run_pre_aborted', evidence)
      expect(stopResult.mechanism).not.toBe('local_close')
      expect(stopResult.confirmed).toBe(true)
      expect(stopResult.processExited).toBe(true)
      expect(classifyAgentRunStop(stopResult)).toBe('confirmed')
    })

    it('reads run log tail safely for missing files and truncates oversized logs to maxBytes', () => {
      expect(readRunLogTail(null)).toBe('')
      expect(readRunLogTail(join(tempRoot, 'missing-file.log'))).toBe('')

      const bigLog = join(tempRoot, 'big.log')
      const content = `${'A'.repeat(2000)}TAIL_MARKER_END`
      writeFileSync(bigLog, content, 'utf-8')
      const tail = readRunLogTail(bigLog, 64)
      expect(tail.length).toBeLessThanOrEqual(64)
      expect(tail).toContain('TAIL_MARKER_END')
    })
  })

  describe('real-run registry (C2: getRuntimeRealRuns)', () => {
    // 独立一套 schema 常量（e2e describe 内的常量这里拿不到）
    const MapOutputSchema = z.object({
      hook: z.string().min(1),
      score: z.number().int().min(0).max(100),
      echoPromptSnippet: z.string()
    })
    const MapOutputJsonSchema = {
      type: 'object',
      properties: {
        hook: { type: 'string' },
        score: { type: 'integer' },
        echoPromptSnippet: { type: 'string' }
      },
      required: ['hook', 'score', 'echoPromptSnippet']
    }

    beforeEach(() => {
      resetRuntimeRealRunsForTests()
    })

    it('records ok:true after a successful structured call', async () => {
      const okScript = join(tempRoot, 'real-run-ok.cjs')
      writeFileSync(
        okScript,
        `
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'result', structured_output: { hook: 'h', score: 1, echoPromptSnippet: 'x' } }));
});
`,
        'utf-8'
      )

      expect(getRuntimeRealRuns().get('cli_agy')).toBeUndefined()
      await runStructuredCli({
        runtimeId: 'cli_agy',
        prompt: 'p',
        jsonSchema: MapOutputJsonSchema,
        zodSchema: MapOutputSchema,
        workDir: join(tempRoot, 'real-run-ok'),
        logPath: join(tempRoot, 'real-run-ok', 'run.log'),
        commandOverride: { executable: process.execPath, prefixArgs: [okScript], resolvedPath: okScript }
      })

      const record = getRuntimeRealRuns().get('cli_agy')
      expect(record?.ok).toBe(true)
      expect(record?.error).toBeNull()
      expect(record?.at).toBeTruthy()
    })

    it('records ok:false with a one-line error for non-zero exit and schema violations', async () => {
      const exitScript = join(tempRoot, 'real-run-exit.cjs')
      writeFileSync(exitScript, `console.error('boom reason'); process.exit(2);`, 'utf-8')

      await expect(
        runStructuredCli({
          runtimeId: 'cli_codex',
          prompt: 'p',
          jsonSchema: MapOutputJsonSchema,
          zodSchema: MapOutputSchema,
          workDir: join(tempRoot, 'real-run-exit'),
          logPath: join(tempRoot, 'real-run-exit', 'run.log'),
          commandOverride: { executable: process.execPath, prefixArgs: [exitScript], resolvedPath: exitScript }
        })
      ).rejects.toThrow()
      const exitRecord = getRuntimeRealRuns().get('cli_codex')
      expect(exitRecord?.ok).toBe(false)
      expect(exitRecord?.error).toContain('boom reason')
      expect(exitRecord?.error).not.toContain('\n')

      const badScript = join(tempRoot, 'real-run-bad-schema.cjs')
      writeFileSync(
        badScript,
        `
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'result', structured_output: { hook: '', score: 'nan' } }));
});
`,
        'utf-8'
      )
      await expect(
        runStructuredCli({
          runtimeId: 'cli_claude',
          prompt: 'p',
          jsonSchema: MapOutputJsonSchema,
          zodSchema: MapOutputSchema,
          workDir: join(tempRoot, 'real-run-bad-schema'),
          logPath: join(tempRoot, 'real-run-bad-schema', 'run.log'),
          commandOverride: { executable: process.execPath, prefixArgs: [badScript], resolvedPath: badScript }
        })
      ).rejects.toThrow()
      const schemaRecord = getRuntimeRealRuns().get('cli_claude')
      expect(schemaRecord?.ok).toBe(false)
      expect(schemaRecord?.error).toBeTruthy()
    })

    it('does not record cancellations/aborts', async () => {
      const slowScript = join(tempRoot, 'real-run-slow.cjs')
      writeFileSync(slowScript, `setInterval(() => {}, 5000);`, 'utf-8')
      const controller = new AbortController()

      const promise = runStructuredCli({
        runtimeId: 'cli_gemini',
        prompt: 'long',
        jsonSchema: MapOutputJsonSchema,
        zodSchema: MapOutputSchema,
        workDir: join(tempRoot, 'real-run-slow'),
        logPath: join(tempRoot, 'real-run-slow', 'run.log'),
        signal: controller.signal,
        timeoutMs: 30_000,
        commandOverride: { executable: process.execPath, prefixArgs: [slowScript], resolvedPath: slowScript }
      })
      setTimeout(() => controller.abort(), 150)
      await expect(promise).rejects.toMatchObject({ name: 'AbortError' })

      expect(getRuntimeRealRuns().get('cli_gemini')).toBeUndefined()
    })

    it('resetRuntimeRealRunsForTests clears the registry', async () => {
      const okScript = join(tempRoot, 'real-run-reset.cjs')
      writeFileSync(
        okScript,
        `
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'result', structured_output: { hook: 'h', score: 1, echoPromptSnippet: 'x' } }));
});
`,
        'utf-8'
      )
      await runStructuredCli({
        runtimeId: 'cli_agy',
        prompt: 'p',
        jsonSchema: MapOutputJsonSchema,
        zodSchema: MapOutputSchema,
        workDir: join(tempRoot, 'real-run-reset'),
        logPath: join(tempRoot, 'real-run-reset', 'run.log'),
        commandOverride: { executable: process.execPath, prefixArgs: [okScript], resolvedPath: okScript }
      })
      expect(getRuntimeRealRuns().size).toBeGreaterThan(0)
      resetRuntimeRealRunsForTests()
      expect(getRuntimeRealRuns().size).toBe(0)
    })
  })

  describe('testRuntimeConnectivity (C3: real minimal inference with injectable runner)', () => {
    function makeFakeRunner(
      impl: <T>(req: StructuredCliRequest<T>) => Promise<StructuredCliResult<T>>
    ): typeof runStructuredCli {
      return vi.fn(impl) as unknown as typeof runStructuredCli
    }

    beforeEach(() => {
      resetRuntimeRealRunsForTests()
    })

    it('performs a real minimal inference for brain CLIs and reports 实测通过 honestly', async () => {
      const captured: StructuredCliRequest<unknown>[] = []
      const fakeRunner = makeFakeRunner(async <T>(
        req: StructuredCliRequest<T>
      ): Promise<StructuredCliResult<T>> => {
        captured.push(req)
        return {
          data: { ok: true } as unknown as T,
          rawOutput: '{"ok":true}',
          modelUsed: 'fake-model',
          durationMs: 42
        }
      })

      const res = await testRuntimeConnectivity('cli_agy', {
        // node 本体即可通过 --version 探测（辅助信息），真实推理走注入的替身
        resolveOverride: () => ({
          executable: process.execPath,
          prefixArgs: [],
          resolvedPath: process.execPath
        }),
        cliRunnerOverride: fakeRunner
      })

      expect(res.ok).toBe(true)
      expect(res.error).toBeNull()
      expect(res.output).toBe('实测通过：完成了一次真实推理（42 ms，模型 fake-model）')
      expect(res.version).toBeTruthy()

      expect(captured).toHaveLength(1)
      const req = captured[0]!
      expect(req.runtimeId).toBe('cli_agy')
      expect(req.prompt).toBe('这是连通性测试，请只返回 {"ok": true}')
      expect(req.timeoutMs).toBe(75_000)
      expect(req.jsonSchema).toEqual({
        type: 'object',
        properties: { ok: { type: 'boolean' } },
        required: ['ok'],
        additionalProperties: false
      })
      // 一次性临时工作目录，跑完即清理
      expect(req.workDir).toContain(join(tmpdir(), 'tk-money-connectivity-'))
      expect(existsSync(req.workDir)).toBe(false)

      // 注入的替身不是真实调用，不应写入真实调用登记
      expect(getRuntimeRealRuns().size).toBe(0)
      expect(fakeRunner).toHaveBeenCalledOnce()
    })

    it('reports 实测失败 with the reason when the real inference throws', async () => {
      const fakeRunner = makeFakeRunner(async () => {
        throw new Error('模型连接失败')
      })

      const res = await testRuntimeConnectivity('cli_codex', {
        resolveOverride: () => ({
          executable: process.execPath,
          prefixArgs: [],
          resolvedPath: process.execPath
        }),
        cliRunnerOverride: fakeRunner
      })

      expect(res.ok).toBe(false)
      expect(res.output).toBe('实测失败：模型连接失败')
      expect(res.error).toBe('模型连接失败')
    })

    it('reports 未安装 without attempting any inference when the CLI cannot be resolved', async () => {
      const fakeRunner = makeFakeRunner(async () => {
        throw new Error('should not run')
      })

      const res = await testRuntimeConnectivity('cli_claude', {
        resolveOverride: () => null,
        cliRunnerOverride: fakeRunner
      })

      expect(res.ok).toBe(false)
      expect(res.output).toBe('实测失败：本机没有找到该 CLI（未安装），无法实测。')
      expect(res.error).toContain('not found')
      expect(fakeRunner).not.toHaveBeenCalled()
    })

    it('keeps local_builtin honest: rule-based engine with no model, no real-run claim', async () => {
      const res = await testRuntimeConnectivity('local_builtin')
      expect(res.ok).toBe(true)
      expect(res.runtimeId).toBe('local_builtin')
      expect(res.output).toContain('内置规则')
      expect(res.output).toContain('不经过任何模型')
      expect(res.output).not.toContain('连通')
    })

    it('keeps the mmx probe non-billing and says generation was not tested', async () => {
      // node 本体充当假 mmx：--version 正常退出；auth 子命令报错（被当作鉴权未知）
      const res = await testRuntimeConnectivity('cli_mmx', {
        resolveOverride: () => ({
          executable: process.execPath,
          prefixArgs: [],
          resolvedPath: process.execPath
        })
      })

      expect(res.ok).toBe(true)
      expect(res.output).toContain('未实测生成')
    })
  })

  describe('MiniMax mmx media adapter (args & end-to-end execution)', () => {
    it('builds exact verified mmx video generate flags', () => {
      const args = buildMmxVideoArgs({
        prompt: 'Slow-motion silicone cat paw squish on desk',
        firstFramePath: 'C:\\frames\\start.jpg',
        lastFramePath: 'C:\\frames\\end.jpg',
        subjectImagePath: 'C:\\sku\\catpaw.png',
        outPath: 'C:\\out\\shot_01.mp4',
        region: 'cn'
      })

      expect(args).toEqual([
        'video',
        'generate',
        '--prompt',
        'Slow-motion silicone cat paw squish on desk',
        '--first-frame',
        'C:\\frames\\start.jpg',
        '--last-frame',
        'C:\\frames\\end.jpg',
        '--subject-image',
        'C:\\sku\\catpaw.png',
        '--download',
        'C:\\out\\shot_01.mp4',
        '--non-interactive',
        '--output',
        'json',
        '--region',
        'cn'
      ])
    })

    it('builds exact verified mmx speech synthesize flags with stdin text-file', () => {
      const args = buildMmxSpeechArgs({
        outPath: 'C:\\out\\voiceover.mp3',
        language: 'English',
        voice: 'English_expressive_narrator',
        subtitles: true,
        region: 'cn'
      })

      expect(args).toEqual([
        'speech',
        'synthesize',
        '--text-file',
        '-',
        '--out',
        'C:\\out\\voiceover.mp3',
        '--language',
        'English',
        '--voice',
        'English_expressive_narrator',
        '--subtitles',
        '--non-interactive',
        '--output',
        'json',
        '--region',
        'cn'
      ])
    })

    it('runs generateVideoWithMmx and synthesizeSpeechWithMmx end-to-end via mock commandOverride', async () => {
      const mockMmx = join(tempRoot, 'mock-mmx.cjs')
      writeFileSync(
        mockMmx,
        `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'video' && args[1] === 'generate') {
  const dlIdx = args.indexOf('--download');
  const outPath = args[dlIdx + 1];
  fs.writeFileSync(outPath, Buffer.from('FAKE_MP4_BYTES'));
  console.log(JSON.stringify({ status: 'succeeded', task_id: 'vid_123', file: outPath }));
  process.exit(0);
}
if (args[0] === 'speech' && args[1] === 'synthesize') {
  const outIdx = args.indexOf('--out');
  const outPath = args[outIdx + 1];
  let stdinText = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => (stdinText += c));
  process.stdin.on('end', () => {
    fs.writeFileSync(outPath, Buffer.from('MP3:' + stdinText));
    console.log(JSON.stringify({ status: 'succeeded', chars: stdinText.length }));
  });
}
`,
        'utf-8'
      )

      const videoOut = join(tempRoot, 'mmx-out', 'clip.mp4')
      const videoLog = join(tempRoot, 'mmx-out', 'video.log')
      const videoRes = await generateVideoWithMmx({
        prompt: 'Desk close-up demo',
        outPath: videoOut,
        logPath: videoLog,
        region: 'cn',
        commandOverride: { executable: process.execPath, prefixArgs: [mockMmx], resolvedPath: mockMmx }
      })
      expect(existsSync(videoOut)).toBe(true)
      expect(videoRes.metadata?.task_id).toBe('vid_123')
      expect(readRunLogTail(videoLog)).toContain('runtime=cli_mmx op=video.generate')

      const speechOut = join(tempRoot, 'mmx-out', 'vo.mp3')
      const speechLog = join(tempRoot, 'mmx-out', 'speech.log')
      const speechRes = await synthesizeSpeechWithMmx({
        text: 'Squeeze away stress in 3 seconds!',
        outPath: speechOut,
        logPath: speechLog,
        language: 'English',
        subtitles: true,
        commandOverride: { executable: process.execPath, prefixArgs: [mockMmx], resolvedPath: mockMmx }
      })
      expect(existsSync(speechOut)).toBe(true)
      expect(readFileSync(speechOut, 'utf-8')).toBe('MP3:Squeeze away stress in 3 seconds!')
      expect(speechRes.metadata?.chars).toBe(33)
      expect(readRunLogTail(speechLog)).toContain('runtime=cli_mmx op=speech.synthesize')

      // Cancellation via AbortSignal terminates mmx child cleanly with AbortError
      const slowMmx = join(tempRoot, 'mock-mmx-slow.cjs')
      writeFileSync(slowMmx, `setInterval(() => {}, 5000);`, 'utf-8')
      const controller = new AbortController()
      const cancelLog = join(tempRoot, 'mmx-out', 'cancel.log')
      const cancelPromise = generateVideoWithMmx({
        prompt: 'Long render',
        outPath: join(tempRoot, 'mmx-out', 'cancelled.mp4'),
        logPath: cancelLog,
        timeoutMs: 30_000,
        signal: controller.signal,
        commandOverride: { executable: process.execPath, prefixArgs: [slowMmx], resolvedPath: slowMmx }
      })
      setTimeout(() => controller.abort(), 150)
      await expect(cancelPromise).rejects.toMatchObject({ name: 'AbortError' })
      expect(readRunLogTail(cancelLog)).toContain('[cancelled]')
    })
  })

  describe('detectInstalledRuntimes & testRuntimeConnectivity', () => {
    it(
      'returns all 10 runtime entries with accurate capability flags and local_builtin available',
      async () => {
        expect(resolveCliCommand('local_builtin')).toBeNull()

        const runtimes = await detectInstalledRuntimes()
        expect(runtimes).toHaveLength(10)

        const byId = new Map(runtimes.map((r) => [r.id, r]))
        expect(Array.from(byId.keys())).toEqual([
          'cli_agy',
          'cli_codex',
          'cli_claude',
          'cli_gemini',
          'cli_mcode',
          'cli_zcode',
          'cli_kimi',
          'cli_dsh',
          'cli_mmx',
          'local_builtin'
        ])

        const agy = byId.get('cli_agy')!
        expect(agy.category).toBe('brain')
        expect(agy.supportsNativeVideo).toBe(true)
        expect(agy.supportsStructuredSchema).toBe(true)
        expect(agy.supportsCancel).toBe(true)
        if (agy.available) {
          expect(agy.resolvedPath).toBeTruthy()
          expect(agy.version).toBeTruthy()
        }

        const codex = byId.get('cli_codex')!
        expect(codex.category).toBe('brain')
        expect(codex.supportsStructuredSchema).toBe(true)

        const claude = byId.get('cli_claude')!
        expect(claude.category).toBe('brain')
        expect(claude.supportsStructuredSchema).toBe(true)

        const mmx = byId.get('cli_mmx')!
        expect(mmx.category).toBe('media')
        expect(mmx.supportsMediaGen).toBe(true)
        if (mmx.available) {
          expect(mmx.resolvedPath).toBeTruthy()
          expect(mmx.version).toBeTruthy()
          expect(['ready', 'missing_auth', 'unknown']).toContain(mmx.authStatus)
        }

        const dsh = byId.get('cli_dsh')!
        expect(dsh.category).toBe('brain')
        expect(dsh.supportsStructuredSchema).toBe(false)
        // DSH-01：检测结果必须标明来源；本仓库尚未暂存内置 runtime 时是 external（不是 bundled）
        expect(['bundled', 'external']).toContain(dsh.source)
        if (dsh.available) {
          expect(dsh.resolvedPath).toBeTruthy()
          if (dsh.source === 'bundled') {
            expect(dsh.version).toBe('0.3.0-rc.3')
          }
        }

        const mcode = byId.get('cli_mcode')!
        expect(mcode.category).toBe('brain')
        expect(mcode.supportsStructuredSchema).toBe(true)

        const zcode = byId.get('cli_zcode')!
        expect(zcode.category).toBe('brain')
        expect(zcode.supportsStructuredSchema).toBe(false)

        const kimi = byId.get('cli_kimi')!
        expect(kimi.category).toBe('brain')
        expect(kimi.supportsStructuredSchema).toBe(false)

        const builtin = byId.get('local_builtin')!
        expect(builtin.category).toBe('builtin')
        expect(builtin.available).toBe(true)
        expect(builtin.authStatus).toBe('ready')

        // 每条 RuntimeInfo 都带 lastRealRun：内置引擎固定 null，CLI 运行时为 null 或真实调用记录
        for (const rt of runtimes) {
          if (rt.id === 'local_builtin') {
            expect(rt.lastRealRun ?? null).toBeNull()
          } else {
            expect(rt.lastRealRun === null || typeof rt.lastRealRun === 'object').toBe(true)
            if (rt.lastRealRun) {
              expect(typeof rt.lastRealRun.ok).toBe('boolean')
              expect(typeof rt.lastRealRun.at).toBe('string')
            }
          }
        }

        const builtinTest = await testRuntimeConnectivity('local_builtin')
        expect(builtinTest.ok).toBe(true)
        expect(builtinTest.runtimeId).toBe('local_builtin')
        expect(builtinTest.error).toBeNull()
        expect(builtinTest.output).toContain('不经过任何模型')
      },
      // DSH 桌面版 CLI 是 Electron 冷启动，探测比纯 node 的 CLI 慢；给它留足时间
      60_000
    )
  })
})
