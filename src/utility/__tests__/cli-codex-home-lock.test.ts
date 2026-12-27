import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { runStructuredCli, buildCliInvocation } from '../runtime/cli-runner'

const STRICT_SCHEMA = {
  type: 'object',
  properties: { ok: { type: 'boolean' } },
  required: ['ok'],
  additionalProperties: false
}
const ZOD = z.object({ ok: z.boolean() })

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function readIntervals(tracePath: string): Array<{ kind: 'start' | 'end'; pid: string; ms: number }> {
  if (!existsSync(tracePath)) return []
  return readFileSync(tracePath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [kind, pid, ms] = line.split(' ')
      return { kind: kind as 'start' | 'end', pid, ms: Number(ms) }
    })
}

function maxOverlap(events: Array<{ kind: string; pid: string }>): number {
  let active = 0
  let peak = 0
  const open = new Set<string>()
  for (const ev of events) {
    if (ev.kind === 'start' && !open.has(ev.pid)) {
      open.add(ev.pid)
      active += 1
      peak = Math.max(peak, active)
    } else if (ev.kind === 'end' && open.delete(ev.pid)) {
      active -= 1
    }
  }
  return peak
}

describe('cli-runner Codex home exec 锁与 engine_failure 日志接线', () => {
  it('同一 CODEX_HOME 的两个并发一次性 Codex spawn 串行执行，且结束后释放锁文件', async () => {
    const root = tempDir('codex-lock-test-')
    const codexHome = join(root, 'codex-home')
    mkdirSync(codexHome, { recursive: true })
    const tracePath = join(root, 'trace.txt')
    const script = join(root, 'fake-codex.mjs')
    writeFileSync(
      script,
      `import fs from 'node:fs'
const trace = process.env.SHARED_TRACE
fs.appendFileSync(trace, 'start ' + process.pid + ' ' + Date.now() + '\\n')
setTimeout(() => {
  fs.appendFileSync(trace, 'end ' + process.pid + ' ' + Date.now() + '\\n')
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ ok: true }) } }) + '\\n')
  process.exit(0)
}, 250)
`,
      'utf-8'
    )
    const run = (workName: string) =>
      runStructuredCli({
        runtimeId: 'cli_codex',
        prompt: 'probe',
        jsonSchema: STRICT_SCHEMA,
        zodSchema: ZOD,
        workDir: join(root, workName),
        logPath: join(root, workName, 'run.log'),
        timeoutMs: 10_000,
        commandOverride: {
          executable: process.execPath,
          prefixArgs: [script],
          resolvedPath: script,
          env: { CODEX_HOME: codexHome, SHARED_TRACE: tracePath }
        }
      })
    const [r1, r2] = await Promise.all([run('w1'), run('w2')])
    expect(r1.data).toEqual({ ok: true })
    expect(r2.data).toEqual({ ok: true })
    const events = readIntervals(tracePath)
    expect(events).toHaveLength(4)
    expect(maxOverlap(events)).toBe(1)
    expect(existsSync(join(codexHome, '.tk-money-exec.lock'))).toBe(false)
  }, 20_000)

  it('非 Codex runtime 不创建 Codex home 锁（gemini 并发不被串行化）', async () => {
    const root = tempDir('gemini-no-lock-')
    const codexHome = join(root, 'codex-home')
    mkdirSync(codexHome, { recursive: true })
    const tracePath = join(root, 'trace.txt')
    const script = join(root, 'fake-gemini.mjs')
    writeFileSync(
      script,
      `import fs from 'node:fs'
const trace = process.env.SHARED_TRACE
let data = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => { data += c })
process.stdin.on('end', () => {
  fs.appendFileSync(trace, 'start ' + process.pid + ' ' + Date.now() + '\\n')
  setTimeout(() => {
    fs.appendFileSync(trace, 'end ' + process.pid + ' ' + Date.now() + '\\n')
    process.stdout.write(JSON.stringify({ response: JSON.stringify({ ok: true }) }) + '\\n')
  }, 300)
})
`,
      'utf-8'
    )
    const run = (workName: string) =>
      runStructuredCli({
        runtimeId: 'cli_gemini',
        prompt: 'probe',
        jsonSchema: STRICT_SCHEMA,
        zodSchema: ZOD,
        workDir: join(root, workName),
        logPath: join(root, workName, 'run.log'),
        timeoutMs: 10_000,
        commandOverride: {
          executable: process.execPath,
          prefixArgs: [script],
          resolvedPath: script,
          env: { CODEX_HOME: codexHome, SHARED_TRACE: tracePath }
        }
      })
    await Promise.all([run('w1'), run('w2')])
    expect(maxOverlap(readIntervals(tracePath))).toBe(2)
    expect(existsSync(join(codexHome, '.tk-money-exec.lock'))).toBe(false)
  }, 20_000)

  it('一次性失败（非取消）写入带 engine_failure 的 run.log 且不含原文多余堆栈脱敏问题', async () => {
    const root = tempDir('engine-failure-log-')
    const logPath = join(root, 'work', 'run.log')
    const script = join(root, 'fake-codex-fail.mjs')
    writeFileSync(script, `process.stdin.resume(); process.stdin.on('end', () => { process.stderr.write('boom api_key="sk-supersecret123456"\\n'); process.exit(1); });\n`, 'utf-8')
    await expect(
      runStructuredCli({
        runtimeId: 'cli_codex',
        prompt: 'probe',
        jsonSchema: STRICT_SCHEMA,
        zodSchema: ZOD,
        workDir: join(root, 'work'),
        logPath,
        timeoutMs: 10_000,
        commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
      })
    ).rejects.toThrow()
    const logContent = readFileSync(logPath, 'utf8')
    const failureLines = logContent.split('\n').filter((line) => line.includes('[engine_failure]'))
    expect(failureLines).toHaveLength(1)
    expect(logContent).not.toContain('sk-supersecret123456')
  }, 20_000)

  it('prefers Codex terminal errors over stderr and only retries a rejected native contract once', async () => {
    const root = tempDir('contract-recovery-')
    const script = join(root, 'reject.mjs')
    const logPath = join(root, 'work', 'run.log')
    writeFileSync(script, `
      process.stdin.resume()
      process.stdin.on('end', () => {
        console.error('warning https://example.com?a=1&token=fixture-secret')
        console.log(JSON.stringify({ type:'turn.failed', error:{code:'invalid_json_schema', message:'bad contract'} }))
        process.exitCode = 1
      })
    `)
    await expect(runStructuredCli({
      runtimeId: 'cli_codex', prompt: 'test', jsonSchema: STRICT_SCHEMA, zodSchema: ZOD,
      workDir: join(root, 'work'), logPath,
      commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
    })).rejects.toThrow('invalid_json_schema')
    const log = readFileSync(logPath, 'utf8')
    expect(log.match(/\[recovery\]/g)).toHaveLength(1)
    expect(log).toContain('kind=schema_incompatible')
    expect(log).not.toContain('fixture-secret')
  })

  it('uses only the advertised Codex default after model_not_found and preserves a pinned model', async () => {
    const root = tempDir('model-recovery-')
    const script = join(root, 'codex.mjs')
    writeFileSync(script, `
      import readline from 'node:readline'
      if (process.argv.includes('app-server')) {
        readline.createInterface({input:process.stdin}).on('line', line => {
          const req = JSON.parse(line)
          if (req.id != null) console.log(JSON.stringify({id:req.id, result:req.method === 'model/list'
            ? {data:[{id:'available', isDefault:true}]} : {}}))
        })
      } else {
        process.stdin.resume()
        process.stdin.on('end', () => {
          if (process.argv.includes('available')) {
            console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'{"ok":true}'}}))
          } else {
            console.log(JSON.stringify({type:'turn.failed',error:{code:'model_not_found',message:'missing model'}}))
            process.exitCode = 1
          }
        })
      }
    `)
    const run = (modelOverride?: string) => runStructuredCli({
      runtimeId: 'cli_codex', prompt: 'test', jsonSchema: STRICT_SCHEMA, zodSchema: ZOD,
      workDir: root, logPath: join(root, 'run.log'), modelOverride,
      commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
    })
    await expect(run('pinned')).rejects.toThrow('model_not_found')
    expect((await run()).data.ok).toBe(true)
  }, 20000)

  it('cli_agy 的 default 哨兵模型不作为 --model default 下发', () => {
    const inv = buildCliInvocation({
      runtimeId: 'cli_agy',
      resolved: { executable: '/usr/local/bin/agy', prefixArgs: [], resolvedPath: '/usr/local/bin/agy' },
      schemaFilePath: '/tmp/schema.json',
      schemaJsonCompact: JSON.stringify(STRICT_SCHEMA),
      outputFilePath: '/tmp/out.json',
      workDir: '/tmp',
      modelOverride: 'default',
      timeoutSec: 60
    })
    expect(inv.args).not.toContain('--model')
  })
})
