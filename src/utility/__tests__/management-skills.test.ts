import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('management-skill-registry', () => {
  it('loads exactly the four management skills from skills/management with complete traces', () => {
    const bundle = loadManagementSkills(MANAGEMENT_SKILLS_DIR)

    expect(bundle.skills.map((skill) => skill.id)).toEqual([...MANAGEMENT_SKILL_IDS])
    expect(bundle.traces.map((trace) => trace.id)).toEqual([...MANAGEMENT_SKILL_IDS])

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

  it('rejects an unknown skill id even when all four required skills exist', () => {
    const dir = makeTempDir()
    copyManagementSkills(dir)
    fs.writeFileSync(
      path.join(dir, 'unknown-management-skill.md'),
      makeSkillMarkdown('unknown-management-skill'),
      'utf-8'
    )

    expect(() => loadManagementSkills(dir)).toThrow(/未知管理技能 id "unknown-management-skill"/)
  })

  it('rejects malformed frontmatter and invalid scope', () => {
    const missingFrontmatterDir = makeTempDir()
    copyManagementSkills(missingFrontmatterDir)
    fs.writeFileSync(path.join(missingFrontmatterDir, 'no-frontmatter.md'), '# 没有 frontmatter', 'utf-8')
    expect(() => loadManagementSkills(missingFrontmatterDir)).toThrow(/frontmatter/i)

    const invalidScopeDir = makeTempDir()
    copyManagementSkills(invalidScopeDir)
    fs.writeFileSync(
      path.join(invalidScopeDir, 'bad-scope.md'),
      makeSkillMarkdown('bad-scope', 'management'),
      'utf-8'
    )
    expect(() => loadManagementSkills(invalidScopeDir)).toThrow(/Invalid skill scope/i)
  })

  it('rejects a management skill whose scope is not custom', () => {
    const dir = makeTempDir()
    copyManagementSkills(dir)
    fs.writeFileSync(path.join(dir, 'goal-management.md'), makeSkillMarkdown('goal-management', 'stage'), 'utf-8')

    expect(() => loadManagementSkills(dir)).toThrow(/scope 必须为 "custom"/)
  })

  it('rejects duplicate skill ids and missing required skills', () => {
    const duplicateDir = makeTempDir()
    copyManagementSkills(duplicateDir)
    fs.copyFileSync(
      path.join(duplicateDir, 'goal-management.md'),
      path.join(duplicateDir, 'goal-management-copy.md')
    )
    expect(() => loadManagementSkills(duplicateDir)).toThrow(/重复/)

    const missingDir = makeTempDir()
    copyManagementSkills(missingDir)
    fs.rmSync(path.join(missingDir, 'delivery-review.md'))
    expect(() => loadManagementSkills(missingDir)).toThrow(/缺少必需技能：delivery-review/)
  })

  it('throws when the management skills directory does not exist', () => {
    expect(() => loadManagementSkills(path.join(WORKSPACE_ROOT, 'no-such-management-skills'))).toThrow(
      /管理技能目录不存在/
    )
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
