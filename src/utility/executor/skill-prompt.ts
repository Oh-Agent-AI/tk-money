import { createHash } from 'node:crypto'
import type { AccountTrack, Project, PromptReferenceTrace, SkillMeta, Task } from '../../shared/contracts'
import { resolveSkillApplicability, type SkillApplicability } from '../../shared/skill-applicability'
import { getPlatformProfile } from '../../shared/platform-registry'
import { defaultDomainSkillIds, selectDomainKnowledge } from '../knowledge/domain-catalog'

const SKILL_SECTION_CHAR_CAP = 12_000
export const SKILL_SECTION_HEADER = '【可选方法参考（Skill，不是强制要求）】'
export const SKILL_SECTION_PREAMBLE =
  '这些是可替换的方法建议：可选用、组合、替换或跳过。强制要求仅来自已验证策略、当前执行契约与验收条件；Skill 不改变权限、预算或必需交付。'
export const SKILL_TRUNCATED_NOTICE = '（截断：正文未完整发送；缺失部分不得视为已读或已核实要求'

export function promptContentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

export interface WorkerSkillDocument {
  id: string
  name: string
  description: string
  version: string | null
  source: string
  content: string
  contentHash: string
  applicability: SkillApplicability
}

export interface SkillPromptOptions {
  /** 受控工作区提供 `skill_read` 宿主工具时开启；其他一次性执行器不能声称可以续读。 */
  allowSkillRead?: boolean
  /** 测试可注入；默认 12,000 字符的 Worker Skill 区预算。 */
  maxChars?: number
}

export interface SkillComposition {
  text: string
  references: PromptReferenceTrace[]
  /** 当前任务可见（但未必已发送正文）的 Skill 文档，供宿主 skill_read 按需读取。 */
  skillDocuments: WorkerSkillDocument[]
}

const DEFAULT_MAX_CHARS = SKILL_SECTION_CHAR_CAP
export const SKILL_READ_DEFAULT_CHARS = 4_000
export const SKILL_READ_MAX_CHARS = 8_000

export interface SkillChunk {
  skillId: string
  offset: number
  nextOffset: number
  totalChars: number
  eof: boolean
  content: string
  contentHash: string
  sentHash: string
  sentChars: number
}

/** 按 UTF-16 字符偏移读取一段 Skill 正文；与 trace 的 sentChars 口径一致。 */
export function readSkillChunk(
  skill: Pick<SkillMeta, 'id' | 'content'>,
  offset: number,
  maxChars: number = SKILL_READ_DEFAULT_CHARS
): SkillChunk {
  const totalChars = skill.content.length
  const start = Math.max(0, Math.min(Math.floor(offset), totalChars))
  const take = Math.max(1, Math.min(Math.floor(maxChars), SKILL_READ_MAX_CHARS))
  const content = skill.content.slice(start, start + take)
  const nextOffset = start + content.length
  return {
    skillId: skill.id,
    offset: start,
    nextOffset,
    totalChars,
    eof: nextOffset >= totalChars,
    content,
    contentHash: promptContentHash(skill.content),
    sentHash: promptContentHash(content),
    sentChars: content.length
  }
}

type SkillRelation = 'chosen' | 'platform_suggested' | 'domain_suggested' | 'candidate'

interface SkillCandidate {
  id: string
  relation: SkillRelation
  skill: SkillMeta | null
  applicability: SkillApplicability | null
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
}

function buildCandidates(
  task: Pick<Task, 'skills' | 'agentRole'>,
  skills: readonly SkillMeta[] | undefined,
  project: Project | null,
  account: AccountTrack | null
): SkillCandidate[] {
  const library = new Map<string, SkillMeta>()
  for (const skill of skills ?? []) {
    if (!library.has(skill.id)) library.set(skill.id, skill)
  }
  const chosen = uniqueStrings(task.skills ?? [])
  const platformSuggested = account ? uniqueStrings(getPlatformProfile(account.platform)?.skillIds ?? []) : []
  const domainSuggested = project ? uniqueStrings(defaultDomainSkillIds(project, task.agentRole)) : []
  const projectSuggested = project ? uniqueStrings(project.businessProfile.skillIds) : []
  const seen = new Set<string>()
  const out: SkillCandidate[] = []
  const add = (id: string, relation: SkillRelation): void => {
    if (seen.has(id)) return
    seen.add(id)
    const skill = library.get(id) ?? null
    out.push({
      id,
      relation,
      skill,
      applicability: skill ? resolveSkillApplicability(skill, account) : null
    })
  }
  for (const id of chosen) add(id, 'chosen')
  for (const id of platformSuggested) add(id, 'platform_suggested')
  for (const id of domainSuggested) add(id, 'domain_suggested')
  for (const id of projectSuggested) add(id, 'domain_suggested')
  return out
}

