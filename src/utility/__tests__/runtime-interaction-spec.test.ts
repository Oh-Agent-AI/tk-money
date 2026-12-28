import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  AGY_READ_ONLY_SETTINGS_JSON,
  CODEX_HOST_TOOL_CONFIG_ARGS,
  CODEX_HOST_TOOL_EXEC_ARGS,
  CODEX_HOST_TOOL_PROBE_ARGS,
  CODEX_HOST_TOOLS_DISABLED_FEATURES,
  RUNTIME_INTERACTION_SPECS,
  RuntimePromptBudgetExceededError,
  STRUCTURED_CLI_RUNTIME_IDS,
  ZCODE_ARGV_PROMPT_MAX_BYTES,
  framePromptPayload,
  getRuntimeInteractionSpec,
  type RuntimeInteractionBuildArgsInput,
  type StructuredCliRuntimeId
} from '../../shared/runtime-interaction'
import {
  ENGINE_FAILURE_KINDS,
  RUNTIME_ERROR_MATCHERS,
  classifyEngineFailure,
  engineRecoveryPolicy,
  readAttachedEngineFailure
} from '../../shared/engine-failure'
import { RUNTIME_DESCRIPTORS } from '../../shared/runtime-descriptors'
import {
  StructuredCliNotStartedError,
  buildCliInvocation,
  runStructuredCli,
  CODEX_HOST_TOOL_EXEC_ARGS as RUNNER_CODEX_EXEC_ARGS,
  CODEX_HOST_TOOL_PROBE_ARGS as RUNNER_CODEX_PROBE_ARGS
} from '../runtime/cli-runner'
import { appendOutputContractPrompt } from '../runtime/output-contract'
import { codexContractPrompt, requiresPromptSchema } from '../runtime/codex-output'
import type { ResolvedCommand } from '../runtime/cli-detector'
import { resolveLockedSidecarEntry } from './helpers/locked-sidecar'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/** 改造前 cli-runner.ts 的 buildCliInvocation switch 原文复刻（仅 Codex 非 hostToolsOnly 按决策 #7 增加 --ephemeral）。 */
function legacyCliArgs(opts: {
  runtimeId: string
  schemaFilePath: string
  schemaJsonCompact: string
  codexPromptSchema?: boolean
  codexOmitRemovedFlag?: boolean
  outputFilePath: string
  workDir: string
  addDirs?: string[]
  imagePaths?: string[]
  modelOverride?: string | null
  effort?: string | null
  prompt?: string
  hostToolsOnly?: boolean
  timeoutSec: number
}): string[] {
  const addDirs = (opts.addDirs ?? []).map((d) => d.trim()).filter(Boolean)
  const imagePaths = (opts.imagePaths ?? []).map((p) => p.trim()).filter(Boolean)
  const modelOverride = opts.modelOverride?.trim() || null
  const effort = opts.effort?.trim() || null
  const timeoutSec = Math.max(1, Math.ceil(opts.timeoutSec))

  switch (opts.runtimeId) {
    case 'cli_agy':
      return [
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--json-schema',
        opts.schemaFilePath,
        '--mode',
        'plan',
        '--sandbox',
        '--settings',
        '{"permissions":{"deny":["command(*)"]}}',
        '--print-timeout',
        `${timeoutSec}s`,
        ...addDirs.flatMap((d) => ['--add-dir', d]),
        ...(modelOverride ? ['--model', modelOverride] : [])
      ]
    case 'cli_codex':
      return [
        'exec',
        '--skip-git-repo-check',
        '--sandbox',
        'read-only',
        ...(opts.hostToolsOnly
          ? [
              '--ignore-user-config',
              '--ignore-rules',
              '--ephemeral',
              ...CODEX_HOST_TOOLS_DISABLED_FEATURES.filter(
                (f) => !opts.codexOmitRemovedFlag || f !== 'incremental_tools_legacy_gcp'
              ).flatMap((f) => ['--disable', f]),
              ...CODEX_HOST_TOOL_CONFIG_ARGS
            ]
          : ['--ephemeral']),
        '-C',
        opts.workDir,
        ...(opts.codexPromptSchema ? [] : ['--output-schema', opts.schemaFilePath]),
        '-o',
        opts.outputFilePath,
        '--json',
        ...imagePaths.flatMap((p) => ['-i', p]),
        ...(modelOverride ? ['--model', modelOverride] : []),
        ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : []),
        '-'
      ]
    case 'cli_claude': {
      const claudeDirs = new Set(addDirs)
      for (const img of imagePaths) claudeDirs.add(dirname(img))
      const needsFileAccess = claudeDirs.size > 0
      return [
        '-p',
        '--output-format',
        'json',
        '--json-schema',
        opts.schemaJsonCompact,
        '--no-session-persistence',
        '--permission-mode',
        'plan',
        '--tools',
        needsFileAccess ? 'Read' : '',
        ...[...claudeDirs].flatMap((d) => ['--add-dir', d]),
        ...(modelOverride ? ['--model', modelOverride] : []),
        ...(effort ? ['--effort', effort] : [])
      ]
    }
    case 'cli_gemini':
      return [
        '-o',
        'json',
        '--approval-mode',
        'default',
        ...(modelOverride ? ['-m', modelOverride] : [])
      ]
    case 'cli_mcode':
      return [
        'exec',
        '--input',
        '-',
        '--output-format',
        'json',
        '--output-schema',
        opts.schemaFilePath,
        '-o',
        opts.outputFilePath,
        '--cwd',
        opts.workDir,
        '--permission',
        'smart',
        ...imagePaths.flatMap((p) => ['--file', p]),
        ...(modelOverride ? ['--model', modelOverride] : []),
        ...(effort ? ['--effort', effort] : [])
      ]
    case 'cli_zcode':
      return [
        '-p',
        opts.prompt ?? '',
        '--json',
        '--mode',
        'plan',
        '--no-color',
        '--cwd',
        opts.workDir,
        ...imagePaths.flatMap((p) => ['--attach', p])
      ]
    default:
      throw new Error(`unexpected runtime ${opts.runtimeId}`)
  }
}

