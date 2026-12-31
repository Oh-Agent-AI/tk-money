import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { safeStorage } from 'electron'

interface StoredSecretEntry {
  encrypted: boolean
  value: string
}

interface SecretsFilePayload {
  version: 1
  entries: Record<string, StoredSecretEntry>
}

// Keys that would collide with Object prototype machinery must be refused so a
// secret can never silently become a prototype assignment.
const FORBIDDEN_SECRET_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function createEntryMap(): Record<string, StoredSecretEntry> {
  return Object.create(null) as Record<string, StoredSecretEntry>
}

export class SecretsStore {
  private readonly filePath: string
  private entries: Record<string, StoredSecretEntry> = createEntryMap()
  // 进程内明文缓存：每次 safeStorage.decryptString 都会走系统钥匙串。
  // 本地构建是 ad-hoc 签名，每次重打包 cdhash 都会变，钥匙串 ACL 不认新二
  // 进制时每次解密都弹登录密码授权；而使用方（每个 DSH 会话启动、设置读取）
  // 会反复读同一个键。缓存只驻留主进程内存，不改变落盘密文与 IPC 边界。
  private plaintextCache = new Map<string, string>()
  private fallbackWarned = false
  private persistLocked = false

  constructor(filePath: string) {
    this.filePath = filePath
    this.load()
  }

  set(key: string, plaintext: string, requireEncryption = false): void {
    const normalizedKey = this.normalizeKey(key)
    const canEncrypt = safeStorage.isEncryptionAvailable()

    if (canEncrypt) {
      const cipherBuf = safeStorage.encryptString(plaintext)
      this.entries[normalizedKey] = {
        encrypted: true,
        value: cipherBuf.toString('base64')
      }
    } else {
      if (requireEncryption || process.env.ADE_ALLOW_INSECURE_SECRETS_FALLBACK !== '1') {
        throw new Error('系统钥匙串加密不可用（safeStorage 不可用），已拒绝以明文方式落盘保存密钥。')
      }
      this.warnFallbackOnce()
      this.entries[normalizedKey] = {
        encrypted: false,
        value: Buffer.from(plaintext, 'utf8').toString('base64')
      }
    }

    this.persist()
    this.plaintextCache.set(normalizedKey, plaintext)
  }

  has(key: string): boolean {
    const normalizedKey = key.trim()
    if (!normalizedKey) {
      return false
    }
    return Object.prototype.hasOwnProperty.call(this.entries, normalizedKey)
  }

  delete(key: string): void {
    const normalizedKey = key.trim()
    if (!normalizedKey || !this.has(normalizedKey)) {
      return
    }
    delete this.entries[normalizedKey]
    this.persist()
    this.plaintextCache.delete(normalizedKey)
  }

  listKeys(): string[] {
    return Object.keys(this.entries).sort()
  }

  /**
   * Internal-only accessor for Main process consumers.
   * NEVER expose this method over IPC to the renderer process.
   */
  getPlaintext(key: string): string | null {
    const normalizedKey = key.trim()
    if (!normalizedKey || !this.has(normalizedKey)) {
      return null
    }

    const cached = this.plaintextCache.get(normalizedKey)
    if (cached !== undefined) {
      return cached
    }

    const entry = this.entries[normalizedKey]
    const rawBuf = Buffer.from(entry.value, 'base64')

    if (!entry.encrypted) {
      const plaintext = rawBuf.toString('utf8')
      this.plaintextCache.set(normalizedKey, plaintext)
      return plaintext
    }

    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error(
        `Cannot decrypt secret "${normalizedKey}": Electron safeStorage encryption is unavailable`
      )
    }

    const plaintext = safeStorage.decryptString(rawBuf)
    this.plaintextCache.set(normalizedKey, plaintext)
    return plaintext
  }

  getEncryptedPlaintext(key: string): string | null {
    return this.entries[key]?.encrypted ? this.getPlaintext(key) : null
  }

  private normalizeKey(key: string): string {
    const trimmed = key.trim()
    if (!trimmed) {
      throw new Error('Secret key must be a non-empty string')
    }
    if (FORBIDDEN_SECRET_KEYS.has(trimmed)) {
      throw new Error(`Secret key "${trimmed}" is not allowed`)
    }
    return trimmed
  }

  private warnFallbackOnce(): void {
    if (this.fallbackWarned) {
      return
    }
    this.fallbackWarned = true
    console.warn(
      '[secrets] Electron safeStorage encryption is unavailable in this environment; ' +
        'falling back to base64 encoding without OS keyring encryption.'
    )
  }

  private load(): void {
    if (!existsSync(this.filePath)) {
      this.entries = createEntryMap()
      return
    }

    try {
      const raw = readFileSync(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<SecretsFilePayload>
      if (parsed && typeof parsed.entries === 'object' && parsed.entries !== null) {
        this.entries = Object.assign(createEntryMap(), parsed.entries)
      } else {
        this.entries = createEntryMap()
      }
    } catch (err) {
      // Preserve the unreadable file so a later persist() (which would write
      // back an empty store) can never destroy the existing secrets.
      const backupPath = `${this.filePath}.corrupt-${Date.now()}`
      try {
        copyFileSync(this.filePath, backupPath)
        console.error(
          `[secrets] Failed to load secrets file; starting with empty store. ` +
            `Original kept at: ${backupPath}`,
          err
        )
      } catch (backupErr) {
        console.error(
          '[secrets] Failed to load secrets file AND failed to back it up; ' +
            'refusing to persist over it. Set/delete will throw until resolved.',
          err,
          backupErr
        )
        this.persistLocked = true
      }
      this.entries = createEntryMap()
    }
  }

  private persist(): void {
    if (this.persistLocked) {
      throw new Error(
        'Secrets store is locked: the existing secrets file could not be read or backed up; ' +
          'refusing to overwrite it with an empty store. Resolve the file manually first.'
      )
    }
    const dir = dirname(this.filePath)
    mkdirSync(dir, { recursive: true })

    const payload: SecretsFilePayload = {
      version: 1,
      entries: this.entries
    }
    const serialized = JSON.stringify(payload, null, 2)
    const tmpPath = `${this.filePath}.tmp`

    writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmpPath, this.filePath)
  }
}
