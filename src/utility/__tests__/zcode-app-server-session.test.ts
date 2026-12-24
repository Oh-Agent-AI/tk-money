import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ZCodeAppServerSession } from '../agent-session/zcode-app-server-session'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-zcode-app-server-'))
  dirs.push(dir)
  return dir
}

function writeFakeAppServer(dir: string): string {
  const script = join(dir, 'fake-zcode-app-server.cjs')
  writeFileSync(script, `
let buffer = '';
function send(message) { process.stdout.write(JSON.stringify(message) + '\\n'); }
function handle(message) {
  if (message.method === 'session/create') {
    send({ id: 'server-pref', method: 'session/requestRuntimePreferences', params: { sessionId: 'sess-fake' } });
    if (message.params.model?.modelId === 'bad-model') {
      send({ id: message.id, error: { code: -32603, message: 'Provider Registry 中不存在 Model' } });
      return;
    }
    send({ id: message.id, result: {
      session: { sessionId: 'sess-fake' },
      settings: { model: { available: process.env.FAKE_EMPTY === '1' ? [] : [{ modelId: 'GLM-5.4' }] } }
    } });
    return;
  }
  if (message.method === 'session/resume') {
    send({ id: message.id, result: {
      session: { sessionId: message.params.sessionId },
      settings: { model: { available: [{ modelId: 'GLM-5.4' }] } }
    } });
    return;
  }
  if (message.method === 'session/send') {
    send({ id: message.id, result: { accepted: true, sessionId: message.params.sessionId } });
    if (message.params.content.includes('FAIL')) {
      send({ method: 'v4/telemetry/event', params: { kind: 'turn.terminal', status: 'failed', errorMessage: 'Select a model before sending a message' } });
    } else {
      send({ method: 'model.streaming', params: { kind: 'text_delta', delta: 'OK' } });
      send({ method: 'computer-use/operation-event', params: { kind: 'turn-completed', turnId: 'turn-fake' } });
    }
    return;
  }
  if (message.method === 'session/messages') {
    send({ id: message.id, result: { messages: [{ role: 'assistant', content: [{ type: 'text', text: 'OK' }] }] } });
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
`, 'utf-8')
  return script
}

function options(dir: string, script: string, extra: Record<string, unknown> = {}) {
  return {
    runtimeId: 'cli_zcode' as const,
    workDir: dir,
    logPath: join(dir, 'session.log'),
    providerEnvOverride: null,
    commandOverride: {
      executable: process.execPath,
      prefixArgs: [script],
      resolvedPath: script,
      ...(extra.env ? { env: extra.env as Record<string, string> } : {})
    },
    ...extra
  }
}

const sessions: ZCodeAppServerSession[] = []

function trackSession(session: ZCodeAppServerSession): ZCodeAppServerSession {
  sessions.push(session)
  return session
}

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    try {
      session.close()
    } catch {
      // 已关闭的会话忽略
    }
    try {
      await session.waitForExitConfirmed(3_000)
    } catch {
      // 等待退出失败仍继续清理目录
    }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

describe('ZCodeAppServerSession', () => {
  it('creates a native session, sends content, streams text and reads the completed turn', async () => {
    const dir = tempDir()
    const session = trackSession(new ZCodeAppServerSession(options(dir, writeFakeAppServer(dir))))
    const started = await session.start()
    expect(started.sessionId).toBe('sess-fake')
    const result = await session.prompt('请只回复 OK')
    expect(result.stopReason).toBe('completed')
    expect(result.text).toBe('OK')
    session.close()
    expect(await session.waitForExitConfirmed(3_000)).toBe(true)
  })

  it('resumes an existing native session instead of creating a replacement', async () => {
    const dir = tempDir()
    const session = trackSession(new ZCodeAppServerSession(options(dir, writeFakeAppServer(dir), {
      resumeSessionId: 'sess-resume'
    })))
    expect((await session.start()).sessionId).toBe('sess-resume')
    session.close()
  })

  it('fails before prompting when the registry has no available models', async () => {
    const dir = tempDir()
    const session = trackSession(new ZCodeAppServerSession(options(dir, writeFakeAppServer(dir), {
      env: { FAKE_EMPTY: '1' }
    })))
    await expect(session.start()).rejects.toThrow(/zcode login bigmodel/)
    session.close()
  })

  it('surfaces the protocol terminal error for a failed turn', async () => {
    const dir = tempDir()
    const session = trackSession(new ZCodeAppServerSession(options(dir, writeFakeAppServer(dir))))
    await session.start()
    await expect(session.prompt('FAIL')).rejects.toThrow(/Select a model before sending a message/)
    session.close()
  })
})
