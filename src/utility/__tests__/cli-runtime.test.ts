import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  detectInstalledRuntimes,
  resolveCliCommand,
  resolveWindowsNpmShim,
  testRuntimeConnectivity,
  type ResolvedCommand
} from '../runtime/cli-detector'
import { buildCliInvocation, readRunLogTail, runStructuredCli } from '../runtime/cli-runner'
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

  describe('buildCliInvocation (security & verified flags for all 4 brain CLIs)', () => {
    const baseSchemaPath = 'C:\\runs\\run_1\\schema.json'
    const baseSchemaCompact = '{"type":"object","properties":{"summary":{"type":"string"}}}'
    const baseOutputPath = 'C:\\runs\\run_1\\output.json'
    const baseWorkDir = 'C:\\runs\\run_1'

    it('builds cli_agy invocation with --mode plan --sandbox, stream-json, --json-schema, --add-dir, and --model', () => {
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
        '--print',
        '--output-format',
        'stream-json',
        '--json-schema',
        baseSchemaPath,
        '--mode',
        'plan',
        '--sandbox',
        '--print-timeout',
        '180s',
        '--add-dir',
        'C:\\assets\\media1',
        '--add-dir',
        'C:\\assets\\media2',
        '--model',
        'gemini-3-pro'
      ])
      expect(inv.args).not.toContain('--yolo')
      expect(inv.args).not.toContain('--dangerously-skip-permissions')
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
      expect(existsSync(join(workDir, 'schema.json'))).toBe(true)
      expect(existsSync(logPath)).toBe(true)

      const logTail = readRunLogTail(logPath)
      expect(logTail).toContain('[start] runtime=cli_codex')
      expect(logTail).toContain('analyzing prompt')
      expect(logTail).toContain('[done] runtime=cli_codex')
    })

    it('parses stream-json for cli_agy, structured_output for cli_claude, and fenced response for cli_gemini', async () => {
      // 1. cli_agy stream-json
      const agyScript = join(tempRoot, 'mock-agy.cjs')
      writeFileSync(
        agyScript,
        `
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'init', model: 'gemini-3-pro' }));
  console.log(JSON.stringify({ type: 'progress', status: 'watching mp4' }));
  console.log(JSON.stringify({
    type: 'result',
    structured_output: { hook: 'agy native mp4 hook', score: 97, echoPromptSnippet: 'ok' }
  }));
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
      'returns all 6 runtime entries with accurate capability flags and local_builtin available',
      async () => {
        expect(resolveCliCommand('local_builtin')).toBeNull()

        const runtimes = await detectInstalledRuntimes()
        expect(runtimes).toHaveLength(6)

        const byId = new Map(runtimes.map((r) => [r.id, r]))
        expect(Array.from(byId.keys())).toEqual([
          'cli_agy',
          'cli_codex',
          'cli_claude',
          'cli_gemini',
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

        const builtin = byId.get('local_builtin')!
        expect(builtin.category).toBe('builtin')
        expect(builtin.available).toBe(true)
        expect(builtin.authStatus).toBe('ready')

        const builtinTest = await testRuntimeConnectivity('local_builtin')
        expect(builtinTest.ok).toBe(true)
        expect(builtinTest.runtimeId).toBe('local_builtin')
        expect(builtinTest.error).toBeNull()
      },
      20_000
    )
  })
})
