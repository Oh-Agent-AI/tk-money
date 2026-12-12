import type { SkillMeta, Task } from '../../shared/contracts'

/**
 * 技能手册注入提示词的长度上限（约 12000 字符）：
 * 九本手册全文加起来可能远超模型的可用上下文，超限时按任务顺序保留前面的手册。
 */
const SKILL_SECTION_CHAR_CAP = 12_000

const SKILL_SECTION_HEADER = '【技能手册（必须遵守）】'

const SKILL_TRUNCATED_NOTICE = '（手册过长，本技能内容在此截断）'

/**
 * 把任务挂载的技能手册（task.skills 里的 id → SkillMeta.content 全文）拼成一个提示词段落。
 * - 按任务里 skills 的出现顺序排列，重复 id 只出现一次；
 * - 整段不超过 SKILL_SECTION_CHAR_CAP，被截断的技能用一行说明；
 * - 没有挂载技能、或技能都没有正文时返回空字符串（调用方不加这段）。
 * 纯函数：不发请求、不碰文件系统，方便单测。
 */
export function buildSkillSection(
  task: Pick<Task, 'skills'>,
  skills: SkillMeta[] | undefined
): string {
  const taskSkillIds = task.skills ?? []
  if (taskSkillIds.length === 0 || !skills || skills.length === 0) {
    return ''
  }

  const skillById = new Map(skills.map((skill) => [skill.id, skill]))
  const blocks: string[] = []
  const seenSkillIds = new Set<string>()
  let usedChars = SKILL_SECTION_HEADER.length

  for (const id of taskSkillIds) {
    if (seenSkillIds.has(id)) continue
    seenSkillIds.add(id)

    const skill = skillById.get(id)
    // 任务挂载了库里不存在的 id、或该技能没有正文时直接跳过：
    // 提示词里绝不能出现"提到了但没给内容"的技能。
    if (!skill || !skill.content || !skill.content.trim()) continue

    const block = `### ${skill.name}（${skill.id}）\n${skill.content}`
    const remaining = SKILL_SECTION_CHAR_CAP - usedChars - 1 // 预留块与块之间的换行
    if (remaining <= 0) {
      // 已到上限：后面的技能整段放弃，且不在提示词里提它们
      break
    }
    if (block.length <= remaining) {
      blocks.push(block)
      usedChars += 1 + block.length
    } else {
      blocks.push(`${block.slice(0, remaining)}\n${SKILL_TRUNCATED_NOTICE}`)
      usedChars = SKILL_SECTION_CHAR_CAP
      break
    }
  }

  if (blocks.length === 0) {
    return ''
  }

  return [SKILL_SECTION_HEADER, ...blocks].join('\n')
}
