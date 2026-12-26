import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildManagerPrompt, type ManagerPromptBundle } from '../bot/manager-runtime'
import { AdeStore } from '../db/store'
import { loadSkillsFromDir } from '../skills/skill-loader'
import {
  MANAGEMENT_SKILL_IDS,
  hashSkillContent,
  isManagementSkillId,
  loadManagementSkills
} from '../skills/management-skill-registry'

const WORKSPACE_ROOT = path.resolve(__dirname, '../../..')
const SKILLS_DIR = path.join(WORKSPACE_ROOT, 'skills')
const MANAGEMENT_SKILLS_DIR = path.join(SKILLS_DIR, 'management')

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-money-management-skills-'))
  tempDirs.push(dir)
  return dir
}

function copyManagementSkills(targetDir: string): void {
  fs.mkdirSync(targetDir, { recursive: true })
  for (const id of MANAGEMENT_SKILL_IDS) {
    fs.copyFileSync(
      path.join(MANAGEMENT_SKILLS_DIR, `${id}.md`),
      path.join(targetDir, `${id}.md`)
    )
  }
}

function makeSkillMarkdown(id: string, scope = 'custom', body = '测试正文，仅用于校验装载规则。'): string {
  return [
    '---',
    `id: ${id}`,
    'name: 测试技能',
    'description: 测试用管理技能',
    `scope: ${scope}`,
    'version: 1',
    'platforms: []',
    'stages: []',
    '---',
    '',
    body
  ].join('\n')
}

function makeSkillsRoot(): { root: string; managementDir: string } {
  const root = makeTempDir()
  const managementDir = path.join(root, 'management')
  copyManagementSkills(managementDir)
  return { root, managementDir }
}

function healthySkill(id: (typeof MANAGEMENT_SKILL_IDS)[number]) {
  const skill = loadManagementSkills(MANAGEMENT_SKILLS_DIR).skills.find((item) => item.id === id)
  if (!skill) throw new Error(`missing healthy fixture skill: ${id}`)
  return skill
}

function promptFor(skillsRoot: string): ManagerPromptBundle {
  const store = new AdeStore(':memory:')
  try {
    const project = store.createProject({
      name: 'SK-05 管理技能隔离测试',
      category: '软件',
      budgetDailyUsd: 1,
      budgetMonthlyUsd: 10
    })
    return buildManagerPrompt({
      store,
      projectId: project.id,
      text: 'SK-05 管理技能隔离测试',
      skillsDir: skillsRoot
    })
  } finally {
    store.close()
  }
}

