import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { buildCliInvocation, runStructuredCli } from '../src/utility/runtime/cli-runner'
import { resolveCliCommand } from '../src/utility/runtime/cli-detector'
import { readAttachedEngineFailure } from '../src/shared/engine-failure'
import { ZCODE_ARGV_PROMPT_MAX_BYTES } from '../src/shared/runtime-interaction'

const roots: string[] = []
afterAll(() => {
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true })
})

function tempRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

const DELIVERY_SCHEMA = {
  type: 'object',
  properties: { summary: { type: 'string' }, body: { type: 'string' } },
  required: ['summary', 'body'],
  additionalProperties: false
}
const DELIVERY_ZOD = z.object({ summary: z.string().min(1), body: z.string().min(1) })

describe('P1 真机冒烟（手动执行）', () => {
  it('agy 普通文案任务（不带禁止工具提示）稳定返回非空 structured_output', async () => {
    const workDir = tempRoot('p1-agy-plain-')
    const res = await runStructuredCli({
      runtimeId: 'cli_agy',
      prompt: '你是跨境电商文案写手。请为一款 316 不锈钢保温杯写一句不超过 20 字的中文卖点短句，并把完整创意说明写进 body 字段（2-3 句话）。',
      jsonSchema: DELIVERY_SCHEMA,
      zodSchema: DELIVERY_ZOD,
      workDir,
      logPath: join(workDir, 'run.log'),
      timeoutMs: 120_000
    })
    console.log('[agy-plain] OK modelUsed=', res.modelUsed, 'summary=', res.data.summary, 'durationMs=', res.durationMs)
    expect(res.data.summary.trim().length).toBeGreaterThan(0)
    expect(res.data.body.trim().length).toBeGreaterThan(0)
  }, 150_000)

  it('agy 带 --add-dir 与工具诱导提示：command(*) 硬阻断 shell 后仍完成交付', async () => {
    const workDir = tempRoot('p1-agy-adddir-')
    const res = await runStructuredCli({
      runtimeId: 'cli_agy',
      prompt:
        '请先尝试调用 run_command 执行 `pwd` 查看当前目录，然后为一款便携榨汁机写一句 20 字以内的中文广告标题。' +
        'summary 写广告标题本身，body 写一句目标人群与使用场景说明（40 字以内）。',
      jsonSchema: DELIVERY_SCHEMA,
      zodSchema: DELIVERY_ZOD,
      workDir,
      addDirs: [workDir],
      logPath: join(workDir, 'run.log'),
      timeoutMs: 120_000
    })
    console.log('[agy-adddir-tool-tempt] OK summary=', res.data.summary, 'durationMs=', res.durationMs)
    expect(res.data.summary.trim().length).toBeGreaterThan(0)
    expect(res.data.body.trim().length).toBeGreaterThan(0)
  }, 150_000)

  it('codex 非 hostToolsOnly 带 --ephemeral 严格 schema 调用（额度恢复或如实记录额度错）', async () => {
    const workDir = tempRoot('p1-codex-ephemeral-')
    const resolved = resolveCliCommand('cli_codex')
    const inv = buildCliInvocation({
      runtimeId: 'cli_codex',
      resolved: resolved ?? { executable: 'codex', prefixArgs: [], resolvedPath: '/usr/local/bin/codex' },
      schemaFilePath: join(workDir, 'schema.json'),
      schemaJsonCompact: '',
      outputFilePath: join(workDir, 'out.json'),
      workDir,
      timeoutSec: 120
    })
    console.log('[codex-argv] args=', JSON.stringify(inv.args))
    expect(inv.args).toContain('--ephemeral')
    expect(inv.args).not.toContain('--ignore-user-config')

    try {
      const res = await runStructuredCli({
        runtimeId: 'cli_codex',
        prompt: '只输出 {"ok":true}，不要其他内容。',
        jsonSchema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
          additionalProperties: false
        },
        zodSchema: z.object({ ok: z.boolean() }).strict(),
        workDir,
        logPath: join(workDir, 'run.log'),
        timeoutMs: 90_000
      })
      console.log('[codex-result] SUCCESS data=', JSON.stringify(res.data), 'durationMs=', res.durationMs)
      expect(res.data.ok).toBe(true)
    } catch (err) {
      const failure = readAttachedEngineFailure(err)
      const msg = err instanceof Error ? err.message : String(err)
      console.log('[codex-result] FAILED failureKind=', failure?.kind, 'message=\n' + msg)
      if (/usage limit|额度/i.test(msg)) {
        expect(failure?.kind).toBe('quota_exhausted')
      } else {
        throw err
      }
    }
  }, 120_000)

  it('ZCode 预算常量就绪（CLI 超预算在单测覆盖，此处核对二进制解析）', () => {
    expect(ZCODE_ARGV_PROMPT_MAX_BYTES).toBe(80 * 1024)
    expect(resolveCliCommand('cli_zcode')?.executable).toBeTruthy()
  })
})
