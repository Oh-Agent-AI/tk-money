import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CliResumeSession,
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
  runtimeId: 'cli_zcode' | 'cli_mcode',
  script: string,
  resumeSessionId?: string | null
): CliResumeSessionOptions {
  return {
    runtimeId,
    workDir: tempRoot,
    resumeSessionId: resumeSessionId ?? null,
    logPath: join(tempRoot, 'session.log'),
    onEvent: (event) => events.push(event),
    commandOverride: commandFor(script)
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

const MCODE_SCRIPT = `import readline from 'node:readline'
const args = process.argv.slice(2)
const sIndex = args.indexOf('--session')
const sessionId = sIndex >= 0 ? args[sIndex + 1] : null
// mcode exec 的 prompt 是 'exec' 后的第一个位置参数
const execIdx = args.indexOf('exec')
const text = execIdx >= 0 ? args[execIdx + 1] : ''
if (args.includes('--fail')) {
  process.stdout.write(JSON.stringify({ type: 'exec.result', status: 'failed', error: 'boom from mcode', sessionId: 'mvs-1' }) + '\\n')
  process.exit(0)
}
if (!sessionId) {
  process.stdout.write(JSON.stringify({ type: 'exec.result', sessionId: 'mvs-1', status: 'succeeded', output: 'fresh:' + text, model: { providerId: 'minimax', modelId: 'MiniMax-M3.1' } }) + '\\n')
} else {
  process.stdout.write(JSON.stringify({ type: 'exec.result', sessionId, status: 'succeeded', output: 'resumed:' + sessionId + ':' + text }) + '\\n')
}
`

describe('CliResumeSession (zcode --resume / mcode exec --session)', () => {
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

  it('mcode: first exec creates mvs session and later prompts pass --session', async () => {
    const script = join(tempRoot, 'fake-mcode.mjs')
    writeFileSync(script, MCODE_SCRIPT, 'utf-8')

    const session = new CliResumeSession(makeOptions('cli_mcode', script))
    const first = await session.prompt('hi')
    expect(first.text).toBe('fresh:hi')
    expect(session.sessionId).toBe('mvs-1')

    const resumed = new CliResumeSession(makeOptions('cli_mcode', script, 'mvs-1'))
    const second = await resumed.prompt('more')
    expect(second.text).toBe('resumed:mvs-1:more')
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
})
