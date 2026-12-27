import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { EngineFailure } from '../../shared/engine-failure'
import { AdeStore } from '../db/store'
import {
  appendEngineFailureLog,
  buildEngineFailureSessionEventPayload,
  formatEngineFailureLogLine,
  redactRuntimeLog,
  recordEngineFailureAudit
} from '../runtime/engine-failure-observer'

const tempDirs: string[] = []
const stores: AdeStore[] = []

function makeStore(): AdeStore {
  const store = new AdeStore(':memory:')
  stores.push(store)
  return store
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-p5-obs-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const s of stores.splice(0)) {
    try {
      s.close()
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const baseFailure: EngineFailure = {
  runtime: 'cli_codex',
  kind: 'quota_exhausted',
  code: '429',
  retryable: false,
  message: 'Codex 账号额度已用完',
  source: 'cli_runner'
}

describe('engine-failure-observer', () => {
  it('formatEngineFailureLogLine 脱敏 API key/Bearer/api_key/Authorization/cookie 且为单行', () => {
    const raw =
      '请求失败 sk-test1234567890 Bearer abc.def.ghi "api_key":"secret" ' +
      '"apiKey": "my-json-secret-value" Authorization: Bearer headerToken987654 ' +
      'cookie: sid=supercookievalue; Path=/ x-api-key'
    const line = formatEngineFailureLogLine(
      { ...baseFailure, message: `${raw}\n第二行` },
      { taskId: 'task_1', sessionId: 'sess_1' }
    )
    expect(line.startsWith('[engine_failure] ')).toBe(true)
    expect(line).toContain('runtime=cli_codex kind=quota_exhausted code=429 retryable=false source=cli_runner')
    expect(line).toContain('taskId=task_1')
    expect(line).toContain('sessionId=sess_1')
    expect(line).toContain('msg=')
    expect(line).not.toContain('\n')
    expect(line).not.toContain('\r')
    for (const secret of [
      'sk-test1234567890',
      'abc.def.ghi',
      'secret',
      'my-json-secret-value',
      'headerToken987654',
      'supercookievalue'
    ]) {
      expect(line).not.toContain(secret)
    }
  })

  it('长 message 截断到约 400 字符；Summary 无 source 字段时用 context.source 或默认 engine', () => {
    const longFailure: EngineFailure = {
      ...baseFailure,
      kind: 'timeout',
      message: `头\n尾 ${'x'.repeat(1_000)}`
    }
    const line = formatEngineFailureLogLine(longFailure, { source: 'custom-source' })
    expect(line).toContain('source=custom-source')
    const msgPart = line.split('msg=')[1]
    expect(msgPart.length).toBeLessThanOrEqual(400)
    expect(msgPart).not.toContain('\n')

    const summaryLine = formatEngineFailureLogLine({
      runtime: null,
      kind: 'rate_limited',
      code: null,
      retryable: true,
      message: '429 too many requests'
    })
    expect(summaryLine).toContain('runtime=- kind=rate_limited code=- retryable=true source=engine')
  })

  it('recordEngineFailureAudit：有效 projectId 写入 engine_failure 审计并按 kind 选择合法 decision', () => {
    const store = makeStore()
    const project = store.createProject({ name: 'P5审计测试', category: 'SaaS' })
    const task = store.createTask({
      projectId: project.id,
      taskType: 'research',
      title: '关联任务',
      agentRole: 'research'
    })

    const ok = recordEngineFailureAudit(
      store,
      { ...baseFailure, message: '额度用完 sk-secretkey123456789' },
      { projectId: project.id, taskId: task.id, actor: 'test-runner' }
    )
    expect(ok).toBe(true)
    recordEngineFailureAudit(store, { ...baseFailure, kind: 'timeout', retryable: true }, { projectId: project.id })
    recordEngineFailureAudit(store, { ...baseFailure, kind: 'rate_limited', retryable: true }, { projectId: project.id })
    recordEngineFailureAudit(store, { ...baseFailure, kind: 'cancelled' }, { projectId: project.id })

    const rows = store.db
      .prepare("SELECT * FROM audit_logs WHERE project_id = ? AND event_type = 'engine_failure' ORDER BY rowid ASC")
      .all(project.id) as Array<Record<string, unknown>>
    expect(rows.length).toBe(4)

    expect(rows[0].event_type).toBe('engine_failure')
    expect(rows[0].action).toBe('engine.failure')
    expect(rows[0].actor).toBe('test-runner')
    expect(rows[0].decision).toBe('blocked')
    expect(rows[0].task_id).toBe(task.id)
    expect(String(rows[0].reason)).toContain('quota_exhausted')
    expect(String(rows[0].reason)).not.toContain('sk-secretkey123456789')
    const meta = JSON.parse(String(rows[0].metadata_json))
    expect(meta).toMatchObject({ runtime: 'cli_codex', kind: 'quota_exhausted', code: '429', retryable: false })
    expect(rows[1].decision).toBe('needs_you')
    expect(rows[2].decision).toBe('needs_you')
    expect(rows[3].decision).toBe('allowed')
  })

  it('recordEngineFailureAudit：无 projectId 或项目不存在时跳过不抛错；不存在的 taskId 不触发外键异常', () => {
    const store = makeStore()
    const project = store.createProject({ name: 'P5容错项目', category: 'SaaS' })

    expect(recordEngineFailureAudit(store, baseFailure, {})).toBe(false)
    expect(recordEngineFailureAudit(store, baseFailure, { projectId: null })).toBe(false)
    expect(recordEngineFailureAudit(store, baseFailure, { projectId: 'proj_not_exist' })).toBe(false)
    expect(
      recordEngineFailureAudit(store, baseFailure, {
        projectId: project.id,
        taskId: 'task_not_exist'
      })
    ).toBe(true)

    const rows = store.db
      .prepare('SELECT task_id, metadata_json FROM audit_logs WHERE project_id = ?')
      .all(project.id) as Array<{ task_id: string | null; metadata_json: string }>
    expect(rows.length).toBe(1)
    expect(rows[0].task_id).toBeNull()
    expect(JSON.parse(rows[0].metadata_json).taskId).toBe('task_not_exist')
  })

  it('appendEngineFailureLog 自动建父目录、补换行追加；logPath 为空或非法路径时静默容错', () => {
    const dir = makeTempDir()
    const logPath = join(dir, 'nested', 'run.log')
    appendEngineFailureLog(logPath, baseFailure)
    appendEngineFailureLog(logPath, { ...baseFailure, kind: 'timeout', retryable: true })
    const content = readFileSync(logPath, 'utf-8')
    const lines = content.trim().split('\n')
    expect(lines.length).toBe(2)
    expect(lines[0]).toContain('kind=quota_exhausted')
    expect(lines[1]).toContain('kind=timeout')

    const partialPath = join(dir, 'partial.log')
    writeFileSync(partialPath, '{"partial":"json"}')
    appendEngineFailureLog(partialPath, baseFailure)
    expect(readFileSync(partialPath, 'utf-8').startsWith('{"partial":"json"}\n[engine_failure]')).toBe(true)

    expect(() => appendEngineFailureLog(undefined, baseFailure)).not.toThrow()
    expect(() => appendEngineFailureLog('', baseFailure)).not.toThrow()

    const blockingFile = join(dir, 'regular-file')
    writeFileSync(blockingFile, 'x')
    expect(() => appendEngineFailureLog(join(blockingFile, 'sub', 'run.log'), baseFailure)).not.toThrow()
    expect(existsSync(join(blockingFile, 'sub'))).toBe(false)
  })

  it('buildEngineFailureSessionEventPayload 输出脱敏结构化 payload（kind=engine_failure，message 可直接用于 error 事件）', () => {
    const payload = buildEngineFailureSessionEventPayload({
      ...baseFailure,
      code: undefined,
      message: 'auth failed sk-livekey1234567890'
    })
    expect(payload).toEqual({
      kind: 'engine_failure',
      runtime: 'cli_codex',
      failureKind: 'quota_exhausted',
      code: null,
      retryable: false,
      message: expect.stringContaining('auth failed')
    })
    expect(payload.message).not.toContain('sk-livekey1234567890')
    expect(payload).not.toHaveProperty('raw')
  })

  it('redactRuntimeLog 处理 JSON 字符串内嵌 \\" 转义引号与分号串联字段，不残留密钥原文', () => {
    const message = 'You hit your usage limit (insufficient_quota). Authorization: Bearer sk-live-abcdef1234567890; Cookie: session=cookie-secret-999; refresh_token="rt-secret-777"'
    const line = JSON.stringify({ method: 'turn/completed', params: { turn: { error: { message } } } })
    const redacted = redactRuntimeLog(line)
    for (const secret of ['sk-live-abcdef1234567890', 'cookie-secret-999', 'rt-secret-777']) {
      expect(redacted).not.toContain(secret)
    }
  })
})
