import fs from 'node:fs'
import path from 'node:path'
import type { AccountStage, Platform, SkillMeta } from '../../shared/contracts'
import { isRegisteredPlatform, unknownPlatformMessage } from '../../shared/platform-registry'

const VALID_SCOPES = new Set<SkillMeta['scope']>([
  'platform',
  'category',
  'research',
  'replication',
  'stage',
  'export',
  'custom'
])

const VALID_PLATFORMS = new Set<Platform>(['tiktok', 'youtube_shorts', 'x', 'xiaohongshu', 'discourse', 'owned_site'])

const VALID_STAGES = new Set<AccountStage>([
  'setup',
  'warmup',
  'limited',
  'selling',
  'scaling',
  'paused'
])

function stripQuotes(value: string): string {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

function parseInlineArray(rawValue: string): string[] {
  const trimmed = rawValue.trim()
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
    throw new Error(`Expected YAML array syntax "[...]", received: ${rawValue}`)
  }
  const inner = trimmed.slice(1, -1).trim()
  if (!inner) return []
  return inner
    .split(',')
    .map((item) => stripQuotes(item))
    .filter((item) => item.length > 0)
}

interface ParsedFrontmatter {
  scalars: Record<string, string>
  arrays: Record<string, string[]>
  body: string
}

function splitAndParseFrontmatter(filePath: string, raw: string): ParsedFrontmatter {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)
  if (!match) {
    throw new Error(`Missing or malformed YAML frontmatter in skill file: ${filePath}`)
  }

  const frontmatterBlock = match[1]
  const body = match[2].trim()
  const scalars: Record<string, string> = {}
  const arrays: Record<string, string[]> = {}

  const lines = frontmatterBlock.split('\n')
  let activeArrayKey: string | null = null

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) {
      continue
    }

    if (activeArrayKey && line.startsWith('- ')) {
      const item = stripQuotes(line.slice(2))
      if (item.length > 0) {
        arrays[activeArrayKey].push(item)
      }
      continue
    }

    activeArrayKey = null

    const colonIndex = line.indexOf(':')
    if (colonIndex <= 0) {
      throw new Error(`Invalid frontmatter line in ${filePath}: "${rawLine}"`)
    }

    const key = line.slice(0, colonIndex).trim()
    const valuePart = line.slice(colonIndex + 1).trim()

    if (key === 'platforms' || key === 'stages') {
      if (valuePart === '') {
        arrays[key] = []
        activeArrayKey = key
      } else {
        arrays[key] = parseInlineArray(valuePart)
      }
    } else {
      scalars[key] = stripQuotes(valuePart)
    }
  }

  return { scalars, arrays, body }
}

function requireString(scalars: Record<string, string>, key: string, filePath: string): string {
  const value = scalars[key]
  if (!value || value.trim().length === 0) {
    throw new Error(`Missing required frontmatter field "${key}" in ${filePath}`)
  }
  return value.trim()
}

export function parseSkillMarkdown(filePath: string, raw: string): SkillMeta {
  const { scalars, arrays, body } = splitAndParseFrontmatter(filePath, raw)

  const id = requireString(scalars, 'id', filePath)
  const name = requireString(scalars, 'name', filePath)
  const description = requireString(scalars, 'description', filePath)
  const scopeRaw = requireString(scalars, 'scope', filePath)

  if (!VALID_SCOPES.has(scopeRaw as SkillMeta['scope'])) {
    throw new Error(`Invalid skill scope "${scopeRaw}" in ${filePath}`)
  }

  const rawPlatforms = arrays.platforms ?? []
  const platforms: Platform[] = rawPlatforms.map((item) => {
    if (!isRegisteredPlatform(item) || !VALID_PLATFORMS.has(item)) {
      throw new Error(`${unknownPlatformMessage(item)}（技能文件 ${filePath}）`)
    }
    return item as Platform
  })

  const rawStages = arrays.stages ?? []
  const stages: AccountStage[] = rawStages.map((item) => {
    if (!VALID_STAGES.has(item as AccountStage)) {
      throw new Error(`Invalid stage "${item}" in ${filePath}`)
    }
    return item as AccountStage
  })

  return {
    id,
    name,
    description,
    scope: scopeRaw as SkillMeta['scope'],
    filePath: path.resolve(filePath),
    platforms,
    stages,
    version: scalars.version?.trim() || undefined,
    content: body
  }
}

export function loadSkillsFromDir(skillsDir: string): SkillMeta[] {
  if (!skillsDir || !fs.existsSync(skillsDir)) {
    return []
  }

  const stat = fs.statSync(skillsDir)
  if (!stat.isDirectory()) {
    return []
  }

  const entries = fs
    .readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
    .sort((a, b) => a.name.localeCompare(b.name))

  const skills: SkillMeta[] = []
  const failures: string[] = []
  for (const entry of entries) {
    const fullPath = path.join(skillsDir, entry.name)
    try {
      const raw = fs.readFileSync(fullPath, 'utf-8')
      skills.push(parseSkillMarkdown(fullPath, raw))
    } catch (err) {
      // One malformed/broken skill file must not zero out the whole library.
      failures.push(`${entry.name}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (failures.length > 0) {
    console.error(
      `[skills] Failed to load ${failures.length} skill file(s) from ${skillsDir} (skipped):\n  - ${failures.join('\n  - ')}`
    )
  }

  return skills
}
