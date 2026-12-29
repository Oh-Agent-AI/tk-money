#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(SCRIPT_DIR, '..')
const SRC_DIR = path.join(ROOT, 'src')
const QUARANTINE_PREFIX = path.normalize(path.join(SRC_DIR, 'utility', 'agent-session', 'legacy')) + path.sep

function walkTsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkTsFiles(full, out)
    else if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(full)) out.push(full)
  }
  return out
}

// T4: no exceptions for tests or type imports. Historical passport version strings are data.
const violations = []
const retired = /\b(?:CodexAppServerSession|CODEX_APP_SERVER_SESSION_ADAPTER_VERSION|codexAppServerSessionCapabilitySnapshot|driverPermissionBindingFromCodexApproval|CliResumeSession|CliResumeSessionOptions|CliResumeRuntimeId|CliResumePromptResult|CLI_RESUME_SESSION_ADAPTER_VERSION|cliResumeSessionCapabilitySnapshot|createCliSession|CLI_RESUME_RUNTIMES|ResumableCliRuntime|isResumableCliRuntime|cliResumeModelSelection|resumable_cli|resume_cli|ZCodeAppServerSession|ZCODE_APP_SERVER_SESSION_ADAPTER_VERSION|zcodeAppServerSessionCapabilitySnapshot|runZcodeAppServer)\b|agent-session\/(?:legacy\/|cli-resume-session|zcode-app-server-session)|cli-resume-session(?:\.test)?\.[jt]s['"`]|\/codex-app-server-(?:session|protocol)(?:\.[jt]s)?['"`]/g
if (fs.existsSync(QUARANTINE_PREFIX)) violations.push('agent-session/legacy/ 已退役')
for (const file of walkTsFiles(SRC_DIR)) {
  const rel = path.relative(ROOT, file)
  if (/^(?:codex-app-server-(?:session|protocol)|cli-resume-session|zcode-app-server-session)(?:\.test)?\.ts$/.test(path.basename(file))) violations.push(rel)
  const content = fs.readFileSync(file, 'utf8')
  for (const match of content.matchAll(retired)) {
    violations.push(rel + ':' + content.slice(0, match.index).split('\n').length + ' ' + match[0])
  }
}
if (violations.length) {
  console.error(violations.join('\n'))
  process.exit(1)
}
console.log('[check-legacy-boundary] PASS: Codex/ZCode legacy 与 CliResumeSession 旧驱动及其引用已清除')
