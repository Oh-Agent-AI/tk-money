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
 * - 只有本注册表中的 id 被认可，防止目录里误放的其它技能被当成管理技能装配。
 */
export const MANAGEMENT_SKILL_IDS = [
  'goal-management',
  'task-decomposition',
  'agent-delegation',
  'delivery-review',
  'autonomous-operations'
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

/** 管理技能被隔离的稳定原因码。 */
export type ManagementSkillDiagnosticCode =
  | 'directory_missing'
  | 'directory_not_directory'
  | 'directory_unreadable'
  | 'file_unreadable'
  | 'frontmatter_invalid'
  | 'unknown_id'
  | 'invalid_scope'
  | 'empty_content'
  | 'duplicate_id'
  | 'missing_required'
  | 'loader_failed'

/**
 * 被隔离条目的结构化诊断（只含元数据，不携带被隔离条目的正文）。
 * 目录级故障的 id 为 null；解析失败时 id 取 frontmatter 中声明的 id，
 * 取不到则退回文件名（不含 .md）。
 */
export interface ManagementSkillDiagnostic {
  code: ManagementSkillDiagnosticCode
  id: string | null
  /** 相关文件绝对路径；目录级故障为本轮扫描的目录路径。 */
  path: string
  /** 人类可读的原因，绝不包含被隔离条目的正文。 */
  reason: string
  /** duplicate_id：占用同一 id 的全部冲突文件（所有这些条目都会被隔离）。 */
  conflictPaths?: string[]
}

export interface ManagementSkillBundle {
  /** 按白名单顺序排列的可用技能本身，供 Manager 提示词装配使用。 */
  skills: SkillMeta[]
  /** 与 skills 一一对应的追溯信息。 */
  traces: ManagementSkillTrace[]
  /** 被隔离条目或目录级降级的结构化诊断；健康加载时为空。 */
  diagnostics: ManagementSkillDiagnostic[]
  /** 白名单中本回合没有健康条目的 id（缺失、重复或被隔离）。 */
  unavailableIds: ManagementSkillId[]
}

export function isManagementSkillId(id: string): id is ManagementSkillId {
  return MANAGEMENT_SKILL_ID_SET.has(id)
}

export function hashSkillContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

/** 目录桩：每回合注入的轻量索引，不含正文。 */
export interface ManagementSkillDirectoryStub {
  id: ManagementSkillId
  name: string
  applicability: string
  /** 回合意图中途切换时必须读取该技能的显式触发条件。 */
  trigger: string
  version: string
  contentHash: string
}

export interface ManagementSkillAssemblyRecord {
  /** 按本回合意图推荐的技能（至多 1 篇全文候选）。 */
  recommended: ManagementSkillId[]
  /** 实际送进提示词的技能：目录桩为 stub，全文为 full。 */
  sent: Array<{ id: ManagementSkillId; delivery: 'stub' | 'full' }>
  /** 本回合通过 read_management_skill 实际读取正文的技能。 */
  read: ManagementSkillId[]
}

const MANAGEMENT_SKILL_TRIGGERS: Record<ManagementSkillId, { applicability: string; trigger: string }> = {
  'goal-management': {
    applicability: '把经营诉求转成可衡量目标与关键结果，并判断是否需要新建目标。',
    trigger: '当本回合要新建或调整目标、OKR、经营方向，或发现任务与既有目标脱节时，必须读取 goal-management。'
  },
  'task-decomposition': {
    applicability: '把目标拆成可执行、可验收的任务并确定优先级。',
    trigger: '当本回合要制定或修改计划、拆解任务、调整优先级或补验收标准时，必须读取 task-decomposition。'
  },
  'agent-delegation': {
    applicability: '按真实能力与授权选择执行者，并写清输入、产出与验收契约。',
    trigger: '当本回合要派工、改派、选择执行者或判断是否必须人工介入时，必须读取 agent-delegation。'
  },
  'delivery-review': {
    applicability: '依据证据和验收标准检查交付，决定通过、返工或升级。',
    trigger: '当本回合要验收交付、处理返工、判断能否进入下游或做阶段复盘时，必须读取 delivery-review。'
  },
  'autonomous-operations': {
    applicability: '在已有授权内自主组队、处理故障并跟进到交付。',
    trigger: '当本回合出现成员或引擎故障、需要替代方案、自主组队或持续跟进到交付时，必须读取 autonomous-operations。'
  }
}

export function managementSkillTrigger(id: ManagementSkillId): { applicability: string; trigger: string } {
  return MANAGEMENT_SKILL_TRIGGERS[id]
}

export function toManagementSkillDirectoryStubs(bundle: ManagementSkillBundle): ManagementSkillDirectoryStub[] {
  return bundle.skills.map((skill) => {
    const id = skill.id as ManagementSkillId
    const meta = MANAGEMENT_SKILL_TRIGGERS[id]
    const trace = bundle.traces.find((item) => item.id === id)
    return {
      id,
      name: skill.name,
      applicability: skill.description?.trim() || meta.applicability,
      trigger: meta.trigger,
      version: skill.version?.trim() || 'unversioned',
      contentHash: trace?.contentHash ?? hashSkillContent(skill.content)
    }
  })
}

/**
 * 按回合意图挑选至多 1 篇需要注入全文的管理技能。
 * 普通跟进回合返回 null，只保留目录桩。
 */
export function selectManagementSkillForTurn(text: string): ManagementSkillId | null {
  const value = text.toLowerCase()
  if (/(验收|交付|返工|复盘|review_delivery|task_review_ready)/i.test(text)) return 'delivery-review'
  if (/(目标|okr|关键结果|经营诉求|objective)/i.test(text)) return 'goal-management'
  if (/(拆解|制定计划|修改计划|任务清单|propose_plan|优先级)/i.test(text)) return 'task-decomposition'
  if (/(派工|委派|改派|执行者|delegate_member_work|assign_member_work)/i.test(text)) return 'agent-delegation'
  if (/(故障|失败|引擎|组队|替代|跟进到交付|quota_exhausted|model_unavailable)/i.test(text)) {
    return 'autonomous-operations'
  }
  if (/(继续跟进|当前进度|例行|跟进一下|看看进度)/i.test(text) || value.trim().length === 0) return null
  return null
}

export function resolveManagementSkillsDir(skillsDir?: string): string {
  const root = skillsDir ?? process.env.ADE_SKILLS_DIR ?? path.join(process.cwd(), 'skills')
  return path.join(root, 'management')
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

/**
 * 解析失败时兜底读取 frontmatter 里声明的 id，供诊断与重复 id 判定使用。
 * 仅用于识别“这个文件声称自己是谁”，从不把其中的正文当作技能内容。
 */
function peekDeclaredSkillId(raw: string): string | null {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?/)
  if (!match) return null
  for (const line of match[1].split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('- ')) continue
    const colonIndex = trimmed.indexOf(':')
    if (colonIndex <= 0) continue
    if (trimmed.slice(0, colonIndex).trim() !== 'id') continue
    const rawValue = trimmed.slice(colonIndex + 1).trim()
    const quoted =
      (rawValue.startsWith('"') && rawValue.endsWith('"')) ||
      (rawValue.startsWith("'") && rawValue.endsWith("'"))
    const value = quoted ? rawValue.slice(1, -1).trim() : rawValue
    return value.length > 0 ? value : null
  }
  return null
}

