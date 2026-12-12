import { existsSync, statSync } from 'node:fs'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { net, protocol } from 'electron'

export const MEDIA_SCHEME = 'ade-media'

const ALLOWED_MEDIA_EXTENSIONS = new Set([
  '.mp4',
  '.mov',
  '.webm',
  '.mkv',
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.mp3',
  '.wav',
  '.m4a'
])

const BLOCKED_SHELL_OPEN_EXTENSIONS = new Set([
  '.exe',
  '.bat',
  '.cmd',
  '.com',
  '.msi',
  '.ps1',
  '.psm1',
  '.vbs',
  '.vbe',
  '.js',
  '.jse',
  '.wsf',
  '.wsh',
  '.sh',
  '.command',
  '.app',
  '.scr',
  '.lnk',
  '.reg',
  '.dll',
  '.cpl',
  '.hta',
  '.jar'
])

const REMOTE_URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//

const allowedRoots = new Set<string>()
const allowedFiles = new Set<string>()

function normalizeAllowlistPath(targetPath: string): string {
  const resolved = resolve(targetPath.trim())
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function setAllowedMediaRoots(roots: string[]): void {
  allowedRoots.clear()
  for (const root of roots) {
    if (typeof root !== 'string') {
      continue
    }
    const trimmed = root.trim()
    if (!trimmed || REMOTE_URL_SCHEME_RE.test(trimmed)) {
      continue
    }
    allowedRoots.add(normalizeAllowlistPath(trimmed))
  }
}

export function allowMediaPath(targetPath: string): void {
  if (typeof targetPath !== 'string') {
    return
  }
  const trimmed = targetPath.trim()
  if (!trimmed || REMOTE_URL_SCHEME_RE.test(trimmed)) {
    return
  }
  allowedFiles.add(normalizeAllowlistPath(trimmed))
}

export function clearAllowedMediaPathsForTest(): void {
  allowedRoots.clear()
  allowedFiles.clear()
}

export function isPathAllowedForMedia(targetPath: string): boolean {
  if (typeof targetPath !== 'string') {
    return false
  }
  const trimmed = targetPath.trim()
  if (!trimmed || !isAbsolute(trimmed)) {
    return false
  }

  const normalized = normalizeAllowlistPath(trimmed)
  if (allowedFiles.has(normalized)) {
    return true
  }

  for (const root of allowedRoots) {
    const rel = relative(root, normalized)
    if (
      rel !== '' &&
      rel !== '..' &&
      !rel.startsWith(`..${sep}`) &&
      !rel.startsWith('../') &&
      !rel.startsWith('..\\') &&
      !isAbsolute(rel)
    ) {
      return true
    }
  }

  return false
}

export function validateShellOpenPath(targetPath: string, revealInFolder: boolean): void {
  const trimmed = typeof targetPath === 'string' ? targetPath.trim() : ''
  if (!trimmed) {
    throw new Error('targetPath is required')
  }
  if (!isAbsolute(trimmed)) {
    throw new Error('targetPath must be an absolute path')
  }
  if (revealInFolder) {
    return
  }

  const resolved = resolve(trimmed)
  const sanitizedForExt = resolved.replace(/\.+$/, '')
  const ext = extname(sanitizedForExt).toLowerCase()
  if (ext && BLOCKED_SHELL_OPEN_EXTENSIONS.has(ext)) {
    throw new Error('安全策略禁止直接执行该类型文件，请改用「在文件夹中显示」')
  }
}

export function registerMediaScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: MEDIA_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        bypassCSP: true
      }
    }
  ])
}

export function installMediaProtocolHandler(): void {
  protocol.handle(MEDIA_SCHEME, (request) => {
    let parsedUrl: URL
    try {
      parsedUrl = new URL(request.url)
    } catch {
      return new Response('Invalid media URL', { status: 400 })
    }

    const rawPath = parsedUrl.searchParams.get('path')
    if (!rawPath || !isAbsolute(rawPath)) {
      return new Response('Missing or non-absolute media path', { status: 400 })
    }

    const filePath = resolve(rawPath)
    const ext = extname(filePath).toLowerCase()
    if (!ALLOWED_MEDIA_EXTENSIONS.has(ext)) {
      return new Response(`Disallowed media extension: ${ext || '(none)'}`, { status: 403 })
    }

    if (!isPathAllowedForMedia(filePath)) {
      return new Response('Media path outside allowed workspace/assets', { status: 403 })
    }

    if (!existsSync(filePath)) {
      return new Response('Media file not found', { status: 404 })
    }

    try {
      if (!statSync(filePath).isFile()) {
        return new Response('Media path is not a file', { status: 404 })
      }
    } catch {
      return new Response('Media file not accessible', { status: 404 })
    }

    return net.fetch(pathToFileURL(filePath).toString(), {
      headers: request.headers
    })
  })
}
