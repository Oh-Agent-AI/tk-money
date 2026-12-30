import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

interface CredentialFile {
  version: 1
  entries: Record<string, string>
}

export function publishCredentialPath(dataDir: string): string {
  return join(dataDir, 'publish-credentials.json')
}

function emptyFile(): CredentialFile {
  return { version: 1, entries: Object.create(null) as Record<string, string> }
}

function readStore(dataDir: string): CredentialFile {
  const filePath = publishCredentialPath(dataDir)
  if (!existsSync(filePath)) return emptyFile()
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as CredentialFile
    if (!parsed || parsed.version !== 1 || typeof parsed.entries !== 'object' || !parsed.entries) {
      return emptyFile()
    }
    return { version: 1, entries: { ...parsed.entries } }
  } catch {
    return emptyFile()
  }
}

function writeStore(dataDir: string, store: CredentialFile): void {
  const filePath = publishCredentialPath(dataDir)
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, JSON.stringify(store), { encoding: 'utf8', mode: 0o600 })
  try {
    chmodSync(filePath, 0o600)
  } catch {
    // Windows or restricted FS may ignore chmod; the file still stays off IPC reads.
  }
}

export function setPublishCredential(dataDir: string, credentialRef: string, secret: string): void {
  const ref = credentialRef.trim()
  const value = secret.trim()
  if (!ref) throw new Error('凭据引用不能为空')
  if (!value) throw new Error('凭据不能为空')
  const store = readStore(dataDir)
  store.entries[ref] = value
  writeStore(dataDir, store)
}

export function hasPublishCredential(dataDir: string, credentialRef: string): boolean {
  const store = readStore(dataDir)
  return Boolean(store.entries[credentialRef.trim()])
}

export function readPublishCredential(dataDir: string, credentialRef: string): string | null {
  const store = readStore(dataDir)
  const value = store.entries[credentialRef.trim()]
  return value ? value : null
}

export function discourseCredentialRef(accountTrackId: string): string {
  return `publish:discourse:${accountTrackId}`
}
