import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function writeFakeZcodeAppServer(dir: string): string {
  const script = join(dir, 'fake-zcode-app-server.cjs')
  writeFileSync(script, `
const fs = require('node:fs');
let buffer = '';
let createCount = 0;
function record(message) {
  if (process.env.CAPTURE_FILE && message.method) {
    fs.appendFileSync(process.env.CAPTURE_FILE, JSON.stringify({ method: message.method, params: message.params }) + '\\n');
  }
}
function send(message) { process.stdout.write(JSON.stringify(message) + '\\n'); }
function handle(message) {
  record(message);
  if (message.method === 'session/create') {
    createCount += 1;
    send({ id: 'server-pref', method: 'session/requestRuntimePreferences', params: { sessionId: 'sess-fake' } });
    if (message.params.model?.modelId === 'bad-model') {
      send({ id: message.id, error: { code: -32603, message: 'Provider Registry 中不存在 Model' } });
      return;
    }
    send({ id: message.id, result: {
      session: { sessionId: createCount > 1 || process.env.FAKE_NEW_ID ? 'sess-created-fallback' : 'sess-fake' },
      settings: { model: { available: process.env.FAKE_EMPTY === '1' ? [] : [{ modelId: 'GLM-5.4' }] } }
    } });
    return;
  }
  if (message.method === 'session/resume') {
    if (process.env.FAKE_RESUME_FAIL === '1' || message.params.sessionId === 'sess-missing') {
      send({ id: message.id, error: { code: -32603, message: 'project.session-lineage-invalid' } });
      return;
    }
    send({ id: message.id, result: {
      session: { sessionId: message.params.sessionId },
      settings: { model: { available: [{ modelId: 'GLM-5.4' }] } }
    } });
    return;
  }
  if (message.method === 'session/stop') {
    if (process.env.FAKE_STOP_NO_ACK === '1') return;
    if (process.env.FAKE_STOP_FAIL === '1') {
      send({ id: message.id, error: { code: -32603, message: 'stop rejected by fake' } });
      return;
    }
    send({ id: message.id, result: {} });
    if (process.env.FAKE_STOP_TERMINAL === '1') {
      send({ method: 'v4/telemetry/event', params: { kind: 'turn.terminal', status: 'cancelled' } });
    }
    return;
  }
  if (message.method === 'session/send') {
    send({ id: message.id, result: { accepted: true, sessionId: message.params.sessionId } });
    if (message.params.content.includes('SECOND')) {
      send({ method: 'computer-use/operation-event', params: { kind: 'turn-started', turnId: 'new' } });
      send({ method: 'computer-use/operation-event', params: { kind: 'turn-completed', turnId: 'old' } });
      setTimeout(() => {
        send({ method: 'model.streaming', params: { kind: 'text_delta', delta: 'NEW', turnId: 'new' } });
        send({ method: 'computer-use/operation-event', params: { kind: 'turn-completed', turnId: 'new' } });
      }, 30);
      return;
    }
    if (message.params.content.includes('HANG')) {
      return;
    }
    if (message.params.content.includes('FAIL')) {
      send({ method: 'v4/telemetry/event', params: { kind: 'turn.terminal', status: 'failed', errorMessage: 'Select a model before sending a message' } });
    } else {
      send({ method: 'model.streaming', params: { kind: 'text_delta', delta: 'OK' } });
      send({ method: 'computer-use/operation-event', params: { kind: 'turn-completed', turnId: 'turn-fake' } });
    }
    return;
  }
  if (message.method === 'session/setModel' || message.method === 'session/setThoughtLevel') {
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === 'session/messages') {
    send({ id: message.id, result: { messages: [{ role: 'assistant', content: [{ type: 'text', text: 'OK' }] }] } });
    return;
  }
  if (message.method === 'session/close') {
    if (process.env.FAKE_CLOSE_NO_ACK === '1') return;
    send({ id: message.id, result: { closed: true } });
    return;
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