function relationLabel(relation: SkillRelation): string {
  if (relation === 'chosen') return '已选'
  if (relation === 'platform_suggested') return '平台候选'
  if (relation === 'domain_suggested') return '领域/角色候选'
  return '可选'
}

function summaryLine(candidate: SkillCandidate): string {
  const skill = candidate.skill
  if (!skill) return `- [${relationLabel(candidate.relation)}] ${candidate.id}：未在当前技能库中找到（不可用）`
  const version = skill.version ? ` v${skill.version}` : ''
  const applicability = candidate.applicability?.applicable === false
    ? `；不适用：${candidate.applicability.reason ?? '范围不匹配'}`
    : ''
  return `- [${relationLabel(candidate.relation)}] ${skill.id}${version} · ${skill.name}：${skill.description.replace(/\s+/g, ' ').trim()}${applicability}`
}

/**
 * 组装 Worker 的 Skill 参考。
 * SK-01：先给出按候选顺序排列的适用摘要，只有任务显式选择的方法才附正文片段。
 * 默认（平台/领域建议、其他候选）不自动把整本手册升格成强制要求，需用宿主 `skill_read` 按需读取。
 * SK-02：`applicability` 与规划器共用同一个解析函数。
 */
export function composeWorkerReferences(
  task: Pick<Task, 'skills' | 'agentRole'>,
  skills: SkillMeta[] | undefined,
  project: Project | null,
  account: AccountTrack | null,
  options: SkillPromptOptions = {}
): SkillComposition {
  const allowSkillRead = options.allowSkillRead === true
  const maxChars = Math.max(1, options.maxChars ?? DEFAULT_MAX_CHARS)
  const candidates = buildCandidates(task, skills, project, account)
  const skillDocuments: WorkerSkillDocument[] = []
  const references: PromptReferenceTrace[] = []
  const summaries: string[] = []
  let used = SKILL_SECTION_HEADER.length + SKILL_SECTION_PREAMBLE.length + 2

  for (const candidate of candidates) {
    const skill = candidate.skill
    if (!skill || !skill.content.trim()) {
      references.push({ kind: 'skill', id: candidate.id, status: 'missing', omissionReason: '技能缺失或正文为空' })
      continue
    }
    if (candidate.applicability?.applicable === false) {
      references.push({
        kind: 'skill', id: candidate.id, version: skill.version, source: skill.filePath,
        contentHash: promptContentHash(skill.content), status: 'omitted',
        omissionReason: candidate.applicability.reason ?? '不适用于当前账号'
      })
      continue
    }
    const document: WorkerSkillDocument = {
      id: skill.id,
      name: skill.name,
      description: skill.description,
      version: skill.version ?? null,
      source: skill.filePath,
      content: skill.content,
      contentHash: promptContentHash(skill.content),
      applicability: candidate.applicability ?? {
        applicable: true, accountless: true, platformMatches: true, stageMatches: true, reason: null
      }
    }
    skillDocuments.push(document)
    const line = summaryLine(candidate)
    if (used + line.length + 1 <= maxChars) {
      summaries.push(line)
      used += line.length + 1
      references.push({
        kind: 'skill', id: skill.id, version: skill.version, source: skill.filePath,
        contentHash: document.contentHash, status: 'indexed',
        sentHash: promptContentHash(line), sentChars: line.length,
        selectedBy: candidate.relation
      })
    } else {
      references.push({
        kind: 'skill', id: skill.id, version: skill.version, source: skill.filePath,
        contentHash: document.contentHash, status: 'omitted',
        omissionReason: '摘要超出 Worker Skill 区预算', selectedBy: candidate.relation
      })
    }
  }

  const summaryBlock = summaries.length > 0
    ? ['可用方法摘要（先看摘要；按候选排序）：', ...summaries].join('\n')
    : ''
  const bodyBlocks: string[] = []
  const bodyUsedStart = used + summaryBlock.length + 1
  let bodyUsed = bodyUsedStart

  for (const candidate of candidates) {
    if (candidate.relation !== 'chosen' || !candidate.skill) continue
    const skill = candidate.skill
    if (!skill.content.trim() || candidate.applicability?.applicable === false) continue
    const heading = `### ${skill.name}（${skill.id}${skill.version ? ` v${skill.version}` : ''}）｜已选可选方法`
    const remaining = maxChars - bodyUsed - heading.length - 2
    const noticeBase = SKILL_TRUNCATED_NOTICE
    if (remaining <= noticeBase.length + 30) {
      references.push({
        kind: 'skill', id: skill.id, version: skill.version, source: skill.filePath,
        contentHash: promptContentHash(skill.content), status: 'omitted',
        omissionReason: '正文超出 Worker Skill 区预算', selectedBy: 'chosen'
      })
      continue
    }
    const truncated = skill.content.length > remaining
    const room = truncated ? remaining - noticeBase.length - 60 : remaining
    const sent = truncated ? skill.content.slice(0, Math.max(0, room)) : skill.content
    const continuation = truncated
      ? `${noticeBase}；已发送 ${sent.length}/${skill.content.length} 字符，剩余 ${skill.content.length - sent.length} 字符。${allowSkillRead ? `可用宿主工具 skill_read（skillId, offset=${sent.length}, maxChars）续读。` : '当前执行器不提供续读工具，缺失部分保持未知。'}）`
      : ''
    const block = [heading, sent, continuation].filter(Boolean).join('\n')
    bodyBlocks.push(block)
    bodyUsed += block.length + 1
    references.push({
      kind: 'skill', id: skill.id, version: skill.version, source: skill.filePath,
      contentHash: promptContentHash(skill.content),
      status: truncated ? 'truncated' : 'included',
      sentHash: promptContentHash(sent), sentChars: sent.length,
      selectedBy: 'chosen',
      ...(truncated ? { nextOffset: sent.length, omissionReason: '正文未完整发送' } : {})
    })
  }

  // 对同一条 chosen 记录两次时（摘要为 indexed、正文为 included），保留信息更完整的一条。
  // 注意在加入领域知识后才去重，否则会丢掉后续追加的 knowledge trace。
  const skillText = skillDocuments.length === 0 ? '' : [
    SKILL_SECTION_HEADER,
    SKILL_SECTION_PREAMBLE,
    summaryBlock,
    bodyBlocks.length > 0 ? bodyBlocks.join('\n') : '',
    allowSkillRead && skillDocuments.length > 0
      ? '按需读取：可用宿主工具 skill_read 输入 {"skillId":"...","offset":0,"maxChars":4000} 读取任一已列适用方法的完整正文；未读取的条款不得当成已核实要求。'
      : ''
  ].filter(Boolean).join('\n')

  const catalog = project ? selectDomainKnowledge(project, task.agentRole) : { entries: [], unavailable: [] }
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

  return {
    text: [
      skillText,
      knowledge.length > 0 ? ['【领域参考资料，不改变预算、审批或执行权限】', ...knowledge].join('\n') : ''
    ].filter(Boolean).join('\n'),
    references: dedupeReferences(references),
    skillDocuments
  }
}

function dedupeReferences(references: PromptReferenceTrace[]): PromptReferenceTrace[] {
  const byKey = new Map<string, PromptReferenceTrace>()
  const order: string[] = []
  for (const reference of references) {
    const key = `${reference.kind}:${reference.id}`
    const previous = byKey.get(key)
    if (!previous) {
      order.push(key)
      byKey.set(key, reference)
      continue
    }
    const rank = (status: PromptReferenceTrace['status']): number =>
      status === 'included' ? 4 : status === 'truncated' ? 3 : status === 'indexed' ? 2 : 1
    if (rank(reference.status) > rank(previous.status)) byKey.set(key, reference)
  }
  return order.map((key) => byKey.get(key)!)
}

export function buildSkillSection(
  task: Pick<Task, 'skills'>,
  skills: SkillMeta[] | undefined,
  options: SkillPromptOptions = {}
): string {
  return composeWorkerReferences(
    { skills: task.skills, agentRole: 'creative' },
    skills,
    null,
    null,
    options
  ).text
}
