import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { SkillMeta } from '../../shared/contracts'
import { parseSkillMarkdown } from './skill-loader'

/**
 * 管理技能显式白名单。
 *
 * 管理技能供 Manager（经营型管理 Agent）使用，与 Worker 技能库隔离：
 * - scope 固定使用 custom：既有 skill-loader 的 VALID_SCOPES 不含 management，非法 scope 会直接抛错
 *   （SPEC V1.1 §0.3 F-02）；
 * - 文件放在 skills/management/ 子目录，而 Worker 的 loadSkillsFromDir 只扫描顶层 *.md，
 *   两者天然不会混入；
 * - 只有本注册表中的四个 id 被认可，防止目录里误放的其它技能被当成管理技能装配。
 */
export const MANAGEMENT_SKILL_IDS = [
  'goal-management',
  'task-decomposition',
  'agent-delegation',
  'delivery-review'
] as const

export type ManagementSkillId = (typeof MANAGEMENT_SKILL_IDS)[number]

const MANAGEMENT_SKILL_ID_SET = new Set<string>(MANAGEMENT_SKILL_IDS)

/** 单条管理技能的加载追溯信息，用于提示词装配记录与验收追溯。 */
export interface ManagementSkillTrace {
  id: ManagementSkillId
  version: string
  /** 解析后的源文件绝对路径。 */
  filePath: string
  /** 实际注入正文（skill.content）的 SHA-256 十六进制摘要。 */
  contentHash: string
}

export interface LoadedManagementSkill {
  skill: SkillMeta
  trace: ManagementSkillTrace
}

export interface ManagementSkillBundle {
  /** 按白名单顺序排列的技能本身，供 Manager 提示词装配使用。 */
  skills: SkillMeta[]
  /** 与 skills 一一对应的追溯信息。 */
  traces: ManagementSkillTrace[]
}

export function isManagementSkillId(id: string): id is ManagementSkillId {
  return MANAGEMENT_SKILL_ID_SET.has(id)
}

export function hashSkillContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

/**
 * 加载管理技能目录并校验。
 *
 * 规则：
 * - 只扫描目录顶层的 *.md（与 skill-loader 一致）；
 * - 使用既有 parseSkillMarkdown 解析，frontmatter 非法直接抛错；
 * - id 必须在白名单内，重复 id 抛错，白名单内缺失也抛错；
 * - scope 必须是 custom（不修改既有 Loader 的 scope 校验）。
 */
export function loadManagementSkills(dir: string): ManagementSkillBundle {
  if (!dir || !fs.existsSync(dir)) {
    throw new Error(`管理技能目录不存在：${dir}`)
  }
  const stat = fs.statSync(dir)
  if (!stat.isDirectory()) {
    throw new Error(`管理技能路径不是目录：${dir}`)
  }

  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
    .sort((a, b) => a.name.localeCompare(b.name))

  const loaded = new Map<ManagementSkillId, LoadedManagementSkill>()
  for (const entry of entries) {
    const filePath = path.resolve(dir, entry.name)
    const raw = fs.readFileSync(filePath, 'utf-8')
    const skill = parseSkillMarkdown(filePath, raw)
    if (!isManagementSkillId(skill.id)) {
      throw new Error(`未知管理技能 id "${skill.id}"（文件 ${filePath}）`)
    }
    if (skill.scope !== 'custom') {
      throw new Error(
        `管理技能 "${skill.id}" 的 scope 必须为 "custom"，实际为 "${skill.scope}"（文件 ${filePath}）`
      )
    }
    if (!skill.content.trim()) {
      throw new Error(`管理技能 "${skill.id}" 正文为空（文件 ${filePath}）`)
    }
    const existing = loaded.get(skill.id)
    if (existing) {
      throw new Error(
        `管理技能 id "${skill.id}" 重复（文件 ${existing.skill.filePath} 与 ${filePath}）`
      )
    }
    loaded.set(skill.id, {
      skill,
      trace: {
        id: skill.id,
        version: skill.version?.trim() || 'unversioned',
        filePath: skill.filePath,
        contentHash: hashSkillContent(skill.content)
      }
    })
  }

  const missing = MANAGEMENT_SKILL_IDS.filter((id) => !loaded.has(id))
  if (missing.length > 0) {
    throw new Error(`管理技能目录缺少必需技能：${missing.join(', ')}（目录 ${dir}）`)
  }

  const skills: SkillMeta[] = []
  const traces: ManagementSkillTrace[] = []
  for (const id of MANAGEMENT_SKILL_IDS) {
    const item = loaded.get(id)
    if (!item) {
      throw new Error(`管理技能目录缺少必需技能：${id}（目录 ${dir}）`)
    }
    skills.push(item.skill)
    traces.push(item.trace)
  }
  return { skills, traces }
}