function toBundle(
  loaded: readonly LoadedManagementSkill[],
  diagnostics: readonly ManagementSkillDiagnostic[]
): ManagementSkillBundle {
  const loadedIds = new Set(loaded.map((item) => item.skill.id))
  return {
    skills: loaded.map((item) => item.skill),
    traces: loaded.map((item) => item.trace),
    diagnostics: [...diagnostics],
    unavailableIds: MANAGEMENT_SKILL_IDS.filter((id) => !loadedIds.has(id))
  }
}

interface CandidateEntry {
  filePath: string
  /** 文件声称的管理技能 id；无法解析时为 null。用于冲突判定，不等于通过校验。 */
  claimedId: string | null
  loaded?: LoadedManagementSkill
}

/**
 * 逐条加载并校验管理技能目录。
 *
 * 规则：
 * - 只扫描目录顶层的 *.md（与 skill-loader 一致）；
 * - 逐条使用 parseSkillMarkdown 解析；单条 frontmatter 非法只隔离该条，不再让整包失败；
 * - id 必须在白名单内；未知 id 隔离；重复 id 的**全部**冲突条目都隔离，绝不任意选取；
 * - scope 必须是 custom（不修改既有 Loader 的 scope 校验）；
 * - 正文为空、文件不可读、白名单技能缺失、目录缺失/不可读都转为 diagnostics 降级，
 *   健康条目仍由调用方装配进 Manager 提示词；
 * - 返回的诊断只含 id/path/reason 等元数据，不包含被隔离条目的正文。
 */
