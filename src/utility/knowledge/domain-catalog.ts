import fs from 'node:fs'
import path from 'node:path'
import type { AgentRole, Project } from '../../shared/contracts'

/**
 * V1.4 R4 SK-03：领域知识不再是写死在代码里的正文。
 * 正文与版本、来源、适用领域/角色保存在 knowledge/domain-knowledge.json。
 * 领域与角色只决定候选排序，不改变授权、必需交付或验收条件。
 */
export interface DomainKnowledge {
  id: string
  title: string
  version: string
  source: string
  body: string
  domains: string[]
  roles: readonly AgentRole[]
}

export const DEFAULT_DOMAIN_KNOWLEDGE_FILE = 'domain-knowledge.json'

export function domainKnowledgeDir(): string {
  if (process.env.ADE_KNOWLEDGE_DIR) return path.resolve(process.env.ADE_KNOWLEDGE_DIR)
  if (process.env.ADE_SKILLS_DIR) return path.resolve(path.dirname(process.env.ADE_SKILLS_DIR), 'knowledge')
  return path.resolve(process.cwd(), 'knowledge')
}

export function loadDomainKnowledgeFile(filePath: string): DomainKnowledge[] {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as { entries?: unknown }
    if (!Array.isArray(raw.entries)) return []
    const entries: DomainKnowledge[] = []
    for (const value of raw.entries) {
      if (value === null || typeof value !== 'object') continue
      const item = value as Record<string, unknown>
      if (typeof item.id !== 'string' || typeof item.title !== 'string' ||
          typeof item.version !== 'string' || typeof item.source !== 'string' ||
          typeof item.body !== 'string' || !Array.isArray(item.domains) || !Array.isArray(item.roles)) continue
      entries.push({
        id: item.id, title: item.title, version: item.version, source: item.source, body: item.body,
        domains: item.domains.filter((domain): domain is string => typeof domain === 'string'),
        roles: item.roles.filter((role): role is AgentRole => typeof role === 'string')
      })
    }
    return entries
  } catch {
    // 缺失/损坏的领域资料不能让整个计划器崩溃：知识索引为空，领域引用会列为待核实。
    return []
  }
}

export function loadDomainKnowledge(dir: string = domainKnowledgeDir()): DomainKnowledge[] {
  return loadDomainKnowledgeFile(path.join(dir, DEFAULT_DOMAIN_KNOWLEDGE_FILE))
}

export function selectDomainKnowledge(
  project: Pick<Project, 'businessProfile' | 'businessProfileLegacy'> | null,
  role?: AgentRole
): { entries: DomainKnowledge[]; unavailable: string[] } {
  if (!project) return { entries: [], unavailable: [] }
  const domain = project.businessProfileLegacy ? 'ecommerce' : project.businessProfile.domain
  const all = loadDomainKnowledge()
  // 领域只决定候选排序范围：同一领域的资料全部可见；角色只把更贴近的排前，不再把资料排除。
  const matching = all.filter((entry) => entry.domains.includes(domain))
  const entries = role
    ? [...matching].sort((a, b) => Number(b.roles.includes(role)) - Number(a.roles.includes(role)))
    : matching
  const unavailable = [...new Set(project.businessProfile.knowledgeRefs)].filter(
    (id) => !matching.some((entry) => entry.id === id)
  )
  return { entries, unavailable }
}

/**
 * 领域与角色只用于候选排序：返回值是建议候选，不是自动选中的方法。
 * Worker / Planner 只拿它给技能索引加权，不会据此直接绑定 task.skills。
 */
export function defaultDomainSkillIds(
  project: Pick<Project, 'businessProfile'>,
  role: AgentRole,
): string[] {
  if (project.businessProfile.domain !== 'saas_growth') return []
  if (role === 'research' || role === 'growth_analyst' || role === 'compliance') return ['growth-analysis']
  if (role === 'creative' || role === 'coordinator') return ['content-copywriting']
  return []
}
