/** v2 的 thread/turn 协议从 0.175.0 起稳定；更老的版本握手字段对不上 */
export const MIN_CODEX_CLI_VERSION = { major: 0, minor: 175, patch: 0 }

interface CodexVersion {
  major: number
  minor: number
  patch: number
}

/** userAgent 形如 `tk-money/0.175.0 (Windows …)`：clientInfo.name 后面跟的是 CLI 版本 */
export function parseCodexVersionFromUserAgent(userAgent: unknown): CodexVersion | null {
  if (typeof userAgent !== 'string') return null
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(userAgent)
  if (!match) return null
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

export function formatCodexVersion(version: CodexVersion): string {
  return `${version.major}.${version.minor}.${version.patch}`
}

export function isCodexVersionAtLeast(version: CodexVersion, min: CodexVersion): boolean {
  if (version.major !== min.major) return version.major > min.major
  if (version.minor !== min.minor) return version.minor > min.minor
  return version.patch >= min.patch
}