export function loadManagementSkills(dir: string): ManagementSkillBundle {
  const diagnostics: ManagementSkillDiagnostic[] = []
  if (!dir) {
    diagnostics.push({
      code: 'directory_missing',
      id: null,
      path: '',
      reason: '未配置管理技能目录'
    })
    return toBundle([], diagnostics)
  }

  const root = path.resolve(dir)
  try {
    const stat = fs.statSync(root)
    if (!stat.isDirectory()) {
      diagnostics.push({
        code: 'directory_not_directory',
        id: null,
        path: root,
        reason: `管理技能路径不是目录：${root}`
      })
      return toBundle([], diagnostics)
    }
  } catch (err) {
    const code = errorCode(err)
    const missing = code === 'ENOENT' || code === 'ENOTDIR'
    diagnostics.push({
      code: missing ? 'directory_missing' : 'directory_unreadable',
      id: null,
      path: root,
      reason: missing
        ? `管理技能目录不存在：${root}`
        : `无法访问管理技能目录：${root}（${errorDetail(err)}）`
    })
    return toBundle([], diagnostics)
  }

  let dirents: fs.Dirent[]
  try {
    dirents = fs.readdirSync(root, { withFileTypes: true })
  } catch (err) {
    diagnostics.push({
      code: 'directory_unreadable',
      id: null,
      path: root,
      reason: `无法读取管理技能目录：${root}（${errorDetail(err)}）`
    })
    return toBundle([], diagnostics)
  }

  const entries = dirents
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
    .sort((a, b) => a.name.localeCompare(b.name))

  const candidates: CandidateEntry[] = []
  for (const entry of entries) {
    const filePath = path.resolve(root, entry.name)
    const filenameId = entry.name.replace(/\.md$/i, '').trim() || null
    let raw: string
    try {
      raw = fs.readFileSync(filePath, 'utf-8')
    } catch (err) {
      diagnostics.push({
        code: 'file_unreadable',
        id: filenameId,
        path: filePath,
        reason: `无法读取管理技能文件：${filePath}（${errorDetail(err)}）`
      })
      candidates.push({ filePath, claimedId: filenameId })
      continue
    }

    let skill: SkillMeta
    try {
      skill = parseSkillMarkdown(filePath, raw)
    } catch (err) {
      const claimedId = peekDeclaredSkillId(raw) ?? filenameId
      diagnostics.push({
        code: 'frontmatter_invalid',
        id: claimedId,
        path: filePath,
        reason: `frontmatter 解析失败：${errorDetail(err)}`
      })
      candidates.push({ filePath, claimedId })
      continue
    }

    const declaredId = skill.id
    if (!isManagementSkillId(declaredId)) {
      diagnostics.push({
        code: 'unknown_id',
        id: declaredId,
        path: filePath,
        reason: `未知管理技能 id "${declaredId}" 不在白名单内（文件 ${filePath}）`
      })
      candidates.push({ filePath, claimedId: declaredId })
      continue
    }
    if (skill.scope !== 'custom') {
      diagnostics.push({
        code: 'invalid_scope',
        id: declaredId,
        path: filePath,
        reason: `管理技能 "${declaredId}" 的 scope 必须为 "custom"，实际为 "${skill.scope}"（文件 ${filePath}）`
      })
      candidates.push({ filePath, claimedId: declaredId })
      continue
    }
    if (!skill.content.trim()) {
      diagnostics.push({
        code: 'empty_content',
        id: declaredId,
        path: filePath,
        reason: `管理技能 "${declaredId}" 正文为空（文件 ${filePath}）`
      })
      candidates.push({ filePath, claimedId: declaredId })
      continue
    }

    candidates.push({
      filePath,
      claimedId: declaredId,
      loaded: {
        skill,
        trace: {
          id: declaredId,
          version: skill.version?.trim() || 'unversioned',
          filePath: skill.filePath,
          contentHash: hashSkillContent(skill.content)
        }
      }
    })
  }

  // 重复 id 的判定覆盖所有声称该 id 的文件（包括 scope/格式有问题的文件）。
  // 只要白名单 id 被多个文件声称，就隔离该 id 的全部条目并报告冲突文件，避免任意选取。
  const claims = new Map<ManagementSkillId, CandidateEntry[]>()
  for (const candidate of candidates) {
    if (!candidate.claimedId || !isManagementSkillId(candidate.claimedId)) continue
    const list = claims.get(candidate.claimedId) ?? []
    list.push(candidate)
    claims.set(candidate.claimedId, list)
  }
  const conflictedIds = new Set<ManagementSkillId>()
  for (const [id, group] of claims) {
    if (group.length < 2) continue
    conflictedIds.add(id)
    const conflictPaths = group.map((item) => item.filePath)
    for (const item of group) {
      diagnostics.push({
        code: 'duplicate_id',
        id,
        path: item.filePath,
        reason: `管理技能 id "${id}" 重复，冲突文件：${conflictPaths.join('、')}；该 id 的全部条目均不进入提示词`,
        conflictPaths: [...conflictPaths]
      })
    }
  }

  const loaded: LoadedManagementSkill[] = []
  for (const id of MANAGEMENT_SKILL_IDS) {
    if (conflictedIds.has(id)) continue
    const match = candidates.find((candidate) => candidate.loaded?.skill.id === id)
    if (match?.loaded) loaded.push(match.loaded)
  }
  const loadedIds = new Set(loaded.map((item) => item.skill.id))
  for (const id of MANAGEMENT_SKILL_IDS) {
    if (loadedIds.has(id) || claims.has(id)) continue
    diagnostics.push({
      code: 'missing_required',
      id,
      path: path.join(root, `${id}.md`),
      reason: `管理技能目录缺少必需技能：${id}（目录 ${root}）`
    })
  }

  return toBundle(loaded, diagnostics)
}
