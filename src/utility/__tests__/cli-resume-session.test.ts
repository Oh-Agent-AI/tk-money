import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CliResumeSession,
  type CliResumeRuntimeId,
  type CliResumeSessionOptions
} from '../agent-session/cli-resume-session'
import type { DshSessionEvent } from '../runtime/dsh-acp-client'
import type { ResolvedCommand } from '../runtime/cli-detector'

let tempRoot = ''
const events: DshSessionEvent[] = []

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'tk-money-cli-resume-'))
  events.length = 0
})

afterEach(() => {
  if (tempRoot && existsSync(tempRoot)) {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
  }
})

function commandFor(script: string): ResolvedCommand {
  return { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
}

function makeOptions(
  runtimeId: CliResumeRuntimeId,
  script: string,
  resumeSessionId?: string | null
): CliResumeSessionOptions {
  return {
    runtimeId,
    workDir: tempRoot,
    resumeSessionId: resumeSessionId ?? null,
    logPath: join(tempRoot, 'session.log'),
    onEvent: (event) => events.push(event),
    commandOverride: commandFor(script),
    // 单测不碰真实 ZCode 安装：显式关闭 Provider 环境注入
    providerEnvOverride: null
  }
}

const ZCODE_SCRIPT = `import readline from 'node:readline'
const args = process.argv.slice(2)
const pIndex = args.indexOf('-p')
const text = pIndex >= 0 ? args[pIndex + 1] : ''
const rIndex = args.indexOf('--resume')
const resumeId = rIndex >= 0 ? args[rIndex + 1] : null
if (args.includes('--fail')) {
  process.stdout.write(JSON.stringify({ status: 'failed', error: 'boom from zcode' }) + '\\n')
  process.exit(0)
}
if (!resumeId) {
  process.stdout.write(JSON.stringify({ sessionId: 'sess-z1', result: 'fresh:' + text, model: 'glm-test' }) + '\\n')
} else {
  process.stdout.write(JSON.stringify({ sessionId: resumeId, result: 'resumed:' + resumeId + ':' + text, model: 'glm-test' }) + '\\n')
}
`

describe('CliResumeSession (zcode --resume)', () => {
  it('zcode: first prompt starts a fresh session and later prompts pass --resume', async () => {
    const script = join(tempRoot, 'fake-zcode.mjs')
    writeFileSync(script, ZCODE_SCRIPT, 'utf-8')

    const session = new CliResumeSession(makeOptions('cli_zcode', script))
    const started = await session.start()
    expect(started.sessionId).toBe('') // 尚无历史会话

    const first = await session.prompt('hello')
    expect(first).toEqual({ stopReason: 'end_turn', text: 'fresh:hello' })
    expect(session.sessionId).toBe('sess-z1')

    // 模拟上层把首条消息后的 id 落库，再以 resume 方式打开
    const resumed = new CliResumeSession(makeOptions('cli_zcode', script, 'sess-z1'))
    await resumed.start()
    const second = await resumed.prompt('again')
    expect(second.text).toBe('resumed:sess-z1:again')

    // 事件：text + turn-end（每个 prompt 两个）
    expect(events.filter((e) => e.type === 'text')).toHaveLength(2)
    expect(events.filter((e) => e.type === 'turn-end')).toHaveLength(2)
  })

  it('surfaces failure status as a thrown error instead of a silent empty reply', async () => {
    const script = join(tempRoot, 'fake-zcode.mjs')
    writeFileSync(script, ZCODE_SCRIPT, 'utf-8')

    const session = new CliResumeSession(makeOptions('cli_zcode', script))
    await expect(session.prompt('--fail')).rejects.toThrow(/boom from zcode/)
  })

  it('warns once (via closed/error event) when the CLI output has no session id', async () => {
    const script = join(tempRoot, 'fake-zcode-noid.mjs')
    writeFileSync(
      script,
      `import readline from 'node:readline'
process.stdout.write(JSON.stringify({ result: 'no id here' }) + '\\n')
`,
      'utf-8'
    )

    const session = new CliResumeSession(makeOptions('cli_zcode', script))
    const result = await session.prompt('hi')
    expect(result.text).toBe('no id here')
    const closedEvents = events.filter((e) => e.type === 'closed')
    expect(closedEvents).toHaveLength(1)

    // 第二条消息不再重复告警
    await session.prompt('hi again')
    expect(events.filter((e) => e.type === 'closed')).toHaveLength(1)

    const log = readFileSync(join(tempRoot, 'session.log'), 'utf-8')
    expect(log).toContain('resume=none')
  })

  it('rejects empty prompts and works after close() is refused', async () => {
    const script = join(tempRoot, 'fake-zcode.mjs')
    writeFileSync(script, ZCODE_SCRIPT, 'utf-8')

    const session = new CliResumeSession(makeOptions('cli_zcode', script))
    await expect(session.prompt('   ')).rejects.toThrow(/消息内容不能为空/)
    session.close()
    expect(session.isClosed).toBe(true)
    await expect(session.prompt('after close')).rejects.toThrow(/already closed/)
    await session.waitForExit()
  })

  it('injects the provider runtime env into the spawned CLI process', async () => {
    const script = join(tempRoot, 'fake-zcode-env.mjs')
    writeFileSync(
      script,
      [
        "process.stdout.write(JSON.stringify({",
        "  sessionId: 'sess-env1',",
        "  result: 'builtin=' + (process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ?? '') +",
        "          '|personal=' + (process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ?? '')",
        "}) + '\\n')",
        ""
      ].join('\n'),
      'utf-8'
    )

    const session = new CliResumeSession({
      ...makeOptions('cli_zcode', script),
      providerEnvOverride: {
        env: {
          ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: '/fake/builtin/zcode-builtin.json',
          ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: '/fake/state/zcode-provider-config.json'
        },
        personalProviderConfigPath: '/fake/state/zcode-provider-config.json'
      }
    })
    const result = await session.prompt('env probe')
    expect(result.text).toBe(
      'builtin=/fake/builtin/zcode-builtin.json|personal=/fake/state/zcode-provider-config.json'
    )
    // 默认模型选择是桌面版当前在用的账号模型
    expect(session.modelSelection).toEqual({
      providerId: 'account:bigmodel-individual-coding-plan',
      modelId: 'GLM-5.4',
      reasoningLevel: 'max'
    })
    const log = readFileSync(join(tempRoot, 'session.log'), 'utf-8')
    expect(log).toContain('model=account:bigmodel-individual-coding-plan/GLM-5.4@max')
    expect(log).toContain('providerEnv=/fake/state/zcode-provider-config.json')
  })

  it('passes a host-configured model selection into the log and exposes it', async () => {
    const script = join(tempRoot, 'fake-zcode.mjs')
    writeFileSync(script, ZCODE_SCRIPT, 'utf-8')

    const session = new CliResumeSession({
      ...makeOptions('cli_zcode', script),
      modelSelection: { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.3' }
    })
    await session.prompt('hello')
    expect(session.modelSelection).toEqual({
      providerId: 'account:bigmodel-individual-coding-plan',
      modelId: 'GLM-5.3'
    })
    const log = readFileSync(join(tempRoot, 'session.log'), 'utf-8')
    expect(log).toContain('model=account:bigmodel-individual-coding-plan/GLM-5.3')
  })

  it('runs without provider env injection when explicitly disabled (providerEnvOverride=null)', async () => {
    const script = join(tempRoot, 'fake-zcode-env.mjs')
    writeFileSync(
      script,
      [
        "process.stdout.write(JSON.stringify({",
        "  sessionId: 'sess-env2',",
        "  result: 'builtin=' + (process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ?? '<unset>') +",
        "          '|personal=' + (process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ?? '<unset>')",
        "}) + '\\n')",
        ""
      ].join('\n'),
      'utf-8'
    )

    // 屏蔽运行环境里可能继承的 ZCode 变量，验证「显式关闭=不注入」本身
    const previousBuiltin = process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE
    const previousPersonal = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE
    delete process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE
    delete process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE
    try {
      const session = new CliResumeSession(makeOptions('cli_zcode', script))
      const result = await session.prompt('env probe')
      expect(result.text).toBe('builtin=<unset>|personal=<unset>')
      const log = readFileSync(join(tempRoot, 'session.log'), 'utf-8')
      expect(log).toContain('providerEnv=none')
    } finally {
      if (previousBuiltin !== undefined) process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = previousBuiltin
      if (previousPersonal !== undefined) process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = previousPersonal
    }
  })

  it('resolves provider env from the environment and writes the merged personal config', async () => {
    const script = join(tempRoot, 'fake-zcode-env.mjs')
    writeFileSync(
      script,
      [
        "import { readFileSync } from 'node:fs'",
        "const personalPath = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ?? ''",
        "let selection = 'unreadable'",
        "try { selection = JSON.parse(readFileSync(personalPath, 'utf-8')).config.defaultModelSelection.modelId } catch {}",
        "process.stdout.write(JSON.stringify({",
        "  sessionId: 'sess-env3',",
        "  result: 'builtin=' + (process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ?? '<unset>') +",
        "          '|selection=' + selection",
        "}) + '\\n')",
        ""
      ].join('\n'),
      'utf-8'
    )

    // 真实解析路径走继承环境：Built-in 指向假文件，Personal 指向用户配置（含规则键）
    const fakeBuiltin = join(tempRoot, 'fake-builtin.json')
    writeFileSync(fakeBuiltin, '{"schemaVersion":1}', 'utf-8')
    const userConfigPath = join(tempRoot, 'user-provider-config.json')
    writeFileSync(
      userConfigPath,
      JSON.stringify({
        schemaVersion: 1,
        config: { providerConfigRules: { providerRules: [{ providerId: 'user-rule' }] } }
      }),
      'utf-8'
    )
    const previousBuiltin = process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE
    const previousPersonal = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE
    process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = fakeBuiltin
    process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = userConfigPath
    try {
      // providerEnvOverride 显式 undefined：走真实解析路径（makeOptions 里的 null 只是默认占位）
      const session = new CliResumeSession({
        ...makeOptions('cli_zcode', script),
        providerEnvOverride: undefined
      })
      const result = await session.prompt('env probe')
      expect(result.text).toBe(`builtin=${fakeBuiltin}|selection=GLM-5.4`)
      // 驱动把合并后的 Provider Config 写进会话日志目录（不带用户 defaultModelSelection 的旧值）
      const written = JSON.parse(
        readFileSync(join(tempRoot, 'zcode-provider-config.json'), 'utf-8')
      )
      expect(written.config.defaultModelSelection.modelId).toBe('GLM-5.4')
      expect(written.config.providerConfigRules.providerRules).toEqual([{ providerId: 'user-rule' }])
      const log = readFileSync(join(tempRoot, 'session.log'), 'utf-8')
      expect(log).toContain(`providerEnv=${join(tempRoot, 'zcode-provider-config.json')}`)
    } finally {
      if (previousBuiltin === undefined) delete process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE
      else process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = previousBuiltin
      if (previousPersonal === undefined) delete process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE
      else process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = previousPersonal
    }
  })
})