const RESOLVED: ResolvedCommand = {
  executable: '/opt/test/bin/runtime',
  prefixArgs: ['--launcher-flag'],
  resolvedPath: '/opt/test/bin/runtime'
}

const BASE_INPUT: RuntimeInteractionBuildArgsInput = {
  schemaFilePath: '/tmp/host/schema.json',
  schemaJsonCompact: '{"type":"object","properties":{"ok":{"type":"boolean"}}}',
  outputFilePath: '/tmp/host/output.json',
  workDir: '/tmp/work dir',
  prompt: '请输出 JSON 结果',
  timeoutSec: 120.2
}

const COMBINATIONS: Array<{ label: string; patch: Partial<RuntimeInteractionBuildArgsInput> }> = [
  { label: '默认', patch: {} },
  { label: '带 modelOverride', patch: { modelOverride: '  provider/model-x  ' } },
  { label: '带 effort', patch: { effort: ' high ' } },
  { label: 'modelOverride + effort + 空白值清洗', patch: { modelOverride: '  ', effort: 'low', timeoutSec: 0.5 } },
  { label: '带 imagePaths（含空白项）', patch: { imagePaths: ['/tmp/a.png', ' ', '/tmp/b.jpg'] } },
  { label: '多 addDirs', patch: { addDirs: [' /tmp/d1 ', '/tmp/d2', ''] } },
  { label: 'imagePaths + addDirs（claude Read 工具）', patch: { addDirs: ['/tmp/d1'], imagePaths: ['/tmp/d1/img.png'] } },
  { label: 'hostToolsOnly 开', patch: { hostToolsOnly: true } },
  { label: 'hostToolsOnly 关', patch: { hostToolsOnly: false } },
  { label: 'codexPromptSchema=true（Codex Prompt 契约路径）', patch: { codexPromptSchema: true } },
  {
    label: 'codexOmitRemovedFlag=true（Codex 0.180 移除开关兼容）',
    patch: { hostToolsOnly: true, codexOmitRemovedFlag: true }
  },
  {
    label: 'codexOmitRemovedFlag=false（Codex 全量开关）',
    patch: { hostToolsOnly: true, codexOmitRemovedFlag: false }
  },
  {
    label: '全参数组合',
    patch: {
      modelOverride: 'custom-model',
      effort: 'max',
      addDirs: ['/tmp/extra1', '/tmp/extra2'],
      imagePaths: ['/tmp/extra1/pic.jpg'],
      prompt: '全参数组合 prompt',
      timeoutSec: 45
    }
  }
]

