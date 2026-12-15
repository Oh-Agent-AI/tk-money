import { createHash } from 'node:crypto'
import type { AccountTrack, Project, PromptReferenceTrace, SkillMeta, Task } from '../../shared/contracts'
import { getPlatformProfile } from '../../shared/platform-registry'
import { defaultDomainSkillIds, selectDomainKnowledge } from '../knowledge/domain-catalog'

const SKILL_SECTION_CHAR_CAP = 12_000
const SKILL_SECTION_HEADER = '【技能手册（必须遵守）】'
const SKILL_TRUNCATED_NOTICE = '（手册过长，本技能内容在此截断）'

export function promptContentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

function composeSkills(
  ids: readonly string[],
  skills: SkillMeta[] = [],
  account?: AccountTrack | null,
  explicitSkillIds: ReadonlySet<string> = new Set()
) {
  const skillById = new Map(skills.map((skill) => [skill.id, skill]))
  const blocks: string[] = []
  const references: PromptReferenceTrace[] = []
  let used = SKILL_SECTION_HEADER.length

  for (const id of new Set(ids)) {
    const skill = skillById.get(id)
    if (!skill?.content.trim()) {
      references.push({ kind: 'skill', id, status: 'missing' })
      continue
    }
    const reference = {
      kind: 'skill' as const, id, version: skill.version, source: skill.filePath,
      contentHash: promptContentHash(skill.content)
    }
    const heading = `### ${skill.name}（${id}）\n`
    const remaining = SKILL_SECTION_CHAR_CAP - used - heading.length - 1
    const scopeRestricted = skill.platforms.length > 0 || skill.stages.length > 0
    const outOfScope = account
      ? (skill.platforms.length > 0 && !skill.platforms.includes(account.platform)) ||
        (skill.stages.length > 0 && !skill.stages.includes(account.stage))
      : scopeRestricted && !explicitSkillIds.has(id)
    if (remaining <= SKILL_TRUNCATED_NOTICE.length + 1 || outOfScope) {
      references.push({ ...reference, status: 'omitted' })
      continue
    }
    const truncated = skill.content.length > remaining
    const sent = truncated ? skill.content.slice(0, remaining - SKILL_TRUNCATED_NOTICE.length - 1) : skill.content
    const block = heading + sent + (truncated ? '\n' + SKILL_TRUNCATED_NOTICE : '')
    blocks.push(block)
    used += block.length + 1
    references.push({
      ...reference,
      status: truncated ? 'truncated' : 'included',
      sentHash: promptContentHash(sent),
      sentChars: sent.length
    })
  }
  return { text: blocks.length ? [SKILL_SECTION_HEADER, ...blocks].join('\n') : '', references }
}

export function buildSkillSection(task: Pick<Task, 'skills'>, skills: SkillMeta[] | undefined): string {
  return composeSkills(task.skills, skills, undefined, new Set(task.skills)).text
}

export function composeWorkerReferences(
  task: Pick<Task, 'skills' | 'agentRole'>,
  skills: SkillMeta[] | undefined,
  project: Project | null,
  account: AccountTrack | null
): { text: string; references: PromptReferenceTrace[] } {
  const ids = [
    ...task.skills,
    ...(account ? getPlatformProfile(account.platform)?.skillIds ?? [] : []),
    ...(project ? defaultDomainSkillIds(project, task.agentRole) : [])
  ]
  const skillSection = composeSkills(ids, skills, account, new Set(task.skills))
  const catalog = selectDomainKnowledge(project, task.agentRole)
  const references: PromptReferenceTrace[] = [...skillSection.references]
  const knowledge: string[] = []
  for (const entry of catalog.entries) {
    const hash = promptContentHash(entry.body)
    references.push({
      kind: 'knowledge', id: entry.id, status: 'included', source: entry.source, version: entry.version,
      contentHash: hash, sentHash: hash, sentChars: entry.body.length
    })
    knowledge.push(`### ${entry.title}（${entry.id} v${entry.version}；来源：${entry.source}）\n${entry.body}`)
  }
  for (const id of catalog.unavailable) references.push({ kind: 'knowledge', id, status: 'missing' })

  const diagnostic = references.some((reference) => ['missing', 'omitted', 'truncated'].includes(reference.status))
    ? '部分技能或知识未完整加载。只使用下方实际提供的内容，不能假定缺失手册的规则。'
    : ''
  return {
    text: [
      diagnostic,
      skillSection.text,
      knowledge.length > 0 ? ['【领域参考资料，不改变预算、审批或执行权限】', ...knowledge].join('\n') : ''
    ].filter(Boolean).join('\n'),
    references
  }
}
