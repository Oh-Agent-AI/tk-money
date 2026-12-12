import { describe, expect, it } from 'vitest'
import type { SkillMeta } from '../../shared/contracts'
import { buildSkillSection } from '../executor/skill-prompt'

function makeSkill(id: string, content: string, name?: string): SkillMeta {
  return {
    id,
    name: name ?? `${id} 手册`,
    description: `desc-${id}`,
    scope: 'custom',
    filePath: `/skills/${id}.md`,
    platforms: ['tiktok'],
    stages: ['selling'],
    content
  }
}

describe('buildSkillSection', () => {
  it('returns empty string when the task has no skills, the library is empty, or no skill has content', () => {
    const library = [makeSkill('a', '内容 A')]
    expect(buildSkillSection({ skills: [] }, library)).toBe('')
    expect(buildSkillSection({ skills: ['a'] }, [])).toBe('')
    expect(buildSkillSection({ skills: ['a'] }, undefined)).toBe('')
    // 挂载的 id 不在技能库中：不能出现"只提名字不给内容"的技能
    expect(buildSkillSection({ skills: ['ghost'] }, library)).toBe('')
    // 技能存在但没有正文：同样不输出任何段落
    expect(buildSkillSection({ skills: ['blank'] }, [makeSkill('blank', '   ')])).toBe('')
  })

  it('includes full manual content per attached skill, introduced by name（id）, under the required header', () => {
    const library = [
      makeSkill('platform-tiktok', 'TikTok 平台规则全文'),
      makeSkill('category-toy', '玩具类目注意事项全文', '玩具类目')
    ]
    const section = buildSkillSection({ skills: ['platform-tiktok', 'category-toy'] }, library)

    expect(section).toContain('【技能手册（必须遵守）】')
    expect(section).toContain('### platform-tiktok 手册（platform-tiktok）')
    expect(section).toContain('TikTok 平台规则全文')
    expect(section).toContain('### 玩具类目（category-toy）')
    expect(section).toContain('玩具类目注意事项全文')
    // 不在 task.skills 里的技能绝不能出现
    expect(section).not.toContain('stage-warmup')
  })

  it('keeps task order and dedupes repeated skill ids', () => {
    const library = [
      makeSkill('b-manual', '内容 B'),
      makeSkill('a-manual', '内容 A')
    ]
    const section = buildSkillSection(
      { skills: ['b-manual', 'a-manual', 'b-manual'] },
      library
    )

    const idxB = section.indexOf('内容 B')
    const idxA = section.indexOf('内容 A')
    expect(idxB).toBeGreaterThanOrEqual(0)
    expect(idxA).toBeGreaterThan(idxB)
    expect(section.split('内容 B')).toHaveLength(2) // 去重：只出现一次
  })

  it('caps the section at ~12000 chars and marks the truncated skill with a one-line notice', () => {
    const longContent = '很长的手册内容。'.repeat(2000) // 8 * 2000 = 16000 chars
    const library = [makeSkill('long-manual', longContent), makeSkill('second-manual', '第二本全文')]
    const section = buildSkillSection({ skills: ['long-manual', 'second-manual'] }, library)

    expect(section.length).toBeLessThanOrEqual(12_100)
    expect(section).toContain('### long-manual 手册（long-manual）')
    expect(section).toContain('截断')
    // 超出容量被整段放弃的技能不能在提示词里出现
    expect(section).not.toContain('second-manual')
  })
})