function writeFakeCli(dir: string, body: string): { executable: string; prefixArgs: string[]; resolvedPath: string } {
  const script = join(dir, `fake-cli-${Math.random().toString(36).slice(2)}.mjs`)
  writeFileSync(script, body, 'utf-8')
  return { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
}

describe('RuntimeInteractionSpec 声明与注册表', () => {
  it('注册表只含 6 个一次性 CLI runtime，各 spec 元数据自洽且策略部分可 JSON 序列化', () => {
    expect(STRUCTURED_CLI_RUNTIME_IDS).toEqual([
      'cli_agy',
      'cli_codex',
      'cli_claude',
      'cli_gemini',
      'cli_mcode',
      'cli_zcode'
    ])
    expect(Object.keys(RUNTIME_INTERACTION_SPECS).sort()).toEqual([...STRUCTURED_CLI_RUNTIME_IDS].sort())
    for (const id of STRUCTURED_CLI_RUNTIME_IDS) {
      const spec = getRuntimeInteractionSpec(id)
      expect(spec.runtimeId).toBe(id)
      expect(RUNTIME_INTERACTION_SPECS[id]).toBe(spec)
      expect(spec.binary).toBeTruthy()
      expect(spec.displayName).toBeTruthy()
      expect(spec.sessionCapabilities).toMatchObject({
        sessionAttachment: RUNTIME_DESCRIPTORS[id].sessionAttachment,
        driverKind: RUNTIME_DESCRIPTORS[id].driverKind,
        toolChannel: RUNTIME_DESCRIPTORS[id].toolChannel
      })
      expect(() =>
        JSON.stringify({
          binary: spec.binary,
          promptDelivery: spec.promptDelivery,
          schemaPolicy: spec.schemaPolicy,
          modelEffort: spec.modelEffort,
          sessionCapabilities: spec.sessionCapabilities,
          modelsDiscovery: spec.modelsDiscovery,
          retryPolicy: spec.retryPolicy
        })
      ).not.toThrow()
    }
  })

  it('model/effort/image/schema 元数据与实际 builder 行为一致', () => {
    expect(getRuntimeInteractionSpec('cli_agy').modelEffort).toMatchObject({ modelFlag: '--model', effortFlag: null })
    expect(getRuntimeInteractionSpec('cli_codex').modelEffort).toMatchObject({
      modelFlag: '--model',
      effortFlag: null,
      effortConfigKey: 'model_reasoning_effort'
    })
    expect(getRuntimeInteractionSpec('cli_claude').modelEffort).toMatchObject({ modelFlag: '--model', effortFlag: '--effort' })
    expect(getRuntimeInteractionSpec('cli_mcode').modelEffort).toMatchObject({ modelFlag: '--model', effortFlag: '--effort' })
    expect(getRuntimeInteractionSpec('cli_gemini').modelEffort).toMatchObject({ modelFlag: '-m', effortFlag: null })
    expect(getRuntimeInteractionSpec('cli_zcode').modelEffort).toMatchObject({ modelFlag: null, effortFlag: null })

    for (const id of STRUCTURED_CLI_RUNTIME_IDS) {
      const spec = getRuntimeInteractionSpec(id)
      const args = spec.buildArgs(BASE_INPUT)
      if (spec.modelEffort.effortFlag) {
        expect(spec.buildArgs({ ...BASE_INPUT, effort: 'high' })).toContain(spec.modelEffort.effortFlag)
      }
      if (spec.nativeImageFlag) {
        expect(spec.buildArgs({ ...BASE_INPUT, imagePaths: ['/tmp/x.png'] })).toContain(spec.nativeImageFlag)
      }
      expect(args.length).toBeGreaterThan(0)
    }
  })
})

describe('RuntimeInteractionSpec buildArgs 与改造前 buildCliInvocation 逐项等价', () => {
  for (const id of STRUCTURED_CLI_RUNTIME_IDS) {
    it(`${id}：spec.buildArgs 与 buildCliInvocation 及历史 argv 在 13 组参数下完全一致`, () => {
      const spec = RUNTIME_INTERACTION_SPECS[id]
      for (const combo of COMBINATIONS) {
        const input: RuntimeInteractionBuildArgsInput = { ...BASE_INPUT, ...combo.patch }
        const specArgs = spec.buildArgs(input)
        const inv = buildCliInvocation({
          ...input,
          runtimeId: id,
          resolved: RESOLVED
        })
        expect(inv.executable, `${id}/${combo.label} executable`).toBe(RESOLVED.executable)
        expect(inv.args, `${id}/${combo.label} 含 prefixArgs`).toEqual([...RESOLVED.prefixArgs, ...specArgs])
        expect(specArgs, `${id}/${combo.label} 与历史 argv 等价`).toEqual(legacyCliArgs({ ...input, runtimeId: id }))
        expect(inv.outputFilePath, `${id}/${combo.label} outputFilePath`).toBe(
          spec.usesOutputFile ? BASE_INPUT.outputFilePath : null
        )
      }
    })
  }

  it('cli_dsh / cli_kimi 非一次性 CLI 参数车道，buildCliInvocation 保持原有拒绝错误', () => {
    for (const [runtimeId, message] of [
      ['cli_dsh', 'cli_dsh runs over ACP, not CLI arguments'],
      ['cli_kimi', 'cli_kimi runs over ACP, not CLI arguments']
    ] as const) {
      expect(() => buildCliInvocation({ ...BASE_INPUT, runtimeId, resolved: RESOLVED })).toThrowError(
        StructuredCliNotStartedError
      )
      try {
        buildCliInvocation({ ...BASE_INPUT, runtimeId, resolved: RESOLVED })
      } catch (err) {
        expect((err as Error).message).toBe(message)
      }
    }
  })

  it('cli_agy 的 --settings 硬阻断 shell 参数保持原位（--sandbox 之后、--print-timeout 之前）', () => {
    const args = buildCliInvocation({
      ...BASE_INPUT,
      runtimeId: 'cli_agy',
      resolved: RESOLVED,
      timeoutSec: 60
    }).args
    const sbIdx = args.indexOf('--sandbox')
    expect(sbIdx).toBeGreaterThan(-1)
    expect(args[sbIdx + 1]).toBe('--settings')
    expect(args[sbIdx + 2]).toBe(AGY_READ_ONLY_SETTINGS_JSON)
    expect(args[sbIdx + 3]).toBe('--print-timeout')
    expect(getRuntimeInteractionSpec('cli_agy').readOnlyPolicy).toEqual({
      flag: '--settings',
      settingsJson: AGY_READ_ONLY_SETTINGS_JSON,
      deniesCommandExecution: true
    })
    expect(args).not.toContain('--dangerously-skip-permissions')
    expect(args).not.toContain('--yolo')
  })
})

describe('Codex --ephemeral 与 hostToolsOnly 隔离参数边界（决策 #7）', () => {
  it('非 hostToolsOnly 一次性 codex exec 含单个 --ephemeral，不含 --ignore-user-config / --ignore-rules', () => {
    for (const promptSchema of [false, true]) {
      const inv = buildCliInvocation({
        ...BASE_INPUT,
        runtimeId: 'cli_codex',
        resolved: RESOLVED,
        codexPromptSchema: promptSchema
      })
      expect(inv.args[RESOLVED.prefixArgs.length]).toBe('exec')
      expect(inv.args.filter((a) => a === '--ephemeral')).toHaveLength(1)
      expect(inv.args).not.toContain('--ignore-user-config')
      expect(inv.args).not.toContain('--ignore-rules')
      expect(inv.args[inv.args.indexOf('--sandbox') + 1]).toBe('read-only')
    }
  })

  it('hostToolsOnly 保持完整隔离参数且 --ephemeral 不重复；codexOmitRemovedFlag 仅影响 legacy_gcp 开关', () => {
    const inv = buildCliInvocation({
      ...BASE_INPUT,
      runtimeId: 'cli_codex',
      resolved: RESOLVED,
      hostToolsOnly: true,
      codexOmitRemovedFlag: false
    })
    expect(inv.args.filter((a) => a === '--ephemeral')).toHaveLength(1)
    expect(inv.args).toContain('--ignore-user-config')
    expect(inv.args).toContain('--ignore-rules')
    expect(inv.args).toContain('incremental_tools_legacy_gcp')

    const omit = buildCliInvocation({
      ...BASE_INPUT,
      runtimeId: 'cli_codex',
      resolved: RESOLVED,
      hostToolsOnly: true,
      codexOmitRemovedFlag: true
    })
    expect(omit.args).not.toContain('incremental_tools_legacy_gcp')
    expect(omit.args).toContain('shell_tool')

    // 与 adapter 指纹共用的导出常量保持一致
    expect(RUNNER_CODEX_EXEC_ARGS).toEqual(CODEX_HOST_TOOL_EXEC_ARGS)
    expect(RUNNER_CODEX_PROBE_ARGS).toEqual(CODEX_HOST_TOOL_PROBE_ARGS)
    const spec = getRuntimeInteractionSpec('cli_codex')
    expect(spec.codexIsolation?.hostToolExecArgs).toBe(CODEX_HOST_TOOL_EXEC_ARGS)
    expect(spec.codexIsolation?.hostExecArgs(true)).toEqual(omit.args.slice(omit.args.indexOf('--ignore-user-config'), omit.args.indexOf('-C')))
  })
})

describe('promptDelivery 与 schemaPolicy 驱动行为', () => {
  it('promptDelivery：agy NDJSON 帧与其余 stdin_text 裸文本、zcode argv_prompt 预算元数据', () => {
    const agy = getRuntimeInteractionSpec('cli_agy')
    expect(agy.promptDelivery).toEqual({ kind: 'stdin_ndjson_agy' })
    const framed = framePromptPayload(agy, '第一行\n"quoted"')
    expect(framed.endsWith('\n')).toBe(true)
    expect(framed.trim().split('\n')).toHaveLength(1)
    expect(JSON.parse(framed)).toEqual({ event: 'user', message: { content: '第一行\n"quoted"' } })

    for (const id of ['cli_codex', 'cli_claude', 'cli_gemini', 'cli_mcode', 'cli_zcode'] as const) {
      const spec = getRuntimeInteractionSpec(id)
      expect(spec.promptDelivery.kind).not.toBe('stdin_ndjson_agy')
      expect(framePromptPayload(spec, 'raw prompt')).toBe('raw prompt')
    }
    expect(getRuntimeInteractionSpec('cli_zcode').promptDelivery).toEqual({
      kind: 'argv_prompt',
      flag: '-p',
      budgetBytes: ZCODE_ARGV_PROMPT_MAX_BYTES
    })
  })

  it.skipIf(!resolveLockedSidecarEntry())('runStructuredCli 子进程实测（fake ACP）：agy 走 AIE 一次性会话并把 OUTPUT CONTRACT 结果按 Zod 校验', async () => {
    const dir = makeTempDir('p1-spec-agy-acp-')
    const capturePath = join(dir, 'capture.json')
    const script = join(dir, 'fake-acp.mjs')
    writeFileSync(script, `
import readline from 'node:readline'
import { writeFileSync } from 'node:fs'
const rl = readline.createInterface({ input: process.stdin })
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false }, authMethods: [] } })
  } else if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: 'native-agy-once-1', configOptions: [] } })
  } else if (msg.method === 'session/prompt') {
    writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ prompt: msg.params?.prompt }))
    send({ method: 'session/update', params: { sessionId: msg.params?.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{\"summary\":\"s\",\"body\":\"b\"}' } } } })
    send({ id: msg.id, result: { stopReason: 'end_turn' } })
  } else if (msg.id !== undefined) {
    send({ id: msg.id, result: {} })
  }
})
`, 'utf-8')
    const schema = {
      type: 'object',
      properties: { summary: { type: 'string' }, body: { type: 'string' } },
      required: ['summary', 'body'],
      additionalProperties: false
    }
    const result = await runStructuredCli({
      runtimeId: 'cli_agy',
      prompt: '写一条文案',
      jsonSchema: schema,
      zodSchema: z.object({ summary: z.string(), body: z.string() }),
      workDir: dir,
      logPath: join(dir, 'run.log'),
      commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
    })
    expect(result.data).toEqual({ summary: 's', body: 'b' })
    const captured = JSON.parse(readFileSync(capturePath, 'utf-8')) as { prompt: unknown }
    const promptText = JSON.stringify(captured.prompt)
    expect(promptText).toContain('写一条文案')
    expect(promptText).toContain('[OUTPUT CONTRACT]')
    expect(promptText).toContain(JSON.stringify(schema).replace(/"/g, '\\"'))
  }, 20_000)

  it('schemaPolicy：codex_dual_output_schema 严格 schema 走原生 --output-schema，开放 schema 走 codexContractPrompt', async () => {
    const strictSchema = {
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
      additionalProperties: false
    }
    const openSchema = {
      type: 'object',
      properties: { ok: { type: 'boolean' }, note: { type: 'string' } },
      required: ['ok'],
      additionalProperties: false
    }
    expect(requiresPromptSchema(strictSchema)).toBe(false)
    expect(requiresPromptSchema(openSchema)).toBe(true)

    for (const schema of [strictSchema, openSchema]) {
      const dir = makeTempDir('p1-spec-codex-')
      const capturePath = join(dir, 'capture.json')
      const cmd = writeFakeCli(
        dir,
        [
          "import { writeFileSync } from 'node:fs'",
          'const chunks = []',
          "process.stdin.on('data', c => chunks.push(c))",
          "process.stdin.on('end', () => {",
          `  writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ args: process.argv.slice(2), prompt: Buffer.concat(chunks).toString('utf-8') }))`,
          '  const outIdx = process.argv.indexOf("-o")',
          '  writeFileSync(process.argv[outIdx + 1], "{\\"ok\\":true}")',
          '  process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n")',
          '})'
        ].join('\n')
      )
      const res = await runStructuredCli({
        runtimeId: 'cli_codex',
        prompt: '连通测试',
        jsonSchema: schema,
        zodSchema: z.object({ ok: z.boolean() }).passthrough(),
        workDir: dir,
        logPath: join(dir, 'run.log'),
        commandOverride: cmd
      })
      expect(res.data.ok).toBe(true)
      const cap = JSON.parse(readFileSync(capturePath, 'utf-8')) as { args: string[]; prompt: string }
      expect(cap.args).toContain('--ephemeral')
      expect(cap.args).not.toContain('--ignore-user-config')
      if (requiresPromptSchema(schema)) {
        expect(cap.args).not.toContain('--output-schema')
        expect(cap.prompt).toBe(codexContractPrompt('连通测试', schema))
      } else {
        expect(cap.args).toContain('--output-schema')
        expect(cap.prompt).toBe('连通测试')
      }
    }
  })

  it('schemaPolicy：gemini prompt_only 拼 appendOutputContractPrompt；claude 走 --json-schema 紧凑参数不拼契约', async () => {
    const schema = {
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
      additionalProperties: false
    }
    expect(getRuntimeInteractionSpec('cli_gemini').schemaPolicy).toEqual({ kind: 'prompt_only' })

    const geminiDir = makeTempDir('p1-spec-gemini-')
    const geminiCap = join(geminiDir, 'capture.json')
    const geminiCmd = writeFakeCli(
      geminiDir,
      [
        "import { writeFileSync } from 'node:fs'",
        'const chunks = []',
        "process.stdin.on('data', c => chunks.push(c))",
        "process.stdin.on('end', () => {",
        `  writeFileSync(${JSON.stringify(geminiCap)}, JSON.stringify({ args: process.argv.slice(2), prompt: Buffer.concat(chunks).toString('utf-8') }))`,
        '  process.stdout.write(JSON.stringify({ response: "{\\"ok\\":true}" }))',
        '})'
      ].join('\n')
    )
    await runStructuredCli({
      runtimeId: 'cli_gemini',
      prompt: 'gemini 测试',
      jsonSchema: schema,
      zodSchema: z.object({ ok: z.boolean() }),
      workDir: geminiDir,
      logPath: join(geminiDir, 'run.log'),
      commandOverride: geminiCmd
    })
    const geminiCaptured = JSON.parse(readFileSync(geminiCap, 'utf-8')) as { args: string[]; prompt: string }
    expect(geminiCaptured.prompt).toBe(appendOutputContractPrompt('gemini 测试', schema))
    expect(geminiCaptured.args).not.toContain('--json-schema')

    const claudeDir = makeTempDir('p1-spec-claude-')
    const claudeCap = join(claudeDir, 'capture.json')
    const claudeCmd = writeFakeCli(
      claudeDir,
      [
        "import { writeFileSync } from 'node:fs'",
        'const chunks = []',
        "process.stdin.on('data', c => chunks.push(c))",
        "process.stdin.on('end', () => {",
        `  writeFileSync(${JSON.stringify(claudeCap)}, JSON.stringify({ args: process.argv.slice(2), prompt: Buffer.concat(chunks).toString('utf-8') }))`,
        '  process.stdout.write(JSON.stringify({ structured_output: { ok: true } }))',
        '})'
      ].join('\n')
    )
    await runStructuredCli({
      runtimeId: 'cli_claude',
      prompt: 'claude 测试',
      jsonSchema: schema,
      zodSchema: z.object({ ok: z.boolean() }),
      workDir: claudeDir,
      logPath: join(claudeDir, 'run.log'),
      commandOverride: claudeCmd
    })
    const claudeCaptured = JSON.parse(readFileSync(claudeCap, 'utf-8')) as { args: string[]; prompt: string }
    expect(claudeCaptured.args).toContain('--json-schema')
    expect(claudeCaptured.args[claudeCaptured.args.indexOf('--json-schema') + 1]).toBe(JSON.stringify(schema))
    expect(claudeCaptured.prompt).toBe('claude 测试')
  })

  it('schemaPolicy：mcode 走 --output-schema + -o 原生文件 schema，缺参变异可被捕获', () => {
    const mcode = getRuntimeInteractionSpec('cli_mcode')
    expect(mcode.schemaPolicy).toEqual({ kind: 'native_file_output_schema', flag: '--output-schema' })
    const inv = buildCliInvocation({ ...BASE_INPUT, runtimeId: 'cli_mcode', resolved: RESOLVED })
    expect(inv.outputFilePath).toBe(BASE_INPUT.outputFilePath)
    expect(inv.args[inv.args.indexOf('--output-schema') + 1]).toBe(BASE_INPUT.schemaFilePath)
    expect(inv.args[inv.args.indexOf('-o') + 1]).toBe(BASE_INPUT.outputFilePath)
  })
})

describe('ZCode CLI argv 预算（zcode -p 不支持 stdin prompt）', () => {
  it('预算内（含恰好 80 KiB 边界）完整传入 -p，绝不截断', () => {
    const exact = 'a'.repeat(ZCODE_ARGV_PROMPT_MAX_BYTES)
    const args = getRuntimeInteractionSpec('cli_zcode').buildArgs({ ...BASE_INPUT, prompt: exact })
    expect(args[0]).toBe('-p')
    expect(args[1]).toBe(exact)
    expect(new TextEncoder().encode(args[1]).byteLength).toBe(ZCODE_ARGV_PROMPT_MAX_BYTES)

    const inv = buildCliInvocation({
      ...BASE_INPUT,
      runtimeId: 'cli_zcode',
      resolved: RESOLVED,
      prompt: exact
    })
    expect(inv.args[inv.args.indexOf('-p') + 1]).toBe(exact)
  })

  it('超 1 字节或多字节字符超字节预算时抛中文指引错误且不启动子进程', () => {
    const overAscii = 'a'.repeat(ZCODE_ARGV_PROMPT_MAX_BYTES + 1)
    expect(() =>
      getRuntimeInteractionSpec('cli_zcode').buildArgs({ ...BASE_INPUT, prompt: overAscii })
    ).toThrowError(RuntimePromptBudgetExceededError)

    // 30000 个汉字 ≈ 90000 UTF-8 字节，但字符数远小于 80 KiB——必须按 UTF-8 字节数判定
    const overUtf8 = '字'.repeat(30_000)
    expect(overUtf8.length).toBeLessThan(ZCODE_ARGV_PROMPT_MAX_BYTES)
    try {
      buildCliInvocation({
        ...BASE_INPUT,
        runtimeId: 'cli_zcode',
        resolved: RESOLVED,
        prompt: overUtf8
      })
      throw new Error('should have thrown budget error')
    } catch (err) {
      expect(err).toBeInstanceOf(RuntimePromptBudgetExceededError)
      const msg = (err as Error).message
      expect(msg).toContain('ZCode CLI')
      expect(msg).toContain('argv 预算')
      expect(msg).toContain('未截断')
      expect(msg).toContain('精简 prompt')
      expect(msg).toContain('app-server')
    }
  })

  it('runStructuredCli 在 zcode CLI 超预算时 fail-closed，子进程未执行', async () => {
    const dir = makeTempDir('p1-spec-zcode-')
    const marker = join(dir, 'spawned.marker')
    const cmd = writeFakeCli(
      dir,
      `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, 'yes')\n`
    )
    const prevTransport = process.env.ADE_ZCODE_TRANSPORT
    process.env.ADE_ZCODE_TRANSPORT = 'cli'
    try {
      await expect(
        runStructuredCli({
          runtimeId: 'cli_zcode',
          prompt: '长'.repeat(40_000),
          jsonSchema: { type: 'object' },
          zodSchema: z.any(),
          workDir: dir,
          logPath: join(dir, 'run.log'),
          commandOverride: cmd
        })
      ).rejects.toThrowError(RuntimePromptBudgetExceededError)
      expect(() => readFileSync(marker)).toThrow()
    } finally {
      if (prevTransport === undefined) delete process.env.ADE_ZCODE_TRANSPORT
      else process.env.ADE_ZCODE_TRANSPORT = prevTransport
    }
  })
})

describe('errorMatchers 与 retryPolicy 引用 P2 engine-failure（不另写正则表）', () => {
  it('每个 spec 的 errorMatchers 直接引用 RUNTIME_ERROR_MATCHERS，无独立副本', () => {
    for (const id of STRUCTURED_CLI_RUNTIME_IDS) {
      const spec = getRuntimeInteractionSpec(id)
      const expectedMatchers = RUNTIME_ERROR_MATCHERS[id]
      if (expectedMatchers) expect(spec.errorMatchers).toBe(expectedMatchers)
      else expect(spec.errorMatchers).toEqual([])
      for (const rule of spec.errorMatchers) {
        expect(rule.pattern).toBeInstanceOf(RegExp)
        expect(ENGINE_FAILURE_KINDS).toContain(rule.kind)
      }
    }
  })

  it('P2 分类器结合各 runtime 特异 matcher 与通用兜底可用', () => {
    const cases: Array<{ runtime: StructuredCliRuntimeId; message: string; kind: string }> = [
      { runtime: 'cli_codex', message: 'Codex 账号额度已用完', kind: 'quota_exhausted' },
      { runtime: 'cli_agy', message: 'Individual quota reached for this account', kind: 'quota_exhausted' },
      { runtime: 'cli_claude', message: '{"type":"rate_limit_error"}', kind: 'rate_limited' },
      { runtime: 'cli_claude', message: 'model_not_found_error: nope', kind: 'model_unavailable' },
      { runtime: 'cli_zcode', message: 'Select a model before sending a message', kind: 'model_unavailable' },
      { runtime: 'cli_gemini', message: 'Error: request timed out after 30s', kind: 'timeout' },
      { runtime: 'cli_mcode', message: 'CLI runtime "cli_mcode" exited with code 1', kind: 'agent_execution_failed' }
    ]
    for (const c of cases) {
      expect(classifyEngineFailure({ runtime: c.runtime, message: c.message }).kind).toBe(c.kind)
    }
    expect(typeof getRuntimeInteractionSpec('cli_codex').errorMatchers[0]?.pattern).toBe('object')
    expect(readAttachedEngineFailure(Object.assign(new Error('x'), {}))).toBeNull()
  })

  it('retryPolicy 映射自 engineRecoveryPolicy(kind)，覆盖全部 13 种 EngineFailureKind', () => {
    for (const id of STRUCTURED_CLI_RUNTIME_IDS) {
      const retry = getRuntimeInteractionSpec(id).retryPolicy
      expect(retry.source).toBe('engine-failure.engineRecoveryPolicy')
      expect(Object.keys(retry.byFailureKind).sort()).toEqual([...ENGINE_FAILURE_KINDS].sort())
      for (const kind of ENGINE_FAILURE_KINDS) {
        expect(retry.byFailureKind[kind]).toEqual(engineRecoveryPolicy(kind))
      }
    }
  })
})