function expectHealthySkillsInPrompt(promptBundle: ManagerPromptBundle, skills: { id: string; content: string }[]): void {
  expect(promptBundle.skillTraces.map((trace) => trace.id)).toEqual(skills.map((skill) => skill.id))
  for (const skill of skills) {
    expect(promptBundle.prompt).toContain(`### ${skill.id}\n`)
    expect(promptBundle.prompt).toContain(skill.content)
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('management-skill-registry', () => {
  it('A2 loads exactly the five management skills (including autonomous-operations) from skills/management with complete traces', () => {
    expect([...MANAGEMENT_SKILL_IDS]).toEqual([
      'goal-management',
      'task-decomposition',
      'agent-delegation',
      'delivery-review',
      'autonomous-operations'
    ])
    expect(MANAGEMENT_SKILL_IDS).toContain('autonomous-operations')
    const bundle = loadManagementSkills(MANAGEMENT_SKILLS_DIR)

    expect(bundle.skills).toHaveLength(5)
    expect(bundle.skills.map((skill) => skill.id)).toEqual([...MANAGEMENT_SKILL_IDS])
    expect(bundle.skills.map((skill) => skill.id)).toContain('autonomous-operations')
    expect(bundle.traces.map((trace) => trace.id)).toEqual([...MANAGEMENT_SKILL_IDS])
    expect(bundle.diagnostics).toEqual([])
    expect(bundle.unavailableIds).toEqual([])

    for (const [index, skill] of bundle.skills.entries()) {
      const trace = bundle.traces[index]
      expect(trace).toBeDefined()
      expect(trace.id).toBe(skill.id)
      expect(trace.version).toBe('1')
      expect(trace.version).toBe(skill.version)
      expect(trace.filePath).toBe(skill.filePath)
      expect(path.isAbsolute(trace.filePath)).toBe(true)
      expect(path.dirname(trace.filePath)).toBe(path.resolve(MANAGEMENT_SKILLS_DIR))
      expect(trace.filePath).toBe(path.join(path.resolve(MANAGEMENT_SKILLS_DIR), `${skill.id}.md`))
      expect(fs.existsSync(trace.filePath)).toBe(true)
      expect(trace.contentHash).toMatch(/^[0-9a-f]{64}$/)
      expect(trace.contentHash).toBe(
        createHash('sha256').update(skill.content, 'utf8').digest('hex')
      )
      expect(trace.contentHash).toBe(hashSkillContent(skill.content))

      expect(skill.scope).toBe('custom')
      expect(skill.platforms).toEqual([])
      expect(skill.stages).toEqual([])
      expect(skill.name.length).toBeGreaterThan(0)
      expect(skill.description.length).toBeGreaterThan(0)
      expect(skill.content.trim().length).toBeGreaterThan(100)
      expect(isManagementSkillId(skill.id)).toBe(true)
    }

    // 每个技能的正文哈希都不同，确保 trace 指向各自的内容
    expect(new Set(bundle.traces.map((trace) => trace.contentHash)).size).toBe(
      MANAGEMENT_SKILL_IDS.length
    )
  })

  it('A2 autonomous-operations 正文含六项职责、情况策略表、升级边界、指定成员、查重与继续解决', () => {
    const skill = healthySkill('autonomous-operations')
    for (const responsibility of ['需求负责', '人员负责', '执行负责', '异常负责', '质量负责', '结果负责']) {
      expect(skill.content).toContain(responsibility)
    }
    // 策略表关键句（情况 → 策略）
    expect(skill.content).toContain('情况 → 策略')
    expect(skill.content).toContain('等宿主重验或重查，仍不行才换')
    expect(skill.content).toContain('用获准的备用引擎、换成员或新建成员')
    expect(skill.content).toContain('先查重、再新建')
    expect(skill.content).toContain('管家自行完成')
    expect(skill.content).toContain('所有资源不可用')
    // 升级边界、指定成员、查重、先读简报、失败后继续解决
    expect(skill.content).toContain('只有涉及额外授权、重要经营决策、缺少外部凭据，或者可行方案已经耗尽时，才请求 CEO 介入')
    expect(skill.content).toContain('不要默默换人')
    expect(skill.content).toContain('`get_team` 查重')
    expect(skill.content).toContain('优先复用已有成员、修复旧成员')
    expect(skill.content).toContain('`get_task_briefs`')
    expect(skill.content).toContain('继续解决')
    // agent-delegation 指向新技能（引擎不可用 / 降级时的处理顺序）
    expect(healthySkill('agent-delegation').content).toContain('autonomous-operations')
  })

  it('isolates an unknown id while all five healthy skills still reach the Manager prompt', () => {
    const { root, managementDir } = makeSkillsRoot()
    const badBody = 'UNKNOWN_MANAGEMENT_SKILL_BODY_7f4a'
    const badPath = path.resolve(managementDir, 'unknown-management-skill.md')
    fs.writeFileSync(
      badPath,
      makeSkillMarkdown('unknown-management-skill', 'custom', badBody),
      'utf-8'
    )

    const bundle = loadManagementSkills(managementDir)
    expect(bundle.skills.map((skill) => skill.id)).toEqual([...MANAGEMENT_SKILL_IDS])
    expect(bundle.unavailableIds).toEqual([])
    const diagnostic = bundle.diagnostics.find((item) => item.code === 'unknown_id')
    expect(diagnostic).toBeDefined()
    expect(diagnostic).toMatchObject({ id: 'unknown-management-skill', path: badPath })
    expect(diagnostic?.reason).toContain('unknown-management-skill')

    const prompt = promptFor(root)
    expectHealthySkillsInPrompt(prompt, bundle.skills)
    expect(prompt.prompt).not.toContain(badBody)
    expect(prompt.prompt).toContain('unknown_id')
    expect(prompt.prompt).toContain(badPath)
    expect(prompt.skillDiagnostics).toEqual(bundle.diagnostics)
  })

  it('isolates malformed frontmatter while the other four healthy skills stay usable', () => {
    const { root, managementDir } = makeSkillsRoot()
    const badBody = 'MALFORMED_FRONTMATTER_BODY_7f4b'
    const badPath = path.resolve(managementDir, 'goal-management.md')
    fs.writeFileSync(badPath, `# 没有 frontmatter\n${badBody}`, 'utf-8')

    const bundle = loadManagementSkills(managementDir)
    expect(bundle.skills.map((skill) => skill.id)).toEqual(
      MANAGEMENT_SKILL_IDS.filter((id) => id !== 'goal-management')
    )
    expect(bundle.unavailableIds).toEqual(['goal-management'])
    const diagnostic = bundle.diagnostics.find((item) => item.code === 'frontmatter_invalid')
    expect(diagnostic).toMatchObject({ id: 'goal-management', path: badPath })
    expect(diagnostic?.reason).toMatch(/frontmatter/i)

    const prompt = promptFor(root)
    expectHealthySkillsInPrompt(prompt, bundle.skills)
    expect(prompt.prompt).not.toContain(badBody)
    expect(prompt.prompt).toContain('frontmatter_invalid')
    expect(prompt.prompt).toContain(badPath)
  })

  it('isolates non-custom scope and empty-body entries without treating their text as management skills', () => {
    const { root, managementDir } = makeSkillsRoot()
    const scopeBody = 'NON_CUSTOM_SCOPE_BODY_7f4c'
    const emptyBody = '   '
    const scopePath = path.resolve(managementDir, 'task-decomposition.md')
    const emptyPath = path.resolve(managementDir, 'agent-delegation.md')
    fs.writeFileSync(scopePath, makeSkillMarkdown('task-decomposition', 'stage', scopeBody), 'utf-8')
    fs.writeFileSync(emptyPath, makeSkillMarkdown('agent-delegation', 'custom', emptyBody), 'utf-8')

    const bundle = loadManagementSkills(managementDir)
    expect(bundle.skills.map((skill) => skill.id)).toEqual(['goal-management', 'delivery-review', 'autonomous-operations'])
    expect(bundle.unavailableIds).toEqual(['task-decomposition', 'agent-delegation'])
    expect(bundle.diagnostics).toContainEqual(expect.objectContaining({
      code: 'invalid_scope', id: 'task-decomposition', path: scopePath
    }))
    expect(bundle.diagnostics).toContainEqual(expect.objectContaining({
      code: 'empty_content', id: 'agent-delegation', path: emptyPath
    }))

    const prompt = promptFor(root)
    expectHealthySkillsInPrompt(prompt, bundle.skills)
    expect(prompt.prompt).not.toContain(scopeBody)
    expect(prompt.prompt).toContain('invalid_scope')
    expect(prompt.prompt).toContain('empty_content')
    expect(prompt.prompt).toContain(scopePath)
  })

  it('treats an out-of-enum scope as a parse failure and never loads it', () => {
    const { root, managementDir } = makeSkillsRoot()
    const badBody = 'INVALID_SCOPE_ENUM_BODY_7f4d'
    const badPath = path.resolve(managementDir, 'goal-management.md')
    fs.writeFileSync(badPath, makeSkillMarkdown('goal-management', 'management', badBody), 'utf-8')

    const bundle = loadManagementSkills(managementDir)
    expect(bundle.skills.map((skill) => skill.id)).toEqual(
      MANAGEMENT_SKILL_IDS.filter((id) => id !== 'goal-management')
    )
    const diagnostic = bundle.diagnostics.find((item) => item.code === 'frontmatter_invalid')
    expect(diagnostic).toMatchObject({ id: 'goal-management', path: badPath })
    expect(diagnostic?.reason).toMatch(/Invalid skill scope/i)

    const prompt = promptFor(root)
    expect(prompt.prompt).not.toContain(badBody)
    expect(prompt.prompt).not.toContain('### goal-management\n')
    expect(prompt.prompt).toContain('frontmatter_invalid')
  })

  it('quarantines every duplicate-id entry, reports all conflict files, and keeps other healthy skills', () => {
    const { root, managementDir } = makeSkillsRoot()
    const duplicateBody = 'DUPLICATE_ID_BODY_7f4e'
    const original = healthySkill('goal-management')
    const duplicatePath = path.resolve(managementDir, 'goal-management-copy.md')
    fs.writeFileSync(
      duplicatePath,
      makeSkillMarkdown('goal-management', 'custom', duplicateBody),
      'utf-8'
    )
    const originalPath = path.resolve(managementDir, 'goal-management.md')

    const bundle = loadManagementSkills(managementDir)
    expect(bundle.skills.map((skill) => skill.id)).toEqual([
      'task-decomposition',
      'agent-delegation',
      'delivery-review',
      'autonomous-operations'
    ])
    expect(bundle.unavailableIds).toEqual(['goal-management'])
    const duplicateDiagnostics = bundle.diagnostics.filter((item) => item.code === 'duplicate_id')
    expect(duplicateDiagnostics).toHaveLength(2)
    expect(new Set(duplicateDiagnostics.map((item) => item.path))).toEqual(
      new Set([originalPath, duplicatePath])
    )
    for (const diagnostic of duplicateDiagnostics) {
      expect(diagnostic.id).toBe('goal-management')
      expect(new Set(diagnostic.conflictPaths)).toEqual(new Set([originalPath, duplicatePath]))
      expect(diagnostic.reason).toContain('goal-management')
      expect(diagnostic.reason).toContain('冲突文件')
    }
    expect(JSON.stringify(bundle)).not.toContain(duplicateBody)
    expect(JSON.stringify(bundle)).not.toContain(original.content)

    const prompt = promptFor(root)
    expectHealthySkillsInPrompt(prompt, bundle.skills)
    expect(prompt.prompt).not.toContain(duplicateBody)
    expect(prompt.prompt).not.toContain(original.content)
    expect(prompt.prompt).toContain('duplicate_id')
    expect(prompt.prompt).toContain(duplicatePath)
    expect(prompt.prompt).toContain(originalPath)
  })

  it('still quarantines a duplicate id when the conflicting file also has another defect', () => {
    const { managementDir } = makeSkillsRoot()
    fs.writeFileSync(
      path.join(managementDir, 'goal-management-copy.md'),
      makeSkillMarkdown('goal-management', 'stage', 'DUPLICATE_INVALID_SCOPE_BODY_7f4f'),
      'utf-8'
    )

    const bundle = loadManagementSkills(managementDir)
    expect(bundle.skills.map((skill) => skill.id)).not.toContain('goal-management')
    expect(bundle.diagnostics.some((item) => item.code === 'duplicate_id' && item.id === 'goal-management')).toBe(true)
    expect(bundle.diagnostics.some((item) => item.code === 'invalid_scope' && item.id === 'goal-management')).toBe(true)
  })

  it('reports a missing whitelisted skill without failing the remaining four', () => {
    const { root, managementDir } = makeSkillsRoot()
    const missing = healthySkill('delivery-review')
    const missingPath = path.resolve(managementDir, 'delivery-review.md')
    fs.rmSync(missingPath)

    const bundle = loadManagementSkills(managementDir)
    expect(bundle.skills.map((skill) => skill.id)).toEqual([
      'goal-management',
      'task-decomposition',
      'agent-delegation',
      'autonomous-operations'
    ])
    expect(bundle.unavailableIds).toEqual(['delivery-review'])
    expect(bundle.diagnostics).toContainEqual(expect.objectContaining({
      code: 'missing_required', id: 'delivery-review', path: missingPath
    }))

    const prompt = promptFor(root)
    expectHealthySkillsInPrompt(prompt, bundle.skills)
    expect(prompt.prompt).not.toContain(missing.content)
    expect(prompt.prompt).toContain('missing_required')
    expect(prompt.prompt).toContain(missingPath)
    expect(prompt.prompt).toContain('已加载 4/5 条管理技能')
  })

  it('degrades explicitly when the management directory is missing or not a directory', () => {
    const root = makeTempDir()
    const missingDir = path.resolve(root, 'management')
    const missing = loadManagementSkills(missingDir)
    expect(missing.skills).toEqual([])
    expect(missing.traces).toEqual([])
    expect(missing.unavailableIds).toEqual([...MANAGEMENT_SKILL_IDS])
    expect(missing.diagnostics).toEqual([
      expect.objectContaining({ code: 'directory_missing', id: null, path: missingDir })
    ])
    expect(missing.diagnostics[0].reason).toContain('管理技能目录不存在')

    const prompt = promptFor(root)
    expect(prompt.skillTraces).toEqual([])
    expect(prompt.skillDiagnostics).toEqual(missing.diagnostics)
    expect(prompt.prompt).toContain('加载降级：已加载 0/5')
    expect(prompt.prompt).toContain('directory_missing')
    expect(prompt.prompt).toContain(missingDir)
    // 技能加载降级不影响平台规则：对外发布与花费仍必须由 CEO 决定
    expect(prompt.prompt).toContain('对外发布与实际花费一律提出提案，不要替 CEO 做决定')

    fs.writeFileSync(missingDir, 'not a directory', 'utf-8')
    const notDirectory = loadManagementSkills(missingDir)
    expect(notDirectory.skills).toEqual([])
    expect(notDirectory.diagnostics).toContainEqual(expect.objectContaining({
      code: 'directory_not_directory', id: null, path: missingDir
    }))
  })

  it('records a directory_unreadable diagnostic when the directory cannot be listed', () => {
    const { managementDir } = makeSkillsRoot()
    const error = Object.assign(new Error('EACCES: permission denied, scandir'), { code: 'EACCES' })
    const spy = vi.spyOn(fs, 'readdirSync').mockImplementationOnce(() => {
      throw error
    })
    try {
      const bundle = loadManagementSkills(managementDir)
      expect(bundle.skills).toEqual([])
      expect(bundle.traces).toEqual([])
      expect(bundle.unavailableIds).toEqual([...MANAGEMENT_SKILL_IDS])
      expect(bundle.diagnostics).toEqual([
        expect.objectContaining({ code: 'directory_unreadable', id: null, path: path.resolve(managementDir) })
      ])
      expect(bundle.diagnostics[0].reason).toContain('EACCES')
    } finally {
      spy.mockRestore()
    }
  })

  it('degrades to zero skills with per-file diagnostics when every entry is corrupt', () => {
    const { root, managementDir } = makeSkillsRoot()
    const corruptBody = 'ALL_CORRUPT_BODY_7f50'
    for (const id of MANAGEMENT_SKILL_IDS) {
      fs.writeFileSync(
        path.join(managementDir, `${id}.md`),
        `# corrupt\n${corruptBody}_${id}`,
        'utf-8'
      )
    }

    const bundle = loadManagementSkills(managementDir)
    expect(bundle.skills).toEqual([])
    expect(bundle.traces).toEqual([])
    expect(bundle.unavailableIds).toEqual([...MANAGEMENT_SKILL_IDS])
    expect(bundle.diagnostics.filter((item) => item.code === 'frontmatter_invalid')).toHaveLength(5)
    expect(new Set(bundle.diagnostics.map((item) => item.id))).toEqual(new Set(MANAGEMENT_SKILL_IDS))
    for (const diagnostic of bundle.diagnostics) {
      expect(path.isAbsolute(diagnostic.path)).toBe(true)
      expect(diagnostic.reason.length).toBeGreaterThan(0)
    }

    const prompt = promptFor(root)
    expect(prompt.skillTraces).toEqual([])
    expect(prompt.prompt).toContain('本回合没有可用的管理技能（加载降级：已加载 0/5）')
    expect(prompt.prompt).toContain('【管理技能加载诊断')
    expect(prompt.prompt).toContain('frontmatter_invalid')
    expect(prompt.prompt).not.toContain(corruptBody)
  })

  it('isolates one unreadable file and still loads the remaining four', () => {
    const { managementDir } = makeSkillsRoot()
    const error = Object.assign(new Error('EACCES: permission denied, open'), { code: 'EACCES' })
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw error
    })
    try {
      const bundle = loadManagementSkills(managementDir)
      expect(bundle.skills).toHaveLength(4)
      const diagnostic = bundle.diagnostics.find((item) => item.code === 'file_unreadable')
      expect(diagnostic).toBeDefined()
      expect(diagnostic?.id).toBe(path.basename(diagnostic?.path ?? '', '.md'))
      expect(diagnostic?.reason).toContain('EACCES')
      expect(bundle.unavailableIds).toEqual([diagnostic?.id])
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps management skills isolated from the Worker library loaded by loadSkillsFromDir', () => {
    // 管理技能目录真实存在，排除“因为目录缺失才没被加载”的假象
    expect(fs.existsSync(MANAGEMENT_SKILLS_DIR)).toBe(true)
    expect(fs.statSync(MANAGEMENT_SKILLS_DIR).isDirectory()).toBe(true)

    const workerSkills = loadSkillsFromDir(SKILLS_DIR)
    expect(workerSkills.length).toBeGreaterThan(0)

    const workerIds = workerSkills.map((skill) => skill.id)
    for (const id of MANAGEMENT_SKILL_IDS) {
      expect(workerIds).not.toContain(id)
    }

    // Worker 装载器只扫描 skills/ 顶层 *.md，不会进入 management/ 子目录
    for (const skill of workerSkills) {
      expect(path.dirname(skill.filePath)).toBe(path.resolve(SKILLS_DIR))
      expect(skill.filePath.toLowerCase().endsWith('.md')).toBe(true)
    }
  })
})
